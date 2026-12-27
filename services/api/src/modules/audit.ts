import type { Request } from 'express';
import type { Store } from '../store/types.ts';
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
export async function audit(store: Store, req: Request, e: AuditInput): Promise<void> {
  await store.insertAudit({
    id: newId(),
    occurred_at: nowIso(),
    actor_user_id: e.actorUserId !== undefined ? e.actorUserId : (req.ctx?.user?.id ?? null),
    org_id: e.orgId ?? null,
    project_id: e.projectId ?? null,
    action: e.action,
    target_type: e.targetType ?? null,
    target_id: e.targetId ?? null,
    outcome: e.outcome ?? 'success',
    request_id: req.ctx?.requestId ?? null,
    ip: req.ctx?.ip ?? null,
    metadata_json: JSON.stringify(redact(e.metadata ?? {})),
  });
}

export function auditRowToJson(row: object) {
  const r = row as Record<string, unknown>;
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
