/**
 * 발주 판정·가산분·프로모션 협의 (공고 핵심 규칙):
 *   가용재고 + 기발주량 − (월평균 판매량 × 품목별 가산지수) < 0 → 발주 대상
 *   발주량은 최소발주수량 기준이다 — 부족분을 임의로 보충하지 않고,
 *   추가 물량은 담당자가 가산분으로 입력한다 (기존 엑셀 수식 이관 원칙:
 *   공고에 없는 자동 보충 규칙을 새로 만들지 않는다).
 *   최소발주수량·발주단위 검증은 가산 후에도 유지한다.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import { recordAudit, recordOrphanAudit } from "./audit";
import type { OrderStatus } from "./order-state";

const EPS = 1e-9; // float 잔차가 극소 음수 balance를 만들어 오판정하는 것 방지

export interface JudgmentInput {
  availableQty: number;
  openOrderQty: number;
  monthlyAvgSales: number;
  coefficient: number;
  minOrderQty: number;
  orderUnit: number;
  unitCost: number;
  adjustmentQty?: number;
}

export interface JudgmentResult {
  /** 가용 + 기발주 − 월평균 × 가산지수. 음수면 부족 */
  balance: number;
  isTarget: boolean;
  /** 판정 기준 수량 = 최소발주수량 (읽기 전용 — 가산분과 분리 보관) */
  baseQty: number;
  finalQty: number;
  lineAmount: number;
  /** 최종 수량이 MOQ·발주단위를 위반하면 채워진다 (호출부는 저장 거부) */
  errors: string[];
}

export function judge(i: JudgmentInput): JudgmentResult {
  const errors: string[] = [];
  if (!Number.isInteger(i.orderUnit) || i.orderUnit < 1) {
    errors.push(`orderUnit must be a positive integer: ${i.orderUnit}`);
  }
  if (!Number.isInteger(i.minOrderQty) || i.minOrderQty < 1) {
    errors.push(`minOrderQty must be a positive integer: ${i.minOrderQty}`);
  }
  const orderUnit = Math.max(1, Math.floor(i.orderUnit || 1));

  const balance =
    i.availableQty + i.openOrderQty - i.monthlyAvgSales * i.coefficient;
  const isTarget = balance < -EPS;
  const adjustmentQty = i.adjustmentQty ?? 0;

  // 비대상 품목이라도 양수 가산분이 있으면 수동 추가 발주(프로모션 등)로 간주
  const hasOrder = isTarget || adjustmentQty > 0;
  const baseQty = isTarget ? Math.max(1, i.minOrderQty) : 0;
  let finalQty = 0;
  if (hasOrder) {
    const adj = applyAdjustment(baseQty, adjustmentQty, {
      minOrderQty: Math.max(1, i.minOrderQty),
      orderUnit,
    });
    errors.push(...adj.errors);
    finalQty = adj.finalQty;
  }

  return {
    balance,
    isTarget,
    baseQty,
    finalQty: errors.length ? 0 : finalQty,
    lineAmount: errors.length ? 0 : finalQty * i.unitCost,
    errors,
  };
}

/**
 * 가산분 적용. 기준 수량(baseQty)은 건드리지 않고 별도 합산한다.
 * 가산 후 수량이 최소발주수량·발주단위를 위반하면 errors에 담아 반환
 * (호출부가 저장을 거부하고 화면에 즉시 표시).
 */
export function applyAdjustment(
  baseQty: number,
  adjustmentQty: number,
  rule: { minOrderQty: number; orderUnit: number },
): { finalQty: number; errors: string[] } {
  const errors: string[] = [];
  if (!Number.isInteger(adjustmentQty)) {
    errors.push(`adjustmentQty must be an integer: ${adjustmentQty}`);
  }
  const finalQty = baseQty + (Number.isInteger(adjustmentQty) ? adjustmentQty : 0);
  if (finalQty < rule.minOrderQty) {
    errors.push(`finalQty(${finalQty}) < minOrderQty(${rule.minOrderQty})`);
  }
  if (rule.orderUnit >= 1 && finalQty % rule.orderUnit !== 0) {
    errors.push(
      `finalQty(${finalQty}) is not a multiple of orderUnit(${rule.orderUnit})`,
    );
  }
  return { finalQty, errors };
}

/**
 * 기발주량(미입고 발주)에 해당하는 발주 상태.
 * ERP 전표 검증 이후부터 종결(CLOSED·CANCELED) 전까지는 물량이 진행 중이거나
 * 재기안 가능하므로 기발주로 본다. PI_RECEIVED는 PI 접수이지 입고 완료가 아니며,
 * 결재 반려(APPROVAL_REJECTED)도 재기안 가능 상태라 포함한다
 * (빼면 재판정이 같은 물량을 중복 발주한다).
 * DRAFT·PENDING_CONFIRM은 아직 ERP에 전표가 없으므로 제외.
 */
