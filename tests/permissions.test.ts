import { describe, expect, it } from "vitest";
import {
  canViewCost,
  canViewQuantity,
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
    for (const f of ["unitCost", "lineAmount", "totalAmount", "advanceAmount"] as const) {
      expect(masked[f]).toBeNull();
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

  it("중첩 객체와 배열 안의 원가도 마스킹한다", () => {
    const order = {
      orderNo: "PO-F001-20260921-01",
      lines: [
        { itemId: "a", finalQty: 10, unitCost: 12.5, lineAmount: 125 },
        { itemId: "b", finalQty: 5, unitCost: 20, lineAmount: 100 },
      ],
      meta: { totalAmount: 225 },
    };
    const masked = maskCostFields(order, "order_manager");
    expect(masked.lines[0].unitCost).toBeNull();
    expect(masked.lines[0].lineAmount).toBeNull();
    expect(masked.lines[0].finalQty).toBe(10);
    expect(masked.lines[1].unitCost).toBeNull();
    expect(masked.meta.totalAmount).toBeNull();
    expect(masked.orderNo).toBe("PO-F001-20260921-01");
  });

  it("snake_case 원가 필드도 마스킹한다", () => {
    const row = { unit_cost: 12.5, line_amount: 500, qty: 4 };
    const masked = maskCostFields(row, "sales");
    expect(masked.unit_cost).toBeNull();
    expect(masked.line_amount).toBeNull();
    expect(masked.qty).toBe(4);
  });

  it("원본 객체를 변경하지 않는다", () => {
    const line = { unitCost: 12.5, qty: 2 };
    const masked = maskCostFields(line, "sales");
    expect(line.unitCost).toBe(12.5);
    expect(masked).not.toBe(line);
    expect(masked.unitCost).toBeNull();
  });

  it("미등록 역할·이상 입력은 거부한다 (fail-closed)", () => {
    expect(canViewCost("hacker")).toBe(false);
    expect(canViewCost("")).toBe(false);
    expect(canViewQuantity("hacker")).toBe(false);
    expect(maskCostFields({ unitCost: 1 }, "hacker").unitCost).toBeNull();
  });
});
