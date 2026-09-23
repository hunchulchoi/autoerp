import { describe, expect, it } from "vitest";
import {
  computeOutbound,
  diffPct,
  monthlyAvg,
  parseSalesCsv,
} from "@/lib/sales";
import { hasDb } from "./env";

describe("출고량 역산 (computeOutbound, 창고별 시계열)", () => {
  it("가용 창고 재고 감소분을 출고로 역산한다", () => {
    const r = computeOutbound(
      [
        [
          { date: "2026-09-01", qty: 100 },
          { date: "2026-09-02", qty: 80 }, // 출고 20
          { date: "2026-09-03", qty: 80 },
          { date: "2026-09-04", qty: 50 }, // 출고 30
        ],
      ],
      [[]],
    );
    expect(r.outboundRaw).toBe(50);
    expect(r.returnsObserved).toBe(0);
    expect(r.netOutbound).toBe(50);
    expect(r.gapDays).toBe(0);
  });

  it("재고 증가(입고)는 출고로 계산하지 않는다", () => {
    const r = computeOutbound(
      [
        [
          { date: "2026-09-01", qty: 100 },
          { date: "2026-09-02", qty: 150 }, // 입고 50
          { date: "2026-09-03", qty: 140 }, // 출고 10
        ],
      ],
      [],
    );
    expect(r.outboundRaw).toBe(10);
  });

  it("반품 창고 증가분을 반품으로 관측해 판매량을 보정한다", () => {
    const r = computeOutbound(
      [
        [
          { date: "2026-09-01", qty: 100 },
          { date: "2026-09-02", qty: 60 }, // 출고 40
          { date: "2026-09-03", qty: 60 },
        ],
      ],
      [
        [
          { date: "2026-09-01", qty: 0 },
          { date: "2026-09-03", qty: 10 }, // 반품 입고 10
        ],
      ],
    );
    expect(r.outboundRaw).toBe(40);
    expect(r.returnsObserved).toBe(10);
    expect(r.netOutbound).toBe(30);
  });

  it("제외 창고가 여러 곳이면 창고별 증가분을 각각 관측한다 (합산 상쇄 방지)", () => {
    // 같은 날 A창고 반품 +10, B창고 불량 폐기 -10 → 합산 시 0으로 상쇄되지만
    // 창고별로 보면 반품 10이 관측되어야 한다
    const r = computeOutbound(
      [
        [
          { date: "2026-09-01", qty: 100 },
          { date: "2026-09-02", qty: 60 }, // 출고 40
        ],
      ],
      [
        [
          { date: "2026-09-01", qty: 0 },
          { date: "2026-09-02", qty: 10 }, // A 반품 +10
        ],
        [
          { date: "2026-09-01", qty: 20 },
          { date: "2026-09-02", qty: 10 }, // B 폐기 -10
        ],
      ],
    );
    expect(r.returnsObserved).toBe(10);
    expect(r.netOutbound).toBe(30);
  });

  it("반품 관측이 출고를 넘으면 순출고는 0으로 클램프되고 관측량은 그대로 남는다", () => {
    const r = computeOutbound(
      [
        [
          { date: "2026-09-01", qty: 100 },
          { date: "2026-09-02", qty: 90 }, // 출고 10
        ],
      ],
      [
        [
          { date: "2026-09-01", qty: 0 },
          { date: "2026-09-02", qty: 30 }, // 반품 입고 30 > 출고 10
        ],
      ],
    );
    expect(r.outboundRaw).toBe(10);
    expect(r.returnsObserved).toBe(30);
    expect(r.netOutbound).toBe(0);
  });

  it("날짜 공백은 gapDays로 보고한다", () => {
    const r = computeOutbound(
      [
        [
          { date: "2026-09-01", qty: 100 },
          { date: "2026-09-10", qty: 50 }, // 8일 공백
        ],
      ],
      [],
    );
    expect(r.outboundRaw).toBe(50); // 공백 구간 증감은 관측 불가 → 하한 추정
    expect(r.gapDays).toBe(8);
  });

  it("반품이 출고량을 넘으면 0으로 클램프한다", () => {
    const r = computeOutbound(
      [
        [
          { date: "2026-09-01", qty: 10 },
          { date: "2026-09-02", qty: 5 },
        ],
      ],
      [
        [
          { date: "2026-09-01", qty: 0 },
          { date: "2026-09-02", qty: 50 },
        ],
      ],
    );
    expect(r.netOutbound).toBe(0);
  });

  it("스냅샷이 1일치 이하면 0이다", () => {
    expect(
      computeOutbound([[{ date: "2026-09-01", qty: 5 }]], []).outboundRaw,
    ).toBe(0);
    expect(computeOutbound([], []).outboundRaw).toBe(0);
  });

  it("날짜가 뒤섞여 있어도 정렬해서 계산한다", () => {
    const r = computeOutbound(
      [
        [
          { date: "2026-09-03", qty: 50 },
          { date: "2026-09-01", qty: 100 },
          { date: "2026-09-02", qty: 80 },
        ],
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

  it("잘못된 행은 원본 행 번호와 함께 오류를 던진다", () => {
    expect(() => parseSalesCsv("SKU-A01,abc")).toThrow(/line 1/);
    expect(() => parseSalesCsv("sku,qty\nSKU-A01,abc")).toThrow(/line 2/);
    expect(() => parseSalesCsv("SKU-A01,-5")).toThrow(/line 1/);
    expect(() => parseSalesCsv("SKU-A01,1.5")).toThrow(/line 1/);
    expect(() => parseSalesCsv("SKU-A01")).toThrow(/line 1/);
    expect(() => parseSalesCsv("SKU-A01,")).toThrow(/line 1/); // 빈 수량
    expect(() => parseSalesCsv("SKU-A01,1,extra")).toThrow(/line 1/);
    expect(() => parseSalesCsv("SKU-A01,1e3")).toThrow(/line 1/); // 비정수
  });

  it("빈 입력은 오류다", () => {
    expect(() => parseSalesCsv("")).toThrow();
    expect(() => parseSalesCsv("sku,qty\n")).toThrow();
  });
});

describe.skipIf(!hasDb)("판매 엑셀 업로드·대조 (실DB)", () => {
  async function fixture() {
    const { createDb, schema } = await import("@/db");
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
    const [whOut] = await db
      .insert(schema.warehouses)
      .values({ code: `WO${tag}`, name: "제외", includeInAvailable: false })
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
    const cleanup = async (impIds: string[] = []) => {
      const { eq, inArray } = await import("drizzle-orm");
      if (impIds.length) {
        await db
          .delete(schema.salesImports)
          .where(inArray(schema.salesImports.id, impIds));
      }
      await db
        .delete(schema.inventorySnapshots)
        .where(eq(schema.inventorySnapshots.itemId, item.id));
      await db.delete(schema.items).where(eq(schema.items.id, item.id));
      await db
        .delete(schema.warehouses)
        .where(
          inArray(schema.warehouses.id, [whIn.id, whOut.id]),
        );
      await db.delete(schema.factories).where(eq(schema.factories.id, fac.id));
    };
    return { db, schema, fac, whIn, whOut, item, tag, cleanup };
  }

  it("업로드 → 저장 → 역산 대조로 차이를 표시한다 (월 경계 baseline 포함)", async () => {
    const { importSalesExcel, reconcileImport, deriveSales } = await import(
      "@/lib/sales"
    );
    const { db, schema, whIn, whOut, item, tag, cleanup } = await fixture();
    let impId: string | null = null;
    try {
      // baseline(8/31): 100 → 9/1: 90 → 9/2: 70 (출고 30, 월초 첫날 10 포함)
      const dates = [
        ["2026-08-31", 100],
        ["2026-09-01", 90],
        ["2026-09-02", 70],
      ] as const;
      for (const [d, q] of dates) {
        await db.insert(schema.inventorySnapshots).values({
          itemId: item.id,
          warehouseId: whIn.id,
          baseDate: d,
          qty: q,
        });
      }
      // 반품 창고에 반품 입고 5
      await db.insert(schema.inventorySnapshots).values([
        { itemId: item.id, warehouseId: whOut.id, baseDate: "2026-09-01", qty: 0 },
        { itemId: item.id, warehouseId: whOut.id, baseDate: "2026-09-02", qty: 5 },
      ]);

      const imp = await importSalesExcel(db, {
        fileName: "sales-2026-09.csv",
        periodMonth: "2026-09",
        lines: [{ sku: `SKU-${tag}`, qty: 33 }],
      });
      impId = imp.id;

      const derived = await deriveSales(db, item.id, "2026-09-01", "2026-09-02");
      expect(derived.outboundRaw).toBe(30); // 8/31 baseline → 9/1 출고 포함
      expect(derived.returnsObserved).toBe(5);
      expect(derived.netOutbound).toBe(25);
      expect(derived.incomplete).toBe(false);

      const rec = await reconcileImport(db, imp.id, {
        from: "2026-09-01",
        to: "2026-09-02",
      });
      expect(rec).toHaveLength(1);
      expect(rec[0]).toMatchObject({
        sku: `SKU-${tag}`,
        excelQty: 33,
        derivedQty: 25,
        diff: -8,
        returnsObserved: 5, // 재고로 돌아오지 않는 반품 관측량
        incomplete: false,
      });
      expect(rec[0].flagged).toBe(true); // |diffPct|≈24% > 10%
    } finally {
      await cleanup(impId ? [impId] : []);
    }
  });

  it("모르는 sku·중복 sku·잘못된 period는 업로드를 거부한다", async () => {
    const { importSalesExcel } = await import("@/lib/sales");
    const { db, item, tag, cleanup } = await fixture();
    try {
      await expect(
        importSalesExcel(db, {
          fileName: "x.csv",
          periodMonth: "2026-09",
          lines: [{ sku: "NO-SUCH-SKU", qty: 1 }],
        }),
      ).rejects.toThrow(/NO-SUCH-SKU/);
      await expect(
        importSalesExcel(db, {
          fileName: "x.csv",
          periodMonth: "2026-09",
          lines: [
            { sku: `SKU-${tag}`, qty: 1 },
            { sku: `SKU-${tag}`, qty: 2 },
          ],
        }),
      ).rejects.toThrow(/duplicate/);
      await expect(
        importSalesExcel(db, {
          fileName: "x.csv",
          periodMonth: "2026-13",
          lines: [{ sku: `SKU-${tag}`, qty: 1 }],
        }),
      ).rejects.toThrow(/yyyy-MM/);
    } finally {
      await cleanup();
    }
  });

  it("없는 importId·역전 기간은 오류다", async () => {
    const { reconcileImport, deriveSales } = await import("@/lib/sales");
    const { db, item, cleanup } = await fixture();
    try {
      await expect(
        reconcileImport(db, "11111111-2222-3333-4444-555555555555", {
          from: "2026-09-01",
          to: "2026-09-02",
        }),
      ).rejects.toThrow(/not found/);
      await expect(
        deriveSales(db, item.id, "2026-09-10", "2026-09-01"),
      ).rejects.toThrow();
    } finally {
      await cleanup();
    }
  });
});
