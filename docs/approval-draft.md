# 하이웍스 결재 3종 팝업 기안 (ORDERAUTO-11)

공고 요구: 전자결재 기안 3종 — **발주 품의**(`order`), **PI 명판 날인**(`pi_seal`),
**선금 지급 요청**(`advance`). 서버가 문서 본문·첨부를 만들어 기안 API로 보내고,
담당자는 돌아온 팝업 URL(`login_url`)을 열어 직접 상신한다. 자동 상신은 없다.

## 구성

- `lib/hiworks.ts` — `HiworksAdapter`: Port/Adapter. Mock(`/mock/hiworks`)과 실제
  API를 같은 인터페이스로 호출.
- `lib/approval-draft.ts` — 기안 서비스 + state payload 생성/검증 +
  문서 본문 빌더.
- `db/schema.ts` — `approval_attempts.popup_url`(0007)·`state_nonce`/
  `state_expires_at` NOT NULL(0008)·`lease_expires_at`(0009)·
  `lease_token`/`last_error`(0010) 추가,
  감사 액션 `approval.draft_failed`·`approval.draft_orphan` 추가.
- `lib/order-pdf.ts` — `FileStorage`에 `get(key)` 추가(기안 첨부용 읽기).

## 하이웍스 어댑터

- `draftDocument(input, meta)` → `POST {baseUrl}/approval/documents`
  - 요청: `form_id`, `subject`, `contents`, `callback_url`, `state`,
    `files[{name, content_type, base64}]`, 선택 `modify_flags`,
    `idempotency_key`(있을 때 — 서버가 지원하면 중복 기안 방지에 사용).
  - 응답: `approval_key`, `approval_id`, `login_url` →
    `{ approvalKey, approvalId, popupUrl }`로 매핑.
  - 응답에 식별자·URL이 빠지면(빈 문자열 포함) 계약 위반 —
    `nonRetryable` 502로 즉시 실패.
  - **재시도 제한**: 기안 POST는 비멱등 — 429(처리 전 거부)만 자동 재시도하고,
    5xx·타임아웃·네트워크 오류는 서버가 문서를 만들었을 수 있어 자동 재전송
    하지 않는다(이중 기안 방지). 실패는 `failedStep`으로 돌려보내고,
    담당자 재실행은 선커밋된 attempt 행을 같은 멱등키로 재개한다.
    `RetryOptions.onlyRetryIf`로 구현.
- 개별 HTTP 호출은 `fetchTimeoutMs`(기본 15초)로 제한 — 기안 호출은 DB
  트랜잭션·잠금 밖에서 일어나지만 느린 하이웍스 응답이 작업을 무한 점유하지
  않도록 상한을 둔다.
- `getDocument(approvalId, meta)` → `GET /approval/documents/{id}`
  — 콜백 값과 재조회 결과를 대조하는 #12에서 사용.
- 인증: `Authorization: Bearer`. 401/403은 `auth_error`로 분류되고 재시도·자동
  토큰 재발급 없음(공고 오류 시나리오 4 — 관리자 알림은 호출부·운영 경로 몫).
- 모든 호출은 `external_calls`에 `provider=hiworks`로 기록. 요청·응답 요약
  모두 `token|secret|password|session|authorization|credential|api[_-]?key|
  access[_-]?key|cert[_-]?key|approval[_-]?key|state|hmac|signature|base64|
  private[_-]?key`
  패턴을 포함하는 키(카멜케이스·접두 합성·하이픈 키 포함)를 `***`로
  마스킹한다 — state 서명·첨부 base64 원문·approval_key가 이력에 남지
  않는다. url·uri·link·href·redirect를 포함하는 키의 문자열 값은
  쿼리·프래그먼트를 먼저 잘라 경로만 남긴다(상대·프로토콜 상대 URL
  포함 — 토큰을 실은 콜백·로그인 URL 대비). 모든 문자열 값은 공통
  스크럽을 탄다 — `\uXXXX`·`\/` 이스케이프를 먼저 풀되 고정점까지
  반복해(`to\u005cu006ben` 같은 이중 이스케이프도 풀린다), 평문에 섞인
  인증 스킴 자격증명(`Bearer`·`Basic`·`Digest`·`Negotiate`·`OAuth`·
  `Token` 뒤의 토큰)은 `스킴 ***`로, 민감 `key=value`·`key: value`도
  `***`로 지우고, 절대·상대·프로토콜 상대 URL은 쿼리·프래그먼트를 자르고
  `user:pass@` 인증정보를 `***@`로 지운다. 민감 키 뒤의 중첩
  객체·배열(`token: {"v":"…"}`, 따옴표 붙은 키 `"token":{…}` 포함)은
  브래킷 균형을 맞춰 통째로 지우고, 구분자 없는 XML 태그
  (`<token>…</token>` — 안쪽에 태그가 중첩돼도)도 스크럽한다. 키 없이
  나타나는 40자 이상의
  base64 블롭도 `***`로 지운다 — 에러 본문에 첨부 원문·토큰 덩어리가
  실려도 남지 않게. 요청 요약에는 파일명만 기록한다.

