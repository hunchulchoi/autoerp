import { schema, type Db } from "../db";
import type { ExternalCallResult, ExternalProvider } from "../db/schema";
import { classifyError, withRetry, type RetryOptions } from "./retry";

export interface ExternalCallMeta {
  orderId?: string | null;
  provider: ExternalProvider;
  operation: string;
  correlationId: string;
  idempotencyKey?: string;
  requestSummary?: Record<string, unknown>;
}

/**
 * 외부 API 호출 래퍼 — 공고 19·Mock 계약의 관측성 요구:
 * 모든 호출을 correlationId/idempotencyKey/시도 횟수/결과와 함께
 * external_calls에 남긴다. 재시도 시 각 시도가 별도 행이 된다.
 *
 * 실패는 호출부로 다시 던지며, 어느 단계에서 멈췄는지는
 * purchase_orders.failed_step으로 보존한다.
 */
export async function runExternalCall<T>(
  db: Pick<Db, "insert">,
  meta: ExternalCallMeta,
  fn: () => Promise<T>,
  retry: RetryOptions = {},
): Promise<T> {
  const record = (
    attempt: number,
    result: string,
    responseSummary?: unknown,
  ) =>
    db.insert(schema.externalCalls).values({
      orderId: meta.orderId ?? null,
      provider: meta.provider,
      operation: meta.operation,
      correlationId: meta.correlationId,
      idempotencyKey: meta.idempotencyKey ?? null,
      requestSummary: meta.requestSummary ?? null,
      responseSummary: (responseSummary as Record<string, unknown>) ?? null,
      attempt,
      result: result as ExternalCallResult,
      externalId: null,
    });

  let attempt = 0;
  return withRetry(
    async () => {
      attempt += 1;
      const out = await fn();
      await record(attempt, "success", summarize(out));
      return out;
    },
    {
      ...retry,
      onAttemptFailed: async (a, e) => {
        await record(a, classifyError(e), { error: String(e) });
        await retry.onAttemptFailed?.(a, e);
      },
    },
  );
}

/** 응답 요약은 저장용으로 축소한다 (민감·대형 페이로드 방지) */
function summarize(out: unknown): Record<string, unknown> {
  if (out !== null && typeof out === "object") {
    const entries = Object.entries(out as Record<string, unknown>).slice(0, 20);
    return Object.fromEntries(entries);
  }
  return { value: out };
}
