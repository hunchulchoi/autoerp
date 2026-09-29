import { createHash } from "crypto";
import type { FileStorage } from "./order-pdf";

export interface DemoFileMeta {
  fileId: string;
  fileName: string;
  /** 바이트 → KB */
  sizeKb: number;
  /** SHA-256 앞 12자 — 결재 첨부 무결성 표시용 */
  sha256_12: string;
  s3Key: string;
}

/**
 * 저장소에서 파일 본문을 읽어 크기·해시를 계산한다.
 * 읽기 실패(유실)는 null — 호출부에서 "유실" 안내를 표시한다.
 */
export async function fileMeta(
  storage: FileStorage,
  file: { id: string; s3Key: string; fileName: string },
): Promise<DemoFileMeta | null> {
  const body = await storage.get(file.s3Key).catch(() => null);
  if (!body) return null;
  return {
    fileId: file.id,
    fileName: file.fileName,
    sizeKb: Math.max(1, Math.round(body.length / 1024)),
    sha256_12: createHash("sha256").update(body).digest("hex").slice(0, 12),
    s3Key: file.s3Key,
  };
}
