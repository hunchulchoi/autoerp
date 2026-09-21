/**
 * 발주 확인 + 이카운트 전표 등록 (공고: 확인 잠금·원자 채번·멱등 등록).
 *
 * - 확인(CONFIRMED) 전에는 전표 등록 불가 — 발주번호는 확인 트랜잭션 안에서
 *   order_number_sequences upsert로 원자 채번한다 (같은 공장·날짜 중복 없음).
 * - 전표 등록은 purchase_orders.idempotency_key를 그대로 넘긴다 — 타임아웃 등
 *   결과 불명 후 재시도해도 Mock ERP가 기존 slipNo를 반환해 이중 전표가 없다.
 * - slipNo가 이미 있는 건은 재등록하지 않는다 (전표는 수정·삭제 불가).
 * - 실패 시 failedStep=ERP_REGISTER·lastError를 남기고 그 단계부터 재실행.
 *   등록 후 재조회 대조(ERP_VERIFY)는 다음 이슈의 범위다.
 */
import { randomUUID } from "crypto";
import { and, eq, isNull } from "drizzle-orm";
import { schema, type Db } from "../db";
import { recordAudit } from "./audit";
import type { EcountAdapter } from "./ecount";
import { formatOrderNumber, nextOrderSeq } from "./order-number";
import { InvalidTransitionError, type OrderStatus } from "./order-state";

/** Mock 이카운트 전표 라인 한도 */
export const MAX_SLIP_LINES = 300;

type DbLike = Pick<Db, "select" | "update" | "insert" | "transaction">;

export interface SlipLineInput {
  sku: string;
  name: string;
  finalQty: number;
  unitCost: number;
  lineAmount: number;
}

export interface SlipOrderInput {
  orderNo: string | null;
  orderDate: string;
  deliveryDate: string | null;
  currency: string | null;
  totalAmount: number | null;
  idempotencyKey: string;
  warehouseCode?: string | null;
}

/** 전표 등록 요청 DTO — 요청값은 이후 재조회 대조(이슈 #9)의 기준이 된다 */
export function buildSlipDto(
  order: SlipOrderInput,
  factory: { code: string },
  lines: SlipLineInput[],
) {
  if (!order.orderNo) {
    throw new Error("발주번호가 없는 건은 전표를 만들 수 없다 — 먼저 확인(CONFIRMED)");
  }
  if (lines.length === 0) throw new Error("발주 라인이 없는 건은 등록할 수 없다");
  if (lines.length > MAX_SLIP_LINES) {
    throw new Error(
      `전표 라인 한도 ${MAX_SLIP_LINES}건 초과: ${lines.length}건 — 분할 필요`,
    );
  }
  return {
    orderNo: order.orderNo,
    factoryCode: factory.code,
    orderDate: order.orderDate,
    deliveryDate: order.deliveryDate,
    currency: order.currency,
    totalAmount: order.totalAmount,
    warehouseCode: order.warehouseCode ?? null,
    idempotencyKey: order.idempotencyKey,
    lines: lines.map((l) => ({
      sku: l.sku,
      name: l.name,
      qty: l.finalQty,
      unitCost: l.unitCost,
      amount: l.lineAmount,
    })),
  };
}

/**
 * 담당자 확인 — PENDING_CONFIRM → CONFIRMED + 발주번호 원자 채번.
 * 조건부 UPDATE(status·order_no IS NULL)로 동시 확인 경쟁은 하나만 성공한다.
 */
export async function confirmOrder(
  db: DbLike,
  orderId: string,
  actorId: string,
): Promise<{ orderNo: string }> {
  const [order] = await db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.id, orderId))
    .limit(1);
  if (!order) throw new Error(`order not found: ${orderId}`);
  if (order.status !== "PENDING_CONFIRM") {
    throw new InvalidTransitionError(order.status as OrderStatus, "CONFIRMED");
  }
  const [factory] = await db
    .select()
    .from(schema.factories)
    .where(eq(schema.factories.id, order.factoryId))
    .limit(1);
  if (!factory) throw new Error(`factory not found: ${order.factoryId}`);

  return db.transaction(async (tx) => {
    const seq = await nextOrderSeq(tx, order.factoryId, order.orderDate);
    const orderNo = formatOrderNumber(factory.code, order.orderDate, seq);
    const updated = await tx
      .update(schema.purchaseOrders)
      .set({
        status: "CONFIRMED",
        orderNo,
        confirmedBy: actorId,
        confirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.purchaseOrders.id, orderId),
          eq(schema.purchaseOrders.status, "PENDING_CONFIRM"),
          isNull(schema.purchaseOrders.orderNo),
        ),
      )
      .returning({ id: schema.purchaseOrders.id });
    if (updated.length === 0) {
      // 경쟁 요청이 먼저 확인했거나 상태가 바뀌었다
      throw new InvalidTransitionError(order.status as OrderStatus, "CONFIRMED");
    }
    await recordAudit(tx, {
      orderId,
      actorId,
      action: "order.confirmed",
      detail: { orderNo },
    });
    return { orderNo };
  });
}

