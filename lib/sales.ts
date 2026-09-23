/**
 * 재고 역산·판매 엑셀 대조 (공고: "일별 재고 증감으로 출고량을 역산해
 * 월평균 판매량을 자동 집계하고, 월 1회 판매현황 엑셀 업로드와 대조해
 * 차이를 표시한다").
 *
 * 역산 모델(데모 수준, 창고별 관측):
 * - 창고별 일별 재고 시계열을 유지하고 창고별로 delta를 계산한다
 *   (합산 후 delta를 취하면 같은 날 한 창고 증가·다른 창고 감소가
 *   상쇄되어 반품·이동을 놓치므로 합산하지 않는다).
 * - 출고(t) = 가용 포함 창고에서의 재고 감소분 합
 * - 반품입고(t) = 가용 제외 창고(반품·불량)에서의 재고 증가분 합
 * - 보정 출고 = max(0, 출고합계 − 반품입고합계)
 *   (반품 창고로 들어와 가용 재고로 돌아오지 않는 물량 = 실판매 아님.
 *    완전한 반품 보정은 MVP 범위 밖 — 관측·표시 수준)
 * - 기간 시작일 직전의 최신 스냅샷을 baseline으로 포함해 월 경계의
 *   첫날 출고가 누락되지 않게 한다.
 * - 스냅샷 날짜 공백은 gapDays로 보고한다 — 공백 구간의 증감은
 *   관측 불가이므로 결과는 하한 추정이다.
 */
import { and, eq, inArray, lte } from "drizzle-orm";
import { schema, type Db } from "../db";
import { formatOrderDate } from "./order-number";

export interface DailyQty {
  date: string; // yyyy-MM-dd
  qty: number;
}

export interface OutboundResult {
  outboundRaw: number;
  returnsObserved: number;
  netOutbound: number;
  /** 인접 스냅샷 간 날짜 공백(일)의 합 — 0이면 연속 관측 */
  gapDays: number;
}

const DAY_MS = 86_400_000;

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);
}

/** 창고별 일별 시계열 목록에서 출고·반품을 역산한다 */
export function computeOutbound(
  availSeriesList: DailyQty[][],
  excludedSeriesList: DailyQty[][],
): OutboundResult {
  let outboundRaw = 0;
  let returnsObserved = 0;
  let gapDays = 0;

  const walk = (series: DailyQty[], onDelta: (d: number) => void) => {
    const s = [...series].sort((a, b) => a.date.localeCompare(b.date));
    for (let i = 1; i < s.length; i++) {
      gapDays += Math.max(0, daysBetween(s[i - 1].date, s[i].date) - 1);
      onDelta(s[i].qty - s[i - 1].qty);
    }
  };
  for (const series of availSeriesList) {
    walk(series, (d) => {
      if (d < 0) outboundRaw += -d;
    });
  }
  for (const series of excludedSeriesList) {
    walk(series, (d) => {
      if (d > 0) returnsObserved += d;
    });
  }
  return {
    outboundRaw,
    returnsObserved,
    netOutbound: Math.max(0, outboundRaw - returnsObserved),
    gapDays,
  };
}

/** 기간 출고량을 월(30일) 평균으로 환산. days는 from~to의 경계 수 */
export function monthlyAvg(netOutbound: number, days: number): number {
  if (days <= 0) return 0;
  return Math.round((netOutbound / days) * 30);
}

/** 엑셀 대비 역산값의 차이율 ((역산-엑셀)/엑셀). 기준 0이면 특수값 */
export function diffPct(excelQty: number, derivedQty: number): number {
  if (excelQty === 0) return derivedQty === 0 ? 0 : Infinity;
  return (derivedQty - excelQty) / excelQty;
}

/** 판매현황 CSV 파싱 (엑셀→CSV 변환은 업로드 경계에서 처리) */
export function parseSalesCsv(text: string): { sku: string; qty: number }[] {
  const lines = text.split(/\r?\n/);
  const rows: { sku: string; qty: number }[] = [];
  lines.forEach((raw, i) => {
    const l = raw.trim();
    if (l.length === 0) return;
    if (i === 0 && /^sku\s*,/i.test(l)) return; // 헤더 행 생략 허용
    const [sku, qtyRaw, ...rest] = l.split(",").map((s) => s.trim());
    const qty =
      qtyRaw !== undefined && /^\d+$/.test(qtyRaw)
        ? Number(qtyRaw)
        : Number.NaN;
    if (!sku || qtyRaw === undefined || rest.length > 0 || Number.isNaN(qty)) {
      throw new Error(`invalid sales row at line ${i + 1}: ${raw}`);
    }
    rows.push({ sku, qty });
  });
  if (rows.length === 0) throw new Error("sales csv is empty");
  return rows;
}

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * 판매현황 업로드 저장. 모르는 sku·중복 sku가 있으면 전체를 거부한다.
 * 헤더+라인은 트랜잭션으로 저장한다.
 */
