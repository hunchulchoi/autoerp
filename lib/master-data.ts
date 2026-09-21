/**
 * 기준정보 관리 (공고: "가산지수, 최소발주수량, 가용재고 포함 창고,
 * 공장 정보를 기준정보로 관리한다").
 *
 * - 입력 검증은 저장 전에 서버에서 항상 수행한다.
 * - 가용재고는 includeInAvailable=true인 창고의 재고만 합산한다.
 */
import { and, eq, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import { formatOrderDate } from "./order-number";

const CODE_RE = /^[A-Za-z0-9]+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export interface FactoryInput {
  code: string;
  name: string;
  contactEmail: string;
  advanceRatio: number;
  advanceDays: number;
}

export function validateFactoryInput(f: FactoryInput): void {
  assert(CODE_RE.test(f.code), `factory code must be alphanumeric: ${f.code}`);
  assert(f.name.trim().length > 0, "factory name is required");
  assert(
    EMAIL_RE.test(f.contactEmail),
    `contactEmail invalid: ${f.contactEmail}`,
  );
  assert(
    Number.isFinite(f.advanceRatio) && f.advanceRatio >= 0 && f.advanceRatio <= 1,
    `advanceRatio must be between 0 and 1: ${f.advanceRatio}`,
  );
  assert(
    Number.isInteger(f.advanceDays) && f.advanceDays >= 0,
    `advanceDays must be a non-negative integer: ${f.advanceDays}`,
  );
}

export interface WarehouseInput {
  code: string;
  name: string;
  includeInAvailable: boolean;
}

export function validateWarehouseInput(w: WarehouseInput): void {
  assert(CODE_RE.test(w.code), `warehouse code must be alphanumeric: ${w.code}`);
  assert(w.name.trim().length > 0, "warehouse name is required");
  assert(
    typeof w.includeInAvailable === "boolean",
    "includeInAvailable must be boolean",
  );
}

export interface ItemInput {
  sku: string;
  name: string;
  factoryId: string;
  coefficient: number;
  minOrderQty: number;
  orderUnit: number;
  unitCost: number;
}

export function validateItemInput(i: ItemInput): void {
  assert(i.sku.trim().length > 0, "sku is required");
  assert(i.name.trim().length > 0, "item name is required");
  assert(i.factoryId.length > 0, "factoryId is required");
  assert(
    Number.isFinite(i.coefficient) && i.coefficient > 0,
    `coefficient must be positive: ${i.coefficient}`,
  );
  assert(
    Number.isInteger(i.minOrderQty) && i.minOrderQty >= 1,
    `minOrderQty must be a positive integer: ${i.minOrderQty}`,
  );
  assert(
    Number.isInteger(i.orderUnit) && i.orderUnit >= 1,
    `orderUnit must be a positive integer: ${i.orderUnit}`,
  );
  assert(
    i.minOrderQty % i.orderUnit === 0,
    `minOrderQty(${i.minOrderQty}) must be a multiple of orderUnit(${i.orderUnit})`,
  );
  assert(
    Number.isFinite(i.unitCost) && i.unitCost >= 0,
    `unitCost must be non-negative: ${i.unitCost}`,
  );
}

/**
 * 가용재고 = includeInAvailable=true 창고의 기준일 재고 합계.
 * 재고 역산(월평균 판매량)과 무관하게 "지금 가용한 재고"만 다룬다.
 */
export async function getAvailableStock(
  db: Pick<Db, "select">,
  itemId: string,
  baseDate: string,
): Promise<number> {
  formatOrderDate(baseDate); // 실제 달력 날짜 검증
  const rows = await db
    .select({ total: sql<number>`coalesce(sum(${schema.inventorySnapshots.qty}), 0)::int` })
    .from(schema.inventorySnapshots)
    .innerJoin(
      schema.warehouses,
      eq(schema.inventorySnapshots.warehouseId, schema.warehouses.id),
    )
    .where(
      and(
        eq(schema.inventorySnapshots.itemId, itemId),
        eq(schema.inventorySnapshots.baseDate, baseDate),
        eq(schema.warehouses.includeInAvailable, true),
      ),
    );
  return rows[0]?.total ?? 0;
}
