import type { ExternalCallResult } from "../db/schema";


/** 외부 HTTP 호출 실패. retryAfterMs는 Retry-After 헤더 해석값 */
export class ExternalHttpError extends Error {
  constructor(
    public status: number,
    public retryAfterMs?: number,
    message?: string,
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

/** external_calls.result 분류 (공고: 인증 오류는 별도 감지) */
export function classifyError(e: unknown): Exclude<ExternalCallResult, "success" | "field_mismatch"> {
  if (e instanceof ExternalHttpError) {
    if (e.status === 401 || e.status === 403) return "auth_error";
    if (e.status >= 500) return "http_5xx";
    return "http_4xx";
  }
  return "timeout"; // TimeoutError·네트워크 오류·기타
}

/** 재시도 가능: 429·5xx·timeout·네트워크. 4xx·인증은 즉시 실패 */
export function isRetryable(e: unknown): boolean {
  if (e instanceof TimeoutError) return true;
  if (e instanceof ExternalHttpError) {
    return e.status === 429 || e.status >= 500;
  }
  return true; // 네트워크/기타 오류는 일단 재시도
}

/** 지수 백오프. Retry-After가 있으면 우선한다 */
export function backoffDelay(
  attempt: number,
  baseMs: number,
  maxMs: number,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined) return retryAfterMs;
  return Math.min(baseMs * 2 ** (attempt - 1), maxMs);
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 각 시도 실패 시 호출 (attempt는 1부터) */
  onAttemptFailed?: (attempt: number, error: unknown) => void | Promise<void>;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = 3,
    baseDelayMs = 100,
    maxDelayMs = 5000,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    onAttemptFailed,
  } = opts;

  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await fn();
    } catch (e) {
      await onAttemptFailed?.(attempt, e);
      if (attempt >= maxAttempts || !isRetryable(e)) throw e;
      await sleep(backoffDelay(attempt, baseDelayMs, maxDelayMs, e instanceof ExternalHttpError ? e.retryAfterMs : undefined));
    }
  }
}
