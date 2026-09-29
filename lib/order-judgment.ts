/**
 * 발주 판정·가산분·프로모션 협의 (공고 핵심 규칙):
 *   가용재고 + 기발주량 − (월평균 판매량 × 품목별 가산지수) < 0 → 발주 대상
 *   발주량은 최소발주수량 기준이다 — 부족분을 임의로 보충하지 않고,
 *   추가 물량은 담당자가 가산분으로 입력한다 (기존 엑셀 수식 이관 원칙:
 *   공고에 없는 자동 보충 규칙을 새로 만들지 않는다).
 *   최소발주수량·발주단위 검증은 가산 후에도 유지한다.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import { recordAudit, recordOrphanAudit } from "./audit";
import type { OrderStatus } from "./order-state";

// 판정 입력은 소수 6자리까지 유효한 것으로 보고 정수 스케일 연산한다 —
// float 곱셈·뺄셈 잔차(0.1×3 = 0.30000000000000004)가 음수 판정을 흔들지 못한다.
const SCALE = 1e6;
const scaled = (v: number) => Math.round(v * SCALE);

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
  if (
    Number.isInteger(i.minOrderQty) &&
    i.minOrderQty >= 1 &&
    i.minOrderQty % orderUnit !== 0
  ) {
    errors.push(
      `minOrderQty(${i.minOrderQty}) is not a multiple of orderUnit(${orderUnit})`,
    );
  }

  const balanceScaled =
    scaled(i.availableQty) +
    scaled(i.openOrderQty) -
    scaled(i.monthlyAvgSales * i.coefficient);
  const balance = balanceScaled / SCALE;
  const isTarget = balanceScaled < 0;
  const adjustmentQty = i.adjustmentQty ?? 0;

  // 비대상 품목이라도 가산분이 입력되면(수동 추가 발주 또는 오입력) 검증 진행
  const hasOrder = isTarget || adjustmentQty !== 0;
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
    baseQty: errors.length ? 0 : baseQty,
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
  if (!Number.isInteger(rule.orderUnit) || rule.orderUnit < 1) {
    errors.push(`orderUnit must be a positive integer: ${rule.orderUnit}`);
  }
  const finalQty = baseQty + (Number.isInteger(adjustmentQty) ? adjustmentQty : 0);
  if (finalQty < rule.minOrderQty) {
    errors.push(`finalQty(${finalQty}) < minOrderQty(${rule.minOrderQty})`);
  }
  if (Number.isInteger(rule.orderUnit) && rule.orderUnit >= 1 && finalQty % rule.orderUnit !== 0) {
    errors.push(
      `finalQty(${finalQty}) is not a multiple of orderUnit(${rule.orderUnit})`,
    );
  }
  return { finalQty: errors.length ? 0 : finalQty, errors };
}

/**
 * 기발주량(미입고 발주)에 해당하는 발주 상태.
 * CONFIRMED(전표 등록 예정)부터 종결(CLOSED·CANCELED) 전까지는 ERP 전표가
 * 존재하거나 생성 진행 중이므로 기발주로 본다. PI_RECEIVED는 PI 접수이지
 * 입고 완료가 아니다. APPROVAL_REJECTED·SEAL_REJECTED·ADVANCE_REJECTED도
 * 전표가 살아있고 CANCELED 전이라 물량이 실제로 소멸한 게 아니다 —
 * 빼면 재판정이 같은 물량을 중복 발주한다.
 * DRAFT·PENDING_CONFIRM은 아직 ERP에 전표가 없으므로 제외.
 */
/** judge()의 기술적 오류 문구를 사용자용 한국어로 변환 */
export function localizeQtyErrors(errors: string[]): string[] {
  return errors.map((e) => {
    let m = /not a multiple of orderUnit\((\d+)\)/.exec(e);
    if (m) return `최종 수량은 발주단위 ${m[1]}의 배수로 입력하세요`;
    m = /finalQty\((-?\d+)\) < minOrderQty\((\d+)\)/.exec(e);
    if (m) return `최종 수량 ${m[1]}이 최소발주수량 ${m[2]} 미만입니다`;
    if (/must be an integer/.test(e)) return "가산 수량은 정수로 입력하세요";
    return e;
  });
}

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

/**
 * 프로모션 반영 협의 요청 (영업 ↔ 발주담당. 메일 협의 대체).
 * 요청 행과 감사 로그를 같은 트랜잭션에 넣는다 — 로그 누락 방지.
 * tx를 넘기면 savepoint로 중첩된다.
 */
export async function requestPromotion(
  db: Db,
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
  return db.transaction(async (tx) => {
    const [row] = await tx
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
      await recordAudit(tx, { ...auditEntry, orderId: row.orderId });
    } else {
      await recordOrphanAudit(tx, auditEntry);
    }
    return row;
  });
}

/**
 * 협의 목록 조회 — 발주 건·품목·상태로 필터한다 (모두 선택). 최신순.
 * 무필터 호출은 전체 테이블을 훑지 않도록 기본 500건 상한이고,
 * 결과가 잘렸으면 truncated로 신호한다 — 대기 건 목록이 조용히
 * 누락되는 일이 없게 한다.
 */
export async function listPromotions(
  db: Pick<Db, "select">,
  filter: {
    orderId?: string;
    itemId?: string;
    status?: (typeof schema.promotionRequests.$inferSelect)["status"];
    limit?: number;
  } = {},
) {
  const conds = [];
  if (filter.orderId) {
    conds.push(eq(schema.promotionRequests.orderId, filter.orderId));
  }
  if (filter.itemId) {
    conds.push(eq(schema.promotionRequests.itemId, filter.itemId));
  }
  if (filter.status) {
    conds.push(eq(schema.promotionRequests.status, filter.status));
  }
  const limit = filter.limit ?? 500;
  const rows = await db
    .select()
    .from(schema.promotionRequests)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(schema.promotionRequests.createdAt))
    .limit(limit + 1);
  return { items: rows.slice(0, limit), truncated: rows.length > limit };
}

/**
 * 협의 응답 — 요청 상태인 건만, 그리고 요청자가 아닌 사람만 응답 가능.
 * 상태 조건을 UPDATE에 포함해 동시 응답 경쟁에서 나중 응답이 덮어쓰지 않게 한다.
 * 응답 변경과 감사 로그는 같은 트랜잭션.
 */
export async function respondPromotion(
  db: Db,
  id: string,
  input: { respondedBy: string; accept: boolean; note?: string },
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.promotionRequests)
      .where(eq(schema.promotionRequests.id, id));
    if (!row) throw new Error(`promotion request not found: ${id}`);
    if (row.status !== "requested") {
      throw new Error(`promotion request already ${row.status}: ${id}`);
    }
    if (row.requestedBy === input.respondedBy) {
      throw new Error("requester cannot respond to own promotion request");
    }
    const [updated] = await tx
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
      // SELECT 이후 다른 응답이 먼저 확정한 동시 경쟁
      throw new Error(
        `promotion request was already responded by another process: ${id}`,
      );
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
      await recordAudit(tx, { ...auditEntry, orderId: row.orderId });
    } else {
      await recordOrphanAudit(tx, auditEntry);
    }
    return updated;
  });
}
