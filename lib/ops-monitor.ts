/**
 * 운영 감시·장애 알림 (ORDERAUTO-17) — 공고「인증 오류 감지, 운영 감시,
 * 장애 알림, 백업·복구, 전송구간 보호」중 감시·알림 부분.
 *
 * - `collectOpsAlerts` — DB를 읽어 조치가 필요한 상태를 알림으로 수집한다:
 *   failedStep 잔류(실패 단계 보존), 비종결 상태 정체, 인증 오류, 외부 호출
 *   실패 스파이크, stale 발송 클레임, 선금 카운터 정합 이탈.
 * - `dispatchOpsAlerts` — 수집한 알림을 sink(알림 발송 함수)로 보내고
 *   ops.alert 감사에 fingerprint를 남긴다. 같은 fingerprint는 dedupe 윈도
 *   안에서 재발송하지 않는다 — 알림 폭풍 방지.
 * - `runOpsSweep` — collect + dispatch. 스케줄러(cron 등)가 주기 호출한다.
 *
 * 수집은 읽기 전용이라 장애·오판정이 업무 흐름을 깨지 않는다.
 * 백업·복구·전송구간 보호는 docs/ops-monitoring.md의 운영 절차로 다룬다.
 */
import {
  and,
  eq,
  gt,
  inArray,
  lt,
  isNotNull,
  isNull,
  notInArray,
  sql,
} from "drizzle-orm";
import { schema, type Db } from "../db";

import { summarize } from "./external-call";
import { DEFAULT_CLAIM_LEASE_MS } from "./factory-mail";

export type OpsAlertKind =
  | "failed_step" // 멈춘 단계가 보존된 건 — 해당 단계부터 재실행 필요
  | "stuck" // 비종결 상태가 stuckMs 이상 정체 — 사람/외부 대기 포함
  | "auth_error" // 윈도 내 인증 오류 — 업무 중단·관리자 개입 대상
  | "call_failures" // 윈도 내 실패 호출이 임계 초과 — 외부 시스템 장애 징후
  | "stale_mail_claim" // 리스를 넘긴 발송 클레임 — 다음 호출이 회수 가능
  | "advance_counter_drift"; // 카운터 행 없음·과소 카운트·일 4건 초과 배정

export interface OpsAlert {
  kind: OpsAlertKind;
  severity: "warn" | "critical";
  orderId: string | null;
  message: string;
  detail: Record<string, unknown>;
}

export interface CollectOptions {
  /** 기준 시각 — 테스트에서 고정값 주입 */
  now?: Date;
  /** 비종결 상태 정체 판정 시간 (기본 48시간 — 결재·PI 같은 사람 대기 포함) */
  stuckMs?: number;
  /** 인증 오류 집계 윈도 (기본 24시간) */
  authWindowMs?: number;
  /** 실패 호출 집계 윈도 (기본 1시간) */
  failureWindowMs?: number;
  /** 윈도 내 실패 호출이 이 수를 넘으면 알림 (기본 5) */
  failureThreshold?: number;
  /** 발송 클레임이 이 시간을 넘으면 stale (기본 클레임 리스+5분 유예) */
  claimStaleMs?: number;
}

const HOUR = 60 * 60_000;
/** 종결 상태 — 이 외 상태의 정체만 stuck으로 본다 */
const TERMINAL = ["CLOSED", "CANCELED"] as const;

/**
 * 조치가 필요한 상태를 수집한다. 읽기 전용 — 호출이 실패해도 업무 데이터를
 * 바꾸지 않으므로 스케줄러가 마음껏 재시도할 수 있다.
 */
