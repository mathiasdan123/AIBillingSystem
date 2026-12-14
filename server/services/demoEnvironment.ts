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

// ---------------------------------------------------------------------------
// Two database logins: one for migrations, one for the running application
// ---------------------------------------------------------------------------
//
// The demo database is reached with two different logins.
//
//   - The MIGRATION login owns the schema. Only the demo migration task has
//     it (its DATABASE_URL comes from the secret named
//     therapybill-demo/migration-database-url). It runs the schema push,
//     the demo-only tables above, the reference data, and the grants below.
//   - The RUNTIME login is what the application task connects with. It owns
//     nothing and cannot create, alter or drop anything: it reads and
//     writes rows, and that is all. Its name (not its password) is given to
//     the migration task in DEMO_RUNTIME_DATABASE_ROLE so the grants can be
//     made.
//
// Neither login is created here: creating a login needs a password, and no
// password passes through this code. That is a one-time step for whoever
// sets the database up.

/** The planned secret that holds the migration login's connection string. Name only. */
export const DEMO_MIGRATION_DATABASE_SECRET_NAME = 'therapybill-demo/migration-database-url';
/** Names the runtime login for the migration task. A role name, never a credential. */
export const DEMO_RUNTIME_ROLE_ENV_VAR = 'DEMO_RUNTIME_DATABASE_ROLE';

/** A plain lower-case role name, safe to place in a statement. Null when it is anything else. */
export function demoRuntimeRoleName(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = String(env[DEMO_RUNTIME_ROLE_ENV_VAR] ?? '').trim();
  return /^[a-z_][a-z0-9_]{0,62}$/.test(raw) ? raw : null;
}

/** Reference tables the application needs rows in before it can serve. */
export const DEMO_REQUIRED_REFERENCE_TABLES: ReadonlyArray<string> = [
  'cpt_codes',
  'icd10_codes',
  'insurances',
  'payer_crosswalk',
];

/** Relations that must exist before the application starts. */
export const DEMO_REQUIRED_RELATIONS: ReadonlyArray<string> = [
  'public.practices',
  'public.users',
  'public.sessions',
  ...DEMO_REQUIRED_REFERENCE_TABLES.map((table) => `public.${table}`),
  DEMO_RESET_LEDGER_TABLE,
  DEMO_AI_USAGE_TABLE,
  'demo_ops.migration_state',
];

type RowsQuery = (text: string) => Promise<{ rows: Array<Record<string, unknown>> }>;

/**
 * What is missing from the demo database: schema first, then reference
 * data. Reads only. An empty list means nothing is missing. A check that
 * cannot be made is reported as a problem, never as "fine".
 */
