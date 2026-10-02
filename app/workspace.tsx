import { SearchBox } from "./search-box";

const LINKS = [
  ["run", "데모 실행"], ["pending", "결재·조치"], ["judgment", "발주 판정"],
  ["reconcile", "판매 대사"], ["master", "기준정보"], ["history", "발주 이력"], ["calls", "연동 이력"],
] as const;

export function WorkspaceNav() {
  return <>
    <a className="skip-link" href="#workspace-content">본문으로 이동</a>
    <header className="workspace-nav">
      <a className="workspace-brand" href="/" aria-label="오토 ERP 홈">
        <span className="workspace-mark" aria-hidden="true">a.</span>
        <span>오토 ERP <small>발주 워크스페이스</small></span>
      </a>
      <SearchBox />
      <nav className="workspace-links" aria-label="업무 메뉴">
        {LINKS.map(([id, label]) => <a href={`#${id}`} key={id}>{label}</a>)}
      </nav>
    </header>
  </>;
}

export function WorkspaceSummary({ pendingCount, targetCount, discrepancyCount }: {
  pendingCount: number; targetCount: number; discrepancyCount: number;
}) {
  const items = [
    { label: "조치할 발주", count: pendingCount, href: "pending", note: "최근 20건 기준 · 결재 대기·반려·실패" },
    { label: "발주 대상 품목", count: targetCount, href: "judgment", note: "판정 근거와 수량을 확인한 뒤 확정하세요" },
    { label: "판매 대사 차이", count: discrepancyCount, href: "reconcile", note: "역산 판매량과 엑셀의 차이를 확인하세요" },
  ];
  return <section className="workspace-summary" aria-label="현재 업무 요약">
    {items.map(item => <a className="summary-item" href={`#${item.href}`} key={item.href}>
      <span>{item.label} <span aria-hidden="true">↗</span></span>
      <strong className="summary-value">{item.count}<small>건</small></strong>
      <span className="workspace-note">{item.note}</span>
    </a>)}
  </section>;
}

export function summarizeWorkspace(pending: readonly unknown[], grid: readonly { isTarget: boolean }[],
  reconciliation: readonly { flagged: boolean }[]) {
  return { pendingCount: pending.length, targetCount: grid.filter(row => row.isTarget).length,
    discrepancyCount: reconciliation.filter(row => row.flagged).length };
}
