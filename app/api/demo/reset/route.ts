import { createDb } from "@/db";
import { resetDemoData } from "@/lib/demo-seed";
import { resetDemoMocks } from "@/lib/demo-sim";
import { clientIp, rateLimited, rateLimitRemaining } from "../_shared";
import { getDemoRole } from "../_role";

export const dynamic = "force-dynamic";

/**
 * 데모 데이터 초기화 — 운영자(cost_admin)만.
 * 미종결 데모 발주를 CANCELED로 정리해 기발주 누적을 리셋하고,
 * 프로세스 내 Mock 저장소(결재 문서·전표)를 비운다.
 * 완료 건·이력·감사 로그는 지우지 않는다.
 */
export async function POST(req: Request) {
  if (rateLimited(clientIp(req), "reset", 10)) {
    return Response.json(
      {
        ok: false,
        error: "시간당 리셋 한도를 초과했습니다.",
        limit: rateLimitRemaining(clientIp(req), "reset", 10),
      },
      { status: 429 },
    );
  }
  if (getDemoRole(req) !== "cost_admin") {
    return Response.json(
      { ok: false, error: "운영자 역할만 초기화할 수 있습니다" },
      { status: 403 },
    );
  }
  try {
    const result = await resetDemoData(createDb());
    resetDemoMocks();
    return Response.json({ ok: true, result });
  } catch (e) {
    console.error("demo reset route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}
