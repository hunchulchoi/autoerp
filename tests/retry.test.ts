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
});

describe("지수 백오프", () => {
  it("시도마다 지수적으로 증가하고 상한을 지킨다", () => {
    expect(backoffDelay(1, 100, 5000)).toBe(100);
    expect(backoffDelay(2, 100, 5000)).toBe(200);
    expect(backoffDelay(3, 100, 5000)).toBe(400);
    expect(backoffDelay(10, 100, 5000)).toBe(5000);
  });

  it("Retry-After 헤더가 있으면 그 값을 우선한다", () => {
    expect(backoffDelay(1, 100, 5000, 2000)).toBe(2000);
    expect(backoffDelay(1, 100, 5000, 50)).toBe(50);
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
});
