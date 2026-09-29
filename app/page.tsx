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
    <main>
      {badBaseUrl && (
        <div className="banner-err">
          ⚠ APP_BASE_URL이 Mock 호스트({badBaseUrl})로 설정돼 있습니다 — 메일·
          결재 링크가 수신자에게 열리지 않습니다. 운영 도메인으로 바꾸세요.
        </div>
      )}
      <header className="hero">
        <div className="hero-top">
          <div>
            <p className="badge">DEMO · 외부 시스템 Mock</p>
            <h1>ERP·그룹웨어 연동 발주 자동화</h1>
            <p className="muted">
              재고·판매 데이터로 발주를 판정하고 ERP 전표 등록 → 결재 →
              공장 메일 → PI → 선금까지 전 과정을 조작할 수 있는 데모입니다.
            </p>
          </div>
          <RoleSwitcher role={role} />
        </div>
        <div className="pipeline">
          {STAGES.map(([name, desc, pause], i) => (
            <div key={name} className={`stage ${pause ? "stage-pause" : ""}`}>
              <span className="stage-no">{i + 1}</span>
              <b>{name}</b>
              <span className="muted sm">{desc}</span>
              {pause && (
                <a className="badge badge-warn" href="#pending">
                  승인 대기 지점 →
                </a>
              )}
            </div>
          ))}
        </div>
        <p className="muted sm pipeline-legend">
          황색 배지 = 사람이 직접 조작하는 결재 단계 — 클릭하면 아래
          「결재 대기·조치 필요」 패널로 이동합니다
        </p>
      </header>

      <DemoRunner canAct={canAct} />
      <PendingPanel pending={pending} canAct={canAct} />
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
  );
}
