# 재시도·관측성 기반 (ORDERAUTO-3)

외부 API(이카운트·하이웍스) 호출의 재시도 정책과 호출 이력 기록 기반.
공고 19(API 실패 시 멈춘 단계 보존·재실행)와 Mock 계약(correlationId/idempotencyKey 기록, rate-limit 백오프)에 대응.

## 재시도 (`lib/retry.ts`)

- `withRetry(fn, opts)` — 지수 백오프 + full jitter 래퍼. `maxAttempts`(기본 3), `baseDelayMs`(100), `maxDelayMs`(5000), `maxRetryAfterMs`(30s), `sleep`·`jitter` 주입 가능.
- `ExternalHttpError(status, retryAfterMs?)` — HTTP 실패 표현. 429의 `Retry-After`는 자체 백오프보다 우선하며 `maxRetryAfterMs`(기본 30초)까지 허용한다.
- `TimeoutError` — 네트워크 타임아웃. Node 내장 `fetch`의 `DOMException`(name `TimeoutError`/`AbortError`)도 재시도 대상으로 식별.
- `classifyError(e)` → `external_calls.result` 분류:
  - 401/403 → `auth_error`
  - 5xx → `http_5xx`
  - 기타 4xx → `http_4xx`
  - timeout/네트워크/기타 → `timeout` (스키마 enum에 범용 오류값이 없어 timeout에 기록; 실제 재시도 여부는 `isRetryable`이 별도 판단)
- `isRetryable(e)` — 429·5xx·timeout·알려진 네트워크 오류만 재시도. **4xx·인증 오류·프로그래밍 오류(TypeError 등)는 즉시 실패** (하이웍스 Mock 계약: invalid-token 시 자동 토큰 재발급 금지, 업무 중단·관리자 알림).
- `backoffDelay(attempt, base, max, retryAfter?, maxRetryAfter?)` — `base * 2^(attempt-1)` 상한 `max`. 자체 백오프에만 full jitter 적용(동시 장애 시 재시도 충돌 완화), 서버 지시 `Retry-After`에는 지터 없음.
- `onAttemptFailed` 훅이 던져도 삼켜서 원본 오류와 재시도 판단을 유지한다.

## 호출 기록 (`lib/external-call.ts`)

- `runExternalCall(db, meta, fn, retry)` — 외부 호출을 감싸 `external_calls` 테이블에 **각 시도를 별도 행**으로 기록.
  - 기록 항목: `orderId`, `provider`("ecount"|"hiworks"), `operation`, `correlationId`, `idempotencyKey`, `requestSummary`, `responseSummary`, `attempt`, `result`, `externalId`.
  - `meta.extractExternalId`로 성공 응답의 외부 식별자(slipNo·approvalId 등)를 `external_id`에 기록할 수 있다.
  - 성공 응답은 `summarize`로 축소 저장 — 민감 키(token·secret·password·session·authorization·credential·api_key·cert_key·approval_key·state·hmac·signature·base64·private_key 계열) 마스킹(`***`), 문자열 500자, 깊이 3, 키 20개, 배열 길이 표기로 제한. 중첩 원시값은 그대로 보존. 실패 기록의 `error` 메시지도 동일하게 축소한다. 문자열 안의 비밀도 스크럽한다 — `\uXXXX`·`\/` 이스케이프 정규화 후 Bearer·민감 `key=value`·URL(절대·상대·프로토콜 상대) 쿼리·userinfo·40자+ base64 블롭을 지운다.
  - **이력 기록 실패는 삼킨다**: 성공 기록이 재시도 범위 밖에서 실행되므로 DB 기록 실패가 외부 호출 재실행(비멱등 API 이중 실행)으로 이어지지 않는다. 실패 시 `console.warn`으로 남기며 기록 누락은 운영 감시(이슈 #16)에서 추적.
  - 최종 실패도 기록 후 호출부로 오류를 다시 던진다. 멈춘 단계 보존(`purchase_orders.failed_step`)과 해당 단계부터 재실행은 호출부 책임이다.
- 인증 오류(`auth_error`)는 재시도 없이 1행 기록 후 즉시 throw — 상위에서 작업 중단·알림 처리.

## 설계 결정

- 재시도 계층은 순수하게 유지: 세션 갱신·재로그인 같은 복구는 이카운트 어댑터(이슈 #7)의 책임.
- `field_mismatch` 결과값은 재조회 대조(이슈 #9)에서 사용 예정 — 재시도 계층에서는 발생하지 않는다.
- `Retry-After`가 `maxRetryAfterMs`(30s)를 넘으면 상한으로 잘라 재시도 — 레이트 리밋 쿨다운이 남아 재429를 받을 수 있으나 무제한 대기보다 시도 소진을 선택.
