import { describe, expect, it } from "vitest";
import {
  computeOutbound,
  diffPct,
  monthlyAvg,
  parseSalesCsv,
} from "@/lib/sales";
import { hasDb } from "./env";

describe("출고량 역산 (computeOutbound)", () => {
  it("가용 창고 재고 감소분을 출고로 역산한다", () => {
    const avail = [
      { date: "2026-09-01", qty: 100 },
      { date: "2026-09-02", qty: 80 }, // 출고 20
      { date: "2026-09-03", qty: 80 },
      { date: "2026-09-04", qty: 50 }, // 출고 30
    ];
    const excl = [
      { date: "2026-09-01", qty: 0 },
      { date: "2026-09-02", qty: 0 },
      { date: "2026-09-03", qty: 0 },
      { date: "2026-09-04", qty: 0 },
    ];
    const r = computeOutbound(avail, excl);
    expect(r.outboundRaw).toBe(50);
    expect(r.returnsObserved).toBe(0);
    expect(r.netOutbound).toBe(50);
  });

  it("재고 증가(입고)는 출고로 계산하지 않는다", () => {
    const avail = [
      { date: "2026-09-01", qty: 100 },
      { date: "2026-09-02", qty: 150 }, // 입고 50
      { date: "2026-09-03", qty: 140 }, // 출고 10
    ];
    const r = computeOutbound(avail, []);
    expect(r.outboundRaw).toBe(10);
  });

  it("반품 창고 증가분을 반품으로 관측해 판매량을 보정한다", () => {
    const avail = [
      { date: "2026-09-01", qty: 100 },
      { date: "2026-09-02", qty: 60 }, // 출고 40
      { date: "2026-09-03", qty: 60 },
    ];
    const excl = [
      { date: "2026-09-01", qty: 0 },
      { date: "2026-09-02", qty: 0 },
      { date: "2026-09-03", qty: 10 }, // 반품 입고 10
    ];
    const r = computeOutbound(avail, excl);
    expect(r.outboundRaw).toBe(40);
    expect(r.returnsObserved).toBe(10);
    expect(r.netOutbound).toBe(30); // 40 - 10
  });

  it("반품이 출고량을 넘으면 0으로 클램프한다", () => {
    const r = computeOutbound(
      [
        { date: "2026-09-01", qty: 10 },
        { date: "2026-09-02", qty: 5 },
      ],
      [
        { date: "2026-09-01", qty: 0 },
        { date: "2026-09-02", qty: 50 },
      ],
    );
    expect(r.netOutbound).toBe(0);
  });

  it("스냅샷이 1일치 이하면 0이다", () => {
    expect(
      computeOutbound([{ date: "2026-09-01", qty: 5 }], []).outboundRaw,
    ).toBe(0);
    expect(computeOutbound([], []).outboundRaw).toBe(0);
  });

  it("날짜가 뒤섞여 있어도 정렬해서 계산한다", () => {
    const r = computeOutbound(
      [
        { date: "2026-09-03", qty: 50 },
        { date: "2026-09-01", qty: 100 },
        { date: "2026-09-02", qty: 80 },
      ],
      [],
    );
    expect(r.outboundRaw).toBe(50);
  });
});

describe("월평균 판매량 (monthlyAvg)", () => {
  it("기간 출고량을 30일로 환산한다", () => {
    expect(monthlyAvg(60, 6)).toBe(300); // 6일간 60 → 일10 → 월300
    expect(monthlyAvg(50, 10)).toBe(150);
    expect(monthlyAvg(0, 7)).toBe(0);
    expect(monthlyAvg(50, 0)).toBe(0); // 기간 0 방어
  });
});

describe("대조 차이 (diffPct)", () => {
  it("엑셀 대비 역산값의 차이율을 계산한다", () => {
    expect(diffPct(100, 110)).toBeCloseTo(0.1);
    expect(diffPct(100, 90)).toBeCloseTo(-0.1);
    expect(diffPct(0, 0)).toBe(0);
    expect(diffPct(0, 10)).toBe(Infinity); // 기준 0인데 역산 존재
  });
});

