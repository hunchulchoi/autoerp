# 권한·원가 가시성·감사 로그 (ORDERAUTO-2)

## 역할과 권한 매트릭스 (`lib/permissions.ts`)

공고 17: 원가는 제한 인원만, 품목·수량은 더 넓은 인원이 본다.

| 역할 | 용도 | 원가 열람 | 품목·수량 |
|---|---|---|---|
| `order_manager` | 발주 담당 | ✗ | ✓ |
| `sales` | 영업 (프로모션 요청) | ✗ | ✓ |
| `cost_admin` | 원가 열람 관리자 | ✓ | ✓ |

- 데모 역할은 3종으로 최소화 (04-mock). 실연동 시 역할·사용자 매핑은 고객 조직도에 맞춰 확장
- `maskCostFields(row, role)`: 원가 필드(`unitCost`, `lineAmount`, `totalAmount`, `advanceAmount`)를
  비열람 역할에 `null`로 마스킹 — 조회·응답 경계에서 일관 적용
- 관리자 화면의 "원가 열람 가능/불가 역할 전환" 데모는 이 매트릭스로 동작

## 감사 로그 (`lib/audit.ts`, `db/schema.ts: audit_logs`)

공고 18: 판정 근거·수량 조정·ERP 등록·결재 진행·재시도 이력을 건별로 남긴다.

- `recordAudit(db|tx, { orderId, actorId?, action, detail? })` — 호출부 트랜잭션에 합류해
  업무 변경과 로그의 원자성을 보장. 시스템/스케줄러 동작은 `actorId: null` 허용
- 액션은 `domain.event` 형식의 enum (`lib/audit-actions.ts`, 스키마에도 enum 반영):

| 도메인 | 액션 |
|---|---|
| 발주 | `order.judged`, `order.confirmed`, `order.canceled` |
| 수량·협의 | `line.adjusted`, `promotion.requested`, `promotion.responded` |
| ERP | `erp.registered`, `erp.verified`, `erp.verification_failed` |
| 문서·결재 | `pdf.generated`, `approval.drafted`, `approval.submitted`, `approval.completed`, `approval.rejected` |
| 콜백 | `callback.received`, `callback.rejected` (위변조·재전송·만료 거부 기록) |
| 메일·후속 | `mail.sent`, `step.retried`, `pi.received`, `advance.scheduled` |

- `external_calls`(원시 API 호출 로그)와 구분: 감사 로그는 '무슨 업무가 왜 일어났나'를 기록
- 조회: `audit_logs.order_id` 인덱스로 건별 타임라인 구성 (발주 상세 화면용)
