# 발주 확인·전표 등록·멱등성 (ORDERAUTO-8)

공고 요구: 확인 전 ERP 등록 불가(확인 잠금), 확인 후 발주번호 원자 채번,
전표 등록은 멱등(idempotencyKey), 타임아웃 후 안전 재시도.

## `lib/order-register.ts`

### `confirmOrder(db, orderId, actorId)`

- `PENDING_CONFIRM → CONFIRMED` 전이 + 발주번호 채번을 **한 트랜잭션**으로.
- 라인 0건·300건 초과 건은 확인 단계에서 거부 — 확정 후 전표 거부로 고착 방지.
- 발주번호: `nextOrderSeq`(order_number_sequences upsert로 원자 발급) +
  `formatOrderNumber` → `PO-{공장코드}-{yyyyMMdd}-{순번}`.
  경쟁 패자가 순번을 하나 소비할 수 있으나 번호 중복은 없다(갭 허용).
- 조건부 UPDATE(`status='PENDING_CONFIRM' AND order_no IS NULL`)로
  동시 확인 요청은 하나만 성공한다. 패자는 현재 상태로 `InvalidTransitionError`.
- `order.confirmed` 감사 로그도 같은 트랜잭션.

### `buildSlipDto(order, factory, lines)` (순수)

- 전표 요청 DTO 조립. `orderNo` 없으면 거부(확인 잠금의 DTO 수준 방어).
- 라인 0건 거부, `MAX_SLIP_LINES`(300, Mock 계약) 초과 거부.
- 라인은 `sku·name·qty·unitCost·amount` — 재조회 대조(이슈 #9)의 원본 기준.

### `registerSlip(adapter, db, orderId, actorId?)`

1. 건 조회 → `slipNo`가 이미 있으면 기존 번호를 돌려주고 끝(재등록 차단).
2. 진입 조건: `CONFIRMED` 이거나 `ERP_REGISTERING + slipNo 없음`.
   후자는 결과 불명 복구 경로 — failedStep 기록 전에 프로세스가 죽어도
   같은 멱등키로 재실행할 수 있다. 재실행 진입은 `step.retried`로 감사.
3. `CONFIRMED → ERP_REGISTERING`은 조건부 UPDATE(상태 + `slip_no IS NULL`).
   패자는 재조회해 slipNo가 있으면 그 값을 돌려준다.
   재시도 경로는 잠금 없이 진입 가능하지만 멱등키가 같아 ERP에서 수렴하고,
   slipNo 저장도 `slip_no IS NULL` 조건부라 덮어쓰지 않는다.
   라인 조회는 `createdAt, id` 정렬 — 재시도·재조회 대조 간 DTO 결정성.
   품목 기준정보 누락 라인·미존재 창고는 등록 전에 거부한다.
4. `adapter.post("/purchase-orders", dto, { idempotencyKey: order.idempotencyKey, … })`
   — 건별 고정 멱등키라 타임아웃 후 재전송해도 ERP가 같은 slipNo로 수렴.
   `extractExternalId`로 slipNo가 `external_calls.external_id`에 기록된다.
5. 성공 → `slipNo` 저장 + `failedStep/lastError` 해제 + `erp.registered` 감사 로그.
   상태는 `ERP_REGISTERING` 유지 — 검증 통과(ERP_VERIFIED)는 이슈 #9.
6. 실패 → `failedStep=ERP_REGISTER` + `lastError` + `erp.failed` 감사 로그를
   **한 트랜잭션**으로 기록 후 예외 전파. 실패 기록은 `slip_no IS NULL` 조건부라
   동시 시도의 늦은 실패가 성공 결과를 덮어쓰지 않는다. 기록 자체가 실패하면
   경고만 남기고 원본 오류를 우선한다.
   외부 호출 자체는 `external_calls`에도 남는다(이슈 #3).

### 오류 시나리오 대응 (공고 매핑)

- **ERP timeout**: 결과 불명 → `failedStep` 보존, 같은 멱등키로 재실행.
- **ERP duplicate**: 같은 키 재요청 → 기존 slipNo 반환(발주번호 중복 없음).
- **확인 전 등록**: 상태 가드 + DTO 가드 이중 차단.

## 테스트 (`tests/order-register.test.ts`, 21개)

- `buildSlipDto`: 필드 매핑, 라인 0건/300건 경계 통과/301건 거부/무orderNo 거부.
- `confirmOrder`(실DB): 채번·전이·감사 로그, 연속 순번 증가, DRAFT·무 라인 거부,
  동일 건 동시 확인 경쟁(1건만 성공), 같은 공장·날짜 다른 건 동시 확인
  (번호 중복 없음).
- `registerSlip`(실DB+스텁 어댑터): 등록·slipNo 저장·멱등키 전달·감사 로그,
  확인 잠금(DRAFT·CANCELED·ERP_VERIFIED 포함), slipNo 존재 시 no-op,
  실패 시 failedStep·lastError·감사 로그, SLIP_NO 누락 실패 처리,
  **전표 생성 후 응답 유실 → 재시도 시 전표 1건만 생성**(키별 저장 스텁),
  failedStep 없는 ERP_REGISTERING 복구 + `step.retried` 감사,
  동시 재시도의 늦은 실패가 성공을 덮지 않음, 창고 코드 매핑.

## 이후 이슈 연결

- 이슈 #9: `GET /purchase-orders/{slipNo}` 재조회 + 요청/저장 DTO 필드 대조 →
  `ERP_VERIFIED` 또는 `ERP_VERIFICATION_FAILED`(`ERP_VERIFY` 재실행 경로).
