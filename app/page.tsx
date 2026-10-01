import { WorkspaceNav, WorkspaceSummary, summarizeWorkspace } from "./workspace";
import { cookies } from "next/headers";
import { createDb } from "@/db";
import { maskCostFields, canViewCost } from "@/lib/permissions";
import { listDemoOrders } from "@/lib/demo-run";
import {
  judgmentGrid,
  masterData,
  pendingWork,
  reconcileView,
  recentCalls,
} from "@/lib/demo-query";
import { ensureDemoSeed } from "@/lib/demo-seed";
import { DEMO_ROLE_COOKIE } from "./api/demo/_role";
import { demoStorage } from "./api/demo/_shared";
import {
  CallsTable,
  DemoRunner,
  HistoryTable,
  JudgmentTable,
  MasterTables,
  PendingPanel,
  ReconcileTable,
  RoleSwitcher,
} from "./demo-client";

export const dynamic = "force-dynamic";

const STAGES = [
  ["재고·판매 대사", "역산 판매량과 엑셀을 대조"],
  ["발주 판정", "가용+기발주−월평균×가산지수 < 0"],
  ["가산분 확정", "MOQ·발주단위 즉시 검증"],
  ["담당자 확인", "발주번호 원자 채번"],
  ["ERP 전표 등록", "이카운트 멱등키로 중복 방지"],
  ["전표 재조회", "저장본·요청 필드 대조"],
  ["발주서 PDF", "생성·만료 링크 보관"],
  ["품의 결재", "Hiworks 기안 → 수동 승인", true],
  ["공장 메일", "서명 링크 첨부 발송"],
  ["PI 접수·날인", "전용 주소 수신 → 날인 결재", true],
  ["선금 결재", "공장 비율·요청일 분산 → 완료", true],
] as const;

export default async function Page() {
  const jar = await cookies();
  const role = jar.get(DEMO_ROLE_COOKIE)?.value ?? "sales";
  const costOk = canViewCost(role);

  const db = createDb();
  await ensureDemoSeed(db);
  const canAct = role === "cost_admin" || role === "order_manager";
  const [pending, grid, master, recon, orders, calls] = await Promise.all([
    pendingWork(db, demoStorage()),
    judgmentGrid(db),
    masterData(db),
    reconcileView(db),
    listDemoOrders(db, 10),
    recentCalls(db),
  ]);
  const masked = <T,>(v: T) => maskCostFields(v, role);

  // 링크 호스트 설정 이상 경고 — 운영 배포가 Mock 호스트(localhost·app.demo·
  // mock.test)로 링크를 만들면 수신자가 열 수 없다. 기동 경고로 노출한다
  const badBaseUrl = (() => {
    const b = process.env.APP_BASE_URL;
    if (!b) return null;
    try {
      const h = new URL(b).host;
      return /^(localhost|127\.0\.0\.1|mock\.test|app\.demo)(:\d+)?$/.test(h)
        ? b
        : null;
    } catch {
      return b;
    }
  })();

  return (
    <>
      <WorkspaceNav />
      <main id="workspace-content">
      {badBaseUrl && (
        <div className="banner-err">
          ⚠ APP_BASE_URL이 Mock 호스트({badBaseUrl})로 설정돼 있습니다 — 메일·
          결재 링크가 수신자에게 열리지 않습니다. 운영 도메인으로 바꾸세요.
        </div>
      )}
      <header className="hero workspace-heading">
        <div className="hero-top">
          <div>
            <p className="workspace-kicker">구매 업무 · 검수용 데모</p>
            <h1>발주부터 선금까지,<br />한곳에서 확인하세요.</h1>
            <p className="muted">
              재고와 판매량으로 발주를 판단하고, 담당자 확인부터 결재·공장 회신·선금 요청까지 이어갑니다.
              이카운트·하이웍스·메일은 모의 연동으로 동작합니다.
            </p>
          </div>
          <RoleSwitcher role={role} />
        </div>
      </header>

      <WorkspaceSummary {...summarizeWorkspace(pending, grid, recon.rows)} />
      <div className="workspace-grid">
        <DemoRunner canAct={canAct} />
        <PendingPanel pending={pending} canAct={canAct} />
      </div>
      <details className="card workspace-section">
        <summary>전체 처리 흐름 · 11단계와 승인 지점 확인</summary>
        <div className="pipeline">
          {STAGES.map(([name, desc, pause], i) => (
            <div key={name} className={`stage ${pause ? "stage-pause" : ""}`}>
              <span className="stage-no">{String(i + 1).padStart(2, "0")}</span>
              <b>{name}</b><span className="muted sm">{desc}</span>
              {pause && <a className="badge badge-warn" href="#pending">승인 필요 →</a>}
            </div>
          ))}
        </div>
        <p className="muted sm pipeline-legend">품의·날인·선금 결재는 담당자가 상신하고 승인하는 단계입니다.</p>
      </details>

      <JudgmentTable rows={masked(grid)} canViewCost={costOk} canAct={canAct} />
      <ReconcileTable data={recon} />
      <MasterTables {...masked(master)} canViewCost={costOk} />
      <HistoryTable orders={masked(orders)} canViewCost={costOk} />
      <CallsTable calls={calls} />

      <footer className="foot">
        <p>
          내부 로직(판정식·상태전이·콜백검증·파일보관)은 실제 경로, 외부
          시스템은 Mock — 회사 데이터·비용을 쓰지 않습니다.
        </p>
      </footer>
    </main>
    </>
  );
}
