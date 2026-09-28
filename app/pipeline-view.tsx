const PHASES = [
  {
    label: "발주 준비",
    summary: "무엇을, 얼마나 발주할지 결정",
    steps: [
      { n: "01", t: "발주 판정", d: "가용재고 + 기발주 − 월평균 판매 × 계수가 음수면 발주 대상. 기본 수량은 최소발주수량(MOQ)" },
      { n: "02", t: "담당자 확인", d: "발주번호 원자 채번 PO-{공장}-{일자}-{순번} → CONFIRMED" },
    ],
  },
  {
    label: "ERP·결재",
    summary: "전표를 검증하고 발주서를 승인",
    steps: [
      { n: "03", t: "ERP 전표 등록", d: "이카운트 매입전표 등록 — 멱등키로 중복 흡수" },
      { n: "04", t: "전표 재조회", d: "ERP 저장본과 요청 필드를 대조해 불일치 시 실패 표시" },
      { n: "05", t: "발주서 PDF", d: "필수 양식의 발주서를 생성해 파일로 보관" },
      { n: "06", t: "품의 기안·승인", d: "하이웍스 결재 문서 기안 → 콜백으로 승인 수렴" },
    ],
  },
  {
    label: "공장·PI",
    summary: "공장에 발송하고 회신된 PI를 처리",
    steps: [
      { n: "07", t: "공장 메일", d: "발주서 다운로드 링크 + PI 회신 주소를 공장에 발송" },
      { n: "08", t: "PI 자동 접수", d: "전용 주소 수신·인증 발신자 검증 후 첨부 보관" },
      { n: "09", t: "PI 명판 날인", d: "PI 명판 날인 품의 기안 → 승인 콜백 수렴" },
    ],
  },
  {
    label: "선금 마감",
    summary: "지급일을 배정하고 요청을 완료",
    steps: [
      { n: "10", t: "선금 스케줄", d: "데모 공장 선금 30% 적용·일 4건 한도 내 요청일 배정" },
      { n: "11", t: "선금 지급 요청", d: "선금 지급 품의 기안 → 승인 콜백 수렴 → CLOSED" },
    ],
  },
] as const;

export function PipelineView() {
  return (
    <div className="flow" aria-label="발주 자동화 처리 흐름">
      {PHASES.map((phase, index) => (
        <section className="flow-phase" key={phase.label} aria-labelledby={`flow-phase-${index}`}>
          <div className="flow-phase-heading">
            <span className="flow-phase-index">PHASE {String(index + 1).padStart(2, "0")}</span>
            <div>
              <h3 id={`flow-phase-${index}`}>{phase.label}</h3>
              <p>{phase.summary}</p>
            </div>
            <span className="flow-phase-range" aria-hidden="true">
              {phase.steps[0].n} — {phase.steps[phase.steps.length - 1].n}
            </span>
          </div>
          <ol className="flow-steps" style={{ "--step-count": phase.steps.length } as React.CSSProperties}>
            {phase.steps.map((step) => (
              <li className="flow-step" key={step.n}>
                <span className="flow-number" aria-hidden="true">{step.n}</span>
                <div className="flow-step-body">
                  <h4><span className="sr-only">{step.n}단계 </span>{step.t}</h4>
                  <p>{step.d}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      ))}
      <div className="flow-finish" aria-label="처리 완료">발주 처리 완료 <span aria-hidden="true">✓</span></div>
    </div>
  );
}
