"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import Link from "next/link";
import {
  SCENARIOS,
  callResultLabel,
  docTypeLabel,
  fileKindLabel,
  operationLabel,
  promoStatusLabel,
  providerLabel,
  statusLabel,
  stepLabel,
  attemptStatusLabel,
} from "./labels";
import { kst } from "./time";
import { sanitizeError, isLegacyLink } from "@/lib/error-text";

type Json = Record<string, unknown> | null;


async function post(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

const fmt = (n: number | null | undefined) =>
  n == null ? "—" : n.toLocaleString("ko-KR");

// ── 역할 전환 (운영자/일반 로그인 버튼) ──

export function RoleSwitcher({ role }: { role: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [resetMsg, setResetMsg] = useState<string | null>(null);
  const set = (r: string) =>
    start(async () => {
      await post("/api/demo/role", { role: r });
      router.refresh();
    });
  const reset = async () => {
    if (!window.confirm("미종결 데모 발주를 전부 취소하고 기발주 누적을 초기화합니다. 진행할까요?")) return;
    setResetMsg(null);
    const r = await post("/api/demo/reset", {});
    setResetMsg(
      r.ok
        ? `초기화 완료 — ${r.result.canceled}건 취소됨`
        : `초기화 실패: ${r.error}`,
    );
    router.refresh();
  };
  return (
    <div className="role-switch">
      <span className="role-hint">
        현재:{" "}
        <b>
          {role === "cost_admin"
            ? "운영자 (원가 열람)"
            : role === "order_manager"
              ? "구매 담당 (원가 마스킹)"
              : "일반·영업 (원가 마스킹)"}
        </b>
      </span>
      <button
        className={`chip ${role === "cost_admin" ? "chip-on" : ""}`}
        disabled={pending}
        onClick={() => set("cost_admin")}
      >
        운영자 로그인
      </button>
      <button
        className={`chip ${role === "order_manager" ? "chip-on" : ""}`}
        disabled={pending}
        onClick={() => set("order_manager")}
      >
        구매 담당 로그인
      </button>
      <button
        className={`chip ${role === "sales" ? "chip-on" : ""}`}
        disabled={pending}
        onClick={() => set("sales")}
      >
        일반 로그인
      </button>
      {role === "cost_admin" && (
        <button className="chip chip-danger" disabled={pending} onClick={reset}>
          데모 데이터 초기화
        </button>
      )}
      {resetMsg && <span className="sm muted"> {resetMsg}</span>}
    </div>
  );
}

// ── 데모 실행 ──

interface RunResult {
  orderId: string;
  orderNo: string | null;
  status: string;
  slipNo: string | null;
  awaiting?: { docType: string; popupUrl: string | null } | null;
  rejected?: boolean;
  rejectionReason?: string;
  steps: { label: string; detail: string }[];
}

export function DemoRunner({ canAct }: { canAct: boolean }) {
  const router = useRouter();
  const [running, setRunning] = useState(false);
  const [scenario, setScenario] = useState("normal");
  const [autoApprove, setAutoApprove] = useState(false);
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch("/api/demo/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scenario, autoApprove }),
      });
      const body = await res.json();
      if (res.ok && body.ok) {
        setResult(body.result);
        router.refresh();
      } else {
        setError(
          body.error +
            (body.limit?.resetAt
              ? ` (잔여 ${body.limit.remaining}회 · ${kst(body.limit.resetAt)}에 초기화)`
              : ""),
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className="card" id="run" aria-labelledby="run-title">
      <p className="workspace-kicker">시연 시작</p>
      <h2 id="run-title">새 발주를 실행하세요</h2>
      <p className="muted">
        품목 판정 → 확인·채번 → ERP 전표 → PDF → 결재 기안까지 진행 후{" "}
        <b>결재 대기에서 멈춥니다</b>. 이후는 아래 「결재 대기」카드나 발주
        상세에서 상신 후 승인·반려를 눌러 진행합니다.
      </p>
      <div className="run-controls">
        <label className="field">
          <span>시나리오</span>
          <select
            value={scenario}
            onChange={(e) => setScenario(e.target.value)}
          >
            {SCENARIOS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field checkbox">
          <input
            type="checkbox"
            checked={autoApprove}
            onChange={(e) => setAutoApprove(e.target.checked)}
          />
          <span>자동 승인으로 시연 (결과만 보는 원클릭 모드)</span>
        </label>
        <button
          className="primary"
          onClick={run}
          disabled={running || !canAct}
          title={
            canAct
              ? undefined
              : "일반(열람 전용) 역할은 실행할 수 없습니다 — 운영자·구매 담당으로 로그인하세요"
          }
        >
          {running ? "실행 중…" : "새 발주 데모 실행"}
        </button>
      </div>
      <p className="muted sm">
        {SCENARIOS.find((s) => s.value === scenario)?.hint}
      </p>
      {error && <p className="err">실패: {error}</p>}
      {result && <RunResultCard result={result} />}
    </section>
  );
}

function RunResultCard({ result }: { result: RunResult }) {
  return (
    <div className="result">
      <p>
        <b>{result.orderNo ?? "—"}</b>{" "}
        <span className="badge">{statusLabel(result.status)}</span>{" "}
        <code className="code-sm">{result.status}</code>
        {result.slipNo && <> · 전표 <code>{result.slipNo}</code></>}
      </p>
      {result.awaiting && (
        <p className="warn">
          결재 대기: {docTypeLabel(result.awaiting.docType)} —{" "}
          <Link href={`/orders/${result.orderId}`}>발주 상세에서 승인/반려 →</Link>
        </p>
      )}
      {result.rejected && result.rejectionReason && (
        <p className="err">{result.rejectionReason}</p>
      )}
      {result.orderId && (
        <p>
          <Link href={`/orders/${result.orderId}`}>발주 상세 보기 →</Link>
        </p>
      )}
      <details>
        <summary>단계 로그 {result.steps.length}개</summary>
        <ol className="steps">
          {result.steps.map((s, i) => (
            <li key={i}>
              <b>{s.label}</b> — {s.detail}
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

// ── 결재 대기 패널 ──

export interface PendingItem {
  orderId: string;
  orderNo: string | null;
  status: string;
  failedStep: string | null;
  lastError: string | null;
  rejectReason: string | null;
  manualNonTarget: boolean;
  awaiting: {
    docType: string;
    approvalId: string;
    popupUrl: string | null;
    attemptNo: number;
    attemptStatus: string;
  } | null;
  attachments: {
    fileName: string;
    sizeKb: number;
    sha256_12: string;
    kind: string;
  }[];
}

export function PendingPanel({
  pending,
  canAct,
}: {
  pending: PendingItem[];
  canAct: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const act = async (orderId: string, action: string, docType?: string) => {
    let reason: string | undefined;
    if (action === "reject") {
      reason = window.prompt("반려 사유를 입력하세요", "수량·금액 확인 필요") ??
        undefined;
      if (reason === undefined) return;
    }
    setBusy(orderId + action);
    setMsg(null);
    try {
      const r = await post("/api/demo/action", {
        orderId,
        action,
        docType,
        reason,
      });
      if (!r.ok) setMsg(`실패: ${r.error}`);
      else if (r.result.rejected)
        setMsg(`콜백 거부됨 — ${r.result.rejectionReason ?? ""}`);
      router.refresh();
    } finally {
      setBusy(null);
    }
  };

  if (!pending.length) {
    return (
      <div className="card" id="pending">
        <h2>결재 대기·조치 필요</h2>
        <p className="muted">대기 중인 발주가 없습니다. 위에서 데모를 실행하세요.</p>
      </div>
    );
  }
  return (
    <div className="card" id="pending">
      <h2>결재 대기·조치 필요 ({pending.length}건)</h2>
      {msg && <p className="warn">{msg}</p>}
      <div className="pending-list">
        {pending.map((p) => (
          <div key={p.orderId} className="pending-item">
            <div className="pending-head">
              <Link href={`/orders/${p.orderId}`} className="mono">
                {p.orderNo ?? p.orderId.slice(0, 8)}
              </Link>
              <span className="badge">{statusLabel(p.status)}</span>
              <code className="code-sm">{p.status}</code>
              {p.failedStep && (
                <span className="badge badge-err">실패: {stepLabel(p.failedStep)}</span>
              )}
              {p.manualNonTarget && (
                <span className="badge badge-warn">비대상 수동 발주</span>
              )}
            </div>
            {p.awaiting && (
              <p className="muted sm">
                {docTypeLabel(p.awaiting.docType)} · 시도 #{p.awaiting.attemptNo} ·{" "}
                {attemptStatusLabel(p.awaiting.attemptStatus)} ·{" "}
                문서 {p.awaiting.approvalId}
                {p.awaiting.popupUrl && (
                  <>
                    {" "}·{" "}
                    {isLegacyLink(p.awaiting.popupUrl) ? (
                      <span className="muted sm">결재 문서 (구버전 링크)</span>
                    ) : (
                      <a href={p.awaiting.popupUrl} target="_blank" rel="noreferrer">결재 문서 열기(Mock)</a>
                    )}
                  </>
                )}
              </p>
            )}
            {p.attachments.length > 0 && (
              <p className="muted sm">
                첨부:{" "}
                {p.attachments.map((a) => (
                  <span key={a.fileName}>
                    {fileKindLabel(a.kind)} {a.fileName} ({a.sizeKb}KB, sha256:{a.sha256_12}){" "}
                  </span>
                ))}
              </p>
            )}
            {p.rejectReason && (
              <p className="err sm">반려 사유: {p.rejectReason}</p>
            )}
            {p.lastError && (
              <p className="err sm">{sanitizeError(p.lastError)}</p>
            )}
            {!canAct && (
              <p className="muted sm">일반(열람 전용) 역할 — 조치하려면 운영자·구매 담당으로 로그인하세요.</p>
            )}
            <div className="pending-actions">
              {p.awaiting?.attemptStatus === "drafted" && (
                <button
                  disabled={busy != null || !canAct}
                  onClick={() => act(p.orderId, "submit", p.awaiting!.docType)}
                >
                  상신 (결재함으로 전송)
                </button>
              )}
              {p.awaiting?.attemptStatus === "in_progress" && (
                <>
                  <button
                    disabled={busy != null || !canAct}
                    onClick={() => act(p.orderId, "approve", p.awaiting!.docType)}
                  >
                    승인
                  </button>
                  <button
                    className="danger"
                    disabled={busy != null || !canAct}
                    onClick={() => act(p.orderId, "reject", p.awaiting!.docType)}
                  >
                    반려
                  </button>
                </>
              )}
              {/* 재기안 — 반려 건 또는 취소·삭제로 종결된 시도가 있는 기안 상태 */}
              {(p.status.endsWith("_REJECTED") ||
                (p.awaiting &&
                  ["canceled", "deleted"].includes(
                    p.awaiting.attemptStatus,
                  ))) && (
                <button
                  disabled={busy != null || !canAct}
                  onClick={() => act(p.orderId, "redraft")}
                >
                  재기안
                </button>
              )}
              {/* 재실행 — 서버와 같은 규칙: 비종결·비결재대기 상태 */}
              {(p.failedStep ||
                !/_(DRAFTED|IN_PROGRESS|REJECTED)$/.test(p.status)) &&
                p.status !== "CANCELED" &&
                p.status !== "CLOSED" && (
                <button
                  disabled={busy != null || !canAct}
                  onClick={() => act(p.orderId, "resume")}
                >
                  재실행 (현 상태에서 재개)
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── 판정 그리드 ──

export interface JudgmentRow {
  itemId: string;
  sku: string;
  name: string;
  factoryCode: string;
  coefficient: number;
  minOrderQty: number;
  orderUnit: number;
  unitCost: number | null;
  availableQty: number;
  openOrderQty: number;
  monthlyAvgSales: number;
  balance: number;
  isTarget: boolean;
  baseQty: number;
  finalQty: number;
  effectiveAdj: number;
  effectiveFinalQty: number;
  effectiveErrors: string[];
  lineAmount: number | null;
  promotion: {
    id: string;
    qty: number;
    status: string;
    message: string;
    responseNote: string | null;
    requestedByName: string | null;
    createdAt: string | Date;
    respondedAt: string | Date | null;
    linkedOrderNo: string | null;
  } | null;
}

export function JudgmentTable({
  rows,
  canViewCost,
  canAct,
}: {
  rows: JudgmentRow[];
  canViewCost: boolean;
  canAct: boolean;
}) {
  const router = useRouter();
  const [adj, setAdj] = useState<Record<string, string>>({});
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [previewed, setPreviewed] = useState<Record<string, number>>({});
  const seqRef = useRef<Record<string, number>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<Record<string, string>>({});

  const check = async (itemId: string) => {
    const v = Number(adj[itemId] ?? 0);
    // 요청 순서가 뒤바뀌어도 마지막 입력만 반영 (빠른 연속 입력 대응)
    const seq = (seqRef.current[itemId] = (seqRef.current[itemId] ?? 0) + 1);
    if (!adj[itemId]) {
      setErrs((e) => ({ ...e, [itemId]: "" }));
      setPreviewed((p) => ({ ...p, [itemId]: undefined as unknown as number }));
      return;
    }
    if (v < 0) {
      // 음수 가산분은 별도 안내 — 수량 규칙 오류와 혼동하지 않게 (N22)
      setErrs((e) => ({ ...e, [itemId]: "가산분은 0 이상으로 입력하세요" }));
      setPreviewed((p) => ({ ...p, [itemId]: 0 }));
      return;
    }
    const r = await post("/api/demo/judgment", {
      itemId,
      adjustmentQty: v,
    });
    if (seqRef.current[itemId] !== seq) return; // 늦게 온 응답은 버린다
    setErrs((e) => ({ ...e, [itemId]: (r.errors ?? []).join(" / ") }));
    // 오류가 있으면 최종량은 표시하지 않는다 — 이전 유효값이 남아
    // 문구와 칸이 모순되는 것을 막는다
    setPreviewed((p) => ({
      ...p,
      [itemId]: (r.errors?.length ? 0 : r.finalQty) as number,
    }));
  };

  const respondPromo = async (id: string, action: "accept" | "reject") => {
    const note =
      action === "reject"
        ? (window.prompt("거절 사유 (선택)", "") ?? undefined)
        : undefined;
    const r = await post("/api/demo/promotion", { id, action, note });
    if (!r.ok) window.alert(`응답 실패: ${r.error}`);
    router.refresh();
  };

  /** 확인 버튼 활성 조건 — 대상이거나, 가산 근거(입력 가산분·살아있는 프로모션)가 있어야 한다 */
  const confirmable = (r: JudgmentRow) => {
    const adjQty = Number(adj[r.itemId] ?? 0);
    // 서버와 동일한 실효 가산분 — 입력 가산분 우선, 없으면 수락 프로모션
    const eff = adjQty > 0 ? adjQty : r.effectiveAdj;
    const shown =
      previewed[r.itemId] ??
      (adjQty > 0 ? r.finalQty + adjQty : r.effectiveFinalQty);
    if (shown === 0) return false;
    if (!adjQty && r.effectiveErrors.length) return false; // 프로모션 수량이 규칙 위반
    return r.isTarget || eff > 0;
  };

  const confirm = async (itemId: string, row: JudgmentRow) => {
    if (!row.isTarget) {
      const okGo = window.confirm(
        `${row.sku}는 판정 대상이 아닙니다 (판정값 ${row.balance}).
` +
          "수동 발주로 진행하시겠습니까? 가산분이 근거로 기록됩니다.",
      );
      if (!okGo) return;
    }
    await doConfirm(itemId);
  };
  const doConfirm = async (itemId: string) => {
    setBusy(itemId);
    try {
      const r = await post("/api/demo/judgment", {
        itemId,
        adjustmentQty: Number(adj[itemId] ?? 0),
        confirm: true,
      });
      if (!r.ok) {
        setErrs((e) => ({ ...e, [itemId]: (r.errors ?? [r.error]).join(" / ") }));
      } else {
        setDone((d) => ({ ...d, [itemId]: r.result.orderNo }));
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card" id="judgment">
      <h2>발주 판정</h2>
      <p className="muted">
        판정값 = 가용재고 + 기발주 − 월평균판매 × 가산지수. 음수면 발주 대상.
        기발주는 진행 중(미완료) 발주만 합산 — 완료(CLOSED)·취소 건은 제외.
        가산분을 입력해 최종 수량을 조정한 뒤 「담당자 확인」을 누르면 발주번호가
        채번되고 파이프라인이 시작됩니다.
      </p>
      <div className="table-scroll">
        <table className="grid">
          <thead>
            <tr>
              <th>품목</th>
              <th>공장</th>
              <th>가용</th>
              <th>기발주</th>
              <th>월평균</th>
              <th>가산지수</th>
              <th>판정값</th>
              <th>기준량</th>
              <th>가산분</th>
              <th>최종량</th>
              {canViewCost && <th>단가</th>}
              <th>MOQ/단위</th>
              <th>대상</th>
              <th>액션</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.itemId} className={r.isTarget ? "row-target" : ""}>
                <td>
                  <b>{r.sku}</b>
                  <br />
                  <span className="muted sm">{r.name}</span>
                </td>
                <td>{r.factoryCode}</td>
                <td className="num">{fmt(r.availableQty)}</td>
                <td className="num">{fmt(r.openOrderQty)}</td>
                <td className="num">{fmt(Math.round(r.monthlyAvgSales))}</td>
                <td className="num">{r.coefficient}</td>
                <td className={`num ${r.balance < 0 ? "neg" : "pos"}`}>
                  {fmt(Math.round(r.balance))}
                </td>
                <td className="num">{r.baseQty}</td>
                <td>
                  <input
                    className="adj-input"
                    type="number"
                    min={0}
                    step={r.orderUnit}
                    value={adj[r.itemId] ?? ""}
                    placeholder="0"
                    onChange={(e) =>
                      setAdj((a) => ({ ...a, [r.itemId]: e.target.value }))
                    }
                    onBlur={() => check(r.itemId)}
                  />
                  {errs[r.itemId] && (
                    <div className="err sm">{errs[r.itemId]}</div>
                  )}
                  {r.effectiveErrors.length > 0 && (
                    <div className="err sm">
                      프로모션 수량 {r.effectiveAdj}개가 규칙 위반:{" "}
                      {r.effectiveErrors.join(" / ")}
                    </div>
                  )}
                  {r.promotion && (
                    <details className="promo">
                      <summary className="sm">
                        프로모션 +{fmt(r.promotion.qty)}{" "}
                        <span className={`badge ${r.promotion.status === "accepted" && !r.promotion.linkedOrderNo ? "badge-on" : r.promotion.status === "rejected" ? "badge-err" : "badge-warn"}`}>
                          {r.promotion.linkedOrderNo
                            ? `사용됨 — ${r.promotion.linkedOrderNo}`
                            : promoStatusLabel(r.promotion.status)}
                        </span>
                      </summary>
                      <div className="sm">
                        <div>요청: {r.promotion.message}</div>
                        <div className="muted">
                          {r.promotion.requestedByName ?? "영업 담당"} ·{" "}
                          {kst(r.promotion.createdAt)}
                        </div>
                        {r.promotion.respondedAt ? (
                          <div className="muted">
                            응답 {kst(r.promotion.respondedAt)}
                            {r.promotion.responseNote && ` — ${r.promotion.responseNote}`}
                          </div>
                        ) : null}
                        {r.promotion.status === "requested" && canAct && (
                          <div className="pending-actions">
                            <button
                              className="sm-btn"
                              onClick={() => respondPromo(r.promotion!.id, "accept")}
                            >
                              수락
                            </button>
                            <button
                              className="sm-btn danger"
                              onClick={() => respondPromo(r.promotion!.id, "reject")}
                            >
                              거절
                            </button>
                          </div>
                        )}
                      </div>
                    </details>
                  )}
                </td>
                <td className="num">
                  {errs[r.itemId]
                    ? "—"
                    : adj[r.itemId] && previewed[r.itemId]
                      ? previewed[r.itemId]
                      : r.finalQty}
                </td>
                {canViewCost && <td className="num">{fmt(r.unitCost)}</td>}
                <td className="num sm">
                  {r.minOrderQty}/{r.orderUnit}
                </td>
                <td>
                  {r.isTarget ? (
                    <span className="badge badge-on">대상</span>
                  ) : (
                    <span className="badge">—</span>
                  )}
                </td>
                <td>
                  {done[r.itemId] ? (
                    <span className="badge badge-on">{done[r.itemId]}</span>
                  ) : (
                    <button
                      disabled={
                        busy === r.itemId ||
                        !!errs[r.itemId] ||
                        !confirmable(r) ||
                        !canAct
                      }
                      title={
                        !canAct
                          ? "일반(열람 전용) 역할은 확정할 수 없습니다 — 운영자·구매 담당으로 로그인하세요"
                          : confirmable(r)
                            ? undefined
                            : "발주 대상이 아니거나 최종 수량이 0 — 가산분 또는 프로모션 근거가 필요합니다"
                      }
                      onClick={() => confirm(r.itemId, r)}
                    >
                      담당자 확인
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── 재고·판매 대사 ──

export interface ReconcileRow {
  sku: string;
  name: string;
  excelQty: number;
  derivedQty: number;
  diff: number;
  diffPct: number;
  flagged: boolean;
  incomplete: boolean;
  reason: string;
}

export function ReconcileTable({
  data,
}: {
  data: {
    fileName: string | null;
    periodMonth: string | null;
    window: { from: string; to: string };
    daily: { sku: string; baseDate: string; qty: number }[];
    rows: ReconcileRow[];
  };
}) {
  return (
    <div className="card" id="reconcile">
      <h2>재고·판매 대사</h2>
      <p className="muted">
        일별 재고 스냅샷({data.window.from}~{data.window.to}, 7일치 일별 수집)에서
        판매량을 역산하고 월 환산(×30/관측일)한 뒤, 업로드된 판매
        엑셀({data.fileName ?? "없음"})과 대조합니다. |차이율| &gt; 10%이면 표시합니다.
      </p>
      <p className="muted sm">
        엑셀 업로드는 실서비스 전용 — 데모는 시드 엑셀이 자동 로드됩니다.
        <details className="sm">
          <summary>일별 원자료 보기 (스냅샷 {data.daily.length}행)</summary>
          <div className="table-scroll">
            <table className="grid sm">
              <thead>
                <tr><th>품목</th><th>기준일</th><th>재고+입고예정</th></tr>
              </thead>
              <tbody>
                {data.daily.map((d) => (
                  <tr key={`${d.sku}-${d.baseDate}`}>
                    <td className="mono">{d.sku}</td>
                    <td className="mono">{d.baseDate}</td>
                    <td className="num">{d.qty.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </p>
      <div className="table-scroll">
        <table className="grid">
          <thead>
            <tr>
              <th>품목</th>
              <th>역산 판매량</th>
              <th>엑셀 수량</th>
              <th>차이</th>
              <th>차이율</th>
              <th>판정</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.sku} className={r.flagged ? "row-flag" : ""}>
                <td>
                  <b>{r.sku}</b> <span className="muted sm">{r.name}</span>
                </td>
                <td className="num">{fmt(r.derivedQty)}</td>
                <td className="num">{fmt(r.excelQty)}</td>
                <td className={`num ${r.diff !== 0 ? "neg" : ""}`}>
                  {fmt(r.diff)}
                </td>
                <td className="num">{(r.diffPct * 100).toFixed(1)}%</td>
                <td>
                  {r.flagged ? (
                    <span className="badge badge-err">차이 확인 필요</span>
                  ) : r.incomplete ? (
                    <span className="badge badge-warn">관측 불완전</span>
                  ) : (
                    <span className="badge badge-on">일치</span>
                  )}
                  {r.reason && <div className="muted sm">{r.reason}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── 기준정보 ──

export function MasterTables({
  factories,
  warehouses,
  items,
  canViewCost,
}: Json & { canViewCost: boolean }) {
  const f = factories as {
    code: string; name: string; contactEmail: string;
    advanceRatio: number; advanceDays: number;
  }[];
  const w = warehouses as {
    code: string; name: string; includeInAvailable: boolean;
  }[];
  const it = items as {
    sku: string; name: string; factoryCode: string; coefficient: number;
    minOrderQty: number; orderUnit: number; unitCost: number | null;
  }[];
  return (
    <div className="card" id="master">
      <h2>기준정보 <span className="badge">합성 데이터</span></h2>
      <div className="master-cols">
        <div>
          <h3>공장</h3>
          <table className="grid">
            <thead><tr><th>코드</th><th>이름</th><th>이메일</th><th>선금</th></tr></thead>
            <tbody>
              {f.map((x) => (
                <tr key={x.code}>
                  <td className="mono">{x.code}</td>
                  <td>{x.name}</td>
                  <td className="sm">{x.contactEmail}</td>
                  <td>{x.advanceRatio * 100}%/{x.advanceDays}일</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>창고</h3>
          <table className="grid">
            <thead><tr><th>코드</th><th>이름</th><th>가용 포함</th></tr></thead>
            <tbody>
              {w.map((x) => (
                <tr key={x.code}>
                  <td className="mono">{x.code}</td>
                  <td>{x.name}</td>
                  <td>{x.includeInAvailable ? "포함" : "제외"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h3>품목 ({it.length}개)</h3>
          <div className="table-scroll">
            <table className="grid">
              <thead>
                <tr>
                  <th>SKU</th><th>이름</th><th>공장</th><th>가산지수</th>
                  <th>MOQ</th><th>단위</th>{canViewCost && <th>단가</th>}
                </tr>
              </thead>
              <tbody>
                {it.map((x) => (
                  <tr key={x.sku}>
                    <td className="mono">{x.sku}</td>
                    <td>{x.name}</td>
                    <td>{x.factoryCode}</td>
                    <td className="num">{x.coefficient}</td>
                    <td className="num">{x.minOrderQty}</td>
                    <td className="num">{x.orderUnit}</td>
                    {canViewCost && <td className="num">{fmt(x.unitCost)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── 이력 테이블 ──

export interface OrderRow {
  id: string;
  orderNo: string | null;
  status: string;
  slipNo: string | null;
  totalAmount: number | null;
  advanceAmount: number | null;
  createdAt: Date | string;
  fileKinds: string[];
  auditCount: number;
}

export function HistoryTable({
  orders,
  canViewCost,
}: {
  orders: OrderRow[];
  canViewCost: boolean;
}) {
  return (
    <div className="card" id="history">
      <h2>최근 발주 이력</h2>
      {orders.length === 0 ? (
        <p className="muted">아직 실행 이력이 없습니다.</p>
      ) : (
        <div className="table-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th>발주번호</th><th>상태</th><th>전표</th>
                {canViewCost && <th>총액</th>}
                {canViewCost && <th>선금</th>}
                <th>감사 로그</th><th>파일</th><th>시각 (KST)</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td>
                    <Link href={`/orders/${o.id}`} className="mono link">
                      {o.orderNo ?? "(미채번)"}
                    </Link>
                  </td>
                  <td>
                    <span className="badge">{statusLabel(o.status)}</span>
                  </td>
                  <td className="mono sm">{o.slipNo ?? "—"}</td>
                  {canViewCost && <td className="num">{fmt(o.totalAmount)}</td>}
                  {canViewCost && <td className="num">{fmt(o.advanceAmount)}</td>}
                  <td className="num">{o.auditCount}건</td>
                  <td className="sm">
                    {o.fileKinds.map(fileKindLabel).join(", ") || "—"}
                  </td>
                  <td className="sm">{kst(o.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── 외부 호출 이력 ──

export interface CallRow {
  id: string;
  provider: string;
  operation: string;
  result: string | null;
  attempt: number;
  externalId: string | null;
  statusCode: number | null;
  durationMs: number | null;
  createdAt: Date | string;
}

export function CallsTable({ calls }: { calls: CallRow[] }) {
  return (
    <div className="card" id="calls">
      <h2>외부 시스템 호출 이력 (최근 50건)</h2>
      <p className="muted">
        Ecount·Hiworks Mock 호출도 실제 어댑터를 거쳐 external_calls에 기록됩니다.
      </p>
      <div className="table-scroll">
        <table className="grid">
          <thead>
            <tr>
              <th>시각 (KST)</th><th>시스템</th><th>작업</th><th>시도</th>
              <th>결과</th><th>HTTP</th><th>소요</th><th>외부 ID</th>
            </tr>
          </thead>
          <tbody>
            {calls.map((c) => (
              <tr key={c.id}>
                <td className="sm">{kst(c.createdAt)}</td>
                <td>{providerLabel(c.provider)}</td>
                <td className="sm">
                  {operationLabel(c.operation)}{" "}
                  <code className="code-sm">{c.operation}</code>
                </td>
                <td className="num">{c.attempt}</td>
                <td>
                  <span className={`badge ${c.result === "success" ? "badge-on" : c.result ? "badge-err" : ""}`}>
                    {callResultLabel(c.result ?? "") || "—"}
                  </span>
                </td>
                <td className="num sm">{c.statusCode ?? "—"}</td>
                <td className="num sm">
                  {c.durationMs != null ? `${c.durationMs}ms` : "—"}
                </td>
                <td className="mono sm wrap-any">{c.externalId ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
