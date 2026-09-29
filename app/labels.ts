/** 사용자 노출용 한국어 라벨 — 내부 상태 토큰은 코드 배지로만 병기 */

export const STATUS_LABEL: Record<string, string> = {
  DRAFT: "판정 대기",
  PENDING_CONFIRM: "확인 대기",
  CONFIRMED: "확인 완료",
  ERP_REGISTERING: "전표 등록 중",
  ERP_VERIFIED: "전표 검증 완료",
  ERP_VERIFICATION_FAILED: "전표 검증 불일치",
  PDF_READY: "발주서 생성",
  APPROVAL_DRAFTED: "품의 기안됨",
  APPROVAL_IN_PROGRESS: "품의 결재 중",
  APPROVAL_REJECTED: "품의 반려",
  MAIL_PENDING: "메일 발송 대기",
  MAIL_SENT: "메일 발송 완료",
  PI_WAITING: "PI 수신 대기",
  PI_RECEIVED: "PI 접수됨",
  SEAL_DRAFTED: "날인 기안됨",
  SEAL_IN_PROGRESS: "날인 결재 중",
  SEAL_REJECTED: "날인 반려",
  ADVANCE_SCHEDULED: "선금 일정 배정",
  ADVANCE_DRAFTED: "선금 기안됨",
  ADVANCE_IN_PROGRESS: "선금 결재 중",
  ADVANCE_REJECTED: "선금 반려",
  CLOSED: "완료",
  CANCELED: "취소",
};

export const DOC_TYPE_LABEL: Record<string, string> = {
  order: "발주 품의",
  pi_seal: "PI 명판 날인",
  advance: "선금 지급 요청",
};

export const FILE_KIND_LABEL: Record<string, string> = {
  order_pdf: "발주서 PDF",
  pi: "PI 문서",
  other: "기타 파일",
};

export const STEP_LABEL: Record<string, string> = {
  ERP_REGISTER: "ERP 전표 등록",
  ERP_VERIFY: "전표 재조회",
  PDF_GENERATE: "PDF 생성",
  APPROVAL_DRAFT: "품의 기안",
  CALLBACK_VERIFY: "콜백 검증",
  MAIL_SEND: "공장 메일 발송",
  SEAL_DRAFT: "날인 기안",
  ADVANCE_DRAFT: "선금 기안",
};

export const AUDIT_LABEL: Record<string, string> = {
  "order.judged": "발주 판정",
  "order.confirmed": "담당자 확인·채번",
  "order.canceled": "발주 취소",
  "line.adjusted": "가산분 입력",
  "promotion.requested": "프로모션 요청",
  "promotion.responded": "프로모션 응답",
  "erp.registered": "ERP 전표 등록",
  "erp.failed": "ERP 호출 실패",
  "erp.verified": "재조회 대조 일치",
  "erp.verification_failed": "재조회 불일치",
  "pdf.generated": "발주서 PDF 생성",
  "pdf.failed": "PDF 생성 실패",
  "approval.drafted": "결재 기안 생성",
  "approval.draft_failed": "기안 생성 실패",
  "approval.draft_orphan": "고아 기안",
  "approval.submitted": "결재 상신",
  "approval.completed": "결재 승인 확정",
  "approval.rejected": "결재 반려",
  "approval.canceled": "결재 문서 취소",
  "approval.deleted": "결재 문서 삭제",
  "callback.received": "콜백 수신·검증 통과",
  "callback.rejected": "콜백 검증 거부",
  "mail.sent": "공장 메일 발송",
  "mail.failed": "공장 메일 실패",
  "step.retried": "실패 단계 재실행",
  "pi.received": "PI 접수",
  "pi.rejected": "PI 수신 거부",
  "advance.scheduled": "선금 요청일 배정",
  "ops.alert": "운영 감시 알림",
  "role.switch": "역할 전환",
};

/** 결재 시도 상태 (approval_attempts.status) */
export const ATTEMPT_STATUS_LABEL: Record<string, string> = {
  drafted: "기안됨",
  in_progress: "상신·결재 중",
  approved: "승인",
  rejected: "반려",
  canceled: "취소",
  deleted: "삭제",
};

/** 결재 콜백 이벤트 (approval_callback_events.event) */
export const CALLBACK_EVENT_LABEL: Record<string, string> = {
  progress: "진행 통지",
  complete: "승인 완료",
  rejected: "반려",
  canceled: "취소",
  deleted: "삭제",
};

/** 프로모션 협의 상태 */
export const PROMO_STATUS_LABEL: Record<string, string> = {
  requested: "요청됨",
  accepted: "수락",
  rejected: "거절",
};

/** 외부 시스템 */
export const PROVIDER_LABEL: Record<string, string> = {
  ecount: "이카운트",
  hiworks: "하이웍스",
};

/** 외부 호출 작업 */
export const OPERATION_LABEL: Record<string, string> = {
  "erp.registerSlip": "전표 등록",
  "erp.verifySlip": "전표 재조회",
  "approval.draft.order": "발주 품의 기안",
  "approval.draft.pi_seal": "PI 날인 기안",
  "approval.draft.advance": "선금 기안",
  "mail.send": "공장 메일 발송",
  "approval.notify": "결재 진행 통지",
  "approval.callback_verify": "결재 콜백 검증",
  "approval.status_refetch": "결재 상태 재조회",
  "auth.zone": "ERP 인증(도메인)",
  "auth.login": "ERP 인증(로그인)",
};

/** 외부 호출 결과 → 표시용 HTTP 코드/라벨 */
export const CALL_RESULT_LABEL: Record<string, string> = {
  success: "성공 (200)",
  timeout: "시간 초과",
  http_4xx: "실패 (HTTP 4xx)",
  http_5xx: "서버 오류 (HTTP 5xx)",
  auth_error: "인증 실패 (401)",
  field_mismatch: "필드 불일치",
};

export const attemptStatusLabel = (s: string) => ATTEMPT_STATUS_LABEL[s] ?? s;
export const callbackEventLabel = (s: string) => CALLBACK_EVENT_LABEL[s] ?? s;
export const promoStatusLabel = (s: string) => PROMO_STATUS_LABEL[s] ?? s;
export const providerLabel = (s: string) => PROVIDER_LABEL[s] ?? s;
export const operationLabel = (s: string) => OPERATION_LABEL[s] ?? s;
export const callResultLabel = (s: string) => CALL_RESULT_LABEL[s] ?? s;

export const SCENARIOS: { value: string; label: string; hint: string }[] = [
  { value: "normal", label: "정상", hint: "표준 흐름 — 결재 대기에서 멈춤" },
  {
    value: "erp_before_confirm",
    label: "확인 전 ERP 차단",
    hint: "담당자 확인 전 전표 등록 시도가 거부됨",
  },
  {
    value: "verify_mismatch",
    label: "재조회 불일치",
    hint: "전표 저장본 필드 누락 → 검증 실패 → 재실행으로 복구",
  },
  {
    value: "hmac_fail",
    label: "콜백 위변조",
    hint: "첫 승인 콜백의 HMAC이 깨짐 → 거부 → 재승인으로 복구",
  },
  {
    value: "mail_fail",
    label: "메일 발송 실패",
    hint: "공장 메일 500 → MAIL_SEND 실패 → 재실행으로 복구",
  },
];

export const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;
export const docTypeLabel = (s: string) => DOC_TYPE_LABEL[s] ?? s;
export const fileKindLabel = (s: string) => FILE_KIND_LABEL[s] ?? s;
export const auditLabel = (s: string) => AUDIT_LABEL[s] ?? s;
export const stepLabel = (s: string) => STEP_LABEL[s] ?? s;
