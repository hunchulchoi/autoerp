# autoerp 배포 (devfor.link)

Portainer > Stacks 에서 Git 리포 + 아래 Environment variables로 배포.
`docker compose up`은 로컬에서 실행하지 않는다.

- URL: https://autoerp.devfor.link (Traefik + Let's Encrypt)
- Sablier group: `autoerp` — idle 1h 뒤 stop, 요청 시 wakeup-ko 페이지 표시
- 미들웨어: `crowdsec-bouncer@file`, `global-ratelimit@file`, `sablier-autoerp@file`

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

## 앱 요구사항

- 컨테이너 포트 `3000` (Traefik LB 대상)
- `GET /api/health` liveness 라우트 필요 (DB를 치지 않는 shallow 응답이면 충분) — `app/api/health/route.ts`에 구현됨
- 루트 `/`는 서비스 상태 안내 페이지 (`app/page.tsx`)
- Dockerfile은 Next.js 기준 템플릿. 다른 스택이면 수정 필요
- `Dockerfile`이 `COPY /app/public`을 하므로 `public/` 디렉터리는 비어 있어도 git에 파일이 있어야 한다 (현재 `robots.txt`)
