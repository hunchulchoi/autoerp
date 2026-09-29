/**
 * 데모 엔진 — 발주 건을 상태 머신의 "다음 대기 지점"까지 진행시키는
 * 재개 가능한 실행체. 결재 단계(*_DRAFTED)에서 멈춰 사용자 승인·반려를
 * 기다리는 것이 기본이고, autoApprove 시연만 끝까지 자동 통과한다.
 *
 * 외부 시스템은 fetch 수준 Mock — 어댑터의 인증·external_calls 기록·
 * 응답 파싱은 실제 경로를 타고 네트워크만 대체한다. Mock 상태
 * (결재 문서 상태·전표 저장소·오류 주입 플래그)는 모듈 레벨 맵으로
 * 유지해 요청 간·재시작 없이 공유된다.
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { schema, type Db } from "../db";
import { confirmOrder, registerSlip } from "./order-register";
import { verifySlip } from "./order-verify";
import { generateOrderPdf, type FileStorage } from "./order-pdf";
import {
  buildApprovalState,
  draftApproval,
  type ApprovalDraftOptions,
} from "./approval-draft";
import type { ApprovalDocType } from "../db/schema";
import {
  handleApprovalCallback,
  type CallbackQuery,
} from "./approval-callback";
import { sendFactoryMail } from "./factory-mail";
import { sanitizeError } from "./error-text";
import { localizeQtyErrors } from "./order-judgment";
import { ingestPiMail } from "./pi-receive";
import { HiworksAdapter } from "./hiworks";
import { EcountAdapter } from "./ecount";
import { getOpenOrderQty, judge } from "./order-judgment";
import { getAvailableStock } from "./master-data";
import { deriveSales } from "./sales";
import { recordAudit } from "./audit";
import { ensureDemoSeed, kstToday } from "./demo-seed";
import type { OrderStatus } from "./order-state";
import PDFDocument from "pdfkit";

export interface DemoStep {
  label: string;
  detail: string;
}

type DbLike = Pick<Db, "select" | "update" | "insert" | "transaction">;

const SECRET = process.env.DEMO_CALLBACK_SECRET || "demo-state-secret";
/** 메일 다운로드 링크 서명 키 — /files/[id] route가 같은 키로 검증한다 */
const LINK_SECRET = process.env.DEMO_LINK_SECRET || "demo-state-secret";
const PI_INBOX = "pi@autoerp.demo";
const DEMO_MANAGER_EMAIL = "demo-manager@demo.local";

export type DemoScenario =
  | "normal"
  | "erp_before_confirm" // 담당자 확인 전 ERP 등록 시도 → 차단
  | "verify_mismatch" // 전표 재조회 필드 불일치 → ERP_VERIFICATION_FAILED
  | "hmac_fail" // 결재 콜백 HMAC 위변조 → 콜백 거부
  | "mail_fail"; // 공장 메일 발송 실패 → MAIL_SEND failedStep

// ── Mock 상태 저장소 (프로세스 수명 동안 유지 — 데모 용도) ──
const docStatus = new Map<string, string>();
const slipStore = new Map<string, Record<string, unknown>>();
const slipByIdem = new Map<string, string>();
/** 일회성 오류 주입 플래그 — 발화하면 소비된다 (재실행 시 정상 경로) */
const failFlags = new Map<string, Set<DemoScenario>>();

const consumeFlag = (orderId: string, flag: DemoScenario) => {
  const set = failFlags.get(orderId);
  if (!set?.has(flag)) return false;
  set.delete(flag);
  return true;
};

/** Mock 저장소 초기화 — 데모 리셋 시 호출 (DB 건은 유지, Mock 문서·전표 비움) */
export function resetDemoMocks(): void {
  docStatus.clear();
  slipStore.clear();
  slipByIdem.clear();
  failFlags.clear();
}

/** Mock 결재 문서 상태 조회 — /mock/hiworks/approval 페이지용 */
export function mockDocStatus(approvalId: string): string | undefined {
  return docStatus.get(approvalId);
};

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** 하이웍스 Mock — 문서 상태는 docStatus 맵, 메일 실패는 failFlags로 주입.
 *  기안 URL은 문서별 앱 내부 Mock 결재 페이지를 가리킨다(실제로 열림). */
function mockHiworks(db: DbLike, orderId: string, publicBaseUrl: string) {
  return new HiworksAdapter(
    {
      baseUrl: "http://mock.test/hiworks",
      accessToken: "hw-token",
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        const path = String(u).split("?")[0];
        const auth = (init?.headers as Record<string, string>)?.authorization;
        if (auth !== "Bearer hw-token")
          return jsonRes({ error: "unauthorized" }, 401);
        if (path.includes("/mail/send")) {
          if (consumeFlag(orderId, "mail_fail")) {
            return jsonRes({ error: "mail gateway error" }, 500);
          }
          const to = JSON.parse(String(init?.body ?? "{}")).to as string;
          return jsonRes({ delivered: [to], rejected: [] });
        }
        if (path.includes("/notify")) return jsonRes({ ok: true });
        if (init?.method === "GET" && path.includes("/approval/documents/")) {
          const id = decodeURIComponent(path.split("/approval/documents/")[1]);
          return jsonRes({
            approval_id: id,
            status: docStatus.get(id) ?? "progress",
          });
        }
        if (init?.method === "POST" && path.endsWith("/approval/documents")) {
          const id = `AID-DEMO-${randomUUID().slice(0, 8)}`;
          // 새 문서는 기안(drafted) 상태 — 상신(상신자 버튼)을 거쳐야 결재 진행
          docStatus.set(id, "drafted");
          return jsonRes({
            approval_key: `KEY-${id}`,
            approval_id: id,
            login_url: `${publicBaseUrl}/mock/hiworks/approval/${id}`,
          });
        }
        return jsonRes({ error: "unexpected" }, 404);
      }) as typeof fetch,
      retry: { maxAttempts: 1 },
    },
    db,
  );
}

