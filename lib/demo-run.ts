/**
 * 데모 파이프라인 실행체 — 발주 한 건이 PENDING_CONFIRM → CLOSED까지
 * 전 파이프라인을 통과한다. 웹 데모 페이지(app/api/demo/*)와
 * scripts/demo.ts 콘솔 시연이 이 함수를 공유한다.
 *
 * 외부 시스템(Ecount·Hiworks)은 fetch 수준 Mock — 실제 어댑터의 인증·
 * external_calls 기록·응답 파싱은 실 코드 경로를 타고, 네트워크만 대체한다.
 * 실행마다 새 발주 건이 쌓인다(시연용, 멱등 아님).
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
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
import {
  handleApprovalCallback,
  type CallbackQuery,
} from "./approval-callback";
import { sendFactoryMail } from "./factory-mail";
import { ingestPiMail } from "./pi-receive";
import { getOpenOrderQty, judge } from "./order-judgment";
import PDFDocument from "pdfkit";
import { HiworksAdapter } from "./hiworks";
import { EcountAdapter } from "./ecount";

type DbLike = Pick<Db, "select" | "update" | "insert" | "transaction">;

const SECRET = "demo-state-secret";
const PI_INBOX = "pi@autoerp.demo";

export interface DemoStep {
  label: string;
  detail: string;
}

export interface DemoRunResult {
  orderId: string;
  orderNo: string;
  status: string;
  slipNo: string | null;
  advanceAmount: number | null;
  advanceRequestDate: string | null;
  steps: DemoStep[];
  /** order_files.kind 목록 (order_pdf, pi, …) */
  files: string[];
  /** 생성된 파일의 다운로드 가능한 s3Key 목록 */
  fileKeys: { kind: string; s3Key: string; fileName: string }[];
  auditActions: string[];
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** 하이웍스 Mock — 문서별 상태를 추적하고 승인은 실행체가 직접 누른다 */
function createMockHiworks(db: DbLike) {
  const docStatus = new Map<string, string>();
  let docSeq = 0;
  const adapter = new HiworksAdapter(
    {
      baseUrl: "http://mock.test/hiworks",
      accessToken: "hw-token",
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        const path = String(u).split("?")[0];
        const auth = (init?.headers as Record<string, string>)?.authorization;
        if (auth !== "Bearer hw-token")
          return jsonRes({ error: "unauthorized" }, 401);
        if (path.includes("/mail/send")) {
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
          const id = `AID-DEMO-${++docSeq}`;
          docStatus.set(id, "progress");
          return jsonRes({
            approval_key: `KEY-DEMO-${docSeq}`,
            approval_id: id,
            login_url: "http://mock.test/popup",
          });
        }
        return jsonRes({ error: "unexpected" }, 404);
      }) as typeof fetch,
      retry: { maxAttempts: 1 },
    },
    db,
  );
  return { adapter, docStatus };
}

/** 이카운트 Mock — 멱등키로 중복 흡수, 저장본을 재조회에 돌려준다 */
function createMockEcount(db: DbLike) {
  const slipStore = new Map<string, Record<string, unknown>>();
  const slipByIdem = new Map<string, string>();
  let slipSeq = 0;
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
          if (existing) return jsonRes({ Data: { SLIP_NO: existing } });
          const slipNo = `SLIP-DEMO-${++slipSeq}`;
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
          const stored = slipStore.get(slipNo);
          if (!stored) return jsonRes({ error: "not found" }, 404);
          return jsonRes({ Data: { ...stored, slipNo } });
        }
        return jsonRes({ error: "unexpected" }, 404);
      }) as typeof fetch,
      sessionTtlMs: 60_000,
      retry: { maxAttempts: 1 },
    },
    db,
  );
}