export async function importSalesExcel(
  db: Pick<Db, "select" | "transaction">,
  input: {
    fileName: string;
    periodMonth: string;
    uploadedBy?: string;
    lines: { sku: string; qty: number }[];
  },
): Promise<{ id: string; lineCount: number }> {
  if (!PERIOD_RE.test(input.periodMonth)) {
    throw new Error(`periodMonth must be yyyy-MM: ${input.periodMonth}`);
  }
  if (input.lines.length === 0) throw new Error("no sales lines");

  const skus = input.lines.map((l) => l.sku);
  const dup = skus.filter((s, i) => skus.indexOf(s) !== i);
  if (dup.length > 0) {
    throw new Error(`duplicate sku(s): ${[...new Set(dup)].join(", ")}`);
  }

  const found = await db
    .select({ id: schema.items.id, sku: schema.items.sku })
    .from(schema.items)
    .where(inArray(schema.items.sku, [...new Set(skus)]));
  const bySku = new Map(found.map((r) => [r.sku, r.id]));
  const missing = [...new Set(skus)].filter((s) => !bySku.has(s));
  if (missing.length > 0) {
    throw new Error(`unknown sku(s): ${missing.join(", ")}`);
  }

  return db.transaction(async (tx) => {
    const [imp] = await tx
      .insert(schema.salesImports)
      .values({
        fileName: input.fileName,
        periodMonth: input.periodMonth,
        uploadedBy: input.uploadedBy ?? null,
      })
      .returning();
    await tx.insert(schema.salesImportLines).values(
      input.lines.map((l) => ({
        importId: imp.id,
        itemId: bySku.get(l.sku)!,
        qty: l.qty,
      })),
    );
    return { id: imp.id, lineCount: input.lines.length };
  });
}

interface SnapshotRow {
  itemId: string;
  warehouseId: string;
  included: boolean;
  baseDate: string;
  qty: number;
}

/**
 * 행 목록에서 창고별 시계열을 만든다.
 * 각 창고에 대해 기간 내 행 + 기간 직전 최신 1건(baseline)을 포함한다.
 */
function buildSeries(rows: SnapshotRow[], from: string, to: string) {
  const byWh = new Map<string, { included: boolean; points: DailyQty[] }>();
  for (const r of rows) {
    const e = byWh.get(r.warehouseId) ?? { included: r.included, points: [] };
    e.points.push({ date: r.baseDate, qty: r.qty });
    byWh.set(r.warehouseId, e);
  }
  const avail: DailyQty[][] = [];
  const excl: DailyQty[][] = [];
  const observedDates = new Set<string>();
  for (const { included, points } of byWh.values()) {
    const sorted = points.sort((a, b) => a.date.localeCompare(b.date));
    const inRange = sorted.filter((p) => p.date >= from && p.date <= to);
    for (const p of inRange) observedDates.add(p.date);
    const before = sorted.filter((p) => p.date < from);
    const baseline = before.at(-1);
    const series = baseline ? [baseline, ...inRange] : inRange;
    (included ? avail : excl).push(series);
  }
  return { avail, excl, observedDates };
}

async function loadSnapshotRows(
  db: Pick<Db, "select">,
  itemIds: string[],
  to: string,
): Promise<SnapshotRow[]> {
  // 기간 직전 baseline을 찾기 위해 to 이전 전체 이력을 읽는다 (데모 규모).
  return db
    .select({
      itemId: schema.inventorySnapshots.itemId,
      warehouseId: schema.inventorySnapshots.warehouseId,
      included: schema.warehouses.includeInAvailable,
      baseDate: schema.inventorySnapshots.baseDate,
      qty: schema.inventorySnapshots.qty,
    })
    .from(schema.inventorySnapshots)
    .innerJoin(
      schema.warehouses,
      eq(schema.inventorySnapshots.warehouseId, schema.warehouses.id),
    )
    .where(
      and(
        inArray(schema.inventorySnapshots.itemId, itemIds),
        lte(schema.inventorySnapshots.baseDate, to),
      ),
    );
}

