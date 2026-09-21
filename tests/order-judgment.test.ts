import { describe, expect, it } from "vitest";
import {
  applyAdjustment,
  judge,
  OPEN_ORDER_STATUSES,
} from "@/lib/order-judgment";
import { hasDb } from "./env";

const base = {
  availableQty: 0,
  openOrderQty: 0,
  monthlyAvgSales: 100,
  coefficient: 1,
  minOrderQty: 100,
  orderUnit: 50,
  unitCost: 1000,
};

describe("발주 판정식 (judge)", () => {
  it("가용+기발주-월평균x가산지수 < 0 이면 발주 대상이다", () => {
    const r = judge({ ...base, availableQty: 50 }); // 50 - 100 = -50
    expect(r.balance).toBe(-50);
    expect(r.isTarget).toBe(true);
    // 부족 50이지만 발주량은 최소발주수량 기준 → 100
    expect(r.baseQty).toBe(100);
    expect(r.finalQty).toBe(100);
  });

  it("balance가 0 이상이면 대상이 아니다", () => {
    expect(judge({ ...base, availableQty: 100 }).isTarget).toBe(false); // 0
    expect(judge({ ...base, availableQty: 200 }).isTarget).toBe(false);
    expect(judge({ ...base, availableQty: 200 }).baseQty).toBe(0);
  });

  it("기발주량이 부족분을 상쇄한다", () => {
    const r = judge({ ...base, availableQty: 0, openOrderQty: 150 });
    expect(r.balance).toBe(50);
    expect(r.isTarget).toBe(false);
  });

  it("가산지수가 판정에 반영된다", () => {
    // 가산지수 1.5 → 필요 150, 가용 100 → -50 대상
    const r = judge({ ...base, availableQty: 100, coefficient: 1.5 });
    expect(r.isTarget).toBe(true);
    // 가산지수 1 → balance 0 → 비대상
    expect(judge({ ...base, availableQty: 100, coefficient: 1 }).isTarget).toBe(
      false,
    );
  });

  it("부족분이 MOQ보다 크면 발주단위로 올림한다", () => {
    // 부족 260 → 발주단위 50 올림 = 300
    const r = judge({ ...base, availableQty: 0, monthlyAvgSales: 260 });
    expect(r.baseQty).toBe(300);
    // 부족 230 → 올림 250
    expect(
      judge({ ...base, availableQty: 0, monthlyAvgSales: 230 }).baseQty,
    ).toBe(250);
  });

  it("라인 금액은 최종 수량 x 원가다", () => {
    const r = judge({ ...base, monthlyAvgSales: 260 });
    expect(r.lineAmount).toBe(300 * 1000);
  });

  it("비대상이면 수량·금액 0이다", () => {
    const r = judge({ ...base, availableQty: 999 });
    expect(r.finalQty).toBe(0);
    expect(r.lineAmount).toBe(0);
  });
});

describe("가산분 (applyAdjustment)", () => {
  const rule = { minOrderQty: 100, orderUnit: 50 };

  it("기준 수량을 덮어쓰지 않고 별도 가산한다", () => {
    const r = applyAdjustment(300, 50, rule);
    expect(r.finalQty).toBe(350);
    expect(r.errors).toEqual([]);
  });

  it("가산 후에도 최소발주수량·발주단위 검증을 유지한다", () => {
    expect(applyAdjustment(300, 20, rule).errors).toHaveLength(1); // 320 % 50
    expect(applyAdjustment(100, -60, rule).errors.length).toBeGreaterThan(0); // 40 < MOQ
    expect(applyAdjustment(300, -50, rule).errors).toEqual([]); // 250 ok
  });

  it("가산분은 정수여야 한다", () => {
    expect(applyAdjustment(100, 1.5, rule).errors.length).toBeGreaterThan(0);
  });

  it("가산분 0이면 기준 수량 그대로다", () => {
    expect(applyAdjustment(200, 0, rule).finalQty).toBe(200);
  });
});

describe("기발주량 상태 집합", () => {
  it("입고 완료 전 상태만 기발주로 본다", () => {
    // 미입고 구간
    for (const s of [
      "CONFIRMED",
      "ERP_REGISTERING",
      "ERP_VERIFIED",
      "PDF_READY",
      "APPROVAL_DRAFTED",
      "APPROVAL_IN_PROGRESS",
      "MAIL_PENDING",
      "MAIL_SENT",
    ]) {
      expect(OPEN_ORDER_STATUSES.has(s as never)).toBe(true);
    }
    // 입고 완료·종결 — 기발주 아님
    for (const s of [
      "DRAFT",
      "PENDING_CONFIRM",
      "PI_RECEIVED",
      "CLOSED",
      "CANCELED",
    ]) {
      expect(OPEN_ORDER_STATUSES.has(s as never)).toBe(false);
    }
  });
});

describe.skipIf(!hasDb)("프로모션 협의 (실DB)", () => {
  it("협의 요청 → 수락/반려 응답이 기록되고 orderId 추적이 유지된다", async () => {
    const { requestPromotion, respondPromotion } = await import(
      "@/lib/order-judgment"
    );
    const { createDb, schema } = await import("@/db");
    const { eq } = await import("drizzle-orm");
    const db = createDb();
    const tag = `p${Date.now()}`;

    const [fac] = await db
      .insert(schema.factories)
      .values({ code: `F${tag}`.slice(0, 20), name: "공장", contactEmail: "f@e.co" })
      .returning();
    const [item] = await db
      .insert(schema.items)
      .values({
        sku: `SKU-${tag}`,
        name: "품목",
        factoryId: fac.id,
        minOrderQty: 10,
        orderUnit: 10,
      })
      .returning();
    const [reqUser] = await db
      .insert(schema.users)
      .values({
        email: `req-${tag}@demo.local`,
        name: "영업",
        role: "sales",
      })
      .returning();
    const [resUser] = await db
      .insert(schema.users)
      .values({
        email: `res-${tag}@demo.local`,
        name: "발주담당",
        role: "order_manager",
      })
      .returning();
    const [order] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: fac.id,
        orderDate: "2026-09-21",
        idempotencyKey: `idem-${tag}`,
      })
      .returning();

    const ids: string[] = [];
    try {
      const p = await requestPromotion(db, {
        orderId: order.id,
        itemId: item.id,
        requestedBy: reqUser.id,
        qty: 200,
        message: "프로모션 예정",
      });
      ids.push(p.id);
      expect(p.status).toBe("requested");

      const done = await respondPromotion(db, p.id, {
        respondedBy: resUser.id,
        accept: true,
        note: "반영",
      });
      expect(done.status).toBe("accepted");

      // 수락된 건은 다시 응답할 수 없다
      await expect(
        respondPromotion(db, p.id, { respondedBy: resUser.id, accept: false }),
      ).rejects.toThrow();

      // 라인이 삭제돼도 orderId 추적은 유지된다
      const [row] = await db
        .select()
        .from(schema.promotionRequests)
        .where(eq(schema.promotionRequests.id, p.id));
      expect(row.orderId).toBe(order.id);
      expect(row.qty).toBe(200);
    } finally {
      const { inArray } = await import("drizzle-orm");
      if (ids.length) {
        await db
          .delete(schema.promotionRequests)
          .where(inArray(schema.promotionRequests.id, ids));
      }
      await db
        .delete(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, order.id));
      await db
        .delete(schema.users)
        .where(inArray(schema.users.id, [reqUser.id, resUser.id]));
      await db.delete(schema.items).where(eq(schema.items.id, item.id));
      await db.delete(schema.factories).where(eq(schema.factories.id, fac.id));
    }
  });
});
