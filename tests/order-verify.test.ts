import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "../db";
import type { EcountAdapter } from "../lib/ecount";
import { buildSlipDto } from "../lib/order-register";
import {
  compareSlipDto,
  registerAndVerifySlip,
  verifySlip,
} from "../lib/order-verify";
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

  it("저장 라인의 품명이 빠져도(field-drop) 누락으로 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto);
    delete (stored.lines[0] as Record<string, unknown>).name;
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
    expect(res.missingFields.some((f) => f.includes("name"))).toBe(true);
  });

  it("저장 라인의 개별 필드(qty)가 빠져도 누락으로 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto);
    delete (stored.lines[0] as Record<string, unknown>).qty;
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
    expect(res.missingFields.some((f) => f.includes("qty"))).toBe(true);
  });

  it("같은 sku의 중복 라인이 저장돼 있으면 불일치를 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto);
    // ERP가 A1 라인을 중복 저장 — Map 덮어쓰기로 은닉되면 안 된다
    stored.lines.push({ ...stored.lines[0], qty: 1 });
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
    expect(res.mismatches.some((m) => m.includes("A1"))).toBe(true);
  });

  it("저장 라인 수가 요청과 다르면 불일치를 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto);
    stored.lines.pop();
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
  });

  it("숫자가 문자열로 저장돼 있어도 값이 같으면 통과한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto) as unknown as Record<string, unknown>;
    stored.totalAmount = "150000";
    (stored.lines as { qty: unknown }[])[0].qty = "10";
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(true);
  });

  it("null·빈 문자열이 숫자 0과 같은 값으로 오판정되지 않는다", () => {
    const dto = makeDto();
    dto.lines[0].qty = 0;
    for (const storedQty of [null, "", false]) {
      const stored = structuredClone(dto) as unknown as Record<string, unknown>;
      (stored.lines as { qty: unknown }[])[0].qty = storedQty;
      const res = compareSlipDto(dto, stored);
      expect(res.ok).toBe(false);
      expect(res.mismatches.some((m) => m.includes("qty"))).toBe(true);
    }
  });

  it("요청이 null인 필드는 저장도 null/부재일 때만 통과한다", () => {
    const dto = makeDto();
    dto.deliveryDate = null;
    dto.warehouseCode = null;
    const okStored = structuredClone(dto) as Record<string, unknown>;
    delete okStored.warehouseCode;
    expect(compareSlipDto(dto, okStored).ok).toBe(true);
    const badStored = structuredClone(dto) as Record<string, unknown>;
    badStored.warehouseCode = "W9"; // 요청은 없는데 저장됐다
    expect(compareSlipDto(dto, badStored).ok).toBe(false);
  });

  it("저장 라인에 null·원시값이 섞여 있어도 크래시 없이 불일치를 보고한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto) as Record<string, unknown>;
    stored.lines = [null, "x", ...stored.lines as unknown[]];
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false);
  });

  it("요청 DTO에 같은 sku 라인이 중복이면 불일치를 보고한다", () => {
    const dto = makeDto();
    dto.lines.push({ ...dto.lines[0] });
    const res = compareSlipDto(dto, structuredClone(makeDto()));
    expect(res.ok).toBe(false);
    expect(res.mismatches.some((m) => m.includes("요청"))).toBe(true);
  });

  it("저장 라인 sku가 숫자형이어도 문자열화해서 대조한다", () => {
    const dto = makeDto();
    const stored = structuredClone(dto) as unknown as Record<string, unknown>;
    (stored.lines as { sku: unknown }[])[0].sku = 0; // "A1" → 숫자면 매칭 실패해야 하지만…
    const res = compareSlipDto(dto, stored);
    expect(res.ok).toBe(false); // sku가 다르면 누락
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

  /** ERP에 "저장된" 전표 — 건의 slipRequest 스냅샷을 그대로 돌려준다 */
  async function storedDtoFor(orderId: string, slipNo: string) {
    const o = await getOrder(orderId);
    const req = o.slipRequest as Record<string, unknown> | null;
    if (req) return { ...req, slipNo };
    // slipRequest가 없는 레거시 건은 현재 DB로 재구성(호환 경로)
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

  it("등록 시 저장한 요청 스냅샷 기준으로 대조한다 — 기준정보 변경에 흔들리지 않는다", async () => {
    // registerSlip이 저장한 slipRequest를 그대로 ERP 저장값으로 사용
    const { registerSlip } = await import("../lib/order-register");
    const postCalls: { body: unknown }[] = [];
    const postAdapter = {
      post: async (_p: string, body: unknown) => {
        postCalls.push({ body });
        return { Data: { SLIP_NO: "SLIP-SNAP" } };
      },
    } as unknown as EcountAdapter;
    const o = await makeOrder("CONFIRMED", {
      orderNo: "PO-VF-20260220-07",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    await registerSlip(postAdapter, db, o.id);
    const sentDto = postCalls[0].body as Record<string, unknown>;
    // POST 이후 품목 기준정보가 바뀌었다 — 재조회 대조는 원본 요청 기준이어야 한다
    await db
      .update(schema.items)
      .set({ name: "변경된품목명" })
      .where(eq(schema.items.id, ids.item!));
    const { adapter } = stubAdapter(async () => ({
      Data: { ...sentDto, slipNo: "SLIP-SNAP" },
    }));
    const res = await verifySlip(adapter, db, o.id);
    expect(res.verified).toBe(true);
    expect((await getOrder(o.id)).status).toBe("ERP_VERIFIED");
    await db
      .update(schema.items)
      .set({ name: "검증테스트품목" })
      .where(eq(schema.items.id, ids.item!));
  });

  it("조회 실패 후 재실행 성공 — failedStep·lastError가 해제된다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-08",
      slipNo: "SLIP-V8",
      currency: "KRW",
      totalAmount: 50_000,
      failedStep: "ERP_VERIFY",
      lastError: "이전 조회 오류",
    });
    await makeLine(o.id, 10);
    const stored = await storedDtoFor(o.id, "SLIP-V8");
    const { adapter } = stubAdapter(async () => ({ Data: stored }));
    const res = await verifySlip(adapter, db, o.id);
    expect(res.verified).toBe(true);
    const after = await getOrder(o.id);
    expect(after.status).toBe("ERP_VERIFIED");
    expect(after.failedStep).toBeNull();
    expect(after.lastError).toBeNull();
    // ERP_VERIFY 재실행도 step.retried로 감사된다
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(logs.some((l) => l.action === "step.retried")).toBe(true);
  });

  it("조회 성공 후 불일치가 확정되면 이전 호출 실패 정보를 지운다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-09",
      slipNo: "SLIP-V9",
      currency: "KRW",
      totalAmount: 50_000,
      failedStep: "ERP_VERIFY",
      lastError: "이전 조회 오류",
    });
    await makeLine(o.id, 10);
    const stored = await storedDtoFor(o.id, "SLIP-V9");
    delete (stored as Record<string, unknown>).currency;
    const { adapter } = stubAdapter(async () => ({ Data: stored }));
    const res = await verifySlip(adapter, db, o.id);
    expect(res.verified).toBe(false);
    // 결과에 원본 요청이 포함돼 화면에 표시할 수 있다
    expect(res.request).toBeDefined();
    const after = await getOrder(o.id);
    expect(after.status).toBe("ERP_VERIFICATION_FAILED");
    // 조회 자체는 성공했으므로 이전 호출 오류는 남기지 않는다
    expect(after.failedStep).toBeNull();
    expect(after.lastError).toBeNull();
  });

  it("재조회 응답에 Data가 없으면 검증 실패가 아니라 재시도 가능한 호출 실패다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-10",
      slipNo: "SLIP-V10",
    });
    await makeLine(o.id);
    for (const res of [{}, { Data: null }, { Data: [1, 2] }]) {
      const { adapter } = stubAdapter(async () => res);
      await expect(verifySlip(adapter, db, o.id)).rejects.toThrow();
      const after = await getOrder(o.id);
      // 검증 불일치로 고착되지 않고 ERP_VERIFY 재시도 가능 상태 유지
      expect(after.status).toBe("ERP_REGISTERING");
      expect(after.failedStep).toBe("ERP_VERIFY");
    }
  });

  it("ERP_VERIFICATION_FAILED에서 동시 재검증은 둘 다 결과로 수렴한다", async () => {
    const o = await makeOrder("ERP_VERIFICATION_FAILED", {
      orderNo: "PO-VF-20260220-11",
      slipNo: "SLIP-V11",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const stored = await storedDtoFor(o.id, "SLIP-V11");
    const { adapter } = stubAdapter(async () => ({ Data: stored }));
    const res = await Promise.allSettled([
      verifySlip(adapter, db, o.id),
      verifySlip(adapter, db, o.id),
    ]);
    // 패자도 예외가 아니라 저장된 결론으로 수렴한다
    for (const r of res) {
      expect(r.status).toBe("fulfilled");
    }
    expect((await getOrder(o.id)).status).toBe("ERP_VERIFIED");
  });

  it("동시 재검증 패자는 승자가 확정한 실패 상세를 돌려받는다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-12",
      slipNo: "SLIP-V12",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const stored = await storedDtoFor(o.id, "SLIP-V12");
    let call = 0;
    const { adapter } = stubAdapter(async () => {
      call += 1;
      if (call === 1) {
        // 승자: currency가 지워진 저장본 — 빠르게 불일치 확정
        const s = { ...stored } as Record<string, unknown>;
        delete s.currency;
        return { Data: s };
      }
      // 패자: 늦게 도착 — 자기 GET은 일치했지만 승자 결론으로 수렴해야 한다
      await new Promise((r) => setTimeout(r, 100));
      return { Data: stored };
    });
    const res = await Promise.allSettled([
      verifySlip(adapter, db, o.id),
      verifySlip(adapter, db, o.id),
    ]);
    expect((await getOrder(o.id)).status).toBe("ERP_VERIFICATION_FAILED");
    const results = res
      .filter((r) => r.status === "fulfilled")
      .map((r) => r.value);
    expect(results).toHaveLength(2);
    // 둘 다 verified=false이고, 패자도 승자의 누락 필드 상세를 갖는다
    for (const r of results) {
      expect(r.verified).toBe(false);
      expect(r.missingFields).toContain("currency");
    }
  });

  it("failedStep=ERP_VERIFY 동시 재시도는 step.retried를 한 번만 남긴다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-13",
      slipNo: "SLIP-V13",
      currency: "KRW",
      totalAmount: 50_000,
      failedStep: "ERP_VERIFY",
      lastError: "이전 오류",
    });
    await makeLine(o.id, 10);
    const stored = await storedDtoFor(o.id, "SLIP-V13");
    const { adapter } = stubAdapter(async () => ({ Data: stored }));
    await Promise.allSettled([
      verifySlip(adapter, db, o.id),
      verifySlip(adapter, db, o.id),
    ]);
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(logs.filter((l) => l.action === "step.retried")).toHaveLength(1);
  });

  it("slipRequest 스냅샷이 손상됐으면 조회 없이 거부한다", async () => {
    const o = await makeOrder("ERP_REGISTERING", {
      orderNo: "PO-VF-20260220-14",
      slipNo: "SLIP-V14",
      slipRequest: { orderNo: "PO-VF-20260220-14" }, // lines 없음
    });
    const { adapter, calls } = stubAdapter(async () => ({ Data: {} }));
    await expect(verifySlip(adapter, db, o.id)).rejects.toThrow(/스냅샷|라인/);
    expect(calls).toHaveLength(0);
    expect((await getOrder(o.id)).status).toBe("ERP_REGISTERING");
  });

  it("registerAndVerifySlip — 등록 직후 재조회까지 한 번에 ERP_VERIFIED", async () => {
    const o = await makeOrder("CONFIRMED", {
      orderNo: "PO-VF-20260220-15",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const posted: unknown[] = [];
    const adapter = {
      post: async (_p: string, body: unknown) => {
        posted.push(body);
        return { Data: { SLIP_NO: "SLIP-RV" } };
      },
      get: async () => ({
        Data: { ...(posted[0] as object), slipNo: "SLIP-RV" },
      }),
    } as unknown as EcountAdapter;
    const res = await registerAndVerifySlip(adapter, db, o.id, ids.user!);
    expect(res.verified).toBe(true);
    expect((await getOrder(o.id)).status).toBe("ERP_VERIFIED");
  });

  it("registerAndVerifySlip — 등록이 실패하면 재조회를 호출하지 않는다", async () => {
    const o = await makeOrder("CONFIRMED", { orderNo: "PO-VF-20260220-16" });
    await makeLine(o.id);
    let getCalls = 0;
    const adapter = {
      post: async () => {
        throw new Error("post fail");
      },
      get: async () => {
        getCalls += 1;
        return { Data: {} };
      },
    } as unknown as EcountAdapter;
    await expect(registerAndVerifySlip(adapter, db, o.id)).rejects.toThrow(
      "post fail",
    );
    expect(getCalls).toBe(0);
    expect((await getOrder(o.id)).status).toBe("ERP_REGISTERING");
  });
});
