# 공장 메일 발송·PI 수신·보안 처리 (ORDERAUTO-13)

공고 요구 6: "공장 발주 메일을 보내고 이력을 남긴다. PI는 전용 수신
주소로 전달해 자동 접수하고 파일 직접 업로드도 제공한다."

## 메일 발송 — `sendFactoryMail(db, hiworks, orderId, opts)`

`MAIL_PENDING → MAIL_SENT` (`lib/factory-mail.ts`).

- **첨부 대신 링크**: 하이웍스 메일 API(Mock 계약 포함)는 `attachment`
  필드를 거부한다. 본문에 발주서 PDF의 **만료형 다운로드 링크**를 넣어
  보낸다 — `{baseUrl}/files/{fileId}?e={만료ms}&s={HMAC(fileId·만료)}`.
  `verifyDownloadLink`가 서명·만료를 검증한다(서빙 route가 호출).
  발급한 만료 시각은 `order_files.link_expires_at`에도 남긴다.
- **직렬화**: `(orderId, "order")` advisory 잠금 — 결재 콜백과 같은 키라
  승인 후 문서 취소(MAIL_PENDING→APPROVAL_DRAFTED)와 발송이 겹치지
  않는다. 상태 확인부터 POST·이력·전이까지 한 트랜잭션에서 끝내므로
  동시 발송 요청은 한 번만 나간다(패자는 MAIL_SENT를 보고 deduped 수렴).
  잠금 점유 상한은 `fetchTimeoutMs`(기본 15초).
- **수신자 거부**: Mock이 돌려주는 `invalid`/`rejected`/`failed` 목록이
  비어 있지 않으면 발송 실패로 본다.
- **실패**: `failedStep=MAIL_SEND` + `lastError`(마스킹) + `mail_sends`
  result=failed + `mail.failed` 감사. 재시도는 새 링크로 다시 보낸다.
- **결과 불명**: POST가 실패했어도 서버가 처리했을 수 있다 — 실패로
  기록·재시도하되 멱등키 `mail:{orderId}:{fileId}`를 실어 서버 측
  중복 흡수를 돕는다. POST 성공 후 기록 단계가 실패하면 catch가 성공
  이력·전이를 복구해 이중 발송을 막는다.

## PI 수신 — `lib/pi-receive.ts`

두 진입점이 같은 접수 코어(`acceptPiFile`)를 쓴다:

| 경로 | 함수 | 인증 |
|---|---|---|
| 직접 업로드 | `uploadPi(db, storage, orderId, file, {actorId})` | `order_manager` 역할 필수 |
| 전용 수신 주소 | `ingestPiMail(db, storage, mail, {piInbox})` | 수신지·발주번호·발신자 대조 |

### 보안 검사 (ingestPiMail 순서)

1. `to`가 전용 수신 주소와 다르면 `wrong_inbox` — 일반 메일함 유입 차단.
2. 제목→첨부 파일명 순으로 발주번호(`PO-코드-날짜-순번`) 추출. 없으면
   `no_order_no`(고아 감사), DB에 없으면 `unknown_order`(고아 감사).
3. 건 상태가 `PI_WAITING`/`PI_RECEIVED`가 아니면 `bad_status`.
4. `from`이 **그 건의 공장 `contactEmail`**과 다르면 `untrusted_sender` —
   발주번호를 알아도 제3자는 접수 불가.
5. `.pdf` 첨부만 대상. 없으면 `no_attachment`, 내용 검증 실패면
   `invalid_file`.

### 파일 판정 (`validatePiFile`)

- 확장자 `.pdf` + 매직바이트 `%PDF-` + 1KB 내 `%%EOF` 트레일러.
- 빈 파일·크기 상한(기본 10MB, `maxBytes`로 조정) 초과 거부.
- 파일명은 `sanitizePiFileName`이 경로 요소·제어문자·`..`를 제거하고
  120자로 자른다 — 저장 키는 `orders/{orderId}/pi-{uuid}-{name}`.

### 접수·중복

- 파일 저장 → `order_files(kind="pi")` 행 + 상태 전이 + `pi.received`
  감사(sha256·경로·발신자 포함)가 한 트랜잭션.
- `PI_WAITING → PI_RECEIVED`만 전이. `PI_RECEIVED` 건의 추가 파일은
  정정본으로 쌓이되 전이·중복 감사는 내용 해시로 흡수한다.
- **같은 내용(sha256) 재접수는 deduped** — 메일 재배달·중복 업로드가
  파일 행을 늘리지 않는다.

## 반환

```ts
{ accepted: true, orderId, fileId, fileName, transitioned, deduped? }
| { accepted: false, reason: wrong_inbox|no_order_no|unknown_order|
    untrusted_sender|bad_status|invalid_file|no_attachment|forbidden|not_found }
```

## 감사 로그

- `mail.sent` — 발송(수신자·링크 만료·fileId). `mail.failed` — 실패.
- `pi.received` — 접수(sha256·via·fileId·s3Key). `pi.rejected` — 거부
  (발주 연결 불가 시 orderId null 고아 감사).

## 남은 것 (후속 이슈)

- 실제 수신 인프라(DNS/MX 또는 inbound 메일 서비스의 MIME 파싱·base64
  디코딩)는 route/워커 몫 — 이 모듈은 디코딩된 메일 객체를 받는다.
- 악성코드 스캔(AV)은 파일 판정 외 별도 훅 — 운영 전환 시 스토리지
  앞단 스캔 서비스를 꽂는다.
- 다운로드 링크의 파일 서빙 route(verifyDownloadLink 호출)와 메일
  발송·수신 route 바인딩은 앱 진입점 작업.
- 발신자 검증은 공장 `contactEmail` 일치 기준 — 실 운영에서는 도메인
  인증(SPF/DKIM 결과)을 inbound 서비스에서 확인해 전달받는 편이 강하다.
