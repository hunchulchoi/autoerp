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
 * - 동시 호출은 (주문, 문서종류) advisory 잠금 + 시도 행 리스로 수렴한다 —
 *   패자는 승자의 기안을 그대로 돌려받아 하이웍스 문서가 이중 생성되지
 *   않는다. 리스 소유권은 leaseToken으로 확인한다.
 */
import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import type { ApprovalDocType } from "../db/schema";
import {
  InvalidTransitionError,
  type FailedStep,
  type OrderStatus,
} from "./order-state";
import { recordAudit } from "./audit";
import { summarize } from "./external-call";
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
  /** 첨부 필수 여부 — order(발주서 PDF)·pi_seal(날인 대상 PI)은 필수,
   *  advance는 첨부 없음 */
  fileRequired: boolean;
  /** 첨부로 찾는 order_files.kind — 스냅샷 첨부의 최신성 검사에도 쓴다 */
  fileKind: "order_pdf" | "pi" | null;
}

const DOC_DEFS: Record<ApprovalDocType, DocDef> = {
  order: {
    // 반려 후 재기안(반려 → 동일 문서 타입 재상신)도 허용
    allowedFrom: ["PDF_READY", "APPROVAL_DRAFTED", "APPROVAL_REJECTED"],
    target: "APPROVAL_DRAFTED",
    step: "APPROVAL_DRAFT",
    fileRequired: true,
    fileKind: "order_pdf",
  },
  pi_seal: {
    allowedFrom: ["PI_RECEIVED", "SEAL_DRAFTED", "SEAL_REJECTED"],
    target: "SEAL_DRAFTED",
    step: "SEAL_DRAFT",
    // PI가 날인 대상 문서 — 없이 기안하면 결재자가 볼 문서가 없는 빈
    // 날인 요청이 되므로 필수다
    fileRequired: true,
    fileKind: "pi",
  },
  advance: {
    allowedFrom: ["ADVANCE_SCHEDULED", "ADVANCE_DRAFTED", "ADVANCE_REJECTED"],
    target: "ADVANCE_DRAFTED",
    step: "ADVANCE_DRAFT",
    fileRequired: false,
    fileKind: null,
  },
};

type AttemptRow = typeof schema.approvalAttempts.$inferSelect;
/** 시도 행에 보존하는 기안 요청 스냅샷 — 재개·인계가 같은 본문·첨부를
 *  재사용하게 해 같은 멱등키에 다른 본문이 나가는 걸 막는다 */
interface DraftRequestSnapshot {
  subject: string;
  contents: string;
  formId: string;
  callbackUrl: string;
  file?: { s3Key: string; fileName: string } | null;
}

/** 저장된 스냅샷이 재개에 필요한 요청 전체를 담고 있는지 확인한다 —
 *  형식이 다른 옛 스냅샷(필드 누락)은 재개하면 같은 멱등키에 다른 요청이
 *  나가므로 인정하지 않는다 */
function asRequestSnapshot(v: unknown): DraftRequestSnapshot | undefined {
  if (!v || typeof v !== "object") return undefined;
  const s = v as Record<string, unknown>;
  // 빈 문자열도 거부한다 — 빈 form_id·빈 저장 키의 스냅샷을 재개하면 같은
  // 멱등키에 무의미한 요청이 나가고 명시적 재시도도 같은 실패를 반복한다
  const filled = (x: unknown): x is string =>
    typeof x === "string" && x.trim().length > 0;
  if (
    !filled(s.subject) ||
    !filled(s.contents) ||
    !filled(s.formId) ||
    !filled(s.callbackUrl)
  ) {
    return undefined;
  }
  const f = s.file;
  // file 키가 있으면 온전한 객체여야 한다 — s3Key·fileName이 빠진 깨진
  // 첨부를 file:null로 뭉개 재개하면 원래 첨부가 있던 요청과 같은 멱등키에
  // 첨부 없는 본문이 나간다
  if (f !== null && f !== undefined) {
    const fo = f as { s3Key?: unknown; fileName?: unknown };
    if (
      typeof f !== "object" ||
      !filled(fo.s3Key) ||
      !filled(fo.fileName)
    ) {
      return undefined;
    }
    return {
      subject: s.subject,
      contents: s.contents,
      formId: s.formId,
      callbackUrl: s.callbackUrl,
      file: { s3Key: fo.s3Key, fileName: fo.fileName },
    };
  }
  return {
    subject: s.subject,
    contents: s.contents,
    formId: s.formId,
    callbackUrl: s.callbackUrl,
    file: null,
  };
}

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

/** 진행 중인 형제 기안의 완료를 기다리는 폴링 간격 */
const INFLIGHT_POLL_MS = 400;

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
    a.stateExpiresAt.getTime() > minExpiryMs &&
    // 리스가 살아있는 행은 재개 대상이 아니다 — inflight 판정과 의미가
    // 겹치지 않게 여기서도 잘라 둔다(호출부 가드 순서에 의존하지 않게)
    (!a.leaseExpiresAt || a.leaseExpiresAt.getTime() <= Date.now())
  );
}

/**
 * 이미 하이웍스에 상신·완료된 기안 — state 만료와 무관하게 재기안하지 않고
 * 기존 결과를 돌려준다(in_progress는 결재선이 도는 중, approved는 완료).
 */
function isSubmittedAttempt(a: AttemptRow | undefined): a is ReusableAttempt {
  return (
    !!a?.approvalId &&
    !!a.popupUrl &&
    (a.status === "in_progress" || a.status === "approved")
  );
}

/**
 * 다른 호출이 지금 기안 HTTP를 치는 중인 pending 시도 — 리스가 유효하면
 * 재개하지 않고 완료를 기다린다. 멱등키를 무시하는 서버에서도 이중 기안을
 * 막는 장치다(형제가 죽으면 리스 만료 후 재개).
 */
function isInflightAttempt(
  a: AttemptRow | undefined,
): a is AttemptRow & { leaseExpiresAt: Date } {
  return (
    !!a &&
    !a.approvalId &&
    a.status === "drafted" &&
    !!a.leaseExpiresAt &&
    a.leaseExpiresAt.getTime() > Date.now()
  );
}

/**
 * 리스가 방금 만료된 pending 시도 — 소유자가 죽은 것인지, 응답을 받고
 * 마킹·finalize로 가는 중인지 구별할 수 없다. 만료 후 유예 시간 동안은
 * 여전히 "진행 중"으로 취급해 재인계·재전송을 막는다(소유자의 사후
 * 부기(external_calls 기록·실패 마킹) 지연을 흡수한다). 유예가 지나도
 * 결과가 없으면 죽은 것으로 본다 — 단, 그 시도를 기다렸던 호출은
 * 재전송하지 않고 "결과 불명"으로 끝낸다.
 */
function isRecentlyExpiredAttempt(
  a: AttemptRow | undefined,
  graceMs: number,
): boolean {
  const leaseEnd = a?.leaseExpiresAt?.getTime();
  return (
    !!a &&
    !a.approvalId &&
    !a.lastError &&
    a.status === "drafted" &&
    !!leaseEnd &&
    leaseEnd <= Date.now() &&
    leaseEnd + graceMs > Date.now()
  );
}

