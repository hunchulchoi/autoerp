/**
 * 이카운트 전표 재조회 필드 대조 (공고: 등록 응답만 믿지 않고 GET으로 재조회).
 *
 * - POST 성공 뒤 반드시 GET /purchase-orders/{slipNo}로 실제 저장 필드를 읽어
 *   **등록 시점에 보낸 요청 스냅샷(slip_request)** 과 필드 대응표로 비교한다.
 *   현재 기준정보를 다시 읽으면 POST 이후 마스터 변경이 오판정을 만든다.
 * - 차이가 있으면 ERP_VERIFICATION_FAILED로 멈추고 전표번호·누락 필드·
 *   원본 요청을 감사 로그에 남긴다 — 전표 수정·삭제 API는 없으므로 수습 대기.
 * - 조회 호출 자체가 실패하면 failedStep=ERP_VERIFY를 보존하고 그 단계부터 재실행.
 */
import { randomUUID } from "crypto";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { schema, type Db } from "../db";
import { recordAudit } from "./audit";
import type { EcountAdapter } from "./ecount";
import { loadSlipDto, registerSlip } from "./order-register";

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
const NUMERIC_RE = /^-?\d+(\.\d+)?$/;

function toNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  // null·""·boolean의 암묵 변환(Number(null)===0 등)은 허용하지 않는다
  if (typeof v === "string" && NUMERIC_RE.test(v.trim())) return Number(v);
  return null;
}

function sameValue(field: string, a: unknown, b: unknown): boolean {
  if (!NUMERIC_FIELDS.has(field)) return a === b;
  const na = toNumber(a);
  const nb = toNumber(b);
  if (na === null || nb === null) return a === b; // 둘 다 비숫자면 원값 비교
  return na === nb;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 요청 DTO와 저장 DTO를 필드 대응표로 비교한다.
 * 저장 DTO에만 있는 최상위 필드(slipNo 등)는 무시하고,
 * 라인은 sku 기준으로 1:1 대조한다. 잘못된 응답 구조는 던지지 않고
 * 불일치로 보고해 호출부가 검증 실패로 정리할 수 있게 한다.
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
    const validLines = storedLines.filter(isRecord);
    if (validLines.length !== storedLines.length) {
      mismatches.push("저장 전표 라인에 객체가 아닌 항목이 있다");
    }
    // 같은 sku 중복 저장은 Map 덮어쓰기로 은닉되므로 먼저 걸러낸다
    const bySku = new Map<string, Record<string, unknown>[]>();
    for (const l of validLines) {
      const sku = typeof l.sku === "string" ? l.sku : String(l.sku);
      bySku.set(sku, [...(bySku.get(sku) ?? []), l]);
    }
    // 요청 측 중복 sku는 짝 맞춤을 왜곡한다 — 그 자체를 불일치로 보고
    const reqSkus = request.lines.map((l) => l.sku);
    if (new Set(reqSkus).size !== reqSkus.length) {
      mismatches.push("요청 DTO에 같은 sku 라인이 중복됨");
    }
    for (const line of request.lines) {
      const group = bySku.get(line.sku);
      if (!group) {
        missingFields.push(`lines[${line.sku}]`);
        continue;
      }
      if (group.length > 1) {
        mismatches.push(`lines[${line.sku}]: 같은 sku 라인이 ${group.length}건 저장됨`);
      }
      const sl = group.at(-1)!;
      for (const f of ["qty", "unitCost", "amount", "name"] as const) {
        if (!(f in sl)) missingFields.push(`lines[${line.sku}].${f}`);
        else if (!sameValue(f, line[f], sl[f])) {
          mismatches.push(
            `lines[${line.sku}].${f}: 요청=${line[f]} 저장=${sl[f]}`,
          );
        }
      }
    }
    const extra = validLines.filter(
      (l) => !request.lines.some((r) => r.sku === String(l.sku)),
    );
    for (const l of extra) {
      mismatches.push(`저장 전표에 요청에 없는 라인: ${String(l.sku)}`);
    }
    if (validLines.length !== request.lines.length && extra.length === 0) {
      mismatches.push(
        `라인 수 불일치: 요청=${request.lines.length} 저장=${validLines.length}`,
      );
    }
  }

  return { ok: missingFields.length === 0 && mismatches.length === 0, missingFields, mismatches };
}

