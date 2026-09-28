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
  "CANCELED", // 건 취소 — ERP 등록 전 취소 또는 반려 후 수습 종결
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  DRAFT: ["PENDING_CONFIRM", "CANCELED"],
  PENDING_CONFIRM: ["DRAFT", "CONFIRMED", "CANCELED"],
  CONFIRMED: ["ERP_REGISTERING"],
  ERP_REGISTERING: ["ERP_VERIFIED", "ERP_VERIFICATION_FAILED"],
  // 전표가 이미 생성됐으므로 재검증 경로만 열어 둔다
  ERP_VERIFICATION_FAILED: ["ERP_REGISTERING"],
  ERP_VERIFIED: ["PDF_READY"],
  PDF_READY: ["APPROVAL_DRAFTED"],
  APPROVAL_DRAFTED: ["APPROVAL_IN_PROGRESS"],
  // 취소·삭제 콜백 시 재기안을 위해 APPROVAL_DRAFTED로 복귀
  APPROVAL_IN_PROGRESS: ["MAIL_PENDING", "APPROVAL_REJECTED", "APPROVAL_DRAFTED"],
  // 반려는 전표를 되돌리지 않는다. 수습은 건 종결(CANCELED) 또는 재기안.
  APPROVAL_REJECTED: ["CANCELED", "APPROVAL_DRAFTED"],
  // 승인 후 원격 문서가 취소·삭제되면(canceled/deleted 콜백) 재기안으로 복귀
  MAIL_PENDING: ["MAIL_SENT", "APPROVAL_DRAFTED"],
  MAIL_SENT: ["PI_WAITING"],
  PI_WAITING: ["PI_RECEIVED"],
  PI_RECEIVED: ["SEAL_DRAFTED"],
  SEAL_DRAFTED: ["SEAL_IN_PROGRESS"],
  SEAL_IN_PROGRESS: ["ADVANCE_SCHEDULED", "SEAL_REJECTED", "SEAL_DRAFTED"],
  SEAL_REJECTED: ["CANCELED", "SEAL_DRAFTED"],
  // 날인 승인 후 원격 문서 취소·삭제 시 재기안으로 복귀
  ADVANCE_SCHEDULED: ["ADVANCE_DRAFTED", "SEAL_DRAFTED"],
  ADVANCE_DRAFTED: ["ADVANCE_IN_PROGRESS"],
  ADVANCE_IN_PROGRESS: ["CLOSED", "ADVANCE_REJECTED", "ADVANCE_DRAFTED"],
  ADVANCE_REJECTED: ["CANCELED", "ADVANCE_DRAFTED"],
  CLOSED: [],
  CANCELED: [],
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

/**
 * 현재 상태에서 목표 상태까지의 전이 경로(경유 상태 포함)를 반환한다.
 * 중간 콜백이 유실돼도 원격 문서 상태가 진실이므로, 콜백 처리가
 * DRAFTED→IN_PROGRESS→MAIL_PENDING 같은 다중 홉을 한 번에 수렴할 때 쓴다.
 * 경로가 없으면 null.
 */
export function transitionPath(
  from: OrderStatus,
  to: OrderStatus,
): OrderStatus[] | null {
  if (from === to) return [];
  const queue: [OrderStatus, OrderStatus[]][] = [[from, []]];
  const seen = new Set<OrderStatus>([from]);
  while (queue.length) {
    const [cur, path] = queue.shift()!;
    for (const next of TRANSITIONS[cur] ?? []) {
      if (seen.has(next)) continue;
      const p = [...path, next];
      if (next === to) return p;
      seen.add(next);
      queue.push([next, p]);
    }
  }
  return null;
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
  // PDF_READY 포함 — 파일 커밋 직전 크래시 건의 복구 재생성 중 실패를 기록할 수 있다
  PDF_GENERATE: ["ERP_VERIFIED", "PDF_READY"],
  // 문서 취소·삭제 후 재기안 경로 포함
  APPROVAL_DRAFT: ["PDF_READY", "APPROVAL_DRAFTED"],
  // 상신 콜백은 기안 대기 상태에서, 승인·반려는 진행 상태에서 도착
  CALLBACK_VERIFY: [
    "APPROVAL_DRAFTED",
    "APPROVAL_IN_PROGRESS",
    "SEAL_DRAFTED",
    "SEAL_IN_PROGRESS",
    "ADVANCE_DRAFTED",
    "ADVANCE_IN_PROGRESS",
  ],
  MAIL_SEND: ["MAIL_PENDING"],
  SEAL_DRAFT: ["PI_RECEIVED", "SEAL_DRAFTED"],
  ADVANCE_DRAFT: ["ADVANCE_SCHEDULED", "ADVANCE_DRAFTED"],
};

export class FailedStepError extends Error {
  constructor(step: FailedStep, status: OrderStatus, reason?: string) {
    super(`step ${step} cannot fail while order is ${status}${reason ? `: ${reason}` : ""}`);
    this.name = "FailedStepError";
  }
}

export interface FailedStepContext {
  /** 이카운트 전표번호 — 존재하면 ERP_REGISTER 재실행은 중복 전표를 만든다 */
  slipNo?: string | null;
}

export function assertFailedStep(
  step: FailedStep,
  status: OrderStatus,
  ctx: FailedStepContext = {},
): void {
  if (!STEP_ALLOWED_STATUSES[step].includes(status)) {
    throw new FailedStepError(step, status);
  }
  // 재검증(ERP_VERIFICATION_FAILED → ERP_REGISTERING)은 재조회만 허용.
  // 전표가 이미 있으면 등록 호출은 새 전표를 만들 수 없다 (idempotencyKey 차단).
  if (step === "ERP_REGISTER" && ctx.slipNo) {
    throw new FailedStepError(step, status, "slip already registered");
  }
}
