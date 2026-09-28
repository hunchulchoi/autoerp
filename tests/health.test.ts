import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/health/route";

describe("GET /api/health", () => {
  it("200과 ok 페이로드를 반환한다", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe("autoerp");
  });

  it("응답에 시크릿·환경변수 값이 포함되지 않는다", async () => {
    const res = await GET();
    const text = JSON.stringify(await res.json());
    for (const key of ["DATABASE_URL", "S3_SECRET_ACCESS_KEY", "HIWORKS_ACCESS_TOKEN"]) {
      const value = process.env[key];
      if (value) expect(text).not.toContain(value);
    }
    expect(text).not.toMatch(/password|secret|token/i);
  });
});
