import { randomUUID, createHmac } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../db";
import {
  buildApprovalDocument,
  buildApprovalState,
  draftApproval,
  verifyApprovalState,
  type ApprovalDraftOptions,
} from "../lib/approval-draft";
import { HiworksAdapter } from "../lib/hiworks";
import { ExternalHttpError } from "../lib/retry";
import { createLocalFileStorage } from "../lib/order-pdf";
import { hasDb } from "./env";

const SECRET = "test-state-secret";

describe("결재 state payload", () => {
  const exp = new Date("2030-01-01T00:00:00Z");

  it("orderId·attempt·nonce·expiresAt·hmac을 포함한다", () => {
    const state = buildApprovalState(
      { orderId: "o1", attemptId: "a1", nonce: "n1", expiresAt: exp },
      SECRET,
    );
    const parsed = JSON.parse(state);
    expect(parsed.orderId).toBe("o1");
    expect(parsed.attemptId).toBe("a1");
    expect(parsed.nonce).toBe("n1");
    expect(parsed.expiresAt).toBe(exp.toISOString());
    const expectHmac = createHmac("sha256", SECRET)
      .update(`o1.a1.n1.${exp.toISOString()}`)
      .digest("hex");
    expect(parsed.hmac).toBe(expectHmac);
  });

  it("verify: 정상 state는 통과한다", () => {
    const state = buildApprovalState(
      { orderId: "o1", attemptId: "a1", nonce: "n1", expiresAt: exp },
      SECRET,
    );
    const v = verifyApprovalState(state, SECRET, new Date("2029-01-01"));
    expect(v.valid).toBe(true);
    if (v.valid) expect(v.payload.orderId).toBe("o1");
  });

  it("verify: 위변조(hmac 불일치)는 거부한다", () => {
    const state = buildApprovalState(
      { orderId: "o1", attemptId: "a1", nonce: "n1", expiresAt: exp },
      SECRET,
    );
    const tampered = JSON.parse(state);
    tampered.orderId = "o2";
    const v = verifyApprovalState(JSON.stringify(tampered), SECRET);
    expect(v).toMatchObject({ valid: false, reason: "hmac_mismatch" });
    // 위변조 가능성 있는 payload는 노출하지 않는다
    expect(v).not.toHaveProperty("payload");
  });

  it("verify: 다른 비밀키·만료·깨진 JSON도 거부한다", () => {
    const state = buildApprovalState(
      { orderId: "o1", attemptId: "a1", nonce: "n1", expiresAt: exp },
      SECRET,
    );
    expect(verifyApprovalState(state, "wrong-secret").valid).toBe(false);
    const past = buildApprovalState(
      {
        orderId: "o1",
        attemptId: "a1",
        nonce: "n1",
        expiresAt: new Date("2020-01-01"),
      },
      SECRET,
    );
    const v = verifyApprovalState(past, SECRET, new Date("2029-01-01"));
    expect(v).toMatchObject({ valid: false, reason: "expired" });
    // 만료된 진짜 payload는 내용을 돌려준다 (만료 처리용)
    expect(v).toHaveProperty("payload");
    expect(verifyApprovalState("not-json", SECRET).valid).toBe(false);
  });

  it("빈 비밀키는 서명도 검증도 하지 않는다", () => {
    const exp2 = new Date("2030-01-01T00:00:00Z");
    expect(() =>
      buildApprovalState(
        { orderId: "o1", attemptId: "a1", nonce: "n1", expiresAt: exp2 },
        "",
      ),
    ).toThrow();
    const good = buildApprovalState(
      { orderId: "o1", attemptId: "a1", nonce: "n1", expiresAt: exp2 },
      SECRET,
    );
    // 빈 키로 만든 위조 state도, 빈 키 검증도 통과하지 않는다
    const forged = JSON.parse(good);
    forged.hmac = createHmac("sha256", "")
      .update(`o1.a1.n1.${exp2.toISOString()}`)
      .digest("hex");
    expect(verifyApprovalState(JSON.stringify(forged), "")).toMatchObject({
      valid: false,
      reason: "unconfigured",
    });
    expect(verifyApprovalState(good, "   ")).toMatchObject({
      valid: false,
      reason: "unconfigured",
    });
  });
});

