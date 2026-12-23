import type { Request } from 'express';
import { run } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { newId, nowIso } from '../lib/crypto.ts';
import { redact } from '../lib/logger.ts';

export interface AuditInput {
  action: string;
  outcome?: 'success' | 'denied' | 'failure';
  orgId?: string | null;
  projectId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  actorUserId?: string | null;
}

/** Append-only audit trail. Metadata is redacted before storage. */
export function audit(db: Db, req: Request, e: AuditInput): void {
  run(
    db,
    `INSERT INTO audit_events (id, occurred_at, actor_user_id, org_id, project_id, action, target_type, target_id, outcome, request_id, ip, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId(),
    nowIso(),
    e.actorUserId !== undefined ? e.actorUserId : (req.ctx?.user?.id ?? null),
    e.orgId ?? null,
    e.projectId ?? null,
    e.action,
    e.targetType ?? null,
    e.targetId ?? null,
    e.outcome ?? 'success',
    req.ctx?.requestId ?? null,
    req.ctx?.ip ?? null,
    JSON.stringify(redact(e.metadata ?? {})),
  );
}

export function auditRowToJson(r: Record<string, unknown>) {
  return {
    id: r.id,
    occurredAt: r.occurred_at,
    actorUserId: r.actor_user_id,
    actorEmail: r.actor_email ?? undefined,
    orgId: r.org_id,
    projectId: r.project_id,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    outcome: r.outcome,
    requestId: r.request_id,
    metadata: JSON.parse(String(r.metadata_json ?? '{}')),
  };
}
