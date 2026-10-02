import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
import { WorkspaceNav, WorkspaceSummary, summarizeWorkspace } from "../app/workspace";
import { readFileSync } from "node:fs";

describe("발주 워크스페이스", () => {
  it("모든 빠른 이동이 실제 업무 패널과 연결된다", () => {
    const html = renderToStaticMarkup(<WorkspaceNav />);
    const page = readFileSync("app/page.tsx", "utf8");
    const client = readFileSync("app/demo-client.tsx", "utf8");
    expect(html).toContain('aria-label="업무 메뉴"');
    for (const id of ["run", "pending", "judgment", "reconcile", "master", "history", "calls"]) {
      expect(html).toContain(`href="#${id}"`);
      expect(page + client).toContain(`id="${id}"`);
    }
    expect(html).toContain('href="#workspace-content"');
    expect(page).toContain('id="workspace-content"');
  });
  it("실제 조회 데이터의 업무 건수를 표시하고 금액을 노출하지 않는다", () => {
    const html = renderToStaticMarkup(<WorkspaceSummary pendingCount={3} targetCount={5} discrepancyCount={1} />);
    expect(html).toContain("조치할 발주");
    expect(html).toContain("최근 20건 기준");
    expect(html).toContain("발주 대상 품목");
    expect(html).toContain("판매 대사 차이");
    for (const n of [3,5,1]) expect(html).toContain(`>${n}<`);
    expect(html).not.toContain("원가");
  });
  it("빈 데이터도 0건으로 표시한다", () => {
    const html = renderToStaticMarkup(<WorkspaceSummary pendingCount={0} targetCount={0} discrepancyCount={0} />);
    expect(html.match(/>0</g)).toHaveLength(3);
  });
});

 it("업무 요약은 판정 대상과 대사 플래그만 집계한다", () => {
   expect(summarizeWorkspace([{}, {}], [{ isTarget: true }, { isTarget: false }, { isTarget: true }],
     [{ flagged: false }, { flagged: true }])).toEqual({ pendingCount: 2, targetCount: 2, discrepancyCount: 1 });
 });
