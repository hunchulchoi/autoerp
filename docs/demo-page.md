# 데모 페이지 — 클라이언트 검수용 인터랙티브 데모

접속: `https://autoerp.devfor.link` (또는 로컬 `npm run dev` → http://localhost:3000)

## 구성

| 섹션 | 설명 |
|---|---|
| 역할 로그인 | **운영자**(cost_admin=원가 열람) / **구매 담당**·**일반**(원가 마스킹) 버튼 — 실인증 없이 `demo_role` 쿠키만 발급, API 응답 수준에서 원가 필드(`unitCost·totalAmount·advanceAmount·lineAmount`)가 null 마스킹 |
| ① 데모 발주 실행 | 시나리오 선택 + 「자동 승인으로 시연」옵션(기본 해제). 기본 실행은 **발주 품의 기안(APPROVAL_DRAFTED)에서 멈춤** |
| ② 결재 대기·조치 필요 | 결재 대기·반려·실패 건 카드 — 승인/반려/재기안/재실행 버튼. 승인·반려는 HMAC 서명된 Mock 콜백을 실제 검증 경로로 통과 |
| ③ 발주 판정 그리드 | 품목 12개 — 가용/기발주/월평균/가산지수/판정값/기준량/가산분(입력)/최종량/MOQ·단위. 「담당자 확인」→ 발주 생성·채번·첫 결재 대기까지 |
| ④ 재고 역산 ↔ 판매 엑셀 대사 | 7일 스냅샷에서 판매량 역산 → 엑셀 대조, 차이율>10% 플래그(DEMO-05 의도 차이) |
| ⑤ 기준정보 | 공장 2·창고 3(반품 창고는 가용 제외)·품목 12 — 합성 데이터 배지 |
| ⑥ 최근 발주 이력 | 발주번호 클릭 → `/orders/[id]` 상세 |
| ⑦ 외부 호출 이력 | Mock 호출도 어댑터를 거쳐 external_calls에 기록 |

## API

| Method | Path | 설명 |
|---|---|---|
| POST | `/api/demo/run` | `{scenario?, autoApprove?, itemId?, adjustmentQty?}` — 기본은 첫 결재 대기까지 |
| POST | `/api/demo/action` | `{orderId, action: approve|reject|resume|redraft, docType?, reason?}` |
| POST | `/api/demo/judgment` | `{itemId, adjustmentQty, confirm?}` — confirm=false면 검증만 |
| GET | `/api/demo/judgment` | 판정 그리드 |
| GET | `/api/demo/order?id=` | 상세 번들(라인·결재·콜백·메일·파일·호출·감사·재조회 판정) |
| GET | `/api/demo/orders` | 최근 이력 |
| GET | `/api/demo/pending` | 대기·실패 건 |
| GET | `/api/demo/master` | 기준정보 |
| GET | `/api/demo/reconcile` | 역산·대사 |
| GET | `/api/demo/calls?orderId=` | 호출 이력 |
| POST | `/api/demo/role` | `{role: cost_admin|order_manager|sales}` → 쿠키 + role.switch 감사 |
| GET | `/api/demo/file?key=` | 발주서/PI 다운로드(DEMOF·DEMOC 건 제한) |
| GET | `/files/{fileId}?e=&s=` | 메일 발주서 링크 — HMAC 서명·만료 검증 (`verifyDownloadLink`) |

## 시나리오

- `normal` — 첫 결재 대기까지
- `erp_before_confirm` — 확인 전 전표 등록 시도가 차단됨(로그에 기록) 후 정상 진행
- `verify_mismatch` — 재조회 필드 불일치 → ERP_VERIFICATION_FAILED → 「재실행」으로 복구
- `hmac_fail` — 첫 승인 콜백 위변조 → 거부 로그 후 재승인으로 복구
- `mail_fail` — 공장 메일 실패 → failedStep=MAIL_SEND → 「재실행」으로 복구

오류 주입 플래그는 일회성(소비형)이라 재실행은 정상 경로를 탄다.

## 구조

- `lib/demo-sim.ts` — 상태 기반 재개 엔진(`advanceDemo`), 결재 조치(`decideApproval`), 재기안(`redraftDemoOrder`), Mock 어댑터(fetch 수준). Mock 상태(문서·전표 저장소·실패 플래그)는 모듈 레벨 맵 — 전표번호는 멱등키 유도 `SLIP-<idem8>`로 건별 고유
- `lib/demo-seed.ts` — 합성 기준정보 upsert + 24h 초과 미종결 데모 건 정리 + 대상 품목 보정 스냅샷
- `lib/demo-query.ts` — 화면용 조회 모델 + 가산분 검증(`previewAdjustment`)·발주 확정(`confirmJudgedItem`)
- `lib/demo-run.ts` — `runDemoPipeline`(autoApprove 래퍼, `npm run demo`와 공유) + `listDemoOrders`
- `app/demo-client.tsx` — 클라이언트 섬(역할 전환·실행·대기 패널·그리드·대사·이력·호출)
- `app/orders/[id]` — 발주 상세(액션 버튼은 클라이언트 섬)
- `app/labels.ts` — 한국어 라벨 맵(내부 토큰은 코드 배지로 병기)
- `app/not-found.tsx` — 한국어 404
- `app/files/[id]` — 서명 링크 수신지

## 상태 전이 변경

반려 후 재기안을 위해 `*_REJECTED → *_DRAFTED` 전이를 추가했다
(`lib/order-state.ts` TRANSITIONS + `lib/approval-draft.ts` DOC_DEFS allowedFrom).

## 감사 액션

`role.switch` 추가(drizzle 0018 마이그레이션 — audit_logs CHECK 확장).

## 검증

- `npm test` 491 통과 (demo-sim 15, demo-api2 9 포함)
- `npm run build` 통과
- 라이브: 실행→품의 대기→승인→날인 대기 확인, 역할 마스킹, /files 서명 링크, 404

## 주의

- 데모 Mock 상태(결재 문서·전표 저장소)는 프로세스 메모리 — 재시작 시 Mock 문서 상태 초기화. 전표 저장본은 DB의 `slipRequest` 스냅샷으로 복원해 재검증이 이어진다
- 공개 데모 API는 데모 공장(DEMOF·DEMOC) 건만 조작 가능 — 임의 orderId의 일반 발주는 lib 단에서 거부. 쓰기 라우트는 IP당 시간 한도(run 30/judgment 60/action 120)
- 역할 마스킹은 응답 직렬화 단계(maskCostFields)에서 적용 — steps 문자열에 금액을 넣지 않고 구조화 필드로만 반환
- 메일 링크 서명 키: `DEMO_LINK_SECRET` (미설정 시 데모 기본값 — Mock 서명용). 결재 콜백 state 서명 키도 Mock 전용
- 미종결 데모 건은 72시간 후 CANCELED 정리
- 시드는 DEMOF/DEMOC 코드 기준으로만 동작 — 프로덕션 실데이터와 섞이지 않음
