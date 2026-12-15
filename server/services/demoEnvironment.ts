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

import { readFileSync, readdirSync } from 'node:fs';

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
  'demo_ops.migration_holds',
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

/** SQL that is true only while THIS session holds the migration lock. For use inside a statement's own WHERE clause. */
export const DEMO_MIGRATION_LOCK_HELD_SQL = `(SELECT count(*) FROM pg_locks
      WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid() AND objsubid = 2
        AND (classid::bigint, objid::bigint) = (${DEMO_MIGRATION_LOCK})
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) = 1`;

export async function holdsDemoMigrationLock(query: RowsOf): Promise<boolean> {
  const { rows } = await query(`SELECT ${DEMO_MIGRATION_LOCK_HELD_SQL} AS held`);
  return rows[0]?.held === true;
}

/**
 * Sessions other than this one that are connected as this same login. The
 * migration login is used by the migration task and nothing else, so any
 * other session of it can only be an earlier run's work that has not ended
 * (a schema push whose parent lost the lock, say). The advisory lock cannot
 * see such work: it is released the moment its holder's connection ends.
 * A new run refuses to start while one exists.
 */
export async function otherSessionsOfThisLogin(query: RowsOf): Promise<number> {
  const { rows } = await query(
    `SELECT count(*)::int AS others FROM pg_stat_activity
      WHERE datname = current_database() AND usename = current_user
        AND backend_type = 'client backend' AND pid <> pg_backend_pid()`,
  );
  const raw = rows[0]?.others;
  // Anything but a plain count (null and empty text included) is read as "there are some".
  const others = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  return Number.isInteger(others) && others >= 0 ? others : 1;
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

// ---------------------------------------------------------------------------
// The retry hold
// ---------------------------------------------------------------------------
//
// Before a run changes ANYTHING else, it records a hold: one row, tied to its
// run ID and to the build it is migrating for. The hold is the only record
// that says "work of this run may still be running". It is not tied to the
// lock or to any session or process, so it survives all of them: if the lock
// drops, the runner crashes, the network goes, or the result is unclear, the
// row is still there, and every later run refuses to write while it is.
//
// A run releases its OWN hold in one case only: it finished, and its success
// is recorded as complete for this run while it still holds the lock. A
// stopped process, a quiet session list, or a failure that looks clean is NOT
// such a case: none of them shows that a write has settled. In every other
// case only an operator releases it, and only with an attestation signed by a
// separately registered authority (services/demoMigrationHold.ts); shared
// migration credentials and a typed name are not authorization. Nothing here
// kills a session or has a way round the hold: the check is in the one
// function every migration entry point goes through.
//
// At most one hold is open at a time: a partial unique index refuses a
// second 'held' row, so two runs cannot each believe they hold the floor.

export const DEMO_MIGRATION_HOLD_TABLE = `${DEMO_RESET_LEDGER_SCHEMA}.migration_holds`;

export const DEMO_MIGRATION_HOLD_DDL: ReadonlyArray<string> = [
  `CREATE SCHEMA IF NOT EXISTS ${DEMO_RESET_LEDGER_SCHEMA}`,
  `CREATE TABLE IF NOT EXISTS ${DEMO_MIGRATION_HOLD_TABLE} (
     run_id uuid PRIMARY KEY,
     release_sha text NOT NULL,
     state text NOT NULL CHECK (state IN ('held', 'released')),
     held_at timestamptz NOT NULL DEFAULT now(),
     released_at timestamptz,
     released_by text,
     release_note text,
     release_key_id text,
     release_attestation_sha256 text,
     CHECK ((state = 'released') = (released_at IS NOT NULL AND released_by IS NOT NULL))
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS migration_holds_one_held ON ${DEMO_MIGRATION_HOLD_TABLE} ((true)) WHERE state = 'held'`,
];

/** A problem that starts with this means a retry hold is in place. Nothing was changed. */
export const DEMO_MIGRATION_HELD_PREFIX = 'Demo environment: HELD';
/** The exit code of a migration command refused by a retry hold. */
export const DEMO_MIGRATION_HELD_EXIT_CODE = 76;

/** The build a run is for. Only a plain identifier is ever written into a statement. */
export function demoMigrationRelease(env: NodeJS.ProcessEnv = process.env): string {
  const release = String(env.RELEASE_SHA ?? '').trim();
  return /^[0-9A-Za-z._-]{1,64}$/.test(release) ? release : 'unknown';
}

async function relationPresent(query: RowsOf, relation: string): Promise<boolean> {
  const present = (await query(`SELECT to_regclass('${relation}') IS NOT NULL AS present`)).rows[0]?.present;
  // An answer that is not a plain yes or no is not "absent".
  if (typeof present !== 'boolean') throw new Error('unreadable');
  return present;
}

/**
 * Why a new run must not write. Empty means no hold is open and the earlier
 * record, if there is one, is a finished migration or is covered by a RELEASED
 * hold for the very run it names. Reads only, and fails closed: a record that
 * cannot be read, an answer that is not understood, an open hold, a run
 * recorded as unfinished that no hold ever covered (a run from before holds
 * existed, or a hold table made after the fact), and an unusable record are
 * all reasons. Legacy state is only ever let through by an operator
 * adopting it into a hold (demoMigrationHold.ts) and then releasing that hold
 * with a verified attestation: there is no other way past this.
 */
export async function demoMigrationHoldProblems(query: RowsOf): Promise<string[]> {
  const cannot = `${DEMO_MIGRATION_HELD_PREFIX}: the retry hold record could not be read, so this run did not start and changed nothing`;
  const uncovered = (what: string) => [
    `${DEMO_MIGRATION_HELD_PREFIX}: the database has an earlier migration ${what} and no retry hold covers it, so nothing shows that it stopped. ` +
      'This run did not start and changed nothing. An authorized operator must adopt it into a hold and then release that hold (docs/demo-migration-hold.md)',
  ];
  try {
    const holdsPresent = await relationPresent(query, DEMO_MIGRATION_HOLD_TABLE);
    if (holdsPresent) {
      const { rows } = await query(
        `SELECT run_id::text AS run_id, release_sha FROM ${DEMO_MIGRATION_HOLD_TABLE} WHERE state <> 'released' ORDER BY held_at`,
      );
      if (!Array.isArray(rows)) return [cannot];
      if (rows.length > 0) {
        const run = isDemoMigrationRunId(rows[0].run_id) ? rows[0].run_id : '(unreadable)';
        const build = typeof rows[0].release_sha === 'string' && /^[0-9A-Za-z._-]{1,64}$/.test(rows[0].release_sha) ? rows[0].release_sha : '(unreadable)';
        return [
          `${DEMO_MIGRATION_HELD_PREFIX}: an earlier migration run (${run}, build ${build}) left a retry hold. ` +
            'This run did not start and changed nothing. Only an authorized operator can release it, with a verified attestation, after checking what the earlier run may still be doing (docs/demo-migration-hold.md)',
        ];
      }
    }
    if (!(await relationPresent(query, DEMO_MIGRATION_STATE_TABLE))) return [];
    const { rows } = await query(`SELECT status, run_id::text AS run_id FROM ${DEMO_MIGRATION_STATE_TABLE}`);
    if (!Array.isArray(rows)) return [cannot];
    if (rows.length === 1 && rows[0].status === 'complete') return [];
    if (rows.length === 1 && isDemoMigrationRunId(rows[0].run_id) && holdsPresent) {
      // Unfinished: only fine if a hold for that very run existed and has been released (no open hold remains, checked above).
      const covered = await query(`SELECT state FROM ${DEMO_MIGRATION_HOLD_TABLE} WHERE run_id = '${rows[0].run_id}'`);
      if (Array.isArray(covered.rows) && covered.rows.length === 1 && covered.rows[0].state === 'released') return [];
      return uncovered('recorded as in progress');
    }
    if (rows.length === 0 && holdsPresent) {
      // An empty record is only explained by a hold that was recorded and released.
      const any = await query(`SELECT count(*)::int AS holds FROM ${DEMO_MIGRATION_HOLD_TABLE}`);
      if (Number(any.rows?.[0]?.holds) >= 1) return [];
    }
    return uncovered(rows.length === 1 ? 'recorded as in progress' : 'with no usable record');
  } catch {
    return [cannot];
  }
}

/**
 * Records the hold for this run, durably, before the run changes anything
 * else. Throws unless the row is read back as the only open hold, and this
 * run's.
 */
export async function recordDemoMigrationHold(query: RowsOf, runId: string, release: string): Promise<void> {
  if (!isDemoMigrationRunId(runId)) throw new Error('Demo environment: the migration has no valid run ID');
  if (!/^[0-9A-Za-z._-]{1,64}$/.test(release)) throw new Error('Demo environment: the build identifier is not usable');
  for (const statement of DEMO_MIGRATION_HOLD_DDL) await query(statement);
  await query(`INSERT INTO ${DEMO_MIGRATION_HOLD_TABLE} (run_id, release_sha, state) VALUES ('${runId}', '${release}', 'held')`);
  const { rows } = await query(
    `SELECT count(*) FILTER (WHERE state <> 'released')::int AS open,
            count(*) FILTER (WHERE state = 'held' AND run_id = '${runId}')::int AS mine
       FROM ${DEMO_MIGRATION_HOLD_TABLE}`,
  );
  if (Number(rows[0]?.open) !== 1 || Number(rows[0]?.mine) !== 1) throw new Error('Demo environment: the retry hold was not recorded as the only open hold');
}

/**
 * A run releasing its own hold: only for a run that finished. The statement
 * itself requires that this session still holds the lock and that this run's
 * migration is recorded as complete, so a run that is not shown to have
 * succeeded cannot release anything. Nothing else a run can observe about
 * itself (a stopped process, a quiet session list, an error) counts: those do
 * not show that its database writes have settled. Returns whether the row was
 * released.
 */
export async function releaseOwnDemoMigrationHold(query: RowsOf, runId: string): Promise<boolean> {
  if (!isDemoMigrationRunId(runId)) return false;
  const { rows } = await query(
    `UPDATE ${DEMO_MIGRATION_HOLD_TABLE}
        SET state = 'released', released_at = now(), released_by = 'migration run', release_note = 'the migration finished and was recorded as complete'
      WHERE run_id = '${runId}' AND state = 'held' AND ${DEMO_MIGRATION_LOCK_HELD_SQL}
        AND EXISTS (SELECT 1 FROM ${DEMO_MIGRATION_STATE_TABLE} WHERE status = 'complete' AND run_id = '${runId}')
      RETURNING 1 AS done`,
  );
  return rows?.length === 1;
}

/**
 * What a run hands to the work it supervises. `signal` aborts when the
 * database lock is lost, or when it can no longer be shown to be held. Work
 * that can still be running after that must be stopped, and must say
 * whether it is certainly stopped.
 */
export interface DemoWorkControl {
  signal: AbortSignal;
}

/** The part of a database client the run uses. The real one is a pg.Client. */
export interface DemoLockConnection {
  connect(): Promise<unknown>;
  query(text: string): Promise<{ rows: Array<Record<string, unknown>> }>;
  on(event: 'error' | 'end', listener: () => void): unknown;
  end(): Promise<unknown>;
}

/** 'uncertain': the work could not be shown to have stopped. */
export type DemoPushResult = number | 'uncertain';

export interface DemoMigrationPhases {
  /** Arguments for `drizzle-kit push`. null: stop after the pre-migration check (nothing is pushed). */
  pushArgs: string[] | null;
  /** Checks that must pass before anything is changed. Returned problems stop the run with nothing changed. */
  beforeChanges?: (query: RowsOf) => Promise<string[]>;
  /** What follows the push, on the same locked connection, for the same run. */
  finalize?: (query: RowsOf, runId: string, control: DemoWorkControl) => Promise<string[]>;
  /** Replaces the real schema push. For tests. Must settle only once the work has ended, or say 'uncertain'. */
  push?: (env: NodeJS.ProcessEnv, args: string[], control: DemoWorkControl) => Promise<DemoPushResult>;
  /** Replaces the real lock connection. For tests. */
  connect?: (connectionString: string) => DemoLockConnection;
  /** How often the lock is shown to still be held. Default 2 s. */
  lockCheckIntervalMs?: number;
  /** How long one such check may take before the lock counts as lost. Default 3 s. */
  lockCheckTimeoutMs?: number;
  log?: (line: string) => void;
}

/** Marks a problem that means "something may still be running". Retrying is not safe until it is known not to be. */
export const DEMO_MIGRATION_UNCERTAIN_PREFIX = 'Demo environment: UNCERTAIN';
/** The exit code of a migration command that ended uncertain. Anything else non-zero is an ordinary stop. */
export const DEMO_MIGRATION_UNCERTAIN_EXIT_CODE = 75;
export const demoMigrationExitCode = (problems: string[]): number =>
  problems.some((problem) => problem.startsWith(DEMO_MIGRATION_UNCERTAIN_PREFIX))
    ? DEMO_MIGRATION_UNCERTAIN_EXIT_CODE
    : problems.some((problem) => problem.startsWith(DEMO_MIGRATION_HELD_PREFIX))
      ? DEMO_MIGRATION_HELD_EXIT_CODE
      : 1;

const LOCK_LOST_MESSAGE = 'Demo environment: the migration lost its hold on the database. The migration is not complete';
const HOLD_STAYS_MESSAGE =
  'The retry hold for this run is still in place. Later runs will not start until an authorized operator releases it with a verified attestation (docs/demo-migration-hold.md)';
const UNCERTAIN_MESSAGE =
  `${DEMO_MIGRATION_UNCERTAIN_PREFIX}: the migration lost its hold on the database and the schema work could not be shown to have stopped. ` +
  'It is not complete, and a retry hold stays in place: no later run starts until an authorized operator has checked that nothing of this one is running and releases it with a verified attestation (docs/demo-migration-hold.md)';

/**
 * Whether any process of group `pgid` can still run: true if one is in any
 * state but zombie or dead, false if every member is gone or only a zombie,
 * undefined if the answer cannot be read (not Linux, or /proc unreadable), in
 * which case the caller falls back to a signal check. A member that cannot be
 * read because it just exited is skipped, as it is gone.
 */
export function demoProcessGroupHasLiveMember(pgid: number, procRoot = '/proc'): boolean | undefined {
  if (process.platform !== 'linux' && procRoot === '/proc') return undefined;
  let entries: string[];
  try { entries = readdirSync(procRoot); } catch { return undefined; }
  let readAny = false;
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    let stat: string;
    try { stat = readFileSync(`${procRoot}/${entry}/stat`, 'utf8'); } catch { continue; }
    readAny = true;
    // "pid (name) state ppid pgrp ...": the name may hold spaces and brackets, so split after its last ")".
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(rest[2]) === pgid && rest[0] !== 'Z' && rest[0] !== 'X') return true;
  }
  return readAny ? false : undefined;
}

