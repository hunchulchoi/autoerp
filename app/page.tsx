import { DemoRunner } from "./demo-runner";
import { listDemoOrders, type DemoOrderSummary } from "@/lib/demo-run";
import { createDb } from "@/db";

export const dynamic = "force-dynamic";

const PIPELINE = [
  {
    n: "01",
    t: "발주 판정",
    d: "가용재고 + 기발주 − 월평균 판매 × 계수로 발주 대상·수량을 자동 산정",
  },
  { n: "02", t: "담당자 확인", d: "발주번호 원자 채번 PO-{공장}-{일자}-{순번} → CONFIRMED" },
  { n: "03", t: "ERP 전표 등록", d: "이카운트 매입전표 등록 — 멱등키로 중복 흡수" },
  { n: "04", t: "전표 재조회", d: "ERP 저장본과 요청 필드를 대조해 불일치 시 실패 표시" },
  { n: "05", t: "발주서 PDF", d: "필수 양식의 발주서를 생성해 파일로 보관" },
  { n: "06", t: "품의 기안·승인", d: "하이웍스 결재 문서 기안 → 콜백으로 승인 수렴" },
  { n: "07", t: "공장 메일", d: "발주서 다운로드 링크 + PI 회신 주소를 공장에 발송" },
  { n: "08", t: "PI 자동 접수", d: "전용 주소 수신·인증 발신자 검증 후 첨부 보관" },
  { n: "09", t: "PI 명판 날인", d: "PI 명판 날인 품의 기안 → 승인 콜백 수렴" },
  { n: "10", t: "선금 스케줄", d: "공장별 비율(30%)·일 4건 한도 분산으로 요청일 배정" },
  { n: "11", t: "선금 지급 요청", d: "선금 지급 품의 기안 → 승인 콜백 수렴 → CLOSED" },
];

function fmtWon(v: number | null) {
  return v == null ? "—" : `${v.toLocaleString("ko-KR")}원`;
}

async function recentOrders(): Promise<DemoOrderSummary[] | null> {
  try {
    return await listDemoOrders(createDb(), 10);
  } catch {
    return null;
  }
}

export default async function Page() {
  const orders = await recentOrders();

  return (
    <div className="wrap">
      <header className="topbar">
        <span className="logo">autoerp</span>
        <span className="badge ok">서비스 실행 중</span>
        <span className="badge info">데모 환경</span>
      </header>

      <h1>ERP·그룹웨어 연동 발주 자동화</h1>
      <p className="lede">
        발주 판정부터 이카운트 전표 등록, 하이웍스 전자결재, 공장 메일·PI 접수,
        선금 지급 요청까지 — 발주 한 건의 전 과정을 자동으로 처리하는 서비스입니다.
      </p>
      <p className="lede-sub">
        이 페이지에서 실제 동작을 바로 확인할 수 있습니다. 아래 「데모 실행」을
        누르면 가상 발주 1건이 생성되어 전체 파이프라인을 통과하고, 각 단계의
        결과와 생성된 발주서 PDF를 즉시 열람할 수 있습니다.
      </p>

      <section>
        <h2>데모 실행</h2>
        <p className="sec-desc">
          가장 빠른 확인 방법입니다. 실행이 끝나면 단계별 로그와 생성 파일이
          표시됩니다.
        </p>
        <div className="card">
          <DemoRunner />
        </div>
      </section>

      <section>
        <h2>처리되는 과정 (11단계)</h2>
        <p className="sec-desc">
          데모 실행 시 아래 단계가 순서대로 진행됩니다. 각 단계는 감사 로그에
          기록되며 실패 시 멈춘 단계부터 재실행됩니다.
        </p>
        <div className="pipe">
          {PIPELINE.map((s) => (
            <div className="stage" key={s.n}>
              <span className="n">{s.n}</span>
              <h3>{s.t}</h3>
              <p>{s.d}</p>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h2>최근 데모 실행 이력</h2>
        <p className="sec-desc">
          이 환경에서 실행된 발주 건들입니다 (최신 10건).
        </p>
        <div className="card">
          {orders === null ? (
            <p className="muted">DB에 연결할 수 없어 이력을 표시할 수 없습니다.</p>
          ) : orders.length === 0 ? (
            <p className="muted">
              아직 실행된 데모가 없습니다 — 위 「전체 데모 실행」을 눌러보세요.
            </p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>발주번호</th>
                  <th>상태</th>
                  <th>이카운트 전표</th>
                  <th>총액</th>
                  <th>선금</th>
                  <th>파일</th>
                  <th>실행 시각</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => (
                  <tr key={o.id}>
                    <td className="mono">{o.orderNo ?? "—"}</td>
                    <td>
                      <span
                        className={
                          o.status === "CLOSED" ? "status" : "status progress"
                        }
                      >
                        {o.status}
                      </span>
                    </td>
                    <td className="mono">{o.slipNo ?? "—"}</td>
                    <td>{fmtWon(o.totalAmount)}</td>
                    <td>{fmtWon(o.advanceAmount)}</td>
                    <td>{o.fileKinds.join(", ") || "—"}</td>
                    <td className="mono">
                      {o.createdAt.toISOString().slice(0, 16).replace("T", " ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section>
        <h2>API로 직접 확인하기</h2>
        <p className="sec-desc">
          브라우저 대신 curl·스크립트로도 같은 동작을 호출할 수 있습니다.
        </p>
        <div className="card api-list">
          <ol>
            <li>
              <code>GET /api/health</code>
              <span className="how">
                서비스 생존 확인 — <code>{`{"ok":true,"service":"autoerp"}`}</code>
              </span>
            </li>
            <li>
              <code>POST /api/demo/run</code>
              <span className="how">
                데모 파이프라인 1건 실행 — 발주번호·단계 로그·최종 상태 JSON 반환
              </span>
            </li>
            <li>
              <code>GET /api/demo/orders</code>
              <span className="how">
                최근 데모 발주 목록 — 상태·전표번호·파일 종류 요약
              </span>
            </li>
            <li>
              <code>{`GET /api/demo/file?key=<s3Key>`}</code>
              <span className="how">
                생성된 발주서 PDF·PI 첨부 다운로드 — 실행 결과의 s3Key 사용
              </span>
            </li>
          </ol>
        </div>
      </section>

      <footer className="foot">
        <p className="muted">
          데모 환경 안내 — 이카운트·하이웍스 등 외부 시스템은 Mock 응답으로
          대체되어 있으며, 발주 판정·상태 전이·결재 콜백 검증·파일 보관 등
          서비스 내부 로직은 실제 코드 경로로 동작합니다.
        </p>
      </footer>
    </div>
  );
}
