/**
 * 하이웍스 결재 콜백 수신 처리 (ORDERAUTO-12).
 *
 * Mock 계약: 문서 전이 때 callback_url로 GET 콜백을 보낸다 —
 * `office_id`, `approval_key`, `approval_id`, `approval_code`(이벤트명),
 * `state`(기안 때 보낸 서명 payload), `request_hash`.
 *
 * 검증 순서 (콜백만으로 상태를 확정하지 않는다 — 공고 콜백 보안 절):
 * 1. state payload — `verifyApprovalState`(HMAC 상수시간 비교·만료·형식).
 *    위변조(malformed/hmac_mismatch)는 payload를 믿지 않으므로 발주에
 *    연결할 수 없어 고아 감사로만 남긴다.
 * 2. 발주·시도 연결 — state의 orderId로 발주를, attemptId로 시도 행을 찾고
 *    `stateNonce === nonce`·`approvalId`/`approvalKey` 일치를 확인한다.
 * 3. 이벤트 중복 차단 — (시도, 이벤트) unique. 한 기안에 상신/승인/반려 등
 *    복수 이벤트가 오므로 nonce 1회 소비가 아니라 이벤트별 중복 차단이다.
 *    재전송은 멱등 성공으로 돌려준다(재처리 없음).
 * 4. 문서 재조회 대조 — GET /approval/documents/{id}의 status가 콜백
 *    이벤트와 같을 때만 전이한다. 조회 실패는 재시도 가능 실패로
 *    `failedStep=CALLBACK_VERIFY`를 남기고, 이벤트 행은 지워 다음
 *    (재)콜백이 다시 처리할 수 있게 한다.
 *
 * 전이:
 * - 주문 상태는 **최신 시도의 콜백만** 전이한다 — 옛 시도(재기안으로
 *   버려진 문서)의 콜백은 그 시도의 원격 상태만 반영한다. 옛 문서가
 *   in_progress/approved가 되면 draftApproval이 채택할 수 있으므로
 *   시도 상태 갱신은 항상 한다.
 * - progress 없이 complete가 오는 등 중간 이벤트 유실은 원격 상태가
 *   진실이므로 `transitionPath`로 다중 홉을 한 번에 수렴한다.
 *
 * 알림: 승인·반려·취소·삭제 같은 결과 이벤트는 발주담당(order_manager)에게
 * POST /notify로 알린다. 알림 실패는 전이를 되돌리지 않는다.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import {
  CALLBACK_EVENTS,
  type ApprovalDocType,
  type CallbackEvent,
} from "../db/schema";
import {
  transitionPath,
  STEP_ALLOWED_STATUSES,
  type OrderStatus,
} from "./order-state";
import { verifyApprovalState } from "./approval-draft";
import { recordAudit, recordOrphanAudit, type AuditAction } from "./audit";
import { summarize } from "./external-call";
import type { HiworksAdapter } from "./hiworks";

/** Mock 콜백 쿼리 — route가 querystring을 그대로 넘긴다 */
export type CallbackQuery = Record<string, unknown>;

export interface CallbackOptions {
  /** state HMAC 비밀키 — draftApproval과 같은 값 */
  stateSecret: string;
  correlationId?: string;
}

export type CallbackRejectReason =
  | "malformed_query"
  | "unconfigured"
  | "malformed"
  | "hmac_mismatch"
  | "expired"
  | "unknown_order"
  | "unknown_attempt"
  | "nonce_mismatch"
  | "no_document"
  | "link_mismatch"
  | "bad_event"
  | "status_mismatch"
  | "refetch_failed"
  | "in_flight";

export type CallbackResult =
  | {
      accepted: true;
      event: CallbackEvent;
      orderId: string;
      attemptId: string;
      /** 주문 상태가 실제로 바뀌었는지(비-최신 시도·멱등 재처리는 false) */
      transitioned: boolean;
      deduped: boolean;
    }
  | {
      accepted: false;
      reason: CallbackRejectReason;
      /** 재조회 실패처럼 같은 콜백을 다시 처리할 수 있는 경우 */
      retryable?: boolean;
    };

