/**
 * 지원 데모 시연 스크립트 — 발주 한 건이 PENDING_CONFIRM → CLOSED까지
 * 전 파이프라인을 통과하는 모습을 콘솔에 나레이션한다.
 *
 *   DATABASE_URL=... npx tsx scripts/demo.ts
 *
 * 외부 시스템(Ecount·Hiworks)은 fetch 수준 Mock — 실제 어댑터의 인증·
 * external_calls 기록·응답 파싱은 실 코드 경로를 타고, 네트워크만 대체한다.
 * 테스트 격리가 아닌 실DB 영구 데이터로 돌므로 재실행하면 새 건이 쌓인다.
 */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, desc, eq } from "drizzle-orm";
import { randomUUID } from "crypto";
import { mkdirSync } from "fs";
import * as schema from "../db/schema";
import { confirmOrder, registerSlip } from "../lib/order-register";
import { verifySlip } from "../lib/order-verify";
import { generateOrderPdf, createLocalFileStorage } from "../lib/order-pdf";
import {
  buildApprovalState,
  draftApproval,
  type ApprovalDraftOptions,
} from "../lib/approval-draft";
import {
  handleApprovalCallback,
  type CallbackQuery,
} from "../lib/approval-callback";
import { sendFactoryMail } from "../lib/factory-mail";
import { ingestPiMail } from "../lib/pi-receive";
import { HiworksAdapter } from "../lib/hiworks";
import { EcountAdapter } from "../lib/ecount";

process.loadEnvFile?.();
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const client = postgres(url, { prepare: false });
const db = drizzle(client, { schema });

const SECRET = "demo-state-secret";
const PI_INBOX = "pi@autoerp.demo";
const DEMO_DIR = "demo-out";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const say = (step: string, msg: string) =>
  console.log(`\n── ${step} ─ ${msg}`);

// ── 하이웍스 Mock: 문서별 상태를 추적하고 승인은 스크립트가 직접 누른다 ──
const docStatus = new Map<string, string>();
let docSeq = 0;
const hiworks = new HiworksAdapter(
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

// ── 이카운트 Mock: 멱등키로 중복 흡수, 저장본을 재조회에 돌려준다 ──
const slipStore = new Map<string, Record<string, unknown>>();
const slipByIdem = new Map<string, string>();
let slipSeq = 0;
const ecount = new EcountAdapter(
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
        const slipNo = decodeURIComponent(path.split("/purchase-orders/")[1]);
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

const getOrder = (id: string) =>
  db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.id, id))
    .then((r) => r[0]);

async function latestAttempt(
  orderId: string,
  docType: "order" | "pi_seal" | "advance",
) {
  return db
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
}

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
      SECRET,
    ),
    request_hash: `rh-${randomUUID().slice(0, 8)}`,
  };
}

async function approve(
  orderId: string,
  docType: "order" | "pi_seal" | "advance",
  label: string,
): Promise<void> {
  const att = await latestAttempt(orderId, docType);
  docStatus.set(att.approvalId!, "complete");
  say("결재 승인", `${label} — ${att.approvalId} (Hiworks 콜백 수신)`);
  const cb = await handleApprovalCallback(
    db,
    hiworks,
    cbQuery(orderId, att, "complete"),
    { stateSecret: SECRET },
  );
  if (!cb.accepted) throw new Error(`콜백 거부: ${cb.reason}`);
}

async function main() {
  mkdirSync(DEMO_DIR, { recursive: true });
  const storage = createLocalFileStorage(DEMO_DIR);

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
      sku: `DEMO-${Date.now()}`,
      name: "데모 스니커즈 어퍼",
      factoryId: factory.id,
      minOrderQty: 100,
      orderUnit: 50,
      unitCost: 8500,
    })
    .returning();

  const [order] = await db
    .insert(schema.purchaseOrders)
    .values({
      factoryId: factory.id,
      orderDate: "2026-10-01",
      idempotencyKey: randomUUID(),
      status: "PENDING_CONFIRM",
      currency: "KRW",
      totalAmount: 850_000,
      deliveryDate: "2026-10-20",
    })
    .returning();
  await db.insert(schema.orderLines).values({
    orderId: order.id,
    itemId: item.id,
    availableQty: 120,
    openOrderQty: 0,
    monthlyAvgSales: 900,
    coefficient: 1.1,
    baseQty: 100,
    adjustmentQty: 0,
    finalQty: 100,
    unitCost: 8500,
    lineAmount: 850_000,
  });
  say(
    "판정 완료",
    `가용 120 + 기발주 0 − 월평균 900 × 1.1 = -870 → 발주 대상, 발주량=MOQ 100`,
  );

  const { orderNo } = await confirmOrder(db, order.id, user.id);
  say("1. 담당자 확인", `발주번호 채번 ${orderNo} → CONFIRMED`);

  const { slipNo } = await registerSlip(ecount, db, order.id, user.id);
  say("2. ERP 전표 등록", `이카운트 전표 ${slipNo} (멱등키 ${order.idempotencyKey.slice(0, 8)}…)`);

  const ver = await verifySlip(ecount, db, order.id, user.id);
  say("3. 전표 재조회", `필드 대조 ${ver.verified ? "일치" : "불일치"} → ERP_VERIFIED`);

  const pdf = await generateOrderPdf(db, storage, order.id, user.id);
  say("4. 발주서 PDF", `생성·보관 완료 (${DEMO_DIR}/ 아래)`);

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
          body: Buffer.from("%PDF-1.4 demo-pi\n%%EOF\n"),
        },
      ],
    },
    { piInbox: PI_INBOX },
  );
  if (!pi.accepted) throw new Error(`PI 거부: ${pi.reason}`);
  say("8. PI 자동 접수", `전용 주소·인증 발신자 확인 → PI_RECEIVED`);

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
  const files = await db
    .select({ kind: schema.orderFiles.kind })
    .from(schema.orderFiles)
    .where(eq(schema.orderFiles.orderId, order.id));

  console.log(`\n══ 완료 ══ ${orderNo} → ${done.status} (전표 ${done.slipNo})`);
  console.log(`파일 이력: ${files.map((f) => f.kind).join(", ")}`);
  console.log(`감사 로그 ${audits.length}건: ${[...new Set(audits.map((a) => a.action))].join(", ")}`);
}

main()
  .catch((e) => {
    console.error("데모 실패:", e);
    process.exitCode = 1;
  })
  .finally(() => client.end());
