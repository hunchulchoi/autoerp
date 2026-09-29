import {
  pgTable,
  uuid,
  text,
  integer,
  numeric,
  boolean,
  date,
  timestamp,
  jsonb,
  index,
  unique,
  uniqueIndex,
  primaryKey,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { ORDER_STATUSES, FAILED_STEPS } from "../lib/order-state";
import { AUDIT_ACTIONS } from "../lib/audit-actions";

/** 데모 역할: 발주담당 / 영업 / 원가열람 관리자 (공고: 원가는 제한 인원만) */
export const USER_ROLES = ["order_manager", "sales", "cost_admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  role: text("role", { enum: USER_ROLES }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** 해외 공장 (거래처). 공장별 선금 비율·선금일은 선금 요청 분산에 사용 */
export const factories = pgTable(
  "factories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    contactEmail: text("contact_email").notNull(),
    advanceRatio: numeric("advance_ratio", { mode: "number" })
      .notNull()
      .default(0),
    advanceDays: integer("advance_days").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    // 입력 검증(0~1·0 이상)과 같은 범위를 DB에서도 강제 — 직접 SQL로
    // 들어온 음수·초과 비율이 음수/과다 선금을 만들지 못하게 한다
    check(
      "factories_advance_ratio_chk",
      sql.raw("advance_ratio >= 0 and advance_ratio <= 1"),
    ),
    check(
      "factories_advance_days_chk",
      sql.raw("advance_days >= 0"),
    ),
  ],
);

/** 창고. 가용재고 산정에 포함할지 기준정보로 관리 */
export const warehouses = pgTable("warehouses", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  includeInAvailable: boolean("include_in_available").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** 품목 기준정보: 가산지수·최소발주수량·발주단위·소속 공장·원가 */
export const items = pgTable("items", {
  id: uuid("id").primaryKey().defaultRandom(),
  sku: text("sku").notNull().unique(),
  name: text("name").notNull(),
  factoryId: uuid("factory_id")
    .notNull()
    .references(() => factories.id),
  coefficient: numeric("coefficient", { mode: "number" }).notNull().default(1),
  minOrderQty: integer("min_order_qty").notNull().default(1),
  orderUnit: integer("order_unit").notNull().default(1),
  /** 입고 창고 — ERP 전표 warehouseCode의 근거 */
  warehouseId: uuid("warehouse_id").references(() => warehouses.id),
  unitCost: numeric("unit_cost", { mode: "number" }).notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** 일별 재고 이력 — 출고량 역산(월평균 판매량)의 원천 */
export const inventorySnapshots = pgTable(
  "inventory_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id),
    warehouseId: uuid("warehouse_id")
      .notNull()
      .references(() => warehouses.id),
    baseDate: date("base_date").notNull(),
    qty: integer("qty").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("inventory_snapshots_item_wh_date_uq").on(
      t.itemId,
      t.warehouseId,
      t.baseDate,
    ),
    index("inventory_snapshots_base_date_idx").on(t.baseDate),
  ],
);

/** 월 1회 업로드하는 판매현황 엑셀 (역산값과 대조) */
export const salesImports = pgTable("sales_imports", {
  id: uuid("id").primaryKey().defaultRandom(),
  fileName: text("file_name").notNull(),
  periodMonth: text("period_month").notNull(), // yyyy-MM
  uploadedBy: uuid("uploaded_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const salesImportLines = pgTable(
  "sales_import_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    importId: uuid("import_id")
      .notNull()
      .references(() => salesImports.id, { onDelete: "cascade" }),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id),
    qty: integer("qty").notNull(),
  },
  (t) => [index("sales_import_lines_import_idx").on(t.importId)],
);

/** 발주번호 순번 원자 채번용 (factory+date 단위) */
export const orderNumberSequences = pgTable(
  "order_number_sequences",
  {
    factoryId: uuid("factory_id")
      .notNull()
      .references(() => factories.id),
    orderDate: date("order_date").notNull(),
    lastSeq: integer("last_seq").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.factoryId, t.orderDate] })],
);