/** 이카운트 Mock — 전표번호는 멱등키에서 유도해 건별 고유값, 재조회 불일치 주입 */
function mockEcount(db: DbLike, orderId: string) {
  return new EcountAdapter(
    {
      baseUrl: "http://mock.test/ecount",
      companyId: "DEMOCO",
      userId: "demo",
      apiKey: "demo-key",
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        const path = String(u).split("?")[0];
        if (path.endsWith("/auth/zone")) return jsonRes({ Data: { ZONE: "AA" } });
        if (path.endsWith("/auth/login"))
          return jsonRes({ Data: { SESSION_ID: "SES-DEMO" } });
        const session = new URL(String(u)).searchParams.get("session_id");
        if (session !== "SES-DEMO")
          return jsonRes({ error: "session_expired" }, 401);
        if (init?.method === "POST" && path.endsWith("/purchase-orders")) {
          const dto = JSON.parse(String(init.body)) as Record<string, unknown>;
          const idem = String(dto.idempotencyKey);
          const existing = slipByIdem.get(idem);
          // 같은 멱등키의 재등록은 새 전표를 만들지 않는다
          if (existing) return jsonRes({ Data: { SLIP_NO: existing } });
          const slipNo = `SLIP-${idem.replace(/-/g, "").slice(0, 12).toUpperCase()}`;
          slipStore.set(
            slipNo,
            JSON.parse(JSON.stringify(dto)) as Record<string, unknown>,
          );
          slipByIdem.set(idem, slipNo);
          return jsonRes({ Data: { SLIP_NO: slipNo } });
        }
        if (init?.method === "GET" && path.includes("/purchase-orders/")) {
          const slipNo = decodeURIComponent(
            path.split("/purchase-orders/")[1],
          );
          let stored = slipStore.get(slipNo);
          if (!stored) {
            // 프로세스 재시작으로 Mock 저장소가 날아가도 DB의 요청 스냅샷
            // (slipRequest)으로 저장본을 복원해 재검증이 이어지게 한다
            const [ord] = await db
              .select({ slipRequest: schema.purchaseOrders.slipRequest })
              .from(schema.purchaseOrders)
              .where(eq(schema.purchaseOrders.slipNo, slipNo));
            if (ord?.slipRequest) {
              stored = ord.slipRequest as Record<string, unknown>;
              slipStore.set(slipNo, stored);
            }
          }
          if (!stored) return jsonRes({ error: "not found" }, 404);
          const data = { ...stored, slipNo } as Record<string, unknown>;
          if (consumeFlag(orderId, "verify_mismatch")) {
            // 재조회 불일치 주입 — 저장본에서 총액 필드를 누락시킨다
            delete data.totalAmount;
          }
          return jsonRes({ Data: data });
        }
        return jsonRes({ error: "unexpected" }, 404);
      }) as typeof fetch,
      sessionTtlMs: 60_000,
      retry: { maxAttempts: 1 },
    },
    db,
  );
}

// ── 공통 조회 ──

const getOrder = (db: DbLike, id: string) =>
  db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.id, id))
    .then((r) => r[0]);

/** 데모 경로는 데모 공장(DEMOF·DEMOC) 발주만 조작 가능 — 일반 건 ID는 거부 */
export async function assertDemoOrder(
  db: DbLike,
  orderId: string,
): Promise<void> {
  const [row] = await db
    .select({ code: schema.factories.code })
    .from(schema.purchaseOrders)
    .innerJoin(
      schema.factories,
      eq(schema.purchaseOrders.factoryId, schema.factories.id),
    )
    .where(eq(schema.purchaseOrders.id, orderId));
  if (!row) throw new Error(`order not found: ${orderId}`);
  if (row.code !== "DEMOF" && row.code !== "DEMOC") {
    throw new Error("데모 발주(DEMOF·DEMOC) 건만 조작할 수 있습니다");
  }
}

const getManager = (db: DbLike) =>
  db
    .select()
    .from(schema.users)
    .where(eq(schema.users.email, DEMO_MANAGER_EMAIL))
    .then((r) => r[0]);

const latestAttempt = (
  db: DbLike,
  orderId: string,
  docType: ApprovalDocType,
) =>
  db
    .select()
    .from(schema.approvalAttempts)
    .where(
      and(
        eq(schema.approvalAttempts.orderId, orderId),
        eq(schema.approvalAttempts.docType, docType),
      ),
    )
    .orderBy(desc(schema.approvalAttempts.attemptNo))
    .limit(1)
    .then((r) => r[0]);

