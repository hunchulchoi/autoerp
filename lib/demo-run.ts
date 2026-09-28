/**
 * 데모 파이프라인 실행체 — 발주 한 건이 PENDING_CONFIRM → CLOSED까지
 * 전 파이프라인을 통과한다. 웹 데모 페이지(app/api/demo/*)와
 * scripts/demo.ts 콘솔 시연이 이 함수를 공유한다.
 *
 * 실제 실행 엔진은 lib/demo-sim.ts — 이 파일의 runDemoPipeline은
 * autoApprove=true로 모든 결재 단계를 자동 승인하는 래퍼다.
 * 외부 시스템(Ecount·Hiworks)은 fetch 수준 Mock — 실행마다 새 발주 건이
 * 쌓인다(시연용, 멱등 아님).
 */
import { desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import type { FileStorage } from "./order-pdf";
import { startDemoOrder, type DemoStep } from "./demo-sim";

export type { DemoStep } from "./demo-sim";

type DbLike = Pick<Db, "select" | "update" | "insert" | "transaction">;

export interface DemoRunResult {
  orderId: string;
  orderNo: string;
  status: string;
  slipNo: string | null;
  advanceAmount: number | null;
  advanceRequestDate: string | null;
  steps: DemoStep[];
  /** order_files.kind 목록 (order_pdf, pi, …) */
  files: string[];
  /** 생성된 파일의 다운로드 가능한 s3Key 목록 */
  fileKeys: { kind: string; s3Key: string; fileName: string }[];
  auditActions: string[];
}

export async function runDemoPipeline(
  db: Db,
  storage: FileStorage,
): Promise<DemoRunResult> {
  const r = await startDemoOrder(db, storage, { autoApprove: true });

  const done = await db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.id, r.orderId))
    .then((rows) => rows[0]);
  const audits = await db
    .select({ action: schema.auditLogs.action })
    .from(schema.auditLogs)
    .where(eq(schema.auditLogs.orderId, r.orderId));
  const fileRows = await db
    .select({
      kind: schema.orderFiles.kind,
      s3Key: schema.orderFiles.s3Key,
      fileName: schema.orderFiles.fileName,
    })
    .from(schema.orderFiles)
    .where(eq(schema.orderFiles.orderId, r.orderId));

  return {
    orderId: r.orderId,
    orderNo: done.orderNo!,
    status: done.status,
    slipNo: done.slipNo,
    advanceAmount: done.advanceAmount,
    advanceRequestDate: done.advanceRequestDate,
    steps: r.steps,
    files: fileRows.map((f) => f.kind),
    fileKeys: fileRows,
    auditActions: [...new Set(audits.map((a) => a.action))],
  };
}

export interface DemoOrderSummary {
  id: string;
  orderNo: string | null;
  status: string;
  slipNo: string | null;
  totalAmount: number | null;
  advanceAmount: number | null;
  createdAt: Date;
  fileKinds: string[];
  auditCount: number;
}

/** 데모 페이지의 최근 실행 이력 — 데모 공장(DEMOF/DEMOC) 건만 최신순 limit건 요약 */
export async function listDemoOrders(
  db: DbLike,
  limit = 10,
): Promise<DemoOrderSummary[]> {
  const rows = await db
    .select({ order: schema.purchaseOrders })
    .from(schema.purchaseOrders)
    .innerJoin(
      schema.factories,
      eq(schema.purchaseOrders.factoryId, schema.factories.id),
    )
    .where(inArray(schema.factories.code, ["DEMOF", "DEMOC"]))
    .orderBy(desc(schema.purchaseOrders.createdAt))
    .limit(limit);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.order.id);
  const files = await db
    .select({
      orderId: schema.orderFiles.orderId,
      kind: schema.orderFiles.kind,
    })
    .from(schema.orderFiles)
    .where(inArray(schema.orderFiles.orderId, ids));
  const audits = await db
    .select({
      orderId: schema.auditLogs.orderId,
      n: sql<number>`count(*)::int`,
    })
    .from(schema.auditLogs)
    .where(inArray(schema.auditLogs.orderId, ids))
    .groupBy(schema.auditLogs.orderId);
  const filesBy = new Map<string, string[]>();
  for (const f of files) {
    const arr = filesBy.get(f.orderId) ?? [];
    arr.push(f.kind);
    filesBy.set(f.orderId, arr);
  }
  const auditsBy = new Map(audits.map((a) => [a.orderId, a.n]));
  return rows.map(({ order: r }) => ({
    id: r.id,
    orderNo: r.orderNo,
    status: r.status,
    slipNo: r.slipNo,
    totalAmount: r.totalAmount,
    advanceAmount: r.advanceAmount,
    createdAt: r.createdAt,
    fileKinds: filesBy.get(r.id) ?? [],
    auditCount: auditsBy.get(r.id) ?? 0,
  }));
}
