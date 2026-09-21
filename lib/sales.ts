/**
 * 재고 역산·판매 엑셀 대조 (공고: "일별 재고 증감으로 출고량을 역산해
 * 월평균 판매량을 자동 집계하고, 월 1회 판매현황 엑셀 업로드와 대조해
 * 차이를 표시한다").
 *
 * 역산 모델(데모 수준):
 * - 출고(t) = max(0, 가용창고재고(t-1) - 가용창고재고(t))
 * - 반품입고(t) = max(0, 제외창고재고(t) - 제외창고재고(t-1))
 * - 보정 출고 = max(0, 출고합계 - 반품입고합계)
 *   (반품 창고로 들어와 가용 재고로 돌아오지 않는 물량 = 실판매 아님.
 *    완전한 반품 보정은 MVP 범위 밖 — 관측·표시 수준)
 */
import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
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
}

/** 일별 가용재고·제외창고재고 시계열에서 출고량을 역산한다 */
export function computeOutbound(
  availSeries: DailyQty[],
  excludedSeries: DailyQty[],
): OutboundResult {
  const sorted = [...availSeries].sort((a, b) => a.date.localeCompare(b.date));
  const sortedExcl = [...excludedSeries].sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  let outboundRaw = 0;
  let returnsObserved = 0;
  for (let i = 1; i < sorted.length; i++) {
    outboundRaw += Math.max(0, sorted[i - 1].qty - sorted[i].qty);
  }
  for (let i = 1; i < sortedExcl.length; i++) {
    returnsObserved += Math.max(0, sortedExcl[i].qty - sortedExcl[i - 1].qty);
  }
  return {
    outboundRaw,
    returnsObserved,
    netOutbound: Math.max(0, outboundRaw - returnsObserved),
  };
}

/** 기간 출고량을 월(30일) 평균으로 환산 */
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
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const rows = lines.filter(
    (l, i) => !(i === 0 && /^sku\s*,/i.test(l)), // 헤더 행 생략 허용
  );
  if (rows.length === 0) throw new Error("sales csv is empty");
  return rows.map((l, i) => {
    const [sku, qtyRaw] = l.split(",").map((s) => s.trim());
    const qty = Number(qtyRaw);
    if (!sku || qtyRaw === undefined || !Number.isInteger(qty) || qty < 0) {
      throw new Error(`invalid sales row at line ${i + 1}: ${l}`);
    }
    return { sku, qty };
  });
}

const PERIOD_RE = /^\d{4}-\d{2}$/;

/** 판매현황 업로드 저장. 모르는 sku가 있으면 전체를 거부한다 */
export async function importSalesExcel(
  db: Pick<Db, "insert" | "select" | "delete">,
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

  const skus = [...new Set(input.lines.map((l) => l.sku))];
  const found = await db
    .select({ id: schema.items.id, sku: schema.items.sku })
    .from(schema.items)
    .where(inArray(schema.items.sku, skus));
  const bySku = new Map(found.map((r) => [r.sku, r.id]));
  const missing = skus.filter((s) => !bySku.has(s));
  if (missing.length > 0) {
    throw new Error(`unknown sku(s): ${missing.join(", ")}`);
  }

  const [imp] = await db
    .insert(schema.salesImports)
    .values({
      fileName: input.fileName,
      periodMonth: input.periodMonth,
      uploadedBy: input.uploadedBy ?? null,
    })
    .returning();
  try {
    await db.insert(schema.salesImportLines).values(
      input.lines.map((l) => ({
        importId: imp.id,
        itemId: bySku.get(l.sku)!,
        qty: l.qty,
      })),
    );
  } catch (e) {
    await db
      .delete(schema.salesImports)
      .where(eq(schema.salesImports.id, imp.id));
    throw e;
  }
  return { id: imp.id, lineCount: input.lines.length };
}

/**
 * 품목의 기간 역산 결과. 가용 창고와 제외 창고의 일별 합계 시계열을
 * 만들어 computeOutbound에 넘긴다.
 */
export async function deriveSales(
  db: Pick<Db, "select">,
  itemId: string,
  from: string,
  to: string,
): Promise<OutboundResult & { days: number; monthlyAvg: number }> {
  formatOrderDate(from);
  formatOrderDate(to);
  const rows = await db
    .select({
      baseDate: schema.inventorySnapshots.baseDate,
      included: schema.warehouses.includeInAvailable,
      qty: sql<number>`sum(${schema.inventorySnapshots.qty})::bigint`,
    })
    .from(schema.inventorySnapshots)
    .innerJoin(
      schema.warehouses,
      eq(schema.inventorySnapshots.warehouseId, schema.warehouses.id),
    )
    .where(
      and(
        eq(schema.inventorySnapshots.itemId, itemId),
        gte(schema.inventorySnapshots.baseDate, from),
        lte(schema.inventorySnapshots.baseDate, to),
      ),
    )
    .groupBy(schema.inventorySnapshots.baseDate, schema.warehouses.includeInAvailable);

  const avail = new Map<string, number>();
  const excl = new Map<string, number>();
  for (const r of rows) {
    const m = r.included ? avail : excl;
    m.set(r.baseDate, (m.get(r.baseDate) ?? 0) + Number(r.qty));
  }
  const toSeries = (m: Map<string, number>): DailyQty[] =>
    [...m.entries()].map(([date, qty]) => ({ date, qty }));

  const result = computeOutbound(toSeries(avail), toSeries(excl));
  const days =
    (Date.parse(to) - Date.parse(from)) / 86_400_000; // 구간 길이(일)
  return { ...result, days, monthlyAvg: monthlyAvg(result.netOutbound, days) };
}

export interface ReconcileRow {
  itemId: string;
  sku: string;
  excelQty: number;
  derivedQty: number;
  diff: number;
  diffPct: number;
  flagged: boolean;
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
  const lines = await db
    .select({
      itemId: schema.salesImportLines.itemId,
      sku: schema.items.sku,
      qty: schema.salesImportLines.qty,
    })
    .from(schema.salesImportLines)
    .innerJoin(schema.items, eq(schema.salesImportLines.itemId, schema.items.id))
    .where(eq(schema.salesImportLines.importId, importId));

  const out: ReconcileRow[] = [];
  for (const l of lines) {
    const derived = await deriveSales(db, l.itemId, opts.from, opts.to);
    const diff = derived.netOutbound - l.qty;
    const pct = diffPct(l.qty, derived.netOutbound);
    out.push({
      itemId: l.itemId,
      sku: l.sku,
      excelQty: l.qty,
      derivedQty: derived.netOutbound,
      diff,
      diffPct: pct,
      flagged: Math.abs(pct) > threshold,
    });
  }
  return out;
}
