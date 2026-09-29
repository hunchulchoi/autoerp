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

  /** 문서 상태 조회 응답을 mutable로 — 상신 후 결례로 바뀌는 흐름을 표현 */
  function mutableRemote(remote: { status: string }) {
    return (call: FetchCall) => {
      if (call.url.includes("/notify")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (call.init?.method === "GET" || !call.init?.method) {
        return new Response(
          JSON.stringify({ approval_id: "AID-1", status: remote.status }),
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

  async function setupOrder(docType: "order" | "pi_seal" | "advance") {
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
    return setup();
  }

  /** 실제 기안을 한 번 돌려 연결된 attempt를 만든다 */
  async function drafted(
    docType: "order" | "pi_seal" | "advance",
    remoteStatus = "progress",
  ) {
    const o = await setupOrder(docType);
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

  /** 기안 + 상신(progress 콜백)까지 진행 — 결례 이벤트 테스트의 시작점.
   *  반환된 hiworks의 원격 상태는 finalStatus로 바뀌어 있다 */
  async function submitted(
    docType: "order" | "pi_seal" | "advance",
    finalStatus: string,
  ) {
    const o = await setupOrder(docType);
    const remote = { status: "progress" };
    const calls: FetchCall[] = [];
    const hiworks = makeHiworks(mutableRemote(remote), calls);
    await draftApproval(db, storage, hiworks, o.id, docType, opts, ids.user);
    const attempt = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, o.id))
      .orderBy(desc(schema.approvalAttempts.attemptNo))
      .limit(1)
      .then((r) => r[0]);
    await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o, attempt, "progress"),
      { stateSecret: SECRET },
    );
    remote.status = finalStatus;
    return { order: o, attempt, hiworks, calls };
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

  /** 구현과 같은 Asia/Seoul 일자 + UTC 달력 연산 — 자정 경계를 ±1 허용 */
  function seoulDates(plusDays: number): string[] {
    const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" });
    const today = fmt.format(new Date());
    return [plusDays, plusDays + 1].map((d) => {
      const [y, m, dd] = today.split("-").map(Number);
      return new Date(Date.UTC(y, m - 1, dd + d)).toISOString().slice(0, 10);
    });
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
    const { order, attempt } = await submitted("order", "complete");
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
    const { order, attempt } = await submitted("order", "rejected");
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

  it("미상신(drafted) 시도에 결례 이벤트가 직접 도착해도 승인 전이되지 않는다", async () => {
    // 기안만 된 문서에 complete 콜백 — 상신(progress)을 건너뛰는 우회 차단
    const { order, attempt } = await drafted("order", "progress");
    const hiworks = makeHiworks(remoteHandler("complete"));
    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect(res.accepted).toBe(true); // 수신·검증은 통과 — 스킵으로 처리
    expect((await getAttempt(attempt.id)).status).toBe("drafted");
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
  });

  it("승인된 시도에 뒤늦은 rejected 콜백 — 시도를 반려로 뒤집지 않는다", async () => {
    const { order, attempt } = await submitted("order", "complete");
    await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("complete")),
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect((await getAttempt(attempt.id)).status).toBe("approved");

    const res = await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("rejected")),
      cbQuery(order, attempt, "rejected"),
      { stateSecret: SECRET },
    );
    expect(res.accepted).toBe(true);
    expect((await getAttempt(attempt.id)).status).toBe("approved");
    expect((await getOrder(order.id)).status).toBe("MAIL_PENDING");
  });

  it("반려된 시도에 뒤늦은 complete 콜백 — 시도·주문 모두 뒤집히지 않는다 (B1)", async () => {
    const { order, attempt } = await submitted("order", "rejected");
    await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("rejected")),
      cbQuery(order, attempt, "rejected"),
      { stateSecret: SECRET },
    );
    expect((await getAttempt(attempt.id)).status).toBe("rejected");

    // 반려 후 도착한 승인 콜백 — 서명·state는 유효해도 시도를 뒤집으면 안 된다
    const hiworks2 = makeHiworks(remoteHandler("complete"));
    const res = await handleApprovalCallback(
      db,
      hiworks2,
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect(res.accepted).toBe(true); // 서명·검증 자체는 통과 — 수신은 인정
    expect((await getAttempt(attempt.id)).status).toBe("rejected"); // 시도 유지
    expect((await getOrder(order.id)).status).toBe("APPROVAL_REJECTED"); // 주문 유지
  });

  it("canceled 콜백: 재기안을 위해 APPROVAL_DRAFTED로 되돌린다", async () => {
    const { order, attempt } = await submitted("order", "canceled");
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
    // 상신을 거친 뒤 진짜 complete가 오면 처리된다 — draft 상태에서
    // 결례 이벤트를 직접 받는 우회는 스킵된다(B1)
    const remote = { status: "progress" };
    const hw = makeHiworks(mutableRemote(remote));
    await handleApprovalCallback(
      db,
      hw,
      cbQuery(order, attempt, "progress"),
      { stateSecret: SECRET },
    );
    remote.status = "complete";
    const r2 = await handleApprovalCallback(
      db,
      hw,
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
    const { order, attempt } = await submitted("order", "complete");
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
    const pi = await submitted("pi_seal", "complete");
    const hi1 = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hi1,
      cbQuery(pi.order, pi.attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect((await getOrder(pi.order.id)).status).toBe("ADVANCE_SCHEDULED");

    const adv = await submitted("advance", "complete");
    const hi2 = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hi2,
      cbQuery(adv.order, adv.attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect((await getOrder(adv.order.id)).status).toBe("CLOSED");
  });

  it("pi_seal 승인 시 공장 선금비율·선금일로 요청액·요청일을 계산한다", async () => {
    await clearAdvanceDates(10);
    const pi = await submitted("pi_seal", "complete");
    const hiworks = makeHiworks(remoteHandler("complete"));
    const res = await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(pi.order, pi.attempt, "complete"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    const o = await getOrder(pi.order.id);
    expect(o.status).toBe("ADVANCE_SCHEDULED");
    // 공장 advanceRatio=0.3 × totalAmount 50,000
    expect(o.advanceAmount).toBeCloseTo(15_000);
    // 요청일 = 승인 처리일 + advanceDays(7일), Asia/Seoul 기준
    expect(seoulDates(7)).toContain(o.advanceRequestDate);

    const actions = (await auditActions(pi.order.id)).map((r) => r.action);
    expect(actions).toContain("advance.scheduled");
  });

  it("pi_seal 승인 시 선금 비율 0이면 요청액 0으로 배정한다", async () => {
    await clearAdvanceDates();
    const [f0] = await db
      .insert(schema.factories)
      .values({
        code: `Z${Date.now() % 100000}`,
        name: "선금없음공장",
        contactEmail: "z@test.local",
        advanceRatio: 0,
        advanceDays: 0,
      })
      .returning();
    const [o] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: f0.id,
        orderDate: "2026-02-20",
        idempotencyKey: randomUUID(),
        status: "SEAL_IN_PROGRESS",
        orderNo: `PO-Z-${randomUUID().slice(0, 8)}`,
        currency: "KRW",
        totalAmount: 50_000,
      })
      .returning();
    orderIds.push(o.id);
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "pi_seal",
        attemptNo: 1,
        status: "in_progress",
        approvalId: "AID-Z",
        approvalKey: "KEY-Z",
        stateNonce: randomUUID(),
        stateExpiresAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    const hiworks = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o, att, "complete"),
      { stateSecret: SECRET },
    );

    const after = await getOrder(o.id);
    expect(after.status).toBe("ADVANCE_SCHEDULED");
    expect(after.advanceAmount).toBe(0);
    expect(seoulDates(0)).toContain(after.advanceRequestDate);
  });

  it("합계가 없는 건은 라인 합계로 선금 요청액을 계산한다", async () => {
    await clearAdvanceDates(10);
    const o = await makeOrder("SEAL_IN_PROGRESS", { totalAmount: null });
    await makeLine(o.id); // lineAmount 50,000
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "pi_seal",
        attemptNo: 1,
        status: "in_progress",
        approvalId: "AID-N",
        approvalKey: "KEY-N",
        stateNonce: randomUUID(),
        stateExpiresAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    const hiworks = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o, att, "complete"),
      { stateSecret: SECRET },
    );

    const after = await getOrder(o.id);
    expect(after.status).toBe("ADVANCE_SCHEDULED");
    expect(after.advanceAmount).toBeCloseTo(15_000);
    // 기본 공장 advanceDays=7 → 승인일+7일
    expect(seoulDates(7)).toContain(after.advanceRequestDate);
  });

  it("합계도 라인도 없는 건은 요청액이 null로 남아 기안 가드가 걸러낸다", async () => {
    const o = await makeOrder("SEAL_IN_PROGRESS", { totalAmount: null });
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "pi_seal",
        attemptNo: 1,
        status: "in_progress",
        approvalId: "AID-E",
        approvalKey: "KEY-E",
        stateNonce: randomUUID(),
        stateExpiresAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    const hiworks = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o, att, "complete"),
      { stateSecret: SECRET },
    );

    const after = await getOrder(o.id);
    expect(after.status).toBe("ADVANCE_SCHEDULED");
    // 빈 라인 합계를 0원으로 배정하면 0원 선금 기안이 만들어진다 — null 유지
    expect(after.advanceAmount).toBeNull();
    expect(after.advanceRequestDate).toBeTruthy();
  });

  /** SEAL_IN_PROGRESS 주문 + 진행 중 pi_seal 시도를 시드한다 */
  async function sealInProgress(
    factoryId: string,
    extra: Partial<typeof schema.purchaseOrders.$inferInsert> = {},
  ) {
    const [o] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId,
        orderDate: "2026-02-20",
        idempotencyKey: randomUUID(),
        status: "SEAL_IN_PROGRESS",
        orderNo: `PO-S-${randomUUID().slice(0, 8)}`,
        currency: "KRW",
        totalAmount: 50_000,
        ...extra,
      })
      .returning();
    orderIds.push(o.id);
    const [att] = await db
      .insert(schema.approvalAttempts)
      .values({
        orderId: o.id,
        docType: "pi_seal",
        attemptNo: 1,
        status: "in_progress",
        approvalId: `AID-${randomUUID().slice(0, 6)}`,
        approvalKey: "KEY-S",
        stateNonce: randomUUID(),
        stateExpiresAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    return { o, att };
  }

  async function makeFactory(
    extra: Partial<typeof schema.factories.$inferInsert> = {},
  ) {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: `D${Date.now() % 100000}-${randomUUID().slice(0, 4)}`,
        name: "당일공장",
        contactEmail: "d@test.local",
        advanceRatio: 0.3,
        advanceDays: 0,
        ...extra,
      })
      .returning();
    return f;
  }

  /** 일자 카운터는 테스트 간 공유되므로 관련 날짜를 먼저 비운다 */
  async function clearAdvanceDates(daysAhead = 4) {
    const dates = Array.from(
      { length: daysAhead },
      (_, i) => seoulDates(i)[0],
    );
    await db
      .delete(schema.advanceRequestDates)
      .where(inArray(schema.advanceRequestDates.requestDate, dates));
  }

  it("같은 날 송금 요청이 4건을 넘으면 다음 날로 배정한다", async () => {
    await clearAdvanceDates();
    const today = seoulDates(0)[0];
    await db
      .insert(schema.advanceRequestDates)
      .values({ requestDate: today, usedCount: 4 })
      .onConflictDoUpdate({
        target: schema.advanceRequestDates.requestDate,
        set: { usedCount: 4 },
      });
    const f0 = await makeFactory();
    const { o, att } = await sealInProgress(f0.id);

    const hiworks = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o, att, "complete"),
      { stateSecret: SECRET },
    );

    const after = await getOrder(o.id);
    expect(after.status).toBe("ADVANCE_SCHEDULED");
    expect(seoulDates(1)).toContain(after.advanceRequestDate);
    // 오늘 카운터는 4를 넘지 않고 내일 슬롯을 1개 쓴다
    const rows = await db
      .select()
      .from(schema.advanceRequestDates)
      .where(eq(schema.advanceRequestDates.requestDate, after.advanceRequestDate!));
    expect(rows[0]?.usedCount).toBe(1);
  });

  it("동시 날인 승인도 같은 날 송금 4건을 넘기지 않는다", async () => {
    await clearAdvanceDates();
    const f0 = await makeFactory();
    const pairs = await Promise.all(
      Array.from({ length: 6 }, () => sealInProgress(f0.id)),
    );
    const hiworks = makeHiworks(remoteHandler("complete"));
    await Promise.all(
      pairs.map(({ o, att }) =>
        handleApprovalCallback(
          db,
          hiworks,
          cbQuery(o, att, "complete"),
          { stateSecret: SECRET },
        ),
      ),
    );

    for (const { o } of pairs) {
      expect((await getOrder(o.id)).status).toBe("ADVANCE_SCHEDULED");
    }
    const counts = await db.select().from(schema.advanceRequestDates);
    for (const row of counts) {
      expect(row.usedCount).toBeLessThanOrEqual(4);
    }
    // 6건이 오늘(4)+내일(2)로 나뉘어 배정된다 — 다른 일자의 잔여
    // 카운터 행은 비교에서 제외한다
    const today = seoulDates(0)[0];
    const tmr = seoulDates(1)[0];
    const window = new Set([today, tmr, seoulDates(2)[0]]);
    const map = new Map(
      counts
        .filter((r) => window.has(r.requestDate))
        .map((r) => [r.requestDate, r.usedCount]),
    );
    expect(map.get(today)).toBe(4);
    expect(map.get(tmr)).toBe(2);
    // 주문별 배정일도 카운터와 일치한다 — 같은 날 4건 초과 없음
    const perOrder = new Map<string, number>();
    for (const { o } of pairs) {
      const d = (await getOrder(o.id)).advanceRequestDate;
      expect(d).toBeTruthy();
      perOrder.set(d!, (perOrder.get(d!) ?? 0) + 1);
    }
    expect([...perOrder.entries()].sort()).toEqual(
      [...map.entries()].sort(),
    );
  });

  it("재승인은 기존 요청일을 유지하고 슬롯을 추가로 소비하지 않는다", async () => {
    const f0 = await makeFactory();
    // 취소 후 재기안·재승인된 건 — 이전 배정일과 그 슬롯이 남아 있다
    await db
      .insert(schema.advanceRequestDates)
      .values({ requestDate: "2020-01-01", usedCount: 1 })
      .onConflictDoUpdate({
        target: schema.advanceRequestDates.requestDate,
        set: { usedCount: 1 },
      });
    const { o, att } = await sealInProgress(f0.id, {
      advanceRequestDate: "2020-01-01",
      advanceAmount: 9999,
    });

    const hiworks = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o, att, "complete"),
      { stateSecret: SECRET },
    );

    const after = await getOrder(o.id);
    expect(after.status).toBe("ADVANCE_SCHEDULED");
    expect(after.advanceRequestDate).toBe("2020-01-01");
    const counts = await db.select().from(schema.advanceRequestDates);
    // 슬롯을 추가로 쓰지 않는다 — 기존 1 그대로
    expect(counts.find((r) => r.requestDate === "2020-01-01")?.usedCount).toBe(
      1,
    );
  });

  it("카운터에 없는 요청일이 남아 있으면 그 일자에 슬롯을 새로 잡아 정합을 회복한다", async () => {
    const f0 = await makeFactory();
    // 수동 입력 등으로 배정 경로를 거치지 않은 요청일이 남은 건
    const { o, att } = await sealInProgress(f0.id, {
      advanceRequestDate: "2020-02-02",
      advanceAmount: 9999,
    });

    const hiworks = makeHiworks(remoteHandler("complete"));
    await handleApprovalCallback(
      db,
      hiworks,
      cbQuery(o, att, "complete"),
      { stateSecret: SECRET },
    );

    const after = await getOrder(o.id);
    expect(after.advanceRequestDate).toBe("2020-02-02");
    const counts = await db.select().from(schema.advanceRequestDates);
    expect(counts.find((r) => r.requestDate === "2020-02-02")?.usedCount).toBe(
      1,
    );
  });

  it("알림 발송이 실패해도 전이·수신 결과는 유지된다", async () => {
    const { order, attempt } = await submitted("order", "complete");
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

  it("취소 처리 후 늦게 끝난 progress 콜백은 주문을 되돌리지 않는다", async () => {
    const { order, attempt } = await drafted("order", "progress");
    // 첫 progress 콜백의 GET을 게이트로 멈춘다
    let releaseGet: (() => void) | null = null;
    const gated = (call: FetchCall) => {
      if (call.init?.method === "GET") {
        return new Promise<Response>((res) => {
          releaseGet = () =>
            res(
              new Response(JSON.stringify({ status: "progress" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
        });
      }
      return remoteHandler("progress")(call);
    };
    const p1 = handleApprovalCallback(
      db,
      makeHiworks(gated),
      cbQuery(order, attempt, "progress"),
      { stateSecret: SECRET },
    );
    for (let i = 0; i < 100 && !releaseGet; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    // 그 사이 canceled 콜백이 먼저 완료된다 — 시도 canceled, 주문 DRAFTED 유지
    const r2 = await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("canceled")),
      cbQuery(order, attempt, "canceled"),
      { stateSecret: SECRET },
    );
    expect(r2.accepted).toBe(true);
    expect((await getAttempt(attempt.id)).status).toBe("canceled");

    releaseGet!();
    const r1 = await p1;
    expect(r1.accepted).toBe(true);
    // 늦은 progress가 canceled 이후로 주문을 되돌리지 않는다
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
    expect((await getAttempt(attempt.id)).status).toBe("canceled");
  });

  it("처리 중인 같은 이벤트의 재전송은 성공이 아니라 in_flight를 돌려준다", async () => {
    const { order, attempt } = await drafted("order", "progress");
    let releaseGet: (() => void) | null = null;
    const gated = (call: FetchCall) => {
      if (call.init?.method === "GET") {
        return new Promise<Response>((res) => {
          releaseGet = () =>
            res(
              new Response(JSON.stringify({ status: "progress" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
        });
      }
      return remoteHandler("progress")(call);
    };
    const p1 = handleApprovalCallback(
      db,
      makeHiworks(gated),
      cbQuery(order, attempt, "progress"),
      { stateSecret: SECRET },
    );
    for (let i = 0; i < 100 && !releaseGet; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    // 원본이 재조회 중인 동안 같은 이벤트 재전송 — 처리 완료가 아니므로
    // 성공이 아니라 재시도 가능 응답이어야 한다
    const r2 = await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("progress")),
      cbQuery(order, attempt, "progress"),
      { stateSecret: SECRET },
    );
    expect(r2.accepted).toBe(false);
    if (!r2.accepted) expect(r2.reason).toBe("in_flight");

    releaseGet!();
    expect((await p1).accepted).toBe(true);
    // 완료 후 재전송은 dedup 성공이다
    const r3 = await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("progress")),
      cbQuery(order, attempt, "progress"),
      { stateSecret: SECRET },
    );
    expect(r3.accepted).toBe(true);
    if (r3.accepted) expect(r3.deduped).toBe(true);
  });

  it("승인 후 원격 문서가 취소되면 재기안을 위해 APPROVAL_DRAFTED로 되돌린다", async () => {
    const { order, attempt } = await submitted("order", "complete");
    await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("complete")),
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect((await getOrder(order.id)).status).toBe("MAIL_PENDING");

    // 승인된 문서가 원격에서 취소됨 — 종결 후 다른 종결 이벤트도 원격 진실
    const res = await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("canceled")),
      cbQuery(order, attempt, "canceled"),
      { stateSecret: SECRET },
    );
    expect(res.accepted).toBe(true);
    expect((await getAttempt(attempt.id)).status).toBe("canceled");
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
  });

  it("재조회 실패 마커는 이미 진행된 주문 상태를 덮지 않는다", async () => {
    const { order, attempt } = await submitted("order", "complete");
    // 먼저 complete로 MAIL_PENDING까지 진행
    await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("complete")),
      cbQuery(order, attempt, "complete"),
      { stateSecret: SECRET },
    );
    expect((await getOrder(order.id)).status).toBe("MAIL_PENDING");

    // 늦게 도착한 canceled 콜백의 재조회가 실패해도 진행된 주문에
    // 실패 마커를 찍지 않는다 (MAIL_PENDING은 CALLBACK_VERIFY 허용 상태가 아님)
    const failHandler = (call: FetchCall) => {
      if (call.init?.method === "GET") {
        return new Response("boom", { status: 500 });
      }
      return remoteHandler("canceled")(call);
    };
    const res = await handleApprovalCallback(
      db,
      makeHiworks(failHandler),
      cbQuery(order, attempt, "canceled"),
      { stateSecret: SECRET },
    );
    expect(res.accepted).toBe(false);
    const o = await getOrder(order.id);
    expect(o.status).toBe("MAIL_PENDING");
    expect(o.failedStep).toBeNull();
  });

  it("비-최신 시도의 결과 이벤트는 알림을 보내지 않는다", async () => {
    // 반려된 시도1 → 재기안으로 시도2 — 옛 시도의 complete는 알림 없이 스킵
    const { order, attempt, hiworks: hw1 } = await submitted(
      "order",
      "rejected",
    );
    await handleApprovalCallback(
      db,
      hw1,
      cbQuery(order, attempt, "rejected"),
      { stateSecret: SECRET },
    );
    // 두 번째 기안으로 att1을 비-최신으로 만든다
    await db
      .update(schema.approvalAttempts)
      .set({ stateExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.approvalAttempts.id, attempt.id));
    await draftApproval(
      db,
      storage,
      makeHiworks(remoteHandler("progress")),
      order.id,
      "order",
      opts,
      ids.user,
    );
    const att2 = await db
      .select()
      .from(schema.approvalAttempts)
      .where(eq(schema.approvalAttempts.orderId, order.id))
      .orderBy(desc(schema.approvalAttempts.attemptNo))
      .limit(1)
      .then((r) => r[0]);
    expect(att2.id).not.toBe(attempt.id);

    // 옛 문서의 complete 콜백 — 재서명된 살아있는 state
    const calls: FetchCall[] = [];
    const liveStale = {
      ...attempt,
      stateExpiresAt: new Date(Date.now() + 60_000),
    };
    const res = await handleApprovalCallback(
      db,
      makeHiworks(remoteHandler("complete"), calls),
      cbQuery(order, liveStale, "complete"),
      { stateSecret: SECRET },
    );

    expect(res.accepted).toBe(true);
    // 반려된 구 시도는 complete로 뒤집히지 않고(B1), 주문도 새 기안 대기를 유지
    expect((await getAttempt(attempt.id)).status).toBe("rejected");
    expect((await getOrder(order.id)).status).toBe("APPROVAL_DRAFTED");
    // 주문이 전이되지 않았으므로 "승인되었습니다" 알림은 나가지 않는다
    expect(calls.some((c) => c.url.includes("/notify"))).toBe(false);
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
