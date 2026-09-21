/**
 * 하이웍스 전자결재 3종 팝업 기안 (공고: 발주 품의·PI 명판 날인·선금 지급 요청).
 *
 * - 문서 본문·첨부를 만들어 POST /approval/documents로 기안하고,
 *   돌아온 login_url(팝업)을 호출부에 돌려준다 — 담당자가 팝업에서 직접 상신.
 * - 발주 품의(order)는 발주서 PDF를 Base64 첨부한다.
 * - 콜백 위변조 방지용 state payload를 기안 전에 만든다:
 *   {orderId, attemptId, nonce, expiresAt} + 서버 비밀키 HMAC.
 *   검증은 verifyApprovalState — 콜백 수신 처리는 #12에서 이 값을 쓴다.
 * - 실패 시 failedStep(APPROVAL_DRAFT·SEAL_DRAFT·ADVANCE_DRAFT)을 보존하고
 *   재실행은 그 단계부터 — 선커밋된 시도 행을 같은 멱등키·state로 재개한다.
 * - 동시 호출은 (주문, 문서종류) advisory 잠금으로 직렬화 — 패자는 승자의
 *   기안을 그대로 돌려받아 하이웍스 문서가 이중 생성되지 않는다.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import type { ApprovalDocType } from "../db/schema";
import {
  InvalidTransitionError,
  type FailedStep,
  type OrderStatus,
} from "./order-state";
import { recordAudit } from "./audit";
import type { HiworksAdapter, HiworksFile } from "./hiworks";
import type { FileStorage } from "./order-pdf";

type DbLike = Pick<Db, "select" | "update" | "insert" | "transaction">;

// ---------- state payload (HMAC) ----------

export interface ApprovalStatePayload {
  orderId: string;
  attemptId: string;
  nonce: string;
  expiresAt: string; // ISO
}

export interface SignedApprovalState extends ApprovalStatePayload {
  hmac: string;
}

function signState(p: ApprovalStatePayload, secret: string): string {
  if (!secret?.trim()) {
    // 빈 키는 createHmac이 정상 수용하므로 — 서명 자체를 차단한다
    throw new Error("state secret is required");
  }
  return createHmac("sha256", secret)
    .update(`${p.orderId}.${p.attemptId}.${p.nonce}.${p.expiresAt}`)
    .digest("hex");
}

/** 기안 전에 콜백 검증용 state payload를 만든다 (JSON 문자열) */
export function buildApprovalState(
  p: Omit<ApprovalStatePayload, "expiresAt"> & { expiresAt: Date },
  secret: string,
): string {
  const payload: ApprovalStatePayload = {
    orderId: p.orderId,
    attemptId: p.attemptId,
    nonce: p.nonce,
    expiresAt: p.expiresAt.toISOString(),
  };
  return JSON.stringify({ ...payload, hmac: signState(payload, secret) });
}

export type VerifyStateResult =
  | { valid: true; payload: SignedApprovalState }
  // 서명이 맞지만 만료된 경우만 payload를 돌려준다(내용은 진짜).
  // hmac_mismatch/malformed의 payload는 위변조됐을 수 있어 노출하지 않는다.
  | {
      valid: false;
      reason: "malformed" | "hmac_mismatch" | "unconfigured";
    }
  | { valid: false; reason: "expired"; payload: SignedApprovalState };

/**
 * 콜백 state 검증 — HMAC 일치·만료를 확인한다.
 * nonce 일회성·approvalKey 연결·문서 재조회 대조는 콜백 처리(#12)에서 한다.
 */
