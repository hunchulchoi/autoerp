import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

// vitest는 .env를 자동 로드하지 않으므로 통합 테스트용 최소 로더
try {
  for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch {
  // .env 없음 — DATABASE_URL이 환경에 없으면 아래 describe.skipIf로 건너뜀
}

const hasDb = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)("발주번호 원자 채번 (실DB)", () => {
  let db: import("@/db").Db;
  let factoryId: string;

  beforeAll(async () => {
    const { createDb, schema } = await import("@/db");
    db = createDb();
    const [f] = await db
      .insert(schema.factories)
      .values({
        code: `T${Date.now()}`,
        name: "테스트공장",
        contactEmail: "t@example.com",
      })
      .returning();
    factoryId = f.id;
  });

  it("같은 공장·일자에 순번이 중복 없이 증가한다 (동시 요청 포함)", async () => {
    const { nextOrderSeq } = await import("@/lib/order-number");
    const date = "2026-09-21";
    const seqs = await Promise.all([
      nextOrderSeq(db, factoryId, date),
      nextOrderSeq(db, factoryId, date),
      nextOrderSeq(db, factoryId, date),
    ]);
    expect(seqs.sort()).toEqual([1, 2, 3]);
    // 다음 호출은 4
    expect(await nextOrderSeq(db, factoryId, date)).toBe(4);
  });

  it("다른 공장·다른 일자는 독립 순번이다", async () => {
    const { nextOrderSeq } = await import("@/lib/order-number");
    const { schema } = await import("@/db");
    const [f2] = await db
      .insert(schema.factories)
      .values({
        code: `T2${Date.now()}`,
        name: "테스트공장2",
        contactEmail: "t2@example.com",
      })
      .returning();
    expect(await nextOrderSeq(db, f2.id, "2026-09-21")).toBe(1);
    expect(await nextOrderSeq(db, factoryId, "2026-09-22")).toBe(1);
  });
});