## 기안 서비스 `draftApproval(db, storage, hiworks, orderId, docType, opts, actorId?)`

흐름은 **claim → 외부 호출 → finalize 3단계**로 나뉜다. 외부 호출은 DB
트랜잭션·advisory 잠금 밖에서 한다 — 잠금 안에서 HTTP를 기다리면 호출 기록
(`external_calls` insert)이 같은 풀의 다른 커넥션을 필요로 해 풀 고갈 데드락이
생긴다.

**① claim 트랜잭션** — 시도 행을 외부 호출 전에 커밋한다(재개 가능 단위):

1. `pg_advisory_xact_lock(hashtextextended(orderId:docType, 0))` — 동시 기안
   직렬화. 64비트 해시로 무관한 주문 간 충돌 대기를 줄인다.
2. 최신 시도 행 조회 — `approvalId`·`popupUrl`이 있고 상태가 `drafted`이며
   `stateExpiresAt`까지 여유(5분 버퍼, TTL 절반 상한)가 있으면 기존 기안을
   멱등 반환(`reused: true`). `in_progress`·`approved` 기안은 **state 만료와
   무관하게** 새 문서를 만들지 않고 그대로 반환한다(이미 결재선이 도는
   문서를 재기안하면 중복 결재다). 잔존 `failedStep`은 이때 정리한다.
   반려·취소·삭제된 문서와 **만료(임박) 기안**은 재기안한다(만료 state로
   상신되면 콜백이 `expired`로 거부된다). 이때 버려지는 기안의 고아
   추적은 이 시점이 아니라 새 문서 채택이 확정되는 finalize·수렴
   (`orphanAbandonedDocs`)에서 한다 — claim 시점에는 어떤 문서가
   채택될지 아직 모르기 때문이다(채택 실패 뒤 수렴·재시도 경로와
   일관되게 한 지점에서만 기록). 같은 approvalId의 고아 감사는
   중복하지 않는다.
   최신 시도가 pending이어도 이전 행에 채택 가능한 기안이 연결돼 있으면
   그 결과로 수렴한다 — 행 교체·인계 뒤에 이전 소유자의 늦은 응답이
   옛 행에 문서를 연결하는 경우를 최신 행만 보고 놓치지 않기 위함이다.
   "채택 가능"은 재사용 규칙과 같다 — 만료 임박(버퍼 이내) 문서는
   돌려줘도 상신 시 콜백이 거부되므로 수렴 대상이 아니다. 단 진행 중인
   최신 시도(리스 유효·유예 중)가 있으면 수렴보다 완료 대기가 우선이다 —
   진행 중 시도가 성공하면 그 새 문서가 채택되고 옛 문서는 고아가
   되므로, 채택될 문서를 미리 담당자에게 돌려주면 안 된다.
