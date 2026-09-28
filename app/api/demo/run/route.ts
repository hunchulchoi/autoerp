import { createDb } from "@/db";
import { runDemoPipeline } from "@/lib/demo-run";
import { demoStorage } from "../_shared";

export const dynamic = "force-dynamic";

/** 데모 파이프라인 1건 실행 — PENDING_CONFIRM → CLOSED 전 단계 통과 */
export async function POST() {
  try {
    const db = createDb();
    const result = await runDemoPipeline(db, demoStorage());
    return Response.json({ ok: true, result });
  } catch (e) {
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}
