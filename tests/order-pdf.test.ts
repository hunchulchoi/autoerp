import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "../db";
import {
  buildOrderPdfModel,
  createLocalFileStorage,
  generateOrderPdf,
  renderOrderPdf,
} from "../lib/order-pdf";
import { hasDb } from "./env";

describe("buildOrderPdfModel (순수 — 발주서 데이터)", () => {
  const order = {
    orderNo: "PO-PF-20260220-01",
    orderDate: "2026-02-20",
    deliveryDate: "2026-02-25",
    currency: "KRW",
    totalAmount: 150_000,
    slipNo: "SLIP-1",
  };
  const factory = {
    code: "PF",
    name: "테스트공장",
    contactEmail: "pf@test.local",
    advanceRatio: 0.3,
    advanceDays: 7,
  };
  const lines = [
    { sku: "A1", name: "품목A", qty: 10, unitCost: 10_000, amount: 100_000 },
    { sku: "B2", name: "품목B", qty: 5, unitCost: 10_000, amount: 50_000 },
  ];

  it("머리글·발주 정보·품목표·거래조건 데이터가 채워진다", () => {
    const m = buildOrderPdfModel(order, factory, "W1", lines);
    expect(m.title).toContain("발주");
    expect(m.orderNo).toBe("PO-PF-20260220-01");
    expect(m.info).toHaveLength(5); // 발주 정보 5개 필드
    expect(m.tableColumns).toHaveLength(6); // 품목표 6개 열
    expect(m.terms).toHaveLength(7); // 거래조건 7개 항목
    expect(m.lines).toEqual(lines);
    expect(m.terms.some((t) => t.label.includes("선금"))).toBe(true);
  });

  it("발주번호 없는 건은 발주서를 만들 수 없다", () => {
    expect(() =>
      buildOrderPdfModel({ ...order, orderNo: null }, factory, null, lines),
    ).toThrow(/발주번호/);
  });

  it("라인이 없으면 발주서를 만들 수 없다", () => {
    expect(() => buildOrderPdfModel(order, factory, null, [])).toThrow(/라인/);
  });
});

describe("renderOrderPdf (pdfkit 렌더링)", () => {
  it("유효한 PDF 바이너리를 만든다", async () => {
    const m = buildOrderPdfModel(
      {
        orderNo: "PO-PF-20260220-01",
        orderDate: "2026-02-20",
        deliveryDate: "2026-02-25",
        currency: "KRW",
        totalAmount: 150_000,
        slipNo: "SLIP-1",
      },
      {
        code: "PF",
        name: "테스트공장",
        contactEmail: "pf@test.local",
        advanceRatio: 0.3,
        advanceDays: 7,
      },
      "W1",
      [{ sku: "A1", name: "품목A", qty: 10, unitCost: 10_000, amount: 100_000 }],
    );
    const buf = await renderOrderPdf(m);
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(buf.length).toBeGreaterThan(1000);
  });
});

