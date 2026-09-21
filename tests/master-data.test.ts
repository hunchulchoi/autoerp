import { describe, expect, it } from "vitest";
import {
  validateFactoryInput,
  validateItemInput,
  validateWarehouseInput,
} from "@/lib/master-data";
import { hasDb } from "./env";

const UUID = "11111111-2222-3333-4444-555555555555";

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

  it("이름 공백·비문자열을 거부한다", () => {
    for (const name of ["", "   ", null, undefined, 1]) {
      expect(() =>
        validateFactoryInput({ ...ok, name: name as string }),
      ).toThrow();
    }
  });

  it("이메일 형식을 검증한다", () => {
    for (const contactEmail of ["", "not-an-email", "a@b", "a b@c.com"]) {
      expect(() => validateFactoryInput({ ...ok, contactEmail })).toThrow();
    }
  });

  it("선금 비율은 0~1, 선금일은 0 이상의 int4 정수다", () => {
    for (const advanceRatio of [-0.1, 1.01, Number.NaN, Infinity]) {
      expect(() => validateFactoryInput({ ...ok, advanceRatio })).toThrow();
    }
    expect(() => validateFactoryInput({ ...ok, advanceRatio: 1 })).not.toThrow();
    for (const advanceDays of [-1, 1.5, Number.NaN, 3_000_000_000]) {
      expect(() => validateFactoryInput({ ...ok, advanceDays })).toThrow();
    }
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

  it("코드는 영문·숫자만, 이름은 비어있으면 안 된다", () => {
    expect(() => validateWarehouseInput({ ...ok, code: "창고1" })).toThrow();
    expect(() => validateWarehouseInput({ ...ok, code: "" })).toThrow();
    expect(() => validateWarehouseInput({ ...ok, name: "  " })).toThrow();
  });

  it("includeInAvailable은 boolean이어야 한다", () => {
    for (const v of ["true", 1, null, undefined]) {
      expect(() =>
        validateWarehouseInput({
          ...ok,
          includeInAvailable: v as unknown as boolean,
        }),
      ).toThrow();
    }
  });
});

describe("품목 기준정보 검증", () => {
  const ok = {
    sku: "SKU-001",
    name: "운동화 끈",
    factoryId: UUID,
    coefficient: 1.2,
    minOrderQty: 100,
    orderUnit: 50,
    unitCost: 1200,
  };

  it("정상 입력을 통과한다", () => {
    expect(() => validateItemInput(ok)).not.toThrow();
  });

  it("sku·이름은 비어있으면 안 된다", () => {
    for (const sku of ["", "  ", null, undefined]) {
      expect(() => validateItemInput({ ...ok, sku: sku as string })).toThrow();
    }
    expect(() => validateItemInput({ ...ok, name: " " })).toThrow();
  });

  it("factoryId는 UUID 형식이어야 한다", () => {
    for (const factoryId of ["", "f-id", "not-uuid"]) {
      expect(() => validateItemInput({ ...ok, factoryId })).toThrow();
    }
  });

  it("가산지수는 0보다 큰 유한수다", () => {
    for (const coefficient of [0, -1, Number.NaN, Infinity]) {
      expect(() => validateItemInput({ ...ok, coefficient })).toThrow();
    }
  });

  it("최소발주수량·발주단위는 1 이상의 int4 정수다", () => {
    for (const [k, v] of [
      ["minOrderQty", 0],
      ["minOrderQty", 1.5],
      ["minOrderQty", 3_000_000_000],
      ["orderUnit", 0],
      ["orderUnit", -10],
      ["orderUnit", Number.NaN],
    ] as const) {
      expect(() => validateItemInput({ ...ok, [k]: v })).toThrow();
    }
  });

  it("최소발주수량은 발주단위 이상이며 배수여야 한다 (판정 수량 정합성)", () => {
    expect(() =>
      validateItemInput({ ...ok, minOrderQty: 50, orderUnit: 100 }),
    ).toThrow(/>=/);
    expect(() =>
      validateItemInput({ ...ok, minOrderQty: 120, orderUnit: 50 }),
    ).toThrow();
    expect(() =>
      validateItemInput({ ...ok, minOrderQty: 150, orderUnit: 50 }),
    ).not.toThrow();
  });

  it("원가는 0 이상의 유한수다", () => {
    for (const unitCost of [-1, Number.NaN, Infinity]) {
      expect(() => validateItemInput({ ...ok, unitCost })).toThrow();
    }
    expect(() => validateItemInput({ ...ok, unitCost: 0 })).not.toThrow();
  });
});

