import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PipelineView } from "../app/pipeline-view";

describe("메인 페이지 처리 흐름", () => {
  it("항상 펼쳐진 전체 프로세스에 제목·설명·범례를 제공한다", () => {
    const html = renderToStaticMarkup(<PipelineView />);
    const overview = html.match(/<section\b[^>]*class="flow-overview"[^>]*>/)?.[0];

    expect(overview).toBeDefined();
    expect(overview).toContain('id="process"');
    const titleId = overview?.match(/aria-labelledby="([^"]+)"/)?.[1];
    const descriptionId = overview?.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(titleId).toBeTruthy();
    expect(descriptionId).toBeTruthy();
    expect(html).toContain(`<h2 id="${titleId}">전체 발주 프로세스</h2>`);
    expect(html).toContain(`id="${descriptionId}"`);
    expect(html).toContain("전체 업무 순서");
    const legend = html.match(/<ul class="flow-legend"[^>]*>([\s\S]*?)<\/ul>/)?.[1];
    expect(legend).toContain("자동 처리");
    expect(legend).toContain("담당자 확인");
    expect(legend).toContain("상신·승인");
    expect(html).not.toMatch(/<details|<summary|\shidden(?:[ =>])|aria-current=|aria-live=/);
  });

  it("네 구간 안에 의미론적 목록으로 13단계를 순서대로 표시한다", () => {
    const html = renderToStaticMarkup(<PipelineView />);
    const labels = [
      "재고·판매 대사", "발주 판정", "가산분 확정", "담당자 확인",
      "ERP 전표 등록", "전표 재조회", "발주서 PDF", "발주 품의 결재",
      "공장 메일", "PI 자동 접수", "PI 명판 날인", "선금 일정 배정",
      "선금 지급 요청",
    ];

    expect(html.match(/<li class="flow-step"/g)).toHaveLength(13);
    expect(html.match(/class="flow-phase"/g)).toHaveLength(4);
    expect(html.match(/<ol class="flow-steps"/g)).toHaveLength(4);
    expect(html).toContain("발주 준비");
    expect(html).toContain("ERP·결재");
    expect(html).toContain("공장·PI");
    expect(html).toContain("선금 마감");
    const headings = [...html.matchAll(/<h4>(.*?)<\/h4>/g)].map((match) => match[1]);
    expect(headings).toHaveLength(13);
    for (const [index, label] of labels.entries()) {
      expect(headings[index]).toContain(label);
      expect(headings[index]).toContain(`${String(index + 1).padStart(2, "0")}단계`);
    }
    const lists = [...html.matchAll(/<ol class="flow-steps"[^>]*>([\s\S]*?)<\/ol>/g)];
    expect(lists.map((list) => list[1].match(/<li /g)?.length)).toEqual([4, 4, 3, 2]);
    for (const [index, start] of [1, 5, 9, 12].entries()) {
      expect(lists[index][0]).toContain(`start="${start}"`);
      expect(html).toContain(`${String(index + 1).padStart(2, "0")} 구간`);
    }
    expect(html).not.toContain("PHASE");
  });

  it("사람 확인과 세 종류 결재를 구분하고 해당 작업으로 연결한다", () => {
    const html = renderToStaticMarkup(<PipelineView />);
    const steps = [...html.matchAll(/<li class="flow-step"[^>]*>[\s\S]*?<\/li>/g)].map((match) => match[0]);

    expect(steps).toHaveLength(13);
    expect(steps.filter((step) => step.includes('data-kind="auto"'))).toHaveLength(9);
    expect(steps.filter((step) => step.includes('data-kind="confirm"'))).toHaveLength(1);
    expect(steps.filter((step) => step.includes('data-kind="approval"'))).toHaveLength(3);
    expect(steps[3]).toContain("사람 확인");
    expect(steps[3]).toMatch(/<a\b(?=[^>]*class="flow-action")(?=[^>]*href="#judgment")[^>]*>.+?<\/a>/);
    for (const index of [7, 10, 12]) {
      expect(steps[index]).toContain('data-kind="approval"');
      expect(steps[index]).toContain("상신·승인");
      expect(steps[index]).toMatch(/<a\b(?=[^>]*class="flow-action")(?=[^>]*href="#pending")[^>]*>.+?<\/a>/);
    }
    expect(html.match(/class="flow-action"/g)).toHaveLength(4);
  });

  it("발주 규칙과 공장별 선금 조건을 설명하고 요청 완료로 마감한다", () => {
    const html = renderToStaticMarkup(<PipelineView />);

    expect(html).toContain("역산");
    expect(html).toContain("판매 엑셀");
    expect(html).toContain("가용재고 + 기발주량 − 월평균 판매량 × 품목별 가산지수");
    expect(html).toContain("음수면 발주 대상");
    expect(html).toContain("기본 수량은 최소발주수량(MOQ)");
    expect(html).toContain("가산분을 별도로 입력");
    expect(html).toContain("최소발주수량 이상");
    expect(html).toContain("발주단위의 배수");
    expect(html).toContain("담당자 확인 후 ERP");
    expect(html).toContain("공장별 선금 비율");
    expect(html).toContain("공장별 선금 기한");
    expect(html).toContain("일 4건 한도");
    expect(html).toContain("실패한 단계부터 재실행");
    expect(html).toMatch(/class="flow-finish"[^>]*>선금 요청 완료/);
    expect(html).not.toMatch(/30%|지급 완료|송금 완료|실시간|CONFIRMED|CLOSED|콜백|멱등키/);
  });
});
