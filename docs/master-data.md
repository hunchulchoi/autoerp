# 기준정보·창고 포함 기준 관리 (ORDERAUTO-4)

공고: "가산지수, 최소발주수량, 가용재고 포함 창고, 공장 정보를 기준정보로 관리한다."

## 검증 (`lib/master-data.ts`)

저장 전 서버 측 검증 함수 3종 — 위반 시 `Error` throw.

- `validateFactoryInput` — 코드 영문·숫자, 이름 필수(공백·비문자열 거부), `contactEmail` 형식, `advanceRatio` 0~1 유한수(공장별 선금 비율), `advanceDays` 0 이상 int4 정수(선금일).
- `validateWarehouseInput` — 코드 영문·숫자, 이름 필수, `includeInAvailable` strict boolean.
- `validateItemInput` — sku·이름 필수, `factoryId` UUID 형식, `coefficient`(가산지수) 양의 유한수, `minOrderQty`·`orderUnit` 1 이상 int4 정수, **`minOrderQty >= orderUnit`이며 `minOrderQty % orderUnit === 0`**(판정 수량이 항상 발주단위 정수배가 되도록 기준정보 단계에서 보장), `unitCost` 0 이상 유한수.

정수 필드는 PostgreSQL int4 상한(2,147,483,647)까지 검증한다.

## 가용재고 합산

`getAvailableStock(db, itemId, baseDate)` — `inventory_snapshots`를 `warehouses`와 조인해 **`include_in_available = true`인 창고의 재고만 합산**한다. 반품·불량 창고처럼 가용에서 제외할 창고는 플래그로 관리. `baseDate`는 실제 달력 날짜 검증(`formatOrderDate` 재사용).

## 데모 시드 (`scripts/seed.ts`, `npm run db:seed`)

공고의 합성 데이터 범위를 채우는 멱등 시드(유니크 키 upsert로 재실행 안전):

- 공장 2개 — `F001`(선금 30%·7일), `F002`(선금 50%·14일): 선금 분산 시연용으로 비율·일자를 다르게 설정.
- 창고 2개 — `WH01`(가용 포함), `WH02`(반품·불량, 가용 제외): 포함 기준 시연용.
- 사용자 3명 — `order_manager`/`sales`/`cost_admin` 역할별.
- 품목 12개 — F001 6종·F002 6종, 가산지수 0.8~1.5, MOQ/발주단위 다양화. 품목 입력은 `validateItemInput`을 통과해야 저장된다.
- 기준일(실행일, 로컬 날짜) 재고 스냅샷 — 데모 품목·WH01/WH02만 대상. 수량은 결정론적 공식(`(idx+1)*37 % 400` 등)이며 **충돌 시 기존값 보존**(`onConflictDoNothing`) — 재실행해도 판정 입력이 달라지지 않는다.

## 설계 결정

- 기준정보 변경이 발주 판정(이슈 #6)에 미치는 영향을 기준정보 단계에서 차단: MOQ가 발주단위 배수가 아니면 판정 수량과 영원히 정합하지 않으므로 등록 시점에 거부.
- 관리 UI(관리자 최소 화면)는 이슈 #16/#17 범위 — 여기서는 검증·조회 로직과 시드까지만.
