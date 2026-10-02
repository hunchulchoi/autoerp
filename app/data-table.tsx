"use client";

import { useMemo } from "react";
import {
  createSortedRowModel,
  rowSortingFeature,
  sortFns,
  tableFeatures,
  useTable,
  type ColumnDef,
  type RowData,
} from "@tanstack/react-table";
import type { ReactNode } from "react";

export type DataColumn<T> = {
  id: string;
  header: string;
  accessor: (row: T) => unknown;
  cell: (row: T) => ReactNode;
  className?: string;
  sortable?: boolean;
};

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
});

export function DataTable<T extends RowData>({
  ariaLabel,
  data,
  columns,
  className = "grid",
  rowClassName,
}: {
  ariaLabel: string;
  data: T[];
  columns: DataColumn<T>[];
  className?: string;
  rowClassName?: (row: T) => string | undefined;
}) {
  const tableColumns = useMemo<ColumnDef<typeof features, T>[]>(
    () => columns.map((column) => ({
      id: column.id,
      header: column.header,
      accessorFn: column.accessor,
      enableSorting: column.sortable !== false,
      meta: { className: column.className },
      cell: (context) => column.cell(context.row.original),
    })),
    [columns],
  );
  const table = useTable({
    features,
    columns: tableColumns,
    data,
    getRowId: (row, index) => {
      const keyed = row as T & { id?: string; sku?: string; code?: string; itemId?: string };
      return keyed.id ?? keyed.sku ?? keyed.code ?? keyed.itemId ?? String(index);
    },
  });

  return (
    <div className="table-scroll">
      <table className={className} data-row-count={table.getRowModel().rows.length}>
        <caption className="sr-only">{ariaLabel}</caption>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const sorted = header.column.getIsSorted();
                const title = String(header.column.columnDef.header ?? "");
                const direction = sorted === "asc" ? "내림차순" : "오름차순";
                return (
                  <th key={header.id}  aria-sort={sorted ? sorted === "asc" ? "ascending" : "descending" : "none"}>
                    <button type="button" className="table-sort" onClick={header.column.getToggleSortingHandler()} disabled={!header.column.getCanSort()} aria-label={`${title} ${direction} 정렬`}>
                      {table.FlexRender({ header })}
                      <span aria-hidden="true">{sorted === "asc" ? " ↑" : sorted === "desc" ? " ↓" : " ↕"}</span>
                    </button>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.length ? table.getRowModel().rows.map((row) => (

            <tr key={row.id} className={rowClassName?.(row.original)}>
              {columns.map((column) => (
                <td key={column.id} className={column.className}>
                  {column.cell(row.original)}
                </td>
              ))}
            </tr>
          )) : (
            <tr><td colSpan={table.getAllLeafColumns().length} className="muted">표시할 데이터가 없습니다.</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