export async function collectOpsAlerts(
  db: Pick<Db, "select" | "execute">,
  opts: CollectOptions = {},
): Promise<OpsAlert[]> {
  const now = opts.now ?? new Date();
  const stuckMs = opts.stuckMs ?? 48 * HOUR;
  const authWindowMs = opts.authWindowMs ?? 24 * HOUR;
  const failureWindowMs = opts.failureWindowMs ?? HOUR;
  const failureThreshold = opts.failureThreshold ?? 5;
  const claimStaleMs = opts.claimStaleMs ?? DEFAULT_CLAIM_LEASE_MS + 5 * 60_000;

  const alerts: OpsAlert[] = [];

  // 1. 멈춘 단계가 보존된 건 — 재실행 주체가 필요한 즉시 조치 대상
  const failed = await db
    .select({
      id: schema.purchaseOrders.id,
      status: schema.purchaseOrders.status,
      failedStep: schema.purchaseOrders.failedStep,
      lastError: schema.purchaseOrders.lastError,
      orderNo: schema.purchaseOrders.orderNo,
    })
    .from(schema.purchaseOrders)
    .where(isNotNull(schema.purchaseOrders.failedStep));
  for (const o of failed) {
    alerts.push({
      kind: "failed_step",
      severity: "critical",
      orderId: o.id,
      message: `발주 ${o.orderNo ?? o.id}가 ${o.failedStep} 단계에서 멈춰 있다 — 재실행 필요`,
      detail: {
        failedStep: o.failedStep,
        status: o.status,
        // 외부 연동 오류 문자열엔 토큰·URL이 섞일 수 있어 마스킹 후 보존한다
        lastError: o.lastError ? summarize(o.lastError) : null,
      },
    });
  }

  // 2. 비종결 상태 정체 — 결재 대기·공장 미회신·프로세스 고착을 포괄.
  //    failed_step이 남은 건은 critical 알림이 이미 나가므로 여기선 제외해
  //    같은 건에 알림이 두 개 생기지 않게 한다.
  if (stuckMs >= 0) {
    const stuck = await db
      .select({
        id: schema.purchaseOrders.id,
        status: schema.purchaseOrders.status,
        orderNo: schema.purchaseOrders.orderNo,
        updatedAt: schema.purchaseOrders.updatedAt,
      })
      .from(schema.purchaseOrders)
      .where(
        and(
          notInArray(schema.purchaseOrders.status, [...TERMINAL]),
          isNull(schema.purchaseOrders.failedStep),
          lt(schema.purchaseOrders.updatedAt, new Date(now.getTime() - stuckMs)),
        ),
      );
    for (const o of stuck) {
      alerts.push({
        kind: "stuck",
        severity: "warn",
        orderId: o.id,
        message: `발주 ${o.orderNo ?? o.id}가 ${o.status}에 ${Math.round(stuckMs / HOUR)}시간 이상 머물러 있다`,
        detail: { status: o.status, updatedAt: o.updatedAt },
      });
    }
  }

  // 3. 인증 오류 — 재시도해도 통과하지 못하므로 자격증명 교체가 필요한 critical
  const authErrors = await db
    .select({
      provider: schema.externalCalls.provider,
      c: sql<number>`count(*)::int`,
    })
    .from(schema.externalCalls)
    .where(
      and(
        eq(schema.externalCalls.result, "auth_error"),
        gt(
          schema.externalCalls.createdAt,
          new Date(now.getTime() - authWindowMs),
        ),
      ),
    )
    .groupBy(schema.externalCalls.provider);
  for (const g of authErrors) {
    alerts.push({
      kind: "auth_error",
      severity: "critical",
      orderId: null,
      message: `${g.provider} 인증 오류 ${g.c}건 — 자격증명 확인 필요`,
      detail: { provider: g.provider, count: g.c, windowMs: authWindowMs },
    });
  }

  // 4. 외부 호출 실패 스파이크 — 외부 시스템 장애 징후로 전송·HTTP 오류만
  //    본다. auth_error는 전용 critical 알림, field_mismatch는 검증 실패로
  //    건별 failed_step이 커버하므로 둘 다 이중 집계를 막기 위해 제외한다.
  const [fails] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(schema.externalCalls)
    .where(
      and(
        inArray(schema.externalCalls.result, [
          "timeout",
          "http_4xx",
          "http_5xx",
        ]),
        gt(
          schema.externalCalls.createdAt,
          new Date(now.getTime() - failureWindowMs),
        ),
      ),
    );
  if (fails.c > failureThreshold) {
    alerts.push({
      kind: "call_failures",
      severity: "warn",
      orderId: null,
      message: `최근 ${Math.round(failureWindowMs / 60_000)}분간 외부 호출 실패 ${fails.c}건 (임계 ${failureThreshold})`,
      detail: { count: fails.c, threshold: failureThreshold, windowMs: failureWindowMs },
    });
  }

  // 5. stale 발송 클레임 — 리스+유예를 넘긴 sending은 finalize가 멈춘 것
  const staleClaims = await db
    .select({
      id: schema.mailSends.id,
      orderId: schema.mailSends.orderId,
      createdAt: schema.mailSends.createdAt,
    })
    .from(schema.mailSends)
    .where(
      and(
        eq(schema.mailSends.result, "sending"),
        lt(schema.mailSends.createdAt, new Date(now.getTime() - claimStaleMs)),
      ),
    );
  for (const c of staleClaims) {
    alerts.push({
      kind: "stale_mail_claim",
      severity: "warn",
      orderId: c.orderId,
      message: `발송 클레임 ${c.id}이 리스를 넘겨 sending으로 남아 있다 — 다음 발송 호출이 회수한다`,
      detail: { mailSendId: c.id, createdAt: c.createdAt },
    });
  }

  // 6. 선금 카운터 정합 — 일자별로 실제 배정 건수와 used_count를 대조한다.
  //    카운터 행이 없거나 실제 배정 건수보다 작거나, 배정 건수 자체가
  //    일 4건 한도를 넘으면 우회·수동 입력 위험.
  //    used_count > 배정 건수는 취소 등으로 슬롯이 회수되지 않은 정상
  //    케이스라(슬롯은 재사용·비회수가 설계) 그 자체로는 알리지 않는다.
  //    취소 건도 슬롯을 점유한 채이므로 배정 건수에 포함해 계산한다.
  const drift = await db.execute<{
    d: string;
    assigned: number;
    used: number | null;
  }>(sql`
    select po.advance_request_date as d,
           count(*)::int as assigned,
           max(ard.used_count) as used
    from purchase_orders po
    left join advance_request_dates ard
      on ard.request_date = po.advance_request_date
    where po.advance_request_date is not null
    group by po.advance_request_date
    having max(ard.used_count) is null
       or max(ard.used_count) < count(*)
       or count(*) > 4
  `);
  for (const r of drift) {
    alerts.push({
      kind: "advance_counter_drift",
      severity: "warn",
      orderId: null,
      message: `선금 요청일 ${r.d}의 카운터 ${r.used ?? "없음"} < 배정 ${r.assigned}건 — 일 4건 한도 정합 확인`,
      detail: { advanceRequestDate: r.d, assigned: r.assigned, used: r.used },
    });
  }

  return alerts;
}

