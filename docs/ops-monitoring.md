# 운영 감시·장애 알림·백업 복구 (ORDERAUTO-17)

공고「인증 오류 감지, 운영 감시, 장애 알림, 백업·복구, 전송구간 보호」의
운영 구성. 감시·알림은 `lib/ops-monitor.ts` 코드로, 백업·복구·전송구간
보호는 운영 절차로 다룬다.

## 알림 수집 — `collectOpsAlerts(db, opts)`

읽기 전용 스윕. 스케줄러가 주기 호출하고 조치가 필요한 상태를 돌려준다.
수집이 실패해도 업무 데이터를 바꾸지 않으므로 자유롭게 재시도 가능하다.

| kind | 심각도 | 조건 | 대응 |
|------|--------|------|------|
| `failed_step` | critical | `failed_step`이 남은 건 | 해당 단계부터 재실행(등록·재조회·PDF·기안·메일은 모두 멱등 재개). `last_error`로 원인 확인 |
| `stuck` | warn | 비종결 상태가 `stuckMs`(기본 48h) 정체 | 결재 대기·공장 미회신·프로세스 고착. 담당자 확인 |
| `auth_error` | critical | 윈도(기본 24h) 내 `result='auth_error'` 호출 | 자격증명 만료·폐기. 재시도해도 통과 못하므로 키 교체 후 재개 |
| `call_failures` | warn | 윈도(기본 1h) 내 `timeout`/`http_4xx`/`http_5xx` 호출 > 임계(기본 5). `auth_error`는 전용 알림, `field_mismatch`는 건별 검증 실패라 제외 | 외부 시스템 장애 징후 — 공급자 상태 확인 |
| `stale_mail_claim` | warn | `sending` 클레임이 리스(60s)+유예(5m) 초과 | finalize가 멈춘 것 — 다음 발송 호출이 자동 회수 |
| `advance_counter_drift` | warn | 일자별 카운터 `used_count` < 실제 배정 건수, 행 없음, 또는 배정 건수가 일 4건 초과 | 수동 입력·정합 이탈 — 한도 우회 위험, 카운터 복구. `used_count` > 배정은 비회수 슬롯의 정상 케이스라 알리지 않는다 |

## 알림 발송 — `dispatchOpsAlerts` / `runOpsSweep`

```ts
await runOpsSweep(db, async (msg) => {
  await hiworks.notify(adminUserIds, msg, undefined, {
    operation: "ops.alert", correlationId: `ops-${Date.now()}`,
  });
});
```

- sink는 주입식 — 하이웍스 `POST /notify`(관리자 user_list)를 쓰거나 다른
  채널로 교체한다.
- 발송한 알림은 `ops.alert` 감사에 `fingerprint`(kind·orderId·세부 키)를
  남기고, 같은 fingerprint는 `dedupeMs`(기본 6h) 안에서 재발송하지 않는다
  — 알림 폭풍 방지. `call_failures`는 임계 배수 버킷이 fingerprint에
  들어가 급증 시 재알림한다.
- dedupe 조회→발송→감사는 advisory 잠금 안의 한 트랜잭션이다 — 동시
  스윕은 직렬화되고 감사 기록은 원자적이다. sink 실패 시 롤백되어 감사가
  남지 않으므로 다음 스윕이 재시도한다. 잔여 한계: sink가 성공했는데
  트랜잭션이 롤백되면 같은 알림이 한 번 더 갈 수 있다 (누락 방지 우선).
- 발주와 무관한 집계 알림(auth_error·call_failures·counter_drift)은
  `order_id` 없는 감사로 남는다.
- `lastError` 등 오류 문자열은 외부 호출 이력과 같은 마스킹 규칙을 거쳐
  감사에 남는다 — 토큰·세션·URL 쿼리는 제거된다.

## 스케줄러 진입점

`scripts/ops-sweep.ts`를 cron·스케줄러가 주기 호출한다:

```bash
OPS_ALERT_USER_IDS=u1,u2 HIWORKS_BASE_URL=... HIWORKS_ACCESS_TOKEN=... \
  pnpm ops:sweep   # 또는 npx tsx scripts/ops-sweep.ts
```

`HIWORKS_*` 미설정 시 알림을 stdout에 출력한다(드라이런·로컬 확인용).

## 백업·복구 절차

데이터 원본은 PostgreSQL 하나 + 파일 저장소(S3/로컬 디렉터리) 둘이다.

- **백업**: `pg_dump -Fc` 일 1회 + WAL 아카이빙(PITR 가능 구성 권장).
  `order_files.s3_key`와 저장소 객체는 같은 주기로 스냅샷한다 —
  DB에만 키가 있고 파일이 없으면 첨부·PI가 깨진다.
- **복구 리허설**: 분기 1회 스테이징에 복원한다.
  `pg_restore` → `drizzle-kit migrate`로 스키마 정합 확인 →
  `collectOpsAlerts` 스윕으로 고착 건 점검 → 샘플 건 파일 링크 검증.
  RPO(일 1회) 기준 월 20건 규모에서 손실 최대 1일치 — 수용 가능 수준을
  고객과 확정한다.
- **복구 후 주의**: 외부 부작용(전표·결재·메일)은 DB 롤백과 함께
  되돌아가지 않는다 — 복원 지점 이후 성공한 `external_calls`와 실제
  외부 상태를 대조해 수습한다.

## 전송구간 보호 (배포 체크리스트)

- 앱·콜백·다운로드 링크는 HTTPS 전용으로 배포한다 (HSTS).
- Ecount/Hiworks 호출은 어댑터의 `baseUrl`을 https로 설정 — 평문
  자격증명 전송 금지. 콜백 `callback_url`도 https여야 한다.
- PI 전용 수신 주소·링크 서명 비밀(`stateSecret`·`linkSecret`)은
  환경변수/시크릿 매니저로 주입하고 코드·로그에 남기지 않는다.
- `external_calls` 요약은 마스킹이 내장돼 있지만, 프록시·LB 로그에
  URL 쿼리(`session_id` 등)가 남을 수 있으니 로그 보관 정책을 확인한다.

## 운영 한계·후속

- 스윕 주기(예: 5분 cron)와 수신자 그룹은 배포 구성에서 결정한다.
- 메트릭 수집(Prometheus 등)·대시보드는 범위 밖 — `external_calls`·
  `audit_logs`가 집계 원천이다.
