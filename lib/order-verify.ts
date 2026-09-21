/**
 * 이카운트 전표 재조회 필드 대조 (공고: 등록 응답만 믿지 않고 GET으로 재조회).
 *
 * - POST 성공 뒤 반드시 GET /purchase-orders/{slipNo}로 실제 저장 필드를 읽어
 *   요청 DTO와 필드 대응표로 비교한다 (field-drop 시나리오 검출).
 * - 차이가 있으면 ERP_VERIFICATION_FAILED로 멈추고 전표번호·누락 필드·
 *   원본 요청을 감사 로그에 남긴다 — 전표 수정·삭제 API는 없으므로 수습 대기.
 * - 조회 호출 자체가 실패하면 failedStep=ERP_VERIFY를 보존하고 그 단계부터 재실행.
 */
import { randomUUID } from "crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { schema, type Db } from "../db";
import { recordAudit } from "./audit";
import type { EcountAdapter } from "./ecount";
import { loadSlipDto } from "./order-register";
import { assertFailedStep } from "./order-state";

type DbLike = Pick<Db, "select" | "update" | "insert" | "transaction">;
type SlipDto = Awaited<ReturnType<typeof loadSlipDto>>;

export interface SlipVerification {
  ok: boolean;
  /** 요청에 있지만 저장 DTO에 없는 필드 (field-drop) */
  missingFields: string[];
  /** 저장됐지만 값이 다른 필드 */
  mismatches: string[];
}

/** 요청 DTO 최상위 필드 → 저장 DTO 필드 대응표 */
const SLIP_FIELDS = [
  "orderNo",
  "factoryCode",
  "orderDate",
  "deliveryDate",
  "currency",
  "totalAmount",
  "warehouseCode",
] as const;

/** 숫자 필드는 ERP가 문자열로 저장할 수 있어 값으로 비교한다 */
const NUMERIC_FIELDS = new Set(["totalAmount", "qty", "unitCost", "amount"]);

function sameValue(field: string, a: unknown, b: unknown): boolean {
  if (NUMERIC_FIELDS.has(field)) return Number(a) === Number(b);
  return a === b;
}

/**
 * 요청 DTO와 저장 DTO를 필드 대응표로 비교한다.
 * 저장 DTO에만 있는 최상위 필드(slipNo 등)는 무시하고,
 * 라인은 sku 기준으로 1:1 대조한다.
 */
export function compareSlipDto(
  request: SlipDto,
  stored: Record<string, unknown>,
): SlipVerification {
  const missingFields: string[] = [];
  const mismatches: string[] = [];
  const req = request as unknown as Record<string, unknown>;

  for (const field of SLIP_FIELDS) {
    if (req[field] == null && !(field in stored)) continue; // 요청도 비어 있음
    if (!(field in stored)) {
      missingFields.push(field);
    } else if (!sameValue(field, req[field], stored[field])) {
      mismatches.push(`${field}: 요청=${req[field]} 저장=${stored[field]}`);
    }
  }

  const storedLines = stored.lines;
  if (!Array.isArray(storedLines)) {
    missingFields.push("lines");
  } else {
    const bySku = new Map(
      storedLines.map((l) => [(l as { sku?: string }).sku, l] as const),
    );
    for (const line of request.lines) {
      const sl = bySku.get(line.sku) as Record<string, unknown> | undefined;
      if (!sl) {
        missingFields.push(`lines[${line.sku}]`);
        continue;
      }
      bySku.delete(line.sku);
      for (const f of ["qty", "unitCost", "amount"] as const) {
        if (!(f in sl)) missingFields.push(`lines[${line.sku}].${f}`);
        else if (!sameValue(f, line[f], sl[f])) {
          mismatches.push(
            `lines[${line.sku}].${f}: 요청=${line[f]} 저장=${sl[f]}`,
          );
        }
      }
      if ("name" in sl && sl.name !== line.name) {
        mismatches.push(`lines[${line.sku}].name: 요청=${line.name} 저장=${sl.name}`);
      }
    }
    for (const [sku] of bySku) {
      mismatches.push(`저장 전표에 요청에 없는 라인: ${sku}`);
    }
  }

  return { ok: missingFields.length === 0 && mismatches.length === 0, missingFields, mismatches };
}

export interface VerifySlipResult {
  verified: boolean;
  slipNo: string;
  missingFields?: string[];
  mismatches?: string[];
}

/**
 * 등록된 전표를 GET으로 재조회해 요청 DTO와 대조한다.
 * - ERP_REGISTERING(+slipNo)에서 호출. ERP_VERIFICATION_FAILED 건은
 *   ERP_REGISTERING으로 되돌린 뒤 재검증한다 (step.retried 감사).
 * - 일치 → ERP_VERIFIED, 불일치 → ERP_VERIFICATION_FAILED.
 * - 조회 호출 실패 → failedStep=ERP_VERIFY 보존, 상태 유지.
 */