/** 알림 fingerprint — 같은 원인의 재발송을 dedupe 윈도 안에서 막는다 */
function fingerprint(a: OpsAlert): string {
  const sub =
    a.kind === "failed_step"
      ? String(a.detail.failedStep)
      : a.kind === "stuck"
        ? String(a.detail.status)
        : a.kind === "auth_error"
          ? String(a.detail.provider)
          : a.kind === "stale_mail_claim"
            ? String(a.detail.mailSendId)
            : a.kind === "advance_counter_drift"
              ? String(a.detail.advanceRequestDate)
              : a.kind === "call_failures"
                ? failureBucket(a.detail)
                : "";
  return `${a.kind}:${a.orderId ?? "-"}:${sub}`;
}

/** 실패 스파이크 버킷 — 임계 배수가 올라가면 새 fingerprint로 재알림한다 */
function failureBucket(detail: Record<string, unknown>): string {
  const count = Number(detail.count);
  const threshold = Number(detail.threshold);
  if (!Number.isFinite(count) || !Number.isFinite(threshold) || threshold <= 0) {
    return "0";
  }
  return String(Math.floor(count / threshold));
}

export interface DispatchOptions {
  /** 같은 fingerprint의 재발송 억제 시간 (기본 6시간) */
  dedupeMs?: number;
  /** 기준 시각 — dedupe 윈도 계산용. 테스트에서 고정값 주입 */
  now?: Date;
}

