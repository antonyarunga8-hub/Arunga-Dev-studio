export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'RATE_LIMITED'
  | 'CSRF_FAILED'
  | 'ORIGIN_REJECTED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNAVAILABLE'
  | 'INTERNAL';

export class AppError extends Error {
  status: number;
  code: ErrorCode;
  details?: unknown;
  constructor(status: number, code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (perm?: string) =>
  new AppError(403, 'FORBIDDEN', perm ? `Missing permission: ${perm}` : 'Forbidden', perm ? { permission: perm } : undefined);
export const conflict = (msg: string, details?: unknown) => new AppError(409, 'CONFLICT', msg, details);
/** Turns a refused membership change into a 409; does nothing when it succeeded. */
export function assertMembershipChanged(result: 'ok' | 'stale' | 'last_owner', what: 'An organization' | 'A project'): void {
  if (result === 'last_owner') throw conflict(`${what} must keep at least one owner`);
  if (result === 'stale') throw new AppError(409, 'VERSION_CONFLICT', 'This membership was changed by someone else; reload and retry');
}
export const invalid = (msg: string, details?: unknown) => new AppError(422, 'VALIDATION_FAILED', msg, details);
