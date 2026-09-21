import { schema, type Db } from "../db";
import { AUDIT_ACTIONS, type AuditAction } from "./audit-actions";

export { AUDIT_ACTIONS, type AuditAction };

export interface AuditEntry {
  orderId?: string | null;
  /** 시스템/스케줄러 동작은 null (actor 불명은 허용, 로그 자체는 반드시 남김) */
  actorId?: string | null;
  action: AuditAction;
  detail?: Record<string, unknown> | null;
}

/** 건별 감사 로그 기록. 호출부 트랜잭션(tx)을 그대로 받아 원자성을 유지한다 */
export async function recordAudit(
  db: Pick<Db, "insert">,
  entry: AuditEntry,
): Promise<void> {
  await db.insert(schema.auditLogs).values({
    orderId: entry.orderId ?? null,
    actorId: entry.actorId ?? null,
    action: entry.action,
    detail: entry.detail ?? null,
  });
}
