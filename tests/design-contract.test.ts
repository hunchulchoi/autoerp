import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((match) => match[1].trim().split(/,\s*/).includes(selector))
  .map((match) => match[2]).join("\n");

describe("workspace design contract", () => {
  it("uses the neutral green palette and a local Pretendard-first font stack", () => {
    expect(rules(":root")).toMatch(/--bg:\s*#f5f6f3/);
    expect(rules(":root")).toMatch(/--ink:\s*#20342e/);
    expect(rules(":root")).toMatch(/--accent:\s*#327565/);
    expect(rules("body")).toMatch(/font-family:\s*["']?Pretendard["']?\s*,/);
    expect(css).not.toMatch(/@import|https?:\/\//);
    expect(rules("body")).toMatch(/word-break:\s*keep-all/);
    expect(rules("body")).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });

  it("provides every workspace component with bounded responsive grids", () => {
    for (const name of ["workspace-nav", "workspace-brand", "workspace-mark", "workspace-links", "workspace-heading", "workspace-kicker", "workspace-summary", "summary-item", "summary-value", "workspace-grid", "workspace-section", "workspace-title", "workspace-note", "skip-link"]) {
      expect(rules(`.${name}`), name).not.toBe("");
    }
    expect(rules(".workspace-nav")).toMatch(/position:\s*sticky/);
    expect(rules(".workspace-nav")).toMatch(/top:\s*0/);
    expect(rules(".workspace-summary")).toMatch(/repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
    expect(rules(".workspace-grid")).toMatch(/minmax\(0,\s*0\.9fr\)\s+minmax\(0,\s*1\.1fr\)/);
    expect(css).toMatch(/@media\s*\(max-width:\s*900px\)\s*\{\s*\.workspace-grid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(rules(".table-scroll")).toMatch(/overflow-x:\s*auto/);
    expect(rules(".master-cols > *")).toMatch(/min-width:\s*0/);
    expect(rules(".workspace-section")).toMatch(/min-width:\s*0/);
    expect(rules(".pipeline")).toMatch(/minmax\(min\(100%,\s*150px\),\s*1fr\)/);
  });

  it("supports keyboard focus, visible skip navigation and reduced motion", () => {
    expect(rules(":focus-visible")).toMatch(/outline:\s*2px solid var\(--accent\)/);
    expect(rules(".skip-link:focus-visible")).toMatch(/transform:\s*translateY\(0\)/);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    expect(css).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
    expect(rules("button:active:not(:disabled)")).toMatch(/transform:/);
    expect(rules(".workspace-links a:hover")).toMatch(/background:/);
  });

  it("keeps shared base styles consolidated", () => {
    for (const selector of [".card", ".muted", ".steps", ".foot", ".badge"]) {
      const count = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)]
        .filter((match) => match[1].trim() === selector).length;
      expect(count, selector).toBe(selector === ".card" ? 2 : 1);
    }
  });
});

describe("review regressions", () => {
  it("serves the Korean font locally and keeps mobile anchors unobscured", () => {
    expect(css).toMatch(/@font-face\s*\{/);
    expect(css).toContain('/fonts/PretendardVariable.woff2');
    expect(readFileSync('public/fonts/PretendardVariable.woff2').subarray(0, 4).toString()).toBe('wOF2');
    expect(css).toMatch(/@media\s*\(max-width:\s*480px\)[\s\S]*?\.workspace-summary\s*\{\s*grid-template-columns:\s*1fr/);
    expect(css).toMatch(/@media\s*\(max-width:\s*700px\)[\s\S]*?\.workspace-nav\s*\{\s*position:\s*static/);
    expect(css).toMatch(/\.grid\s*\{\s*min-width:\s*880px/);
  });
});

describe("프로세스 인포그래픽", () => {
  it("담당자 확인과 세 결재 지점을 시각적으로 구분하고 링크를 표시한다", () => {
    expect(rules('.flow-step[data-kind="confirm"]')).toMatch(/border-color:/);
    expect(rules('.flow-step[data-kind="approval"]')).toMatch(/background:/);
    expect(rules('.flow-action')).toMatch(/display:\s*inline-flex/);
    expect(rules('.flow-overview')).toMatch(/min-width:\s*0/);
  });
});
