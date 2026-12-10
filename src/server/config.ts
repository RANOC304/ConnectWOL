/**
 * Runtime configuration, read from environment variables on every call so tests (and a restarted
 * process) always see the current values.
 */
export interface AppConfig {
  databasePath: string;
  /** Trust X-Forwarded-* headers. Only enable behind a reverse proxy you control. */
  trustProxy: boolean;
  /** Extra origins allowed to call the API from a browser (rarely needed). */
  allowedOrigins: string[];
}

function flag(value: string | undefined): boolean {
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

export function getConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    databasePath: env.DATABASE_PATH?.trim() || './data/connectwol.db',
    trustProxy: flag(env.TRUST_PROXY),
    allowedOrigins: (env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter(Boolean),
  };
}
