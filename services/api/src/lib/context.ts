import type { PlatformRole } from '@arunga/permissions';
import type { Store } from '../store/types.ts';
import type { Config } from '../config.ts';
import type { Logger } from './logger.ts';

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  platformRole: PlatformRole | null;
}

export interface RequestCtx {
  requestId: string;
  ip: string;
  user: AuthUser | null;
  sessionId: string | null;
  csrfToken: string | null;
  /** 'cookie' sessions need CSRF protection; 'bearer' (mobile/desktop) do not. */
  authVia: 'cookie' | 'bearer' | null;
}

export interface Services {
  store: Store;
  config: Config;
  log: Logger;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      ctx: RequestCtx;
    }
  }
}
