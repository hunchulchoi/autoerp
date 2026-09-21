import { describe, expect, it, vi } from "vitest";
import type { Db } from "../db";
import { EcountAdapter, parseRetryAfter, SessionExpiredError } from "../lib/ecount";
import { ExternalHttpError } from "../lib/retry";

type FetchCall = { url: string; init?: RequestInit };

function fakeDb(recorded: Record<string, unknown>[] = []) {
  return {
    insert: () => ({
      values: async (v: Record<string, unknown>) => {
        recorded.push(v);
      },
    }),
    recorded,
  } as unknown as Db & { recorded: Record<string, unknown>[] };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeAdapter(
  handler: (call: FetchCall) => Response | Promise<Response>,
  opts: {
    recorded?: Record<string, unknown>[];
    retry?: ConstructorParameters<typeof EcountAdapter>[0]["retry"];
    zone?: string;
    baseUrl?: string;
  } = {},
) {
  const calls: FetchCall[] = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return handler(call);
  };
  const adapter = new EcountAdapter(
    {
      baseUrl: opts.baseUrl ?? "http://mock.test/mock/ecount",
      companyId: "123456",
      userId: "tester",
      apiKey: "mock-key",
      zone: opts.zone,
      fetchImpl: fetchImpl as typeof fetch,
      sessionTtlMs: 60_000,
      retry: opts.retry ?? { maxAttempts: 1 },
    },
    fakeDb(opts.recorded) as Db,
  );
  return { adapter, calls };
}

const authHandler = (sessionId = "SES-1") => (call: FetchCall) => {
  if (call.url.endsWith("/auth/zone")) return jsonResponse({ Data: { ZONE: "AA" } });
  if (call.url.endsWith("/auth/login"))
    return jsonResponse({ Data: { SESSION_ID: sessionId, ZONE: "AA" } });
  return jsonResponse({ error: "unexpected" }, 404);
};

