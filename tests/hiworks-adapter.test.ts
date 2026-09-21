import { describe, expect, it } from "vitest";
import type { Db } from "../db";
import { HiworksAdapter } from "../lib/hiworks";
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

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeAdapter(
  handler: (call: FetchCall) => Response | Promise<Response>,
  opts: {
    recorded?: Record<string, unknown>[];
    retry?: ConstructorParameters<typeof HiworksAdapter>[0]["retry"];
    accessToken?: string;
    fetchTimeoutMs?: number;
  } = {},
) {
  const calls: FetchCall[] = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return handler(call);
  };
  const adapter = new HiworksAdapter(
    {
      baseUrl: "http://mock.test/mock/hiworks",
      accessToken: opts.accessToken ?? "hw-secret-token",
      fetchImpl: fetchImpl as typeof fetch,
      retry: opts.retry ?? { maxAttempts: 1 },
      fetchTimeoutMs: opts.fetchTimeoutMs,
    },
    fakeDb(opts.recorded) as Db,
  );
  return { adapter, calls };
}

const DRAFT_OK = {
  approval_key: "KEY-1",
  approval_id: "AID-1",
  login_url: "http://mock.test/mock/hiworks/popup/AID-1",
};

const draftInput = {
  formId: "FORM_ORDER",
  subject: "[발주 품의] PO-1",
  contents: "본문",
  callbackUrl: "http://app.test/cb",
  state: '{"hmac":"x"}',
  files: [{ name: "PO-1.pdf", contentType: "application/pdf", base64: "UERG" }],
};

