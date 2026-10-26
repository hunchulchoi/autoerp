# autoerp 배포 (devfor.link)

Portainer > Stacks 에서 Git 리포 + 아래 Environment variables로 배포.
`docker compose up`은 로컬에서 실행하지 않는다.

- URL: https://autoerp.devfor.link (Traefik + Let's Encrypt)
- Sablier group: `autoerp` — idle 1h 뒤 stop, 요청 시 wakeup-ko 페이지 표시
- 미들웨어: `crowdsec-bouncer@file`, `global-ratelimit@file`, `sablier-autoerp@file`

## Cloudflare Tunnel (2026-10-07)

외부 트래픽은 named tunnel `51dea0da-ca10-4671-87d4-f604f41f75bb`
(`cloudflared` docker 컨테이너, host network)을 통해 들어온다.

- DNS: `autoerp.devfor.link` CNAME → tunnel (`cloudflared tunnel route dns`로 등록됨)
- Ingress: `~/.cloudflared/config.yml`에 hostname 규칙 추가 →
  `https://localhost:443` (Traefik websecure, `noTLSVerify: true`)으로 전달
- 설정 변경 후 `docker restart cloudflared` 필요
- 신규 호스트 추가 절차: ① `cloudflared tunnel route dns <tunnel-id> <host>`
  ② config.yml ingress에 규칙 추가 (404 catch-all 위) ③ cloudflared 재시작

## Portainer 스택 변수

### 필수
| 변수 | 설명 |
|---|---|
| `DB_PASSWORD` | postgres `autoerp` role 비밀번호. `DATABASE_URL`에 직접 삽입되므로 URL-safe 문자만 사용 |
| `S3_SECRET_ACCESS_KEY` | MinIO `autoerp` 계정 시크릿 (`AWS_SECRET_ACCESS_KEY`, `MINIO_SECRET_KEY`에도 파생됨) |

### 선택 (기본값 있음)
| 변수 | 기본값 |
|---|---|
| `DB_USER` / `DB_NAME` | `autoerp` |
| `DB_PORT` | `5432` |
| `S3_ACCESS_KEY_ID` | `autoerp` |
| `S3_BUCKET` / `AWS_S3_BUCKET` / `MINIO_BUCKET` | `autoerp` |
| `S3_PUBLIC_URL` | `https://s3.devfor.link` |
| `S3_REGION` / `AWS_REGION` | `us-east-1` |
| `APP_BASE_URL` | `https://autoerp.devfor.link` |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` | S3_* 값에서 파생 |
| `TRAEFIK_NETWORK` / `POSTGRES_NETWORK` / `MINIO_NETWORK` | `traefik_default` / `postgres_default` / `minio_default` |

## CD — 태그 push 시 자동 리빌드 (2026-09-28)

```
git tag vX.Y.Z && git push origin vX.Y.Z
  → Forgejo repo webhook (id 9, events=push, branch_filter=`refs/tags/*`)
  → POST https://portainer.devfor.link/api/stacks/webhooks/<uuid>
  → Portainer stack 16 auto-update: git pull + build + redeploy
