import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { createDb, schema } from "../db";
import { createLocalFileStorage } from "../lib/order-pdf";
import { ensureDemoSeed } from "../lib/demo-seed";
import {
  decideApproval,
  redraftDemoOrder,
  resumeDemoOrder,
  startDemoOrder,
  type DemoScenario,
} from "../lib/demo-sim";
import {
  confirmJudgedItem,
  judgmentGrid,
  orderDetail,
  pendingWork,
} from "../lib/demo-query";
import { hasDb } from "./env";

describe.skipIf(!hasDb)("데모 시드 (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);

  it("공장 2·창고 2·품목 10+·판매 임포트를 심고 멱등이다", async () => {
    const a = await ensureDemoSeed(db);
    expect(a.factories).toBe(2);
    const b = await ensureDemoSeed(db);
    expect(b.created).toBe(false); // 두 번째는 변경 없음

    const items = await db.select().from(schema.items);
    const demo = items.filter((i) => i.sku.startsWith("DEMO-"));
    expect(demo.length).toBeGreaterThanOrEqual(10);
    const factories = new Set(demo.map((i) => i.factoryId));
    expect(factories.size).toBe(2);
  });
});

describe.skipIf(!hasDb)("데모 엔진 — 재개 가능 파이프라인 (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  const storage = createLocalFileStorage(
    mkdtempSync(join(tmpdir(), "demo-sim-")),
  );

  it("기본 실행은 첫 결재 단계에서 멈춘다 (자동 승인 없음)", async () => {
    const r = await startDemoOrder(db, storage, {});
    expect(r.status).toBe("APPROVAL_DRAFTED");
    expect(r.awaiting).toBeTruthy();
    expect(r.awaiting!.docType).toBe("order");
    expect(r.awaiting!.popupUrl).toBeTruthy();
    expect(r.steps.some((s) => s.label.includes("품의 기안"))).toBe(true);
  });

  it("승인 → 메일·PI·날인 기안까지 진행 후 멈추고, 전표번호는 건별로 다르다", async () => {
    const a = await startDemoOrder(db, storage, {});
    const b = await startDemoOrder(db, storage, {});
    const da = await orderDetail(db, a.orderId);
    const dbb = await orderDetail(db, b.orderId);
    expect(da.order.slipNo).not.toBe(dbb.order.slipNo);

    const r = await decideApproval(db, storage, a.orderId, "order", "approve");
    expect(r.status).toBe("SEAL_DRAFTED");
    expect(r.awaiting!.docType).toBe("pi_seal");
    const stepsText = r.steps.map((s) => s.label).join("|");
    expect(stepsText).toContain("공장 메일");
    expect(stepsText).toContain("PI 자동 접수");
  });

  it("반려 → REJECTED에서 멈추고 이후 단계로 진행하지 않는다", async () => {
    const s = await startDemoOrder(db, storage, {});
    const r = await decideApproval(db, storage, s.orderId, "order", "reject", {
      reason: "수량 재검토 필요",
    });
    expect(r.status).toBe("APPROVAL_REJECTED");
    const after = await resumeDemoOrder(db, storage, s.orderId);
    expect(after.status).toBe("APPROVAL_REJECTED"); // 진행 없음
  });

  it("반려 건은 재기안할 수 있다", async () => {
    const s = await startDemoOrder(db, storage, {});
    await decideApproval(db, storage, s.orderId, "order", "reject", {});
    const r = await redraftDemoOrder(db, storage, s.orderId);
    expect(r.status).toBe("APPROVAL_DRAFTED");
    // 재기안 후 다시 승인하면 파이프라인이 이어진다
    const ok = await decideApproval(db, storage, s.orderId, "order", "approve");
    expect(ok.status).toBe("SEAL_DRAFTED");
  });

  it("전체 승인 시나리오는 CLOSED까지 간다", async () => {
    const s = await startDemoOrder(db, storage, {});
    await decideApproval(db, storage, s.orderId, "order", "approve");
    const r2 = await decideApproval(db, storage, s.orderId, "pi_seal", "approve");
    expect(r2.awaiting!.docType).toBe("advance");
    const r3 = await decideApproval(
      db,
      storage,
      s.orderId,
      "advance",
      "approve",
    );
    expect(r3.status).toBe("CLOSED");
  });

  it("autoApprove=true면 한 번에 CLOSED까지 간다", async () => {
    const s = await startDemoOrder(db, storage, { autoApprove: true });
    expect(s.status).toBe("CLOSED");
  });
});

