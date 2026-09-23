# PI 명판 날인·선금 지급 요청 흐름

이슈: ORDERAUTO-14·15 — PI 수신 이후의 결재 2종(PI 명판 날인 → 선금 지급
요청), 선금 스케줄 계산, 일 4건 송금 한도 분산.

## 흐름

```
PI_RECEIVED ─기안(pi_seal)→ SEAL_DRAFTED → SEAL_IN_PROGRESS
        ↑____ 문서 취소·삭제 시 재기안 ____│
                                          ↓ 승인
                          ADVANCE_SCHEDULED (요청액·요청일 배정)
                                          ↓ 기안(advance)
              ADVANCE_DRAFTED → ADVANCE_IN_PROGRESS → 승인 → CLOSED
                                          ↘ 반려 → ADVANCE_REJECTED → CANCELED
                                          ↘ 취소·삭제 → ADVANCE_DRAFTED (재기안)
```

- **pi_seal 기안**(`draftApproval` docType `pi_seal`): `PI_RECEIVED`·
  `SEAL_DRAFTED`(재기안)에서 허용. 날인 대상 PI 파일(`order_files.kind="pi"`)
  첨부 필수 — 없이 기안하면 빈 날인 요청이 되므로 거부
- **advance 기안**(docType `advance`): `ADVANCE_SCHEDULED`·`ADVANCE_DRAFTED`
  에서 허용. 첨부 없음. `advanceAmount`·`advanceRequestDate`가 비어 있으면
  거부 — 날인 승인 시 배정되므로 정상 흐름에서는 항상 채워져 있다

## 선금 스케줄 계산 (`lib/approval-callback.ts`)

pi_seal `complete` 콜백이 재조회 대조를 통과해 주문이 `ADVANCE_SCHEDULED`로
전이되는 같은 트랜잭션에서 계산한다 — 전이와 배정이 원자적이라 중간에 끊겨도
"상태는 갔는데 금액이 없는" 건이 생기지 않는다.

- `advanceAmount` = `purchaseOrders.totalAmount` × `factories.advanceRatio`,
  통화 소수 둘째자리로 반올림(JS float 오차 방지). `totalAmount`가 없는 건은
  `orderLines.lineAmount` 합계로 폴백한다 — null로 두면 advance 기안 가드에
  걸려 선금 요청을 만들 수 없기 때문이다. 라인도 없으면 null이 남고
  기안 단계에서 걸러진다(빈 합계를 0원으로 배정하면 0원 기안이 생긴다)
- `advanceRequestDate` = 날인 승인 처리일 + `factories.advanceDays`를
  기준으로, **일 해외 송금 4건 한도를 넘지 않는 가장 빠른 날**로 분산한다.
  업무 기준일은 `Asia/Seoul`로 고정 — 서울 일자 문자열을 먼저 구한 뒤
  UTC 달력 연산으로 선금일을 더하므로 서버 TZ·DST에 관계없이 같은 날짜가
  나온다. "선금일"의 기준 시점(PI 접수일인지 날인 승인일인지)은
  공고에 명시가 없어 날인 승인일 기준으로 구현 — **고객 확인 필요 항목**
- `factories.advanceRatio`(0~1)·`advanceDays`(0 이상)는 입력 검증과 DB
  CHECK 제약 양쪽으로 강제한다 — 직접 SQL로 들어온 범위 밖 값도 차단
- 공장 행이 없으면( FK상 거의 불가능) 배정 없이 전이만 되고 콜백 감사
  detail에 `advanceSkipped: "no_factory"`가 남는다 — advance 기안 가드가
  걸러내므로 고착 건은 감사로 추적 가능하다
- 비율 0인 공장은 요청액 0·요청일 = 처리일로 배정된다(선금 불요 공장도
  흐름은 동일하게 CLOSED까지 진행)
- 배정 결과는 `advance.scheduled` 감사로 남고, 콜백 이벤트 감사 detail에도
  `advanceAmount`·`advanceRequestDate`가 실린다
- 전이를 건너뛴 경우(stale attempt·stale event·no path)에는 배정하지 않는다
  — 실제로 `ADVANCE_SCHEDULED`에 진입한 전이에만 귀속된다

## 요청일 분산 (일 4건 송금 한도, ORDERAUTO-15)

`allocateAdvanceDate`가 기준일(승인일+선금일)부터 하루씩 미뤄가며
`advance_request_dates` 일자 카운터를 원자적으로 하나 쓴다:

```sql
INSERT ... ON CONFLICT (request_date)
DO UPDATE SET used_count = used_count + 1
WHERE used_count < 4 RETURNING request_date
```

- 조건부 UPDATE가 원자적이라 서로 다른 발주 건의 동시 승인이 같은 날에
  4건을 초과해 배정되지 않는다 (주문 advisory 잠금은 건별이라 카운터가
  직렬화 지점)
- 슬롯 소비는 전이와 같은 트랜잭션 — 전이 롤백 시 슬롯도 함께 풀린다
- 재승인(날인 문서 취소→재기안→승인)은 이미 배정된 요청일을 재사용해
  슬롯을 추가로 먹지 않는다 — 단 그 일자의 카운터 행이 실제로 있을
  때만. 행이 없으면 배정 경로를 거치지 않은 값(수동 입력 등)이므로
  그 일자에 슬롯을 새로 잡아 카운터 정합을 회복한다
- 카운터는 DB CHECK(`0 ≤ used_count ≤ 4`)로도 보호된다 — 직접 SQL로
  들어온 초과치가 한도를 깨지 못한다
- 분산으로 미뤄지면 콜백 감사 detail에 `advanceRequestBase`(원래 기준일)가
  남아 기준→배정 이동을 추적할 수 있다
- 반려·취소로 사용하지 않게 된 슬롯은 반환하지 않는다 — 한도가 과도하게
  잡히는 방향(안전 쪽)이며 수동 정리 가능
- 수동 정리 절차: CANCELED 건이 배정된 일자의 카운터를 줄이려면
  `advance_request_dates.used_count`를 직접 감소시킨다. 어떤 건이
  어느 일자를 쓰는지는 `purchase_orders.advance_request_date`로 조회하고,
  CANCELED 건의 슬롯만 회수한다. 과거 일자 행은 쌓여도 해가 없다
  (배정은 기준일 이후만 탐색)

## 남은 것 (이후 이슈/실연동)

- 잔금 지급 이후 흐름은 공고상 범위 밖