export const purchaseOrders = pgTable(
  "purchase_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** 확인 시점에 원자 채번. 확인 전에는 NULL */
    orderNo: text("order_no").unique(),
    factoryId: uuid("factory_id")
      .notNull()
      .references(() => factories.id),
    orderDate: date("order_date").notNull(),
    status: text("status", { enum: ORDER_STATUSES }).notNull().default("DRAFT"),
    /** 멈춘 단계 보존 — 재실행은 이 단계부터 */
    failedStep: text("failed_step", { enum: FAILED_STEPS }),
    lastError: text("last_error"),
    confirmedBy: uuid("confirmed_by").references(() => users.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    /** 이카운트 전표번호 — 등록 성공 후 재조회 대조의 기준 */
    slipNo: text("slip_no"),
    /** 등록 시점에 보낸 전표 요청 DTO 스냅샷 — 재조회 대조는 이 원본 기준 */
    slipRequest: jsonb("slip_request"),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    /** 발주서 양식 필드: 입고 창고·납기 요청일·통화·총액 (인쇄 양식 확정 전 가정) */
    warehouseId: uuid("warehouse_id").references(() => warehouses.id),
    deliveryDate: date("delivery_date"),
    currency: text("currency"),
    totalAmount: numeric("total_amount", { mode: "number" }),
    /** 선금: 공장 비율로 산출한 요청액과 일 4건 분산으로 배정된 요청일 */
    advanceAmount: numeric("advance_amount", { mode: "number" }),
    advanceRequestDate: date("advance_request_date"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("purchase_orders_status_idx").on(t.status),
    index("purchase_orders_factory_date_idx").on(t.factoryId, t.orderDate),
  ],
);

/** 판정 근거를 그대로 보존하는 발주 라인 (가용재고+기발주-월평균x가산지수) */
export const orderLines = pgTable(
  "order_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => purchaseOrders.id, { onDelete: "cascade" }),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id),
    availableQty: integer("available_qty").notNull(),
    openOrderQty: integer("open_order_qty").notNull().default(0),
    monthlyAvgSales: numeric("monthly_avg_sales", { mode: "number" }).notNull(),
    coefficient: numeric("coefficient", { mode: "number" }).notNull(),
    /** 엑셀 판정 기준 수량 — 덮어쓰기 금지, 읽기 전용 */
    baseQty: integer("base_qty").notNull(),
    /** 담당자 가산분(프로모션 반영). 기준 수량과 별도 입력 */
    adjustmentQty: integer("adjustment_qty").notNull().default(0),
    finalQty: integer("final_qty").notNull(),
    unitCost: numeric("unit_cost", { mode: "number" }).notNull().default(0),
    lineAmount: numeric("line_amount", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("order_lines_order_idx").on(t.orderId)],
);

/** 영업팀 ↔ 발주담당 프로모션 반영 협의 (메일 협의 대체) */
export const PROMOTION_STATUSES = [
  "requested",
  "accepted",
  "rejected",
] as const;
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];

export const promotionRequests = pgTable("promotion_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** 라인이 재생성돼도 발주 건 추적이 끊기지 않도록 orderId도 직접 보관 */
  orderId: uuid("order_id").references(() => purchaseOrders.id, {
    onDelete: "set null",
  }),
  orderLineId: uuid("order_line_id").references(() => orderLines.id, {
    onDelete: "set null",
  }),
  itemId: uuid("item_id")
    .notNull()
    .references(() => items.id),
  requestedBy: uuid("requested_by")
    .notNull()
    .references(() => users.id),
  qty: integer("qty").notNull(),
  message: text("message").notNull().default(""),
  status: text("status", { enum: PROMOTION_STATUSES })
    .notNull()
    .default("requested"),
  respondedBy: uuid("responded_by").references(() => users.id),
  responseNote: text("response_note"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  respondedAt: timestamp("responded_at", { withTimezone: true }),
});

/** 전자결재 기안 3종: 발주 품의 / PI 명판 날인 / 선금 지급 요청 */
export const APPROVAL_DOC_TYPES = ["order", "pi_seal", "advance"] as const;
export type ApprovalDocType = (typeof APPROVAL_DOC_TYPES)[number];

export const APPROVAL_ATTEMPT_STATUSES = [
  "drafted", // 기안 생성, 담당자 상신 대기
  "in_progress",
  "approved",
  "rejected",
  "canceled",
  "deleted",
] as const;