describe("HiworksAdapter 기안 문서", () => {
  it("draftDocument: 계약 필드로 POST하고 approval_key/id/login_url을 매핑한다", async () => {
    const { adapter, calls } = makeAdapter(() => jsonResponse(DRAFT_OK));
    const res = await adapter.draftDocument(draftInput, {
      operation: "approval.draft",
      correlationId: "c1",
      orderId: "o1",
    });
    expect(res).toEqual({
      approvalKey: "KEY-1",
      approvalId: "AID-1",
      popupUrl: "http://mock.test/mock/hiworks/popup/AID-1",
    });
    const call = calls[0];
    expect(call.url).toBe("http://mock.test/mock/hiworks/approval/documents");
    expect(call.init?.method).toBe("POST");
    expect(JSON.parse(String(call.init?.body))).toEqual({
      form_id: "FORM_ORDER",
      subject: "[발주 품의] PO-1",
      contents: "본문",
      callback_url: "http://app.test/cb",
      state: '{"hmac":"x"}',
      files: [
        { name: "PO-1.pdf", content_type: "application/pdf", base64: "UERG" },
      ],
    });
  });

  it("Authorization Bearer 헤더를 붙이되 토큰은 요약·기록에 남지 않는다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter, calls } = makeAdapter(() => jsonResponse(DRAFT_OK), {
      recorded,
    });
    await adapter.draftDocument(draftInput, {
      operation: "approval.draft",
      correlationId: "c1",
    });
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer hw-secret-token");
    expect(JSON.stringify(recorded)).not.toContain("hw-secret-token");
    // 응답 요약에는 팝업 URL·approval id가 남는다
    const rec = recorded.find((r) => r.operation === "approval.draft");
    expect(rec?.result).toBe("success");
    expect(rec?.provider).toBe("hiworks");
    expect(rec?.externalId).toBe("AID-1");
  });

  it("응답에 approval_id/login_url이 없으면 nonRetryable 502로 실패", async () => {
    const { adapter } = makeAdapter(() =>
      jsonResponse({ approval_key: "K" }),
    );
    try {
      await adapter.draftDocument(draftInput, {
        operation: "approval.draft",
        correlationId: "c1",
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ExternalHttpError);
      expect((e as ExternalHttpError).nonRetryable).toBe(true);
    }
  });

  it("approval_key가 빈 문자열이어도 계약 위반으로 실패한다", async () => {
    const { adapter } = makeAdapter(() =>
      jsonResponse({ approval_key: "", approval_id: "A", login_url: "http://x" }),
    );
    await expect(
      adapter.draftDocument(draftInput, {
        operation: "approval.draft",
        correlationId: "c1",
      }),
    ).rejects.toThrow(ExternalHttpError);
  });

  it("공백만 있는 식별자·login_url도 계약 위반으로 실패한다", async () => {
    for (const body of [
      { approval_key: "   ", approval_id: "A", login_url: "http://x" },
      { approval_key: "K", approval_id: "  ", login_url: "http://x" },
      { approval_key: "K", approval_id: "A", login_url: "  " },
    ]) {
      const { adapter } = makeAdapter(() => jsonResponse(body));
      await expect(
        adapter.draftDocument(draftInput, {
          operation: "approval.draft",
          correlationId: "c1",
        }),
      ).rejects.toThrow(ExternalHttpError);
    }
  });

  it("invalid-token(401)은 재시도·토큰 재발급 없이 auth_error로 기록된다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter, calls } = makeAdapter(
      () => jsonResponse({ error: "invalid token" }, 401),
      { recorded, retry: { maxAttempts: 3, sleep: async () => {} } },
    );
    await expect(
      adapter.draftDocument(draftInput, {
        operation: "approval.draft",
        correlationId: "c1",
      }),
    ).rejects.toThrow(ExternalHttpError);
    // 재시도 없음 — 호출 1회
    expect(calls).toHaveLength(1);
    expect(recorded.find((r) => r.operation === "approval.draft")?.result).toBe(
      "auth_error",
    );
  });

  it("403도 auth_error로 분류하고 재시도하지 않는다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter, calls } = makeAdapter(
      () => jsonResponse({ error: "forbidden" }, 403),
      { recorded, retry: { maxAttempts: 3, sleep: async () => {} } },
    );
    await expect(
      adapter.draftDocument(draftInput, {
        operation: "approval.draft",
        correlationId: "c1",
      }),
    ).rejects.toThrow(ExternalHttpError);
    expect(calls).toHaveLength(1);
    expect(recorded.find((r) => r.operation === "approval.draft")?.result).toBe(
      "auth_error",
    );
  });

  it("429는 Retry-After를 파싱하고 withRetry 정책대로 재시도된다", async () => {
    const recorded: Record<string, unknown>[] = [];
    let limited = true;
    const { adapter } = makeAdapter(
      () => {
        if (limited) {
          limited = false;
          return jsonResponse({ error: "limited" }, 429, {
            "retry-after": "0",
          });
        }
        return jsonResponse(DRAFT_OK);
      },
      { recorded, retry: { maxAttempts: 2, sleep: async () => {} } },
    );
    const res = await adapter.draftDocument(draftInput, {
      operation: "approval.draft",
      correlationId: "c1",
    });
    expect(res.approvalId).toBe("AID-1");
    const recs = recorded.filter((r) => r.operation === "approval.draft");
    expect(recs.map((r) => r.result)).toEqual(["http_4xx", "success"]);
  });

  it("비멱등 기안 POST는 5xx·네트워크 오류를 자동 재시도하지 않는다 (이중 기안 방지)", async () => {
    let calls5xx = 0;
    const a1 = makeAdapter(() => {
      calls5xx++;
      return jsonResponse({ error: "boom" }, 500);
    }, { retry: { maxAttempts: 3, sleep: async () => {} } });
    await expect(
      a1.adapter.draftDocument(draftInput, {
        operation: "approval.draft",
        correlationId: "c1",
      }),
    ).rejects.toThrow(ExternalHttpError);
    expect(calls5xx).toBe(1); // 서버가 만들었을 수 있어 재전송 금지

    let callsNet = 0;
    const a2 = makeAdapter(() => {
      callsNet++;
      throw new TypeError("fetch failed");
    }, { retry: { maxAttempts: 3, sleep: async () => {} } });
    await expect(
      a2.adapter.draftDocument(draftInput, {
        operation: "approval.draft",
        correlationId: "c1",
      }),
    ).rejects.toThrow(TypeError);
    expect(callsNet).toBe(1);
  });

  it("fetch 타임아웃(응답 없음)도 재시도하지 않고 1회 호출로 실패한다", async () => {
    const calls: FetchCall[] = [];
    // 서버가 응답하지 않는 상황 — 어댑터의 AbortSignal.timeout이 중단한다
    const fetchImpl = (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () =>
          rej(init.signal!.reason),
        );
      });
    };
    const adapter = new HiworksAdapter(
      {
        baseUrl: "http://mock.test/mock/hiworks",
        accessToken: "hw-secret-token",
        fetchImpl: fetchImpl as typeof fetch,
        fetchTimeoutMs: 30,
        retry: { maxAttempts: 3, sleep: async () => {} },
      },
      fakeDb() as Db,
    );
    await expect(
      adapter.draftDocument(draftInput, {
        operation: "approval.draft",
        correlationId: "c1",
      }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it("idempotencyKey가 있으면 요청 본문에 idempotency_key로 실어 보낸다", async () => {
    const { adapter, calls } = makeAdapter(() => jsonResponse(DRAFT_OK));
    await adapter.draftDocument(draftInput, {
      operation: "approval.draft",
      correlationId: "c1",
      idempotencyKey: "draft-abc",
    });
    expect(JSON.parse(String(calls[0].init?.body)).idempotency_key).toBe(
      "draft-abc",
    );
  });

  it("getDocument: GET /approval/documents/{id}로 상태를 조회한다", async () => {
    const { adapter, calls } = makeAdapter(() =>
      jsonResponse({ status: "progress" }),
    );
    const res = await adapter.getDocument("AID-9", {
      operation: "approval.get",
      correlationId: "c2",
    });
    expect(res).toEqual({ status: "progress" });
    expect(calls[0].url).toBe(
      "http://mock.test/mock/hiworks/approval/documents/AID-9",
    );
    expect(calls[0].init?.method).toBe("GET");
  });

  it("오류 응답 본문의 민감 키가 기록에 평문으로 남지 않는다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const { adapter } = makeAdapter(
      () =>
        jsonResponse(
          { access_token: "leak-token", msg: "bad" },
          400,
        ),
      { recorded },
    );
    await expect(
      adapter.draftDocument(draftInput, {
        operation: "approval.draft",
        correlationId: "c1",
      }),
    ).rejects.toThrow(ExternalHttpError);
    const dump = JSON.stringify(recorded);
    expect(dump).not.toContain("leak-token");
    expect(dump).toContain("bad");
  });

  it("요약에 첨부 파일의 base64 원문이 남지 않는다", async () => {
    const recorded: Record<string, unknown>[] = [];
    const bigFile = "A".repeat(5000);
    const { adapter } = makeAdapter(() => jsonResponse(DRAFT_OK), { recorded });
    await adapter.draftDocument(
      {
        ...draftInput,
        files: [{ name: "big.pdf", base64: bigFile }],
      },
      { operation: "approval.draft", correlationId: "c1" },
    );
    const rec = recorded.find((r) => r.operation === "approval.draft");
    expect(JSON.stringify(rec?.requestSummary)).not.toContain(bigFile);
    // 파일 이름·개수는 남아도 된다
    expect(JSON.stringify(rec?.requestSummary)).toContain("big.pdf");
  });
});