export async function demoRequiredDataProblems(query: RowsQuery): Promise<string[]> {
  const problems: string[] = [];
  try {
    for (const relation of DEMO_REQUIRED_RELATIONS) {
      const { rows } = await query(`SELECT to_regclass('${relation}') IS NOT NULL AS present`);
      if (rows?.[0]?.present !== true) problems.push(`required table ${relation} is missing`);
    }
    if (problems.length > 0) return problems;
    for (const table of DEMO_REQUIRED_REFERENCE_TABLES) {
      const { rows } = await query(`SELECT EXISTS (SELECT 1 FROM public.${table}) AS present`);
      if (rows?.[0]?.present !== true) problems.push(`required reference data is missing: ${table} has no rows`);
    }
  } catch {
    problems.push('the required schema and reference data could not be checked');
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Migration state: the record that the migration finished
// ---------------------------------------------------------------------------
//
// One row. The pre-migration check sets it to 'in_progress' before anything
// is changed, which withdraws any earlier 'complete'. The last step of the
// migration sets it to 'complete', and only after it has read back the
// schema, the reference data and the application login's privileges. So a
// migration that stops part-way leaves 'in_progress', and the application
// refuses to start on it. The application can read this table and nothing
// else: it cannot mark a migration complete.

export const DEMO_MIGRATION_STATE_TABLE = `${DEMO_RESET_LEDGER_SCHEMA}.migration_state`;

export const DEMO_MIGRATION_STATE_DDL: ReadonlyArray<string> = [
  `CREATE SCHEMA IF NOT EXISTS ${DEMO_RESET_LEDGER_SCHEMA}`,
  `CREATE TABLE IF NOT EXISTS ${DEMO_MIGRATION_STATE_TABLE} (
     only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
     status text NOT NULL CHECK (status IN ('in_progress', 'complete')),
     run_id uuid NOT NULL,
     fingerprint text,
     catalog_digest text,
     started_at timestamptz NOT NULL DEFAULT now(),
     completed_at timestamptz,
     CHECK ((status = 'complete') = (fingerprint IS NOT NULL AND catalog_digest IS NOT NULL AND completed_at IS NOT NULL))
   )`,
];

/** The environment variable that carries the run ID to the schema push. */
export const DEMO_MIGRATION_RUN_ID_ENV_VAR = 'DEMO_MIGRATION_RUN_ID';

export const isDemoMigrationRunId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

type RowsOf = (text: string) => Promise<{ rows: Array<Record<string, unknown>> }>;

// One demo migration at a time, per database: a session-level advisory lock
// (the two halves spell DEMO and MIGR). It is held on one connection from
// before the first change until after the last check, and the database
// releases it by itself if that connection ends.
const DEMO_MIGRATION_LOCK = '1145392463, 1296647762';

export async function takeDemoMigrationLock(query: RowsOf): Promise<boolean> {
  return (await query(`SELECT pg_try_advisory_lock(${DEMO_MIGRATION_LOCK}) AS locked`)).rows[0]?.locked === true;
}

export async function holdsDemoMigrationLock(query: RowsOf): Promise<boolean> {
  const { rows } = await query(
    `SELECT count(*)::int AS held FROM pg_locks
      WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid() AND objsubid = 2
        AND (classid::bigint, objid::bigint) = (${DEMO_MIGRATION_LOCK})
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
  );
  return rows[0]?.held === 1;
}

/**
 * Records that the migration with this run ID is in progress. Whatever was
 * recorded before is gone from this moment.
 *
 * Order matters: when a record exists it is withdrawn FIRST, by a plain
 * update, before any statement that creates or changes a table (the state
 * table included). When no record exists there is no earlier success to
 * withdraw, and the table is created with this run already in progress.
 */
export async function markDemoMigrationStarted(query: RowsOf, runId: string): Promise<void> {
  if (!isDemoMigrationRunId(runId)) throw new Error('Demo environment: the migration has no valid run ID');
  const inProgress =
    `status = 'in_progress', run_id = '${runId}', fingerprint = NULL, catalog_digest = NULL, started_at = now(), completed_at = NULL`;
  const present = (await query(`SELECT to_regclass('${DEMO_MIGRATION_STATE_TABLE}') IS NOT NULL AS present`)).rows[0]?.present === true;
  if (present) await query(`UPDATE ${DEMO_MIGRATION_STATE_TABLE} SET ${inProgress}`);
  for (const statement of DEMO_MIGRATION_STATE_DDL) await query(statement);
  await query(
    `INSERT INTO ${DEMO_MIGRATION_STATE_TABLE} (only_row, status, run_id) VALUES (true, 'in_progress', '${runId}')
     ON CONFLICT (only_row) DO UPDATE SET ${inProgress}`,
  );
}

/** True when the one recorded migration is in progress and is this run. */
export async function demoMigrationRunIsCurrent(query: RowsOf, runId: string): Promise<boolean> {
  if (!isDemoMigrationRunId(runId)) return false;
  const { rows } = await query(`SELECT status, run_id::text AS run_id FROM ${DEMO_MIGRATION_STATE_TABLE}`);
  return rows.length === 1 && rows[0].status === 'in_progress' && rows[0].run_id === runId;
}

export interface DemoMigrationPhases {
  /** Arguments for `drizzle-kit push`. null: stop after the pre-migration check (nothing is pushed). */
  pushArgs: string[] | null;
  /** Checks that must pass before anything is changed. Returned problems stop the run with nothing changed. */
  beforeChanges?: (query: RowsOf) => Promise<string[]>;
  /** What follows the push, on the same locked connection, for the same run. */
  finalize?: (query: RowsOf, runId: string) => Promise<string[]>;
  /** Replaces the real schema push. For tests. */
  push?: (env: NodeJS.ProcessEnv, args: string[]) => Promise<number>;
  log?: (line: string) => void;
}

async function runDrizzlePush(env: NodeJS.ProcessEnv, args: string[]): Promise<number> {
  const { spawn } = await import('node:child_process');
  const path = await import('node:path');
  const bin = path.join(process.cwd(), 'node_modules', '.bin');
  return new Promise((resolve) => {
    const child = spawn('drizzle-kit', ['push', ...args], {
      stdio: 'inherit',
      env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH ?? ''}` },
    });
    child.on('error', () => resolve(127));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

/**
 * One demo migration run, start to finish, in one process:
 *
 *   refusals -> lock -> database check -> caller's checks
 *     -> earlier success withdrawn, this run recorded as in progress
 *     -> demo-only tables -> schema push -> caller's last step
 *
 * One run ID is made here and is the only one used: it is written to the
 * record before anything changes, handed to the schema push, checked again
 * after the push, and handed to the last step, which may record success
 * only for it. The lock is held on one connection throughout, so two runs
 * cannot overlap on one database; if that connection is lost the run stops
 * and records nothing.
 *
 * Returns the problems that stopped it. Empty means every phase finished.
 * Nothing here records success: only the caller's last step can.
 */
export async function runGuardedDemoMigration(env: NodeJS.ProcessEnv, phases: DemoMigrationPhases): Promise<string[]> {
  if (!isDemoEnvironment(env)) {
    return ['This check is for the demo environment only (DEMO_ENVIRONMENT is not "true")'];
  }
  const problems = demoEnvironmentConfigProblems(env);
  if (problems.length > 0) return problems;
  if (String(env[DEMO_MIGRATION_RUN_ID_ENV_VAR] ?? '') !== '') {
    return [`${DEMO_MIGRATION_RUN_ID_ENV_VAR} is already set. A migration makes its own run ID; it does not continue another run`];
  }

  const connectionString = env.DIRECT_URL || env.DATABASE_URL;
  const expectedHost = String(env[DEMO_DATABASE_HOST_ENV_VAR] ?? '').trim().toLowerCase();
  if (!connectionString || databaseHostOf(connectionString) !== expectedHost) {
    return [`The schema push would not connect to the host named by ${DEMO_DATABASE_HOST_ENV_VAR}`];
  }

  const { randomUUID } = await import('node:crypto');
  const runId = randomUUID();
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000, keepAlive: true });
  // A connection lost while idle must not crash the process before it can report.
  client.on('error', () => {});
  const query: RowsOf = (text) => client.query(text) as Promise<{ rows: Array<Record<string, unknown>> }>;
  let phase: 'check' | 'finalize' = 'check';
  try {
    await client.connect();
    if (!(await takeDemoMigrationLock(query))) {
      return ['Demo environment: another migration is running against this database, so this one did not start'];
    }
    await assertDemoDatabase(query, { allowMissingSchema: true });
    const early = (await phases.beforeChanges?.(query)) ?? [];
    if (early.length > 0) return early;

    // From here the database is about to be changed. Any earlier record of
    // a finished migration is withdrawn first; only the last step of this
    // run can put one back.
    try {
      await markDemoMigrationStarted(query, runId);
    } catch {
      return ['Demo environment: the migration could not be recorded as started, so the schema push must not run'];
    }
    // The demo-only tables live outside the public schema and outside
    // shared/schema.ts, so the push that follows neither creates nor drops them.
    try {
      await provisionDemoResetLedger(query);
    } catch {
      return ['Demo environment: the reset ledger could not be created, so the schema push must not run'];
    }
    try {
      await provisionDemoAiUsage(query);
    } catch {
      return ['Demo environment: the AI budget table could not be created, so the schema push must not run'];
    }
    if (!(await demoMigrationRunIsCurrent(query, runId))) {
      return ['Demo environment: the migration is not recorded as started under this run, so the schema push must not run'];
    }
    phases.log?.('✓ Demo pre-migration check passed');
    if (phases.pushArgs === null) return [];

    const pushEnv = { ...env, DEMO_MIGRATION_GUARD_PASSED: '1', [DEMO_MIGRATION_RUN_ID_ENV_VAR]: runId };
    const code = await (phases.push ?? runDrizzlePush)(pushEnv, phases.pushArgs);
    if (code !== 0) return [`Demo environment: the schema push failed (exit ${code}). The migration is not complete`];

    phase = 'finalize';
    if (!(await holdsDemoMigrationLock(query))) {
      return ['Demo environment: the migration lost its hold on the database during the schema push. The migration is not complete'];
    }
    if (!(await demoMigrationRunIsCurrent(query, runId))) {
      return ['Demo environment: another migration started while this one was running. This one is not complete'];
    }
    return (await phases.finalize?.(query, runId)) ?? [];
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Demo environment:')) return [error.message];
    if (phase === 'check') return ['Demo environment: the database could not be checked, so the schema push must not run'];
    // The cause goes to the task log as a code only; statements and values do not.
    const code = (error as { code?: string } | null)?.code;
    const message = 'Demo environment: the migration could not be completed';
    return [code ? `${message} (database error ${code})` : message];
  } finally {
    await client.end().catch(() => {});
  }
}