export interface VerifySlipResult {
  verified: boolean;
  slipNo: string;
  missingFields?: string[];
  mismatches?: string[];
  /** 불일치 시 화면 표시용 원본 요청 스냅샷 */
  request?: unknown;
}

async function readOrder(db: DbLike, orderId: string) {
  const [o] = await db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.id, orderId))
    .limit(1);
  return o;
}

/**
 * 동시 요청이 먼저 결과를 기록했다 — 저장된 결론으로 수렴.
 * 불일치면 승자가 남긴 감사 로그의 상세(누락·불일치·원본 요청)를 그대로 반환해
 * 호출부가 공고대로 전표번호·누락 필드·원본 요청을 표시할 수 있게 한다.
 */
async function convergeResult(
  db: DbLike,
  orderId: string,
  cur: { status: string; slipNo: string | null } | undefined,
  slipNo: string,
): Promise<VerifySlipResult> {
  const verified = cur?.status === "ERP_VERIFIED";
  if (verified) return { verified: true, slipNo: cur?.slipNo ?? slipNo };
  const [log] = await db
    .select({ detail: schema.auditLogs.detail })
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.orderId, orderId),
        eq(schema.auditLogs.action, "erp.verification_failed"),
      ),
    )
    .orderBy(desc(schema.auditLogs.createdAt))
    .limit(1);
  const d = (log?.detail ?? {}) as {
    missingFields?: string[];
    mismatches?: string[];
    request?: unknown;
  };
  return {
    verified: false,
    slipNo: cur?.slipNo ?? slipNo,
    missingFields: d.missingFields,
    mismatches: d.mismatches,
    request: d.request,
  };
}

/**
 * 등록된 전표를 GET으로 재조회해 요청 스냅샷과 대조한다.
 * - ERP_REGISTERING(+slipNo)에서 호출. ERP_VERIFICATION_FAILED 건은
 *   ERP_REGISTERING으로 되돌린 뒤 재검증한다 (step.retried 감사).
 * - 일치 → ERP_VERIFIED, 불일치 → ERP_VERIFICATION_FAILED.
 *   비교 결과가 확정되면 이전 호출 실패 정보(failedStep·lastError)는 지운다.
 * - 조회 호출 실패 → failedStep=ERP_VERIFY 보존, 상태 유지.
 */