3. 리스 확인 — `approvalId` 없는 pending 시도의 `leaseExpiresAt`이 유효하면
   다른 호출이 지금 기안 HTTP를 치는 중이다. 리스가 막 지났어도
   `reclaimGraceMs`(기본 30초 — 부기 지연 흡수) 안이면 아직 진행 중으로
   본다. 잠금을 풀고 밖에서 그 시도의 완료를 폴링한 뒤 **다시 claim으로
   돌아간다** — 폴링에서 직접 결과를 반환하지 않는다. 재-claim의 재사용
   경로가 상태 전이 복구·감사 중복 방지까지 처리하기 때문이다. 형제가
   실패로 끝났으면(시도 행의 `lastError`) **같은 오류를 그대로 받는다** —
   원격 문서 생성 여부가 불명한 비멱등 POST를 대기자가 자동 재전송하지
   않는다. 멱등키를 무시하는 서버에서도 이중 기안을 막는 장치다.
   - 대기자는 기다린 시도의 id를 기억한다(`waitedAttemptId`). 폴링이
     "리스·유예 만료·오류 없음"을 본 뒤 재-claim 사이에 형제의 실패 마킹이
     커밋되는 창이 있으므로, 재-claim에서도 그 시도의 `lastError`를 다시
     확인해 발견하면 같은 오류로 끝낸다(자동 재전송 금지).
   - 리스+유예를 넘겨도 결과(`approvalId`·`lastError`)가 없으면 대기자는
     **"결과 불명" 오류로 끝난다** — 원격에 문서가 생겼을 수 있는 호출을
     재전송하지 않고, 실패 부기(`failedStep` 등)도 남기지 않는다(원 소유자
     책임). **새로 들어온** 호출(`waitedAttemptId` 없음)만 그 시도를
     명시적 재시도로 인계·재개한다.
   - 대기 중에 기다리던 행이 더 새 attempt로 **교체**돼도 같은 규칙이다 —
     대기자는 교체된 시도도 재개하지 않는다. 기다린 행은 삭제되지 않으므로
     재-claim에서 `waitedAttemptId`로 **옛 행을 직접 조회**해 그 `lastError`
     를 전파한다(최신 행만 보면 교체 뒤 커밋된 실패를 놓친다). 교체한 새
     시도가 리스 유효로 진행 중이어도 inflight 반환 전에 옛 행을 먼저
     확인한다 — 옛 행의 확정 실패가 새 시도의 "결과 불명"으로 덮이지
     않게 한다. 기다리던 문서가 연결된 뒤 종결(또는 만료 임박)돼
     재사용 판정에서 빠져도 대기자는 새 문서를 만들지 않고 오류로 끝낸다 —
     `waitedAttemptId`가 있으면 재사용 판정을 통과한 경우만 정상 진행하고
     그 외에는 무조건 던진다. 한 번 기다린 호출은 이 호출 안에서 어떤
     POST도 보내지 않는다.
   - 단, `lastError`가 이미 박힌 시도는 결과가 확정된 것이므로 유예 없이
     바로 재개할 수 있다.
4. 상태 확인 — 문서 종류별 허용 상태가 아니면 `InvalidTransitionError`:

   | docType  | 허용 상태                        | 성공 시 전이       | 실패 단계        |
   |----------|----------------------------------|--------------------|------------------|
   | order    | PDF_READY, APPROVAL_DRAFTED(재기안) | APPROVAL_DRAFTED   | APPROVAL_DRAFT   |
   | pi_seal  | PI_RECEIVED, SEAL_DRAFTED        | SEAL_DRAFTED       | SEAL_DRAFT       |
   | advance  | ADVANCE_SCHEDULED, ADVANCE_DRAFTED | ADVANCE_DRAFTED    | ADVANCE_DRAFT    |

5. 본문 준비 — 공장·라인을 읽어 문서 본문을 만든다. `order`는 `order_files`의
   `order_pdf`가 필수(없으면 실패로 기록). `pi_seal`도 날인 대상인 `pi`
   파일이 필수다 — 없이 기안하면 결재자가 볼 문서가 없는 빈 날인 요청이
   된다. `advance`는 첨부 없음. `advance`는 `advanceAmount`·
   `advanceRequestDate`가 없으면 본문이 빈 문서가 되므로 기안을 거부하고
   실패 단계를 남긴다. 파일 **읽기는 하지 않는다**(트랜잭션 안에서 I/O를
   하지 않는다).
