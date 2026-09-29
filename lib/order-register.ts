/**
 * 발주 확인 + 이카운트 전표 등록 (공고: 확인 잠금·원자 채번·멱등 등록).
 *
 * - 확인(CONFIRMED) 전에는 전표 등록 불가 — 발주번호는 확인 트랜잭션 안에서
 *   order_number_sequences upsert로 원자 채번한다 (같은 공장·날짜 중복 없음).
 * - 전표 등록은 purchase_orders.idempotency_key를 그대로 넘긴다 — 타임아웃 등
 *   결과 불명 후 재시도해도 Mock ERP가 기존 slipNo를 반환해 이중 전표가 없다.
 * - slipNo가 이미 있는 건은 재등록하지 않는다 (전표는 수정·삭제 불가).
 * - 실패 시 failedStep=ERP_REGISTER·lastError를 남기고 그 단계부터 재실행.
 *   등록 후에는 반드시 재조회 대조가 이어져야 한다 — `registerAndVerifySlip`
 *   (order-verify.ts)이 공고의 POST→GET 플로우를 연결한다.
 */
import { randomUUID } from "crypto";
import { and, asc, count, eq, isNull, sql, sum } from "drizzle-orm";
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
  // 수량 0 전표는 ERP에 보내지 않는다 — 0원 전표는 되돌릴 수 없는 오염이다
  if (lines.reduce((s, l) => s + l.finalQty, 0) <= 0) {
    throw new Error("전표 총수량이 0입니다 — 등록하지 않습니다");
  }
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
  // 라인 0건·300건 초과 건을 확정하면 전표가 영구 거부돼 고착한다 — 확인 단계에서 차단
  const [{ c }] = await db
    .select({ c: count() })
    .from(schema.orderLines)
    .where(eq(schema.orderLines.orderId, orderId));
  if (c === 0 || c > MAX_SLIP_LINES) {
    throw new Error(
      `확인 불가 — 발주 라인이 0건이거나 전표 한도 ${MAX_SLIP_LINES}건 초과: ${c}건`,
    );
  }
  // 총수량 0 건도 차단 — 라인은 있어도 수량이 전부 0이면 전표 단계에서 고착된다
  const [{ qtyTotal }] = await db
    .select({ qtyTotal: sum(schema.orderLines.finalQty) })
    .from(schema.orderLines)
    .where(eq(schema.orderLines.orderId, orderId));
  if (Number(qtyTotal ?? 0) <= 0) {
    throw new Error("확인 불가 — 발주 총수량이 0입니다");
  }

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
      // 경쟁 요청이 먼저 확인했거나 상태가 바뀌었다 — 현재 상태로 보고
      const [cur] = await tx
        .select({ status: schema.purchaseOrders.status })
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId));
      throw new InvalidTransitionError(
        (cur?.status ?? order.status) as OrderStatus,
        "CONFIRMED",
      );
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

type OrderRow = Pick<
  typeof schema.purchaseOrders.$inferSelect,
  | "id"
  | "orderNo"
  | "orderDate"
  | "deliveryDate"
  | "currency"
  | "totalAmount"
  | "idempotencyKey"
  | "factoryId"
  | "warehouseId"
>;

/**
 * 건의 전표 요청 DTO를 DB에서 다시 조립한다.
 * 등록(registerSlip)과 재조회 대조(verifySlip)가 같은 원본을 쓰게 공용화.
 */