export const approvalAttempts = pgTable(
  "approval_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => purchaseOrders.id, { onDelete: "cascade" }),
    docType: text("doc_type", { enum: APPROVAL_DOC_TYPES }).notNull(),
    attemptNo: integer("attempt_no").notNull().default(1),
    approvalId: text("approval_id"),
    approvalKey: text("approval_key"),
    /** 기안 팝업(mock login_url) — 멱등 재호출 시 같은 URL을 돌려준다 */
    popupUrl: text("popup_url"),
    /** 콜백 state payload 난수·만료 — HMAC·만료·발주 연결 검증의 기준.
     *  시도 행은 기안 호출 전에 선커밋되므로 항상 채워진다 */
    stateNonce: text("state_nonce").notNull(),
    stateExpiresAt: timestamp("state_expires_at", { withTimezone: true }).notNull(),
    /** 진행 중인 기안 호출의 리스 — 이 시각 전까지 다른 호출은 같은 시도를
     *  재개하지 않고 완료를 기다린다(멱등키 미지원 서버의 이중 기안 방지).
     *  호출 실패·완료 시 해제(NULL), 크래시 시 만료까지 대기 후 재개 */
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    /** 리스 소유자 토큰 — 리스 만료 후 다른 호출이 시도를 인계받으면 새 토큰을
     *  쓴다. 늦게 실패한 이전 호출이 인계된 리스를 해제·오염시키지 않게 한다 */
    leaseToken: text("lease_token"),
    /** 마지막 기안 호출의 오류 — 결과 불명 실패를 대기자에게 전파해 자동
     *  재전송을 막는다(비멱등 POST는 재시도 주체가 사람이어야 한다) */
    lastError: text("last_error"),
    /** 기안 요청 스냅샷(subject·contents·첨부 파일 참조) — 크래시 후
     *  재개·인계 시 같은 멱등키로 보내는 본문이 중간 수정으로 달라지지
     *  않게, claim 시점의 요청을 보존한다 */
    requestSnapshot: jsonb("request_snapshot"),
    status: text("status", { enum: APPROVAL_ATTEMPT_STATUSES }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("approval_attempts_order_idx").on(t.orderId),
    uniqueIndex("approval_attempts_order_doc_attempt_uq").on(
      t.orderId,
      t.docType,
      t.attemptNo,
    ),
  ],
);

/**
 * 결재 콜백 이벤트 이력.
 * 하나의 기안에 상신·승인·반려 등 콜백이 여러 번 오므로
 * '일회성'은 (기안, 이벤트) 단위로 적용한다 — 같은 이벤트의 재전송만 차단.
 */
export const CALLBACK_EVENTS = [
  "progress",
  "complete",
  "rejected",
  "canceled",
  "deleted",
] as const;
export type CallbackEvent = (typeof CALLBACK_EVENTS)[number];

export const approvalCallbackEvents = pgTable(
  "approval_callback_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    approvalAttemptId: uuid("approval_attempt_id")
      .notNull()
      .references(() => approvalAttempts.id, { onDelete: "cascade" }),
    event: text("event", { enum: CALLBACK_EVENTS }).notNull(),
    requestHash: text("request_hash"),
    payload: jsonb("payload"),
    /** 재조회 대조·전이까지 끝난 시각 — NULL이면 아직 검증 중이거나
     *  실패로 재처리 대상이다. 재전송은 이 값이 있을 때만 dedup 성공을
     *  반환한다(검증 중 재전송이 거짓 성공을 받는 걸 막는다) */
    processedAt: timestamp("processed_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("approval_callback_events_attempt_event_uq").on(
      t.approvalAttemptId,
      t.event,
    ),
  ],
);

export const EXTERNAL_PROVIDERS = ["ecount", "hiworks"] as const;
export type ExternalProvider = (typeof EXTERNAL_PROVIDERS)[number];

export const EXTERNAL_CALL_RESULTS = [
  "success",
  "timeout",
  "http_4xx",
  "http_5xx",
  "auth_error",
  "field_mismatch",
] as const;
export type ExternalCallResult = (typeof EXTERNAL_CALL_RESULTS)[number];

