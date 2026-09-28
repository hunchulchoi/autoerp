import { createDb } from "@/db";
import { recordOrphanAudit } from "@/lib/audit";
import { DEMO_ROLE_COOKIE, DEMO_ROLES } from "../_role";

export const dynamic = "force-dynamic";

/**
 * 데모 로그인 버튼 — 실제 인증 없이 역할 쿠키만 심는다.
 * 역할에 따라 원가 필드 열람이 API 응답 수준에서 갈린다.
 */
export async function POST(req: Request) {
  let body: { role?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "invalid JSON" }, { status: 400 });
  }
  const role = body.role;
  if (!DEMO_ROLES.includes(role as (typeof DEMO_ROLES)[number])) {
    return Response.json(
      { ok: false, error: `role은 ${DEMO_ROLES.join("|")}` },
      { status: 400 },
    );
  }
  try {
    const db = createDb();
    await recordOrphanAudit(db, {
      action: "role.switch",
      detail: { role },
    });
  } catch {
    // 감사 기록 실패가 역할 전환 자체를 막지는 않는다
  }
  return new Response(JSON.stringify({ ok: true, role }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      // 데모용 역할 쿠키 — 인증 토큰이 아니므로 HttpOnly 불필요
      "set-cookie": `${DEMO_ROLE_COOKIE}=${role}; Path=/; Max-Age=86400; SameSite=Lax`,
    },
  });
}
