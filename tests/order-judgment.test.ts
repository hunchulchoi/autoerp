import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, schema } from "../db";
import { ORDER_STATUSES } from "../lib/order-state";
import {
  applyAdjustment,
  getOpenOrderQty,
  judge,
  listPromotions,
  OPEN_ORDER_STATUSES,
  requestPromotion,
  respondPromotion,
} from "../lib/order-judgment";
import { hasDb } from "./env";

// 감사 로그 저장 실패 시 업무 변경이 함께 롤백되는지 검증하기 위한 센티널 mock
vi.mock("../lib/audit", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/audit")>();
  const maybeFail = (entry: { detail?: Record<string, unknown> | null }) => {
    if (entry.detail?.qty === 999999 || entry.detail?.note === "__FAIL_AUDIT__") {
      throw new Error("audit insert failed (sentinel)");
    }
  };
  return {
    ...orig,
    recordAudit: async (db: unknown, entry: never) => {
      maybeFail(entry);
      return orig.recordAudit(db as never, entry);
    },
    recordOrphanAudit: async (db: unknown, entry: never) => {
      maybeFail(entry);
      return orig.recordOrphanAudit(db as never, entry);
    },
  };
});

describe("judge (공고 판정식: 가용 + 기발주 − 월평균 × 가산지수 < 0)", () => {
  const base = {
    monthlyAvgSales: 100,
    coefficient: 1.2,
    minOrderQty: 100,
    orderUnit: 50,
    unitCost: 1000,
  };

  it("balance가 음수면 발주 대상", () => {
    const r = judge({ ...base, availableQty: 50, openOrderQty: 10 });
    // 60 - 120 = -60
    expect(r.isTarget).toBe(true);
    expect(r.balance).toBe(-60);
    expect(r.errors).toEqual([]);
  });

  it("balance가 0 이상이면 비대상", () => {
    const r = judge({ ...base, availableQty: 100, openOrderQty: 20 });
    expect(r.balance).toBe(0);
    expect(r.isTarget).toBe(false);
    expect(r.finalQty).toBe(0);
    expect(r.errors).toEqual([]);
  });

  it("기발주량이 부족분을 메우면 비대상", () => {
    const r = judge({ ...base, availableQty: 50, openOrderQty: 70 });
    expect(r.balance).toBe(0);
    expect(r.isTarget).toBe(false);
  });

  it("기준 발주량은 최소발주수량 기준 (부족분 크기와 무관하게 임의 보충하지 않음)", () => {
    // 부족 260이어도 baseQty는 MOQ — 추가 물량은 가산분 채널로 입력
    const r = judge({ ...base, availableQty: -140, openOrderQty: 0 });
    expect(r.balance).toBe(-260);
    expect(r.baseQty).toBe(100);
    expect(r.finalQty).toBe(100);
  });

  it("라인 금액 = 최종 수량 × 단가", () => {
    const r = judge({ ...base, availableQty: 0, openOrderQty: 0 });
    expect(r.lineAmount).toBe(100 * 1000);
  });

  it("float 잔차로 극소 음수 balance가 나와도 오판정하지 않는다", () => {
    // 0.1×3 = 0.30000000000000004 → 보정 없으면 balance = -4e-17 (음수 잔차)
    const r = judge({
      ...base,
      monthlyAvgSales: 0.1,
      coefficient: 3,
      availableQty: 0.3,
      openOrderQty: 0,
    });
    expect(r.isTarget).toBe(false);
  });

  it("소수 6자리 범위의 실제 부족은 발주 대상이다", () => {
    // avail 0.299999 vs 기대 0.3 → balance -0.000001 (실제 음수)
    const r = judge({
      ...base,
      monthlyAvgSales: 0.1,
      coefficient: 3,
      availableQty: 0.299999,
      openOrderQty: 0,
    });
    expect(r.isTarget).toBe(true);
  });

  it("가산분이 유효하면 errors 없이 합산되고 baseQty는 보존", () => {
    const r = judge({ ...base, availableQty: 0, openOrderQty: 0, adjustmentQty: 100 });
    expect(r.baseQty).toBe(100);
    expect(r.finalQty).toBe(200);
    expect(r.errors).toEqual([]);
  });

  it("judge 경로에서도 가산분 위반이 errors로 반환된다 (유실 금지)", () => {
    const r = judge({ ...base, availableQty: 0, openOrderQty: 0, adjustmentQty: 20 });
    // base 100 + 20 = 120, orderUnit 50 배수 아님
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.baseQty).toBe(0);
    expect(r.finalQty).toBe(0);
    expect(r.lineAmount).toBe(0);
  });

  it("가산분이 MOQ를 깎아내리는 음수면 errors", () => {
    const r = judge({ ...base, availableQty: 0, openOrderQty: 0, adjustmentQty: -60 });
    expect(r.errors.some((e) => e.includes("minOrderQty"))).toBe(true);
    expect(r.finalQty).toBe(0);
  });

  it("소수 가산분 거부", () => {
    const r = judge({ ...base, availableQty: 0, openOrderQty: 0, adjustmentQty: 1.5 });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.finalQty).toBe(0);
  });

  it("비대상 품목의 잘못된 가산분도 오류로 반환된다 (silent ignore 금지)", () => {
    for (const adjustmentQty of [-50, -1.5, NaN]) {
      const r = judge({ ...base, availableQty: 200, openOrderQty: 0, adjustmentQty });
      expect(r.errors.length, `adjustmentQty=${adjustmentQty}`).toBeGreaterThan(0);
      expect(r.finalQty).toBe(0);
    }
  });

  it("minOrderQty가 orderUnit 배수가 아니면 errors (기준정보 부정합 방어)", () => {
    const r = judge({
      ...base,
      minOrderQty: 120,
      orderUnit: 50,
      availableQty: 0,
      openOrderQty: 0,
    });
    expect(r.errors.some((e) => e.includes("orderUnit"))).toBe(true);
    expect(r.finalQty).toBe(0);
    expect(r.lineAmount).toBe(0);
  });

  it("비대상이어도 minOrderQty가 orderUnit 배수가 아니면 기준정보 오류", () => {
    const r = judge({
      ...base,
      minOrderQty: 120,
      orderUnit: 50,
      availableQty: 200,
      openOrderQty: 0,
    });
    expect(r.isTarget).toBe(false);
    expect(r.errors.some((e) => e.includes("orderUnit"))).toBe(true);
  });

  it("비대상 품목에 양수 가산분 입력 시 수동 추가 발주가 가능하다", () => {
    const r = judge({ ...base, availableQty: 200, openOrderQty: 0, adjustmentQty: 100 });
    expect(r.isTarget).toBe(false);
    expect(r.baseQty).toBe(0);
    expect(r.finalQty).toBe(100);
    expect(r.errors).toEqual([]);
  });

  it("비대상 품목의 가산분도 MOQ·발주단위 검증을 받는다", () => {
    const r = judge({ ...base, availableQty: 200, openOrderQty: 0, adjustmentQty: 60 });
    // 60 < MOQ 100
    expect(r.errors.some((e) => e.includes("minOrderQty"))).toBe(true);
    expect(r.finalQty).toBe(0);
    expect(r.lineAmount).toBe(0);
  });

  it("orderUnit이 0 이하이면 검증 오류", () => {
    const r = judge({ ...base, orderUnit: 0, availableQty: 0, openOrderQty: 0 });
    expect(r.errors.some((e) => e.includes("orderUnit"))).toBe(true);
    expect(r.finalQty).toBe(0);
    expect(r.lineAmount).toBe(0);
  });

  it("orderUnit이 소수면 검증 오류", () => {
    const r = judge({ ...base, orderUnit: 1.5, availableQty: 0, openOrderQty: 0 });
    expect(r.errors.some((e) => e.includes("orderUnit"))).toBe(true);
    expect(r.finalQty).toBe(0);
    expect(r.lineAmount).toBe(0);
  });

  it("minOrderQty가 소수면 검증 오류", () => {
    const r = judge({ ...base, minOrderQty: 1.5, availableQty: 0, openOrderQty: 0 });
    expect(r.errors.some((e) => e.includes("minOrderQty"))).toBe(true);
  });

  it("minOrderQty가 0 이하이면 검증 오류", () => {
    const r = judge({ ...base, minOrderQty: 0, availableQty: 0, openOrderQty: 0 });
    expect(r.errors.some((e) => e.includes("minOrderQty"))).toBe(true);
    expect(r.baseQty).toBe(0);
    expect(r.finalQty).toBe(0);
    expect(r.lineAmount).toBe(0);
  });
});

