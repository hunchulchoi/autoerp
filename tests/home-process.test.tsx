import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/db", () => ({ createDb: () => ({}) }));
vi.mock("@/lib/demo-seed", () => ({ ensureDemoSeed: async () => undefined }));
vi.mock("@/lib/demo-run", () => ({ listDemoOrders: async () => [] }));
vi.mock("@/lib/demo-query", () => ({
  judgmentGrid: async () => [], pendingWork: async () => [], recentCalls: async () => [],
  masterData: async () => ({ factories: [], warehouses: [], items: [] }),
  reconcileView: async () => ({ rows: [] }),
}));
vi.mock("../app/api/demo/_shared", () => ({ demoStorage: () => ({}) }));
vi.mock("../app/demo-client", () => ({
  RoleSwitcher: () => null,
  DemoRunner: () => <section id="run">데모 실행</section>,
  PendingPanel: () => <section id="pending">결재 조치</section>,
  JudgmentTable: () => null, ReconcileTable: () => null, MasterTables: () => null,
  HistoryTable: () => null, CallsTable: () => null,
}));
import Page from "../app/page";

describe("메인 프로세스와 브랜드 아이콘", () => {
  it("전체 프로세스를 접힘 없이 데모 실행 앞에 렌더링한다", async () => {
    const html = renderToStaticMarkup(await Page());
    expect(html).toContain('id="process"');
    expect(html).toContain("전체 발주 프로세스");
    expect(html).not.toContain("<details");
    expect(html.indexOf('id="process"')).toBeLessThan(html.indexOf('id="run"'));
  });
  it("Next.js가 자동 제공할 로컬 SVG 아이콘이 자체 도형으로 표시된다", () => {
    const svg = readFileSync("app/icon.svg", "utf8");
    expect(svg).toMatch(/<svg[^>]+viewBox="0 0 64 64"/);
    expect(svg).toContain("#327565");
    expect(svg).toContain("<path");
    expect(svg).not.toMatch(/<text|<image|<script|href=/);
    const ico = readFileSync("app/favicon.ico");
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(3);
    expect([ico[6], ico[22], ico[38]]).toEqual([16, 32, 64]);
  });
});
