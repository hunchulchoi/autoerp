import { describe, expect, it } from "vitest";
import {
  validateFactoryInput,
  validateItemInput,
  validateWarehouseInput,
} from "@/lib/master-data";
import { hasDb } from "./env";

describe("공장 기준정보 검증", () => {
  const ok = {
    code: "F001",
    name: "베트남 1공장",
    contactEmail: "f001@factory.example",
    advanceRatio: 0.3,
    advanceDays: 7,
  };

  it("정상 입력을 통과한다", () => {
    expect(() => validateFactoryInput(ok)).not.toThrow();
    // 선금 비율 0·선금일 0도 허용 (선금 없는 공장)
    expect(() =>
      validateFactoryInput({ ...ok, advanceRatio: 0, advanceDays: 0 }),
    ).not.toThrow();
  });

  it("코드는 영문·숫자만 허용한다", () => {
    for (const code of ["", "공장1", "F-001", "F 001", "F_001"]) {
      expect(() => validateFactoryInput({ ...ok, code })).toThrow();
    }
    expect(() => validateFactoryInput({ ...ok, code: "F9" })).not.toThrow();
  });

  it("이메일 형식을 검증한다", () => {
    for (const contactEmail of ["", "not-an-email", "a@b", "a b@c.com"]) {
      expect(() => validateFactoryInput({ ...ok, contactEmail })).toThrow();
    }
  });

  it("선금 비율은 0~1, 선금일은 0 이상이다", () => {
    expect(() =>
      validateFactoryInput({ ...ok, advanceRatio: -0.1 }),
    ).toThrow();
    expect(() =>
      validateFactoryInput({ ...ok, advanceRatio: 1.01 }),
    ).toThrow();
    expect(() => validateFactoryInput({ ...ok, advanceRatio: 1 })).not.toThrow();
    expect(() => validateFactoryInput({ ...ok, advanceDays: -1 })).toThrow();
    expect(() =>
      validateFactoryInput({ ...ok, advanceDays: 1.5 }),
    ).toThrow();
  });
});

describe("창고 기준정보 검증", () => {
  const ok = { code: "WH01", name: "본사 창고", includeInAvailable: true };

  it("정상 입력을 통과한다", () => {
    expect(() => validateWarehouseInput(ok)).not.toThrow();
    expect(() =>
      validateWarehouseInput({ ...ok, includeInAvailable: false }),
    ).not.toThrow();
  });

  it("코드는 영문·숫자만 허용한다", () => {
    expect(() => validateWarehouseInput({ ...ok, code: "창고1" })).toThrow();
    expect(() => validateWarehouseInput({ ...ok, code: "" })).toThrow();
  });
});

describe("품목 기준정보 검증", () => {
  const ok = {
    sku: "SKU-001",
    name: "운동화 끈",
    factoryId: "f-id",
    coefficient: 1.2,
    minOrderQty: 100,
    orderUnit: 50,
    unitCost: 1200,
  };

  it("정상 입력을 통과한다", () => {
    expect(() => validateItemInput(ok)).not.toThrow();
  });

  it("가산지수는 0보다 커야 한다", () => {
    for (const coefficient of [0, -1, Number.NaN]) {
      expect(() => validateItemInput({ ...ok, coefficient })).toThrow();
    }
  });

  it("최소발주수량·발주단위는 1 이상의 정수다", () => {
    for (const [k, v] of [
      ["minOrderQty", 0],
      ["minOrderQty", 1.5],
      ["orderUnit", 0],
      ["orderUnit", -10],
    ] as const) {
      expect(() => validateItemInput({ ...ok, [k]: v })).toThrow();
    }
  });

  it("최소발주수량은 발주단위의 배수여야 한다 (판정 수량 정합성)", () => {
    expect(() =>
      validateItemInput({ ...ok, minOrderQty: 120, orderUnit: 50 }),
    ).toThrow();
    expect(() =>
      validateItemInput({ ...ok, minOrderQty: 150, orderUnit: 50 }),
    ).not.toThrow();
  });

  it("원가는 0 이상이다", () => {
    expect(() => validateItemInput({ ...ok, unitCost: -1 })).toThrow();
    expect(() => validateItemInput({ ...ok, unitCost: 0 })).not.toThrow();
  });
});

describe.skipIf(!hasDb)("가용재고 합산 (실DB)", () => {
  it("가용재고 포함 창고만 합산한다", async () => {
    const { getAvailableStock } = await import("@/lib/master-data");
    const { createDb, schema } = await import("@/db");
    const { eq } = await import("drizzle-orm");
    const db = createDb();
    const tag = `t${Date.now()}`;

    const [whIn] = await db
      .insert(schema.warehouses)
      .values({ code: `WI${tag}`, name: "포함", includeInAvailable: true })
      .returning();
    const [whOut] = await db
      .insert(schema.warehouses)
      .values({ code: `WO${tag}`, name: "제외", includeInAvailable: false })
      .returning();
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

    const today = "2026-09-21";
    await db.insert(schema.inventorySnapshots).values([
      { itemId: item.id, warehouseId: whIn.id, baseDate: today, qty: 30 },
      { itemId: item.id, warehouseId: whOut.id, baseDate: today, qty: 70 },
    ]);

    expect(await getAvailableStock(db, item.id, today)).toBe(30);
    expect(await getAvailableStock(db, item.id, "2026-09-20")).toBe(0);

    // 정리
    await db
      .delete(schema.inventorySnapshots)
      .where(eq(schema.inventorySnapshots.itemId, item.id));
  });
});
