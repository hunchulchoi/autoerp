import { createDb } from "@/db";
import { masterData } from "@/lib/demo-query";
import { ensureDemoSeed } from "@/lib/demo-seed";
import { maskedJson } from "../_role";

export const dynamic = "force-dynamic";

/** 기준정보 조회 — 공장·창고·품목 (합성 데이터) */
export async function GET(req: Request) {
  try {
    const db = createDb();
    await ensureDemoSeed(db);
    return maskedJson(req, { ok: true, ...(await masterData(db)) });
  } catch (e) {
    console.error("demo master route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}