6. 시도 행 확보 → **커밋**. 커밋됐지만 기안 결과(`approvalId`)가 없는
   미만료·리스 없음/만료 시도가 있으면(이전 호출이 claim 후 죽은 경우)
   새 행을 만들지 않고 그 행에 새 리스를 잡아 재개한다 — 리스가
   살아있는 행은 재개 대상이 아니다(inflight 판정과 의미가 겹치지 않게
   재개 조건 자체에도 `leaseExpiresAt` 없음·만료 조건을 둔다) — 멱등키도 그 `attemptNo`
   기반이라 동일하다. 새 시도는 `attemptId`(멱등키 해시 UUID)·`stateNonce`
   (멱등키 HMAC)·`stateExpiresAt`·`leaseExpiresAt`/`leaseToken`
   (기본 180초, `draftLeaseMs`)을 결정론적으로 만들어 커밋한다.
   `leaseToken`은 리스 소유자 식별자 — 리스 만료 후 다른 호출이 시도를
   인계받으면 토큰이 바뀌므로, 늦게 끝난 이전 호출이 인계된 리스를
   해제·덮어쓰지 못한다.
   - **요청 스냅샷**(`request_snapshot`): 새 시도는 외부 호출 전에 보낼
     요청 전체(제목·본문·양식 `formId`·콜백 URL·첨부의 저장 키와
     파일명)를 시도 행에 함께 저장한다. 재개·인계는 현재 주문 데이터로
     본문을 다시 빌드하지 않고 이 스냅샷을 그대로 보낸다 — 재시도
     사이에 주문 데이터·호출 설정이 바뀌어도 같은 멱등키·state로 다른
     요청이 나가는 것을 막는다(③a의 "같은 본문" 전제). 스냅샷이
     없거나 형식이 다른 옛 pending 행(마이그레이션 전 잔여·구형
     스냅샷·빈 문자열 필드)은 자동 재개하지 않고 새 시도를 만든다 —
     현재 데이터·설정을 옛 멱등키로 내면 같은 키에 다른 요청이
     실리기 때문이다. `fileRequired`인 문서(order·pi_seal)의 스냅샷에
     `file`이 없어도 같은 이유로 재개하지 않는다 — 새 시도가 현재
     데이터로 필수 첨부 검증을 다시 수행한다. `file` 키가 있는데
     `s3Key`·`fileName`이 비어 있는 깨진 첨부도 스냅샷 전체를 무효로
     한다 — `file:null`로 뭉개 재개하면 원래 첨부가 있던 요청과 같은
     멱등키에 첨부 없는 본문이 나간다. 첨부가 있는 스냅샷은
     해당 `order_files.kind`의 최신 행과 s3Key를 비교한다 — 재생성·
     삭제로 키가 달라졌으면 재개하지 않는다. 삭제된 키를 읽다 실패
     루프에 갇히거나 바뀐 주문에 옛 PDF가 올라가는 걸 막기 위해
     새 시도가 현재 파일로 다시 빌드·검증한다(같은 멱등키로 다른
     첨부를 보내지는 않는다 — 옛 키로는 보내지 않고 새 시도가
     새 멱등키를 받는다).

**② 외부 호출(잠금 없음)** — `storage.get`으로 첨부를 읽고
(`storageTimeoutMs`, 기본 30초 상한 — 리스 안에 무제한 대기를 두지 않고,
타임아웃 시 `AbortSignal`로 읽기를 취소해 저장소 자원을 놓는다)
`hiworks.draftDocument`를 보낸다. 커넥션을 점유하지 않으므로 호출 기록의
`external_calls` insert와 풀을 두고 상호 대기하지 않는다.

**③ finalize** — 두 개의 독립 트랜잭션으로 나눈다:

- **③a 연결 기록(독립 커밋)** — 자기 시도 행에 `approvalId`가 아직 NULL일
  때만 `approvalId/approvalKey/popupUrl`을 쓴다. 후속 전이·감사가 실패해
  롤백돼도 이 연결은 남는다 — 만들어진 원격 문서의 ID를 잃으면 고아를
  추적할 방법이 없어지기 때문이다. 리스 해제는 **자기 `leaseToken`이
  아직 유효하거나 자기 `approvalId`를 방금 쓴 경우**로 제한한다 — 리스
  만료 후 형제가 인계해 새 토큰으로 진행 중일 때 늦게 도착한 이 호출이
  그 리스를 해제하지 못한다.
  - 쓰기 자체는 토큰으로 막지 **않는다** — 같은 행을 재개한 형제의
    요청은 같은 state·멱등키·본문이므로 이전 소유자의 늦은 응답도 이
    attempt의 유효한 결과다(먼저 도착한 문서를 채택하고 나머지는 고아
    감사). 토큰으로 막으면 형제가 실패한 뒤 도착한 유일한 원격 문서까지
    고아가 돼 불필요한 재POST를 강제한다. 대신 연결에 성공한 행의
    `lastError`는 지운다 — 문서가 있는 시도는 실패가 아니다.
