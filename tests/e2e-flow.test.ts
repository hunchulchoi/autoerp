import { randomUUID } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { createDb, schema } from "../db";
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
import { hasDb } from "./env";

const SECRET = "test-state-secret";
const PI_INBOX = "pi@autoerp.test";

const SEOUL_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" });
/** 서버 TZ와 무관하게 서울 달력 일자를 더한다 — lib/approval-callback과 같은 방식 */
const addDaysStr = (d: string, n: number) => {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
};

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * E2E — 한 발주 건이 확인→ERP 등록·재조회→PDF→품의→공장 메일→PI 수신→
 * 명판 날인→선금 요청→CLOSED까지 전 파이프라인을 통과하는지 검증한다.
 * 외부 시스템은 fetch 수준 Mock + 실제 어댑터(Ecount·Hiworks) 조합 —
 * 인증·external_calls 기록·응답 파싱까지 실제 계약 경로를 탄다.
 * 수용 기준의 통합 확인 지점:
 *   2. 확인 전 전표 등록 불가 (중복 발주번호는 order-register 단위 테스트)
 *   3. 재조회 필드 불일치 → ERP_VERIFICATION_FAILED 표시
 *   5. 콜백 위변조 거부 후 정당 콜백 수렴
 *   6. 실패 단계 보존 후 중단 단계부터 재실행·부작용(전표) 중복 없음
 */
