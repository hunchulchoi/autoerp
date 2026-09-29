import { createDb } from "@/db";
import { pendingWork } from "@/lib/demo-query";
import { maskedJson } from "../_role";

export const dynamic = "force-dynamic";

/** 사람 개입이 필요한 발주 목록 — 결재 대기·반려·실패 재실행 대기 */
export async function GET(req: Request) {
  try {
    const db = createDb();
    return maskedJson(req, { ok: true, pending: await pendingWork(db) });
  } catch (e) {
    console.error("demo pending route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}
