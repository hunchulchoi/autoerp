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
- **claim → POST → finalize 2단계**: 발송은 커밋된 클레임 행으로
  직렬화한다. ① advisory 잠금(`(orderId, "order")` — 결재 콜백과 같은
  키) 아래 상태를 보고 `mail_sends result="sending"` 행을 커밋.
  ② 트랜잭션 밖에서 메일 POST. ③ 잠금 아래 finalize가 클레임을
  success/failed로 확정하고 전이·감사를 커밋. 클레임이 POST 전에
  커밋되므로 동시 호출은 `sending`을 보고 기다렸다가 결과로 수렴한다 —
  트랜잭션 롤백으로 잠금이 풀리는 공백에 재POST할 창이 없다.
- **클레임 회수**: finalize가 계속 실패하거나 호출자가 POST 중 죽으면
  `sending` 행이 남는다. `claimLeaseMs`(기본 60초 — hiworks
  fetchTimeoutMs+여유보다 길어야 함)가 지나면 다음 호출이 같은 행을
  회수해 **같은 멱등키**로 재POST한다 — 원래 호출이 실제로 발송을
  마쳤을 수 있기 때문이다. finalize는 최대 3회 재시도하고, 진행 중엔
  다른 호출이 100ms 폴링으로 기다린다.
- **소유권 가드**: 클레임의 `createdAt`이 소유 토큰이다 — 회수는
  `createdAt`을 갱신하므로, finalize는 행의 `createdAt`이 자기 클레임
  시각과 다르면 아무것도 기록하지 않는다. 회수당한 이전 소유자의 늦은
  결과가 새 소유자의 성공·실패 표시를 덮지 않는다.
- **응답 판정**: Mock 계약은 수신자 목록을 돌려준다 —
  `sent`/`delivered`에 수신지가 있어야 성공. `invalid`/`rejected`/
  `failed`에 들어있거나 목록에 없으면 미발송 실패. 목록 필드가 하나도
  없는 200은 계약 위반(502, 재시도 무의미)으로 거부한다.
- **자동 재시도 없음**: 비멱등 발송 POST — 5xx·타임아웃은 서버가 보냈을
  수 있어 어댑터가 재전송하지 않는다(429만 재시도). 멱등키
  `mail:{orderId}:{fileId}`는 본문 `idempotency_key`에 실어 보낸다.
- **실패**: finalize가 클레임을 result=failed로 확정하고
  `failedStep=MAIL_SEND` + `lastError`(마스킹) + `mail.failed` 감사를
  남긴다. 재시도는 새 클레임 행·새 링크로 다시 보낸다.
- **결과 불명**: POST가 실패했어도 서버가 처리했을 수 있다 — 실패로
  기록하고 다음 호출이 새 클레임으로 재시도한다. finalize 실패로
  sending이 남은 경우도 리스 만료 후 회수·재POST로 수렴한다 —
  그 전에 공장 PI가 도착하면 접수 측이 stale 클레임을 success로
  수렴시킨다(PI 도착 = 메일 도달의 증거).
  단, 결과 불명 실패의 재시도·회수가 완전히 안전하려면 메일 서버가
  `idempotency_key`로 중복을 흡수해야 한다 — 키를 무시하는 서버에서는
  "서버가 보낸 뒤 5xx" + 재시도/회수 조합이 공장에 두 통을 보낼 수
  있다(비멱등 POST의 근본 한계, 결재 기안과 동일).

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
3. `mail.fromVerified`(inbound 서비스의 SPF/DKIM 등 인증 결과)가
   true이고 `from`이 **그 건의 공장 `contactEmail`**과 일치해야 한다 —
   From 헤더 문자열은 위조 가능하므로 인증 없는 메일은 `untrusted_sender`.
   수신지·발신자 비교는 RFC5322 `표시이름 <주소>` 형태도 처리한다 —
   `addrList`가 인용 표시이름·주석을 제거한 뒤 모든 angle-addr(없으면
   쉼표 구분 bare 주소)을 소문자 정규화해 목록으로 비교한다. 인용된
   표시이름 안의 `<...>`는 비교에서 빠지므로 `"공장 <factory@x>"
   <attacker@y>` 같은 표시이름 스푸핑은 통과하지 못한다.
4. `.pdf` 첨부만 대상. 없으면 `no_attachment`, 내용 검증 실패면
   `invalid_file`.
5. 건 상태는 접수 트랜잭션의 잠금 안에서 판정한다 — `PI_WAITING`/
   `PI_RECEIVED`가 아니면 `bad_status`. 발송 POST는 트랜잭션 밖이라
   advisory 잠금만으로는 POST 도중 도착을 막지 못한다 — 대신
   `MAIL_PENDING`/`MAIL_SENT`에서 `sending` 클레임이 보이면 그 리스가
   끝날 때까지(`createdAt + claimLeaseMs`, 150ms 폴링) 기다렸다가
   finalize의 `PI_WAITING` 커밋을 보고 접수한다. `claimLeaseMs`는
   발송 측과 같은 값을 넘겨야 한다(기본 `DEFAULT_CLAIM_LEASE_MS` 60초).
   리스가 지난 stale 클레임은 **수렴 대상**이다 — 인증된 공장에서 PI가
   도착했다는 것 자체가 발주 메일 도달의 증거이므로, finalize를 잃은
   클레임을 success로 확정(`error`에 수렴 표시)하고 `PI_WAITING`을 거쳐
   접수를 진행한다(감사 detail에 `sendConverged: true`). 클레임이
   아예 없으면 `bad_status` — 발송이 실패해 `MAIL_PENDING`에 머문 건의
   PI는 거부된다.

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
  삭제한다 — `FileStorage.delete`는 필수 계약이라 삭제를 지원하지 않는
  어댑터는 타입 단계에서 걸러진다. 보상 삭제 자체가 실패하면
  `console.warn`으로 남겨 고아 객체를 추적한다(행 없는 파일이 남지
  않도록 운영 점검 대상).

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
