# 발주 판정·가산분·프로모션 협의 (ORDERAUTO-6)

공고 핵심 규칙: "가용재고 + 기발주량 - (월평균 판매량 x 품목별 가산지수)가 음수면 발주 대상이고, 발주량은 최소발주수량 기준이다."
"담당자 수량 조정은 기준 수량 덮어쓰기가 아니라 가산분 별도 입력으로 한다. 최소발주수량·발주단위 검증은 유지한다."

## 판정식 (`lib/order-judgment.ts`)

`judge(input)` — 순수 함수:

- `balance = availableQty + openOrderQty − monthlyAvgSales × coefficient`
- `balance < 0` → `isTarget = true`
- `baseQty` = `max(minOrderQty, ceil(부족분 / orderUnit) × orderUnit)` — 발주량은 최소발주수량 기준, 부족분이 크면 발주단위로 올림.
- `finalQty = baseQty + adjustmentQty`, `lineAmount = finalQty × unitCost`
- 비대상이면 수량·금액 0. `balance`는 판정 근거로 `order_lines`에 그대로 보존한다(availableQty·openOrderQty·monthlyAvgSales·coefficient 컬럼).

## 가산분

`applyAdjustment(baseQty, adjustmentQty, {minOrderQty, orderUnit})` → `{finalQty, errors}`

- 기준 수량은 덮어쓰지 않고 가산분을 별도 합산 — `order_lines.base_qty`는 읽기 전용, `adjustment_qty` 별도 컬럼.
- 가산 후 수량도 최소발주수량 이상·발주단위 배수여야 한다. 위반 시 `errors` 반환 → 호출부가 저장 거부·화면 즉시 표시.
- 가산분은 정수만 허용(음수 가산도 가능하되 결과가 규칙을 만족해야 함).

## 기발주량

`getOpenOrderQty(db, itemId)` — `OPEN_ORDER_STATUSES`(확인~PI 대기, 즉 입고 완료 전) 상태 발주의 `order_lines.finalQty` 합계.
- `PI_RECEIVED` 이후는 입고 완료로 간주해 제외. `APPROVAL_REJECTED`도 전표는 이미 존재하므로 입고 전까지 기발주에 포함(실제 입고 여부는 별도 보정 — 반품/협의 이슈 #15에서 정교화).

## 프로모션 협의

공고의 "공장과 이메일로 협의" 중 프로모션 수량 반영을 시스템 내 협의로 대체:

- `requestPromotion(db, {orderId?, orderLineId?, itemId, requestedBy, qty, message})` — qty 양의 정수 검증, `requested` 상태로 저장. `orderId`를 직접 보관해 라인 재생성·삭제 후에도 발주 건 추적 가능.
- `respondPromotion(db, id, {respondedBy, accept, note})` — `requested` 상태에서만 `accepted`/`rejected`로 전이. 이미 응답한 건 재응답 불가.

## 설계 결정

- 판정·가산분 검증은 순수 함수 — 엑셀 판정식과의 100% 일치 검증(수용 기준)을 단위 테스트로 재현하기 쉽게 DB와 분리.
- 역산 월평균은 이슈 #5의 `deriveSales`/`monthlyAvg`, 가용재고는 이슈 #4의 `getAvailableStock`을 그대로 사용한다.
- 프로모션 수락분을 가산분에 반영하는 것은 호출부(UI) 책임 — 수락 qty를 그대로 adjustment로 넣는 것이 아니라 담당자가 최종 확인 후 입력.
