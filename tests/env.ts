import { readFileSync } from "node:fs";

// vitest는 .env를 자동 로드하지 않으므로 통합 테스트용 최소 로더
try {
  for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch {
  // .env 없음 — DATABASE_URL이 환경에 없으면 각 테스트의 skipIf로 건너뜀
}

export const hasDb = Boolean(process.env.DATABASE_URL);
