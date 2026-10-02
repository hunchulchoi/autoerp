import { describe, expect, it, vi } from "vitest";
import type { Db } from "../db";
import {
  buildSearchQuery,
  mapSearchHits,
  normalizeSearchTerm,
  searchOpenSearch,
} from "../lib/opensearch-search";

describe("OpenSearch 검색", () => {
  it("공백·제어문자를 정리하고 검색어를 제한한다", () => {
    expect(normalizeSearchTerm("  DEMO\n-01\u0000 ")).toBe("DEMO -01");
    expect(normalizeSearchTerm("a".repeat(100))).toHaveLength(80);
  });

  it("자동완성과 부분 일치 검색 조건을 만든다", () => {
    const body = buildSearchQuery("DEMO-01");
    expect(body.size).toBe(8);
    expect(body.query.bool.filter).toEqual([{ term: { appType: "autoerp-search" } }]);
    expect(body.query.bool.should).toEqual(expect.arrayContaining([
      expect.objectContaining({ multi_match: expect.any(Object) }),
      expect.objectContaining({ wildcard: expect.any(Object) }),
    ]));
  });

  it("와일드카드 기호는 검색 패턴으로 해석되지 않게 이스케이프한다", () => {
    const body = buildSearchQuery("PO*01?");
    expect((body.query.bool.should[1] as { wildcard: { searchText: { value: string } } }).wildcard.searchText.value).toBe("*po\\*01\\?*");
  });

  it("검색 응답을 화면용 결과로 안전하게 매핑한다", () => {
    expect(mapSearchHits({ hits: { hits: [
      { _id: "order:abc", _source: { type: "order", title: "PO-2026-01", description: "공장A · 결재 대기", href: "/orders/abc" } },
      { _id: "broken", _source: { type: "user", title: "secret", href: "https://evil.example" } },
    ] } })).toEqual([
      { id: "order:abc", type: "order", title: "PO-2026-01", description: "공장A · 결재 대기", href: "/orders/abc" },
    ]);
  });

  it("설정된 OpenSearch에 데모 문서를 인증해 색인하고 검색한다", async () => {
    vi.stubEnv("OPENSEARCH_NODE", "http://search.test:9200");
    vi.stubEnv("OPENSEARCH_USERNAME", "search-user");
    vi.stubEnv("OPENSEARCH_PASSWORD", "test-password");
    vi.stubEnv("OPENSEARCH_INDEX_POSTS", "autoerp-test");
    vi.stubEnv("OPENSEARCH_REQUEST_TIMEOUT_MS", "1000");
    const factory = { id: "factory-1", code: "DEMOF", name: "Demo Factory" };
    const queues = [
      [{ item: { id: "item-1", sku: "DEMO-01", name: "Blue Widget", unitCost: 9000 }, factory }],
      [factory],
      [{ order: { id: "order-1", orderNo: "PO-DEMOF-001", status: "APPROVAL_DRAFTED", createdAt: new Date() }, factory }],
    ];
    let queryIndex = 0;
    const db = {
      select: () => {
        const rows = queues[queryIndex++];
        const builder: Record<string, unknown> = {};
        for (const method of ["from", "innerJoin", "where", "orderBy"]) builder[method] = () => builder;
        builder.limit = async () => rows;
        return builder;
      },
    } as unknown as Db;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/autoerp-test")) return new Response(null, { status: 200 });
      if (url.includes("/_bulk?")) return Response.json({ errors: false });
      return Response.json({ hits: { hits: [{ _id: "item:item-1", _source: { type: "item", title: "DEMO-01 · Blue Widget", description: "품목", href: "/#master" } }] } });
    }) as unknown as typeof fetch;

    const result = await searchOpenSearch(db, "DEMO-01", fetcher);
    expect(result[0]?.title).toBe("DEMO-01 · Blue Widget");
    expect(calls.map(call => new URL(call.url).pathname)).toEqual(["/autoerp-test", "/_bulk", "/autoerp-test/_search"]);
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe(`Basic ${Buffer.from("search-user:test-password").toString("base64")}`);
    const bulk = String(calls[1]?.init?.body);
    expect(bulk).toContain("DEMO-01 · Blue Widget");
    expect(bulk).not.toContain("unitCost");
    const request = JSON.parse(String(calls[2]?.init?.body));
    expect(request.query.bool.filter).toEqual([{ term: { appType: "autoerp-search" } }]);
    vi.unstubAllEnvs();
  });
});
