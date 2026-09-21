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

### 파일 보관

- `FileStorage` 포트(`put(key, body)`)로 저장소를 추상화 — 데모는
  `createLocalFileStorage(dir)`(로컬 디렉터리), 운영은 S3 어댑터로 교체.
- `order_files` 행(`kind=order_pdf`, `s3Key=orders/{orderId}/{orderNo}.pdf`,
  `fileName`)에 보관 — 건별 파일 이력. `linkExpiresAt`은 메일 링크 이슈에서 사용.

### `generateOrderPdf(db, storage, orderId, actorId?)`

1. `PDF_READY` + 파일 행이 있으면 기존 파일을 돌려준다(멱등·재생성 없음).
2. `ERP_VERIFIED`에서만 생성. `failedStep=PDF_GENERATE` 재실행은
   `step.retried` 감사.
3. 라인·창고는 ERP 검증을 통과한 `slipRequest` 스냅샷 기준(없으면 현재
   DB 재구성 — 레거시 호환).
4. 렌더 → `storage.put` → 한 트랜잭션에 상태 전이(`ERP_VERIFIED→PDF_READY`
   조건부) + `order_files` 행 + `pdf.generated` 감사. 동시 생성은 한 번만
   전이되고 패자는 기존 파일로 수렴.
5. 실패 → `failedStep=PDF_GENERATE` + `lastError` + `pdf.failed` 감사
   (조건부 UPDATE — 상태는 `ERP_VERIFIED` 유지, 재시도 가능).

## 스키마 변경

- `audit_logs.action` CHECK에 `pdf.failed` 추가 (마이그레이션 0005).

## 테스트 (`tests/order-pdf.test.ts`, 11개)

- `buildOrderPdfModel`: 양식 필드 수(5·6·7) 검증, 발주번호·라인 없음 거부.
- `renderOrderPdf`: 유효한 PDF 바이너리.
- `createLocalFileStorage`: 로컬 디렉터리 쓰기.
- `generateOrderPdf`(실DB): ERP_VERIFIED→PDF_READY+파일+감사, 잘못된 상태
  거부, 멱등 재호출, 저장 실패 시 PDF_GENERATE 보존·`pdf.failed`, 재실행
  성공+`step.retried`, 동시 생성 파일 1건.

## 이후 이슈 연결

- PDF_READY → APPROVAL_DRAFTED(발주 품의 기안, PDF 첨부)는 이슈 #11.
- 만료형 다운로드 링크(`order_files.linkExpiresAt`)는 메일 이슈 #13에서 사용.
