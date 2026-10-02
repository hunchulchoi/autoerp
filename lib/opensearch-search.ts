import type { Db } from "@/db";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { schema } from "@/db";
import { statusLabel } from "@/app/labels";

export type SearchSuggestion = {
  id: string;
  type: "order" | "item" | "factory";
  title: string;
  description: string;
  href: string;
};

type OpenSearchHit = { _id?: unknown; _source?: Record<string, unknown> };
type Fetcher = typeof fetch;

export function normalizeSearchTerm(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

export function buildSearchQuery(term: string) {
  const query = normalizeSearchTerm(term);
  const wildcard = query.toLocaleLowerCase().replace(/[\\*?]/g, "\\$&");
  return {
    size: 8,
    track_total_hits: false,
    _source: ["type", "title", "description", "href"],
    query: {
      bool: {
        filter: [{ term: { appType: "autoerp-search" } }],
        should: [
          { multi_match: { query, type: "phrase_prefix", fields: ["title^4", "description^2"] } },
          { wildcard: { searchText: { value: `*${wildcard}*`, case_insensitive: true, boost: 2 } } },
        ],
        minimum_should_match: 1,
      },
    },
    sort: ["_score", { "title.raw": "asc" }],
  };
}

export function mapSearchHits(payload: unknown): SearchSuggestion[] {
  if (!payload || typeof payload !== "object") return [];
  const hits = (payload as { hits?: { hits?: OpenSearchHit[] } }).hits?.hits;
  if (!Array.isArray(hits)) return [];
  const out: SearchSuggestion[] = [];
  for (const hit of hits) {
    const source = hit?._source;
    if (!source || !["order", "item", "factory"].includes(String(source.type))) continue;
    if (typeof source.title !== "string" || typeof source.href !== "string" || !source.href.startsWith("/")) continue;
    if (source.href.startsWith("//") || /[\u0000-\u001f]/.test(source.href)) continue;
    out.push({
      id: typeof hit._id === "string" ? hit._id : `${source.type}:${out.length}`,
      type: source.type as SearchSuggestion["type"],
      title: source.title.slice(0, 140),
      description: typeof source.description === "string" ? source.description.slice(0, 200) : "",
      href: source.href,
    });
  }
  return out;
}

function config() {
  const node = process.env.OPENSEARCH_NODE?.trim().replace(/\/+$/, "");
  const index = process.env.OPENSEARCH_INDEX_POSTS?.trim() || "autoerp";
  if (!node) throw new Error("OpenSearch is not configured");
  const timeout = Number(process.env.OPENSEARCH_REQUEST_TIMEOUT_MS);
  return {
    node,
    index,
    timeout: Number.isFinite(timeout) && timeout >= 100 ? Math.min(timeout, 10_000) : 1000,
    username: process.env.OPENSEARCH_USERNAME ?? "",
    password: process.env.OPENSEARCH_PASSWORD ?? "",
  };
}

function authHeader(username: string, password: string) {
  if (!username && !password) return undefined;
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

async function request(path: string, init: RequestInit = {}, fetcher: Fetcher = fetch) {
  const c = config();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), c.timeout);
  try {
    const headers = new Headers(init.headers);
    const authorization = authHeader(c.username, c.password);
    if (authorization) headers.set("authorization", authorization);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const response = await fetcher(`${c.node}/${path.replace(/^\/+/, "")}`, {
      ...init,
      headers,
      signal: controller.signal,
    });
    return response;
  } finally {
    clearTimeout(timer);
  }
}

const INDEX_MAPPING = {
  settings: {
    number_of_shards: 1,
    number_of_replicas: 0,
  },
  mappings: {
    properties: {
      appType: { type: "keyword" },
      type: { type: "keyword" },
      title: { type: "text", fields: { raw: { type: "keyword" } } },
      description: { type: "text" },
      searchText: { type: "keyword" },
      href: { type: "keyword", index: false },
    },
  },
};

type SearchCache = { syncedAt: number; syncing?: Promise<void> };
const cache = globalThis as typeof globalThis & { __autoerpOpenSearchCache?: SearchCache };
const searchCache = cache.__autoerpOpenSearchCache ??= { syncedAt: 0 };

