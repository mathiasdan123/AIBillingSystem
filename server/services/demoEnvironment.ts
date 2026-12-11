/**
 * Demo environment switch and its startup guard.
 *
 * The demo environment is a separate deployment of this same image: its own
 * database, its own secrets, sample data only. It is selected by
 * DEMO_ENVIRONMENT=true and nothing else. Any other value, or no value,
 * means "not the demo environment" and none of the code here does anything.
 *
 * When the switch is on, the process must refuse to start unless it is
 * provably pointed at a demo database and carries no credential that could
 * reach a real person or a real payer:
 *
 *   - demoEnvironmentConfigProblems() checks the environment variables.
 *   - assertDemoDatabase() checks the database itself: every practice in it
 *     must be a demo practice. An empty database passes.
 *
 * At server start both run before anything is seeded or served
 * (server/index.ts). They do NOT run as part of a schema push: that is a
 * separate command, guarded by server/demoMigrationGuard.ts, which must
 * pass before any schema push in the demo environment (`npm run
 * db:push:demo`). drizzle.config.ts stops the unchecked command there as
 * an interlock against accidents; isolation itself rests on the demo
 * task's network reach and credentials, not on these checks.
 * Messages name variables, never their values.
 */

export const DEMO_ENVIRONMENT_ENV_VAR = 'DEMO_ENVIRONMENT';
export const DEMO_DATABASE_HOST_ENV_VAR = 'DEMO_DATABASE_HOST';

/** Instance name of the production database; a demo process must never see it. */
export const PRODUCTION_DATABASE_INSTANCE = 'therapybill-db';
/** Host name of the production application. */
export const PRODUCTION_APP_HOST = 'app.therapybillai.com';
/**
 * The one address the demo environment may use. APP_URL must be exactly
 * this origin whenever the demo switch is on. There is no exception and no
 * setting that changes it; tests use this same value as their fixture.
 */
export const APPROVED_DEMO_APP_ORIGIN = 'https://demo.therapybillai.com';

/**
 * One spelling per host, for comparisons: lower case, no brackets around an
 * IPv6 address, no trailing DNS root dots ("example.com." is "example.com").
 * Give it the host as the URL parser reports it, which has already folded
 * numeric and full-width spellings.
 */
export function canonicalHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

export function isProductionAppHost(host: string): boolean {
  return canonicalHost(host) === PRODUCTION_APP_HOST;
}

/** localhost names, all of 127.0.0.0/8, ::1 and the IPv4-mapped form of that range. */
export function isLoopbackHost(host: string): boolean {
  const name = canonicalHost(host);
  return (
    name === 'localhost' ||
    name.endsWith('.localhost') ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name) ||
    name === '::1' ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(name)
  );
}

/** A loopback host, or the unspecified address (0.0.0.0/8, ::), which also reaches the local machine. */
export function isLocalHost(host: string): boolean {
  const name = canonicalHost(host);
  return isLoopbackHost(name) || /^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name) || name === '::' || name === '::ffff:0:0';
}

/**
 * Variables that must be absent in the demo environment. Each one enables a
 * path that leaves the environment: mail, text messages, payer and bank
 * connections, AI providers other than the configured one, shared caches.
 */
export const DEMO_FORBIDDEN_ENV_VARS = [
  'STEDI_API_KEY',
  'SMTP_USER',
  'SMTP_PASS',
  'EMAIL_PROVIDER',
  'SMS_PROVIDER',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_PHONE_NUMBER',
  'PLAID_CLIENT_ID',
  'PLAID_SECRET',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'ELEVENLABS_API_KEY',
  // Speech on AWS services runs through the task role, outside the model
  // path the demo AI budget counts. Off in the demo environment.
  'TTS_PROVIDER',
  'VOICE_PROVIDER',
  'TRANSCRIBE_SCRATCH_BUCKET',
  'REDIS_URL',
  'RENDER',
] as const;

export function isDemoEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env[DEMO_ENVIRONMENT_ENV_VAR] ?? '').trim().toLowerCase() === 'true';
}

/** The label reported by the health endpoint. */
export function environmentLabel(env: NodeJS.ProcessEnv = process.env): 'demo' | 'production' | 'development' {
  if (isDemoEnvironment(env)) return 'demo';
  return env.NODE_ENV === 'production' ? 'production' : 'development';
}

