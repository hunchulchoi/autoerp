# 전표 재조회 필드 대조·실패 복구 (ORDERAUTO-9)

공고 요구: POST 성공 응답만 믿지 않고 `GET /purchase-orders/{slipNo}`로
실제 저장 필드를 재조회해 요청 DTO와 필드 대응표로 비교한다.
차이가 있으면 `ERP_VERIFICATION_FAILED`로 멈추고 전표번호·누락 필드·
원본 요청을 표시한다. 전표 수정·삭제 API는 Mock에도 없다.

## `lib/order-verify.ts`

### `compareSlipDto(request, stored)` (순수)

- 최상위 필드 대응표: `orderNo·factoryCode·orderDate·deliveryDate·currency·
  totalAmount·warehouseCode`.
- 요청에 있지만 저장 DTO에 없는 필드 → `missingFields` (field-drop 시나리오).
  요청도 비어 있으면(`null` + 저장에 없음) 누락으로 치지 않는다.
- 값이 다르면 `mismatches`에 `필드: 요청=X 저장=Y`로 기록한다.
- 숫자 필드(`totalAmount·qty·unitCost·amount`)는 문자열 저장을 허용해
  `Number()` 값 비교.
- 라인은 sku 기준 1:1 대조 — 없는 sku는 `lines[sku]` 누락, 수량·단가·금액·
  품명 차이는 불일치, 요청에 없는 저장 라인도 불일치로 보고한다.

### `verifySlip(adapter, db, orderId, actorId?)`

1. 건 조회 → `ERP_VERIFIED`면 이미 검증된 건으로 그대로 반환(no-op).
2. `slipNo` 없으면 거부 — 등록되지 않은 건은 재조회 불가.
3. 진입 조건: `ERP_REGISTERING` 또는 `ERP_VERIFICATION_FAILED`.
   후자는 재검증 경로 — 조건부 UPDATE로 `ERP_REGISTERING`에 되돌리고
   `step.retried` 감사 로그를 남긴다.
4. 요청 DTO는 `loadSlipDto`(order-register 공용)로 DB에서 다시 조립 —
   등록 때 보낸 것과 결정적으로 같은 원본 기준.
5. `adapter.get("/purchase-orders/{slipNo}")` → `Data`를 저장 DTO로 대조.
   `Data`가 없으면 전 필드 누락으로 간주해 검증 실패 처리하고,
   객체가 아니면 계약 위반으로 실패 기록.
6. 일치 → `ERP_VERIFIED` + `failedStep/lastError` 해제 + `erp.verified`.
   불일치 → `ERP_VERIFICATION_FAILED` + `erp.verification_failed`
   (detail에 slipNo·missingFields·mismatches·원본 요청 DTO).
   상태 전이와 감사 로그는 한 트랜잭션.
7. 조회 호출 실패 → `failedStep=ERP_VERIFY` + `lastError` + `erp.failed`
   (조건부 UPDATE: `status=ERP_REGISTERING AND slip_no IS NOT NULL` —
   늦게 도착한 실패가 이미 전이된 결과를 덮지 않는다). 상태는 유지.

### 동시성

- 상태 전이는 모두 조건부 UPDATE. 동시 재검증이 오면 한 번만 전이되고
  패자는 재조회해 저장된 결론(`ERP_VERIFIED` 여부)으로 수렴한다.
- 재조회 GET은 읽기 전용이라 중복 호출 자체는 안전하다.

## 테스트 (`tests/order-verify.test.ts`, 14개)

- `compareSlipDto`: 일치 통과, 필드 누락(field-drop)·값 불일치·라인 sku
  누락·수량/금액 불일치·여분 라인 보고, 숫자 문자열 허용.
- `verifySlip`(실DB+스텁 어댑터): 일치→ERP_VERIFIED+감사, field-drop→
  ERP_VERIFICATION_FAILED+slipNo/누락/원본 요청 감사, 호출 실패→
  failedStep=ERP_VERIFY 보존, ERP_VERIFICATION_FAILED 재검증,
  slipNo 없음·잘못된 상태 거부, 동시 재검증 수렴.

## 이후 이슈 연결

- ERP_VERIFIED → PDF_READY(발주서 생성)는 이슈 #10 범위.
- ERP_VERIFICATION_FAILED 건의 수습(전표 유지 + 담당자 확인)은 운영 절차.
