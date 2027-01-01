// Thin API client. Cookies carry the session; the CSRF token is held in memory
// only (never localStorage) and sent on every state-changing request.

export interface ApiErrorBody {
  code: string;
  message: string;
  requestId?: string;
  details?: unknown;
}

export class ApiError extends Error {
  status: number;
  code: string;
  requestId?: string;
  details?: unknown;
  constructor(status: number, body: ApiErrorBody) {
    super(body.message);
    this.status = status;
    this.code = body.code;
    this.requestId = body.requestId;
    this.details = body.details;
  }
}

let csrfToken: string | null = null;
export const setCsrf = (t: string | null) => { csrfToken = t; };

let onSessionLost: () => void = () => {};
/** Called when a request shows that the session has ended (expired, revoked or suspended). */
export const setSessionLostHandler = (fn: () => void) => { onSessionLost = fn; };
// Here a 401 means a wrong password, not a lost session.
const PASSWORD_CHECKS = ['/auth/login', '/auth/password'];

export async function api<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const h: Record<string, string> = { Accept: 'application/json', ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrfToken) h['X-CSRF-Token'] = csrfToken;
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, { method, headers: h, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, { code: 'NETWORK', message: 'Cannot reach the API. Is services/api running?' });
  }
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => null);
  if (res.status === 401 && !PASSWORD_CHECKS.includes(path)) onSessionLost();
  if (!res.ok) throw new ApiError(res.status, json?.error ?? { code: 'UNKNOWN', message: `HTTP ${res.status}` });
  return json as T;
}

/** Ends the session. Fails if it may still be active: nobody must believe they are signed out when they are not. */
export async function signOut(): Promise<void> {
  try {
    await api('POST', '/auth/logout');
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) throw e; // 401: it had already ended
  }
}

/** Keys of creations that have not succeeded yet, by what they create. */
const unfinished = new Map<string, string>();

/**
 * Creates something, at most once: after a failure it may exist all the same (the
 * answer was lost), so sending the same input again reuses the Idempotency-Key.
 */
export async function create<T>(path: string, body: unknown): Promise<T> {
  const what = `${path} ${JSON.stringify(body)}`;
  const key = unfinished.get(what) ?? crypto.randomUUID();
  unfinished.set(what, key);
  const created = await api<T>('POST', path, body, { 'Idempotency-Key': key });
  unfinished.delete(what);
  return created;
}

// ---- Types mirrored from the API (Phase 1) ---------------------------------
export interface Settings {
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  soundEnabled: boolean;
  hapticsEnabled: boolean;
  quietHours: null | { start: string; end: string; timezone: string };
  editorFontSize: number;
}
export interface User { id: string; email: string; displayName: string; platformRole: string | null; settings: Settings; createdAt: string }
export interface Org { id: string; name: string; slug: string; status: string; version: number; myRole?: string; createdAt: string }
export interface Project { id: string; orgId: string; name: string; slug: string; description: string; status: string; version: number; myRole?: string | null; updatedAt: string; createdAt: string }
export interface Member { userId: string; email: string; displayName: string; role: string }
export interface Invitation { id: string; email: string; orgRole: string; projectId: string | null; projectRole: string | null; status: string; expiresAt: string; createdAt: string; orgName?: string }
export interface AuditEvent { id: string; occurredAt: string; actorEmail?: string; action: string; outcome: string; targetType: string | null; targetId: string | null; requestId: string | null; metadata: Record<string, unknown> }
export interface Notification { id: string; kind: string; title: string; body: string; createdAt: string; readAt: string | null }
