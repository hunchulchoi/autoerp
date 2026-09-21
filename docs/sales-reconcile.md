# 재고 역산·판매 엑셀 대조 (ORDERAUTO-5)

공고: "일별 재고 증감으로 출고량을 역산해 월평균 판매량을 자동 집계하고, 월 1회 판매현황 엑셀 업로드와 대조해 차이를 표시한다."
또한 "창고별 재고로 반품을 관측하고 재고로 돌아오지 않는 품목을 구분해 판매량을 보정한다."

## 역산 모델 (`lib/sales.ts`)

- `computeOutbound(availSeries, excludedSeries)` — 순수 함수.
  - 출고(t) = `max(0, 가용창고 재고(t-1) − 가용창고 재고(t))` — 재고 증가(입고)는 출고로 세지 않는다.
  - 반품입고(t) = `max(0, 제외창고 재고(t) − 제외창고 재고(t-1))` — 반품·불량 창고(WH02 등 `include_in_available=false`)로 들어오는 물량을 반품으로 관측.
  - `netOutbound = max(0, 출고합계 − 반품입고합계)` — 재고로 돌아오지 않는 반품분을 판매량에서 보정. (공고는 "관측·예외 표시 수준" 요구 — 완전한 반품 보정은 MVP 범위 밖)
  - 입력 시계열은 날짜 순 정렬 후 연속 구간만 계산.
- `monthlyAvg(netOutbound, days)` — `netOutbound / days * 30` 반올림.
- `deriveSales(db, itemId, from, to)` — DB에서 창고 구분별 일별 합계 시계열을 만들어 `computeOutbound` 실행. `{outboundRaw, returnsObserved, netOutbound, days, monthlyAvg}` 반환. 날짜는 실제 달력 검증.

## 판매 엑셀 업로드

- `parseSalesCsv(text)` — `sku,qty` CSV 파싱(헤더 행 생략 허용). 행별 오류(수량 비정수·음수·필드 부족)는 행 번호와 함께 throw. 빈 입력 거부.
- `importSalesExcel(db, {fileName, periodMonth, uploadedBy, lines})` —
  - `periodMonth`는 `yyyy-MM` 검증.
  - 모든 sku를 `items`에서 조회해 **모르는 sku가 하나라도 있으면 업로드 전체 거부**.
  - `sales_imports` + `sales_import_lines` 저장(라인 실패 시 헤더 롤백).

## 대조

- `reconcileImport(db, importId, {from, to, threshold?})` — 라인별로:
  - `excelQty`(엑셀) vs `derivedQty`(역산 netOutbound)
  - `diff`, `diffPct = (역산−엑셀)/엑셀` (엑셀 0이고 역산 있으면 `Infinity`)
  - `flagged = |diffPct| > threshold`(기본 10%) — 화면에서 차이 표시용 플래그.
- `diffPct` 함수는 순수 함수로 단위 테스트됨.

## 설계 결정

- 역산은 **가용 포함 창고** 기준으로 출고를 보고, **제외 창고 증가분**을 반품으로 관측 — 이슈 #4의 창고 포함 기준을 그대로 재사용.
- 엑셀 업로드는 데모에서 CSV 텍스트로 받는다 — 실제 xlsx 파싱은 업로드 경계(UI/API)의 책임이며 도메인 로직은 행 배열만 다룬다.
- 대조 결과는 저장하지 않고 계산해서 반환 — 대조 시점의 최신 재고를 항상 반영. (이력이 필요하면 후속 이슈에서 스냅샷 테이블 추가 검토)
