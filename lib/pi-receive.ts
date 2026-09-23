/**
 * PI(Proforma Invoice) 수신 — 전용 수신 주소 자동 접수 + 직접 업로드.
 * (공고 6: "PI는 전용 수신 주소로 전달해 자동 접수하고 파일 직접 업로드도 제공")
 *
 * 보안 처리:
 * - 수신지: 전용 주소(piInbox)와 다르면 거부 — 일반 메일함 유입 차단.
 * - 발신자: inbound 경계가 인증한 발신자(mail.fromVerified, SPF/DKIM
 *   등)가 해당 발주 건의 공장 contactEmail과 일치해야 한다 — From 헤더
 *   문자열만으로는 위조를 못 막으므로 인증 결과 없는 메일은 거부한다.
 * - 파일: PDF만 — 확장자·MIME이 아니라 매직바이트(%PDF-)와 %%EOF 트레일러로
 *   판정한다. 크기 상한(기본 10MB) 초과·빈 파일도 거부.
 * - 파일명: 경로 요소·제어문자를 제거해 저장 키·표시명으로 안전하게 만든다.
 * - 업로드: order_manager 역할만 가능.
 * - 중복: 같은 내용(sha256)의 재전송·재업로드는 deduped로 수렴 — 메일
 *   재배달로 파일 행이 늘지 않는다.
 *
 * 저장은 FileStorage 포트(로컬/S3 교체), 접수·전이·감사는 한 트랜잭션.
 * PI_WAITING → PI_RECEIVED만 전이시키고, 이미 PI_RECEIVED인 건의 추가
 * 접수(정정 PI)는 파일만 쌓는다.
 */
import { createHash, randomUUID } from "crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import { recordAudit, recordOrphanAudit } from "./audit";
import { DEFAULT_CLAIM_LEASE_MS } from "./factory-mail";
import type { FileStorage } from "./order-pdf";

type DbLike = Pick<Db, "select" | "insert" | "update" | "transaction">;

export const PI_MAX_BYTES = 10 * 1024 * 1024;

export const PI_REJECT_REASONS = [
  "wrong_inbox",
  "no_order_no",
  "unknown_order",
  "untrusted_sender",
  "bad_status",
  "invalid_file",
  "no_attachment",
  "forbidden",
  "not_found",
] as const;
export type PiRejectReason = (typeof PI_REJECT_REASONS)[number];

export type PiReceiveResult =
  | {
      accepted: true;
      orderId: string;
      fileId: string;
      fileName: string;
      /** PI_WAITING → PI_RECEIVED 전이를 실제로 했는지 */
      transitioned: boolean;
      /** 같은 내용 재접수 — 새 파일 없이 기존 건을 돌려준다 */
      deduped?: boolean;
    }
  | { accepted: false; reason: PiRejectReason; orderId?: string };

export interface PiFileInput {
  fileName: string;
  body: Buffer;
}

export interface PiIngestMail {
  to: string;
  from: string;
  /**
   * inbound 서비스가 발신자를 인증했는지(SPF/DKIM 등). From 헤더 문자열은
   * 누구나 위조할 수 있으므로 인증 결과 없이 주소 일치만으로는 접수하지 않는다.
   */
  fromVerified: boolean;
  subject: string;
  attachments: PiFileInput[];
}

/** 발주번호 추출 — PO-{공장코드}-{yyyyMMdd}-{순번} 형식 */
const ORDER_NO_RE = /PO-[A-Za-z0-9]+-\d{8}-\d+/;

/** RFC5322 mailbox 목록에서 주소들을 꺼낸다 — 인용 표시이름·주석 안의
 *  <...>는 스푸핑에 쓸 수 있으므로 먼저 제거한다. "Name <a@b>", bare
 *  "a@b", 쉼표로 나열된 다중 주소 모두 처리한다 */
const addrList = (s: string): string[] => {
  const stripped = s.replace(/"[^"]*"/g, " ").replace(/\([^)]*\)/g, " ");
  const angled = [...stripped.matchAll(/<([^<>\s]*)>/g)]
    .map((m) => m[1].trim().toLowerCase())
    .filter(Boolean);
  if (angled.length > 0) return angled;
  return stripped
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
};
const hasAddr = (s: string, addr: string) =>
  addrList(s).includes(addr.trim().toLowerCase());

/** 저장·표시용 안전 파일명 — 경로 요소와 제어문자를 제거한다 */
export function sanitizePiFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "pi.pdf";
  const cleaned = base
    // 제어문자·경로 관련 문자 제거
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\.\./g, "")
    .trim();
  const capped = cleaned.slice(0, 120) || "pi.pdf";
  return capped.toLowerCase().endsWith(".pdf") ? capped : `${capped}.pdf`;
}

