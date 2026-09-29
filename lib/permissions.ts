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

/** 미등록 역할·런타임 오입력은 거부(deny by default) */
export function canViewCost(role: UserRole | string): boolean {
  return ROLE_PERMISSIONS[role as UserRole]?.viewCost === true;
}

export function canViewQuantity(role: UserRole | string): boolean {
  return ROLE_PERMISSIONS[role as UserRole]?.viewQuantity === true;
}

/** 원가 필드 — camelCase와 DB·외부 응답의 snake_case 둘 다 차단 */
export const COST_FIELD_NAMES = [
  "unitCost",
  "lineAmount",
  "totalAmount",
  "advanceAmount",
  "amount", // 전표 라인·외부 응답의 금액 필드
  "unit_cost",
  "line_amount",
  "total_amount",
  "advance_amount",
  // 원가 정보가 실린 자원 — 비열람 역할에는 식별자 자체를 내리지 않는다
  "downloadLink", // 메일 발주서 링크 (서명된 PDF 경로)
  "s3Key", // 파일 저장소 키
  "contents", // 결재 문서 본문 — 문자열 안에 단가·합계가 포함
] as const;

export type CostFieldName = (typeof COST_FIELD_NAMES)[number];

const COST_FIELD_SET = new Set<string>(COST_FIELD_NAMES);

/** 비열람 역할에서 원가 필드는 null이 되므로 반환 타입에도 반영 */
export type Masked<T> = T extends readonly (infer U)[]
  ? Masked<U>[]
  : T extends Date
    ? T
    : T extends object
      ? { [K in keyof T]: K extends CostFieldName ? T[K] | null : Masked<T[K]> }
      : T;

function maskDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskDeep);
  // Date 등 비평면 객체는 열거형 키가 없어 {}로 붕괴한다 — 그대로 통과
  if (value !== null && typeof value === "object") {
    if (!(value instanceof Object && value.constructor === Object)) {
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = COST_FIELD_SET.has(k) ? null : maskDeep(v);
    }
    return out;
  }
  return value;
}

/**
 * 원가 열람 불가 역할에는 원가 필드를 null로 마스킹해 반환한다.
 * 중첩 객체·배열까지 재귀 적용하며 원본을 변경하지 않는다.
 */
export function maskCostFields<T>(value: T, role: UserRole | string): Masked<T> {
  if (canViewCost(role)) return value as Masked<T>;
  return maskDeep(value) as Masked<T>;
}
