import { createDb } from "@/db";
import { recentCalls } from "@/lib/demo-query";
import { maskedJson } from "../_role";

export const dynamic = "force-dynamic";

/** 외부 시스템 호출 이력 — 데모 공장 건만, 요청/응답 요약은 역할 마스킹 적용 */
export async function GET(req: Request) {
  const orderId = new URL(req.url).searchParams.get("orderId") ?? undefined;
  try {
    const db = createDb();
    return maskedJson(req, { ok: true, calls: await recentCalls(db, orderId) });
  } catch (e) {
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}