describe.skipIf(!hasDb)("가용재고 합산 (실DB)", () => {
  it("포함 창고 합산·품목 격리·플래그 반영·날짜 검증", async () => {
    const { getAvailableStock } = await import("@/lib/master-data");
    const { createDb, schema } = await import("@/db");
    const { eq } = await import("drizzle-orm");
    const db = createDb();
    const tag = `t${Date.now()}`;

    const [fac] = await db
      .insert(schema.factories)
      .values({ code: `F${tag}`.slice(0, 20), name: "공장", contactEmail: "f@e.co" })
      .returning();
    const [whIn1] = await db
      .insert(schema.warehouses)
      .values({ code: `WA${tag}`, name: "포함1", includeInAvailable: true })
      .returning();
    const [whIn2] = await db
      .insert(schema.warehouses)
      .values({ code: `WB${tag}`, name: "포함2", includeInAvailable: true })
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
    const [other] = await db
      .insert(schema.items)
      .values({
        sku: `SKO-${tag}`,
        name: "다른품목",
        factoryId: fac.id,
        minOrderQty: 10,
        orderUnit: 10,
      })
      .returning();

    const today = "2026-09-21";
    try {
      await db.insert(schema.inventorySnapshots).values([
        { itemId: item.id, warehouseId: whIn1.id, baseDate: today, qty: 30 },
        { itemId: item.id, warehouseId: whIn2.id, baseDate: today, qty: 40 },
        { itemId: item.id, warehouseId: whOut.id, baseDate: today, qty: 70 },
        { itemId: other.id, warehouseId: whIn1.id, baseDate: today, qty: 999 },
      ]);

      // 포함 창고 2개만 합산, 다른 품목·제외 창고 배제
      expect(await getAvailableStock(db, item.id, today)).toBe(70);
      expect(await getAvailableStock(db, item.id, "2026-09-20")).toBe(0);

      // 포함 플래그 해제가 합산에 즉시 반영된다
      await db
        .update(schema.warehouses)
        .set({ includeInAvailable: false })
        .where(eq(schema.warehouses.id, whIn2.id));
      expect(await getAvailableStock(db, item.id, today)).toBe(30);

      // 비정상 날짜는 저장 전에 거부
      await expect(getAvailableStock(db, item.id, "2026-02-30")).rejects.toThrow();
      await expect(getAvailableStock(db, item.id, "invalid")).rejects.toThrow();
    } finally {
      await db
        .delete(schema.inventorySnapshots)
        .where(eq(schema.inventorySnapshots.itemId, item.id));
      await db
        .delete(schema.inventorySnapshots)
        .where(eq(schema.inventorySnapshots.itemId, other.id));
      await db
        .delete(schema.items)
        .where(eq(schema.items.id, item.id));
      await db
        .delete(schema.items)
        .where(eq(schema.items.id, other.id));
      await db
        .delete(schema.warehouses)
        .where(eq(schema.warehouses.id, whIn1.id));
      await db
        .delete(schema.warehouses)
        .where(eq(schema.warehouses.id, whIn2.id));
      await db
        .delete(schema.warehouses)
        .where(eq(schema.warehouses.id, whOut.id));
      await db.delete(schema.factories).where(eq(schema.factories.id, fac.id));
    }
  });
});
