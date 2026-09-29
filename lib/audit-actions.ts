/** 건별 감사 로그 액션 (공고 18: 판정 근거·수량 조정·ERP 등록·결재 진행·재시도) */
export const AUDIT_ACTIONS = [
  "order.judged", // 발주 판정 실행·근거 스냅샷
  "order.confirmed", // 담당자 확인 + 발주번호 채번
  "order.canceled", // 건 취소
  "line.adjusted", // 가산분 입력
  "promotion.requested", // 영업 프로모션 반영 요청
  "promotion.responded", // 발주담당 응답
  "erp.registered", // 이카운트 전표 등록
  "erp.failed", // ERP 호출 실패 (timeout·5xx·인증)
  "erp.verified", // 재조회 필드 대조 통과
  "erp.verification_failed", // 재조회 불일치
  "pdf.generated", // 발주서 PDF 생성·보관
  "pdf.failed", // 발주서 PDF 생성 실패 (재시도 가능)
  "approval.drafted", // 기안 생성 (품의/날인/선금)
  "approval.draft_failed", // 기안 생성 실패 (재시도 가능)
  "approval.draft_orphan", // 동시 기안의 패자 응답 — 원격에만 남은 문서
  "approval.submitted", // 담당자 상신 (콜백 progress)
  "approval.completed", // 결재 승인 확정 (콜백+재조회 일치)
  "approval.rejected", // 결재 반려
  "approval.canceled", // 결재 문서 취소 (콜백)
  "approval.deleted", // 결재 문서 삭제 (콜백)
  "callback.received", // 결재 콜백 수신·검증 통과
  "callback.rejected", // 콜백 검증 실패(위변조·재전송·만료)
  "mail.sent", // 공장 발주 메일 발송
  "mail.failed", // 공장 메일 발송 실패 (재시도 가능)
  "step.retried", // 실패 단계 재실행
  "pi.received", // PI 접수 (수신 주소 또는 업로드)
  "pi.rejected", // PI 수신 거부 — 수신 주소·발신자·파일 형식 불일치
  "advance.scheduled", // 선금 요청일 배정 (일 4건 분산)
  "ops.alert", // 운영 감시 알림 발송 — dedupe fingerprint를 detail에 보존
  "role.switch", // 데모 역할 전환 (운영자/일반 로그인 버튼)
  "file.download_denied", // 파일 다운로드 거부 — 역할·서명 검증 실패
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];