/**
 * 채택되지 않고 버려지는 원격 문서를 고아로 추적한다 — 하이웍스에 남은
 * 문서는 수동 취소가 필요하다. 대상은 `approvalId`가 붙은 `drafted`
 * 시도뿐이다(상신·승인 문서는 결재선이 도는 중이고, 반려·취소·삭제된
 * 문서는 원격에서 이미 종결됐다). state가 만료된 drafted도 원격에는
 * 문서가 남아 있으므로 대상에 포함한다.
 * `adoptedId`는 이번에 결과로 채택한 문서 — 채택된 문서를 "취소 대상"으로
 * 잘못 기록하지 않기 위함이다. 채택이 확정되면(adoptedId 있음) 나머지
 * 원격 문서는 전부 폐기되므로 살아있는 문서도 대상에 포함한다.
 * 채택 문서가 아직 없으면(adoptedId 없음) 채택 가능성이 남은 문서는 뒤
 * 호출이 수렴해 채택할 수 있으므로 제외하고, 채택이 확정 불가능한
 * 문서만 기록한다 — state가 완전히 만료된 drafted는 사용자 상신 시에도
 * 콜백이 expired로 거절해 채택될 수 없다. 만료 "임박"은 여기서 dead가
 * 아니다 — 팝업을 연 사용자가 버퍼 안에 상신하면 in_progress로 전이돼
 * 정상 채택될 수 있으므로, 미리 고아로 찍으면 채택된 문서에 "수동 취소
 * 대상" 감사가 남는 모순이 생긴다
 * 같은 approvalId의 고아 감사는 중복하지 않는다. 반드시 advisory 잠금을
 * 잡은 트랜잭션 안에서 호출할 것.
 */
