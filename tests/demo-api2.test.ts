import { mkdtempSync } from "fs";
import { randomUUID } from "crypto";
import { tmpdir } from "os";
import { join } from "path";
import { desc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb, schema } from "../db";
import { createLocalFileStorage } from "../lib/order-pdf";
import { startDemoOrder } from "../lib/demo-sim";
import { POST as rolePOST } from "../app/api/demo/role/route";
import { GET as ordersGET } from "../app/api/demo/orders/route";
import { GET as orderGET } from "../app/api/demo/order/route";
import { GET as judgmentGET, POST as judgmentPOST } from "../app/api/demo/judgment/route";
import { GET as masterGET } from "../app/api/demo/master/route";
import { GET as reconcileGET } from "../app/api/demo/reconcile/route";
import { GET as pendingGET } from "../app/api/demo/pending/route";
import { GET as callsGET } from "../app/api/demo/calls/route";
import { GET as fileGET } from "../app/files/[id]/route";
import { hasDb } from "./env";

const req = (url: string, init?: RequestInit & { role?: string }) => {
  const headers = new Headers(init?.headers);
  if (init?.role) headers.set("cookie", `demo_role=${init.role}`);
  return new Request(`http://localhost${url}`, { ...init, headers });
};

describe.skipIf(!hasDb)("데모 API — 역할·조치·조회 라우트 (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  // /files/[id] route는 demoStorage()=env 경로를 쓴다 — 같은 루트로 맞춘다
  const storageDir = mkdtempSync(join(tmpdir(), "demo-api2-"));
  process.env.DEMO_STORAGE_DIR = storageDir;
  const storage = createLocalFileStorage(storageDir);

  it("POST /api/demo/role — 역할 쿠키 설정 + 감사 기록", async () => {
    const res = await rolePOST(
      req("/api/demo/role", {
        method: "POST",
        body: JSON.stringify({ role: "cost_admin" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("demo_role=cost_admin");
    const bad = await rolePOST(
      req("/api/demo/role", {
        method: "POST",
        body: JSON.stringify({ role: "root" }),
      }),
    );
    expect(bad.status).toBe(400);
  });

  it("역할별 원가 마스킹 — sales는 null, cost_admin은 값", async () => {
    await startDemoOrder(db, storage, { autoApprove: true });
    const sales = await ordersGET(req("/api/demo/orders", { role: "sales" }));
    const sBody = await sales.json();
    const masked = sBody.orders[0];
    expect(masked.totalAmount).toBeNull();
    expect(masked.advanceAmount).toBeNull();

    const admin = await ordersGET(
      req("/api/demo/orders", { role: "cost_admin" }),
    );
    const aBody = await admin.json();
    expect(typeof aBody.orders[0].totalAmount).toBe("number");
    // 쿠키 없으면 기본 마스킹
    const anon = await ordersGET(req("/api/demo/orders"));
    expect((await anon.json()).orders[0].totalAmount).toBeNull();
  });

  it("GET /api/demo/judgment — 그리드 행 + GET /api/demo/master — 기준정보", async () => {
    const j = await (await judgmentGET(req("/api/demo/judgment"))).json();
    expect(j.ok).toBe(true);
    expect(j.rows.length).toBeGreaterThanOrEqual(10);
    expect(j.rows[0].unitCost).toBeNull(); // 기본 sales 역할 마스킹
    const jm = await (
      await judgmentGET(req("/api/demo/judgment", { role: "cost_admin" }))
    ).json();
    expect(typeof jm.rows[0].unitCost).toBe("number");

    const m = await (await masterGET(req("/api/demo/master"))).json();
    expect(m.factories.length).toBe(2);
    expect(m.warehouses.length).toBe(3);
    expect(m.items.length).toBeGreaterThanOrEqual(12);
  });

  it("POST /api/demo/judgment — 검증만(confirm=false)과 발주 생성(confirm=true)", async () => {
    const grid = await (
      await judgmentGET(req("/api/demo/judgment", { role: "cost_admin" }))
    ).json();
    const target = grid.rows.find((r: { isTarget: boolean }) => r.isTarget);

    const prev = await judgmentPOST(
      req("/api/demo/judgment", {
        method: "POST",
        body: JSON.stringify({ itemId: target.itemId, adjustmentQty: 7 }),
      }),
    );
    const pv = await prev.json();
    expect(pv.errors[0]).toContain("발주단위");

    const ok = await judgmentPOST(
      req("/api/demo/judgment", {
        method: "POST",
        body: JSON.stringify({
          itemId: target.itemId,
          adjustmentQty: 50,
          confirm: true,
        }),
        role: "cost_admin",
      }),
    );
    const body = await ok.json();
    expect(body.ok).toBe(true);
    expect(body.result.orderNo).toMatch(/^PO-(DEMOF|DEMOC)-\d{8}-\d+$/);
    expect(body.result.status).toBe("APPROVAL_DRAFTED");
  });

  it("GET /api/demo/order?id= — 상세 번들 + 마스킹", async () => {
    const s = await startDemoOrder(db, storage, { autoApprove: true });
    const res = await orderGET(
      req(`/api/demo/order?id=${s.orderId}`, { role: "sales" }),
    );
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.detail.order.orderNo).toBeTruthy();
    expect(body.detail.order.totalAmount).toBeNull(); // 마스킹
    expect(body.detail.externalCalls.length).toBeGreaterThan(3);
    expect(body.detail.approvals.length).toBe(3);
    expect(body.detail.auditLogs.length).toBeGreaterThan(10);

    const nf = await orderGET(req("/api/demo/order?id=00000000-0000-0000-0000-000000000000"));
    expect(nf.status).toBe(404);
  });

  it("GET /api/demo/pending — 결재 대기 건에 awaiting 정보", async () => {
    const s = await startDemoOrder(db, storage, {});
    const body = await (await pendingGET(req("/api/demo/pending"))).json();
    const mine = body.pending.find(
      (p: { orderId: string }) => p.orderId === s.orderId,
    );
    expect(mine.awaiting.docType).toBe("order");
    expect(mine.awaiting.popupUrl).toBeTruthy();
  });

  it("GET /api/demo/reconcile — 역산·엑셀 대사 행과 차이 표시", async () => {
    const body = await (await reconcileGET(req("/api/demo/reconcile"))).json();
    expect(body.ok).toBe(true);
    expect(body.rows.length).toBeGreaterThanOrEqual(10);
    const flagged = body.rows.filter((r: { flagged: boolean }) => r.flagged);
    expect(flagged.length).toBeGreaterThanOrEqual(1); // DEMO-05 의도 차이
    expect(body.window.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("GET /api/demo/calls — 호출 이력에 시스템·경로·상태코드", async () => {
    const s = await startDemoOrder(db, storage, {});
    const body = await (
      await callsGET(req(`/api/demo/calls?orderId=${s.orderId}`))
    ).json();
    expect(body.calls.length).toBeGreaterThan(0);
    const c = body.calls[0];
    for (const k of ["provider", "operation", "result", "correlationId"]) {
      expect(c).toHaveProperty(k);
    }
  });

  it("POST /api/demo/action — 상신→승인 라우트 계약 + 미상신 409 + 일반 역할 403", async () => {
    const { POST } = await import("../app/api/demo/action/route");
    const s = await startDemoOrder(db, storage, {});
    const post = (body: unknown, role = "cost_admin") =>
      POST(
        req("/api/demo/action", {
          method: "POST",
          body: JSON.stringify(body),
          role,
        }),
      );

    // 미상신 문서 승인 — 409 상태 전이 거부
    const early = await post({
      orderId: s.orderId, action: "approve", docType: "order",
    });
    expect(early.status).toBe(409);
    expect((await early.json()).error).toContain("상신");

    // 상신 → 승인
    const sub = await post({
      orderId: s.orderId, action: "submit", docType: "order",
    });
    expect((await sub.json()).result.status).toBe("APPROVAL_IN_PROGRESS");
    const res = await post({
      orderId: s.orderId, action: "approve", docType: "order",
    });
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.result.status).toBe("SEAL_DRAFTED");

    const bad = await post({ orderId: s.orderId, action: "approve" });
    expect(bad.status).toBe(400); // docType 누락

    // 일반 역할은 조치 불가
    const denied = await post(
      { orderId: s.orderId, action: "approve", docType: "order" },
      "sales",
    );
    expect(denied.status).toBe(403);

    // 비UUID orderId — SQL이 아니라 400 (N9′)
    const badId = await post({
      orderId: "nope", action: "approve", docType: "order",
    });
    expect(badId.status).toBe(400);
    const badBody = await badId.json();
    expect(badBody.error).toContain("형식");
    expect(JSON.stringify(badBody)).not.toContain("Failed query");

    // 없는 UUID → 404
    const ghost = await post({
      orderId: "00000000-0000-4000-8000-000000000000",
      action: "approve", docType: "order",
    });
    expect(ghost.status).toBe(404);

    // 시도가 아직 없는 docType → 404 "문서가 아직 없습니다" (N9′)
    // (pi_seal은 이미 기안됐으므로 409가 정상 — advance는 아직 없음)
    const noAttempt = await post({
      orderId: s.orderId, action: "approve", docType: "advance",
    });
    expect(noAttempt.status).toBe(404);
    expect((await noAttempt.json()).error).toContain("결재 문서가 아직 없습니다");
  });

  it("POST /api/demo/action — CANCELED 건 재실행은 409, 반려 문서 재반려는 사유 맞는 문구 (N6′·N16)", async () => {
    const { POST } = await import("../app/api/demo/action/route");
    const s = await startDemoOrder(db, storage, {});
    const post = (body: unknown) =>
      POST(
        req("/api/demo/action", {
          method: "POST",
          body: JSON.stringify(body),
          role: "cost_admin",
        }),
      );
    // 상신 → 반려 → 같은 문서에 재반려는 "이미 반려" 문구
    await post({ orderId: s.orderId, action: "submit", docType: "order" });
    const rej = await post({
      orderId: s.orderId, action: "reject", docType: "order",
      reason: "테스트 반려 사유",
    });
    expect((await rej.json()).result.status).toBe("APPROVAL_REJECTED");
    const reRej = await post({
      orderId: s.orderId, action: "reject", docType: "order",
    });
    expect(reRej.status).toBe(409);
    expect((await reRej.json()).error).toContain("이미 반려된 문서");
    // CANCELED 건 재실행 — 409. 전체 리셋은 병렬 테스트의 진행 건을
    // 취소하므로 이 건만 취소한다
    const { eq: eqOp } = await import("drizzle-orm");
    await db
      .update(schema.purchaseOrders)
      .set({ status: "CANCELED" })
      .where(eqOp(schema.purchaseOrders.id, s.orderId));
    const resume = await post({ orderId: s.orderId, action: "resume" });
    expect(resume.status).toBe(409);
    expect((await resume.json()).error).toContain("취소된 발주");
  });

  it("POST /api/demo/action — 반려 건 approve는 409 + 상태 유지 (B1)", async () => {
    const { POST } = await import("../app/api/demo/action/route");
    const s = await startDemoOrder(db, storage, {});
    const post = (action: string) =>
      POST(
        req("/api/demo/action", {
          method: "POST",
          body: JSON.stringify({ orderId: s.orderId, action, docType: "order" }),
          role: "cost_admin",
        }),
      );
    await post("submit");
    await post("reject");
    const flip = await post("approve");
    expect(flip.status).toBe(409);
    const d = await orderGET(req(`/api/demo/order?id=${s.orderId}`, { role: "cost_admin" }));
    const dd = await d.json();
    expect(dd.detail.order.status).toBe("APPROVAL_REJECTED");
  });

  it("데모가 아닌 발주는 조치·상세·파일이 전부 거부된다", async () => {
    // 비데모 공장의 발주를 직접 생성
    const [f] = await db
      .insert(schema.factories)
      .values({ code: `REAL${Date.now() % 10000}`, name: "비데모", contactEmail: "x@x" })
      .returning();
    const [o] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: f.id,
        orderDate: "2026-09-28",
        idempotencyKey: `non-demo-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        status: "APPROVAL_DRAFTED",
      })
      .returning();

    const { POST } = await import("../app/api/demo/action/route");
    const res = await POST(
      req("/api/demo/action", {
        method: "POST",
        body: JSON.stringify({
          orderId: o.id,
          action: "submit",
          docType: "order",
        }),
        role: "cost_admin",
      }),
    );
    const body = await res.json();
    expect(body.ok).toBe(false);

    const d = await orderGET(req(`/api/demo/order?id=${o.id}`));
    expect(d.status).toBe(404);
  });

  it("GET /files/[id] — 서명 검증: bad_sig 403 / 정상 서명 200 + PDF", async () => {
    const s = await startDemoOrder(db, storage, { autoApprove: true });
    const d = await (
      await orderGET(req(`/api/demo/order?id=${s.orderId}`, { role: "cost_admin" }))
    ).json();
    const mail = d.detail.mails[0];
    expect(mail.downloadLink).toContain("/files/");

    // 메일 링크에서 fileId·e·s 추출 — 실제 링크가 서빙된다
    const link = new URL(mail.downloadLink);
    const fileId = link.pathname.split("/files/")[1];
    const params = { id: fileId };

    const bad = await fileGET(
      req(`${link.pathname}?e=1&s=badsig`),
      { params: Promise.resolve(params) },
    );
    expect(bad.status).toBe(403);

    const good = await fileGET(
      req(`${link.pathname}${link.search}`, { role: "cost_admin" }),
      { params: Promise.resolve(params) },
    );
    expect(good.status).toBe(200);
    expect(good.headers.get("content-type")).toBe("application/pdf");
    const buf = Buffer.from(await good.arrayBuffer());
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");

    // 공장 수신자는 쿠키·역할 없이 유효 서명만으로 받는다 (N2 회귀 —
    // B4 게이트가 메일 링크까지 차단했던 부작용 수정)
    const factory = await fileGET(req(`${link.pathname}${link.search}`), {
      params: Promise.resolve(params),
    });
    expect(factory.status).toBe(200);
  });

  it("GET /api/demo/file — 비원가 역할 403 / cost_admin 200 PDF (B4)", async () => {
    const { GET } = await import("../app/api/demo/file/route");
    const s = await startDemoOrder(db, storage, { autoApprove: true });
    const d = await (
      await orderGET(req(`/api/demo/order?id=${s.orderId}`, { role: "cost_admin" }))
    ).json();
    const pdf = d.detail.files.find((f: { kind: string }) => f.kind === "order_pdf");
    const url = `/api/demo/file?key=${encodeURIComponent(pdf.s3Key)}`;

    const denied = await GET(req(url)); // 쿠키 없음 → sales
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("원가 열람 권한");
    const denied2 = await GET(req(url, { role: "sales" }));
    expect(denied2.status).toBe(403);

    const ok = await GET(req(url, { role: "cost_admin" }));
    expect(ok.status).toBe(200);
    const buf = Buffer.from(await ok.arrayBuffer());
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("POST /api/demo/judgment — 비대상·수량0 확정은 거부 (B2)", async () => {
    const j = await (
      await judgmentGET(req("/api/demo/judgment", { role: "cost_admin" }))
    ).json();
    const nonTarget = j.rows.find(
      (r: { isTarget: boolean; finalQty: number; effectiveAdj: number }) =>
        !r.isTarget && r.finalQty === 0 && r.effectiveAdj === 0,
    );
    if (!nonTarget) return; // 전부 대상이면 스킵 (데이터 조건부)
    const res = await judgmentPOST(
      req("/api/demo/judgment", {
        method: "POST",
        body: JSON.stringify({
          itemId: nonTarget.itemId,
          adjustmentQty: 0,
          confirm: true,
        }),
        role: "cost_admin",
      }),
    );
    expect(res.status).toBe(400);
    const b = await res.json();
    expect(b.ok).toBe(false);
    expect(b.errors.join()).toContain("확정할 수 없습니다");
  });
});

describe("데모 API — 프로모션·리셋 라우트 (실DB)", () => {
  it("POST /api/demo/promotion — 응답·중복응답 409·비권한 403·비데모 404", async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const { POST } = await import("../app/api/demo/promotion/route");
    const post = (b: unknown, role = "cost_admin") =>
      POST(
        req("/api/demo/promotion", {
          method: "POST",
          body: JSON.stringify(b),
          role,
        }),
      );

    // 테스트 전용 프로모션 요청 — 시드 건의 상태와 무관하게 동작한다
    const { requestPromotion } = await import("../lib/order-judgment");
    const { ensureDemoSeed } = await import("../lib/demo-seed");
    await ensureDemoSeed(db);
    const [item] = await db
      .select()
      .from(schema.items)
      .where(eq(schema.items.sku, "DEMO-02"));
    const [user] = await db.select().from(schema.users).limit(1);
    const promo = await requestPromotion(db, {
      itemId: item.id,
      requestedBy: user.id,
      qty: 50,
      message: "테스트 협의",
    });
    const pid = promo.id;

    // 권한 없음 → 403
    expect((await post({ id: pid, action: "accept" }, "sales")).status).toBe(403);
    // 존재하지 않는 id → 404
    expect(
      (await post({ id: randomUUID(), action: "accept" })).status,
    ).toBe(404);
    // 정상 수락 → 200, 재응답 → 409
    const ok = await post({ id: pid, action: "accept", note: "승인합니다" });
    expect(ok.status).toBe(200);
    const ob = await ok.json();
    expect(ob.promotion.status).toBe("accepted");
    expect((await post({ id: pid, action: "reject" })).status).toBe(409);
  });

  it("POST /api/demo/reset — sales 403, 운영자 200 + 미종결 건 정리", async () => {
    const { POST } = await import("../app/api/demo/reset/route");
    expect(
      (await POST(req("/api/demo/reset", { method: "POST", role: "sales" })))
        .status,
    ).toBe(403);
    const res = await POST(
      req("/api/demo/reset", { method: "POST", role: "cost_admin" }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.result.canceled).toBe("number");
  });

  it("POST /api/demo/run — 알 수 없는 scenario는 400, 발주 생성 없음 (N20)", async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const { POST } = await import("../app/api/demo/run/route");
    const before = await db
      .select({ id: schema.purchaseOrders.id })
      .from(schema.purchaseOrders);
    const res = await POST(
      req("/api/demo/run", {
        method: "POST",
        body: JSON.stringify({ scenario: "bogus" }),
        role: "cost_admin",
      }),
    );
    expect(res.status).toBe(400);
    const b = await res.json();
    expect(b.error).toContain("알 수 없는 시나리오");
    const after = await db
      .select({ id: schema.purchaseOrders.id })
      .from(schema.purchaseOrders);
    expect(after.length).toBe(before.length); // 발주가 생기지 않았다
    // 공개 경로에서 autoApprove는 어떤 값이든 400
    const autoApprove = await POST(
      req("/api/demo/run", {
        method: "POST",
        body: JSON.stringify({ autoApprove: true }),
        role: "cost_admin",
      }),
    );
    expect(autoApprove.status).toBe(400);
  });

  it("POST /api/demo/action — 반려 건 resume은 409 '재기안하세요' (N24)", async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const storage = createLocalFileStorage(
      mkdtempSync(join(tmpdir(), "autoerp-test-")),
    );
    const { POST } = await import("../app/api/demo/action/route");
    const s = await startDemoOrder(db, storage, {});
    const post = (body: unknown) =>
      POST(
        req("/api/demo/action", {
          method: "POST",
          body: JSON.stringify(body),
          role: "cost_admin",
        }),
      );
    await post({ orderId: s.orderId, action: "submit", docType: "order" });
    await post({
      orderId: s.orderId, action: "reject", docType: "order", reason: "x",
    });
    const res = await post({ orderId: s.orderId, action: "resume" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("재기안");
  });
});

describe("데모 API — 메일 실패 문구 정제 (N19′, 실DB)", () => {
  it("mail_fail 시나리오 — 저장값은 원시, 화면 표시는 한국어", async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const storage = createLocalFileStorage(
      mkdtempSync(join(tmpdir(), "autoerp-mail-")),
    );
    process.env.DEMO_STORAGE_DIR = (storage as { root?: string }).root ?? process.env.DEMO_STORAGE_DIR;
    const { POST } = await import("../app/api/demo/action/route");
    const s = await startDemoOrder(db, storage, {
      scenario: "mail_fail",
      autoApprove: true,
    });
    expect(s.status).toBe("MAIL_PENDING");

    // 저장된 lastError·감사 detail은 원시(운영자 근거용), 표시는 정제
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, s.orderId));
    expect(o.lastError).toContain("mail gateway");
    const { sanitizeError, sanitizeDetail } = await import(
      "../lib/error-text"
    );
    const shown = sanitizeError(o.lastError!);
    expect(shown).toBe("메일 게이트웨이 오류(HTTP 500) — 재실행으로 다시 발송하세요");
    expect(shown).not.toContain("mail gateway");
    expect(shown).not.toContain("<경로>");

    // mail.failed 감사 detail 정제
    const [a] = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, s.orderId))
      .orderBy(desc(schema.auditLogs.createdAt));
    const dd = sanitizeDetail(a.detail);
    expect(JSON.stringify(dd)).not.toContain("mail gateway");
    expect(JSON.stringify(dd)).not.toContain("<경로>");

    // 재실행으로 복구 — MAIL_PENDING은 재실행 가능 상태
    const resume = await POST(
      req("/api/demo/action", {
        method: "POST",
        body: JSON.stringify({ orderId: s.orderId, action: "resume" }),
        role: "cost_admin",
      }),
    );
    expect(resume.status).toBe(200);
  }, 60000);

  it("POST /api/demo/judgment — 음수 가산분은 confirm과 같은 문구로 거절 (N26)", async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const { ensureDemoSeed } = await import("../lib/demo-seed");
    await ensureDemoSeed(db);
    const [item] = await db
      .select()
      .from(schema.items)
      .where(eq(schema.items.sku, "DEMO-01"));
    const { POST } = await import("../app/api/demo/judgment/route");
    const res = await POST(
      req("/api/demo/judgment", {
        method: "POST",
        body: JSON.stringify({ itemId: item.id, adjustmentQty: -100 }),
        role: "order_manager",
      }),
    );
    const b = await res.json();
    expect(b.errors?.[0]).toBe("가산분은 0 이상으로 입력하세요");
  });
});
