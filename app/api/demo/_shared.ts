import { tmpdir } from "os";
import { join } from "path";
import { createLocalFileStorage } from "@/lib/order-pdf";

/**
 * 데모 생성 파일(발주서 PDF·PI)의 저장 루트.
 * 컨테이너에서는 DEMO_STORAGE_DIR로 영속 볼륨을 지정할 수 있고,
 * 기본은 OS tmp — 인스턴스 재시작 시 사라져도 데모 용도로는 무방하다.
 */
export function demoStorage() {
  const root = process.env.DEMO_STORAGE_DIR ?? join(tmpdir(), "autoerp-demo-out");
  return createLocalFileStorage(root);
}

/**
 * 공개 데모 경로 남용 방어 — IP당 시간당 쓰기 호출 제한.
 * 인메모리라 인스턴스·재시작마다 리셋 — Traefik의 global-ratelimit과 병용.
 */
const WINDOW_MS = 60 * 60 * 1000;
const hits = new Map<string, number[]>();

export function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown";
}

export function rateLimited(ip: string, maxPerHour = 60): boolean {
  const max = Number(process.env.DEMO_RUN_MAX_PER_HOUR ?? maxPerHour);
  if (!Number.isFinite(max) || max < 1) return false;
  const now = Date.now();
  if (hits.size > 10_000) {
    for (const [k, ts] of hits) {
      const fresh = ts.filter((t) => now - t < WINDOW_MS);
      if (fresh.length) hits.set(k, fresh);
      else hits.delete(k);
    }
  }
  const ts = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (ts.length >= max) return true;
  ts.push(now);
  hits.set(ip, ts);
  return false;
}
