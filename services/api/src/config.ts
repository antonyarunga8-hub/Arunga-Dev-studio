export interface Config {
  env: 'development' | 'test' | 'production';
  port: number;
  databasePath: string;
  allowedOrigins: string[];
  sessionTtlDays: number;
  /** Local bootstrap only: ignored in production (no email verification exists yet). */
  platformAdminEmails: string[];
  logLevel: 'info' | 'silent';
  rateLimits: { authPerMinute: number; generalPerMinute: number };
  enablePayments: boolean;
  /** When set, the API also serves the built web app (same origin, SPA fallback). */
  webDistPath: string | null;
}

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export class ConfigError extends Error {}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = (process.env.NODE_ENV as Config['env']) || 'development';
  const base: Config = {
    env,
    port: Number(process.env.PORT ?? process.env.API_PORT ?? 4000),
    databasePath: process.env.DATABASE_PATH ?? './data/dev-studio.sqlite',
    allowedOrigins: list(process.env.ALLOWED_ORIGINS ?? (env === 'production' ? '' : 'http://localhost:5173')),
    sessionTtlDays: Number(process.env.SESSION_TTL_DAYS ?? 14),
    // Registration has no email verification yet, so granting a platform role by
    // email in production would let anyone who registers that address first become
    // admin. Production uses `npm run grant-role -w @arunga/api` instead.
    platformAdminEmails: env === 'production' ? [] : list(process.env.PLATFORM_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    logLevel: env === 'test' ? 'silent' : 'info',
    rateLimits: { authPerMinute: 10, generalPerMinute: 600 },
    // Hard-disabled: payment activation requires explicit owner approval and a
    // code change reviewed for that purpose. The env var is intentionally ignored.
    enablePayments: false,
    webDistPath: process.env.WEB_DIST_PATH || null,
  };
  const config = { ...base, ...overrides };
  if (config.env === 'production') assertProductionSafe(config);
  return config;
}

/** Refuse to start in production with development defaults. */
export function assertProductionSafe(c: Config): void {
  const problems: string[] = [];
  if (!process.env.DATABASE_PATH && c.databasePath === './data/dev-studio.sqlite') problems.push('DATABASE_PATH must be set explicitly');
  if (c.databasePath === ':memory:') problems.push('DATABASE_PATH cannot be :memory: in production');
  if (c.allowedOrigins.length === 0) problems.push('ALLOWED_ORIGINS must list the public site origin');
  if (c.allowedOrigins.some((o) => !o.startsWith('https://'))) problems.push('ALLOWED_ORIGINS must be https:// origins in production');
  if (problems.length) throw new ConfigError(`Unsafe production configuration: ${problems.join('; ')}`);
}
