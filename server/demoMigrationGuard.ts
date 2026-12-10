/**
 * Pre-migration check for the demo environment.
 *
 * A schema push is its own command; it does not go through server startup,
 * so the startup checks do not protect it. This script is that protection.
 * It must exit 0 before any schema push runs in the demo environment:
 *
 *   npm run db:push:demo            (this check, then the push)
 *
 * drizzle.config.ts refuses a push in the demo environment unless this
 * check ran first in the same command, so the plain `npm run db:push`
 * cannot be used there by mistake.
 *
 * What it checks, against the same connection the push will use
 * (DIRECT_URL, else DATABASE_URL):
 *   - the demo configuration rules (demoEnvironmentConfigProblems);
 *   - the database holds no practice that is not a demo practice. A
 *     database with no schema yet passes: that is the state before the
 *     first push.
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