describe("applyAdjustment (가산분 — 기준 수량 별도 보관)", () => {
  const rule = { minOrderQty: 100, orderUnit: 50 };

  it("유효한 가산분은 합산", () => {
    const r = applyAdjustment(100, 50, rule);
    expect(r.finalQty).toBe(150);
    expect(r.errors).toEqual([]);
  });

  it("감산으로 MOQ 미만이 되면 오류", () => {
    const r = applyAdjustment(100, -50, rule);
    expect(r.errors.some((e) => e.includes("minOrderQty"))).toBe(true);
  });

  it("발주단위 배수가 아니면 오류", () => {
    const r = applyAdjustment(100, 30, rule);
    expect(r.errors.some((e) => e.includes("orderUnit"))).toBe(true);
  });

  it("비정수 가산분 거부", () => {
    const r = applyAdjustment(100, 1.5, rule);
    expect(r.errors.some((e) => e.includes("integer"))).toBe(true);
  });
});

describe("OPEN_ORDER_STATUSES (기발주 상태)", () => {
  it("CONFIRMED부터 종결 전까지는 기발주 (PI 접수·반려 포함)", () => {
    for (const s of [
      "CONFIRMED", "ERP_VERIFIED", "APPROVAL_REJECTED", "MAIL_SENT",
      "PI_RECEIVED", "SEAL_IN_PROGRESS", "ADVANCE_IN_PROGRESS",
      "ADVANCE_REJECTED",
    ] as const) {
      expect(OPEN_ORDER_STATUSES.has(s), s).toBe(true);
    }
  });

  it("미확정·종결 상태는 기발주가 아님", () => {
    for (const s of [
      "DRAFT", "PENDING_CONFIRM", "CLOSED", "CANCELED",
    ] as const) {
      expect(OPEN_ORDER_STATUSES.has(s), s).toBe(false);
    }
  });

  it("전체 상태와의 전수 동등성 — 새 상태 추가 시 기발주 포함 여부 재검토 강제", () => {
    const closed = new Set(["DRAFT", "PENDING_CONFIRM", "CLOSED", "CANCELED"]);
    const expected = new Set(ORDER_STATUSES.filter((s) => !closed.has(s)));
    expect(new Set(OPEN_ORDER_STATUSES)).toEqual(expected);
  });
});

