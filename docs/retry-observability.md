# 재시도·관측성 기반 (ORDERAUTO-3)

외부 API(이카운트·하이웍스) 호출의 재시도 정책과 호출 이력 기록 기반.
공고 19(API 실패 시 멈춘 단계 보존·재실행)와 Mock 계약(correlationId/idempotencyKey 기록, rate-limit 백오프)에 대응.

## 재시도 (`lib/retry.ts`)

- `withRetry(fn, opts)` — 지수 백오프 래퍼. `maxAttempts`(기본 3), `baseDelayMs`(100), `maxDelayMs`(5000), `sleep` 주입 가능.
- `ExternalHttpError(status, retryAfterMs?)` — HTTP 실패 표현. 429의 `Retry-After` 헤더 값은 백오프보다 우선한다.
- `TimeoutError` — 네트워크 타임아웃.
- `classifyError(e)` → `external_calls.result` 분류:
  - 401/403 → `auth_error`
  - 5xx → `http_5xx`
  - 기타 4xx → `http_4xx`
  - timeout/네트워크/기타 → `timeout`
- `isRetryable(e)` — 429·5xx·timeout·네트워크 오류만 재시도. **4xx와 인증 오류는 즉시 실패** (하이웍스 Mock 계약: invalid-token 시 자동 토큰 재발급 금지, 업무 중단·관리자 알림).
- `backoffDelay(attempt, base, max, retryAfter?)` — `base * 2^(attempt-1)`, 상한 `max`.

## 호출 기록 (`lib/external-call.ts`)

- `runExternalCall(db, meta, fn, retry)` — 외부 호출을 감싸 `external_calls` 테이블에 **각 시도를 별도 행**으로 기록.
  - 기록 항목: `orderId`, `provider`("ecount"|"hiworks"), `operation`, `correlationId`, `idempotencyKey`, `requestSummary`, `responseSummary`, `attempt`, `result`.
  - 성공 응답은 `summarize`로 최대 20개 키까지 축소 저장 (민감·대형 페이로드 방지).
  - 최종 실패도 기록 후 호출부로 오류를 다시 던진다. 멈춘 단계는 `purchase_orders.failed_step`으로 보존(이슈 #1 상태 모델) → 해당 단계부터 재실행.
- 인증 오류(`auth_error`)는 재시도 없이 1행 기록 후 즉시 throw — 상위에서 작업 중단·알림 처리.

## 설계 결정

- 재시도 계층은 순수하게 유지: 세션 갱신·재로그인 같은 복구는 이카운트 어댑터(이슈 #7)의 책임.
- `field_mismatch` 결과값은 재조회 대조(이슈 #9)에서 사용 예정 — 재시도 계층에서는 발생하지 않는다.
- `record` 실패(DB 장애) 시 재시도 루프가 깨질 수 있음 — 관측성 기록 실패가 업무를 막지 않도록 할지는 운영 단계(이슈 #16)에서 재검토.