export async function runDemoPipeline(
  db: Db,
  storage: FileStorage,
): Promise<DemoRunResult> {
  const steps: DemoStep[] = [];
  const say = (label: string, detail: string) => steps.push({ label, detail });

  const { adapter: hiworks, docStatus } = createMockHiworks(db);
  const ecount = createMockEcount(db);

  const getOrder = (id: string) =>
    db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, id))
      .then((r) => r[0]);

  const latestAttempt = (
    orderId: string,
    docType: "order" | "pi_seal" | "advance",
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

  const cbQuery = (
    orderId: string,
    attempt: {
      id: string;
      stateNonce: string;
      stateExpiresAt: Date;
      approvalId: string | null;
      approvalKey: string | null;
    },
    event: string,
  ): CallbackQuery => ({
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
      SECRET,
    ),
    request_hash: `rh-${randomUUID().slice(0, 8)}`,
  });

  const approve = async (
    orderId: string,
    docType: "order" | "pi_seal" | "advance",
    label: string,
  ) => {
    const att = await latestAttempt(orderId, docType);
    if (!att?.approvalId) {
      throw new Error(`${label}: 결재 시도를 찾을 수 없습니다 (docType=${docType})`);
    }
    docStatus.set(att.approvalId, "complete");
    say("결재 승인", `${label} — ${att.approvalId} (Hiworks 콜백 수신)`);
    const cb = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(orderId, att, "complete"),
      { stateSecret: SECRET },
    );
    if (!cb.accepted) throw new Error(`콜백 거부: ${cb.reason}`);
  };

  say("준비", "데모 공장·품목·담당자 upsert");
  const [factory] = await db
    .insert(schema.factories)
    .values({
      code: "DEMOF",
      name: "데모 베트남 공장",
      contactEmail: "factory@demo.test",
      advanceRatio: 0.3,
      advanceDays: 30,
    })
    .onConflictDoUpdate({
      target: schema.factories.code,
      set: { name: "데모 베트남 공장" },
    })
    .returning();
  const [user] = await db
    .insert(schema.users)
    .values({
      email: "demo-manager@demo.local",
      name: "발주 담당",
      role: "order_manager",
    })
    .onConflictDoUpdate({
      target: schema.users.email,
      set: { name: "발주 담당" },
    })
    .returning();
  const [item] = await db
    .insert(schema.items)
    .values({
      sku: `DEMO-${randomUUID().slice(0, 8)}`,
      name: "데모 스니커즈 어퍼",
      factoryId: factory.id,
      minOrderQty: 100,
      orderUnit: 50,
      unitCost: 8500,
    })
    .returning();

  // 발주 판정은 실제 경로 — getOpenOrderQty가 미입고 발주를 DB 집계하고
  // judge()가 공고 판정식(가용+기발주−월평균×가산지수)으로 대상·수량을 산정.
  const openQty = await getOpenOrderQty(db, item.id);
  const j = judge({
    availableQty: 120,
    openOrderQty: openQty,
    monthlyAvgSales: 900,
    coefficient: 1.1,
    minOrderQty: item.minOrderQty,
    orderUnit: item.orderUnit,
    unitCost: item.unitCost,
  });
  if (!j.isTarget || j.errors.length) {
    throw new Error(`데모 품목이 발주 대상이 아닙니다: ${j.errors.join("; ")}`);
  }
  const [order] = await db
    .insert(schema.purchaseOrders)
    .values({
      factoryId: factory.id,
      orderDate: "2026-10-01",
      idempotencyKey: randomUUID(),
      status: "PENDING_CONFIRM",
      currency: "KRW",
      totalAmount: j.lineAmount,
      deliveryDate: "2026-10-20",
    })
    .returning();
  await db.insert(schema.orderLines).values({
    orderId: order.id,
    itemId: item.id,
    availableQty: 120,
    openOrderQty: openQty,
    monthlyAvgSales: 900,
    coefficient: 1.1,
    baseQty: j.baseQty,
    adjustmentQty: 0,
    finalQty: j.finalQty,
    unitCost: item.unitCost,
    lineAmount: j.lineAmount,
  });
  say(
    "판정 완료",
    `가용 120 + 기발주 ${openQty} − 월평균 900 × 1.1 = ${j.balance} → 발주 대상, 발주량=${j.finalQty} (MOQ ${item.minOrderQty})`,
  );

  const { orderNo } = await confirmOrder(db, order.id, user.id);
  say("1. 담당자 확인", `발주번호 채번 ${orderNo} → CONFIRMED`);

  const { slipNo } = await registerSlip(ecount, db, order.id, user.id);
  say(
    "2. ERP 전표 등록",
    `이카운트 전표 ${slipNo} (멱등키 ${order.idempotencyKey.slice(0, 8)}…)`,
  );

  const ver = await verifySlip(ecount, db, order.id, user.id);
  say("3. 전표 재조회", `필드 대조 ${ver.verified ? "일치" : "불일치"} → ERP_VERIFIED`);

  await generateOrderPdf(db, storage, order.id, user.id);
  say("4. 발주서 PDF", "생성·보관 완료");

  const draftOpts: ApprovalDraftOptions = {
    callbackUrl: "https://app.demo/api/approval/callback",
    stateSecret: SECRET,
    formIds: { order: "FORM_ORDER", pi_seal: "FORM_PI", advance: "FORM_ADV" },
  };
  await draftApproval(db, storage, hiworks, order.id, "order", draftOpts, user.id);
  say("5. 발주 품의 기안", "Hiworks 결재 문서 생성 → APPROVAL_DRAFTED");
  await approve(order.id, "order", "발주 품의");
  say("6. 상태 전이", `→ ${(await getOrder(order.id)).status}`);

  const mail = await sendFactoryMail(db, hiworks, order.id, {
    linkSecret: SECRET,
    publicBaseUrl: "https://app.demo",
    piInbox: PI_INBOX,
    actorId: user.id,
  });
  say(
    "7. 공장 메일",
    `${factory.contactEmail} 발송, 다운로드 링크 ${mail.downloadLink} → PI_WAITING`,
  );

  const pi = await ingestPiMail(
    db,
    storage,
    {
      to: PI_INBOX,
      from: factory.contactEmail,
      fromVerified: true,
      subject: `[PI] ${orderNo} 선적 서류`,
      attachments: [
        {
          fileName: `PI-${orderNo}.pdf`,
          body: await makeDemoPiPdf(orderNo),
        },
      ],
    },
    { piInbox: PI_INBOX },
  );
  if (!pi.accepted) throw new Error(`PI 거부: ${pi.reason}`);
  say("8. PI 자동 접수", "전용 주소·인증 발신자 확인 → PI_RECEIVED");

  await draftApproval(db, storage, hiworks, order.id, "pi_seal", draftOpts, user.id);
  say("9. PI 명판 날인 기안", "→ SEAL_DRAFTED");
  await approve(order.id, "pi_seal", "PI 명판 날인");
  const sched = await getOrder(order.id);
  say(
    "10. 선금 스케줄",
    `요청액 ${sched.advanceAmount}원 (총액×30%), 요청일 ${sched.advanceRequestDate} (일 4건 한도 분산)`,
  );

  await draftApproval(db, storage, hiworks, order.id, "advance", draftOpts, user.id);
  say("11. 선금 지급 요청 기안", "→ ADVANCE_DRAFTED");
  await approve(order.id, "advance", "선금 지급 요청");

  const done = await getOrder(order.id);
  const audits = await db
    .select({ action: schema.auditLogs.action })
    .from(schema.auditLogs)
    .where(eq(schema.auditLogs.orderId, order.id));
  const fileRows = await db
    .select({
      kind: schema.orderFiles.kind,
      s3Key: schema.orderFiles.s3Key,
      fileName: schema.orderFiles.fileName,
    })
    .from(schema.orderFiles)
    .where(eq(schema.orderFiles.orderId, order.id));

  say("완료", `${orderNo} → ${done.status} (전표 ${done.slipNo})`);

  return {
    orderId: order.id,
    orderNo,
    status: done.status,
    slipNo: done.slipNo,
    advanceAmount: done.advanceAmount,
    advanceRequestDate: done.advanceRequestDate,
    steps,
    files: fileRows.map((f) => f.kind),
    fileKeys: fileRows,
    auditActions: [...new Set(audits.map((a) => a.action))],
  };
}

