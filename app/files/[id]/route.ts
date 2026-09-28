import { createDb, schema } from "@/db";
import { eq } from "drizzle-orm";
import { verifyDownloadLink } from "@/lib/factory-mail";
import { demoStorage } from "@/app/api/demo/_shared";

export const dynamic = "force-dynamic";

const DEMO_LINK_SECRET =
  process.env.DEMO_LINK_SECRET ?? "demo-state-secret";

/**
 * 공장 메일의 발주서 다운로드 링크 수신지.
 * 서명(HMAC)·만료 검증을 통과해야 파일을 내린다 — 데모도 링크 형식은 실제 경로.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const url = new URL(req.url);
  const e = url.searchParams.get("e") ?? "";
  const s = url.searchParams.get("s") ?? "";
  const v = verifyDownloadLink(DEMO_LINK_SECRET, id, e, s);
  if (!v.ok) {
    return Response.json(
      {
        ok: false,
        error: v.reason === "expired" ? "링크가 만료됐습니다" : "서명이 유효하지 않습니다",
      },
      { status: 403 },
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
    return Response.json({ ok: false, error: "파일이 없습니다" }, { status: 404 });
  }
  // 메일에 실린 만료 시각과 파일 행의 linkExpiresAt이 어긋나면 거부
  if (
    file.file.linkExpiresAt &&
    Math.abs(file.file.linkExpiresAt.getTime() - Number(e)) > 1000
  ) {
    return Response.json(
      { ok: false, error: "링크 정보가 파일과 일치하지 않습니다" },
      { status: 403 },
    );
  }
  const body = await demoStorage().get(file.file.s3Key);
  if (!body) {
    return Response.json(
      { ok: false, error: "파일 본문을 찾을 수 없습니다" },
      { status: 404 },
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
