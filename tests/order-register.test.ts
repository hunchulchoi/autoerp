import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "../db";
import type { EcountAdapter } from "../lib/ecount";
import {
  buildSlipDto,
  confirmOrder,
  MAX_SLIP_LINES,
  registerSlip,
} from "../lib/order-register";
import { hasDb } from "./env";

type PostCall = {
  path: string;
  body: unknown;
  meta: {
    operation: string;
    correlationId: string;
    idempotencyKey?: string;
    orderId?: string;
    extractExternalId?: (r: Record<string, unknown>) => string | null | undefined;
  };
};

/** EcountAdapter.post만 스텁 — 세션·재시도는 어댑터 테스트가 담당 */
function stubAdapter(post: (c: PostCall) => Promise<Record<string, unknown>>) {
  const calls: PostCall[] = [];
  const adapter = {
    post: async (path: string, body: unknown, meta: PostCall["meta"]) => {
      const call = { path, body, meta };
      calls.push(call);
      return post(call);
    },
  } as unknown as EcountAdapter;
  return { adapter, calls };
}

describe("buildSlipDto (순수 — 전표 요청 DTO)", () => {
  const order = {
    orderNo: "PO-F1-20260220-01",
    orderDate: "2026-02-20",
    deliveryDate: "2026-02-25",
    currency: "KRW",
    totalAmount: 300_000,
    idempotencyKey: "idem-1",
    warehouseId: null,
  };
  const factory = { code: "F1" };
  const lines = [
    { sku: "A1", name: "품목A", finalQty: 10, unitCost: 10_000, lineAmount: 100_000 },
    { sku: "B2", name: "품목B", finalQty: 20, unitCost: 10_000, lineAmount: 200_000 },
  ];

  it("요청 DTO에 발주번호·공장·라인·멱등키가 들어간다", () => {
    const dto = buildSlipDto(
      { ...order, warehouseCode: "W1" },
      factory,
      lines,
    );
    expect(dto).toMatchObject({
      orderNo: "PO-F1-20260220-01",
      factoryCode: "F1",
      orderDate: "2026-02-20",
      deliveryDate: "2026-02-25",
      currency: "KRW",
      totalAmount: 300_000,
      idempotencyKey: "idem-1",
      warehouseCode: "W1",
    });
    expect(dto.lines).toEqual([
      { sku: "A1", name: "품목A", qty: 10, unitCost: 10_000, amount: 100_000 },
      { sku: "B2", name: "품목B", qty: 20, unitCost: 10_000, amount: 200_000 },
    ]);
  });

  it("라인이 0건이면 거부", () => {
    expect(() => buildSlipDto(order, factory, [])).toThrow(/라인/);
  });

  it(`라인이 ${MAX_SLIP_LINES}건을 넘으면 거부`, () => {
    const many = Array.from({ length: MAX_SLIP_LINES + 1 }, (_, i) => ({
      sku: `S${i}`,
      name: `품목${i}`,
      finalQty: 1,
      unitCost: 1,
      lineAmount: 1,
    }));
    expect(() => buildSlipDto(order, factory, many)).toThrow(/300/);
  });

  it("발주번호 없는 건은 전표를 만들 수 없다", () => {
    expect(() =>
      buildSlipDto({ ...order, orderNo: null }, factory, lines),
    ).toThrow(/발주번호/);
  });
});