describe("buildApprovalDocument", () => {
  const order = {
    orderNo: "PO-A-1",
    orderDate: "2026-02-20",
    deliveryDate: "2026-03-01",
    currency: "KRW",
    totalAmount: 150_000,
    slipNo: "SLIP-1",
    advanceAmount: 45_000,
    advanceRequestDate: "2026-02-25",
  };
  const factory = { code: "FA", name: "공장A" };
  const lines = [
    { sku: "A1", name: "품목1", qty: 30, unitCost: 5000, amount: 150_000 },
  ];

  it("order: 발주 품의 — PDF 첨부 kind와 요약 본문", () => {
    const doc = buildApprovalDocument("order", { order, factory, lines });
    expect(doc.subject).toContain("발주 품의");
    expect(doc.subject).toContain("PO-A-1");
    expect(doc.contents).toContain("공장A");
    expect(doc.contents).toContain("품목1");
    expect(doc.fileKind).toBe("order_pdf");
  });

  it("pi_seal: PI 명판 날인 — pi 파일 첨부", () => {
    const doc = buildApprovalDocument("pi_seal", { order, factory, lines });
    expect(doc.subject).toContain("명판");
    expect(doc.fileKind).toBe("pi");
  });

  it("advance: 선금 지급 요청 — 금액·요청일이 본문에 들어간다", () => {
    const doc = buildApprovalDocument("advance", { order, factory, lines });
    expect(doc.subject).toContain("선금");
    expect(doc.contents).toContain("45,000");
    expect(doc.contents).toContain("2026-02-25");
    expect(doc.fileKind).toBeNull();
  });
});

