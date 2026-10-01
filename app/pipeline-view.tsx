import type { CSSProperties } from "react";

const KIND_LABELS = {
  auto: "자동 처리",
  confirm: "사람 확인",
  approval: "상신·승인",
} as const;

const PHASES = [
  {
    label: "발주 준비",
    summary: "무엇을, 얼마나 발주할지 결정",
    steps: [
      { n: "01", t: "재고·판매 대사", kind: "auto", d: "일별 재고 증감으로 판매량을 역산하고 월평균을 집계합니다. 판매 엑셀과 대조해 차이를 표시합니다." },
      { n: "02", t: "발주 판정", kind: "auto", d: "가용재고 + 기발주량 − 월평균 판매량 × 품목별 가산지수가 음수면 발주 대상입니다. 기본 수량은 최소발주수량(MOQ)입니다." },
      { n: "03", t: "가산분 확정", kind: "auto", d: "담당자가 가산분을 별도로 입력하면 최종 수량을 계산합니다. 최소발주수량 이상인지, 발주단위의 배수인지 자동 검증합니다." },
      { n: "04", t: "담당자 확인", kind: "confirm", d: "담당자가 판정 근거와 최종 수량을 확인하고 발주를 확정합니다. 담당자 확인 후 ERP 등록으로 이어집니다." },
    ],
  },
  {
    label: "ERP·결재",
    summary: "전표를 검증하고 발주서를 승인",
    steps: [
      { n: "05", t: "ERP 전표 등록", kind: "auto", d: "확정한 발주를 이카운트 매입전표로 등록합니다. 재실행해도 같은 전표가 중복 등록되지 않도록 확인합니다." },
      { n: "06", t: "전표 재조회", kind: "auto", d: "ERP에 저장된 전표를 다시 조회해 요청 내용과 대조합니다. 내용이 다르면 실패로 표시하고 다음 단계를 멈춥니다." },
      { n: "07", t: "발주서 PDF", kind: "auto", d: "검증한 전표로 정해진 양식의 발주서 PDF를 생성하고 보관합니다." },
      { n: "08", t: "발주 품의 결재", kind: "approval", d: "발주서가 첨부된 하이웍스 품의를 담당자가 상신하고 결재자가 승인합니다. 승인 후 공장 메일을 발송합니다." },
    ],
  },
  {
    label: "공장·PI",
    summary: "공장에 발송하고 회신된 PI를 처리",
    steps: [
      { n: "09", t: "공장 메일", kind: "auto", d: "공장에 발주서 다운로드 링크와 PI 회신 주소를 메일로 보냅니다." },
      { n: "10", t: "PI 자동 접수", kind: "auto", d: "전용 주소로 회신된 PI의 발신자를 검증하고 첨부 파일을 보관합니다." },
      { n: "11", t: "PI 명판 날인", kind: "approval", d: "접수한 PI를 첨부해 명판 날인 품의를 상신하고 승인을 받습니다. 승인 후 선금 요청액과 요청일을 배정합니다." },
    ],
  },
  {
    label: "선금 마감",
    summary: "선금 요청일을 배정하고 지급 요청을 완료",
    steps: [
      { n: "12", t: "선금 일정 배정", kind: "auto", d: "공장별 선금 비율로 요청액을 계산하고 날인 승인일에 공장별 선금 기한을 더해 요청 기준일을 정합니다. 일 4건 한도를 넘으면 다음 가능한 날로 분산합니다." },
      { n: "13", t: "선금 지급 요청", kind: "approval", d: "배정한 선금 요청액과 요청일로 지급 품의를 상신하고 승인을 받습니다. 승인되면 선금 요청 완료로 마감합니다." },
    ],
  },
] as const;

export function PipelineView() {
  return (
    <section className="flow-overview" id="process" aria-labelledby="flow-title" aria-describedby="flow-description">
      <h2 id="flow-title">전체 발주 프로세스</h2>
      <p id="flow-description">재고·판매 대사부터 선금 요청 완료까지의 전체 업무 순서입니다. 담당자 확인과 세 가지 결재가 필요한 지점을 함께 안내합니다.</p>
      <ul className="flow-legend" aria-label="처리 방식 범례">
        <li data-kind="auto">자동 처리</li>
        <li data-kind="confirm">담당자 확인</li>
        <li data-kind="approval">상신·승인</li>
      </ul>
      <div className="flow" aria-label="발주 자동화 처리 흐름">
        {PHASES.map((phase, index) => (
          <section className="flow-phase" key={phase.label} aria-labelledby={`flow-phase-${index}`}>
            <div className="flow-phase-heading">
              <span className="flow-phase-index">{String(index + 1).padStart(2, "0")} 구간</span>
              <div>
                <h3 id={`flow-phase-${index}`}>{phase.label}</h3>
                <p>{phase.summary}</p>
              </div>
              <span className="flow-phase-range" aria-hidden="true">
                {phase.steps[0].n} — {phase.steps[phase.steps.length - 1].n}
              </span>
            </div>
            <ol className="flow-steps" start={Number(phase.steps[0].n)} style={{ "--step-count": phase.steps.length } as CSSProperties}>
              {phase.steps.map((step) => (
                <li className="flow-step" data-kind={step.kind} key={step.n}>
                  <span className="flow-number" aria-hidden="true">{step.n}</span>
                  <div className="flow-step-body">
                    <span className="flow-badge">{KIND_LABELS[step.kind]}</span>
                    <h4><span className="sr-only">{step.n}단계 </span>{step.t}</h4>
                    <p>{step.d}</p>
                    {step.kind !== "auto" && (
                      <a className="flow-action" href={step.kind === "confirm" ? "#judgment" : "#pending"} aria-label={step.kind === "confirm" ? "발주 수량 확인" : `${step.t} 결재 대기 확인`}>
                        {step.kind === "confirm" ? "발주 수량 확인" : "결재 대기 확인"}
                      </a>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          </section>
        ))}
        <div className="flow-finish">선금 요청 완료 <span aria-hidden="true">✓</span></div>
      </div>
      <p className="flow-note">처리 중 오류가 생기면 원인을 확인하고 실패한 단계부터 재실행합니다.</p>
    </section>
  );
}
