import { describe, expect, it, vi } from "vitest";
import { runExternalCall } from "@/lib/external-call";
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
