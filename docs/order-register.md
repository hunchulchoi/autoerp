# 발주 확인·전표 등록·멱등성 (ORDERAUTO-8)

공고 요구: 확인 전 ERP 등록 불가(확인 잠금), 확인 후 발주번호 원자 채번,
전표 등록은 멱등(idempotencyKey), 타임아웃 후 안전 재시도.

## `lib/order-register.ts`

### `confirmOrder(db, orderId, actorId)`

- `PENDING_CONFIRM → CONFIRMED` 전이 + 발주번호 채번을 **한 트랜잭션**으로.
- 발주번호: `nextOrderSeq`(order_number_sequences upsert로 원자 발급) +
  `formatOrderNumber` → `PO-{공장코드}-{yyyyMMdd}-{순번}`.
- 조건부 UPDATE(`status='PENDING_CONFIRM' AND order_no IS NULL`)로
  동시 확인 요청은 하나만 성공한다.
- `order.confirmed` 감사 로그도 같은 트랜잭션.

### `buildSlipDto(order, factory, lines)` (순수)

- 전표 요청 DTO 조립. `orderNo` 없으면 거부(확인 잠금의 DTO 수준 방어).
- 라인 0건 거부, `MAX_SLIP_LINES`(300, Mock 계약) 초과 거부.
- 라인은 `sku·name·qty·unitCost·amount` — 재조회 대조(이슈 #9)의 원본 기준.

### `registerSlip(adapter, db, orderId, actorId?)`

1. 건 조회 → `slipNo`가 이미 있으면 기존 번호를 돌려주고 끝(재등록 차단).
2. 진입 조건: `CONFIRMED` 이거나 `ERP_REGISTERING + failedStep=ERP_REGISTER`
   (실패 단계부터의 안전 재실행).
3. `CONFIRMED → ERP_REGISTERING`은 조건부 UPDATE(상태 + `slip_no IS NULL`).
4. `adapter.post("/purchase-orders", dto, { idempotencyKey: order.idempotencyKey, … })`
   — 건별 고정 멱등키라 타임아웃 후 재전송해도 ERP가 같은 slipNo로 수렴.
   `extractExternalId`로 slipNo가 `external_calls.external_id`에 기록된다.
5. 성공 → `slipNo` 저장 + `failedStep/lastError` 해제 + `erp.registered` 감사 로그.
   상태는 `ERP_REGISTERING` 유지 — 검증 통과(ERP_VERIFIED)는 이슈 #9.
6. 실패 → `failedStep=ERP_REGISTER` + `lastError` + `erp.failed` 감사 로그 후
   예외 전파. 외부 호출 자체는 `external_calls`에도 남는다(이슈 #3).

### 오류 시나리오 대응 (공고 매핑)

- **ERP timeout**: 결과 불명 → `failedStep` 보존, 같은 멱등키로 재실행.
- **ERP duplicate**: 같은 키 재요청 → 기존 slipNo 반환(발주번호 중복 없음).
- **확인 전 등록**: 상태 가드 + DTO 가드 이중 차단.

## 테스트 (`tests/order-register.test.ts`, 13개)

- `buildSlipDto`: 필드 매핑, 라인 0건/300건 초과/무orderNo 거부.
- `confirmOrder`(실DB): 채번·전이·감사 로그, 연속 순번 증가, DRAFT 거부,
  동시 확인 경쟁(1건만 성공).
- `registerSlip`(실DB+스텁 어댑터): 등록·slipNo 저장·멱등키 전달·감사 로그,
  확인 잠금, slipNo 존재 시 no-op, 실패 시 failedStep·lastError·감사 로그,
  실패 후 같은 멱등키 재실행 성공.

## 이후 이슈 연결

- 이슈 #9: `GET /purchase-orders/{slipNo}` 재조회 + 요청/저장 DTO 필드 대조 →
  `ERP_VERIFIED` 또는 `ERP_VERIFICATION_FAILED`(`ERP_VERIFY` 재실행 경로).
