/**
 * 데모 기준정보 시드 — 판정 점검 화면·대사 화면이 검증 가능한 규모로
 * 합성 데이터를 심는다. DEMOF 공장 존재 여부로 멱등 판정.
 *
 *   - 공장 2 (DEMOF 베트남 / DEMOC 중국), 창고 3 (WH-RTN은 가용 제외)
 *   - 품목 12 — 발주 대상·비대상이 섞이도록 월판매·재고를 설계
 *   - 재고 스냅샷 7일치 (역산의 원천), 월 판매 엑셀 임포트 1건
 *   - 프로모션 협의 요청 1건 (가산분 근거 표시용)
 */
import { and, eq, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import { requestPromotion } from "./order-judgment";

/** KST 기준 yyyy-MM-dd — 데모 날짜 계산은 항상 서울 달력 */
export function kstToday(offsetDays = 0): string {
  const now = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(
    now,
  );
}

interface SeedItem {
  sku: string;
  name: string;
  factory: "DEMOF" | "DEMOC";
  /** 하루 순출고량 — 월평균 판매 = daily × 30으로 역산된다 */
  dailySales: number;
  /** 오늘 기준 가용재고 */
  available: number;
  coefficient: number;
  minOrderQty: number;
  orderUnit: number;
  unitCost: number;
  /** 설계상 발주 대상 — 수요·가산지수가 재고보다 크게 설정 */
  deficit?: boolean;
}

const SEED_ITEMS: SeedItem[] = [
  // deficit 품목은 수요≫재고의 큰 마진으로 설계 — 시연 중 누적되는 기발주
  // (결재 대기 상태의 발주량이 판정값을 밀어올림)에도 대상이 유지된다.
  { deficit: true, sku: "DEMO-01", name: "스니커즈 어퍼", factory: "DEMOF", dailySales: 420, available: 500, coefficient: 1.1, minOrderQty: 100, orderUnit: 50, unitCost: 8500 },
  { sku: "DEMO-02", name: "캔버스 토트 원단", factory: "DEMOF", dailySales: 10, available: 500, coefficient: 1.0, minOrderQty: 100, orderUnit: 50, unitCost: 3200 },
  { deficit: true, sku: "DEMO-03", name: "등산화 아웃솔", factory: "DEMOF", dailySales: 380, available: 800, coefficient: 1.2, minOrderQty: 200, orderUnit: 50, unitCost: 5400 },
  { sku: "DEMO-04", name: "지퍼 슬라이더 5호", factory: "DEMOF", dailySales: 5, available: 600, coefficient: 1.1, minOrderQty: 500, orderUnit: 100, unitCost: 800 },
  { deficit: true, sku: "DEMO-05", name: "방수 안감 원단", factory: "DEMOF", dailySales: 430, available: 600, coefficient: 1.0, minOrderQty: 100, orderUnit: 25, unitCost: 12000 },
  { sku: "DEMO-06", name: "메쉬 라이닝", factory: "DEMOF", dailySales: 8, available: 400, coefficient: 1.15, minOrderQty: 50, orderUnit: 25, unitCost: 2100 },
  { deficit: true, sku: "DEMO-07", name: "슬링백 버클", factory: "DEMOC", dailySales: 400, available: 700, coefficient: 1.2, minOrderQty: 150, orderUnit: 50, unitCost: 4300 },
  { sku: "DEMO-08", name: "에어 쿠션 미드솔", factory: "DEMOC", dailySales: 12, available: 800, coefficient: 1.0, minOrderQty: 100, orderUnit: 50, unitCost: 6700 },
  { deficit: true, sku: "DEMO-09", name: "재귀반사 웨빙", factory: "DEMOC", dailySales: 390, available: 550, coefficient: 1.1, minOrderQty: 200, orderUnit: 100, unitCost: 9800 },
  { sku: "DEMO-10", name: "EVA 인솔", factory: "DEMOC", dailySales: 15, available: 550, coefficient: 1.05, minOrderQty: 100, orderUnit: 50, unitCost: 1500 },
  { deficit: true, sku: "DEMO-11", name: "니트 칼라 립", factory: "DEMOC", dailySales: 370, available: 450, coefficient: 1.25, minOrderQty: 100, orderUnit: 50, unitCost: 7600 },
  { sku: "DEMO-12", name: "TPU 힐카운터", factory: "DEMOC", dailySales: 22, available: 700, coefficient: 1.0, minOrderQty: 150, orderUnit: 50, unitCost: 5600 },
];

export interface DemoSeedResult {
  created: boolean;
  factories: number;
  warehouses: number;
  items: number;
  snapshots: number;
}

export async function ensureDemoSeed(db: Db): Promise<DemoSeedResult> {
  // DEMOF 부재만으로 전체를 건너뛰면 과거 실행 잔재(공장만 있고 품목 없는
  // 상태 등)를 복구할 수 없다 — 기준정보는 항상 upsert하고, 이력성 데이터
  // (스냅샷·판매·프로모션)만 존재 여부를 따로 본다.
  const hadDemof = (
    await db
      .select({ id: schema.factories.id })
      .from(schema.factories)
      .where(eq(schema.factories.code, "DEMOF"))
  ).length > 0;

  await db
    .insert(schema.users)
    .values({
      email: "demo-manager@demo.local",
      name: "발주 담당",
      role: "order_manager",
    })
    .onConflictDoUpdate({
      target: schema.users.email,
      set: { name: "발주 담당" },
    })
    .returning();
  const [salesUser] = await db
    .insert(schema.users)
    .values({
      email: "demo-sales@demo.local",
      name: "영업 담당",
      role: "sales",
    })
    .onConflictDoUpdate({
      target: schema.users.email,
      set: { name: "영업 담당" },
    })
    .returning();

  const upsertFactory = (v: {
    code: string;
    name: string;
    contactEmail: string;
    advanceRatio: number;
    advanceDays: number;
  }) =>
    db
      .insert(schema.factories)
      .values(v)
      .onConflictDoUpdate({
        target: schema.factories.code,
        set: { name: v.name },
      })
      .returning();
  const [fVn] = await upsertFactory({
    code: "DEMOF",
    name: "데모 베트남 공장",
    contactEmail: "factory-vn@demo.test",
    advanceRatio: 0.3,
    advanceDays: 30,
  });
  const [fCn] = await upsertFactory({
    code: "DEMOC",
    name: "데모 중국 공장",
    contactEmail: "factory-cn@demo.test",
    advanceRatio: 0.25,
    advanceDays: 45,
  });
  const factoryByCode = { DEMOF: fVn.id, DEMOC: fCn.id };

  const upsertWh = (v: {
    code: string;
    name: string;
    includeInAvailable: boolean;
  }) =>
    db
      .insert(schema.warehouses)
      .values(v)
      .onConflictDoUpdate({
        target: schema.warehouses.code,
        set: { name: v.name },
      })
      .returning();
  const [whHcm] = await upsertWh({
    code: "WH-HCM",
    name: "호치민 1창고",
    includeInAvailable: true,
  });
  const [whSzx] = await upsertWh({
    code: "WH-SZX",
    name: "선전 1창고",
    includeInAvailable: true,
  });
  const [whRtn] = await upsertWh({
    code: "WH-RTN",
    name: "반품 보관 창고",
    includeInAvailable: false,
  });

  await db
    .insert(schema.items)
    .values(
      SEED_ITEMS.map((i) => ({
        sku: i.sku,
        name: i.name,
        factoryId: factoryByCode[i.factory],
        coefficient: i.coefficient,
        minOrderQty: i.minOrderQty,
        orderUnit: i.orderUnit,
        unitCost: i.unitCost,
        warehouseId: i.factory === "DEMOF" ? whHcm.id : whSzx.id,
      })),
    )
    .onConflictDoUpdate({
      target: schema.items.sku,
      set: {
        warehouseId: sql`excluded.warehouse_id`,
      },
    });
  // onConflictDoNothing().returning()은 기존 행을 돌려주지 않으므로 재조회
  const seededItems = await db
    .select()
    .from(schema.items)
    .where(sql`${schema.items.sku} ~ '^DEMO-[0-9]{2}$'`);
  const itemBySku = new Map(seededItems.map((r) => [r.sku, r.id]));

  // 7일치 재고 스냅샷 — 오늘(base)까지 일일 dailySales씩 감소하는 계열.
  // 가용 창고에만 본재고를 두고, 반품 창고(WH-RTN)에는 소량을 둬
  // 가용 제외 필터가 보이게 한다.
  const base = kstToday();
  const snapValues: (typeof schema.inventorySnapshots.$inferInsert)[] = [];
  for (const it of SEED_ITEMS) {
    const whId = it.factory === "DEMOF" ? whHcm.id : whSzx.id;
    const itemId = itemBySku.get(it.sku)!;
    for (let d = 6; d >= 0; d--) {
      const date = new Date(
        Date.now() - d * 86_400_000 + 9 * 3_600_000,
      )
        .toISOString()
        .slice(0, 10);
      snapValues.push({
        itemId,
        warehouseId: whId,
        baseDate: date,
        qty: it.available + it.dailySales * d,
      });
      if (d === 0) {
        snapValues.push({
          itemId,
          warehouseId: whRtn.id,
          baseDate: date,
          qty: 15,
        });
      }
    }
  }
  // 스냅샷은 덮어씌워 권위적으로 유지 — 과거 실행의 다른 값이 남아
  // 역산이 어긋나는 것을 막는다.
  await db
    .insert(schema.inventorySnapshots)
    .values(snapValues)
    .onConflictDoUpdate({
      target: [
        schema.inventorySnapshots.itemId,
        schema.inventorySnapshots.warehouseId,
        schema.inventorySnapshots.baseDate,
      ],
      set: { qty: sql`excluded.qty` },
    });

  // 월 판매 엑셀 — DEMO-05는 의도적으로 역산값과 어긋나게 해 대사 차이 표시.
  // 파일명은 날짜별 — 같은 날 재시드하면 같은 임포트를 쓴다.
  const periodMonth = base.slice(0, 7);
  const fileName = `demo-sales-${base}.csv`;
  const [existingImport] = await db
    .select({ id: schema.salesImports.id })
    .from(schema.salesImports)
    .where(eq(schema.salesImports.fileName, fileName));
  if (!existingImport) {
    const [imp] = await db
      .insert(schema.salesImports)
      .values({ fileName, periodMonth, uploadedBy: salesUser.id })
      .returning();
    await db.insert(schema.salesImportLines).values(
      SEED_ITEMS.map((i) => ({
        importId: imp.id,
        itemId: itemBySku.get(i.sku)!,
        qty: i.dailySales * 30 + (i.sku === "DEMO-05" ? 1600 : 0),
      })),
    );
  } else {
    // 시드 설계값이 바뀌면 기존 엑셀도 교정 — 낡은 수량이 대사를 망가뜨린다
    for (const i of SEED_ITEMS) {
      await db
        .update(schema.salesImportLines)
        .set({ qty: i.dailySales * 30 + (i.sku === "DEMO-05" ? 1600 : 0) })
        .where(
          and(
            eq(schema.salesImportLines.importId, existingImport.id),
            eq(schema.salesImportLines.itemId, itemBySku.get(i.sku)!),
          ),
        );
    }
  }

  // 가산분 근거 표시용 프로모션 협의 — DEMO-05(대사 차이 품목)에 1건
  const demo5 = itemBySku.get("DEMO-05");
  const [existingPromo] = demo5
    ? await db
        .select({ id: schema.promotionRequests.id })
        .from(schema.promotionRequests)
        .where(eq(schema.promotionRequests.itemId, demo5))
        .limit(1)
    : [];
  if (demo5 && !existingPromo) {
    await requestPromotion(db, {
      itemId: demo5,
      requestedBy: salesUser.id,
      qty: 150,
      message: "11월 판촉 행사 예정 — 추가 수요 반영 요청",
    });
  }

  // 72시간 이상 미종결 상태에 놓인 데모 발주는 정리 — 기발주량이 무한
  // 누적되는 것을 막되, 다음날 검수 시연(재기안·재실행)은 건드리지 않는다.
  await db.execute(sql`
    update purchase_orders po set status = 'CANCELED', updated_at = now()
    from factories f
    where po.factory_id = f.id and f.code in ('DEMOF','DEMOC')
      and not (po.status = any ('{CLOSED,CANCELED}'))
      and po.created_at < now() - interval '72 hours'
  `);

  // 대상 유지는 조정 스냅샷이 아니라 설계로 해결한다 — deficit 품목의
  // 부족 마진(수요·가산지수≫가용+기발주)이 충분히 크면 시연 중 누적되는
  // 기발주로도 판정값이 양수로 돌아가기 어렵고, 오래된 미종결 건은 위의
  // 72시간 정리가 흡수한다. 스냅샷 조정은 역산 대사를 오염시켜 넣지 않는다.

  return {
    created: !hadDemof,
    factories: 2,
    warehouses: 3,
    items: SEED_ITEMS.length,
    snapshots: snapValues.length,
  };
}

/**
 * 데모 데이터 리셋 (운영자 전용) — 미종결 데모 발주를 전부 CANCELED로
 * 정리해 기발주 누적을 원점으로 되돌린다. 이력(종결 건 포함)은 지우지
 * 않는다 — 최근 이력·감사 로그는 그대로 남는다.
 */
export async function resetDemoData(db: Db): Promise<{ canceled: number }> {
  // 취소될 건의 선금 슬롯을 먼저 반납한다 — 취소된 발주가 일 4건 한도를
  // 계속 먹으면 배정이 수십 일씩 밀린다(N4). 스위프가 아니라 해당 건의
  // 일자만 정확히 감소시키므로 카운터 정합(drift 감시)을 깨지 않는다
  const slots = (await db.execute(sql`
    select po.advance_request_date::text d, count(*)::int n
    from purchase_orders po
    join factories f on po.factory_id = f.id
    where f.code in ('DEMOF','DEMOC')
      and po.advance_request_date is not null
      and not (po.status = any ('{CLOSED,CANCELED}'))
    group by po.advance_request_date
  `)) as { d: string; n: number }[];
  for (const s of slots) {
    await db.execute(sql`
      update advance_request_dates
      set used_count = greatest(0, used_count - ${s.n})
      where request_date = ${s.d}::date
    `);
    await db.execute(sql`
      delete from advance_request_dates
      where request_date = ${s.d}::date and used_count <= 0
    `);
  }
  const res = await db.execute(sql`
    update purchase_orders po set status = 'CANCELED', updated_at = now()
    from factories f
    where po.factory_id = f.id and f.code in ('DEMOF','DEMOC')
      and not (po.status = any ('{CLOSED,CANCELED}'))
    returning po.id
  `);
  await ensureDemoSeed(db); // 스냅샷·기준정보는 설계값으로 복원
  return { canceled: res.length };
}
