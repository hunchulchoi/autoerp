# 전표 재조회 필드 대조·실패 복구 (ORDERAUTO-9)

공고 요구: POST 성공 응답만 믿지 않고 `GET /purchase-orders/{slipNo}`로
실제 저장 필드를 재조회해 **등록 시점 요청 스냅샷**과 필드 대응표로 비교한다.
차이가 있으면 `ERP_VERIFICATION_FAILED`로 멈추고 전표번호·누락 필드·
원본 요청을 표시한다. 전표 수정·삭제 API는 Mock에도 없다.

## 요청 스냅샷 (`purchase_orders.slip_request`)

- `registerSlip`이 `CONFIRMED → ERP_REGISTERING` 진입 UPDATE에 요청 DTO를
  같이 저장한다 — POST 이후 기준정보(품명·창고 코드 등)가 바뀌어도
  보낸 값 그대로와 대조할 수 있다.
- 재시도는 스냅샷 원본으로 재전송한다(멱등키와 함께 완전 동일 요청).
- 스냅샷이 없는 레거시 건은 최초 재시도 시 현재 DTO를 원본으로 채운다.
- `verifySlip`은 `slipRequest`를 대조 기준으로 쓰고, 없으면 `loadSlipDto`로
  현재 DB를 재구성하는 호환 경로를 둔다.

## `lib/order-verify.ts`

### `compareSlipDto(request, stored)` (순수)

- 최상위 필드 대응표: `orderNo·factoryCode·orderDate·deliveryDate·currency·
  totalAmount·warehouseCode`.
- 요청에 있지만 저장 DTO에 없는 필드 → `missingFields` (field-drop 시나리오).
  요청도 비어 있으면(`null` + 저장에 없음) 누락으로 치지 않는다.
- 숫자 필드(`totalAmount·qty·unitCost·amount`)는 숫자 또는 숫자 문자열만
  값 비교 — `Number(null)===0` 같은 암묵 변환 오판정을 막는다.
- 라인은 sku 기준 1:1 대조 — 없는 sku·개별 필드(name 포함) 누락은
  `missingFields`, 값 차이·중복 sku(요청·저장 양쪽)·요청에 없는 라인·
  라인 수 불일치는 `mismatches`. 비객체 라인(`null` 등)도 크래시 없이
  불일치로 보고하고, 저장 sku는 문자열화해서 대조한다.

### `verifySlip(adapter, db, orderId, actorId?)`

1. 건 조회 → `ERP_VERIFIED`면 no-op 반환. `slipNo` 없으면 거부.
2. 진입 조건: `ERP_REGISTERING` 또는 `ERP_VERIFICATION_FAILED`.
   후자는 조건부 UPDATE로 `ERP_REGISTERING`에 되돌린다. 재실행 진입은
   `step.retried` 감사를 같은 트랜잭션에 남긴다 — `failedStep=ERP_VERIFY`
   재시도는 실패 표시를 먼저 가져간 요청만 로그를 남겨 중복을 막는다.
   동시 재검증 패자는 승자가 남긴 결론(감사 로그의 누락·불일치·원본 요청
   상세 포함)으로 수렴하거나, 진행 중이면 멱등 GET을 이어간다.
3. 스냅샷이 손상됐으면(lines 배열 없음) ERP 조회 없이 거부한다.
   `adapter.get("/purchase-orders/{slipNo}")` → `Data`를 저장 DTO로 대조.
   `Data` 부재·비객체(배열 포함)는 조회 계약 위반 — 재시도 가능한 호출
   실패로 기록하고 검증 불일치로 고착시키지 않는다.
4. 일치 → `ERP_VERIFIED`, 불일치 → `ERP_VERIFICATION_FAILED`
   (감사 detail에 slipNo·missingFields·mismatches·원본 요청 스냅샷,
   반환값 `request`에도 원본 요청 포함 — 화면 표시용).
   결론이 난 호출이므로 `failedStep·lastError`는 두 결과 모두에서 해제.
   상태 전이와 감사 로그는 한 트랜잭션.
5. 조회 호출 실패 → `failedStep=ERP_VERIFY` + `lastError` + `erp.failed`
   (조건부 UPDATE: `status=ERP_REGISTERING AND slip_no IS NOT NULL` —
   늦게 도착한 실패가 전이된 결과를 덮지 않는다). 상태는 유지.

### `registerAndVerifySlip(adapter, db, orderId, actorId?)`

공고 플로우(POST 성공 뒤 반드시 GET 재조회)를 이어주는 상위 함수.
`registerSlip` 성공 후 바로 `verifySlip`을 호출한다.

## 테스트 (`tests/order-verify.test.ts`, 33개)

- `compareSlipDto`: 일치 통과, 필드·라인·개별 필드(name 포함) 누락,
  값 불일치, 중복 sku(저장·요청)·여분 라인·라인 수 불일치, 숫자 문자열
  허용, null/빈 문자열 오판정 방지, 비객체 라인·숫자 sku 방어.
- `verifySlip`(실DB+스텁 어댑터): 일치→ERP_VERIFIED, field-drop→
  ERP_VERIFICATION_FAILED+slipNo/누락/원본 요청 감사, 호출 실패→
  failedStep=ERP_VERIFY 보존, Data 부재·배열→호출 실패(검증 고착 아님),
  ERP_VERIFICATION_FAILED 재검증, 재실행 성공 시 failedStep 해제,
  불일치 확정 시 이전 호출 오류 해제, slipNo 없음·잘못된 상태·손상된
  스냅샷 거부, 동시 재검증 수렴+패자가 승자 상세 반환,
  ERP_VERIFY 동시 재시도 step.retried 1회,
  **요청 스냅샷 기준 대조(등록 후 기준정보 변경 무시)**.
- `registerAndVerifySlip`: CONFIRMED → POST→GET → ERP_VERIFIED 일괄,
  등록 실패 시 재조회 생략.
- `tests/order-register.test.ts`에 추가: 재시도는 스냅샷으로 재전송 —
  품목 마스터·라인이 삭제돼도 동일 요청.

## 이후 이슈 연결

- ERP_VERIFIED → PDF_READY(발주서 생성)는 이슈 #10 범위.
- ERP_VERIFICATION_FAILED 건의 수습(전표 유지 + 담당자 확인)은 운영 절차.
