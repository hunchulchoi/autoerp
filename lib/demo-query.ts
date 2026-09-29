/**
 * 데모 화면용 조회 모델 — 판정 그리드·발주 상세·대기 목록·기준정보·
 * 재고/판매 대사·외부 호출 이력. 읽기 전용 쿼리 모음.
 */
import { asc, and, desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "../db";
import { judge, localizeQtyErrors } from "./order-judgment";
import { reconcileImport } from "./sales";
export { localizeQtyErrors };
import { sanitizeDetail, sanitizeError } from "./error-text";
import {
  advanceDemo,
  computeJudgmentInput,
  createDemoOrder,
  snapshotWindow,
  type DemoActionResult,
  type DemoAwaiting,
  type DemoStep,
} from "./demo-sim";
import type { FileStorage } from "./order-pdf";
import { fileMeta } from "./demo-files";
import type { OrderStatus } from "./order-state";

type DbLike = Pick<Db, "select" | "update" | "insert" | "transaction">;

// ── 판정 그리드 ──

export interface JudgmentRow {
  itemId: string;
  sku: string;
  name: string;
  factoryCode: string;
  factoryName: string;
  coefficient: number;
  minOrderQty: number;
  orderUnit: number;
  unitCost: number;
  availableQty: number;
  openOrderQty: number;
  monthlyAvgSales: number;
  balance: number;
  isTarget: boolean;
  baseQty: number;
  finalQty: number;
  lineAmount: number;
  /** 실효 가산분 — 미연결 수락 프로모션 수량(가산분 미입력 시 자동 적용) */
  effectiveAdj: number;
  /** 실효 가산분 적용 후 최종량 */
  effectiveFinalQty: number;
  /** 실효 가산분 적용 시 판정 오류 — 프로모션 수량이 MOQ·단위 위반이면 버튼 비활성 */
  effectiveErrors: string[];
  /** 이 품목의 최신 프로모션 협의 (가산분 근거) */
  promotion: {
    id: string;
    qty: number;
    status: string;
    message: string;
    responseNote: string | null;
    requestedByName: string | null;
    createdAt: Date;
    respondedAt: Date | null;
    /** 이미 발주에 연결(소비)된 경우 발주번호 */
    linkedOrderNo: string | null;
  } | null;
}

export async function judgmentGrid(db: DbLike): Promise<JudgmentRow[]> {
  const w = await snapshotWindow(db);
  const rows = await db
    .select({ item: schema.items, factory: schema.factories })
    .from(schema.items)
    .innerJoin(schema.factories, eq(schema.items.factoryId, schema.factories.id))
    .where(sql`${schema.items.sku} ~ '^DEMO-[0-9]{2}$'`)
    .orderBy(schema.items.sku);
  const promos = await db
    .select({
      promo: schema.promotionRequests,
      requester: schema.users,
      orderNo: schema.purchaseOrders.orderNo,
    })
    .from(schema.promotionRequests)
    .leftJoin(
      schema.users,
      eq(schema.promotionRequests.requestedBy, schema.users.id),
    )
    .leftJoin(
      schema.purchaseOrders,
      eq(schema.promotionRequests.orderId, schema.purchaseOrders.id),
    )
    .orderBy(desc(schema.promotionRequests.createdAt));
  const promoByItem = new Map<
    string,
    (typeof promos)[number]["promo"] & {
      requesterName: string | null;
      linkedOrderNo: string | null;
    }
  >();
  for (const { promo, requester, orderNo } of promos)
    if (!promoByItem.has(promo.itemId))
      promoByItem.set(promo.itemId, {
        ...promo,
        requesterName: requester?.name ?? null,
        linkedOrderNo: orderNo,
      });

  const out: JudgmentRow[] = [];
  for (const { item, factory } of rows) {
    const input = await computeJudgmentInput(db, item.id, w);
    const j = judge({
      ...input,
      coefficient: item.coefficient,
      minOrderQty: item.minOrderQty,
      orderUnit: item.orderUnit,
      unitCost: item.unitCost,
    });
    const promo = promoByItem.get(item.id);
    // 서버와 같은 실효 가산분 — 아직 발주에 연결 안 된 수락 프로모션은
    // 가산분 미입력 시 자동 반영된다. 그 경우의 최종량·오류도 미리 계산해
    // 확인 버튼 활성 여부가 서버 판정과 어긋나지 않게 한다(N12)
    const effAdj =
      promo && promo.status === "accepted" && !promo.orderId
        ? promo.qty
        : 0;
    const je = effAdj
      ? judge({
          ...input,
          coefficient: item.coefficient,
          minOrderQty: item.minOrderQty,
          orderUnit: item.orderUnit,
          unitCost: item.unitCost,
          adjustmentQty: effAdj,
        })
      : j;
    out.push({
      itemId: item.id,
      sku: item.sku,
      name: item.name,
      factoryCode: factory.code,
      factoryName: factory.name,
      coefficient: item.coefficient,
      minOrderQty: item.minOrderQty,
      orderUnit: item.orderUnit,
      unitCost: item.unitCost,
      availableQty: input.availableQty,
      openOrderQty: input.openOrderQty,
      monthlyAvgSales: input.monthlyAvgSales,
      balance: j.balance,
      isTarget: j.isTarget,
      baseQty: j.baseQty,
      finalQty: j.finalQty,
      lineAmount: j.lineAmount,
      effectiveAdj: effAdj,
      effectiveFinalQty: je.finalQty,
      effectiveErrors: effAdj ? localizeQtyErrors(je.errors) : [],
      promotion: promo
        ? {
            id: promo.id,
            qty: promo.qty,
            status: promo.status,
            message: promo.message,
            responseNote: promo.responseNote,
            requestedByName: promo.requesterName,
            createdAt: promo.createdAt,
            respondedAt: promo.respondedAt,
            linkedOrderNo: promo.linkedOrderNo ?? null,
          }
        : null,
    });
  }
  return out;
}

/** 가산분 입력 검증 — 저장 없이 judge() 결과만 돌려준다 */
export async function previewAdjustment(
  db: DbLike,
  itemId: string,
  adjustmentQty: number,
) {
  const [item] = await db
    .select()
    .from(schema.items)
    .where(eq(schema.items.id, itemId));
  if (!item) throw new Error(`item not found: ${itemId}`);
  if (!/^DEMO-\d{2}$/.test(item.sku)) {
    throw new Error("데모 품목(DEMO-NN)만 판정할 수 있습니다");
  }
  // 음수 가산분은 confirm 경로와 같은 문구로 먼저 거절 (N26)
  if (adjustmentQty < 0) {
    return {
      balance: 0,
      baseQty: 0,
      finalQty: 0,
      lineAmount: 0,
      isTarget: false,
      errors: ["가산분은 0 이상으로 입력하세요"],
    };
  }
  const input = await computeJudgmentInput(db, itemId);
  const j = judge({
    ...input,
    coefficient: item.coefficient,
    minOrderQty: item.minOrderQty,
    orderUnit: item.orderUnit,
    unitCost: item.unitCost,
    adjustmentQty,
  });
  return { ...j, errors: localizeQtyErrors(j.errors) };
}

/**
 * 판정 그리드의 "담당자 확인" — 발주 생성·채번 후 첫 결재 대기까지 진행.
 * 수량 오류는 errors로 돌려주고 발주를 만들지 않는다.
 */
export async function confirmJudgedItem(
  db: Db,
  storage: FileStorage,
  opts: { itemId: string; adjustmentQty?: number; publicBaseUrl?: string },
): Promise<DemoActionResult & { errors: string[] }> {
  const steps: DemoStep[] = [];
  const created = await createDemoOrder(
    db,
    { itemId: opts.itemId, adjustmentQty: opts.adjustmentQty },
    steps,
  );
  if (created.errors.length) {
    return {
      orderId: "",
      orderNo: null,
      status: "DRAFT",
      slipNo: null,
      steps,
      awaiting: null,
      errors: localizeQtyErrors(created.errors),
    };
  }
  const r = await advanceDemo(db, storage, created.orderId, steps, opts);
  return { ...r, errors: [] };
}

// ── 발주 상세 ──

export interface OrderDetail {
  order: typeof schema.purchaseOrders.$inferSelect;
  lines: (typeof schema.orderLines.$inferSelect & {
    sku: string;
    itemName: string;
  })[];
  factory: typeof schema.factories.$inferSelect | null;
  approvals: {
    id: string;
    orderId: string;
    docType: string;
    attemptNo: number;
    status: string;
    approvalId: string | null;
    popupUrl: string | null;
    requestSnapshot: unknown;
    createdAt: Date;
    events: (typeof schema.approvalCallbackEvents.$inferSelect)[];
  }[];
  externalCalls: (typeof schema.externalCalls.$inferSelect)[];
  auditLogs: (typeof schema.auditLogs.$inferSelect)[];
  mails: (typeof schema.mailSends.$inferSelect)[];
  files: (typeof schema.orderFiles.$inferSelect)[];
  promotions: (typeof schema.promotionRequests.$inferSelect)[];
  verification: { verified: boolean; mismatches: string[] } | null;
  /** ERP 연동 — 등록/재조회 호출 본문과 재조회 필드 대조표 */
  erp: {
    register: {
      request: unknown;
      response: unknown;
      calledAt: Date;
      statusCode: number | null;
      durationMs: number | null;
      idempotencyKey: string | null;
    } | null;
    verify: {
      request: unknown;
      response: unknown;
      calledAt: Date;
      statusCode: number | null;
      durationMs: number | null;
    } | null;
    fields:
      | { field: string; request: string; stored: string; result: string }[]
      | null;
  };
}

export async function orderDetail(
  db: DbLike,
  orderId: string,
): Promise<OrderDetail> {
  const [row] = await db
    .select({ order: schema.purchaseOrders, code: schema.factories.code })
    .from(schema.purchaseOrders)
    .innerJoin(
      schema.factories,
      eq(schema.purchaseOrders.factoryId, schema.factories.id),
    )
    .where(eq(schema.purchaseOrders.id, orderId));
  // 데모 공장 건만 상세 노출 — 일반 발주 ID의 내부 데이터는 차단
  if (!row || (row.code !== "DEMOF" && row.code !== "DEMOC")) {
    throw new Error(`order not found: ${orderId}`);
  }
  const order = row.order;

  const [factory] = await db
    .select()
    .from(schema.factories)
    .where(eq(schema.factories.id, order.factoryId));

  const lines = await db
    .select({
      line: schema.orderLines,
      sku: schema.items.sku,
      itemName: schema.items.name,
    })
    .from(schema.orderLines)
    .innerJoin(schema.items, eq(schema.orderLines.itemId, schema.items.id))
    .where(eq(schema.orderLines.orderId, orderId));

  const attempts = await db
    .select()
    .from(schema.approvalAttempts)
    .where(eq(schema.approvalAttempts.orderId, orderId))
    .orderBy(
      schema.approvalAttempts.createdAt,
      schema.approvalAttempts.attemptNo,
    );
  const events = attempts.length
    ? await db
        .select()
        .from(schema.approvalCallbackEvents)
        .where(
          sql`${schema.approvalCallbackEvents.approvalAttemptId} in ${attempts.map((a) => a.id)}`,
        )
        .orderBy(schema.approvalCallbackEvents.receivedAt)
    : [];
  const eventsBy = new Map<string, typeof events>();
  for (const e of events) {
    const arr = eventsBy.get(e.approvalAttemptId) ?? [];
    arr.push(e);
    eventsBy.set(e.approvalAttemptId, arr);
  }

  const externalCalls = await db
    .select()
    .from(schema.externalCalls)
    .where(eq(schema.externalCalls.orderId, orderId))
    .orderBy(schema.externalCalls.createdAt);
  const auditLogs = await db
    .select()
    .from(schema.auditLogs)
    .where(eq(schema.auditLogs.orderId, orderId))
    .orderBy(schema.auditLogs.createdAt);
  const mails = await db
    .select()
    .from(schema.mailSends)
    .where(eq(schema.mailSends.orderId, orderId))
    .orderBy(schema.mailSends.createdAt);
  const files = await db
    .select()
    .from(schema.orderFiles)
    .where(eq(schema.orderFiles.orderId, orderId))
    .orderBy(schema.orderFiles.createdAt);
  const promotions = await db
    .select()
    .from(schema.promotionRequests)
    .where(eq(schema.promotionRequests.orderId, orderId));

  // 재조회 판정 — 가장 최근 erp.verified/erp.verification_failed 감사의 detail
  const verdict = auditLogs
    .filter(
      (a) => a.action === "erp.verified" || a.action === "erp.verification_failed",
    )
    .at(-1);
  const vd = (verdict?.detail ?? {}) as {
    mismatches?: string[];
    missingFields?: string[];
  };
  const verification = verdict
    ? {
        verified: verdict.action === "erp.verified",
        mismatches: [...(vd.mismatches ?? []), ...(vd.missingFields ?? []).map((f) => `누락 필드: ${f}`)],
      }
    : null;

  // ERP 연동 섹션 — 등록/재조회 호출 본문과 필드별 대조표
  const registerCall = externalCalls.filter((c) => c.operation === "erp.registerSlip").at(-1) ?? null;
  const verifyCall = externalCalls.filter((c) => c.operation === "erp.verifySlip").at(-1) ?? null;
  const reqDto = order.slipRequest as Record<string, unknown> | null;
  // 저장본은 검증 감사의 원본을 우선 사용 — external_calls의 요약본은
  // 배열이 "[N items]"로 잘려 라인 대조가 거짓 '누락'이 된다(N1)
  const storedData =
    (verdict?.detail as { stored?: Record<string, unknown> } | undefined)
      ?.stored ??
    (verifyCall?.responseSummary as { Data?: Record<string, unknown> } | null)
      ?.Data ??
    null;
  const erpFields = reqDto
    ? compareForDisplay(reqDto, storedData)
    : null;

  return {
    order: {
      ...order,
      lastError: order.lastError ? sanitizeError(order.lastError) : null,
    },
    lines: lines.map((l) => ({ ...l.line, sku: l.sku, itemName: l.itemName })),
    factory: factory ?? null,
    approvals: attempts.map((a) => ({
      // 서명 재료(stateNonce·approvalKey)는 응답에서 제외
      id: a.id,
      orderId: a.orderId,
      docType: a.docType,
      attemptNo: a.attemptNo,
      status: a.status,
      approvalId: a.approvalId,
      popupUrl: a.popupUrl,
      requestSnapshot: a.requestSnapshot,
      createdAt: a.createdAt,
      events: eventsBy.get(a.id) ?? [],
    })),
    externalCalls,
    // 감사 detail의 오류 필드는 정제 — 서버 경로·errno가 API에 노출되지 않게
    auditLogs: auditLogs.map((a) => ({
      ...a,
      detail: a.detail != null ? sanitizeDetail(a.detail) : a.detail,
    })),
    mails: mails.map((m) => ({
      ...m,
      error: m.error ? sanitizeError(m.error) : m.error,
    })),
    files,
    promotions,
    verification,
    erp: {
      register: registerCall
        ? {
            request: reqDto ?? registerCall.requestSummary,
            response: registerCall.responseSummary,
            calledAt: registerCall.createdAt,
            statusCode: registerCall.statusCode,
            durationMs: registerCall.durationMs,
            idempotencyKey: registerCall.idempotencyKey,
          }
        : null,
      verify: verifyCall
        ? {
            request: verifyCall.requestSummary,
            // 저장본 원본이 감사에 있으면 요약본 대신 그걸 보여준다 —
            // 요약본의 "[N items]"로는 대조표 근거를 눈으로 확인 못 함(N15)
            response: storedData
              ? { Data: storedData }
              : verifyCall.responseSummary,
            calledAt: verifyCall.createdAt,
            statusCode: verifyCall.statusCode,
            durationMs: verifyCall.durationMs,
          }
        : null,
      fields: erpFields,
    },
  };
}

/** 재조회 필드 대조표 — 등록 요청 값 vs 재조회 저장본 (누락·불일치·일치) */
function compareForDisplay(
  req: Record<string, unknown>,
  stored: Record<string, unknown> | null,
): { field: string; request: string; stored: string; result: string }[] {
  const flat = (v: unknown): string =>
    v == null ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v);
  const rows: { field: string; request: string; stored: string; result: string }[] = [];
  for (const f of [
    "orderNo",
    "slipNo",
    "factoryCode",
    "orderDate",
    "deliveryDate",
    "warehouseCode",
    "currency",
    "totalAmount",
    "idempotencyKey",
  ]) {
    const rq = req[f];
    const st = stored?.[f];
    rows.push({
      field: f,
      request: flat(rq),
      stored: flat(st),
      // 요청에 없는데 저장본에만 있는 값(전표번호 등)은 ERP 발급 필드
      result:
        rq == null && st != null
          ? "ERP 발급"
          : st == null
            ? "누락"
            : String(st) === String(rq)
              ? "일치"
              : "불일치",
    });
  }
  const reqLines = (
    Array.isArray(req.lines) ? req.lines : []
  ) as { sku?: string; qty?: number; unitCost?: number; amount?: number }[];
  const stLines = (
    stored && Array.isArray(stored.lines) ? stored.lines : []
  ) as { sku?: string; qty?: number; unitCost?: number; amount?: number }[];
  for (const l of reqLines) {
    const st = stLines.find((x) => x.sku === l.sku);
    for (const key of ["qty", "unitCost", "amount"] as const) {
      rows.push({
        field: `${l.sku}.${key}`,
        request: flat(l[key]),
        stored: flat(st?.[key]),
        result:
          !st || st[key] == null
            ? "누락"
            : String(st[key]) === String(l[key])
              ? "일치"
              : "불일치",
      });
    }
  }
  return rows;
}