const DRAFTED_DOC: Partial<Record<OrderStatus, ApprovalDocType>> = {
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

export interface DemoAwaiting {
  docType: ApprovalDocType;
  approvalId: string;
  popupUrl: string | null;
  attemptNo: number;
  /** 시도 상태 — drafted면 상신 대기, in_progress면 승인/반려 가능 */
  attemptStatus: string;
}

export interface DemoActionResult {
  orderId: string;
  orderNo: string | null;
  status: string;
  slipNo: string | null;
  steps: DemoStep[];
  /** 결재 대기 중이면 대기 중인 문서 정보 */
  awaiting: DemoAwaiting | null;
  /** 콜백 거부 시 사유 */
  rejected?: boolean;
  rejectionReason?: string;
}

async function currentAwaiting(
  db: DbLike,
  orderId: string,
  status: OrderStatus,
): Promise<DemoAwaiting | null> {
  const docType = DRAFTED_DOC[status];
  if (!docType || status.endsWith("_REJECTED")) return null;
  const att = await latestAttempt(db, orderId, docType);
  if (!att?.approvalId) return null;
  return {
    docType,
    approvalId: att.approvalId,
    popupUrl: att.popupUrl,
    attemptNo: att.attemptNo,
    attemptStatus: att.status,
  };
}

/** 문서 타입별 주문 상태 — 상신 가능 기안 단계 */
const DRAFTED_OF: Record<ApprovalDocType, OrderStatus> = {
  order: "APPROVAL_DRAFTED",
  pi_seal: "SEAL_DRAFTED",
  advance: "ADVANCE_DRAFTED",
};
/** 문서 타입별 주문 상태 — 결재 진행 중(승인/반려 가능) */
const IN_PROGRESS_OF: Record<ApprovalDocType, OrderStatus> = {
  order: "APPROVAL_IN_PROGRESS",
  pi_seal: "SEAL_IN_PROGRESS",
  advance: "ADVANCE_IN_PROGRESS",
};

/** 결재 상태 전이 위반 — API는 409로 매핑한다 */
export class ApprovalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalStateError";
  }
}

const draftOpts = (baseUrl: string): ApprovalDraftOptions => ({
  callbackUrl: `${baseUrl}/api/demo/callback`,
  stateSecret: SECRET,
  formIds: { order: "FORM_ORDER", pi_seal: "FORM_PI", advance: "FORM_ADV" },
});

/** 데모 PI 첨부용 최소 유효 PDF */
async function makeDemoPiPdf(orderNo: string): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 50 });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) =>
    doc.on("end", () => resolve(Buffer.concat(chunks))),
  );
  doc.fontSize(18).text("Proforma Invoice", { align: "center" });
  doc.moveDown();
  doc.fontSize(11).text(`Order No: ${orderNo}`);
  doc.text("Demo PI document — generated for pipeline demonstration.");
  doc.end();
  return done;
}

/**
 * 상태 머신을 "사람 개입이 필요한 지점"까지 진행한다.
 * 멈춤 지점: *_DRAFTED(결재 대기), *_REJECTED(반려 — 재기안 대기),
 * ERP_VERIFICATION_FAILED(재검증 대기), failedStep 보유(재실행 대기),
 * 종결(CLOSED·CANCELED).
 */