export async function loadSlipDto(
  db: DbLike,
  order: OrderRow,
): Promise<ReturnType<typeof buildSlipDto>> {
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
  if (order.warehouseId && !warehouse) {
    throw new Error(`warehouse not found: ${order.warehouseId}`);
  }
  // 라인 순서를 고정해 재시도·재조회 대조 간 DTO가 결정적으로 같게 한다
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
    .where(eq(schema.orderLines.orderId, order.id))
    .orderBy(asc(schema.orderLines.createdAt), asc(schema.orderLines.id));
  // innerJoin이 조용히 라인을 빠뜨리지 않는지 원본 라인 수와 대조
  const [{ c: lineCount }] = await db
    .select({ c: count() })
    .from(schema.orderLines)
    .where(eq(schema.orderLines.orderId, order.id));
  if (lines.length !== lineCount) {
    throw new Error(
      `품목 기준정보가 없는 라인이 있다 — joined ${lines.length}/${lineCount}`,
    );
  }
  return buildSlipDto(
    { ...order, warehouseCode: warehouse?.code },
    factory,
    lines,
  );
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

  // ERP_REGISTERING+slipNo 없음은 등록 결과가 불명인 건 — failedStep 기록 전에
  // 프로세스가 죽어도(failedStep=null) 같은 멱등키로 재실행할 수 있어야 한다
  const isRetry = order.status === "ERP_REGISTERING" && !order.slipNo;
  if (order.status !== "CONFIRMED" && !isRetry) {
    throw new Error(
      `전표 등록은 CONFIRMED 상태에서만 가능: ${order.status} (확인 잠금)`,
    );
  }
  if (isRetry) {
    await recordAudit(db, {
      orderId,
      actorId,
      action: "step.retried",
      detail: { step: "ERP_REGISTER" },
    });
  }

  // 재시도는 저장된 요청 스냅샷을 그대로 쓴다 — 최초 등록 후 기준정보가
  // 변경·삭제돼도 같은 요청을 재전송해야 ERP가 같은 전표로 수렴한다.
  // 스냅샷이 있으면 기준정보를 다시 읽지도 않는다(삭제 시 크래시 방지).
  let dto = order.slipRequest as Awaited<ReturnType<typeof loadSlipDto>> | null;

  if (order.status === "CONFIRMED") {
    dto ??= await loadSlipDto(db, order);
    const entered = await db
      .update(schema.purchaseOrders)
      .set({
        status: "ERP_REGISTERING",
        // 등록 요청 원본을 스냅샷으로 보존 — 재조회 대조(이슈 #9)의 기준.
        // POST 이후 기준정보가 바뀌어도 보낸 값 그대로와 대조해야 한다
        slipRequest: dto,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.purchaseOrders.id, orderId),
          eq(schema.purchaseOrders.status, "CONFIRMED"),
          isNull(schema.purchaseOrders.slipNo),
        ),
      )
      .returning({ id: schema.purchaseOrders.id });
    if (entered.length === 0) {
      // 동시 요청이 먼저 등록을 끝냈을 수 있다 — slipNo가 있으면 그걸 돌려준다
      const [cur] = await db
        .select({ slipNo: schema.purchaseOrders.slipNo })
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId));
      if (cur?.slipNo) return { slipNo: cur.slipNo };
      throw new Error(`전표 등록 진입 실패 — 상태가 바뀌었거나 전표가 이미 존재`);
    }
  } else if (!dto) {
    // 스냅샷이 없는 레거시·직접 상태 변경 건은 현재 DTO를 원본으로 채운다.
    // 동시 재시도가 먼저 저장했으면 그 원본을 다시 읽어 같은 요청을 보낸다
    dto = await loadSlipDto(db, order);
    const written = await db
      .update(schema.purchaseOrders)
      .set({ slipRequest: dto })
      .where(
        and(
          eq(schema.purchaseOrders.id, orderId),
          isNull(schema.purchaseOrders.slipRequest),
        ),
      )
      .returning({ slipRequest: schema.purchaseOrders.slipRequest });
    if (written.length === 0) {
      const [cur] = await db
        .select({ slipRequest: schema.purchaseOrders.slipRequest })
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId));
      if (cur?.slipRequest) dto = cur.slipRequest as typeof dto;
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
    const saved = await db.transaction(async (tx) => {
      const upd = await tx
        .update(schema.purchaseOrders)
        .set({
          slipNo,
          failedStep: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.purchaseOrders.id, orderId),
            isNull(schema.purchaseOrders.slipNo),
          ),
        )
        .returning({ slipNo: schema.purchaseOrders.slipNo });
      if (upd.length === 0) return null; // 동시 시도가 먼저 저장했다
      await recordAudit(tx, {
        orderId,
        actorId,
        action: "erp.registered",
        detail: { slipNo },
      });
      return slipNo;
    });
    if (saved === null) {
      // 동시 시도가 저장한 slipNo로 수렴 — 멱등키가 같으므로 값도 같아야 한다
      const [cur] = await db
        .select({ slipNo: schema.purchaseOrders.slipNo })
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId));
      return { slipNo: cur!.slipNo! };
    }
    return { slipNo: saved };
  } catch (e) {
    // 실패 단계 보존 — ERP_REGISTER부터 재실행 가능하게.
    // slipNo가 이미 채워졌다면 동시 시도가 성공한 것 — 늦게 도착한 실패가
    // 성공 상태를 덮어쓰지 않게 조건부로 기록하고, 상태+감사 로그는 한 tx로.
    const message = e instanceof Error ? e.message : String(e);
    try {
      await db.transaction(async (tx) => {
        const marked = await tx
          .update(schema.purchaseOrders)
          .set({
            failedStep: "ERP_REGISTER",
            lastError: message,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.purchaseOrders.id, orderId),
              eq(schema.purchaseOrders.status, "ERP_REGISTERING"),
              isNull(schema.purchaseOrders.slipNo),
            ),
          )
          .returning({ id: schema.purchaseOrders.id });
        if (marked.length > 0) {
          await recordAudit(tx, {
            orderId,
            actorId,
            action: "erp.failed",
            detail: { step: "ERP_REGISTER", error: message },
          });
        }
      });
    } catch (recordErr) {
      // 기록 실패가 원본 ERP 오류를 가리지 않는다
      console.warn("ERP 실패 상태 기록 실패", orderId, recordErr);
    }
    throw e;
  }
}
