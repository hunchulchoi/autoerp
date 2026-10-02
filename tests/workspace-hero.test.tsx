import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { WorkspaceHero } from "../app/workspace-hero";

describe("메인 히어로 이미지", () => {
  it("공장 현장 이미지를 대체 텍스트와 우선 로딩으로 렌더링한다", () => {
    const html = renderToStaticMarkup(<WorkspaceHero role="sales" />);

    expect(html).toContain("공장에서 부품을 확인하는 작업자");
    expect(html).toContain('rel="preload" as="image"');
    expect(html).toContain("/_next/image?url=%2Ffactory-hero.webp");
    expect(html).toContain("발주부터 선금까지,");
  });
});
