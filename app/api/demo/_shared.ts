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

/** 스코프별 한도 — DEMO_RUN_MAX_PER_HOUR은 run 라우트에만 적용된다 */
function resolveMax(scope: string, maxPerHour: number): number {
  const env =
    scope === "run" ? process.env.DEMO_RUN_MAX_PER_HOUR : undefined;
  const n = Number(env ?? maxPerHour);
  return Number.isFinite(n) && n >= 1 ? n : maxPerHour;
}

export function rateLimited(
  ip: string,
  scope = "default",
  maxPerHour = 60,
): boolean {
  const max = resolveMax(scope, maxPerHour);
  if (!Number.isFinite(max) || max < 1) return false;
  const now = Date.now();
  if (hits.size > 10_000) {
    for (const [k, ts] of hits) {
      const fresh = ts.filter((t) => now - t < WINDOW_MS);
      if (fresh.length) hits.set(k, fresh);
      else hits.delete(k);
    }
  }
  const ts = (hits.get(`${scope}:${ip}`) ?? []).filter(
    (t) => now - t < WINDOW_MS,
  );
  if (ts.length >= max) return true;
  ts.push(now);
  hits.set(`${scope}:${ip}`, ts);
  return false;
}

/** 잔여 한도·초기화 시각 — 429 응답에 실어 보낸다 */
export function rateLimitRemaining(
  ip: string,
  scope: string,
  maxPerHour = 60,
): { remaining: number; resetAt: string } {
  const now = Date.now();
  const ts = (hits.get(`${scope}:${ip}`) ?? []).filter(
    (t) => now - t < WINDOW_MS,
  );
  const oldest = ts[0] ?? now;
  const max = resolveMax(scope, maxPerHour);
  return {
    remaining: Math.max(0, max - ts.length),
    resetAt: new Date(oldest + WINDOW_MS).toISOString(),
  };
}
