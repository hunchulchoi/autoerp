import { randomUUID } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { desc, eq } from "drizzle-orm";
import { createDb, schema } from "../db";
import { HiworksAdapter } from "../lib/hiworks";
import {
  sendFactoryMail,
  verifyDownloadLink,
} from "../lib/factory-mail";
import { createLocalFileStorage } from "../lib/order-pdf";
import { ingestPiMail } from "../lib/pi-receive";
import { hasDb } from "./env";

const VALID_PDF = Buffer.concat([
  Buffer.from("%PDF-1.4 pi"),
  Buffer.alloc(100, 0x20),
  Buffer.from("%%EOF"),
]);

const SECRET = "test-link-secret";

// POST 성공 후 기록 단계의 일시 실패를 재현하기 위한 감사 실패 카운터
const flags = vi.hoisted(() => ({ failAudits: 0 }));
vi.mock("../lib/audit", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/audit")>();
  return {
    ...orig,
    recordAudit: async (db: unknown, entry: never) => {
      if (flags.failAudits > 0) {
        flags.failAudits--;
        throw new Error("audit insert failed (sentinel)");
      }
      return orig.recordAudit(db as never, entry);
    },
  };
});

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
    piInbox: "pi@autoerp.test",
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
    // 본문이 PI 전용 수신 주소를 안내해야 회신이 자동 접수로 이어진다
    expect(body.content).toContain(opts.piInbox);
    expect(body.attachment).toBeUndefined();

    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    // 발송 성공은 PI 수신 대기까지 진행한다 — MAIL_SENT는 경유 상태
    expect(o.status).toBe("PI_WAITING");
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

  it("이미 발송된 건의 재호출은 재발송 없이 기존 발송을 돌려준다", async () => {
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
    expect(o.status).toBe("PI_WAITING");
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

  it("POST 성공 후 기록 트랜잭션이 실패해도 finalize 재시도가 성공 이력·전이·링크 만료를 확정한다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    const pdf = await attachPdf(order.id);
    flags.failAudits = 1; // mail.sent 감사 insert가 1회 실패 → finalize 롤백
    const calls: FetchCall[] = [];
    const res = await sendFactoryMail(
      db,
      makeHiworks(() => okMail(), calls),
      order.id,
      opts,
    );
    // POST가 나갔으므로 finalize 재시도가 성공을 확정해 반환한다
    expect(res.mailSendId).toBeTruthy();
    expect(calls).toHaveLength(1);
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("PI_WAITING");
    expect(o.failedStep).toBeNull();
    const sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends).toHaveLength(1);
    expect(sends[0].result).toBe("success");
    // 메일에 실린 링크의 만료 시각이 파일 행에도 확정돼야 서빙 검증이 가능하다
    const [f] = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.id, pdf.id));
    expect(f.linkExpiresAt).not.toBeNull();
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, order.id));
    expect(audits.map((a) => a.action)).toContain("mail.sent");
    // 확정된 건의 재호출은 재발송 없이 수렴한다
    const calls2: FetchCall[] = [];
    const res2 = await sendFactoryMail(
      db,
      makeHiworks(() => okMail(), calls2),
      order.id,
      opts,
    );
    expect(res2.deduped).toBe(true);
    expect(calls2).toHaveLength(0);
  });

  it("finalize가 계속 실패해 claim이 남으면, 리스 만료 후 다음 호출이 회수해 같은 멱등키로 재POST한다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await attachPdf(order.id);
    flags.failAudits = 3; // finalize 재시도 3회 모두 실패 → claim이 sending으로 남는다
    const calls: FetchCall[] = [];
    const res = await sendFactoryMail(
      db,
      makeHiworks(() => okMail(), calls),
      order.id,
      { ...opts, claimLeaseMs: 150 },
    );
    // POST는 성공했으므로 결과는 돌려준다 — claim은 sending으로 잔류
    expect(res.mailSendId).toBeTruthy();
    let sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends).toHaveLength(1);
    expect(sends[0].result).toBe("sending");
    // 리스 만료 후 재호출 — 같은 claim을 회수해 같은 멱등키로 재POST
    const res2 = await sendFactoryMail(
      db,
      makeHiworks((c) => {
        const body = JSON.parse(String(c.init?.body));
        // 회수한 클레임의 재POST도 같은 멱등키를 실어 보낸다
        expect(body.idempotency_key).toBe(
          JSON.parse(String(calls[0].init?.body)).idempotency_key,
        );
        return okMail();
      }, calls),
      order.id,
      { ...opts, claimLeaseMs: 150 },
    );
    expect(res2.mailSendId).toBe(res.mailSendId); // 같은 claim 행을 회수
    expect(calls).toHaveLength(2);
    sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends).toHaveLength(1); // 같은 행이 success로 확정된다
    expect(sends[0].result).toBe("success");
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("PI_WAITING");
  });

  it("발송 성공 후 전용 수신 주소로 온 공장 PI 회신이 자동 접수된다", async () => {
    const order = await makeOrder("MAIL_PENDING", {
      orderNo: `PO-FM-20260220-${Math.floor(Math.random() * 1e6)
        .toString()
        .padStart(6, "0")}`,
    });
    await attachPdf(order.id);
    await sendFactoryMail(db, makeHiworks(() => okMail()), order.id, opts);
    // 발송 직후 건은 PI_WAITING — 전용 주소의 인증된 공장 회신을 받는다
    const res = await ingestPiMail(
      db,
      storage,
      {
        to: opts.piInbox,
        from: "factory@test.local",
        fromVerified: true,
        subject: `Re: [발주서] ${order.orderNo} — PI 첨부`,
        attachments: [
          { fileName: `PI-${order.orderNo}.pdf`, body: VALID_PDF },
        ],
      },
      { piInbox: opts.piInbox },
    );
    expect(res.accepted).toBe(true);
    if (res.accepted) expect(res.transitioned).toBe(true);
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("PI_RECEIVED");
  });

  it("발송 POST 진행 중 도착한 PI는 커밋을 기다렸다가 접수된다", async () => {
    const order = await makeOrder("MAIL_PENDING", {
      orderNo: `PO-FM-20260220-${Math.floor(Math.random() * 1e6)
        .toString()
        .padStart(6, "0")}`,
    });
    await attachPdf(order.id);
    // POST를 게이트로 붙잡는다 — PI는 sending 클레임만 보인 상태로 도착
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let postStarted!: () => void;
    const started = new Promise<void>((r) => (postStarted = r));
    const send = sendFactoryMail(
      db,
      makeHiworks(async () => {
        postStarted();
        await gate;
        return okMail();
      }),
      order.id,
      opts,
    );
    await started; // claim 커밋 + POST 진입까지 대기
    const ing = ingestPiMail(
      db,
      storage,
      {
        to: opts.piInbox,
        from: "factory@test.local",
        fromVerified: true,
        subject: `Re: [발주서] ${order.orderNo} — PI 첨부`,
        attachments: [
          { fileName: `PI-${order.orderNo}.pdf`, body: VALID_PDF },
        ],
      },
      { piInbox: opts.piInbox },
    );
    await new Promise((r) => setTimeout(r, 400)); // PI가 대기 중임을 확인할 시간
    release();
    const res = await ing;
    await send;
    // finalize가 PI_WAITING을 커밋한 뒤 PI가 접수된다 — bad_status로 튀지 않는다
    expect(res.accepted).toBe(true);
    if (res.accepted) expect(res.transitioned).toBe(true);
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("PI_RECEIVED");
  });

  it("클레임을 회수당한 이전 소유자의 늦은 실패가 새 소유자의 성공을 덮지 않는다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    await attachPdf(order.id);
    // A의 POST를 붙잡아 리스(150ms)를 넘긴다 — B가 회수해 성공한 뒤에야
    // A의 POST가 실패로 끝나도록 게이트를 둔다
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const hw = makeHiworks(async () => {
      if (first) {
        first = false;
        await gate;
        return new Response(JSON.stringify({ error: "late" }), {
          status: 500,
        });
      }
      return okMail();
    });
    const a = sendFactoryMail(db, hw, order.id, {
      ...opts,
      claimLeaseMs: 150,
    }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 50)); // A claim 커밋 + POST 진입
    const b = await sendFactoryMail(db, hw, order.id, {
      ...opts,
      claimLeaseMs: 150,
    }); // 리스 만료 후 회수 → 재POST → 성공 확정
    expect(b.mailSendId).toBeTruthy();
    release(); // 이제 A의 POST가 500으로 끝난다
    await a;
    const sends = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(sends).toHaveLength(1);
    expect(sends[0].result).toBe("success"); // 늦은 실패가 덮지 않는다
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("PI_WAITING");
    expect(o.failedStep).toBeNull();
  });

  it("PI 수신으로 수렴된 클레임을 이전 소유자의 늦은 POST 실패가 되돌리지 않는다", async () => {
    const order = await makeOrder("MAIL_PENDING", {
      orderNo: `PO-FM-20260220-${Math.floor(Math.random() * 1e6)
        .toString()
        .padStart(6, "0")}`,
    });
    await attachPdf(order.id);
    // A의 POST를 붙잡아 리스(150ms)를 넘긴다 — 그 사이 PI가 도착해
    // stale 클레임을 success로 수렴한다
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const hw = makeHiworks(async () => {
      await gate;
      return new Response(JSON.stringify({ error: "late" }), {
        status: 500,
      });
    });
    const a = sendFactoryMail(db, hw, order.id, {
      ...opts,
      claimLeaseMs: 150,
    }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 300)); // claim 커밋 + 리스 만료
    const res = await ingestPiMail(
      db,
      storage,
      {
        to: opts.piInbox,
        from: "factory@test.local",
        fromVerified: true,
        subject: `Re: [발주서] ${order.orderNo} — PI 첨부`,
        attachments: [
          { fileName: `PI-${order.orderNo}.pdf`, body: VALID_PDF },
        ],
      },
      { piInbox: opts.piInbox, claimLeaseMs: 150 },
    );
    expect(res.accepted).toBe(true); // stale 클레임 수렴 → 접수
    release(); // 이제 A의 POST가 500으로 끝난다
    await a;
    const [send] = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(send.result).toBe("success"); // 수렴된 성공이 되돌아가지 않는다
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("PI_RECEIVED");
  });
});
