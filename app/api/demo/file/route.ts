import { eq } from "drizzle-orm";
import { createDb, schema } from "@/db";
import { demoStorage } from "../_shared";

export const dynamic = "force-dynamic";

/**
 * 데모 생성 파일 다운로드 — ?key=<s3Key>.
 * order_files에 기록된 키만 허용해 임의 경로 읽기를 차단한다.
 */
export async function GET(req: Request) {
  const key = new URL(req.url).searchParams.get("key");
  if (!key || key.includes("..")) {
    return Response.json({ ok: false, error: "invalid key" }, { status: 400 });
  }
  try {
    const db = createDb();
    const [file] = await db
      .select()
      .from(schema.orderFiles)
      .where(eq(schema.orderFiles.s3Key, key))
      .limit(1);
    if (!file) {
      return Response.json({ ok: false, error: "not found" }, { status: 404 });
    }
    const body = await demoStorage().get(key);
    return new Response(new Uint8Array(body), {
      headers: {
        "content-type": file.fileName.toLowerCase().endsWith(".pdf")
          ? "application/pdf"
          : "application/octet-stream",
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      },
    });
  } catch {
    return Response.json({ ok: false, error: "not found" }, { status: 404 });
  }
}