export async function verifySlip(
  adapter: Pick<EcountAdapter, "get">,
  db: DbLike,
  orderId: string,
  actorId?: string,
): Promise<VerifySlipResult> {
  const [order] = await db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.id, orderId))
    .limit(1);
  if (!order) throw new Error(`order not found: ${orderId}`);
  if (order.status === "ERP_VERIFIED") {
    return { verified: true, slipNo: order.slipNo! };
  }
  if (!order.slipNo) {
    throw new Error(`재조회할 전표번호(slipNo)가 없다 — 먼저 전표 등록`);
  }
  if (order.status !== "ERP_REGISTERING" && order.status !== "ERP_VERIFICATION_FAILED") {
    throw new Error(`전표 재조회는 ERP_REGISTERING 상태에서만 가능: ${order.status}`);
  }

  // 재검증 진입: ERP_VERIFICATION_FAILED → ERP_REGISTERING (조건부)
  if (order.status === "ERP_VERIFICATION_FAILED") {
    const entered = await db
      .update(schema.purchaseOrders)
      .set({ status: "ERP_REGISTERING", updatedAt: new Date() })
      .where(
        and(
          eq(schema.purchaseOrders.id, orderId),
          eq(schema.purchaseOrders.status, "ERP_VERIFICATION_FAILED"),
        ),
      )
      .returning({ id: schema.purchaseOrders.id });
    if (entered.length === 0) {
      const [cur] = await db
        .select({ status: schema.purchaseOrders.status })
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId));
      throw new Error(`재검증 진입 실패 — 상태가 바뀌었다: ${cur?.status}`);
    }
    await recordAudit(db, {
      orderId,
      actorId,
      action: "step.retried",
      detail: { step: "ERP_VERIFY" },
    });
  }

  const dto = await loadSlipDto(db, order);
  const slipNo = order.slipNo;

  let stored: Record<string, unknown>;
  try {
    const res = await adapter.get(`/purchase-orders/${slipNo}`, {
      operation: "erp.verifySlip",
      correlationId: `po-verify-${orderId}-${randomUUID()}`,
      orderId,
      extractExternalId: () => slipNo,
    });
    const data = res.Data;
    if (data != null && typeof data !== "object") {
      throw new Error(`재조회 응답이 객체가 아니다: ${typeof data}`);
    }
    // Data 자체가 없으면 저장 필드 전부 누락으로 대조한다
    stored = (data ?? {}) as Record<string, unknown>;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    try {
      await db.transaction(async (tx) => {
        assertFailedStep("ERP_VERIFY", "ERP_REGISTERING");
        const marked = await tx
          .update(schema.purchaseOrders)
          .set({
            failedStep: "ERP_VERIFY",
            lastError: message,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.purchaseOrders.id, orderId),
              eq(schema.purchaseOrders.status, "ERP_REGISTERING"),
              isNotNull(schema.purchaseOrders.slipNo),
            ),
          )
          .returning({ id: schema.purchaseOrders.id });
        if (marked.length > 0) {
          await recordAudit(tx, {
            orderId,
            actorId,
            action: "erp.failed",
            detail: { step: "ERP_VERIFY", slipNo, error: message },
          });
        }
      });
    } catch (recordErr) {
      console.warn("ERP_VERIFY 실패 상태 기록 실패", orderId, recordErr);
    }
    throw e;
  }

  const verdict = compareSlipDto(dto, stored);
  const target = verdict.ok ? "ERP_VERIFIED" : "ERP_VERIFICATION_FAILED";
  const action = verdict.ok ? "erp.verified" : "erp.verification_failed";
  const detail = verdict.ok
    ? { slipNo }
    : {
        slipNo,
        missingFields: verdict.missingFields,
        mismatches: verdict.mismatches,
        request: dto,
      };

  const updated = await db.transaction(async (tx) => {
    const upd = await tx
      .update(schema.purchaseOrders)
      .set({
        status: target,
        ...(verdict.ok ? { failedStep: null, lastError: null } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.purchaseOrders.id, orderId),
          eq(schema.purchaseOrders.status, "ERP_REGISTERING"),
          eq(schema.purchaseOrders.slipNo, slipNo),
        ),
      )
      .returning({ status: schema.purchaseOrders.status });
    if (upd.length === 0) return false;
    await recordAudit(tx, { orderId, actorId, action, detail });
    return true;
  });

  if (!updated) {
    // 동시 요청이 먼저 결과를 기록했다 — 저장된 상태로 수렴
    const [cur] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, orderId));
    return {
      verified: cur?.status === "ERP_VERIFIED",
      slipNo: cur?.slipNo ?? slipNo,
    };
  }
  return {
    verified: verdict.ok,
    slipNo,
    missingFields: verdict.missingFields,
    mismatches: verdict.mismatches,
  };
}
