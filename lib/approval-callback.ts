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
import { and, desc, eq, sql } from "drizzle-orm";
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
  | "refetch_failed";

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
      // 서명이 맞으므로 payload는 진짜 — 발주에 연결해 거부를 기록한다
      await reject(db, v.payload.orderId, "expired", {
        attemptId: v.payload.attemptId,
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
    const event = approvalCode as CallbackEvent;
    if (!CALLBACK_EVENTS.includes(event)) {
      return { kind: "reject", reason: "bad_event" };
    }

    // (시도, 이벤트) unique로 재전송을 차단한다 — 충돌이면 이미 처리된 것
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
    if (!inserted.length) return { kind: "deduped", event };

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
    await reject(db, orderId, claim.reason, {
      attemptId,
      approvalId,
      approvalCode,
    });
    return { accepted: false, reason: claim.reason };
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
    // 처리할 수 있게 하고, 주문에 실패 단계를 남긴다(현 상태가 허용하는 경우)
    await db.transaction(async (tx) => {
      await tx
        .delete(schema.approvalCallbackEvents)
        .where(
          and(
            eq(schema.approvalCallbackEvents.approvalAttemptId, attempt.id),
            eq(schema.approvalCallbackEvents.event, event),
          ),
        );
      const [cur] = await tx
        .select({ status: schema.purchaseOrders.status, failedStep: schema.purchaseOrders.failedStep })
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId))
        .limit(1);
      if (
        cur &&
        STEP_ALLOWED_STATUSES.CALLBACK_VERIFY.includes(cur.status)
      ) {
        await tx
          .update(schema.purchaseOrders)
          .set({
            failedStep: "CALLBACK_VERIFY",
            lastError: String(
              summarize(e instanceof Error ? e.message : String(e)),
            ),
            updatedAt: new Date(),
          })
          .where(eq(schema.purchaseOrders.id, orderId));
      }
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
    if (!curAttempt || !curOrder) return { transitioned: false };

    // 시도 상태는 원격 진실을 반영한다 — 단 늦게 온 과거 이벤트가
    // 이미 종결된 상태를 되돌리지 않게 순위가 오를 때만 갱신
    const nextAttemptStatus = EVENT_ATTEMPT_STATUS[event];
    if (ATTEMPT_RANK[nextAttemptStatus] > ATTEMPT_RANK[curAttempt.status]) {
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
    if (!isLatest) {
      // 비-최신 시도 — 시도 상태만 반영하고 주문은 새 기안 대기를 유지한다
      detail.skipped = "stale_attempt";
    } else if (path === null) {
      // 이미 지나온 상태(늦은 progress 등)·취소된 건 등 — 전이 경로가 없다
      detail.skipped = "no_transition_path";
      detail.from = curOrder.status;
      detail.to = target;
    } else {
      if (path.length) {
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
            updatedAt: new Date(),
          })
          .where(eq(schema.purchaseOrders.id, orderId));
        transitioned = true;
        if (path.length > 1) detail.path = [curOrder.status, ...path];
      } else {
        detail.skipped = "already_at_target";
      }
    }
    await recordAudit(tx, {
      orderId,
      action: EVENT_AUDIT[event],
      detail,
    });

    // 결과 이벤트 알림 수신자 — 발주담당 전원(업무 진행 주체)
    const notifyUserIds = event === "progress"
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
