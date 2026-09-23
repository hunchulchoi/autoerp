/**
 * 공장 발주 메일 발송 (공고 6: "공장 발주 메일을 보내고 이력을 남긴다").
 *
 * - MAIL_PENDING → MAIL_SENT → PI_WAITING. 하이웍스 메일 API는 첨부를
 *   받지 않으므로 본문에 만료형 PDF 다운로드 링크를 넣어 보내고,
 *   본문에 PI 전용 수신 주소(piInbox)를 명시해 회신이 자동 접수로 이어지게
 *   한다.
 * - 링크는 HMAC 서명된 fileId·만료 쌍 — 목록 열거·만료 위조 불가.
 *   검증은 verifyDownloadLink가 한다(파일 서빙 route가 호출).
 * - 발송 이력은 mail_sends에, 업무 이벤트는 audit_logs에 남긴다.
 * - API 실패·수신자 거부는 failedStep=MAIL_SEND로 보존해 재실행 가능.
 * - 동시 발송은 (주문, "order") advisory 잠금 안에서 상태 확인부터
 *   POST까지 직렬화한다 — 패자는 커밋을 기다린 뒤 MAIL_SENT를 보고
 *   재발송 없이 수렴한다. 결재 취소 콜백(같은 키)과도 겹치지 않는다.
 *   잠금 점유 상한은 hiworks fetchTimeoutMs다.
 */
import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import { recordAudit } from "./audit";
import type { HiworksAdapter } from "./hiworks";
import { summarize } from "./external-call";

type DbLike = Pick<Db, "select" | "update" | "insert" | "transaction">;

/** 다운로드 링크 기본 유효기간 — 공장 회신 여유를 둔다 */
export const DEFAULT_LINK_TTL_MS = 7 * 24 * 60 * 60_000;

export interface SendFactoryMailOptions {
  /** 다운로드 링크 서명 비밀키 — 없으면 발송 불가 */
  linkSecret: string;
  /** 링크가 가리킬 공개 base URL (예: https://erp.example) */
  publicBaseUrl: string;
  /** PI 전용 수신 주소 — 본문에 명시해 공장 회신이 여기로 오게 한다 */
  piInbox: string;
  linkTtlMs?: number;
  /**
   * 발송 클레임(mail_sends result="sending")의 리스 — 이 시간이 지나면
   * 다른 호출이 회수해 같은 멱등키로 재POST한다. hiworks fetchTimeoutMs
   * + 여유보다 길어야 한다(기본 60초).
   */
  claimLeaseMs?: number;
  actorId?: string | null;
}

export interface SendFactoryMailResult {
  mailSendId: string;
  to: string;
  subject: string;
  downloadLink: string;
  linkExpiresAt: Date;
  /** 이미 발송된 건의 재호출 — 재발송 없이 기존 이력을 돌려준다 */
  deduped?: boolean;
}

const sign = (secret: string, fileId: string, expiresAtMs: string) =>
  createHmac("sha256", secret)
    .update(`${fileId}.${expiresAtMs}`)
    .digest("hex");

/** 만료형 다운로드 링크를 만든다 — `…/files/{fileId}?e={ms}&s={hmac}` */
export function signDownloadLink(
  secret: string,
  baseUrl: string,
  fileId: string,
  expiresAtMs: number | string,
): string {
  const e = String(expiresAtMs);
  return `${baseUrl.replace(/\/+$/, "")}/files/${fileId}?e=${e}&s=${sign(secret, fileId, e)}`;
}

/** 링크 파라미터를 검증한다 — 서명 일치 + 만료 전이어야 유효 */
export function verifyDownloadLink(
  secret: string,
  fileId: string,
  expiresAtMs: string,
  sig: string,
): { ok: boolean; reason?: "bad_sig" | "expired" } {
  const expected = sign(secret, fileId, expiresAtMs);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "bad_sig" };
  }
  if (Number(expiresAtMs) <= Date.now()) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true };
}

