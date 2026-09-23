# 초기 연동 검증 보고서 (ORDERAUTO-18)

공고 산출물「초기 연동 검증」의 결과 보고서. 본 MVP는 합성 데이터와
Mock 외부 시스템만 사용한다 — 실 고객 데이터·프로덕션 자격증명은
일체 사용하지 않았다.

## 검증 범위와 방법

외부 시스템 경계는 **실 어댑터 + fetch 수준 Mock**으로 검증했다 —
어댑터의 인증 흐름·요청 구성·응답 파싱·`external_calls` 기록은 실제
코드 경로이고, 네트워크 대체만 Mock이다 (`tests/e2e-flow.test.ts`).

| 경계 | 검증 내용 | 결과 |
|------|-----------|------|
| Ecount 인증 | zone 조회 → 로그인 → 세션 캐시, `session_id` 쿼리 강제, 만료 시 재인증 | ✅ ecount-adapter + e2e |
| Ecount 전표 | POST 본문의 `idempotencyKey`로 중복 흡수, 결과 불명 후 재실행 수렴 | ✅ e2e |
| Ecount 재조회 | 저장 DTO 독립 반환, 필드 불일치 → `ERP_VERIFICATION_FAILED` → 복구 | ✅ e2e |
| Hiworks 기안 | Bearer 토큰 강제, 문서별 상태 추적, 고아·인계·리스 수렴 | ✅ approval-draft(76건) + e2e |
| Hiworks 콜백 | HMAC·nonce·만료·state 검증, 위변조 거부 후 정당 콜백 수렴 | ✅ approval-callback + e2e |
| Hiworks 메일 | 수신자 목록 계약(`delivered`/`sent` 등), 계약 위반 거부 | ✅ factory-mail + e2e |
| PI 수신 | 전용 주소·발신자 인증·RFC5322 파싱·MIME 경계·중복 제거 | ✅ pi-receive |
| PDF | 필수 필드·6열 품목표·7개 거래조건·파일 보관 | ✅ order-pdf |
| 전체 흐름 | `PENDING_CONFIRM → CLOSED` 13단계 E2E | ✅ e2e-flow(5건) |

전체 스위트: **21개 파일 / 452 테스트 통과** (실 PostgreSQL 기준,
작성 시점 `d0d2c74` 실행 결과 — 이후 변경 시 `npm test`로 재산출).

## Mock↔실연동 경계 — 실전환 시 남은 검증

| 항목 | 현재 상태 | 실연동 시 필요한 검증 |
|------|-----------|----------------------|
| Ecount API 스펙 | Mock이 어댑터 계약을 강제 | 실 엔드포인트·필드명·에러 코드 대조, 세션 TTL 확인 |
| Hiworks 양식 | Mock 문서 상태 | 실 결재 양식 `form_id`, 콜백 URL 공개 HTTPS 등록 |
| 샘플 엑셀 대조 | 판정 수식을 코드로 재현 | **고객 샘플 엑셀로 대상·수량·근거 100% 대조**(수용 기준 1) — 실 데이터 입수 시 `order-judgment` 출력과 행 단위 비교. **미실행 — 수용 기준 1은 여전히 ◐** |
| PI 메일함 | 파일 업로드 경로 검증 | 실 수신 메일함 연동(IMAP/Webhook), 전용 주소 라우팅 |
| 발주서 다운로드 | 서명된 만료 링크 | 공개 HTTPS 도메인 + 만료 정책 운영값 확정 |
| 전송구간 | Mock http | 전 구간 TLS 적용 확인 (`ops-monitoring.md` 체크리스트) |
| HTTP 서피스 | 함수 단위만 존재 | 콜백·다운로드 링크·PI 수신의 HTTP 라우트는 **미구현** — 실전환 시 라우트 계층 추가 필요 |

## 실연동 전환 절차

1. 시크릿 매니저에 Ecount/Hiworks 자격증명 등록 (`deployment.md` 표).
2. `baseUrl`을 실 엔드포인트(https)로 교체 — 어댑터 코드 변경 불필요.
3. HTTP 서피스를 구현한다 — 콜백 수신 라우트·서명 링크 다운로드·PI
   수신 엔드포인트는 현재 함수 단위까지만 존재하며, 라우트 계층은
   전환 작업의 일부다. 콜백 URL은 공개 HTTPS로 노출하고 `stateSecret`을
   주입한다.
4. 샘플 엑셀 대조: 고객 샘플을 임포트해 판정 결과를 수작업 기대값과
   100% 비교 — 불일치 시 `order_lines` 판정 근거 스냅샷으로 추적.
5. `npm run ops:sweep`를 스케줄러에 등록하고 알림 수신을 확인.

## 한계·주의

- Mock은 어댑터가 보내는 요청 계약만 강제한다 — 실 서버의 응답 형식
  차이(필드명·타입·에러 코드)는 전환 첫 검증에서 잡는다.
- 수용 기준 1(샘플 엑셀 100%)과 7의 실운영 항목(TLS·백업 실행)은
  실 환경에서 확정한다 — `acceptance.md`의 ◐ 표기 참조.
