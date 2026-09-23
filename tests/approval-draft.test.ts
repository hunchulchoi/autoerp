import { randomUUID, createHmac } from "crypto";
import postgres from "postgres";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq, inArray } from "drizzle-orm";
import { createDb, schema } from "../db";
import {
  buildApprovalDocument,
  buildApprovalState,
  draftApproval,
  verifyApprovalState,
  type ApprovalDraftOptions,
} from "../lib/approval-draft";
import { HiworksAdapter } from "../lib/hiworks";
import { recordAudit } from "../lib/audit";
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

  it("verify: 필드 타입이 어긋난 payload는 malformed로 거부한다", () => {
    const good = JSON.parse(
      buildApprovalState(
        { orderId: "o1", attemptId: "a1", nonce: "n1", expiresAt: exp },
        SECRET,
      ),
    ) as Record<string, unknown>;
    for (const mut of [
      { nonce: 123 },
      { expiresAt: null },
      { orderId: { nested: true } },
      { hmac: 42 },
    ]) {
      const v = verifyApprovalState(
        JSON.stringify({ ...good, ...mut }),
        SECRET,
      );
      expect(v).toMatchObject({ valid: false, reason: "malformed" });
      expect(v).not.toHaveProperty("payload");
    }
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

  async function attachPi(orderId: string, fileName = "pi-scan.pdf") {
    const s3Key = `orders/${orderId}/${fileName}`;
    await storage.put(s3Key, Buffer.from("%PDF-pi"));
    await db.insert(schema.orderFiles).values({
      orderId,
      kind: "pi",
      s3Key,
      fileName,
    });
    return s3Key;
  }

  afterAll(async () => {
    if (orderIds.length) {
      // 테이블당 한 번의 DELETE로 정리 — 순차 반복은 훅 타임아웃을 넘긴다
      await db
        .delete(schema.approvalAttempts)
        .where(inArray(schema.approvalAttempts.orderId, orderIds));
      await db
        .delete(schema.orderLines)
        .where(inArray(schema.orderLines.orderId, orderIds));
      await db
        .delete(schema.orderFiles)
        .where(inArray(schema.orderFiles.orderId, orderIds));
      await db
        .delete(schema.auditLogs)
        .where(inArray(schema.auditLogs.orderId, orderIds));
      await db
        .delete(schema.externalCalls)
        .where(inArray(schema.externalCalls.orderId, orderIds));
      await db
        .delete(schema.purchaseOrders)
        .where(inArray(schema.purchaseOrders.id, orderIds));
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
        requestSnapshot: {
          subject: "발주 품의",
          contents: "snapshot-body",
          formId: "FORM_ORDER",
          callbackUrl: "http://app.test/api/approval/callback",
          file: {
            s3Key: `orders/${o.id}/po.pdf`,
            fileName: "po.pdf",
          },
        },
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

  it("재개는 저장된 요청 스냅샷을 보낸다 — 재시도 사이의 데이터 수정이 본문을 바꾸지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    let n = 0;
    const hiworks = makeHiworks(async () => {
      if (++n === 1) {
        return new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return okHandler();
    }, calls);
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", opts),
    ).rejects.toThrow();
    // 재시도 사이에 발주 수량과 호출 설정(양식·콜백)이 바뀐다 — 같은 멱등키로
    // 다른 요청이 나가면 서버 중복 제거·③a "같은 본문" 전제가 깨진다
    await db
      .update(schema.orderLines)
      .set({ finalQty: 999, lineAmount: 4_995_000 })
      .where(eq(schema.orderLines.orderId, o.id));
    await draftApproval(db, storage, hiworks, o.id, "order", {
      ...opts,
      callbackUrl: "http://app.test/api/approval/callback-v2",
      formIds: { ...opts.formIds, order: "FORM_ORDER_V2" },
    });
    expect(calls).toHaveLength(2);
    const b0 = JSON.parse(String(calls[0].init?.body));
    const b1 = JSON.parse(String(calls[1].init?.body));
    // 같은 시도의 재개 — 본문·양식·콜백·state·멱등키·첨부가 모두 동일하다
    expect(b1.contents).toBe(b0.contents);
    expect(b1.subject).toBe(b0.subject);
    expect(b1.form_id).toBe(b0.form_id);
    expect(b1.callback_url).toBe(b0.callback_url);
    expect(b1.state).toBe(b0.state);
    expect(b1.idempotency_key).toBe(b0.idempotency_key);
    expect(b1.files).toEqual(b0.files);
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1); // 같은 행 재개
  });

  it("인계된 시도를 늦게 실패한 이전 소유자가 주문의 최신 오류를 덮지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    let n = 0;
    const hiworks = makeHiworks(async () => {
      const i = ++n;
      if (i === 1) {
        // 이전 소유자(A)의 호출 — 늦게 실패한다
        await new Promise((r) => setTimeout(r, 500));
        return new Response(JSON.stringify({ error: "err-A-late" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      // 인계한 호출(B)은 빨리 실패한다
      return new Response(JSON.stringify({ error: "err-B" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }, calls);
    const leaseOpts = { ...opts, draftLeaseMs: 100, reclaimGraceMs: 50 };
    const pending = draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      leaseOpts,
    );
    void pending.catch(() => {});
    // 리스+유예(150ms)가 지난 뒤 들어온 새 호출이 같은 행을 인계한다
    await new Promise((r) => setTimeout(r, 250));
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", leaseOpts),
    ).rejects.toThrow("err-B");
    await expect(pending).rejects.toThrow("err-A-late");
    expect(calls).toHaveLength(2); // 인계 호출의 재전송 1회
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1);
    expect(atts[0].lastError).toContain("err-B");
    // 시도 행과 주문의 실패 정보가 일치한다 — A의 늦은 실패가 B의 결과를 덮지
    // 않는다
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBe("APPROVAL_DRAFT");
    expect(order.lastError).toContain("err-B");
    expect(order.lastError).not.toContain("err-A");
  });

  it("인계된 시도에 대한 이전 소유자의 늦은 실패는 감사도 남기지 않아 최신 실패의 복구를 막지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    let n = 0;
    const hiworks = makeHiworks(async () => {
      const i = ++n;
      if (i === 1) {
        await new Promise((r) => setTimeout(r, 500));
        return new Response(JSON.stringify({ error: "err-A-late" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      if (i === 2) {
        return new Response(JSON.stringify({ error: "err-B" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return okHandler();
    }, calls);
    const leaseOpts = { ...opts, draftLeaseMs: 100, reclaimGraceMs: 50 };
    const pending = draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      leaseOpts,
    );
    void pending.catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    // 인계 호출 B — 실패 감사(㉡)만 actor FK 위반으로 유실시킨다
    await expect(
      draftApproval(
        db,
        storage,
        hiworks,
        o.id,
        "order",
        leaseOpts,
        randomUUID(), // 존재하지 않는 actor → 감사 insert 실패
      ),
    ).rejects.toThrow("err-B");
    await expect(pending).rejects.toThrow("err-A-late");
    // A의 늦은 실패는 감사도 남기지 않는다 — 남겼으면 attemptId 중복 검사가
    // B의 유실 감사 복구를 막는다
    let audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(
      audits.filter((a) => a.action === "approval.draft_failed"),
    ).toHaveLength(0);
    // 명시적 재시도가 같은 행을 재개하면 B의 실패 감사가 복구된다
    await draftApproval(db, storage, hiworks, o.id, "order", leaseOpts);
    audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const failed = audits.filter((a) => a.action === "approval.draft_failed");
    expect(failed).toHaveLength(1);
    const fd = failed[0].detail as { error?: string; recovered?: boolean };
    expect(fd.error).toContain("err-B");
    expect(fd.error).not.toContain("err-A");
    expect(fd.recovered).toBe(true);
  });

  it("형식이 다른 구형 스냅샷(양식·콜백 누락)의 시도는 재개하지 않고 새 attempt를 만든다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 스냅샷 도입 직후 형태 — formId·callbackUrl이 없는 pending 행
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: null,
        requestSnapshot: {
          subject: "발주 품의",
          contents: "snapshot-body",
          file: { s3Key: `orders/${o.id}/po.pdf`, fileName: "po.pdf" },
        },
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    // 같은 멱등키에 다른 요청이 실리지 않게 옛 행은 재개하지 않는다
    expect(res.attemptId).not.toBe(att.id);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init?.body)).idempotency_key).toBe(
      `approval-draft-${o.id}-order-2`,
    );
    const [old] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.id, att.id));
    expect(old.approvalId).toBeNull(); // 옛 행은 그대로
  });

  it("필수 첨부가 빠진 스냅샷(order의 file:null)은 재개하지 않고 새 attempt로 검증한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: null,
        requestSnapshot: {
          subject: "발주 품의",
          contents: "snapshot-body",
          formId: "FORM_ORDER",
          callbackUrl: "http://app.test/api/approval/callback",
          file: null, // 손상 — order는 PDF 필수인데 첨부가 없다
        },
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    // PDF 없이 같은 멱등키로 나가지 않고 새 attempt가 현재 데이터로 보낸다
    expect(res.attemptId).not.toBe(att.id);
    expect(calls).toHaveLength(1);
    expect(
      JSON.parse(String(calls[0].init?.body)).files?.length,
    ).toBeGreaterThan(0);
  });

  it("새 attempt로 교체된 시도의 이전 소유자 늦은 실패도 주문·감사를 오염시키지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    let n = 0;
    const hiworks = makeHiworks(async () => {
      const i = ++n;
      if (i === 1) {
        await new Promise((r) => setTimeout(r, 500));
        return new Response(JSON.stringify({ error: "err-A-late" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "err-B" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }, calls);
    const leaseOpts = { ...opts, draftLeaseMs: 100, reclaimGraceMs: 50 };
    const pending = draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      leaseOpts,
    );
    void pending.catch(() => {});
    // A의 claim 커밋을 폴링으로 기다린 뒤 — A의 시도를 비재개 상태로 만든다
    // (state 만료). B는 같은 행 재개가 아니라 새 attemptNo로 교체한다
    let att1Row: typeof schema.approvalAttempts.$inferSelect | undefined;
    for (let i = 0; i < 8 && !att1Row; i++) {
      await new Promise((r) => setTimeout(r, 25));
      [att1Row] = await db
        .select()
        .from(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, o.id));
    }
    if (!att1Row) throw new Error("claim이 시도 행을 만들지 않았다");
    // 리스(100ms)+유예(50ms)가 지나도록 기다린 뒤 state를 만료시킨다
    await new Promise((r) => setTimeout(r, 250));
    await db
      .update(schema.approvalAttempts)
      .set({ stateExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.approvalAttempts.id, att1Row.id));
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", leaseOpts),
    ).rejects.toThrow("err-B");
    await expect(pending).rejects.toThrow("err-A-late");
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(2); // 교체 — 새 행
    const [att1] = atts.filter((a) => a.attemptNo === 1);
    expect(att1.lastError).toBeNull(); // A의 늦은 실패는 옛 행에도 남지 않는다
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.lastError).toContain("err-B");
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const failed = audits.filter((a) => a.action === "approval.draft_failed");
    expect(failed).toHaveLength(1);
    expect(
      (failed[0].detail as { error?: string }).error,
    ).toContain("err-B");
  });

  it("③a 성공 후 ③b가 일시 실패해도 같은 호출이 전이·감사를 복구해 반환한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // claim·③a까지는 정상, ③b(세 번째 트랜잭션)만 일시 실패하게 만든다 —
    // catch의 live 수렴이 전이·감사 복구 없이 성공을 돌려주면 상태머신이
    // 멈춘다(P0 회귀)
    let txCount = 0;
    const flakyDb = {
      select: db.select.bind(db),
      update: db.update.bind(db),
      insert: db.insert.bind(db),
      transaction: (fn: Parameters<typeof db.transaction>[0]) =>
        ++txCount === 3
          ? Promise.reject(new Error("injected ③b failure"))
          : db.transaction(fn),
    } as unknown as typeof db;
    const res = await draftApproval(
      flakyDb,
      storage,
      makeHiworks(okHandler),
      o.id,
      "order",
      opts,
      ids.user,
    );
    expect(res.approvalId).toMatch(/^AID-/);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("APPROVAL_DRAFTED");
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(
      audits.filter((a) => a.action === "approval.drafted"),
    ).toHaveLength(1);
  });

  it("빈 문자열 필드의 스냅샷(formId·s3Key)은 재개하지 않고 새 attempt를 만든다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: null,
        requestSnapshot: {
          subject: "발주 품의",
          contents: "snapshot-body",
          formId: "", // 손상 — 빈 양식 ID
          callbackUrl: "http://app.test/api/approval/callback",
          file: { s3Key: "", fileName: "po.pdf" }, // 손상 — 빈 저장 키
        },
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    // 빈 필드의 스냅샷을 재개하면 빈 form_id·빈 키로 POST가 나간다 —
    // 새 attempt가 현재 데이터로 다시 검증·빌드한다
    expect(res.attemptId).not.toBe(att.id);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.form_id).toBe("FORM_ORDER");
    expect(body.files?.length).toBeGreaterThan(0);
  });

  it("file 객체가 깨진 스냅샷(s3Key·fileName 누락)은 재개하지 않고 새 attempt를 만든다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: null,
        requestSnapshot: {
          subject: "발주 품의",
          contents: "snapshot-body",
          formId: "FORM_ORDER",
          callbackUrl: "http://app.test/api/approval/callback",
          // 첨부가 있던 요청인데 키가 빠진 채 손상 — file:null로 뭉개 재개하면
          // 같은 멱등키에 첨부 없는 본문이 나간다
          file: { s3Key: "", fileName: "po.pdf" },
        },
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(res.attemptId).not.toBe(att.id);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init?.body)).files).toHaveLength(1);
  });

  it("같은 오류 문자열의 이전 소유자 늦은 실패도 감사를 남기지 않는다 — 토큰으로 구분", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    let releaseA: ((r: Response) => void) | undefined;
    const gate = new Promise<Response>((r) => (releaseA = r));
    let n = 0;
    const err500 = () =>
      new Response(JSON.stringify({ error: "same-err" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    const hiworks = makeHiworks(() => {
      const i = ++n;
      if (i === 1) return gate; // A의 응답은 잡아둔다
      if (i === 2) return err500(); // B(인계)는 같은 오류로 실패
      return okHandler();
    });
    const leaseOpts = { ...opts, draftLeaseMs: 100, reclaimGraceMs: 50 };
    const pending = draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      leaseOpts,
      ids.user, // A는 유효한 actor — 게이트가 없으면 감사가 기록된다
    );
    void pending.catch(() => {});
    // A의 claim 커밋 + 리스·유예 만료를 기다린다
    let att1: typeof schema.approvalAttempts.$inferSelect | undefined;
    for (let i = 0; i < 8 && !att1; i++) {
      await new Promise((r) => setTimeout(r, 25));
      [att1] = await db
        .select()
        .from(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, o.id));
    }
    if (!att1) throw new Error("claim이 시도 행을 만들지 않았다");
    await new Promise((r) => setTimeout(r, 250));
    // B가 같은 행을 인계해 같은 오류로 실패 — ㉡(감사)는 없는 actor로 롤백
    await expect(
      draftApproval(
        db,
        storage,
        hiworks,
        o.id,
        "order",
        leaseOpts,
        randomUUID(),
      ),
    ).rejects.toThrow("same-err");
    // A의 늦은 실패 — 오류 문자열이 B와 같아도 토큰이 달라 감사를 못 남긴다
    releaseA!(err500());
    await expect(pending).rejects.toThrow("same-err");
    let audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(
      audits.filter((a) => a.action === "approval.draft_failed"),
    ).toHaveLength(0);
    // 다음 호출이 B의 유실 감사를 복구한다 — A의 감사가 자리를 차지하지
    // 않았으므로 복구가 막히지 않는다
    await draftApproval(db, storage, hiworks, o.id, "order", leaseOpts, ids.user);
    audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const failed = audits.filter(
      (a) => a.action === "approval.draft_failed",
    );
    expect(failed).toHaveLength(1);
    const fd = failed[0].detail as { error?: string; recovered?: boolean };
    expect(fd.error).toContain("same-err");
    expect(fd.recovered).toBe(true);
  });

  it("스냅샷의 첨부가 최신 파일과 다르면 재개하지 않고 새 attempt를 만든다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    const curKey = await attachPdf(o.id); // 현재 최신 발주서
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: null,
        requestSnapshot: {
          subject: "발주 품의",
          contents: "snapshot-body",
          formId: "FORM_ORDER",
          callbackUrl: "http://app.test/api/approval/callback",
          file: { s3Key: `orders/${o.id}/old.pdf`, fileName: "old.pdf" }, // 재생성으로 교체된 옛 키
        },
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    // 삭제·교체된 첨부의 스냅샷을 재개하면 없는 키를 읽다 실패 루프에
    // 갇힌다 — 새 attempt가 현재 파일로 다시 보낸다
    expect(res.attemptId).not.toBe(att.id);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.files?.[0]?.name).toBe("po.pdf");
    expect(curKey).toContain("po.pdf");
  });

  it("최신 행이 pending이어도 옛 행에 늦게 연결된 살아있는 기안으로 수렴한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 이전 소유자의 늦은 응답이 연결한 옛 행 — 문서가 살아있다
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 1,
      stateNonce: "n1",
      stateExpiresAt: new Date(Date.now() + 3_600_000),
      approvalId: "AID-OLD-LATE",
      approvalKey: "K1",
      popupUrl: "http://mock.test/popup-old",
      status: "drafted",
    });
    // 최신 행은 문서 없는 pending — 이 행만 보면 live 시도를 놓친다
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 2,
      stateNonce: "n2",
      stateExpiresAt: new Date(Date.now() - 1000), // 만료 — 비재개
      leaseExpiresAt: null,
      status: "drafted",
    });
    const calls: FetchCall[] = [];
    const res = await draftApproval(
      db,
      storage,
      makeHiworks(okHandler, calls),
      o.id,
      "order",
      opts,
    );
    expect(res.approvalId).toBe("AID-OLD-LATE");
    expect(calls).toHaveLength(0); // 새 POST를 보내지 않는다
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("APPROVAL_DRAFTED");
  });

  it("③b 수렴 경로도 채택자의 롤백된 전이·감사를 복구한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    let releaseA: ((r: Response) => void) | undefined;
    let releaseB: ((r: Response) => void) | undefined;
    let n = 0;
    const hiworks = makeHiworks(() => {
      const i = ++n;
      return new Promise<Response>((r) =>
        i === 1 ? (releaseA = r) : (releaseB = r),
      );
    });
    const leaseOpts = { ...opts, draftLeaseMs: 100, reclaimGraceMs: 50 };
    // A가 먼저 claim하고 POST가 hang — 없는 actor로 A의 ③b 감사가 롤백된다
    const a = draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      leaseOpts,
      randomUUID(),
    );
    void a.catch(() => {});
    // A의 claim·리스·유예가 지나면 B가 같은 행을 인계해 POST한다
    let att1: typeof schema.approvalAttempts.$inferSelect | undefined;
    for (let i = 0; i < 8 && !att1; i++) {
      await new Promise((r) => setTimeout(r, 25));
      [att1] = await db
        .select()
        .from(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, o.id));
    }
    if (!att1) throw new Error("claim이 시도 행을 만들지 않았다");
    await new Promise((r) => setTimeout(r, 250));
    const b = draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      leaseOpts,
      ids.user,
    );
    // B의 fetch가 나간 뒤 A의 응답을 먼저 푼다 — A가 문서를 연결하고
    // A의 ③b는 actor FK로 롤백된다
    await new Promise((r) => setTimeout(r, 50));
    releaseA!(okHandler());
    await a; // 성공 반환 — 그러나 A의 ③b는 롤백돼 전이·감사가 없다
    // B의 응답 — 같은 행이 이미 채워져 수렴 경로를 탄다
    releaseB!(okHandler());
    const rb = await b;
    const [att] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(rb.approvalId).toBe(att.approvalId);
    // 수렴한 B가 롤백된 전이·감사를 복구한다 — 없으면 주문이
    // PDF_READY에 멈추고 콜백 전이도 막힌다
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("APPROVAL_DRAFTED");
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const drafted = audits.filter((a2) => a2.action === "approval.drafted");
    expect(drafted).toHaveLength(1);
    expect(
      (drafted[0].detail as { recovered?: boolean }).recovered,
    ).toBe(true);
    // B의 문서는 채택되지 못한 고아로 추적된다
    expect(
      audits.some((a2) => a2.action === "approval.draft_orphan"),
    ).toBe(true);
  });

  it("같은 시도의 연속 실패는 오류별로 감사가 남는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    let n = 0;
    const hiworks = makeHiworks(() => {
      const e = ++n === 1 ? "err-first" : "err-second";
      return new Response(JSON.stringify({ error: e }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    });
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", opts, ids.user),
    ).rejects.toThrow("err-first");
    // 명시적 재시도는 같은 attempt를 재개해 다른 오류로 다시 실패한다
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", opts, ids.user),
    ).rejects.toThrow("err-second");
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const failed = audits
      .filter((a) => a.action === "approval.draft_failed")
      .map((a) => (a.detail as { error?: string }).error);
    // attemptId만으로 중복을 걸러내면 두 번째 오류의 감사가 영구 누락된다
    expect(failed).toHaveLength(2);
    expect(failed.some((e) => e?.includes("err-first"))).toBe(true);
    expect(failed.some((e) => e?.includes("err-second"))).toBe(true);
  });

  it("연결 후 시도가 종결됐으면 잔존 실패 표시를 지우고 재기안 오류를 던진다", async () => {
    const o = await makeOrder("PDF_READY", {
      failedStep: "APPROVAL_DRAFT", // 이전 시도의 잔존 실패 표시
      lastError: "old failure",
    });
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(async () => {
      await new Promise((r) => setTimeout(r, 400));
      return okHandler();
    }, calls);
    const pending = draftApproval(db, storage, hiworks, o.id, "order", opts);
    void pending.catch(() => {});
    // 응답이 도착하기 전에 문서가 종결(반려)된 상황을 만든다
    let att: typeof schema.approvalAttempts.$inferSelect | undefined;
    for (let i = 0; i < 8 && !att; i++) {
      await new Promise((r) => setTimeout(r, 50));
      [att] = await db
        .select()
        .from(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, o.id));
    }
    if (!att) throw new Error("claim이 시도 행을 만들지 않았다");
    await db
      .update(schema.approvalAttempts)
      .set({ status: "rejected" })
      .where(eq(schema.approvalAttempts.id, att.id));
    await expect(pending).rejects.toThrow("재기안이 필요");
    // 원격 문서는 연결됐다 — 실패 부기 없이 잔존 표시만 정리된다
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
    expect(order.lastError).toBeNull();
    const [after] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.id, att.id));
    expect(after.approvalId).toBeTruthy();
  });

  it("진행 중 호출이 성공하면 대기자는 그 결과로 수렴한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(async () => {
      await new Promise((r) => setTimeout(r, 80));
      return okHandler();
    }, calls);
    const [r1, r2] = await Promise.all([
      draftApproval(db, storage, hiworks, o.id, "order", opts),
      draftApproval(db, storage, hiworks, o.id, "order", opts),
    ]);
    expect(r1.approvalId).toBe(r2.approvalId);
    expect(calls).toHaveLength(1); // 대기자는 재전송하지 않고 수렴
    const [order] = await db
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
  });

  it("진행 중 호출이 실패하면 대기자도 같은 실패를 받는다 — 자동 재전송 없음", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return new Response(JSON.stringify({ error: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }, calls);
    const [r1, r2] = await Promise.allSettled([
      draftApproval(db, storage, hiworks, o.id, "order", opts),
      draftApproval(db, storage, hiworks, o.id, "order", opts),
    ]);
    // 결과 불명(5xx) 실패는 대기자에게도 전파 — 비멱등 POST를 자동 재전송하지
    // 않는다. 재시도는 새로운 명시적 호출이다
    expect(r1.status).toBe("rejected");
    expect(r2.status).toBe("rejected");
    expect(calls).toHaveLength(1);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBe("APPROVAL_DRAFT");
    const [att] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(att.lastError).toBeTruthy();
    // 실패 표시 감사는 한 번만 — 실패 전파로 함께 들어온 대기자가 중복 기록 안 함
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(
      audits.filter((a) => a.action === "approval.draft_failed"),
    ).toHaveLength(1);
    // 명시적 재시도는 같은 멱등키·같은 시도 행으로 재개된다
    const calls2: FetchCall[] = [];
    const okHiworks = makeHiworks(okHandler, calls2);
    const res = await draftApproval(db, storage, okHiworks, o.id, "order", opts);
    expect(res.attemptId).toBe(att.id);
    expect(
      JSON.parse(String(calls2[0].init?.body)).idempotency_key,
    ).toBe(`approval-draft-${o.id}-order-${att.attemptNo}`);
  });

  it("리스 만료를 본 대기자가 재-claim에서 형제의 실패(lastError)를 발견하면 재전송하지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 진행 중인 형제가 소유한 pending 시도를 직접 심는다 — 곧 리스가 만료된다
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        // 폴링 주기(400ms)보다 길게 — 대기자가 "만료·무오류"를 보고 재-claim에
        // 들어간다
        leaseExpiresAt: new Date(Date.now() + 600),
        leaseToken: "sibling-token",
        requestSnapshot: {
          subject: "발주 품의",
          contents: "snapshot-body",
          formId: "FORM_ORDER",
          callbackUrl: "http://app.test/api/approval/callback",
          file: { s3Key: `orders/${o.id}/po.pdf`, fileName: "po.pdf" },
        },
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    // 유예를 짧게 — 만료 후 유예가 지나야 대기자의 재-claim이 진행된다
    const graceOpts = { ...opts, reclaimGraceMs: 100 };
    const pending = draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      graceOpts,
    );
    void pending.catch(() => {}); // 핸들러 부착 전 거부가 unhandled로 잡히지 않게
    // 대기자가 "리스 만료·오류 없음"을 본 뒤 재-claim하기 직전에 형제의 실패가
    // 커밋되는 창을 재현한다 — advisory 잠금을 선점해 대기자의 claim을 붙잡고,
    // 그 사이에 lastError를 쓴다
    await new Promise((r) => setTimeout(r, 250));
    const lock = postgres(process.env.DATABASE_URL!, { max: 1 });
    await lock`select pg_advisory_lock(hashtextextended(${o.id} || ':order', 0))`;
    await new Promise((r) => setTimeout(r, 700)); // 대기자 claim이 잠금 대기에 들어감
    await db
      .update(schema.approvalAttempts)
      .set({ lastError: "simulated remote failure", leaseToken: null })
      .where(eq(schema.approvalAttempts.id, att.id));
    await new Promise((r) => setTimeout(r, 200));
    await lock`select pg_advisory_unlock(hashtextextended(${o.id} || ':order', 0))`;
    await lock.end();
    // 잠금 해제 후 claim이 실패 마커를 본다 — 모호한 비멱등 POST를 재전송하지
    // 않고 같은 오류로 끝난다
    await expect(pending).rejects.toThrow("simulated remote failure");
    expect(calls).toHaveLength(0);
    // 시도 행은 변경되지 않는다 — 다음 명시적 호출이 재개한다
    const [after] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.id, att.id));
    expect(after.approvalId).toBeNull();
    expect(after.lastError).toBe("simulated remote failure");
    // 명시적 재시도는 같은 시도 행으로 재개한다
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(res.attemptId).toBe(att.id);
    expect(calls).toHaveLength(1);
  });

  it("기다린 시도가 결과 없이 리스·유예를 넘기면 대기자는 '결과 불명'으로 끝나고 재전송하지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 형제가 claim까지 커밋하고 결과·오류 없이 사라진 상태 — 리스는 곧 만료
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: new Date(Date.now() + 600),
        leaseToken: "sibling-token",
        requestSnapshot: {
          subject: "발주 품의",
          contents: "snapshot-body",
          formId: "FORM_ORDER",
          callbackUrl: "http://app.test/api/approval/callback",
          file: { s3Key: `orders/${o.id}/po.pdf`, fileName: "po.pdf" },
        },
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const graceOpts = { ...opts, reclaimGraceMs: 100 };
    // 대기자는 리스+유예까지 기다린 뒤에도 재전송하지 않고 결과 불명으로 끝낸다
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", graceOpts),
    ).rejects.toThrow("결과 불명");
    expect(calls).toHaveLength(0);
    const [attAfter] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.id, att.id));
    expect(attAfter.approvalId).toBeNull();
    // 대기 경로에서 나온 오류는 실패 단계를 찍지 않는다 — 소유자 책임 영역
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
    // 이 시도를 기다리지 않은 새 호출(명시적 재시도)은 같은 행으로 재개한다
    const res = await draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      graceOpts,
    );
    expect(res.attemptId).toBe(att.id);
    expect(calls).toHaveLength(1);
  });

  it("대기 중 시도 행이 더 새 attempt로 교체돼도 대기자는 재전송하지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 형제가 claim까지 커밋하고 사라진 시도 — 곧 리스가 만료된다
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 1,
      stateNonce: "seed-nonce",
      stateExpiresAt: new Date(Date.now() + 3_600_000),
      leaseExpiresAt: new Date(Date.now() + 600),
      leaseToken: "sibling-token",
      status: "drafted",
    });
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const pending = draftApproval(db, storage, hiworks, o.id, "order", {
      ...opts,
      reclaimGraceMs: 100,
      draftLeaseMs: 2_000, // 대기 데드라인(리스×3)을 테스트 범위로
    });
    void pending.catch(() => {});
    // 대기 중에 다른 호출이 만료된 시도를 넘겨 더 새 attempt를 만들고
    // 그것마저 결과 없이 멈춘 상태(리스 만료)를 재현한다
    await new Promise((r) => setTimeout(r, 750));
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 2,
      stateNonce: "seed-nonce-2",
      stateExpiresAt: new Date(Date.now() + 3_600_000),
      leaseExpiresAt: new Date(Date.now() - 100), // 만들고 죽은 호출
      leaseToken: "dead-token",
      status: "drafted",
    });
    // 기다린 시도가 교체됐어도 대기자는 어떤 시도의 POST도 재전송하지 않고
    // 결과 불명으로 끝낸다 — 인계는 기다리지 않은 새 호출만 한다
    await expect(pending).rejects.toThrow("결과 불명");
    expect(calls).toHaveLength(0);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
  });

  it("대기 중 행이 교체돼도 기다린 시도의 lastError는 대기자에게 전파된다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 형제가 claim까지 커밋하고 사라진 시도 — 곧 리스가 만료된다
    const [att1] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: new Date(Date.now() + 600),
        leaseToken: "sibling-token",
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const pending = draftApproval(db, storage, hiworks, o.id, "order", {
      ...opts,
      reclaimGraceMs: 100,
    });
    void pending.catch(() => {});
    // 대기 중에 소유자의 실패 마커가 붙고 다른 호출이 더 새 attempt로
    // 교체한다 — 최신 행만 보면 옛 행의 실패를 놓친다
    await new Promise((r) => setTimeout(r, 750));
    await db
      .update(schema.approvalAttempts)
      .set({ lastError: "old sibling failure", leaseToken: null })
      .where(eq(schema.approvalAttempts.id, att1.id));
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 2,
      stateNonce: "seed-nonce-2",
      stateExpiresAt: new Date(Date.now() + 3_600_000),
      leaseExpiresAt: new Date(Date.now() - 1000), // 만들고 죽은 호출
      leaseToken: "dead-token",
      status: "drafted",
    });
    // 대기자는 기다린 행의 확정 실패를 그대로 받는다 — 결과 불명이 아니다
    await expect(pending).rejects.toThrow("old sibling failure");
    expect(calls).toHaveLength(0);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
  });

  it("교체한 새 시도가 진행 중이어도 기다린 옛 행의 lastError를 먼저 전파한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const [att1] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: new Date(Date.now() + 600),
        leaseToken: "sibling-token",
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const pending = draftApproval(db, storage, hiworks, o.id, "order", {
      ...opts,
      reclaimGraceMs: 100,
    });
    void pending.catch(() => {});
    // 소유자가 실패 마커를 남기고, 다른 호출이 리스 유효한 새 attempt로
    // 교체한다 — inflight 반환이 옛 행 확인보다 먼저면 실패가 덮인다.
    // advisory 잠금을 선점해 대기자의 재-claim이 커밋 이전에 미끄러지지
    // 않게 한다
    await new Promise((r) => setTimeout(r, 250));
    const lock = postgres(process.env.DATABASE_URL!, { max: 1 });
    await lock`select pg_advisory_lock(hashtextextended(${o.id} || ':order', 0))`;
    await new Promise((r) => setTimeout(r, 700)); // 대기자 claim이 잠금 대기에 들어감
    await db
      .update(schema.approvalAttempts)
      .set({ lastError: "old sibling failure", leaseToken: null })
      .where(eq(schema.approvalAttempts.id, att1.id));
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 2,
      stateNonce: "seed-nonce-2",
      stateExpiresAt: new Date(Date.now() + 3_600_000),
      leaseExpiresAt: new Date(Date.now() + 30_000), // 진행 중인 새 호출
      leaseToken: "live-token",
      status: "drafted",
    });
    await new Promise((r) => setTimeout(r, 200));
    await lock`select pg_advisory_unlock(hashtextextended(${o.id} || ':order', 0))`;
    await lock.end();
    await expect(pending).rejects.toThrow("old sibling failure");
    expect(calls).toHaveLength(0);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
  });

  it("교체 문서가 종결됐어도 기다린 옛 행의 확정 실패를 우선 전파한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const [att1] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: new Date(Date.now() + 600),
        leaseToken: "sibling-token",
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const pending = draftApproval(db, storage, hiworks, o.id, "order", {
      ...opts,
      reclaimGraceMs: 100,
    });
    void pending.catch(() => {});
    // 소유자 실패 마커 + 다른 호출이 문서를 만든 뒤 종결된 새 attempt로 교체 —
    // 최신 행의 종결 안내가 옛 행의 확정 실패를 가리면 안 된다.
    // advisory 잠금을 선점해 대기자의 재-claim이 커밋 이전에 미끄러지지
    // 않게 한다
    await new Promise((r) => setTimeout(r, 250));
    const lock = postgres(process.env.DATABASE_URL!, { max: 1 });
    await lock`select pg_advisory_lock(hashtextextended(${o.id} || ':order', 0))`;
    await new Promise((r) => setTimeout(r, 700)); // 대기자 claim이 잠금 대기에 들어감
    await db
      .update(schema.approvalAttempts)
      .set({ lastError: "old sibling failure", leaseToken: null })
      .where(eq(schema.approvalAttempts.id, att1.id));
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 2,
      stateNonce: "seed-nonce-2",
      stateExpiresAt: new Date(Date.now() + 3_600_000),
      approvalId: "AID-B-TERM",
      approvalKey: "KEY-B",
      popupUrl: "http://mock.test/popup",
      status: "canceled", // 연결됐지만 곧바로 종결된 문서
    });
    await new Promise((r) => setTimeout(r, 200));
    await lock`select pg_advisory_unlock(hashtextextended(${o.id} || ':order', 0))`;
    await lock.end();
    await expect(pending).rejects.toThrow("old sibling failure");
    expect(calls).toHaveLength(0);
  });

  it("기다리던 문서가 연결 후 종결되면 대기자는 재기안하지 않고 끝난다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 형제가 HTTP를 치는 중인 시도 — 대기자는 이 행의 완료를 기다린다
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: new Date(Date.now() + 10_000),
        leaseToken: "sibling-token",
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const pending = draftApproval(db, storage, hiworks, o.id, "order", opts);
    void pending.catch(() => {});
    // 형제가 완료해 연결을 커밋(③a)한다 — 대기자의 다음 폴링이 이를 본다
    await new Promise((r) => setTimeout(r, 250));
    await db
      .update(schema.approvalAttempts)
      .set({
        approvalId: "AID-ADOPTED",
        approvalKey: "AK-ADOPTED",
        popupUrl: "https://hiworks.test/popup/AK-ADOPTED",
        leaseExpiresAt: null,
        leaseToken: null,
      })
      .where(eq(schema.approvalAttempts.id, att.id));
    // 대기자의 재-claim이 advisory 잠금을 기다리는 동안 문서가 종결된다 —
    // 첫 폴링(~400ms) 직후 재-claim이 오므로 그 전에 잠금을 선점한다
    const lock = postgres(process.env.DATABASE_URL!, { max: 1 });
    await lock`select pg_advisory_lock(hashtextextended(${o.id} || ':order', 0))`;
    await new Promise((r) => setTimeout(r, 550)); // 대기자 claim이 잠금 대기에 진입
    await db
      .update(schema.approvalAttempts)
      .set({ status: "canceled" })
      .where(eq(schema.approvalAttempts.id, att.id));
    await new Promise((r) => setTimeout(r, 100));
    await lock`select pg_advisory_unlock(hashtextextended(${o.id} || ':order', 0))`;
    await lock.end();
    // 종결 문서를 대기자가 자동 재기안하지 않는다 — 재기안은 명시적 재시도만
    await expect(pending).rejects.toThrow("종결");
    expect(calls).toHaveLength(0);
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1); // 새 attempt를 만들지 않는다
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
  });

  it("대기 중 주문이 허용 상태를 벗어나면 전이 오류만 나고 실패 단계를 찍지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: new Date(Date.now() + 600),
        leaseToken: "sibling-token",
        status: "drafted",
      })
      .returning();
    void att;
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const pending = draftApproval(db, storage, hiworks, o.id, "order", {
      ...opts,
      reclaimGraceMs: 100,
    });
    void pending.catch(() => {});
    // 대기 중에 주문이 취소됐다 — 재-claim이 InvalidTransition으로 끝난다
    await new Promise((r) => setTimeout(r, 150));
    await db
      .update(schema.purchaseOrders)
      .set({ status: "CANCELED" })
      .where(eq(schema.purchaseOrders.id, o.id));
    await expect(pending).rejects.toThrow();
    expect(calls).toHaveLength(0);
    // 대기자의 전이 오류는 이 호출의 실패가 아니다 — failedStep·감사 없음
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(audits.filter((a) => a.action === "approval.draft_failed")).toHaveLength(0);
  });

  it("실패 마커만 남은 시도를 재개하면 유실된 실패 감사를 보충한다", async () => {
    const o = await makeOrder("PDF_READY", { failedStep: "APPROVAL_DRAFT" });
    await makeLine(o.id);
    await attachPdf(o.id);
    // ㉠(마커·주문 표시)만 커밋되고 ㉡(감사)이 롤백된 잔여 상태
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        lastError: "hiworks POST /approval/documents → 500 boom",
        requestSnapshot: {
          subject: "발주 품의",
          contents: "snapshot-body",
          formId: "FORM_ORDER",
          callbackUrl: "http://app.test/api/approval/callback",
          file: {
            s3Key: `orders/${o.id}/po.pdf`,
            fileName: "po.pdf",
          },
        },
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(res.attemptId).toBe(att.id);
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    // 유실된 실패 감사가 복구됐다
    const failed = audits.filter((a) => a.action === "approval.draft_failed");
    expect(failed).toHaveLength(1);
    const fd = failed[0].detail as { attemptId?: string; recovered?: boolean };
    expect(fd.attemptId).toBe(att.id);
    expect(fd.recovered).toBe(true);
    // 정상 경로의 감사도 함께 남는다
    expect(audits.map((a) => a.action)).toContain("step.retried");
    expect(audits.map((a) => a.action)).toContain("approval.drafted");
  });

  it("실패 부기(감사 insert)가 실패해도 시도의 lastError 마커는 남는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const hiworks = makeHiworks(
      () =>
        new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    );
    // 존재하지 않는 actor — 감사 insert의 FK 위반으로 실패 부기 tx가 롤백된다.
    // 모호성 마커(lastError)는 별도 커밋이라 남아야 한다
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", opts, randomUUID()),
    ).rejects.toThrow();
    const [att] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(att.lastError).toBeTruthy();
    expect(att.approvalId).toBeNull();
  });

  it("첨부 읽기가 타임아웃하면 실패 단계를 기록하고 다음 호출이 재개한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    let aborted = false;
    const hanging = {
      put: storage.put.bind(storage),
      // 저장소가 응답하지 않는 상황 — 리스 안에 무제한 대기를 두지 않고,
      // 타임아웃 시 읽기를 abort해 자원을 놓는다
      get: (_key: string, o?: { signal?: AbortSignal }) =>
        new Promise<Buffer>((_res, rej) => {
          o?.signal?.addEventListener("abort", () => {
            aborted = true;
            rej(new Error("read aborted"));
          });
        }),
      delete: async () => {},
    };
    await expect(
      draftApproval(db, hanging, hiworks, o.id, "order", {
        ...opts,
        storageTimeoutMs: 50,
      }),
    ).rejects.toThrow("storage.get timeout");
    expect(aborted).toBe(true);
    expect(calls).toHaveLength(0); // 첨부 실패 시 POST하지 않는다
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBe("APPROVAL_DRAFT");
    const [att] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(att.lastError).toContain("storage.get timeout");
    expect(att.leaseExpiresAt).toBeNull(); // 리스 해제 — 재개 가능
    // 다음 명시적 호출은 같은 시도 행으로 재개
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(res.attemptId).toBe(att.id);
  });

  it("리스 만료 후 새 호출이 인계하면 늦은 응답은 고아로 기록되고 인계 결과로 수렴한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    let n = 0;
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(async () => {
      const seq = ++n; // 지연 전에 고정 — 늦은 응답이 증가한 n을 읽지 않게
      if (seq === 1) {
        // 첫 호출은 리스(200ms)+유예보다 오래 걸린다 — 새 호출이 만료 후 인계한다
        await new Promise((r) => setTimeout(r, 900));
      }
      return new Response(
        JSON.stringify({
          approval_key: "KEY-X",
          approval_id: `AID-SEQ-${seq}`,
          login_url: "http://mock.test/popup",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }, calls);
    const leaseOpts = { ...opts, draftLeaseMs: 200, reclaimGraceMs: 50 };
    const slow = draftApproval(db, storage, hiworks, o.id, "order", leaseOpts);
    // 리스(200ms)+유예(50ms)가 지난 뒤 들어온 새 호출만 pending 시도를
    // 인계한다 — 기다린 적 없는 호출은 명시적 재시도로 간주한다
    await new Promise((r) => setTimeout(r, 350));
    const take = draftApproval(db, storage, hiworks, o.id, "order", leaseOpts);
    const [r1, r2] = await Promise.allSettled([slow, take]);
    expect(r1.status).toBe("fulfilled");
    expect(r2.status).toBe("fulfilled");
    if (r1.status !== "fulfilled" || r2.status !== "fulfilled") return;
    // 두 호출 모두 같은 채택 문서로 수렴 — 다른 응답은 고아로만 남는다
    expect(r1.value.approvalId).toBe(r2.value.approvalId);
    expect(calls).toHaveLength(2); // 리스 만료 인계 — POST는 두 번 나갔다
    const [att] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(att.approvalId).toBe(r1.value.approvalId);
    // 채택되지 않은 원격 문서는 고아 감사로 추적된다
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const orphan = audits.find((a) => a.action === "approval.draft_orphan");
    expect(orphan).toBeTruthy();
    const orphanId = (orphan?.detail as { approvalId?: string })?.approvalId;
    expect(orphanId).toBeTruthy();
    expect(orphanId).not.toBe(r1.value.approvalId);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("APPROVAL_DRAFTED");
    expect(order.failedStep).toBeNull();
  });

  it("같은 행을 인계한 호출의 HTTP 도중 이전 소유자의 늦은 응답이 도착하면 그 문서를 채택한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    let n = 0;
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(async () => {
      const seq = ++n;
      // 첫 호출은 리스+유예가 지나 인계된 뒤에야 응답하고, 인계 호출은 그보다
      // 더 늦게 응답한다 — 이전 소유자의 ③a가 새 소유자의 HTTP 도중에 돈다
      await new Promise((r) => setTimeout(r, 800));
      return new Response(
        JSON.stringify({
          approval_key: "KEY-X",
          approval_id: seq === 1 ? "AID-STALE" : "AID-TAKEOVER",
          login_url: "http://mock.test/popup",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }, calls);
    const leaseOpts = { ...opts, draftLeaseMs: 200, reclaimGraceMs: 50 };
    const slow = draftApproval(db, storage, hiworks, o.id, "order", leaseOpts);
    // 리스+유예가 확실히 지난 뒤 시작해야 인계(재개) 경로를 탄다 — 경계에서
    // 시작하면 대기자로 빠진다
    await new Promise((r) => setTimeout(r, 600));
    const take = draftApproval(db, storage, hiworks, o.id, "order", leaseOpts);
    const [r1, r2] = await Promise.allSettled([slow, take]);
    expect(r1.status).toBe("fulfilled");
    expect(r2.status).toBe("fulfilled");
    if (r1.status !== "fulfilled" || r2.status !== "fulfilled") return;
    // 같은 행 재개는 같은 state·멱등키의 요청 — 먼저 도착한 응답의 문서를
    // 채택하고, 인계 호출은 그 결과로 수렴한다(늦은 응답도 행을 덮지 않고
    // 자기 문서만 고아로 남긴다)
    expect(r1.value.approvalId).toBe("AID-STALE");
    expect(r2.value.approvalId).toBe("AID-STALE");
    expect(calls).toHaveLength(2);
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(atts).toHaveLength(1); // 같은 행 재개 — 새 attempt 없음
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const orphan = audits.find((a) => a.action === "approval.draft_orphan");
    expect((orphan?.detail as { approvalId?: string })?.approvalId).toBe(
      "AID-TAKEOVER",
    );
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("APPROVAL_DRAFTED");
    expect(order.failedStep).toBeNull();
  });

  it("finalize 전에 주문 상태가 바뀌면 전이만 건너뛰고 문서 연결·감사는 남는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(async () => {
      // 기안 호출 도중 다른 흐름이 주문을 취소했다고 가정 — 연결은 남고
      // 허용 상태 밖 전이만 건너뛴다
      await db
        .update(schema.purchaseOrders)
        .set({ status: "CANCELED" })
        .where(eq(schema.purchaseOrders.id, o.id));
      return okHandler();
    }, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    const [att] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(att.approvalId).toBe(res.approvalId); // 원격 연결 보존
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("CANCELED"); // 되돌리지 않는다
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const drafted = audits.find((a) => a.action === "approval.drafted");
    expect((drafted?.detail as { statusSkipped?: boolean })?.statusSkipped).toBe(
      true,
    );
  });

  it("응답~finalize 사이에 콜백이 먼저 상신 처리하면 그대로 성공으로 돌려준다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    // 하이웍스 응답 직전에 콜백이 먼저 도착해 문서가 상신 상태가 된 것을
    // 재현한다 — finalize가 시도 행의 in_progress를 보게 된다
    const hiworks = makeHiworks(async () => {
      const [att] = await db
        .select({ id: schema.approvalAttempts.id })
        .from(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, o.id))
        .limit(1);
      await db
        .update(schema.approvalAttempts)
        .set({ status: "in_progress" })
        .where(eq(schema.approvalAttempts.id, att.id));
      return okHandler();
    }, calls);
    const res = await draftApproval(db, storage, hiworks, o.id, "order", opts);
    expect(res.approvalId).toBeTruthy();
    expect(calls).toHaveLength(1);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("APPROVAL_DRAFTED");
    expect(order.failedStep).toBeNull();
  });

  it("③b 실패로 살아있는 기안에 수렴해 성공을 돌려줄 때 잔존 failedStep을 지운다", async () => {
    // 이전 실패의 표시가 남은 채로 재시도 → ③a(연결) 성공·③b(감사) 실패 →
    // catch의 살아있는 기안 경로가 성공을 돌려준다. 성공 결과를 받았으니
    // 주문의 실패 표시도 함께 지워져야 한다
    const o = await makeOrder("PDF_READY", { failedStep: "APPROVAL_DRAFT" });
    await makeLine(o.id);
    await attachPdf(o.id);
    const hiworks = makeHiworks(okHandler);
    const res = await draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      opts,
      randomUUID(), // 감사 insert FK 위반으로 ③b가 롤백된다
    );
    expect(res.approvalId).toMatch(/^AID-/);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
  });

  it("상태 전이·감사 트랜잭션이 실패해도 원격 연결(③a)은 남는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const hiworks = makeHiworks(okHandler);
    // 존재하지 않는 actor — 감사 insert의 FK 위반으로 finalize tx가 실패한다.
    // 시도 행의 approvalId 연결은 이미 독립 커밋됐으므로 남아야 한다
    const res = await draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      opts,
      randomUUID(),
    );
    expect(res.approvalId).toMatch(/^AID-/);
    const [att] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id));
    expect(att.approvalId).toBe(res.approvalId);
    // 전이는 롤백됐지만 다음 호출이 재사용 경로에서 복구한다
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("PDF_READY");
    await draftApproval(db, storage, hiworks, o.id, "order", opts);
    const [after] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(after.status).toBe("APPROVAL_DRAFTED");
    // ③b 롤백으로 유실된 approval.drafted 감사도 재사용 경로가 보충한다
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const drafted = audits.filter((a) => a.action === "approval.drafted");
    expect(drafted).toHaveLength(1);
    expect(
      (drafted[0].detail as { recovered?: boolean })?.recovered,
    ).toBe(true);
  });

  it("pi_seal: PI_RECEIVED → SEAL_DRAFTED", async () => {
    const o = await makeOrder("PI_RECEIVED");
    await makeLine(o.id);
    await attachPi(o.id);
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

  it("pi_seal: 날인 대상 PI 파일이 없으면 기안하지 않고 실패 단계를 기록한다", async () => {
    const o = await makeOrder("PI_RECEIVED");
    await makeLine(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    // PI 파일이 없는 채 기안하면 결재자가 볼 문서가 없는 빈 날인 요청이 된다
    await expect(
      draftApproval(db, storage, hiworks, o.id, "pi_seal", opts),
    ).rejects.toThrow(/PI|파일/);
    expect(calls).toHaveLength(0);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("PI_RECEIVED");
    expect(order.failedStep).toBe("SEAL_DRAFT");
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

  it("시도 소유자의 실패 마커가 있으면 검증 실패 호출의 늦은 오류가 덮지 않는다", async () => {
    const o = await makeOrder("ADVANCE_SCHEDULED"); // 금액·요청일 없음
    await makeLine(o.id);
    // 다른 호출이 만든 시도가 이미 실패로 끝났고 주문에도 최신 오류가 표시됨
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "advance",
      attemptNo: 1,
      status: "drafted",
      stateNonce: "n",
      stateExpiresAt: new Date(Date.now() + 60_000),
      leaseExpiresAt: null,
      lastError: "SENTINEL_LATEST_ERR",
    });
    await db
      .update(schema.purchaseOrders)
      .set({ failedStep: "ADVANCE_DRAFT", lastError: "SENTINEL_LATEST_ERR" })
      .where(eq(schema.purchaseOrders.id, o.id));
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    await expect(
      draftApproval(db, storage, hiworks, o.id, "advance", opts),
    ).rejects.toThrow(/선금/);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    // 이 호출은 시도 행을 만들지 못했다 — 소유권 없는 오래된 오류가
    // 시도 소유자가 단 최신 실패 표시를 덮어서는 안 된다
    expect(order.lastError).toBe("SENTINEL_LATEST_ERR");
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

  it("③b에서 더 새 시도를 기다리다 결과 불명이면 대기자는 실패 부기 없이 끝난다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // claim ~ finalize 사이에 더 새로운 시도(attemptNo=2)가 생기는 경쟁을
    // 만든다 — 첫 시도의 state를 짧게 두어 인계자가 같은 행을 재개하지
    // 않고 새 attempt를 만들게 하고, 첫 응답이 도착할 때쯤엔 att1의
    // state가 이미 만료돼 있어 우리 문서가 live로 채택되지 않게 한다
    const raceOpts = {
      ...opts,
      draftLeaseMs: 300,
      reclaimGraceMs: 200,
      stateTtlMs: 1_500,
    };
    const calls: FetchCall[] = [];
    let seq = 0;
    const hiworks = makeHiworks(async () => {
      const n = ++seq;
      if (n === 1) {
        // 첫 호출의 응답은 인계 후에 도착한다
        await new Promise((r) => setTimeout(r, 2500));
        return new Response(
          JSON.stringify({
            approval_key: "KEY-A",
            approval_id: "AID-ORPHANED",
            login_url: "http://mock.test/popup",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // 인계한 호출은 원격 응답이 오지 않는다(행만 남고 사라진 호출과 동일)
      return new Promise<Response>(() => {});
    }, calls);
    const first = draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      raceOpts,
    );
    void first.catch(() => {});
    // attempt1의 stateTtl(1.5s)이 지나고 리스+유예도 지난 시점에 새 호출 —
    // 같은 행 재개가 아니라 새 attempt를 만든다
    await new Promise((r) => setTimeout(r, 2200));
    void draftApproval(db, storage, hiworks, o.id, "order", raceOpts).catch(
      () => {},
    ); // 원격 응답이 없어 멈춘 호출 — 결과를 남기지 않는다
    // 첫 호출은 ③b에서 더 새 시도를 보고 그 완료를 기다린다 → 그 시도도
    // 결과 없이 리스+유예를 넘기면 '결과 불명'. 이 오류는 첫 호출의 실패
    // 부기 대상이 아니다(루프 컨텍스트 누수 회귀)
    await expect(first).rejects.toThrow("결과 불명");
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(
      audits.filter((a) => a.action === "approval.draft_failed"),
    ).toHaveLength(0);
    // 첫 호출이 만든 원격 문서는 고아로 추적된다
    const orphan = audits.find((a) => a.action === "approval.draft_orphan");
    expect((orphan?.detail as { approvalId?: string })?.approvalId).toBe(
      "AID-ORPHANED",
    );
  });

  it("③b에서 더 새 시도가 실패로 끝나도 우리 행에 연결된 문서로 수렴한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    let releaseFirst: ((r: Response) => void) | undefined;
    const hiworks = makeHiworks(async () => {
      // 첫 호출의 응답은 더 새 attempt가 실패로 끝난 뒤에 도착한다
      return new Promise<Response>((r) => (releaseFirst = r));
    }, calls);
    const first = draftApproval(db, storage, hiworks, o.id, "order", opts);
    void first.catch(() => {});
    // 첫 호출의 claim이 attempt1을 커밋할 때까지 기다린다
    let att1: { id: string } | undefined;
    for (let i = 0; i < 100 && !att1; i++) {
      await new Promise((r) => setTimeout(r, 50));
      [att1] = await db
        .select({ id: schema.approvalAttempts.id })
        .from(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, o.id))
        .limit(1);
    }
    expect(att1).toBeDefined();
    // 더 새 attempt(2)가 생겼다가 실패로 끝난 상태를 시드한다 —
    // 소유자가 lastError·실패 감사를 남기고 리스를 해제한 형태
    const [att2] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 2,
        stateNonce: "nonce-2",
        stateExpiresAt: new Date(Date.now() + 60_000),
        status: "drafted",
        lastError: "sibling boom",
      })
      .returning();
    await recordAudit(db, {
      orderId: o.id,
      action: "approval.draft_failed",
      detail: {
        docType: "order",
        step: "APPROVAL_DRAFT",
        attemptId: att2.id,
        error: "sibling boom",
      },
    });
    // 첫 호출의 POST가 실제로 시작될 때까지 기다린다
    for (let i = 0; i < 100 && !releaseFirst; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    releaseFirst!(
      new Response(
        JSON.stringify({
          approval_key: "KEY-A",
          approval_id: "AID-LATE-A",
          login_url: "http://mock.test/popup",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    // 첫 호출의 ③b는 최신 행(att2)이 실패로 끝났어도 우리 행에 연결된
    // 문서가 살아있으면 그 결과로 수렴한다 — 없던 재기안이 나가지 않게
    const r1 = await first;
    expect(r1.approvalId).toBe("AID-LATE-A");
    expect(calls).toHaveLength(1);
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    // 수렴 시 전이·감사 복구 — 실패 표시는 정리된다
    expect(order.status).toBe("APPROVAL_DRAFTED");
    expect(order.failedStep).toBeNull();
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const failures = audits.filter(
      (a) => a.action === "approval.draft_failed",
    );
    expect(failures).toHaveLength(1); // 두 번째 시도의 소유자만 부기했다
    expect(
      (failures[0].detail as { attemptId?: string })?.attemptId,
    ).toBe(att2.id);
    // 채택된 문서는 고아가 아니다 — 고아 감사가 달리면 안 된다
    expect(
      audits.filter((a) => a.action === "approval.draft_orphan"),
    ).toHaveLength(0);
  });

  it("기다리던 형제가 실패하고 우리 문서가 채택되면 고아 감사를 남기지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    let releaseFirst: ((r: Response) => void) | undefined;
    const hiworks = makeHiworks(
      () => new Promise<Response>((r) => (releaseFirst = r)),
      calls,
    );
    const first = draftApproval(db, storage, hiworks, o.id, "order", opts);
    void first.catch(() => {});
    // 첫 호출의 claim이 attempt1을 커밋할 때까지 기다린다
    let att1: { id: string } | undefined;
    for (let i = 0; i < 100 && !att1; i++) {
      await new Promise((r) => setTimeout(r, 50));
      [att1] = await db
        .select({ id: schema.approvalAttempts.id })
        .from(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, o.id))
        .limit(1);
    }
    expect(att1).toBeDefined();
    // 더 새 attempt(2)가 아직 기안 진행 중인 상태를 시드한다
    const [att2] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 2,
        stateNonce: "nonce-2",
        stateExpiresAt: new Date(Date.now() + 60_000),
        leaseExpiresAt: new Date(Date.now() + 60_000),
        leaseToken: "tok-2",
        status: "drafted",
      })
      .returning();
    // 첫 호출의 POST가 실제로 시작될 때까지 기다린다(claim 커밋 직후에는
    // 핸들러가 아직 안 돌았을 수 있다)
    for (let i = 0; i < 100 && !releaseFirst; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    // 첫 호출의 늦은 응답 — ③b는 진행 중인 att2를 보고 그 완료를 기다린다.
    // 이때 우리 문서는 채택될 수 있으니 고아로 기록하면 안 된다
    releaseFirst!(
      new Response(
        JSON.stringify({
          approval_key: "KEY-A",
          approval_id: "AID-LATE-A",
          login_url: "http://mock.test/popup",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    // 기다리는 동안 att2의 소유자가 실패로 끝낸다
    await new Promise((r) => setTimeout(r, 600));
    await db
      .update(schema.approvalAttempts)
      .set({ lastError: "sibling boom", leaseExpiresAt: null })
      .where(eq(schema.approvalAttempts.id, att2.id));
    // 재-claim은 att1에 연결된 살아있는 문서로 수렴한다
    const r1 = await first;
    expect(r1.approvalId).toBe("AID-LATE-A");
    expect(calls).toHaveLength(1);
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    // 채택된 문서에 "수동 취소 대상" 고아 감사가 남으면 안 된다
    expect(
      audits.filter((a) => a.action === "approval.draft_orphan"),
    ).toHaveLength(0);
    expect(
      audits.filter((a) => a.action === "approval.drafted"),
    ).toHaveLength(1);
  });

  it("대기 중에 우리 문서가 완전 만료하고 형제가 실패로 끝나면 죽은 문서를 고아로 추적한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    let releaseFirst: ((r: Response) => void) | undefined;
    const hiworks = makeHiworks(
      () => new Promise<Response>((r) => (releaseFirst = r)),
      calls,
    );
    const first = draftApproval(db, storage, hiworks, o.id, "order", opts);
    void first.catch(() => {});
    let att1: { id: string } | undefined;
    for (let i = 0; i < 100 && !att1; i++) {
      await new Promise((r) => setTimeout(r, 50));
      [att1] = await db
        .select({ id: schema.approvalAttempts.id })
        .from(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, o.id))
        .limit(1);
    }
    expect(att1).toBeDefined();
    const [att2] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 2,
        stateNonce: "nonce-2",
        stateExpiresAt: new Date(Date.now() + 60_000),
        leaseExpiresAt: new Date(Date.now() + 60_000),
        leaseToken: "tok-2",
        status: "drafted",
      })
      .returning();
    for (let i = 0; i < 100 && !releaseFirst; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    // C1의 늦은 응답 — ③b는 att2 inflight를 보고 대기한다. 이 시점에 우리
    // 문서(att1)는 채택 가능이라 고아 스캔은 미뤄진다
    releaseFirst!(
      new Response(
        JSON.stringify({
          approval_key: "KEY-A",
          approval_id: "AID-LATE-A",
          login_url: "http://mock.test/popup",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await new Promise((r) => setTimeout(r, 600));
    // 대기 중에 우리 문서의 state가 완전히 만료되고(사용자도 못 상신),
    // 형제 att2는 실패로 끝난다
    await db
      .update(schema.approvalAttempts)
      .set({ stateExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(schema.approvalAttempts.id, att1!.id));
    await db
      .update(schema.approvalAttempts)
      .set({ lastError: "sibling boom", leaseExpiresAt: null })
      .where(eq(schema.approvalAttempts.id, att2.id));
    // 재-claim은 기다린 행의 확정 실패를 전파한다 — 자동 재전송 없음
    await expect(first).rejects.toThrow("sibling boom");
    // 채택 경로를 거치지 않고 끝났지만, 대기 중 완전히 죽은 우리 문서는
    // 고아로 추적돼야 한다 — 원격에 남은 채 추적이 유실되면 안 된다
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const orphan = audits.find(
      (a) =>
        a.action === "approval.draft_orphan" &&
        (a.detail as { approvalId?: string })?.approvalId === "AID-LATE-A",
    );
    expect(orphan).toBeTruthy();
  });

  it("채택 문서가 종결 상태여도 다른 응답의 고아 감사는 남는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(async () => {
      // 응답이 늦게 도착하는 동안 다른 흐름이 같은 시도를 채우고 종결시킨다
      await new Promise((r) => setTimeout(r, 600));
      return new Response(
        JSON.stringify({
          approval_key: "KEY-L",
          approval_id: "AID-LATE",
          login_url: "http://mock.test/popup",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }, calls);
    const pending = draftApproval(db, storage, hiworks, o.id, "order", opts);
    void pending.catch(() => {});
    // claim 커밋을 폴링으로 기다린다 — 응답 도착(600ms) 전에 시도 행이 필요
    let att: typeof schema.approvalAttempts.$inferSelect | undefined;
    for (let i = 0; i < 8 && !att; i++) {
      await new Promise((r) => setTimeout(r, 50));
      [att] = await db
        .select()
        .from(schema.approvalAttempts)
        .where(eq(schema.approvalAttempts.orderId, o.id));
    }
    if (!att) throw new Error("claim이 시도 행을 만들지 않았다");
    // 형제가 먼저 연결하고 문서가 곧바로 반려된 상황
    await db
      .update(schema.approvalAttempts)
      .set({
        approvalId: "AID-ADOPTED",
        approvalKey: "KEY-A",
        popupUrl: "http://mock.test/popup",
        status: "rejected",
        leaseExpiresAt: null,
        leaseToken: null,
      })
      .where(eq(schema.approvalAttempts.id, att.id));
    await expect(pending).rejects.toThrow();
    // 채택 문서가 종결됐어도 우리가 만든 원격 문서의 고아 추적은 남는다
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const orphan = audits.find((a) => a.action === "approval.draft_orphan");
    expect((orphan?.detail as { approvalId?: string })?.approvalId).toBe(
      "AID-LATE",
    );
    const [after] = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.id, att.id));
    expect(after.approvalId).toBe("AID-ADOPTED"); // 채택 결과는 유지
    // stale 종료는 원격 문서가 있는 상태 — HTTP가 성공·연결까지 갔으므로
    // 실패 단계·실패 감사를 찍지 않는다
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.failedStep).toBeNull();
    expect(
      audits.filter((a) => a.action === "approval.draft_failed"),
    ).toHaveLength(0);
  });

  it("pi_seal·advance도 종결된 기안이 있으면 새 문서로 재기안한다", async () => {
    const seedTerminal = async (orderId: string, docType: "pi_seal" | "advance") =>
      db.insert(schema.approvalAttempts).values({
        orderId,
        docType,
        attemptNo: 1,
        approvalId: `AID-OLD-${docType}`,
        popupUrl: "http://mock.test/popup",
        stateNonce: "seed-nonce",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        status: "rejected",
      });
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);

    const oSeal = await makeOrder("PI_RECEIVED");
    await makeLine(oSeal.id);
    await attachPi(oSeal.id);
    await seedTerminal(oSeal.id, "pi_seal");
    const rSeal = await draftApproval(
      db,
      storage,
      hiworks,
      oSeal.id,
      "pi_seal",
      opts,
    );
    expect(rSeal.reused).toBe(false);

    const oAdv = await makeOrder("ADVANCE_SCHEDULED", {
      advanceAmount: 10_000,
      advanceRequestDate: "2026-02-25",
    });
    await makeLine(oAdv.id);
    await seedTerminal(oAdv.id, "advance");
    const rAdv = await draftApproval(
      db,
      storage,
      hiworks,
      oAdv.id,
      "advance",
      opts,
    );
    expect(rAdv.reused).toBe(false);
    expect(calls).toHaveLength(2);
    // 종결된 기안은 attemptNo를 이어받아 새 시도가 된다
    const sealAtts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, oSeal.id));
    expect(sealAtts).toHaveLength(2);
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

  it("외부 오류의 비밀값은 lastError·실패 감사에 평문으로 남지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    const hiworks = makeHiworks(
      () =>
        new Response(
          JSON.stringify({
            error:
              "401 Authorization: Bearer SENTINEL_TOK " +
              "https://x.test/cb?X-Amz-Signature=SENTINEL_SIG " +
              "AWSAccessKeyId=AKIAIOSFODNN7EXAMPLE",
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
    );
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", opts),
    ).rejects.toThrow();
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.lastError).toBeTruthy();
    expect(order.lastError).not.toContain("SENTINEL_TOK");
    expect(order.lastError).not.toContain("SENTINEL_SIG");
    expect(order.lastError).not.toContain("AKIAIOSFODNN7EXAMPLE");
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const failed = audits.find((a) => a.action === "approval.draft_failed");
    expect(failed).toBeTruthy();
    const detail = failed!.detail as { error?: string };
    expect(detail.error).not.toContain("SENTINEL_TOK");
    expect(detail.error).not.toContain("SENTINEL_SIG");
    expect(detail.error).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("우리 POST 실패 시에도 옛 행에 늦게 연결된 살아있는 기안으로 수렴한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // state가 만료된 옛 pending 행 — 지금은 문서가 없다
    const [att1] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "n1",
        stateExpiresAt: new Date(Date.now() - 1000),
        leaseExpiresAt: null,
        status: "drafted",
      })
      .returning();
    let release: ((r: Response) => void) | undefined;
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(
      () => new Promise<Response>((r) => (release = r)),
      calls,
    );
    const p = draftApproval(db, storage, hiworks, o.id, "order", opts);
    void p.catch(() => {});
    // 우리 호출이 새 attempt를 만들고 POST가 나간 뒤, 이전 소유자의 늦은
    // 응답이 옛 행에 문서를 연결한다
    for (let i = 0; i < 20 && calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await db
      .update(schema.approvalAttempts)
      .set({
        approvalId: "AID-LATE-OLD",
        approvalKey: "K1",
        popupUrl: "http://mock.test/popup-old",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
      })
      .where(eq(schema.approvalAttempts.id, att1.id));
    release!(
      new Response(JSON.stringify({ error: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await p;
    // 최신 행(우리 pending)만 보면 옛 행의 live 문서를 놓쳐 실패 표시를
    // 단다 — 전행 스캔으로 수렴해야 한다
    expect(res.approvalId).toBe("AID-LATE-OLD");
    const [order] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, o.id));
    expect(order.status).toBe("APPROVAL_DRAFTED");
    expect(order.failedStep).toBeNull();
    // 문서 없이 끝난 우리 claim 행(attempt2)의 리스는 해제돼야 한다 —
    // 리스가 남으면 뒤 호출들이 죽은 시도를 inflight로 보고 기다린다
    const atts = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id))
      .orderBy(desc(schema.approvalAttempts.attemptNo));
    const ours = atts.find((a) => a.attemptNo === 2);
    expect(ours?.approvalId).toBeNull();
    expect(ours?.leaseExpiresAt).toBeNull();
  });

  it("만료 임박 기안을 재기안하면 버려지는 살아있는 문서를 고아로 추적한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // drafted + 1분 뒤 만료 — 재사용 버퍼(5분) 안이라 재기안 대상이지만
    // 원격 문서·팝업은 아직 살아있다
    const [att1] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "n1",
        stateExpiresAt: new Date(Date.now() + 60_000),
        approvalId: "AID-EXPIRING",
        approvalKey: "K1",
        popupUrl: "http://mock.test/popup-old",
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const res = await draftApproval(
      db,
      storage,
      makeHiworks(okHandler, calls),
      o.id,
      "order",
      opts,
    );
    expect(res.attemptId).not.toBe(att1.id);
    expect(calls).toHaveLength(1);
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const orphan = audits.find((a) => a.action === "approval.draft_orphan");
    // 원격에 남은 옛 문서는 운영 취소 대상으로 추적된다
    expect(orphan).toBeTruthy();
    expect((orphan!.detail as { approvalId?: string }).approvalId).toBe(
      "AID-EXPIRING",
    );
  });

  it("진행 중인 새 시도가 있으면 만료 임박 옛 문서로 성급히 수렴하지 않는다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 옛 행: 문서는 연결됐지만 1분 뒤 만료 — 재사용 버퍼(5분) 이내라
    // 채택 불가. 이 문서를 돌려주면 상신 시 콜백이 거부되고, 새 시도
    // 완료 뒤에는 고아로 마킹된다
    const [att1] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 1,
        stateNonce: "n1",
        stateExpiresAt: new Date(Date.now() + 60_000),
        approvalId: "AID-EXPIRING",
        approvalKey: "K1",
        popupUrl: "http://mock.test/popup-old",
        status: "drafted",
      })
      .returning();
    // 최신 행: 다른 호출이 지금 기안 HTTP를 치는 중
    const [att2] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 2,
        stateNonce: "n2",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: new Date(Date.now() + 60_000),
        leaseToken: "tok-2",
        status: "drafted",
      })
      .returning();
    const calls: FetchCall[] = [];
    const p = draftApproval(
      db,
      storage,
      makeHiworks(okHandler, calls),
      o.id,
      "order",
      opts,
    );
    void p.catch(() => {});
    // 대기 중에 진행 중이던 시도가 완료된다
    await new Promise((r) => setTimeout(r, 600));
    await db
      .update(schema.approvalAttempts)
      .set({
        approvalId: "AID-NEW",
        approvalKey: "K2",
        popupUrl: "http://mock.test/popup-new",
        leaseExpiresAt: null,
      })
      .where(eq(schema.approvalAttempts.id, att2.id));
    const res = await p;
    // 새 문서로 수렴한다 — 만료 임박 옛 문서를 돌려주지 않는다
    expect(res.approvalId).toBe("AID-NEW");
    expect(calls).toHaveLength(0);
    // 채택 확정 뒤 옛 문서는 고아로 추적된다
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const orphan = audits.find((a) => a.action === "approval.draft_orphan");
    expect(
      (orphan?.detail as { approvalId?: string } | undefined)?.approvalId,
    ).toBe("AID-EXPIRING");
    void att1;
  });

  it("만료 임박 옛 문서는 수렴 대상이 아니다 — 재시도가 새 문서를 채택한 뒤에 고아로 추적한다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // drafted + 1분 뒤 만료 — 재기안 대상이며, 버퍼 이내라 채택 불가
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 1,
      stateNonce: "n1",
      stateExpiresAt: new Date(Date.now() + 60_000),
      approvalId: "AID-EXPIRING",
      approvalKey: "K1",
      popupUrl: "http://mock.test/popup-old",
      status: "drafted",
    });
    const calls: FetchCall[] = [];
    let fail = true;
    const hiworks = makeHiworks(
      () =>
        Promise.resolve(
          fail
            ? new Response(JSON.stringify({ error: "boom" }), { status: 500 })
            : okHandler(),
        ),
      calls,
    );
    // 새 기안 POST가 실패해도 만료 임박 옛 문서로 수렴하지 않는다 —
    // 돌려줘도 상신 시 콜백이 거부되므로 실패로 끝내는 게 맞다
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", opts),
    ).rejects.toThrow(/500/);
    // 아직 아무 문서도 채택되지 않았으므로 고아 감사도 없다
    let audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(
      audits.filter((a) => a.action === "approval.draft_orphan"),
    ).toHaveLength(0);
    // 명시적 재시도는 새 문서를 채택하고, 그제야 옛 문서를 고아로 추적한다
    fail = false;
    const res = await draftApproval(
      db,
      storage,
      hiworks,
      o.id,
      "order",
      opts,
    );
    expect(res.approvalId).not.toBe("AID-EXPIRING");
    audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const orphan = audits.find((a) => a.action === "approval.draft_orphan");
    expect(
      (orphan?.detail as { approvalId?: string } | undefined)?.approvalId,
    ).toBe("AID-EXPIRING");
  });

  it("만료 임박 문서는 새 시도 진행 중에도 미리 고아로 찍지 않는다 — 상신 가능성이 남아 있다", async () => {
    const o = await makeOrder("PDF_READY");
    await makeLine(o.id);
    await attachPdf(o.id);
    // 옛 행: 문서 연결 + 1분 뒤 만료 — 채택 불가이지만 팝업을 연 사용자가
    // 상신하면 in_progress로 전이돼 채택될 수 있으므로 아직 dead가 아니다
    await db.insert(schema.approvalAttempts).values({
      orderId: o.id,
      docType: "order",
      attemptNo: 1,
      stateNonce: "n1",
      stateExpiresAt: new Date(Date.now() + 60_000),
      approvalId: "AID-EXPIRING",
      approvalKey: "K1",
      popupUrl: "http://mock.test/popup-old",
      status: "drafted",
    });
    let releaseC1: ((r: Response) => void) | undefined;
    const gate = new Promise<Response>((r) => (releaseC1 = r));
    const hiworks = makeHiworks(() => gate);
    const c1 = draftApproval(db, storage, hiworks, o.id, "order", opts);
    void c1.catch(() => {});
    // C1의 claim(att2) 커밋을 기다린다 — POST는 게이트에 잡혀 있다
    let att2: typeof schema.approvalAttempts.$inferSelect | undefined;
    for (let i = 0; i < 40 && !att2; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const rows = await db
        .select()
        .from(schema.approvalAttempts)
        .where(
          and(
            eq(schema.approvalAttempts.orderId, o.id),
            eq(schema.approvalAttempts.attemptNo, 2),
          ),
        );
      att2 = rows[0];
    }
    if (!att2) throw new Error("C1의 claim이 시도 행을 만들지 않았다");
    // att2의 state를 만료 임박으로 뒤집는다 — 응답이 연결돼도 우리 행이
    // 채택 불가라 ③b가 전행 고아 스캔(adoptedId=null 경로)을 타게 된다
    await db
      .update(schema.approvalAttempts)
      .set({ stateExpiresAt: new Date(Date.now() + 10_000) })
      .where(eq(schema.approvalAttempts.id, att2.id));
    const [att3] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "order",
        attemptNo: 3,
        stateNonce: "n3",
        stateExpiresAt: new Date(Date.now() + 3_600_000),
        leaseExpiresAt: new Date(Date.now() + 60_000),
        leaseToken: "tok-3",
        status: "drafted",
      })
      .returning();
    // C1의 늦은 응답 → ③b는 att3 inflight를 보고 전행 고아 스캔을 돌린다
    releaseC1!(okHandler());
    await new Promise((r) => setTimeout(r, 700));
    // 아직 아무 문서도 채택되지 않았고 AID-EXPIRING은 완전 만료가 아니므로
    // 고아 감사가 없어야 한다 — 사용자 상신으로 채택될 문서에 "수동 취소
    // 대상"을 미리 남기면 안 된다
    let audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    expect(
      audits.filter((a) => a.action === "approval.draft_orphan"),
    ).toHaveLength(0);
    // att3이 완료되면 C1은 새 문서로 수렴하고, 채택 확정 뒤에야 옛 문서가
    // 고아로 추적된다
    await db
      .update(schema.approvalAttempts)
      .set({
        approvalId: "AID-NEW",
        approvalKey: "K3",
        popupUrl: "http://mock.test/popup-new",
        leaseExpiresAt: null,
      })
      .where(eq(schema.approvalAttempts.id, att3.id));
    const res = await c1;
    expect(res.approvalId).toBe("AID-NEW");
    audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, o.id));
    const orphan = audits.find(
      (a) =>
        a.action === "approval.draft_orphan" &&
        (a.detail as { approvalId?: string })?.approvalId === "AID-EXPIRING",
    );
    expect(orphan).toBeTruthy();
  });

  it("draftLeaseMs·reclaimGraceMs가 0 이하로 깎이면 설정 오류로 거부한다", async () => {
    const o = await makeOrder("PDF_READY");
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(okHandler, calls);
    // 리스가 0이면 시도 행이 생성 즉시 만료돼 진행 중 POST를 형제가
    // 재인계·재전송한다 — 이중 기안 방지가 무력화되는 설정은 거부
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", {
        ...opts,
        draftLeaseMs: 0,
      }),
    ).rejects.toThrow(/draftLeaseMs|reclaimGraceMs/);
    await expect(
      draftApproval(db, storage, hiworks, o.id, "order", {
        ...opts,
        reclaimGraceMs: -1,
      }),
    ).rejects.toThrow(/draftLeaseMs|reclaimGraceMs/);
    expect(calls).toHaveLength(0);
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
