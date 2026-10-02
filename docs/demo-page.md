# 데모 페이지 — 클라이언트 검수용 인터랙티브 데모

접속: `https://autoerp.devfor.link` (또는 로컬 `npm run dev` → http://localhost:3000)

메인 히어로에는 공장 작업자 이미지를 배치한다. 원본은 1280×720 WebP(약 64 KB)로 저장하고 `next/image`의 우선 로딩·반응형 srcset을 사용해 화면 크기에 필요한 해상도만 전송한다.

## 구성

메인에는 [전체 발주 프로세스 인포그래픽](main-process.md)이 항상 표시됩니다. 업무 요약 아래에서 4구간·13단계와 담당자 확인·결재 지점을 확인할 수 있으며, SVG·ICO 브랜드 파비콘이 적용됩니다.

| 섹션 | 설명 |
|---|---|
| 역할 로그인 | **운영자**(cost_admin=원가 열람) / **구매 담당**·**일반**(원가 마스킹) 버튼 — 실인증 없이 `demo_role` 쿠키만 발급, API 응답 수준에서 원가 필드(`unitCost·totalAmount·advanceAmount·lineAmount`)가 null 마스킹 |
| ① 데모 발주 실행 | 시나리오 선택. 공개 데모는 **발주 품의 기안(APPROVAL_DRAFTED)에서 멈추며**, 이후 담당자가 직접 상신·승인·반려 |
| ② 결재 대기·조치 필요 | 결재 대기·반려·실패 건 카드 — 문서 상태(기안됨/결재 중)에 따라 상신→승인·반려 버튼이 분리 표시. 「결재 문서 열기(Mock)」로 문서별 팝업(`/mock/hiworks/approval/[aid]` — 제목·기안자·결재선·첨부 PDF 메타(이름·크기·sha256 앞12)·이벤트 이력)가 실제로 열리고 그 안에서도 상신/승인/반려 가능. 승인·반려는 HMAC 서명 콜백이 실제 검증 경로를 통과. **반려된 문서는 승인 API로 뒤집히지 않음(409 + 감사)** |
| ②-가 결재 정책 | 상신·승인·반려·재기안·재실행은 운영자·구매 담당만 — 일반 역할은 403 |
| ③ 발주 판정 그리드 | 품목 12개 — 가용/기발주/월평균/가산지수/판정값/기준량/가산분(입력)/최종량/MOQ·단위. 「담당자 확인」→ 발주 생성·채번·첫 결재 대기까지. **비대상·최종량 0 행은 버튼 비활성 + 서버 거부(400, 채번·전표 미생성)** — 가산 근거(가산분 입력 또는 **수락된** 프로모션)가 있으면 예외 허용 |
| ③-가 프로모션 협의 | 행 안의 프로모션 배지를 펼치면 요청 메시지·요청자·시각·응답 표시, 미응답 요청은 수락/거절 버튼(운영자·구매 담당). 수락된 요청은 가산분에 자동 반영되고 발주 건에 연결되어 상세 라인의 근거로 표시 |
| ④ 재고 역산 ↔ 판매 엑셀 대사 | 일별 스냅샷 7일치에서 판매량 역산 → 월 환산(×30/관측일) → 엑셀 대조, 차이율>10% 플래그(DEMO-05 의도 차이) |
| ⑤ 기준정보 | 공장 2·창고 3(반품 창고는 가용 제외)·품목 12 — 합성 데이터 배지 |
| ⑥ 최근 발주 이력 | 발주번호 클릭 → `/orders/[id]` 상세. 모든 시각은 KST 표기. 대조표 저장본은 검증 감사의 원본(요약본의 "[N items]" 잘림 없이 라인 대조 정확) |
| ⑦ 외부 호출 이력 | Mock 호출도 어댑터를 거쳐 external_calls에 기록 |

## API

| Method | Path | 설명 |
|---|---|---|
| POST | `/api/demo/run` | `{scenario?, itemId?, adjustmentQty?}` — 결재 대기까지 실행. `autoApprove` 입력은 400으로 거부 |
| POST | `/api/demo/action` | `{orderId, action: submit|approve|reject|resume|redraft, docType?, reason?}` — submit=기안 문서를 결재함에 상신(progress 콜백), approve/reject는 상신 후에만 가능(미상신·반려·종결 시도는 409) |
| POST | `/api/demo/judgment` | `{itemId, adjustmentQty, confirm?}` — confirm=false면 검증만 |
| GET | `/api/demo/judgment` | 판정 그리드 |
| GET | `/api/demo/order?id=` | 상세 번들(라인·결재·콜백·메일·파일·호출·감사·재조회 판정) |
| GET | `/api/demo/orders` | 최근 이력 |
| GET | `/api/demo/pending` | 대기·실패 건 |
| GET | `/api/demo/master` | 기준정보 |
| GET | `/api/demo/reconcile` | 역산·대사 |
| GET | `/api/demo/calls?orderId=` | 호출 이력 |
| POST | `/api/demo/role` | `{role: cost_admin|order_manager|sales}` → 쿠키 + role.switch 감사 |
| GET | `/api/demo/file?key=` | 발주서/PI 다운로드 — **원가 열람 역할(cost_admin)만**, 그 외는 403 한국어 안내 + 감사 기록. 파일 유실 시 "파일이 유실되었습니다" 안내 페이지 |
| POST | `/api/demo/promotion` | `{id, action: accept|reject, note?}` — 프로모션 응답(구매 담당·운영자) |
| POST | `/api/demo/reset` | 데모 초기화(운영자만) — 미종결 데모 건 CANCELED 정리 + Mock 저장소 초기화. 종결 건·이력·감사는 유지 |
| — | 선금 슬롯 반납 | 리셋 시 취소 건의 `advance_request_dates` 카운터를 해당 일자만큼 정확히 감소 — 취소 건이 슬롯을 계속 먹어 요청일이 밀리지 않음(drift 감시와 정합) |
| GET | `/files/{fileId}?e=&s=` | 메일 발주서 링크 — HMAC 서명·만료 검증 (`verifyDownloadLink`). **서명 자체가 접근 권한** — 공장 수신자는 쿠키 없이 받는다. 검증 실패는 `file.download_denied` 감사 |

## 시나리오

- `normal` — 첫 결재 대기까지
- `erp_before_confirm` — 확인 전 전표 등록 시도가 차단됨(로그에 기록) 후 정상 진행
- `verify_mismatch` — 재조회 필드 불일치 → ERP_VERIFICATION_FAILED → 「재실행」으로 복구
- `hmac_fail` — 첫 승인 콜백 위변조 → 거부 로그 후 재승인으로 복구
- `mail_fail` — 공장 메일 실패 → failedStep=MAIL_SEND → 「재실행」으로 복구

오류 주입 플래그는 일회성(소비형)이라 재실행은 정상 경로를 탄다.

## 구조

- `lib/demo-sim.ts` — 상태 기반 재개 엔진(`advanceDemo`), 결재 조치(`submitApproval`/`decideApproval` — 시도 상태 전이를 서버에서 검증, 위반 시 `ApprovalStateError`→409 + `callback.rejected` 감사), 재기안(`redraftDemoOrder`), Mock 어댑터(fetch 수준). Mock 상태(문서·전표 저장소·실패 플래그)는 모듈 레벨 맵 — 전표번호는 멱등키 유도 `SLIP-<idem8>`로 건별 고유. 기안 URL은 앱 내부 Mock 문서 페이지(`/mock/hiworks/approval/[aid]`)
- `lib/demo-seed.ts` — 합성 기준정보 upsert + 24h 초과 미종결 데모 건 정리 + 대상 품목 보정 스냅샷
- `lib/demo-query.ts` — 화면용 조회 모델 + 가산분 검증(`previewAdjustment`)·발주 확정(`confirmJudgedItem`)
- `lib/demo-run.ts` — 내부 CLI용 `runDemoPipeline`(자동 승인 래퍼, `npm run demo`와 공유) + `listDemoOrders`. 공개 API에서는 자동 승인을 사용할 수 없음
- `app/demo-client.tsx` — 클라이언트 섬(역할 전환·실행·대기 패널·그리드·대사·이력·호출)
- `app/orders/[id]` — 발주 상세(액션 버튼은 클라이언트 섬) — ERP 등록·재조회 요청/응답 본문, 재조회 필드 대조표(일치/불일치/누락/ERP 발급), 결재 이력(시도별 상태·콜백 이벤트), 파일 메타, 프로모션 근거, KST 시각
- `app/mock/hiworks/approval/[aid]` — 하이웍스 Mock 결재 문서 페이지(문서별 기안 URL의 수신지)
- `app/time.ts` — 공용 KST 포맷터
- `app/labels.ts` — 한국어 라벨 맵(내부 토큰은 코드 배지로 병기)
- `app/not-found.tsx` — 한국어 404
- `app/files/[id]` — 서명 링크 수신지

## 상태 전이 변경

- 반려 후 재기안을 위해 `*_REJECTED → *_DRAFTED` 전이를 추가
  (`lib/order-state.ts` TRANSITIONS + `lib/approval-draft.ts` DOC_DEFS allowedFrom)
- 기안(drafted)과 상신(in_progress)을 분리 — 기안된 문서는 상신 전까지
  승인·반려 불가. 콜백 계층의 세 가지 역행 가드: 미상신 결례 이벤트 스킵,
  종결→승인 부활 차단, 승인↔반려 상호 역행 차단. 반려 건의 `complete`는
  `skipped: order_rejected`로만 기록

## 스키마 변경 (마이그레이션 0019~0020)

- `items.warehouse_id` — 품목의 입고 창고 → ERP 전표 `warehouseCode` 근거
- `external_calls.status_code`/`duration_ms` — 호출 이력에 HTTP 코드·소요시간

## 감사 액션

`role.switch` 추가(drizzle 0018 마이그레이션 — audit_logs CHECK 확장).

## 검증

- `npm test` 507 통과 (B1·B2·B4·콜백 역행·promotion/reset 라우트 회귀 테스트 포함)
- `npm run build` 통과
- 라이브: 실행→기안→상신→승인→날인 기안, 미상신 승인 409, 반려→승인 409,
  일반 역할 조치 403, 파일 역할 게이트, 비대상 확정 400, 대사 DEMO-05만 표시,
  Mock 문서 페이지, 리셋

## 주의

- 데모 Mock 상태(결재 문서·전표 저장소)는 프로세스 메모리 — 재시작 시 Mock 문서 상태 초기화. 전표 저장본은 DB의 `slipRequest` 스냅샷으로 복원해 재검증이 이어진다
- 공개 데모 API는 데모 공장(DEMOF·DEMOC) 건만 조작 가능 — 임의 orderId의 일반 발주는 lib 단에서 거부. 쓰기 라우트는 IP당 시간 한도를 라우트별 분리(run 30/judgment 60/action 120/promotion 60/reset 10) — 429 응답에 잔여 횟수·초기화 시각(KST) 포함
- 역할 마스킹은 응답 직렬화 단계(maskCostFields)에서 적용 — steps 문자열에 금액을 넣지 않고 구조화 필드로만 반환
- 링크/콜백 서명 키: `DEMO_LINK_SECRET`(메일 링크)·`DEMO_CALLBACK_SECRET`(결재 state) — 미설정 시 데모 기본값(Mock 전용). 배포 시 반드시 설정
- `APP_BASE_URL` — 메일 링크·기안 URL의 호스트 (compose에서 `https://autoerp.devfor.link` 주입)
- `DEMO_STORAGE_DIR` — 생성 파일 저장소 루트 (compose named volume `autoerp-demo-files` → 재배포 후에도 유지)
- 미종결 데모 건은 72시간 후 CANCELED 정리 — 운영자는 「데모 데이터 초기화」버튼으로 즉시 리셋 가능
- 시드는 DEMOF/DEMOC 코드 기준으로만 동작 — 프로덕션 실데이터와 섞이지 않음
- dev 서버(`next dev`)에서는 라우트별 모듈 그래프가 분리되어 시나리오 실패 주입 플래그가 요청 간 공유되지 않을 수 있음 — 프로덕션 빌드에서는 단일 모듈 인스턴스로 정상 동작
