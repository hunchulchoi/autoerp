import { createDb } from "@/db";
import { startDemoOrder, type DemoScenario } from "@/lib/demo-sim";
import { clientIp, demoStorage, rateLimited, rateLimitRemaining } from "../_shared";
import { getDemoRole, maskedJson } from "../_role";

export const dynamic = "force-dynamic";

let active = 0;
const MAX_CONCURRENT = 3;

const SCENARIOS: DemoScenario[] = [
  "normal",
  "erp_before_confirm",
  "verify_mismatch",
  "hmac_fail",
  "mail_fail",
];

/**
 * 데모 발주 1건 실행 — 시나리오·자동승인 옵션 지원.
 * 기본은 첫 결재 단계에서 멈춘다(무인 승인 없음).
 */
export async function POST(req: Request) {
  const ip = clientIp(req);
  if (rateLimited(ip, "run", 30)) {
    return Response.json(
      {
        ok: false,
        error: "시간당 데모 실행 한도를 초과했습니다.",
        limit: rateLimitRemaining(ip, "run", 30),
      },
      { status: 429 },
    );
  }
  if (active >= MAX_CONCURRENT) {
    return Response.json(
      { ok: false, error: "다른 데모가 실행 중입니다. 잠시 후 다시 시도하세요." },
      { status: 429 },
    );
  }
  let body: {
    scenario?: string;
    autoApprove?: boolean;
    itemId?: string;
    adjustmentQty?: number;
  } = {};
  try {
    body = await req.json();
  } catch {
    // 빈 body 허용 — 기본값으로 실행
  }
  const scenario = SCENARIOS.includes(body.scenario as DemoScenario)
    ? (body.scenario as DemoScenario)
    : "normal";

  active += 1;
  if (!new Set(["cost_admin", "order_manager"]).has(getDemoRole(req))) {
    return Response.json(
      {
        ok: false,
        error:
          "일반(열람 전용) 역할은 실행할 수 없습니다 — 운영자·구매 담당으로 전환하세요",
      },
      { status: 403 },
    );
  }
  try {
    const db = createDb();
    const result = await startDemoOrder(db, demoStorage(), {
      scenario,
      autoApprove: body.autoApprove === true,
      itemId: body.itemId,
      adjustmentQty: body.adjustmentQty,
      publicBaseUrl: process.env.APP_BASE_URL ?? new URL(req.url).origin,
    });
    return maskedJson(req, { ok: true, result });
  } catch (e) {
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  } finally {
    active -= 1;
  }
}
