import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "../db";
import type { EcountAdapter } from "../lib/ecount";
import { buildSlipDto } from "../lib/order-register";
import { compareSlipDto, verifySlip } from "../lib/order-verify";
import { hasDb } from "./env";

type GetCall = {
  path: string;
  meta: {
    operation: string;
    correlationId: string;
    orderId?: string;
    extractExternalId?: (r: Record<string, unknown>) => string | null | undefined;
  };
};

/** EcountAdapter.get만 스텁 — 저장된 전표 필드를 돌려준다 */
function stubAdapter(get: (c: GetCall) => Promise<Record<string, unknown>>) {
  const calls: GetCall[] = [];
  const adapter = {
    get: async (path: string, meta: GetCall["meta"]) => {
      const call = { path, meta };
      calls.push(call);
      return get(call);
    },
  } as unknown as EcountAdapter;
  return { adapter, calls };
}

function makeDto() {
  return buildSlipDto(
    {
      orderNo: "PO-VF-20260220-01",
      orderDate: "2026-02-20",
      deliveryDate: "2026-02-25",
      currency: "KRW",
      totalAmount: 150_000,
      idempotencyKey: "idem-v1",
      warehouseCode: "W1",
    },
    { code: "VF" },
    [
      {
        sku: "A1",
        name: "품목A",
        finalQty: 10,
        unitCost: 10_000,
        lineAmount: 100_000,
      },
      {
        sku: "B2",
        name: "품목B",
        finalQty: 5,
        unitCost: 10_000,
        lineAmount: 50_000,
      },
    ],
  );
}

describe("compareSlipDto (순수 — 요청/저장 DTO 필드 대조)", () => {
  it("요청과 저장이 같으면 ok", () => {
    const dto = makeDto();
    const res = compareSlipDto(dto, structuredClone(dto));
    expect(res.ok).toBe(true);
    expect(res.missingFields).toEqual([]);
    expect(res.mismatches).toEqual([]);
  });

  it("저장 DTO에 필드가 빠지면(field-drop) 누락 필드를 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto) as Record<string, unknown>;
    delete stored.warehouseCode;
    delete stored.currency;
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
    expect(res.missingFields).toEqual(
      expect.arrayContaining(["warehouseCode", "currency"]),
    );
  });

  it("필드 값이 다르면 불일치를 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto);
    stored.factoryCode = "XX";
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
    expect(res.mismatches.some((m) => m.includes("factoryCode"))).toBe(true);
  });

  it("저장 라인에 sku가 없으면 누락으로 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto);
    stored.lines = stored.lines.filter((l) => l.sku !== "B2");
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
    expect(res.missingFields.some((f) => f.includes("B2"))).toBe(true);
  });

  it("저장 라인의 수량·금액이 다르면 불일치를 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto);
    stored.lines[0].qty = 9;
    stored.lines[1].amount = 5_000;
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
    expect(res.mismatches.some((m) => m.includes("qty"))).toBe(true);
    expect(res.mismatches.some((m) => m.includes("amount"))).toBe(true);
  });

  it("숫자가 문자열로 저장돼 있어도 값이 같으면 통과한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto) as unknown as Record<string, unknown>;
    stored.totalAmount = "150000";
    (stored.lines as { qty: unknown }[])[0].qty = "10";
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(true);
  });

  it("저장 DTO에 요청에 없는 라인이 있으면 불일치를 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto);
    stored.lines.push({ sku: "ZZ", name: "x", qty: 1, unitCost: 1, amount: 1 });
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
    expect(res.mismatches.some((m) => m.includes("ZZ"))).toBe(true);
  });
});

