import { createDb, schema } from "@/db";
import { eq } from "drizzle-orm";
import {
  ApprovalStateError,
  decideApproval,
  redraftDemoOrder,
  resumeDemoOrder,
  submitApproval,
} from "@/lib/demo-sim";
import { clientIp, demoStorage, rateLimited, rateLimitRemaining } from "../_shared";
import { getDemoRole, maskedJson } from "../_role";
import type { ApprovalDocType } from "@/db/schema";

export const dynamic = "force-dynamic";

/** 결재 조치 가능 역할 — 일반(열람 전용) 역할은 차단 */
const ACTION_ROLES = new Set(["cost_admin", "order_manager"]);
const DOC_TYPES = new Set<ApprovalDocType>(["order", "pi_seal", "advance"]);

/**
 * 데모 발주 조치 — submit(상신), approve/reject(결재), resume(실패·중단
 * 재실행), redraft(반려 건 재기안). 대상은 데모 공장 건만이며, 일반 역할은
 * 읽기 전용이라 조치를 거부한다. 반려·미상신 문서의 승인은 409.
 */
export async function POST(req: Request) {
  if (rateLimited(clientIp(req), "action", 120)) {
    return Response.json(
      {
        ok: false,
        error: "시간당 조치 한도를 초과했습니다.",
        limit: rateLimitRemaining(clientIp(req), "action", 120),
      },
      { status: 429 },
    );
  }
  const role = getDemoRole(req);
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
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      orderId,
    )
  ) {
    return Response.json(
      { ok: false, error: "orderId 형식이 올바르지 않습니다" },
      { status: 400 },
    );
  }
  if (!ACTION_ROLES.has(role)) {
    return Response.json(
      {
        ok: false,
        error:
          "일반(열람 전용) 역할은 조치할 수 없습니다 — 운영자·구매 담당으로 전환하세요",
      },
      { status: 403 },
    );
  }
  const base = process.env.APP_BASE_URL ?? new URL(req.url).origin;
  try {
    const db = createDb();
    const storage = demoStorage();
    if (action === "submit" || action === "approve" || action === "reject") {
      if (!DOC_TYPES.has(docType as ApprovalDocType)) {
        return Response.json(
          { ok: false, error: "docType은 order|pi_seal|advance" },
          { status: 400 },
        );
      }
      const dt = docType as ApprovalDocType;
      const result =
        action === "submit"
          ? await submitApproval(db, storage, orderId, dt, {
              publicBaseUrl: base,
            })
          : await decideApproval(db, storage, orderId, dt, action, {
              reason,
              publicBaseUrl: base,
            });
      return maskedJson(req, { ok: true, result });
    }
    if (action === "resume") {
      const [ord] = await db
        .select({
          status: schema.purchaseOrders.status,
          failedStep: schema.purchaseOrders.failedStep,
        })
        .from(schema.purchaseOrders)
        .where(eq(schema.purchaseOrders.id, orderId))
        .limit(1);
      if (!ord) {
        return Response.json(
          { ok: false, error: "발주 건을 찾을 수 없습니다" },
          { status: 404 },
        );
      }
      if (ord.status === "CANCELED" || ord.status === "CLOSED") {
        return Response.json(
          {
            ok: false,
            error: `${ord.status === "CANCELED" ? "취소된" : "완료된"} 발주는 재실행할 수 없습니다`,
          },
          { status: 409 },
        );
      }
      // 재실행은 실패 단계가 있거나 중간 상태에서만 의미가 있다 —
      // 반려(결재 대기) 건은 재실행이 아니라 재기안이 필요하다 (N24)
      const RESUMABLE = new Set([
        "PENDING_CONFIRM",
        "ERP_REGISTERING",
        "ERP_VERIFICATION_FAILED",
        "MAIL_PENDING",
        "PI_WAITING",
        "ADVANCE_SCHEDULED",
      ]);
      if (ord.failedStep == null && !RESUMABLE.has(ord.status)) {
        // 상태에 맞는 안내 — 반려는 재기안, 결재 대기는 결재 진행 안내
        const hint =
          ord.status === "APPROVAL_REJECTED"
            ? "반려 건은 재기안하세요"
            : ord.status.startsWith("APPROVAL") ||
                ord.status === "SEAL_DRAFTED" ||
                ord.status === "ADVANCE_DRAFTED"
              ? "결재 진행 중입니다 — 결재 대기 카드에서 상신·승인하세요"
              : "재실행할 단계가 없습니다";
        return Response.json(
          {
            ok: false,
            error: `재실행할 실패 단계가 없습니다 — ${hint}`,
          },
          { status: 409 },
        );
      }
      return maskedJson(req, {
        ok: true,
        result: await resumeDemoOrder(db, storage, orderId, {
          publicBaseUrl: base,
        }),
      });
    }
    if (action === "redraft") {
      return maskedJson(req, {
        ok: true,
        result: await redraftDemoOrder(db, storage, orderId, {
          publicBaseUrl: base,
        }),
      });
    }
    return Response.json(
      { ok: false, error: `알 수 없는 동작입니다: ${action}` },
      { status: 400 },
    );
  } catch (e) {
    if (e instanceof ApprovalStateError) {
      return Response.json({ ok: false, error: e.message }, { status: 409 });
    }
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith("order not found")) {
      return Response.json(
        { ok: false, error: "발주 건을 찾을 수 없습니다" },
        { status: 404 },
      );
    }
    if (msg.includes("데모 발주")) {
      return Response.json({ ok: false, error: msg }, { status: 403 });
    }
    if (msg.startsWith("결재 시도를 찾을 수 없습니다")) {
      return Response.json(
        { ok: false, error: "해당 결재 문서가 아직 없습니다" },
        { status: 404 },
      );
    }
    // 내부 오류는 SQL·스택을 노출하지 않는다
    console.error("action route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}
