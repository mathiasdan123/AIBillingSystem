/**
 * The demo migration: the one command the migration task runs, under the
 * migration login.
 *
 *   npm run db:migrate:demo   =   node dist/demoMigrate.js
 *
 * One process, one run ID, one database lock held from start to finish
 * (runGuardedDemoMigration in services/demoEnvironment.ts). In order:
 *
 *   1. refusals that need no database: demo environment, demo
 *      configuration, the connection goes to the named demo host, the
 *      runtime login is named;
 *   2. the lock. A second migration against the same database does not
 *      start while this one holds it;
 *   3. the database holds demo practices only, and the runtime login named
 *      by DEMO_RUNTIME_DATABASE_ROLE exists, is a different login from this
 *      one, and holds no elevated attribute. It is not created here: no
 *      password passes through. A refusal up to here changes nothing;
 *   4. this run's RETRY HOLD is recorded (nothing is written before it but
 *      the hold's own table), then any earlier record of a finished
 *      migration is withdrawn and this run is recorded as in progress,
 *      before any table is created or changed. While a hold is open no run
 *      starts; see docs/demo-migration-hold.md;
 *   5. demo-only tables, then the schema push (`drizzle-kit push --force`),
 *      which is given this run's ID;
 *   6. this run is checked to be the one still recorded as in progress;
 *   7. reference data and the remaining schema statements that used to run
 *      at every application start (server/seeds.ts), stopping on an error
 *      in any required step. Repeatable;
 *   8. the runtime login's privileges, withdrawn and granted again from a
 *      fixed list (demoRuntimeGrantStatements);
 *   9. reads back that the expected tables and columns exist, the required
 *      reference data is present, and the runtime login can do no more and
 *      no less than intended;
 *  10. only then records the migration as complete, and only for this run.
 *
 * It exits non-zero on any problem (75: UNCERTAIN, 76: refused by a hold).
 * A run that stops anywhere after step 3 leaves the record at "in progress",
 * so the application does not start until a later run gets all the way
 * through, and, unless it can show its work has stopped, leaves its hold.
 *
 * The application never does any of this. In the demo environment it checks
 * at startup that it has been done and stops if not.
 *
 * This task's DATABASE_URL is the migration login's, from the secret named
 * therapybill-demo/migration-database-url. The application task has no
 * access to that secret.
 */
import {
  DEMO_DATABASE_HOST_ENV_VAR,
  DEMO_RUNTIME_ROLE_ENV_VAR,
  type DemoMigrationPhases,
  databaseHostOf,
  demoEnvironmentConfigProblems,
  demoMigrationExitCode,
  demoMigrationRunIsCurrent,
  demoRequiredDataProblems,
  demoRuntimeRoleName,
  isDemoEnvironment,
  runGuardedDemoMigration,
} from './services/demoEnvironment';
import {
  demoExpectedSchemaProblems,
  demoRuntimeGrantStatements,
  demoRuntimeLoginProblems,
  recordDemoMigrationComplete,
} from './services/demoRuntimeGrants';

type Seed = () => Promise<unknown>;