export async function advanceDemo(
  db: Db,
  storage: FileStorage,
  orderId: string,
  steps: DemoStep[],
  opts: { publicBaseUrl?: string } = {},
): Promise<DemoActionResult> {
  const say = (label: string, detail: string) => steps.push({ label, detail });
  const publicBaseUrl = opts.publicBaseUrl ?? process.env.APP_BASE_URL ?? "https://app.demo";
  const user = await getManager(db);
  await assertDemoOrder(db, orderId);

  for (;;) {
    const order = await getOrder(db, orderId);
    const st = order.status as OrderStatus;
    const hiworks = mockHiworks(db, orderId, publicBaseUrl);
    const ecount = mockEcount(db, orderId);

    if (st === "PENDING_CONFIRM") {
      const { orderNo } = await confirmOrder(db, orderId, user.id);
      say("담당자 확인", `발주번호 채번 ${orderNo} → CONFIRMED`);
      continue;
    }
    if (st === "CONFIRMED" || (st === "ERP_REGISTERING" && !order.slipNo)) {
      const { slipNo } = await registerSlip(ecount, db, orderId, user.id);
      say(
        "ERP 전표 등록",
        `이카운트 전표 ${slipNo} (멱등키 ${order.idempotencyKey.slice(0, 8)}…)`,
      );
      continue;
    }
    if (st === "ERP_REGISTERING" || st === "ERP_VERIFICATION_FAILED") {
      const ver = await verifySlip(ecount, db, orderId, user.id);
      if (ver.verified) {
        say("전표 재조회", "저장본·요청 필드 대조 일치 → ERP_VERIFIED");
      } else {
        say(
          "전표 재조회",
          `필드 대조 불일치 → ERP_VERIFICATION_FAILED — "재실행"으로 복구 가능`,
        );
        break;
      }
      continue;
    }
    if (st === "ERP_VERIFIED") {
      await generateOrderPdf(db, storage, orderId, user.id);
      say("발주서 PDF", "생성·보관 완료");
      continue;
    }
    if (st === "PDF_READY") {
      await draftApproval(db, storage, hiworks, orderId, "order", draftOpts(publicBaseUrl), user.id);
      say("발주 품의 기안", "Hiworks 결재 문서 생성 → APPROVAL_DRAFTED (승인 대기)");
      break;
    }
    // *_REJECTED — 재기안은 명시적 액션(redraftDemoOrder)으로만 한다.
    // 자동 진행하면 "반려 후 멈춤"을 시연할 수 없다.
    if (
      st === "APPROVAL_REJECTED" ||
      st === "SEAL_REJECTED" ||
      st === "ADVANCE_REJECTED"
    ) {
      break;
    }
    if (st === "MAIL_PENDING") {
      try {
        const mail = await sendFactoryMail(db, hiworks, orderId, {
          linkSecret: LINK_SECRET,
          publicBaseUrl,
          piInbox: PI_INBOX,
          actorId: user.id,
        });
        say(
          "공장 메일",
          `발송 완료, 발주서 다운로드 링크 ${mail.downloadLink} → PI 대기`,
        );
      } catch (e) {
        say(
          "공장 메일",
          `발송 실패 → 실패 단계: 공장 메일 발송 — "재실행"으로 복구. ${sanitizeError(e instanceof Error ? e.message : String(e))}`,
        );
        break;
      }
      continue;
    }
    if (st === "PI_WAITING") {
      const factory = (
        await db
          .select()
          .from(schema.factories)
          .where(eq(schema.factories.id, order.factoryId))
      )[0];
      const pi = await ingestPiMail(
        db,
        storage,
        {
          to: PI_INBOX,
          from: factory.contactEmail,
          fromVerified: true,
          subject: `[PI] ${order.orderNo} 선적 서류`,
          attachments: [
            {
              fileName: `PI-${order.orderNo}.pdf`,
              body: await makeDemoPiPdf(order.orderNo ?? orderId),
            },
          ],
        },
        { piInbox: PI_INBOX },
      );
      if (!pi.accepted) throw new Error(`PI 거부: ${pi.reason}`);
      say("PI 자동 접수", "전용 주소·인증 발신자 확인 → PI_RECEIVED");
      continue;
    }
    if (st === "PI_RECEIVED") {
      await draftApproval(db, storage, hiworks, orderId, "pi_seal", draftOpts(publicBaseUrl), user.id);
      say("PI 명판 날인 기안", "→ SEAL_DRAFTED (승인 대기)");
      break;
    }
    if (st === "ADVANCE_SCHEDULED") {
      const cur = await getOrder(db, orderId);
      const [factory] = await db
        .select({ advanceDays: schema.factories.advanceDays })
        .from(schema.factories)
        .where(eq(schema.factories.id, cur.factoryId));
      say(
        "선금 스케줄",
        `요청일 ${cur.advanceRequestDate} 배정 — PI 접수일 +${factory?.advanceDays ?? "?"}일(공장 조건), 일 4건 한도 분산 (금액은 상세에서 확인)`,
      );
      await draftApproval(db, storage, hiworks, orderId, "advance", draftOpts(publicBaseUrl), user.id);
      say("선금 지급 요청 기안", "→ ADVANCE_DRAFTED (승인 대기)");
      break;
    }
    // *_DRAFTED / *_IN_PROGRESS / CLOSED / CANCELED / DRAFT 등 — 더 진행 불가
    break;
  }

  const done = await getOrder(db, orderId);
  return {
    orderId,
    orderNo: done.orderNo,
    status: done.status,
    slipNo: done.slipNo,
    steps,
    awaiting: await currentAwaiting(db, orderId, done.status as OrderStatus),
  };
}

/** 결재 콜백 쿼리 구성 — tamper 시 잘못된 비밀키로 서명해 HMAC 불일치 유발 */
function cbQuery(
  orderId: string,
  attempt: {
    id: string;
    stateNonce: string;
    stateExpiresAt: Date;
    approvalId: string | null;
    approvalKey: string | null;
  },
  event: string,
  tamper: boolean,
  rejectReason?: string,
): CallbackQuery {
  return {
    office_id: "OFF-1",
    approval_key: attempt.approvalKey ?? "KEY-X",
    approval_id: attempt.approvalId ?? "AID-1",
    approval_code: event,
    state: buildApprovalState(
      {
        orderId,
        attemptId: attempt.id,
        nonce: attempt.stateNonce,
        expiresAt: attempt.stateExpiresAt,
      },
      tamper ? "wrong-secret" : SECRET,
    ),
    request_hash: `rh-${randomUUID().slice(0, 8)}`,
    ...(rejectReason ? { reject_reason: rejectReason } : {}),
  };
}

/**
 * 상신 — 기안(drafted) 시도를 결재함에 올린다. progress 콜백이 실제
 * 검증 경로를 통과하면 주문은 *_IN_PROGRESS로 전이되고, 이후에야
 * 승인/반려(complete·rejected 콜백)가 가능하다.
 */
