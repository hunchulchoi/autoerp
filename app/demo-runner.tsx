"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface DemoStep {
  label: string;
  detail: string;
}

interface DemoResult {
  orderNo: string;
  status: string;
  slipNo: string | null;
  advanceAmount: number | null;
  steps: DemoStep[];
  fileKeys: { kind: string; s3Key: string; fileName: string }[];
  auditActions: string[];
}

const KIND_LABEL: Record<string, string> = {
  order_pdf: "발주서 PDF",
  pi: "PI 첨부",
};

/** 데모 실행 버튼 + 진행 결과 — POST /api/demo/run을 호출한다 */
export function DemoRunner() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DemoResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch("/api/demo/run", { method: "POST" });
      const body = res.ok ? await res.json() : null;
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error ?? `요청 실패 (HTTP ${res.status})`);
      }
      setResult(body.result);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <button className="run-btn" onClick={run} disabled={busy}>
        {busy ? "파이프라인 실행 중…" : "전체 데모 실행 (약 10초)"}
      </button>
      <p className="run-meta">
        버튼을 누르면 가상의 발주 1건이 생성되어 판정 → ERP 전표 → 결재 →
        공장 메일 → PI → 선금까지 전 과정을 자동으로 통과합니다. 외부
        시스템(이카운트·하이웍스)은 Mock이며, DB 기록은 실제 경로를 탑니다.
      </p>

      {error && <p className="run-error">실행 실패: {error}</p>}

      {result && (
        <>
          <ol className="steps">
            {result.steps.map((s, i) => (
              <li key={i}>
                <span className="no">{String(i + 1).padStart(2, "0")}</span>
                <span className="lb">{s.label}</span>
                <span className="dt">{s.detail}</span>
              </li>
            ))}
          </ol>
          <div className="result-box">
            <b>{result.orderNo}</b> — 최종 상태 <b>{result.status}</b>
            <div className="kv">
              이카운트 전표 {result.slipNo} · 선금 요청액{" "}
              {result.advanceAmount?.toLocaleString("ko-KR")}원 · 감사 로그{" "}
              {result.auditActions.length}종
            </div>
            <div className="file-links">
              {result.fileKeys.map((f) => (
                <a
                  key={f.s3Key}
                  href={`/api/demo/file?key=${encodeURIComponent(f.s3Key)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {KIND_LABEL[f.kind] ?? f.kind} — {f.fileName}
                </a>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