describe.skipIf(!hasDb)("프로모션 협의·기발주량 (실DB)", () => {
  const db = hasDb ? createDb() : (null as unknown as ReturnType<typeof createDb>);
  const ids: { factory?: string; item?: string; user?: string; user2?: string } = {};
  const orderIds: string[] = [];
  const promoIds: string[] = [];

  beforeAll(seed);

  async function seed() {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: `FP${Date.now() % 100000}`,
        name: "프로모션공장",
        contactEmail: "promo@factory.test",
      })
      .returning();
    ids.factory = f.id;
    const [i] = await db
      .insert(schema.items)
      .values({
        sku: `PR-${Date.now()}`,
        name: "프로모션품목",
        factoryId: f.id,
        minOrderQty: 10,
        orderUnit: 10,
        unitCost: 1000,
      })
      .returning();
    ids.item = i.id;
    for (const key of ["user", "user2"] as const) {
      const [u] = await db
        .insert(schema.users)
        .values({
          email: `${key}${Date.now() % 100000}@test.local`,
          name: key,
          role: "order_manager",
        })
        .returning();
      ids[key] = u.id;
    }
  }

  async function makeOrder(status: (typeof schema.purchaseOrders.$inferInsert)["status"]) {
    const [o] = await db
      .insert(schema.purchaseOrders)
      .values({
        orderNo: `PO-${randomUUID().slice(0, 8)}`,
        factoryId: ids.factory!,
        orderDate: "2026-02-20",
        idempotencyKey: randomUUID(),
        status,
      })
      .returning();
    orderIds.push(o.id);
    return o;
  }

  afterAll(async () => {
    for (const id of promoIds) {
      await db.delete(schema.promotionRequests).where(eq(schema.promotionRequests.id, id));
    }
    for (const id of orderIds) {
      await db.delete(schema.orderLines).where(eq(schema.orderLines.orderId, id));
      await db.delete(schema.auditLogs).where(eq(schema.auditLogs.orderId, id));
      await db.delete(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, id));
    }
    for (const k of ["user", "user2"] as const) {
      if (ids[k]) {
        await db.delete(schema.auditLogs).where(eq(schema.auditLogs.actorId, ids[k]!));
      }
    }
    if (ids.item) await db.delete(schema.items).where(eq(schema.items.id, ids.item));
    for (const k of ["user", "user2"] as const) {
      if (ids[k]) await db.delete(schema.users).where(eq(schema.users.id, ids[k]));
    }
    if (ids.factory) await db.delete(schema.factories).where(eq(schema.factories.id, ids.factory));
  });

  it("기발주량 = 미입고 상태 발주의 finalQty 합계 (PI_RECEIVED 포함)", async () => {
    const open = await makeOrder("PI_RECEIVED");
    const closed = await makeOrder("CLOSED");
    for (const [order, qty] of [[open, 300], [closed, 500]] as const) {
      await db.insert(schema.orderLines).values({
        orderId: order.id,
        itemId: ids.item!,
        availableQty: 0,
        openOrderQty: 0,
        monthlyAvgSales: 0,
        coefficient: 1,
        baseQty: qty,
        adjustmentQty: 0,
        finalQty: qty,
        unitCost: 1000,
        lineAmount: qty * 1000,
      });
    }
    expect(await getOpenOrderQty(db, ids.item!)).toBe(300);
  });

  it("발주 이력이 없는 품목의 기발주량은 0", async () => {
    const [i] = await db
      .insert(schema.items)
      .values({
        sku: `NP-${Date.now()}`,
        name: "미발주품목",
        factoryId: ids.factory!,
        minOrderQty: 10,
        orderUnit: 10,
        unitCost: 1000,
      })
      .returning();
    try {
      expect(await getOpenOrderQty(db, i.id)).toBe(0);
    } finally {
      await db.delete(schema.items).where(eq(schema.items.id, i.id));
    }
  });

  it("요청 → 다른 담당자 수락", async () => {
    const o = await makeOrder("CONFIRMED");
    const req = await requestPromotion(db, {
      orderId: o.id,
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 50,
      message: "3월 프로모션 예정",
    });
    promoIds.push(req.id);
    expect(req.status).toBe("requested");
    const res = await respondPromotion(db, req.id, {
      respondedBy: ids.user2!,
      accept: true,
    });
    expect(res.status).toBe("accepted");
    expect(res.respondedBy).toBe(ids.user2);
  });

  it("반려도 정상 기록된다", async () => {
    const req = await requestPromotion(db, {
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 20,
    });
    promoIds.push(req.id);
    const res = await respondPromotion(db, req.id, {
      respondedBy: ids.user2!,
      accept: false,
      note: "물량 부족",
    });
    expect(res.status).toBe("rejected");
    expect(res.responseNote).toBe("물량 부족");
  });

  it("이미 응답된 건에 재응답하면 거부된다 (조건부 UPDATE)", async () => {
    const req = await requestPromotion(db, {
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 10,
    });
    promoIds.push(req.id);
    await respondPromotion(db, req.id, { respondedBy: ids.user2!, accept: true });
    await expect(
      respondPromotion(db, req.id, { respondedBy: ids.user2!, accept: false }),
    ).rejects.toThrow("already");
  });

  it("동시 응답 경쟁에서 정확히 하나만 성공한다", async () => {
    const req = await requestPromotion(db, {
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 10,
    });
    promoIds.push(req.id);
    const results = await Promise.allSettled([
      respondPromotion(db, req.id, { respondedBy: ids.user2!, accept: true }),
      respondPromotion(db, req.id, { respondedBy: ids.user2!, accept: false }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    expect(ok.length).toBe(1);
    const [row] = await db
      .select()
      .from(schema.promotionRequests)
      .where(eq(schema.promotionRequests.id, req.id));
    expect(["accepted", "rejected"]).toContain(row.status);
  });

  it("요청·응답 시 감사 로그가 같은 트랜잭션으로 적재된다", async () => {
    const o = await makeOrder("CONFIRMED");
    const req = await requestPromotion(db, {
      orderId: o.id,
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 50,
    });
    promoIds.push(req.id);
    const [reqLog] = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.orderId, o.id),
          eq(schema.auditLogs.action, "promotion.requested"),
        ),
      );
    expect(reqLog).toBeDefined();
    expect(reqLog.actorId).toBe(ids.user);

    await respondPromotion(db, req.id, { respondedBy: ids.user2!, accept: true });
    const [resLog] = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.orderId, o.id),
          eq(schema.auditLogs.action, "promotion.responded"),
        ),
      );
    expect(resLog).toBeDefined();
    expect(resLog.actorId).toBe(ids.user2);
    expect((resLog.detail as { result?: string }).result).toBe("accepted");
  });

  it("감사 로그 저장 실패 시 요청 생성이 롤백된다", async () => {
    const o = await makeOrder("CONFIRMED");
    await expect(
      requestPromotion(db, {
        orderId: o.id,
        itemId: ids.item!,
        requestedBy: ids.user!,
        qty: 999999, // 센티널 — 감사 로그 mock이 실패를 유발
      }),
    ).rejects.toThrow("audit insert failed");
    const rows = await db
      .select()
      .from(schema.promotionRequests)
      .where(eq(schema.promotionRequests.orderId, o.id));
    expect(rows.filter((r) => r.qty === 999999)).toHaveLength(0);
  });

  it("감사 로그 저장 실패 시 응답 상태 변경이 롤백된다", async () => {
    const o = await makeOrder("CONFIRMED");
    const req = await requestPromotion(db, {
      orderId: o.id,
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 10,
    });
    promoIds.push(req.id);
    await expect(
      respondPromotion(db, req.id, {
        respondedBy: ids.user2!,
        accept: true,
        note: "__FAIL_AUDIT__",
      }),
    ).rejects.toThrow("audit insert failed");
    const [row] = await db
      .select()
      .from(schema.promotionRequests)
      .where(eq(schema.promotionRequests.id, req.id));
    expect(row.status).toBe("requested");
    expect(row.respondedBy).toBeNull();
    expect(row.respondedAt).toBeNull();
  });

  it("요청자 본인은 응답할 수 없다", async () => {
    const req = await requestPromotion(db, {
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 10,
    });
    promoIds.push(req.id);
    await expect(
      respondPromotion(db, req.id, { respondedBy: ids.user!, accept: true }),
    ).rejects.toThrow("own");
  });

  it("요청 수량이 양의 정수가 아니면 거부", async () => {
    await expect(
      requestPromotion(db, { itemId: ids.item!, requestedBy: ids.user!, qty: 0 }),
    ).rejects.toThrow("positive integer");
    await expect(
      requestPromotion(db, { itemId: ids.item!, requestedBy: ids.user!, qty: 1.5 }),
    ).rejects.toThrow("positive integer");
  });

  it("listPromotions는 발주·품목·상태로 협의를 조회한다", async () => {
    const o = await makeOrder("CONFIRMED");
    const r1 = await requestPromotion(db, {
      orderId: o.id,
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 10,
    });
    const r2 = await requestPromotion(db, {
      orderId: o.id,
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 20,
    });
    const r3 = await requestPromotion(db, {
      itemId: ids.item!,
      requestedBy: ids.user!,
      qty: 30,
    });
    promoIds.push(r1.id, r2.id, r3.id);
    await respondPromotion(db, r2.id, {
      respondedBy: ids.user2!,
      accept: false,
    });

    const forOrder = await listPromotions(db, { orderId: o.id });
    expect(forOrder.items.map((r) => r.id).sort()).toEqual(
      [r1.id, r2.id].sort(),
    );
    expect(forOrder.truncated).toBe(false);

    const pending = await listPromotions(db, { status: "requested" });
    expect(pending.items.map((r) => r.id)).toContain(r1.id);
    expect(pending.items.map((r) => r.id)).toContain(r3.id);
    expect(pending.items.map((r) => r.id)).not.toContain(r2.id);

    // 같은 품목의 다른 테스트 반려 건이 섞일 수 있어 membership으로 본다
    const forItem = await listPromotions(db, {
      itemId: ids.item!,
      status: "rejected",
    });
    expect(forItem.items.map((r) => r.id)).toContain(r2.id);
    expect(forItem.items.map((r) => r.id)).not.toContain(r1.id);

    // 상한을 넘으면 잘렸음을 신호한다 — 대기 건이 조용히 누락되지 않게
    const tight = await listPromotions(db, { orderId: o.id, limit: 1 });
    expect(tight.items).toHaveLength(1);
    expect(tight.truncated).toBe(true);
  });
});
