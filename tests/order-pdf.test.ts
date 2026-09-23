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
    expect(m.info.map((f) => f.label)).toEqual([
      "발주번호",
      "발주일자",
      "공급공장",
      "납기요청일",
      "합계금액",
    ]);
    expect(m.tableColumns).toEqual([
      "품목코드",
      "품명",
      "수량",
      "단가",
      "금액",
      "비고",
    ]);
    expect(m.terms).toHaveLength(7); // 거래조건 7개 항목
    expect(m.terms.map((t) => t.label)).toEqual([
      "결제통화",
      "선금 비율",
      "선금 요청",
      "납품 창고",
      "대금 지급",
      "ERP 전표",
      "특기사항",
    ]);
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

  const pageCount = (buf: Buffer) =>
    buf.toString("latin1").match(/\/Type\s*\/Page[^s]/g)?.length ?? 0;

  it("품목이 많으면 페이지를 넘기며 깨지지 않는다", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => ({
      sku: `SKU-${i}`,
      name: `품목${i}`,
      qty: 10,
      unitCost: 5000,
      amount: 50_000,
    }));
    const m = buildOrderPdfModel(
      {
        orderNo: "PO-PF-20260220-01",
        orderDate: "2026-02-20",
        deliveryDate: "2026-02-25",
        currency: "KRW",
        totalAmount: 3_000_000,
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
      lines,
    );
    const buf = await renderOrderPdf(m);
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pageCount(buf)).toBeGreaterThan(1); // 다중 페이지로 정상 분할
  });

  it("열 폭을 넘는 긴 품목명은 줄바꿈으로 표가 깨지지 않는다", async () => {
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
      [
        {
          sku: "1234567890123456",
          name: "매우 긴 품목명 ".repeat(30),
          qty: 10,
          unitCost: 10_000,
          amount: 12_345_678_901_234,
        },
      ],
    );
    const buf = await renderOrderPdf(m);
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("한 페이지보다 긴 행은 열이 찢어지므로 거부한다", async () => {
    const m = buildOrderPdfModel(
      {
        orderNo: "PO-PF-20260220-01",
        orderDate: "2026-02-20",
        deliveryDate: "2026-02-25",
        currency: "KRW",
        totalAmount: 100,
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
      [{ sku: "A1", name: "가".repeat(2000), qty: 1, unitCost: 10, amount: 10 }],
    );
    await expect(renderOrderPdf(m)).rejects.toThrow(/한 페이지/);
  });
  // 비압축 스트림에서 텍스트 위치(Tm)를 읽어 레이아웃을 검증한다.
  // pdfkit은 `1 0 0 1 x y Tm` 다음 `/F? size Tf` 순으로 쓴다.
  // Tm의 y는 PDF 좌표(아래 원점)라 행이 아래로 갈수록 감소한다.
  const textRuns = (buf: Buffer) => {
    const streams = buf
      .toString("latin1")
      .split("endstream")
      .map((s) => s.split(/^stream$/m).pop() ?? "");
    return streams
      .filter((s) => s.includes("BT") && s.includes("Tm"))
      .map((s) =>
        [...s.matchAll(/1 0 0 1 ([\d.-]+) ([\d.-]+) Tm\s*\/F\w+\s+([\d.]+) Tf/g)]
          .map((m) => ({ x: +m[1], y: +m[2], size: +m[3] })),
      );
  };

  it("행이 겹치지 않고 같은 행의 열은 같은 y를 공유한다", async () => {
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
      [
        { sku: "A1", name: "품목A", qty: 10, unitCost: 10_000, amount: 100_000 },
        { sku: "B2", name: "아주 긴 이름 ".repeat(20), qty: 5, unitCost: 10_000, amount: 50_000 },
        { sku: "C3", name: "품목C", qty: 1, unitCost: 1, amount: 1 },
      ],
    );
    const buf = await renderOrderPdf(m, { compress: false });
    const rows = textRuns(buf)[0].filter((r) => r.size === 9);
    expect(rows.length).toBeGreaterThanOrEqual(6 * 3); // 3행 × 6열 이상(래핑 시 더 많음)
    // 같은 좌표에 두 번 그린 셀이 없어야 한다(겹침 금지)
    const seen = new Set<string>();
    for (const r of rows) {
      const k = `${r.x},${r.y}`;
      expect(seen.has(k)).toBe(false);
      seen.add(k);
    }
    // 행 시작(x=50)의 y는 아래로 갈수록 감소 — 이전 행 위에 겹쳐 그리지 않는다
    const rowStarts = rows.filter((r) => r.x === 50).map((r) => r.y);
    for (let i = 1; i < rowStarts.length; i++) {
      expect(rowStarts[i]).toBeLessThan(rowStarts[i - 1]);
    }
    expect(rowStarts.length).toBeGreaterThanOrEqual(4); // 헤더 + 3행
  });

  it("거래조건과 정보 항목은 좌측 마진(x=50)에서 시작한다", async () => {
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
    const buf = await renderOrderPdf(m, { compress: false });
    const body10 = textRuns(buf)[0].filter((r) => r.size === 10 && r.x === 50);
    // 발주 정보 5 + 거래조건 7 = 12개 항목이 좌측 마진에서 시작
    expect(body10.length).toBeGreaterThanOrEqual(12);
  });

  it("페이지를 넘으면 새 페이지 맨 위에 표 헤더를 다시 출력한다", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => ({
      sku: `SKU-${i}`,
      name: `품목${i}`,
      qty: 10,
      unitCost: 5000,
      amount: 50_000,
    }));
    const m = buildOrderPdfModel(
      {
        orderNo: "PO-PF-20260220-01",
        orderDate: "2026-02-20",
        deliveryDate: "2026-02-25",
        currency: "KRW",
        totalAmount: 3_000_000,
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
      lines,
    );
    const buf = await renderOrderPdf(m, { compress: false });
    const pages = textRuns(buf);
    expect(pages.length).toBeGreaterThan(1);
    // 2페이지 이후의 첫 9pt 행은 페이지 상단의 헤더 행 (Tm y는 위로 갈수록 큼)
    for (const page of pages.slice(1)) {
      const ninePt = page.filter((r) => r.size === 9);
      expect(ninePt.length).toBeGreaterThan(0);
      expect(Math.max(...ninePt.map((r) => r.y))).toBeGreaterThan(740);
    }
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

  it("get/put 모두 루트 밖 경로(..)를 거부한다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdf-store-"));
    try {
      const storage = createLocalFileStorage(dir);
      await expect(storage.get("../escape.txt")).rejects.toThrow(
        "invalid storage key",
      );
      await expect(
        storage.put("../escape.txt", Buffer.from("x")),
      ).rejects.toThrow("invalid storage key");
      // 루트 디렉터리 자체·절대경로도 파일 키가 될 수 없다
      for (const key of [".", "", "a/..", "/tmp/x", join(dir, "inside.pdf")]) {
        await expect(storage.get(key)).rejects.toThrow("invalid storage key");
        await expect(storage.put(key, Buffer.from("x"))).rejects.toThrow(
          "invalid storage key",
        );
      }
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
      get: async () => {
        throw new Error("no get");
      },
      delete: async () => {},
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

  it("동시 생성 요청은 하나만 파일을 만들고 연결된 파일은 온전하다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-05",
      slipNo: "SLIP-P5",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    // 저장소 쓰기를 지연시켜 실제 경쟁을 만든다
    const inner = storage;
    const slow = {
      put: async (key: string, body: Buffer) => {
        await new Promise((r) => setTimeout(r, 30));
        return inner.put(key, body);
      },
      get: async (key: string) => inner.get(key),
      delete: async () => {},
    };
    const results = await Promise.allSettled([
      generateOrderPdf(db, slow, o.id),
      generateOrderPdf(db, slow, o.id),
    ]);
    const files = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files).toHaveLength(1);
    expect((await getOrder(o.id)).status).toBe("PDF_READY");
    // 두 호출 모두 성공하고 같은 파일로 수렴한다
    for (const r of results) {
      expect(r.status).toBe("fulfilled");
      if (r.status === "fulfilled") {
        expect(r.value.s3Key).toBe(files[0].s3Key);
      }
    }
    // 연결된 파일은 완전한 PDF다 (패자 쓰기가 덮어쓰지 않았다)
    const file = readFileSync(join(dir, files[0].s3Key));
    expect(file.subarray(0, 5).toString()).toBe("%PDF-");
    expect(file.subarray(-6).toString("latin1")).toContain("%%EOF");
  });

  it("slipRequest 스냅샷이 있으면 DB 라인이 없어도 스냅샷으로 생성한다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-06",
      slipNo: "SLIP-P6",
      currency: "KRW",
      totalAmount: 50_000,
      slipRequest: {
        lines: [
          { sku: "SNAP-1", name: "스냅샷품목", qty: 5, unitCost: 10_000, amount: 50_000 },
        ],
        warehouseCode: "W1",
        currency: "KRW",
        deliveryDate: "2026-03-01",
        totalAmount: 50_000,
      },
    });
    // order_lines 행을 일부러 만들지 않는다 — 스냅샷 경로만으로 생성돼야 한다
    const res = await generateOrderPdf(db, storage, o.id);
    expect(res.fileName).toBe("PO-PF-20260220-06.pdf");
    expect((await getOrder(o.id)).status).toBe("PDF_READY");
  });

  it("데이터 준비 실패도 failedStep=PDF_GENERATE로 기록된다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-07",
      slipNo: "SLIP-P7",
    });
    // 스냅샷도 라인도 없는 건 → 라인 검증이 실패한다
    await expect(
      generateOrderPdf(db, storage, o.id),
    ).rejects.toThrow(/라인/);
    const after = await getOrder(o.id);
    expect(after.status).toBe("ERP_VERIFIED");
    expect(after.failedStep).toBe("PDF_GENERATE");
    expect(after.lastError).toBeTruthy();
    const logs = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(logs.some((l) => l.action === "pdf.failed")).toBe(true);
  });

  it("ERP_VERIFIED인데 파일이 이미 연결된 건은 기존 파일을 돌려준다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-08",
      slipNo: "SLIP-P8",
    });
    await makeLine(o.id, 10);
    const [f] = await db
      .insert(schema.orderFiles)
      .values({
        orderId: o.id,
        kind: "order_pdf",
        s3Key: `orders/${o.id}/pre.pdf`,
        fileName: "pre.pdf",
      })
      .returning();
    const res = await generateOrderPdf(db, storage, o.id);
    expect(res.fileId).toBe(f.id);
    expect(res.s3Key).toBe(`orders/${o.id}/pre.pdf`);
    const files = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files).toHaveLength(1); // 중복 생성 없음
    // 파일이 연결됐으면 다음 단계로 진행할 수 있게 상태도 복구한다
    const after = await getOrder(o.id);
    expect(after.status).toBe("PDF_READY");
    expect(after.failedStep).toBeNull();
  });

  it("승자 커밋 후 실패한 동시 요청은 성공 건을 실패로 표시하지 않는다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-11",
      slipNo: "SLIP-P11",
    });
    await makeLine(o.id, 10);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const loserStorage = {
      put: async () => {
        await gate; // 승자가 커밋할 때까지 대기 후 실패
        throw new Error("late failure");
      },
      get: async () => {
        throw new Error("no get");
      },
      delete: async () => {},
    };
    const loser = generateOrderPdf(db, loserStorage, o.id).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20)); // 패자가 put 대기에 진입하도록
    const winner = await generateOrderPdf(db, storage, o.id); // 승자 커밋
    release();
    expect(await loser).toBeInstanceOf(Error);
    const after = await getOrder(o.id);
    expect(after.status).toBe("PDF_READY");
    expect(after.failedStep).toBeNull(); // 완료된 건에 실패 표시 금지
    const files = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files).toHaveLength(1);
    expect(files[0].s3Key).toBe(winner.s3Key);
  });

  it("빈 스냅샷 라인은 DB 라인으로 폴백한다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-12",
      slipNo: "SLIP-P12",
      currency: "KRW",
      totalAmount: 50_000,
      slipRequest: { lines: [] }, // 빈 스냅샷 — DB 재구성으로 폴백돼야 한다
    });
    await makeLine(o.id, 10);
    const res = await generateOrderPdf(db, storage, o.id);
    expect(res.fileName).toBe("PO-PF-20260220-12.pdf");
    expect((await getOrder(o.id)).status).toBe("PDF_READY");
  });

  it("PDF_READY+파일 있는 건의 남은 실패 표시도 함께 지운다", async () => {
    const o = await makeOrder("PDF_READY", {
      orderNo: "PO-PF-20260220-13",
      slipNo: "SLIP-P13",
      failedStep: "PDF_GENERATE",
      lastError: "이전 오류",
    });
    await db.insert(schema.orderFiles).values({
      orderId: o.id,
      kind: "order_pdf",
      s3Key: `orders/${o.id}/pre.pdf`,
      fileName: "pre.pdf",
    });
    const res = await generateOrderPdf(db, storage, o.id);
    expect(res.fileName).toBe("pre.pdf");
    const after = await getOrder(o.id);
    expect(after.status).toBe("PDF_READY");
    expect(after.failedStep).toBeNull();
    expect(after.lastError).toBeNull();
  });

  it("PDF_READY인데 파일이 없는 깨진 건은 재생성으로 복구된다", async () => {
    const o = await makeOrder("PDF_READY", {
      orderNo: "PO-PF-20260220-09",
      slipNo: "SLIP-P9",
      currency: "KRW",
      totalAmount: 50_000,
    });
    await makeLine(o.id, 10);
    const res = await generateOrderPdf(db, storage, o.id);
    expect(res.fileName).toBe("PO-PF-20260220-09.pdf");
    const files = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files).toHaveLength(1);
    expect((await getOrder(o.id)).status).toBe("PDF_READY");
  });

  it("한 페이지를 넘는 행 데이터는 렌더 거부로 PDF_GENERATE 실패가 된다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-14",
      slipNo: "SLIP-P14",
      slipRequest: {
        lines: [
          { sku: "A1", name: "가".repeat(2000), qty: 1, unitCost: 10, amount: 10 },
        ],
      },
    });
    await expect(generateOrderPdf(db, storage, o.id)).rejects.toThrow(
      /한 페이지/,
    );
    const after = await getOrder(o.id);
    expect(after.status).toBe("ERP_VERIFIED");
    expect(after.failedStep).toBe("PDF_GENERATE");
    const files = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files).toHaveLength(0);
  });

  it("부분 쓰기 후 실패한 저장은 파일을 연결하지 않고 실패 단계를 보존한다", async () => {
    const o = await makeOrder("ERP_VERIFIED", {
      orderNo: "PO-PF-20260220-10",
      slipNo: "SLIP-P10",
    });
    await makeLine(o.id, 10);
    let captured: { key?: string; body?: Buffer } = {};
    const partialStorage = {
      put: async (key: string, body: Buffer) => {
        captured = { key, body };
        throw new Error("write aborted"); // 파일 미기록 또는 부분 파일
      },
      get: async () => {
        throw new Error("no get");
      },
      delete: async () => {},
    };
    await expect(
      generateOrderPdf(db, partialStorage, o.id),
    ).rejects.toThrow("write aborted");
    const files = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files).toHaveLength(0); // 실패한 파일은 연결되지 않는다
    expect((await getOrder(o.id)).failedStep).toBe("PDF_GENERATE");
    expect(captured.key).toContain(o.id);
  });
});
