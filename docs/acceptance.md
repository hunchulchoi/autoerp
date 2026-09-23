# 수용·검수 기준 ↔ 테스트 매핑 (ORDERAUTO-16)

계획서「수용·검수 기준」7개 항목과 커버하는 테스트의 대응표.
`npm test`(vitest)가 전부를 돌린다 — DB 필요 테스트는 `DATABASE_URL`
없으면 skip된다.

## 기준별 커버리지

| # | 수용 기준 | 커버 테스트 |
|---|-----------|------------|
| 1 | 샘플 엑셀과 발주 대상·수량·판정 근거 100% 일치 | `order-judgment.test.ts` — `judge` 순수 함수가 공고 수식(가용+기발주−월평균×가산지수<0 → 대상, 발주량=MOQ)을 정수 스케일로 재현. 판정 근거(available/openOrder/monthlyAvg/coefficient)는 `order_lines`에 스냅샷 보존. 고객 샘플 엑셀 자체는 실연동 검증(#18)에서 대조 |
| 2 | 확인 전 전표 등록 불가 + 중복 발주번호 없음 | `e2e-flow.test.ts` "확인 전 전표 등록은 불가", `order-register.test.ts` — CONFIRMED 전 상태 거부, `nextOrderSeq` 원자 채번 + `order_no` 유니크, 동시 확인 경합 테스트 |
| 3 | 전표 등록 후 요청↔조회 필드 불일치 표시 | `order-verify.test.ts` — `compareSlipDto` 필드 대조, 불일치 시 `ERP_VERIFICATION_FAILED` + 사용자/로그 표시, `e2e-flow` 정상 대조 통과 |
| 4 | PDF 필수 필드·6열 품목표·7개 거래조건 | `order-pdf.test.ts` — `renderOrderPdf` 템플릿 검증, 페이지 초과 렌더 거부, 스냅샷/DB 라인 폴백 |
| 5 | 콜백 위변조·재전송 견딤 + 상태 조회 보완 | `approval-callback.test.ts` — HMAC·nonce·만료·approval_key 검증, 재전송 dedup, 재조회 대조 거부, stale attempt/event 게이트. `e2e-flow` 위변조 후 정당 콜백 수렴 |
| 6 | API 실패 후 중단 단계부터 재실행 + 부작용 중복 없음 | `order-register`(멱등키 재등록), `order-pdf`(PDF_GENERATE 보존), `approval-draft`(claim-row·리스·인계·고아 추적), `factory-mail`(claim 리스·회수·소유권 토큰), `retry.test.ts`, `external-call.test.ts` |
| 7 | 원가 권한·전송 암호화·감사 로그·백업/복구 | `permissions.test.ts`(원가 가시성), `external-call.test.ts`(응답 마스킹), `factory-mail.test.ts`(HMAC 링크), `pi-receive.test.ts`(전용 주소·발신자 인증·PDF 검증), `audit.test.ts`. 백업/복구 절차는 #17 운영 구성에서 문서화 |

## E2E 파이프라인 (`tests/e2e-flow.test.ts`)

한 건이 전 단계를 통과하는지 실DB+Mock 어댑터로 검증:

```
PENDING_CONFIRM ─confirmOrder→ CONFIRMED ─registerSlip→ ERP_REGISTERING
  ─verifySlip→ ERP_VERIFIED ─generateOrderPdf→ PDF_READY
  ─draftApproval(order)→ APPROVAL_DRAFTED ─callback complete→ MAIL_PENDING
  ─sendFactoryMail→ PI_WAITING ─ingestPiMail→ PI_RECEIVED
  ─draftApproval(pi_seal)→ SEAL_DRAFTED ─callback complete→ ADVANCE_SCHEDULED
     (선금액·요청일 원자 배정, 일 4건 분산)
  ─draftApproval(advance)→ ADVANCE_DRAFTED ─callback complete→ CLOSED
```

검증: 각 단계 상태 전이, 발주번호 형식, slipNo 보존, 선금 배정
(50,000×0.3=15,000, 승인일+7일), 파일 이력(order_pdf+pi), failedStep
잔류 없음, 감사 로그 완전성(order.confirmed·erp.*·pdf.generated·
mail.sent·pi.received·advance.scheduled·approval.* 3종).

## 회귀 방식

- 모든 모듈 테스트가 실DB(PostgreSQL) 트랜잭션·advisory 잠금·행 잠금을
  그대로 검증한다 — mock DB가 아니라 실제 동시성 경로를 커버.
- 결함 주입은 mock fetch/어댑터로 수행(POST 500·타임아웃·지연 응답·
  감사 실패 sentinel). 외부 부작용 없음이 `external_calls`·`mail_sends`·
  `approval_attempts` 행 수로 검증된다.
- 날짜 의존 테스트는 `Asia/Seoul` 기준일과 잔여 카운터 정리로 격리.

## 한계·후속

- 고객 제공 샘플 엑셀과의 100% 대조(기준 1)는 실제 데이터가 필요해
  #18 초기 연동 검증에서 수행한다.
- 백업/복구 리허설·장애 알림(기준 7 일부)은 #17 범위.
- UI 레벨 수용(권한 화면 등)은 별도 프런트 없이 라이브러리 수준으로 검증.
