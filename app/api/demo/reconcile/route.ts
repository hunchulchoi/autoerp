import { createDb } from "@/db";
import { reconcileView } from "@/lib/demo-query";
import { ensureDemoSeed } from "@/lib/demo-seed";
import { maskedJson } from "../_role";

export const dynamic = "force-dynamic";

/** 재고 역산 ↔ 판매 엑셀 대사 — 품목별 차이·플래그 */
export async function GET(req: Request) {
  try {
    const db = createDb();
    await ensureDemoSeed(db);
    return maskedJson(req, { ok: true, ...(await reconcileView(db)) });
  } catch (e) {
    console.error("demo reconcile route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}