describe("EcountAdapter 인증·세션", () => {
  it("login: zone 조회 후 login으로 세션 확보", async () => {
    const { adapter, calls } = makeAdapter(authHandler());
    const session = await adapter.login();
    expect(session).toBe("SES-1");
    expect(calls.map((c) => c.url)).toEqual([
      "http://mock.test/mock/ecount/auth/zone",
      "http://mock.test/mock/ecount/auth/login",
    ]);
  });

  it("세션은 TTL 안에서 캐시되고 요청에 session 파라미터가 붙는다", async () => {
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      if (call.url.includes("/items")) return jsonResponse({ Data: [] });
      return jsonResponse({}, 404);
    });
    await adapter.get("/items?x=1", { operation: "items.list", correlationId: "c1" });
    await adapter.get("/items?x=2", { operation: "items.list", correlationId: "c2" });
    // zone+login 1회, items 2회
    expect(calls.filter((c) => c.url.includes("/auth/"))).toHaveLength(2);
    expect(calls.filter((c) => c.url.includes("/items"))).toHaveLength(2);
    expect(calls[2].url).toContain("session_id=SES-1");
  });

  it("동시 요청은 로그인을 한 번만 한다", async () => {
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      return jsonResponse({ ok: true });
    });
    await Promise.all([
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
      adapter.get("/items", { operation: "items.list", correlationId: "c2" }),
    ]);
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(1);
  });

  it("세션 만료 응답(401) 시 재로그인 후 1회 재시도", async () => {
    let seq = 0;
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.endsWith("/auth/zone")) return jsonResponse({ Data: { ZONE: "AA" } });
      if (call.url.endsWith("/auth/login"))
        return jsonResponse({ Data: { SESSION_ID: `SES-${++seq}`, ZONE: "AA" } });
      // 첫 세션은 만료된 것으로 간주
      if (call.url.includes("session_id=SES-1")) return jsonResponse({ error: "expired" }, 401);
      return jsonResponse({ ok: true });
    });
    const res = await adapter.get("/items", { operation: "items.list", correlationId: "c1" });
    expect(res).toEqual({ ok: true });
    // 재로그인 후 새 세션으로 재시도
    const lastItems = calls.filter((c) => c.url.includes("/items")).at(-1)!;
    expect(lastItems.url).toContain("session_id=SES-2");
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(2);
  });

  it("본문의 SESSION_EXPIRED 오류도 재로그인 트리거", async () => {
    let expired = true;
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler("SES-2")(call);
      if (expired) {
        expired = false;
        return jsonResponse({ error: { code: "SESSION_EXPIRED" } });
      }
      return jsonResponse({ Data: [] });
    });
    const res = await adapter.get("/items", { operation: "items.list", correlationId: "c1" });
    expect(res).toEqual({ Data: [] });
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(2);
  });

  it("401 외 오류 응답 본문의 SESSION_EXPIRED도 재로그인 트리거", async () => {
    let expired = true;
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      if (expired) {
        expired = false;
        return jsonResponse({ error: { code: "SESSION_EXPIRED" } }, 400);
      }
      return jsonResponse({ Data: [] });
    });
    const res = await adapter.get("/items", { operation: "items.list", correlationId: "c1" });
    expect(res).toEqual({ Data: [] });
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(2);
  });

  it("TTL 만료 후 다음 호출에서 재로그인한다 (zone은 캐시 재사용)", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, calls } = makeAdapter((call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        return jsonResponse({ ok: true });
      });
      await adapter.get("/items?a=1", { operation: "items.list", correlationId: "c1" });
      vi.advanceTimersByTime(61_000); // sessionTtlMs=60_000 초과
      await adapter.get("/items?b=2", { operation: "items.list", correlationId: "c2" });
      expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(2);
      // zone은 불변 캐시 — 재조회하지 않는다
      expect(calls.filter((c) => c.url.includes("/auth/zone"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("재로그인 후에도 세션 만료면 실패 (무한 재인증 없음)", async () => {
    const { adapter } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      return jsonResponse({ error: "expired" }, 401);
    });
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(SessionExpiredError);
  });

  it("로그인 실패는 재시도 없이 auth 오류로 전파", async () => {
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.endsWith("/auth/zone")) return jsonResponse({ Data: { ZONE: "AA" } });
      return jsonResponse({ error: "bad credentials" }, 401);
    });
    await expect(adapter.login()).rejects.toThrow(ExternalHttpError);
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(1);
  });

  it("업무 호출 경유 로그인 실패도 재인증 없이 즉시 중단", async () => {
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.endsWith("/auth/zone")) return jsonResponse({ Data: { ZONE: "AA" } });
      if (call.url.endsWith("/auth/login"))
        return jsonResponse({ error: "bad credentials" }, 401);
      return jsonResponse({ ok: true });
    });
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(ExternalHttpError);
    // 자격증명 오류는 세션 만료가 아니므로 재로그인·재시도 없음
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes("/items"))).toHaveLength(0);
  });

  it("get 경유 로그인 실패도 업무 호출 레코드로 기록된다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter } = makeAdapter(
      (call) => {
        if (call.url.endsWith("/auth/zone"))
          return jsonResponse({ Data: { ZONE: "AA" } });
        if (call.url.endsWith("/auth/login"))
          return jsonResponse({ error: "bad credentials" }, 401);
        return jsonResponse({ ok: true });
      },
      { recorded },
    );
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(ExternalHttpError);
    // auth.login 실패 + 업무 호출 레코드 둘 다 남는다
    expect(recorded.find((r) => r.operation === "auth.login")?.result).toBe(
      "auth_error",
    );
    expect(recorded.find((r) => r.operation === "items.list")?.result).toBe(
      "auth_error",
    );
  });

  it("cfg.zone 지정 시 zone 조회를 건너뛴다", async () => {
    const { adapter, calls } = makeAdapter(authHandler(), { zone: "BB" });
    await adapter.login();
    expect(calls.map((c) => c.url)).toEqual([
      "http://mock.test/mock/ecount/auth/login",
    ]);
  });
});

