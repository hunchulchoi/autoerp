import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { createDb, schema } from "../db";
import { createLocalFileStorage } from "../lib/order-pdf";
import { runDemoPipeline } from "../lib/demo-run";
import { hasDb } from "./env";

const post = (ip = "127.0.0.1", body?: unknown) =>
  new Request("http://test/api/demo/run", {
    method: "POST",
    headers: {
      "x-forwarded-for": ip,
      "content-type": "application/json",
      cookie: "demo_role=cost_admin",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

/**
 * 데모 HTTP 서피스 — 클라이언트가 브라우저/curl로 직접 호출하는 라우트.
 * 라우트 핸들러를 직접 호출해 계약을 검증한다 (Next 서버 기동 없이).
 */
describe.skipIf(!hasDb)("데모 API 라우트 (실DB)", () => {
  const dir = mkdtempSync(join(tmpdir(), "demo-api-"));
  const storage = createLocalFileStorage(dir);
  const db = createDb(process.env.DATABASE_URL!);

  beforeAll(() => {
    process.env.DEMO_STORAGE_DIR = dir;
  });

  it("POST /api/demo/run — 기본은 결재 대기에서 멈추고 autoApprove면 CLOSED", async () => {
    const { POST } = await import("../app/api/demo/run/route");
    const manual = await POST(post("10.0.0.10"));
    const mBody = await manual.json();
    expect(mBody.ok).toBe(true);
    expect(mBody.result.status).toBe("APPROVAL_DRAFTED");
    expect(mBody.result.awaiting.docType).toBe("order");

    const res = await POST(post("10.0.0.1", { autoApprove: true }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.result.status).toBe("CLOSED");
    expect(body.result.orderNo).toMatch(/^PO-(DEMOF|DEMOC)-/);
    expect(body.result.steps.length).toBeGreaterThanOrEqual(12);
  });

  it("POST /api/demo/run이 시간당 한도를 넘으면 429를 돌려준다", async () => {
    process.env.DEMO_RUN_MAX_PER_HOUR = "1";
    const { POST } = await import("../app/api/demo/run/route");
    const ip = "10.0.0.2";
    expect((await POST(post(ip))).status).toBe(200);
    const res = await POST(post(ip));
    expect(res.status).toBe(429);
    delete process.env.DEMO_RUN_MAX_PER_HOUR;
  });

  it("GET /api/demo/orders가 최근 발주 목록을 돌려준다", async () => {
    const { GET } = await import("../app/api/demo/orders/route");
    const res = await GET(new Request("http://test/api/demo/orders"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.orders)).toBe(true);
    expect(body.orders.length).toBeGreaterThan(0);
    const withNo = body.orders.find(
      (o: { orderNo: string | null }) => o.orderNo,
    );
    expect(withNo.orderNo).toMatch(/^PO-(DEMOF|DEMOC)-/);
  });

  it("GET /api/demo/file이 저장된 파일을 스트리밍한다", async () => {
    const r = await runDemoPipeline(db, storage);
    const [file] = await db
      .select()
      .from(schema.orderFiles)
      .where(
        and(
          eq(schema.orderFiles.orderId, r.orderId),
          eq(schema.orderFiles.kind, "order_pdf"),
        ),
      );
    expect(file).toBeTruthy();

    const { GET } = await import("../app/api/demo/file/route");
    const req = new Request(
      `http://test/api/demo/file?key=${encodeURIComponent(file.s3Key)}`,
      { headers: { cookie: "demo_role=cost_admin" } },
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/pdf");
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.length).toBeGreaterThan(100);
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("GET /api/demo/file이 잘못된 키를 거부한다", async () => {
    const { GET } = await import("../app/api/demo/file/route");
    const admin = (u: string) =>
      new Request(u, { headers: { cookie: "demo_role=cost_admin" } });
    const bad1 = admin("http://test/api/demo/file");
    expect((await GET(bad1)).status).toBe(400);
    const bad2 = admin("http://test/api/demo/file?key=../etc/passwd");
    expect([400, 404]).toContain((await GET(bad2)).status);
    const bad3 = admin(
      "http://test/api/demo/file?key=orders/nonexistent/x.pdf",
    );
    expect((await GET(bad3)).status).toBe(404);
  });

  it("GET /api/demo/file이 비데모 발주의 파일은 거부한다", async () => {
    // DEMOF가 아닌 공장의 발주+파일 행 — 키가 있어도 내려주면 안 된다
    const [factory] = await db
      .insert(schema.factories)
      .values({
        code: `T-${randomUUID().slice(0, 6)}`,
        name: "비데모 공장",
        contactEmail: "x@test.local",
      })
      .returning();
    const [order] = await db
      .insert(schema.purchaseOrders)
      .values({
        factoryId: factory.id,
        orderDate: "2026-10-01",
        idempotencyKey: randomUUID(),
        status: "DRAFT",
      })
      .returning();
    const s3Key = `orders/${order.id}/non-demo.pdf`;
    await storage.put(s3Key, Buffer.from("%PDF-1.4 non-demo\n%%EOF\n"));
    await db.insert(schema.orderFiles).values({
      orderId: order.id,
      kind: "other",
      s3Key,
      fileName: "non-demo.pdf",
    });

    const { GET } = await import("../app/api/demo/file/route");
    const res = await GET(
      new Request(`http://test/api/demo/file?key=${encodeURIComponent(s3Key)}`, {
        headers: { cookie: "demo_role=cost_admin" },
      }),
    );
    expect(res.status).toBe(404);
  });
});
