import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
import { SearchBox } from "../app/search-box";

describe("업무 헤더 검색", () => {
  it("자동완성 키보드 조작이 가능한 검색 combobox를 렌더링한다", () => {
    const html = renderToStaticMarkup(<SearchBox />);
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-label="품목·공장·발주 검색"');
    expect(html).toContain("2글자 이상 입력하면 검색합니다");
  });
});
