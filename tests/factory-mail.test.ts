import { randomUUID } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { desc, eq } from "drizzle-orm";
import { createDb, schema } from "../db";
import { HiworksAdapter } from "../lib/hiworks";
import {
  sendFactoryMail,
  verifyDownloadLink,
} from "../lib/factory-mail";
import { createLocalFileStorage } from "../lib/order-pdf";
import { hasDb } from "./env";

const SECRET = "test-link-secret";

describe.skipIf(!hasDb)("sendFactoryMail (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  const dir = mkdtempSync(join(tmpdir(), "fmail-"));
  const storage = createLocalFileStorage(dir);
  const ids: { factory?: string; manager?: string } = {};

  type FetchCall = { url: string; init?: RequestInit };
  function makeHiworks(
    handler: (call: FetchCall) => Response | Promise<Response>,
    calls: FetchCall[] = [],
  ) {
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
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

  const okMail = () =>
    new Response(
      JSON.stringify({ sent: ["factory@test.local"], invalid: [] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const opts = {
    linkSecret: SECRET,
    publicBaseUrl: "https://app.test",
    actorId: undefined as string | undefined,
  };

  const fcode = `FM${Date.now() % 100000}`;
  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: fcode,
        name: "메일테스트공장",
        contactEmail: "factory@test.local",
        advanceRatio: 0.3,
        advanceDays: 7,
      })
      .returning();
    ids.factory = f.id;
    const [u] = await db
      .insert(schema.users)
      .values({
        email: `fm${Date.now() % 100000}@test.local`,
        name: "fm",
        role: "order_manager",
      })
      .returning();
    ids.manager = u.id;
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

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
        orderNo: `PO-FM-${randomUUID().slice(0, 8)}`,
        currency: "KRW",
        totalAmount: 50_000,
        ...extra,
      })
      .returning();
    return o;
  }

  async function attachPdf(orderId: string) {
    const s3Key = `orders/${orderId}/order.pdf`;
    await storage.put(s3Key, Buffer.from("%PDF-fake"));
    const [f] = await db
      .insert(schema.orderFiles)
      .values({ orderId, kind: "order_pdf", s3Key, fileName: "order.pdf" })
      .returning();
    return f;
  }

  it("MAIL_PENDING 건에 만료 링크를 본문에 넣어 공장 메일을 보낸다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    const pdf = await attachPdf(order.id);
    const calls: FetchCall[] = [];
    const res = await sendFactoryMail(
      db,
      makeHiworks(() => okMail(), calls),
      order.id,
      { ...opts, actorId: ids.manager },
    );
    expect(res.deduped).not.toBe(true);
    expect(res.to).toBe("factory@test.local");
    expect(res.subject).toContain(order.orderNo);
    // 본문에 링크 — 첨부 필드는 Mock이 거부하므로 링크로 전달
    expect(res.downloadLink).toContain(`/files/${pdf.id}?`);
    expect(res.downloadLink.startsWith("https://app.test/")).toBe(true);
    expect(res.linkExpiresAt.getTime()).toBeGreaterThan(Date.now());
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.to).toBe("factory@test.local");
    expect(body.content).toContain(res.downloadLink);
    expect(body.attachment).toBeUndefined();

    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("MAIL_SENT");
    const sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends).toHaveLength(1);
    expect(sends[0].result).toBe("success");
    expect(sends[0].downloadLink).toBe(res.downloadLink);
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, order.id));
    expect(audits.map((a) => a.action)).toContain("mail.sent");
  });

  it("발급된 링크는 verifyDownloadLink로 검증되고 다른 파일·변조·만료는 거부된다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    const pdf = await attachPdf(order.id);
    const res = await sendFactoryMail(
      db,
      makeHiworks(() => okMail()),
      order.id,
      opts,
    );
    const u = new URL(res.downloadLink);
    const e = u.searchParams.get("e")!;
    const s = u.searchParams.get("s")!;
    expect(verifyDownloadLink(SECRET, pdf.id, e, s).ok).toBe(true);
    // 다른 파일 id로는 검증 불가
    expect(verifyDownloadLink(SECRET, randomUUID(), e, s).ok).toBe(false);
    // 서명 변조 — 첫 글자를 확정적으로 다른 값으로 바꾼다
    const tampered = (s[0] === "a" ? "b" : "a") + s.slice(1);
    expect(verifyDownloadLink(SECRET, pdf.id, e, tampered).ok).toBe(false);
    // 만료 시각 변조
    expect(
      verifyDownloadLink(SECRET, pdf.id, String(Number(e) + 1000), s).ok,
    ).toBe(false);
    // 만료된 링크
    const past = String(Date.now() - 1000);
    const { signDownloadLink } = await import("../lib/factory-mail");
    const expired = new URL(signDownloadLink(SECRET, "https://app.test", pdf.id, past));
    expect(
      verifyDownloadLink(
        SECRET,
        pdf.id,
        expired.searchParams.get("e")!,
        expired.searchParams.get("s")!,
      ).ok,
    ).toBe(false);
  });

  it("MAIL_SENT 건의 재호출은 재발송 없이 기존 발송을 돌려준다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await attachPdf(order.id);
    const calls: FetchCall[] = [];
    const hw = makeHiworks(() => okMail(), calls);
    await sendFactoryMail(db, hw, order.id, opts);
    const res = await sendFactoryMail(db, hw, order.id, opts);
    expect(res.deduped).toBe(true);
    expect(calls).toHaveLength(1); // POST 한 번만
    const sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends).toHaveLength(1);
  });

  it("MAIL_PENDING이 아닌 건은 보낼 수 없다", async () => {
    const order = await makeOrder("APPROVAL_IN_PROGRESS");
    await attachPdf(order.id);
    await expect(
      sendFactoryMail(db, makeHiworks(() => okMail()), order.id, opts),
    ).rejects.toThrow(/MAIL_PENDING/);
    const sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends).toHaveLength(0);
  });

  it("발주서 PDF가 없는 건은 보낼 수 없다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await expect(
      sendFactoryMail(db, makeHiworks(() => okMail()), order.id, opts),
    ).rejects.toThrow(/발주서|PDF/i);
  });

  it("메일 API 실패는 MAIL_SEND 실패 단계를 남기고 이력·감사를 기록한다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await attachPdf(order.id);
    await expect(
      sendFactoryMail(
        db,
        makeHiworks(
          () => new Response(JSON.stringify({ error: "smtp down" }), { status: 500 }),
        ),
        order.id,
        opts,
      ),
    ).rejects.toThrow();
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("MAIL_PENDING");
    expect(o.failedStep).toBe("MAIL_SEND");
    expect(o.lastError).toBeTruthy();
    const sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends).toHaveLength(1);
    expect(sends[0].result).toBe("failed");
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, order.id));
    expect(audits.map((a) => a.action)).toContain("mail.failed");
  });

  it("수신자 거부 응답도 실패로 처리한다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await attachPdf(order.id);
    await expect(
      sendFactoryMail(
        db,
        makeHiworks(
          () =>
            new Response(
              JSON.stringify({ sent: [], invalid: ["factory@test.local"] }),
              { status: 200 },
            ),
        ),
        order.id,
        opts,
      ),
    ).rejects.toThrow(/수신자|invalid|rejected/i);
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.failedStep).toBe("MAIL_SEND");
  });

  it("수신자 목록이 없는 응답(계약 위반)은 성공으로 기록하지 않는다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await attachPdf(order.id);
    await expect(
      sendFactoryMail(
        db,
        // 200이지만 sent/invalid 목록이 없다 — 발송 여부를 판정할 수 없다
        makeHiworks(() => new Response(JSON.stringify({}), { status: 200 })),
        order.id,
        opts,
      ),
    ).rejects.toThrow();
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("MAIL_PENDING");
    expect(o.failedStep).toBe("MAIL_SEND");
    const sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends[0]?.result).toBe("failed");
  });

  it("성공 목록에 수신자가 없는 응답도 실패다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await attachPdf(order.id);
    await expect(
      sendFactoryMail(
        db,
        makeHiworks(
          // 목록은 있지만 to가 없다 — 발송 안 된 것으로 본다
          () =>
            new Response(
              JSON.stringify({ sent: ["someone-else@test.local"], invalid: [] }),
              { status: 200 },
            ),
        ),
        order.id,
        opts,
      ),
    ).rejects.toThrow();
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.failedStep).toBe("MAIL_SEND");
  });

  it("실패 후 재시도하면 새 링크로 발송되고 실패 마커가 지워진다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await attachPdf(order.id);
    await expect(
      sendFactoryMail(
        db,
        makeHiworks(() => new Response("err", { status: 500 })),
        order.id,
        opts,
      ),
    ).rejects.toThrow();
    const res = await sendFactoryMail(
      db,
      makeHiworks(() => okMail()),
      order.id,
      opts,
    );
    expect(res.deduped).not.toBe(true);
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("MAIL_SENT");
    expect(o.failedStep).toBeNull();
    const sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id))
      .orderBy(desc(schema.mailSends.createdAt));
    expect(sends).toHaveLength(2);
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, order.id));
    expect(audits.map((a) => a.action)).toContain("step.retried");
  });

  it("동시 발송 요청은 한 번만 나간다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await attachPdf(order.id);
    const calls: FetchCall[] = [];
    const hw = makeHiworks(async (c) => {
      await new Promise((r) => setTimeout(r, 120));
      return okMail();
    }, calls);
    const [a, b] = await Promise.all([
      sendFactoryMail(db, hw, order.id, opts),
      sendFactoryMail(db, hw, order.id, opts),
    ]);
    expect(calls).toHaveLength(1);
    expect(a.deduped === true || b.deduped === true).toBe(true);
    const sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends).toHaveLength(1);
  });
});
