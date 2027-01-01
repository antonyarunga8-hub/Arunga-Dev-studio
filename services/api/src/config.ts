export interface Config {
  env: 'development' | 'test' | 'production';
  port: number;
  /** Persistence driver: 'sqlite' (local development/tests) or 'mongodb' (hosted). */
  databaseDriver: 'sqlite' | 'mongodb';
  databasePath: string;
  mongodbUri: string | null;
  mongodbDbName: string;
  allowedOrigins: string[];
  sessionTtlDays: number;
  /** Local bootstrap only: ignored in production (no email verification exists yet). */
  platformAdminEmails: string[];
  logLevel: 'info' | 'error' | 'silent';
  rateLimits: { authPerMinute: number; generalPerMinute: number };
  /** Most request-log entries saved per minute, for all clients together. */
  requestLogPerMinute: number;
  enablePayments: boolean;
  /** When set, the API also serves the built web app (same origin, SPA fallback). */
  webDistPath: string | null;
  /** Number of trusted reverse proxies in front of the app (for client IPs). */
  trustProxy: number;
}

/** A whole number within limits; unset or empty means the default. */
function integer(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

const ENVIRONMENTS = ['development', 'test', 'production'] as const;

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export class ConfigError extends Error {}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  // An unknown value must not fall back to development rules (insecure cookies,
  // admin by email): refuse it.
  const named = process.env.NODE_ENV || undefined;
  if (named && !(ENVIRONMENTS as readonly string[]).includes(named)) throw new ConfigError(`NODE_ENV must be one of: ${ENVIRONMENTS.join(', ')}`);
  const env = (named as Config['env'] | undefined) ?? 'development';
  const driver = (process.env.DATABASE_DRIVER ?? 'sqlite').toLowerCase();
  const base: Config = {
    env,
    port: process.env.PORT ? integer('PORT', process.env.PORT, 4000, 0, 65_535) : integer('API_PORT', process.env.API_PORT, 4000, 0, 65_535),
    databaseDriver: driver === 'mongodb' ? 'mongodb' : 'sqlite',
    databasePath: process.env.DATABASE_PATH ?? './data/dev-studio.sqlite',
    mongodbUri: process.env.MONGODB_URI || null,
    mongodbDbName: process.env.MONGODB_DB_NAME || '',
    allowedOrigins: list(process.env.ALLOWED_ORIGINS ?? (env === 'production' ? '' : 'http://localhost:5173')),
    sessionTtlDays: integer('SESSION_TTL_DAYS', process.env.SESSION_TTL_DAYS, 14, 1, 365),
    // Registration has no email verification yet, so granting a platform role by
    // email in production would let anyone who registers that address first become
    // admin. Production uses `npm run grant-role -w @arunga/api` instead.
    platformAdminEmails: env === 'production' ? [] : list(process.env.PLATFORM_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    logLevel: env === 'test' ? 'silent' : 'info',
    rateLimits: { authPerMinute: 10, generalPerMinute: 600 },
    requestLogPerMinute: 600,
    // Hard-disabled: payment activation requires explicit owner approval and a
    // code change reviewed for that purpose. The env var is intentionally ignored.
    enablePayments: false,
    webDistPath: process.env.WEB_DIST_PATH || null,
    trustProxy: integer('TRUST_PROXY', process.env.TRUST_PROXY, env === 'production' ? 1 : 0, 0, 10),
  };
  if (driver !== 'sqlite' && driver !== 'mongodb') throw new ConfigError(`Unknown DATABASE_DRIVER: ${driver}`);
  const config = { ...base, ...overrides };
  if (config.databaseDriver === 'mongodb') {
    // A hosted database: never guess the rules or the database to use.
    if (!named && !overrides.env) throw new ConfigError('NODE_ENV must be set explicitly when DATABASE_DRIVER=mongodb');
    if (!config.mongodbDbName) throw new ConfigError('MONGODB_DB_NAME must be set when DATABASE_DRIVER=mongodb');
  }
  if (config.env === 'production') assertProductionSafe(config);
  return config;
}

/**
 * Whether the driver will use TLS, with certificate checks, for this address. Reads
 * the options as the driver does: names in any case, percent-encoded or repeated.
 */
function usesVerifiedTls(uri: string): boolean {
  let tls = uri.startsWith('mongodb+srv://');
  for (const option of uri.replace(/[\t\r\n]/g, '').split(/[?&]/).slice(1)) {
    const [name, value] = [...new URLSearchParams(option)][0] ?? [];
    if (/^(tls|ssl)$/i.test(name ?? '')) {
      if (value !== 'true') return false;
      tls = true;
    } else if (/^tls(Insecure|AllowInvalidCertificates|AllowInvalidHostnames)$/i.test(name ?? '') && value !== 'false') return false;
  }
  return tls;
}

/** Refuse to start in production with development defaults. */
export function assertProductionSafe(c: Config): void {
  const problems: string[] = [];
  if (c.databaseDriver === 'sqlite') {
    if (!process.env.DATABASE_PATH && c.databasePath === './data/dev-studio.sqlite') problems.push('DATABASE_PATH must be set explicitly');
    if (c.databasePath === ':memory:') problems.push('DATABASE_PATH cannot be :memory: in production');
  } else {
    if (!c.mongodbUri) problems.push('MONGODB_URI must be set');
    else if (!usesVerifiedTls(c.mongodbUri)) problems.push('MONGODB_URI must use TLS (mongodb+srv:// or tls=true), without options that turn it or its certificate checks off');
    if (!/^[A-Za-z0-9_-]{1,63}$/.test(c.mongodbDbName)) problems.push('MONGODB_DB_NAME is invalid');
  }
  if (c.allowedOrigins.length === 0) problems.push('ALLOWED_ORIGINS must list the public site origin');
  if (c.allowedOrigins.some((o) => !o.startsWith('https://'))) problems.push('ALLOWED_ORIGINS must be https:// origins in production');
  if (problems.length) throw new ConfigError(`Unsafe production configuration: ${problems.join('; ')}`);
}
