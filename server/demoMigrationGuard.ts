/**
 * Pre-migration check for the demo environment, and the guarded schema
 * push.
 *
 *   node dist/demoMigrationGuard.js           the check alone
 *   node dist/demoMigrationGuard.js --push …  the check, then `drizzle-kit
 *                                             push …`, in this one process
 *
 * With --push the check, the withdrawal of any earlier record of success
 * and the push itself are one run: one run ID, one database lock held from
 * before the first change until the push has ended (see
 * runGuardedDemoMigration). Neither form records success. Only the full
 * migration (`npm run db:migrate:demo`) can, so after either of these the
 * application does not start until that has finished.
 *
 * A schema push is its own command; it does not go through server startup,
 * so the startup checks do not protect it. This script is that protection.
 * It must exit 0 before any schema push runs in the demo environment:
 *
 *   npm run db:push:demo            (this check, then the push; --push above)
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
 * What it changes, only after all of the above has passed, and in this
 * order: any earlier record of a finished migration is withdrawn; then the
 * demo-only tables are created if missing (the migration record, the
 * nightly reset's ledger, the AI budget table; see demoEnvironment.ts).
 * Nothing when any check fails.
 *
 * Outside the demo environment it refuses to run, so it cannot be mistaken
 * for a check that covers anything else.
 */
import { runGuardedDemoMigration } from './services/demoEnvironment';

/** The check alone: nothing is pushed. */
export async function runDemoMigrationGuard(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  return runGuardedDemoMigration(env, { pushArgs: null });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const push = args[0] === '--push';
  const problems = await runGuardedDemoMigration(process.env, {
    pushArgs: push ? args.slice(1) : null,
    log: (line) => console.log(line),
  });
  if (problems.length > 0) {
    console.error('FATAL: demo schema push refused:');
    problems.forEach((problem) => console.error(`  - ${problem}`));
    process.exit(1);
  }
  if (push) console.log('Schema push finished. The demo migration is not complete until `npm run db:migrate:demo` has finished.');
}

void main();
