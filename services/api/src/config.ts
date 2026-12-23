export interface Config {
  env: 'development' | 'test' | 'production';
  port: number;
  databasePath: string;
  allowedOrigins: string[];
  sessionTtlDays: number;
  platformAdminEmails: string[];
  logLevel: 'info' | 'silent';
  rateLimits: { authPerMinute: number; generalPerMinute: number };
  enablePayments: boolean;
}

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = (process.env.NODE_ENV as Config['env']) || 'development';
  const base: Config = {
    env,
    port: Number(process.env.API_PORT ?? 4000),
    databasePath: process.env.DATABASE_PATH ?? './data/dev-studio.sqlite',
    allowedOrigins: list(process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173'),
    sessionTtlDays: Number(process.env.SESSION_TTL_DAYS ?? 14),
    platformAdminEmails: list(process.env.PLATFORM_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    logLevel: env === 'test' ? 'silent' : 'info',
    rateLimits: { authPerMinute: 10, generalPerMinute: 600 },
    // Hard-disabled: payment activation requires explicit owner approval and a
    // code change reviewed for that purpose. The env var is intentionally ignored.
    enablePayments: false,
  };
  return { ...base, ...overrides };
}
