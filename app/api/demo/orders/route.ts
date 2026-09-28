import { createDb } from "@/db";
import { listDemoOrders } from "@/lib/demo-run";
import { maskedJson } from "../_role";

export const dynamic = "force-dynamic";

/** 최근 데모 발주 목록 — 실행 이력·상태를 한눈에 보기 위한 조회 */
export async function GET(req: Request) {
  try {
    const db = createDb();
    const orders = await listDemoOrders(db, 10);
    return maskedJson(req, { ok: true, orders });
  } catch (e) {
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}
