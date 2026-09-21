import type { UserRole } from "../db/schema";

/**
 * 권한 매트릭스 (공고 17: 원가는 제한 인원만, 품목·수량은 더 넓게).
 * 데모 역할 3종 중 원가 열람은 cost_admin만 — 관리자 화면에서 역할 전환으로 확인.
 */
export interface RolePermissions {
  viewCost: boolean;
  viewQuantity: boolean;
}

export const ROLE_PERMISSIONS: Record<UserRole, RolePermissions> = {
  order_manager: { viewCost: false, viewQuantity: true },
  sales: { viewCost: false, viewQuantity: true },
  cost_admin: { viewCost: true, viewQuantity: true },
};

export function canViewCost(role: UserRole): boolean {
  return ROLE_PERMISSIONS[role].viewCost;
}

/** 원가 관련 응답 필드 — 발주 라인/헤더 어디에 붙어도 동일하게 마스킹 */
export const COST_FIELD_NAMES = [
  "unitCost",
  "lineAmount",
  "totalAmount",
  "advanceAmount",
] as const;

/** 원가 열람 불가 역할에는 원가 필드를 null로 마스킹해 반환한다 */
export function maskCostFields<T extends Record<string, unknown>>(
  row: T,
  role: UserRole,
): T {
  if (canViewCost(role)) return row;
  const out = { ...row };
  for (const f of COST_FIELD_NAMES) {
    if (f in out) (out as Record<string, unknown>)[f] = null;
  }
  return out;
}