async function ensureIndex(fetcher: Fetcher = fetch) {
  const { index } = config();
  const response = await request(encodeURIComponent(index), { method: "PUT", body: JSON.stringify(INDEX_MAPPING) }, fetcher);
  if (response.ok) return;
  if (response.status === 400) {
    const body = await response.json().catch(() => null) as { error?: { type?: string } } | null;
    if (body?.error?.type === "resource_already_exists_exception") return;
  }
  throw new Error(`OpenSearch index setup failed (${response.status})`);
}

async function refreshIndex(db: Db, fetcher: Fetcher = fetch) {
  if (Date.now() - searchCache.syncedAt < 30_000) return;
  if (!searchCache.syncing) {
    searchCache.syncing = (async () => {
      await ensureIndex(fetcher);
      const [items, factories, orders] = await Promise.all([
        db.select({ item: schema.items, factory: schema.factories }).from(schema.items)
          .innerJoin(schema.factories, eq(schema.items.factoryId, schema.factories.id))
          .where(sql`${schema.items.sku} ~ '^DEMO-[0-9]{2}$'`)
          .orderBy(asc(schema.items.sku)).limit(3000),
        db.select().from(schema.factories).where(inArray(schema.factories.code, ["DEMOF", "DEMOC"]))
          .orderBy(asc(schema.factories.code)).limit(500),
        db.select({ order: schema.purchaseOrders, factory: schema.factories }).from(schema.purchaseOrders)
          .innerJoin(schema.factories, eq(schema.purchaseOrders.factoryId, schema.factories.id))
          .where(inArray(schema.factories.code, ["DEMOF", "DEMOC"]))
          .orderBy(desc(schema.purchaseOrders.createdAt)).limit(2000),
      ]);
      const docs: Array<{ id: string; source: SearchSuggestion & { appType: string; searchText: string } }> = [];
      for (const { item, factory } of items) {
        const title = `${item.sku} · ${item.name}`;
        docs.push({ id: `item:${item.id}`, source: { id: `item:${item.id}`, type: "item", title, description: `품목 · ${factory.name} (${factory.code})`, href: "/#master", appType: "autoerp-search", searchText: `${item.sku} ${item.name} ${factory.name} ${factory.code}`.toLocaleLowerCase() } });
      }
      for (const factory of factories) {
        const title = `${factory.code} · ${factory.name}`;
        docs.push({ id: `factory:${factory.id}`, source: { id: `factory:${factory.id}`, type: "factory", title, description: "거래처 공장", href: "/#master", appType: "autoerp-search", searchText: `${factory.code} ${factory.name}`.toLocaleLowerCase() } });
      }
      for (const { order, factory } of orders) {
        if (!order.orderNo) continue;
        docs.push({ id: `order:${order.id}`, source: { id: `order:${order.id}`, type: "order", title: order.orderNo, description: `${factory.name} · ${statusLabel(order.status)}`, href: `/orders/${order.id}`, appType: "autoerp-search", searchText: `${order.orderNo} ${factory.name} ${factory.code} ${statusLabel(order.status)}`.toLocaleLowerCase() } });
      }
      for (let i = 0; i < docs.length; i += 400) {
        const batch = docs.slice(i, i + 400);
        const body = batch.flatMap(({ id, source }) => [
          JSON.stringify({ index: { _index: config().index, _id: id } }),
          JSON.stringify(source),
        ]).join("\n") + "\n";
        const response = await request("_bulk?refresh=true", { method: "POST", body, headers: { "content-type": "application/x-ndjson" } }, fetcher);
        if (!response.ok) throw new Error(`OpenSearch indexing failed (${response.status})`);
        const result = await response.json() as { errors?: boolean };
        if (result.errors) throw new Error("OpenSearch indexing returned item errors");
      }
      searchCache.syncedAt = Date.now();
    })().finally(() => { searchCache.syncing = undefined; });
  }
  await searchCache.syncing;
}

export async function searchOpenSearch(db: Db, rawTerm: string, fetcher: Fetcher = fetch): Promise<SearchSuggestion[]> {
  const term = normalizeSearchTerm(rawTerm);
  if (term.length < 2) return [];
  await refreshIndex(db, fetcher);
  const { index } = config();
  const response = await request(`${encodeURIComponent(index)}/_search`, {
    method: "POST",
    body: JSON.stringify(buildSearchQuery(term)),
  }, fetcher);
  if (!response.ok) throw new Error(`OpenSearch search failed (${response.status})`);
  return mapSearchHits(await response.json());
}