/**
 * 이카운트 발주 전표 등록.
 * CONFIRMED → ERP_REGISTERING, POST /purchase-orders → slipNo 저장.
 * ERP_REGISTERING+failedStep=ERP_REGISTER 상태는 같은 멱등키로 안전 재실행.
 */
export async function registerSlip(
  adapter: Pick<EcountAdapter, "post">,
  db: DbLike,
  orderId: string,
  actorId?: string,
): Promise<{ slipNo: string }> {
  const [order] = await db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.id, orderId))
    .limit(1);
  if (!order) throw new Error(`order not found: ${orderId}`);
  // 전표는 수정·삭제 불가 — 이미 등록된 건은 기존 번호만 돌려준다
  if (order.slipNo) return { slipNo: order.slipNo };

  const isRetry =
    order.status === "ERP_REGISTERING" && order.failedStep === "ERP_REGISTER";
  if (order.status !== "CONFIRMED" && !isRetry) {
    throw new Error(
      `전표 등록은 CONFIRMED 상태에서만 가능: ${order.status} (확인 잠금)`,
    );
  }

  const [factory] = await db
    .select()
    .from(schema.factories)
    .where(eq(schema.factories.id, order.factoryId))
    .limit(1);
  if (!factory) throw new Error(`factory not found: ${order.factoryId}`);
  const warehouse = order.warehouseId
    ? await db
        .select()
        .from(schema.warehouses)
        .where(eq(schema.warehouses.id, order.warehouseId))
        .limit(1)
        .then((r) => r[0])
    : null;
  const lines = await db
    .select({
      sku: schema.items.sku,
      name: schema.items.name,
      finalQty: schema.orderLines.finalQty,
      unitCost: schema.orderLines.unitCost,
      lineAmount: schema.orderLines.lineAmount,
    })
    .from(schema.orderLines)
    .innerJoin(schema.items, eq(schema.orderLines.itemId, schema.items.id))
    .where(eq(schema.orderLines.orderId, orderId));
  const dto = buildSlipDto(
    { ...order, warehouseCode: warehouse?.code },
    factory,
    lines,
  );

  if (order.status === "CONFIRMED") {
    const entered = await db
      .update(schema.purchaseOrders)
      .set({ status: "ERP_REGISTERING", updatedAt: new Date() })
      .where(
        and(
          eq(schema.purchaseOrders.id, orderId),
          eq(schema.purchaseOrders.status, "CONFIRMED"),
          isNull(schema.purchaseOrders.slipNo),
        ),
      )
      .returning({ id: schema.purchaseOrders.id });
    if (entered.length === 0) {
      throw new Error(`전표 등록 진입 실패 — 상태가 바뀌었거나 전표가 이미 존재`);
    }
  }

  try {
    const res = await adapter.post("/purchase-orders", dto, {
      operation: "erp.registerSlip",
      correlationId: `po-register-${orderId}-${randomUUID()}`,
      // 건별 고정 멱등키 — 재시도·중복 요청은 ERP에서 같은 slipNo로 수렴
      idempotencyKey: order.idempotencyKey,
      orderId,
      extractExternalId: (r) =>
        (r.Data as { SLIP_NO?: string } | undefined)?.SLIP_NO,
    });
    const slipNo = (res.Data as { SLIP_NO?: string } | undefined)?.SLIP_NO;
    if (!slipNo) throw new Error("등록 응답에 slipNo가 없다");
    await db.transaction(async (tx) => {
      await tx
        .update(schema.purchaseOrders)
        .set({
          slipNo,
          failedStep: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.purchaseOrders.id, orderId));
      await recordAudit(tx, {
        orderId,
        actorId,
        action: "erp.registered",
        detail: { slipNo },
      });
    });
    return { slipNo };
  } catch (e) {
    // 실패 단계 보존 — ERP_REGISTER부터 재실행 가능하게
    const message = e instanceof Error ? e.message : String(e);
    await db
      .update(schema.purchaseOrders)
      .set({ failedStep: "ERP_REGISTER", lastError: message, updatedAt: new Date() })
      .where(eq(schema.purchaseOrders.id, orderId));
    await recordAudit(db, {
      orderId,
      actorId,
      action: "erp.failed",
      detail: { step: "ERP_REGISTER", error: message },
    });
    throw e;
  }
}
