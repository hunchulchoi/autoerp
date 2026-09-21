# 도메인 모델·상태 전이 설계 (ORDERAUTO-1)

위시켓 157822(이카운트 ERP·하이웍스 연동 발주 자동화) 지원 데모 MVP의 데이터 모델과
업무 상태 전이 정의. Day 1 산출물.

## 기술 스택

- Next.js 15 + TypeScript, Drizzle ORM + PostgreSQL, Vitest
- 외부 연동은 Port/Adapter로 분리하고 `/mock/ecount`, `/mock/hiworks` Mock으로 검증
- 파일(발주서 PDF, PI)은 S3(MinIO)에 저장하고 DB에는 키만 보관

## 테이블

| 테이블 | 역할 |
|---|---|
| `users` | 역할 3종: `order_manager`(발주담당) / `sales`(영업) / `cost_admin`(원가열람 관리자) |
| `factories` | 해외 공장. `advance_ratio`·`advance_days`로 공장별 선금 비율·선금일 관리 |
| `warehouses` | 창고. `include_in_available`로 가용재고 포함 여부 관리 |
| `items` | 품목 기준정보: `coefficient`(가산지수), `min_order_qty`, `order_unit`, `unit_cost` |
| `inventory_snapshots` | 일별 창고별 재고 — 출고량 역산·월평균 판매량 집계 원천 (item+warehouse+date unique) |
| `sales_imports` / `sales_import_lines` | 월 1회 판매현황 엑셀 업로드와 라인 (역산값 대조용) |
| `order_number_sequences` | 발주번호 순번 원자 채번: (factory_id, order_date) PK, 행 잠금 증가 |
| `purchase_orders` | 발주 건. `status`, `failed_step`, `order_no`, `slip_no`, `idempotency_key` |
| `order_lines` | 판정 근거 보존 라인: `available_qty`, `open_order_qty`, `monthly_avg_sales`, `coefficient`, `base_qty`, `adjustment_qty`(가산분), `final_qty` |
| `promotion_requests` | 영업↔발주 프로모션 요청·응답 (메일 협의 대체), 수락 시 라인 가산분과 연결 |
| `approval_attempts` | 결재 기안 3종(`order`/`pi_seal`/`advance`) 시도 이력. `state_nonce`+`nonce_consumed_at`로 콜백 일회성 검증 |
| `external_calls` | 모든 외부 호출 이력: `correlation_id`, `idempotency_key`, 요청·응답 요약, `attempt`, `result` |
| `audit_logs` | 건별 감사 로그: 판정 근거·수량 조정·ERP 등록·결재 진행·재시도 |
| `order_files` | 발주 건에 연결된 파일 S3 키 (`order_pdf`/`pi`). `link_expires_at` = 만료형 다운로드 링크 |

## 업무 상태 전이 (`lib/order-state.ts`)

```
DRAFT → PENDING_CONFIRM → CONFIRMED → ERP_REGISTERING
   ↓(검토 반려)                ↓
PENDING_CONFIRM            ERP_VERIFIED / ERP_VERIFICATION_FAILED
                                     ↓ 재검증만 허용
ERP_VERIFIED → PDF_READY → APPROVAL_DRAFTED → APPROVAL_IN_PROGRESS
                                                  ↓
                            ┌─ 승인 → MAIL_PENDING → MAIL_SENT → PI_WAITING
                            ├─ 반려 → APPROVAL_REJECTED (전표 유지, 수습 협의)
                            └─ 취소·삭제 → APPROVAL_DRAFTED (재기안)

PI_WAITING → PI_RECEIVED → SEAL_DRAFTED → SEAL_IN_PROGRESS
                                                ↓
                          ┌─ 승인 → ADVANCE_SCHEDULED → ADVANCE_DRAFTED
                          │                              → ADVANCE_IN_PROGRESS → CLOSED
                          ├─ 반려 → SEAL_REJECTED        ↘ ADVANCE_REJECTED
                          └─ 취소 → SEAL_DRAFTED
```

전이 규칙:

- **확인 잠금**: `CONFIRMED` 전에는 ERP 등록 불가. 확인과 발주번호 채번은 원자적으로 처리
- **재조회 검증**: 등록 성공 응답만으로 진행 불가. `ERP_VERIFIED`만 `PDF_READY`로 전이
- **검증 실패**: `ERP_VERIFICATION_FAILED`는 재검증(`ERP_REGISTERING`)만 허용 — 전표가 이미 존재하므로 되돌리기·건너뛰기 불가
- **결재 반려**: `APPROVAL_REJECTED`/`SEAL_REJECTED`/`ADVANCE_REJECTED`는 종결 상태 — ERP 전표를 되돌리지 않으며 처리 방식은 고객 협의 후 확정
- **데모 범위**: `MAIL_SENT`까지가 데모 종착점, PI 이후 상태는 실연동 설계용 선행 정의

## 실패 단계 보존 (failedStep)

API 실패 시 상태는 유지하고 `failed_step`에 멈춘 작업만 기록 → 그 단계부터 재실행.
단계별 허용 상태는 `STEP_ALLOWED_STATUSES`에 고정:

| failed_step | 발생 상태 |
|---|---|
| `ERP_REGISTER` / `ERP_VERIFY` | `ERP_REGISTERING` |
| `PDF_GENERATE` | `ERP_VERIFIED` |
| `APPROVAL_DRAFT` | `PDF_READY` |
| `CALLBACK_VERIFY` | `APPROVAL_IN_PROGRESS` |
| `MAIL_SEND` | `MAIL_PENDING` |
| `SEAL_DRAFT` | `PI_RECEIVED` |
| `ADVANCE_DRAFT` | `ADVANCE_SCHEDULED` |

## 발주번호 채번

- 형식: `PO-{공장코드}-{yyyyMMdd}-{2자리 이상 순번}` (예: `PO-F001-20260921-01`)
- 현행 규칙 미확정 → 순번 추가 기본안, 고객 확정 시 포맷 교체
- 동일 공장·동일 일자 중복 방지: `order_number_sequences` 행을 트랜잭션 잠금 후 증가
- 채번 시점: 담당자 확인(CONFIRMED 전이) 순간에만 — 확인 전 번호 미존재

## 미확정 사항 (고객 확인 필요)

- 현행 발주번호 실제 규칙, 인쇄 양식 국내/해외 구분
- 반려 처리 방식, 결재선·본문 형식, 실제 창고 목록
- 재고 역산 실제 호출 가능 여부 (실패 시 엑셀 대조 단독 운영)