- **③b 수렴·전이 트랜잭션** — 다시 잠금을 잡고 최신 시도를 재검증한다:
  - 형제가 **같은 행**을 먼저 채웠으면(③a가 0행 갱신) 그 결과로
    수렴(`reused: true`) — 단 수렴 전에 claim의 재사용 경로와 같은
    전이·감사 복구를 실행한다. 채택자의 ③b가 롤백됐을 수 있어 전이·
    감사 없이 성공만 돌려주면 주문이 `allowedFrom`에 멈추기 때문이다.
    응답의 `approvalId`가 다르면(멱등키
    미지원 서버가 별도 문서를 만든 경우) `approval.draft_orphan` 감사를
    남긴다 — 같은 `approvalId`의 고아 감사가 이미 있으면 중복하지 않는다
    (다른 늦은 호출이 같은 문서를 다시 보고할 수 있다).
  - **더 새로운 시도**가 있으면: 완료됐으면(재사용·상신 가능) 같은
    복구를 거쳐 그 결과로 수렴한다 — 수렴(`finishReusedAttempt`) 안에서
    채택되지 않은 다른 행의 문서를 고아로 추적한다(우리 응답 문서가
    어느 행에도 없으면 별도 추적). 진행 중이면(`drafted`·무연결·
    `lastError` 없음) 리스 대기로 수렴 — 우리 응답 문서가 어느 행에도
    없으면 지금 고아로 추적하고, 우리 행에 살아있는 문서로 연결돼
    있으면 채택 가능성이 남아 있으니 행 단위 고아 판정은 뒤의
    재-claim으로 미룬다(나중에 채택될 문서를 "수동 취소 대상"으로 잘못
    남기지 않기 위함 — 채택 확정 시점에만 기록한다). 이 대기에 들어가면
    소유권 컨텍스트(claim의 `pastChecks`·`leaseToken`)를 비운다 — 대기
    중 발견된 형제의 `lastError`·"결과 불명"은 이 호출의 실패 부기
    대상이 아니다(부기는 형제 소유자 책임). 형제의 `lastError`는
    대기 루프가 던지지 않고 재-claim이 판정한다 — 옛 행에 연결된
    살아있는 문서가 있으면 그걸 먼저 수렴하기 위해서다. `lastError`가
    박힌 행은 이미 실패로 끝난 시도이므로 기다리지 않는다 — 그 경우
    우리 행에 살아있는 문서가 연결돼 있으면 그 결과로 수렴하고,
    없으면 버려진 문서를 고아로 추적하고 stale로 분류한다.
    채택 확정이 없는 고아 스캔(adoptedId=null)에서 "dead"는 **완전 만료**
    (stateExpiresAt 경과)뿐이다 — 만료 임박 문서는 사용자가 팝업에서
    상신해 in_progress로 채택될 수 있으므로 미리 "수동 취소 대상"으로
    찍지 않는다. 대기 종결 던지기(형제 실패 전파·결과 불명·종결 안내)는
    채택 경로 없이 끝나므로, catch가 잠금 아래 별도 트랜잭션으로 같은
    스캔을 한 번 실행한다 — 대기 중 완전 만료한 연결 문서의 추적이
    유실되지 않게.
  - 내 시도가 종결됐거나 `drafted`인 채 state가 만료됐으면 연결만 보존하고
    "재기안 필요" 오류. 원격 문서가 이미 있으므로 이 오류는 실패 단계를
    부기하지 않는다 — inflight 수렴과 마찬가지로 던지기 전에 소유권
    컨텍스트를 비운다. 주문에 남은 같은 단계의 `failedStep`·`lastError`는
    함께 지운다 — 성공한 기안이 있는 주문이 실패로 보이지 않게. 채택되지
    못한 채 죽은 문서(우리 응답 포함)는 이때 `orphanAbandonedDocs`로
    고아 추적한다 — 살아있는 다른 문서는 뒤 호출이 채택할 수 있어 제외.
    단 응답~finalize 사이에 콜백이 먼저 와 문서가 `in_progress`·`approved`가
    됐으면 state 만료와 무관하게 정상 완료로 처리한다(결재선이 도는 문서를
    실패로 던지면 부기가 성공을 덮는다).
  - 상태 전이는 `allowedFrom` 가드(`WHERE status IN (…)`)로 한다 —
    claim~finalize 사이에 취소·진행된 주문을 되돌리지 않는다. 전이를
    건너뛰어도 문서 연결과 `approval.drafted` 감사(`statusSkipped` 표시)는
    남는다.

