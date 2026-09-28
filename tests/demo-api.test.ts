import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { createDb, schema } from "../db";
import { createLocalFileStorage } from "../lib/order-pdf";
import { runDemoPipeline } from "../lib/demo-run";
import { hasDb } from "./env";

/**
 * 데모 HTTP 서피스 — 클라이언트가 브라우저/curl로 직접 호출하는 라우트.
 * 라우트 핸들러를 직접 호출해 계약을 검증한다 (Next 서버 기동 없이).
 */
describe.skipIf(!hasDb)("데모 API 라우트 (실DB)", () => {
  const dir = mkdtempSync(join(tmpdir(), "demo-api-"));

  beforeAll(() => {
    process.env.DEMO_STORAGE_DIR = dir;
  });

  it("POST /api/demo/run이 파이프라인을 실행하고 요약을 돌려준다", async () => {
    const { POST } = await import("../app/api/demo/run/route");
    const res = await POST();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.result.status).toBe("CLOSED");
    expect(body.result.orderNo).toMatch(/^PO-DEMOF-/);
    expect(body.result.steps.length).toBeGreaterThanOrEqual(12);
  });

  it("GET /api/demo/orders가 최근 발주 목록을 돌려준다", async () => {
    const { GET } = await import("../app/api/demo/orders/route");
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.orders)).toBe(true);
    expect(body.orders.length).toBeGreaterThan(0);
    expect(body.orders[0].orderNo).toMatch(/^PO-DEMOF-/);
  });

  it("GET /api/demo/file이 저장된 파일을 스트리밍한다", async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const storage = createLocalFileStorage(dir);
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
    const bad1 = new Request("http://test/api/demo/file");
    expect((await GET(bad1)).status).toBe(400);
    const bad2 = new Request("http://test/api/demo/file?key=../etc/passwd");
    expect([400, 404]).toContain((await GET(bad2)).status);
    const bad3 = new Request(
      "http://test/api/demo/file?key=orders/nonexistent/x.pdf",
    );
    expect((await GET(bad3)).status).toBe(404);
  });
});