describe("EcountAdapter 호출 제한·기록", () => {
  it("429는 Retry-After를 파싱해 ExternalHttpError로 던진다", async () => {
    const { adapter } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      return jsonResponse({ error: "rate limited" }, 429, { "retry-after": "5" });
    });
    try {
      await adapter.get("/items", { operation: "items.list", correlationId: "c1" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ExternalHttpError);
      expect((e as ExternalHttpError).status).toBe(429);
      expect((e as ExternalHttpError).retryAfterMs).toBe(5000);
    }
  });

  it("모든 호출이 external_calls에 provider=ecount로 기록된다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      return jsonResponse({ Data: [{ ITEM_CD: "A1" }] });
    }, { recorded });
    await adapter.get("/items", {
      operation: "items.list",
      correlationId: "corr-1",
      idempotencyKey: "idem-1",
    });
    const ops = recorded.map((r) => r.operation);
    expect(ops).toContain("auth.zone");
    expect(ops).toContain("auth.login");
    expect(ops).toContain("items.list");
    expect(recorded.every((r) => r.provider === "ecount")).toBe(true);
    // 세션 키가 요약에 평문으로 남지 않는다
    expect(JSON.stringify(recorded)).not.toContain("SES-1");
  });

  it("실패한 업무 호출도 기록된다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      return jsonResponse({ error: "boom" }, 500);
    }, { recorded });
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c9" }),
    ).rejects.toThrow(ExternalHttpError);
    const failRec = recorded.find((r) => r.operation === "items.list");
    expect(failRec?.result).toBe("http_5xx");
    // 실패 기록에도 세션·자격증명 평문이 남지 않는다
    expect(JSON.stringify(recorded)).not.toContain("SES-1");
    expect(JSON.stringify(recorded)).not.toContain("mock-key");
  });

  it("429 → 성공 재시도가 실제로 동작하고 시도별로 기록된다", async () => {
    const recorded: Record<string, unknown>[] = [];
    let limited = true;
    const { adapter } = makeAdapter(
      (call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        if (limited) {
          limited = false;
          return jsonResponse({ error: "rate limited" }, 429, { "retry-after": "0" });
        }
        return jsonResponse({ Data: [] });
      },
      { recorded, retry: { maxAttempts: 3, sleep: async () => {} } },
    );
    const res = await adapter.get("/items", { operation: "items.list", correlationId: "c1" });
    expect(res).toEqual({ Data: [] });
    const recs = recorded.filter((r) => r.operation === "items.list");
    expect(recs.map((r) => r.result)).toEqual(["http_4xx", "success"]);
    expect(recs.map((r) => r.attempt)).toEqual([1, 2]);
  });

  it("인증 오류(401 업무 호출 외)는 재시도하지 않는다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter, calls } = makeAdapter(
      (call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        return jsonResponse({ error: "forbidden" }, 403);
      },
      { recorded, retry: { maxAttempts: 3, sleep: async () => {} } },
    );
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(ExternalHttpError);
    expect(calls.filter((c) => c.url.includes("/items"))).toHaveLength(1);
    expect(recorded.find((r) => r.operation === "items.list")?.result).toBe("auth_error");
  });

  it("동시 만료 응답 경쟁 — 새 세션을 서로 지우지 않고 재로그인은 1회", async () => {
    let seq = 0;
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.endsWith("/auth/zone")) return jsonResponse({ Data: { ZONE: "AA" } });
      if (call.url.endsWith("/auth/login"))
        return jsonResponse({ Data: { SESSION_ID: `SES-${++seq}`, ZONE: "AA" } });
      // SES-1은 만료된 세션 — A·B 모두 401을 받는다
      if (call.url.includes("session_id=SES-1"))
        return jsonResponse({ error: "expired" }, 401);
      return jsonResponse({ ok: true });
    });
    const [a, b] = await Promise.all([
      adapter.get("/items?a=1", { operation: "items.list", correlationId: "cA" }),
      adapter.get("/items?b=1", { operation: "items.list", correlationId: "cB" }),
    ]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    // 초기 로그인 1회 + 만료 후 재로그인 1회 — 둘 다 새 세션으로 성공해야 한다
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(2);
    const retried = calls.filter(
      (c) => c.url.includes("/items") && !c.url.includes("SES-1"),
    );
    expect(retried).toHaveLength(2);
  });

  it("post: JSON 본문 직렬화·content-type·session_id 쿼리·요청 요약에 본문 포함", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter, calls } = makeAdapter(
      (call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        return jsonResponse({ Data: { SLIP_NO: "SO-1" } });
      },
      { recorded },
    );
    const res = await adapter.post(
      "/purchase-orders",
      { items: [{ ITEM_CD: "A1", qty: 3 }] },
      { operation: "po.create", correlationId: "c1" },
    );
    expect(res.Data).toEqual({ SLIP_NO: "SO-1" });
    const po = calls.find((c) => c.url.includes("/purchase-orders"))!;
    expect(po.url).toContain("session_id=SES-1");
    expect(po.init?.method).toBe("POST");
    expect(po.init?.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(po.init?.body))).toEqual({
      items: [{ ITEM_CD: "A1", qty: 3 }],
    });
    const rec = recorded.find((r) => r.operation === "po.create");
    // 본문은 summarize 규칙(배열 축소)대로 요약되어 기록된다
    expect(rec?.requestSummary).toMatchObject({
      method: "POST",
      body: { items: "[1 items]" },
    });
  });

  it("멱등키 없는 POST는 세션 만료 시 자동 재시도하지 않는다 (이중 등록 방지)", async () => {
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      return jsonResponse({ error: "expired" }, 401);
    });
    await expect(
      adapter.post("/purchase-orders", { items: [] }, {
        operation: "po.create",
        correlationId: "c1",
      }),
    ).rejects.toThrow(SessionExpiredError);
    expect(calls.filter((c) => c.url.includes("/purchase-orders"))).toHaveLength(1);
  });

  it("멱등키 있는 POST는 세션 만료 시 재로그인 후 1회 재시도", async () => {
    let seq = 0;
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.endsWith("/auth/zone")) return jsonResponse({ Data: { ZONE: "AA" } });
      if (call.url.endsWith("/auth/login"))
        return jsonResponse({ Data: { SESSION_ID: `SES-${++seq}`, ZONE: "AA" } });
      if (call.url.includes("session_id=SES-1"))
        return jsonResponse({ error: "expired" }, 401);
      return jsonResponse({ Data: { SLIP_NO: "SO-9" } });
    });
    const res = await adapter.post("/purchase-orders", { items: [] }, {
      operation: "po.create",
      correlationId: "c1",
      idempotencyKey: "po-1",
    });
    expect((res.Data as { SLIP_NO: string }).SLIP_NO).toBe("SO-9");
    expect(calls.filter((c) => c.url.includes("/purchase-orders"))).toHaveLength(2);
  });

  it("오류 본문의 민감 키가 실패 기록에 평문으로 남지 않는다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter } = makeAdapter(
      (call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        // 서버가 오류 본문에 세션·인증키를 실어 보내는 최악의 경우
        return jsonResponse(
          { SESSION_ID: "SES-9", API_CERT_KEY: "leak-key", msg: "bad" },
          400,
        );
      },
      { recorded },
    );
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(ExternalHttpError);
    const dump = JSON.stringify(recorded);
    expect(dump).not.toContain("SES-9");
    expect(dump).not.toContain("leak-key");
    expect(dump).toContain("bad"); // 비민감 필드는 남는다
  });

  it("세션 만료 재시도는 attempt를 이어서 기록한다", async () => {
    const recorded: Record<string, unknown>[] = [];
    let seq = 0;
    const { adapter } = makeAdapter(
      (call) => {
        if (call.url.endsWith("/auth/zone"))
          return jsonResponse({ Data: { ZONE: "AA" } });
        if (call.url.endsWith("/auth/login"))
          return jsonResponse({ Data: { SESSION_ID: `SES-${++seq}`, ZONE: "AA" } });
        if (call.url.includes("session_id=SES-1"))
          return jsonResponse({ error: "expired" }, 401);
        return jsonResponse({ ok: true });
      },
      { recorded },
    );
    await adapter.get("/items", { operation: "items.list", correlationId: "c1" });
    const recs = recorded.filter((r) => r.operation === "items.list");
    expect(recs.map((r) => r.attempt)).toEqual([1, 2]);
    expect(recs.map((r) => r.result)).toEqual(["auth_error", "success"]);
  });

  it("네트워크 예외 메시지의 세션 ID가 기록 전에 레닥트된다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter } = makeAdapter(
      (call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        throw new TypeError(`fetch failed: ${call.url}`); // URL에 session_id 포함
      },
      { recorded, retry: { maxAttempts: 1 } },
    );
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(TypeError);
    expect(JSON.stringify(recorded)).not.toContain("SES-1");
  });

  it("SessionExpiredError의 sessionId는 직렬화되지 않는다", async () => {
    const err = new SessionExpiredError(undefined, "SES-SECRET");
    expect(err.sessionId).toBe("SES-SECRET");
    expect(JSON.stringify(err)).not.toContain("SES-SECRET");
  });

  it("429가 계속되면 모든 시도를 기록하고 소진 후 실패한다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter } = makeAdapter(
      (call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        return jsonResponse({ error: "limited" }, 429, { "retry-after": "0" });
      },
      { recorded, retry: { maxAttempts: 3, sleep: async () => {} } },
    );
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(ExternalHttpError);
    const recs = recorded.filter((r) => r.operation === "items.list");
    expect(recs).toHaveLength(3);
    expect(recs.map((r) => r.attempt)).toEqual([1, 2, 3]);
    expect(recs.every((r) => r.result === "http_4xx")).toBe(true);
  });

  it("본문이 null인 200 응답도 크래시 없이 빈 객체를 돌려준다", async () => {
    const { adapter } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      return new Response("null", { status: 200 });
    });
    const res = await adapter.get("/items", {
      operation: "items.list",
      correlationId: "c1",
    });
    expect(res).toEqual({});
  });

  it("Retry-After가 상한을 넘으면 재시도하지 않고 실패한다", async () => {
    const { adapter, calls } = makeAdapter(
      (call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        return jsonResponse({ error: "limited" }, 429, { "retry-after": "120" });
      },
      { retry: { maxAttempts: 3, maxRetryAfterMs: 30_000, sleep: async () => {} } },
    );
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(ExternalHttpError);
    // 120s 대기는 상한(30s) 초과 — 일찍 재시도해 429를 다시 받지 않는다
    expect(calls.filter((c) => c.url.includes("/items"))).toHaveLength(1);
  });

  it("post: extractExternalId로 슬립 번호가 external_id에 기록된다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter } = makeAdapter(
      (call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        return jsonResponse({ Data: { SLIP_NO: "SO-77" } });
      },
      { recorded },
    );
    await adapter.post(
      "/purchase-orders",
      { items: [] },
      {
        operation: "po.create",
        correlationId: "c1",
        extractExternalId: (r) =>
          (r.Data as { SLIP_NO?: string } | undefined)?.SLIP_NO,
      },
    );
    expect(recorded.find((r) => r.operation === "po.create")?.externalId).toBe(
      "SO-77",
    );
  });

  it("재로그인 중 로그인 자체가 실패하면 즉시 중단 — 업무 재시도 없음", async () => {
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.endsWith("/auth/zone")) return jsonResponse({ Data: { ZONE: "AA" } });
      if (call.url.endsWith("/auth/login")) {
        // 첫 로그인은 성공, 재로그인은 자격증명 오류
        return calls.length <= 2
          ? jsonResponse({ Data: { SESSION_ID: "SES-1", ZONE: "AA" } })
          : jsonResponse({ error: "bad credentials" }, 401);
      }
      return jsonResponse({ error: "expired" }, 401); // SES-1 만료
    });
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(ExternalHttpError);
    // 재로그인 실패 후 업무 호출 재시도가 나가지 않는다
    expect(calls.filter((c) => c.url.includes("/items"))).toHaveLength(1);
  });

  it("파스칼 케이스 Error.Code 본문도 세션 만료로 감지", async () => {
    let expired = true;
    const { adapter, calls } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      if (expired) {
        expired = false;
        return jsonResponse({ Error: { Code: "SESSION_EXPIRED" } });
      }
      return jsonResponse({ Data: [] });
    });
    const res = await adapter.get("/items", { operation: "items.list", correlationId: "c1" });
    expect(res).toEqual({ Data: [] });
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(2);
  });

  it("비정상 JSON 응답은 502 nonRetryable — 재시도하지 않는다", async () => {
    const { adapter, calls } = makeAdapter(
      (call) => {
        if (call.url.includes("/auth/")) return authHandler()(call);
        return new Response("<html>502 Bad Gateway</html>", { status: 200 });
      },
      { retry: { maxAttempts: 3, sleep: async () => {} } },
    );
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(ExternalHttpError);
    expect(calls.filter((c) => c.url.includes("/items"))).toHaveLength(1);
  });

  it("SESSION_ID 누락 응답은 502 nonRetryable — 재로그인 재시도 없음", async () => {
    const { adapter, calls } = makeAdapter(
      (call) => {
        if (call.url.endsWith("/auth/zone"))
          return jsonResponse({ Data: { ZONE: "AA" } });
        return jsonResponse({ Data: { ZONE: "AA" } }); // SESSION_ID 없음
      },
      { retry: { maxAttempts: 3, sleep: async () => {} } },
    );
    await expect(adapter.login()).rejects.toThrow(ExternalHttpError);
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(1);
  });

  it("ZONE 누락 응답은 502 nonRetryable", async () => {
    const { adapter, calls } = makeAdapter(
      () => jsonResponse({ Data: {} }),
      { retry: { maxAttempts: 3, sleep: async () => {} } },
    );
    await expect(adapter.login()).rejects.toThrow(ExternalHttpError);
    expect(calls.filter((c) => c.url.includes("/auth/zone"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes("/auth/login"))).toHaveLength(0);
  });

  it("baseUrl 트레일링 슬래시를 정규화한다", async () => {
    const { adapter, calls } = makeAdapter(authHandler(), {
      baseUrl: "http://mock.test/mock/ecount/",
    });
    await adapter.login();
    expect(calls[0].url).toBe("http://mock.test/mock/ecount/auth/zone");
  });

  it("오류 응답 본문이 오류 메시지에 포함된다", async () => {
    const { adapter } = makeAdapter((call) => {
      if (call.url.includes("/auth/")) return authHandler()(call);
      return jsonResponse({ error: "품목 미등록" }, 400);
    });
    await expect(
      adapter.get("/items", { operation: "items.list", correlationId: "c1" }),
    ).rejects.toThrow(/품목 미등록/);
  });
});

describe("parseRetryAfter", () => {
  it("초 단위 숫자와 HTTP-date를 파싱하고 이상값을 걸러낸다", () => {
    expect(parseRetryAfter("5")).toBe(5000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("")).toBeUndefined();
    expect(parseRetryAfter("not-a-number")).toBeUndefined();
    expect(parseRetryAfter("-5")).toBeUndefined();
    expect(parseRetryAfter("  ")).toBeUndefined();
    // HTTP-date
    const future = new Date(Date.now() + 10_000).toUTCString();
    const parsed = parseRetryAfter(future);
    expect(parsed).toBeGreaterThan(0);
    expect(parsed).toBeLessThanOrEqual(10_000);
    // 과거 날짜는 0으로 클램프
    expect(parseRetryAfter(new Date(0).toUTCString())).toBe(0);
  });
});
