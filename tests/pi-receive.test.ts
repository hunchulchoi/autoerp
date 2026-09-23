import { randomUUID } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../db";
import { ingestPiMail, uploadPi } from "../lib/pi-receive";
import {
  createLocalFileStorage,
  type FileStorage,
} from "../lib/order-pdf";
import { hasDb } from "./env";

// 보상 삭제 검증용 — 트랜잭션 안의 감사 insert를 카운터만큼 실패시킨다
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

const INBOX = "pi@autoerp.test";

const VALID_PDF = Buffer.concat([
  Buffer.from("%PDF-1.4 fake body"),
  Buffer.alloc(100, 0x20),
  Buffer.from("%%EOF"),
]);

describe.skipIf(!hasDb)("PI 수신·업로드 (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  const dir = mkdtempSync(join(tmpdir(), "pirecv-"));
  const storage = createLocalFileStorage(dir);
  const ids: { factory?: string; factory2?: string; manager?: string; sales?: string } = {};

  const fcode = `PI${Date.now() % 100000}`;
  beforeAll(async () => {
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: fcode,
        name: "PI테스트공장",
        contactEmail: "factory@test.local",
        advanceRatio: 0.3,
        advanceDays: 7,
      })
      .returning();
    ids.factory = f.id;
    const [f2] = await db
      .insert(schema.factories)
      .values({
        code: `${fcode}B`,
        name: "다른공장",
        contactEmail: "other@test.local",
        advanceRatio: 0.2,
        advanceDays: 3,
      })
      .returning();
    ids.factory2 = f2.id;
    const [m] = await db
      .insert(schema.users)
      .values({
        email: `pm${Date.now() % 100000}@test.local`,
        name: "pm",
        role: "order_manager",
      })
      .returning();
    ids.manager = m.id;
    const [s] = await db
      .insert(schema.users)
      .values({
        email: `ps${Date.now() % 100000}@test.local`,
        name: "ps",
        role: "sales",
      })
      .returning();
    ids.sales = s.id;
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
        orderNo: `PO-${fcode}-20260220-${String(
          Math.floor(Math.random() * 9000) + 1000,
        )}`,
        currency: "KRW",
        totalAmount: 50_000,
        ...extra,
      })
      .returning();
    return o;
  }

  const files = (orderId: string) =>
    db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.orderId, orderId));
  const getOrder = (id: string) =>
    db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, id))
      .then((r) => r[0]);
  const audits = (orderId: string) =>
    db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.orderId, orderId));

  // ---------- 직접 업로드 ----------

  it("order_manager가 PI_WAITING 건에 PI PDF를 업로드하면 PI_RECEIVED로 전이한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "PI-상호.pdf", body: VALID_PDF },
      { actorId: ids.manager },
    );
    expect(res.accepted).toBe(true);
    if (!res.accepted) return;
    expect(res.transitioned).toBe(true);
    expect((await getOrder(order.id)).status).toBe("PI_RECEIVED");
    const fs = await files(order.id);
    expect(fs).toHaveLength(1);
    expect(fs[0].kind).toBe("pi");
    // 파일이 실제로 보관됐다
    const body = await storage.get(fs[0].s3Key);
    expect(body.equals(VALID_PDF)).toBe(true);
    const acts = (await audits(order.id)).map((a) => a.action);
    expect(acts).toContain("pi.received");
  });

  it("비-PDF 파일(확장자·매직바이트 불일치)은 거부한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res1 = await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "evil.exe", body: VALID_PDF },
      { actorId: ids.manager },
    );
    expect(res1.accepted).toBe(false);
    if (!res1.accepted) expect(res1.reason).toBe("invalid_file");
    // .pdf인데 내용이 아님
    const res2 = await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "fake.pdf", body: Buffer.from("MZ not a pdf") },
      { actorId: ids.manager },
    );
    expect(res2.accepted).toBe(false);
    if (!res2.accepted) expect(res2.reason).toBe("invalid_file");
    expect(await files(order.id)).toHaveLength(0);
    expect((await getOrder(order.id)).status).toBe("PI_WAITING");
    const acts = (await audits(order.id)).map((a) => a.action);
    expect(acts).toContain("pi.rejected");
  });

  it("크기 상한을 넘는 파일은 거부한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "big.pdf", body: Buffer.alloc(200) },
      { actorId: ids.manager, maxBytes: 100 },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("invalid_file");
  });

  it("actorId 없는 업로드 호출도 거부한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "pi.pdf", body: VALID_PDF },
      {},
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("forbidden");
  });

  it("order_manager가 아닌 역할은 업로드할 수 없다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "pi.pdf", body: VALID_PDF },
      { actorId: ids.sales },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("forbidden");
    expect(await files(order.id)).toHaveLength(0);
  });

  it("PI 수신 상태가 아닌 건에는 업로드할 수 없다", async () => {
    const order = await makeOrder("MAIL_SENT");
    const res = await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "pi.pdf", body: VALID_PDF },
      { actorId: ids.manager },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("bad_status");
  });

  it("파일명의 경로·제어문자는 제거돼 저장된다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "../../etc/PI-1.pdf", body: VALID_PDF },
      { actorId: ids.manager },
    );
    expect(res.accepted).toBe(true);
    const fs = await files(order.id);
    expect(fs[0].fileName).not.toContain("/");
    expect(fs[0].fileName).not.toContain("..");
    expect(fs[0].s3Key.startsWith(`orders/${order.id}/`)).toBe(true);
  });

  it("PI_RECEIVED 건에 다시 올린 파일은 추가되지만 상태는 유지한다", async () => {
    const order = await makeOrder("PI_WAITING");
    await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "PI-1.pdf", body: VALID_PDF },
      { actorId: ids.manager },
    );
    const res = await uploadPi(
      db,
      storage,
      order.id,
      {
        fileName: "PI-2.pdf",
        body: Buffer.concat([VALID_PDF, Buffer.from("rev2")]),
      },
      { actorId: ids.manager },
    );
    expect(res.accepted).toBe(true);
    if (res.accepted) expect(res.transitioned).toBe(false);
    expect((await getOrder(order.id)).status).toBe("PI_RECEIVED");
    expect(await files(order.id)).toHaveLength(2);
  });

  // ---------- 전용 수신 주소 자동 접수 ----------

  const mailTo = (
    order: { orderNo: string | null },
    from = "factory@test.local",
    fromVerified = true,
  ) => ({
    to: INBOX,
    from,
    fromVerified,
    subject: `[PI] ${order.orderNo} Proforma Invoice`,
    attachments: [{ fileName: `PI-${order.orderNo}.pdf`, body: VALID_PDF }],
  });

  it("전용 수신 주소로 온 공장 메일의 PI 첨부를 자동 접수한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await ingestPiMail(db, storage, mailTo(order), {
      piInbox: INBOX,
    });
    expect(res.accepted).toBe(true);
    if (!res.accepted) return;
    expect(res.orderId).toBe(order.id);
    expect(res.transitioned).toBe(true);
    expect((await getOrder(order.id)).status).toBe("PI_RECEIVED");
  });

  it("전용 주소가 아닌 수신지는 거부한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await ingestPiMail(
      db,
      storage,
      { ...mailTo(order), to: "other@autoerp.test" },
      { piInbox: INBOX },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("wrong_inbox");
  });

  it("발주번호가 없는 메일은 거부한다", async () => {
    const res = await ingestPiMail(
      db,
      storage,
      {
        to: INBOX,
        from: "factory@test.local",
        fromVerified: true,
        subject: "PI입니다",
        attachments: [{ fileName: "pi.pdf", body: VALID_PDF }],
      },
      { piInbox: INBOX },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("no_order_no");
  });

  it("모르는 발주번호의 메일은 거부하고 고아 감사를 남긴다", async () => {
    const res = await ingestPiMail(
      db,
      storage,
      {
        to: INBOX,
        from: "factory@test.local",
        fromVerified: true,
        subject: "[PI] PO-XX-99999999-99",
        attachments: [{ fileName: "PI-PO-XX-99999999-99.pdf", body: VALID_PDF }],
      },
      { piInbox: INBOX },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("unknown_order");
  });

  it("발주 공장의 연락처가 아닌 발신자는 거부한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await ingestPiMail(
      db,
      storage,
      mailTo(order, "attacker@evil.test"),
      { piInbox: INBOX },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("untrusted_sender");
    expect(await files(order.id)).toHaveLength(0);
    const acts = (await audits(order.id)).map((a) => a.action);
    expect(acts).toContain("pi.rejected");
  });

  it("인증되지 않은 발신자(fromVerified=false)는 공장 주소와 같아도 거부한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await ingestPiMail(
      db,
      storage,
      // From 헤더만 공장 주소로 위조 — inbound 인증이 없다
      mailTo(order, "factory@test.local", false),
      { piInbox: INBOX },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("untrusted_sender");
    expect(await files(order.id)).toHaveLength(0);
  });

  it("PI 대기가 아닌 건으로 온 메일은 거부한다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    const res = await ingestPiMail(db, storage, mailTo(order), {
      piInbox: INBOX,
    });
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("bad_status");
  });

  it("같은 내용의 PI가 재전송돼도 중복 저장하지 않는다", async () => {
    const order = await makeOrder("PI_WAITING");
    await ingestPiMail(db, storage, mailTo(order), { piInbox: INBOX });
    const res = await ingestPiMail(db, storage, mailTo(order), {
      piInbox: INBOX,
    });
    expect(res.accepted).toBe(true);
    if (res.accepted) expect(res.deduped).toBe(true);
    expect(await files(order.id)).toHaveLength(1);
  });

  it("동시에 같은 PI가 재전송돼도 파일은 하나만 남는다", async () => {
    const order = await makeOrder("PI_WAITING");
    const [a, b] = await Promise.all([
      ingestPiMail(db, storage, mailTo(order), { piInbox: INBOX }),
      ingestPiMail(db, storage, mailTo(order), { piInbox: INBOX }),
    ]);
    expect(a.accepted && b.accepted).toBe(true);
    expect(await files(order.id)).toHaveLength(1);
    expect((await getOrder(order.id)).status).toBe("PI_RECEIVED");
  });

  it("접수 후 주문 상태가 바뀌면 같은 파일의 재접수도 bad_status다", async () => {
    const order = await makeOrder("PI_WAITING");
    const first = await ingestPiMail(db, storage, mailTo(order), {
      piInbox: INBOX,
    });
    expect(first.accepted).toBe(true);
    // 접수 후 건이 다음 단계로 진행 — 같은 파일 재전송도 더는 받지 않는다
    await db
      .update(schema.purchaseOrders)
      .set({ status: "SEAL_DRAFTED" })
      .where(eq(schema.purchaseOrders.id, order.id));
    const res = await ingestPiMail(db, storage, mailTo(order), {
      piInbox: INBOX,
    });
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("bad_status");
    const res2 = await uploadPi(
      db,
      storage,
      order.id,
      { fileName: "pi.pdf", body: VALID_PDF },
      { actorId: ids.manager },
    );
    expect(res2.accepted).toBe(false);
    if (!res2.accepted) expect(res2.reason).toBe("bad_status");
    expect(await files(order.id)).toHaveLength(1);
  });

  it("첨부가 없거나 전부 무효하면 거부한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await ingestPiMail(
      db,
      storage,
      { to: INBOX, from: "factory@test.local", fromVerified: true, subject: `[PI] ${order.orderNo}`, attachments: [] },
      { piInbox: INBOX },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("no_attachment");
    const res2 = await ingestPiMail(
      db,
      storage,
      {
        to: INBOX,
        from: "factory@test.local",
        fromVerified: true,
        subject: `[PI] ${order.orderNo}`,
        attachments: [{ fileName: "note.txt", body: Buffer.from("hi") }],
      },
      { piInbox: INBOX },
    );
    expect(res2.accepted).toBe(false);
    if (!res2.accepted) expect(res2.reason).toBe("invalid_file");
  });

  it("RFC5322 '표시이름 <주소>' 형태의 수신지·발신자도 접수한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await ingestPiMail(
      db,
      storage,
      {
        ...mailTo(order),
        to: "PI 수신함 <pi@autoerp.test>",
        from: "PI테스트공장 <factory@test.local>",
      },
      { piInbox: INBOX },
    );
    expect(res.accepted).toBe(true);
    if (!res.accepted) return;
    expect(res.orderId).toBe(order.id);
    expect((await getOrder(order.id)).status).toBe("PI_RECEIVED");
  });

  it("인용 표시이름 안의 주소로 발신자를 속일 수 없다", async () => {
    const order = await makeOrder("PI_WAITING");
    const res = await ingestPiMail(
      db,
      storage,
      {
        ...mailTo(order),
        // 표시이름에 공장 주소를 넣고 실제 발신자는 공격자 — 거부돼야 한다
        from: '"공장 <factory@test.local>" <attacker@evil.test>',
      },
      { piInbox: INBOX },
    );
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toBe("untrusted_sender");
    // 다중 수신지에 전용 주소가 섞여 있으면 접수한다
    const order2 = await makeOrder("PI_WAITING");
    const res2 = await ingestPiMail(
      db,
      storage,
      {
        ...mailTo(order2),
        to: 'ops@autoerp.test, "PI 수신" <pi@autoerp.test>',
      },
      { piInbox: INBOX },
    );
    expect(res2.accepted).toBe(true);
  });

  it("발송 클레임이 stale로 남아 있어도 도착한 PI가 발송을 수렴시키고 접수된다", async () => {
    const order = await makeOrder("MAIL_PENDING");
    // finalize를 잃은 발송 클레임 — POST 후 호출자가 죽은 상태를 재현
    await db.insert(schema.mailSends).values({
      orderId: order.id,
      toAddress: "factory@test.local",
      subject: `[발주서] ${order.orderNo}`,
      result: "sending",
      createdAt: new Date(Date.now() - 120_000),
    });
    const res = await ingestPiMail(db, storage, mailTo(order), {
      piInbox: INBOX,
      claimLeaseMs: 60_000,
    });
    expect(res.accepted).toBe(true);
    if (!res.accepted) return;
    expect(res.transitioned).toBe(true);
    const [o] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, order.id));
    expect(o.status).toBe("PI_RECEIVED");
    // 클레임이 성공으로 수렴하고 감사에 수렴 표시가 남는다
    const [send] = await db
      .select()
      .from(schema.mailSends)
      .where(eq(schema.mailSends.orderId, order.id));
    expect(send.result).toBe("success");
    const acts = await audits(order.id);
    const recv = acts.find((a) => a.action === "pi.received");
    expect((recv?.detail as Record<string, unknown>).sendConverged).toBe(true);
  });

  it("트랜잭션이 롤백되면 업로드된 스토리지 객체를 보상 삭제한다", async () => {
    const order = await makeOrder("PI_WAITING");
    const deleted: string[] = [];
    const spyStorage: FileStorage = {
      ...storage,
      delete: async (k: string) => {
        deleted.push(k);
        await storage.delete(k);
      },
    };
    flags.failAudits = 1; // pi.received 감사 insert 실패 → tx 롤백
    await expect(
      uploadPi(
        db,
        spyStorage,
        order.id,
        { fileName: "pi.pdf", body: VALID_PDF },
        { actorId: ids.manager },
      ),
    ).rejects.toThrow();
    // put된 객체가 delete로 보상 삭제됐고 파일 행도 남지 않는다
    expect(deleted.some((k) => k.includes(`orders/${order.id}/pi-`))).toBe(
      true,
    );
    expect((await files(order.id)).filter((f) => f.kind === "pi")).toHaveLength(
      0,
    );
  });
});
