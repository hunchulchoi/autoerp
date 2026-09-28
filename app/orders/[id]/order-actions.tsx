"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { docTypeLabel } from "@/app/labels";

/** 발주 상세의 조치 버튼 — 승인/반려/재기안/재실행 */
export function OrderActions({
  orderId,
  awaitingDoc,
  rejected,
  failedStep,
  status,
}: {
  orderId: string;
  status: string;
  awaitingDoc: string | null;
  rejected: boolean;
  failedStep: string | null;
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

  const resumable =
    failedStep != null ||
    [
      "PENDING_CONFIRM",
      "ERP_REGISTERING",
      "ERP_VERIFICATION_FAILED",
      "MAIL_PENDING",
      "PI_WAITING",
      "ADVANCE_SCHEDULED",
    ].includes(status);

  return (
    <div className="order-actions">
      {awaitingDoc && (
        <>
          <p>
            대기 중: <b>{docTypeLabel(awaitingDoc)}</b> — 하이웍스 결재
            시뮬레이터
          </p>
          <button
            className="primary"
            disabled={busy}
            onClick={() => act("approve", awaitingDoc)}
          >
            승인 (서명 콜백)
          </button>
          <button
            className="danger"
            disabled={busy}
            onClick={() => act("reject", awaitingDoc)}
          >
            반려
          </button>
        </>
      )}
      {rejected && (
        <button disabled={busy} onClick={() => act("redraft")}>
          재기안
        </button>
      )}
      {resumable && (
        <button disabled={busy} onClick={() => act("resume")}>
          재실행 (현 상태에서 재개)
        </button>
      )}
      {msg && <p className="warn">{msg}</p>}
    </div>
  );
}
