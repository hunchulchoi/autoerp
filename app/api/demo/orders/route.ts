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
    console.error("demo orders route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}