async function orphanAbandonedDocs(
  q: DbLike,
  orderId: string,
  docType: ApprovalDocType,
  adoptedId: string | null | undefined,
  actorId?: string,
): Promise<void> {
  const rows = await q
    .select()
    .from(schema.approvalAttempts)
    .where(
      and(
        eq(schema.approvalAttempts.orderId, orderId),
        eq(schema.approvalAttempts.docType, docType),
      ),
    );
  const abandoned = rows.filter(
    (a) =>
      a.approvalId &&
      a.status === "drafted" &&
      a.approvalId !== adoptedId &&
      // 채택 전인데 아직 채택 가능한 문서는 뒤 호출이 채택할 수 있다 —
      // 지금 "수동 취소 대상"으로 남기면 채택된 문서와 모순된다.
      // 임박이 아니라 완전 만료(stateExpiresAt <= now)만 dead다 — 임박
      // 문서는 사용자 상신으로 in_progress가 돼 채택될 수 있다
      (adoptedId != null ||
        !(isReusableAttempt(a, Date.now()) || isSubmittedAttempt(a))),
  );
  if (abandoned.length === 0) return;
  const logged = await q
    .select({ detail: schema.auditLogs.detail })
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.orderId, orderId),
        eq(schema.auditLogs.action, "approval.draft_orphan"),
      ),
    );
  const seen = new Set(
    logged.map(
      (r) => (r.detail as { approvalId?: string } | null)?.approvalId,
    ),
  );
  for (const a of abandoned) {
    if (!a.approvalId || seen.has(a.approvalId)) continue;
    seen.add(a.approvalId);
    await recordAudit(q, {
      orderId,
      actorId,
      action: "approval.draft_orphan",
      detail: {
        docType,
        attemptId: a.id,
        // 채택되지 않고 원격에만 남은 문서 — 수동 취소 대상
        approvalId: a.approvalId,
      },
    });
  }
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
  /**
   * 진행 중인 기안 호출의 리스(ms) — 기안 최대 시간(fetchTimeout×재시도+
   * Retry-After 대기+첨부 읽기)보다 길어야 한다. 기본 180초. 이 시간 동안
   * 다른 호출은 같은 시도를 재개하지 않고 완료를 기다린다
   */
  draftLeaseMs?: number;
  /** 첨부 파일 읽기 상한(ms) — 리스 안에 무제한 대기를 넣지 않는다. 기본 30초 */
  storageTimeoutMs?: number;
  /**
   * 리스 만료 후 재인계 유예(ms) — 소유자가 응답을 받고 마킹 중인 창을
   * 흡수한다. 이 시간이 지난 pending 시도만 새 호출이 재개한다(그 시도를
   * 기다린 호출은 재전송하지 않고 "결과 불명"으로 끝낸다). 기본 30초.
   */
  reclaimGraceMs?: number;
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
 * 3단계 구조 — ① claim 트랜잭션에서 시도 행(attemptId·nonce·expiresAt·리스)을
 * 먼저 커밋하고, ② 하이웍스 호출은 잠금·DB 커넥션 없이 보낸 뒤,
 * ③ finalize 트랜잭션에서 결과 기록·상태 전이를 한다.
 * - 시도 행이 커밋으로 남으므로 하이웍스 성공 후 로컬 실패가 일어나도 재시도가
 *   같은 멱등키·같은 state로 재개돼 서버 중복 제거와 일치한다.
 * - HTTP를 트랜잭션 밖으로 뺀 이유: 잠금 안에서 HTTP를 기다리면 호출 기록
 *   (external_calls insert)이 같은 풀의 다른 커넥션을 필요로 해 풀 고갈
 *   데드락이 생긴다.
 * - 진행 중인 시도는 `leaseExpiresAt` 리스로 보호한다 — 리스가 유효한 동안
 *   다른 호출은 재개하지 않고 완료를 폴링한다. 멱등키를 무시하는 서버에서도
 *   이중 기안을 막는다. 형제 호출이 죽으면 리스 만료 후 재개한다.
 *
 * (orderId, docType) 단위 advisory 잠금으로 claim·finalize를 각각 직렬화한다.
 * 행 잠금(FOR UPDATE)을 쓰지 않는 이유: 기안 호출 기록(external_calls)이
 * 다른 커넥션에서 purchase_orders FK의 FOR KEY SHARE를 요구해 데드락된다.
 * 64비트 해시(hashtextextended)로 무관한 주문 간 해시 충돌 대기를 줄인다.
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
  // 진행 중 호출의 리스 — 기안 HTTP 최대 시간(fetchTimeout×재시도+Retry-After
  // 대기+첨부 읽기 상한, 최악 ~135초)보다 길게 둔다 — 짧으면 진행 중인 호출을
  // 형제가 재인계해 이중 POST가 나간다. 형제가 죽었을 때만 만료까지 기다렸다가
  // 재개한다
  const leaseMs = opts.draftLeaseMs ?? 180_000;
  // 리스 만료 직후의 재인계 유예 — 소유자의 사후 부기(external_calls 기록·
  // 실패 마킹)가 리스보다 늦을 수 있어 만료 직후 재전송을 막는다
  const reclaimGraceMs = opts.reclaimGraceMs ?? 30_000;
  // 리스가 0 이하로 깎이면 첫 POST가 진행 중인데도 시도 행이 생성 즉시
  // 만료돼 다음 호출이 같은 멱등키로 재인계·재전송한다(이중 기안) —
  // 설정 오류는 빠르게 실패시킨다. 리스는 기안 HTTP 최대 시간보다 길어야
  // 한다(옵션 주석 참조)
  if (!(leaseMs > 0) || !(reclaimGraceMs >= 0)) {
    throw new Error(
      "draftLeaseMs는 0보다 크고 reclaimGraceMs는 0 이상이어야 한다",
    );
  }
  const latestAttempt = (q: DbLike) =>
    q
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
  // 최신 행이 아니어도 채택 가능한 기안을 찾는다 — 이전 소유자의 늦은 응답이
  // 옛 행에 문서를 연결한 경우를 최신 행만 보고 놓치지 않기 위함.
  // "채택 가능"은 재사용 규칙과 같다 — 만료 임박(재사용 버퍼 이내) 문서는
  // 담당자에게 돌려줘도 상신 시 콜백이 거부되므로 수렴 대상이 아니다.
  // attemptNo DESC로 스캔해 채택 가능한 문서가 여러 개면 가장 새 것으로
  // 수렴한다
  const findLiveAttempt = (q: DbLike) =>
    q
      .select()
      .from(schema.approvalAttempts)
      .where(
        and(
          eq(schema.approvalAttempts.orderId, orderId),
          eq(schema.approvalAttempts.docType, docType),
        ),
      )
      .orderBy(desc(schema.approvalAttempts.attemptNo))
      .then((rows) =>
        rows.find(
          (a) =>
            isReusableAttempt(a, minExpiry()) || isSubmittedAttempt(a),
        ),
      );
  const toResult = (
    a: ReusableAttempt,
    reused: boolean,
  ): DraftApprovalResult => ({
    attemptId: a.id,
    approvalId: a.approvalId,
    approvalKey: a.approvalKey ?? "",
    popupUrl: a.popupUrl,
    reused,
  });
  /**
   * 완료된 기안의 지연 부기 — 잔존 실패 표시 정리·allowedFrom 전이·누락된
   * approval.drafted 감사 보충. claim의 재사용 경로와 catch의 live 수렴이
   * 같이 쓴다 — ③a(연결)만 커밋되고 ③b가 롤백된 건을 여기서 회복한다.
   * advisory 잠금 아래에서 확인·기록하므로 완료자의 ③b와 직렬화돼 중복되지
   * 않는다
   */
  const finishReusedAttempt = async (
    q: DbLike,
    ord: typeof schema.purchaseOrders.$inferSelect,
    att: ReusableAttempt,
  ) => {
    // 기안이 남아 있는데 이전 실패 표시만 남은 건은 정리한다
    if (ord.failedStep === def.step) {
      await q
        .update(schema.purchaseOrders)
        .set({ failedStep: null, lastError: null, updatedAt: new Date() })
        .where(eq(schema.purchaseOrders.id, orderId));
    }
    // finalize 전이가 실패해 allowedFrom에 머문 건은 여기서 복구한다
    // (이미 진행된 상태는 가드가 막는다)
    const moved = await q
      .update(schema.purchaseOrders)
      .set({ status: def.target, updatedAt: new Date() })
      .where(
        and(
          eq(schema.purchaseOrders.id, orderId),
          inArray(schema.purchaseOrders.status, [...def.allowedFrom]),
        ),
      )
      .returning({ id: schema.purchaseOrders.id });
    // 누락된 approval.drafted 감사는 전이 성공 여부와 무관하게 보충한다 —
    // ③b 롤백으로 연결만 남은 건이 CANCELED 등으로 이동했어도 기안 이력은
    // 남아야 한다
    const draftedLogs = await q
      .select({ detail: schema.auditLogs.detail })
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.orderId, orderId),
          eq(schema.auditLogs.action, "approval.drafted"),
        ),
      );
    const logged = draftedLogs.some(
      (a) =>
        (a.detail as { attemptId?: string } | null)?.attemptId === att.id,
    );
    if (!logged) {
      await recordAudit(q, {
        orderId,
        actorId,
        action: "approval.drafted",
        detail: {
          docType,
          attemptId: att.id,
          attemptNo: att.attemptNo,
          approvalId: att.approvalId,
          recovered: true,
          statusSkipped: moved.length === 0 || undefined,
        },
      });
    }
    // 이 문서를 채택하는 순간 다른 시도에 연결된 채 버려지는 문서는
    // 고아로 추적한다 — 대기·재-claim을 거쳐 채택이 확정된 뒤에 기록하므로
    // 나중에 채택될 문서를 "수동 취소 대상"으로 잘못 남기지 않는다
    await orphanAbandonedDocs(
      q,
      orderId,
      docType,
      att.approvalId,
      actorId,
    );
  };
  /** 외부 저장소 읽기 상한 — 리스가 커버하는 작업에 무제한 대기를 넣지 않는다 */
  const withTimeout = <T>(p: Promise<T>, ms: number, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
      p.finally(() => clearTimeout(timer)),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`${label} timeout`)), ms);
      }),
    ]);
  };

  /**
   * 형제 호출이 끝날 때까지 폴링한다 — 완료·실패·행 교체·데드라인이면
   * 돌아가 재-claim이 수렴·복구·"결과 불명" 판정을 한다(성공 기안을 여기서
   * 바로 돌려주면 전이·감사 복구를 건너뛰므로 항상 재-claim으로 돌아간다).
   * 형제 호출이 실패로 끝났으면(last_error) 같은 오류를 던진다 — 원격 문서
   * 생성 여부가 불명한 비멱등 POST를 대기자가 자동 재전송하지 않는다.
   * 리스가 만료돼도 유예(reclaimGraceMs) 동안은 형제의 사후 부기일 수
   * 있어 계속 기다린다.
   */
  const waitSibling = async (attemptId: string): Promise<void> => {
    const deadline = Date.now() + leaseMs * 3;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, INFLIGHT_POLL_MS));
      const cur = await latestAttempt(db);
      if (!cur || cur.id !== attemptId) return; // 행 교체 → 재-claim
      if (cur.approvalId && cur.popupUrl) return; // 완료 → 재-claim이 수렴·복구
      // 형제 실패도 재-claim이 판정한다 — 여기서 던지면 옛 행에 늦게 연결된
      // 살아있는 문서(우리 응답 등)를 수렴할 기회를 잃는다. 재-claim은 live
      // 문서가 있으면 수렴하고, 없으면 waitedAttemptId 가드가 같은 오류를
      // 던진다
      if (cur.lastError) return;
      // 리스 유효·유예 중이면 계속 기다리고, 유예도 지나면 재-claim이
      // "결과 불명"으로 끝낸다
      if (
        !isInflightAttempt(cur) &&
        !isRecentlyExpiredAttempt(cur, reclaimGraceMs)
      ) {
        return;
      }
    }
  };

  let pastChecks = false;
  // catch가 내 시도·내 리스와 진행 중인 형제 시도를 구별하는 데 쓴다
  let claimAttemptId: string | undefined;
  let claimLeaseToken: string | undefined;
  // 이 호출이 완료를 기다린 시도 — 그 시도가 실패로 끝났음을 재-claim에서
  // 발견하면 같은 오류를 던진다(대기자의 자동 재전송 금지)
  let waitedAttemptId: string | undefined;
  // 대기 종결 던지기로 나가는 중 — catch가 대기 중 죽은 문서의 고아 추적을
  // 별도 트랜잭션으로 처리하게 한다(claim 트랜잭션에 넣으면 롤백된다)
  let waitedSettle = false;
  try {
    for (;;) {
      // 반복 간 컨텍스트 누수 방지 — 대기 후 재-claim이 던진 오류(결과 불명·
      // 형제 실패 전파)는 이 호출의 실패 부기 대상이 아니다
      pastChecks = false;
      claimAttemptId = undefined;
      claimLeaseToken = undefined;
      // ① claim — 시도 행을 외부 호출 전에 커밋한다(재개 가능 단위).
      //    잠금 안에서는 DB 읽기·시도 행 기록만 한다 — 파일 읽기·HTTP는 잠금 밖.
      const claim = await db.transaction(async (tx) => {
        await tx.execute(lockSql);
        const [order] = await tx
          .select()
          .from(schema.purchaseOrders)
          .where(eq(schema.purchaseOrders.id, orderId))
          .limit(1);
        if (!order) throw new Error(`order not found: ${orderId}`);

        const latest = await latestAttempt(tx as DbLike);

        // 재사용 가능한 시도의 결과 반환 — 잔존 실패 표시 정리·finalize 전이
        // 복구·누락 감사 보충까지 여기서 한다(완료자의 ③b와 잠금 아래에서
        // 직렬화되므로 감사가 중복되지 않는다)
        const finishReused = async (att: ReusableAttempt) => {
          await finishReusedAttempt(tx as DbLike, order, att);
          return { kind: "reused" as const, attempt: att };
        };

        // 진행 중이고 state가 충분히 유효한 기안이 있으면 같은 팝업을 돌려준다.
        // 이미 상신(in_progress)·승인(approved)된 기안은 state 만료와 무관하게
        // 새 문서를 만들지 않는다. rejected/canceled/deleted 문서와
        // 만료(임박)한 drafted 기안만 재기안한다
        if (
          isReusableAttempt(latest, minExpiry()) ||
          isSubmittedAttempt(latest)
        ) {
          return finishReused(latest);
        }

        if (!def.allowedFrom.includes(order.status)) {
          throw new InvalidTransitionError(order.status, def.target);
        }
        if (!order.orderNo) {
          // PDF_READY 이후에는 확인 시점에 채번되지만 방어한다
          throw new Error("발주번호가 없는 건은 기안할 수 없다");
        }

        // 다른 호출이 지금 기안 HTTP를 치는 중(리스 유효)이면 잠금을 풀고
        // 밖에서 완료를 기다린다 — 멱등키를 무시하는 서버의 이중 기안 방지.
        // 리스가 방금 만료됐어도 유예 동안은 소유자의 사후 부기(호출 기록·
        // 실패 마킹)이 진행 중일 수 있어 기다린다. 진행 중 시도가 있을 때
        // 옛 행의 문서로 성급히 수렴하지 않는다 — 진행 중 시도가 성공하면
        // 그 새 문서가 채택되고 옛 문서는 고아가 되므로, 채택될 문서를
        // 담당자에게 돌려주면 안 된다
        if (
          isInflightAttempt(latest) ||
          isRecentlyExpiredAttempt(latest, reclaimGraceMs)
        ) {
          // 기다리던 시도가 진행 중인 새 attempt로 교체됐다 — 새 시도를
          // 이어서 기다리기 전에 옛 행의 확정 결과를 먼저 확인한다. 옛 행은
          // 지워지지 않으므로 id로 조회한다 — 확인 없이 넘기면 옛 행의
          // lastError가 새 시도의 "결과 불명"으로 덮인다
          if (waitedAttemptId && latest.id !== waitedAttemptId) {
            const prev = await tx
              .select()
              .from(schema.approvalAttempts)
              .where(eq(schema.approvalAttempts.id, waitedAttemptId))
              .limit(1)
              .then((r) => r[0]);
            if (
              isReusableAttempt(prev, minExpiry()) ||
              isSubmittedAttempt(prev)
            ) {
              return finishReused(prev);
            }
            if (prev?.approvalId != null) {
              throw new Error(
                `기안 문서(${prev.approvalId})를 재사용할 수 없다(종결 또는 만료) — 명시적 재시도로 재기안할 것`,
              );
            }
            if (prev?.lastError) throw new Error(prev.lastError);
          }
          return { kind: "inflight" as const, attemptId: latest.id };
        }

        // 최신 행이 아니어도 채택 가능한 기안이 있으면 그 결과로 수렴한다 —
        // 최신 행이 pending인 사이에 이전 소유자의 늦은 응답이 옛 행에
        // 문서를 연결하는 경우(행 교체·인계 후 늦은 성공)를 커버한다
        if (
          !isReusableAttempt(latest, minExpiry()) &&
          !isSubmittedAttempt(latest)
        ) {
          const live = await findLiveAttempt(tx as DbLike);
          if (live) return finishReused(live);
        }

        // 이 호출이 기다리던 시도가 결과를 못 남겼다 — 형제의 실패가
        // 확정됐으면(lastError) 그 오류를, 연결도 오류도 없거나(형제가
        // 죽었거나 사후 부기가 유예를 넘김) 시도 행 자체가 더 새 attempt로
        // 교체됐으면 "결과 불명" 오류를 던진다. 기다린 시도에 approvalId가
        // 붙어 있어도 여기까지 왔다는 것은 위의 재사용 경로가 건을 돌려주지
        // 않았다는 뜻 — 문서가 이미 종결(또는 만료 임박)됐으므로 대기자는
        // 새 문서를 만들지 않는다. 대기자는 어떤 경우에도 비멱등 POST를
        // 자동 재전송하지 않는다 — 재기안은 아무것도 기다리지 않은 새
        // 호출(명시적 재시도)만 한다. 이 던지기는 실패 마킹(pastChecks)
        // 이전이다 — 형제의 catch가 이미 표시했거나 표시할 내용을 대기자가
        // 덮지 않는다
        if (waitedAttemptId) {
          // 이 블록은 반드시 throw로 끝난다 — catch가 알 수 있게 표시해,
          // 대기 중 완전 만료한 연결 문서의 고아 추적(채택 경로를 거치지
          // 않고 끝나므로 ③b·finalize 스캔이 없다)을 catch가 처리한다.
          // 여기서는 트랜잭션 안이므로 기록해도 롤백된다
          waitedSettle = true;
          // 기다린 행은 더 새 attempt로 밀려나도 지워지지 않는다 — id로
          // 직접 조회해 그 결과(approvalId·lastError)를 확인한다. 최신 행만
          // 보면 교체 뒤에 커밋된 옛 행의 실패를 놓쳐 "결과 불명"으로
          // 오인한다
          const waited =
            latest && latest.id === waitedAttemptId
              ? latest
              : await tx
                  .select()
                  .from(schema.approvalAttempts)
                  .where(eq(schema.approvalAttempts.id, waitedAttemptId))
                  .limit(1)
                  .then((r) => r[0]);
          // 기다린 행 자체의 확정 결과를 우선한다 — 실패 마커가 있으면 그
          // 오류를 먼저 전파한다. 교체된 최신 행의 종결 문서가 옛 행의 확정
          // 실패를 가리지 않게 한다
          if (waited?.approvalId == null && waited?.lastError) {
            throw new Error(waited.lastError);
          }
          // 기다린 행이 교체됐어도 어느 쪽이든 문서가 만들어졌으면 결과는
          // 확정된 것 — 종결 안내로 구분한다(결과 불명으로 오인 금지)
          const done =
            waited?.approvalId != null
              ? waited
              : latest?.approvalId != null
                ? latest
                : undefined;
          if (!done) {
            throw new Error(
              latest?.lastError ??
                "기다리던 기안 호출이 결과를 남기지 않은 채 끝났다(결과 불명) — 명시적 재시도로 재개할 것",
            );
          }
          throw new Error(
            `기안 문서(${done.approvalId})를 재사용할 수 없다(종결 또는 만료) — 명시적 재시도로 재기안할 것`,
          );
        }
        pastChecks = true;

        // 선금 요청은 금액·요청일이 본문의 핵심 값 — 없으면 "-"로 상신되는
        // 빈 문서가 되므로 기안을 거부하고 실패 단계를 남긴다
        if (
          docType === "advance" &&
          (order.advanceAmount == null || !order.advanceRequestDate)
        ) {
          throw new Error(
            "선금 요청액·요청일이 없는 건은 선금 결재를 기안할 수 없다",
          );
        }

        // 커밋됐지만 기안 결과가 안 붙은 시도(호출 중 크래시·롤백 잔여)는 같은
        // 멱등키·같은 state·같은 요청 본문으로 재개한다 — 서버가 문서를 이미
        // 만들었어도 콜백 state와 이 행이 일치한다. 만료(임박)한 pending
        // 시도는 새 attempt로 넘긴다. 요청 스냅샷이 없거나 형식이 다른
        // 시도(도입 전 행·구형 스냅샷)도 재개하지 않는다 — 현재 데이터·설정을
        // 옛 멱등키로 내면 같은 키에 다른 요청이 실린다
        const resumableRow = isResumableAttempt(latest, minExpiry())
          ? latest
          : undefined;
        const snap = resumableRow
          ? asRequestSnapshot(resumableRow.requestSnapshot)
          : undefined;
        // 필수 첨부가 스냅샷에 없는 행(order 스냅샷 손상)도 재개하지 않는다 —
        // PDF 없이 기안 POST가 나가지 않게 새 attempt가 다시 검증한다
        let resumable =
          resumableRow && snap && (!def.fileRequired || snap.file)
            ? resumableRow
            : undefined;
        // 스냅샷의 첨부가 최신 파일과 다르면(재생성·삭제) 재개하지 않는다 —
        // 삭제된 키를 읽다 실패 루프에 갇히거나 바뀐 주문에 옛 PDF가 올라가는
        // 걸 막는다. 새 시도가 현재 데이터로 다시 빌드·검증한다
        if (resumable && snap?.file && def.fileKind) {
          const [curFile] = await tx
            .select({ s3Key: schema.orderFiles.s3Key })
            .from(schema.orderFiles)
            .where(
              and(
                eq(schema.orderFiles.orderId, orderId),
                eq(schema.orderFiles.kind, def.fileKind),
              ),
            )
            .orderBy(desc(schema.orderFiles.createdAt))
            .limit(1);
          if (curFile?.s3Key !== snap.file.s3Key) resumable = undefined;
        }
        // ㉠(실패 마커)만 커밋되고 ㉡(감사 부기)이 롤백된 잔여 시도 —
        // lastError를 지우고 재개하기 전에 유실된 실패 감사를 보충한다
        if (resumable?.lastError) {
          const failedLogs = await tx
            .select({ detail: schema.auditLogs.detail })
            .from(schema.auditLogs)
            .where(
              and(
                eq(schema.auditLogs.orderId, orderId),
                eq(schema.auditLogs.action, "approval.draft_failed"),
              ),
            );
          const curErr = resumable.lastError.slice(0, 500);
          const logged = failedLogs.some((a) => {
            const d = a.detail as
              | { attemptId?: string; error?: string }
              | null;
            return d?.attemptId === resumable.id && d?.error === curErr;
          });
          if (!logged) {
            await recordAudit(tx as DbLike, {
              orderId,
              actorId,
              action: "approval.draft_failed",
              detail: {
                docType,
                step: def.step,
                attemptId: resumable.id,
                error: curErr,
                recovered: true,
              },
            });
          }
        }
        const attemptNo = resumable?.attemptNo ?? (latest?.attemptNo ?? 0) + 1;
        const idemKey = `approval-draft-${orderId}-${docType}-${attemptNo}`;
        const leaseUntil = new Date(Date.now() + leaseMs);
        // 리스 소유자 토큰 — 리스 만료 후 다른 호출이 이 시도를 인계받으면 토큰이
        // 바뀐다. 늦게 실패한 이전 호출이 인계된 리스를 해제하지 못하게 한다
        const leaseToken = randomUUID();

        // 요청 본문·첨부 — 새 시도는 현재 데이터로 만들어 스냅샷에 보존하고,
        // 재개는 스냅샷을 그대로 쓴다(재개 사이의 데이터 수정이 같은
        // 멱등키의 본문을 바꾸지 않게). 파일 본문 읽기는 잠금 밖에서 한다
        let doc: { subject: string; contents: string };
        let fileRow: { s3Key: string; fileName: string } | undefined;
        // 양식·콜백도 요청의 일부 — 재개가 같은 멱등키에 다른 설정을 싣지
        // 않게 스냅샷 값을 우선한다
        let formId = opts.formIds[docType];
        let callbackUrl = opts.callbackUrl;
        if (resumable && snap) {
          doc = { subject: snap.subject, contents: snap.contents };
          fileRow = snap.file ?? undefined;
          formId = snap.formId;
          callbackUrl = snap.callbackUrl;
        } else {
          const [factory] = await tx
            .select()
            .from(schema.factories)
            .where(eq(schema.factories.id, order.factoryId))
            .limit(1);
          if (!factory)
            throw new Error(`factory not found: ${order.factoryId}`);
          const lines = await tx
            .select({
              sku: schema.items.sku,
              name: schema.items.name,
              qty: schema.orderLines.finalQty,
              unitCost: schema.orderLines.unitCost,
              amount: schema.orderLines.lineAmount,
            })
            .from(schema.orderLines)
            .innerJoin(
              schema.items,
              eq(schema.orderLines.itemId, schema.items.id),
            )
            .where(eq(schema.orderLines.orderId, orderId))
            .orderBy(
              asc(schema.orderLines.createdAt),
              asc(schema.orderLines.id),
            );

          const built = buildApprovalDocument(docType, {
            order,
            factory,
            lines,
          });
          doc = { subject: built.subject, contents: built.contents };

          // 첨부 파일 레코드 — order는 발주서 PDF, pi_seal은 날인 대상
          // PI가 필수다
          if (built.fileKind) {
            fileRow = await tx
              .select()
              .from(schema.orderFiles)
              .where(
                and(
                  eq(schema.orderFiles.orderId, orderId),
                  eq(schema.orderFiles.kind, built.fileKind),
                ),
              )
              .orderBy(desc(schema.orderFiles.createdAt))
              .limit(1)
              .then((r) => r[0]);
            if (!fileRow && def.fileRequired) {
              const label =
                built.fileKind === "pi"
                  ? "날인 대상 PI 파일을 먼저 접수할 것"
                  : "먼저 발주서 PDF를 생성할 것";
              throw new Error(
                `기안 첨부 파일이 없다 (kind=${built.fileKind}) — ${label}`,
              );
            }
          }
        }
        const attempt = resumable
          ? (
              await tx
                .update(schema.approvalAttempts)
                .set({
                  leaseExpiresAt: leaseUntil,
                  leaseToken,
                  lastError: null,
                  updatedAt: new Date(),
                })
                .where(eq(schema.approvalAttempts.id, resumable.id))
                .returning()
            )[0]
          : (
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
                  leaseExpiresAt: leaseUntil,
                  leaseToken,
                  requestSnapshot: {
                    subject: doc.subject,
                    contents: doc.contents,
                    formId,
                    callbackUrl,
                    file: fileRow ?? null,
                  },
                  status: "drafted",
                })
                .returning()
            )[0];
        // 만료 임박으로 버려지는 살아있는 기안의 고아 추적은 여기서 하지
        // 않는다 — 새 POST가 실패하면 catch가 옛 문서로 수렴해 반환할 수
        // 있는데, 반환된 문서에 "수동 취소 대상" 감사가 남으면 모순된다.
        // 새 문서 채택이 확정되는 finalize·수렴 경로가 대신 기록한다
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
          leaseToken,
          state,
          idemKey,
          doc,
          fileRow,
          formId,
          callbackUrl,
          hadFailedStep: order.failedStep === def.step,
        };
      });
      if (claim.kind === "reused") {
        return toResult(claim.attempt, true);
      }
      if (claim.kind === "inflight") {
        waitedAttemptId = claim.attemptId;
        await waitSibling(claim.attemptId);
        // 완료·실패·행 교체·데드라인 모두 재-claim이 판정한다 — 여기서 결과를
        // 바로 반환하면 전이·감사 복구를 건너뛴다
        continue;
      }
      claimAttemptId = claim.attempt.id;
      claimLeaseToken = claim.leaseToken;

      // ② 외부 호출 — 트랜잭션·잠금·DB 커넥션 없음. 호출 기록(external_calls)
      //    이 다른 커넥션을 써도 풀을 두고 상호 대기하지 않는다.
      const files: HiworksFile[] = [];
      if (claim.fileRow) {
        // 리스 안에 무제한 대기를 넣지 않는다 — 읽기도 상한을 두고,
        // 타임아웃 시 읽기 자체를 abort해 저장소 자원을 놓는다
        // (정상 완료 후에는 abort하지 않는다 — 완료된 읽기에 대한 취소
        // 신호를 SDK가 불필요한 오류로 처리할 수 있다)
        const readCtl = new AbortController();
        let readDone = false;
        const buf = await withTimeout(
          storage
            .get(claim.fileRow.s3Key, { signal: readCtl.signal })
            .finally(() => {
              readDone = true;
            }),
          opts.storageTimeoutMs ?? 30_000,
          "storage.get",
        ).finally(() => {
          if (!readDone) readCtl.abort();
        });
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
          formId: claim.formId,
          subject: claim.doc.subject,
          contents: claim.doc.contents,
          callbackUrl: claim.callbackUrl,
          state: claim.state,
          files: files.length ? files : undefined,
        },
        {
          operation: `approval.draft.${docType}`,
          correlationId: `draft-${claim.attempt.id}`,
          // 재시도·동시 재개 간에도 같은 키 — 서버가 중복 제거를 지원하면
          // 재기안이 안전하다
          idempotencyKey: claim.idemKey,
          orderId,
        },
      );

      // ③a 연결 기록 — 독립 커밋. 후속 전이·감사가 실패해도 만들어진 원격
      //    문서의 ID를 잃지 않는다(고아 추적 불가 방지). 형제가 같은 행을 먼저
      //    채웠으면 그 값을 유지한다 (같은 멱등키·state로 보냈으므로 어떤
      //    응답이든 유효). 리스도 함께 해제한다.
      const linked = await db.transaction(async (tx) => {
        await tx.execute(lockSql);
        // 원격 연결은 먼저 도착한 호출이 쓴다 — 패자도 자기 문서의 ID를 남겨
        // 고아 추적이 가능하게 한다(③b에서 고아 감사).
        // 토큰으로 쓰기를 막지 않는다 — 같은 행을 재개한 형제의 요청은 같은
        // state·멱등키·본문이므로 이전 소유자의 늦은 응답도 이 attempt의
        // 유효한 결과다. 여기서 막으면 형제가 실패한 뒤 도착한 유일한 원격
        // 문서까지 고아가 돼 재POST를 강제한다. 대신 연결에 성공하면 이전
        // 실패 마커(lastError)는 지운다 — 문서가 있으면 그 시도는 실패가
        // 아니다
        const wrote = await tx
          .update(schema.approvalAttempts)
          .set({
            approvalId: res.approvalId,
            approvalKey: res.approvalKey,
            popupUrl: res.popupUrl,
            lastError: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.approvalAttempts.id, claim.attempt.id),
              isNull(schema.approvalAttempts.approvalId),
            ),
          )
          .returning({ id: schema.approvalAttempts.id });
        // 리스 해제는 소유자만 — 리스 만료 후 형제가 인계(토큰 교체)한 리스를
        // 늦은 응답이 지우지 않는다. 방금 내가 연결을 썼으면 리스는 이미
        // 무의미하므로(approvalId가 있으면 pending으로 보지 않는다) 해제한다.
        await tx
          .update(schema.approvalAttempts)
          .set({ leaseExpiresAt: null, leaseToken: null, updatedAt: new Date() })
          .where(
            and(
              eq(schema.approvalAttempts.id, claim.attempt.id),
              or(
                eq(schema.approvalAttempts.leaseToken, claim.leaseToken),
                eq(schema.approvalAttempts.approvalId, res.approvalId),
              ),
            ),
          );
        return wrote.length > 0;
      });

      // ③b 수렴·전이 — claim~finalize 사이에 다른 호출이 같은 시도를
      //    완료했거나 새 시도를 만들었을 수 있으니 최신 행을 다시 확인한다.
      const fin = await db.transaction(async (tx) => {
        await tx.execute(lockSql);
        const orphanAudit = async () => {
          // 같은 원격 문서의 고아 감사는 한 번만 — 늦은 응답이 여러
          // 호출에 걸쳐 도착해도 중복 기록하지 않는다
          const rows = await tx
            .select({ detail: schema.auditLogs.detail })
            .from(schema.auditLogs)
            .where(
              and(
                eq(schema.auditLogs.orderId, orderId),
                eq(schema.auditLogs.action, "approval.draft_orphan"),
              ),
            );
          const dup = rows.some(
            (r) =>
              (r.detail as { approvalId?: string } | null)?.approvalId ===
              res.approvalId,
          );
          if (dup) return;
          await recordAudit(tx as DbLike, {
            orderId,
            actorId,
            action: "approval.draft_orphan",
            detail: {
              docType,
              attemptId: claim.attempt.id,
              // 우리 호출이 만든 원격 문서 — 로컬 결과로 채택되지 못한 고아
              approvalId: res.approvalId,
            },
          });
        };
        const latest = await latestAttempt(tx as DbLike);
        if (!latest) {
          throw new Error(`approval attempt row vanished: ${claim.attempt.id}`);
        }
        // 형제가 먼저 채운 기안으로 수렴 — 수렴 전에 지연 부기를 복구한다.
        // 채택자의 ③b가 롤백됐을 수 있어, 전이·감사 없이 성공만 돌려주면
        // 주문이 allowedFrom에 멈춘다(③a만 커밋된 반쪽 완료)
        const converge = async (att: ReusableAttempt) => {
          const [ord] = await tx
            .select()
            .from(schema.purchaseOrders)
            .where(eq(schema.purchaseOrders.id, orderId))
            .limit(1);
          if (ord) await finishReusedAttempt(tx as DbLike, ord, att);
          return {
            kind: "result" as const,
            result: toResult(att, true),
          };
        };

        if (latest.id !== claim.attempt.id) {
          // 우리 시도 행의 현재 상태 — 이전 소유자의 늦은 응답이나 우리 ③a가
          // 문서를 연결했을 수 있다
          const [mine] = await tx
            .select()
            .from(schema.approvalAttempts)
            .where(eq(schema.approvalAttempts.id, claim.attempt.id))
            .limit(1);
          if (
            isReusableAttempt(latest, minExpiry()) ||
            isSubmittedAttempt(latest)
          ) {
            // 형제의 최신 기안으로 수렴 — 수렴 안에서 버려진 문서를 고아로
            // 추적한다. 우리 응답 문서가 어느 행에도 없으면 별도 추적
            if (mine?.approvalId !== res.approvalId) await orphanAudit();
            return converge(latest);
          }
          // lastError가 박힌 행은 실패로 끝난 시도다 — 기다려도 그 오류를
          // 받을 뿐이니 진행 중으로 보지 않고 우리 문서 live 여부로 판정한다
          if (
            latest.status === "drafted" &&
            !latest.approvalId &&
            !latest.lastError
          ) {
            // 더 새 시도가 진행 중 — 그 완료를 기다려 수렴한다. 우리 응답
            // 문서가 어느 행에도 없으면 채택될 수 없으니 지금 고아로
            // 추적하고, 우리 행에 살아있는 문서로 연결돼 있으면 채택
            // 가능성이 남아 있으니 행 단위 고아 판정은 뒤의 재-claim으로
            // 미룬다(채택 확정 지점의 orphanAbandonedDocs가 기록한다 —
            // 채택될 문서를 "수동 취소 대상"으로 잘못 남기지 않기 위함)
            if (mine?.approvalId !== res.approvalId) await orphanAudit();
            if (
              !(
                isReusableAttempt(mine, minExpiry()) ||
                isSubmittedAttempt(mine)
              )
            ) {
              await orphanAbandonedDocs(
                tx as DbLike,
                orderId,
                docType,
                null,
                actorId,
              );
            }
            return { kind: "inflight" as const, attemptId: latest.id };
          }
          // 더 새 시도가 결과 없이 끝났어도 우리 문서는 연결돼 있다 —
          // 우리 행이 채택 가능하면 stale 대신 우리 결과로 수렴한다(연결된
          // 원격 문서를 버리고 실패로 던지면 없던 재기안이 나간다)
          if (
            isReusableAttempt(mine, minExpiry()) ||
            isSubmittedAttempt(mine)
          ) {
            if (mine.approvalId !== res.approvalId) await orphanAudit();
            return converge(mine);
          }
          // 우리 문서는 채택되지 않았다 — 원격에만 남는 고아로 추적.
          // orphanAudit은 응답 문서가 어느 행에도 없는 경우까지 커버한다
          await orphanAbandonedDocs(
            tx as DbLike,
            orderId,
            docType,
            null,
            actorId,
          );
          await orphanAudit();
          return { kind: "stale" as const };
        }

        if (!linked) {
          // 형제 호출이 같은 행을 먼저 완료 — 상태 전이·감사는 형제 몫.
          // 우리 응답이 다른 문서면(멱등키 미지원 서버) 고아로 기록한다 —
          // 채택 문서가 만료·종결돼 있어도 원격에만 남은 문서의 추적은 필요하다
          if (latest.approvalId !== res.approvalId) await orphanAudit();
          // 형제가 채운 문서가 만료·종결됐으면 성공으로 돌려주지 않는다
          if (
            isReusableAttempt(latest, minExpiry()) ||
            isSubmittedAttempt(latest)
          ) {
            return converge(latest);
          }
          return { kind: "stale" as const };
        }
        // 우리가 완성자 — 종결됐거나 drafted인 채 state가 만료된 시도만
        // 연결을 보존하고 재기안 필요로 돌려준다. 응답~finalize 사이에 콜백이
        // 먼저 와 상신·승인된 문서는 state 만료와 무관하게 정상 완료로
        // 처리한다(결재선이 이미 도는 문서를 stale로 던지면 실패 부기가
        // 성공 건을 덮는다)
        if (
          (latest.status !== "drafted" &&
            latest.status !== "in_progress" &&
            latest.status !== "approved") ||
          (latest.status === "drafted" &&
            latest.stateExpiresAt.getTime() <= Date.now())
        ) {
          // 원격 문서는 연결됐으므로 이전 재시도의 실패 표시는 stale —
          // 우리 단계의 잔존 표시만 지운다(문서가 있는 주문이 실패로
          // 보이지 않게)
          await tx
            .update(schema.purchaseOrders)
            .set({ failedStep: null, lastError: null, updatedAt: new Date() })
            .where(
              and(
                eq(schema.purchaseOrders.id, orderId),
                eq(schema.purchaseOrders.failedStep, def.step),
              ),
            );
          // 연결만 남고 채택되지 못한 죽은 문서(우리 응답 포함)를 고아로
          // 추적한다 — 채택 가능한 다른 문서는 뒤 호출이 채택할 수 있어 제외
          await orphanAbandonedDocs(
            tx as DbLike,
            orderId,
            docType,
            null,
            actorId,
          );
          return { kind: "stale" as const };
        }
        // 상태 전이는 허용 상태일 때만 — claim~finalize 사이에 취소·진행된
        // 주문을 되돌리지 않는다. 전이를 건너뛰어도 문서 연결·감사는 남긴다.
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

        if (claim.hadFailedStep) {
          await recordAudit(tx as DbLike, {
            orderId,
            actorId,
            action: "step.retried",
            detail: { step: def.step },
          });
        }
        // claim 재사용 경로가 누락 감사를 먼저 보충했을 수 있다 — 잠금 아래
        // 중복 확인해 같은 시도의 기안 감사를 두 번 남기지 않는다
        const draftedLogs = await tx
          .select({ detail: schema.auditLogs.detail })
          .from(schema.auditLogs)
          .where(
            and(
              eq(schema.auditLogs.orderId, orderId),
              eq(schema.auditLogs.action, "approval.drafted"),
            ),
          );
        const logged = draftedLogs.some(
          (a) =>
            (a.detail as { attemptId?: string } | null)?.attemptId ===
            latest.id,
        );
        if (!logged) {
          await recordAudit(tx as DbLike, {
            orderId,
            actorId,
            action: "approval.drafted",
            detail: {
              docType,
              attemptId: latest.id,
              attemptNo: latest.attemptNo,
              approvalId: latest.approvalId,
              // 허용 상태 밖으로 이미 나간 주문은 전이만 건너뛴다
              statusSkipped: moved.length === 0 || undefined,
            },
          });
        }
        // 우리 문서 채택이 확정됐다 — 채택되지 않은 나머지 원격 문서(만료
        // 임박으로 버린 옛 기안 등)를 고아로 추적한다
        await orphanAbandonedDocs(
          tx as DbLike,
          orderId,
          docType,
          latest.approvalId,
          actorId,
        );
        return {
          kind: "result" as const,
          result: toResult(latest as ReusableAttempt, false),
        };
      });
      if (fin.kind === "result") return fin.result;
      if (fin.kind === "inflight") {
        // 형제 완료를 기다리는 동안은 대기자다 — 이 호출의 claim이 세운
        // pastChecks·소유권을 지워, waitSibling이 던지는 형제의 lastError가
        // catch의 실패 부기를 타지 않게 한다(부기는 형제 소유자 책임).
        // 우리 시도의 연결·리스 해제는 ③a가 이미 커밋했다
        pastChecks = false;
        claimAttemptId = undefined;
        claimLeaseToken = undefined;
        waitedAttemptId = fin.attemptId;
        await waitSibling(fin.attemptId);
        continue; // 형제 완료·실패·데드라인 — 재-claim이 수렴·복구를 판정
      }
      // stale — 문서 연결은 커밋됐지만 이 시도로는 진행할 수 없다.
      // 원격 문서가 이미 있으므로 실패 단계를 부기하지 않는다 — inflight
      // 수렴과 같은 이유로 소유권 표시를 지우고 던진다
      pastChecks = false;
      claimAttemptId = undefined;
      claimLeaseToken = undefined;
      throw new Error("기안 시도가 만료·교체됐다 — 재기안이 필요하다");
    }
  } catch (e) {
    // 검증 이전 오류(없는 주문·상태 불일치)는 단계 실패가 아니다 — 그대로 전파.
    // 검증 이후(데이터 준비·하이웍스 호출·finalize) 실패는 실패 단계를 보존한다.
    if (!pastChecks) {
      // 대기 종결 던지기 — 기다리는 동안 완전히 죽은 문서(state 만료가 지난
      // 연결 drafted)를 채택 경로 없이 끝나기 전에 고아로 추적한다. claim
      // 트랜잭션 안에서 기록하면 롤백되므로 잠금 아래 별도 트랜잭션으로
      // 처리한다. 추적 실패가 원 오류를 가리면 안 된다
      if (waitedSettle) {
        try {
          await db.transaction(async (tx) => {
            await tx.execute(lockSql);
            await orphanAbandonedDocs(
              tx as DbLike,
              orderId,
              docType,
              null,
              actorId,
            );
          });
        } catch {
          // 고아 추적 실패는 무시 — 원 오류가 우선이다
        }
      }
      throw e;
    }
    // 외부 응답·SDK 오류에 토큰·서명·presigned URL 등의 비밀이 실릴 수
    // 있다 — 주문 lastError·감사 detail에 영속화하기 전에 external_calls
    // 요약과 같은 스크럽을 적용한다(요약 마스킹 우회 차단)
    const message = String(
      summarize(e instanceof Error ? e.message : String(e)),
    );
    // 늦은 실패 기록 — 같은 advisory 잠금 아래에서 판단·기록한다.
    // 진행 중인 다른 기안 호출이 커밋될 때까지 잠금 대기 → 그 결과(살아있는
    // 기안)를 본 뒤에야 실패 표시 여부를 결정해 성공 건을 덮지 않는다.
    let sibling: AttemptRow | undefined;
    try {
      // ㉠ 판정 + 모호성 마커 + 주문 실패 표시 — UPDATE만으로 구성해 실패
      //    면적을 최소화하고, 감사 insert(㉡)와 분리 커밋한다. ㉡이 롤백돼도
      //    대기자 전파용 lastError와 운영 표시용 failedStep은 남는다.
      sibling = await db.transaction(async (tx) => {
        await tx.execute(lockSql);
        const latest = await latestAttempt(tx as DbLike);
        // 채택 가능한 기안이 있으면(다른 흐름이 성공 — in_progress는 이미
        // 상신돼 결재선이 도는 중이고 approved는 완료) 실패를 찍지 않고 그
        // 기안을 호출자에게 돌려준다. 이전 실패 표시가 남아 있으면 함께
        // 지운다 — 성공한 기안이 있는 주문이 실패로 보이지 않게. 최신 행이
        // pending이면 옛 행에 늦게 연결된 기안을 놓칠 수 있으므로 전행을
        // 스캔한다. 만료 임박(재사용 버퍼 이내) 문서는 돌려줘도 상신이
        // 거부되므로 수렴 대상이 아니다
        const live =
          isReusableAttempt(latest, minExpiry()) ||
          isSubmittedAttempt(latest)
            ? latest
            : await findLiveAttempt(tx as DbLike);
        if (live) {
          // 우리 claim 행이 아직 리스를 들고 있으면 해제한다 — 문서 없이
          // 끝난 시도가 리스를 쥐고 있으면 뒤 호출들이 그 행을 inflight로
          // 보고 리스 만료까지 기다린다. 토큰 일치·미연결 행만 건드린다
          // (인계된 리스나 ③a가 연결한 행은 건드리지 않는다)
          if (claimAttemptId && claimLeaseToken) {
            await tx
              .update(schema.approvalAttempts)
              .set({ leaseExpiresAt: null, updatedAt: new Date() })
              .where(
                and(
                  eq(schema.approvalAttempts.id, claimAttemptId),
                  eq(schema.approvalAttempts.leaseToken, claimLeaseToken),
                  isNull(schema.approvalAttempts.approvalId),
                ),
              );
          }
          await tx
            .update(schema.purchaseOrders)
            .set({ failedStep: null, lastError: null, updatedAt: new Date() })
            .where(
              and(
                eq(schema.purchaseOrders.id, orderId),
                eq(schema.purchaseOrders.failedStep, def.step),
              ),
            );
          return live;
        }
        // 다른 호출이 소유한 진행 중 시도(리스 유효 또는 유예 중 + 다른 토큰)가
        // 있으면 실패 표시는 형제 호출의 책임이다 — 여기서 찍으면 형제 성공과
        // 경쟁하고, 형제가 실패하면 형제의 catch가 단다.
        if (
          (isInflightAttempt(latest) ||
            isRecentlyExpiredAttempt(latest, reclaimGraceMs)) &&
          latest.leaseToken !== claimLeaseToken
        ) {
          return undefined;
        }
        // 우리 시도가 더 새 시도로 교체됐거나 같은 행이 타인에게 인계됐으면
        // 실패 표시는 최신 소유자의 책임 — 늦게 끝난 이전 호출의 오류가
        // 인계받은 호출이 남긴 최신 결과(다른 오류 포함)를 덮지 않게 한다
        if (
          claimAttemptId &&
          latest &&
          (latest.id !== claimAttemptId ||
            latest.leaseToken !== claimLeaseToken)
        ) {
          return undefined;
        }
        // 시도 행을 만들지 못한 채 끝난 실패(입력·첨부 검증 단계)는 소유권
        // 증거가 없어 최신성을 증명할 수 없다 — 최신 시도에 이미 확정된
        // 실패 마커가 있으면 그쪽이 최신 결과이므로, 늦게 기록되는 이
        // 오래된 오류로 주문 표시를 덮지 않는다(감사는 ㉡이 별도로 남긴다)
        if (!claimAttemptId && latest?.lastError) {
          return undefined;
        }
        // 내 시도에 오류를 남기고 리스를 해제한다 — 기다리던 형제는
        // lastError로 같은 실패를 받아 자동 재전송하지 않고, 다음 명시적
        // 호출이 같은 멱등키로 재개한다. 토큰 조건으로 인계된 리스는 건드리지
        // 않는다. leaseToken은 지우지 않는다 — leaseExpiresAt=null이 리스
        // 종료를 표시하고, 남은 토큰은 ㉡이 우리가 단 마커인지 구별하는
        // 소유권 증거로 쓴다(토큰까지 지우면 같은 오류 문자열의 이전
        // 소유자와 구분할 수 없다)
        if (claimAttemptId) {
          await tx
            .update(schema.approvalAttempts)
            .set({
              leaseExpiresAt: null,
              lastError: message.slice(0, 500),
            })
            .where(
              and(
                eq(schema.approvalAttempts.id, claimAttemptId),
                isNull(schema.approvalAttempts.approvalId),
                eq(schema.approvalAttempts.leaseToken, claimLeaseToken ?? ""),
              ),
            );
        }
        // 주문 실패 표시도 같은 커밋 — 감사 부기가 실패해도 failedStep은 남는다
        await tx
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
          );
        return undefined;
      });
      // ㉡ 실패 감사 — 별도 트랜잭션. 여기가 실패해도 ㉠의 마커·표시는 남는다.
      if (!sibling) {
        sibling = await db.transaction(async (tx) => {
          await tx.execute(lockSql);
          const latest = await latestAttempt(tx as DbLike);
          // ㉠과 ㉡ 사이에 형제가 완료했을 수 있다 — 채택 가능한 기안을
          // 덮지 않고, 남은 실패 표시도 함께 지운다. ㉠과 마찬가지로 최신
          // 행만 보지 않고 전행을 스캔해 옛 행의 늦은 연결도 발견한다
          const live =
            isReusableAttempt(latest, minExpiry()) ||
            isSubmittedAttempt(latest)
              ? latest
              : await findLiveAttempt(tx as DbLike);
          if (live) {
            await tx
              .update(schema.purchaseOrders)
              .set({ failedStep: null, lastError: null, updatedAt: new Date() })
              .where(
                and(
                  eq(schema.purchaseOrders.id, orderId),
                  eq(schema.purchaseOrders.failedStep, def.step),
                ),
              );
            return live;
          }
          if (
            (isInflightAttempt(latest) ||
              isRecentlyExpiredAttempt(latest, reclaimGraceMs)) &&
            latest.leaseToken !== claimLeaseToken
          ) {
            return undefined;
          }
          // ㉠과 같은 소유권 게이트 — 인계·교체된 시도에 이전 소유자의 늦은
          // 실패 감사를 남기면 같은 attemptId의 중복 검사 때문에 최신
          // 소유자의 유실 감사 복구까지 막힌다. ㉠은 leaseToken을 지우지
          // 않으므로 토큰+마커 둘 다 우리 것이어야 우리가 단 실패다 —
          // 같은 오류 문자열로는 소유자를 구분할 수 없다(이전 소유자의
          // 늦은 실패가 동일 오류로 오면 문자열이 같아진다)
          const msg = message.slice(0, 500);
          if (
            claimAttemptId &&
            (!latest ||
              latest.id !== claimAttemptId ||
              latest.leaseToken !== claimLeaseToken ||
              latest.lastError !== msg)
          ) {
            return undefined;
          }
          // 같은 실패의 감사는 한 번만 — 시도 연결 실패는 attemptId+error로,
          // 시도 행 이전(검증) 실패는 step+error로 중복을 걸러낸다. 같은
          // attempt의 다른 오류(재시도 후 새 실패)는 별도 감사로 남는다
          const failedLogs = await tx
            .select({ detail: schema.auditLogs.detail })
            .from(schema.auditLogs)
            .where(
              and(
                eq(schema.auditLogs.orderId, orderId),
                eq(schema.auditLogs.action, "approval.draft_failed"),
              ),
            );
          const dup = failedLogs.some((a) => {
            const d = a.detail as
              | { attemptId?: string; step?: string; error?: string }
              | null;
            return claimAttemptId
              ? d?.attemptId === claimAttemptId && d?.error === msg
              : d?.step === def.step && d?.error === msg;
          });
          if (!dup) {
            await recordAudit(tx, {
              orderId,
              actorId,
              action: "approval.draft_failed",
              detail: {
                docType,
                step: def.step,
                attemptId: claimAttemptId,
                error: msg,
              },
            });
          }
          return undefined;
        });
      }
    } catch (markErr) {
      // 실패 기록 자체가 실패해도 원본 오류는 반드시 호출자에게 전달한다
      console.error(
        `approval draft failure marking failed (order=${orderId}, ${docType}):`,
        markErr,
      );
    }
    if (sibling?.approvalId && sibling.popupUrl) {
      // ③a로 문서는 연결됐지만 ③b가 롤백됐을 수 있다 — 전이·감사 복구 없이
      // 성공을 돌려주면 주문이 allowedFrom에 멈추고 뒤따르는 콜백 전이도
      // 가드에 막힌다. claim의 재사용 경로와 같은 복구를 잠금 아래에서
      // 실행한다(복구 자체가 실패해도 결과는 돌려준다 — 다음 호출이 다시
      // 복구한다)
      try {
        await db.transaction(async (tx) => {
          await tx.execute(lockSql);
          const [ord] = await tx
            .select()
            .from(schema.purchaseOrders)
            .where(eq(schema.purchaseOrders.id, orderId))
            .limit(1);
          if (ord) {
            await finishReusedAttempt(
              tx as DbLike,
              ord,
              sibling as ReusableAttempt,
            );
          }
        });
      } catch (recErr) {
        console.error(
          `approval draft finalize recovery failed (order=${orderId}, ${docType}):`,
          recErr,
        );
      }
      return toResult(sibling as ReusableAttempt, true);
    }
    throw e;
  }
}
