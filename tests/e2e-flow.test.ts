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
import type { EcountAdapter } from "../lib/ecount";
import { hasDb } from "./env";

const SECRET = "test-state-secret";
const PI_INBOX = "pi@autoerp.test";

/**
 * E2E — 한 발주 건이 확인→ERP 등록·재조회→PDF→품의→공장 메일→PI 수신→
 * 명판 날인→선금 요청→CLOSED까지 전 파이프라인을 통과하는지 검증한다.
 * 수용 기준의 통합 확인 지점 (외부 시스템은 Mock 계약):
 *   2. 확인 전 전표 등록 불가 + 중복 발주번호 없음
 *   5. 콜백 위변조·재전송 견딤
 *   6. 실패 단계 보존 없이 끝까지 수렴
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

  type FetchCall = { url: string; init?: RequestInit };
  /** 원격 문서 상태 — 콜백 전에 이 값을 바꿔 승인·반려를 흉내낸다 */
  let remoteStatus = "progress";
  const hiworksCalls: FetchCall[] = [];
  const hiworks = new HiworksAdapter(
    {
      baseUrl: "http://mock.test/mock/hiworks",
      accessToken: "hw-token",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const call = { url: String(url), init };
        hiworksCalls.push(call);
        if (call.url.includes("/mail/send")) {
          const to = JSON.parse(String(init?.body ?? "{}")).to as string;
          return new Response(JSON.stringify({ sent: [to], invalid: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (call.url.includes("/notify")) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (call.init?.method === "GET" || !call.init?.method) {
          return new Response(
            JSON.stringify({ approval_id: "AID-1", status: remoteStatus }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            approval_key: "KEY-X",
            approval_id: `AID-${randomUUID().slice(0, 6)}`,
            login_url: "http://mock.test/popup",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
      retry: { maxAttempts: 1 },
    },
    db,
  );

  /** 등록 요청 DTO를 그대로 저장값으로 돌려주는 이카운트 mock — 필드 대조 통과 */
  const postedBodies: unknown[] = [];
  const ecount = {
    post: async (_p: string, body: unknown) => {
      postedBodies.push(body);
      return { Data: { SLIP_NO: `SLIP-E2E-${postedBodies.length}` } };
    },
    get: async () => ({
      Data: {
        ...(postedBodies[postedBodies.length - 1] as object),
        slipNo: `SLIP-E2E-${postedBodies.length}`,
      },
    }),
  } as unknown as EcountAdapter;

  const fcode = `E2E${Date.now() % 1000}`;
  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: fcode,
        name: "E2E공장",
        contactEmail: "factory@e2e.test",
        advanceRatio: 0.3,
        advanceDays: 7,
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
    remoteStatus = "complete";
    const att1 = await latestAttempt(o.id, "order");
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
    remoteStatus = "complete";
    const att2 = await latestAttempt(o.id, "pi_seal");
    const cb2 = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o.id, att2, "complete"),
      { stateSecret: SECRET },
    );
    expect(cb2.accepted).toBe(true);
    const scheduled = await getOrder(o.id);
    expect(scheduled.status).toBe("ADVANCE_SCHEDULED");
    // 50,000 × 0.3 = 15,000 / 요청일 = 승인일 + 7일 (분산으로 밀릴 수 있음)
    expect(scheduled.advanceAmount).toBeCloseTo(15_000);
    expect(scheduled.advanceRequestDate).toBeTruthy();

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
    remoteStatus = "complete";
    const att3 = await latestAttempt(o.id, "advance");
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
    const res = await handleApprovalCallback(db, hiworks, tampered, {
      stateSecret: SECRET,
    });
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("hmac_mismatch");
    expect((await getOrder(o.id)).status).toBe("APPROVAL_DRAFTED");
    const orphan = await db
      .select({ action: schema.auditLogs.action })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "callback.rejected"));
    expect(orphan.length).toBeGreaterThan(0);

    // 정당한 콜백은 이어서 처리된다 — 위변조 시도가 흐름을 깨지 않는다
    remoteStatus = "complete";
    const ok = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o.id, att, "complete"),
      { stateSecret: SECRET },
    );
    expect(ok.accepted).toBe(true);
    expect((await getOrder(o.id)).status).toBe("MAIL_PENDING");
  });
});