describe.skipIf(!hasDb)("E2E 전체 파이프라인 (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  const dir = mkdtempSync(join(tmpdir(), "e2e-"));
  const storage = createLocalFileStorage(dir);
  const ids: { factory?: string; user?: string; item?: string } = {};

  const draftOpts: ApprovalDraftOptions = {
    callbackUrl: "http://app.test/api/approval/callback",
    stateSecret: SECRET,
    formIds: { order: "FORM_ORDER", pi_seal: "FORM_PI", advance: "FORM_ADV" },
    stateTtlMs: 24 * 60 * 60_000,
  };

  /**
   * 하이웍스 Mock — 문서별 상태를 추적한다. 콜백 전에 테스트가
   * setRemote(attempt, "complete")로 해당 문서만 승인 처리한다.
   */
  const docStatus = new Map<string, string>();
  let docSeq = 0;
  const hiworks = new HiworksAdapter(
    {
      baseUrl: "http://mock.test/mock/hiworks",
      accessToken: "hw-token",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const call = { url: String(url), init };
        const path = call.url.split("?")[0];
        // Bearer 토큰 없는 요청은 실서버처럼 401 — 어댑터가 인증을 붙이는지 검증
        const auth = (init?.headers as Record<string, string>)?.authorization;
        if (auth !== "Bearer hw-token") return jsonRes({ error: "unauthorized" }, 401);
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
          const approvalId = `AID-E2E-${++docSeq}`;
          docStatus.set(approvalId, "progress");
          return jsonRes({
            approval_key: `KEY-E2E-${docSeq}`,
            approval_id: approvalId,
            login_url: "http://mock.test/popup",
          });
        }
        return jsonRes({ error: "unexpected" }, 404);
      }) as typeof fetch,
      retry: { maxAttempts: 1 },
    },
    db,
  );

  /**
   * 이카운트 Mock — 실제 EcountAdapter 위에서 zone/login 세션·
   * external_calls 기록·응답 파싱을 전부 타고, 저장소만 메모리다.
   * - POST /purchase-orders: 발주번호 기준으로 중복을 흡수한다 — 결과 불명
   *   후 재전송돼도 같은 slipNo로 수렴해 이중 전표가 생기지 않는다.
   * - GET /purchase-orders/{slipNo}: POST 시점에 저장된 복사본을 돌려준다 —
   *   요청 객체를 재사용하지 않아 필드 대조가 실제 비교를 한다.
   */
  const slipStore = new Map<string, Record<string, unknown>>();
  const slipByIdem = new Map<string, string>();
  let slipSeq = 0;
  /** true면 다음 전표 POST는 저장 후에도 500을 돌린다 — 등록 결과 불명 재현 */
  let failNextSlipPost = false;
  const ecount = new EcountAdapter(
    {
      baseUrl: "http://mock.test/mock/ecount",
      companyId: "E2ECO",
      userId: "tester",
      apiKey: "mock-key",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const call = { url: String(url), init };
        const path = call.url.split("?")[0];
        if (path.endsWith("/auth/zone")) return jsonRes({ Data: { ZONE: "AA" } });
        if (path.endsWith("/auth/login"))
          return jsonRes({ Data: { SESSION_ID: "SES-E2E" } });
        // 업무 경로는 세션 필수 — 어댑터가 session_id를 붙이는지 검증
        const session = new URL(call.url).searchParams.get("session_id");
        if (session !== "SES-E2E") return jsonRes({ error: "session_expired" }, 401);
        if (init?.method === "POST" && path.endsWith("/purchase-orders")) {
          const dto = JSON.parse(String(init.body)) as Record<string, unknown>;
          // 건별 멱등키(DTO 본문에 실림)로 중복을 흡수 — 재전송은 같은 전표로 수렴
          const idem = String(dto.idempotencyKey);
          const existing = slipByIdem.get(idem);
          if (existing) return jsonRes({ Data: { SLIP_NO: existing } });
          const slipNo = `SLIP-E2E-${++slipSeq}`;
          slipStore.set(
            slipNo,
            JSON.parse(JSON.stringify(dto)) as Record<string, unknown>,
          );
          slipByIdem.set(idem, slipNo);
          if (failNextSlipPost) {
            failNextSlipPost = false;
            return jsonRes({ error: "stored but respond 500" }, 500);
          }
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

  const fcode = `E2E${Date.now() % 1000}`;
  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: fcode,
        name: "E2E공장",
        contactEmail: "factory@e2e.test",
        advanceRatio: 0.3,
        // approval-callback 테스트가 오늘~+10일 카운터를 비우므로 윈도 밖으로 잡는다
        advanceDays: 30,
      })
      .returning();
    ids.factory = f.id;
    const [u] = await db
      .insert(schema.users)
      .values({
        email: `e2e${Date.now() % 100000}@test.local`,
        name: "e2e담당",
        role: "order_manager",
      })
      .returning();
    ids.user = u.id;
    const [i] = await db
      .insert(schema.items)
      .values({
        sku: `E2E-${Date.now()}`,
        name: "E2E품목",
        factoryId: f.id,
        minOrderQty: 10,
        orderUnit: 10,
        unitCost: 5000,
      })
      .returning();
    ids.item = i.id;
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function makeOrder(
    status: (typeof schema.purchaseOrders.$inferInsert)["status"],
  ) {
    const [o] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: ids.factory!,
        orderDate: "2026-03-10",
        idempotencyKey: randomUUID(),
        status,
        currency: "KRW",
        totalAmount: 50_000,
        deliveryDate: "2026-03-20",
      })
      .returning();
    await db.insert(schema.orderLines).values({
      orderId: o.id,
      itemId: ids.item!,
      availableQty: 0,
      openOrderQty: 0,
      monthlyAvgSales: 0,
      coefficient: 1,
      baseQty: 10,
      adjustmentQty: 0,
      finalQty: 10,
      unitCost: 5000,
      lineAmount: 50_000,
    });
    return o;
  }

  const getOrder = (id: string) =>
    db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, id))
      .then((r) => r[0]);

  async function latestAttempt(orderId: string, docType: "order" | "pi_seal" | "advance") {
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

  /** 상신(progress) 콜백 — 결례 이벤트(complete/rejected)는 상신 후에만 수렴한다 */
  async function submitCb(orderId: string, att: Parameters<typeof cbQuery>[1]) {
    docStatus.set(att.approvalId!, "progress");
    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(orderId, att, "progress"),
      { stateSecret: SECRET },
    );
    expect(res.accepted).toBe(true);
  }

  const auditActions = (orderId: string) =>
    db
      .select({ action: schema.auditLogs.action })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, orderId))
      .then((r) => r.map((x) => x.action));

  it("확인 전 전표 등록은 불가하고 발주번호도 없다 (수용 기준 2)", async () => {
    const o = await makeOrder("PENDING_CONFIRM");
    await expect(registerSlip(ecount, db, o.id, ids.user)).rejects.toThrow(
      /CONFIRMED/,
    );
    const after = await getOrder(o.id);
    expect(after.status).toBe("PENDING_CONFIRM");
    expect(after.orderNo).toBeNull();
    expect(after.slipNo).toBeNull();
  });

  it("한 건이 PENDING_CONFIRM → CLOSED까지 전 단계를 통과한다", async () => {
    const o = await makeOrder("PENDING_CONFIRM");

    // 1. 담당자 확인 → 발주번호 채번
    const { orderNo } = await confirmOrder(db, o.id, ids.user!);
    expect(orderNo).toMatch(/^PO-[A-Za-z0-9]+-\d{8}-\d+$/);
    expect((await getOrder(o.id)).status).toBe("CONFIRMED");

    // 2. ERP 전표 등록 → 3. 즉시 재조회 필드 대조
    const { slipNo } = await registerSlip(ecount, db, o.id, ids.user!);
    expect(slipNo).toMatch(/^SLIP-E2E-/);
    expect((await getOrder(o.id)).status).toBe("ERP_REGISTERING");
    const ver = await verifySlip(ecount, db, o.id, ids.user!);
    expect(ver.verified).toBe(true);
    expect((await getOrder(o.id)).status).toBe("ERP_VERIFIED");

    // 4. 발주서 PDF 생성·보관
    const pdf = await generateOrderPdf(db, storage, o.id, ids.user!);
    expect(pdf.fileId).toBeTruthy();
    expect((await getOrder(o.id)).status).toBe("PDF_READY");

    // 5. 발주 품의 기안 → 6. 콜백 승인 (progress 없이 complete도 수렴)
    await draftApproval(db, storage, hiworks, o.id, "order", draftOpts, ids.user);
    expect((await getOrder(o.id)).status).toBe("APPROVAL_DRAFTED");
    const att1 = await latestAttempt(o.id, "order");
    await submitCb(o.id, att1);
    docStatus.set(att1.approvalId!, "complete");
    const cb1 = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o.id, att1, "complete"),
      { stateSecret: SECRET },
    );
    expect(cb1.accepted).toBe(true);
    expect((await getOrder(o.id)).status).toBe("MAIL_PENDING");

    // 7. 공장 메일 발송 (만료 다운로드 링크 + 전용 수신 주소 안내)
    const mail = await sendFactoryMail(db, hiworks, o.id, {
      linkSecret: SECRET,
      publicBaseUrl: "https://app.test",
      piInbox: PI_INBOX,
      actorId: ids.user!,
    });
    expect(mail.downloadLink).toContain("/files/");
    expect((await getOrder(o.id)).status).toBe("PI_WAITING");

    // 8. 공장 회신 PI 자동 접수 — 전용 수신 주소·인증된 공장 발신자
    const pi = await ingestPiMail(
      db,
      storage,
      {
        to: PI_INBOX,
        from: "factory@e2e.test",
        fromVerified: true,
        subject: `[PI] ${orderNo} 선적 서류`,
        attachments: [
          {
            fileName: `PI-${orderNo}.pdf`,
            body: Buffer.from("%PDF-1.4 fake-pi-body\n%%EOF\n"),
          },
        ],
      },
      { piInbox: PI_INBOX },
    );
    expect(pi).toMatchObject({ accepted: true });
    expect((await getOrder(o.id)).status).toBe("PI_RECEIVED");

    // 9. 명판 날인 기안 → 승인 시 선금액·요청일이 같은 트랜잭션에 배정
    await draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "pi_seal",
      draftOpts,
      ids.user,
    );
    expect((await getOrder(o.id)).status).toBe("SEAL_DRAFTED");
    const att2 = await latestAttempt(o.id, "pi_seal");
    await submitCb(o.id, att2);
    docStatus.set(att2.approvalId!, "complete");
    const cb2 = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o.id, att2, "complete"),
      { stateSecret: SECRET },
    );
    expect(cb2.accepted).toBe(true);
    const scheduled = await getOrder(o.id);
    expect(scheduled.status).toBe("ADVANCE_SCHEDULED");
    // 선금액 = 50,000 × 0.3 = 15,000
    expect(scheduled.advanceAmount).toBeCloseTo(15_000);
    // 요청일 = 승인일(서울)+30일부터, 4건/일 한도가 찬 날은 뒤로 밀린다 —
    // 다른 테스트 파일이 같은 일자 카운터를 채울 수 있어 범위로 검증한다
    const base = addDaysStr(SEOUL_DATE.format(new Date()), 30);
    expect(scheduled.advanceRequestDate! >= base).toBe(true);
    expect(scheduled.advanceRequestDate! <= addDaysStr(base, 370)).toBe(true);
    const [slot] = await db
      .select({ used: schema.advanceRequestDates.usedCount })
      .from(schema.advanceRequestDates)
      .where(
        eq(
          schema.advanceRequestDates.requestDate,
          scheduled.advanceRequestDate!,
        ),
      );
    expect(slot.used).toBeGreaterThanOrEqual(1);

    // 10. 선금 지급 요청 기안 → 승인 → CLOSED
    await draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "advance",
      draftOpts,
      ids.user,
    );
    expect((await getOrder(o.id)).status).toBe("ADVANCE_DRAFTED");
    const att3 = await latestAttempt(o.id, "advance");
    await submitCb(o.id, att3);
    docStatus.set(att3.approvalId!, "complete");
    const cb3 = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o.id, att3, "complete"),
      { stateSecret: SECRET },
    );
    expect(cb3.accepted).toBe(true);

    const done = await getOrder(o.id);
    expect(done.status).toBe("CLOSED");
    expect(done.failedStep).toBeNull();
    expect(done.slipNo).toBe(slipNo);

    // 파일 이력: 발주서 PDF + PI
    const files = await db
      .select({ kind: schema.orderFiles.kind })
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, o.id));
    expect(files.map((f) => f.kind).sort()).toEqual(["order_pdf", "pi"]);

    // 감사 로그: 전 단계의 업무 행위가 남아 있다
    const acts = await auditActions(o.id);
    for (const a of [
      "order.confirmed",
      "erp.registered",
      "erp.verified",
      "pdf.generated",
      "mail.sent",
      "pi.received",
      "advance.scheduled",
    ]) {
      expect(acts).toContain(a);
    }
    expect(acts.filter((a) => a === "approval.drafted")).toHaveLength(3);
    expect(acts.filter((a) => a === "approval.completed")).toHaveLength(3);
  });

  it("위변조된 승인 콜백은 전이하지 않고 감사에 거부가 남는다 (수용 기준 5)", async () => {
    const o = await makeOrder("PENDING_CONFIRM");
    await confirmOrder(db, o.id, ids.user!);
    await registerSlip(ecount, db, o.id, ids.user!);
    await verifySlip(ecount, db, o.id, ids.user!);
    await generateOrderPdf(db, storage, o.id, ids.user!);
    await draftApproval(db, storage, hiworks, o.id, "order", draftOpts, ids.user);
    const att = await latestAttempt(o.id, "order");

    // state의 nonce를 바꾼 위변조 콜백 — HMAC이 맞지 않아 거부된다.
    // payload를 믿을 수 없어 발주에 연결되지 않는 orphan 감사로 기록된다
    const q = cbQuery(o.id, att, "complete");
    const forged = JSON.parse(q.state as string) as Record<string, unknown>;
    forged.nonce = randomUUID();
    const tampered = { ...q, state: JSON.stringify(forged) };
    const rejectedBefore = await db
      .select({ id: schema.auditLogs.id })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "callback.rejected"));
    const res = await handleApprovalCallback(db, hiworks, tampered, {
      stateSecret: SECRET,
    });
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("hmac_mismatch");
    expect((await getOrder(o.id)).status).toBe("APPROVAL_DRAFTED");
    // payload를 믿을 수 없어 orphan으로 기록된다 — 이 콜백이 정확히 1건 추가
    const rejectedAfter = await db
      .select({ id: schema.auditLogs.id })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "callback.rejected"));
    expect(rejectedAfter.length).toBe(rejectedBefore.length + 1);

    // 정당한 콜백은 이어서 처리된다 — 위변조 시도가 흐름을 깨지 않는다.
    // 단, 결례는 상신(progress) 경유 후에만 수렴한다
    await submitCb(o.id, att);
    docStatus.set(att.approvalId!, "complete");
    const ok = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o.id, att, "complete"),
      { stateSecret: SECRET },
    );
    expect(ok.accepted).toBe(true);
    expect((await getOrder(o.id)).status).toBe("MAIL_PENDING");
  });

  it("ERP 등록 결과가 불명하면 실패 단계를 보존하고 재실행은 같은 전표로 수렴한다 (수용 기준 6)", async () => {
    const o = await makeOrder("PENDING_CONFIRM");
    const { orderNo } = await confirmOrder(db, o.id, ids.user!);

    // 서버는 전표를 저장했지만 응답이 500 — 클라이언트는 결과를 모른다
    failNextSlipPost = true;
    await expect(registerSlip(ecount, db, o.id, ids.user!)).rejects.toThrow();
    const mid = await getOrder(o.id);
    expect(mid.status).toBe("ERP_REGISTERING");
    expect(mid.failedStep).toBe("ERP_REGISTER");
    expect(mid.slipNo).toBeNull();

    // 중단 단계(ERP_REGISTER)부터 재실행 — 같은 멱등키라 서버가 기존 전표로 수렴
    const { slipNo } = await registerSlip(ecount, db, o.id, ids.user!);
    const done = await getOrder(o.id);
    expect(done.slipNo).toBe(slipNo);
    expect(done.failedStep).toBeNull();
    // 부작용 중복 없음 — 두 번의 POST가 도달해도 서버 저장소의 전표는 하나다
    const slipsForOrder = [...slipStore.values()].filter(
      (d) => d.orderNo === orderNo,
    );
    expect(slipsForOrder).toHaveLength(1);
    // 재시도가 step.retried 감사를 남겼다
    expect(await auditActions(o.id)).toContain("step.retried");
    // 어댑터를 통해 external_calls에 실제 호출 이력이 기록됐다
    const ext = await db
      .select({ op: schema.externalCalls.operation })
      .from(schema.externalCalls)
      .where(eq(schema.externalCalls.orderId, o.id));
    expect(ext.filter((e) => e.op === "erp.registerSlip").length).toBe(2);
  });

  it("재조회한 전표 필드가 요청과 다르면 검증 실패로 멈추고, 바로잡으면 재검증된다 (수용 기준 3)", async () => {
    const o = await makeOrder("PENDING_CONFIRM");
    await confirmOrder(db, o.id, ids.user!);
    const { slipNo } = await registerSlip(ecount, db, o.id, ids.user!);

    // ERP 저장값이 요청과 다르다 — 총액이 1 증가한 것으로 흉내낸다
    const stored = slipStore.get(slipNo)!;
    stored.totalAmount = Number(stored.totalAmount) + 1;

    const ver = await verifySlip(ecount, db, o.id, ids.user!);
    expect(ver.verified).toBe(false);
    expect(ver.mismatches?.some((m) => m.startsWith("totalAmount"))).toBe(true);
    const done = await getOrder(o.id);
    expect(done.status).toBe("ERP_VERIFICATION_FAILED");
    // 불일치 상세(전표번호·필드·원본 요청)가 감사에 남아 사용자에게 표시 가능하다
    const acts = await db
      .select({ detail: schema.auditLogs.detail })
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.orderId, o.id),
          eq(schema.auditLogs.action, "erp.verification_failed"),
        ),
      );
    const detail = acts[0].detail as {
      slipNo?: string;
      mismatches?: string[];
      request?: unknown;
    };
    expect(detail.slipNo).toBe(slipNo);
    expect(detail.mismatches?.length).toBeGreaterThan(0);
    expect(detail.request).toMatchObject({ orderNo: done.orderNo });

    // 운영자가 ERP 측 값을 바로잡으면 ERP_VERIFICATION_FAILED에서 재검증해 통과한다
    stored.totalAmount = Number(stored.totalAmount) - 1;
    const re = await verifySlip(ecount, db, o.id, ids.user!);
    expect(re.verified).toBe(true);
    expect((await getOrder(o.id)).status).toBe("ERP_VERIFIED");
  });
});