export function verifyApprovalState(
  state: string,
  secret: string,
  now = new Date(),
): VerifyStateResult {
  // 비밀키 미설정이면 어떤 state도 통과시키지 않는다 (빈 키 HMAC 위조 차단)
  if (!secret?.trim()) return { valid: false, reason: "unconfigured" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(state);
  } catch {
    return { valid: false, reason: "malformed" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { valid: false, reason: "malformed" };
  }
  const p = parsed as Partial<SignedApprovalState>;
  if (
    typeof p.orderId !== "string" ||
    typeof p.attemptId !== "string" ||
    typeof p.nonce !== "string" ||
    typeof p.expiresAt !== "string" ||
    typeof p.hmac !== "string"
  ) {
    return { valid: false, reason: "malformed" };
  }
  const expect = signState(p as ApprovalStatePayload, secret);
  const a = Buffer.from(expect, "utf8");
  const b = Buffer.from(p.hmac, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: "hmac_mismatch" };
  }
  const exp = Date.parse(p.expiresAt);
  if (Number.isNaN(exp)) return { valid: false, reason: "malformed" };
  if (exp <= now.getTime()) {
    return { valid: false, reason: "expired", payload: p as SignedApprovalState };
  }
  return { valid: true, payload: p as SignedApprovalState };
}

// ---------- 문서 본문 ----------

export interface DocModelOrder {
  orderNo: string | null;
  orderDate: string;
  deliveryDate: string | null;
  currency: string | null;
  totalAmount: number | null;
  slipNo: string | null;
  advanceAmount: number | null;
  advanceRequestDate: string | null;
}

export interface DocModelFactory {
  code: string;
  name: string;
}

export interface DocModelLine {
  sku: string;
  name: string;
  qty: number;
  unitCost: number;
  amount: number;
}

export interface ApprovalDocument {
  subject: string;
  contents: string;
  /** 첨부할 order_files 종류 — null이면 첨부 없음 */
  fileKind: "order_pdf" | "pi" | null;
}

const fmt = (n: number | null | undefined) =>
  n == null ? "-" : n.toLocaleString("ko-KR");

/** 문서 종류별 제목·본문·첨부 규칙 */
export function buildApprovalDocument(
  docType: ApprovalDocType,
  ctx: { order: DocModelOrder; factory: DocModelFactory; lines: DocModelLine[] },
): ApprovalDocument {
  const { order, factory, lines } = ctx;
  const header = [
    `발주번호: ${order.orderNo ?? "-"}`,
    `발주일자: ${order.orderDate}`,
    `공급공장: ${factory.name} (${factory.code})`,
  ];
  if (docType === "order") {
    return {
      subject: `[발주 품의] ${order.orderNo ?? "-"} — ${factory.name}`,
      contents: [
        ...header,
        `납기요청일: ${order.deliveryDate ?? "-"}`,
        `합계금액: ${fmt(order.totalAmount)} ${order.currency ?? ""}`.trim(),
        `ERP 전표: ${order.slipNo ?? "-"}`,
        "",
        "품목:",
        ...lines.map(
          (l) => `- ${l.sku} ${l.name} × ${l.qty} = ${fmt(l.amount)}`,
        ),
        "",
        "첨부: 발주서 PDF",
      ].join("\n"),
      fileKind: "order_pdf",
    };
  }
  if (docType === "pi_seal") {
    return {
      subject: `[PI 명판 날인] ${order.orderNo ?? "-"} — ${factory.name}`,
      contents: [
        ...header,
        `ERP 전표: ${order.slipNo ?? "-"}`,
        "",
        "공장 회신 PI의 명판 날인을 요청한다.",
      ].join("\n"),
      fileKind: "pi",
    };
  }
  return {
    subject: `[선금 지급 요청] ${order.orderNo ?? "-"} — ${factory.name}`,
    contents: [
      ...header,
      `선금 요청액: ${fmt(order.advanceAmount)} ${order.currency ?? ""}`.trim(),
      `선금 요청일: ${order.advanceRequestDate ?? "-"}`,
      `합계금액: ${fmt(order.totalAmount)} ${order.currency ?? ""}`.trim(),
    ].join("\n"),
    fileKind: null,
  };
}

// ---------- 기안 서비스 ----------