export interface DeriveResult extends OutboundResult {
  days: number;
  monthlyAvg: number;
  /** 기간 내 스냅샷이 존재하는 일자 수 */
  observedDays: number;
  /** 관측 불완전 — 공백이 있거나 스냅샷 일수가 기간보다 부족 */
  incomplete: boolean;
}

/** 여러 품목의 기간 역산을 한 번의 조회로 계산한다 (대조 N+1 방지) */
export async function deriveSalesBatch(
  db: Pick<Db, "select">,
  itemIds: string[],
  from: string,
  to: string,
): Promise<Map<string, DeriveResult>> {
  formatOrderDate(from);
  formatOrderDate(to);
  if (from > to) throw new Error(`from(${from}) must be <= to(${to})`);

  const rows = await loadSnapshotRows(db, itemIds, to);
  const byItem = new Map<string, SnapshotRow[]>();
  for (const r of rows) {
    const list = byItem.get(r.itemId) ?? [];
    list.push(r);
    byItem.set(r.itemId, list);
  }

  const days = daysBetween(from, to);
  const expectedDays = days + 1;
  const out = new Map<string, DeriveResult>();
  for (const itemId of itemIds) {
    const { avail, excl, observedDates } = buildSeries(
      byItem.get(itemId) ?? [],
      from,
      to,
    );
    const r = computeOutbound(avail, excl);
    out.set(itemId, {
      ...r,
      days,
      monthlyAvg: monthlyAvg(r.netOutbound, days),
      observedDays: observedDates.size,
      incomplete: r.gapDays > 0 || observedDates.size < expectedDays,
    });
  }
  return out;
}

/** 단일 품목 역산 (deriveSalesBatch의 편의 래퍼) */
export async function deriveSales(
  db: Pick<Db, "select">,
  itemId: string,
  from: string,
  to: string,
): Promise<DeriveResult> {
  const m = await deriveSalesBatch(db, [itemId], from, to);
  return m.get(itemId)!;
}

export interface ReconcileRow {
  itemId: string;
  sku: string;
  excelQty: number;
  derivedQty: number;
  diff: number;
  diffPct: number;
  /** 가용 제외 창고로 들어와 재고로 돌아오지 않은 반품 관측량 — 차이가
   *  반품에서 비롯됐는지 구분해 보여준다 */
  returnsObserved: number;
  flagged: boolean;
  /** 역산 관측 불완전(스냅샷 공백·부족) — 차이 해석 시 주의 표시용 */
  incomplete: boolean;
}

/**
 * 업로드된 판매 엑셀과 재고 역산값을 대조한다.
 * |diffPct| > threshold(기본 10%)이면 flagged.
 */
export async function reconcileImport(
  db: Pick<Db, "select">,
  importId: string,
  opts: { from: string; to: string; threshold?: number },
): Promise<ReconcileRow[]> {
  const threshold = opts.threshold ?? 0.1;
  const [imp] = await db
    .select({ id: schema.salesImports.id })
    .from(schema.salesImports)
    .where(eq(schema.salesImports.id, importId));
  if (!imp) throw new Error(`sales import not found: ${importId}`);

  const lines = await db
    .select({
      itemId: schema.salesImportLines.itemId,
      sku: schema.items.sku,
      qty: schema.salesImportLines.qty,
    })
    .from(schema.salesImportLines)
    .innerJoin(schema.items, eq(schema.salesImportLines.itemId, schema.items.id))
    .where(eq(schema.salesImportLines.importId, importId));
  if (lines.length === 0) return [];

  // 중복 라인은 품목별로 합산해 대조한다 (업로드는 중복 거부지만 방어적으로)
  const byItem = new Map<string, { sku: string; qty: number }>();
  for (const l of lines) {
    const e = byItem.get(l.itemId) ?? { sku: l.sku, qty: 0 };
    e.qty += l.qty;
    byItem.set(l.itemId, e);
  }

  const derived = await deriveSalesBatch(
    db,
    [...byItem.keys()],
    opts.from,
    opts.to,
  );
  return [...byItem.entries()].map(([itemId, { sku, qty }]) => {
    const d = derived.get(itemId)!;
    const pct = diffPct(qty, d.netOutbound);
    return {
      itemId,
      sku,
      excelQty: qty,
      derivedQty: d.netOutbound,
      diff: d.netOutbound - qty,
      diffPct: pct,
      returnsObserved: d.returnsObserved,
      flagged: Math.abs(pct) > threshold,
      incomplete: d.incomplete,
    };
  });
}
