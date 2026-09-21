import { describe, expect, it } from "vitest";
import {
  assertFailedStep,
  assertTransition,
  canTransition,
  InvalidTransitionError,
  ORDER_STATUSES,
  STEP_ALLOWED_STATUSES,
} from "@/lib/order-state";

describe("OrderStatus 상태 전이", () => {
  it("데모 핵심 해피패스를 순서대로 통과한다", () => {
    const path = [
      ["DRAFT", "PENDING_CONFIRM"],
      ["PENDING_CONFIRM", "CONFIRMED"],
      ["CONFIRMED", "ERP_REGISTERING"],
      ["ERP_REGISTERING", "ERP_VERIFIED"],
      ["ERP_VERIFIED", "PDF_READY"],
      ["PDF_READY", "APPROVAL_DRAFTED"],
      ["APPROVAL_DRAFTED", "APPROVAL_IN_PROGRESS"],
      ["APPROVAL_IN_PROGRESS", "MAIL_PENDING"],
      ["MAIL_PENDING", "MAIL_SENT"],
      ["MAIL_SENT", "PI_WAITING"],
    ] as const;
    for (const [from, to] of path) {
      expect(canTransition(from, to), `${from} → ${to}`).toBe(true);
    }
  });

  it("확인 전 ERP 등록 등 단계 건너뛰기는 불가하다", () => {
    // 공고: 담당자 확인 뒤에만 전표 등록
    expect(canTransition("DRAFT", "CONFIRMED")).toBe(false);
    expect(canTransition("PENDING_CONFIRM", "ERP_REGISTERING")).toBe(false);
    expect(canTransition("CONFIRMED", "MAIL_PENDING")).toBe(false);
    expect(() => assertTransition("DRAFT", "ERP_VERIFIED")).toThrow(
      InvalidTransitionError,
    );
  });

  it("ERP 성공 응답만으로는 완료 처리하지 않고 재조회 검증을 거친다", () => {
    expect(canTransition("ERP_REGISTERING", "PDF_READY")).toBe(false);
    expect(canTransition("ERP_REGISTERING", "ERP_VERIFIED")).toBe(true);
  });

  it("재조회 불일치는 검증 실패 상태로 멈추고 재검증만 허용한다", () => {
    expect(canTransition("ERP_REGISTERING", "ERP_VERIFICATION_FAILED")).toBe(
      true,
    );
    expect(
      canTransition("ERP_VERIFICATION_FAILED", "ERP_REGISTERING"),
    ).toBe(true);
    // 전표는 이미 생성됐으므로 결재/메일 단계로 건너뛸 수 없다
    expect(canTransition("ERP_VERIFICATION_FAILED", "PDF_READY")).toBe(false);
    expect(canTransition("ERP_VERIFICATION_FAILED", "DRAFT")).toBe(false);
  });

  it("결재 반려는 전표를 되돌리지 않고 반려 대기로 표시한다", () => {
    expect(canTransition("APPROVAL_IN_PROGRESS", "APPROVAL_REJECTED")).toBe(
      true,
    );
    // 반려 건을 DRAFT로 되돌려 ERP 전표를 다시 만들 수 없다
    expect(canTransition("APPROVAL_REJECTED", "DRAFT")).toBe(false);
    expect(canTransition("APPROVAL_REJECTED", "ERP_REGISTERING")).toBe(false);
  });

  it("결재 문서 취소·삭제 시 재기안을 위해 기안 생성 상태로 돌아간다", () => {
    expect(canTransition("APPROVAL_IN_PROGRESS", "APPROVAL_DRAFTED")).toBe(true);
  });

  it("PI·날인·선금 후속 단계 전이를 지원한다", () => {
    const path = [
      ["PI_WAITING", "PI_RECEIVED"],
      ["PI_RECEIVED", "SEAL_DRAFTED"],
      ["SEAL_DRAFTED", "SEAL_IN_PROGRESS"],
      ["SEAL_IN_PROGRESS", "ADVANCE_SCHEDULED"],
      ["SEAL_IN_PROGRESS", "SEAL_REJECTED"],
      ["ADVANCE_SCHEDULED", "ADVANCE_DRAFTED"],
      ["ADVANCE_DRAFTED", "ADVANCE_IN_PROGRESS"],
      ["ADVANCE_IN_PROGRESS", "CLOSED"],
      ["ADVANCE_IN_PROGRESS", "ADVANCE_REJECTED"],
    ] as const;
    for (const [from, to] of path) {
      expect(canTransition(from, to), `${from} → ${to}`).toBe(true);
    }
  });

  it("모든 상태는 TRANSITIONS 테이블에 정의돼 있다", () => {
    for (const s of ORDER_STATUSES) {
      expect(typeof canTransition(s, s)).toBe("boolean");
    }
  });
});

describe("실패 단계 보존(failedStep)", () => {
  it("실패 단계는 그 단계가 속한 상태에서만 기록된다", () => {
    expect(STEP_ALLOWED_STATUSES.ERP_REGISTER).toContain("ERP_REGISTERING");
    expect(STEP_ALLOWED_STATUSES.ERP_VERIFY).toContain("ERP_REGISTERING");
    expect(STEP_ALLOWED_STATUSES.PDF_GENERATE).toContain("ERP_VERIFIED");
    expect(STEP_ALLOWED_STATUSES.MAIL_SEND).toContain("MAIL_PENDING");
  });

  it("어울리지 않는 상태에 실패 단계를 기록하면 예외다", () => {
    expect(() => assertFailedStep("MAIL_SEND", "DRAFT")).toThrow();
    expect(() => assertFailedStep("ERP_REGISTER", "MAIL_PENDING")).toThrow();
    expect(() => assertFailedStep("ERP_REGISTER", "ERP_REGISTERING")).not.toThrow();
  });
});