반환: `{ attemptId, approvalId, approvalKey, popupUrl, reused }` — 호출부는
`popupUrl`을 담당자에게 보여준다.

### 실패·재시도

- 데이터 준비(claim) 실패는 시도 행 없이 롤백. 하이웍스 호출·finalize 실패는
  선커밋된 시도 행이 `approvalId` 없이 남는다 → 주문의 `failedStep`(종류별
  *_DRAFT)·`lastError` 보존 + `approval.draft_failed` 감사 로그.
  실패 기록은 **두 개의 독립 커밋**으로 나눈다 — ㉠에서 시도 행의
  `lastError`·리스 해제(모호성 마커, 대기자 전파용)와 주문 `failedStep`
  갱신을 먼저 커밋하고, ㉡에서 `approval.draft_failed` 감사를 기록한다.
  ㉡(감사 insert의 FK 위반 등)이 실패해 롤백돼도 ㉠의 마커는 남아 대기자가
  자동 재전송하지 않는다. 리스 해제·오류 기록은 `leaseToken` 일치 조건으로
  제한해 인계된 리스를 건드리지 않는다. 시도가 더 새 attempt로 교체됐거나
  같은 행이 타인에게 인계(토큰 불일치)됐으면 주문 실패 표시도 건너뛴다 —
  늦게 끝난 이전 소유자의 오류가 인계 호출이 남긴 최신 결과를 덮지 않게
  한다(시도 행과 주문의 실패 정보가 어긋나지 않게). ㉡도 같은 소유권
  게이트를 적용한다 — 이전 소유자의 늦은 실패 감사가 같은 `attemptId`로
  남으면 최신 소유자의 유실 감사 복구가 중복 검사에 막히기 때문이다.
  ㉠은 리스 만료(`leaseExpiresAt=null`)만 기록하고 `leaseToken`은 지우지
  않는다 — 남은 토큰이 ㉡의 소유권 증거다. 같은 오류 문자열로는 이전
  소유자와 구분할 수 없으므로 ㉡은 토큰+마커 일치를 둘 다 요구한다.
  시도 행을 만들지 못한 채 끝난 실패(입력·첨부 검증 단계)는 소유권
  증거가 없어 최신성을 증명할 수 없다 — 최신 시도에 이미 확정된
  `lastError`가 있으면 주문 실패 표시를 덮지 않는다(감사는 ㉡이 남긴다).
  상태는 진입 상태 그대로. 영속화되는 오류 문장(주문 `lastError`,
  감사 `error`)은 `external_calls` 요약과 같은 스크럽을 거친다 —
  외부 응답·SDK 오류에 실린 토큰·서명·presigned URL이 평문으로
  남지 않게 한다.
  - ㉡이 유실된 채 끝난 시도(마커만 남음)를 다음 호출이 재개할 때는 누락된
    `approval.draft_failed`를 `recovered: true`로 보충한다. 감사 중복
    검사는 `attemptId+error` 기준 — 같은 시도의 연속 실패(다른 오류)는
    각각 감사로 남는다.
  - catch에서 살아있는 기안(③a 연결 완료)으로 수렴해 성공을 돌려줄 때도
    claim의 재사용 경로와 같은 전이·감사 복구를 잠금 아래에서 실행한다 —
    ③b만 롤백된 건을 성공 반환만으로 끝내면 주문이 `allowedFrom`에 멈추고
    뒤따르는 콜백 전이도 가드에 막힌다. 복구 자체가 실패해도 결과는
    돌려준다(다음 호출이 다시 복구한다).
  - 대기자가 받는 "결과 불명" 오류는 부기 없이 끝난다 — 원격 결과 책임은
    원 소유자에게 있어 대기자가 `failedStep`을 남기면 안 된다.