// ── 대기 작업 목록 ──

export interface PendingItem {
  orderId: string;
  orderNo: string | null;
  status: OrderStatus;
  failedStep: string | null;
  lastError: string | null;
  rejectReason: string | null;
  awaiting: DemoAwaiting | null;
  createdAt: Date;
  /** 비대상 수동 발주 여부 — order.judged 감사의 manualNonTarget */
  manualNonTarget: boolean;
  /** 결재 카드에 표시할 첨부 파일 메타 (이름·크기·해시) */
  attachments: {
    fileName: string;
    sizeKb: number;
    sha256_12: string;
    kind: string;
  }[];
}

const PENDING_STATUSES: OrderStatus[] = [
  "PENDING_CONFIRM",
  "ERP_REGISTERING",
  "ERP_VERIFICATION_FAILED",
  "APPROVAL_DRAFTED",
  "APPROVAL_IN_PROGRESS",
  "APPROVAL_REJECTED",
  "MAIL_PENDING",
  "PI_WAITING",
  "SEAL_DRAFTED",
  "SEAL_IN_PROGRESS",
  "SEAL_REJECTED",
  "ADVANCE_DRAFTED",
  "ADVANCE_IN_PROGRESS",
  "ADVANCE_REJECTED",
];

/** 결재 대기·실패 재실행 대기 건 — "사람 손이 필요한" 발주만.
 *  storage를 넘기면 결재 카드용 첨부 메타(크기·해시)도 함께 계산한다 */
