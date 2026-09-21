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
    // 수습 협의 후 건 종결(CANCELED)만 가능 — 데드락 방지
    expect(canTransition("APPROVAL_REJECTED", "CANCELED")).toBe(true);
  });

  it("취소는 ERP 등록 전과 반려 수습 후에만 가능하다", () => {
    expect(canTransition("DRAFT", "CANCELED")).toBe(true);
    expect(canTransition("PENDING_CONFIRM", "CANCELED")).toBe(true);
    expect(canTransition("SEAL_REJECTED", "CANCELED")).toBe(true);
    expect(canTransition("ADVANCE_REJECTED", "CANCELED")).toBe(true);
    // 전표가 살아있는 진행 중 상태는 취소 불가
    expect(canTransition("CONFIRMED", "CANCELED")).toBe(false);
    expect(canTransition("ERP_VERIFIED", "CANCELED")).toBe(false);
    expect(canTransition("MAIL_PENDING", "CANCELED")).toBe(false);
    // 종결 상태는 종결이다
    expect(canTransition("CANCELED", "DRAFT")).toBe(false);
    expect(canTransition("CLOSED", "DRAFT")).toBe(false);
  });

  it("종결·반려 상태에서 임의 전이가 불가하다", () => {
    for (const s of ORDER_STATUSES) {
      for (const terminal of ["CLOSED", "CANCELED"] as const) {
        expect(canTransition(terminal, s), `${terminal} → ${s}`).toBe(false);
      }
    }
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

  it("기안 생성 단계는 초기 상태와 재기안 대기 상태 모두에서 실패를 기록한다", () => {
    // 결재 문서 취소·삭제 후 APPROVAL_DRAFTED로 복귀해 재기안하므로
    // 재기안 호출 실패도 '중단 단계 보존'이 되어야 한다
    expect(STEP_ALLOWED_STATUSES.APPROVAL_DRAFT).toEqual(
      expect.arrayContaining(["PDF_READY", "APPROVAL_DRAFTED"]),
    );
    expect(STEP_ALLOWED_STATUSES.SEAL_DRAFT).toEqual(
      expect.arrayContaining(["PI_RECEIVED", "SEAL_DRAFTED"]),
    );
    expect(STEP_ALLOWED_STATUSES.ADVANCE_DRAFT).toEqual(
      expect.arrayContaining(["ADVANCE_SCHEDULED", "ADVANCE_DRAFTED"]),
    );
  });

  it("콜백 검증 실패는 상신 대기·진행 중 상태 모두에서 기록된다", () => {
    // 상신(progress) 콜백은 APPROVAL_DRAFTED에서 도착하고,
    // 승인·반려 콜백은 APPROVAL_IN_PROGRESS에서 도착한다. 날인·선금도 동일
    expect(STEP_ALLOWED_STATUSES.CALLBACK_VERIFY).toEqual(
      expect.arrayContaining([
        "APPROVAL_DRAFTED",
        "APPROVAL_IN_PROGRESS",
        "SEAL_DRAFTED",
        "SEAL_IN_PROGRESS",
        "ADVANCE_DRAFTED",
        "ADVANCE_IN_PROGRESS",
      ]),
    );
  });

  it("전표가 이미 있으면 ERP_REGISTER 재실행을 막는다 (재검증은 재조회만)", () => {
    // 재검증 진입: ERP_VERIFICATION_FAILED → ERP_REGISTERING, slipNo 존재
    expect(() =>
      assertFailedStep("ERP_REGISTER", "ERP_REGISTERING", { slipNo: "SLIP-1" }),
    ).toThrow();
    // 전표가 없는 최초 등록 실패는 재시도 가능
    expect(() =>
      assertFailedStep("ERP_REGISTER", "ERP_REGISTERING", { slipNo: null }),
    ).not.toThrow();
    // 재조회는 slipNo 유무와 무관하게 허용
    expect(() =>
      assertFailedStep("ERP_VERIFY", "ERP_REGISTERING", { slipNo: "SLIP-1" }),
    ).not.toThrow();
  });

  it("어울리지 않는 상태에 실패 단계를 기록하면 예외다", () => {
    expect(() => assertFailedStep("MAIL_SEND", "DRAFT")).toThrow();
    expect(() => assertFailedStep("ERP_REGISTER", "MAIL_PENDING")).toThrow();
    expect(() => assertFailedStep("ERP_REGISTER", "ERP_REGISTERING")).not.toThrow();
  });
});