export const OPEN_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  "CONFIRMED",
  "ERP_REGISTERING",
  "ERP_VERIFIED",
  "ERP_VERIFICATION_FAILED",
  "PDF_READY",
  "APPROVAL_DRAFTED",
  "APPROVAL_IN_PROGRESS",
  "APPROVAL_REJECTED",
  "MAIL_PENDING",
  "MAIL_SENT",
  "PI_WAITING",
  "PI_RECEIVED",
  "SEAL_DRAFTED",
  "SEAL_IN_PROGRESS",
  "SEAL_REJECTED",
  "ADVANCE_SCHEDULED",
  "ADVANCE_DRAFTED",
  "ADVANCE_IN_PROGRESS",
  "ADVANCE_REJECTED",
] as OrderStatus[]);

/** 품목의 기발주량 = 미입고 상태 발주의 finalQty 합계 (DB 집계) */
export async function getOpenOrderQty(
  db: Pick<Db, "select">,
  itemId: string,
): Promise<number> {
  const rows = await db
    .select({
      total: sql<number>`coalesce(sum(${schema.orderLines.finalQty}), 0)::bigint`,
    })
    .from(schema.orderLines)
    .innerJoin(
      schema.purchaseOrders,
      eq(schema.orderLines.orderId, schema.purchaseOrders.id),
    )
    .where(
      and(
        eq(schema.orderLines.itemId, itemId),
        inArray(schema.purchaseOrders.status, [...OPEN_ORDER_STATUSES]),
      ),
    );
  return Number(rows[0]?.total ?? 0);
}

/** 프로모션 반영 협의 요청 (영업 ↔ 발주담당. 메일 협의 대체) */
export async function requestPromotion(
  db: Pick<Db, "insert">,
  input: {
    orderId?: string;
    orderLineId?: string;
    itemId: string;
    requestedBy: string;
    qty: number;
    message?: string;
  },
) {
  if (!Number.isInteger(input.qty) || input.qty <= 0) {
    throw new Error(`promotion qty must be a positive integer: ${input.qty}`);
  }
  const [row] = await db
    .insert(schema.promotionRequests)
    .values({
      orderId: input.orderId ?? null,
      orderLineId: input.orderLineId ?? null,
      itemId: input.itemId,
      requestedBy: input.requestedBy,
      qty: input.qty,
      message: input.message ?? "",
      status: "requested",
    })
    .returning();
  const auditEntry = {
    actorId: input.requestedBy,
    action: "promotion.requested" as const,
    detail: { promotionId: row.id, itemId: input.itemId, qty: input.qty },
  };
  if (row.orderId) {
    await recordAudit(db, { ...auditEntry, orderId: row.orderId });
  } else {
    await recordOrphanAudit(db, auditEntry);
  }
  return row;
}

/**
 * 협의 응답 — 요청 상태인 건만, 그리고 요청자가 아닌 사람만 응답 가능.
 * 상태 조건을 UPDATE에 포함해 동시 응답 경쟁에서 나중 응답이 덮어쓰지 않게 한다.
 */
export async function respondPromotion(
  db: Pick<Db, "select" | "update" | "insert">,
  id: string,
  input: { respondedBy: string; accept: boolean; note?: string },
) {
  const [row] = await db
    .select()
    .from(schema.promotionRequests)
    .where(eq(schema.promotionRequests.id, id));
  if (!row) throw new Error(`promotion request not found: ${id}`);
  if (row.requestedBy === input.respondedBy) {
    throw new Error("requester cannot respond to own promotion request");
  }
  const [updated] = await db
    .update(schema.promotionRequests)
    .set({
      status: input.accept ? "accepted" : "rejected",
      respondedBy: input.respondedBy,
      responseNote: input.note ?? null,
      respondedAt: new Date(),
    })
    .where(
      and(
        eq(schema.promotionRequests.id, id),
        eq(schema.promotionRequests.status, "requested"),
      ),
    )
    .returning();
  if (!updated) {
    throw new Error(`promotion request already ${row.status}: ${id}`);
  }
  const auditEntry = {
    actorId: input.respondedBy,
    action: "promotion.responded" as const,
    detail: {
      promotionId: id,
      result: updated.status,
      note: input.note ?? null,
    },
  };
  if (row.orderId) {
    await recordAudit(db, { ...auditEntry, orderId: row.orderId });
  } else {
    await recordOrphanAudit(db, auditEntry);
  }
  return updated;
}
