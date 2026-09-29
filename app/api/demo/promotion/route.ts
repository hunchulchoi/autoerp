import { and, eq } from "drizzle-orm";
import { createDb, schema } from "@/db";
import { recordAudit, recordOrphanAudit } from "@/lib/audit";
import { clientIp, rateLimited, rateLimitRemaining } from "../_shared";
import { getDemoRole } from "../_role";

export const dynamic = "force-dynamic";

/** 프로모션 응답 가능 역할 — 구매 담당·운영자 */
const RESPOND_ROLES = new Set(["cost_admin", "order_manager"]);

/**
 * 프로모션 요청 응답 — action: accept|reject, note는 선택.
 * 수락된 요청은 그리드의 가산 근거가 되고, 거절은 가산에 반영되지 않는다.
 */
export async function POST(req: Request) {
  if (rateLimited(clientIp(req), "promotion", 60)) {
    return Response.json(
      {
        ok: false,
        error: "시간당 조치 한도를 초과했습니다.",
        limit: rateLimitRemaining(clientIp(req), "promotion", 60),
      },
      { status: 429 },
    );
  }
  if (!RESPOND_ROLES.has(getDemoRole(req))) {
    return Response.json(
      { ok: false, error: "구매 담당 또는 운영자 역할만 응답할 수 있습니다" },
      { status: 403 },
    );
  }
  let body: { id?: string; action?: string; note?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "invalid JSON" }, { status: 400 });
  }
  if (!body.id || (body.action !== "accept" && body.action !== "reject")) {
    return Response.json(
      { ok: false, error: "id, action(accept|reject) 필수" },
      { status: 400 },
    );
  }
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      body.id,
    )
  ) {
    return Response.json(
      { ok: false, error: "id 형식이 올바르지 않습니다" },
      { status: 400 },
    );
  }
  const db = createDb();
  // 데모 공장 품목의 요청만 — 비데모 프로모션은 응답할 수 없다
  const [row] = await db
    .select({ promo: schema.promotionRequests, factory: schema.factories })
    .from(schema.promotionRequests)
    .innerJoin(
      schema.items,
      eq(schema.promotionRequests.itemId, schema.items.id),
    )
    .innerJoin(
      schema.factories,
      eq(schema.items.factoryId, schema.factories.id),
    )
    .where(eq(schema.promotionRequests.id, body.id));
  if (!row || (row.factory.code !== "DEMOF" && row.factory.code !== "DEMOC")) {
    return Response.json(
      { ok: false, error: "프로모션 요청을 찾을 수 없습니다" },
      { status: 404 },
    );
  }
  const promo = row.promo;
  if (promo.status !== "requested") {
    return Response.json(
      { ok: false, error: `이미 응답된 요청입니다 (${promo.status})` },
      { status: 409 },
    );
  }
  const status = body.action === "accept" ? "accepted" : "rejected";
  // 동시 응답 경합 방지 — requested 상태에서만 전이되도록 조건 갱신
  const [updated] = await db
    .update(schema.promotionRequests)
    .set({
      status,
      responseNote: body.note ?? null,
      respondedAt: new Date(),
    })
    .where(
      and(
        eq(schema.promotionRequests.id, promo.id),
        eq(schema.promotionRequests.status, "requested"),
      ),
    )
    .returning();
  if (!updated) {
    return Response.json(
      { ok: false, error: "이미 응답된 요청입니다" },
      { status: 409 },
    );
  }
  const auditEntry = {
    actorId: null,
    action: "promotion.responded" as const,
    detail: {
      promotionId: promo.id,
      itemId: promo.itemId,
      qty: promo.qty,
      status,
      note: body.note ?? null,
    },
  };
  // 요청이 발주 건에 연결된 경우만 건별 로그 — 아니면 시스템 로그
  if (promo.orderId) {
    await recordAudit(db, { orderId: promo.orderId, ...auditEntry });
  } else {
    await recordOrphanAudit(db, auditEntry);
  }
  return Response.json({ ok: true, promotion: updated });
}
