import { and, eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@/db";
import { canViewCost } from "@/lib/permissions";
import { recordOrphanAudit } from "@/lib/audit";
import { demoStorage } from "../_shared";
import { getDemoRole } from "../_role";

export const dynamic = "force-dynamic";

const htmlError = (title: string, detail: string, status = 404) =>
  new Response(
    `<!doctype html><html lang="ko"><meta charset="utf-8"><title>${title}</title>
<body style="font-family:sans-serif;max-width:520px;margin:80px auto;padding:0 20px">
<h1 style="font-size:20px">${title}</h1><p style="color:#555">${detail}</p>
<p><a href="/">← 데모 홈으로</a></p></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );

/**
 * 데모 생성 파일 다운로드 — ?key=<s3Key>.
 * - 데모 공장(DEMOF·DEMOC) 발주의 order_files에 기록된 키만 허용
 * - 원가(단가·금액)가 들어간 문서이므로 원가 열람 역할(cost_admin)만 접근.
 *   그 외 역할·무인증 요청은 403 한국어 안내로 차단하고 감사 로그에 남긴다.
 */
export async function GET(req: Request) {
  const db = createDb();
  const role = getDemoRole(req);
  if (!canViewCost(role)) {
    try {
      await recordOrphanAudit(db, {
        actorId: null,
        action: "file.download_denied",
        detail: {
          reason: "file_download_denied",
          role,
          key: new URL(req.url).searchParams.get("key"),
        },
      });
    } catch {
      /* 감사 기록 실패는 차단을 지연시키지 않는다 */
    }
    return htmlError(
      "원가 열람 권한이 필요합니다",
      "발주서·PI에는 단가와 금액이 포함되어 있습니다. 운영자(원가 열람) 역할로 전환한 뒤 다시 시도하세요.",
      403,
    );
  }
  const key = new URL(req.url).searchParams.get("key");
  if (!key || key.includes("..")) {
    return Response.json({ ok: false, error: "invalid key" }, { status: 400 });
  }
  try {
    const [file] = await db
      .select({
        s3Key: schema.orderFiles.s3Key,
        fileName: schema.orderFiles.fileName,
      })
      .from(schema.orderFiles)
      .innerJoin(
        schema.purchaseOrders,
        eq(schema.orderFiles.orderId, schema.purchaseOrders.id),
      )
      .innerJoin(
        schema.factories,
        eq(schema.purchaseOrders.factoryId, schema.factories.id),
      )
      .where(
        and(
          eq(schema.orderFiles.s3Key, key),
          inArray(schema.factories.code, ["DEMOF", "DEMOC"]),
        ),
      )
      .limit(1);
    if (!file) {
      return htmlError(
        "파일을 찾을 수 없습니다",
        "요청한 문서가 데모 파일 목록에 없습니다.",
      );
    }
    const body = await demoStorage().get(key).catch(() => null);
    if (!body) {
      return htmlError(
        "파일이 유실되었습니다",
        "파일 기록은 남아 있지만 본문이 저장소에 없습니다(보관 만료 또는 재배포로 삭제). 새 발주를 실행해 다시 생성하세요.",
      );
    }
    return new Response(new Uint8Array(body), {
      headers: {
        "content-type": file.fileName.toLowerCase().endsWith(".pdf")
          ? "application/pdf"
          : "application/octet-stream",
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      },
    });
  } catch (e) {
    console.error("demo file route error:", e);
    return Response.json(
      { ok: false, error: "처리 중 오류가 발생했습니다" },
      { status: 500 },
    );
  }
}