export async function runDemoMigration(
  env: NodeJS.ProcessEnv = process.env,
  seed?: Seed,
  push?: DemoMigrationPhases['push'],
): Promise<string[]> {
  if (!isDemoEnvironment(env)) {
    return ['This command is for the demo environment only (DEMO_ENVIRONMENT is not "true")'];
  }
  const configProblems = demoEnvironmentConfigProblems(env);
  if (configProblems.length > 0) return configProblems;

  const connectionString = env.DATABASE_URL;
  const expectedHost = String(env[DEMO_DATABASE_HOST_ENV_VAR] ?? '').trim().toLowerCase();
  if (!connectionString || databaseHostOf(connectionString) !== expectedHost) {
    return [`The migration would not connect to the host named by ${DEMO_DATABASE_HOST_ENV_VAR}`];
  }
  // The push and the steps after it must act on one database.
  if (env.DIRECT_URL && env.DIRECT_URL !== connectionString) {
    return ['DIRECT_URL is set to something other than DATABASE_URL: the schema push and the steps after it would use different connections'];
  }
  const runtimeRole = demoRuntimeRoleName(env);
  if (!runtimeRole) {
    return [`${DEMO_RUNTIME_ROLE_ENV_VAR} must name the application's database login (lower-case letters, digits and underscores)`];
  }

  let database = '';
  return runGuardedDemoMigration(env, {
    pushArgs: ['--force'],
    push,
    log: (line) => console.log(line),

    // Before anything is changed.
    beforeChanges: async (query) => {
      const { rows } = await query(
        `SELECT current_user::text AS me, current_database()::text AS database,
                has_schema_privilege(current_user, 'public', 'CREATE') AS can_create,
                (SELECT count(*)::int FROM pg_roles WHERE rolname = '${runtimeRole}') AS runtime_exists,
                (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname = '${runtimeRole}') AS runtime_elevated,
                (SELECT rolcanlogin FROM pg_roles WHERE rolname = '${runtimeRole}') AS runtime_can_login`,
      );
      const facts = rows[0] ?? {};
      database = String(facts.database ?? '');
      if (facts.runtime_exists !== 1) return [`The application login named by ${DEMO_RUNTIME_ROLE_ENV_VAR} does not exist. It is created once, by hand, before the first migration`];
      if (facts.me === runtimeRole) return ['The migration is connected as the application login. The migration task must use its own login'];
      if (facts.can_create !== true) return ['The migration login cannot create objects in the public schema'];
      if (facts.runtime_elevated !== false) return ['The application login holds an elevated attribute (superuser, create database, create role, replication or bypass row security)'];
      if (facts.runtime_can_login !== true) return ['The application login cannot log in'];
      const inherits = await query(
        `SELECT pg_has_role('${runtimeRole}'::name, current_user, 'MEMBER') AS runtime_is_member`,
      );
      if (inherits.rows[0]?.runtime_is_member !== false) return ['The application login is a member of the migration login, so it would hold everything the migration login holds'];
      return [];
    },

    // After the push, for the same run, on the same locked connection.
    finalize: async (query, runId) => {
      // This step acts for its own run only.
      if (!(await demoMigrationRunIsCurrent(query, runId))) {
        return ['This run is not the migration recorded as in progress, so it did not finish it'];
      }

      // Reference data and the remaining schema statements. An error in a
      // required step stops the migration here.
      const runSeed: Seed = seed ?? (async () => {
        const seeds = await import('./seeds');
        await seeds.seedDatabase({ strict: true });
        // Insurers and the payer crosswalk, which that function does not add
        // to a new database. Only into an empty table.
        await seeds.seedMissingReferenceData();
      });
      try {
        await runSeed();
      } catch (error) {
        // The database's own code, which the query layer wraps one level down. A code only: no statement, no values.
        const failure = error as { code?: unknown; cause?: { code?: unknown } } | null;
        const found = failure?.code ?? failure?.cause?.code;
        const code = typeof found === 'string' && /^[0-9A-Z]{5}$/.test(found) ? found : '';
        return [`A required schema statement or reference data step failed${code ? ` (database error ${code})` : ''}. The migration is not complete`];
      }

      for (const statement of demoRuntimeGrantStatements(runtimeRole, database)) {
        await query(statement);
      }

      const problems = [
        ...(await demoExpectedSchemaProblems(query)),
        ...(await demoRequiredDataProblems(query)),
        ...(await demoRuntimeLoginProblems(query, runtimeRole)),
      ];
      if (problems.length > 0) return problems.map((problem) => `After the migration: ${problem}`);

      // Everything has been read back. Only now, and only for this run, is
      // the migration recorded as complete.
      if (!(await recordDemoMigrationComplete(query, runId))) {
        return ['Another migration started while this one was running, so this one was not recorded as complete'];
      }
      return [];
    },
  });
}

async function main(): Promise<void> {
  // Not-successful is the default, set before any migration work is awaited: if
  // the event loop empties while this is still waiting (a lost connection with
  // nothing else keeping the process alive), Node ends the process with this
  // status, not 0.
  process.exitCode = 1;
  const problems = await runDemoMigration();
  if (problems.length > 0) {
    console.error('FATAL: demo migration stopped:');
    problems.forEach((problem) => console.error(`  - ${problem}`));
    process.exitCode = demoMigrationExitCode(problems);
    process.exit(process.exitCode);
  }
  // No problems means runGuardedDemoMigration saw every phase finish: the last
  // step recorded this run as complete, the lock was still held, and this run's
  // own retry hold was released. Only then is the status 0.
  console.log('✓ Demo migration complete: schema, reference data and application login privileges are in place');
  process.exitCode = 0;
  process.exit(0);
}

void main();
