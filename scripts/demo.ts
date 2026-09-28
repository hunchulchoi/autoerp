/**
 * 지원 데모 시연 스크립트 — 발주 한 건이 PENDING_CONFIRM → CLOSED까지
 * 전 파이프라인을 통과하는 모습을 콘솔에 나레이션한다.
 *
 *   DATABASE_URL=... npx tsx scripts/demo.ts
 *
 * 실행 로직은 lib/demo-run.ts — 웹 데모 페이지(app/api/demo/run)와
 * 같은 경로를 공유한다. 외부 시스템(Ecount·Hiworks)은 fetch 수준 Mock,
 * 테스트 격리가 아닌 실DB 영구 데이터로 돌므로 재실행하면 새 건이 쌓인다.
 */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { mkdirSync } from "fs";
import * as schema from "../db/schema";
import { createLocalFileStorage } from "../lib/order-pdf";
import { runDemoPipeline } from "../lib/demo-run";

process.loadEnvFile?.();
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const client = postgres(url, { prepare: false });
const db = drizzle(client, { schema });

const DEMO_DIR = "demo-out";

async function main() {
  mkdirSync(DEMO_DIR, { recursive: true });
  const storage = createLocalFileStorage(DEMO_DIR);
  const r = await runDemoPipeline(db, storage);

  for (const s of r.steps) console.log(`\n── ${s.label} ─ ${s.detail}`);
  console.log(`\n══ 완료 ══ ${r.orderNo} → ${r.status} (전표 ${r.slipNo})`);
  console.log(`파일 이력: ${r.files.join(", ")}`);
  console.log(`감사 로그: ${r.auditActions.join(", ")}`);
}

main()
  .catch((e) => {
    console.error("데모 실패:", e);
    process.exitCode = 1;
  })
  .finally(() => client.end());