describe("createLocalFileStorage", () => {
  it("로컬 디렉터리에 파일을 쓰고 키를 돌려준다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdf-store-"));
    try {
      const storage = createLocalFileStorage(dir);
      const key = await storage.put("orders/x/test.pdf", Buffer.from("%PDF-x"));
      expect(key).toBe("orders/x/test.pdf");
      expect(readFileSync(join(dir, "orders/x/test.pdf")).toString()).toBe(
        "%PDF-x",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasDb)("generateOrderPdf (실DB)", () => {
  const db = createDb();
  const dir = mkdtempSync(join(tmpdir(), "pdf-gen-"));
  const storage = createLocalFileStorage(dir);
  const ids: { factory?: string; user?: string; item?: string } = {};
  const orderIds: string[] = [];

  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: "PF",
        name: "PDF테스트공장",
        contactEmail: "pf@test.local",
        advanceRatio: 0.3,
        advanceDays: 7,
      })
      .returning();
    ids.factory = f.id;
    const [u] = await db
      .insert(schema.users)
      .values({
        email: `pf${Date.now() % 100000}@test.local`,
        name: "pf",
        role: "order_manager",
      })
      .returning();
    ids.user = u.id;
    const [i] = await db
      .insert(schema.items)
      .values({
        sku: `PF-${Date.now()}`,
        name: "PDF테스트품목",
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

  afterAll(async () => {
    for (const id of orderIds) {
      await db.delete(schema.orderLines).where(eq(schema.orderLines.orderId, id));
      await db.delete(schema.orderFiles).where(eq(schema.orderFiles.orderId, id));
      await db.delete(schema.auditLogs).where(eq(schema.auditLogs.orderId, id));
      await db
        .delete(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, id));
    }
    if (ids.item) await db.delete(schema.items).where(eq(schema.items.id, ids.item));
    if (ids.user) await db.delete(schema.users).where(eq(schema.users.id, ids.user));
    if (ids.factory)
      await db.delete(schema.factories).where(eq(schema.factories.id, ids.factory));
    rmSync(dir, { recursive: true, force: true });
  });

  it("ERP_VERIFIED → PDF_READY + 파일 보관 + 감사 로그", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-01",
      slipNo: "SLIP-P1",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const res = await generateOrderPdf(db, storage, o.id, ids.user!);
    expect(res.fileName).toBe("PO-PF-20260220-01.pdf");
    expect(res.s3Key).toContain(o.id);
    // 실제 파일이 저장됐다
    const file = readFileSync(join(dir, res.s3Key));
    expect(file.subarray(0, 5).toString()).toBe("%PDF-");
    const after = await getOrder(o.id);
    expect(after.status).toBe("PDF_READY");
    const files = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files).toHaveLength(1);
    expect(files[0].kind).toBe("order_pdf");
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(logs.some((l) => l.action === "pdf.generated")).toBe(true);
  });

  it("ERP_VERIFIED가 아니면 생성할 수 없다", async () => {
    for (const status of ["ERP_REGISTERING", "CONFIRMED", "DRAFT"] as const) {
      const o = await makeOrder(status);
      await makeLine(o.id);
      await expect(
        generateOrderPdf(db, storage, o.id, ids.user!),
      ).rejects.toThrow();
      expect((await getOrder(o.id)).status).toBe(status);
    }
  });

  it("PDF_READY 건은 재생성하지 않고 기존 파일을 돌려준다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-02",
      slipNo: "SLIP-P2",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const a = await generateOrderPdf(db, storage, o.id);
    const b = await generateOrderPdf(db, storage, o.id);
    expect(b.s3Key).toBe(a.s3Key);
    const files = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files).toHaveLength(1); // 중복 생성 없음
  });

  it("저장 실패 시 failedStep=PDF_GENERATE 보존 + 상태 유지", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-03",
      slipNo: "SLIP-P3",
    });
    await makeLine(o.id);
    const badStorage = {
      put: async () => {
        throw new Error("disk full");
      },
    };
    await expect(
      generateOrderPdf(db, badStorage, o.id),
    ).rejects.toThrow("disk full");
    const after = await getOrder(o.id);
    expect(after.status).toBe("ERP_VERIFIED");
    expect(after.failedStep).toBe("PDF_GENERATE");
    expect(after.lastError).toContain("disk full");
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(logs.some((l) => l.action === "pdf.failed")).toBe(true);
  });

  it("실패 후 재실행하면 정상 생성된다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-04",
      slipNo: "SLIP-P4",
      currency: "KRW",
      totalAmount: 50_000,
      failedStep: "PDF_GENERATE",
      lastError: "이전 오류",
    });
    await makeLine(o.id, 10);
    const res = await generateOrderPdf(db, storage, o.id);
    expect(res.fileName).toContain("PO-PF-20260220-04");
    const after = await getOrder(o.id);
    expect(after.status).toBe("PDF_READY");
    expect(after.failedStep).toBeNull();
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(logs.some((l) => l.action === "step.retried")).toBe(true);
  });

  it("동시 생성 요청은 하나만 파일을 만든다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-05",
      slipNo: "SLIP-P5",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    await Promise.allSettled([
      generateOrderPdf(db, storage, o.id),
      generateOrderPdf(db, storage, o.id),
    ]);
    const files = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files).toHaveLength(1);
    expect((await getOrder(o.id)).status).toBe("PDF_READY");
  });
});