interface DocDef {
  allowedFrom: readonly OrderStatus[];
  target: OrderStatus;
  step: FailedStep;
  /** 첨부 필수 여부 — order만 필수(발주서 PDF), pi는 있으면 첨부 */
  fileRequired: boolean;
}

const DOC_DEFS: Record<ApprovalDocType, DocDef> = {
  order: {
    allowedFrom: ["PDF_READY", "APPROVAL_DRAFTED"],
    target: "APPROVAL_DRAFTED",
    step: "APPROVAL_DRAFT",
    fileRequired: true,
  },
  pi_seal: {
    allowedFrom: ["PI_RECEIVED", "SEAL_DRAFTED"],
    target: "SEAL_DRAFTED",
    step: "SEAL_DRAFT",
    fileRequired: false,
  },
  advance: {
    allowedFrom: ["ADVANCE_SCHEDULED", "ADVANCE_DRAFTED"],
    target: "ADVANCE_DRAFTED",
    step: "ADVANCE_DRAFT",
    fileRequired: false,
  },
};

type AttemptRow = typeof schema.approvalAttempts.$inferSelect;
type ReusableAttempt = AttemptRow & {
  approvalId: string;
  popupUrl: string;
  stateExpiresAt: Date;
};

/**
 * 재사용 안전 마진 — 만료 직전 기안을 돌려주면 담당자가 팝업에서 상신하는
 * 동안 state가 만료돼 콜백이 expired로 거부된다. 잔여 시간이 이 값보다
 * 짧으면 새로 기안한다.
 */
const REUSE_BUFFER_MS = 5 * 60_000;

/** 재사용 가능한 활성 기안 — 진행 중 + 팝업 발급 + state 만료까지 여유 있음 */
function isReusableAttempt(
  a: AttemptRow | undefined,
  minExpiryMs: number,
): a is ReusableAttempt {
  return (
    !!a?.approvalId &&
    !!a.popupUrl &&
    (a.status === "drafted" || a.status === "in_progress") &&
    a.stateExpiresAt.getTime() > minExpiryMs
  );
}

/** 기안 호출 전 커밋됐지만 결과가 안 붙은 시도(크래시·롤백 잔여) — 같은 state로 재개 */
function isResumableAttempt(
  a: AttemptRow | undefined,
  minExpiryMs: number,
): a is AttemptRow {
  return (
    !!a &&
    !a.approvalId &&
    a.status === "drafted" &&
    a.stateExpiresAt.getTime() > minExpiryMs
  );
}

/**
 * 실패 마킹을 억제하는 "살아있는 기안" — 하이웍스에 문서가 만들어져 있으면
 * 이 호출의 실패 표시로 성공 건을 덮지 않는다. in_progress는 이미 상신돼
 * 결재선이 도는 중이고 approved는 완료라 state 만료와 무관하게 살아있고,
 * drafted는 콜백이 유효할 state 만료 전까지만 살아있는 걸로 본다.
 */
function isLiveAttempt(a: AttemptRow | undefined): a is ReusableAttempt {
  if (!a?.approvalId || !a.popupUrl) return false;
  if (a.status === "approved" || a.status === "in_progress") return true;
  return a.status === "drafted" && a.stateExpiresAt.getTime() > Date.now();
}

/** 승인 완료된 기안 — 재기안하면 중복 결재 문서가 되므로 기존 건을 돌려준다 */
function isApprovedAttempt(a: AttemptRow | undefined): a is ReusableAttempt {
  return !!a?.approvalId && !!a.popupUrl && a.status === "approved";
}

/**
 * 멱등키 기반 결정론적 attempt UUID — 하이웍스가 idempotency_key로 중복
 * 제거해 기존 문서를 돌려줘도, 그 문서에 심어진 state의 attemptId가
 * 이번 시도 행과 같도록 만든다 (로컬 롤백 후 재기안 케이스).
 */
