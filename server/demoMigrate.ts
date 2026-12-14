/**
 * Demo migration, second half: what the migration task does after the
 * guarded schema push, under the migration login.
 *
 *   npm run db:migrate:demo
 *     = npm run db:push:demo -- --force      (pre-migration check, demo-only
 *                                              tables, schema push)
 *       && node dist/demoMigrate.js          (this file)
 *
 * Each step runs only if the one before it exited 0, and this file exits
 * non-zero on any problem, so a failed step stops the task and whatever was
 * waiting on it.
 *
 * What it does, in order, and nothing else:
 *   1. the same refusals as the pre-migration check (demo environment, demo
 *      configuration, the connection goes to the named demo host, the
 *      database holds demo practices only);
 *   2. refuses unless the runtime login named by DEMO_RUNTIME_DATABASE_ROLE
 *      exists, is a different login from this one, and holds no elevated
 *      attribute. It does not create that login: no password passes through
 *      here;
 *   3. reference data and the remaining schema statements that used to run
 *      at every application start (server/seeds.ts). Repeatable;
 *   4. the runtime login's privileges, withdrawn and granted again from a
 *      fixed list (demoRuntimeGrantStatements);
 *   5. reads back that the required schema and reference data are present
 *      and that the runtime login can do no more and no less than intended;
 *   6. only then records the migration as complete. The pre-migration
 *      check recorded it as in progress, so a run that stops anywhere
 *      before this leaves no record of success for the application to trust.
 *
 * The application never does any of this. In the demo environment it checks
 * at startup that it has been done and stops if not.
 *
 * This task's DATABASE_URL is the migration login's, from the secret named
 * therapybill-demo/migration-database-url. The application task has no
 * access to that secret.
 */
import pg from 'pg';
import {
  DEMO_DATABASE_HOST_ENV_VAR,
  DEMO_RUNTIME_ROLE_ENV_VAR,
  assertDemoDatabase,
  databaseHostOf,
  demoEnvironmentConfigProblems,
  DEMO_MIGRATION_STATE_TABLE,
  demoRequiredDataProblems,
  demoRuntimeRoleName,
  isDemoEnvironment,
} from './services/demoEnvironment';
import {
  demoRuntimeGrantStatements,
  demoRuntimeLoginProblems,
  recordDemoMigrationComplete,
} from './services/demoRuntimeGrants';

type Seed = () => Promise<unknown>;

export async function runDemoMigration(
  env: NodeJS.ProcessEnv = process.env,
  seed?: Seed,
): Promise<string[]> {
  if (!isDemoEnvironment(env)) {
    return ['This command is for the demo environment only (DEMO_ENVIRONMENT is not "true")'];
  }
  if (env.DEMO_MIGRATION_GUARD_PASSED !== '1') {
    return ['Run this through `npm run db:migrate:demo`, which runs the pre-migration check and the schema push first'];
  }
  const configProblems = demoEnvironmentConfigProblems(env);
  if (configProblems.length > 0) return configProblems;

  const connectionString = env.DATABASE_URL;
  const expectedHost = String(env[DEMO_DATABASE_HOST_ENV_VAR] ?? '').trim().toLowerCase();
  if (!connectionString || databaseHostOf(connectionString) !== expectedHost) {
    return [`The migration would not connect to the host named by ${DEMO_DATABASE_HOST_ENV_VAR}`];
  }
  // The push and this step must act on one database.
  if (env.DIRECT_URL && env.DIRECT_URL !== connectionString) {
    return ['DIRECT_URL is set to something other than DATABASE_URL: the schema push and this step would use different connections'];
  }
  const runtimeRole = demoRuntimeRoleName(env);
  if (!runtimeRole) {
    return [`${DEMO_RUNTIME_ROLE_ENV_VAR} must name the application's database login (lower-case letters, digits and underscores)`];
  }

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  const query = (text: string) => client.query(text) as Promise<{ rows: Array<Record<string, unknown>> }>;
  try {
    await client.connect();
    await assertDemoDatabase(query);

    const { rows } = await query(
      `SELECT current_user::text AS me, current_database()::text AS database,
              has_schema_privilege(current_user, 'public', 'CREATE') AS can_create,
              (SELECT count(*)::int FROM pg_roles WHERE rolname = '${runtimeRole}') AS runtime_exists,
              (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname = '${runtimeRole}') AS runtime_elevated,
              (SELECT rolcanlogin FROM pg_roles WHERE rolname = '${runtimeRole}') AS runtime_can_login`,
    );
    const facts = rows[0] ?? {};
    if (facts.runtime_exists !== 1) return [`The application login named by ${DEMO_RUNTIME_ROLE_ENV_VAR} does not exist. It is created once, by hand, before the first migration`];
    if (facts.me === runtimeRole) return ['The migration is connected as the application login. The migration task must use its own login'];
    if (facts.can_create !== true) return ['The migration login cannot create objects in the public schema'];
    if (facts.runtime_elevated !== false) return ['The application login holds an elevated attribute (superuser, create database, create role, replication or bypass row security)'];
    if (facts.runtime_can_login !== true) return ['The application login cannot log in'];
    const inherits = await query(
      `SELECT pg_has_role('${runtimeRole}'::name, current_user, 'MEMBER') AS runtime_is_member`,
    );
    if (inherits.rows[0]?.runtime_is_member !== false) return ['The application login is a member of the migration login, so it would hold everything the migration login holds'];

    // The run the pre-migration check started. It recorded the migration as
    // in progress; only that run can be recorded as complete, below.
    const started = await query(`SELECT status, run_id::text AS run_id FROM ${DEMO_MIGRATION_STATE_TABLE}`);
    if (started.rows.length !== 1 || started.rows[0].status !== 'in_progress') {
      return ['No migration is recorded as in progress. Run this through `npm run db:migrate:demo`'];
    }
    const runId = String(started.rows[0].run_id);

    // Reference data and the remaining schema statements. The seed logs and
    // carries on past its own errors, so its result is not trusted: what is
    // required is read back below.
    const runSeed: Seed = seed ?? (async () => {
      const seeds = await import('./seeds');
      await seeds.seedDatabase();
      // Insurers and the payer crosswalk, which that function does not add
      // to a new database. Only into an empty table.
      await seeds.seedMissingReferenceData();
    });
    await runSeed();

    for (const statement of demoRuntimeGrantStatements(runtimeRole, String(facts.database))) {
      await query(statement);
    }

    const problems = [
      ...(await demoRequiredDataProblems(query)),
      ...(await demoRuntimeLoginProblems(query, runtimeRole)),
    ];
    if (problems.length > 0) return problems.map((problem) => `After the migration: ${problem}`);

    // Everything has been read back. Only now is the migration recorded as complete.
    if (!(await recordDemoMigrationComplete(query, runId))) {
      return ['Another migration started while this one was running, so this one was not recorded as complete'];
    }
    return [];
  } catch (error) {
    const message = error instanceof Error && error.message.startsWith('Demo environment:')
      ? error.message
      : 'Demo environment: the migration could not be completed';
    // The cause goes to the task log as a code only; statements and values do not.
    const code = (error as { code?: string } | null)?.code;
    return [code ? `${message} (database error ${code})` : message];
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const problems = await runDemoMigration();
  if (problems.length > 0) {
    console.error('FATAL: demo migration stopped:');
    problems.forEach((problem) => console.error(`  - ${problem}`));
    process.exit(1);
  }
  console.log('✓ Demo migration complete: schema, reference data and application login privileges are in place');
  process.exit(0);
}

void main();
