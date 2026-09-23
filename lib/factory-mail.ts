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

export async function sendFactoryMail(
  db: DbLike,
  hiworks: HiworksAdapter,
  orderId: string,
  opts: SendFactoryMailOptions,
): Promise<SendFactoryMailResult> {
  const lockSql = sql`select pg_advisory_xact_lock(hashtextextended(${`${orderId}:order`}, 0))`;

  let sentContext:
    | {
        to: string;
        subject: string;
        downloadLink: string;
        linkExpiresAt: Date;
        fileId: string;
      }
    | undefined;
  // POST가 성공 응답을 받은 뒤(메일이 실제로 나간 뒤) 후속 DB 작업이
  // 실패한 것인지 구분 — sentContext만으로는 호출 실패와 구분이 안 된다
  let posted = false;

  try {
    const out = await db.transaction(async (tx) => {
      // 발주 결재 콜백과 같은 잠금 — 취소 콜백·동시 발송과 겹치지 않는다.
      // 잠금 안에서 POST까지 끝내야 패자가 MAIL_SENT를 보고 수렴한다.
      await tx.execute(lockSql);
      const [order] = await tx
        .select()
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId))
        .limit(1);
      if (!order) throw new Error(`order not found: ${orderId}`);
      if (order.status !== "MAIL_PENDING") {
        // 이미 발송된 건(MAIL_SENT 이후 상태)의 재호출은 발송 이력을
        // 돌려준다 — 잠금 덕분에 패자가 여기로 수렴한다
        const [sent] = await tx
          .select()
          .from(schema.mailSends)
          .where(
            and(
              eq(schema.mailSends.orderId, orderId),
              eq(schema.mailSends.result, "success"),
            ),
          )
          .orderBy(desc(schema.mailSends.createdAt))
          .limit(1);
        if (!sent) {
          throw new Error(
            `메일 발송은 MAIL_PENDING 상태에서만 가능: ${order.status}`,
          );
        }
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
        return { kind: "deduped" as const, sent };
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
      sentContext = {
        to: factory.contactEmail,
        subject,
        downloadLink,
        linkExpiresAt,
        fileId: pdf.id,
      };

      const res = await hiworks.sendMail(
        { to: factory.contactEmail, subject, content, saveSentMail: true },
        {
          operation: "mail.send",
          correlationId: randomUUID(),
          orderId,
          idempotencyKey: `mail:${orderId}:${pdf.id}`,
        },
      );
      if (res.rejected.length > 0) {
        throw new Error(`수신자 거부: ${res.rejected.join(", ")}`);
      }
      posted = true;
      if (order.failedStep === "MAIL_SEND") {
        await recordAudit(tx, {
          orderId,
          actorId: opts.actorId,
          action: "step.retried",
          detail: { step: "MAIL_SEND" },
        });
      }
      // 발급한 만료 시각을 파일 행에 남긴다 — 서빙 route의 2차 확인용
      await tx
        .update(schema.orderFiles)
        .set({ linkExpiresAt })
        .where(eq(schema.orderFiles.id, pdf.id));
      const [row] = await tx
        .insert(schema.mailSends)
        .values({
          orderId,
          toAddress: sentContext.to,
          subject,
          downloadLink,
          linkExpiresAt,
          result: "success",
          sentAt: new Date(),
        })
        .returning();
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
          to: sentContext.to,
          subject,
          fileId: pdf.id,
          linkExpiresAt: linkExpiresAt.toISOString(),
        },
      });
      return { kind: "sent" as const, row };
    });

    if (out.kind === "deduped") {
      if (!out.sent) {
        throw new Error("MAIL_SENT인데 발송 이력이 없다 — 데이터를 확인하라");
      }
      return {
        mailSendId: out.sent.id,
        to: out.sent.toAddress,
        subject: out.sent.subject,
        downloadLink: out.sent.downloadLink ?? "",
        linkExpiresAt: out.sent.linkExpiresAt ?? new Date(0),
        deduped: true,
      };
    }
    return {
      mailSendId: out.row.id,
      to: out.row.toAddress,
      subject: out.row.subject,
      downloadLink: out.row.downloadLink ?? "",
      linkExpiresAt: out.row.linkExpiresAt ?? sentContext!.linkExpiresAt,
    };
  } catch (e) {
    // 발송 호출 자체가 실패한 경우만 실패를 기록한다 — 그 이후 단계(이력
    // insert·전이·감사)의 실패는 메일이 실제로 나간 것이므로 실패 마커를
    // 찍으면 재시도가 이중 발송한다. sentContext 유무로 구분한다.
    if (!sentContext) throw e;
    const ctx = sentContext;
    // posted=false(POST 실패·수신자 거부)는 결과 불명일 수 있다 — 서버가
    // 처리 후 응답이 끊겼을 수 있다. 실패로 기록하고 재시도하되 멱등키
    // mail:{orderId}:{fileId}가 붙어 서버 측 중복 흡수를 돕는다.
    const message = String(summarize(e instanceof Error ? e.message : e));
    await db
      .transaction(async (tx) => {
        await tx.execute(lockSql);
        if (posted) {
          // 메일은 나갔지만 기록 트랜잭션이 실패 — 성공 이력을 복구한다.
          // 재시도 시 deduped로 수렴해 이중 발송을 막는다
          await tx
            .update(schema.orderFiles)
            .set({ linkExpiresAt: ctx.linkExpiresAt })
            .where(eq(schema.orderFiles.id, ctx.fileId));
          await tx.insert(schema.mailSends).values({
            orderId,
            toAddress: ctx.to,
            subject: ctx.subject,
            downloadLink: ctx.downloadLink,
            linkExpiresAt: ctx.linkExpiresAt,
            result: "success",
            sentAt: new Date(),
          });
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
                inArray(schema.purchaseOrders.status, [
                  "MAIL_PENDING",
                  "MAIL_SENT",
                ]),
              ),
            );
          await recordAudit(tx, {
            orderId,
            actorId: opts.actorId,
            action: "mail.sent",
            detail: {
              to: ctx.to,
              subject: ctx.subject,
              recovered: true,
            },
          });
        } else {
          await tx.insert(schema.mailSends).values({
            orderId,
            toAddress: ctx.to,
            subject: ctx.subject,
            downloadLink: ctx.downloadLink,
            linkExpiresAt: ctx.linkExpiresAt,
            result: "failed",
            error: message,
          });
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
      })
      .catch((recordErr) =>
        console.warn("MAIL_SEND 결과 기록 실패", orderId, recordErr),
      );
    throw e;
  }
}
