# 배포·인수인계 (ORDERAUTO-18)

Wishket 발주 자동화 MVP의 배포 절차와 인수인계 정보. 구성은 Next.js 앱 +
PostgreSQL + S3 호환 저장소(MinIO) + 외부 연동(Ecount ERP, Hiworks
결재·메일, PI 수신 메일함)이다.

## 환경 변수

| 변수 | 용도 | 비고 |
|------|------|------|
| `DATABASE_URL` | PostgreSQL 접속 (필수) | 마이그레이션·테스트·런타임 공통 |
| `S3_*` (`S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION`, `S3_FORCE_PATH_STYLE`) | 발주서 PDF·PI 파일 저장 | `.env.example` 참조 |
| `HIWORKS_BASE_URL` | Hiworks API 베이스 URL | 프로덕션은 반드시 https |
| `HIWORKS_ACCESS_TOKEN` | Hiworks Bearer 토큰 | 시크릿 매니저 주입 |
| `OPS_ALERT_USER_IDS` | 운영 알림 수신자 ID 목록(콤마) | `ops:sweep`이 사용 |
| Ecount 설정(`companyId`·`apiKey`·`zone`·`baseUrl`) | `EcountAdapter` 생성자 인자 | 호출부에서 주입 — env 이름은 배포측 결정 |
| `stateSecret` | 결재 state HMAC 서명 | `draftApproval`/`handleApprovalCallback`에 주입 |
| `linkSecret` | 발주서 다운로드 링크 서명 | `sendFactoryMail`에 주입 |
| `piInbox` | PI 전용 수신 주소 | `acceptPiFile`에 주입 — 일반 메일함 유입 차단 |

비밀값은 시크릿 매니저로 주입하고 코드·로그·감사에 남기지 않는다
(`external_calls` 요약은 마스킹 내장, `ops.alert`는 오류 문자열 마스킹).

## 배포 절차

```bash
npm ci
npm run db:migrate     # drizzle-kit migrate — 0017까지 적용
npm run db:seed        # 데모 기준정보(공장·창고·품목·사용자) — 멱등
npm run build && npm start
```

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
- [ ] 로컬 개발 DB: `docker run -p 5434:5432 postgres:17-alpine` 후
  `DATABASE_URL` 지정 + `db:migrate`
- [ ] Mock↔실연동 경계와 전환 절차: `docs/integration-verification.md`
- [ ] 운영 알림: `ops:sweep` 스케줄 등록 + `OPS_ALERT_USER_IDS` 설정
- [ ] 백업: `pg_dump -Fc` 일 1회 + 파일 저장소 스냅샷 — 복구 리허설은
  `ops-monitoring.md` 절차를 따른다

## 장애 시 첫 대응

1. `npm run ops:sweep` 출력 또는 하이웍스 운영 알림 확인 — kind별 대응은
   `ops-monitoring.md` 표 참조.
2. `failed_step` 건은 `last_error`를 보고 해당 단계부터 멱등 재실행 —
   등록·재조회·PDF·기안·메일은 모두 중복 부작용 없이 재개된다.
3. 외부 시스템 장애 징후(`call_failures`)는 공급자 상태를 먼저 확인한다.