async function runDrizzlePush(env: NodeJS.ProcessEnv, args: string[], control: DemoWorkControl): Promise<DemoPushResult> {
  const { spawn } = await import('node:child_process');
  const path = await import('node:path');
  const bin = path.join(process.cwd(), 'node_modules', '.bin');
  const termGraceMs = 5_000;
  const confirmMs = 5_000;
  return new Promise((resolve) => {
    // Its own process group, so that everything the push started can be stopped and counted.
    const child = spawn('drizzle-kit', ['push', ...args], {
      stdio: 'inherit',
      detached: true,
      env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH ?? ''}` },
    });
    let exitCode = 1;
    let settled = false;
    const finish = (value: DemoPushResult) => { if (!settled) { settled = true; resolve(value); } };
    const signalGroup = (name: NodeJS.Signals | 0): boolean => {
      try { process.kill(-(child.pid as number), name); return true; } catch { return false; }
    };
    // A member that has exited but not been reaped (a zombie) cannot write
    // anything, yet a signal check still counts it. In a container whose first
    // process does not reap orphans one stays forever, so on Linux only
    // members that can still run are counted. If /proc cannot be read, the
    // stricter signal check decides.
    const groupAlive = () => {
      if (!child.pid) return false;
      const live = demoProcessGroupHasLiveMember(child.pid);
      return live === undefined ? signalGroup(0) : live;
    };

    const stopAll = () => {
      signalGroup('SIGTERM');
      setTimeout(() => { if (groupAlive()) signalGroup('SIGKILL'); }, termGraceMs).unref();
      const started = Date.now();
      const poll = setInterval(() => {
        if (!groupAlive()) { clearInterval(poll); finish(exitCode === 0 ? 1 : exitCode); }
        else if (Date.now() - started > termGraceMs + confirmMs) { clearInterval(poll); finish('uncertain'); }
      }, 100);
      // Not unref'd: this confirmation keeps the process alive until it settles. It is bounded: it clears itself at the deadline above.
    };
    child.on('error', () => { exitCode = 127; if (!control.signal.aborted) finish(127); });
    child.on('exit', (code) => {
      exitCode = code ?? 1;
      if (control.signal.aborted) return;
      // The push itself has ended. Anything it started that is still in its group is stopped and counted first.
      if (groupAlive()) stopAll();
      else finish(exitCode);
    });
    if (control.signal.aborted) stopAll();
    else control.signal.addEventListener('abort', () => stopAll(), { once: true });
  });
}

/**
 * One demo migration run, start to finish, in one process:
 *
 *   refusals -> lock -> retry hold check -> earlier-run fence -> database check
 *     -> caller's checks -> (check-only runs stop here, having written nothing)
 *     -> THIS RUN'S RETRY HOLD RECORDED
 *     -> earlier success withdrawn, this run recorded as in progress
 *     -> demo-only tables -> schema push -> caller's last step
 *
 * One run ID is made here and is the only one used: it is written to the
 * record before anything changes, handed to the schema push, checked again
 * after the push, and handed to the last step, which may record success
 * only for it.
 *
 * The lock is held on one connection, and it is WATCHED, not just checked
 * at the end: from the moment it is taken until the run returns, the
 * connection's errors and end are listened for, and every few seconds the
 * database is asked whether this session still holds the lock (an answer
 * that does not come in time counts as "no"). The moment it is lost:
 *   - the schema push is stopped (its whole process group, TERM then KILL)
 *     and the run waits until it is gone. If that cannot be shown, the run
 *     ends UNCERTAIN (see DEMO_MIGRATION_UNCERTAIN_PREFIX);
 *   - every further statement on the run's connection is refused;
 *   - the run returns a problem and nothing is recorded as complete. The
 *     record stays "in progress", so the application does not start on it.
 * Success cannot be recorded without the lock either: the last step's
 * write names the lock in its own WHERE clause (recordDemoMigrationComplete).
 *
 * THE RETRY HOLD. Before this function changes anything but the hold itself,
 * it records a hold row for this run and this build (recordDemoMigrationHold).
 * The hold does not depend on the lock, a session or a process, so it
 * outlives all of them. While one is open no run writes anything
 * (demoMigrationHoldProblems), whether or not the lock is free and whether or
 * not any session is visible. This run releases its own hold only when it
 * FINISHED: success recorded as complete for this run, lock still held. Every
 * other end that follows the hold (a failed or uncertain push, a lost lock, a
 * crash, a failure in the seed or later) leaves it, because none of them shows
 * that no write was committed or is still in flight. A check-only run
 * (pushArgs null) records nothing and so has nothing to release. Only a
 * signed operator attestation ends a hold otherwise.
 *
 * A later run also will not start while any other session of the same login
 * is connected (otherSessionsOfThisLogin). That is a second, point-in-time
 * check, not the proof: the hold is.
 *
 * Work in the last step that this function cannot cancel (the seed uses its
 * own connection) is not awaited after a loss: callers end the process
 * straight away, which ends it.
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
  const client: DemoLockConnection = phases.connect
    ? phases.connect(connectionString)
    : new ((await import('pg')).default.Client)({ connectionString, connectionTimeoutMillis: 10_000, keepAlive: true });

  // --- The watch on the lock -------------------------------------------------
  const lostController = new AbortController();
  const control: DemoWorkControl = { signal: lostController.signal };
  let ending = false;
  const markLost = () => { if (!ending && !lostController.signal.aborted) lostController.abort(); };
  const lostNow = () => lostController.signal.aborted;
  // A connection lost while idle must not crash the process before it can report.
  client.on('error', markLost);
  client.on('end', markLost);

  const rawQuery: RowsOf = (text) => client.query(text) as Promise<{ rows: Array<Record<string, unknown>> }>;
  // Every statement of the run goes through here: once the lock is lost, none is sent.
  const query: RowsOf = (text) => (lostNow() ? Promise.reject(new Error(LOCK_LOST_MESSAGE)) : rawQuery(text));
  const lostPromise = new Promise<'lost'>((resolve) => lostController.signal.addEventListener('abort', () => resolve('lost'), { once: true }));
  const intervalMs = Math.max(10, phases.lockCheckIntervalMs ?? 2_000);
  const checkTimeoutMs = Math.max(10, phases.lockCheckTimeoutMs ?? 3_000);
  let watch: NodeJS.Timeout | undefined;
  let checking = false;
  const startWatching = () => {
    watch = setInterval(() => {
      if (checking || lostNow()) return;
      checking = true;
      let timer: NodeJS.Timeout | undefined;
      const answer = holdsDemoMigrationLock(rawQuery).then((held) => held, () => false);
      const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), checkTimeoutMs); });
      void Promise.race([answer, timeout]).then((held) => {
        if (timer) clearTimeout(timer);
        checking = false;
        if (!held) markLost();
      });
    }, intervalMs);
    watch.unref?.();
  };

  const release = demoMigrationRelease(env);
  let phase: 'check' | 'finalize' = 'check';
  // The hold is recorded before anything else is changed, and is released by
  // this run only if it ends with everything it started shown to have
  // stopped. Every path that does not say so leaves the hold in place.
  let holdRecorded = false;
  let finished = false;

  const body = async (): Promise<string[]> => {
    await client.connect();
    if (!(await takeDemoMigrationLock(query))) {
      return ['Demo environment: another migration is running against this database, so this one did not start'];
    }
    startWatching();
    // An earlier run's hold, or an earlier run that left no usable record. Nothing is written until this is clear.
    const held = await demoMigrationHoldProblems(query);
    if (held.length > 0) return held;
    // Work of an earlier run that outlived its lock is invisible to the lock.
    if ((await otherSessionsOfThisLogin(query)) > 0) {
      return ['Demo environment: another session of the migration login is still connected, so work of an earlier run may still be running. This run did not start'];
    }
    await assertDemoDatabase(query, { allowMissingSchema: true });
    const early = (await phases.beforeChanges?.(query)) ?? [];
    if (early.length > 0) return early;
    // The check alone changes nothing, so it records no hold and leaves nothing to release.
    if (phases.pushArgs === null) {
      phases.log?.('✓ Demo pre-migration check passed');
      return [];
    }

    // The first write of the run, and the only one that comes before the
    // hold: the hold itself. From here a run that ends in any way but a
    // proven-clean one leaves the database refusing every later run.
    try {
      await recordDemoMigrationHold(query, runId, release);
    } catch {
      if (lostNow()) return [LOCK_LOST_MESSAGE];
      return ['Demo environment: the retry hold could not be recorded, so nothing was changed and the schema push must not run'];
    }
    holdRecorded = true;

    // Any earlier record of a finished migration is withdrawn first; only the last step of this run can put one back.
    try {
      await markDemoMigrationStarted(query, runId);
    } catch {
      if (lostNow()) return [LOCK_LOST_MESSAGE];
      return ['Demo environment: the migration could not be recorded as started, so the schema push must not run'];
    }
    // The demo-only tables live outside the public schema and outside
    // shared/schema.ts, so the push that follows neither creates nor drops them.
    try {
      await provisionDemoResetLedger(query);
    } catch {
      if (lostNow()) return [LOCK_LOST_MESSAGE];
      return ['Demo environment: the reset ledger could not be created, so the schema push must not run'];
    }
    try {
      await provisionDemoAiUsage(query);
    } catch {
      if (lostNow()) return [LOCK_LOST_MESSAGE];
      return ['Demo environment: the AI budget table could not be created, so the schema push must not run'];
    }
    if (!(await demoMigrationRunIsCurrent(query, runId))) {
      return ['Demo environment: the migration is not recorded as started under this run, so the schema push must not run'];
    }
    phases.log?.('✓ Demo pre-migration check passed');
    if (lostNow()) return [LOCK_LOST_MESSAGE];

    const pushEnv = { ...env, DEMO_MIGRATION_GUARD_PASSED: '1', [DEMO_MIGRATION_RUN_ID_ENV_VAR]: runId };
    // Awaited to the end even after a loss: it settles only once the push has been stopped (or cannot be shown to be).
    const result = await (phases.push ?? runDrizzlePush)(pushEnv, phases.pushArgs, control);
    if (result === 'uncertain') return [UNCERTAIN_MESSAGE];
    if (lostNow()) return [LOCK_LOST_MESSAGE];
    // A push that says it failed may still have committed schema changes, and
    // its sessions or transactions may not have settled: that it ended, or
    // that no session shows, is not proof of either. The hold stays.
    if (result !== 0) return [`Demo environment: the schema push failed (exit ${result}). The migration is not complete`];

    phase = 'finalize';
    if (!(await holdsDemoMigrationLock(query))) {
      return [LOCK_LOST_MESSAGE];
    }
    if (!(await demoMigrationRunIsCurrent(query, runId))) {
      return ['Demo environment: another migration started while this one was running. This one is not complete'];
    }
    const last = await Promise.race([Promise.resolve(phases.finalize?.(query, runId, control) ?? []), lostPromise]);
    if (last === 'lost' || lostNow()) return [LOCK_LOST_MESSAGE];
    // A last step that failed may have left the seed's own connection mid-statement: that is not shown to be settled.
    if (last.length === 0) finished = true;
    return last;
  };

  try {
    let outcome: string[];
    try {
      outcome = await body();
    } catch (error) {
      if (lostNow()) outcome = [LOCK_LOST_MESSAGE];
      else if (error instanceof Error && error.message.startsWith('Demo environment:')) outcome = [error.message];
      else if (phase === 'check') outcome = ['Demo environment: the database could not be checked, so the schema push must not run'];
      else {
        // The cause goes to the task log as a code only; statements and values do not.
        const code = (error as { code?: string } | null)?.code;
        const message = 'Demo environment: the migration could not be completed';
        outcome = [code ? `${message} (database error ${code})` : message];
      }
    }
    if (holdRecorded) {
      let released = false;
      if (finished && !lostNow()) {
        try { released = await releaseOwnDemoMigrationHold(query, runId); } catch { released = false; }
      }
      if (!released) outcome = [...outcome, HOLD_STAYS_MESSAGE];
    }
    return outcome;
  } finally {
    if (watch) clearInterval(watch);
    ending = true;
    await Promise.race([client.end().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
  }
}
