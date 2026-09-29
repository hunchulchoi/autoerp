import { createDb } from "@/db";
import {
  confirmJudgedItem,
  judgmentGrid,
  previewAdjustment,
} from "@/lib/demo-query";
import { ensureDemoSeed } from "@/lib/demo-seed";
import { clientIp, demoStorage, rateLimited, rateLimitRemaining } from "../_shared";
import { getDemoRole, maskedJson } from "../_role";

export const dynamic = "force-dynamic";

/** 품목별 발주 판정 그리드 — 가용/기발주/월평균/가산지수/판정값·수량 */
export async function GET(req: Request) {
  try {
    const db = createDb();
    await ensureDemoSeed(db);
    const rows = await judgmentGrid(db);
    return maskedJson(req, { ok: true, rows });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith("item not found")) {
      return Response.json(
        { ok: false, error: "품목을 찾을 수 없습니다" },
        { status: 404 },
      );
    }
    if (msg.includes("데모 품목")) {
      return Response.json({ ok: false, error: msg }, { status: 403 });
    }
    // 내부 오류는 SQL·스택을 그대로 노출하지 않는다
    console.error("judgment route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}

/**
 * 가산분 입력 검증(confirm=false) 또는 발주 생성·담당자 확인(confirm=true).
 * 수량 오류는 errors로 반환하고 발주를 만들지 않는다.
 */
export async function POST(req: Request) {
  if (rateLimited(clientIp(req), "judgment", 60)) {
    return Response.json(
      {
        ok: false,
        error: "시간당 조치 한도를 초과했습니다.",
        limit: rateLimitRemaining(clientIp(req), "judgment", 60),
      },
      { status: 429 },
    );
  }
  let body: { itemId?: string; adjustmentQty?: number; confirm?: boolean };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "invalid JSON" }, { status: 400 });
  }
  if (!body.itemId) {
    return Response.json({ ok: false, error: "itemId 필수" }, { status: 400 });
  }
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      body.itemId,
    )
  ) {
    return Response.json(
      { ok: false, error: "itemId 형식이 올바르지 않습니다" },
      { status: 400 },
    );
  }
  try {
    const db = createDb();
    const adj = body.adjustmentQty ?? 0;
    if (!body.confirm) {
      const preview = await previewAdjustment(db, body.itemId, adj);
      return maskedJson(req, {
        ok: true,
        finalQty: preview.finalQty,
        errors: preview.errors,
      });
    }
    if (!new Set(["cost_admin", "order_manager"]).has(getDemoRole(req))) {
      return Response.json(
        {
          ok: false,
          error:
            "일반(열람 전용) 역할은 발주를 확정할 수 없습니다 — 운영자·구매 담당으로 전환하세요",
        },
        { status: 403 },
      );
    }
    const result = await confirmJudgedItem(db, demoStorage(), {
      itemId: body.itemId,
      adjustmentQty: adj,
      publicBaseUrl: process.env.APP_BASE_URL ?? new URL(req.url).origin,
    });
    return maskedJson(
      req,
      {
        ok: result.errors.length === 0,
        errors: result.errors,
        result,
      },
      // 확정 거부는 400 — 채번·전표가 일어나지 않았음을 상태 코드로도 명시
      result.errors.length ? { status: 400 } : undefined,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith("item not found")) {
      return Response.json(
        { ok: false, error: "품목을 찾을 수 없습니다" },
        { status: 404 },
      );
    }
    if (msg.includes("데모 품목")) {
      return Response.json({ ok: false, error: msg }, { status: 403 });
    }
    // 내부 오류는 SQL·스택을 그대로 노출하지 않는다
    console.error("judgment route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}
