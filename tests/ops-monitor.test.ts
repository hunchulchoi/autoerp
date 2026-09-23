import { randomUUID } from "crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { createDb, schema } from "../db";
import {
  collectOpsAlerts,
  dispatchOpsAlerts,
  runOpsSweep,
} from "../lib/ops-monitor";
import { hasDb } from "./env";

/**
 * 운영 감시·장애 알림 (ORDERAUTO-17) — 공고「인증 오류 감지, 운영 감시,
 * 장애 알림, 백업·복구」: 고착 건·인증 오류·호출 실패 스파이크·stale
 * 발송 클레임·선금 카운터 정합을 주기적으로 수집해 알림으로 발송한다.
 * 알림 발송은 ops.alert 감사에 fingerprint를 남겨 dedupe한다.
 */
describe.skipIf(!hasDb)("ops-monitor (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  let factoryId: string;

  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: `OPS${Date.now() % 100000}`,
        name: "감시공장",
        contactEmail: "ops-f@test.local",
      })
      .returning();
    factoryId = f.id;
  });

  async function makeOrder(
    status: (typeof schema.purchaseOrders.$inferInsert)["status"],
    extra: Partial<typeof schema.purchaseOrders.$inferInsert> = {},
  ) {
    const [o] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId,
        orderDate: "2026-03-10",
        idempotencyKey: randomUUID(),
        status,
        ...extra,
      })
      .returning();
    return o;
  }

  const kinds = (alerts: { kind: string }[]) => alerts.map((a) => a.kind).sort();

  it("failedStep이 남은 건은 failed_step critical 알림을 낸다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      failedStep: "ERP_REGISTER",
      lastError: "ecount 500",
    });
    const alerts = await collectOpsAlerts(db);
    const hit = alerts.filter((a) => a.kind === "failed_step" && a.orderId === o.id);
    expect(hit).toHaveLength(1);
    expect(hit[0].severity).toBe("critical");
    expect(hit[0].detail).toMatchObject({ failedStep: "ERP_REGISTER" });
  });

  it("비종결 상태가 stuckMs를 넘으면 stuck 알림, 종결·신선한 건은 없다", async () => {
    const old = new Date(Date.now() - 72 * 60 * 60_000);
    const stuck = await makeOrder("PI_WAITING");
    await db
      .update(schema.purchaseOrders)
      .set({ updatedAt: old })
      .where(eq(schema.purchaseOrders.id, stuck.id));
    const fresh = await makeOrder("PI_WAITING");
    const closed = await makeOrder("CLOSED");
    await db
      .update(schema.purchaseOrders)
      .set({ updatedAt: old })
      .where(eq(schema.purchaseOrders.id, closed.id));

    const alerts = await collectOpsAlerts(db, { stuckMs: 24 * 60 * 60_000 });
    const ids = alerts.filter((a) => a.kind === "stuck").map((a) => a.orderId);
    expect(ids).toContain(stuck.id);
    expect(ids).not.toContain(fresh.id);
    expect(ids).not.toContain(closed.id);
  });

  it("윈도 내 auth_error 호출은 provider별 critical 알림을 낸다", async () => {
    await db.insert(schema.externalCalls).values({
      provider: "ecount",
      operation: "auth.login",
      correlationId: `ops-${randomUUID()}`,
      result: "auth_error",
    });
    const alerts = await collectOpsAlerts(db);
    const auth = alerts.filter((a) => a.kind === "auth_error");
    expect(auth.length).toBeGreaterThanOrEqual(1);
    expect(auth.find((a) => a.detail.provider === "ecount")?.severity).toBe(
      "critical",
    );
    // 윈도 밖의 오래된 인증 오류만으로는 알림이 나지 않는다 —
    // now를 미래로 밀면 모든 기존 행이 윈도 밖이라 공유 DB에서도 결정적이다
    const future = await collectOpsAlerts(db, {
      now: new Date(Date.now() + 48 * 60 * 60_000),
      authWindowMs: 24 * 60 * 60_000,
    });
    expect(future.filter((a) => a.kind === "auth_error")).toHaveLength(0);
  });

  it("윈도 내 실패 호출이 임계를 넘으면 call_failures 알림을 낸다", async () => {
    for (let i = 0; i < 3; i++) {
      await db.insert(schema.externalCalls).values({
        provider: "hiworks",
        operation: "approval.documents",
        correlationId: `ops-f-${randomUUID()}`,
        result: "http_5xx",
      });
    }
    const over = await collectOpsAlerts(db, {
      failureWindowMs: 60_000,
      failureThreshold: 2,
    });
    const hit = over.filter((a) => a.kind === "call_failures");
    expect(hit).toHaveLength(1);
    expect(hit[0].severity).toBe("warn");
    // auth_error·field_mismatch는 스파이크 집계에 섞이지 않는다 —
    // 윈도는 하한만 있으므로 미래 시각으로 옮겨 실제 행과 격리해
    // 건수를 정확히 단정한다
    const past = new Date("2030-01-01T12:00:00Z");
    const backdate = async (result: string) => {
      const [r] = await db
        .insert(schema.externalCalls)
        .values({
          provider: "hiworks",
          operation: "op",
          correlationId: `ops-past-${randomUUID()}`,
          result: result as (typeof schema.externalCalls.$inferInsert)["result"],
        })
        .returning();
      await db
        .update(schema.externalCalls)
        .set({ createdAt: past })
        .where(eq(schema.externalCalls.id, r.id));
    };
    await backdate("http_5xx");
    await backdate("http_5xx");
    await backdate("timeout");
    await backdate("auth_error");
    await backdate("field_mismatch");
    const isolated = await collectOpsAlerts(db, {
      now: new Date("2030-01-02T00:00:00Z"),
      failureWindowMs: 24 * 60 * 60_000,
      failureThreshold: 1,
    });
    const isolatedHit = isolated.find((a) => a.kind === "call_failures");
    // 5건 중 스파이크 집계는 http_5xx·timeout 3건만
    expect(isolatedHit?.detail.count).toBe(3);
    // 미래 시각 행은 이후 테스트의 윈도에도 잡히므로 정리한다
    await db
      .delete(schema.externalCalls)
      .where(
        sql`${schema.externalCalls.correlationId} like 'ops-past-%'`,
      );
    // 임계 이하면 알림 없음 — 성공 호출은 실패 집계에 섞이지 않는다
    await db.insert(schema.externalCalls).values({
      provider: "hiworks",
      operation: "approval.documents",
      correlationId: `ops-ok-${randomUUID()}`,
      result: "success",
    });
    const under = await collectOpsAlerts(db, {
      failureWindowMs: 60_000,
      failureThreshold: 100,
    });
    expect(under.filter((a) => a.kind === "call_failures")).toHaveLength(0);
  });

  it("실패 건수가 다음 임계 배수로 올라가면 새 fingerprint로 재알림한다", async () => {
    // 공유 DB에 남은 과거 dedupe 감사와 충돌하지 않도록 실행마다
    // 고유한 버킷 번호를 쓴다 (버킷 = floor(count/threshold))
    const bucket = 1000 + Math.floor(Math.random() * 1_000_000);
    const alertFor = (b: number) => ({
      kind: "call_failures" as const,
      severity: "warn" as const,
      orderId: null,
      message: "m",
      detail: { count: b * 10, threshold: 10, windowMs: 60_000 },
    });
    const fpOf = (b: number) => `call_failures:-:${b}`;
    const auditsFor = async (fp: string) =>
      db
        .select({ id: schema.auditLogs.id })
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.action, "ops.alert"),
            sql`${schema.auditLogs.detail}->>'fingerprint' = ${fp}`,
          ),
        );
    const sinkCalls: string[] = [];
    const sink = async (m: string) => {
      sinkCalls.push(m);
    };
    const send = (b: number) =>
      dispatchOpsAlerts(db, sink, [alertFor(b)]);

    // 첫 발송 → fingerprint 감사
    await send(bucket);
    expect(sinkCalls).toHaveLength(1);
    expect(await auditsFor(fpOf(bucket))).toHaveLength(1);
    // 같은 버킷 재발송 억제
    await send(bucket);
    expect(sinkCalls).toHaveLength(1);
    // 버킷 승격(급증) → 새 fingerprint로 재알림
    await send(bucket + 1);
    expect(sinkCalls).toHaveLength(2);
    expect(await auditsFor(fpOf(bucket + 1))).toHaveLength(1);
  });

  it("리스를 넘긴 sending 발송 클레임은 stale_mail_claim 알림을 낸다", async () => {
    const o = await makeOrder("MAIL_PENDING");
    const stale = new Date(Date.now() - 10 * 60_000);
    const [claim] = await db
      .insert(schema.mailSends)
      .values({
        orderId: o.id,
        toAddress: "f@test.local",
        subject: "발주서",
        result: "sending",
      })
      .returning();
    await db
      .update(schema.mailSends)
      .set({ createdAt: stale })
      .where(eq(schema.mailSends.id, claim.id));
    // 확정된(success) 건과 신선한 sending 건은 알림 대상이 아니다
    await db.insert(schema.mailSends).values({
      orderId: o.id,
      toAddress: "f@test.local",
      subject: "발주서2",
      result: "success",
    });
    const [freshClaim] = await db
      .insert(schema.mailSends)
      .values({
        orderId: o.id,
        toAddress: "f@test.local",
        subject: "발주서3",
        result: "sending",
      })
      .returning();

    const alerts = await collectOpsAlerts(db, { claimStaleMs: 60_000 });
    const hits = alerts.filter((a) => a.kind === "stale_mail_claim");
    const hitIds = hits.map((a) => a.detail.mailSendId);
    expect(hitIds).toContain(claim.id);
    expect(hitIds).not.toContain(freshClaim.id);
  });

  it("일자별 배정 건수와 카운터가 어긋나면 advance_counter_drift를 낸다", async () => {
    // 매번 새 일자로 잔여 카운터 행과의 충돌을 피한다
    const base = `2${String(Math.floor(Math.random() * 800) + 200)}`;
    const driftDate = `${base}-06-15`;
    const shortDate = `${base}-07-10`;
    const okDate = `${base}-06-16`;
    const overDate = `${base}-06-17`;
    // 카운터 행 없음
    await makeOrder("ADVANCE_SCHEDULED", {
      advanceRequestDate: driftDate,
      advanceAmount: 1000,
    });
    // 카운터 < 배정 건수 (한도 우회 흔적)
    await makeOrder("ADVANCE_SCHEDULED", {
      advanceRequestDate: shortDate,
      advanceAmount: 1000,
    });
    await makeOrder("ADVANCE_SCHEDULED", {
      advanceRequestDate: shortDate,
      advanceAmount: 1000,
    });
    await db
      .insert(schema.advanceRequestDates)
      .values({ requestDate: shortDate, usedCount: 1 })
      .onConflictDoNothing();
    // 카운터 == 배정 건수 → 정합
    await makeOrder("ADVANCE_SCHEDULED", {
      advanceRequestDate: okDate,
      advanceAmount: 1000,
    });
    await db
      .insert(schema.advanceRequestDates)
      .values({ requestDate: okDate, usedCount: 1 })
      .onConflictDoNothing();
    // 카운터 > 배정 건수는 비회수 슬롯의 정상 케이스 → 알림 없음
    await makeOrder("ADVANCE_SCHEDULED", {
      advanceRequestDate: overDate,
      advanceAmount: 1000,
    });
    await db
      .insert(schema.advanceRequestDates)
      .values({ requestDate: overDate, usedCount: 3 })
      .onConflictDoNothing();
    // 카운터는 정상(4)인데 배정 건수가 한도 초과 → 우회 감지
    const overLimitDate = `${base}-06-18`;
    for (let i = 0; i < 5; i++) {
      await makeOrder("ADVANCE_SCHEDULED", {
        advanceRequestDate: overLimitDate,
        advanceAmount: 1000,
      });
    }
    await db
      .insert(schema.advanceRequestDates)
      .values({ requestDate: overLimitDate, usedCount: 4 })
      .onConflictDoNothing();

    const alerts = await collectOpsAlerts(db);
    const hits = alerts
      .filter((a) => a.kind === "advance_counter_drift")
      .map((a) => String(a.detail.advanceRequestDate));
    expect(hits).toContain(driftDate);
    expect(hits).toContain(shortDate);
    expect(hits).toContain(overLimitDate);
    expect(hits).not.toContain(okDate);
    expect(hits).not.toContain(overDate);
  });

  it("알림 발송은 ops.alert 감사를 남기고 같은 fingerprint는 dedupe된다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      failedStep: "ERP_REGISTER",
      lastError: "boom",
    });
    const sent: string[] = [];
    const sink = async (msg: string) => {
      sent.push(msg);
    };

    const first = await runOpsSweep(db, sink);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    // 메시지에 이번 건의 알림이 포함된다 (공유 DB의 다른 잔여 알림과 함께 올 수 있다)
    expect(sent.some((m) => m.includes("failed_step"))).toBe(true);
    expect(first.dispatched).toBeGreaterThanOrEqual(1);
    const audits = await db
      .select({ detail: schema.auditLogs.detail })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "ops.alert"));
    expect(audits.length).toBeGreaterThan(0);
    expect(
      audits.some(
        (a) =>
          (a.detail as { fingerprint?: string }).fingerprint?.includes(
            "failed_step",
          ),
      ),
    ).toBe(true);

    // 같은 fingerprint는 dedupe 윈도 안에서 재발송하지 않는다 —
    // 공유 DB에서 다른 테스트의 잔여 건이 신규 알림을 만들 수 있으므로
    // 이 건의 fingerprint에 대한 감사 증가가 없는지로 확인한다
    const fp = `failed_step:${o.id}:ERP_REGISTER`;
    const auditsFor = async () =>
      db
        .select({ id: schema.auditLogs.id })
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.action, "ops.alert"),
            sql`${schema.auditLogs.detail}->>'fingerprint' = ${fp}`,
          ),
        );
    expect(await auditsFor()).toHaveLength(1);
    const afterFirst = sent.length;
    const second = await runOpsSweep(db, sink);
    expect(await auditsFor()).toHaveLength(1);
    // 우리 건의 알림은 재발송되지 않았다 (다른 건의 신규 알림은 올 수 있다)
    expect(
      sent.slice(afterFirst).every((m) => !m.includes(o.id)),
    ).toBe(true);
    void second;
  });

  it("sink가 실패하면 감사를 남기지 않아 다음 스윕이 재시도한다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      failedStep: "PDF_GENERATE",
      lastError: "sink check",
    });
    const fp = `failed_step:${o.id}:PDF_GENERATE`;
    const before = await db
      .select({ id: schema.auditLogs.id })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "ops.alert"));
    await expect(
      dispatchOpsAlerts(
        db,
        async () => {
          throw new Error("notify down");
        },
        [
          {
            kind: "failed_step",
            severity: "critical",
            orderId: o.id,
            message: "m",
            detail: { failedStep: "PDF_GENERATE" },
          },
        ],
      ),
    ).rejects.toThrow("notify down");
    const after = await db
      .select({ id: schema.auditLogs.id })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "ops.alert"));
    // 감사가 없으므로 dedupe 대상도 없다 — 다음 스윕이 다시 보낸다
    expect(after.length).toBe(before.length);
    const sent: string[] = [];
    await dispatchOpsAlerts(
      db,
      async (m) => {
        sent.push(m);
      },
      [
        {
          kind: "failed_step",
          severity: "critical",
          orderId: o.id,
          message: "m",
          detail: { failedStep: "PDF_GENERATE" },
        },
      ],
    );
    const audits = await db
      .select({ detail: schema.auditLogs.detail })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "ops.alert"));
    expect(
      audits.some(
        (a) => (a.detail as { fingerprint?: string }).fingerprint === fp,
      ),
    ).toBe(true);
  });

  it("알림 감사의 lastError는 마스킹되어 비밀 패턴이 남지 않는다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      failedStep: "ERP_REGISTER",
      lastError:
        'ecount POST https://x.test/api?session_id=SECRETSES failed {"token":"abc123"}',
    });
    const alerts = await collectOpsAlerts(db);
    const mine = alerts.find(
      (a) => a.kind === "failed_step" && a.orderId === o.id,
    );
    expect(mine).toBeDefined();
    const le = String(mine!.detail.lastError);
    expect(le).not.toContain("SECRETSES");
    expect(le).not.toContain("abc123");
    // 메시지 본문에도 오류 원문이 들어가지 않는다
    expect(mine!.message).not.toContain("SECRETSES");
  });

  it("알림이 없으면 sink를 호출하지 않고 감사도 남기지 않는다", async () => {
    const sent: string[] = [];
    const before = await db
      .select({ id: schema.auditLogs.id })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "ops.alert"));
    const res = await dispatchOpsAlerts(
      db,
      async (m) => {
        sent.push(m);
      },
      [],
    );
    expect(res.dispatched).toBe(0);
    expect(sent).toHaveLength(0);
    const after = await db
      .select({ id: schema.auditLogs.id })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "ops.alert"));
    expect(after.length).toBe(before.length);
  });

  it("failedStep이 남은 건은 stuck 알림에 중복으로 잡히지 않는다", async () => {
    const old = new Date(Date.now() - 72 * 60 * 60_000);
    const both = await makeOrder("ERP_REGISTERING", {
      failedStep: "ERP_REGISTER",
      lastError: "stuck too",
    });
    await db
      .update(schema.purchaseOrders)
      .set({ updatedAt: old })
      .where(eq(schema.purchaseOrders.id, both.id));

    const alerts = await collectOpsAlerts(db, { stuckMs: 24 * 60 * 60_000 });
    const mine = alerts.filter((a) => a.orderId === both.id);
    expect(mine.map((a) => a.kind)).toEqual(["failed_step"]);
  });

  it("동시 스윕은 직렬화되어 같은 알림을 한 번만 발송한다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      failedStep: "ERP_VERIFY",
      lastError: "concurrent",
    });
    const fp = `failed_step:${o.id}:ERP_VERIFY`;
    const alert = {
      kind: "failed_step" as const,
      severity: "critical" as const,
      orderId: o.id,
      message: "m",
      detail: { failedStep: "ERP_VERIFY" },
    };
    const sentA: string[] = [];
    const sentB: string[] = [];
    const [ra, rb] = await Promise.all([
      dispatchOpsAlerts(
        db,
        async (m) => {
          sentA.push(m);
        },
        [alert],
      ),
      dispatchOpsAlerts(
        db,
        async (m) => {
          sentB.push(m);
        },
        [alert],
      ),
    ]);
    // advisory 잠금이 직렬화해 한쪽만 발송하고 다른 쪽은 dedupe로 건너뛴다
    expect(ra.dispatched + rb.dispatched).toBe(1);
    expect(sentA.length + sentB.length).toBe(1);
    const audits = await db
      .select({ detail: schema.auditLogs.detail })
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, "ops.alert"),
          sql`${schema.auditLogs.detail}->>'fingerprint' = ${fp}`,
        ),
      );
    expect(audits).toHaveLength(1);
  });
});
