/**
 * 발주 건 업무 상태 머신.
 *
 * 설계 근거 (위시켓 157822 공고·MVP 스펙):
 * - 전표는 생성 후 수정·삭제 불가 → 담당자 확인(CONFIRMED)을 ERP 등록 앞에 둔다.
 * - 등록 성공 응답만 믿지 않고 재조회 대조(ERP_VERIFIED / ERP_VERIFICATION_FAILED).
 * - API 실패는 failedStep으로 멈춘 단계를 보존하고 그 단계부터 재실행한다.
 * - 결재 승인은 콜백 검증+상태 재조회 후에만 MAIL_PENDING으로 진행한다.
 */

export const ORDER_STATUSES = [
  "DRAFT", // 판정 결과 생성, 담당자 검토 전
  "PENDING_CONFIRM", // 확인 대기 — 가산분·프로모션 조정 가능
  "CONFIRMED", // 담당자 확인 완료 + 발주번호 채번됨 (원자적)
  "ERP_REGISTERING", // 이카운트 전표 등록·재조회 진행 중
  "ERP_VERIFIED", // 재조회 필드 대조 통과
  "ERP_VERIFICATION_FAILED", // 재조회 불일치 — 전표 존재, 수습 대기
  "PDF_READY", // 발주서 PDF 생성·보관 완료
  "APPROVAL_DRAFTED", // 발주 품의 기안 생성, 담당자 상신 대기
  "APPROVAL_IN_PROGRESS", // 결재 진행 중
  "APPROVAL_REJECTED", // 발주 품의 반려 — 전표는 유지, 처리 방식 협의 대기
  "MAIL_PENDING", // 승인 확정, 공장 메일 발송 대기
  "MAIL_SENT", // 공장 메일 발송 완료 — 데모 최종 상태
  "PI_WAITING", // 공장 회신 PI 수신 대기
  "PI_RECEIVED", // PI 접수(전용 수신 주소 또는 업로드)
  "SEAL_DRAFTED", // PI 명판 날인 기안 생성
  "SEAL_IN_PROGRESS", // 날인 결재 진행
  "SEAL_REJECTED", // 날인 반려
  "ADVANCE_SCHEDULED", // 선금 요청일 배정 (일 해외송금 4건 분산)
  "ADVANCE_DRAFTED", // 선금 지급 요청 기안 생성
  "ADVANCE_IN_PROGRESS", // 선금 결재 진행
  "ADVANCE_REJECTED", // 선금 반려
  "CLOSED", // 선금 승인·요청 완료, 건 종결
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  DRAFT: ["PENDING_CONFIRM"],
  PENDING_CONFIRM: ["DRAFT", "CONFIRMED"],
  CONFIRMED: ["ERP_REGISTERING"],
  ERP_REGISTERING: ["ERP_VERIFIED", "ERP_VERIFICATION_FAILED"],
  // 전표가 이미 생성됐으므로 재검증 경로만 열어 둔다
  ERP_VERIFICATION_FAILED: ["ERP_REGISTERING"],
  ERP_VERIFIED: ["PDF_READY"],
  PDF_READY: ["APPROVAL_DRAFTED"],
  APPROVAL_DRAFTED: ["APPROVAL_IN_PROGRESS"],
  // 취소·삭제 콜백 시 재기안을 위해 APPROVAL_DRAFTED로 복귀
  APPROVAL_IN_PROGRESS: ["MAIL_PENDING", "APPROVAL_REJECTED", "APPROVAL_DRAFTED"],
  APPROVAL_REJECTED: [],
  MAIL_PENDING: ["MAIL_SENT"],
  MAIL_SENT: ["PI_WAITING"],
  PI_WAITING: ["PI_RECEIVED"],
  PI_RECEIVED: ["SEAL_DRAFTED"],
  SEAL_DRAFTED: ["SEAL_IN_PROGRESS"],
  SEAL_IN_PROGRESS: ["ADVANCE_SCHEDULED", "SEAL_REJECTED", "SEAL_DRAFTED"],
  SEAL_REJECTED: [],
  ADVANCE_SCHEDULED: ["ADVANCE_DRAFTED"],
  ADVANCE_DRAFTED: ["ADVANCE_IN_PROGRESS"],
  ADVANCE_IN_PROGRESS: ["CLOSED", "ADVANCE_REJECTED", "ADVANCE_DRAFTED"],
  ADVANCE_REJECTED: [],
  CLOSED: [],
};

export class InvalidTransitionError extends Error {
  constructor(from: OrderStatus, to: OrderStatus) {
    super(`invalid order status transition: ${from} → ${to}`);
    this.name = "InvalidTransitionError";
  }
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

/** 재실행 가능한 외부 작업 단계. 실패 시 상태는 유지하고 단계만 기록한다. */
export const FAILED_STEPS = [
  "ERP_REGISTER", // 전표 등록 호출 (timeout·5xx·인증)
  "ERP_VERIFY", // 등록 후 재조회 호출
  "PDF_GENERATE", // 발주서 PDF 생성
  "APPROVAL_DRAFT", // 하이웍스 기안 생성 호출
  "CALLBACK_VERIFY", // 결재 콜백 검증·상태 재조회
  "MAIL_SEND", // 공장 메일 발송
  "SEAL_DRAFT", // PI 명판 날인 기안 생성
  "ADVANCE_DRAFT", // 선금 지급 요청 기안 생성
] as const;

export type FailedStep = (typeof FAILED_STEPS)[number];

/** 각 실패 단계가 발생할 수 있는 업무 상태 */
export const STEP_ALLOWED_STATUSES: Record<FailedStep, readonly OrderStatus[]> = {
  ERP_REGISTER: ["ERP_REGISTERING"],
  ERP_VERIFY: ["ERP_REGISTERING"],
  PDF_GENERATE: ["ERP_VERIFIED"],
  APPROVAL_DRAFT: ["PDF_READY"],
  CALLBACK_VERIFY: ["APPROVAL_IN_PROGRESS"],
  MAIL_SEND: ["MAIL_PENDING"],
  SEAL_DRAFT: ["PI_RECEIVED"],
  ADVANCE_DRAFT: ["ADVANCE_SCHEDULED"],
};

export function assertFailedStep(step: FailedStep, status: OrderStatus): void {
  if (!STEP_ALLOWED_STATUSES[step].includes(status)) {
    throw new Error(`step ${step} cannot fail while order is ${status}`);
  }
}
