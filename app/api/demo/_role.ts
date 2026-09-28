import type { UserRole } from "@/db/schema";
import { maskCostFields } from "@/lib/permissions";

export const DEMO_ROLE_COOKIE = "demo_role";
export const DEMO_ROLES = ["cost_admin", "order_manager", "sales"] as const;

/**
 * 데모 역할 — 쿠키 `demo_role`. 기본은 마스킹되는 일반 역할(sales).
 * 운영자(cost_admin)만 원가 열람.
 */
export function getDemoRole(req: Request): UserRole {
  const cookie = req.headers.get("cookie") ?? "";
  const m = /(?:^|;\s*)demo_role=([a-z_]+)/.exec(cookie);
  const role = m?.[1] as UserRole | undefined;
  return DEMO_ROLES.includes(role as (typeof DEMO_ROLES)[number])
    ? (role as UserRole)
    : "sales";
}

/** 역할에 맞춰 원가 필드를 마스킹한 응답 */
export function maskedJson(
  req: Request,
  body: unknown,
  init?: ResponseInit,
) {
  return Response.json(maskCostFields(body, getDemoRole(req)), init);
}