/** 동시 스윕 직렬화용 advisory 잠금 키 */
const OPS_SWEEP_LOCK = sql`select pg_advisory_xact_lock(hashtextextended('autoerp:ops-sweep', 0))`;

/**
 * 알림을 sink로 발송한다. 발송한 알림은 ops.alert 감사에 fingerprint를
 * 남겨 dedupeMs 안의 재발송을 막는다 — 감사가 곧 dedupe 저장소다.
 * 잠금 안에서 dedupe 조회→발송→감사를 원자적으로 처리해 동시 스윕의
 * 중복 발송과 감사 부분 기록을 막는다. 잔여 한계: sink가 성공했는데
 * 트랜잭션이 롤백되면 다음 스윕이 같은 알림을 한 번 더 보낼 수 있다
 * (알림 중복은 허용하고 누락을 막는 쪽을 택했다).
 * 주의: 잠금을 잡은 채 sink를 호출하므로 sink가 같은 풀의 다른
 * 커넥션을 쓰는 구현(DB 기록 등)이면 풀 여유가 필요하다 —
 * scripts/ops-sweep.ts는 sink용 별도 풀을 쓴다.
 */
export async function dispatchOpsAlerts(
  db: Pick<Db, "transaction">,
  sink: (message: string) => Promise<void>,
  alerts: OpsAlert[],
  opts: DispatchOptions = {},
): Promise<{ dispatched: number }> {
  if (alerts.length === 0) return { dispatched: 0 };
  const dedupeMs = opts.dedupeMs ?? 6 * HOUR;
  const since = new Date((opts.now ?? new Date()).getTime() - dedupeMs);

  return db.transaction(async (tx) => {
    // 동시 스윕 직렬화 — 뒤따르는 스윕은 먼저 끝난 스윕의 dedupe 감사를 본다
    await tx.execute(OPS_SWEEP_LOCK);
    const recent = await tx
      .select({ detail: schema.auditLogs.detail })
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, "ops.alert"),
          gt(schema.auditLogs.createdAt, since),
        ),
      );
    const seen = new Set(
      recent
        .map((r) => (r.detail as { fingerprint?: string })?.fingerprint)
        .filter((f): f is string => typeof f === "string"),
    );

    const fresh = alerts.filter((a) => !seen.has(fingerprint(a)));
    if (fresh.length === 0) return { dispatched: 0 };

    const lines = fresh.map(
      (a) =>
        `[${a.severity === "critical" ? "CRITICAL" : "WARN"}] (${a.kind}) ${a.message}`,
    );
    await sink(`[autoerp 운영 알림] ${fresh.length}건\n${lines.join("\n")}`);

    // 건별 존재 여부는 한 번에 조회 — 수집~기록 사이 삭제된 건은 고아 감사로
    // 기록해 dedupe를 유지한다. 알림당 왕복 2회 → 전체 2회로 배치한다.
    const orderIds = [
      ...new Set(
        fresh.map((a) => a.orderId).filter((x): x is string => x != null),
      ),
    ];
    const existing = new Set(
      orderIds.length
        ? (
            await tx
              .select({ id: schema.purchaseOrders.id })
              .from(schema.purchaseOrders)
              .where(inArray(schema.purchaseOrders.id, orderIds))
          ).map((r) => r.id)
        : [],
    );
    await tx.insert(schema.auditLogs).values(
      fresh.map((a) => ({
        orderId:
          a.orderId && existing.has(a.orderId) ? a.orderId : null,
        actorId: null,
        action: "ops.alert" as const,
        detail: {
          fingerprint: fingerprint(a),
          kind: a.kind,
          ...a.detail,
        },
      })),
    );
    return { dispatched: fresh.length };
  });
}

/** 주기 실행 진입점 — 수집 후 신규 알림만 발송한다 */
export async function runOpsSweep(
  db: Pick<Db, "select" | "execute" | "transaction">,
  sink: (message: string) => Promise<void>,
  opts: CollectOptions & DispatchOptions = {},
): Promise<{ alerts: OpsAlert[]; dispatched: number }> {
  const alerts = await collectOpsAlerts(db, opts);
  const { dispatched } = await dispatchOpsAlerts(db, sink, alerts, opts);
  return { alerts, dispatched };
}
