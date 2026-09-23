# 발주 판정·가산분·프로모션 협의 (ORDERAUTO-6)

공고 핵심 규칙: "가용재고 + 기발주량 - (월평균 판매량 x 품목별 가산지수)가 음수면 발주 대상이고, 발주량은 최소발주수량 기준이다."
"담당자 수량 조정은 기준 수량 덮어쓰기가 아니라 가산분 별도 입력으로 한다. 최소발주수량·발주단위 검증은 유지한다."

## 판정식 (`lib/order-judgment.ts`)

`judge(input)` — 순수 함수:

- 입력(가용·기발주·기대수요)은 소수 6자리까지 유효한 것으로 보고 ×1e6 정수 스케일로 연산 — float 잔차(0.1×3 = 0.30000000000000004)가 음수 판정을 흔들지 못하고, 6자리 범위의 실제 부족은 정상 판정된다.
- `balance = (scaled(availableQty) + scaled(openOrderQty) − scaled(monthlyAvgSales × coefficient)) / 1e6`, `balance < 0` → `isTarget = true`
- `baseQty = minOrderQty` — 공고 문언대로 **발주량은 최소발주수량 기준**. 부족분이 MOQ보다 커도 시스템이 임의로 보충하지 않는다(기존 엑셀 수식 이관 원칙 — 공고에 없는 자동 보충 규칙을 만들지 않음). 부족 규모는 `balance`가 그대로 보존되므로 담당자가 가산분으로 추가 입력한다.
- `finalQty = baseQty + adjustmentQty`, `lineAmount = finalQty × unitCost`
- 비대상이면 수량·금액 0 — 단, 양수 가산분이 입력되면 수동 추가 발주(프로모션 등)로 `finalQty = adjustmentQty`. 비대상에 음수·비정수 가산분이 오면 무시하지 않고 `errors`로 반환한다.
- `errors` — `judge`도 검증 오류를 반환한다(`orderUnit`/`minOrderQty` 비정수·0 이하·배수 부정합, 가산분 위반). `errors`가 있으면 `baseQty`·`finalQty`·`lineAmount` 모두 0 — 호출부는 저장을 거부한다.
- `balance` 등 판정 근거는 `order_lines`(availableQty·openOrderQty·monthlyAvgSales·coefficient·baseQty·adjustmentQty·finalQty)에 그대로 보존한다.

## 가산분

`applyAdjustment(baseQty, adjustmentQty, {minOrderQty, orderUnit})` → `{finalQty, errors}`

- 기준 수량은 덮어쓰지 않고 가산분을 별도 합산 — `order_lines.base_qty`는 읽기 전용, `adjustment_qty` 별도 컬럼.
- 가산 후 수량도 최소발주수량 이상·발주단위 배수여야 한다. 위반 시 `errors` 반환(이때 `finalQty`는 0) → 호출부가 저장 거부·화면 즉시 표시.
- 가산분은 정수만 허용. 기준 수량이 MOQ라 음수 가산은 항상 MOQ 미달로 거부된다 — 감산이 필요하면 건을 수정하는 절차를 따른다.

## 기발주량

`getOpenOrderQty(db, itemId)` — `OPEN_ORDER_STATUSES` 상태 발주의 `order_lines.finalQty` 합계(DB `sum()` 집계).

- 포함: `CONFIRMED` 이후 종결 전 전 구간 — `PI_RECEIVED`는 PI 접수일 뿐 입고 완료가 아니며, `APPROVAL_REJECTED`·`SEAL_*`/`ADVANCE_*` 반려도 전표가 살아있고 CANCELED 전이라 물량이 소멸한 게 아니다. 빼면 재판정이 같은 물량을 중복 발주한다.
- 제외: `DRAFT`·`PENDING_CONFIRM`(아직 ERP 전표 없음), `CLOSED`·`CANCELED`(종결). 실제 입고 보정은 반품/협의 이슈 #15에서 정교화.

## 프로모션 협의

공고의 "공장과 이메일로 협의" 중 프로모션 수량 반영을 시스템 내 협의로 대체:

- `requestPromotion(db, {orderId?, orderLineId?, itemId, requestedBy, qty, message})` — qty 양의 정수 검증, `requested` 상태로 저장. `orderId`를 직접 보관해 라인 재생성·삭제 후에도 발주 건 추적 가능.
- `respondPromotion(db, id, {respondedBy, accept, note})` — `status = 'requested'` 조건을 UPDATE에 포함한 원자 전이라 동시 응답이 덮어쓰지 못한다(동시 경쟁 시 정확히 하나만 성공). 이미 응답된 건·요청자 본인 응답(셀프 승인)은 거부.
- 두 함수 모두 업무 변경과 감사 로그(`promotion.requested`/`promotion.responded`)를 `db.transaction` 안에서 함께 커밋 — 로그 저장 실패 시 변경도 롤백된다. `orderId`가 있으면 건별 로그, 없으면(발주 전 요청) orphan 로그 — 발주 건 미존재 시점의 협의를 허용하기 위한 의도적 예외.
- `listPromotions(db, {orderId?, itemId?, status?, limit?})` → `{items, truncated}` — 협의 목록 조회. 최신순 정렬, 기본 500건 상한(무필터 전체 반환 방지). 상한 초과 시 `truncated=true`로 잘림을 신호해 대기 건이 조용히 누락되지 않게 한다.

## 설계 결정

- 판정·가산분 검증은 순수 함수 — 엑셀 판정식과의 100% 일치 검증(수용 기준)을 단위 테스트로 재현하기 쉽게 DB와 분리.
- 역산 월평균은 이슈 #5의 `deriveSales`/`monthlyAvg`, 가용재고는 이슈 #4의 `getAvailableStock`을 그대로 사용한다.
- 프로모션 수락분을 가산분에 반영하는 것은 호출부(UI) 책임 — 수락 qty를 그대로 adjustment로 넣는 것이 아니라 담당자가 최종 확인 후 입력.
- 발주서 생성·`order_lines` 저장은 발주 생성 이슈에서 구현 — 본 이슈는 판정 근거 컬럼 구조와 판정 로직까지 (실DB 테스트로 `order_lines` 적재·집계 검증).
