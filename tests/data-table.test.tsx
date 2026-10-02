import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataTable } from "../app/data-table";

describe("TanStack 기반 업무 테이블", () => {
  it("정렬 가능한 접근성 헤더와 행 데이터를 표준 표로 렌더링한다", () => {
    const html = renderToStaticMarkup(
      <DataTable
        ariaLabel="테스트 품목"
        data={[{ sku: "B-02", qty: 4 }, { sku: "A-01", qty: 9}]}
        columns={[
          { id: "sku", header: "품목", accessor: row => row.sku, cell: row => row.sku },
          { id: "qty", header: "수량", accessor: row => row.qty, cell: row => row.qty, className: "num" },
        ]}
      />,
    );
    expect(html).toContain("<caption class=\"sr-only\">테스트 품목</caption>");
    expect(html).toContain('aria-sort="none"');
    expect(html).toContain('aria-label="품목 오름차순 정렬"');
    expect(html).toContain('data-row-count="2"');
    expect(html.indexOf("B-02")).toBeLessThan(html.indexOf("A-01"));
    expect(html).toContain('<td class="num">9</td>');
  });

  it("빈 결과에서도 표 제목과 헤더를 표시한다", () => {
    const html = renderToStaticMarkup(
      <DataTable ariaLabel="빈 품목" data={[] as { sku: string }[]} columns={[
        { id: "sku", header: "품목", accessor: row => row.sku, cell: row => row.sku },
      ]} />,
    );
    expect(html).toContain("빈 품목");
    expect(html).toContain("품목 오름차순 정렬");
    expect(html).not.toContain("<tbody></tbody>");
  });
});