export async function submitApproval(
  db: Db,
  storage: FileStorage,
  orderId: string,
  docType: ApprovalDocType,
  opts: { publicBaseUrl?: string; steps?: DemoStep[] } = {},
): Promise<DemoActionResult> {
  const steps = opts.steps ?? [];
  const say = (l: string, d: string) => steps.push({ label: l, detail: d });
  const order = await getOrder(db, orderId);
  if (!order) throw new Error(`order not found: ${orderId}`);
  await assertDemoOrder(db, orderId);
  const publicBaseUrl = opts.publicBaseUrl ?? process.env.APP_BASE_URL ?? "https://app.demo";

  const att = await latestAttempt(db, orderId, docType);
  if (!att?.approvalId) {
    throw new Error(`결재 시도를 찾을 수 없습니다 (docType=${docType})`);
  }
  if (att.status === "in_progress") {
    say("결재 상신", `${att.approvalId} — 이미 상신됨 (멱등 무시)`);
  } else {
    if (att.status !== "drafted") {
      throw new ApprovalStateError(
        `${att.status} 상태의 문서는 상신할 수 없습니다 — 재기안 후 다시 상신하세요`,
      );
    }
    if (order.status !== DRAFTED_OF[docType]) {
      throw new ApprovalStateError(
        `현재 발주 상태(${order.status})에서는 상신할 수 없습니다`,
      );
    }
    const hiworks = mockHiworks(db, orderId, publicBaseUrl);
    docStatus.set(att.approvalId, "progress");
    const cb = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(orderId, att, "progress", false),
      { stateSecret: SECRET },
    );
    if (!cb.accepted) {
      say("콜백 거부", `상신 콜백이 검증을 통과하지 못함 (${cb.reason})`);
    } else {
      say(
        "결재 상신",
        `${att.approvalId} — 시도 #${att.attemptNo}, 진행 콜백 수렴 → ${IN_PROGRESS_OF[docType]}`,
      );
    }
  }
  const cur = await getOrder(db, orderId);
  return {
    orderId,
    orderNo: cur.orderNo,
    status: cur.status,
    slipNo: cur.slipNo,
    steps,
    awaiting: await currentAwaiting(db, orderId, cur.status as OrderStatus),
  };
}

/**
 * 결재 조치 — 상신된(in_progress) 문서에 승인(complete)/반려(rejected)
 * 콜백을 실제 검증 경로로 통과시킨다. 시도 상태를 먼저 검증해
 * 반려 문서의 승인 뒤집기·미상신 문서의 결재는 거부된다(409).
 * 승인 수렴 시 다음 대기 지점까지 자동 진행.
 */
export async function decideApproval(
  db: Db,
  storage: FileStorage,
  orderId: string,
  docType: ApprovalDocType,
  decision: "approve" | "reject",
  opts: {
    reason?: string;
    tamper?: boolean;
    publicBaseUrl?: string;
    steps?: DemoStep[];
  } = {},
): Promise<DemoActionResult> {
  const steps = opts.steps ?? [];
  const say = (l: string, d: string) => steps.push({ label: l, detail: d });
  const order = await getOrder(db, orderId);
  if (!order) throw new Error(`order not found: ${orderId}`);
  await assertDemoOrder(db, orderId);
  const publicBaseUrl = opts.publicBaseUrl ?? process.env.APP_BASE_URL ?? "https://app.demo";

  const att = await latestAttempt(db, orderId, docType);
  if (!att?.approvalId) {
    throw new Error(`결재 시도를 찾을 수 없습니다 (docType=${docType})`);
  }

  // ── 서버 측 결재 상태 전이 검증 (B1) ──
  // 반려·종결된 시도는 되돌리지 않고, 상신 전 문서는 결재할 수 없다.
  if (att.status === "rejected") {
    await recordAudit(db, {
      orderId,
      actorId: null,
      action: "callback.rejected",
      detail: {
        reason: "approval_transition_denied",
        docType,
        requested: decision,
        attemptStatus: att.status,
        approvalId: att.approvalId,
      },
    });
    throw new ApprovalStateError(
      decision === "reject"
        ? "이미 반려된 문서입니다. 재기안 후 다시 결재하세요."
        : "반려된 결재는 승인할 수 없습니다. 재기안 후 다시 결재하세요.",
    );
  }
  if (att.status === "approved") {
    if (decision === "reject") {
      throw new ApprovalStateError(
        "이미 승인된 문서는 반려할 수 없습니다",
      );
    }
    // 이미 승인된 문서에 승인 재요청 — 멱등 no-op (현 상태 반환)
    say("결재 승인", `${att.approvalId} — 이미 승인된 문서입니다 (멱등 무시)`);
    return {
      orderId,
      orderNo: order.orderNo,
      status: order.status,
      slipNo: order.slipNo,
      steps,
      awaiting: await currentAwaiting(db, orderId, order.status as OrderStatus),
    };
  }
  if (att.status === "drafted") {
    await recordAudit(db, {
      orderId,
      actorId: null,
      action: "callback.rejected",
      detail: {
        reason: "approval_transition_denied",
        docType,
        requested: decision,
        attemptStatus: att.status,
        approvalId: att.approvalId,
      },
    });
    throw new ApprovalStateError(
      "아직 상신되지 않은 문서입니다. 먼저 상신하세요.",
    );
  }
  if (att.status !== "in_progress") {
    throw new ApprovalStateError(
      `종결된 결재 문서입니다 (시도 상태: ${att.status})`,
    );
  }
  if (order.status !== IN_PROGRESS_OF[docType]) {
    throw new ApprovalStateError(
      `현재 발주 상태(${order.status})에서는 이 문서를 결재할 수 없습니다`,
    );
  }

  const hiworks = mockHiworks(db, orderId, publicBaseUrl);
  // hmac_fail 시나리오는 첫 승인 시도를 위변조로 만든다 — 플래그는
  // 명시적 tamper=false 호출에서도 소비해 잔여 플래그가 남지 않게 한다
  const flagHit = consumeFlag(orderId, "hmac_fail");
  const tamper = opts.tamper ?? flagHit;

  // Mock 문서 상태 전환 후 결례 콜백 — 상신(progress)은 상신 단계에서 완료
  const docEvent = decision === "approve" ? "complete" : "rejected";
  docStatus.set(att.approvalId, decision === "approve" ? "complete" : "rejected");
  const cb = await handleApprovalCallback(
    db,
    hiworks,
    cbQuery(orderId, att, docEvent, tamper, decision === "reject" ? opts.reason : undefined),
    { stateSecret: SECRET },
  );

  if (!cb.accepted) {
    say(
      "콜백 검증 실패",
      `HMAC·state 검증 거부 — ${cb.reason}. 위변조 콜백은 상태를 바꾸지 않습니다.`,
    );
    const cur = await getOrder(db, orderId);
    return {
      orderId,
      orderNo: cur.orderNo,
      status: cur.status,
      slipNo: cur.slipNo,
      steps,
      awaiting: await currentAwaiting(db, orderId, cur.status as OrderStatus),
      rejected: true,
      rejectionReason: cb.reason,
    };
  }

  if (decision === "approve") {
    say(
      "결재 승인",
      cb.transitioned
        ? `${att.approvalId} — 시도 #${att.attemptNo}, HMAC·state 검증 통과, 콜백 수렴`
        : `${att.approvalId} — 콜백 수신됐으나 전이 스킵 (이미 처리됐거나 상태 불일치)`,
    );
  } else {
    say(
      "결재 반려",
      `${att.approvalId} — 시도 #${att.attemptNo}, 사유: ${opts.reason ?? "없음"}`,
    );
  }

  return advanceDemo(db, storage, orderId, steps, opts);
}