export async function verifySlip(
  adapter: Pick<EcountAdapter, "get">,
  db: DbLike,
  orderId: string,
  actorId?: string,
): Promise<VerifySlipResult> {
  const order = await readOrder(db, orderId);
  if (!order) throw new Error(`order not found: ${orderId}`);
  if (order.status === "ERP_VERIFIED") {
    return { verified: true, slipNo: order.slipNo! };
  }
  if (!order.slipNo) {
    throw new Error(`재조회할 전표번호(slipNo)가 없다 — 먼저 전표 등록`);
  }
  if (
    order.status !== "ERP_REGISTERING" &&
    order.status !== "ERP_VERIFICATION_FAILED"
  ) {
    throw new Error(
      `전표 재조회는 ERP_REGISTERING·ERP_VERIFICATION_FAILED에서만 가능: ${order.status}`,
    );
  }
  const slipNo = order.slipNo;

  // 재실행 진입 — ERP_VERIFICATION_FAILED 건은 ERP_REGISTERING으로 되돌리고,
  // 이전 실패 단계가 있으면 step.retried로 감사한다 (전이·클레임+감사는 한 트랜잭션).
  if (order.status === "ERP_VERIFICATION_FAILED") {
    let raced = false;
    await db.transaction(async (tx) => {
      const entered = await tx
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
        raced = true; // 동시 재검증의 패자 — 아무것도 쓰지 않고 커밋
        return;
      }
      await recordAudit(tx, {
        orderId,
        actorId,
        action: "step.retried",
        detail: { step: "ERP_VERIFY" },
      });
    });
    if (raced) {
      const cur = await readOrder(db, orderId);
      if (
        cur?.status === "ERP_VERIFIED" ||
        cur?.status === "ERP_VERIFICATION_FAILED"
      ) {
        return convergeResult(db, orderId, cur, slipNo); // 이미 난 결론으로 수렴
      }
      if (cur?.status !== "ERP_REGISTERING") {
        throw new Error(`재검증 진입 실패 — 상태가 바뀌었다: ${cur?.status}`);
      }
      // 다른 요청이 진행 중 — GET은 멱등이므로 이 요청도 검증을 이어간다
    }
  } else if (order.failedStep === "ERP_VERIFY") {
    // ERP_VERIFY 재시도 — 실패 표시를 먼저 가져간 요청만 retried 로그를 남긴다.
    // 패자는 로그 없이 검증을 이어간다(중복 감사 방지).
    await db.transaction(async (tx) => {
      const claimed = await tx
        .update(schema.purchaseOrders)
        .set({ failedStep: null, lastError: null, updatedAt: new Date() })
        .where(
          and(
            eq(schema.purchaseOrders.id, orderId),
            eq(schema.purchaseOrders.status, "ERP_REGISTERING"),
            eq(schema.purchaseOrders.failedStep, "ERP_VERIFY"),
          ),
        )
        .returning({ id: schema.purchaseOrders.id });
      if (claimed.length === 0) return; // 동시 재시도가 먼저 클레임했다
      await recordAudit(tx, {
        orderId,
        actorId,
        action: "step.retried",
        detail: { step: "ERP_VERIFY" },
      });
    });
  }

  // 대조 기준은 등록 시점 요청 스냅샷. 없으면(레거시) 현재 DB로 재구성
  const dto = (order.slipRequest ?? (await loadSlipDto(db, order))) as SlipDto;
  if (!isRecord(dto) || !Array.isArray(dto.lines)) {
    // 우리가 저장한 원본이 손상된 것 — ERP 조회 없이 거부하고 고착시키지 않는다
    throw new Error(`요청 스냅샷(slipRequest)이 손상됐다 — 라인 배열이 없다`);
  }

  let stored: Record<string, unknown>;
  try {
    const res = await adapter.get(`/purchase-orders/${slipNo}`, {
      operation: "erp.verifySlip",
      correlationId: `po-verify-${orderId}-${randomUUID()}`,
      orderId,
      extractExternalId: () => slipNo,
    });
    if (!isRecord(res.Data)) {
      // Data 부재·비객체는 저장 필드가 아니라 조회 계약 위반 — 재시도 가능한 실패
      throw new Error(`재조회 응답이 저장 전표 객체가 아니다`);
    }
    stored = res.Data;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    try {
      await db.transaction(async (tx) => {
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
  // 재조회 저장본 원본을 감사에 함께 둔다 — external_calls의
  // responseSummary는 lines 같은 배열이 요약 문자열로 잘려 화면 대조표가
  // 거짓 '누락'을 표시할 수 있다(N1). 감사의 원본이 대조표 기준이 된다
  const detail = verdict.ok
    ? { slipNo, stored }
    : {
        slipNo,
        missingFields: verdict.missingFields,
        mismatches: verdict.mismatches,
        request: dto,
        stored,
      };

  const updated = await db.transaction(async (tx) => {
    const upd = await tx
      .update(schema.purchaseOrders)
      .set({
        status: target,
        // 조회에 성공해 결론이 났으므로 이전 호출 실패 정보는 지운다
        failedStep: null,
        lastError: null,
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
    // 동시 요청이 먼저 결과를 기록했다 — 승자의 결론·상세로 수렴
    const cur = await readOrder(db, orderId);
    return convergeResult(db, orderId, cur, slipNo);
  }
  return {
    verified: verdict.ok,
    slipNo,
    missingFields: verdict.missingFields,
    mismatches: verdict.mismatches,
    request: verdict.ok ? undefined : dto,
  };
}

/** 공고 플로우: POST 등록 뒤 반드시 GET 재조회로 이어진다 */
export async function registerAndVerifySlip(
  adapter: Pick<EcountAdapter, "post" | "get">,
  db: DbLike,
  orderId: string,
  actorId?: string,
): Promise<VerifySlipResult> {
  const { slipNo } = await registerSlip(adapter, db, orderId, actorId);
  void slipNo;
  return verifySlip(adapter, db, orderId, actorId);
}
