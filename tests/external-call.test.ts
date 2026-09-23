import { describe, expect, it, vi } from "vitest";
import { runExternalCall, summarize } from "@/lib/external-call";
import { ExternalHttpError, TimeoutError } from "@/lib/retry";
import { hasDb } from "./env";

function fakeDb() {
  const rows: Record<string, unknown>[] = [];
  const db = {
    insert: vi.fn(() => ({
      values: vi.fn((v: Record<string, unknown>) => {
        rows.push(v);
        return Promise.resolve();
      }),
    })),
  };
  return { db, rows };
}

const meta = {
  orderId: "o-1",
  provider: "ecount" as const,
  operation: "registerSlip",
  correlationId: "corr-1",
  idempotencyKey: "idem-1",
  requestSummary: { lines: 2 },
};

describe("runExternalCall (mock)", () => {
  const sleep = vi.fn().mockResolvedValue(undefined);

  it("성공 호출을 시도 1·result success로 기록한다", async () => {
    const { db, rows } = fakeDb();
    const out = await runExternalCall(
      db as never,
      meta,
      async () => ({ slipNo: "S1" }),
      { sleep },
    );
    expect(out).toEqual({ slipNo: "S1" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: "ecount",
      operation: "registerSlip",
      correlationId: "corr-1",
      idempotencyKey: "idem-1",
      attempt: 1,
      result: "success",
    });
  });

  it("재시도하면 각 시도를 별도 행으로 기록한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new ExternalHttpError(500))
      .mockResolvedValue({ ok: true });
    const out = await runExternalCall(db as never, meta, fn, { sleep });
    expect(out).toEqual({ ok: true });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ attempt: 1, result: "http_5xx" });
    expect(rows[1]).toMatchObject({ attempt: 2, result: "success" });
  });

  it("최종 실패도 기록하고 오류를 다시 던진다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi.fn().mockRejectedValue(new TimeoutError("t/o"));
    await expect(
      runExternalCall(db as never, meta, fn, { sleep, maxAttempts: 2 }),
    ).rejects.toThrow();
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.result === "timeout")).toBe(true);
  });

  it("인증 오류는 재시도 없이 auth_error로 기록한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi.fn().mockRejectedValue(new ExternalHttpError(401));
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    expect(rows).toHaveLength(1);
    expect(rows[0].result).toBe("auth_error");
  });

  it("429는 http_4xx로 기록하고 Retry-After 대기 후 재시도한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new ExternalHttpError(429, 300))
      .mockResolvedValue({ ok: true });
    await runExternalCall(db as never, meta, fn, { sleep });
    expect(sleep).toHaveBeenCalledWith(300);
    expect(rows[0].result).toBe("http_4xx");
    expect(rows[1].result).toBe("success");
  });

  it("성공 이력 기록 실패가 외부 호출 재실행으로 이어지지 않는다 (이중 실행 방지)", async () => {
    const rows: Record<string, unknown>[] = [];
    let insertCount = 0;
    const db = {
      insert: vi.fn(() => ({
        values: vi.fn((v: Record<string, unknown>) => {
          insertCount += 1;
          if (insertCount === 1) return Promise.reject(new Error("db down"));
          rows.push(v);
          return Promise.resolve();
        }),
      })),
    };
    const fn = vi.fn().mockResolvedValue({ slipNo: "S1" });
    const out = await runExternalCall(db as never, meta, fn, { sleep });
    expect(out).toEqual({ slipNo: "S1" });
    expect(fn).toHaveBeenCalledTimes(1); // 비멱등 API 이중 실행 방지
  });

  it("응답 요약은 민감 키를 마스킹하고 큰 값을 축소한다", async () => {
    const { db, rows } = fakeDb();
    await runExternalCall(
      db as never,
      meta,
      async () => ({
        access_token: "secret-token-value",
        slipNo: "S1",
        nested: { deep: { deeper: { tooDeep: "x" } } },
        big: "x".repeat(10_000),
      }),
      { sleep },
    );
    const summary = rows[0].responseSummary as Record<string, unknown>;
    expect(summary.access_token).toBe("***");
    expect(summary.slipNo).toBe("S1");
    expect((summary.big as string).length).toBeLessThan(600);
    expect(summary.nested).toEqual({ deep: { deeper: "[truncated]" } });
  });

  it("응답 요약은 중첩 원시값(숫자·불리언·null)을 그대로 보존한다", async () => {
    const { db, rows } = fakeDb();
    await runExternalCall(
      db as never,
      meta,
      async () => ({ count: 5, ok: true, nothing: null }),
      { sleep },
    );
    expect(rows[0].responseSummary).toEqual({
      count: 5,
      ok: true,
      nothing: null,
    });
  });

  it("실패 기록의 에러 메시지도 길이 제한을 적용한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi
      .fn()
      .mockRejectedValue(new ExternalHttpError(400, undefined, "x".repeat(5_000)));
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const summary = rows[0].responseSummary as { error: string };
    expect(summary.error.length).toBeLessThan(600);
  });

  it("extractExternalId로 성공 응답의 외부 식별자를 기록한다", async () => {
    const { db, rows } = fakeDb();
    await runExternalCall(
      db as never,
      { ...meta, extractExternalId: (r: { slipNo: string }) => r.slipNo },
      async () => ({ slipNo: "SLIP-9" }),
      { sleep },
    );
    expect(rows[0].externalId).toBe("SLIP-9");
  });

  it("응답 요약은 state·hmac·base64·URL 쿼리·Bearer 토큰을 마스킹한다", async () => {
    const { db, rows } = fakeDb();
    await runExternalCall(
      db as never,
      meta,
      async () => ({
        approvalId: "AID-1",
        state: '{"hmac":"abc"}',
        hmac: "abc123",
        base64: "JVBERi0=",
        loginUrl: "http://mock.test/popup?token=secret123",
        callback_url: "http://cb.test/x?sig=zzz#frag",
      }),
      { sleep },
    );
    const s = rows[0].responseSummary as Record<string, unknown>;
    expect(s.approvalId).toBe("AID-1");
    expect(s.state).toBe("***");
    expect(s.hmac).toBe("***");
    expect(s.base64).toBe("***");
    // URL은 경로만 남기고 쿼리·프래그먼트를 자른다
    expect(s.loginUrl).toBe("http://mock.test/popup");
    expect(s.callback_url).toBe("http://cb.test/x");
  });

  it("실패 요약의 평문 Bearer 토큰도 마스킹한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi
      .fn()
      .mockRejectedValue(new Error("401 Authorization: Bearer leak-me-token"));
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const s = rows[0].responseSummary as { error: string };
    expect(s.error).not.toContain("leak-me-token");
  });

  it("요청 요약도 같은 마스킹을 거친다 — state·URL 쿼리 토큰", async () => {
    const { db, rows } = fakeDb();
    await runExternalCall(
      db as never,
      {
        ...meta,
        requestSummary: {
          formId: "F1",
          callbackUrl: "http://cb.test/x?token=req-secret",
          state: '{"hmac":"abc"}',
        },
      },
      async () => ({ ok: true }),
      { sleep },
    );
    const s = rows[0].requestSummary as Record<string, unknown>;
    expect(s.formId).toBe("F1");
    expect(s.state).toBe("***");
    expect(s.callbackUrl).toBe("http://cb.test/x");
  });

  it("에러 문자열 안의 URL 쿼리·hmac=·base64= 값도 스크럽한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi.fn().mockRejectedValue(
      new Error(
        'callback rejected https://app.test/cb?state=SENTINEL_STATE; {"hmac":"SENTINEL_HMAC"} base64=SENTINEL_FILE',
      ),
    );
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const s = rows[0].responseSummary as { error: string };
    expect(s.error).not.toContain("SENTINEL_STATE");
    expect(s.error).not.toContain("SENTINEL_HMAC");
    expect(s.error).not.toContain("SENTINEL_FILE");
    expect(s.error).toContain("https://app.test/cb");
  });

  it("base64 패딩·합성 키(access_token)·이스케이프 JSON도 스크럽한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi.fn().mockRejectedValue(
      new Error(
        'base64=U0VDUkVU== access_token=SENTINEL_TOK {\\"hmac\\": \\"SENTINEL_ESC\\"}',
      ),
    );
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const s = rows[0].responseSummary as { error: string };
    expect(s.error).not.toContain("U0VDUkVU");
    expect(s.error).not.toContain("SENTINEL_TOK");
    expect(s.error).not.toContain("SENTINEL_ESC");
    expect(s.error).toContain("base64=***");
  });

  it("카멜케이스 키(accessToken)·공백 포함 값도 스크럽한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi.fn().mockRejectedValue(
      new Error(
        'hiworks → 400 {"message":"{\\"accessToken\\":\\"SENTINEL_CAMEL\\"}"} {"password":"first SENTINEL_SECOND"}',
      ),
    );
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const s = rows[0].responseSummary as { error: string };
    expect(s.error).not.toContain("SENTINEL_CAMEL");
    expect(s.error).not.toContain("SENTINEL_SECOND");
    expect(s.error).not.toContain("first");
  });

  it("따옴표 값 내부의 이스케이프 따옴표·줄바꿈 뒤 내용도 스크럽한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi.fn().mockRejectedValue(
      new Error(
        'bad {"password":"first \\"SENTINEL_ESC_INNER\\" third"} token="line1\nSENTINEL_NL" secret=\'x"SENTINEL_OPP"y\'',
      ),
    );
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const s = rows[0].responseSummary as { error: string };
    expect(s.error).not.toContain("SENTINEL_ESC_INNER");
    expect(s.error).not.toContain("SENTINEL_NL");
    expect(s.error).not.toContain("SENTINEL_OPP");
  });

  it("url·uri를 포함하는 키의 값도 Bearer·key=value 비밀을 스크럽한다", async () => {
    const { db, rows } = fakeDb();
    await runExternalCall(
      db as never,
      meta,
      async () => ({
        // uri를 포함하는 키 — 문자열 스크럽을 건너뛰면 값 안의 비밀이 새나간다
        securityMessage: "Bearer SENTINEL_TOK password=SENTINEL_PW",
        redirectUri: "https://app.test/cb?state=SENTINEL_STATE",
        // 상대·프로토콜 상대 URL도 쿼리·프래그먼트를 남기지 않는다
        popupUrl: "/approval/popup?code=SENTINEL_CODE#SENTINEL_FRAG",
        loginUrl: "//cdn.test/x?token=SENTINEL_T2",
      }),
      { sleep },
    );
    const s = rows[0].responseSummary as Record<string, unknown>;
    expect(String(s.securityMessage)).not.toContain("SENTINEL_TOK");
    expect(String(s.securityMessage)).not.toContain("SENTINEL_PW");
    expect(s.redirectUri).toBe("https://app.test/cb");
    expect(s.popupUrl).toBe("/approval/popup");
    expect(s.loginUrl).toBe("//cdn.test/x");
  });

  it("하이픈 키(api-key·x-api-key)도 마스킹한다", async () => {
    const { db, rows } = fakeDb();
    await runExternalCall(
      db as never,
      meta,
      async () => ({
        "api-key": "SENTINEL_KEY",
        "x-api-key": "SENTINEL_XKEY",
      }),
      { sleep },
    );
    const s = rows[0].responseSummary as Record<string, unknown>;
    expect(s["api-key"]).toBe("***");
    expect(s["x-api-key"]).toBe("***");
    expect(String(rows[0].responseSummary)).not.toContain("SENTINEL_KEY");
  });

  it("이스케이프된 민감 키(\\u)·이스케이프 슬래시 URL도 스크럽한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi.fn().mockRejectedValue(
      new Error(
        'bad {"to\\u006ben":"SENTINEL_UESC"} see https:\\/\\/h.test\\/cb?code=SENTINEL_ESC_URL',
      ),
    );
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const s = rows[0].responseSummary as { error: string };
    expect(s.error).not.toContain("SENTINEL_UESC");
    expect(s.error).not.toContain("SENTINEL_ESC_URL");
    expect(s.error).toContain("https://h.test/cb");
  });

  it("이중 이스케이프된 민감 키도 풀어서 스크럽한다", async () => {
    // `to\u005cu006ben` → 1차 디코딩 `to\u006ben` → 2차 `token`
    const raw = String.raw`to\u005cu006ben=SENTINEL_2ESC`;
    expect(String(summarize(raw))).not.toContain("SENTINEL_2ESC");
    const { db, rows } = fakeDb();
    const fn = vi
      .fn()
      .mockRejectedValue(new Error(String.raw`fail to\u005cu006ben=SENTINEL_2ESC_B`));
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    expect((rows[0].responseSummary as { error: string }).error).not.toContain(
      "SENTINEL_2ESC_B",
    );
  });

  it("민감 키의 중첩 객체·XML 태그 안의 비밀도 마스킹한다", async () => {
    // `token: {"value": "..."}` — ASSIGN이 {까지만 먹으면 안쪽이 새고,
    // <token>…</token>는 =·: 구분자가 없어 일반 패턴이 못 잡는다
    const fn = vi.fn().mockRejectedValue(
      new Error(
        'API failed: token: {"value": "SENTINEL_NESTED"} <api_key>SENTINEL_XML</api_key>',
      ),
    );
    const { db, rows } = fakeDb();
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const err = (rows[0].responseSummary as { error: string }).error;
    expect(err).not.toContain("SENTINEL_NESTED");
    expect(err).not.toContain("SENTINEL_XML");
  });

  it("문자열화된 중첩 JSON·중첩 XML·깊은 이스케이프도 스크럽한다", () => {
    // {"token":{"value": "…"}} — 따옴표 붙은 키 뒤의 브래킷
    expect(
      String(summarize(JSON.stringify({ token: { value: "SENTINEL_NJ" } }))),
    ).not.toContain("SENTINEL_NJ");
    // <token><value>…</value></token> — 태그 안의 태그
    expect(
      String(summarize("<token><value>SENTINEL_NX</value></token>")),
    ).not.toContain("SENTINEL_NX");
    // 속성 붙은 태그 — <token id="1">…</token>
    expect(
      String(summarize('<token id="1">SENTINEL_ATTR</token>')),
    ).not.toContain("SENTINEL_ATTR");
    // 11중 이스케이프 — 고정 루프 상한으로는 부족한 깊이
    let key = "to\\u006ben";
    for (let i = 0; i < 11; i++) key = key.replaceAll("\\", "\\u005c");
    expect(String(summarize(`${key}=SENTINEL_DEEP`))).not.toContain(
      "SENTINEL_DEEP",
    );
  });

  it("URL 인증정보(user:pass@)·평문 상대 URL 쿼리도 남기지 않는다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi
      .fn()
      .mockRejectedValue(
        new Error(
          "auth https://user:SENTINEL_PW@h.test/cb rel /cb?code=SENTINEL_REL",
        ),
      );
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const s = rows[0].responseSummary as { error: string };
    expect(s.error).not.toContain("SENTINEL_PW");
    expect(s.error).not.toContain("SENTINEL_REL");
    expect(s.error).toContain("https://***@h.test/cb");
  });

  it("Basic·Digest 등 다른 인증 스킴의 자격증명도 마스킹한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi
      .fn()
      .mockRejectedValue(
        new Error(
          "401 Authorization: Basic dXNlcjpTRU5USU5FTF9QQVNT Digest SENTINEL_DIGEST",
        ),
      );
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const s = rows[0].responseSummary as { error: string };
    expect(s.error).not.toContain("dXNlcjpTRU5USU5FTF9QQVNT");
    expect(s.error).not.toContain("SENTINEL_DIGEST");
    // 스킴 명칭은 남는다 — 비캡처 그룹이면 "$1" 리터럴이 새어 나온다
    // (Authorization 키 값 자체는 민감 단어로 마스킹되므로 Digest로 확인)
    expect(s.error).toContain("Digest ***");
    expect(s.error).not.toContain("$1");
  });

  it("URL-safe base64(-·_ 포함)의 키 없는 긴 블롭도 마스킹한다", async () => {
    const { db, rows } = fakeDb();
    const fn = vi
      .fn()
      .mockRejectedValue(
        new Error("token blob eyJzZW5zaXRpdmUtcGF5bG9hZF9kYXRhLXZlcnlfbG9uZw"),
      );
    await expect(
      runExternalCall(db as never, meta, fn, { sleep }),
    ).rejects.toThrow();
    const s = rows[0].responseSummary as { error: string };
    expect(s.error).not.toContain("eyJzZW5zaXRpdmUtcGF5bG9hZF9kYXRhLXZlcnlfbG9uZw");
  });

  it("approval_key·키 없는 긴 base64 블롭도 마스킹한다", async () => {
    const { db, rows } = fakeDb();
    await runExternalCall(
      db as never,
      meta,
      async () => ({
        approvalKey: "SENTINEL_AK",
        approvalId: "AID-9", // 식별자는 남긴다
        data: "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkwMTIzNDU2Nzg5",
      }),
      { sleep },
    );
    const s = rows[0].responseSummary as Record<string, unknown>;
    expect(s.approvalKey).toBe("***");
    expect(s.approvalId).toBe("AID-9");
    expect(String(s.data)).not.toContain("QUJDREVGR0hJ");
  });
});

describe.skipIf(!hasDb)("runExternalCall (실DB)", () => {
  it("external_calls에 호출 이력이 남는다", async () => {
    const { createDb, schema } = await import("@/db");
    const { eq } = await import("drizzle-orm");
    const db = createDb();
    const cid = `corr-${Date.now()}`;
    await runExternalCall(
      db,
      {
        orderId: null,
        provider: "ecount",
        operation: "authZone",
        correlationId: cid,
      },
      async () => ({ zone: "test" }),
      { sleep: vi.fn() },
    );
    const rows = await db
      .select()
      .from(schema.externalCalls)
      .where(eq(schema.externalCalls.correlationId, cid));
    expect(rows).toHaveLength(1);
    expect(rows[0].result).toBe("success");
  });
});
