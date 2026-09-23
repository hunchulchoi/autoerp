import { randomUUID } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { desc, eq, inArray } from "drizzle-orm";
import { createDb, schema } from "../db";
import {
  buildApprovalState,
  draftApproval,
  type ApprovalDraftOptions,
} from "../lib/approval-draft";
import {
  handleApprovalCallback,
  type CallbackQuery,
} from "../lib/approval-callback";
import { HiworksAdapter } from "../lib/hiworks";
import { createLocalFileStorage } from "../lib/order-pdf";
import { hasDb } from "./env";

const SECRET = "test-state-secret";

describe.skipIf(!hasDb)("handleApprovalCallback (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  const dir = mkdtempSync(join(tmpdir(), "apcb-"));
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

  /** 문서 상태 조회·알림에 응답하는 핸들러 — 기안 POST는 okDraft로 */
  function remoteHandler(remoteStatus: string) {
    return (call: FetchCall) => {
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
    };
  }

  const fcode = `CB${Date.now() % 100000}`;
  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: fcode,
        name: "콜백테스트공장",
        contactEmail: "cb@test.local",
        advanceRatio: 0.3,
        advanceDays: 7,
      })
      .returning();
    ids.factory = f.id;
    const [u] = await db
      .insert(schema.users)
      .values({
        email: `cb${Date.now() % 100000}@test.local`,
        name: "cb",
        role: "order_manager",
      })
      .returning();
    ids.user = u.id;
    const [i] = await db
      .insert(schema.items)
      .values({
        sku: `CB-${Date.now()}`,
        name: "콜백테스트품목",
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
        orderNo: `PO-CB-${randomUUID().slice(0, 8)}`,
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

  async function attachFile(orderId: string, kind: "order_pdf" | "pi") {
    const s3Key = `orders/${orderId}/${kind}.pdf`;
    await storage.put(s3Key, Buffer.from("%PDF-fake"));
    await db
      .insert(schema.orderFiles)
      .values({ orderId, kind, s3Key, fileName: `${kind}.pdf` });
  }

  /** 실제 기안을 한 번 돌려 연결된 attempt를 만든다 */
  async function drafted(
    docType: "order" | "pi_seal" | "advance",
    remoteStatus = "progress",
  ) {
    const setup = {
      order: async () => {
        const o = await makeOrder("PDF_READY");
        await makeLine(o.id);
        await attachFile(o.id, "order_pdf");
        return o;
      },
      pi_seal: async () => {
        const o = await makeOrder("PI_RECEIVED");
        await makeLine(o.id);
        await attachFile(o.id, "pi");
        return o;
      },
      advance: async () => {
        const o = await makeOrder("ADVANCE_SCHEDULED", {
          advanceAmount: 15000,
          advanceRequestDate: "2026-03-01",
        });
        await makeLine(o.id);
        return o;
      },
    }[docType];
    const o = await setup();
    const hiworks = makeHiworks(remoteHandler(remoteStatus));
    await draftApproval(db, storage, hiworks, o.id, docType, opts, ids.user);
    const attempt = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id))
      .orderBy(desc(schema.approvalAttempts.attemptNo))
      .limit(1)
      .then((r) => r[0]);
    return { order: o, attempt };
  }

  function stateFor(orderId: string, attempt: { id: string; stateNonce: string; stateExpiresAt: Date }) {
    return buildApprovalState(
      {
        orderId,
        attemptId: attempt.id,
        nonce: attempt.stateNonce,
        expiresAt: attempt.stateExpiresAt,
      },
      SECRET,
    );
  }

  function cbQuery(
    order: { id: string },
    attempt: {
      id: string;
      stateNonce: string;
      stateExpiresAt: Date;
      approvalId: string | null;
      approvalKey: string | null;
    },
    event: string,
    extra: Record<string, string> = {},
  ): CallbackQuery {
    return {
      office_id: "OFF-1",
      approval_key: attempt.approvalKey ?? "KEY-X",
      approval_id: attempt.approvalId ?? "AID-1",
      approval_code: event,
      state: stateFor(order.id, attempt),
      request_hash: `rh-${randomUUID().slice(0, 8)}`,
      ...extra,
    };
  }

  async function auditActions(orderId: string) {
    const rows = await db
      .select({ action: schema.auditLogs.action, detail: schema.auditLogs.detail })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, orderId))
      .orderBy(schema.auditLogs.createdAt);
    return rows;
  }

  async function getOrder(id: string) {
    return db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, id))
      .then((r) => r[0]);
  }

  async function getAttempt(id: string) {
    return db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.id, id))
      .then((r) => r[0]);
  }

  afterAll(async () => {
    if (orderIds.length) {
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
    // 연결 불가 거부 감사(orderId=null)도 정리
    await db
      .delete(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "callback.rejected"));
    if (ids.item) await db.delete(schema.items).where(eq(schema.items.id, ids.item));
    if (ids.user) await db.delete(schema.users).where(eq(schema.users.id, ids.user));
    if (ids.factory)
      await db.delete(schema.factories).where(eq(schema.factories.id, ids.factory));
    rmSync(dir, { recursive: true, force: true });
  });

  it("progress 콜백: state·nonce·연결 검증 후 APPROVAL_IN_PROGRESS로 전이한다", async () => {
    const { order, attempt } = await drafted("order", "progress");
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(remoteHandler("progress"), calls);

    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "progress"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    expect((await getOrder(order.id)).status).toBe("APPROVAL_IN_PROGRESS");
    expect((await getAttempt(attempt.id)).status).toBe("in_progress");
    // 콜백 값과 재조회 결과를 대조하는 GET이 나갔다
    expect(
      calls.some((c) => c.url.includes(`/approval/documents/`)),
    ).toBe(true);
    const actions = (await auditActions(order.id)).map((a) => a.action);
    expect(actions).toContain("callback.received");
    expect(actions).toContain("approval.submitted");
  });

  it("complete 콜백: 재조회 대조 후 MAIL_PENDING + 승인 감사 + 알림 발송", async () => {
    const { order, attempt } = await drafted("order", "complete");
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(remoteHandler("complete"), calls);

    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    expect((await getOrder(order.id)).status).toBe("MAIL_PENDING");
    expect((await getAttempt(attempt.id)).status).toBe("approved");
    const actions = (await auditActions(order.id)).map((a) => a.action);
    expect(actions).toContain("approval.completed");
    // 승인 결과는 발주담당에게 알림을 보낸다
    expect(calls.some((c) => c.url.includes("/notify"))).toBe(true);
  });

  it("rejected 콜백: APPROVAL_REJECTED로 전이하고 ERP 전표는 유지한다", async () => {
    const { order, attempt } = await drafted("order", "rejected");
    const hiworks = makeHiworks(remoteHandler("rejected"));

    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "rejected"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    expect((await getOrder(order.id)).status).toBe("APPROVAL_REJECTED");
    expect((await getAttempt(attempt.id)).status).toBe("rejected");
    const actions = (await auditActions(order.id)).map((a) => a.action);
    expect(actions).toContain("approval.rejected");
  });

  it("canceled 콜백: 재기안을 위해 APPROVAL_DRAFTED로 되돌린다", async () => {
    const { order, attempt } = await drafted("order", "canceled");
    const hiworks = makeHiworks(remoteHandler("canceled"));

    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "canceled"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
    expect((await getAttempt(attempt.id)).status).toBe("canceled");
  });

  it("위변조된 state(hmac 불일치)는 거부하고 감사를 남긴다 — 전이 없음", async () => {
    const { order, attempt } = await drafted("order");
    const hiworks = makeHiworks(remoteHandler("progress"));
    const q = cbQuery(order, attempt, "progress");
    const tampered = JSON.parse(String(q.state));
    tampered.orderId = randomUUID();
    q.state = JSON.stringify(tampered);

    const res = await handleApprovalCallback(db, hiworks, q, {
      stateSecret: SECRET,
    });

    expect(res.accepted).toBe(false);
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
    // orderId가 위변조됐으므로 연결 불가 거부 감사가 남는다
    const orphans = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "callback.rejected"));
    expect(orphans.length).toBeGreaterThan(0);
  });

  it("같은 (attempt, event) 재전송은 멱등하게 무시한다 — 이중 전이·감사 없음", async () => {
    const { order, attempt } = await drafted("order", "progress");
    const hiworks = makeHiworks(remoteHandler("progress"));
    const q = cbQuery(order, attempt, "progress");

    const r1 = await handleApprovalCallback(db, hiworks, q, {
      stateSecret: SECRET,
    });
    const r2 = await handleApprovalCallback(db, hiworks, q, {
      stateSecret: SECRET,
    });

    expect(r1.accepted).toBe(true);
    expect(r2.accepted).toBe(true);
    if (r2.accepted) expect(r2.deduped).toBe(true);
    const submitted = (await auditActions(order.id)).filter(
      (a) => a.action === "approval.submitted",
    );
    expect(submitted).toHaveLength(1);
  });

  it("progress 후 complete — 이벤트별로 각각 처리된다", async () => {
    const { order, attempt } = await drafted("order", "progress");
    const hiworks1 = makeHiworks(remoteHandler("progress"));
    await handleApprovalCallback(
      db,
      hiworks1,
      cbQuery(order, attempt, "progress"),
      { stateSecret: SECRET },
    );
    const hiworks2 = makeHiworks(remoteHandler("complete"));
    const res = await handleApprovalCallback(
      db,
      hiworks2,
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    expect((await getOrder(order.id)).status).toBe("MAIL_PENDING");
  });

  it("콜백 이벤트와 재조회 상태가 다르면 거부한다 — 전이 없음·재처리 가능", async () => {
    const { order, attempt } = await drafted("order", "progress");
    const hiworks = makeHiworks(remoteHandler("progress")); // 원격은 progress

    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "complete"), // 콜백은 complete 주장
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(false);
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
    // 거부된 이벤트 행은 남기지 않아 나중에 진짜 complete가 처리된다
    const hiworks2 = makeHiworks(remoteHandler("complete"));
    const r2 = await handleApprovalCallback(
      db,
      hiworks2,
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect(r2.accepted).toBe(true);
    expect((await getOrder(order.id)).status).toBe("MAIL_PENDING");
  });

  it("재조회(GET) 실패는 재시도 가능 실패다 — failedStep=CALLBACK_VERIFY", async () => {
    const { order, attempt } = await drafted("order", "progress");
    const failHandler = (call: FetchCall) => {
      if (call.init?.method === "GET" || !call.init?.method) {
        return new Response("boom", { status: 500 });
      }
      return remoteHandler("progress")(call);
    };
    const hiworks = makeHiworks(failHandler);

    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "progress"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(false);
    const o = await getOrder(order.id);
    expect(o.status).toBe("APPROVAL_DRAFTED");
    expect(o.failedStep).toBe("CALLBACK_VERIFY");
    // 재시도(같은 콜백 재처리)가 성공하면 마커가 풀린다
    const hiworks2 = makeHiworks(remoteHandler("progress"));
    const r2 = await handleApprovalCallback(
      db,
      hiworks2,
      cbQuery(order, attempt, "progress"),
      { stateSecret: SECRET },
    );
    expect(r2.accepted).toBe(true);
    expect((await getOrder(order.id)).failedStep).toBeNull();
    expect((await getOrder(order.id)).status).toBe("APPROVAL_IN_PROGRESS");
  });

  it("만료된 state의 콜백은 거부한다", async () => {
    const { order, attempt } = await drafted("order");
    await db
      .update(schema.approvalAttempts)
      .set({ stateExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.approvalAttempts.id, attempt.id));
    const stale = { ...attempt, stateExpiresAt: new Date(Date.now() - 1000) };
    const hiworks = makeHiworks(remoteHandler("progress"));

    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, stale, "progress"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(false);
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
    const actions = (await auditActions(order.id)).map((a) => a.action);
    expect(actions).toContain("callback.rejected");
  });

  it("nonce 불일치·approval_key 불일치는 거부한다", async () => {
    const { order, attempt } = await drafted("order");
    const hiworks = makeHiworks(remoteHandler("progress"));

    // nonce 불일치 — 다른 attempt의 state로 위장
    const badNonce = {
      ...attempt,
      stateNonce: "forged-nonce",
    };
    const r1 = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, badNonce, "progress"),
      { stateSecret: SECRET },
    );
    expect(r1.accepted).toBe(false);

    // approval_key 불일치
    const r2 = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "progress", { approval_key: "WRONG-KEY" }),
      { stateSecret: SECRET },
    );
    expect(r2.accepted).toBe(false);
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
  });

  it("최신이 아닌 시도의 콜백은 주문을 전이하지 않는다 — 시도 상태만 반영", async () => {
    const { order, attempt } = await drafted("order", "progress");
    // 두 번째 기안으로 att1을 비-최신으로 만든다 — att1의 state를 만료시켜
    // 재기안이 새 attempt를 만들게 한다
    await db
      .update(schema.approvalAttempts)
      .set({ stateExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.approvalAttempts.id, attempt.id));
    const hiworks = makeHiworks(remoteHandler("progress"));
    await draftApproval(db, storage, hiworks, order.id, "order", opts, ids.user);
    const att2 = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, order.id))
      .orderBy(desc(schema.approvalAttempts.attemptNo))
      .limit(1)
      .then((r) => r[0]);
    expect(att2.id).not.toBe(attempt.id);

    // 옛 문서의 늦은 상신(progress) 콜백 — state는 만료되지 않은 것처럼 재서명
    const liveStale = {
      ...attempt,
      stateExpiresAt: new Date(Date.now() + 60_000),
    };
    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, liveStale, "progress"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    // 옛 시도의 원격 상태는 반영되지만 주문은 새 기안 대기 상태를 유지한다
    expect((await getAttempt(attempt.id)).status).toBe("in_progress");
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
  });

  it("progress 없이 complete가 와도 DRAFTED→IN_PROGRESS→MAIL_PENDING으로 수렴한다", async () => {
    const { order, attempt } = await drafted("order", "complete");
    const hiworks = makeHiworks(remoteHandler("complete"));

    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    expect((await getOrder(order.id)).status).toBe("MAIL_PENDING");
  });

  it("pi_seal complete → ADVANCE_SCHEDULED, advance complete → CLOSED", async () => {
    const pi = await drafted("pi_seal", "complete");
    const hi1 = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hi1,
      cbQuery(pi.order, pi.attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect((await getOrder(pi.order.id)).status).toBe("ADVANCE_SCHEDULED");

    const adv = await drafted("advance", "complete");
    const hi2 = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hi2,
      cbQuery(adv.order, adv.attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect((await getOrder(adv.order.id)).status).toBe("CLOSED");
  });

  it("알림 발송이 실패해도 전이·수신 결과는 유지된다", async () => {
    const { order, attempt } = await drafted("order", "complete");
    const handler = (call: FetchCall) => {
      if (call.url.includes("/notify")) {
        return new Response("notify down", { status: 500 });
      }
      return remoteHandler("complete")(call);
    };
    const hiworks = makeHiworks(handler);

    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    expect((await getOrder(order.id)).status).toBe("MAIL_PENDING");
  });

  it("필수 파라미터가 빠진 콜백은 거부한다", async () => {
    const hiworks = makeHiworks(remoteHandler("progress"));
    const res = await handleApprovalCallback(
      db,
      hiworks,
      { approval_code: "progress" },
      { stateSecret: SECRET },
    );
    expect(res.accepted).toBe(false);
  });
});
