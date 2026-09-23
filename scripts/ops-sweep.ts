/**
 * 운영 감시 스윕 진입점 (ORDERAUTO-17) — cron·스케줄러가 주기 호출한다.
 *
 *   OPS_ALERT_USER_IDS=u1,u2 HIWORKS_BASE_URL=... HIWORKS_ACCESS_TOKEN=... \
 *     npx tsx scripts/ops-sweep.ts
 *
 * - 수집한 신규 알림을 하이웍스 알림(POST /notify)으로 운영자에게 보낸다.
 * - 알림이 없거나 모두 dedupe 윈도 안이면 발송하지 않고 종료한다.
 * - HIWORKS_* 미설정 시 알림을 stdout에만 출력한다 (로컬·드라이런 용도).
 * - 수집은 읽기 전용, 발송 실패 시 감사가 남지 않아 다음 스윕이 재시도한다.
 */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../db/schema";
import { runOpsSweep } from "../lib/ops-monitor";
import { HiworksAdapter } from "../lib/hiworks";

process.loadEnvFile?.();

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const client = postgres(url, { prepare: false });
const db = drizzle(client, { schema });
// 알림 sink가 external_calls를 기록할 때 쓸 별도 풀 — 스윕의 advisory
// 잠금 트랜잭션이 커넥션을 잡은 채 HTTP를 호출하므로, 같은 풀을 쓰면
// 풀 고갈 시 서로를 기다리는 행이 생길 수 있다
const sinkClient = postgres(url, { prepare: false });
const sinkDb = drizzle(sinkClient, { schema });

const hiworksUrl = process.env.HIWORKS_BASE_URL;
const hiworksToken = process.env.HIWORKS_ACCESS_TOKEN;
const alertUserIds = (process.env.OPS_ALERT_USER_IDS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

async function main() {
  const sink =
    hiworksUrl && hiworksToken && alertUserIds.length > 0
      ? (() => {
          const hiworks = new HiworksAdapter(
            { baseUrl: hiworksUrl, accessToken: hiworksToken },
            sinkDb,
          );
          return async (message: string) => {
            await hiworks.notify(alertUserIds, message, undefined, {
              operation: "ops.alert",
              correlationId: `ops-${Date.now()}`,
            });
          };
        })()
      : async (message: string) => {
          console.log(message);
        };

  const { alerts, dispatched } = await runOpsSweep(db, sink);
  console.log(
    `[ops-sweep] 수집 ${alerts.length}건, 발송 ${dispatched}건` +
      (alerts.length === dispatched
        ? ""
        : ` (dedupe 억제 ${alerts.length - dispatched}건)`),
  );
}

main()
  .catch((e) => {
    console.error("[ops-sweep] 실패:", e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await client.end();
    await sinkClient.end();
  });