/** 반려 건 재기안 — 같은 문서 타입으로 다시 기안해 결재 대기 상태로 */
export async function redraftDemoOrder(
  db: Db,
  storage: FileStorage,
  orderId: string,
  opts: { publicBaseUrl?: string } = {},
): Promise<DemoActionResult> {
  const steps: DemoStep[] = [];
  const order = await getOrder(db, orderId);
  if (!order) throw new Error(`order not found: ${orderId}`);
  await assertDemoOrder(db, orderId);
  const docType = DRAFTED_DOC[order.status as OrderStatus];
  const isRejected = (order.status as string).endsWith("_REJECTED");
  if (!docType) {
    throw new ApprovalStateError(`반려·기안 상태가 아닙니다: ${order.status}`);
  }
  if (!isRejected) {
    // 취소·삭제 콜백으로 *_DRAFTED에 되돌아온 건 — 최신 시도가 종결됐을
    // 때만 새 기안을 허용한다 (진행 중 시도가 있으면 재기안 불가)
    const att = await latestAttempt(db, orderId, docType);
    if (att && !["canceled", "deleted", "rejected"].includes(att.status)) {
      throw new ApprovalStateError(
        `진행 중인 결재 시도가 있습니다 (시도 상태: ${att.status}) — 상신/결재하세요`,
      );
    }
  }
  const publicBaseUrl = opts.publicBaseUrl ?? process.env.APP_BASE_URL ?? "https://app.demo";
  await draftApproval(
    db,
    storage,
    mockHiworks(db, orderId, publicBaseUrl),
    orderId,
    docType,
    draftOpts(publicBaseUrl),
    (await getManager(db)).id,
  );
  const dtLabel =
    docType === "order"
      ? "발주 품의"
      : docType === "pi_seal"
        ? "PI 명판 날인"
        : "선금 지급 요청";
  steps.push({ label: "재기안", detail: `${dtLabel} 문서 재기안 → 결재 대기` });
  const cur = await getOrder(db, orderId);
  return {
    orderId,
    orderNo: cur.orderNo,
    status: cur.status,
    slipNo: cur.slipNo,
    steps,
    awaiting: await currentAwaiting(db, orderId, cur.status as OrderStatus),
  };
}

/** 실패·중단 건 재실행 — 현재 상태에서 다시 진행한다 */
export async function resumeDemoOrder(
  db: Db,
  storage: FileStorage,
  orderId: string,
  opts: { publicBaseUrl?: string } = {},
): Promise<DemoActionResult> {
  const steps: DemoStep[] = [];
  steps.push({
    label: "재실행",
    detail: "현재 상태에서 재개 — 완료된 단계는 건너뜁니다",
  });
  return advanceDemo(db, storage, orderId, steps, opts);
}

