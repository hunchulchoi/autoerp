import { createDb, schema } from "@/db";
import { eq } from "drizzle-orm";
import { verifyDownloadLink } from "@/lib/factory-mail";
import { demoStorage } from "@/app/api/demo/_shared";
import { getDemoRole } from "@/app/api/demo/_role";
import { canViewCost } from "@/lib/permissions";

export const dynamic = "force-dynamic";

const DEMO_LINK_SECRET =
  process.env.DEMO_LINK_SECRET || "demo-state-secret";

const htmlError = (title: string, detail: string, status = 403) =>
  new Response(
    `<!doctype html><html lang="ko"><meta charset="utf-8"><title>${title}</title>
<body style="font-family:sans-serif;max-width:520px;margin:80px auto;padding:0 20px">
<h1 style="font-size:20px">${title}</h1><p style="color:#555">${detail}</p>
<p><a href="/">← 데모 홈으로</a></p></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );

/**
 * 공장 메일의 발주서 다운로드 링크 수신지.
 * 서명(HMAC)·만료 검증을 통과해야 파일을 내린다 — 데모도 링크 형식은 실제 경로.
 * 오류는 JSON이 아니라 한국어 안내 페이지로 돌려준다.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  // 발주서·PI는 원가 문서 — 비원가 역할·무인증은 서명 링크라도 차단
  if (!canViewCost(getDemoRole(req))) {
    return htmlError(
      "원가 열람 권한이 필요합니다",
      "이 문서에는 단가와 금액이 포함되어 있습니다. 데모 홈에서 운영자(원가 열람) 역할로 전환한 뒤 다시 여세요.",
    );
  }
  const url = new URL(req.url);
  const e = url.searchParams.get("e") ?? "";
  const s = url.searchParams.get("s") ?? "";
  const v = verifyDownloadLink(DEMO_LINK_SECRET, id, e, s);
  if (!v.ok) {
    return htmlError(
      v.reason === "expired" ? "링크가 만료되었습니다" : "서명이 유효하지 않습니다",
      v.reason === "expired"
        ? "메일에 실린 다운로드 링크의 유효기간이 지났습니다. 새 발주를 실행해 새 링크를 받으세요."
        : "링크 서명이 올바르지 않습니다 — 메일의 원본 링크를 그대로 사용하세요.",
    );
  }
  const db = createDb();
  // 데모 공장 발주의 파일만 — 일반 건 파일은 서명이 맞아도 차단
  const [file] = await db
    .select({ file: schema.orderFiles, code: schema.factories.code })
    .from(schema.orderFiles)
    .innerJoin(
      schema.purchaseOrders,
      eq(schema.orderFiles.orderId, schema.purchaseOrders.id),
    )
    .innerJoin(
      schema.factories,
      eq(schema.purchaseOrders.factoryId, schema.factories.id),
    )
    .where(eq(schema.orderFiles.id, id));
  if (!file || (file.code !== "DEMOF" && file.code !== "DEMOC")) {
    return htmlError("파일을 찾을 수 없습니다", "요청한 문서가 없습니다.", 404);
  }
  // 메일에 실린 만료 시각과 파일 행의 linkExpiresAt이 어긋나면 거부
  if (
    file.file.linkExpiresAt &&
    Math.abs(file.file.linkExpiresAt.getTime() - Number(e)) > 1000
  ) {
    return htmlError(
      "링크 정보가 파일과 일치하지 않습니다",
      "링크가 변조되었거나 다른 파일의 링크입니다.",
    );
  }
  const body = await demoStorage().get(file.file.s3Key).catch(() => null);
  if (!body) {
    return htmlError(
      "파일이 유실되었습니다",
      "파일 기록은 남아 있지만 본문이 저장소에 없습니다(보관 만료 또는 재배포로 삭제). 새 발주를 실행해 다시 생성하세요.",
      404,
    );
  }
  const isPdf = file.file.fileName.toLowerCase().endsWith(".pdf");
  return new Response(new Uint8Array(body), {
    headers: {
      "content-type": isPdf ? "application/pdf" : "application/octet-stream",
      "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.file.fileName)}`,
      "content-length": String(body.length),
    },
  });
}
