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
  // 외부 호출 실패 — 원인·HTTP 코드별 한국어 안내 (원문은 외부 호출 이력에만)
  const httpSt = /→\s*(\d{3})\b/.exec(m)?.[1];
  if (/mail gateway/i.test(m) || (httpSt === "500" && /mail/i.test(m)))
    return "메일 게이트웨이 오류(HTTP 500) — 재실행으로 다시 발송하세요";
  if (/hiworks|ecount|→\s*\d{3}\b/i.test(m))
    return `외부 시스템 호출 실패${httpSt ? `(HTTP ${httpSt})` : ""} — 호출 이력에서 원문을 확인하고 재실행하세요`;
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
      typeof val === "string" && /^(error|lastError)$|_error$/i.test(k)
        ? sanitizeError(val)
        : sanitizeDetail(val);
  }
  return out as T;
}

const LEGACY_HOST_RE = /^(mock\.test|app\.demo|localhost|127\.0\.0\.1)(:\d+)?$/;

// APP_BASE_URL 없이는 호스트를 확정할 수 없으므로 Mock 전용 호스트만 레거시
// — localhost·127.0.0.1은 개발 환경의 유효 링크일 수 있어 제외한다
const KNOWN_MOCK_HOST_RE = /^(mock\.test|app\.demo)(:\d+)?$/;

export function isLegacyLink(href: string): boolean {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return false; // 상대 경로·파싱 불가는 현행 링크로 취급
  }
  // 클라이언트는 오리진 기준으로 판별 — 같은 오리진은 유효(로컬 개발 링크),
  // 다른 오리진이면 알려진 레거시 호스트 목록 적용
  if (typeof window !== "undefined") {
    if (u.host === window.location.host) return false;
    return LEGACY_HOST_RE.test(u.host);
  }
  const base = process.env.APP_BASE_URL;
  if (base) {
    try {
      return u.host !== new URL(base).host;
    } catch {
      return LEGACY_HOST_RE.test(u.host);
    }
  }
  // 서버에서 APP_BASE_URL이 없으면(개발) Mock 전용 호스트만 레거시로 —
  // localhost는 현재 개발 링크일 수 있어 건드리지 않는다
  return KNOWN_MOCK_HOST_RE.test(u.host);
}
