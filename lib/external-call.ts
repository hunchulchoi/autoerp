import { schema, type Db } from "../db";
import type { ExternalCallResult, ExternalProvider } from "../db/schema";
import { classifyError, ExternalHttpError, withRetry, type RetryOptions } from "./retry";

export interface ExternalCallMeta<T = unknown> {
  orderId?: string | null;
  provider: ExternalProvider;
  operation: string;
  correlationId: string;
  idempotencyKey?: string;
  requestSummary?: Record<string, unknown>;
  /** 성공 응답에서 외부 식별자(slipNo·approvalId 등)를 뽑아 external_id에 기록 */
  extractExternalId?: (res: T) => string | null | undefined;
  /** 기록되는 attempt에 더할 오프셋 — 재인증 후 이어지는 호출 등 */
  attemptOffset?: number;
}

/**
 * 외부 API 호출 래퍼 — 공고 19·Mock 계약의 관측성 요구:
 * 모든 호출을 correlationId/idempotencyKey/시도 횟수/결과와 함께
 * external_calls에 남긴다. 재시도 시 각 시도가 별도 행이 된다.
 *
 * 주의: 이력 기록 실패는 삼키고(fn의 재호출을 유발하지 않기 위해)
 * 외부 호출 결과만 호출부로 돌려준다. 비멱등 API의 이중 실행을 막기
 * 위한 선택이며, 기록 누락은 운영 감시(이슈 #16)에서 추적한다.
 * 멈춘 단계는 호출부가 purchase_orders.failed_step으로 보존한다.
 */
export async function runExternalCall<T>(
  db: Pick<Db, "insert">,
  meta: ExternalCallMeta<T>,
  fn: () => Promise<T>,
  retry: RetryOptions = {},
): Promise<T> {
  const record = (
    attempt: number,
    result: ExternalCallResult,
    responseSummary?: unknown,
    externalId?: string | null,
    telemetry?: { statusCode?: number | null; durationMs?: number | null },
  ) =>
    db.insert(schema.externalCalls).values({
      orderId: meta.orderId ?? null,
      provider: meta.provider,
      operation: meta.operation,
      correlationId: meta.correlationId,
      idempotencyKey: meta.idempotencyKey ?? null,
      requestSummary: meta.requestSummary
        ? (summarize(meta.requestSummary) as Record<string, unknown>)
        : null,
      responseSummary: (responseSummary as Record<string, unknown>) ?? null,
      attempt: attempt + (meta.attemptOffset ?? 0),
      result,
      externalId: externalId ?? null,
      statusCode: telemetry?.statusCode ?? null,
      durationMs: telemetry?.durationMs ?? null,
    });

  const safeRecord = async (
    attempt: number,
    result: ExternalCallResult,
    summary?: unknown,
    externalId?: string | null,
    telemetry?: { statusCode?: number | null; durationMs?: number | null },
  ) => {
    try {
      await record(attempt, result, summary, externalId, telemetry);
    } catch (err) {
      // 이력 기록 실패는 외부 호출 흐름을 깨지 않는다
      console.warn("external_calls 기록 실패", meta.correlationId, err);
    }
  };

  // 호출 시각·소요시간·HTTP 코드를 시도별로 추적 — 호출 이력 화면의 근거
  const telemetries: { statusCode?: number | null; durationMs?: number | null }[] = [];

  let attempt = 0;
  const out = await withRetry(
    async () => {
      attempt += 1;
      const t0 = performance.now();
      try {
        const out = await fn();
        telemetries[attempt - 1] = {
          statusCode: 200, // 어댑터는 실패를 던지므로 반환 = 성공
          durationMs: Math.round(performance.now() - t0),
        };
        return out;
      } catch (e) {
        telemetries[attempt - 1] = {
          statusCode:
            e instanceof ExternalHttpError ? e.status : null,
          durationMs: Math.round(performance.now() - t0),
        };
        throw e;
      }
    },
    {
      ...retry,
      onAttemptFailed: async (a, e) => {
        await safeRecord(
          a,
          classifyError(e),
          {
            error: String(summarize(String(e))),
          },
          undefined,
          telemetries[a - 1],
        );
        await retry.onAttemptFailed?.(a, e);
      },
    },
  );
  // 성공 기록은 재시도 범위 밖에서 — 기록 실패가 fn 재호출로 이어지지 않게
  await safeRecord(
    attempt,
    "success",
    summarize(out),
    safeExtract(meta, out),
    telemetries[attempt - 1],
  );
  return out;
}

function safeExtract<T>(
  meta: ExternalCallMeta<T>,
  out: T,
): string | null {
  if (!meta.extractExternalId) return null;
  try {
    return meta.extractExternalId(out) ?? null;
  } catch {
    return null;
  }
}