/** 스냅샷 창구 — 최신 baseDate 기준 7일 */
export async function snapshotWindow(
  db: DbLike,
): Promise<{ from: string; to: string }> {
  const snapDates = await db
    .select({ d: schema.inventorySnapshots.baseDate })
    .from(schema.inventorySnapshots)
    .orderBy(desc(schema.inventorySnapshots.baseDate))
    .limit(1);
  const to = snapDates[0]?.d ?? kstToday();
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - 6 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  return { from, to };
}

/** 품목별 판정 입력을 계산한다 — 판정 그리드·발주 생성이 공유 */
export async function computeJudgmentInput(
  db: DbLike,
  itemId: string,
  window?: { from: string; to: string },
) {
  const w = window ?? (await snapshotWindow(db));
  const [availableQty, openOrderQty, derived] = await Promise.all([
    getAvailableStock(db, itemId, w.to),
    getOpenOrderQty(db, itemId),
    deriveSales(db, itemId, w.from, w.to),
  ]);
  return { availableQty, openOrderQty, monthlyAvgSales: derived.monthlyAvg };
}

/**
 * 판정 경로로 데모 발주 건을 만든다 — itemId 없으면 판정값이 가장 낮은
 * 품목을 고른다. 수량 오류는 판정 실패로 throw하지 않고 errors를 반환한다.
 */
export async function createDemoOrder(
  db: Db,
  opts: { itemId?: string; adjustmentQty?: number },
  steps: DemoStep[],
): Promise<{ orderId: string; errors: string[] }> {
  const say = (l: string, d: string) => steps.push({ label: l, detail: d });
  await ensureDemoSeed(db);
  const user = await getManager(db);
  const orderDate = kstToday();
  const w = await snapshotWindow(db);

  const itemRows = await db
    .select({ item: schema.items, factory: schema.factories })
    .from(schema.items)
    .innerJoin(schema.factories, eq(schema.items.factoryId, schema.factories.id))
    .where(sql`${schema.items.sku} ~ '^DEMO-[0-9]{2}$'`);
  if (!itemRows.length) throw new Error("데모 품목이 없습니다 — 시드 먼저");

  // 품목별 최신 프로모션 — 수락된 건만 가산 근거가 된다 (요청 단계는
  // 아직 협의 중이라 발주에 반영하지 않는다). 명시 가산분이 없으면
  // 수락된 프로모션 수량이 자동 반영된다
  const promoRows = await db
    .select()
    .from(schema.promotionRequests)
    .where(
      and(
        eq(schema.promotionRequests.status, "accepted"),
        isNull(schema.promotionRequests.orderId),
      ),
    )
    .orderBy(desc(schema.promotionRequests.createdAt));
  const promoByItem = new Map<string, (typeof promoRows)[number]>();
  for (const pr of promoRows) {
    if (!promoByItem.has(pr.itemId)) promoByItem.set(pr.itemId, pr);
  }

  let picked:
    | {
        item: typeof schema.items.$inferSelect;
        factory: typeof schema.factories.$inferSelect;
      }
    | undefined;
  let j: ReturnType<typeof judge> | undefined;
  let avail = 0;
  let openQty = 0;
  let monthlyAvg = 0;
  let effAdj = 0; // 확정 품목에 실제 반영된 가산분 — 라인·감사에 일관 기록
  for (const row of itemRows) {
    const input = await computeJudgmentInput(db, row.item.id, w);
    // 가산분은 명시 선택 품목에만 적용 — 자동 선택(run)은 건드리지 않는다.
    // 명시 가산분이 없으면 살아있는 프로모션 수량이 근거 겸 가산분이 된다
    const adjFor =
      opts.itemId === row.item.id
        ? (opts.adjustmentQty && opts.adjustmentQty > 0
            ? opts.adjustmentQty
            : (promoByItem.get(row.item.id)?.qty ?? 0))
        : 0;
    const jj = judge({
      ...input,
      coefficient: row.item.coefficient,
      minOrderQty: row.item.minOrderQty,
      orderUnit: row.item.orderUnit,
      unitCost: row.item.unitCost,
      adjustmentQty: adjFor,
    });
    const better =
      opts.itemId != null
        ? row.item.id === opts.itemId
        : !picked || jj.balance < (j?.balance ?? Infinity);
    if (better) {
      picked = row;
      j = jj;
      avail = input.availableQty;
      openQty = input.openOrderQty;
      monthlyAvg = input.monthlyAvgSales;
      effAdj = adjFor;
    }
  }
  if (!picked || !j) throw new Error("판정할 품목을 찾지 못했습니다");
  // 음수 가산분은 명시 오류 — 규칙 위반 메시지와 혼동되지 않게 한다
  if (opts.adjustmentQty != null && opts.adjustmentQty < 0) {
    return { orderId: "", errors: ["가산분은 0 이상으로 입력하세요"] };
  }
  if (j.errors.length) return { orderId: "", errors: j.errors };

  // 수요 근거 — 수동 가산분 또는 수락된 프로모션 수량(effAdj에 이미 반영됨).
  // 비대상 품목은 근거 없이 확정될 수 없고, 최종 수량 0도 채번되지 않는다(B2).
  const promo = promoByItem.get(picked.item.id);
  const adjBasis = effAdj > 0;
  if (j.finalQty <= 0 || (!j.isTarget && !adjBasis)) {
    return {
      orderId: "",
      errors: [
        "발주 대상이 아니거나 최종 수량이 0이라 확정할 수 없습니다.",
      ],
    };
  }

  // 발주·라인·프로모션 연결·감사는 한 트랜잭션 — 중간 실패로
  // 라인 없는 고아 발주가 남지 않게 한다 (M7)
  const { order } = await db.transaction(async (tx) => {
    const [order] = await tx
      .insert(schema.purchaseOrders)
      .values({
        factoryId: picked.factory.id,
        orderDate,
        idempotencyKey: randomUUID(),
        status: "PENDING_CONFIRM",
        currency: "KRW",
        totalAmount: j.lineAmount,
        deliveryDate: kstToday(20),
        warehouseId: picked.item.warehouseId ?? null,
      })
      .returning();
    const [line] = await tx.insert(schema.orderLines).values({
      orderId: order.id,
      itemId: picked.item.id,
      availableQty: avail,
      openOrderQty: openQty,
      monthlyAvgSales: monthlyAvg,
      coefficient: picked.item.coefficient,
      baseQty: j.baseQty,
      adjustmentQty: effAdj,
      finalQty: j.finalQty,
      unitCost: picked.item.unitCost,
      lineAmount: j.lineAmount,
    }).returning();
    // 프로모션 근거가 있으면 건에 연결 — 상세 화면에서 가산 근거로 표시
    if (promo) {
      await tx
        .update(schema.promotionRequests)
        .set({ orderId: order.id, orderLineId: line.id })
        .where(eq(schema.promotionRequests.id, promo.id));
    }
    await recordAudit(tx, {
      orderId: order.id,
      actorId: user.id,
      action: "order.judged",
      detail: {
        sku: picked.item.sku,
        availableQty: avail,
        openOrderQty: openQty,
        monthlyAvgSales: monthlyAvg,
        coefficient: picked.item.coefficient,
        balance: j.balance,
        baseQty: j.baseQty,
        adjustmentQty: effAdj,
        finalQty: j.finalQty,
        // 비대상 수동 발주 표시 — 가산 근거로 만든 건은 감사에 남긴다
        manualNonTarget: j.isTarget ? undefined : true,
      },
    });
    if (effAdj !== 0) {
      await recordAudit(tx, {
        orderId: order.id,
        actorId: user.id,
        action: "line.adjusted",
        detail: {
          sku: picked.item.sku,
          adjustmentQty: effAdj,
          finalQty: j.finalQty,
          promoId: promo?.id ?? null,
        },
      });
    }
    return { order, line };
  });
  say(
    "발주 판정",
    `${picked.item.sku}: 가용 ${avail} + 기발주 ${openQty} − 월평균 ${monthlyAvg} × ${picked.item.coefficient} = ${j.balance} → ` +
      (j.isTarget
        ? `발주 대상, 발주량=${j.finalQty}`
        : `대상 아님 — 가산분 ${effAdj}으로 수동 발주, 발주량=${j.finalQty}`),
  );
  return { orderId: order.id, errors: [] };
}

