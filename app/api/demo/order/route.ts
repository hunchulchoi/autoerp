import { createDb } from "@/db";
import { orderDetail } from "@/lib/demo-query";
import { maskedJson } from "../_role";

export const dynamic = "force-dynamic";

/** 발주 상세 번들 — 타임라인·호출·결재·메일·파일·재조회 */
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) {
    return Response.json({ ok: false, error: "id 필수" }, { status: 400 });
  }
  try {
    const db = createDb();
    const detail = await orderDetail(db, id);
    return maskedJson(req, { ok: true, detail });
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("order not found")) {
      return Response.json(
        { ok: false, error: "발주 건을 찾을 수 없습니다" },
        { status: 404 },
      );
    }
    console.error("demo order route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}
