/**
 * 발주 판정·가산분·프로모션 협의 (공고 핵심 규칙):
 *   가용재고 + 기발주량 − (월평균 판매량 × 품목별 가산지수) < 0 → 발주 대상
 *   발주량은 최소발주수량 기준 (부족분은 발주단위로 올림)
 *   담당자 수량 조정은 기준 수량 덮어쓰기가 아니라 가산분 별도 입력,
 *   최소발주수량·발주단위 검증은 가산 후에도 유지한다.
 */
import { and, eq, inArray } from "drizzle-orm";
import { schema, type Db } from "../db";
import type { OrderStatus } from "./order-state";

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
  /** 판정 기준 수량 (읽기 전용 — 가산분과 분리 보관) */
  baseQty: number;
  finalQty: number;
  lineAmount: number;
}

export function judge(i: JudgmentInput): JudgmentResult {
  const balance = i.availableQty + i.openOrderQty - i.monthlyAvgSales * i.coefficient;
  const isTarget = balance < 0;
  if (!isTarget) {
    return { balance, isTarget, baseQty: 0, finalQty: 0, lineAmount: 0 };
  }
  const shortage = Math.ceil(-balance);
  const baseQty = Math.max(
    i.minOrderQty,
    Math.ceil(shortage / i.orderUnit) * i.orderUnit,
  );
  const { finalQty } = applyAdjustment(baseQty, i.adjustmentQty ?? 0, i);
  return {
    balance,
    isTarget,
    baseQty,
    finalQty,
    lineAmount: finalQty * i.unitCost,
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
  const finalQty = baseQty + adjustmentQty;
  if (finalQty < rule.minOrderQty) {
    errors.push(
      `finalQty(${finalQty}) < minOrderQty(${rule.minOrderQty})`,
    );
  }
  if (finalQty % rule.orderUnit !== 0) {
    errors.push(`finalQty(${finalQty}) is not a multiple of orderUnit(${rule.orderUnit})`);
  }
  return { finalQty, errors };
}

/**
 * 기발주량(미입고 발주)에 해당하는 발주 상태.
 * PI 수령(PI_RECEIVED) 이후는 입고 완료로 보고 기발주에서 제외.
 * ERP_VERIFICATION_FAILED는 전표는 생성된 상태 → 기발주에 포함.
 */
export const OPEN_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  "CONFIRMED",
  "ERP_REGISTERING",
  "ERP_VERIFIED",
  "ERP_VERIFICATION_FAILED",
  "PDF_READY",
  "APPROVAL_DRAFTED",
  "APPROVAL_IN_PROGRESS",
  "APPROVAL_REJECTED", // 결재 반려 — 전표는 존재하므로 입고 전까지 기발주 유지
  "MAIL_PENDING",
  "MAIL_SENT",
  "PI_WAITING",
] as OrderStatus[]);

/** 품목의 기발주량 = 미입고 상태 발주의 finalQty 합계 */
export async function getOpenOrderQty(
  db: Pick<Db, "select">,
  itemId: string,
): Promise<number> {
  const rows = await db
    .select({ qty: schema.orderLines.finalQty })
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
  return rows.reduce((s, r) => s + r.qty, 0);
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
  return row;
}

/** 협의 응답 — 요청 상태인 건만 수락/반려할 수 있다 */
export async function respondPromotion(
  db: Pick<Db, "select" | "update">,
  id: string,
  input: { respondedBy: string; accept: boolean; note?: string },
) {
  const [row] = await db
    .select()
    .from(schema.promotionRequests)
    .where(eq(schema.promotionRequests.id, id));
  if (!row) throw new Error(`promotion request not found: ${id}`);
  if (row.status !== "requested") {
    throw new Error(`promotion request already ${row.status}: ${id}`);
  }
  const [updated] = await db
    .update(schema.promotionRequests)
    .set({
      status: input.accept ? "accepted" : "rejected",
      respondedBy: input.respondedBy,
      responseNote: input.note ?? null,
      respondedAt: new Date(),
    })
    .where(eq(schema.promotionRequests.id, id))
    .returning();
  return updated;
}
