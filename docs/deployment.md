# 배포·인수인계 (ORDERAUTO-18)

Wishket 발주 자동화 MVP의 배포 절차와 인수인계 정보. 저장소의
대부분은 도메인 로직·어댑터·스크립트 계층이며, Portainer 스택
배포용으로 최소 Next.js 서피스(`/` 상태 페이지, `GET /api/health`
liveness)만 존재한다 — 도메인 API 라우트·관리 화면과 S3 저장소
구현은 아직 없다. 외부 연동은 Ecount ERP·Hiworks 결재/메일·
PI 수신 메일함이다.

## 환경 변수

| 변수 | 용도 | 비고 |
|------|------|------|
| `DATABASE_URL` | PostgreSQL 접속 (필수) | 마이그레이션·테스트·런타임 공통 |
| `OPENSEARCH_NODE` | OpenSearch 노드 URL | 헤더 자동완성 검색에 사용 |
| `OPENSEARCH_USERNAME` / `OPENSEARCH_PASSWORD` | OpenSearch Basic 인증 | 인증 미사용 노드에서는 비워둠 |
| `OPENSEARCH_INDEX_POSTS` | 검색 인덱스 이름 | 기본값 `autoerp`; 최초 검색에서 인덱스를 생성 |
| `OPENSEARCH_REQUEST_TIMEOUT_MS` | OpenSearch 요청 제한 | 기본값 1000ms |
| `OPENSEARCH_NETWORK` | 앱이 붙는 OpenSearch docker 네트워크 | 기본값 `opensearch_opensearch-net`; compose 외부 네트워크 |
| `HIWORKS_BASE_URL` | Hiworks API 베이스 URL | 프로덕션은 반드시 https |
| `HIWORKS_ACCESS_TOKEN` | Hiworks Bearer 토큰 | 시크릿 매니저 주입 |
| `OPS_ALERT_USER_IDS` | 운영 알림 수신자 ID 목록(콤마) | `ops:sweep`이 사용 |
| Ecount 설정(`baseUrl`·`companyId`·`userId`·`apiKey`, 선택 `zone`) | `EcountAdapter` 생성자 인자 | 호출부에서 주입 — env 이름은 배포측 결정 |
| `stateSecret` | 결재 state HMAC 서명 | `draftApproval`/`handleApprovalCallback`에 주입 |
| `linkSecret` + `publicBaseUrl` | 발주서 다운로드 링크 서명·공개 베이스 | `sendFactoryMail`에 주입 |
| `piInbox` | PI 전용 수신 주소 | `ingestPiMail`/`uploadPi`에 주입 — 일반 메일함 유입 차단 |
| `S3_*` | 파일 저장소 전환 시 필요 | **현재 구현은 로컬 디렉터리(`createLocalFileStorage`)뿐** — S3 `FileStorage` 구현은 실연동 전환 작업에 포함 |

비밀값은 시크릿 매니저로 주입하고 코드·로그·감사에 남기지 않는다
(`external_calls` 요약은 마스킹 내장, `ops.alert`는 오류 문자열 마스킹).

## 배포 절차

```bash
npm ci
npm run db:migrate     # drizzle-kit migrate — 0017까지 적용
npm run db:seed        # 데모 기준정보(공장·창고·품목·사용자) — 멱등
npm test               # 전체 스위트 확인 (DATABASE_URL 필요)
```

`package.json`의 `build`/`start`는 Portainer 스택의 Dockerfile이
사용한다 — `app/`에는 배포 최소 서피스(루트 상태 페이지,
`GET /api/health`)만 있고 도메인 API 라우트·관리 화면은 후속 범위다.
스택 정의와 스택 변수는 `docs/deploy.md` 참조.

스케줄러(cron)에 운영 스윕을 등록한다:

```cron
*/5 * * * * cd /app && npm run ops:sweep
```

배포 전 `docs/ops-monitoring.md`의 전송구간 보호 체크리스트(HTTPS·HSTS·
시크릿 주입)를 확인한다.

## 인수인계 체크리스트

- [ ] 저장소 접근 권한, 브랜치 전략(`main` 직접 푸시, Conventional Commits)
- [ ] 문서 색인: `docs/` — 도메인 모델·각 기능 설계·수용 기준 매핑
  (`acceptance.md`)·운영 런북(`ops-monitoring.md`)·본 문서
- [ ] 테스트: `npm test` (vitest). DB 필요 테스트는 `DATABASE_URL` 없으면
  skip — 수용 실행 시 반드시 PostgreSQL을 띄워 지정할 것
- [ ] 로컬 개발 DB 예시:

  ```bash
  docker run -d --name autoerp-pg -p 5434:5432 \
    -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=dev \
    -e POSTGRES_DB=autoerp postgres:17-alpine
  DATABASE_URL="postgres://postgres:dev@127.0.0.1:5434/autoerp" \
    npm run db:migrate
  ```

- [ ] Mock↔실연동 경계와 전환 절차: `docs/integration-verification.md`
- [ ] 운영 알림: `ops:sweep` 스케줄 등록 + `OPS_ALERT_USER_IDS` 설정
- [ ] 백업: `pg_dump -Fc` 일 1회 + 파일 저장소 디렉터리 스냅샷 —
  복구 리허설은 `ops-monitoring.md` 절차를 따른다

## 로컬 시연 (`npm run demo`)

`scripts/demo.ts` — 발주 한 건이 `PENDING_CONFIRM → CLOSED` 전 파이프라인을
통과하는 모습을 콘솔에 나레이션한다. 외부 시스템은 fetch 수준 Mock
(실제 어댑터의 인증·`external_calls` 기록·응답 파싱은 실 코드 경로).
결재 승인은 Mock 문서 상태를 스크립트가 직접 바꿔 콜백을 재현한다.

```bash
DATABASE_URL="postgres://postgres:dev@127.0.0.1:5434/autoerp" npm run demo
```

생성된 발주서·PI PDF는 `demo-out/`(git 무시)에 남고, 건별 감사 로그
요약을 마지막에 출력한다. 재실행하면 새 건이 쌓인다(기준정보는 upsert).

## 장애 시 첫 대응

1. `npm run ops:sweep` 출력 또는 하이웍스 운영 알림 확인 — kind별 대응은
   `ops-monitoring.md` 표 참조.
2. `failed_step` 건은 `last_error`를 보고 해당 단계부터 재실행 — 멱등
   재개(중복 부작용 없음)는 Mock 계약 기준으로 검증됐다. 실 연동 전환
   전에는 외부 시스템의 멱등 동작을 `integration-verification.md`의
   전환 절차로 먼저 확인할 것.
3. 외부 시스템 장애 징후(`call_failures`)는 공급자 상태를 먼저 확인한다.
