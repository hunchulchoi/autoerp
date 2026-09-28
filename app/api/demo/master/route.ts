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
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}