```

- 스택은 `refs/heads/main`을 추적 — 태그는 트리거일 뿐 배포 대상은 main HEAD.
- **2026-09-28 변경**: `AutoUpdate.ForceUpdate=true` + `ForcePullImage=true`
  설정. 이전에는 커밋 해시가 같으면 재배포를 스킵했기 때문에 이미 배포된
  커밋에 태그만 붙여도 아무 일도 안 일어났다. 이제 태그 push는 항상
  리빌드를 발생시킨다.
- 커밋만 push하면 배포되지 않는다 — 커밋+태그 순서가 릴리스 표준 절차.
- webhook URL의 `<uuid>`는 인증 없는 트리거 엔드포인트 — 외부 노출 금지.
- 수동 재배포: Portainer UI → Stacks → autoerp → Pull and redeploy
  또는 webhook URL에 POST (204=수락).
- 주의: Portainer `POST /api/stacks/{id}/git`은 body의 `env`를 통째로
  교체한다. API로 git 설정 변경 시 기존 `Env`를 GET해 그대로 포함할 것.

## 앱 요구사항

- 컨테이너 포트 `3000` (Traefik LB 대상)
- `GET /api/health` liveness 라우트 필요 (DB를 치지 않는 shallow 응답이면 충분) — `app/api/health/route.ts`에 구현됨
- 루트 `/`는 클라이언트용 데모 페이지 — 파이프라인 안내 + `POST /api/demo/run` 실행 버튼 + 이력 (`docs/demo-page.md`)
- 데모 API: `POST /api/demo/run`, `GET /api/demo/orders`, `GET /api/demo/file?key=` — 모두 DB 필수
- 데모 생성 파일 저장 루트는 `DEMO_STORAGE_DIR` — compose에서 named volume
  `autoerp-demo-files`(`/app/data/demo-out`)로 마운트되어 재배포·재시작 후에도
  발주서/PI PDF가 유지된다. 미설정 시 OS tmp(재배포 시 유실)
- `APP_BASE_URL` — 메일 링크·결재 문서 URL의 공개 호스트 (스택 기본값
  `https://autoerp.devfor.link`)
- `DEMO_LINK_SECRET`·`DEMO_CALLBACK_SECRET` — 링크/콜백 서명 키 (미설정 시 데모 기본값)
- Dockerfile은 Next.js 기준 템플릿. 다른 스택이면 수정 필요
- `Dockerfile`이 `COPY /app/public`과 `COPY /app/assets`를 하므로 `public/`·`assets/` 디렉터리는 git에 파일이 있어야 한다 (현재 `robots.txt`, `fonts/NanumGothic.ttf`)


## 테스트 DB 분리 (운영 오염 방지)

- 테스트는 `TEST_DATABASE_URL`을 우선 사용한다. 미설정 시 `DATABASE_URL`로 떨어지며, 비로컬 호스트면 stderr 경고를 낸다.
- 로컬 테스트 DB: `docker run -d --name autoerp-pg -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=autoerp -p 127.0.0.1:5434:5432 postgres:17-alpine` 후 `DATABASE_URL=postgresql://postgres:dev@127.0.0.1:5434/autoerp npx drizzle-kit migrate`.
- 운영 데모 DB(공유 dev.devfor.link/autoerp)에 실증 데이터를 넣으면 안 된다 — 운영 실증은 배포된 앱의 공개 API(`/api/demo/run`)만 사용한다.
- `APP_BASE_URL`이 mock 호스트(localhost/app.demo/mock.test)면 홈 상단에 빨간 경고 배너가 뜬다.

## 2026-10-26 Node.js 보안 패치

- Dockerfile의 deps/build/run 베이스를 `node:26.12.1-alpine`으로 고정했다.
- 같은 Node.js 메이저 안에서 보안 패치 버전을 적용한다.
- 이미지 리빌드 후 실제 컨테이너의 `node --version`과 서비스 상태를 확인한다.
- 검증: 고정 베이스의 `node --version` → `v26.12.1`; `git diff --check` 통과. 전체 앱 빌드는 배포 리빌드에서 확인한다.

### 추가 운영 의존성 보안 패치

- Next.js를 같은 메이저의 `15.5.28`으로 고정하고, SWC·이미지 처리 의존성의 잠금 버전을 함께 갱신했다.
- Next.js 15가 요구하는 취약 PostCSS는 `next`에만 적용되는 `postcss: 8.5.28` override로 교체했다.
- `--package-lock-only --ignore-scripts`로 갱신했다. 테스트를 추가하거나 실행하지 않았으며, 최종 앱 빌드는 Portainer 재배포에서 확인한다.
- 갱신 후 `npm audit --omit=dev`: critical 0 / high 0 / moderate 4건.
- 남은 moderate는 MinIO의 전이 의존성 체인이며, 감사 도구가 제안하는 이전 MinIO 메이저로의 다운그레이드는 적용하지 않았다.
