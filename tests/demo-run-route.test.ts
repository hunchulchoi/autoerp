import { beforeEach, describe, expect, it, vi } from "vitest";

const { createDb, startDemoOrder } = vi.hoisted(() => ({
  createDb: vi.fn(),
  startDemoOrder: vi.fn(),
}));
vi.mock("../db", () => ({ createDb }));
vi.mock("../lib/demo-sim", () => ({ startDemoOrder }));
vi.mock("../app/api/demo/_shared", () => ({
  clientIp: () => "test-ip",
  demoStorage: () => ({}),
  rateLimited: () => false,
  rateLimitRemaining: () => ({ remaining: 30, resetAt: "" }),
}));

import { POST } from "../app/api/demo/run/route";

describe("POST /api/demo/run 수동 결재 정책", () => {
  beforeEach(() => vi.clearAllMocks());

  it("자동 승인 입력을 거부하고 파이프라인을 시작하지 않는다", async () => {
    const response = await POST(new Request("http://test/api/demo/run", {
      method: "POST",
      headers: { cookie: "demo_role=cost_admin", "content-type": "application/json" },
      body: JSON.stringify({ autoApprove: true }),
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false });
    expect(startDemoOrder).not.toHaveBeenCalled();
    expect(createDb).not.toHaveBeenCalled();
  });
});
