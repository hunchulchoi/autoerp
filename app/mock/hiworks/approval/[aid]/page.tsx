import Link from "next/link";
import { notFound } from "next/navigation";
import { desc, eq } from "drizzle-orm";
import { createDb, schema } from "@/db";
import { fileMeta } from "@/lib/demo-files";
import { demoStorage } from "@/app/api/demo/_shared";
import {
  attemptStatusLabel,
  callbackEventLabel,
  docTypeLabel,
  statusLabel,
} from "@/app/labels";
import { kst } from "@/app/time";
import { MockDocActions } from "./mock-actions";

export const dynamic = "force-dynamic";

const fmt = (n: number | null | undefined) =>
  n == null ? "—" : n.toLocaleString("ko-KR");

/**
 * 하이웍스 결재 Mock — 기안 팝업 URL의 실제 수신지.
 * 문서·첨부·결재선과 현재 상태를 보여주고, 상신/승인/반려 조작은
 * 데모 액션 API로 연결한다 (실제 콜백 검증 경로를 탐).
 */
export default async function MockApprovalPage({
  params,
}: {
  params: Promise<{ aid: string }>;
}) {
  const { aid } = await params;
  const db = createDb();
  const [att] = await db
    .select()
    .from(schema.approvalAttempts)
    .where(eq(schema.approvalAttempts.approvalId, aid))
    .orderBy(desc(schema.approvalAttempts.attemptNo))
    .limit(1);
  if (!att) {
    notFound(); // 없는 문서는 404 — 한국어 안내는 app/not-found.tsx가 담당
  }
  // 데모 공장 건만 — 비데모 발주의 결재 문서는 Mock 페이지에 노출하지 않는다
  const [orderRow] = await db
    .select({ order: schema.purchaseOrders, factory: schema.factories })
    .from(schema.purchaseOrders)
    .innerJoin(
      schema.factories,
      eq(schema.purchaseOrders.factoryId, schema.factories.id),
    )
    .where(eq(schema.purchaseOrders.id, att.orderId));
  const isDemo =
    orderRow?.factory.code === "DEMOF" || orderRow?.factory.code === "DEMOC";
  if (!orderRow || !isDemo) {
    notFound();
  }
  const order = orderRow.order;
  const lines = await db
    .select({ line: schema.orderLines, sku: schema.items.sku })
    .from(schema.orderLines)
    .innerJoin(schema.items, eq(schema.orderLines.itemId, schema.items.id))
    .where(eq(schema.orderLines.orderId, att.orderId));
  const [drafter] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.role, "order_manager"))
    .limit(1);
  const files = await db
    .select()
    .from(schema.orderFiles)
    .where(eq(schema.orderFiles.orderId, att.orderId));
  const metas = (
    await Promise.all(files.map((f) => fileMeta(demoStorage(), f)))
  ).filter((x) => x != null);
  const events = await db
    .select()
    .from(schema.approvalCallbackEvents)
    .where(eq(schema.approvalCallbackEvents.approvalAttemptId, att.id));

  return (
    <main>
      <div className="card mock-doc">
        <p className="badge badge-demo">Hiworks Mock · 데모 문서</p>
        <h1>{docTypeLabel(att.docType)} 결재 문서</h1>
        <div className="kv">
          <div><span>문서 번호</span><b className="mono">{att.approvalId}</b></div>
          <div><span>시도</span><b>#{att.attemptNo}</b></div>
          <div><span>문서 상태</span><b>{attemptStatusLabel(att.status)}</b></div>
          <div><span>기안자</span><b>{drafter?.name ?? "구매 담당자"} (구매 담당)</b></div>
          <div><span>기안 시각</span><b>{kst(att.createdAt)}</b></div>
          <div><span>결재선</span><b>구매 담당 → 운영자 승인</b></div>
          <div>
            <span>발주 건</span>
            <b className="mono">
              <Link href={`/orders/${att.orderId}`}>
                {order?.orderNo ?? "(미채번)"}
              </Link>{" "}
              <span className="badge">{statusLabel(order?.status ?? "")}</span>
            </b>
          </div>
        </div>

        <h3>품의 내용</h3>
        <table className="grid">
          <thead>
            <tr><th>품목</th><th>수량</th><th>납기</th></tr>
          </thead>
          <tbody>
            {lines.map(({ line: l, sku }) => (
              <tr key={l.id}>
                <td className="mono sm">{sku}</td>
                <td className="num">{fmt(l.finalQty)}</td>
                <td>{order?.deliveryDate ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <h3>첨부 문서</h3>
        {metas.length === 0 ? (
          <p className="muted sm">첨부가 없습니다.</p>
        ) : (
          <ul className="sm">
            {metas.map((m) => (
              <li key={m.fileId}>
                {m.fileName} — {m.sizeKb}KB · sha256:{m.sha256_12}
              </li>
            ))}
          </ul>
        )}

        <h3>결재 이벤트</h3>
        {events.length === 0 ? (
          <p className="muted sm">아직 수신된 콜백이 없습니다 — 기안 생성 상태입니다.</p>
        ) : (
          <ul className="sm">
            {events
              .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())
              .map((e) => {
                const reason = (
                  e.payload as { reject_reason?: string } | null
                )?.reject_reason;
                return (
                  <li key={e.id}>
                    {kst(e.receivedAt)} — {callbackEventLabel(e.event)}
                    {e.processedAt ? " 처리됨" : " 처리 전"}
                    {reason && (
                      <span className="err sm"> · 반려 사유: {reason}</span>
                    )}
                  </li>
                );
              })}
          </ul>
        )}

        <MockDocActions
          orderId={att.orderId}
          docType={att.docType}
          attemptStatus={att.status}
        />
        <p className="muted sm">
          승인·반려를 누르면 서명된 콜백이 autoerp로 전송되어 실제 검증 경로를
          통과합니다. 조작하려면 데모 홈에서 운영자·구매 담당 역할로 로그인된
          상태여야 합니다.
        </p>
      </div>
    </main>
  );
}