/** 데모 발주 건 생성 — 판정 경로를 거쳐 라인까지 만들고 첫 결재 대기까지 */
export async function startDemoOrder(
  db: Db,
  storage: FileStorage,
  opts: {
    scenario?: DemoScenario;
    autoApprove?: boolean;
    itemId?: string;
    adjustmentQty?: number;
    publicBaseUrl?: string;
  } = {},
): Promise<DemoActionResult> {
  const steps: DemoStep[] = [];
  const say = (l: string, d: string) => steps.push({ label: l, detail: d });
  const scenario = opts.scenario ?? "normal";
  const user = await getManager(db);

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
      rejected: true,
      rejectionReason: localizeQtyErrors(created.errors).join("; "),
    };
  }
  const order = await getOrder(db, created.orderId);

  if (scenario !== "normal" && scenario !== "erp_before_confirm") {
    failFlags.set(order.id, new Set([scenario]));
  }

  if (scenario === "erp_before_confirm") {
    try {
      await registerSlip(mockEcount(db, order.id), db, order.id, user.id);
      say("ERP 등록 시도", "차단되지 않음 — 예상 밖");
    } catch (e) {
      say(
        "ERP 등록 차단",
        `담당자 확인 전 등록 요청 거부됨: ${e instanceof Error ? e.message : e} — 발주번호 미채번`,
      );
    }
  }

  let result = await advanceDemo(db, storage, order.id, steps, opts);
  if (opts.autoApprove) {
    let guard = 0;
    while (result.awaiting) {
      if (++guard > 12) {
        say("자동 승인 중단", "수렴하지 않는 결재 루프 — 수동으로 진행하세요");
        break;
      }
      // 상신 → 승인 — 각 단계가 로그에 별도로 남는다
      const docType = result.awaiting.docType;
      result = await submitApproval(db, storage, order.id, docType, {
        publicBaseUrl: opts.publicBaseUrl,
        steps,
      });
      result = await decideApproval(db, storage, order.id, docType, "approve", {
        ...opts,
        steps,
      });
    }
    result.steps = steps;
  }
  return result;
}