/** 발송 클레임 기본 리스 — pi-receive도 같은 값으로 클레임 freshness를 판정한다 */
export const DEFAULT_CLAIM_LEASE_MS = 60_000;

type MailSendRow = typeof schema.mailSends.$inferSelect;

type MailClaim =
  | {
      kind: "claimed";
      row: MailSendRow;
      to: string;
      subject: string;
      content: string;
      fileId: string;
      linkExpiresAt: Date;
    }
  | { kind: "deduped"; sent: MailSendRow }
  | { kind: "in_flight" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 발송은 두 단계다 — claim(커밋된 mail_sends result="sending" 행) → POST →
 * finalize. POST가 트랜잭션 밖에 있어야 claim이 커밋돼 남으므로, 첫
 * 트랜잭션 롤백~복구 사이의 잠금 공백에 동시 호출이 재POST하는 일이 없다.
 * 호출자가 POST 중 죽으면 claim은 리스 만료 후 다른 호출이 회수한다.
 */
export async function sendFactoryMail(
  db: DbLike,
  hiworks: HiworksAdapter,
  orderId: string,
  opts: SendFactoryMailOptions,
): Promise<SendFactoryMailResult> {
  const lockSql = sql`select pg_advisory_xact_lock(hashtextextended(${`${orderId}:order`}, 0))`;
  const claimLeaseMs = opts.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
  const pollMs = 100;

  const tryClaim = async (): Promise<MailClaim> =>
    db.transaction(async (tx) => {
      // 발주 결재 콜백과 같은 잠금 — 취소 콜백·동시 발송과 겹치지 않는다
      await tx.execute(lockSql);
      const [order] = await tx
        .select()
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId))
        .limit(1);
      if (!order) throw new Error(`order not found: ${orderId}`);
      const [latest] = await tx
        .select()
        .from(schema.mailSends)
        .where(eq(schema.mailSends.orderId, orderId))
        .orderBy(desc(schema.mailSends.createdAt))
        .limit(1);
      if (latest?.result === "success") {
        if (order.status === "MAIL_SENT") {
          // 발송만 기록되고 PI 대기로 넘어가지 못한 잔여 건을 수렴시킨다
          await tx
            .update(schema.purchaseOrders)
            .set({ status: "PI_WAITING", updatedAt: new Date() })
            .where(
              and(
                eq(schema.purchaseOrders.id, orderId),
                inArray(schema.purchaseOrders.status, ["MAIL_SENT"]),
              ),
            );
        }
        return { kind: "deduped", sent: latest };
      }
      if (order.status !== "MAIL_PENDING") {
        throw new Error(
          `메일 발송은 MAIL_PENDING 상태에서만 가능: ${order.status}`,
        );
      }
      const [pdf] = await tx
        .select()
        .from(schema.orderFiles)
        .where(
          and(
            eq(schema.orderFiles.orderId, orderId),
            eq(schema.orderFiles.kind, "order_pdf"),
          ),
        )
        .orderBy(desc(schema.orderFiles.createdAt))
        .limit(1);
      if (!pdf) {
        throw new Error("발주서 PDF가 없는 건은 메일을 보낼 수 없다");
      }
      const [factory] = await tx
        .select()
        .from(schema.factories)
        .where(eq(schema.factories.id, order.factoryId))
        .limit(1);
      if (!factory) throw new Error(`factory not found: ${order.factoryId}`);

      const linkExpiresAt = new Date(
        Date.now() + (opts.linkTtlMs ?? DEFAULT_LINK_TTL_MS),
      );
      const downloadLink = signDownloadLink(
        opts.linkSecret,
        opts.publicBaseUrl,
        pdf.id,
        linkExpiresAt.getTime(),
      );
      const subject = `[발주서] ${order.orderNo}`;
      const content = [
        `발주번호 ${order.orderNo}의 발주서를 보내드립니다.`,
        `발주서 PDF: ${downloadLink}`,
        `링크는 ${linkExpiresAt.toISOString()}까지 유효합니다.`,
        // 전용 수신 주소로 보내야 ingestPiMail이 접수한다 — 본 메일 회신이
        // 아니라 piInbox행 메일 + 발주번호 표기가 자동 접수 조건이다
        `PI(Proforma Invoice)는 발주번호(${order.orderNo})를 표기해 ` +
          `${opts.piInbox} 주소로 보내 주십시오.`,
      ].join("\n");

      if (latest?.result === "sending") {
        if (Date.now() - latest.createdAt.getTime() < claimLeaseMs) {
          return { kind: "in_flight" };
        }
        // 리스가 만료된 클레임 — 소유자가 POST 중 죽었거나 결과 기록에
        // 실패한 것이다. 같은 행을 새 클레임으로 회수한다. 원래 호출이
        // 실제로 발송을 마쳤을 수 있으므로 같은 멱등키로 재POST한다.
        const [row] = await tx
          .update(schema.mailSends)
          .set({
            toAddress: factory.contactEmail,
            subject,
            downloadLink,
            linkExpiresAt,
            error: null,
            createdAt: new Date(),
          })
          .where(
            and(
              eq(schema.mailSends.id, latest.id),
              eq(schema.mailSends.result, "sending"),
            ),
          )
          .returning();
        if (!row) return { kind: "in_flight" }; // 다른 호출이 먼저 회수했다
        return {
          kind: "claimed",
          row,
          to: factory.contactEmail,
          subject,
          content,
          fileId: pdf.id,
          linkExpiresAt,
        };
      }

      const [row] = await tx
        .insert(schema.mailSends)
        .values({
          orderId,
          toAddress: factory.contactEmail,
          subject,
          downloadLink,
          linkExpiresAt,
          result: "sending",
        })
        .returning();
      return {
        kind: "claimed",
        row,
        to: factory.contactEmail,
        subject,
        content,
        fileId: pdf.id,
        linkExpiresAt,
      };
    });

  for (;;) {
    const claim = await tryClaim();
    if (claim.kind === "deduped") {
      return {
        mailSendId: claim.sent.id,
        to: claim.sent.toAddress,
        subject: claim.sent.subject,
        downloadLink: claim.sent.downloadLink ?? "",
        linkExpiresAt: claim.sent.linkExpiresAt ?? new Date(0),
        deduped: true,
      };
    }
    if (claim.kind === "in_flight") {
      // 진행 중인 발송이 끝나거나 클레임이 리스 만료되길 기다린다 —
      // 만료되면 다음 스핀의 tryClaim이 회수한다
      await sleep(pollMs);
      continue;
    }

    // claim 행은 이미 커밋됐다 — POST는 트랜잭션 밖에서 한다
    let posted = false;
    let postErr: unknown;
    try {
      const res = await hiworks.sendMail(
        {
          to: claim.to,
          subject: claim.subject,
          content: claim.content,
          saveSentMail: true,
        },
        {
          operation: "mail.send",
          correlationId: randomUUID(),
          orderId,
          idempotencyKey: `mail:${orderId}:${claim.fileId}`,
        },
      );
      if (res.rejected.length > 0) {
        throw new Error(`수신자 거부: ${res.rejected.join(", ")}`);
      }
      posted = true;
    } catch (e) {
      postErr = e;
    }
    // POST 실패(타임아웃·5xx)는 결과 불명일 수 있다 — 서버가 보냈을 수
    // 있다. 실패로 기록하고 재시도하되 같은 멱등키로 재전송한다.
    const message = postErr
      ? String(summarize(postErr instanceof Error ? postErr.message : postErr))
      : null;

    // finalize — claim 행을 결과로 확정하고 상태를 진행한다. 실패하면
    // claim이 sending으로 남아 리스 만료 후 다른 호출이 회수한다.
    // createdAt이 클레임 시각과 다르면 이미 회수된 행 — 늦게 끝난 이전
    // 소유자가 새 소유자의 결과를 덮지 않는다.
    const claimAt = claim.row.createdAt?.getTime();
    let finErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await db.transaction(async (tx) => {
          await tx.execute(lockSql);
          const [cur] = await tx
            .select({
              result: schema.mailSends.result,
              createdAt: schema.mailSends.createdAt,
            })
            .from(schema.mailSends)
            .where(eq(schema.mailSends.id, claim.row.id))
            .limit(1);
          if (!cur || cur.createdAt.getTime() !== claimAt) {
            return; // 회수된 행 — 우리 결과를 기록하지 않는다
          }
          if (posted) {
            if (cur.result === "success") return; // 이미 마무리됐다
            await tx
              .update(schema.mailSends)
              .set({ result: "success", sentAt: new Date(), error: null })
              .where(eq(schema.mailSends.id, claim.row.id));
            // 발급한 만료 시각을 파일 행에 남긴다 — 서빙 route의 2차 확인용
            await tx
              .update(schema.orderFiles)
              .set({ linkExpiresAt: claim.linkExpiresAt })
              .where(eq(schema.orderFiles.id, claim.fileId));
            const [o] = await tx
              .select({ failedStep: schema.purchaseOrders.failedStep })
              .from(schema.purchaseOrders)
              .where(eq(schema.purchaseOrders.id, orderId))
              .limit(1);
            if (o?.failedStep === "MAIL_SEND") {
              await recordAudit(tx, {
                orderId,
                actorId: opts.actorId,
                action: "step.retried",
                detail: { step: "MAIL_SEND" },
              });
            }
            // 발송 성공 = MAIL_SENT → PI_WAITING까지 원자적으로 진행한다 —
            // 발송 직후부터 공장 회신 PI를 접수할 수 있어야 한다
            await tx
              .update(schema.purchaseOrders)
              .set({ status: "MAIL_SENT", updatedAt: new Date() })
              .where(
                and(
                  eq(schema.purchaseOrders.id, orderId),
                  inArray(schema.purchaseOrders.status, ["MAIL_PENDING"]),
                ),
              );
            await tx
              .update(schema.purchaseOrders)
              .set({
                status: "PI_WAITING",
                failedStep: null,
                lastError: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.purchaseOrders.id, orderId),
                  inArray(schema.purchaseOrders.status, ["MAIL_SENT"]),
                ),
              );
            await recordAudit(tx, {
              orderId,
              actorId: opts.actorId,
              action: "mail.sent",
              detail: {
                to: claim.to,
                subject: claim.subject,
                fileId: claim.fileId,
                linkExpiresAt: claim.linkExpiresAt.toISOString(),
              },
            });
          } else {
            // success로 확정된 행(정상 finalize·PI 수신 수렴)은 실패로
            // 되돌리지 않는다 — 늦게 끝난 우리 POST의 결과가 이력을 깬다
            if (cur.result !== "sending") return;
            await tx
              .update(schema.mailSends)
              .set({ result: "failed", error: message })
              .where(eq(schema.mailSends.id, claim.row.id));
            const marked = await tx
              .update(schema.purchaseOrders)
              .set({
                failedStep: "MAIL_SEND",
                lastError: message,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.purchaseOrders.id, orderId),
                  inArray(schema.purchaseOrders.status, ["MAIL_PENDING"]),
                ),
              )
              .returning({ id: schema.purchaseOrders.id });
            if (marked.length > 0) {
              await recordAudit(tx, {
                orderId,
                actorId: opts.actorId,
                action: "mail.failed",
                detail: { step: "MAIL_SEND", error: message },
              });
            }
          }
        });
        finErr = undefined;
        break;
      } catch (e) {
        finErr = e;
        await sleep(pollMs);
      }
    }
    if (finErr) {
      console.warn("MAIL_SEND 결과 기록 실패", orderId, finErr);
    }
    if (posted) {
      return {
        mailSendId: claim.row.id,
        to: claim.to,
        subject: claim.subject,
        downloadLink: claim.row.downloadLink ?? "",
        linkExpiresAt: claim.linkExpiresAt,
      };
    }
    throw postErr;
  }
}
