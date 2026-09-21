# 권한·원가 가시성·감사 로그 (ORDERAUTO-2)

## 역할과 권한 매트릭스 (`lib/permissions.ts`)

공고 17: 원가는 제한 인원만, 품목·수량은 더 넓은 인원이 본다.

| 역할 | 용도 | 원가 열람 | 품목·수량 |
|---|---|---|---|
| `order_manager` | 발주 담당 | ✗ | ✓ |
| `sales` | 영업 (프로모션 요청) | ✗ | ✓ |
| `cost_admin` | 원가 열람 관리자 | ✓ | ✓ |

- 데모 역할은 3종으로 최소화 (04-mock). 발주 담당자가 원가를 보지 못하는 것은
  '원가는 제한 인원만' 요구를 데모에서 보이기 위한 가정 — 실제 운영 역할 매핑은
  고객 협의 후 확정한다.
- `canViewCost`/`canViewQuantity`는 미등록 역할·오입력에 **fail-closed**(거부).
- `maskCostFields(value, role)`: 원가 필드를 재귀적으로 `null` 마스킹 —
  중첩 객체·배열, camelCase/`snake_case` 모두 대응, 원본 불변.
  대상: `unitCost`, `lineAmount`, `totalAmount`, `advanceAmount`(+snake_case).
  `factories.advanceRatio`는 계약 조건이며 원가가 아니므로 마스킹 대상이 아니다.
- API/조회 경계에서 반환 전에 적용한다. `listOrderAudit`가 사용 예시.

## 감사 로그 (`lib/audit.ts`, `db/schema.ts: audit_logs`)

공고 18: 판정 근거·수량 조정·ERP 등록·결재 진행·재시도 이력을 건별로 남긴다.

### 기록

- `recordAudit(db|tx, { orderId, actorId?, action, detail? })` — `orderId` 필수.
  업무 변경 트랜잭션에 합류해 로그와 변경의 원자성을 보장한다.
- **주의**: 실패·보안 이벤트(`callback.rejected` 등)를 실패로 끝나는 트랜잭션 안에서
  기록하면 롤백과 함께 소멸한다. 그 경우 별도 커넥션(`db`)으로 기록한다.
- 발주 건과 연결 불가한 이벤트(위변조 콜백 거부 등)만 `recordOrphanAudit` 사용.
- `actorId`는 시스템/스케줄러 동작에서 null 허용.

### 조회

- `listOrderAudit(db, orderId, role)` — 건별 타임라인. `detail` 안의 원가 필드도
  역할에 맞춰 마스킹해 반환한다 (감사 로그가 원가 누수 경로가 되지 않도록).

### 액션 (`lib/audit-actions.ts`, `domain.event` 형식)

| 도메인 | 액션 |
|---|---|
| 발주 | `order.judged`, `order.confirmed`, `order.canceled` |
| 수량·협의 | `line.adjusted`, `promotion.requested`, `promotion.responded` |
| ERP | `erp.registered`, `erp.failed`, `erp.verified`, `erp.verification_failed` |
| 문서·결재 | `pdf.generated`, `approval.drafted`, `approval.submitted`, `approval.completed`, `approval.rejected`, `approval.canceled`, `approval.deleted` |
| 콜백 | `callback.received`, `callback.rejected` |
| 메일·후속 | `mail.sent`, `mail.failed`, `step.retried`, `pi.received`, `advance.scheduled` |

### 무결성

- `action`은 DB CHECK 제약(`audit_logs_action_chk`)으로 enum을 강제.
- `order_id`/`actor_id` FK는 `ON DELETE RESTRICT` — 발주·사용자 삭제로
  감사 이력 연결이 끊기지 않는다.
- 건별 타임라인용 복합 인덱스 `(order_id, created_at)`.

### 화면 연동

발주 상세 타임라인(건별 감사 로그)과 관리자 역할 전환 화면은 후속 이슈
(점검 화면·관리자 화면)에서 이 헬퍼들로 구현한다.
