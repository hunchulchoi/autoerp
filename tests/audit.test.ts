import { describe, expect, it } from "vitest";
import { AUDIT_ACTIONS, recordAudit } from "@/lib/audit";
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
});
