import { createDb } from "@/db";
import { startDemoOrder, type DemoScenario } from "@/lib/demo-sim";
import { demoStorage } from "../_shared";

export const dynamic = "force-dynamic";

/**
 * 공개 데모 실행 남용 방어 — IP당 시간당 실행 횟수 제한.
 * 인메모리라 인스턴스·재시작마다 리셋되지만, Traefik의
 * global-ratelimit과 합쳐 데모 용도로는 충분하다.
 */
const WINDOW_MS = 60 * 60 * 1000;
const hits = new Map<string, number[]>();
let active = 0;
const MAX_CONCURRENT = 3;

function rateLimited(ip: string): boolean {
  const max = Number(process.env.DEMO_RUN_MAX_PER_HOUR ?? 30);
  if (!Number.isFinite(max) || max < 1) return false;
  const now = Date.now();
  // 유입 IP 수에 비례해 Map이 자라므로 주기적으로 만료 항목을 비운다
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

const SCENARIOS: DemoScenario[] = [
  "normal",
  "erp_before_confirm",
  "verify_mismatch",
  "hmac_fail",
  "mail_fail",
];

/**
 * 데모 발주 1건 실행 — 시나리오·자동승인 옵션 지원.
 * 기본은 첫 결재 단계에서 멈춘다(무인 승인 없음).
 */
export async function POST(req: Request) {
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown";
  if (rateLimited(ip)) {
    return Response.json(
      { ok: false, error: "시간당 데모 실행 한도를 초과했습니다." },
      { status: 429 },
    );
  }
  if (active >= MAX_CONCURRENT) {
    return Response.json(
      { ok: false, error: "다른 데모가 실행 중입니다. 잠시 후 다시 시도하세요." },
      { status: 429 },
    );
  }
  let body: {
    scenario?: string;
    autoApprove?: boolean;
    itemId?: string;
    adjustmentQty?: number;
  } = {};
  try {
    body = await req.json();
  } catch {
    // 빈 body 허용 — 기본값으로 실행
  }
  const scenario = SCENARIOS.includes(body.scenario as DemoScenario)
    ? (body.scenario as DemoScenario)
    : "normal";

  active += 1;
  try {
    const db = createDb();
    const result = await startDemoOrder(db, demoStorage(), {
      scenario,
      autoApprove: body.autoApprove === true,
      itemId: body.itemId,
      adjustmentQty: body.adjustmentQty,
      publicBaseUrl: new URL(req.url).origin,
    });
    return Response.json({ ok: true, result });
  } catch (e) {
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  } finally {
    active -= 1;
  }
}
