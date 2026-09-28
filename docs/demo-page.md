# 데모 랜딩 페이지와 데모 API (2026-09-28)

클라이언트가 https://autoerp.devfor.link 접속 시 "무엇을·어떻게 테스트하는지"
한눈에 보고 직접 실행까지 할 수 있도록 한 데모 서피스.

## 화면 구성 (`app/page.tsx`)

| 섹션 | 내용 |
|---|---|
| 데모 실행 | 「전체 데모 실행」버튼 → `POST /api/demo/run` → 단계별 로그·최종 상태·생성 파일 링크 표시 (`app/demo-runner.tsx` 클라이언트 컴포넌트) |
| 처리되는 과정 | 11단계 인포그래픽 (판정→확인→전표→재조회→PDF→품의→메일→PI→날인→선금스케줄→선금요청) |
| 최근 데모 실행 이력 | `listDemoOrders` 서버사이드 조회 — 데모 공장(DEMOF) 건만 최신 10건 |
| API로 직접 확인하기 | curl로 호출 가능한 엔드포인트 안내 |

## 처리 과정 인포그래픽 (2026-09-28)

`app/pipeline-view.tsx`가 기존 11단계 제목·설명·순서를 유지하며 네 구간으로 묶어 표시한다.

| 구간 | 단계 | 의미 |
|---|---|---|
| 발주 준비 | 01–02 | 발주 대상 산정과 담당자 확인 |
| ERP·결재 | 03–06 | 전표 등록·재조회, 발주서 생성·승인 |
| 공장·PI | 07–09 | 공장 발송, PI 접수·날인 |
| 선금 마감 | 10–11 | 요청일 배정과 지급 요청 완료 |

구간 사이에는 세로 진행선, 카드 사이에는 순서 화살표를 둔다. 좁은 화면에서는
단일 열과 아래 방향 화살표로 전환한다. 단계는 시맨틱 목록으로 제공하며,
화면 낭독기는 번호와 제목을 함께 읽는다. 데이터 처리와 API 계약은 변경하지 않았다.
판정 단계는 계산 결과가 음수일 때 발주 대상이며 기본 수량은 MOQ라고 명시한다.
선금 30%는 데모 공장(DEMOF)의 설정값으로만 표시한다.
`tests/pipeline-view.test.tsx`가 4개 구간, 11단계의 순서와 주요 문구를 검증한다.

## 데모 API

| 라우트 | 동작 |
|---|---|
| `POST /api/demo/run` | 파이프라인 1건 실행 → `{ok, result:{orderNo,status,slipNo,steps[],fileKeys[]}}` |
| `GET /api/demo/orders` | 최근 데모 발주 요약 목록 |
| `GET /api/demo/file?key=<s3Key>` | 생성 파일(PDF) 스트리밍 — `order_files`에 기록된 키만 허용해 임의 경로 읽기 차단 |
| `GET /api/health` | 기존 liveness (변경 없음) |

## 실행체 공유 — `lib/demo-run.ts`

`scripts/demo.ts`의 콘솔 시연 로직을 `runDemoPipeline(db, storage)`으로 추출해
웹 라우트와 스크립트가 같은 코드 경로를 공유한다. 나레이션은 `console.log`
대신 `steps[]` 배열로 수집해 라우트는 JSON, 스크립트는 콘솔로 출력한다.

- 발주 판정은 실제 경로 — `getOpenOrderQty`가 미입고 발주를 DB 집계하고
  `judge()`가 공고 판정식으로 대상·수량을 산정해 라인에 반영한다.
- 외부 시스템(Ecount·Hiworks)은 fetch 수준 Mock — 실행마다 인메모리
  `docStatus`/`slipStore`를 새로 만들어 요청 간 격리.
- 실행은 멱등이 아니다 — 누를 때마다 새 발주 건이 쌓인다(시연 목적).
- `listDemoOrders`는 `factories.code = 'DEMOF'`로 필터 — 테스트·시드가
  만든 비데모 발주 건이 이력에 섞이지 않는다.
- `GET /api/demo/file`도 DEMOF 발주 조인으로 제한 — 비데모 `order_files`
  키는 404.

## 남용 방어

- `POST /api/demo/run`은 IP(`x-forwarded-for`)당 시간당
  `DEMO_RUN_MAX_PER_HOUR`(기본 30)회로 제한, 동시 실행은 최대 3건 —
  인메모리 카운터라 재시작 시 리셋되나 Traefik `global-ratelimit`과 합쳐
  데모 용도로 충분. 한도 초과·동시 초과는 429.

## 저장소·런타임 주의

- 데모 생성 파일은 `DEMO_STORAGE_DIR`(미설정 시 OS tmp `autoerp-demo-out`)
  아래 `FileStorage` 포트로 보관 — 컨테이너 재시작 시 사라져도 데모 용도로
  무방. 영속 보관이 필요하면 볼륨을 붙여 경로를 지정.
- `pdfkit`/`fontkit`은 `next.config.ts`의 `serverExternalPackages`로 번들
  제외 — Turbopack 번들 시 `@swc/helpers` 버전 충돌 회피.
- PDF 폰트(`assets/fonts/NanumGothic.ttf`)는 cwd 기준 경로를 우선 사용하고
  Dockerfile run 스테이지가 `/app/assets`를 복사한다 — 번들 산출물의
  `import.meta.url` 기준 상대경로는 프로덕션에서 성립하지 않는다.

## 테스트

- `tests/demo-run.test.ts` — 파이프라인 CLOSED 도달·단계 로그·파일 이력·
  listDemoOrders 필터/정렬 (실DB, `hasDb` 가드)
- `tests/demo-api.test.ts` — 라우트 핸들러 계약 (run/orders/file, 잘못된 키 거부)
