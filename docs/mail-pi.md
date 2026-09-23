# 공장 메일 발송·PI 수신·보안 처리 (ORDERAUTO-13)

공고 요구 6: "공장 발주 메일을 보내고 이력을 남긴다. PI는 전용 수신
주소로 전달해 자동 접수하고 파일 직접 업로드도 제공한다."

## 메일 발송 — `sendFactoryMail(db, hiworks, orderId, opts)`

`MAIL_PENDING → MAIL_SENT → PI_WAITING` (`lib/factory-mail.ts`) —
발송 성공은 PI 수신 대기까지 원자적으로 진행해, 직후 도착하는 공장
회신이 바로 접수되게 한다(`MAIL_SENT` 잔여 건은 재호출 시 수렴).

- **첨부 대신 링크**: 하이웍스 메일 API(Mock 계약 포함)는 `attachment`
  필드를 거부한다. 본문에 발주서 PDF의 **만료형 다운로드 링크**를 넣어
  보낸다 — `{baseUrl}/files/{fileId}?e={만료ms}&s={HMAC(fileId·만료)}`.
  `verifyDownloadLink`가 서명·만료를 검증한다(서빙 route가 호출).
  발급한 만료 시각은 `order_files.link_expires_at`에도 남긴다.
- **본문에 전용 수신 주소**: "PI는 발주번호를 표기해 {piInbox}로" —
  본 메일 회신이 아니라 전용 주소행 메일만 `ingestPiMail`이 접수한다.
- **직렬화**: `(orderId, "order")` advisory 잠금 — 결재 콜백과 같은 키라
  승인 후 문서 취소(MAIL_PENDING→APPROVAL_DRAFTED)와 발송이 겹치지
  않는다. 상태 확인부터 POST·이력·전이까지 한 트랜잭션에서 끝내므로
  동시 발송 요청은 한 번만 나간다(패자는 발송 이력을 보고 deduped 수렴).
  잠금 점유 상한은 `fetchTimeoutMs`(기본 15초).
- **응답 판정**: Mock 계약은 수신자 목록을 돌려준다 —
  `sent`/`delivered`에 수신지가 있어야 성공. `invalid`/`rejected`/
  `failed`에 들어있거나 목록에 없으면 미발송 실패. 목록 필드가 하나도
  없는 200은 계약 위반(502, 재시도 무의미)으로 거부한다.
- **자동 재시도 없음**: 비멱등 발송 POST — 5xx·타임아웃은 서버가 보냈을
  수 있어 어댑터가 재전송하지 않는다(429만 재시도). 멱등키
  `mail:{orderId}:{fileId}`는 본문 `idempotency_key`에 실어 보낸다.
- **실패**: `failedStep=MAIL_SEND` + `lastError`(마스킹) + `mail_sends`
  result=failed + `mail.failed` 감사. 재시도는 새 링크로 다시 보낸다.
- **결과 불명**: POST가 실패했어도 서버가 처리했을 수 있다 — 실패로
  기록·재시도하되 POST 성공 후 기록 단계가 실패하면 catch가 성공
  이력·전이·파일 행의 링크 만료까지 복구해 이중 발송을 막는다.
  단, 결과 불명 실패의 재시도가 완전히 안전하려면 메일 서버가
  `idempotency_key`로 중복을 흡수해야 한다 — 키를 무시하는 서버에서는
  "서버가 보낸 뒤 5xx" + 재시도 조합이 공장에 두 통을 보낼 수 있다
  (비멱등 POST의 근본 한계, 결재 기안과 동일).

## PI 수신 — `lib/pi-receive.ts`

두 진입점이 같은 접수 코어(`acceptPiFile`)를 쓴다:

| 경로 | 함수 | 인증 |
|---|---|---|
| 직접 업로드 | `uploadPi(db, storage, orderId, file, {actorId})` | `actorId` 필수 — `order_manager` 역할만 |
| 전용 수신 주소 | `ingestPiMail(db, storage, mail, {piInbox})` | 수신지·발주번호·인증된 발신자 대조 |

### 보안 검사 (ingestPiMail 순서)

1. `to`가 전용 수신 주소와 다르면 `wrong_inbox` — 일반 메일함 유입 차단.
2. 제목→첨부 파일명 순으로 발주번호(`PO-코드-날짜-순번`) 추출. 없으면
   `no_order_no`(고아 감사), DB에 없으면 `unknown_order`(고아 감사).
3. 건 상태가 `PI_WAITING`/`PI_RECEIVED`가 아니면 `bad_status`.
4. `mail.fromVerified`(inbound 서비스의 SPF/DKIM 등 인증 결과)가
   true이고 `from`이 **그 건의 공장 `contactEmail`**과 일치해야 한다 —
   From 헤더 문자열은 위조 가능하므로 인증 없는 메일은 `untrusted_sender`.
5. `.pdf` 첨부만 대상. 없으면 `no_attachment`, 내용 검증 실패면
   `invalid_file`.

### 파일 판정 (`validatePiFile`)

- 확장자 `.pdf` + 매직바이트 `%PDF-` + 1KB 내 `%%EOF` 트레일러.
- 빈 파일·크기 상한(기본 10MB, `maxBytes`로 조정) 초과 거부.
- 파일명은 `sanitizePiFileName`이 경로 요소·제어문자·`..`를 제거하고
  120자로 자른다 — 저장 키는 `orders/{orderId}/pi-{uuid}-{name}`.

### 접수·중복

- 접수는 주문 행 `FOR UPDATE` 잠금 아래 한 트랜잭션 — 잠금 안에서 상태를
  **먼저** 재확인(그 사이 변경되면 중복이어도 `bad_status`), 그다음 중복
  검사, `order_files (kind="pi")` 행, 상태 전이, `pi.received` 감사
  (sha256·경로·발신자·fileId 포함)를 함께 커밋한다.
- `PI_WAITING → PI_RECEIVED`만 전이. `PI_RECEIVED` 건의 추가 파일은
  정정본으로 쌓인다.
- **같은 내용(sha256) 재접수는 deduped** — 메일 재배달·동시 중복
  업로드가 파일 행을 늘리지 않는다(행 잠금으로 직렬화하므로 동시
  요청도 안전). deduped 응답은 첫 접수 때 감사에 기록된 fileId를
  돌려준다.
- 트랜잭션이 롤백되면 `storage.put`한 객체를 `storage.delete`로 보상
  삭제한다 — 행 없는 고아 파일이 남지 않는다.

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
  디코딩·SPF/DKIM 판정)은 route/워커 몫 — 이 모듈은 디코딩·인증 결과가
  채워진(`fromVerified`) 메일 객체를 받는다. 인증 결과를 채우지 않는
  inbound 경계는 모든 메일이 거부된다.
- 악성코드 스캔(AV)은 파일 판정 외 별도 훅 — 운영 전환 시 스토리지
  앞단 스캔 서비스를 꽂는다.
- 다운로드 링크의 파일 서빙 route(verifyDownloadLink 호출)와 메일
  발송·수신 route 바인딩은 앱 진입점 작업.
