import { createDb } from "@/db";
import { recentCalls } from "@/lib/demo-query";

export const dynamic = "force-dynamic";

/** 외부 시스템 호출 이력 — Mock 호출도 external_calls에 기록된다 */
export async function GET(req: Request) {
  const orderId = new URL(req.url).searchParams.get("orderId") ?? undefined;
  try {
    const db = createDb();
    return Response.json({ ok: true, calls: await recentCalls(db, orderId) });
  } catch (e) {
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}
