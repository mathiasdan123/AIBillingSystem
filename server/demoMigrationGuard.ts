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
 * The check alone changes nothing. With --push, and only after all of the
 * above has passed, it changes in this order: the retry hold is recorded
 * (docs/demo-migration-hold.md); any earlier record of a finished migration
 * is withdrawn; then the
 * demo-only tables are created if missing (the migration record, the
 * nightly reset's ledger, the AI budget table; see demoEnvironment.ts).
 * Nothing when any check fails.
 *
 * Outside the demo environment it refuses to run, so it cannot be mistaken
 * for a check that covers anything else.
 */
import { demoMigrationExitCode, runGuardedDemoMigration } from './services/demoEnvironment';
import { DEMO_HOLD_RECONCILIATION, createDemoHoldAttestation } from './services/demoHoldReleaseAuthority';
import { adoptLegacyDemoMigrationRun, demoMigrationHoldStatus, releaseDemoMigrationHold } from './services/demoMigrationHold';

/** `--name value` from an argument list; undefined when absent or without a value. */
const flagValue = (args: string[], name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length && !args[at + 1].startsWith('--') ? args[at + 1] : undefined;
};

/** The check alone: nothing is pushed. */
export async function runDemoMigrationGuard(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  return runGuardedDemoMigration(env, { pushArgs: null });
}

/**
 * The operator's side of the retry hold (docs/demo-migration-hold.md):
 *
 *   --hold-status                        prints the holds. Reads only.
 *   --adopt-legacy-run --run <run id>    turns a run recorded as in progress,
 *                                        from before holds existed, into a hold.
 *                                        Only ever adds a block.
 *   --release-hold --run <run id> --attestation <token>
 *                                        releases one hold, if the attestation
 *                                        is signed by a registered release
 *                                        authority for exactly that hold. With
 *                                        no authority registered it is refused.
 *   --sign-hold-attestation ...          the APPROVER's command, run where the
 *                                        private key is, never on the migration
 *                                        runner. Touches no database.
 *
 * Nothing here ends a session or has a way round its own checks.
 */
async function operatorMain(args: string[]): Promise<void> {
  if (args[0] === '--hold-status') {
    const { lines, problems } = await demoMigrationHoldStatus(process.env);
    lines.forEach((line) => console.log(line));
    problems.forEach((problem) => console.error(problem));
    process.exit(problems.length > 0 ? 1 : 0);
  }
  if (args[0] === '--sign-hold-attestation') {
    const fail = (message: string): never => { console.error(message); return process.exit(1); };
    const keyFile = flagValue(args, '--key-file');
    const reconciliation = flagValue(args, '--reconciliation') ?? '';
    const need = ['--confirm-writers-cannot-reconnect', '--confirm-transactions-settled', '--confirm-committed-state-reconciled'];
    if (!keyFile) fail('--key-file <path to the approver\'s private key> is required');
    if (need.some((flag) => !args.includes(flag))) fail(`Signing states three things, and all are required: ${need.join(' ')}`);
    if (!DEMO_HOLD_RECONCILIATION.test(reconciliation)) fail('--reconciliation must say what was found when the committed state was checked (20 to 400 characters; letters, digits and simple punctuation, no quotes)');
    const { readFileSync } = await import('node:fs');
    const token = createDemoHoldAttestation(readFileSync(keyFile as string, 'utf8'), {
      runId: flagValue(args, '--run') ?? '',
      build: flagValue(args, '--build') ?? '',
      heldAt: flagValue(args, '--held-at') ?? '',
      keyId: flagValue(args, '--key-id') ?? '',
      reconciliation,
      validForMs: Number(flagValue(args, '--valid-minutes') ?? '60') * 60_000,
    });
    console.log(token);
    process.exit(0);
  }
  const problems = args[0] === '--adopt-legacy-run'
    ? await adoptLegacyDemoMigrationRun(process.env, { runId: flagValue(args, '--run') ?? '' })
    : await releaseDemoMigrationHold(process.env, { runId: flagValue(args, '--run') ?? '', attestation: flagValue(args, '--attestation') ?? '' });
  if (problems.length > 0) {
    console.error(args[0] === '--adopt-legacy-run' ? 'Run not adopted:' : 'Hold not released:');
    problems.forEach((problem) => console.error(`  - ${problem}`));
    process.exit(1);
  }
  console.log(args[0] === '--adopt-legacy-run'
    ? 'Run adopted into a hold. Nothing was changed or deleted, and no retry is enabled: releasing it needs a signed attestation.'
    : 'Hold released. The next migration run may start; it begins from whatever the database holds now.');
  process.exit(0);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (['--hold-status', '--release-hold', '--adopt-legacy-run', '--sign-hold-attestation'].includes(args[0])) return operatorMain(args);
  const push = args[0] === '--push';
  const problems = await runGuardedDemoMigration(process.env, {
    pushArgs: push ? args.slice(1) : null,
    log: (line) => console.log(line),
  });
  if (problems.length > 0) {
    console.error('FATAL: demo schema push refused:');
    problems.forEach((problem) => console.error(`  - ${problem}`));
    process.exit(demoMigrationExitCode(problems));
  }
  if (push) console.log('Schema push finished. The demo migration is not complete until `npm run db:migrate:demo` has finished.');
}

void main();
