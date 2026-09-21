import { describe, expect, it, vi } from "vitest";
import {
  backoffDelay,
  classifyError,
  ExternalHttpError,
  isRetryable,
  TimeoutError,
  withRetry,
} from "@/lib/retry";

describe("에러 분류", () => {
  it("HTTP 상태코드를 결과로 분류한다", () => {
    expect(classifyError(new ExternalHttpError(400))).toBe("http_4xx");
    expect(classifyError(new ExternalHttpError(404))).toBe("http_4xx");
    expect(classifyError(new ExternalHttpError(401))).toBe("auth_error");
    expect(classifyError(new ExternalHttpError(403))).toBe("auth_error");
    expect(classifyError(new ExternalHttpError(500))).toBe("http_5xx");
    expect(classifyError(new ExternalHttpError(503))).toBe("http_5xx");
    expect(classifyError(new TimeoutError())).toBe("timeout");
    expect(classifyError(new Error("ECONNRESET"))).toBe("timeout");
    expect(classifyError("weird")).toBe("timeout");
  });
});

describe("재시도 가능 여부", () => {
  it("429·5xx·timeout·네트워크 오류는 재시도한다", () => {
    expect(isRetryable(new ExternalHttpError(429))).toBe(true);
    expect(isRetryable(new ExternalHttpError(500))).toBe(true);
    expect(isRetryable(new TimeoutError())).toBe(true);
    expect(isRetryable(new Error("fetch failed"))).toBe(true);
  });

  it("4xx·인증 오류는 재시도하지 않는다 (자동 토큰 재발급 금지)", () => {
    expect(isRetryable(new ExternalHttpError(400))).toBe(false);
    expect(isRetryable(new ExternalHttpError(401))).toBe(false);
    expect(isRetryable(new ExternalHttpError(403))).toBe(false);
    expect(isRetryable(new ExternalHttpError(422))).toBe(false);
  });

  it("프로그래밍 오류(TypeError 등)는 재시도하지 않는다", () => {
    expect(isRetryable(new TypeError("cannot read property"))).toBe(false);
    expect(isRetryable("weird string")).toBe(false);
  });

  it("Node fetch의 DOMException 타임아웃/중단은 재시도한다", () => {
    const timeout = new Error("The operation timed out");
    timeout.name = "TimeoutError";
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(isRetryable(timeout)).toBe(true);
    expect(isRetryable(abort)).toBe(true);
  });
});

describe("지수 백오프", () => {
  it("시도마다 지수적으로 증가하고 상한을 지킨다", () => {
    expect(backoffDelay(1, 100, 5000)).toBe(100);
    expect(backoffDelay(2, 100, 5000)).toBe(200);
    expect(backoffDelay(3, 100, 5000)).toBe(400);
    expect(backoffDelay(10, 100, 5000)).toBe(5000);
  });

  it("Retry-After 헤더가 있으면 그 값을 우선하되 상한을 지킨다", () => {
    expect(backoffDelay(1, 100, 5000, 2000)).toBe(2000);
    expect(backoffDelay(1, 100, 5000, 50)).toBe(50);
    // 서버 지시 대기는 자체 백오프 상한(5s)보다 길게 허용, 별도 상한(30s)까지만
    expect(backoffDelay(1, 100, 5000, 10_000)).toBe(10_000);
    expect(backoffDelay(1, 100, 5000, 999_999)).toBe(30_000);
  });

  it("비정상 Retry-After(음수·NaN)는 자체 백오프로 되돌린다", () => {
    expect(backoffDelay(1, 100, 5000, -1)).toBe(100);
    expect(backoffDelay(1, 100, 5000, Number.NaN)).toBe(100);
  });
});

describe("withRetry", () => {
  const sleep = vi.fn().mockResolvedValue(undefined);

  it("첫 시도 성공이면 재시도하지 않는다", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    expect(await withRetry(fn, { sleep })).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("429 뒤 성공하면 Retry-After만큼 기다리고 재시도한다", async () => {
    sleep.mockClear();
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new ExternalHttpError(429, 1500))
      .mockResolvedValue("ok");
    expect(await withRetry(fn, { sleep })).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1500);
  });

  it("재시도 불가 오류는 즉시 던진다", async () => {
    const fn = vi.fn().mockRejectedValue(new ExternalHttpError(400));
    await expect(withRetry(fn, { sleep })).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("인증 오류도 즉시 던진다", async () => {
    const fn = vi.fn().mockRejectedValue(new ExternalHttpError(401));
    await expect(withRetry(fn, { sleep })).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("최대 시도를 넘기면 마지막 오류를 던진다", async () => {
    const fn = vi.fn().mockRejectedValue(new ExternalHttpError(500));
    await expect(withRetry(fn, { sleep, maxAttempts: 3 })).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("지수 백오프 시퀀스로 대기한다", async () => {
    sleep.mockClear();
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new ExternalHttpError(500))
      .mockRejectedValueOnce(new ExternalHttpError(500))
      .mockResolvedValue("ok");
    await withRetry(fn, {
      sleep,
      baseDelayMs: 100,
      maxDelayMs: 5000,
      jitter: () => 1, // 결정론 주입 — 지터 없는 천장값 검증
    });
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([100, 200]);
  });

  it("자체 백오프에는 지터가 적용되고 Retry-After에는 적용되지 않는다", async () => {
    sleep.mockClear();
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new ExternalHttpError(500))
      .mockRejectedValueOnce(new ExternalHttpError(429, 300))
      .mockResolvedValue("ok");
    await withRetry(fn, { sleep, baseDelayMs: 100, jitter: () => 0.5 });
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([50, 300]);
  });

  it("onAttemptFailed가 던져도 원본 오류와 재시도 판단이 유지된다", async () => {
    const onAttemptFailed = vi.fn().mockRejectedValue(new Error("hook bug"));
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new ExternalHttpError(500))
      .mockResolvedValue("ok");
    expect(await withRetry(fn, { sleep, onAttemptFailed })).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
    // 재시도 불가 오류에서 훅이 던져도 원본 오류가 전파된다
    const orig = new ExternalHttpError(400);
    const fn2 = vi.fn().mockRejectedValue(orig);
    await expect(
      withRetry(fn2, { sleep, onAttemptFailed }),
    ).rejects.toBe(orig);
  });
});