describe.skipIf(!hasDb)("데모 엔진 — 오류 주입 시나리오 (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  const storage = createLocalFileStorage(
    mkdtempSync(join(tmpdir(), "demo-sim-err-")),
  );

  const run = (scenario: DemoScenario) =>
    startDemoOrder(db, storage, { scenario });

  it("erp_before_confirm: 확인 전 ERP 등록이 차단되고 로그에 남는다", async () => {
    const r = await run("erp_before_confirm");
    const step = r.steps.find((s) => s.label.includes("차단"));
    expect(step).toBeTruthy();
    expect(step!.detail).toContain("확인");
    // 차단 후 정상 경로로 진행해 첫 결재에서 멈춤
    expect(r.status).toBe("APPROVAL_DRAFTED");
    const d = await orderDetail(db, r.orderId);
    expect(d.order.slipNo).toBeTruthy();
  });

  it("verify_mismatch: 재조회 불일치 → ERP_VERIFICATION_FAILED, 재실행 시 회복", async () => {
    const r = await run("verify_mismatch");
    expect(r.status).toBe("ERP_VERIFICATION_FAILED");
    const d = await orderDetail(db, r.orderId);
    expect(d.verification?.verified).toBe(false);
    expect(d.verification?.mismatches.length).toBeGreaterThan(0);
    // 재실행 — 플래그는 일회성이라 이번엔 통과
    const again = await resumeDemoOrder(db, storage, r.orderId);
    expect(again.status).toBe("APPROVAL_DRAFTED");
  });

  it("mail_fail: 메일 발송 실패 → MAIL_SEND failedStep, 재실행 시 복구", async () => {
    const s = await startDemoOrder(db, storage, { scenario: "mail_fail" });
    const r = await decideApproval(db, storage, s.orderId, "order", "approve");
    expect(r.status).toBe("MAIL_PENDING");
    const d = await orderDetail(db, s.orderId);
    expect(d.order.failedStep).toBe("MAIL_SEND");
    // 재실행 — 실패 주입은 일회성
    const again = await resumeDemoOrder(db, storage, s.orderId);
    expect(again.status).toBe("SEAL_DRAFTED");
  });

  it("hmac_fail: 위변조 콜백 거부, 이후 정상 승인은 수렴", async () => {
    const s = await startDemoOrder(db, storage, {});
    const bad = await decideApproval(
      db,
      storage,
      s.orderId,
      "order",
      "approve",
      { tamper: true },
    );
    expect(bad.rejected).toBe(true);
    expect(bad.rejectionReason).toBeTruthy();
    const d = await orderDetail(db, s.orderId);
    expect(["APPROVAL_DRAFTED", "APPROVAL_IN_PROGRESS"]).toContain(
      d.order.status,
    );
    const ok = await decideApproval(db, storage, s.orderId, "order", "approve");
    expect(ok.status).toBe("SEAL_DRAFTED");
  });
});

describe.skipIf(!hasDb)("데모 조회 모델 (실DB)", () => {
  const db = createDb(process.env.DATABASE_URL!);
  const storage = createLocalFileStorage(
    mkdtempSync(join(tmpdir(), "demo-q-")),
  );

  it("judgmentGrid — 품목별 판정값·대상 여부·기준/최종 수량", async () => {
    await ensureDemoSeed(db);
    const rows = await judgmentGrid(db);
    expect(rows.length).toBeGreaterThanOrEqual(10);
    const r = rows[0];
    for (const k of [
      "sku",
      "factoryCode",
      "availableQty",
      "openOrderQty",
      "monthlyAvgSales",
      "coefficient",
      "balance",
      "isTarget",
      "baseQty",
      "finalQty",
    ] as const) {
      expect(r).toHaveProperty(k);
    }
    // balance = 가용+기발주−월평균×가산지수 실계산
    expect(r.balance).toBeCloseTo(
      r.availableQty + r.openOrderQty - r.monthlyAvgSales * r.coefficient,
      4,
    );
    // 대상·비대상이 섞여 있어야 그리드가 검증 가능
    expect(rows.some((x) => x.isTarget)).toBe(true);
    expect(rows.some((x) => !x.isTarget)).toBe(true);
  });

  it("confirmJudgedItem — 가산분 검증 후 발주 생성·채번·첫 결재까지 진행", async () => {
    await ensureDemoSeed(db);
    const grid = await judgmentGrid(db);
    const target = grid.find((r) => r.isTarget)!;
    const bad = await confirmJudgedItem(db, storage, {
      itemId: target.itemId,
      adjustmentQty: 7, // 발주단위 50 배수 아님
    });
    expect(bad.errors.length).toBeGreaterThan(0);
    expect(bad.errors[0]).toContain("발주단위 50의 배수");

    const ok = await confirmJudgedItem(db, storage, {
      itemId: target.itemId,
      adjustmentQty: 50,
    });
    expect(ok.orderNo).toMatch(/^PO-(DEMOF|DEMOC)-\d{8}-\d+$/);
    expect(ok.status).toBe("APPROVAL_DRAFTED");
  });

  it("orderDetail — 타임라인·호출 이력·결재·메일·파일을 한 번에 반환", async () => {
    const s = await startDemoOrder(db, storage, { autoApprove: true });
    const d = await orderDetail(db, s.orderId);
    expect(d.order.orderNo).toBeTruthy();
    expect(d.auditLogs.length).toBeGreaterThan(10);
    expect(d.externalCalls.length).toBeGreaterThan(3);
    expect(d.approvals.length).toBe(3); // 품의·날인·선금
    expect(d.mails.length).toBe(1);
    expect(d.mails[0].downloadLink).toContain("/files/");
    expect(d.files.length).toBeGreaterThanOrEqual(2);
  });

  it("pendingWork — 결재 대기·실패 건만 골라낸다", async () => {
    const s = await startDemoOrder(db, storage, {});
    const pending = await pendingWork(db);
    const mine = pending.find((p) => p.orderId === s.orderId);
    expect(mine).toBeTruthy();
    expect(mine!.awaiting!.docType).toBe("order");
  });
});