type AttemptRow = typeof schema.approvalAttempts.$inferSelect;
type OrderRow = typeof schema.purchaseOrders.$inferSelect;

const EVENT_ATTEMPT_STATUS: Record<
  CallbackEvent,
  AttemptRow["status"]
> = {
  progress: "in_progress",
  complete: "approved",
  rejected: "rejected",
  canceled: "canceled",
  deleted: "deleted",
};

/** 이벤트별 주문 목표 상태 (문서 종류별) */
const EVENT_TARGET: Record<
  ApprovalDocType,
  Record<CallbackEvent, OrderStatus>
> = {
  order: {
    progress: "APPROVAL_IN_PROGRESS",
    complete: "MAIL_PENDING",
    rejected: "APPROVAL_REJECTED",
    canceled: "APPROVAL_DRAFTED",
    deleted: "APPROVAL_DRAFTED",
  },
  pi_seal: {
    progress: "SEAL_IN_PROGRESS",
    complete: "ADVANCE_SCHEDULED",
    rejected: "SEAL_REJECTED",
    canceled: "SEAL_DRAFTED",
    deleted: "SEAL_DRAFTED",
  },
  advance: {
    progress: "ADVANCE_IN_PROGRESS",
    complete: "CLOSED",
    rejected: "ADVANCE_REJECTED",
    canceled: "ADVANCE_DRAFTED",
    deleted: "ADVANCE_DRAFTED",
  },
};

const EVENT_AUDIT: Record<CallbackEvent, AuditAction> = {
  progress: "approval.submitted",
  complete: "approval.completed",
  rejected: "approval.rejected",
  canceled: "approval.canceled",
  deleted: "approval.deleted",
};

/** 선금 요청일의 업무 기준일 포맷 — en-CA는 YYYY-MM-DD를 만든다 */
const SEOUL_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
});

/** 같은 날 해외 송금 요청 한도 — 공고의 "하루 해외 송금 4건" */
const MAX_DAILY_REMITTANCE = 4;

/** YYYY-MM-DD 문자열에 n일을 더한다 — UTC 달력 연산이라 서버 TZ·DST 영향 없음 */
function addDaysStr(d: string, n: number): string {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
}

/**
 * 선금 요청일을 배정한다 — baseDate부터 하루씩 미뤄가며
 * `advance_request_dates`의 일자 카운터를 원자적으로 하나 쓴다.
 * ON CONFLICT의 조건부 UPDATE(`used_count < 한도`)로 주문 간 동시 승인이
 * 같은 일자에 4건을 초과해 배정되지 않게 한다.
 * 반드시 트랜잭션 안에서 호출한다 — 전이 롤백 시 슬롯도 함께 풀린다.
 */
async function allocateAdvanceDate(
  tx: Pick<Db, "execute">,
  baseDate: string,
): Promise<{ date: string; bumped: boolean }> {
  let d = baseDate;
  for (let i = 0; i < 370; i++) {
    const rows = await tx.execute(sql`
      INSERT INTO advance_request_dates (request_date, used_count)
      VALUES (${d}::date, 1)
      ON CONFLICT (request_date)
      DO UPDATE SET used_count = advance_request_dates.used_count + 1
      WHERE advance_request_dates.used_count < ${MAX_DAILY_REMITTANCE}
      RETURNING request_date
    `);
    if ((rows as unknown as unknown[]).length > 0) {
      return { date: d, bumped: d !== baseDate };
    }
    d = addDaysStr(d, 1);
  }
  throw new Error(`advance request date allocation exhausted from ${baseDate}`);
}

/**
 * 재승인 시 기존 요청일을 재사용한다 — 단 해당 일자에 슬롯이 실제로
 * 잡혀 있을 때만. 카운터 행이 없으면 정상 배정을 거치지 않은 값(수동
 * 입력 등)이므로, 그 일자에 슬롯을 하나 써서 카운터 정합을 회복한다.
 */