/** 데모 PI 첨부용 최소 유효 PDF — 다운로드 링크가 실제로 열리도록 pdfkit으로 생성 */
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

export interface DemoOrderSummary {
  id: string;
  orderNo: string | null;
  status: string;
  slipNo: string | null;
  totalAmount: number | null;
  advanceAmount: number | null;
  createdAt: Date;
  fileKinds: string[];
  auditCount: number;
}

/** 데모 페이지의 최근 실행 이력 — 데모 공장(DEMOF) 건만 최신순 limit건 요약 */
export async function listDemoOrders(
  db: DbLike,
  limit = 10,
): Promise<DemoOrderSummary[]> {
  const rows = await db
    .select({ order: schema.purchaseOrders })
    .from(schema.purchaseOrders)
    .innerJoin(
      schema.factories,
      eq(schema.purchaseOrders.factoryId, schema.factories.id),
    )
    .where(eq(schema.factories.code, "DEMOF"))
    .orderBy(desc(schema.purchaseOrders.createdAt))
    .limit(limit);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.order.id);
  const files = await db
    .select({
      orderId: schema.orderFiles.orderId,
      kind: schema.orderFiles.kind,
    })
    .from(schema.orderFiles)
    .where(inArray(schema.orderFiles.orderId, ids));
  const audits = await db
    .select({
      orderId: schema.auditLogs.orderId,
      n: sql<number>`count(*)::int`,
    })
    .from(schema.auditLogs)
    .where(inArray(schema.auditLogs.orderId, ids))
    .groupBy(schema.auditLogs.orderId);
  const filesBy = new Map<string, string[]>();
  for (const f of files) {
    const arr = filesBy.get(f.orderId) ?? [];
    arr.push(f.kind);
    filesBy.set(f.orderId, arr);
  }
  const auditsBy = new Map(audits.map((a) => [a.orderId, a.n]));
  return rows.map(({ order: r }) => ({
    id: r.id,
    orderNo: r.orderNo,
    status: r.status,
    slipNo: r.slipNo,
    totalAmount: r.totalAmount,
    advanceAmount: r.advanceAmount,
    createdAt: r.createdAt,
    fileKinds: filesBy.get(r.id) ?? [],
    auditCount: auditsBy.get(r.id) ?? 0,
  }));
}
