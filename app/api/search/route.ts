import { NextResponse } from "next/server";
import { createDb } from "@/db";
import { normalizeSearchTerm, searchOpenSearch } from "@/lib/opensearch-search";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const term = normalizeSearchTerm(new URL(request.url).searchParams.get("q") ?? "");
  if (term.length < 2) return NextResponse.json({ results: [] });
  try {
    const results = await searchOpenSearch(createDb(), term);
    return NextResponse.json({ results }, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json(
      { results: [], error: "검색 서비스에 연결할 수 없습니다." },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
