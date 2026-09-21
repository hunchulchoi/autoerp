/**
 * 발주번호 채번.
 *
 * 공고 요구: 현행 발주번호 규칙 유지 + 동일 공장·동일 일자 중복 방지.
 * 현행 규칙에 순번이 없으면 순번을 추가한다 — 고객 확정 전 기본 가정:
 *   PO-{공장코드}-{yyyyMMdd}-{2자리 이상 순번}
 * 순번은 order_number_sequences 테이블의 (factory_id, order_date) 행을
 * 트랜잭션 안에서 잠가 원자적으로 발급한다 (담당자 확인 시점에만 채번).
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db";

const ORDER_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function formatOrderDate(orderDate: string): string {
  const m = ORDER_DATE_RE.exec(orderDate);
  if (!m) {
    throw new Error(`orderDate must be yyyy-MM-dd, got: ${orderDate}`);
  }
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new Error(`orderDate is not a real calendar date: ${orderDate}`);
  }
  return orderDate.replaceAll("-", "");
}

export function formatOrderNumber(
  factoryCode: string,
  orderDate: string,
  seq: number,
): string {
  if (!/^[A-Za-z0-9]+$/.test(factoryCode)) {
    throw new Error(`factoryCode must be alphanumeric, got: ${factoryCode}`);
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error(`seq must be a positive integer, got: ${seq}`);
  }
  return `PO-${factoryCode}-${formatOrderDate(orderDate)}-${String(seq).padStart(2, "0")}`;
}

/**
 * 공장·일자 단위 순번을 원자적으로 발급한다.
 * INSERT ... ON CONFLICT ... DO UPDATE로 행 경쟁·동시 요청을 DB에서 직렬화.
 * 반드시 확인(CONFIRMED 전이) 트랜잭션 안에서만 호출한다.
 */
export async function nextOrderSeq(
  db: Pick<Db, "execute">,
  factoryId: string,
  orderDate: string,
): Promise<number> {
  formatOrderDate(orderDate); // 날짜 유효성은 발급 전에 확정
  const rows = await db.execute(sql`
    INSERT INTO order_number_sequences (factory_id, order_date, last_seq)
    VALUES (${factoryId}, ${orderDate}::date, 1)
    ON CONFLICT (factory_id, order_date)
    DO UPDATE SET last_seq = order_number_sequences.last_seq + 1
    RETURNING last_seq
  `);
  const seq = (rows as unknown as { last_seq: number }[])[0]?.last_seq;
  if (typeof seq !== "number") {
    throw new Error("order_number_sequences returned no last_seq");
  }
  return seq;
}