const SENSITIVE_WORD =
  "token|secret|password|passwd|session|authorization|credential|api[_-]?key|access[_-]?key|cert[_-]?key|approval[_-]?key|state|hmac|signature|base64|private[_-]?key";
const SENSITIVE_KEY_RE = new RegExp(SENSITIVE_WORD, "i");
// URL 형 값은 쿼리·프래그먼트를 잘라 기록한다 — 상대 경로·프로토콜 상대
// URL에도 토큰이 실릴 수 있어 경로만 남긴다. 자른 뒤에도 공통 스크럽을
// 적용해 값 안의 Bearer·key=value 비밀을 지운다
const URL_KEY_RE = /url|uri|link|href|redirect/i;
// HTTP 인증 스킴의 자격증명 — Bearer 외에 Basic·Digest 등도 비밀을 실으므로
// 스킴 뒤의 토큰 덩어리를 통째로 지운다
const AUTH_SCHEME_RE =
  /\b(Bearer|Basic|Digest|Negotiate|OAuth|Token)\s+\S+/gi;
// 평문에 섞인 URL — 쿼리·프래그먼트 제거
const EMBEDDED_URL_RE = /https?:\/\/[^\s"'<>)\]}]+/gi;
// 평문에 섞인 민감 key=value·key: value — 에러 메시지·문자열화된 JSON 안의
// state·hmac·base64·토큰 값을 지운다. 키는 민감 단어를 포함하는 식별자
// 전체(access_token·accessToken·refreshToken 같은 합성·카멜 키도 커버).
// 따옴표로 감싼 값은 공백을 포함해 닫는 따옴표까지, 따옴표 없는 값은
// 구분자까지 통째로 치환해 base64 패딩(=)·공백 포함 비밀·이스케이프
// 따옴표(\")가 있어도 새지 않게 한다
const SENSITIVE_KEY_CHARS = `[A-Za-z0-9_-]*(?:${SENSITIVE_WORD})[A-Za-z0-9_-]*`;
// JSON 이스케이프 정규화 — `to\u006ben`·`https:\/\/` 처럼 이스케이프로
// 감춘 민감 키·URL이 아래 패턴을 우회하지 못하게 먼저 푼다
const UNICODE_ESC_RE = /\\u([0-9a-fA-F]{4})/gi;
const ESCAPED_SLASH_RE = /\\\//g;
// URL 인증정보(user:pass@) — 호스트만 남긴다
const USERINFO_RE = /\/\/[^/@\s"'<>)\]}]*@/g;
// 평문에 섞인 상대·프로토콜 상대 URL — 절대 URL과 마찬가지로 쿼리·
// 프래그먼트를 잘라 경로만 남긴다
const EMBEDDED_REL_URL_RE = /\/[^\s"'<>)\]}?#]*[?#][^\s"'<>)\]}]*/g;
// 키 없이 나타나는 긴 base64 블롭 — 첨부 원문·토큰 덩어리가 에러 본문에
// 실려도 요약에 남지 않게 한다(정상 식별자·경로가 잘리는 과도 마스킹은
// 비밀 유출보다 안전하다)
// URL-safe base64(-·_)도 커버한다 — JWT·서명 토큰은 URL-safe로 실리는 경우가 많다
const BASE64_RUN_RE = /[A-Za-z0-9+/\-_]{40,}={0,2}/g;
// 따옴표 값 — 여는 따옴표와 같은 종류의 닫는 따옴표까지 치환한다.
// 값 안의 반대쪽 따옴표(' inside "…")나 이스케이프(\"·\')·줄바꿈은 값의
// 일부로 소비한다. 이스케이프된 닫는 따옴표(\" )가 진짜 종료인지 값 내부
// 이스케이프인지는 정규식으로 구분할 수 없으므로 종료로 취급하지 않고
// 뒤쪽 따옴표까지 함께 지운다 — 비밀을 남기는 것보다 문맥을 더 지우는
// 쪽(과도 마스킹)이 안전하다
const SENSITIVE_QUOTED_RE = new RegExp(
  `(${SENSITIVE_KEY_CHARS})(\\\\?["']?\\s*[=:]\\s*\\\\?)("(?:\\\\[\\s\\S]|[^"])*"|'(?:\\\\[\\s\\S]|[^'])*')`,
  "gi",
);
const SENSITIVE_ASSIGN_RE = new RegExp(
  `(${SENSITIVE_KEY_CHARS})(\\\\?["']?\\s*[=:]\\s*\\\\?["']?)[^\\s;,)\\]}'"\\\\]*`,
  "gi",
);
// 민감 키 뒤에 중첩 객체·배열이 오는 형태 — `token: {"value":"secret"}`는
// 구분자 뒤가 따옴표가 아니라 {이므로 위 정규식들이 {까지만 지우고 안쪽
// 일반 키의 비밀을 남긴다. 브래킷 균형을 맞춰 값 전체를 잘라낸다
const SENSITIVE_BRACKET_RE = new RegExp(
  `(${SENSITIVE_KEY_CHARS})\\\\?["']?\\s*[:=]\\s*[\\[{]`,
  "gi",
);
// XML·SOAP 게이트웨이 응답의 <token>…</token> — =·: 구분자가 없어 위
// 패턴들이 못 잡는다. 안쪽에 다른 태그가 중첩돼 있어도 잡히게 태그가
// 아닌 문자만이 아니라 임의 내용까지 비탐욕으로 매칭한다
const SENSITIVE_XML_RE = new RegExp(
  `<\\s*(${SENSITIVE_KEY_CHARS})[^>]*>[\\s\\S]*?<\\/\\s*\\1\\s*>`,
  "gi",
);

/** 민감 키 뒤의 `{…}`·`[…]` 값을 균형 맞춰 통째로 마스킹한다 */
function maskBracketed(s: string): string {
  let out = "";
  let pos = 0;
  let m: RegExpExecArray | null;
  SENSITIVE_BRACKET_RE.lastIndex = 0;
  while ((m = SENSITIVE_BRACKET_RE.exec(s))) {
    const openIdx = SENSITIVE_BRACKET_RE.lastIndex - 1;
    let depth = 0;
    let inStr: string | null = null;
    let esc = false;
    let end = s.length;
    for (let i = openIdx; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === inStr) inStr = null;
        continue;
      }
      if (c === '"' || c === "'") inStr = c;
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    out += `${s.slice(pos, openIdx)}***`;
    pos = end;
    SENSITIVE_BRACKET_RE.lastIndex = end;
  }
  return out + s.slice(pos);
}
const MAX_STRING = 500;
const MAX_DEPTH = 3;
const MAX_KEYS = 20;

/**
 * 요약 저장용 축소 — 민감 키 마스킹, 문자열·깊이·키 수·배열 제한.
 * 중첩 원시값(숫자·불리언·null)은 그대로 보존한다.
 * 문자열 안의 Bearer 토큰·URL 쿼리·민감 key=value도 스크럽한다 — 에러
 * 메시지나 문자열화된 JSON으로 우회 유출되는 것을 막는다.
 */
export function summarize(out: unknown, depth = 0): unknown {
  if (out === null || out === undefined) return out;
  if (typeof out === "string") {
    // 이스케이프는 겹쳐 숨길 수 있다(`to\u005cu006ben` → `to\u006ben` →
    // `token`) — 한 번만 풀면 민감 키가 살아남으므로 고정점까지 반복한다.
    // 각 패스는 `\uXXXX`를 소비해 문자를 만들 뿐 다시 `\`를 만들지 않으므로
    // 중첩 깊이는 입력 길이로 한계가 있다 — 상한도 길이에서 도출한다
    let masked = out;
    const escLimit = Math.ceil(out.length / 6) + 2;
    for (let i = 0; i < escLimit; i++) {
      const next = masked
        .replace(UNICODE_ESC_RE, (_, h: string) =>
          String.fromCharCode(parseInt(h, 16)),
        )
        .replace(ESCAPED_SLASH_RE, "/");
      if (next === masked) break;
      masked = next;
    }
    // 민감 키의 중첩 객체·배열은 ASSIGN보다 먼저 잘라야 한다 — ASSIGN이
    // `token: {`의 {까지만 먹으면 안쪽 일반 키의 비밀이 그대로 남는다
    masked = maskBracketed(masked);
    masked = masked
      .replace(AUTH_SCHEME_RE, "$1 ***")
      .replace(EMBEDDED_URL_RE, (u) => u.split(/[?#]/)[0])
      .replace(EMBEDDED_REL_URL_RE, (u) => u.split(/[?#]/)[0])
      .replace(USERINFO_RE, "//***@");
    masked = masked
      .replace(SENSITIVE_QUOTED_RE, '$1$2"***"')
      .replace(SENSITIVE_ASSIGN_RE, "$1$2***")
      .replace(SENSITIVE_XML_RE, "<$1>***</$1>")
      .replace(BASE64_RUN_RE, "***");
    return masked.length > MAX_STRING
      ? `${masked.slice(0, MAX_STRING)}…`
      : masked;
  }
  if (typeof out !== "object") return out; // number·boolean·bigint 등
  if (Array.isArray(out)) {
    return `[${out.length} items]`;
  }
  if (depth >= MAX_DEPTH) return "[truncated]";
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(out).slice(0, MAX_KEYS)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      result[k] = "***";
    } else if (URL_KEY_RE.test(k) && typeof v === "string") {
      // 쿼리·프래그먼트를 먼저 자른 뒤 공통 스크럽 — 경로만 남기되 값 안의
      // 비밀도 지운다
      result[k] = summarize(v.split(/[?#]/)[0], depth + 1);
    } else {
      result[k] = summarize(v, depth + 1);
    }
  }
  return result;
}
