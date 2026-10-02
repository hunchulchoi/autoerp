import { beforeEach, describe, expect, it, vi } from "vitest";

const { searchOpenSearch, createDb } = vi.hoisted(() => ({
  searchOpenSearch: vi.fn(),
  createDb: vi.fn(() => ({})),
}));
vi.mock("../lib/opensearch-search", () => ({
  normalizeSearchTerm: (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80),
  searchOpenSearch,
}));
vi.mock("../db", () => ({ createDb }));

import { GET } from "../app/api/search/route";

describe("GET /api/search", () => {
  beforeEach(() => vi.clearAllMocks());

  it("2글자 미만 쿼리는 OpenSearch를 호출하지 않는다", async () => {
    const response = await GET(new Request("http://test/api/search?q=a"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [] });
    expect(searchOpenSearch).not.toHaveBeenCalled();
  });

  it("정리된 검색어의 자동완성 결과를 반환한다", async () => {
    searchOpenSearch.mockResolvedValue([{ id: "item:1", type: "item", title: "SKU-1", description: "품목", href: "/#master" }]);
    const response = await GET(new Request("http://test/api/search?q=%20SKU-1%20"));
    expect(response.status).toBe(200);
    expect(searchOpenSearch).toHaveBeenCalledWith(expect.anything(), "SKU-1");
    expect((await response.json()).results).toHaveLength(1);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("OpenSearch 오류는 백엔드 상세를 노출하지 않고 503을 반환한다", async () => {
    searchOpenSearch.mockRejectedValue(new Error("secret endpoint detail"));
    const response = await GET(new Request("http://test/api/search?q=PO-1"));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ results: [], error: "검색 서비스에 연결할 수 없습니다." });
  });
});