describe.skipIf(!hasDb)("order-register (실DB)", () => {
  const db = createDb();
  const ids: { factory?: string; user?: string; item?: string } = {};
  const orderIds: string[] = [];

  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({ code: "RG", name: "등록테스트공장", contactEmail: "rg@test.local" })
      .returning();
    ids.factory = f.id;
    const [u] = await db
      .insert(schema.users)
      .values({
        email: `rg${Date.now() % 100000}@test.local`,
        name: "rg",
        role: "order_manager",
      })
      .returning();
    ids.user = u.id;
    const [i] = await db
      .insert(schema.items)
      .values({
        sku: `RG-${Date.now()}`,
        name: "등록테스트품목",
        factoryId: f.id,
        minOrderQty: 10,
        orderUnit: 10,
        unitCost: 5000,
      })
      .returning();
    ids.item = i.id;
  });

  async function makeOrder(
    status: (typeof schema.purchaseOrders.$inferInsert)["status"],
    extra: Partial<typeof schema.purchaseOrders.$inferInsert> = {},
  ) {
    const [o] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: ids.factory!,
        orderDate: "2026-02-20",
        idempotencyKey: randomUUID(),
        status,
        ...extra,
      })
      .returning();
    orderIds.push(o.id);
    return o;
  }

  async function makeLine(orderId: string, qty = 10) {
    const [l] = await db
      .insert(schema.orderLines)
      .values({
        orderId,
        itemId: ids.item!,
        availableQty: 0,
        openOrderQty: 0,
        monthlyAvgSales: 0,
        coefficient: 1,
        baseQty: qty,
        adjustmentQty: 0,
        finalQty: qty,
        unitCost: 5000,
        lineAmount: qty * 5000,
      })
      .returning();
    return l;
  }

  async function getOrder(id: string) {
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, id));
    return o;
  }

  afterAll(async () => {
    for (const id of orderIds) {
      await db.delete(schema.orderLines).where(eq(schema.orderLines.orderId, id));
      await db.delete(schema.auditLogs).where(eq(schema.auditLogs.orderId, id));
      await db.delete(schema.orderNumberSequences).where(
        eq(schema.orderNumberSequences.factoryId, ids.factory!),
      );
      await db.delete(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, id));
    }
    if (ids.item) await db.delete(schema.items).where(eq(schema.items.id, ids.item));
    if (ids.user) await db.delete(schema.users).where(eq(schema.users.id, ids.user));
    if (ids.factory)
      await db.delete(schema.factories).where(eq(schema.factories.id, ids.factory));
  });

  describe("confirmOrder", () => {
    it("PENDING_CONFIRM → CONFIRMED + 발주번호 원자 채번 + 감사 로그", async () => {
      const o = await makeOrder("PENDING_CONFIRM");
      const res = await confirmOrder(db, o.id, ids.user!);
      expect(res.orderNo).toMatch(/^PO-RG-20260220-\d{2,}$/);
      const after = await getOrder(o.id);
      expect(after.status).toBe("CONFIRMED");
      expect(after.orderNo).toBe(res.orderNo);
      expect(after.confirmedBy).toBe(ids.user);
      expect(after.confirmedAt).not.toBeNull();
      const logs = await db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.orderId, o.id));
      expect(logs.some((l) => l.action === "order.confirmed")).toBe(true);
    });

    it("같은 공장·날짜 연속 확인은 순번이 증가한다", async () => {
      const a = await makeOrder("PENDING_CONFIRM");
      const b = await makeOrder("PENDING_CONFIRM");
      const ra = await confirmOrder(db, a.id, ids.user!);
      const rb = await confirmOrder(db, b.id, ids.user!);
      expect(ra.orderNo).not.toBe(rb.orderNo);
      expect(Number(ra.orderNo.split("-").at(-1)) + 1).toBe(
        Number(rb.orderNo.split("-").at(-1)),
      );
    });

    it("확인 안 된(DRAFT) 건은 확인할 수 없다", async () => {
      const o = await makeOrder("DRAFT");
      await expect(confirmOrder(db, o.id, ids.user!)).rejects.toThrow();
      expect((await getOrder(o.id)).orderNo).toBeNull();
    });

    it("동시 확인 요청은 하나만 성공한다", async () => {
      const o = await makeOrder("PENDING_CONFIRM");
      const res = await Promise.allSettled([
        confirmOrder(db, o.id, ids.user!),
        confirmOrder(db, o.id, ids.user!),
      ]);
      const ok = res.filter((r) => r.status === "fulfilled");
      expect(ok).toHaveLength(1);
      // 발주번호는 하나만 부여됐다
      const orders = await db
        .select()
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, o.id));
      expect(orders).toHaveLength(1);
    });
  });

  describe("registerSlip", () => {
    const okAdapter = (slipNo = "SLIP-1") =>
      stubAdapter(async () => ({ Data: { SLIP_NO: slipNo } }));

    it("CONFIRMED 건 전표 등록 → slipNo 저장 + ERP_REGISTERING + 감사 로그", async () => {
      const o = await makeOrder("CONFIRMED", {
        orderNo: `PO-RG-20260220-${randomUUID().slice(0, 4)}`,
        currency: "KRW",
        totalAmount: 50_000,
      });
      await makeLine(o.id, 10);
      const { adapter, calls } = okAdapter();
      const res = await registerSlip(adapter, db, o.id, ids.user!);
      expect(res.slipNo).toBe("SLIP-1");
      expect(calls).toHaveLength(1);
      expect(calls[0].path).toBe("/purchase-orders");
      expect(calls[0].meta.idempotencyKey).toBe(o.idempotencyKey);
      expect(calls[0].meta.orderId).toBe(o.id);
      const body = calls[0].body as { orderNo: string; lines: unknown[] };
      expect(body.orderNo).toBe(o.orderNo);
      expect(body.lines).toHaveLength(1);
      const after = await getOrder(o.id);
      expect(after.status).toBe("ERP_REGISTERING");
      expect(after.slipNo).toBe("SLIP-1");
      const logs = await db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.orderId, o.id));
      expect(logs.some((l) => l.action === "erp.registered")).toBe(true);
    });

    it("확인 전(PENDING_CONFIRM) 건은 등록할 수 없다 — 확인 잠금", async () => {
      const o = await makeOrder("PENDING_CONFIRM");
      await makeLine(o.id);
      const { adapter, calls } = okAdapter();
      await expect(registerSlip(adapter, db, o.id, ids.user!)).rejects.toThrow();
      expect(calls).toHaveLength(0);
      expect((await getOrder(o.id)).status).toBe("PENDING_CONFIRM");
    });

    it("slipNo가 이미 있으면 재등록하지 않고 기존 번호를 돌려준다", async () => {
      const o = await makeOrder("ERP_REGISTERING", {
        orderNo: "PO-RG-20260220-99",
        slipNo: "SLIP-EXIST",
      });
      const { adapter, calls } = okAdapter();
      const res = await registerSlip(adapter, db, o.id, ids.user!);
      expect(res.slipNo).toBe("SLIP-EXIST");
      expect(calls).toHaveLength(0);
    });

    it("등록 호출 실패 시 failedStep=ERP_REGISTER + lastError + 감사 로그", async () => {
      const o = await makeOrder("CONFIRMED", {
        orderNo: "PO-RG-20260220-98",
      });
      await makeLine(o.id);
      const { adapter } = stubAdapter(async () => {
        throw new Error("ecount timeout");
      });
      await expect(registerSlip(adapter, db, o.id, ids.user!)).rejects.toThrow(
        "ecount timeout",
      );
      const after = await getOrder(o.id);
      expect(after.status).toBe("ERP_REGISTERING");
      expect(after.failedStep).toBe("ERP_REGISTER");
      expect(after.lastError).toContain("ecount timeout");
      const logs = await db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.orderId, o.id));
      expect(logs.some((l) => l.action === "erp.failed")).toBe(true);
    });

    it("실패 후 재실행 — 같은 멱등키로 재등록해 ERP 중복 없이 slipNo를 얻는다", async () => {
      const o = await makeOrder("CONFIRMED", {
        orderNo: "PO-RG-20260220-97",
      });
      await makeLine(o.id);
      let fail = true;
      const { adapter, calls } = stubAdapter(async () => {
        if (fail) {
          fail = false;
          throw new Error("timeout");
        }
        // mock ERP: 같은 idempotencyKey 재요청은 기존 slipNo 반환
        return { Data: { SLIP_NO: "SLIP-DUP-SAFE" } };
      });
      await expect(registerSlip(adapter, db, o.id)).rejects.toThrow();
      const res = await registerSlip(adapter, db, o.id);
      expect(res.slipNo).toBe("SLIP-DUP-SAFE");
      // 두 호출 모두 같은 멱등키
      expect(calls.map((c) => c.meta.idempotencyKey)).toEqual([
        o.idempotencyKey,
        o.idempotencyKey,
      ]);
      const after = await getOrder(o.id);
      expect(after.slipNo).toBe("SLIP-DUP-SAFE");
      expect(after.failedStep).toBeNull();
    });
  });
});
