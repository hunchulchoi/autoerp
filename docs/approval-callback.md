# 결재 콜백·상태 재조회·알림 연동 (ORDERAUTO-12)

공고 요구: 하이웍스 문서 전이 시 `callback_url`로 오는 GET 콜백을 받아
검증하고, **콜백만으로 상태를 확정하지 않고** 문서 재조회(GET) 결과와
일치할 때만 업무 상태를 전이한다.

## Mock 콜백 계약

- 전이 시 `callback_url`에 GET — 쿼리: `office_id`, `approval_key`,
  `approval_id`, `approval_code`(이벤트명), `state`, `request_hash`.
- `approval_code` ∈ `progress | complete | rejected | canceled | deleted`
  — `db/schema.ts`의 `CALLBACK_EVENTS`.
- `GET /mock/hiworks/approval/documents/{approvalId}` → `{status: …}` —
  재조회 대조의 진실 소스.
- `POST /mock/hiworks/notify` — `user_list`·`message`·`link` 알림 기록.

## 처리 흐름 `handleApprovalCallback(db, hiworks, query, opts)`

1. **파라미터 형식** — `approval_id`·`approval_key`·`approval_code`·
   `state` 중 하나라도 없으면 `malformed_query`로 거부(고아 감사).
2. **state 검증** — `verifyApprovalState`: HMAC 상수시간 비교 → 형식 →
   만료. `malformed`/`hmac_mismatch`/`unconfigured`는 payload를 믿지
   않으므로 발주 연결 없이 고아 감사(`callback.rejected`)만 남긴다.
   `expired`는 서명이 맞으므로 payload의 orderId에 연결해 거부 기록.
3. **연결 확인 + 중복 차단** — `(orderId, docType)` advisory 잠금
   (draftApproval과 같은 키 — 기안 경로와 직렬화):
   - 시도 행 존재·`attempt.orderId === state.orderId`
   - `stateNonce === payload.nonce` (다른 시도·위조 nonce 차단)
   - `attempt.approvalId/approvalKey`가 콜백의 `approval_id`/`approval_key`와
     일치 (`link_mismatch`로 위조 연결 차단)
   - 기안 결과가 연결되지 않은 시도(claim만 커밋)의 콜백은 `no_document`
   - **`(attempt, event)` unique insert로 재전송 차단** — 한 기안에 복수
     이벤트가 오므로 nonce 1회 소비가 아니라 이벤트별 중복 차단.
     충돌 시 이미 처리된 것 → 멱등 성공(`deduped: true`) 반환.
   - 통과하면 `callback.received` 감사를 같은 트랜잭션에 기록.
4. **재조회 대조** — 잠금·트랜잭션 밖에서 `getDocument(approvalId)`:
   - `doc.status === approval_code`일 때만 진행.
   - **불일치**(`status_mismatch`): 이벤트 행을 지우고(나중에 도착할 진짜
     이벤트가 처리되도록) `callback.rejected` 감사 후 거부.
   - **GET 실패**: 재시도 가능 — 이벤트 행을 지우고, 주문 상태가 허용하면
     `failedStep=CALLBACK_VERIFY` + `lastError`(마스킹됨)를 남긴다.
     `{accepted:false, retryable:true}` — route는 5xx로 응답해 재전송 유도.
5. **전이** — 같은 advisory 잠금 아래:
   - 시도 상태는 원격 진실을 항상 반영(progress→in_progress,
     complete→approved, …). 단 이미 종결된 시도를 늦은 과거 이벤트가
     되돌리지 않게 상태 순위(drafted<in_progress<종결)가 오를 때만 갱신.
   - 주문 전이는 **최신 시도의 콜백만** 수행 — 재기안으로 버려진 옛
     문서의 이벤트는 시도 상태만 갱신하고 주문은 건드리지 않는다
     (`skipped: "stale_attempt"` 감사 상세).
   - 목표 상태로의 경로를 `transitionPath`(BFS)로 찾아 한 번에 수렴 —
     progress 유실 후 complete 도착이면 `APPROVAL_DRAFTED →
     APPROVAL_IN_PROGRESS → MAIL_PENDING`을 한 번에 적용.
   - 경로가 없으면(이미 지나온 상태·취소된 건) 전이 없이
     `skipped: "no_transition_path"`로 감사만 남긴다.
   - 전이 성공 시 잔존 `CALLBACK_VERIFY` 실패 마커를 해제한다.
   - 이벤트별 감사: `approval.submitted/completed/rejected/canceled/deleted`.
6. **알림** — 커밋 후 best-effort: `progress`를 제외한 결과 이벤트는
   `order_manager` 역할 전원에게 `POST /notify`(메시지에 문서 종류·
   발주번호·결과, 링크는 팝업 URL). 실패는 결과를 되돌리지 않고
   `external_calls` 이력에만 남는다.

## 이벤트 → 주문 상태 매핑

| docType | progress | complete | rejected | canceled/deleted |
|---|---|---|---|---|
| order | APPROVAL_IN_PROGRESS | MAIL_PENDING | APPROVAL_REJECTED | APPROVAL_DRAFTED(재기안) |
| pi_seal | SEAL_IN_PROGRESS | ADVANCE_SCHEDULED | SEAL_REJECTED | SEAL_DRAFTED |
| advance | ADVANCE_IN_PROGRESS | CLOSED | ADVANCE_REJECTED | ADVANCE_DRAFTED |

## 반환

```ts
{ accepted: true, event, orderId, attemptId, transitioned, deduped }
| { accepted: false, reason, retryable? }
```

`reason`: `malformed_query | unconfigured | malformed | hmac_mismatch |
expired | unknown_order | unknown_attempt | nonce_mismatch | no_document |
link_mismatch | bad_event | status_mismatch | refetch_failed`

## 스키마

`approval_callback_events`(0001): `(approval_attempt_id, event)` unique —
재전송 차단의 기준. `request_hash`·`payload`(state는 길이 요약만) 보관.

## 어댑터 추가

- `HiworksAdapter.notify(userIds, message, link, meta)` — `POST /notify`.
  요청 요약에는 수신자 건수만 남긴다(목록 원문 미기록).
- `order-state.ts` — `transitionPath(from, to)` BFS 헬퍼 추가.

## 감사 로그

- `callback.received` — 검증 통과한 콜백 수신.
- `callback.rejected` — 위변조·만료·연결 불일치·상태 불일치. 발주 연결
  불가 시 고아 감사(orderId null).
- `approval.*` — 이벤트별 결과. `skipped` 상세로 비전이 사유 기록.

## 남은 것 (후속 이슈)

- 실 하이웍스 콜백의 이벤트 필드명·코드 체계 확인 — `approval_code`에
  이벤트명이 오는 것은 Mock 계약이며 실 API 매핑은 어댑터에서 변환 필요.
- 콜백 HTTP route·인증 바인딩은 앱 진입점 작업 — 이 모듈은 검증된
  쿼리 객체를 받는 서비스다.
- `refetch_failed` 건의 재처리는 같은 콜백 재수신 또는 스케줄된
  재검증(#16 배치)이 담당한다.