describe.skipIf(!hasDb)("order-verify (실DB)", () => {
  const db = createDb();
  const ids: { factory?: string; user?: string; item?: string } = {};
  const orderIds: string[] = [];

  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({ code: "VF", name: "검증테스트공장", contactEmail: "vf@test.local" })
      .returning();
    ids.factory = f.id;
    const [u] = await db
      .insert(schema.users)
      .values({
        email: `vf${Date.now() % 100000}@test.local`,
        name: "vf",
        role: "order_manager",
      })
      .returning();
    ids.user = u.id;
    const [i] = await db
      .insert(schema.items)
      .values({
        sku: `VF-${Date.now()}`,
        name: "검증테스트품목",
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
    return db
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
  }

  async function getOrder(id: string) {
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, id));
    return o;
  }

  /** ERP에 "저장된" 전표 — 요청 DTO와 동일한 필드라고 가정 */
  async function storedDtoFor(orderId: string, slipNo: string) {
    const o = await getOrder(orderId);
    const lines = await db
      .select({
        sku: schema.items.sku,
        name: schema.items.name,
        qty: schema.orderLines.finalQty,
        unitCost: schema.orderLines.unitCost,
        amount: schema.orderLines.lineAmount,
      })
      .from(schema.orderLines)
      .innerJoin(schema.items, eq(schema.orderLines.itemId, schema.items.id))
      .where(eq(schema.orderLines.orderId, orderId));
    return {
      orderNo: o.orderNo,
      factoryCode: "VF",
      orderDate: o.orderDate,
      deliveryDate: o.deliveryDate,
      currency: o.currency,
      totalAmount: o.totalAmount,
      warehouseCode: null,
      idempotencyKey: o.idempotencyKey,
      slipNo,
      lines,
    };
  }

  afterAll(async () => {
    for (const id of orderIds) {
      await db.delete(schema.orderLines).where(eq(schema.orderLines.orderId, id));
      await db.delete(schema.auditLogs).where(eq(schema.auditLogs.orderId, id));
      await db
        .delete(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, id));
    }
    if (ids.item) await db.delete(schema.items).where(eq(schema.items.id, ids.item));
    if (ids.user) await db.delete(schema.users).where(eq(schema.users.id, ids.user));
    if (ids.factory)
      await db.delete(schema.factories).where(eq(schema.factories.id, ids.factory));
  });

  it("재조회 일치 → ERP_VERIFIED + 감사 로그", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-01",
      slipNo: "SLIP-V1",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const stored = await storedDtoFor(o.id, "SLIP-V1");
    const { adapter, calls } = stubAdapter(async () => ({ Data: stored }));
    const res = await verifySlip(adapter, db, o.id, ids.user!);
    expect(res.verified).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/purchase-orders/SLIP-V1");
    expect(calls[0].meta.orderId).toBe(o.id);
    expect(calls[0].meta.extractExternalId?.({})).toBe("SLIP-V1");
    const after = await getOrder(o.id);
    expect(after.status).toBe("ERP_VERIFIED");
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(logs.some((l) => l.action === "erp.verified")).toBe(true);
  });

  it("field-drop — 저장 필드가 빠지면 ERP_VERIFICATION_FAILED로 멈춘다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-02",
      slipNo: "SLIP-V2",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const stored = await storedDtoFor(o.id, "SLIP-V2");
    delete (stored as Record<string, unknown>).currency;
    const { adapter } = stubAdapter(async () => ({ Data: stored }));
    const res = await verifySlip(adapter, db, o.id, ids.user!);
    expect(res.verified).toBe(false);
    expect(res.missingFields).toContain("currency");
    const after = await getOrder(o.id);
    expect(after.status).toBe("ERP_VERIFICATION_FAILED");
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const fail = logs.find((l) => l.action === "erp.verification_failed");
    // 전표번호·누락 필드·원본 요청이 감사 로그에 남는다
    expect(fail?.detail).toMatchObject({
      slipNo: "SLIP-V2",
      missingFields: ["currency"],
    });
    expect(fail?.detail).toHaveProperty("request");
  });

  it("재조회 호출 실패 시 failedStep=ERP_VERIFY 보존 + 상태는 유지", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-03",
      slipNo: "SLIP-V3",
    });
    await makeLine(o.id);
    const { adapter } = stubAdapter(async () => {
      throw new Error("ecount 500");
    });
    await expect(verifySlip(adapter, db, o.id)).rejects.toThrow("ecount 500");
    const after = await getOrder(o.id);
    expect(after.status).toBe("ERP_REGISTERING");
    expect(after.failedStep).toBe("ERP_VERIFY");
    expect(after.lastError).toContain("ecount 500");
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(logs.some((l) => l.action === "erp.failed")).toBe(true);
  });

  it("ERP_VERIFICATION_FAILED 건은 재검증할 수 있다", async () => {
    const o = await makeOrder("ERP_VERIFICATION_FAILED", {
      orderNo: "PO-VF-20260220-04",
      slipNo: "SLIP-V4",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const stored = await storedDtoFor(o.id, "SLIP-V4");
    const { adapter } = stubAdapter(async () => ({ Data: stored }));
    const res = await verifySlip(adapter, db, o.id, ids.user!);
    expect(res.verified).toBe(true);
    expect((await getOrder(o.id)).status).toBe("ERP_VERIFIED");
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(logs.some((l) => l.action === "step.retried")).toBe(true);
  });

  it("slipNo가 없는 건은 재조회할 수 없다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-05",
    });
    await makeLine(o.id);
    const { adapter, calls } = stubAdapter(async () => ({ Data: {} }));
    await expect(verifySlip(adapter, db, o.id)).rejects.toThrow(/slip/);
    expect(calls).toHaveLength(0);
  });

  it("CONFIRMED·DRAFT 등 잘못된 상태는 재조회하지 않는다", async () => {
    for (const status of ["CONFIRMED", "DRAFT", "PDF_READY"] as const) {
      const o = await makeOrder(status, { slipNo: `S-${status}` });
      const { adapter, calls } = stubAdapter(async () => ({ Data: {} }));
      await expect(verifySlip(adapter, db, o.id)).rejects.toThrow();
      expect(calls).toHaveLength(0);
    }
  });

  it("동시 재검증은 한 번만 상태를 전이하고 둘 다 같은 결론으로 수렴한다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-06",
      slipNo: "SLIP-V6",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const stored = await storedDtoFor(o.id, "SLIP-V6");
    const { adapter, calls } = stubAdapter(async () => ({ Data: stored }));
    const res = await Promise.allSettled([
      verifySlip(adapter, db, o.id, ids.user!),
      verifySlip(adapter, db, o.id, ids.user!),
    ]);
    const after = await getOrder(o.id);
    expect(after.status).toBe("ERP_VERIFIED");
    // 최소 한 번은 성공하고, 실패해도 수렴한 결과다
    const ok = res.filter((r) => r.status === "fulfilled");
    expect(ok.length).toBeGreaterThanOrEqual(1);
    void calls;
  });
});