async function reuseOrAllocateAdvanceDate(
  tx: Pick<Db, "execute">,
  date: string,
): Promise<{ date: string; bumped: boolean }> {
  const rows = await tx.execute(sql`
    SELECT 1 FROM advance_request_dates
    WHERE request_date = ${date}::date
    LIMIT 1
  `);
  if ((rows as unknown as unknown[]).length > 0) {
    return { date, bumped: false };
  }
  return allocateAdvanceDate(tx, date);
}

const DOC_LABEL: Record<ApprovalDocType, string> = {
  order: "발주 품의",
  pi_seal: "PI 명판 날인",
  advance: "선금 지급 요청",
};
const EVENT_LABEL: Record<CallbackEvent, string> = {
  progress: "상신",
  complete: "승인",
  rejected: "반려",
  canceled: "취소",
  deleted: "삭제",
};

/**
 * 미처리 이벤트 행의 인계 유예 — 재조회 대조(GET ~15초 상한)+전이가 이 시간을
 * 넘기면 원본은 크래시한 것으로 보고 다음 수신이 행을 인계해 재처리한다.
 * 유예 안의 미처리 행은 "처리 중"이므로 재전송에는 in_flight를 돌려준다.
 */
const EVENT_CLAIM_STALE_MS = 120_000;

