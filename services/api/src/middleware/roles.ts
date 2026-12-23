import { PLATFORM_ROLES } from '@arunga/permissions';
import type { PlatformRole } from '@arunga/permissions';

export function isPlatformRole(v: unknown): v is PlatformRole {
  return typeof v === 'string' && (PLATFORM_ROLES as readonly string[]).includes(v);
}