- 실패 표시는 **같은 advisory 잠금 아래**에서 판단·기록한다 — 진행 중인 다른
  기안 호출의 커밋을 기다린 뒤, 채택 가능한 기안이 없을 때만 단다.
  채택 가능 판정 = 재사용(`isReusableAttempt` — `approvalId`·`popupUrl`이
  있고 `drafted`/`in_progress`이며 state 만료까지 버퍼 이상 남음) 또는
  상신(`isSubmittedAttempt` — `in_progress`/`approved`는 state 만료 무관).
  만료된·만료 임박 drafted 기안은 억제하지 않는다(돌려줘도 그 콜백은
  어차피 거부된다). 최신 행만 보지 않고 전
  시도 행을 스캔한다 — 최신 행이 pending인 사이에 이전 소유자의 늦은
  응답이 옛 행에 문서를 연결한 경우를 놓치면 실패 표시가 성공 건을
  덮는다. 채택 가능한 기안을 발견하면 실패를
  기록하지 않고 그 기안 결과를 호출자에게 반환한다(내 요청이 실패해도
  형제 요청이 완료한 건). 이때 주문에 남은 같은 단계의 `failedStep`도 함께
  지우고, 문서 없이 끝난 우리 claim 행의 리스(토큰 일치·미연결 행 한정)도
  해제한다 — 리스를 쥔 빈 행이 남으면 뒤 호출들이 죽은 시도를 inflight로
  보고 리스 만료까지 기다린다. 마킹 자체가
  실패해도 원본 오류는 반드시 호출자에게 전달한다.
- 재실행은 선커밋된 시도 행을 **같은 멱등키·같은 state(nonce·만료 포함)로
  재개**한다 — 하이웍스가 `idempotency_key`로 중복 제거해 기존 문서를
  돌려줘도 그 문서의 콜백 state가 이 행과 일치한다. 만료·만료 임박(버퍼
  이내)한 pending 시도만 새 attemptNo로 넘긴다. 재개 전에 그 시도의
  `approval.drafted`/`approval.draft_failed` 감사가 유실됐으면
  `recovered: true`로 보충한다(이전 호출의 ③b/㉡이 롤백된 경우).
- 멱등키는 결정론적(`approval-draft-{orderId}-{docType}-{attemptNo}`)으로
  본문에 실어낸다. 시도 행 선커밋으로 expiresAt까지 보존되므로 재시도
  state가 바이트 단위로 동일하다.
- 리스가 정상 동작하는 한 같은 시도의 POST는 한 번만 나간다. 남은 고아
  경로: 호출이 리스(기본 180초 — fetchTimeout×재시도+Retry-After 대기+
  첨부 읽기를 커버)보다 오래 걸려 형제가 인계받은 경우, 또는 서버가
  문서를 만들고도 응답을 유실한 경우 — 이 때 만들어진 문서는 시도 행의
  `approvalId` 또는 `approval.draft_orphan` 감사로 추적된다.
  - **한계**: 응답 유실(문서 생성 후 5xx·타임아웃) 뒤의 재개는 같은
    멱등키로 POST를 다시 보낸다. 서버가 `idempotency_key`를 무시하면
    원격에 문서가 2개 생길 수 있고, 첫 문서의 ID는 응답이 없어 어떤
    행·감사에도 남지 않는다 — "응답 유실"과 "미도달"을 구분할 수 없는
    비멱등 POST의 근본 한계다. 같은 키·같은 스냅샷 재전송이 최선의
    중복 억제이며, 운영 연동 시 서버측 `idempotency_key` 중복 제거 지원
    여부를 반드시 확인한다.

### 동시성

- advisory 잠금으로 claim·finalize를 각각 직렬화하고, `leaseExpiresAt` 리스가
  진행 중인 외부 호출 구간을 보호한다 — 패자는 재개하지 않고 완료를 폴링해
  같은 기안으로 수렴한다. 멱등키를 무시하는 서버에서도 POST는 한 번만 나간다.
- 리스 소유권은 `leaseToken`으로 확인한다 — 리스 만료 후 인계된 시도를
  이전 호출이 해제·오류 기록하지 못한다.
- 리스는 finalize·실패 마킹에서 해제한다 — 호출 실패 직후 재시도가 리스
  만료(기본 180초)를 기다리지 않는다. 호출 프로세스가 통째로 죽은 경우만
  리스 만료까지 기다렸다가 재개한다.
