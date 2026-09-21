import { describe, expect, it } from "vitest";
import {
  formatOrderDate,
  formatOrderNumber,
} from "@/lib/order-number";

describe("발주번호 채번 규칙", () => {
  it("현행 규칙 + 일련순번 형식: PO-{공장코드}-{yyyyMMdd}-{2자리 순번}", () => {
    expect(formatOrderNumber("F001", "2026-09-21", 1)).toBe(
      "PO-F001-20260921-01",
    );
    expect(formatOrderNumber("F002", "2026-09-21", 12)).toBe(
      "PO-F002-20260921-12",
    );
  });

  it("순번이 99를 넘으면 자리수를 확장한다", () => {
    expect(formatOrderNumber("F001", "2026-09-21", 100)).toBe(
      "PO-F001-20260921-100",
    );
  });

  it("같은 공장·같은 일자면 순번만 다르다 (중복 방지 단위)", () => {
    const a = formatOrderNumber("F001", "2026-09-21", 1);
    const b = formatOrderNumber("F001", "2026-09-21", 2);
    const c = formatOrderNumber("F002", "2026-09-21", 1);
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    // 다른 공장은 독립 순번
    expect(c).toBe("PO-F002-20260921-01");
  });

  it("orderDate는 yyyy-MM-dd를 yyyyMMdd로 변환한다", () => {
    expect(formatOrderDate("2026-09-21")).toBe("20260921");
    expect(() => formatOrderDate("2026/09/21")).toThrow();
    expect(() => formatOrderDate("not-a-date")).toThrow();
  });

  it("잘못된 입력은 거부한다", () => {
    expect(() => formatOrderNumber("", "2026-09-21", 1)).toThrow();
    expect(() => formatOrderNumber("F001", "2026-09-21", 0)).toThrow();
    expect(() => formatOrderNumber("F001", "2026-09-21", -1)).toThrow();
  });
});
