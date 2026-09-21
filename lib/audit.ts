import { asc, eq } from "drizzle-orm";
import { schema, type Db } from "../db";
import type { UserRole } from "../db/schema";
import { AUDIT_ACTIONS, type AuditAction } from "./audit-actions";
import { maskCostFields } from "./permissions";

export { AUDIT_ACTIONS, type AuditAction };

export interface AuditEntry {
  /** 건별 감사 로그 — 업무 이벤트는 발주 식별자 필수 */
  orderId: string;
  /** 시스템/스케줄러 동작은 null 허용 */
  actorId?: string | null;
  action: AuditAction;
  detail?: Record<string, unknown> | null;
}

/**
 * 건별 감사 로그 기록. 호출부 트랜잭션(tx)을 그대로 받아 업무 변경과 원자성을 유지한다.
 * 주의: 실패·보안 이벤트(callback.rejected 등)를 실패한 트랜잭션 안에서 기록하면
 * 롤백과 함께 소멸한다 — 그 경우 별도 커넥션(db)으로 기록할 것.
 */
export async function recordAudit(
  db: Pick<Db, "insert">,
  entry: AuditEntry,
): Promise<void> {
  await db.insert(schema.auditLogs).values({
    orderId: entry.orderId,
    actorId: entry.actorId ?? null,
    action: entry.action,
    detail: entry.detail ?? null,
  });
}

/**
 * 발주 건과 연결할 수 없는 이벤트용 (위변조 콜백 거부 등).
 * 업무 이벤트에는 사용하지 말고 recordAudit를 쓸 것.
 */
export async function recordOrphanAudit(
  db: Pick<Db, "insert">,
  entry: Omit<AuditEntry, "orderId">,
): Promise<void> {
  await db.insert(schema.auditLogs).values({
    orderId: null,
    actorId: entry.actorId ?? null,
    action: entry.action,
    detail: entry.detail ?? null,
  });
}

/**
 * 발주 건 감사 로그 타임라인 조회.
 * detail 안에 들어간 원가 필드도 역할에 맞춰 마스킹해 반환한다.
 */
export async function listOrderAudit(
  db: Pick<Db, "select">,
  orderId: string,
  role: UserRole,
) {
  const rows = await db
    .select()
    .from(schema.auditLogs)
    .where(eq(schema.auditLogs.orderId, orderId))
    .orderBy(asc(schema.auditLogs.createdAt));
  return rows.map((r) => maskCostFields(r, role));
}
