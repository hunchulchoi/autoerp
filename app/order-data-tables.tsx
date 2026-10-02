"use client";

import { DataTable, type DataColumn } from "./data-table";
import { callResultLabel, operationLabel, promoStatusLabel, providerLabel } from "./labels";
import { kst } from "./time";

const fmt = (n: number | null | undefined) => n == null ? "—" : n.toLocaleString("ko-KR");

export function OrderLinesTable({ lines, promotions, costOk }: { lines: any[]; promotions: any[]; costOk: boolean }) {
  const columns: DataColumn<any>[] = [
    { id: "sku", header: "품목", accessor: r => `${r.sku} ${r.itemName}`, cell: r => <><b>{r.sku}</b> {r.itemName}</> },
    ...([["availableQty", "가용"], ["openOrderQty", "기발주"], ["monthlyAvgSales", "월평균"]] as const).map(([key, label]) => ({ id: key, header: label, accessor: (r: any) => r[key], className: "num", cell: (r: any) => fmt(key === "monthlyAvgSales" ? Math.round(r[key]) : r[key]) })),
    { id: "coefficient", header: "가산지수", accessor: r => r.coefficient, className: "num", cell: r => r.coefficient },
    { id: "baseQty", header: "기준량", accessor: r => r.baseQty, className: "num", cell: r => r.baseQty },
    { id: "adjustmentQty", header: "가산분", accessor: r => r.adjustmentQty, className: "num", cell: r => <>{r.adjustmentQty}{promotions.filter(p => p.orderLineId === r.id).map(p => <div key={p.id} className="muted sm">프로모션 근거 +{fmt(p.qty)} ({promoStatusLabel(p.status)})<div className="wrap-any">{p.message}</div>{p.responseNote && <div>응답: {p.responseNote}</div>}</div>)}</> },
    { id: "finalQty", header: "최종량", accessor: r => r.finalQty, className: "num", cell: r => <b>{r.finalQty}</b> },
    ...(costOk ? [{ id: "unitCost", header: "단가", accessor: (r: any) => r.unitCost, className: "num", cell: (r: any) => fmt(r.unitCost) }, { id: "lineAmount", header: "금액", accessor: (r: any) => r.lineAmount, className: "num", cell: (r: any) => fmt(r.lineAmount) }] : []),
  ];
  return <DataTable ariaLabel="발주 라인" data={lines} columns={columns} />;
}

export function ErpFieldsTable({ fields }: { fields: any[] }) {
  const columns: DataColumn<any>[] = [
    { id: "field", header: "필드", accessor: r => r.field, className: "mono sm", cell: r => r.field },
    { id: "request", header: "등록 요청", accessor: r => r.request, className: "sm wrap-any", cell: r => r.request },
    { id: "stored", header: "재조회 저장본", accessor: r => r.stored, className: "sm wrap-any", cell: r => r.stored },
    { id: "result", header: "판정", accessor: r => r.result, cell: r => <span className={`badge ${r.result === "일치" || r.result === "ERP 발급" ? "badge-on" : r.result === "누락" ? "badge-warn" : "badge-err"}`}>{r.result}</span> },
  ];
  return <DataTable ariaLabel="ERP 재조회 필드 대조표" data={fields} columns={columns} />;
}

export function OrderCallsTable({ calls }: { calls: any[] }) {
  const columns: DataColumn<any>[] = [
    { id: "createdAt", header: "시각 (KST)", accessor: r => new Date(r.createdAt).getTime(), className: "sm", cell: r => kst(r.createdAt) },
    { id: "provider", header: "시스템", accessor: r => r.provider, cell: r => providerLabel(r.provider) },
    { id: "operation", header: "작업", accessor: r => r.operation, className: "sm", cell: r => <>{operationLabel(r.operation)} <code className="code-sm">{r.operation}</code></> },
    { id: "result", header: "결과", accessor: r => r.result ?? "", cell: r => <span className={`badge ${r.result === "success" ? "badge-on" : "badge-err"}`}>{callResultLabel(r.result ?? "") || "—"}</span> },
    { id: "statusCode", header: "HTTP", accessor: r => r.statusCode, className: "num sm", cell: r => r.statusCode ?? "—" },
    { id: "durationMs", header: "소요", accessor: r => r.durationMs, className: "num sm", cell: r => r.durationMs != null ? `${r.durationMs}ms` : "—" },
    { id: "attempt", header: "시도", accessor: r => r.attempt, className: "num", cell: r => r.attempt },
  ];
  return <DataTable ariaLabel="외부 시스템 호출 이력" data={calls} columns={columns} />;
}

export function ApprovalLinesTable({ lines, deliveryDate }: { lines: any[]; deliveryDate: string | null }) {
  const columns: DataColumn<any>[] = [
    { id: "sku", header: "품목", accessor: r => r.sku, className: "mono sm", cell: r => r.sku },
    { id: "qty", header: "수량", accessor: r => r.line.finalQty, className: "num", cell: r => fmt(r.line.finalQty) },
    { id: "deliveryDate", header: "납기", accessor: () => deliveryDate ?? "—", cell: () => deliveryDate ?? "—" },
  ];
  return <DataTable ariaLabel="결재 발주 품목" data={lines} columns={columns} />;
}
