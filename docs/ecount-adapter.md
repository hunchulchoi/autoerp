# 이카운트 인증·세션·호출 제한 어댑터 (ORDERAUTO-7)

Mock 계약(`/mock/ecount`)과 실제 API를 같은 인터페이스로 호출하는 Port/Adapter.
공고 원칙: "앱은 실제 연동과 같은 Port/Adapter 인터페이스만 호출한다. 운영 전환 때 화면·도메인 서비스는 바꾸지 않고 어댑터와 인증 설정만 교체한다."

## `lib/ecount.ts` — `EcountAdapter`

```ts
new EcountAdapter({
  baseUrl,          // mock: http://localhost:PORT/mock/ecount
  companyId, userId, apiKey,
  zone?,            // 알려진 zone이면 /auth/zone 조회 생략
  fetchImpl?,       // 테스트 주입용
  sessionTtlMs?,    // 기본 30분
  retry?,           // withRetry 옵션 (백오프·Retry-After는 이슈 #3 로직)
}, db)
```

### 인증·세션

- `login()` — `POST /auth/zone`(zone 미지정 시) → `POST /auth/login` → `SESSION_ID`.
- 세션은 `sessionTtlMs` 안에서 캐시. 동시 요청은 진행 중인 로그인 Promise를 공유해 로그인이 한 번만 발생한다.
- 업무 호출은 `session_id` 쿼리 파라미터로 세션을 붙인다.

### 세션 만료

- **업무 호출**의 HTTP 401 또는 응답 본문 `error.code = SESSION_EXPIRED` → `SessionExpiredError`(`ExternalHttpError(401)` 상속 → `external_calls`에 `auth_error`로 기록).
- 어댑터는 세션을 버리고 재로그인 후 해당 호출을 **딱 1회** 재시도한다. 재시도도 만료면 그대로 실패 — 무한 재인증 금지.
- **멱등키 없는 POST는 자동 재시도하지 않는다** — 서버가 처리 후 401을 반환했을 가능성이 있어 재전송하면 전표 이중 등록 위험. 멱등 등록은 `idempotencyKey`를 반드시 넘겨야 한다(이슈 #8).
- 본문 만료 판별은 **모든 오류 응답**(401뿐 아니라 4xx/5xx 본문의 `SESSION_EXPIRED`도)에 적용한다.
- **auth 엔드포인트의 401은 자격증명 오류** — 세션 만료와 구분(명시 `isAuth` 플래그)해 재로그인 없이 즉시 중단한다.
- 세션 폐기는 "실패한 호출이 쓴 세션"과 캐시가 일치할 때만 — 동시 요청이 막 갱신한 새 세션을 늦게 도착한 만료 응답이 지우지 않는다. 재인증 재시도가 다시 만료되면 그 거부된 세션도 폐기한다.
- 본문 판별은 `error`/`Error`, `code`/`Code`, `message`/`Message` 케이스 모두 대응한다.
- TTL 만료 전 `sessionRefreshMarginMs`(기본 30초)부터 선제 갱신 — 전송 중 만료 방지.
- 로그인 실패 시 zone 캐시를 초기화해 다음 시도에서 재조회한다.
- 재인증 재시도는 `attemptOffset`으로 attempt를 이어서 기록한다(실패 attempt 1 → 재시도 attempt 2).
- 인증 갱신은 어댑터 소관(이슈 #3 결정): 재시도 레이어는 토큰 갱신을 모른다.

### 호출 제한·오류

- `429` → `ExternalHttpError`에 `retryAfterMs`(Retry-After 초/HTTP-date 파싱)를 실어 던진다. 실제 대기·재시도는 `withRetry`의 정책 — **`retryAfterMs`가 `maxRetryAfterMs`(기본 30s)를 넘으면 재시도하지 않고 실패**한다(일찍 재시도해 다시 429를 받고 시도 횟수를 소진하는 것 방지).
- `5xx`·네트워크 오류 → 재시도 가능. `4xx`(429 제외)·인증 오류 → 즉시 실패.
- 계약 위반 응답(zone·SESSION_ID 누락, JSON 파싱 실패) → `ExternalHttpError(502, nonRetryable)` — `http_5xx`로 기록하되 재타격하지 않는다.
- 오류 메시지에 `session_id` 등 쿼리를 포함하지 않는다 — 실패 기록에 세션이 평문으로 남는 것을 방지. 응답 본문은 JSON이면 객체로 `summarize`해 **민감 키(SESSION_ID·API_CERT_KEY 등) 마스킹** 후 오류 메시지에 포함한다.
- `baseUrl` 트레일링 슬래시는 정규화한다.
- 동적 조회한 `zone`은 인스턴스에 캐시 — 회사 zone은 불변이므로 재로그인마다 `/auth/zone`을 재조회하지 않는다.

### 관측성

- zone/login/업무 호출 전부 `external_calls`에 기록(provider=`ecount`, correlationId·idempotencyKey·attempt·result·externalId).
- 자격증명(`apiKey` 등)은 `requestSummary`에 넣지 않고, 세션 ID는 `SESSION_ID` 키로 반환해 응답 요약에서 마스킹된다.
- `post()`는 요청 본문을 `summarize`로 요약해 `request_summary.body`에 기록(감사 추적). `meta.extractExternalId`로 slipNo 등을 `external_id`에 적재한다.
- 로그인은 업무 호출의 `fn` 안에서 수행 — 로그인 실패도 업무 호출 레코드(`auth_error`)로 기록된다.
- 네트워크 예외 메시지에 URL의 세션 ID가 포함되면 기록 전 `***`로 레닥트한다.
- `SessionExpiredError.sessionId`는 비열거 프로퍼티 — 에러 직렬화(로그 수집기)에 평문으로 남지 않는다.

## 테스트 (`tests/ecount-adapter.test.ts`, 37개)

로그인 흐름·세션 캐시·TTL 만료 재로그인(마진·zone 캐시 재사용)·동시 로그인 1회·401/본문(파스칼·비401 오류·Message 필드) 만료 재로그인·재인증 상한·로그인 실패 즉시 중단(get 경유·업무 레코드 기록·재로그인 중 실패)·zone 생략·429 Retry-After·상한 초과 중단·429 소진·429→성공 재시도·인증 오류 무재시도·동시 만료 경쟁·attempt 이어서 기록·post 직렬화·멱등키 없는 POST 재시도 금지·external_id 적재·오류 본문·네트워크 예외·에러 객체 세션 레닥트·null 본문·비정상 JSON/필드 누락 nonRetryable·baseUrl 정규화 + `parseRetryAfter` 단위 테스트.

> `/mock/ecount` 서버 라우트 자체는 별도 이슈(#10 대역) — 본 이슈는 어댑터·인증·제한 기반만.

## 이후 이슈 연결

- 전표 등록·재조회(이슈 #8·#9)는 `adapter.post("/purchase-orders", …)`/`get`에 얹는다 — 본 이슈는 인증·세션·제한 기반만.