describe("판매 엑셀 파싱 (parseSalesCsv)", () => {
  it("sku,qty CSV를 파싱한다", () => {
    const rows = parseSalesCsv("sku,qty\nSKU-A01,120\nSKU-A02,80\n");
    expect(rows).toEqual([
      { sku: "SKU-A01", qty: 120 },
      { sku: "SKU-A02", qty: 80 },
    ]);
  });

  it("헤더 없이도 파싱하고 공백·빈 줄을 처리한다", () => {
    const rows = parseSalesCsv("SKU-A01, 120\n\nSKU-A02,80\r\n");
    expect(rows).toEqual([
      { sku: "SKU-A01", qty: 120 },
      { sku: "SKU-A02", qty: 80 },
    ]);
  });

  it("잘못된 행은 행 번호와 함께 오류를 던진다", () => {
    expect(() => parseSalesCsv("SKU-A01,abc")).toThrow(/line 1/);
    expect(() => parseSalesCsv("SKU-A01,-5")).toThrow(/line 1/);
    expect(() => parseSalesCsv("SKU-A01,1.5")).toThrow(/line 1/);
    expect(() => parseSalesCsv("SKU-A01")).toThrow(/line 1/);
  });

  it("빈 입력은 오류다", () => {
    expect(() => parseSalesCsv("")).toThrow();
    expect(() => parseSalesCsv("sku,qty\n")).toThrow();
  });
});

describe.skipIf(!hasDb)("판매 엑셀 업로드·대조 (실DB)", () => {
  it("업로드 → 저장 → 역산 대조로 차이를 표시한다", async () => {
    const { importSalesExcel, reconcileImport, deriveSales } = await import(
      "@/lib/sales"
    );
    const { createDb, schema } = await import("@/db");
    const { eq } = await import("drizzle-orm");
    const db = createDb();
    const tag = `s${Date.now()}`;

    const [fac] = await db
      .insert(schema.factories)
      .values({ code: `F${tag}`.slice(0, 20), name: "공장", contactEmail: "f@e.co" })
      .returning();
    const [whIn] = await db
      .insert(schema.warehouses)
      .values({ code: `WI${tag}`, name: "포함", includeInAvailable: true })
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

    let impId: string | null = null;
    try {
      // 3일치: 100 → 90 → 70 (출고 30)
      const dates = [
        ["2026-09-14", 100],
        ["2026-09-15", 90],
        ["2026-09-16", 70],
      ] as const;
      for (const [d, q] of dates) {
        await db.insert(schema.inventorySnapshots).values({
          itemId: item.id,
          warehouseId: whIn.id,
          baseDate: d,
          qty: q,
        });
      }

      const imp = await importSalesExcel(db, {
        fileName: "sales-2026-09.csv",
        periodMonth: "2026-09",
        lines: [{ sku: `SKU-${tag}`, qty: 28 }],
      });
      impId = imp.id;
      expect(imp.lineCount).toBe(1);

      const derived = await deriveSales(db, item.id, "2026-09-14", "2026-09-16");
      expect(derived.netOutbound).toBe(30);
      expect(derived.monthlyAvg).toBe(450); // 30/2일*30

      const rec = await reconcileImport(db, imp.id, {
        from: "2026-09-14",
        to: "2026-09-16",
      });
      expect(rec).toHaveLength(1);
      expect(rec[0]).toMatchObject({
        sku: `SKU-${tag}`,
        excelQty: 28,
        derivedQty: 30,
        diff: 2,
      });
      expect(rec[0].flagged).toBe(false); // 7% < 기본 임계 10%

      // 임계값을 좁히면 같은 차이도 flag된다
      const strict = await reconcileImport(db, imp.id, {
        from: "2026-09-14",
        to: "2026-09-16",
        threshold: 0.05,
      });
      expect(strict[0].flagged).toBe(true);
    } finally {
      if (impId) {
        await db
          .delete(schema.salesImports)
          .where(eq(schema.salesImports.id, impId)); // cascade로 라인 삭제
      }
      await db
        .delete(schema.inventorySnapshots)
        .where(eq(schema.inventorySnapshots.itemId, item.id));
      await db.delete(schema.items).where(eq(schema.items.id, item.id));
      await db
        .delete(schema.warehouses)
        .where(eq(schema.warehouses.id, whIn.id));
      await db.delete(schema.factories).where(eq(schema.factories.id, fac.id));
    }
  });

  it("모르는 sku는 업로드를 거부한다", async () => {
    const { importSalesExcel } = await import("@/lib/sales");
    const { createDb } = await import("@/db");
    const db = createDb();
    await expect(
      importSalesExcel(db, {
        fileName: "x.csv",
        periodMonth: "2026-09",
        lines: [{ sku: "NO-SUCH-SKU", qty: 1 }],
      }),
    ).rejects.toThrow(/NO-SUCH-SKU/);
  });
});