/** PDF 판정 — 확장자와 내용(매직바이트 + EOF 트레일러)을 모두 본다 */
function validatePiFile(
  file: PiFileInput,
  maxBytes: number,
): { ok: true } | { ok: false; detail: string } {
  if (!file.fileName.toLowerCase().endsWith(".pdf")) {
    return { ok: false, detail: "not_pdf_name" };
  }
  if (!file.body || file.body.length === 0) {
    return { ok: false, detail: "empty" };
  }
  if (file.body.length > maxBytes) {
    return { ok: false, detail: `size>${maxBytes}` };
  }
  if (!file.body.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    return { ok: false, detail: "not_pdf" };
  }
  const tail = file.body.subarray(Math.max(0, file.body.length - 1024));
  if (!tail.includes(Buffer.from("%%EOF"))) {
    return { ok: false, detail: "no_eof" };
  }
  return { ok: true };
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

type AcceptOutcome =
  | { kind: "saved"; fileId: string; fileName: string; transitioned: boolean }
  | { kind: "dup"; fileId: string; fileName: string }
  | { kind: "bad_status" };

// 발송 클레임 대기 — fresh claim(createdAt + sendClaimLeaseMs 이내)이
// 보이면 발송이 진행 중인 것이므로 그 리스 만료까지 기다렸다가 상태를
// 다시 본다. lease 기본값은 factory-mail의 DEFAULT_CLAIM_LEASE_MS와 같다.
const SEND_WAIT_POLL_MS = 150;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 공통 접수 — 주문 행 잠금(FOR UPDATE)으로 접수를 직렬화하고, 잠금 안에서
 * 상태 재확인·중복 검사·파일 행·전이·감사를 한 트랜잭션으로 처리한다.
 * 호출부가 발신자·권한 검증을 끝낸 뒤 부른다.
 * 발송 POST는 트랜잭션 밖에서 진행되므로 advisory 잠금만으로는 POST 도중
 * 도착을 막지 못한다 — MAIL_PENDING/MAIL_SENT에서 fresh sending 클레임이
 * 보이면 그 클레임의 리스가 끝날 때까지 기다렸다가(PI_WAITING 커밋 또는
 * 실패 확정) 재판정한다.
 */
async function acceptPiFile(
  db: DbLike,
  storage: FileStorage,
  orderId: string,
  file: PiFileInput,
  detail: Record<string, unknown>,
  sendClaimLeaseMs: number,
): Promise<AcceptOutcome> {
  const digest = sha256(file.body);
  const dupCheck = (q: DbLike) =>
    q
      .select({ detail: schema.auditLogs.detail })
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.orderId, orderId),
          eq(schema.auditLogs.action, "pi.received"),
          sql`${schema.auditLogs.detail}->>'sha256' = ${digest}`,
        ),
      )
      .limit(1)
      .then((r) => r[0]);

  const fileName = sanitizePiFileName(file.fileName);
  const s3Key = `orders/${orderId}/pi-${randomUUID()}-${fileName}`;
  // 무한 대기 방지 — 회수·재클레임이 연달아 일어나도 lease+여유를 넘지 않는다
  const deadline = Date.now() + sendClaimLeaseMs + 10_000;

  try {
    for (;;) {
      const out = await db.transaction(async (tx) => {
        // 발송(sendFactoryMail)의 claim/finalize와 같은 advisory 잠금
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`${orderId}:order`}, 0))`,
        );
        // 주문 행 잠금 — 동시 접수를 직렬화하고 그 사이의 상태 변경을 본다
        const [cur] = await tx
          .select({ status: schema.purchaseOrders.status })
          .from(schema.purchaseOrders)
          .where(eq(schema.purchaseOrders.id, orderId))
          .for("update")
          .limit(1);
        if (!cur) return { kind: "bad_status" as const };
        let converged = false;
        if (!["PI_WAITING", "PI_RECEIVED"].includes(cur.status)) {
          if (["MAIL_PENDING", "MAIL_SENT"].includes(cur.status)) {
            // 발송 클레임이 커밋돼 있고 리스가 살아 있으면 POST가 진행
            // 중이다 — finalize의 PI_WAITING 커밋을 기다렸다가 다시 본다
            const [claim] = await tx
              .select({
                id: schema.mailSends.id,
                createdAt: schema.mailSends.createdAt,
              })
              .from(schema.mailSends)
              .where(
                and(
                  eq(schema.mailSends.orderId, orderId),
                  eq(schema.mailSends.result, "sending"),
                ),
              )
              .orderBy(desc(schema.mailSends.createdAt))
              .limit(1);
            if (claim) {
              const freshUntil =
                claim.createdAt.getTime() + sendClaimLeaseMs;
              if (Date.now() < freshUntil) {
                return { kind: "wait" as const, until: freshUntil };
              }
              // stale 클레임 — 발송 측 finalize를 잃은 채 남았다. PI가
              // 도착했다는 것 자체가 발주 메일이 공장에 닿은 증거이므로
              // 여기서 발송을 확정하고 접수를 진행한다(영구 거부 방지)
              await tx
                .update(schema.mailSends)
                .set({
                  result: "success",
                  sentAt: claim.createdAt,
                  error: "converged: PI 수신으로 발송 확정",
                })
                .where(
                  and(
                    eq(schema.mailSends.id, claim.id),
                    eq(schema.mailSends.result, "sending"),
                  ),
                );
              await tx
                .update(schema.purchaseOrders)
                .set({ status: "PI_WAITING", updatedAt: new Date() })
                .where(
                  and(
                    eq(schema.purchaseOrders.id, orderId),
                    inArray(schema.purchaseOrders.status, [
                      "MAIL_PENDING",
                      "MAIL_SENT",
                    ]),
                  ),
                );
              converged = true;
            } else {
              return { kind: "bad_status" as const };
            }
          } else {
            return { kind: "bad_status" as const };
          }
        }
        // 권위적 중복 검사 — 앞선 접수가 커밋한 뒤에야 잠금이 풀리므로
        // 동시 재접수의 패자는 여기서 같은 sha256 감사를 본다
        const dup = await dupCheck(tx);
        if (dup) {
          const d = (dup.detail ?? {}) as Record<string, unknown>;
          return {
            kind: "dup" as const,
            fileId: String(d.fileId ?? ""),
            fileName: String(d.fileName ?? fileName),
          };
        }
        await storage.put(s3Key, file.body);
        const [row] = await tx
          .insert(schema.orderFiles)
          .values({ orderId, kind: "pi", s3Key, fileName })
          .returning();
        // 전이는 PI_WAITING일 때만 — PI_RECEIVED의 추가 접수는 파일만 쌓는다
        const upd = await tx
          .update(schema.purchaseOrders)
          .set({ status: "PI_RECEIVED", updatedAt: new Date() })
          .where(
            and(
              eq(schema.purchaseOrders.id, orderId),
              inArray(schema.purchaseOrders.status, ["PI_WAITING"]),
            ),
          )
          .returning({ id: schema.purchaseOrders.id });
        await recordAudit(tx, {
          orderId,
          actorId: (detail.actorId as string | undefined) ?? null,
          action: "pi.received",
          detail: {
            fileId: row.id,
            s3Key,
            fileName,
            sha256: digest,
            ...(converged ? { sendConverged: true } : {}),
            ...detail,
          },
        });
        return {
          kind: "saved" as const,
          fileId: row.id,
          fileName,
          transitioned: upd.length > 0,
        };
      });
      if (out.kind !== "wait") return out;
      const now = Date.now();
      if (now >= out.until || now > deadline) return { kind: "bad_status" };
      await sleep(Math.min(SEND_WAIT_POLL_MS, out.until - now));
    }
  } catch (e) {
    // 트랜잭션 롤백 시 storage.put은 이미 실행됐을 수 있다 — 행 없는
    // 고아 객체가 남지 않게 지운다(delete는 필수 계약). 삭제 실패는 삼키되
    // 로그로 남겨 고아를 추적할 수 있게 한다
    await storage
      .delete(s3Key)
      .catch((de) =>
        console.warn("PI 고아 객체 보상 삭제 실패", s3Key, de),
      );
    throw e;
  }
}

/**
 * 직접 업로드 — 담당자가 발주 건 화면에서 PI 파일을 올린다.
 * order_manager만 가능하고 PI_WAITING/PI_RECEIVED 건에만 받는다.
 */
export async function uploadPi(
  db: DbLike,
  storage: FileStorage,
  orderId: string,
  file: PiFileInput,
  opts: {
    actorId?: string | null;
    maxBytes?: number;
    /** 발송 클레임 리스 — sendFactoryMail의 claimLeaseMs와 맞춰야 한다 */
    claimLeaseMs?: number;
  },
): Promise<PiReceiveResult> {
  const [order] = await db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.id, orderId))
    .limit(1);
  if (!order) return { accepted: false, reason: "not_found" };
  // 업로드는 인증된 담당자만 — actorId 누락·다른 역할 모두 거부
  const [u] = opts.actorId
    ? await db
        .select({ role: schema.users.role })
        .from(schema.users)
        .where(eq(schema.users.id, opts.actorId))
        .limit(1)
    : [undefined];
  if (!u || u.role !== "order_manager") {
    await recordAudit(db, {
      orderId,
      actorId: opts.actorId,
      action: "pi.rejected",
      detail: { via: "upload", reason: "forbidden", fileName: file.fileName },
    });
    return { accepted: false, reason: "forbidden", orderId };
  }
  const check = validatePiFile(file, opts.maxBytes ?? PI_MAX_BYTES);
  if (!check.ok) {
    await recordAudit(db, {
      orderId,
      actorId: opts.actorId,
      action: "pi.rejected",
      detail: {
        via: "upload",
        reason: "invalid_file",
        fileName: file.fileName,
        detail: check.detail,
      },
    });
    return { accepted: false, reason: "invalid_file", orderId };
  }
  const out = await acceptPiFile(
    db,
    storage,
    orderId,
    file,
    { via: "upload", actorId: opts.actorId },
    opts.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS,
  );
  if (out.kind === "bad_status") {
    return { accepted: false, reason: "bad_status", orderId };
  }
  return {
    accepted: true,
    orderId,
    fileId: out.fileId,
    fileName: out.fileName,
    transitioned: out.kind === "saved" && out.transitioned,
    deduped: out.kind === "dup" || undefined,
  };
}

/**
 * 전용 수신 주소로 온 메일의 PI 첨부를 자동 접수한다.
 * route/inbound 워커가 MIME 파싱·base64 디코딩까지 마친 메일을 넘긴다.
 */
export async function ingestPiMail(
  db: DbLike,
  storage: FileStorage,
  mail: PiIngestMail,
  opts: {
    piInbox: string;
    maxBytes?: number;
    /** 발송 클레임 리스 — sendFactoryMail의 claimLeaseMs와 맞춰야 한다 */
    claimLeaseMs?: number;
  },
): Promise<PiReceiveResult> {
  // 전용 주소 확인 — 다른 수신지로 온 메일은 PI로 취급하지 않는다
  if (!hasAddr(mail.to, opts.piInbox)) {
    return { accepted: false, reason: "wrong_inbox" };
  }

  // 발주번호는 제목 우선, 없으면 첨부 파일명에서 찾는다
  const orderNo =
    mail.subject.match(ORDER_NO_RE)?.[0] ??
    mail.attachments
      .map((a) => a.fileName.match(ORDER_NO_RE)?.[0])
      .find((m) => m);
  if (!orderNo) {
    await recordOrphanAudit(db, {
      action: "pi.rejected",
      detail: { via: "mail", reason: "no_order_no", from: mail.from },
    });
    return { accepted: false, reason: "no_order_no" };
  }

  const [order] = await db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.orderNo, orderNo))
    .limit(1);
  if (!order) {
    await recordOrphanAudit(db, {
      action: "pi.rejected",
      detail: { via: "mail", reason: "unknown_order", orderNo, from: mail.from },
    });
    return { accepted: false, reason: "unknown_order" };
  }

  const reject = async (reason: PiRejectReason, extra: Record<string, unknown> = {}) => {
    await recordAudit(db, {
      orderId: order.id,
      action: "pi.rejected",
      detail: { via: "mail", reason, orderNo, from: mail.from, ...extra },
    });
    return { accepted: false as const, reason, orderId: order.id };
  };

  // 상태 판정은 acceptPiFile의 잠금 안에서 한다 — 여기서 읽은 status는
  // 잠금 없는 스냅샷이라 발송 커밋 직전을 보면 오판할 수 있다

  // 발신자는 inbound 인증(fromVerified)을 통과했고 그 건의 공장 연락처와
  // 일치해야 한다 — 인증 없는 From 문자열은 누구나 위조할 수 있다
  const [factory] = await db
    .select({ contactEmail: schema.factories.contactEmail })
    .from(schema.factories)
    .where(eq(schema.factories.id, order.factoryId))
    .limit(1);
  if (
    !mail.fromVerified ||
    !factory ||
    !hasAddr(mail.from, factory.contactEmail)
  ) {
    return reject("untrusted_sender", {
      senderVerified: mail.fromVerified === true,
    });
  }

  const pdfs = mail.attachments.filter((a) =>
    a.fileName.toLowerCase().endsWith(".pdf"),
  );
  if (pdfs.length === 0) {
    return reject(mail.attachments.length === 0 ? "no_attachment" : "invalid_file", {
      attachments: mail.attachments.map((a) => a.fileName),
    });
  }
  // 첨부 중 첫 유효 PDF를 접수한다 — 서명·스캔본 등 잡다한 첨부는 무시
  for (const att of pdfs) {
    const check = validatePiFile(att, opts.maxBytes ?? PI_MAX_BYTES);
    if (check.ok) {
      const out = await acceptPiFile(
        db,
        storage,
        order.id,
        att,
        { via: "mail", from: mail.from, subject: mail.subject },
        opts.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS,
      );
      if (out.kind === "bad_status") {
        return reject("bad_status");
      }
      return {
        accepted: true,
        orderId: order.id,
        fileId: out.fileId,
        fileName: out.fileName,
        transitioned: out.kind === "saved" && out.transitioned,
        deduped: out.kind === "dup" || undefined,
      };
    }
  }
  return reject("invalid_file", {
    attachments: pdfs.map((a) => a.fileName),
  });
}