export async function pendingWork(
  db: DbLike,
  storage?: FileStorage,
): Promise<PendingItem[]> {
  // 상태 필터를 먼저 SQL에서 적용 — 최근 완료 건에 대기 건이 밀리지 않게
  const rows = await db
    .select()
    .from(schema.purchaseOrders)
    .innerJoin(
      schema.factories,
      eq(schema.purchaseOrders.factoryId, schema.factories.id),
    )
    .where(
      sql`${schema.factories.code} in ('DEMOF','DEMOC')
        and (${schema.purchaseOrders.status} = any(${sql.raw(`'{${PENDING_STATUSES.join(",")}}'`)})
          or ${schema.purchaseOrders.failedStep} is not null)`,
    )
    .orderBy(desc(schema.purchaseOrders.createdAt))
    .limit(20);
  // 비대상 수동 발주 플래그를 한 번의 쿼리로 가져온다
  const judgedRows = rows.length
    ? await db
        .select({
          orderId: schema.auditLogs.orderId,
          detail: schema.auditLogs.detail,
        })
        .from(schema.auditLogs)
        .where(
          and(
            inArray(
              schema.auditLogs.orderId,
              rows.map((r) => r.purchase_orders.id),
            ),
            eq(schema.auditLogs.action, "order.judged"),
          ),
        )
    : [];
  const manualSet = new Set(
    judgedRows
      .filter(
        (r) =>
          (r.detail as { manualNonTarget?: boolean } | null)?.manualNonTarget,
      )
      .map((r) => r.orderId),
  );

  const out: PendingItem[] = [];
  for (const { purchase_orders: o } of rows) {
    const st = o.status as OrderStatus;
    const needsWork = PENDING_STATUSES.includes(st) || o.failedStep != null;
    if (!needsWork) continue;
    // 취소·종결 건은 조치 대상이 아니다 — 실패 단계가 남아 있어도 제외
    if (st === "CANCELED" || st === "CLOSED") continue;
    // 반려 사유는 approval.rejected 감사의 최신 reason
    let rejectReason: string | null = null;
    if (st.endsWith("_REJECTED")) {
      const [rej] = await db
        .select({ detail: schema.auditLogs.detail })
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.orderId, o.id),
            eq(schema.auditLogs.action, "approval.rejected"),
          ),
        )
        .orderBy(desc(schema.auditLogs.createdAt))
        .limit(1);
      rejectReason =
        (rej?.detail as { reason?: string } | null)?.reason ?? null;
    }
    const docType = AWAITING_DOC[st];
    let awaiting: PendingItem["awaiting"] = null;
    if (docType) {
      const [att] = await db
        .select()
        .from(schema.approvalAttempts)
        .where(
          and(
            eq(schema.approvalAttempts.orderId, o.id),
            eq(schema.approvalAttempts.docType, docType),
          ),
        )
        .orderBy(desc(schema.approvalAttempts.attemptNo))
        .limit(1);
      if (att?.approvalId && !st.endsWith("_REJECTED")) {
        awaiting = {
          docType,
          approvalId: att.approvalId,
          popupUrl: att.popupUrl,
          attemptNo: att.attemptNo,
          attemptStatus: att.status,
        };
      }
    }
    // 첨부 메타 — 결재 카드에 파일명·크기·해시를 표시한다 (저장소 있을 때만)
    const attachments: PendingItem["attachments"] = [];
    if (storage) {
      const files = await db
        .select()
        .from(schema.orderFiles)
        .where(eq(schema.orderFiles.orderId, o.id));
      for (const f of files) {
        const meta = await fileMeta(storage, f);
        if (meta) {
          attachments.push({
            fileName: meta.fileName,
            sizeKb: meta.sizeKb,
            sha256_12: meta.sha256_12,
            kind: f.kind,
          });
        }
      }
    }
    out.push({
      orderId: o.id,
      orderNo: o.orderNo,
      status: st,
      failedStep: o.failedStep,
      // API 응답 단계에서도 정제 — JSON을 직접 읽는 호출자에게도 원문 미노출
      lastError: o.lastError ? sanitizeError(o.lastError) : null,
      rejectReason,
      awaiting,
      createdAt: o.createdAt,
      manualNonTarget: manualSet.has(o.id),
      attachments,
    });
  }
  return out;
}