/** 시도 상태의 진행 순위 — 늦게 도착한 과거 이벤트가 상태를 되돌리지 않게 */
const ATTEMPT_RANK: Record<AttemptRow["status"], number> = {
  drafted: 0,
  in_progress: 1,
  approved: 2,
  rejected: 2,
  canceled: 2,
  deleted: 2,
};

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export async function handleApprovalCallback(
  db: Db,
  hiworks: Pick<HiworksAdapter, "getDocument" | "notify">,
  query: CallbackQuery,
  opts: CallbackOptions,
): Promise<CallbackResult> {
  const correlationId = opts.correlationId ?? randomUUID();

  // ---- 0. 파라미터 형식 ----
  const approvalId = str(query.approval_id);
  const approvalKey = str(query.approval_key);
  const approvalCode = str(query.approval_code);
  const stateStr = str(query.state);
  const requestHash = str(query.request_hash);
  if (!approvalId || !approvalKey || !approvalCode || !stateStr) {
    await reject(db, null, "malformed_query", { query: safeQuery(query) });
    return { accepted: false, reason: "malformed_query" };
  }

  // ---- 1. state payload 검증 (HMAC·만료·형식) ----
  const v = verifyApprovalState(stateStr, opts.stateSecret);
  if (!v.valid) {
    if (v.reason === "expired") {
      // 서명이 맞으므로 payload는 진짜 — 발주에 연결해 거부를 기록한다.
      // approvalId까지 남겨 운영자가 원격 문서를 대조할 수 있게 한다 —
      // 만료 거부로 소실된 이벤트는 담당자 재기안(새 state)으로 풀린다
      await reject(db, v.payload.orderId, "expired", {
        attemptId: v.payload.attemptId,
        approvalId,
      });
    } else {
      // malformed·hmac_mismatch·unconfigured — payload를 믿을 수 없어
      // 발주 연결 없이 거부만 기록한다
      await reject(db, null, v.reason, {
        approvalId,
        stateHead: stateStr.slice(0, 80),
      });
    }
    return { accepted: false, reason: v.reason };
  }
  const { orderId, attemptId } = v.payload;

  // ---- 2~3. 시도·발주 연결 확인 + 이벤트 중복 차단 (advisory 잠금) ----
  // 잠금 키는 draftApproval과 같은 (orderId, docType) — docType은 시도 행을
  // 읽어야 알 수 있으므로 먼저 잠금 없이 읽는다(없으면 어차피 거부이고,
  // 원격 문서가 없는 콜백은 정상일 수 없어 claim 직전 경합은 발생하지 않는다).
  const preRead = await db
    .select()
    .from(schema.approvalAttempts)
    .where(eq(schema.approvalAttempts.id, attemptId))
    .limit(1)
    .then((r) => r[0]);

  const lockKey = `${orderId}:${preRead?.docType ?? "callback"}`;
  const lockSql = sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

  type Claim =
    | {
        kind: "ok";
        attempt: AttemptRow;
        order: OrderRow;
        event: CallbackEvent;
      }
    | { kind: "deduped"; event: CallbackEvent }
    | { kind: "reject"; reason: CallbackRejectReason };

  const claim = await db.transaction(async (tx): Promise<Claim> => {
    await tx.execute(lockSql);
    const [order] = await tx
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, orderId))
      .limit(1);
    if (!order) return { kind: "reject", reason: "unknown_order" };

    const [attempt] = await tx
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.id, attemptId))
      .limit(1);
    // state가 이 발주의 것인데 그 발주의 시도가 아니면 연결이 깨진 것이다
    if (!attempt || attempt.orderId !== orderId) {
      return { kind: "reject", reason: "unknown_attempt" };
    }
    if (attempt.stateNonce !== v.payload.nonce) {
      return { kind: "reject", reason: "nonce_mismatch" };
    }
    // 기안 결과가 아직 연결되지 않은 시도에 대한 콜백은 정상일 수 없다 —
    // 팝업이 열린 적 없는 문서에 대한 위조이거나 유실된 연결이다
    if (!attempt.approvalId || !attempt.approvalKey) {
      return { kind: "reject", reason: "no_document" };
    }
    if (
      attempt.approvalId !== approvalId ||
      attempt.approvalKey !== approvalKey
    ) {
      return { kind: "reject", reason: "link_mismatch" };
    }
    if (
      !CALLBACK_EVENTS.includes(approvalCode as CallbackEvent)
    ) {
      return { kind: "reject", reason: "bad_event" };
    }
    const event = approvalCode as CallbackEvent;

    // (시도, 이벤트) unique로 재전송을 차단한다 — 충돌이면 기존 행의
    // 처리 상태를 본다: processedAt이 있어야 완료된 것(dedup 성공).
    // NULL은 원본이 재조회 대조·전이를 아직 처리 중이거나 실패 직전이다 —
    // 이 재전송이 성공으로 응답되면 원본 실패 시 아무도 처리하지 않으므로
    // 재시도 가능 거부로 돌려보낸다
    const inserted = await tx
      .insert(schema.approvalCallbackEvents)
      .values({
        approvalAttemptId: attempt.id,
        event,
        requestHash: requestHash ?? null,
        payload: safeQuery(query),
      })
      .onConflictDoNothing()
      .returning({ id: schema.approvalCallbackEvents.id });
    if (!inserted.length) {
      const [existing] = await tx
        .select({
          processedAt: schema.approvalCallbackEvents.processedAt,
          receivedAt: schema.approvalCallbackEvents.receivedAt,
        })
        .from(schema.approvalCallbackEvents)
        .where(
          and(
            eq(schema.approvalCallbackEvents.approvalAttemptId, attempt.id),
            eq(schema.approvalCallbackEvents.event, event),
          ),
        )
        .limit(1);
      if (existing?.processedAt) return { kind: "deduped", event };
      // 원본이 처리 중이면 재시도 응답으로 돌려보낸다 — 성공으로 응답하면
      // 원본 실패 시 이 이벤트를 아무도 처리하지 않는다. 단 원본이 크래시해
      // 행이 영구 미처리로 남는 고착을 막기 위해, 유예를 넘긴 미처리 행은
      // 이 요청이 인계해 다시 처리한다(같은 잠금 아래라 원자적)
      if (
        existing &&
        existing.receivedAt.getTime() > Date.now() - EVENT_CLAIM_STALE_MS
      ) {
        return { kind: "reject", reason: "in_flight" };
      }
      await tx
        .delete(schema.approvalCallbackEvents)
        .where(
          and(
            eq(schema.approvalCallbackEvents.approvalAttemptId, attempt.id),
            eq(schema.approvalCallbackEvents.event, event),
          ),
        );
      await tx.insert(schema.approvalCallbackEvents).values({
        approvalAttemptId: attempt.id,
        event,
        requestHash: requestHash ?? null,
        payload: safeQuery(query),
      });
    }

    await recordAudit(tx, {
      orderId,
      action: "callback.received",
      detail: {
        docType: attempt.docType,
        attemptId: attempt.id,
        approvalId,
        event,
      },
    });
    return { kind: "ok", attempt, order, event };
  });

  if (claim.kind === "reject") {
    // in_flight은 유효성 거부가 아니라 "처리 중" 신호 — 거부 감사를 남기지
    // 않고 재시도 가능으로만 돌려보낸다
    if (claim.reason !== "in_flight") {
      await reject(db, orderId, claim.reason, {
        attemptId,
        approvalId,
        approvalCode,
      });
    }
    return {
      accepted: false,
      reason: claim.reason,
      retryable: claim.reason === "in_flight" || undefined,
    };
  }
  if (claim.kind === "deduped") {
    return {
      accepted: true,
      event: claim.event,
      orderId,
      attemptId,
      transitioned: false,
      deduped: true,
    };
  }

  const { attempt, order, event } = claim;
  const docType = attempt.docType as ApprovalDocType;

  // ---- 4. 문서 재조회 대조 — 콜백만으로는 확정하지 않는다 ----
  let remoteStatus: string | undefined;
  try {
    const doc = await hiworks.getDocument(approvalId, {
      operation: "approval.callback_verify",
      correlationId,
      orderId,
    });
    remoteStatus = str(doc.status);
  } catch (e) {
    // 재조회 실패는 재시도 가능 — 이벤트 행을 지워 다음 콜백이 다시
    // 처리할 수 있게 하고, 주문에 실패 단계를 남긴다. 같은 advisory 잠금을
    // 잡고 허용 상태 조건을 UPDATE에 건다 — 사이에 다른 콜백이 주문을
    // 진행시켰으면 그 결과를 실패 마커로 덮지 않는다
    await db.transaction(async (tx) => {
      await tx.execute(lockSql);
      await tx
        .delete(schema.approvalCallbackEvents)
        .where(
          and(
            eq(schema.approvalCallbackEvents.approvalAttemptId, attempt.id),
            eq(schema.approvalCallbackEvents.event, event),
          ),
        );
      await tx
        .update(schema.purchaseOrders)
        .set({
          failedStep: "CALLBACK_VERIFY",
          lastError: String(
            summarize(e instanceof Error ? e.message : String(e)),
          ),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.purchaseOrders.id, orderId),
            inArray(schema.purchaseOrders.status, [
              ...STEP_ALLOWED_STATUSES.CALLBACK_VERIFY,
            ]),
          ),
        );
    });
    return { accepted: false, reason: "refetch_failed", retryable: true };
  }
  if (remoteStatus !== event) {
    // 콜백 주장과 원격 상태가 다르다 — 위조이거나 상태 드리프트.
    // 이벤트 행은 지워 나중에 도착할 진짜 이벤트가 처리되게 한다.
    await db.transaction(async (tx) => {
      await tx.execute(lockSql);
      await tx
        .delete(schema.approvalCallbackEvents)
        .where(
          and(
            eq(schema.approvalCallbackEvents.approvalAttemptId, attempt.id),
            eq(schema.approvalCallbackEvents.event, event),
          ),
        );
      await recordAudit(tx, {
        orderId,
        action: "callback.rejected",
        detail: {
          reason: "status_mismatch",
          docType,
          attemptId: attempt.id,
          approvalId,
          event,
          remoteStatus: remoteStatus ?? null,
        },
      });
    });
    return { accepted: false, reason: "status_mismatch" };
  }

  // ---- 5. 전이 (같은 advisory 잠금) ----
  const settled = await db.transaction(async (tx) => {
    await tx.execute(lockSql);
    const [curAttempt] = await tx
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.id, attempt.id))
      .limit(1);
    const [curOrder] = await tx
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, orderId))
      .limit(1);
    if (!curAttempt || !curOrder) {
      // 대상이 사라져도 이벤트는 처리 완료로 표시 — 미처리로 남기면
      // 이후 재전송이 in_flight로 고착된다(행 자체는 cascade로 사라질 수 있음)
      await tx
        .update(schema.approvalCallbackEvents)
        .set({ processedAt: new Date() })
        .where(
          and(
            eq(schema.approvalCallbackEvents.approvalAttemptId, attempt.id),
            eq(schema.approvalCallbackEvents.event, event),
          ),
        );
      return { transitioned: false };
    }

    // 시도 상태는 원격 진실을 반영한다 — 늦게 온 과거 이벤트(순위가 낮은
    // 것)는 되돌리지 않되, 종결 후 다른 종결(승인 후 취소 등)은 원격
    // 상태를 추적하게 같은 순위의 다른 값도 반영한다.
    // 단, 세 가지 역행은 반영하지 않는다:
    //  ① 미상신(drafted) 시도에 결례 이벤트(complete/rejected/취소·삭제)가
    //    도착 — 상신(progress) 경유 없이 승인될 수 없다
    //  ② 종결 시도(반려·취소·삭제)를 승인으로 뒤집는 complete — 반려→승인은
    //    반드시 재기안(새 시도)을 거쳐야 한다
    //  ③ 승인·반려 상호 역행 — 둘은 상호 배타적 종결이라 늦게 온 반대
    //    이벤트로 덮어쓰지 않는다
    const nextAttemptStatus = EVENT_ATTEMPT_STATUS[event];
    const terminalRevival =
      nextAttemptStatus === "approved" &&
      ["rejected", "canceled", "deleted"].includes(curAttempt.status);
    const premature =
      curAttempt.status === "drafted" &&
      (nextAttemptStatus === "approved" || nextAttemptStatus === "rejected");
    const mutuallyExclusive =
      (curAttempt.status === "approved" && nextAttemptStatus === "rejected") ||
      (curAttempt.status === "rejected" && nextAttemptStatus === "approved");
    const eventStale =
      terminalRevival ||
      premature ||
      mutuallyExclusive ||
      ATTEMPT_RANK[nextAttemptStatus] < ATTEMPT_RANK[curAttempt.status];
    const attemptAdvanced =
      !eventStale && curAttempt.status !== nextAttemptStatus;
    if (attemptAdvanced) {
      await tx
        .update(schema.approvalAttempts)
        .set({ status: nextAttemptStatus, updatedAt: new Date() })
        .where(eq(schema.approvalAttempts.id, attempt.id));
    }

    // 최신 시도의 콜백만 주문을 전이한다 — 재기안으로 버려진 옛 문서의
    // 이벤트가 주문 상태를 오염시키지 않게 한다
    const [latest] = await tx
      .select({ id: schema.approvalAttempts.id })
      .from(schema.approvalAttempts)
      .where(
        and(
          eq(schema.approvalAttempts.orderId, orderId),
          eq(schema.approvalAttempts.docType, docType),
        ),
      )
      .orderBy(desc(schema.approvalAttempts.attemptNo))
      .limit(1);
    const isLatest = latest?.id === attempt.id;

    const target = EVENT_TARGET[docType][event];
    const path = transitionPath(curOrder.status, target);
    let transitioned = false;
    const detail: Record<string, unknown> = {
      docType,
      attemptId: attempt.id,
      approvalId,
      event,
    };
    // 반려 사유는 콜백 페이로드에서 회수 — 상세·대기 화면의 "사유" 표시용
    const rejectReason = query.reject_reason;
    if (event === "rejected" && typeof rejectReason === "string" && rejectReason) {
      detail.reason = rejectReason;
    }
    // 반려 상태 건에 도착한 승인 콜백은 주문을 되살리지 않는다 —
    // 반려→완료의 다중 홉 경로가 전이표에 있어도(재기안 복귀용) 이 이벤트로
    // 건너면 안 된다. 다시 진행하려면 재기안(새 시도) 후 승인돼야 한다.
    const REJECTED_BY_DOC: Record<ApprovalDocType, OrderStatus> = {
      order: "APPROVAL_REJECTED",
      pi_seal: "SEAL_REJECTED",
      advance: "ADVANCE_REJECTED",
    };
    const rejectedRevival =
      event === "complete" && curOrder.status === REJECTED_BY_DOC[docType];
    if (!isLatest) {
      // 비-최신 시도 — 시도 상태만 반영하고 주문은 새 기안 대기를 유지한다
      detail.skipped = "stale_attempt";
    } else if (rejectedRevival) {
      detail.skipped = "order_rejected";
      detail.from = curOrder.status;
      detail.to = target;
    } else if (eventStale) {
      // 늦게 도착한 과거 이벤트 — 시도가 이미 더 뒤의 상태(예: canceled
      // 처리 후 늦은 progress)라 주문을 되돌리면 안 된다. 같은 순위의
      // 다른 종결(승인 후 취소)은 stale이 아니라 새 원격 이벤트다
      detail.skipped = "stale_event";
      detail.attemptStatus = curAttempt.status;
    } else if (path === null) {
      // 이미 지나온 상태(늦은 progress 등)·취소된 건 등 — 전이 경로가 없다
      detail.skipped = "no_transition_path";
      detail.from = curOrder.status;
      detail.to = target;
    } else {
      if (path.length) {
        // PI 날인 승인 → 선금 요청 배정: 공장별 선금 비율·선금일로
        // 요청액·요청일을 계산하고, 요청일은 일 해외 송금 4건 한도를
        // 넘지 않는 가장 빠른 날로 분산한다
        let advancePatch: {
          advanceAmount: number | null;
          advanceRequestDate: string;
        } | null = null;
        if (docType === "pi_seal" && event === "complete") {
          const [factory] = await tx
            .select()
            .from(schema.factories)
            .where(eq(schema.factories.id, curOrder.factoryId))
            .limit(1);
          if (factory) {
            // 요청일은 업무 기준일(Asia/Seoul) — 서울 일자를 먼저 구한 뒤
            // 달력 연산으로 선금일을 더한다. Date.setDate로 더하면 서버 TZ의
            // DST 경계에서 하루 어긋날 수 있다
            const ds = addDaysStr(
              SEOUL_DATE.format(new Date()),
              factory.advanceDays,
            );
            // 재승인(문서 취소→재기안→승인)이면 이전에 배정된 요청일·
            // 슬롯을 재사용한다 — 다시 배정하면 옛 슬롯이 새고 새 슬롯을
            // 하나 더 먹는다
            const alloc = curOrder.advanceRequestDate
              ? await reuseOrAllocateAdvanceDate(tx, curOrder.advanceRequestDate)
              : await allocateAdvanceDate(tx, ds);
            if (alloc.bumped) detail.advanceRequestBase = ds;
            // 합계가 없는 건은 라인 합계로 폴백한다 — null로 두면
            // advance 기안 가드에 걸려 선금 요청을 만들 수 없다.
            // 라인도 없으면 null이 남아 기안 단계에서 걸러진다
            let base = curOrder.totalAmount;
            if (base == null) {
              const [agg] = await tx
                .select({
                  total: sql<string | null>`sum(${schema.orderLines.lineAmount})`,
                })
                .from(schema.orderLines)
                .where(eq(schema.orderLines.orderId, orderId));
              // numeric 집계는 문자열로 온다 — TS 캐스트만으로는 런타임
              // 변환이 없으므로 명시적으로 숫자화한다
              base = agg?.total != null ? Number(agg.total) : null;
            }
            advancePatch = {
              advanceAmount:
                // 통화 소수 둘째자리까지 — JS float 오차(9999.9989…) 방지
                base != null
                  ? Math.round(base * factory.advanceRatio * 100) / 100
                  : null,
              advanceRequestDate: alloc.date,
            };
            detail.advanceAmount = advancePatch.advanceAmount;
            detail.advanceRequestDate = advancePatch.advanceRequestDate;
          } else {
            // 공장 행이 없으면 배정 없이 전이만 된다 — advance 기안 가드가
            // 걸러내므로 감사에 흔적을 남긴다(FK상 거의 불가능하지만 방어)
            detail.advanceSkipped = "no_factory";
          }
        }
        await tx
          .update(schema.purchaseOrders)
          .set({
            status: target,
            // 재조회 실패 단계로 멈춰 있던 건은 성공 처리되며 마커를 푼다
            failedStep:
              curOrder.failedStep === "CALLBACK_VERIFY"
                ? null
                : curOrder.failedStep,
            lastError:
              curOrder.failedStep === "CALLBACK_VERIFY"
                ? null
                : curOrder.lastError,
            ...(advancePatch ?? {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.purchaseOrders.id, orderId));
        transitioned = true;
        if (path.length > 1) detail.path = [curOrder.status, ...path];
        if (advancePatch) {
          await recordAudit(tx, {
            orderId,
            action: "advance.scheduled",
            detail: {
              attemptId: attempt.id,
              advanceAmount: advancePatch.advanceAmount,
              advanceRequestDate: advancePatch.advanceRequestDate,
            },
          });
        }
      } else {
        detail.skipped = "already_at_target";
      }
    }
    // 스킵된 이벤트(구 시도·stale·반려 부활 차단)는 "수신" 감사로만 남겨
    // 'approval.completed' 같은 결과 액션이 실제 전이로 오독되지 않게 한다
    await recordAudit(tx, {
      orderId,
      action: detail.skipped ? "callback.received" : EVENT_AUDIT[event],
      detail,
    });
    // 이벤트 처리 완료 표시 — 이후 같은 (시도, 이벤트) 재전송만 dedup 성공
    await tx
      .update(schema.approvalCallbackEvents)
      .set({ processedAt: new Date() })
      .where(
        and(
          eq(schema.approvalCallbackEvents.approvalAttemptId, attempt.id),
          eq(schema.approvalCallbackEvents.event, event),
        ),
      );

    // 결과 이벤트 알림 수신자 — 발주담당 전원(업무 진행 주체).
    // 주문이 실제로 전이된 경우에만 알린다 — 전이를 건너뛴 옛 시도의
    // 결과("승인되었습니다")를내면 담당자가 현재 상태를 오해한다
    const notifyUserIds =
      event === "progress" || !transitioned
        ? []
        : (
          await tx
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(eq(schema.users.role, "order_manager"))
        ).map((u) => u.id);
    return { transitioned, notifyUserIds };
  });

  // ---- 6. 알림 (커밋 후 best-effort — 실패가 전이를 되돌리지 않는다) ----
  if (settled.notifyUserIds?.length) {
    try {
      await hiworks.notify(
        settled.notifyUserIds,
        `[${DOC_LABEL[docType]}] ${order.orderNo ?? orderId} — ${EVENT_LABEL[event]}되었습니다.`,
        attempt.popupUrl ?? undefined,
        { operation: "approval.notify", correlationId, orderId },
      );
    } catch (e) {
      // 알림 실패는 업무 결과와 무관 — external_calls 이력에만 남긴다
      console.error(
        `approval callback notify failed (order=${orderId}, ${docType}):`,
        e instanceof Error ? e.message : e,
      );
    }
  }

  return {
    accepted: true,
    event,
    orderId,
    attemptId: attempt.id,
    transitioned: settled.transitioned,
    deduped: false,
  };
}

/** 콜백 거부 감사 — 발주 연결 가능하면 건별, 아니면 고아 감사로 남긴다 */
async function reject(
  db: Db,
  orderId: string | null,
  reason: CallbackRejectReason,
  detail: Record<string, unknown>,
): Promise<void> {
  const entry = {
    action: "callback.rejected" as const,
    detail: { reason, ...detail },
  };
  if (orderId) {
    await recordAudit(db, { orderId, ...entry });
  } else {
    await recordOrphanAudit(db, entry);
  }
}

/** 이벤트 행 payload용 — state(서명 payload)는 길이가 커서 요약만 남긴다 */
function safeQuery(query: CallbackQuery): Record<string, unknown> {
  const { state, ...rest } = query;
  return {
    ...rest,
    state: typeof state === "string" ? `<len:${state.length}>` : state,
  };
}
