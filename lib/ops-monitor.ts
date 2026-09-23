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
import { and, eq, gt, lt, isNotNull, notInArray, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import { recordAudit, recordOrphanAudit } from "./audit";
import { DEFAULT_CLAIM_LEASE_MS } from "./factory-mail";

export type OpsAlertKind =
  | "failed_step" // 멈춘 단계가 보존된 건 — 해당 단계부터 재실행 필요
  | "stuck" // 비종결 상태가 stuckMs 이상 정체 — 사람/외부 대기 포함
  | "auth_error" // 윈도 내 인증 오류 — 업무 중단·관리자 개입 대상
  | "call_failures" // 윈도 내 실패 호출이 임계 초과 — 외부 시스템 장애 징후
  | "stale_mail_claim" // 리스를 넘긴 발송 클레임 — 다음 호출이 회수 가능
  | "advance_counter_drift"; // 배정일은 있는데 일별 카운터 행이 없는 건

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
  db: Pick<Db, "select">,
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
        lastError: o.lastError,
      },
    });
  }

  // 2. 비종결 상태 정체 — 결재 대기·공장 미회신·프로세스 고착을 포괄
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

  // 4. 외부 호출 실패 스파이크 — 외부 시스템 장애 징후
  const [fails] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(schema.externalCalls)
    .where(
      and(
        sql`${schema.externalCalls.result} <> 'success'`,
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

  // 6. 선금 카운터 정합 — 배정일이 있는데 일별 카운터 행이 없으면 한도 우회 위험
  const drift = await db
    .select({
      id: schema.purchaseOrders.id,
      orderNo: schema.purchaseOrders.orderNo,
      advanceRequestDate: schema.purchaseOrders.advanceRequestDate,
    })
    .from(schema.purchaseOrders)
    .where(
      and(
        isNotNull(schema.purchaseOrders.advanceRequestDate),
        sql`not exists (
          select 1 from advance_request_dates ard
          where ard.request_date = ${schema.purchaseOrders.advanceRequestDate}
        )`,
      ),
    );
  for (const o of drift) {
    alerts.push({
      kind: "advance_counter_drift",
      severity: "warn",
      orderId: o.id,
      message: `발주 ${o.orderNo ?? o.id}의 선금 요청일 ${o.advanceRequestDate}에 카운터 행이 없다 — 일 4건 한도 정합 확인`,
      detail: { advanceRequestDate: o.advanceRequestDate },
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
            : "";
  return `${a.kind}:${a.orderId ?? "-"}:${sub}`;
}

export interface DispatchOptions {
  /** 같은 fingerprint의 재발송 억제 시간 (기본 6시간) */
  dedupeMs?: number;
}

/**
 * 알림을 sink로 발송한다. 발송한 알림은 ops.alert 감사에 fingerprint를
 * 남겨 dedupeMs 안의 재발송을 막는다 — 감사가 곧 dedupe 저장소다.
 * sink 실패 시 감사를 남기지 않으므로 다음 스윕이 재발송을 시도한다.
 */
export async function dispatchOpsAlerts(
  db: Pick<Db, "select" | "insert">,
  sink: (message: string) => Promise<void>,
  alerts: OpsAlert[],
  opts: DispatchOptions = {},
): Promise<{ dispatched: number }> {
  if (alerts.length === 0) return { dispatched: 0 };
  const dedupeMs = opts.dedupeMs ?? 6 * HOUR;
  const since = new Date(Date.now() - dedupeMs);

  const recent = await db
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
  await sink(
    `[autoerp 운영 알림] ${fresh.length}건\n${lines.join("\n")}`,
  );
  for (const a of fresh) {
    const detail = {
      fingerprint: fingerprint(a),
      kind: a.kind,
      ...a.detail,
    };
    // 발주와 연결되는 알림은 건별 타임라인에, 집계 알림은 시스템 감사로
    if (a.orderId) {
      await recordAudit(db, { orderId: a.orderId, action: "ops.alert", detail });
    } else {
      await recordOrphanAudit(db, { action: "ops.alert", detail });
    }
  }
  return { dispatched: fresh.length };
}

/** 주기 실행 진입점 — 수집 후 신규 알림만 발송한다 */
export async function runOpsSweep(
  db: Pick<Db, "select" | "insert">,
  sink: (message: string) => Promise<void>,
  opts: CollectOptions & DispatchOptions = {},
): Promise<{ alerts: OpsAlert[]; dispatched: number }> {
  const alerts = await collectOpsAlerts(db, opts);
  const { dispatched } = await dispatchOpsAlerts(db, sink, alerts, opts);
  return { alerts, dispatched };
}