const AWAITING_DOC: Partial<Record<OrderStatus, "order" | "pi_seal" | "advance">> = {
  APPROVAL_DRAFTED: "order",
  APPROVAL_IN_PROGRESS: "order",
  APPROVAL_REJECTED: "order",
  SEAL_DRAFTED: "pi_seal",
  SEAL_IN_PROGRESS: "pi_seal",
  SEAL_REJECTED: "pi_seal",
  ADVANCE_DRAFTED: "advance",
  ADVANCE_IN_PROGRESS: "advance",
  ADVANCE_REJECTED: "advance",
};

// ── 기준정보 ──

export async function masterData(db: DbLike) {
  const [factories, warehouses, items] = await Promise.all([
    // 과거 실행 잔재(공장 수백 개)가 있을 수 있어 데모 코드만 본다
    db
      .select()
      .from(schema.factories)
      .where(sql`${schema.factories.code} in ('DEMOF','DEMOC')`)
      .orderBy(schema.factories.code),
    db
      .select()
      .from(schema.warehouses)
      .where(
        sql`${schema.warehouses.code} in ('WH-HCM','WH-SZX','WH-RTN')`,
      )
      .orderBy(schema.warehouses.code),
    db
      .select({ item: schema.items, factory: schema.factories })
      .from(schema.items)
      .innerJoin(schema.factories, eq(schema.items.factoryId, schema.factories.id))
      .where(sql`${schema.items.sku} ~ '^DEMO-[0-9]{2}$'`)
      .orderBy(schema.items.sku),
  ]);
  return {
    factories,
    warehouses,
    items: items.map((r) => ({ ...r.item, factoryCode: r.factory.code })),
  };
}