function deterministicAttemptId(seed: string): string {
  const h = createHmac("sha256", "approval-attempt-id").update(seed).digest("hex");
  const c = h.slice(0, 32).split("");
  c[12] = "4";
  c[16] = ((parseInt(c[16], 16) & 0x3) | 0x8).toString(16);
  return `${c.slice(0, 8).join("")}-${c.slice(8, 12).join("")}-${c
    .slice(12, 16)
    .join("")}-${c.slice(16, 20).join("")}-${c.slice(20, 32).join("")}`;
}

export interface ApprovalDraftOptions {
  /** 콜백 수신 URL — Mock이 전이 시 이 주소로 GET 콜백을 보낸다 */
  callbackUrl: string;
  /** state HMAC 서버 비밀키 */
  stateSecret: string;
  /** 문서 종류별 하이웍스 양식 ID (고객 제공값, 데모는 합성) */
  formIds: Record<ApprovalDocType, string>;
  /** state 만료 시각 — 기본 24시간 */
  stateTtlMs?: number;
}

export interface DraftApprovalResult {
  attemptId: string;
  approvalId: string;
  approvalKey: string;
  popupUrl: string;
  /** true면 기존 기안을 돌려준 것(멱등·동시 호출 패자) */
  reused: boolean;
}

/**
 * 결재 문서를 기안하고 팝업 URL을 돌려준다.
 *
 * 2단계 구조 — ① claim 트랜잭션에서 시도 행(attemptId·nonce·expiresAt)을
 * 먼저 커밋하고, ② finalize 트랜잭션에서 하이웍스 호출·결과 기록·상태 전이를
 * 한다. 시도 행이 커밋으로 남으므로 하이웍스 성공 후 로컬 롤백이 일어나도
 * 재시도가 같은 멱등키·같은 state로 재개돼 서버 중복 제거와 일치한다.
 *
 * (orderId, docType) 단위 advisory 잠금으로 각 단계를 직렬화한다 — 동시
 * 호출의 패자는 잠금 대기 뒤 승자가 커밋한 기안을 보고 수렴해 이중 기안을
 * 막는다. 행 잠금(FOR UPDATE)을 쓰지 않는 이유: 기안 호출 기록
 * (external_calls)이 다른 커넥션에서 purchase_orders FK의 FOR KEY SHARE를
 * 요구해 데드락된다. 64비트 해시(hashtextextended)로 무관한 주문 간
 * 해시 충돌 대기를 줄인다.
 */
