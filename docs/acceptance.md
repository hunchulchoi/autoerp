# 수용·검수 기준 ↔ 테스트 매핑 (ORDERAUTO-16)

계획서「수용·검수 기준」7개 항목과 커버하는 테스트의 대응표.
`npm test`(vitest)가 전부를 돌린다 — DB 필요 테스트는 `DATABASE_URL`
없으면 skip되므로 **수용 실행 시 반드시 PostgreSQL을 띄우고 `DATABASE_URL`을
지정해야 한다**(skip은 통과가 아니다).

각 행의 상태: ✅ 충족 / ◐ 부분(무엇이 남았는지 명시) / ❌ 미충족.

## 기준별 커버리지

| # | 수용 기준 | 상태 | 커버 테스트·근거 |
|---|-----------|------|------------------|
| 1 | 샘플 엑셀과 발주 대상·수량·판정 근거 100% 일치 | ◐ | `order-judgment.test.ts` — `judge` 순수 함수가 공고 수식(가용+기발주−월평균×가산지수<0 → 대상, 발주량=MOQ)을 정수 스케일로 재현하고 판정 근거를 `order_lines`에 스냅샷 보존. **고객 샘플 엑셀 자체와의 대조는 실제 데이터가 필요해 #18 초기 연동 검증에서 수행** — 현재는 수식 재현 수준 |
| 2 | 확인 전 전표 등록 불가 + 중복 발주번호 없음 | ✅ | `e2e-flow` — 확인 전 `registerSlip` 거부·발주번호 부재. `order-register.test.ts` — `nextOrderSeq` 원자 채번 + `order_no` 유니크 + 동시 확인 경합(중복 번호는 단위 테스트 범위) |
| 3 | 전표 등록 후 요청↔조회 필드 불일치 표시 | ✅ | `e2e-flow` "재조회한 전표 필드가 요청과 다르면" — Mock 저장값 변조 → `ERP_VERIFICATION_FAILED` + 불일치 상세 감사. `order-verify.test.ts` — `compareSlipDto` 필드 대조 단위 검증 |
| 4 | PDF 필수 필드·6열 품목표·7개 거래조건 | ✅ | `order-pdf.test.ts` — `renderOrderPdf` 템플릿·페이지 초과 렌더 거부·스냅샷/DB 라인 폴백. E2E는 파일 보관 이력까지 확인(본문 필드는 단위 테스트 범위) |
| 5 | 콜백 위변조·재전송 견딤 + 상태 조회 보완 | ✅ | `e2e-flow` — 위변조 콜백 거부(hmac_mismatch·orphan 감사) 후 정당 콜백 수렴. `approval-callback.test.ts` — HMAC·nonce·만료·approval_key 검증, **재전송 dedup·재조회 대조·stale 게이트는 단위 테스트 범위** |
| 6 | API 실패 후 중단 단계부터 재실행 + 부작용 중복 없음 | ◐ | `e2e-flow` — 전표 POST 결과 불명(서버 저장+500) → `failedStep=ERP_REGISTER` 보존 → 같은 멱등키 재실행 시 같은 slipNo 수렴·Mock 저장소에 전표 1건. 모듈별: `order-register`(멱등키), `order-pdf`(PDF_GENERATE 보존), `approval-draft`(claim-row·리스·인계·고아 추적), `factory-mail`(claim 리스·회수·소유권 토큰). **「부작용 중복 없음」은 Mock의 멱등키 흡수 계약 기준 — 실제 이카운트의 중복 수렴 동작은 #18 실연동에서 검증** |
| 7 | 원가 권한·전송 암호화·감사 로그·백업/복구 | ◐ | `permissions.test.ts`(원가 가시성), `audit.test.ts`+E2E(감사 완전성), `external-call.test.ts`(응답 마스킹), `factory-mail`(HMAC 링크), `pi-receive`(발신자 인증). **전송 구간 암호화(TLS)는 배포 인프라 속성이라 테스트로 검증 불가 — #17 운영 구성에서 HTTPS 강제로 문서화. 백업/복구 리허설도 #17** |

## E2E 파이프라인 (`tests/e2e-flow.test.ts`)

한 건이 전 단계를 통과하는지 실DB + **fetch 수준 Mock + 실제 어댑터**로 검증 —
어댑터의 인증·external_calls 기록·응답 파싱까지 실제 계약 경로를 탄다:

```
PENDING_CONFIRM ─confirmOrder→ CONFIRMED ─registerSlip→ ERP_REGISTERING
  ─verifySlip→ ERP_VERIFIED ─generateOrderPdf→ PDF_READY
  ─draftApproval(order)→ APPROVAL_DRAFTED ─callback complete→ MAIL_PENDING
  ─sendFactoryMail→ MAIL_SENT → PI_WAITING ─ingestPiMail→ PI_RECEIVED
  ─draftApproval(pi_seal)→ SEAL_DRAFTED ─callback complete→ ADVANCE_SCHEDULED
     (선금액·요청일 원자 배정, 일 4건 분산)
  ─draftApproval(advance)→ ADVANCE_DRAFTED ─callback complete→ CLOSED
```

Mock 계약 세부:
- **Hiworks**: 모든 경로에 `Authorization: Bearer` 필수(없으면 401).
  `POST /approval/documents` → 문서별 `approval_id` 발급·상태 추적,
  `GET /approval/documents/{id}` → 해당 문서의 현재 상태, `POST /mail/send`
  → `delivered`/`rejected` 수신자 목록, `POST /notify` → ok.
- **Ecount**: `POST /auth/zone`→ZONE, `POST /auth/login`→SESSION_ID,
  업무 경로는 `session_id` 필수(없으면 401). `POST /purchase-orders`는
  본문 `idempotencyKey` 기준으로 중복을 흡수해 재전송 시 같은 SLIP_NO를
  돌려준다. `GET /purchase-orders/{slipNo}` → POST 시점 저장본 반환.

E2E 시나리오: ① 전 단계 happy path(상태·파일·감사·선금 배정 범위 검증)
② 위변조 콜백 거부·정당 콜백 수렴 ③ 전표 결과 불명→중단 단계 재실행·
이중 전표 없음 ④ 저장 필드 불일치→검증 실패 정지→수정 후 재검증 통과.

## 회귀 방식

- 모든 모듈 테스트가 실DB(PostgreSQL) 트랜잭션·advisory 잠금·행 잠금을
  그대로 검증한다 — mock DB가 아니라 실제 동시성 경로를 커버.
- 결함 주입은 mock fetch로 수행(POST 500·타임아웃·지연 응답·감사 실패
  sentinel). 외부 부작용 없음이 `external_calls`·`mail_sends`·
  `approval_attempts` 행 수로 검증된다.
- 날짜 의존 테스트는 `Asia/Seoul` 기준일과 잔여 카운터 정리로 격리.

## 한계·후속

- 기준 1의 고객 샘플 엑셀 대조·기준 7의 TLS 강제·백업/복구 리허설은
  #17(운영 구성)·#18(실연동 검증) 범위 — 위 표의 ◐ 항목.
- UI 레벨 수용(권한 화면 등)은 별도 프런트 없이 라이브러리 수준으로 검증.