// ── 재고 역산·판매 대사 ──

export interface ReconcileView {
  importId: string | null;
  fileName: string | null;
  periodMonth: string | null;
  window: { from: string; to: string };
  /** 일별 원자료 — 스냅샷의 재고+입고예정 합 (역산의 입력) */
  daily: {
    sku: string;
    baseDate: string;
    qty: number;
  }[];
  rows: {
    sku: string;
    name: string;
    excelQty: number;
    derivedQty: number;
    diff: number;
    diffPct: number;
    flagged: boolean;
    incomplete: boolean;
    reason: string;
  }[];
}

export async function reconcileView(db: DbLike): Promise<ReconcileView> {
  const [imp] = await db
    .select()
    .from(schema.salesImports)
    .orderBy(desc(schema.salesImports.createdAt))
    .limit(1);
  const window = await snapshotWindow(db);
  if (!imp) {
    return {
      importId: null,
      fileName: null,
      periodMonth: null,
      window,
      daily: [],
      rows: [],
    };
  }
  const rows = await reconcileImport(db, imp.id, {
    from: window.from,
    to: window.to,
  });
  // 일별 원자료 — 데모 품목의 창별 스냅샷 합계를 날짜별로 펼친다
  const dailyRaw = await db
    .select({
      sku: schema.items.sku,
      baseDate: schema.inventorySnapshots.baseDate,
      qty: schema.inventorySnapshots.qty,
    })
    .from(schema.inventorySnapshots)
    .innerJoin(
      schema.items,
      eq(schema.inventorySnapshots.itemId, schema.items.id),
    )
    .where(
      and(
        sql`${schema.items.sku} ~ '^DEMO-[0-9]{2}$'`,
        sql`${schema.inventorySnapshots.baseDate} >= ${window.from}`,
        sql`${schema.inventorySnapshots.baseDate} <= ${window.to}`,
      ),
    )
    .orderBy(asc(schema.items.sku), asc(schema.inventorySnapshots.baseDate));
  const names = new Map(
    (
      await db
        .select({ id: schema.items.id, name: schema.items.name })
        .from(schema.items)
    ).map((i) => [i.id, i.name]),
  );
  // 엑셀 라인은 월 수량 — 7일 창 역산값을 월 환산(×30/관측일수)해 같은
  // 기간 단위로 대조한다. 환산 없이 비교하면 정상 품목도 차이로 뜬다.
  const days = Math.max(
    1,
    Math.round(
      (Date.parse(`${window.to}T00:00:00Z`) -
        Date.parse(`${window.from}T00:00:00Z`)) /
        86_400_000,
    ),
  );
  const dailyMap = new Map<string, number>();
  for (const d of dailyRaw) {
    dailyMap.set(`${d.sku}|${d.baseDate}`, (dailyMap.get(`${d.sku}|${d.baseDate}`) ?? 0) + d.qty);
  }
  return {
    importId: imp.id,
    fileName: imp.fileName,
    periodMonth: imp.periodMonth,
    window,
    daily: [...dailyMap].map(([k, qty]) => {
      const [sku, baseDate] = k.split("|");
      return { sku, baseDate, qty };
    }),
    rows: rows.map((r) => {
      const derivedMonthly = Math.round((r.derivedQty * 30) / days);
      const diff = r.excelQty - derivedMonthly;
      const diffPct = derivedMonthly === 0 ? (r.excelQty ? 1 : 0) : diff / derivedMonthly;
      const flagged = Math.abs(diffPct) > 0.1;
      return {
        sku: r.sku,
        name: names.get(r.itemId) ?? "",
        excelQty: r.excelQty,
        derivedQty: derivedMonthly,
        diff,
        diffPct,
        flagged,
        incomplete: r.incomplete,
        reason: flagged
          ? "엑셀 수량과 역산값이 크게 다름"
          : r.incomplete
            ? "스냅샷 공백 — 역산 불완전"
            : "",
      };
    }),
  };
}

// ── 외부 호출 이력 ──

export async function recentCalls(db: DbLike, orderId?: string) {
  const DEMO_SCOPE = sql`${schema.externalCalls.orderId} in (select po.id from purchase_orders po join factories f on po.factory_id = f.id where f.code in ('DEMOF','DEMOC'))`;
  const q = db
    .select()
    .from(schema.externalCalls)
    .orderBy(desc(schema.externalCalls.createdAt))
    .limit(50);
  // orderId를 줘도 데모 공장 스코프는 유지 — 비데모 건 호출 이력은 보이지 않는다
  return orderId
    ? q.where(and(eq(schema.externalCalls.orderId, orderId), DEMO_SCOPE))
    : q.where(DEMO_SCOPE);
}
