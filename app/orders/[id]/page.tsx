import Link from "next/link";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { createDb } from "@/db";
import { orderDetail } from "@/lib/demo-query";
import { maskCostFields, canViewCost } from "@/lib/permissions";
import { DEMO_ROLE_COOKIE } from "@/app/api/demo/_role";
import {
  auditLabel,
  docTypeLabel,
  fileKindLabel,
  statusLabel,
} from "@/app/labels";
import { OrderActions } from "./order-actions";

export const dynamic = "force-dynamic";

/** 결재 대기 상태 → 문서 타입 */
const AWAITING_DOC: Record<string, string> = {
  APPROVAL_DRAFTED: "order",
  APPROVAL_IN_PROGRESS: "order",
  SEAL_DRAFTED: "pi_seal",
  SEAL_IN_PROGRESS: "pi_seal",
  ADVANCE_DRAFTED: "advance",
  ADVANCE_IN_PROGRESS: "advance",
};

const fmt = (n: number | null | undefined) =>
  n == null ? "—" : n.toLocaleString("ko-KR");
const dt = (d: Date | string | null | undefined) =>
  d ? new Date(d).toLocaleString("ko-KR") : "—";

export default async function OrderPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const jar = await cookies();
  const role = jar.get(DEMO_ROLE_COOKIE)?.value ?? "sales";
  const costOk = canViewCost(role);

  let detail;
  try {
    detail = await orderDetail(createDb(), id);
  } catch (e) {
    // "발주 없음"만 404 — DB 오류 등은 error.tsx로 전파
    if (e instanceof Error && e.message.startsWith("order not found")) {
      notFound();
    }
    throw e;
  }
  const d = maskCostFields(detail, role);
  const o = d.order;
  const rejected = o.status.endsWith("_REJECTED");

  return (
    <main>
      <p>
        <Link href="/">← 데모 홈</Link>
      </p>
      <div className="card">
        <h1>
          {o.orderNo ?? "(미채번)"}{" "}
          <span className="badge">{statusLabel(o.status)}</span>{" "}
          <code className="code-sm">{o.status}</code>
        </h1>
        <div className="kv">
          <div><span>공장</span><b>{d.factory?.name} ({d.factory?.code})</b></div>
          <div><span>발주일</span><b>{o.orderDate}</b></div>
          <div><span>납기일</span><b>{o.deliveryDate}</b></div>
          <div><span>ERP 전표</span><b className="mono">{o.slipNo ?? "—"}</b></div>
          <div><span>멱등키</span><b className="mono sm">{o.idempotencyKey}</b></div>
          {costOk && <div><span>총액</span><b>{fmt(o.totalAmount)}원</b></div>}
          {costOk && (
            <div>
              <span>선금</span>
              <b>
                {fmt(o.advanceAmount)}원{" "}
                {o.advanceRequestDate && `(${o.advanceRequestDate} 요청)`}
              </b>
            </div>
          )}
          {o.failedStep && (
            <div><span>실패 단계</span><b className="err">{o.failedStep}</b></div>
          )}
          {o.lastError && (
            <div><span>마지막 오류</span><b className="err sm">{o.lastError}</b></div>
          )}
        </div>
        <OrderActions
          orderId={o.id}
          status={o.status}
          failedStep={o.failedStep}
          rejected={rejected}
          awaitingDoc={
            // 상태→문서 타입 맵 — approvals 정렬 순서에 의존하지 않는다
            AWAITING_DOC[o.status] &&
            d.approvals.some((a) => a.docType === AWAITING_DOC[o.status])
              ? AWAITING_DOC[o.status]
              : null
          }
        />
      </div>

      <div className="card">
        <h2>발주 라인</h2>
        <div className="table-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th>품목</th><th>가용</th><th>기발주</th><th>월평균</th>
                <th>가산지수</th><th>기준량</th><th>가산분</th><th>최종량</th>
                {costOk && <th>단가</th>}{costOk && <th>금액</th>}
              </tr>
            </thead>
            <tbody>
              {d.lines.map((l) => (
                <tr key={l.id}>
                  <td><b>{l.sku}</b> {l.itemName}</td>
                  <td className="num">{fmt(l.availableQty)}</td>
                  <td className="num">{fmt(l.openOrderQty)}</td>
                  <td className="num">{fmt(Math.round(l.monthlyAvgSales))}</td>
                  <td className="num">{l.coefficient}</td>
                  <td className="num">{l.baseQty}</td>
                  <td className="num">{l.adjustmentQty}</td>
                  <td className="num"><b>{l.finalQty}</b></td>
                  {costOk && <td className="num">{fmt(l.unitCost)}</td>}
                  {costOk && <td className="num">{fmt(l.lineAmount)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {d.verification && (
          <p className={d.verification.verified ? "ok" : "err"}>
            전표 재조회:{" "}
            {d.verification.verified
              ? "요청·저장 필드 일치"
              : `불일치 — ${d.verification.mismatches.join("; ")}`}
          </p>
        )}
      </div>

      <div className="card">
        <h2>결재 이력 ({d.approvals.length}건)</h2>
        {d.approvals.map((a) => (
          <div key={a.id} className="pending-item">
            <div className="pending-head">
              <b>{docTypeLabel(a.docType)}</b>
              <span className="badge">{a.status}</span>
              <code className="code-sm">시도 #{a.attemptNo}</code>
              {a.approvalId && <code className="code-sm">{a.approvalId}</code>}
              {a.popupUrl && (
                <a className="sm" href={a.popupUrl} target="_blank" rel="noreferrer">
                  기안 팝업(Mock)
                </a>
              )}
            </div>
            {a.events.length > 0 && (
              <ul className="sm">
                {a.events.map((e) => (
                  <li key={e.id}>
                    {dt(e.receivedAt)} — 콜백 <code>{e.event}</code>
                    {e.processedAt ? " 처리됨" : " 처리 전"}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>

      <div className="card">
        <h2>메일·파일</h2>
        {d.mails.map((m) => (
          <div key={m.id} className="pending-item">
            <p>
              <span className={`badge ${m.result === "success" ? "badge-on" : "badge-err"}`}>
                {m.result}
              </span>{" "}
              → {m.toAddress} · {dt(m.sentAt ?? m.createdAt)}
              {m.error && <span className="err sm"> {m.error}</span>}
            </p>
            {m.downloadLink && (
              <p className="sm">
                발주서 링크:{" "}
                <a href={m.downloadLink} target="_blank" rel="noreferrer">
                  {m.downloadLink}
                </a>
                {m.linkExpiresAt && (
                  <span className="muted">
                    {" "}(만료 {dt(m.linkExpiresAt)})
                  </span>
                )}
              </p>
            )}
          </div>
        ))}
        {d.files.length > 0 && (
          <ul className="sm">
            {d.files.map((f) => (
              <li key={f.id}>
                {fileKindLabel(f.kind)}: {f.fileName} —{" "}
                <a href={`/api/demo/file?key=${encodeURIComponent(f.s3Key)}`}>
                  다운로드
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="card">
        <h2>외부 호출 ({d.externalCalls.length}건)</h2>
        <div className="table-scroll">
          <table className="grid">
            <thead>
              <tr><th>시각</th><th>시스템</th><th>작업</th><th>결과</th><th>시도</th></tr>
            </thead>
            <tbody>
              {d.externalCalls.map((c) => (
                <tr key={c.id}>
                  <td className="sm">{dt(c.createdAt)}</td>
                  <td className="mono">{c.provider}</td>
                  <td className="mono sm">{c.operation}</td>
                  <td>
                    <span className={`badge ${c.result === "success" ? "badge-on" : "badge-err"}`}>
                      {c.result ?? "—"}
                    </span>
                  </td>
                  <td className="num">{c.attempt}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <h2>감사 로그 ({d.auditLogs.length}건)</h2>
        <ul className="steps">
          {d.auditLogs.map((a) => (
            <li key={a.id}>
              <span className="muted sm">{dt(a.createdAt)}</span>{" "}
              <b>{auditLabel(a.action)}</b> <code className="code-sm">{a.action}</code>
              {a.detail != null && (
                <details className="sm">
                  <summary>상세</summary>
                  <pre>{JSON.stringify(a.detail, null, 2)}</pre>
                </details>
              )}
            </li>
          ))}
        </ul>
      </div>
    </main>
  );
}
