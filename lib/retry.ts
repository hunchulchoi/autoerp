import type { ExternalCallResult } from "../db/schema";

/** 외부 HTTP 호출 실패. retryAfterMs는 Retry-After 헤더 해석값 */
export class ExternalHttpError extends Error {
  constructor(
    public status: number,
    public retryAfterMs?: number,
    message?: string,
    /** 계약 위반 응답 등 재시도가 무의미한 경우 true — status와 무관하게 즉시 실패 */
    public nonRetryable = false,
  ) {
    super(message ?? `HTTP ${status}`);
    this.name = "ExternalHttpError";
  }
}

export class TimeoutError extends Error {
  constructor(message = "timeout") {
    super(message);
    this.name = "TimeoutError";
  }
}

/** 일시적 네트워크 오류 패턴 (Node fetch/undici·socket 계열) */
const NETWORK_ERROR_RE =
  /fetch failed|ECONNRESET|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ECONNABORTED|socket|network/i;

function isNetworkError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  // Node fetch(undici) 타임아웃/중단은 DOMException이므로 name으로 식별
  if (e.name === "TimeoutError" || e.name === "AbortError") return true;
  if (NETWORK_ERROR_RE.test(e.message)) return true;
  const code = (e as NodeJS.ErrnoException).code;
  return typeof code === "string" && NETWORK_ERROR_RE.test(code);
}

/**
 * external_calls.result 분류 (공고: 인증 오류는 별도 감지).
 * 비HTTP 오류는 스키마 enum 한계상 timeout으로 기록하되,
 * 실제 재시도 여부는 isRetryable이 별도로 판단한다.
 */
export function classifyError(
  e: unknown,
): Exclude<ExternalCallResult, "success" | "field_mismatch"> {
  if (e instanceof ExternalHttpError) {
    if (e.status === 401 || e.status === 403) return "auth_error";
    if (e.status >= 500) return "http_5xx";
    return "http_4xx";
  }
  return "timeout";
}

/**
 * 재시도 가능: 429·5xx·TimeoutError·알려진 네트워크 오류만.
 * 4xx·인증 오류·프로그래밍 오류(TypeError 등)는 즉시 실패한다
 * (하이웍스 Mock 계약: 자동 토큰 재발급 금지).
 */
export function isRetryable(e: unknown): boolean {
  if (e instanceof TimeoutError) return true;
  if (e instanceof ExternalHttpError) {
    if (e.nonRetryable) return false;
    return e.status === 429 || e.status >= 500;
  }
  return isNetworkError(e);
}

/**
 * 지수 백오프. Retry-After가 있으면 우선하되 maxRetryAfterMs 상한을 지킨다
 * (maxMs는 자체 백오프용, 서버 지시 대기는 더 길게 허용).
 * 음수·NaN 등 비정상 입력은 자체 백오프로 되돌린다.
 */
export function backoffDelay(
  attempt: number,
  baseMs: number,
  maxMs: number,
  retryAfterMs?: number,
  maxRetryAfterMs = 30_000,
): number {
  if (retryAfterMs !== undefined && retryAfterMs >= 0 && Number.isFinite(retryAfterMs)) {
    return Math.min(retryAfterMs, maxRetryAfterMs);
  }
  return Math.min(baseMs * 2 ** (attempt - 1), maxMs);
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 서버 지시 Retry-After의 허용 상한 (기본 30s) */
  maxRetryAfterMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 지터 난수 소스 [0,1) — 자체 백오프에만 적용, 테스트에서 결정론 주입 */
  jitter?: () => number;
  /** 각 시도 실패 시 호출 (attempt는 1부터). 오류를 던져도 무시된다 */
  onAttemptFailed?: (attempt: number, error: unknown) => void | Promise<void>;
  /**
   * 추가 재시도 조건 — false를 반환하면 isRetryable과 무관하게 즉시 실패.
   * 비멱등 POST의 모호한 실패(5xx·타임아웃) 재전송을 막을 때 사용한다.
   */
  onlyRetryIf?: (error: unknown) => boolean;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = 3,
    baseDelayMs = 100,
    maxDelayMs = 5000,
    maxRetryAfterMs = 30_000,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    jitter = Math.random,
    onAttemptFailed,
    onlyRetryIf,
  } = opts;

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      try {
        await onAttemptFailed?.(attempt, e);
      } catch {
        // 관측 훅 실패가 원본 오류·재시도 판단을 덮지 않도록 삼킨다
      }
      if (
        attempt >= maxAttempts ||
        !isRetryable(e) ||
        (onlyRetryIf && !onlyRetryIf(e))
      )
        throw e;
      const retryAfterMs =
        e instanceof ExternalHttpError ? e.retryAfterMs : undefined;
      // 서버 지시 대기가 상한을 넘으면 재시도하지 않는다 — 일찍 재시도해
      // 다시 429를 받고 시도 횟수만 소진하는 것을 방지
      if (
        retryAfterMs !== undefined &&
        Number.isFinite(retryAfterMs) &&
        retryAfterMs > maxRetryAfterMs
      )
        throw e;
      let delay = backoffDelay(
        attempt,
        baseDelayMs,
        maxDelayMs,
        retryAfterMs,
        maxRetryAfterMs,
      );
      // 자체 백오프에만 full jitter — 동시 장애 시 재시도 충돌 완화.
      // 서버가 지시한 Retry-After는 지터 없이 지킨다.
      if (retryAfterMs === undefined) delay = Math.floor(delay * jitter());
      await sleep(delay);
    }
  }
}
