import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/health/route";

afterEach(() => vi.unstubAllEnvs());

describe("GET /api/health", () => {
  it("200과 ok 페이로드를 반환한다", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe("autoerp");
  });

  it("shallow 계약 — 라우트가 DB·외부 클라이언트를 import하지 않는다", () => {
    const src = readFileSync(
      new URL("../app/api/health/route.ts", import.meta.url),
      "utf8",
    );
    expect(src).not.toMatch(/@\/db|db\/index|createDb|postgres|minio|ecount|hiworks/i);
  });

  it("응답에 시크릿·환경변수 값이 포함되지 않는다", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://u:SENTINEL_PW@h/db");
    vi.stubEnv("S3_SECRET_ACCESS_KEY", "SENTINEL_S3");
    vi.stubEnv("HIWORKS_ACCESS_TOKEN", "SENTINEL_HIWORKS");
    const res = await GET();
    const text = JSON.stringify(await res.json());
    for (const key of ["DATABASE_URL", "S3_SECRET_ACCESS_KEY", "HIWORKS_ACCESS_TOKEN"]) {
      const value = process.env[key];
      if (value) expect(text).not.toContain(value);
    }
    expect(text).not.toMatch(/SENTINEL|password|secret|token/i);
  });
});
