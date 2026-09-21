import { describe, expect, it, vi } from "vitest";
import { AUDIT_ACTIONS, listOrderAudit, recordAudit } from "@/lib/audit";
import { hasDb } from "./env";

describe("감사 로그 액션", () => {
  it("공고가 요구하는 기록 대상을 모두 커버한다", () => {
    // 판정 근거, 수량 조정, ERP 등록, 결재 진행, 재시도 이력 (공고 18)
    expect(AUDIT_ACTIONS).toContain("order.judged");
    expect(AUDIT_ACTIONS).toContain("line.adjusted");
    expect(AUDIT_ACTIONS).toContain("erp.registered");
    expect(AUDIT_ACTIONS).toContain("erp.verified");
    expect(AUDIT_ACTIONS).toContain("approval.submitted");
    expect(AUDIT_ACTIONS).toContain("approval.completed");
    expect(AUDIT_ACTIONS).toContain("step.retried");
  });

  it("액션은 중복 없는 domain.event 형식이다", () => {
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
    for (const a of AUDIT_ACTIONS) {
      expect(a).toMatch(/^[a-z_]+\.[a-z_]+$/);
    }
  });
});

describe("recordAudit 단위 (mock)", () => {
  it("insert에 orderId·action·detail을 전달한다", async () => {
    const values = vi.fn().mockResolvedValue(undefined);
    const db = { insert: vi.fn(() => ({ values })) };
    await recordAudit(db as never, {
      orderId: "o-1",
      action: "order.judged",
      detail: { candidates: 2 },
    });
    expect(db.insert).toHaveBeenCalledOnce();
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: "o-1",
        actorId: null,
        action: "order.judged",
        detail: { candidates: 2 },
      }),
    );
  });
});

describe.skipIf(!hasDb)("recordAudit (실DB)", () => {
  it("발주 건에 감사 로그를 기록하고 actor 없이도 남긴다", async () => {
    const { createDb, schema } = await import("@/db");
    const db = createDb();
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: `A${Date.now()}`,
        name: "감사테스트공장",
        contactEmail: "a@example.com",
      })
      .returning();
    const [order] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: f.id,
        orderDate: "2026-09-21",
        idempotencyKey: `test-${Date.now()}`,
      })
      .returning();

    await recordAudit(db, {
      orderId: order.id,
      action: "order.judged",
      detail: { candidates: 3, rule: "available+open-avg*coef<0" },
    });
    await recordAudit(db, {
      orderId: order.id,
      action: "erp.registered",
      detail: { slipNo: "SLIP-1" },
    });

    const { desc, eq } = await import("drizzle-orm");
    const rows = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, order.id))
      .orderBy(desc(schema.auditLogs.createdAt));
    expect(rows).toHaveLength(2);
    expect(rows[0].action).toBe("erp.registered");
    expect(rows[1].action).toBe("order.judged");
    expect(rows[1].detail).toMatchObject({ candidates: 3 });
  });

  it("트랜잭션 롤백 시 업무 변경과 감사 로그가 함께 취소된다", async () => {
    const { createDb, schema } = await import("@/db");
    const { eq, and } = await import("drizzle-orm");
    const db = createDb();
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: `R${Date.now()}`,
        name: "롤백공장",
        contactEmail: "r@example.com",
      })
      .returning();
    const [order] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: f.id,
        orderDate: "2026-09-21",
        idempotencyKey: `rb-${Date.now()}`,
      })
      .returning();

    await expect(
      db.transaction(async (tx) => {
        await tx
          .update(schema.purchaseOrders)
          .set({ status: "PENDING_CONFIRM" })
          .where(eq(schema.purchaseOrders.id, order.id));
        await recordAudit(tx, {
          orderId: order.id,
          action: "order.judged",
          detail: { from: "tx" },
        });
        throw new Error("business failure");
      }),
    ).rejects.toThrow("business failure");

    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.orderId, order.id),
          eq(schema.auditLogs.action, "order.judged"),
        ),
      );
    expect(logs).toHaveLength(0); // 로그도 롤백 — 원자성 보장
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("DRAFT"); // 상태 변경도 롤백
  });

  it("actorId와 detail 안의 원가는 조회 시 역할에 따라 마스킹된다", async () => {
    const { createDb, schema } = await import("@/db");
    const { eq } = await import("drizzle-orm");
    const db = createDb();
    const [u] = await db
      .insert(schema.users)
      .values({
        email: `u${Date.now()}@example.com`,
        name: "테스터",
        role: "cost_admin",
      })
      .returning();
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: `M${Date.now()}`,
        name: "마스킹공장",
        contactEmail: "m@example.com",
      })
      .returning();
    const [order] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: f.id,
        orderDate: "2026-09-21",
        idempotencyKey: `mk-${Date.now()}`,
      })
      .returning();
    await recordAudit(db, {
      orderId: order.id,
      actorId: u.id,
      action: "erp.registered",
      detail: { slipNo: "S1", totalAmount: 9900 },
    });

    const forAdmin = await listOrderAudit(db, order.id, "cost_admin");
    expect(forAdmin[0].actorId).toBe(u.id);
    expect((forAdmin[0].detail as { totalAmount: number }).totalAmount).toBe(9900);

    const forSales = await listOrderAudit(db, order.id, "sales");
    expect((forSales[0].detail as { totalAmount: unknown }).totalAmount).toBeNull();
    expect(forSales[0].action).toBe("erp.registered");

    const { sql } = await import("drizzle-orm");
    // CHECK 제약: enum 밖 액션은 DB가 거부
    await expect(
      db.execute(sql`INSERT INTO audit_logs (order_id, action) VALUES (${order.id}, 'bogus.action')`),
    ).rejects.toThrow();
  });
});
