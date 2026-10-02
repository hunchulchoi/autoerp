import { PipelineView } from "./pipeline-view";
import { WorkspaceHero } from "./workspace-hero";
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
} from "./demo-client";

export const dynamic = "force-dynamic";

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
      <WorkspaceHero role={role} />

      <WorkspaceSummary {...summarizeWorkspace(pending, grid, recon.rows)} />
      <PipelineView />
      <div className="workspace-grid">
        <DemoRunner canAct={canAct} />
        <PendingPanel pending={pending} canAct={canAct} />
      </div>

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
