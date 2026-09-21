/**
 * 발주번호 채번.
 *
 * 공고 요구: 현행 발주번호 규칙 유지 + 동일 공장·동일 일자 중복 방지.
 * 현행 규칙에 순번이 없으면 순번을 추가한다 — 고객 확정 전 기본 가정:
 *   PO-{공장코드}-{yyyyMMdd}-{2자리 이상 순번}
 * 순번은 order_number_sequences 테이블의 (factory_id, order_date) 행을
 * 트랜잭션 안에서 잠가 원자적으로 발급한다 (담당자 확인 시점에만 채번).
 */

const ORDER_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function formatOrderDate(orderDate: string): string {
  if (!ORDER_DATE_RE.test(orderDate)) {
    throw new Error(`orderDate must be yyyy-MM-dd, got: ${orderDate}`);
  }
  return orderDate.replaceAll("-", "");
}

export function formatOrderNumber(
  factoryCode: string,
  orderDate: string,
  seq: number,
): string {
  if (!factoryCode) throw new Error("factoryCode is required");
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error(`seq must be a positive integer, got: ${seq}`);
  }
  return `PO-${factoryCode}-${formatOrderDate(orderDate)}-${String(seq).padStart(2, "0")}`;
}
