import type { Request } from 'express';
import type { AuditRow, Store } from '../store/types.ts';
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

/**
 * An entry for the append-only audit trail, to be saved with the change it
 * describes (see Effects). Metadata is redacted.
 */
export function auditRow(req: Request, e: AuditInput): AuditRow {
  return {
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
  };
}

/** Most refusals saved per user and minute: entries are kept for a year, and repeating a refused request costs nothing. */
export const MAX_REFUSALS_PER_MINUTE = 30;
interface Refusals { count: number; omitted: number; resetAt: number }
const refusalsByStore = new WeakMap<Store, Map<string, Refusals>>();

/**
 * Counts a refusal. Returns null if it is over the limit, and otherwise what its entry
 * must say about entries left out. The counts are kept per server process.
 */
function countRefusal(store: Store, userId: string): Record<string, unknown> | null {
  const byUser = refusalsByStore.get(store) ?? new Map<string, Refusals>();
  refusalsByStore.set(store, byUser);
  const now = Date.now();
  let r = byUser.get(userId);
  let omittedBefore = 0;
  if (!r || now >= r.resetAt) {
    omittedBefore = r?.omitted ?? 0;
    for (const [id, old] of byUser) if (now >= old.resetAt + (old.omitted ? 86_400_000 : 0)) byUser.delete(id);
    byUser.set(userId, r = { count: 0, omitted: 0, resetAt: now + 60_000 });
  }
  if (r.count >= MAX_REFUSALS_PER_MINUTE) {
    r.omitted++;
    return null;
  }
  r.count++;
  return {
    ...(omittedBefore ? { omittedBefore } : {}),
    // Whether more follow is not known yet, and an entry cannot be changed later.
    ...(r.count === MAX_REFUSALS_PER_MINUTE ? { refusalLimitReached: true } : {}),
  };
}

/**
 * Records something that changed no data: a refusal, a failed attempt or an
 * administrator's read. Refusals of one user are limited (see countRefusal).
 */
export async function audit(store: Store, req: Request, e: AuditInput): Promise<void> {
  const userId = req.ctx?.user?.id;
  if (e.outcome !== 'denied' || !userId) return store.insertAudit(auditRow(req, e));
  const note = countRefusal(store, userId);
  if (note) await store.insertAudit(auditRow(req, { ...e, metadata: { ...e.metadata, ...note } }));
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
