import { readFileSync } from "node:fs";
import net from "node:net";

// vitest는 .env를 자동 로드하지 않으므로 통합 테스트용 최소 로더
try {
  for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch {
  // .env 없음 — DATABASE_URL이 환경에 없으면 각 테스트의 skipIf로 건너뜀
}

// 테스트 DB 분리 (N18) — TEST_DATABASE_URL이 있으면 그걸 쓰고, 없으면
// DATABASE_URL로 떨어지되 비로컬 호스트는 경고한다(공유 데모 DB 오염 방지)
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
} else if (
  process.env.DATABASE_URL &&
  !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL)
) {
  console.warn(
    "[tests] 경고: 비로컬 DATABASE_URL에 씁니다 — 공유 데모 DB를 오염시킵니다. TEST_DATABASE_URL을 설정하세요",
  );
}

// DB 도달 가능 여부까지 확인 — 서버 다운·오프라인이면 DB 테스트는 skip
export const hasDb = await (async () => {
  const url = process.env.DATABASE_URL;
  if (!url) return false;
  try {
    const u = new URL(url);
    const port = Number(u.port || 5432);
    return await new Promise<boolean>((resolve) => {
      const s = net.connect({ host: u.hostname, port, timeout: 3000 });
      s.once("connect", () => {
        s.destroy();
        resolve(true);
      });
      s.once("timeout", () => {
        s.destroy();
        resolve(false);
      });
      s.once("error", () => resolve(false));
    });
  } catch {
    return false;
  }
})();
