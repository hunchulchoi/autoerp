/**
 * 서버 원시 오류 메시지를 사용자용 한국어 문구로 정제한다.
 * 파일 경로·errno·SQL 조각이 화면에 노출되지 않게 한다 (N3′).
 */
export function sanitizeError(raw: string): string {
  const m = raw;
  if (/EACCES|permission denied/i.test(m))
    return "파일 저장 권한 오류 — 저장소 설정을 확인하세요";
  if (/ENOENT|no such file/i.test(m)) return "파일을 찾을 수 없습니다";
  if (/ETIMEDOUT|timed? ?out/i.test(m)) return "호출 시간 초과 — 재실행하세요";
  if (/ECONNREFUSED/i.test(m)) return "연결 거부 — 대상 시스템 상태를 확인하세요";
  if (/Failed query:|violates .* constraint|duplicate key/i.test(m))
    return "데이터 처리 오류 — 서버 로그를 확인하세요";
  // 외부 호출 실패 — 코드별 한국어 안내 (원문은 외부 호출 이력에만)
  if (/mail gateway|mail\.send/i.test(m))
    return "메일 게이트웨이 오류(HTTP 500) — 재실행으로 다시 발송하세요";
  if (/hiworks|ecount|→\s*\d{3}\b/i.test(m))
    return "외부 시스템 호출 실패 — 호출 이력에서 원문을 확인하고 재실행하세요";
  return m
    .replace(/'[\\/][^']*'/g, "'<경로>'")
    // 파일시스템 경로만 치환 — /mail/send 같은 API 경로는 보존
    .replace(/\/(app|tmp|var|home|Users|data|opt|srv)\/[\w.\/-]*/g, "<경로>")
    .slice(0, 200);
}

/**
 * 레거시 링크 판별 — 과거 Mock이 기록한 mock.test·app.demo·localhost
 * 링크는 클릭해도 열리지 않으므로 비활성 처리 대상이다 (N13′).
 * APP_BASE_URL이 있으면 현재 운영 호스트와 다른 링크를 모두 레거시로,
 * 없으면(클라이언트 번들) 알려진 레거시 호스트만 걸러낸다.
 */
/**
 * 감사 로그 detail JSON을 재귀 순회해 오류 필드(error·lastError)의
 * 원시 메시지를 정제한다 — 서버 경로·errno가 모든 역할에 노출되지 않게 (N3″)
 */
export function sanitizeDetail<T>(v: T): T {
  if (v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => sanitizeDetail(x)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] =
      typeof val === "string" && /error|lastError|reason/i.test(k)
        ? sanitizeError(val)
        : sanitizeDetail(val);
  }
  return out as T;
}

const LEGACY_HOST_RE = /^(mock\.test|app\.demo|localhost|127\.0\.0\.1)(:\d+)?$/;

export function isLegacyLink(href: string): boolean {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return false; // 상대 경로·파싱 불가는 현행 링크로 취급
  }
  const base = process.env.APP_BASE_URL;
  if (base) {
    try {
      return u.host !== new URL(base).host;
    } catch {
      return LEGACY_HOST_RE.test(u.host);
    }
  }
  return LEGACY_HOST_RE.test(u.host);
}
