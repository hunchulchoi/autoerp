import { createDb } from "@/db";
import {
  decideApproval,
  redraftDemoOrder,
  resumeDemoOrder,
} from "@/lib/demo-sim";
import { demoStorage } from "../_shared";

export const dynamic = "force-dynamic";

/**
 * 데모 발주 조치 — approve/reject(결재 조작), resume(실패·중단 재실행),
 * redraft(반려 건 재기안).
 */
export async function POST(req: Request) {
  let body: {
    orderId?: string;
    action?: string;
    docType?: string;
    reason?: string;
  };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "invalid JSON" }, { status: 400 });
  }
  const { orderId, action, docType, reason } = body;
  if (!orderId || !action) {
    return Response.json(
      { ok: false, error: "orderId, action 필수" },
      { status: 400 },
    );
  }
  const base = new URL(req.url).origin;
  try {
    const db = createDb();
    const storage = demoStorage();
    if (action === "approve" || action === "reject") {
      if (docType !== "order" && docType !== "pi_seal" && docType !== "advance") {
        return Response.json(
          { ok: false, error: "docType은 order|pi_seal|advance" },
          { status: 400 },
        );
      }
      const result = await decideApproval(
        db,
        storage,
        orderId,
        docType,
        action,
        { reason, publicBaseUrl: base },
      );
      return Response.json({ ok: true, result });
    }
    if (action === "resume") {
      return Response.json({
        ok: true,
        result: await resumeDemoOrder(db, storage, orderId, {
          publicBaseUrl: base,
        }),
      });
    }
    if (action === "redraft") {
      return Response.json({
        ok: true,
        result: await redraftDemoOrder(db, storage, orderId, {
          publicBaseUrl: base,
        }),
      });
    }
    return Response.json(
      { ok: false, error: `알 수 없는 action: ${action}` },
      { status: 400 },
    );
  } catch (e) {
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}
