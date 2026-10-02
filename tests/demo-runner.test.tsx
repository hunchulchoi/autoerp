import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { DemoRunner } from "../app/demo-client";

describe("공개 데모 실행 패널", () => {
  it("자동 승인 선택지 없이 수동 결재 대기를 안내한다", () => {
    const html = renderToStaticMarkup(<DemoRunner canAct />);
    expect(html).not.toContain("자동 승인으로 시연");
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain("결재 대기에서 멈춥니다");
  });
});
