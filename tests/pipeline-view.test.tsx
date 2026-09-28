import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PipelineView } from "../app/pipeline-view";

describe("메인 페이지 처리 흐름", () => {
  it("네 구간 안에 11단계를 순서대로 표시한다", () => {
    const html = renderToStaticMarkup(<PipelineView />);
    const labels = [
      "발주 판정", "담당자 확인", "ERP 전표 등록", "전표 재조회",
      "발주서 PDF", "품의 기안·승인", "공장 메일", "PI 자동 접수",
      "PI 명판 날인", "선금 스케줄", "선금 지급 요청",
    ];

    expect(html.match(/class="flow-step"/g)).toHaveLength(11);
    expect(html.match(/class="flow-phase"/g)).toHaveLength(4);
    expect(html.match(/<ol class="flow-steps"/g)).toHaveLength(4);
    expect(html).toContain("발주 준비");
    expect(html).toContain("ERP·결재");
    expect(html).toContain("공장·PI");
    expect(html).toContain("선금 마감");
    let previous = -1;
    for (const label of labels) {
      const index = html.indexOf(label);
      expect(index).toBeGreaterThan(previous);
      previous = index;
    }
    expect(html).toContain("음수면 발주 대상");
    expect(html).toContain("기본 수량은 최소발주수량");
    expect(html).toContain("데모 공장 선금 30%");
    expect(html).toContain("CLOSED");
  });
});
