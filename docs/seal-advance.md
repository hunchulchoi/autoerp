# PI 명판 날인·선금 지급 요청 흐름

이슈: ORDERAUTO-14 — PI 수신 이후의 결재 2종(PI 명판 날인 → 선금 지급 요청)과
선금 스케줄 계산. 선금 요청일의 일 4건 송금 한도 분산은 ORDERAUTO-15 범위다.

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

- `advanceAmount` = `purchaseOrders.totalAmount` × `factories.advanceRatio`.
  `totalAmount`가 없으면 null로 두고 advance 기안 단계의 가드가 걸러낸다
- `advanceRequestDate` = 날인 승인 처리일(로컬 일자) + `factories.advanceDays`.
  "선금일"의 기준 시점(PI 접수일인지 날인 승인일인지)은 공고에 명시가 없어
  날인 승인일 기준으로 구현 — **고객 확인 필요 항목**
- 비율 0인 공장은 요청액 0·요청일 = 처리일로 배정된다(선금 불요 공장도
  흐름은 동일하게 CLOSED까지 진행)
- 배정 결과는 `advance.scheduled` 감사로 남고, 콜백 이벤트 감사 detail에도
  `advanceAmount`·`advanceRequestDate`가 실린다
- 전이를 건너뛴 경우(stale attempt·stale event·no path)에는 배정하지 않는다
  — 실제로 `ADVANCE_SCHEDULED`에 진입한 전이에만 귀속된다

## 남은 것 (이후 이슈/실연동)

- **요청일 분산(ORDERAUTO-15)**: 같은 날 해외 송금 요청 4건 한도 —
  `advance_request_dates` 카운터로 초과 일자는 다음 영업일로 밀어 배정한다.
  현재는 공장 선금일 그대로 배정
- 반품 보정·영업 협의 반영도 ORDERAUTO-15 범위
- 잔금 지급 이후 흐름은 공고상 범위 밖
