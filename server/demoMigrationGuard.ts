/**
 * Pre-migration check for the demo environment.
 *
 * A schema push is its own command; it does not go through server startup,
 * so the startup checks do not protect it. This script is that protection.
 * It must exit 0 before any schema push runs in the demo environment:
 *
 *   npm run db:push:demo            (this check, then the push)
 *
 * drizzle.config.ts stops the plain `npm run db:push` in the demo
 * environment, so the unchecked command is not used there by mistake. That
 * is an interlock against accidents, not proof that this check ran and not
 * a security boundary: the boundary is that the demo task can reach, and
 * holds credentials for, the demo database only.
 *
 * Where it runs: the application image carries this file as
 * dist/demoMigrationGuard.js together with drizzle-kit and
 * drizzle.config.ts, and is the image the demo schema-push task uses. The
 * separate migration image builds the same file, so the command works
 * there too.
 *
 * What it checks, against the same connection the push will use
 * (DIRECT_URL, else DATABASE_URL):
 *   - the demo configuration rules (demoEnvironmentConfigProblems);
 *   - the database holds no practice that is not a demo practice. A
 *     database with no schema yet passes: that is the state before the
 *     first push.
 *
 * What it creates, only after all of the above has passed: the nightly
 * reset's ledger (demo_ops.reset_runs; see demoEnvironment.ts). Nothing
 * else, and nothing when any check fails.
 *
 * Outside the demo environment it refuses to run, so it cannot be mistaken
 * for a check that covers anything else.
 */
import pg from 'pg';
import {
  DEMO_DATABASE_HOST_ENV_VAR,
  assertDemoDatabase,
  databaseHostOf,
  demoEnvironmentConfigProblems,
  isDemoEnvironment,
  markDemoMigrationStarted,
  provisionDemoAiUsage,
  provisionDemoResetLedger,
} from './services/demoEnvironment';

export async function runDemoMigrationGuard(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  if (!isDemoEnvironment(env)) {
    return ['This check is for the demo environment only (DEMO_ENVIRONMENT is not "true")'];
  }
  const problems = demoEnvironmentConfigProblems(env);
  if (problems.length > 0) return problems;

  const connectionString = env.DIRECT_URL || env.DATABASE_URL;
  const expectedHost = String(env[DEMO_DATABASE_HOST_ENV_VAR] ?? '').trim().toLowerCase();
  if (!connectionString || databaseHostOf(connectionString) !== expectedHost) {
    return [`The schema push would not connect to the host named by ${DEMO_DATABASE_HOST_ENV_VAR}`];
  }

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  try {
    await client.connect();
    await assertDemoDatabase((text) => client.query(text), { allowMissingSchema: true });
    // Every check has passed. Last step: make sure the nightly reset's ledger
    // exists. It lives outside the public schema and outside shared/schema.ts,
    // so the push that follows neither creates nor drops it.
    try {
      await provisionDemoResetLedger((text) => client.query(text));
    } catch {
      return ['Demo environment: the reset ledger could not be created, so the schema push must not run'];
    }
    // Same for the table the demo AI budget is counted in.
    try {
      await provisionDemoAiUsage((text) => client.query(text));
    } catch {
      return ['Demo environment: the AI budget table could not be created, so the schema push must not run'];
    }
    // From here the database is about to be changed. Any earlier record of
    // a finished migration is withdrawn now; only the last step of this
    // migration can put one back.
    try {
      await markDemoMigrationStarted((text) => client.query(text));
    } catch {
      return ['Demo environment: the migration could not be recorded as started, so the schema push must not run'];
    }
  } catch (error) {
    const message = error instanceof Error && error.message.startsWith('Demo environment:')
      ? error.message
      : 'Demo environment: the database could not be checked, so the schema push must not run';
    return [message];
  } finally {
    await client.end().catch(() => {});
  }
  return [];
}

async function main(): Promise<void> {
  const problems = await runDemoMigrationGuard();
  if (problems.length > 0) {
    console.error('FATAL: demo schema push refused:');
    problems.forEach((problem) => console.error(`  - ${problem}`));
    process.exit(1);
  }
  console.log('✓ Demo pre-migration check passed');
}

void main();