/** Lower-cased host name of a connection string, or null when it cannot be read. */
export function databaseHostOf(connectionString: string | undefined): string | null {
  if (!connectionString) return null;
  try {
    const host = new URL(connectionString).hostname.toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

function isProductionDatabaseHost(host: string): boolean {
  return host === PRODUCTION_DATABASE_INSTANCE || host.startsWith(`${PRODUCTION_DATABASE_INSTANCE}.`);
}

function hostOfUrl(value: string): string | null {
  try {
    return canonicalHost(new URL(value).hostname);
  } catch {
    return null;
  }
}

/**
 * Everything wrong with the demo environment's configuration. Empty when the
 * configuration is acceptable, and always empty outside the demo environment.
 */
export function demoEnvironmentConfigProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!isDemoEnvironment(env)) return [];
  const problems: string[] = [];

  // Database: must be the one named for this environment, and never production.
  const databaseHost = databaseHostOf(env.DATABASE_URL);
  const expectedHost = String(env[DEMO_DATABASE_HOST_ENV_VAR] ?? '').trim().toLowerCase();
  if (!databaseHost) {
    problems.push('DATABASE_URL is missing or is not a readable connection string');
  }
  if (!expectedHost) {
    problems.push(`${DEMO_DATABASE_HOST_ENV_VAR} must name the demo database host`);
  } else if (isProductionDatabaseHost(expectedHost)) {
    problems.push(`${DEMO_DATABASE_HOST_ENV_VAR} names the production database`);
  }
  if (databaseHost && isProductionDatabaseHost(databaseHost)) {
    problems.push('DATABASE_URL points at the production database');
  }
  if (databaseHost && expectedHost && databaseHost !== expectedHost) {
    problems.push(`DATABASE_URL does not point at the host named by ${DEMO_DATABASE_HOST_ENV_VAR}`);
  }

  // A schema push connects through DIRECT_URL when it is set, so that has
  // to be the same demo host too.
  const directUrl = String(env.DIRECT_URL ?? '').trim();
  if (directUrl) {
    const directHost = databaseHostOf(directUrl);
    if (!directHost) {
      problems.push('DIRECT_URL is not a readable connection string');
    } else if (isProductionDatabaseHost(directHost)) {
      problems.push('DIRECT_URL points at the production database');
    } else if (expectedHost && directHost !== expectedHost) {
      problems.push(`DIRECT_URL does not point at the host named by ${DEMO_DATABASE_HOST_ENV_VAR}`);
    }
  }

  // Nothing that reaches outside the environment.
  for (const name of DEMO_FORBIDDEN_ENV_VARS) {
    if (String(env[name] ?? '').trim() !== '') {
      problems.push(`${name} must not be set in the demo environment`);
    }
  }

  // Payments: test keys only.
  const stripeSecret = String(env.STRIPE_SECRET_KEY ?? '').trim();
  if (stripeSecret && !stripeSecret.startsWith('sk_test_')) {
    problems.push('STRIPE_SECRET_KEY must be a test key in the demo environment');
  }
  const stripePublishable = String(env.STRIPE_PUBLISHABLE_KEY ?? '').trim();
  if (stripePublishable && !stripePublishable.startsWith('pk_test_')) {
    problems.push('STRIPE_PUBLISHABLE_KEY must be a test key in the demo environment');
  }

  // AI: the configured provider only.
  if (env.AI_PROVIDER !== 'bedrock') {
    problems.push('AI_PROVIDER must be "bedrock" in the demo environment');
  }
  if (demoAiDailyLimit(env) === null) {
    problems.push(`${DEMO_AI_DAILY_LIMIT_ENV_VAR} must be a whole number from 0 to ${DEMO_AI_DAILY_LIMIT_MAX} in the demo environment`);
  }

  // Links and browser origins: this environment's own address, never production's.
  const appUrl = String(env.APP_URL ?? '').trim();
  const appHost = appUrl ? hostOfUrl(appUrl) : null;
  if (!appUrl) {
    problems.push('APP_URL must be set in the demo environment');
  } else if (!appHost) {
    problems.push('APP_URL is not a readable URL');
  } else if (appHost === PRODUCTION_APP_HOST) {
    problems.push('APP_URL points at the production application');
  }
  const origins = String(env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (origins.some((origin) => hostOfUrl(origin) === PRODUCTION_APP_HOST)) {
    problems.push('ALLOWED_ORIGINS includes the production application');
  }

  return problems;
}

export type DemoGuardQuery = (text: string) => Promise<{ rows: Array<Record<string, unknown>> }>;

const UNDEFINED_TABLE = '42P01';

/**
 * Refuse a database that holds anything but demo practices.
 *
 * Passes when the practices table is empty. A database with no practices
 * table at all is refused: the server must not start, or report itself
 * healthy, on a schema that was never created. The one caller that may
 * accept it is the check that runs BEFORE the first schema push
 * (allowMissingSchema), where an empty database is the expected state.
 * Any other failure to read the table is a refusal: when the answer is
 * unknown the process does not go on.
 */
export async function assertDemoDatabase(
  query: DemoGuardQuery,
  options: { allowMissingSchema?: boolean } = {},
): Promise<void> {
  let rows: Array<Record<string, unknown>>;
  try {
    ({ rows } = await query(
      'SELECT COUNT(*) FILTER (WHERE is_demo IS NOT TRUE)::int AS non_demo FROM practices',
    ));
  } catch (error) {
    if ((error as { code?: string } | null)?.code === UNDEFINED_TABLE) {
      if (options.allowMissingSchema) return;
      throw new Error(
        'Demo environment: this database has no schema yet. Run the demo schema push before starting the server.',
      );
    }
    throw new Error('Demo environment: the database could not be checked, so the process will not start');
  }
  // Only a plain count is an answer: null, a missing column or text is not
  // read as zero.
  const raw = rows?.[0]?.non_demo;
  const nonDemo =
    typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  if (!Number.isInteger(nonDemo) || nonDemo < 0) {
    throw new Error('Demo environment: the database check returned no usable answer');
  }
  if (nonDemo > 0) {
    throw new Error(
      'Demo environment: this database holds a practice that is not a demo practice. ' +
        'The demo environment only runs against a database that holds demo practices alone.',
    );
  }
}

// ---------------------------------------------------------------------------
// The nightly reset's ledger
// ---------------------------------------------------------------------------

/**
 * Where the nightly demo reset records that it ran. One row per Eastern
 * calendar date, written in the same transaction as the removal.
 *
 * It is deliberately NOT in shared/schema.ts and not in the public schema:
 * the schema push (production's and the demo's) reads only that file and
 * only looks at `public`, so it never creates, alters or drops this table,
 * and no other environment ever gets it.
 *
 * It is created by the demo pre-migration check (server/demoMigrationGuard.ts),
 * as the last step after all of that check's refusals have passed, on every
 * `npm run db:push:demo`. The application never creates it: if it is
 * missing, the nightly reset refuses and removes nothing.
 */
export const DEMO_RESET_LEDGER_SCHEMA = 'demo_ops';
export const DEMO_RESET_LEDGER_TABLE = 'demo_ops.reset_runs';

const DEMO_RESET_LEDGER_DDL: ReadonlyArray<string> = [
  `CREATE SCHEMA IF NOT EXISTS ${DEMO_RESET_LEDGER_SCHEMA}`,
  // No foreign keys: the practice a row names is itself replaced by a reset.
  // status: removed = data removed and committed, seeding not yet confirmed;
  //         completed = seeded again and checked.
  // last_failure is a fixed code, never free text.
  `CREATE TABLE IF NOT EXISTS ${DEMO_RESET_LEDGER_TABLE} (
     id serial PRIMARY KEY,
     reset_date date NOT NULL UNIQUE,
     status varchar NOT NULL CHECK (status IN ('removed', 'completed')),
     removed_at timestamptz NOT NULL,
     removed_rows integer NOT NULL DEFAULT 0,
     completed_at timestamptz,
     seeded_practice_ref integer,
     recovery_attempts integer NOT NULL DEFAULT 0,
     last_failure varchar
   )`,
];

/**
 * Create the ledger if it is not there. For the demo pre-migration check
 * only, after its checks have passed. Safe to repeat; never touches rows.
 */
export async function provisionDemoResetLedger(query: (text: string) => Promise<unknown>): Promise<void> {
  for (const statement of DEMO_RESET_LEDGER_DDL) await query(statement);
}

/**
 * The demo AI budget: model-provider calls admitted per day, for the whole
 * demo environment. The ceiling is fixed here; the variable may only lower
 * it, so raising it is a code change.
 */
export const DEMO_AI_DAILY_LIMIT_ENV_VAR = 'DEMO_AI_DAILY_LIMIT';
export const DEMO_AI_DAILY_LIMIT_MAX = 50;
/** The day the budget is counted in. */
export const DEMO_AI_BUDGET_TIME_ZONE = 'America/New_York';

/** The configured limit, or null when the variable is set to something unusable. */
export function demoAiDailyLimit(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = String(env[DEMO_AI_DAILY_LIMIT_ENV_VAR] ?? '').trim();
  if (raw === '') return DEMO_AI_DAILY_LIMIT_MAX;
  if (!/^\d{1,4}$/.test(raw)) return null;
  const value = Number(raw);
  return value <= DEMO_AI_DAILY_LIMIT_MAX ? value : null;
}

/**
 * Where the budget is counted: one row per day. Like the reset ledger it
 * lives in the demo-only schema, outside shared/schema.ts and outside
 * `public`, so no schema push creates, alters or drops it and no other
 * environment has it. It names no practice, user or session, so replacing
 * the demo practice, signing everyone out or restarting a task changes
 * nothing in it. The nightly reset does not touch this schema.
 */
export const DEMO_AI_USAGE_TABLE = `${DEMO_RESET_LEDGER_SCHEMA}.ai_daily_usage`;

const DEMO_AI_USAGE_DDL: ReadonlyArray<string> = [
  `CREATE SCHEMA IF NOT EXISTS ${DEMO_RESET_LEDGER_SCHEMA}`,
  `CREATE TABLE IF NOT EXISTS ${DEMO_AI_USAGE_TABLE} (
     usage_date date PRIMARY KEY,
     admitted integer NOT NULL CHECK (admitted >= 0),
     first_at timestamptz NOT NULL DEFAULT clock_timestamp(),
     last_at timestamptz NOT NULL DEFAULT clock_timestamp()
   )`,
];

/**
 * Create the budget table if it is not there. For the demo pre-migration
 * check only, after its checks have passed. Safe to repeat; never touches
 * rows. The application never creates it: if it is missing, every demo AI
 * call is refused.
 */
export async function provisionDemoAiUsage(query: (text: string) => Promise<unknown>): Promise<void> {
  for (const statement of DEMO_AI_USAGE_DDL) await query(statement);
}
