"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/** Mock 결재 문서의 조작 버튼 — 실제 /api/demo/action으로 연결된다 */
export function MockDocActions({
  orderId,
  docType,
  attemptStatus,
}: {
  orderId: string;
  docType: string;
  attemptStatus: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const act = async (action: string) => {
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
      setMsg(r.ok ? "처리됐습니다 — 데모 홈/발주 상세에서 결과를 확인하세요." : `실패: ${r.error}`);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pending-actions">
      {attemptStatus === "drafted" && (
        <button className="primary" disabled={busy} onClick={() => act("submit")}>
          상신
        </button>
      )}
      {attemptStatus === "in_progress" && (
        <>
          <button className="primary" disabled={busy} onClick={() => act("approve")}>
            승인
          </button>
          <button className="danger" disabled={busy} onClick={() => act("reject")}>
            반려
          </button>
        </>
      )}
      {attemptStatus === "approved" && (
        <span className="badge">이미 승인된 문서입니다</span>
      )}
      {attemptStatus === "rejected" && (
        <span className="badge badge-err">
          반려된 문서입니다 — 재기안 후 다시 결재하세요
        </span>
      )}
      {msg && <span className="sm warn"> {msg}</span>}
    </div>
  );
}
