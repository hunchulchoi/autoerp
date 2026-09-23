# 재고 역산·판매 엑셀 대조 (ORDERAUTO-5)

공고: "일별 재고 증감으로 출고량을 역산해 월평균 판매량을 자동 집계하고, 월 1회 판매현황 엑셀 업로드와 대조해 차이를 표시한다."
또한 "창고별 재고로 반품을 관측하고 재고로 돌아오지 않는 품목을 구분해 판매량을 보정한다."

## 역산 모델 (`lib/sales.ts`)

- `computeOutbound(availSeriesList, excludedSeriesList)` — 순수 함수. **창고별** 일별 시계열 목록을 받는다.
  - 창고별로 먼저 delta를 계산한다 — 합산 후 delta를 취하면 같은 날 한 창고 증가·다른 창고 감소가 상쇄되어 반품·이동을 놓친다.
  - 출고 = 가용 포함 창고의 재고 감소분 합, 반품입고 = 가용 제외 창고(반품·불량)의 재고 증가분 합.
  - `netOutbound = max(0, 출고합계 − 반품입고합계)` — 재고로 돌아오지 않는 반품분을 판매량에서 보정(관측·표시 수준, 완전한 반품 보정은 MVP 범위 밖).
  - `gapDays` — 인접 스냅샷 날짜 공백 합계. 공백 구간의 증감은 관측 불가이므로 결과는 하한 추정이다.
- `monthlyAvg(netOutbound, days)` — `netOutbound / days * 30` 반올림. `days`는 from~to 경계 수(9/1~9/2 = 1).
- `deriveSales(db, itemId, from, to)` / `deriveSalesBatch(db, itemIds, from, to)` —
  - `from` 직전의 최신 스냅샷을 창고별 baseline으로 포함해 **월 경계 첫날 출고가 누락되지 않게** 한다.
  - `from > to` 거부. `observedDays`(기간 내 관측 일수)와 `incomplete`(공백 또는 관측 부족)를 함께 반환.
  - 배치 버전은 단일 쿼리로 전 품목 스냅샷을 읽어 N+1을 피한다.

## 판매 엑셀 업로드

- `parseSalesCsv(text)` — `sku,qty` CSV(헤더 행 생략 허용). 빈 수량·비정수·과학표기·필드 부족은 원본 행 번호와 함께 throw. 빈 입력 거부.
- `importSalesExcel(db, {fileName, periodMonth, uploadedBy, lines})` —
  - `periodMonth`는 `yyyy-MM`(01~12) 검증. 중복 sku·모르는 sku는 업로드 전체 거부.
  - `sales_imports` + `sales_import_lines`는 **트랜잭션**으로 저장.

## 대조

- `reconcileImport(db, importId, {from, to, threshold?})` —
  - 없는 importId는 `not found` 오류. 라인은 품목별로 합산해 대조(중복 라인 방어).
  - `excelQty` vs `derivedQty`(netOutbound), `diff`, `diffPct`, `flagged`(|diffPct| > threshold, 기본 10%), `incomplete`(역산 관측 불완전 표시).
  - `returnsObserved` — 가용 제외 창고로 들어와 재고로 돌아오지 않은 반품 관측량. 차이가 반품에서 비롯됐는지 구분해 보여준다(품목별 구분).
- `diffPct` — 엑셀 0이고 역산 있으면 `Infinity` (JSON 직렬화 시 null이 되므로 API 경계에서 처리 필요).

## 설계 결정

- 역산은 **가용 포함 창고**의 감소를 출고로, **제외 창고**의 증가를 반품으로 관측 — 이슈 #4의 창고 포함 기준 재사용.
- 엑셀 업로드는 데모에서 CSV 텍스트 — 실제 xlsx 파싱은 업로드 경계의 책임.
- 대조 결과는 저장하지 않고 계산해 반환 — 대조 시점의 최신 재고를 반영. 이력 필요 시 후속 이슈에서 스냅샷 테이블 검토.
- 역산 정확도는 일별 스냅샷 주기에 의존 — `incomplete` 플래그로 관측 한계를 화면에 표시할 수 있게 했다.
