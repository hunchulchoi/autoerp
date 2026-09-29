"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { docTypeLabel } from "@/app/labels";

/** 발주 상세의 조치 버튼 — 상신/승인/반려/재기안/재실행 */
export function OrderActions({
  orderId,
  awaitingDoc,
  attemptStatus,
  rejected,
  failedStep,
  status,
  canAct,
}: {
  orderId: string;
  status: string;
  awaitingDoc: string | null;
  /** 대기 문서의 최신 시도 상태 — drafted면 상신부터, in_progress면 승인/반려 */
  attemptStatus: string | null;
  rejected: boolean;
  failedStep: string | null;
  /** 결재 조치 가능 역할 (운영자·구매 담당) */
  canAct: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const act = async (action: string, docType?: string) => {
    let reason: string | undefined;
    if (action === "reject") {
      reason = window.prompt("반려 사유", "") ?? undefined;
      if (reason === undefined) return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/demo/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId, action, docType, reason }),
      });
      const r = await res.json();
      if (!r.ok) setMsg(`실패: ${r.error}`);
      else if (r.result?.rejected)
        setMsg(`콜백이 거부됐습니다 — ${r.result.rejectionReason ?? ""}`);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  // 취소·종결 건은 failedStep이 남아 있어도 재실행 불가 (서버도 409로 거부)
  const resumable =
    status !== "CANCELED" &&
    status !== "CLOSED" &&
    (failedStep != null ||
      [
        "PENDING_CONFIRM",
        "ERP_REGISTERING",
        "ERP_VERIFICATION_FAILED",
        "MAIL_PENDING",
        "PI_WAITING",
        "ADVANCE_SCHEDULED",
      ].includes(status));

  return (
    <div className="order-actions">
      {awaitingDoc && (
        <p>
          대기 중: <b>{docTypeLabel(awaitingDoc)}</b> — 하이웍스 결재
          시뮬레이터
          {attemptStatus === "drafted" && " (기안됨 — 상신하면 결재함으로 전송)"}
        </p>
      )}
      {awaitingDoc && attemptStatus === "drafted" && (
        <button
          className="primary"
          disabled={busy || !canAct}
          onClick={() => act("submit", awaitingDoc)}
        >
          상신 (결재함으로 전송)
        </button>
      )}
      {awaitingDoc && attemptStatus === "in_progress" && (
        <>
          <button
            className="primary"
            disabled={busy || !canAct}
            onClick={() => act("approve", awaitingDoc)}
          >
            승인 (서명 콜백)
          </button>
          <button
            className="danger"
            disabled={busy || !canAct}
            onClick={() => act("reject", awaitingDoc)}
          >
            반려
          </button>
        </>
      )}
      {rejected && (
        <button disabled={busy || !canAct} onClick={() => act("redraft")}>
          재기안
        </button>
      )}
      {resumable && (
        <button disabled={busy || !canAct} onClick={() => act("resume")}>
          재실행 (현 상태에서 재개)
        </button>
      )}
      {!canAct && (
        <p className="muted sm">
          일반(열람 전용) 역할 — 조치하려면 운영자·구매 담당으로 로그인하세요.
        </p>
      )}
      {msg && <p className="warn">{msg}</p>}
    </div>
  );
}