export async function draftApproval(
  db: DbLike,
  storage: FileStorage,
  hiworks: HiworksAdapter,
  orderId: string,
  docType: ApprovalDocType,
  opts: ApprovalDraftOptions,
  actorId?: string,
): Promise<DraftApprovalResult> {
  const def = DOC_DEFS[docType];
  if (!opts.stateSecret?.trim()) {
    throw new Error("stateSecret is required — 빈 비밀키로는 state를 서명하지 않는다");
  }
  if (!opts.formIds[docType]) {
    throw new Error(`form id not configured for ${docType}`);
  }
  const lockSql = sql`select pg_advisory_xact_lock(hashtextextended(${orderId} || ':' || ${docType}, 0))`;
  const ttlMs = opts.stateTtlMs ?? 24 * 60 * 60_000;
  // 재사용 마진은 TTL의 절반을 넘지 않게 클램프 — TTL이 짧아도 재사용 경로가
  // 죽지 않는다
  const bufferMs = Math.min(REUSE_BUFFER_MS, Math.max(1_000, ttlMs / 2));
  const minExpiry = () => Date.now() + bufferMs;
  const latestAttempt = (tx: DbLike) =>
    tx
      .select()
      .from(schema.approvalAttempts)
      .where(
        and(
          eq(schema.approvalAttempts.orderId, orderId),
          eq(schema.approvalAttempts.docType, docType),
        ),
      )
      .orderBy(desc(schema.approvalAttempts.attemptNo))
      .limit(1)
      .then((r) => r[0]);
  let pastChecks = false;
  try {
    // 1) claim — 시도 행을 외부 호출 전에 커밋한다 (재개 가능 단위).
    //    잠금 안에서는 DB 읽기만 한다 — 파일 읽기·HTTP는 잠금 밖.
    const claim = await db.transaction(async (tx) => {
      await tx.execute(lockSql);
      const [order] = await tx
        .select()
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId))
        .limit(1);
      if (!order) throw new Error(`order not found: ${orderId}`);

      const latest = await latestAttempt(tx as DbLike);

      // 진행 중이고 state가 충분히 유효한 기안이 있으면 같은 팝업을 돌려준다.
      // 이미 승인된 기안도 새 문서를 만들지 않는다. rejected/canceled/deleted
      // 문서와 만료(임박) 기안만 재기안한다
      if (
        isReusableAttempt(latest, minExpiry()) ||
        isApprovedAttempt(latest)
      ) {
        // 기안이 남아 있는데 이전 실패 표시만 남은 건은 정리한다
        if (order.failedStep === def.step) {
          await tx
            .update(schema.purchaseOrders)
            .set({ failedStep: null, lastError: null, updatedAt: new Date() })
            .where(eq(schema.purchaseOrders.id, orderId));
        }
        return { kind: "reused" as const, attempt: latest };
      }

      if (!def.allowedFrom.includes(order.status)) {
        throw new InvalidTransitionError(order.status, def.target);
      }
      if (!order.orderNo) {
        // PDF_READY 이후에는 확인 시점에 채번되지만 방어한다
        throw new Error("발주번호가 없는 건은 기안할 수 없다");
      }
      pastChecks = true;

      const [factory] = await tx
        .select()
        .from(schema.factories)
        .where(eq(schema.factories.id, order.factoryId))
        .limit(1);
      if (!factory) throw new Error(`factory not found: ${order.factoryId}`);
      const lines = await tx
        .select({
          sku: schema.items.sku,
          name: schema.items.name,
          qty: schema.orderLines.finalQty,
          unitCost: schema.orderLines.unitCost,
          amount: schema.orderLines.lineAmount,
        })
        .from(schema.orderLines)
        .innerJoin(schema.items, eq(schema.orderLines.itemId, schema.items.id))
        .where(eq(schema.orderLines.orderId, orderId))
        .orderBy(asc(schema.orderLines.createdAt), asc(schema.orderLines.id));

      const doc = buildApprovalDocument(docType, { order, factory, lines });

      // 첨부 파일 레코드 — order는 발주서 PDF 필수, pi_seal은 있으면 첨부.
      // 파일 본문 읽기는 잠금 밖(외부 저장소 지연이 잠금을 물리지 않게)
      let fileRow: typeof schema.orderFiles.$inferSelect | undefined;
      if (doc.fileKind) {
        fileRow = await tx
          .select()
          .from(schema.orderFiles)
          .where(
            and(
              eq(schema.orderFiles.orderId, orderId),
              eq(schema.orderFiles.kind, doc.fileKind),
            ),
          )
          .orderBy(desc(schema.orderFiles.createdAt))
          .limit(1)
          .then((r) => r[0]);
        if (!fileRow && def.fileRequired) {
          throw new Error(
            `기안 첨부 파일이 없다 (kind=${doc.fileKind}) — 먼저 발주서 PDF를 생성할 것`,
          );
        }
      }

      // 커밋됐지만 기안 결과가 안 붙은 시도(호출 중 크래시·롤백 잔여)는 같은
      // 멱등키·같은 state로 재개한다 — 서버가 문서를 이미 만들었어도 콜백
      // state와 이 행이 일치한다. 만료된 pending 시도는 새 attempt로 넘긴다.
      const resumable = isResumableAttempt(latest, minExpiry())
        ? latest
        : undefined;
      const attemptNo = resumable?.attemptNo ?? (latest?.attemptNo ?? 0) + 1;
      const idemKey = `approval-draft-${orderId}-${docType}-${attemptNo}`;
      const attempt =
        resumable ??
        (
          await tx
            .insert(schema.approvalAttempts)
            .values({
              id: deterministicAttemptId(idemKey),
              orderId,
              docType,
              attemptNo,
              stateNonce: createHmac("sha256", opts.stateSecret)
                .update(`approval-state-nonce:${idemKey}`)
                .digest("hex"),
              stateExpiresAt: new Date(Date.now() + ttlMs),
              status: "drafted",
            })
            .returning()
        )[0];
      const state = buildApprovalState(
        {
          orderId,
          attemptId: attempt.id,
          nonce: attempt.stateNonce,
          expiresAt: attempt.stateExpiresAt,
        },
        opts.stateSecret,
      );
      return {
        kind: "draft" as const,
        attempt,
        state,
        idemKey,
        doc,
        fileRow,
        hadFailedStep: order.failedStep === def.step,
      };
    });
    if (claim.kind === "reused") {
      const a = claim.attempt;
      return {
        attemptId: a.id,
        approvalId: a.approvalId,
        approvalKey: a.approvalKey ?? "",
        popupUrl: a.popupUrl,
        reused: true,
      };
    }

    // 2) 외부 호출 — 트랜잭션·잠금 밖. 호출 중 커넥션을 점유하지 않으므로
    //    external_calls 기록(다른 커넥션)과 풀을 두고 상호 대기하지 않는다.
    const files: HiworksFile[] = [];
    if (claim.fileRow) {
      const buf = await storage.get(claim.fileRow.s3Key);
      files.push({
        name: claim.fileRow.fileName,
        contentType: claim.fileRow.fileName.toLowerCase().endsWith(".pdf")
          ? "application/pdf"
          : "application/octet-stream",
        base64: buf.toString("base64"),
      });
    }
    const res = await hiworks.draftDocument(
      {
        formId: opts.formIds[docType],
        subject: claim.doc.subject,
        contents: claim.doc.contents,
        callbackUrl: opts.callbackUrl,
        state: claim.state,
        files: files.length ? files : undefined,
      },
      {
        operation: `approval.draft.${docType}`,
        correlationId: `draft-${claim.attempt.id}`,
        // 재시도 간에도 같은 키 — 서버가 중복 제거를 지원하면 재기안이 안전하다
        idempotencyKey: claim.idemKey,
        orderId,
      },
    );

    // 3) finalize — 결과 기록·상태 전이. 잠금 사이에 다른 호출이 같은 시도를
    //    완료했거나 새 시도를 완료했을 수 있으니 최신 행을 다시 확인한다.
    return await db.transaction(async (tx) => {
      await tx.execute(lockSql);
      // 원격 응답을 우리 시도 행에 연결 — 형제 호출이 같은 행을 먼저 채웠으면
      // 그 값을 유지한다 (둘 다 같은 멱등키·state로 보냈으므로 어떤 응답이든 유효)
      await tx
        .update(schema.approvalAttempts)
        .set({
          approvalId: res.approvalId,
          approvalKey: res.approvalKey,
          popupUrl: res.popupUrl,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.approvalAttempts.id, claim.attempt.id),
            isNull(schema.approvalAttempts.approvalId),
          ),
        );
      const latest = await latestAttempt(tx as DbLike);
      if (!isLiveAttempt(latest)) {
        // 최신이 살아있지 않다 — 우리 시도가 만료·교체됐다. 재기안으로
        throw new Error("기안 시도가 만료·교체됐다 — 재기안이 필요하다");
      }
      if (latest.id !== claim.attempt.id) {
        // 형제 호출이 만든 최신 기안으로 수렴. 우리가 만든 원격 문서는
        // 우리 시도 행에 기록돼 남는다(고아 문서 추적)
        return {
          attemptId: latest.id,
          approvalId: latest.approvalId,
          approvalKey: latest.approvalKey ?? "",
          popupUrl: latest.popupUrl,
          reused: true,
        };
      }
      // 우리 시도가 최신 완료 — 상태 전이는 허용 상태일 때만
      // (claim~finalize 사이에 취소·진행된 주문을 되돌리지 않는다)
      const moved = await tx
        .update(schema.purchaseOrders)
        .set({
          status: def.target,
          failedStep: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.purchaseOrders.id, orderId),
            inArray(schema.purchaseOrders.status, [...def.allowedFrom]),
          ),
        )
        .returning({ id: schema.purchaseOrders.id });
      if (!moved.length) {
        throw new Error(`order status moved during draft: ${orderId}`);
      }

      if (claim.hadFailedStep) {
        await recordAudit(tx, {
          orderId,
          actorId,
          action: "step.retried",
          detail: { step: def.step },
        });
      }
      await recordAudit(tx, {
        orderId,
        actorId,
        action: "approval.drafted",
        detail: {
          docType,
          attemptId: latest.id,
          attemptNo: latest.attemptNo,
          approvalId: latest.approvalId,
        },
      });
      return {
        attemptId: latest.id,
        approvalId: latest.approvalId,
        approvalKey: latest.approvalKey ?? "",
        popupUrl: latest.popupUrl,
        reused: false,
      };
    });
  } catch (e) {
    // 검증 이전 오류(없는 주문·상태 불일치)는 단계 실패가 아니다 — 그대로 전파.
    // 검증 이후(데이터 준비·하이웍스 호출) 실패는 실패 단계를 보존한다.
    if (!pastChecks) throw e;
    const message = e instanceof Error ? e.message : String(e);
    // 늦은 실패 기록 — 같은 advisory 잠금 아래에서 판단·기록한다.
    // 진행 중인 다른 기안 호출이 커밋될 때까지 잠금 대기 → 그 결과(유효한
    // 활성 기안)를 본 뒤에야 실패 표시 여부를 결정해 성공 건을 덮지 않는다.
    let sibling: AttemptRow | undefined;
    try {
      sibling = await db.transaction(async (tx) => {
        await tx.execute(lockSql);
        const latest = await tx
          .select()
          .from(schema.approvalAttempts)
          .where(
            and(
              eq(schema.approvalAttempts.orderId, orderId),
              eq(schema.approvalAttempts.docType, docType),
            ),
          )
          .orderBy(desc(schema.approvalAttempts.attemptNo))
          .limit(1)
          .then((r) => r[0]);
        // 살아있는 기안이 있으면(다른 흐름이 성공 — in_progress는 이미 상신돼
        // 결재선이 도는 중이고 approved는 완료) 실패를 찍지 않고 그 기안을
        // 호출자에게 돌려준다. state 만료 여부와 무관하게 판단한다
        if (isLiveAttempt(latest)) {
          return latest;
        }
        const marked = await tx
          .update(schema.purchaseOrders)
          .set({
            failedStep: def.step,
            lastError: message,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.purchaseOrders.id, orderId),
              // 허용 상태일 때만 실패 표시 — 이미 진행된 건을 덮지 않는다
              inArray(schema.purchaseOrders.status, [...def.allowedFrom]),
            ),
          )
          .returning({ id: schema.purchaseOrders.id });
        if (marked.length > 0) {
          await recordAudit(tx, {
            orderId,
            actorId,
            action: "approval.draft_failed",
            detail: { docType, step: def.step, error: message.slice(0, 500) },
          });
        }
        return undefined;
      });
    } catch (markErr) {
      // 실패 기록 자체가 실패해도 원본 오류는 반드시 호출자에게 전달한다
      console.error(
        `approval draft failure marking failed (order=${orderId}, ${docType}):`,
        markErr,
      );
    }
    if (sibling?.approvalId && sibling.popupUrl) {
      return {
        attemptId: sibling.id,
        approvalId: sibling.approvalId,
        approvalKey: sibling.approvalKey ?? "",
        popupUrl: sibling.popupUrl,
        reused: true,
      };
    }
    throw e;
  }
}
