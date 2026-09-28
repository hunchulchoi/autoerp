import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../db";
import { createLocalFileStorage } from "../lib/order-pdf";
import { listDemoOrders, runDemoPipeline } from "../lib/demo-run";
import { hasDb } from "./env";

/**
 * 데모 파이프라인 — 웹 데모 페이지와 scripts/demo.ts가 공유하는 실행체.
 * 외부 시스템(Ecount·Hiworks)은 어댑터 내부 Mock으로 수렴시키되,
 * 상태 전이·감사 로그·파일 보관은 실 DB 경로를 그대로 탄다.
 */
describe.skipIf(!hasDb)("runDemoPipeline (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  const storage = createLocalFileStorage(
    mkdtempSync(join(tmpdir(), "demo-run-")),
  );

  it("한 건이 CLOSED까지 전 단계를 통과하고 단계 로그를 반환한다", async () => {
    const r = await runDemoPipeline(db, storage);

    expect(r.status).toBe("CLOSED");
    expect(r.orderNo).toMatch(/^PO-(DEMOF|DEMOC)-\d{8}-\d+$/);
    expect(r.slipNo).toBeTruthy();
    expect(r.orderId).toBeTruthy();
    expect(r.steps.length).toBeGreaterThanOrEqual(12);
    expect(r.steps.every((s) => s.label && s.detail)).toBe(true);

    const labels = r.steps.map((s) => s.label).join("|");
    expect(labels).toContain("담당자 확인");
    expect(labels).toContain("ERP 전표 등록");
    expect(labels).toContain("전표 재조회");
    expect(labels).toContain("발주서 PDF");
    expect(labels).toContain("품의 기안");
    expect(labels).toContain("공장 메일");
    expect(labels).toContain("PI 자동 접수");
    expect(labels).toContain("선금 지급 요청");

    expect(r.files).toContain("order_pdf");
    expect(r.files).toContain("pi");
    expect(r.auditActions.length).toBeGreaterThan(0);
  });

  it("재실행하면 새 발주 건이 쌓인다 (멱등 아닌 시연용)", async () => {
    const a = await runDemoPipeline(db, storage);
    const b = await runDemoPipeline(db, storage);
    expect(a.orderId).not.toBe(b.orderId);
    expect(a.orderNo).not.toBe(b.orderNo);
  }, 90_000); // 풀 파이프라인 2회 — 전체 승인 콜백 경유로 시간 소요

  it("listDemoOrders가 최근 건을 요약해 돌려준다", async () => {
    const r = await runDemoPipeline(db, storage);
    const rows = await listDemoOrders(db, 5);
    const mine = rows.find((o) => o.id === r.orderId);
    expect(mine).toBeTruthy();
    expect(mine!.orderNo).toBe(r.orderNo);
    expect(mine!.status).toBe("CLOSED");
    expect(mine!.slipNo).toBe(r.slipNo);
    expect(mine!.fileKinds).toContain("order_pdf");
    expect(mine!.auditCount).toBeGreaterThan(0);
  });

  it("listDemoOrders는 최신순·limit을 지킨다", async () => {
    const rows = await listDemoOrders(db, 3);
    expect(rows.length).toBeLessThanOrEqual(3);
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1].createdAt >= rows[i].createdAt).toBe(true);
    }
  });
});