/** 모든 외부 호출 이력: correlationId/idempotencyKey/요청·응답 요약/시도 횟수 */
export const externalCalls = pgTable(
  "external_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id").references(() => purchaseOrders.id, {
      onDelete: "set null",
    }),
    provider: text("provider", { enum: EXTERNAL_PROVIDERS }).notNull(),
    operation: text("operation").notNull(),
    correlationId: text("correlation_id").notNull(),
    idempotencyKey: text("idempotency_key"),
    requestSummary: jsonb("request_summary"),
    responseSummary: jsonb("response_summary"),
    attempt: integer("attempt").notNull().default(1),
    externalId: text("external_id"),
    result: text("result", { enum: EXTERNAL_CALL_RESULTS }),
    /** 실제 HTTP 상태 코드 (Mock 포함) */
    statusCode: integer("status_code"),
    /** 호출 소요 시간 ms — 어댑터가 실측해 기록 */
    durationMs: integer("duration_ms"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("external_calls_order_idx").on(t.orderId),
    index("external_calls_correlation_idx").on(t.correlationId),
    index("external_calls_idem_idx").on(t.idempotencyKey),
  ],
);

/** 건별 감사 로그: 판정 근거, 수량 조정, ERP 등록, 결재 진행, 재시도 */
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // 감사 이력 추적성 보존: 발주·사용자 삭제로 연결이 끊기지 않도록 restrict
    orderId: uuid("order_id").references(() => purchaseOrders.id, {
      onDelete: "restrict",
    }),
    actorId: uuid("actor_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    action: text("action", { enum: AUDIT_ACTIONS }).notNull(),
    detail: jsonb("detail"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // 건별 타임라인 조회: WHERE order_id = ? ORDER BY created_at
    index("audit_logs_order_created_idx").on(t.orderId, t.createdAt),
    // 감사 중복 검사·고아 추적: WHERE order_id = ? AND action = ?
    index("audit_logs_order_action_idx").on(t.orderId, t.action),
    check(
      "audit_logs_action_chk",
      sql.raw(
        `action = any(array[${AUDIT_ACTIONS.map((a) => `'${a}'`).join(",")}])`,
      ),
    ),
  ],
);

/** 공장 발주 메일 발송 이력 — 비즈니스 엔티티 (external_calls는 원시 호출 로그) */
/** sending = POST 전 커밋된 발송 클레임 — finalize가 success/failed로 확정 */
export const MAIL_SEND_RESULTS = ["sending", "success", "failed"] as const;

export const mailSends = pgTable(
  "mail_sends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => purchaseOrders.id, { onDelete: "cascade" }),
    toAddress: text("to_address").notNull(),
    cc: text("cc"),
    subject: text("subject").notNull(),
    /** 첨부 대신 본문에 넣는 만료형 PDF 다운로드 링크 */
    downloadLink: text("download_link"),
    linkExpiresAt: timestamp("link_expires_at", { withTimezone: true }),
    result: text("result", { enum: MAIL_SEND_RESULTS }).notNull(),
    error: text("error"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("mail_sends_order_idx").on(t.orderId)],
);

/** 선금 지급 요청일 분산 — 같은 날 해외 송금 요청 4건 한도 카운터 */
export const advanceRequestDates = pgTable(
  "advance_request_dates",
  {
    requestDate: date("request_date").primaryKey(),
    usedCount: integer("used_count").notNull().default(0),
  },
  () => [
    // 앱의 WHERE used_count < 4와 같은 범위를 DB에서도 강제 — 직접 SQL로
    // 들어온 초과치가 하루 송금 한도를 깨지 못하게 한다
    check(
      "advance_request_dates_used_count_chk",
      sql.raw("used_count >= 0 and used_count <= 4"),
    ),
  ],
);

/** 발주 건에 연결되는 파일(PDF 발주서, PI 등) — S3 키만 보관 */
export const ORDER_FILE_KINDS = ["order_pdf", "pi", "other"] as const;
export type OrderFileKind = (typeof ORDER_FILE_KINDS)[number];

export const orderFiles = pgTable(
  "order_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => purchaseOrders.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ORDER_FILE_KINDS }).notNull(),
    s3Key: text("s3_key").notNull(),
    fileName: text("file_name").notNull(),
    /** 만료형 다운로드 링크의 만료 시각 (메일 링크용) */
    linkExpiresAt: timestamp("link_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("order_files_order_idx").on(t.orderId),
    // 발주서 PDF는 건당 1종 — pi/other는 다건 허용이므로 부분 유니크
    uniqueIndex("order_files_order_pdf_uniq")
      .on(t.orderId, t.kind)
      .where(sql`kind = 'order_pdf'`),
  ],
);