- 행 잠금(FOR UPDATE)을 쓰지 않는 이유: 기안 호출 기록(`external_calls` insert)
  이 다른 커넥션에서 `purchase_orders` FK의 FOR KEY SHARE를 요구해 데드락된다.
- HTTP 호출 동안에는 잠금도 DB 커넥션도 잡지 않는다 — 잠금 안에서 HTTP를
  기다리면 호출 기록이 필요한 두 번째 커넥션과 풀 고갈 데드락이 생긴다
  (실제로 재현됨).

## state payload (콜백 위변조 방지)

기안 전에 만드는 JSON 문자열 — 하이웍스가 콜백에 그대로 돌려준다:

```json
{ "orderId": "…", "attemptId": "uuid(멱등키 해시)", "nonce": "hex(멱등키 HMAC)",
  "expiresAt": "ISO", "hmac": "hex" }
```

`hmac = HMAC_SHA256("{orderId}.{attemptId}.{nonce}.{expiresAt}", stateSecret)`.

- `buildApprovalState(payload, secret)` — 생성. 빈 비밀키는 `draftApproval`
  진입부와 `signState` 모두에서 거부한다.
- `verifyApprovalState(state, secret, now)` — `{valid, reason?, payload?}`.
  HMAC 상수시간 비교(timingSafeEqual)·만료·형식을 검사한다.
  `hmac_mismatch`/`malformed`일 때는 payload를 돌려주지 않는다 — 위변조된
  값이 콜백 처리에 흘러들지 않게 한다(만료는 서명이 맞으므로 payload 허용).
  비밀키 미설정(빈 값)이면 `unconfigured`로 어떤 state도 통과시키지 않는다 —
  빈 키로 서명된 위조 state가 검증을 통과하는 것을 막는다.
- nonce·만료는 `approval_attempts.stateNonce/stateExpiresAt`에 보관.
  콜백 처리(#12)는 여기에 더해 nonce 일회성 사용·approval_key 연결·
  문서 재조회 대조까지 검증해야 한다 — 콜백만으로 상태를 확정하지 않는다.

## 설정

```ts
{
  callbackUrl: "…/api/approval/callback", // Mock이 전이 콜백을 보낼 주소
  stateSecret: "…",                       // 서버 비밀키(.env, 커밋 금지)
  formIds: { order: "…", pi_seal: "…", advance: "…" }, // 고객 제공 양식 ID
  stateTtlMs: 24 * 60 * 60_000,           // 기본 24h
  draftLeaseMs: 180_000,                  // 진행 중 호출 리스 — 기안 HTTP 최대
                                        // 시간(fetchTimeout×재시도+Retry-After
                                        // +첨부 읽기, 최악 ~135초)보다 길게.
                                        // 0 이하는 설정 오류로 거부(즉시 만료된
                                        // 시도를 형제가 재인계해 이중 기안이 된다)
  reclaimGraceMs: 30_000,                 // 리스 만료 직후에도 완료 부기 중일 수
                                        // 있는 유예 — 지나야 인계·결과 불명 판정
  storageTimeoutMs: 30_000,               // 첨부 읽기 상한
}
```

## 감사 로그

- `approval.drafted` — docType·attemptId·attemptNo·approvalId
  (+`statusSkipped`: 주문이 허용 상태를 이미 벗어나 전이를 건너뛴 경우,
  +`recovered`: 이전 호출 롤백으로 유실된 것을 재개 경로가 보충한 경우).
  같은 attemptId의 감사가 이미 있으면 중복하지 않는다.
- `approval.draft_failed` — docType·step·attemptId·error(500자 절단)
  (+`recovered`: ㉡ 유실분 보충).
- `approval.draft_orphan` — 동시 기안 경쟁의 패자 응답. 로컬 결과로 채택되지
  못하고 하이웍스에만 남은 문서의 approvalId를 기록한다(운영 취소 대상).
  같은 approvalId의 고아 감사는 중복하지 않는다.
- `step.retried` — 같은 실패 단계 재실행.

## 남은 것 (후속 이슈)

- ~~콜백 수신 검증·상태 재조회 대조·nonce 일회성 소비~~ → #12에서 구현
  (`docs/approval-callback.md` — (시도, 이벤트) unique 재전송 차단).
- 공장 메일 발송·만료형 다운로드 링크(#13).
- invalid-token 시 관리자 알림 경로는 운영 알림(#16)과 함께 연결.