describe.skipIf(!hasDb)("draftApproval (실DB)", () => {
  const db = createDb();
  const dir = mkdtempSync(join(tmpdir(), "apv-"));
  const storage = createLocalFileStorage(dir);
  const ids: { factory?: string; user?: string; item?: string } = {};
  const orderIds: string[] = [];

  const opts: ApprovalDraftOptions = {
    callbackUrl: "http://app.test/api/approval/callback",
    stateSecret: SECRET,
    formIds: { order: "FORM_ORDER", pi_seal: "FORM_PI", advance: "FORM_ADV" },
    stateTtlMs: 24 * 60 * 60_000,
  };

  type FetchCall = { url: string; init?: RequestInit };
  function makeHiworks(
    handler: (call: FetchCall) => Response | Promise<Response>,
    calls: FetchCall[] = [],
  ) {
    const fetchImpl = async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const call = { url: String(url), init };
      calls.push(call);
      return handler(call);
    };
    return new HiworksAdapter(
      {
        baseUrl: "http://mock.test/mock/hiworks",
        accessToken: "hw-token",
        fetchImpl: fetchImpl as typeof fetch,
        retry: { maxAttempts: 1 },
      },
      db,
    );
  }
  const okHandler = () =>
    new Response(
      JSON.stringify({
        approval_key: "KEY-X",
        approval_id: `AID-${randomUUID().slice(0, 6)}`,
        login_url: "http://mock.test/popup",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const fcode = `AF${Date.now() % 100000}`;
  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: fcode,
        name: "결재테스트공장",
        contactEmail: "af@test.local",
        advanceRatio: 0.3,
        advanceDays: 7,
      })
      .returning();
    ids.factory = f.id;
    const [u] = await db
      .insert(schema.users)
      .values({
        email: `af${Date.now() % 100000}@test.local`,
        name: "af",
        role: "order_manager",
      })
      .returning();
    ids.user = u.id;
    const [i] = await db
      .insert(schema.items)
      .values({
        sku: `AF-${Date.now()}`,
        name: "결재테스트품목",
        factoryId: f.id,
        minOrderQty: 10,
        orderUnit: 10,
        unitCost: 5000,
      })
      .returning();
    ids.item = i.id;
  });

  async function makeOrder(
    status: (typeof schema.purchaseOrders.$inferInsert)["status"],
    extra: Partial<typeof schema.purchaseOrders.$inferInsert> = {},
  ) {
    const [o] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: ids.factory!,
        orderDate: "2026-02-20",
        idempotencyKey: randomUUID(),
        status,
        orderNo: `PO-AF-${randomUUID().slice(0, 8)}`,
        currency: "KRW",
        totalAmount: 50_000,
        ...extra,
      })
      .returning();
    orderIds.push(o.id);
    return o;
  }

  async function makeLine(orderId: string) {
    return db.insert(schema.orderLines).values({
      orderId,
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
  }

  async function attachPdf(orderId: string, fileName = "po.pdf") {
    const s3Key = `orders/${orderId}/${fileName}`;
    await storage.put(s3Key, Buffer.from("%PDF-fake"));
    await db.insert(schema.orderFiles).values({
      orderId,
      kind: "order_pdf",
      s3Key,
      fileName,
    });
    return s3Key;
  }

  afterAll(async () => {
    for (const id of orderIds) {
      await db
        .delete(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, id));
      await db.delete(schema.orderLines).where(eq(schema.orderLines.orderId, id));
      await db.delete(schema.orderFiles).where(eq(schema.orderFiles.orderId, id));
      await db.delete(schema.auditLogs).where(eq(schema.auditLogs.orderId, id));
      await db
        .delete(schema.externalCalls)
        .where(eq(schema.externalCalls.orderId, id));
      await db.delete(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, id));
    }
    if (ids.item) await db.delete(schema.items).where(eq(schema.items.id, ids.item));
    if (ids.user) await db.delete(schema.users).where(eq(schema.users.id, ids.user));
    if (ids.factory)
      await db.delete(schema.factories).where(eq(schema.factories.id, ids.factory));
    rmSync(dir, { recursive: true, force: true });
  });

  it("order: PDF_READY → APPROVAL_DRAFTED + 기안 행·팝업 URL·PDF 첨부·감사 로그", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    const s3Key = await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts, ids.user);

    expect(res.approvalId).toMatch(/^AID-/);
    expect(res.popupUrl).toBe("http://mock.test/popup");
    // 하이웍스 요청 계약
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.form_id).toBe("FORM_ORDER");
    expect(body.callback_url).toBe(opts.callbackUrl);
    expect(body.subject).toContain(o.orderNo);
    // 결정론적 멱등키 — 롤백 후 재시도가 같은 키·같은 attemptId를 쓴다
    expect(body.idempotency_key).toBe(`approval-draft-${o.id}-order-1`);
    // 첨부는 order_files의 PDF를 base64로
    expect(body.files[0].name).toBe("po.pdf");
    expect(Buffer.from(body.files[0].base64, "base64").toString()).toBe(
      "%PDF-fake",
    );
    // state payload — hmac·nonce·만료 유효
    const st = verifyApprovalState(body.state, SECRET);
    expect(st.valid).toBe(true);
    if (!st.valid) expect.unreachable();
    expect(st.payload.orderId).toBe(o.id);

    // DB 상태
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("APPROVAL_DRAFTED");
    expect(order.failedStep).toBeNull();

    const [att] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(att.docType).toBe("order");
    expect(att.attemptNo).toBe(1);
    expect(att.approvalId).toBe(res.approvalId);
    expect(att.popupUrl).toBe("http://mock.test/popup");
    expect(att.status).toBe("drafted");
    // state의 attemptId·nonce가 기안 행과 일치
    expect(st.payload.attemptId).toBe(att.id);
    expect(st.payload.nonce).toBe(att.stateNonce);
    expect(s3Key).toContain(o.id);

    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const drafted = audits.find((a) => a.action === "approval.drafted");
    expect(drafted).toBeTruthy();
    expect(drafted?.actorId).toBe(ids.user);
  });

  it("멱등: 기안이 이미 있으면 재호출해도 새 문서를 만들지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const first = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    const second = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(second.attemptId).toBe(first.attemptId);
    expect(second.popupUrl).toBe(first.popupUrl);
    expect(calls).toHaveLength(1); // POST 한 번뿐
  });

  it("종결된 문서(deleted/canceled/rejected)는 재사용하지 않고 새로 기안한다", async () => {
    const o = await makeOrder("APPROVAL_DRAFTED"); // 취소·삭제 후 재기안 대기
    await makeLine(o.id);
    await attachPdf(o.id);
    // 이전 기안이 삭제된 상태로 남아 있다
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 1,
      approvalId: "AID-DEAD",
      approvalKey: "K",
      popupUrl: "http://mock.test/old",
      status: "deleted",
      stateNonce: "old",
      stateExpiresAt: new Date(Date.now() + 60_000),
    });
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(calls).toHaveLength(1); // 새 문서를 만든다
    expect(res.approvalId).not.toBe("AID-DEAD");
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(2);
    expect(atts.find((a) => a.id === res.attemptId)?.attemptNo).toBe(2);
  });

  it("state가 만료된 기안은 재사용하지 않고 새로 기안한다", async () => {
    const o = await makeOrder("APPROVAL_DRAFTED");
    await makeLine(o.id);
    await attachPdf(o.id);
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 1,
      approvalId: "AID-OLD",
      approvalKey: "K",
      popupUrl: "http://mock.test/old",
      status: "drafted",
      stateNonce: "old-nonce",
      stateExpiresAt: new Date(Date.now() - 1000), // 이미 만료
    });
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(calls).toHaveLength(1); // 만료 기안은 새로 기안
    expect(res.approvalId).not.toBe("AID-OLD");
  });

  it("만료 기안이 있는 건의 재기안이 실패해도 failedStep을 기록한다", async () => {
    const o = await makeOrder("APPROVAL_DRAFTED");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 만료된 이전 기안 — 활성으로 보면 안 된다
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 1,
      approvalId: "AID-EXPIRED",
      approvalKey: "K",
      popupUrl: "http://mock.test/old",
      status: "drafted",
      stateNonce: "old",
      stateExpiresAt: new Date(Date.now() - 1000),
    });
    const failHiworks = makeHiworks(
      () =>
        new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(
      draftApproval(db, storage, failHiworks, o.id, "order", opts),
    ).rejects.toThrow(ExternalHttpError);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBe("APPROVAL_DRAFT");
    expect(order.lastError).toBeTruthy();
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(audits.map((a) => a.action)).toContain("approval.draft_failed");
  });

  it("이미 상신(in_progress)된 기안은 state가 만료돼도 새 문서를 만들지 않는다", async () => {
    const o = await makeOrder("APPROVAL_IN_PROGRESS");
    await makeLine(o.id);
    await attachPdf(o.id);
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 1,
      approvalId: "AID-prog",
      approvalKey: "K-prog",
      popupUrl: "http://mock.test/prog",
      status: "in_progress",
      stateNonce: "n",
      // state는 이미 만료됐지만 결재선이 도는 문서는 그대로 유효하다
      stateExpiresAt: new Date(Date.now() - 1000),
    });
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(res.reused).toBe(true);
    expect(res.approvalId).toBe("AID-prog");
    expect(calls).toHaveLength(0);
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1);
  });

  it("승인 완료(approved)된 기안은 새 문서를 만들지 않고 기존 건을 돌려준다", async () => {
    const o = await makeOrder("APPROVAL_DRAFTED");
    await makeLine(o.id);
    await attachPdf(o.id);
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 1,
      approvalId: "AID-approved",
      approvalKey: "K-approved",
      popupUrl: "http://mock.test/approved",
      status: "approved",
      stateNonce: "n",
      stateExpiresAt: new Date(Date.now() + 60_000),
    });
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(res.reused).toBe(true);
    expect(res.approvalId).toBe("AID-approved");
    expect(res.popupUrl).toBe("http://mock.test/approved");
    expect(calls).toHaveLength(0);
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1);
  });

  it("빈/공백 stateSecret은 기안을 거부한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", {
        ...opts,
        stateSecret: "   ",
      }),
    ).rejects.toThrow(/stateSecret/);
    expect(calls).toHaveLength(0);
  });

  it("커밋됐지만 기안 결과가 없는 시도(크래시·롤백 잔여)는 같은 state로 재개한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 이전 호출이 claim까지 커밋하고 하이웍스 호출 전에 죽은 상태를 재현
    const [pending] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        status: "drafted",
        stateNonce: "pending-nonce",
        stateExpiresAt: new Date(Date.now() + 60 * 60_000),
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(res.reused).toBe(false);
    expect(res.attemptId).toBe(pending.id);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init?.body));
    // 같은 멱등키·같은 state(nonce/만료 포함)로 재전송 — 서버 중복 제거와 일치
    expect(body.idempotency_key).toBe(`approval-draft-${o.id}-order-1`);
    const st = verifyApprovalState(body.state, SECRET);
    if (!st.valid) expect.unreachable();
    expect(st.payload.attemptId).toBe(pending.id);
    expect(st.payload.nonce).toBe("pending-nonce");
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1); // 새 행 없이 같은 시도를 완료했다
  });

  it("내 호출이 실패해도 형제 호출이 기안을 완료했으면 그 결과로 수렴한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    let n = 0;
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(async () => {
      n++;
      if (n === 1) {
        return new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      await new Promise((r) => setTimeout(r, 80));
      return okHandler();
    }, calls);
    const [r1, r2] = await Promise.allSettled([
      draftApproval(db, storage, hiworks, o.id, "order", opts),
      draftApproval(db, storage, hiworks, o.id, "order", opts),
    ]);
    // 적어도 하나는 성공 — 둘 다 성공하면 같은 문서로 수렴
    const ok = [r1, r2].find((r) => r.status === "fulfilled");
    expect(ok).toBeTruthy();
    if (r1.status === "fulfilled" && r2.status === "fulfilled") {
      expect(r1.value.approvalId).toBe(r2.value.approvalId);
    }
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    // 늦은 실패가 성공 건을 덮지 않는다
    expect(order.status).toBe("APPROVAL_DRAFTED");
    expect(order.failedStep).toBeNull();
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1);
  });

  it("pi_seal: PI_RECEIVED → SEAL_DRAFTED", async () => {
    const o = await makeOrder("PI_RECEIVED");
    await makeLine(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "pi_seal", opts);
    expect(res.approvalId).toMatch(/^AID-/);
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.form_id).toBe("FORM_PI");
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("SEAL_DRAFTED");
  });

  it("pi_seal: PI 파일이 있으면 첨부해 보낸다", async () => {
    const o = await makeOrder("PI_RECEIVED");
    await makeLine(o.id);
    const piKey = `orders/${o.id}/pi-1.pdf`;
    await storage.put(piKey, Buffer.from("%PDF-pi"));
    await db.insert(schema.orderFiles).values({
      orderId: o.id,
      kind: "pi",
      fileName: "pi-scan.pdf",
      s3Key: piKey,
    });
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    await draftApproval(db, storage, hiworks, o.id, "pi_seal", opts);
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.files).toHaveLength(1);
    expect(body.files[0].name).toBe("pi-scan.pdf");
    expect(Buffer.from(body.files[0].base64, "base64").toString()).toBe(
      "%PDF-pi",
    );
  });

  it("advance: 선금 요청액·요청일이 없으면 기안하지 않고 실패 단계를 기록한다", async () => {
    const o = await makeOrder("ADVANCE_SCHEDULED");
    await makeLine(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    await expect(
      draftApproval(db, storage, hiworks, o.id, "advance", opts),
    ).rejects.toThrow(/선금/);
    expect(calls).toHaveLength(0);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBe("ADVANCE_DRAFT");
  });

  it("advance: ADVANCE_SCHEDULED → ADVANCE_DRAFTED", async () => {
    const o = await makeOrder("ADVANCE_SCHEDULED", {
      advanceAmount: 15_000,
      advanceRequestDate: "2026-02-25",
    });
    await makeLine(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    await draftApproval(db, storage, hiworks, o.id, "advance", opts);
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.form_id).toBe("FORM_ADV");
    expect(body.contents).toContain("15,000");
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("ADVANCE_DRAFTED");
  });

  it("허용되지 않은 상태에서는 기안하지 않는다", async () => {
    const o = await makeOrder("DRAFT");
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", opts),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("order 기안에 발주서 PDF가 없으면 실패 단계를 기록한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", opts),
    ).rejects.toThrow(/PDF|파일/);
    expect(calls).toHaveLength(0);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("PDF_READY");
    expect(order.failedStep).toBe("APPROVAL_DRAFT");
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(audits.map((a) => a.action)).toContain("approval.draft_failed");
  });

  it("하이웍스 POST 실패 → failedStep 보존·상태 유지·draft_failed 감사, 재시도 성공", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const failCalls: FetchCall[] = [];
    const failHiworks = makeHiworks(
      () =>
        new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      failCalls,
    );
    await expect(
      draftApproval(db, storage, failHiworks, o.id, "order", opts),
    ).rejects.toThrow(ExternalHttpError);
    let [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("PDF_READY");
    expect(order.failedStep).toBe("APPROVAL_DRAFT");
    expect(order.lastError).toBeTruthy();
    let audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(audits.map((a) => a.action)).toContain("approval.draft_failed");

    // 재시도 — 성공, step.retried 감사. 선커밋된 시도 행을 재개하므로
    // 같은 attempt가 완료된다 (행 수 1 유지)
    const okCalls: FetchCall[] = [];
    const okHiworks = makeHiworks(okHandler, okCalls);
    const res = await draftApproval(db, storage, okHiworks, o.id, "order", opts);
    [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("APPROVAL_DRAFTED");
    expect(order.failedStep).toBeNull();
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1);
    expect(atts[0].id).toBe(res.attemptId);
    audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(audits.map((a) => a.action)).toContain("step.retried");
  });

  it("동시 기안 호출은 같은 시도 행으로 수렴하고 둘 다 같은 결과를 받는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return okHandler();
    }, calls);
    const [a, b] = await Promise.all([
      draftApproval(db, storage, hiworks, o.id, "order", opts),
      draftApproval(db, storage, hiworks, o.id, "order", opts),
    ]);
    // 두 호출 모두 최종 기안 행의 같은 결과를 받는다
    expect(a.attemptId).toBe(b.attemptId);
    expect(a.approvalId).toBe(b.approvalId);
    expect(a.popupUrl).toBe(b.popupUrl);
    // 리스가 진행 중인 호출을 보호한다 — 패자는 재개하지 않고 완료를 기다려
    // 멱등키 미지원 서버에서도 POST가 한 번만 나간다
    expect(calls).toHaveLength(1);
    // 승자는 reused:false, 패자는 true — 정확히 한 번만 새로 기안된다
    expect([a.reused, b.reused].sort()).toEqual([false, true]);
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1);
    // approval.drafted 감사 로그도 한 번만 — 패자의 중복 기록이 없다
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(
      audits.filter((x) => x.action === "approval.drafted"),
    ).toHaveLength(1);
  });

  it("external_calls에 provider=hiworks로 기록되고 state는 남지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const hiworks = makeHiworks(okHandler);
    await draftApproval(db, storage, hiworks, o.id, "order", opts);
    const calls = await db
      .select()
      .from(schema.externalCalls)
      .where(eq(schema.externalCalls.orderId, o.id));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.provider === "hiworks")).toBe(true);
    expect(calls[0].externalId).toMatch(/^AID-/);
    // state 서명값·첨부 base64는 요약에 남지 않는다
    const summary = JSON.stringify(calls.map((c) => c.requestSummary));
    expect(summary).not.toContain("hmac");
    expect(summary).not.toContain("base64");
    // "%PDF-fake"의 base64 원문이 요약에 없다
    expect(summary).not.toContain(
      Buffer.from("%PDF-fake").toString("base64"),
    );
  });
});
