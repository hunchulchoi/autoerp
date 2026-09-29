import Link from "next/link";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { createDb } from "@/db";
import { orderDetail } from "@/lib/demo-query";
import { maskCostFields, canViewCost } from "@/lib/permissions";
import { demoStorage } from "@/app/api/demo/_shared";
import { fileMeta } from "@/lib/demo-files";
import { sanitizeError, sanitizeDetail, isLegacyLink } from "@/lib/error-text";
import { DEMO_ROLE_COOKIE } from "@/app/api/demo/_role";
import {
  auditLabel,
  attemptStatusLabel,
  callResultLabel,
  callbackEventLabel,
  docTypeLabel,
  stepLabel,
  fileKindLabel,
  operationLabel,
  promoStatusLabel,
  providerLabel,
  statusLabel,
} from "@/app/labels";
import { kst } from "@/app/time";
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

export default async function OrderPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  // 비UUID id는 바로 404 — DB 쿼리가 500로 새지 않게 한다
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  ) {
    notFound();
  }
  const jar = await cookies();
  const role = jar.get(DEMO_ROLE_COOKIE)?.value ?? "sales";
  const costOk = canViewCost(role);
  const canAct = role === "cost_admin" || role === "order_manager";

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
  const awaitingDoc =
    AWAITING_DOC[o.status] &&
    d.approvals.some((a) => a.docType === AWAITING_DOC[o.status])
      ? AWAITING_DOC[o.status]
      : null;
  const awaitingAttempt = awaitingDoc
    ? [...d.approvals]
        .filter((a) => a.docType === awaitingDoc)
        .sort((a, b) => b.attemptNo - a.attemptNo)[0]
    : null;
  const erpFields =
    d.erp.fields == null
      ? null
      : costOk
        ? d.erp.fields
        : // 비원가 역할에는 원가 관련 행(단가·금액)을 아예 내리지 않는다
          d.erp.fields.filter(
            (f) => !/unitCost|amount|totalAmount/i.test(f.field),
          );

  // 첨부 파일 메타 — 크기·SHA-256을 실제 저장소에서 계산
  // 비원가 역할에는 s3Key가 마스킹되어 null — 메타 계산은 원본을 사용
  const fileMetas = (
    await Promise.all(
      detail.files
        .filter((f) => f.s3Key)
        .map((f) => fileMeta(demoStorage(), f as { id: string; s3Key: string; fileName: string })),
    )
  ).filter((x) => x != null);

  return (
    <main>
      <p>
        <Link href="/">← 데모 홈</Link>{" "}
        <span className="badge badge-demo">DEMO · Mock 연동</span>
      </p>
      <div className="card">
        <h1 className="wrap-any">
          {o.orderNo ?? "(미채번)"}{" "}
          <span className="badge">{statusLabel(o.status)}</span>{" "}
          <code className="code-sm">{o.status}</code>
        </h1>
        <div className="kv">
          <div><span>공장</span><b>{d.factory?.name} ({d.factory?.code})</b></div>
          <div><span>발주일</span><b>{o.orderDate}</b></div>
          <div><span>납기일</span><b>{o.deliveryDate}</b></div>
          <div><span>ERP 전표</span><b className="mono">{o.slipNo ?? "—"}</b></div>
          <div><span>멱등키</span><b className="mono sm wrap-any">{o.idempotencyKey}</b></div>
          {costOk && <div><span>총액</span><b>{fmt(o.totalAmount)}원</b></div>}
          {costOk && (
            <div>
              <span>선금</span>
              <b>
                {o.advanceAmount == null
                  ? "선금 미정"
                  : `${fmt(o.advanceAmount)}원`}{" "}
                {o.advanceRequestDate && `(${o.advanceRequestDate} 요청)`}
              </b>
              {o.advanceRequestDate &&
                (() => {
                  // 한도 초과 순연 여부 — 콜백 감사의 advanceRequestBase가
                  // 실제 배정일과 다르면 일 4건 한도에 밀린 것이다
                  const base = d.auditLogs
                    .map((a) => (a.detail as { advanceRequestBase?: string } | null)?.advanceRequestBase)
                    .filter(Boolean)
                    .at(-1);
                  return (
                    <div className="muted sm">
                      요청일 = PI 접수일 +{d.factory?.advanceDays ?? "?"}일
                      이내(공장 조건), 일 4건 한도로 자동 분산
                      {base && base !== o.advanceRequestDate && (
                        <span className="badge badge-warn">
                          {" "}한도 초과로 {base} → {o.advanceRequestDate} 순연
                        </span>
                      )}
                    </div>
                  );
                })()}
            </div>
          )}
          {d.auditLogs.some(
            (a) =>
              a.action === "order.judged" &&
              (a.detail as { manualNonTarget?: boolean } | null)
                ?.manualNonTarget,
          ) && (
            <div>
              <span>발주 유형</span>
              <b className="badge badge-warn">
                비대상 수동 발주 (가산분 근거)
              </b>
            </div>
          )}
          {o.failedStep && (
            <div><span>실패 단계</span><b className="err">{stepLabel(o.failedStep)}</b></div>
          )}
          {o.lastError && (
            <div><span>마지막 오류</span><b className="err sm wrap-any">{sanitizeError(o.lastError)}</b></div>
          )}
        </div>
        <OrderActions
          orderId={o.id}
          status={o.status}
          failedStep={o.failedStep}
          rejected={rejected}
          awaitingDoc={awaitingDoc}
          attemptStatus={awaitingAttempt?.status ?? null}
          canAct={canAct}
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
                  <td className="num">
                    {l.adjustmentQty}
                    {d.promotions.map((p) =>
                      p.orderLineId === l.id ? (
                        <div key={p.id} className="muted sm">
                          프로모션 근거 +{fmt(p.qty)} ({promoStatusLabel(p.status)})
                          <div className="wrap-any">{p.message}</div>
                          {p.responseNote && (
                            <div>응답: {p.responseNote}</div>
                          )}
                        </div>
                      ) : null,
                    )}
                  </td>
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

      {(d.erp.register || d.erp.verify) && (
        <div className="card">
          <h2>ERP 연동 (이카운트 Mock)</h2>
          {(["register", "verify"] as const).map((k) => {
            const c = d.erp[k];
            if (!c) return null;
            return (
              <div key={k} className="pending-item">
                <p className="sm">
                  <b>{k === "register" ? "전표 등록" : "전표 재조회"}</b> —{" "}
                  {kst(c.calledAt)} · HTTP {c.statusCode ?? "—"} ·{" "}
                  {c.durationMs != null ? `${c.durationMs}ms` : "—"}
                  {"idempotencyKey" in c && c.idempotencyKey && (
                    <span className="muted wrap-any">
                      {" "}· 멱등키 <code className="code-sm">{c.idempotencyKey}</code>
                    </span>
                  )}
                </p>
                <details className="sm">
                  <summary>요청 본문</summary>
                  <pre className="wrap-any">{JSON.stringify(c.request, null, 2)}</pre>
                </details>
                <details className="sm">
                  <summary>응답 본문</summary>
                  <pre className="wrap-any">{JSON.stringify(c.response, null, 2)}</pre>
                </details>
              </div>
            );
          })}
          {erpFields && (
            <>
              <h3>재조회 필드 대조표</h3>
              <div className="table-scroll">
                <table className="grid">
                  <thead>
                    <tr><th>필드</th><th>등록 요청</th><th>재조회 저장본</th><th>판정</th></tr>
                  </thead>
                  <tbody>
                    {erpFields.map((f) => (
                      <tr key={f.field}>
                        <td className="mono sm">{f.field}</td>
                        <td className="sm wrap-any">{f.request}</td>
                        <td className="sm wrap-any">{f.stored}</td>
                        <td>
                          <span className={`badge ${f.result === "일치" || f.result === "ERP 발급" ? "badge-on" : f.result === "누락" ? "badge-warn" : "badge-err"}`}>
                            {f.result}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      <div className="card">
        <h2>결재 이력 ({d.approvals.length}건)</h2>
        {d.approvals.map((a) => (
          <div key={a.id} className="pending-item">
            <div className="pending-head">
              <b>{docTypeLabel(a.docType)}</b>
              <span className="badge">{attemptStatusLabel(a.status)}</span>
              <code className="code-sm">시도 #{a.attemptNo}</code>
              {a.approvalId && <code className="code-sm">{a.approvalId}</code>}
              {a.popupUrl &&
                (isLegacyLink(a.popupUrl) ? (
                  <span className="muted sm">결재 문서 (구버전 링크)</span>
                ) : (
                  <a className="sm" href={a.popupUrl} target="_blank" rel="noreferrer">
                    결재 문서 열기(Mock)
                  </a>
                ))}
            </div>
            {a.events.length > 0 && (
              <ul className="sm">
                {a.events.map((e) => {
                  const reason = (
                    e.payload as { reject_reason?: string } | null
                  )?.reject_reason;
                  return (
                    <li key={e.id}>
                      {kst(e.receivedAt)} — {callbackEventLabel(e.event)} 콜백
                      {e.processedAt ? " 처리됨" : " 처리 전"}
                      {reason && (
                        <span className="err sm"> · 사유: {reason}</span>
                      )}
                    </li>
                  );
                })}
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
                {m.result === "success" ? "발송 성공" : m.result === "failed" ? "발송 실패" : "발송 중"}
              </span>{" "}
              → {m.toAddress} · {kst(m.sentAt ?? m.createdAt)}
              {m.error && <span className="err sm"> {sanitizeError(m.error)}</span>}
            </p>
            {m.downloadLink && (
              <p className="sm wrap-any">
                발주서 링크:{" "}
                {isLegacyLink(m.downloadLink) ? (
                  // 구버전 시뮬레이터가 기록한 내부 링크 — 클릭해도 열리지
                  // 않으므로 텍스트로만 보존한다
                  <span className="muted">
                    {m.downloadLink} (구버전 기록 — 열리지 않는 링크)
                  </span>
                ) : (
                  <a href={m.downloadLink} target="_blank" rel="noreferrer">
                    {m.downloadLink}
                  </a>
                )}
                {m.linkExpiresAt && (
                  <span className="muted">
                    {" "}(만료 {kst(m.linkExpiresAt)})
                  </span>
                )}
              </p>
            )}
          </div>
        ))}
        {d.files.length > 0 && (
          <ul className="sm">
            {d.files.map((f) => {
              const meta = fileMetas.find((x) => x.fileId === f.id);
              // 비마스킹 원본 기준 — 비원가 역할은 s3Key가 마스킹돼도
              // 유실 여부는 표시한다
              const hasKey = detail.files.find((x) => x.id === f.id)?.s3Key;
              return (
                <li key={f.id}>
                  {fileKindLabel(f.kind)}: {f.fileName}
                  {meta && ` (${meta.sizeKb}KB, sha256:${meta.sha256_12})`} —{" "}
                  {hasKey && !meta ? (
                    <span className="badge badge-err">파일 유실 — 재실행으로 재생성</span>
                  ) : costOk && f.s3Key ? (
                    <a href={`/api/demo/file?key=${encodeURIComponent(f.s3Key)}`}>
                      다운로드
                    </a>
                  ) : (
                    <span className="muted">원가 열람 역할 필요</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="card">
        <h2>외부 호출 ({d.externalCalls.length}건)</h2>
        <div className="table-scroll">
          <table className="grid">
            <thead>
              <tr><th>시각 (KST)</th><th>시스템</th><th>작업</th><th>결과</th><th>HTTP</th><th>소요</th><th>시도</th></tr>
            </thead>
            <tbody>
              {d.externalCalls.map((c) => (
                <tr key={c.id}>
                  <td className="sm">{kst(c.createdAt)}</td>
                  <td>{providerLabel(c.provider)}</td>
                  <td className="sm">
                    {operationLabel(c.operation)}{" "}
                    <code className="code-sm">{c.operation}</code>
                  </td>
                  <td>
                    <span className={`badge ${c.result === "success" ? "badge-on" : "badge-err"}`}>
                      {callResultLabel(c.result ?? "") || "—"}
                    </span>
                  </td>
                  <td className="num sm">{c.statusCode ?? "—"}</td>
                  <td className="num sm">{c.durationMs != null ? `${c.durationMs}ms` : "—"}</td>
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
              <span className="muted sm">{kst(a.createdAt)}</span>{" "}
              <b>{auditLabel(a.action)}</b> <code className="code-sm">{a.action}</code>
              {a.detail != null && (
                <details className="sm">
                  <summary>상세</summary>
                  <pre className="wrap-any">{JSON.stringify(sanitizeDetail(a.detail))}</pre>
                </details>
              )}
            </li>
          ))}
        </ul>
      </div>
    </main>
  );
}
