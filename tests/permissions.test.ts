import { describe, expect, it } from "vitest";
import {
  canViewCost,
  COST_FIELD_NAMES,
  maskCostFields,
  ROLE_PERMISSIONS,
} from "@/lib/permissions";
import { USER_ROLES } from "@/db/schema";

describe("역할별 원가 가시성", () => {
  it("모든 정의된 역할에 권한 매트릭스가 있다", () => {
    for (const role of USER_ROLES) {
      expect(ROLE_PERMISSIONS[role]).toBeDefined();
    }
  });

  it("원가는 cost_admin만 본다 (공고: 원가는 제한 인원만)", () => {
    expect(canViewCost("cost_admin")).toBe(true);
    expect(canViewCost("order_manager")).toBe(false);
    expect(canViewCost("sales")).toBe(false);
  });

  it("품목·수량은 모든 역할이 본다", () => {
    for (const role of USER_ROLES) {
      expect(ROLE_PERMISSIONS[role].viewQuantity).toBe(true);
    }
  });

  it("마스킹은 원가 필드만 지우고 수량·품목은 유지한다", () => {
    const line = {
      itemId: "item-1",
      finalQty: 40,
      unitCost: 12.5,
      lineAmount: 500,
      totalAmount: 500,
      advanceAmount: 150,
    };
    const masked = maskCostFields(line, "sales");
    for (const f of COST_FIELD_NAMES) {
      expect(masked[f as keyof typeof masked]).toBeNull();
    }
    expect(masked.finalQty).toBe(40);
    expect(masked.itemId).toBe("item-1");
  });

  it("cost_admin에게는 원본 그대로다", () => {
    const line = { unitCost: 12.5, lineAmount: 500, totalAmount: 500, advanceAmount: 150 };
    expect(maskCostFields(line, "cost_admin")).toEqual(line);
  });

  it("원가 필드가 없는 객체는 그대로 통과한다", () => {
    const row = { itemId: "x", qty: 3 };
    expect(maskCostFields(row, "sales")).toEqual(row);
  });
});
