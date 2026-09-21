# 발주서 PDF 템플릿·파일 보관 (ORDERAUTO-10)

공고 요구: 서버에서 사무용 프로그램 설치 없이 PDF 발주서를 생성한다.
머리글 + 발주 정보 5개 필드 + 품목표 6개 열 + 거래조건 7개 항목.
PDF 1종을 생성해 발주 건에 연결하고, 건별 파일 이력을 남긴다.

## `lib/order-pdf.ts`

### 렌더링

- `pdfkit`(순수 JS, 네이티브 의존 없음) + `assets/fonts/NanumGothic.ttf`
  (OFL 라이선스 나눔고딕) 임베드로 한글 렌더 — 외부 프로그램 불필요.
- `buildOrderPdfModel(order, factory, warehouseCode, lines)`:
  공고 양식을 코드로 고정 —
  - 발주 정보 5개: 발주번호·발주일자·공급공장·납기요청일·합계금액
  - 품목표 6열: 품목코드·품명·수량·단가·금액·비고
  - 거래조건 7개: 결제통화·선금 비율·선금 요청·납품 창고·대금 지급·
    ERP 전표·특기사항
- `renderOrderPdf(model)` → `Buffer` (A4, `%PDF-` 시그니처 검증 테스트 포함).
- 표 렌더링은 행 단위로 결정적:
  - 행 높이 `ROW_H` 고정, 셀은 `lineBreak:false` + 열 폭 초과 시 `…` 말줄임 —
    행 겹침·열 넘침 방지.
  - 페이지 경계에서 행 전체가 안 들어가면 먼저 `addPage` — 한 품목의 열이
    두 페이지로 쪼개지지 않는다. 새 페이지에는 표 헤더를 다시 출력.
  - 섹션 시작(`section()`)과 각 항목마다 `doc.x`를 좌측 마진으로 명시 리셋 —
    표 마지막 셀의 x 좌표가 거래조건 출력 위치로 새지 않는다.

### 파일 보관

- `FileStorage` 포트(`put(key, body)`)로 저장소를 추상화 — 데모는
  `createLocalFileStorage(dir)`(로컬 디렉터리), 운영은 S3 어댑터로 교체.
- 저장 키는 시도별 불변: `orders/{orderId}/{uuid}-{orderNo}.pdf`.
  동시 생성의 패자가 승자가 연결한 파일을 덮어쓰지 않는다(패자 파일은
  미연결 고아로 남을 수 있음 — 데모에서 허용, 감사 로그로 추적).
- `order_files` 행(`kind=order_pdf`, `s3Key`, `fileName`)에 보관 —
  건별 파일 이력. `linkExpiresAt`은 메일 링크 이슈에서 사용.
- `order_files`에 부분 UNIQUE(`kind='order_pdf'`) — 발주서 PDF는 건당
  1종을 DB가 강제. `pi`/`other`는 다건 허용.

### `generateOrderPdf(db, storage, orderId, actorId?)`

1. `order_pdf` 파일 행이 이미 있으면(최신순 조회) 기존 파일을 돌려준다 —
   `PDF_READY`는 물론 `ERP_VERIFIED`+기존 파일 조합도 멱등(중복 생성 없음).
2. `ERP_VERIFIED` 또는 `PDF_READY`+파일 없음(커밋 직전 크래시의 깨진 건)에서
   생성. 그 외 상태는 거부. `failedStep=PDF_GENERATE` 재실행은
   `step.retried` 감사.
3. 라인·창고·납기·통화·금액은 ERP 검증을 통과한 `slipRequest` 스냅샷 기준
   (없으면 현재 DB 재구성 — 레거시 호환). 데이터 준비·검증도 실패 처리
   범위 안이라 조회·검증 오류도 `PDF_GENERATE`로 기록된다.
4. 렌더 → 시도별 불변 키로 `storage.put` → 한 트랜잭션에 상태 전이
   (`ERP_VERIFIED|PDF_READY → PDF_READY` 조건부) + `order_files` 행
   (`onConflictDoNothing` — 부분 UNIQUE로 동시·복구 중복 차단) +
   `pdf.generated` 감사. 동시 생성은 파일 1건만 연결되고 패자는 기존
   파일로 수렴.
5. 실패 → `failedStep=PDF_GENERATE` + `lastError` + `pdf.failed` 감사
   (조건부 UPDATE — 상태는 유지, 재시도 가능).

## 스키마 변경

- `audit_logs.action` CHECK에 `pdf.failed` 추가 (마이그레이션 0005).
- `order_files` 부분 UNIQUE `order_files_order_pdf_uniq` (마이그레이션 0006).

## 테스트 (`tests/order-pdf.test.ts`, 18개)

- `buildOrderPdfModel`: 양식 필드 수(5·6·7) 검증, 발주번호·라인 없음 거부.
- `renderOrderPdf`: 유효한 PDF 바이너리, 60행 다중 페이지 분할, 긴 품목명
  말줄임.
- `createLocalFileStorage`: 로컬 디렉터리 쓰기.
- `generateOrderPdf`(실DB): ERP_VERIFIED→PDF_READY+파일+감사, 잘못된 상태
  거부, 멱등 재호출, 저장 실패·데이터 준비 실패·부분 쓰기 실패 시
  PDF_GENERATE 보존+`pdf.failed`, 재실행 성공+`step.retried`, 지연 쓰기
  동시 생성 → 파일 1건·연결 파일 `%%EOF`까지 온전·두 호출 동일 키 수렴,
  `slipRequest` 스냅샷 경로(DB 라인 없이 생성), `ERP_VERIFIED`+기존 파일
  멱등, `PDF_READY`+파일 없음 복구 재생성.

## 이후 이슈 연결

- PDF_READY → APPROVAL_DRAFTED(발주 품의 기안, PDF 첨부)는 이슈 #11.
- 만료형 다운로드 링크(`order_files.linkExpiresAt`)는 메일 이슈 #13에서 사용.
