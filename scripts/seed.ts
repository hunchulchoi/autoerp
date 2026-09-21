/**
 * 데모용 합성 기준정보 시드 (공고: Mock/합성 데이터 기반 데모).
 * - 공장 2개(선금 비율·선금일 상이), 창고 2개(가용재고 포함 여부 상이), 품목 12개
 * - 역할별 사용자 3명, 최근 기준일 재고 스냅샷
 * 멱등 실행: code/sku 유니크 키 기준 upsert.
 */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { inArray } from "drizzle-orm";
import * as schema from "../db/schema";
import {
  validateFactoryInput,
  validateItemInput,
  validateWarehouseInput,
  type FactoryInput,
  type WarehouseInput,
} from "../lib/master-data";

process.loadEnvFile?.();

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const client = postgres(url, { prepare: false });
const db = drizzle(client, { schema });

const FACTORIES: FactoryInput[] = [
  {
    code: "F001",
    name: "데모 베트남 1공장",
    contactEmail: "f001@demo-factory.example",
    advanceRatio: 0.3,
    advanceDays: 7,
  },
  {
    code: "F002",
    name: "데모 중국 2공장",
    contactEmail: "f002@demo-factory.example",
    advanceRatio: 0.5,
    advanceDays: 14,
  },
];

const WAREHOUSES: WarehouseInput[] = [
  { code: "WH01", name: "본사 창고(가용 포함)", includeInAvailable: true },
  { code: "WH02", name: "반품·불량 창고(가용 제외)", includeInAvailable: false },
];

const USERS = [
  { email: "manager@demo.local", name: "발주 담당", role: "order_manager" },
  { email: "sales@demo.local", name: "영업 담당", role: "sales" },
  { email: "cost@demo.local", name: "원가 관리자", role: "cost_admin" },
] as const;

// [sku, name, 공장코드, 가산지수, 최소발주수량, 발주단위, 원가]
const ITEMS: [string, string, string, number, number, number, number][] = [
  ["SKU-A01", "스니커즈 어퍼", "F001", 1.1, 500, 100, 8500],
  ["SKU-A02", "스니커즈 아웃솔", "F001", 1.0, 1000, 200, 6200],
  ["SKU-A03", "신발끈 표준", "F001", 1.3, 2000, 500, 350],
  ["SKU-A04", "깔창 EVA", "F001", 0.9, 500, 100, 1800],
  ["SKU-A05", "신발 상자", "F001", 1.0, 300, 50, 950],
  ["SKU-A06", "방수 스프레이", "F001", 1.5, 100, 20, 4500],
  ["SKU-B01", "가방 원단 나일론", "F002", 1.2, 400, 100, 12000],
  ["SKU-B02", "지퍼 YKK 30cm", "F002", 1.0, 1500, 250, 800],
  ["SKU-B03", "버클 플라스틱", "F002", 1.1, 800, 200, 450],
  ["SKU-B04", "어깨끈 패드", "F002", 0.8, 300, 50, 2300],
  ["SKU-B05", "라벨 직조", "F002", 1.4, 2000, 500, 120],
  ["SKU-B06", "보조 파우치", "F002", 1.0, 200, 50, 3800],
];

async function main() {
  console.log("=== 데모 기준정보 시드 (합성 데이터) ===");

  for (const f of FACTORIES) {
    validateFactoryInput(f);
    await db
      .insert(schema.factories)
      .values(f)
      .onConflictDoUpdate({
        target: schema.factories.code,
        set: {
          name: f.name,
          contactEmail: f.contactEmail,
          advanceRatio: f.advanceRatio,
          advanceDays: f.advanceDays,
        },
      });
  }
  console.log("factories upserted:", FACTORIES.length);

  for (const w of WAREHOUSES) {
    validateWarehouseInput(w);
    await db
      .insert(schema.warehouses)
      .values(w)
      .onConflictDoUpdate({
        target: schema.warehouses.code,
        set: { name: w.name, includeInAvailable: w.includeInAvailable },
      });
  }
  console.log("warehouses upserted:", WAREHOUSES.length);

  for (const u of USERS) {
    await db
      .insert(schema.users)
      .values(u)
      .onConflictDoNothing({ target: schema.users.email });
  }
  console.log("users upserted:", USERS.length);

  const factoryRows = await db.select().from(schema.factories);
  const byCode = new Map(factoryRows.map((f) => [f.code, f.id]));

  const itemRows = ITEMS.map(
    ([sku, name, fCode, coef, moq, unit, cost]) => {
      const row = {
        sku,
        name,
        factoryId: byCode.get(fCode)!,
        coefficient: coef,
        minOrderQty: moq,
        orderUnit: unit,
        unitCost: cost,
      };
      validateItemInput(row);
      return row;
    },
  );
  for (const it of itemRows) {
    await db
      .insert(schema.items)
      .values(it)
      .onConflictDoUpdate({
        target: schema.items.sku,
        set: {
          name: it.name,
          factoryId: it.factoryId,
          coefficient: it.coefficient,
          minOrderQty: it.minOrderQty,
          orderUnit: it.orderUnit,
          unitCost: it.unitCost,
        },
      });
  }
  console.log("items upserted:", itemRows.length);

  // 기준일 재고 스냅샷 — 데모 품목·데모 창고(WH01/WH02)에만.
  // 결정론적 수량 + 충돌 시 기존값 보존: 재실행해도 판정 입력이 달라지지 않는다.
  const demoSkus = ITEMS.map(([sku]) => sku);
  const itemDbRows = await db
    .select()
    .from(schema.items)
    .where(inArray(schema.items.sku, demoSkus));
  const wh = await db
    .select()
    .from(schema.warehouses)
    .where(inArray(schema.warehouses.code, ["WH01", "WH02"]));
  const whIn = wh.find((w) => w.code === "WH01")!;
  const whOut = wh.find((w) => w.code === "WH02")!;
  const baseDate = new Date().toLocaleDateString("sv"); // 로컬(KST) 기준일
  let snapCount = 0;
  for (const [idx, item] of itemDbRows.entries()) {
    const inQty = ((idx + 1) * 37) % 400; // 결정론적 0~399
    const outQty = 10 + ((idx * 7) % 40); // 결정론적 10~49
    for (const [whId, qty] of [
      [whIn.id, inQty],
      [whOut.id, outQty],
    ] as const) {
      await db
        .insert(schema.inventorySnapshots)
        .values({ itemId: item.id, warehouseId: whId, baseDate, qty })
        .onConflictDoNothing();
      snapCount += 1;
    }
  }
  console.log(`inventory snapshots seeded: ${snapCount} (baseDate=${baseDate})`);
  console.log("=== 완료 ===");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => client.end());
