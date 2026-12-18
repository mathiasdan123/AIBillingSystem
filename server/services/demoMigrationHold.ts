/**
 * The operator's side of a demo migration retry hold: status, adopting an
 * older run into a hold, and release.
 *
 * A hold (see "THE RETRY HOLD" in demoEnvironment.ts) is left by any run that
 * did not finish. No later run starts while one stands, whether or not the
 * lock is free and whether or not any session shows.
 *
 * RELEASE needs an attestation signed by a registered release authority
 * (demoHoldReleaseAuthority.ts). The migration login is NOT that authority:
 * the person running the migration has it, and a hold exists because that
 * run's own result cannot be trusted. A typed name is not one either. The
 * attestation names one hold (run ID, build, held-at time) and says that the
 * old writers cannot reconnect, their transactions have settled, and what was
 * actually committed has been reconciled. With no key registered, which is
 * how this ships, release is disabled and nothing here touches the database.
 *
 * Release is serialized with migration start by the same advisory lock a run
 * takes first: while release holds it no run can start, and while a run holds
 * it release is refused. The statement that releases also names that lock, the
 * hold's run ID, build and held-at time, so it changes nothing if any of them
 * is not as attested. The session and prepared-transaction reads are extra
 * reasons to refuse, never reasons to release. Nothing here ends a session or
 * a transaction.
 *
 * ADOPTION turns an older run (recorded in progress, from before holds
 * existed) into a hold, so that the ordinary release applies to it. It only
 * ever adds a block: it deletes and changes no state, and it enables no retry.
 */
import {
  DEMO_DATABASE_HOST_ENV_VAR,
  DEMO_MIGRATION_HOLD_DDL,
  DEMO_MIGRATION_HOLD_TABLE,
  DEMO_MIGRATION_LOCK_HELD_SQL,
  DEMO_MIGRATION_STATE_TABLE,
  type DemoLockConnection,
  databaseHostOf,
  demoEnvironmentConfigProblems,
  isDemoEnvironment,
  isDemoMigrationRunId,
  otherSessionsOfThisLogin,
  takeDemoMigrationLock,
} from './demoEnvironment';
import { DEMO_HOLD_RELEASE_AUTHORITIES, type DemoReleaseAuthority, verifyDemoHoldAttestation } from './demoHoldReleaseAuthority';

/** What a hold adopted from an older run is recorded as having been built from. */
export const DEMO_LEGACY_HOLD_BUILD = 'legacy-unknown';

/** held_at in the exact form an attestation carries. */
const HELD_AT_SQL = `to_char(held_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export interface DemoHoldReleaseRequest {
  /** The hold being released, exactly as `--hold-status` shows it. */
  runId: string;
  /** The signed attestation for that hold. */
  attestation: string;
}

export interface DemoHoldReleasePhases {
  /** Replaces the real connection. For tests. */
  connect?: (connectionString: string) => DemoLockConnection;
  /** Replaces the registered release authorities. For tests only: the command line cannot set it. */
  authorities?: ReadonlyArray<DemoReleaseAuthority>;
  /** Replaces the clock. For tests. */
  now?: () => Date;
  /** How many reads, this far apart, must all find no other session. Defaults 3 and 5 s. */
  settleReads?: number;
  settleGapMs?: number;
}

async function open(env: NodeJS.ProcessEnv, phases: DemoHoldReleasePhases): Promise<{ client: DemoLockConnection } | { problems: string[] }> {
  if (!isDemoEnvironment(env)) return { problems: ['This command is for the demo environment only (DEMO_ENVIRONMENT is not "true")'] };
  const config = demoEnvironmentConfigProblems(env);
  if (config.length > 0) return { problems: config };
  const connectionString = env.DIRECT_URL || env.DATABASE_URL;
  const expectedHost = String(env[DEMO_DATABASE_HOST_ENV_VAR] ?? '').trim().toLowerCase();
  if (!connectionString || databaseHostOf(connectionString) !== expectedHost) {
    return { problems: [`The connection would not go to the host named by ${DEMO_DATABASE_HOST_ENV_VAR}`] };
  }
  const client: DemoLockConnection = phases.connect
    ? phases.connect(connectionString)
    : new ((await import('pg')).default.Client)({ connectionString, connectionTimeoutMillis: 10_000 });
  // A connection that drops must end this command with a message, not crash it.
  client.on('error', () => {});
  return { client };
}

const close = (client: DemoLockConnection) =>
  Promise.race([client.end().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);

/**
 * The open holds, as lines a person can read. Reads only; no lock.
 * Run IDs, builds, states and times only.
 */
export async function demoMigrationHoldStatus(env: NodeJS.ProcessEnv, phases: DemoHoldReleasePhases = {}): Promise<{ lines: string[]; problems: string[] }> {
  const opened = await open(env, phases);
  if ('problems' in opened) return { lines: [], problems: opened.problems };
  const { client } = opened;
  try {
    await client.connect();
    const present = (await client.query(`SELECT to_regclass('${DEMO_MIGRATION_HOLD_TABLE}') IS NOT NULL AS present`)).rows[0]?.present;
    if (present !== true) {
      const state = (await client.query(`SELECT to_regclass('${DEMO_MIGRATION_STATE_TABLE}') IS NOT NULL AS present`)).rows[0]?.present;
      return { lines: [state === true ? 'No hold table. The migration record exists: a run recorded as in progress is blocked, and is adopted with --adopt-legacy-run (docs/demo-migration-hold.md).' : 'No hold table and no migration record: no migration has run here.'], problems: [] };
    }
    const { rows } = await client.query(
      `SELECT run_id::text AS run_id, release_sha, state, ${HELD_AT_SQL} AS held_at, released_at::text AS released_at, released_by
         FROM ${DEMO_MIGRATION_HOLD_TABLE} ORDER BY held_at DESC LIMIT 10`,
    );
    return { lines: rows.map((r) => `${r.state}\trun ${r.run_id}\tbuild ${r.release_sha}\theld ${r.held_at}${r.released_at ? `\treleased ${r.released_at} by ${r.released_by}` : ''}`), problems: [] };
  } catch {
    return { lines: [], problems: ['The hold record could not be read'] };
  } finally {
    await close(client);
  }
}

const refused = (reason: string) => [`not released: ${reason}`];

/** Returns the reasons nothing was released. Empty means the hold was released. */
export async function releaseDemoMigrationHold(
  env: NodeJS.ProcessEnv,
  request: DemoHoldReleaseRequest,
  phases: DemoHoldReleasePhases = {},
): Promise<string[]> {
  // Everything that can be decided without the database is decided first, so a disabled or unauthorized release never connects.
  if (!isDemoMigrationRunId(request.runId)) return ['--run must be the run ID of the hold, as --hold-status shows it'];
  const authorities = phases.authorities ?? DEMO_HOLD_RELEASE_AUTHORITIES;
  const attestation = verifyDemoHoldAttestation(request.attestation, authorities, (phases.now ?? (() => new Date()))());
  if (!attestation.ok) return refused(attestation.problem);
  const { claims } = attestation;
  if (claims.runId !== request.runId) return refused('the attestation is for a different hold');

  const opened = await open(env, phases);
  if ('problems' in opened) return opened.problems;
  const { client } = opened;
  const reads = Math.max(2, phases.settleReads ?? 3);
  const gapMs = Math.max(1, phases.settleGapMs ?? 5_000);
  try {
    await client.connect();
    // Release and migration start take the same lock first: neither can happen while the other does.
    if (!(await takeDemoMigrationLock((text) => client.query(text)))) {
      return refused('a migration holds the database lock right now');
    }
    const hasTable = (await client.query(`SELECT to_regclass('${DEMO_MIGRATION_HOLD_TABLE}') IS NOT NULL AS present`)).rows[0]?.present;
    if (hasTable !== true) return refused('there is no hold record. A run from before holds existed must first be adopted with --adopt-legacy-run');

    const { rows } = await client.query(
      `SELECT run_id::text AS run_id, release_sha, state, ${HELD_AT_SQL} AS held_at FROM ${DEMO_MIGRATION_HOLD_TABLE} WHERE run_id = '${request.runId}'`,
    );
    if (!(rows.length === 1 && rows[0].state === 'held')) return refused('no open hold has that run ID');
    // The attestation is for this hold, this build and this moment, as the database records them.
    if (rows[0].release_sha !== claims.build) return refused('the attestation is for a different build than the hold');
    if (rows[0].held_at !== claims.heldAt) return refused('the attestation was made for a different hold of that run');

    // Extra reasons to refuse. None of these is a reason to release.
    for (let read = 0; read < reads; read++) {
      if (read > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
      if ((await otherSessionsOfThisLogin((text) => client.query(text))) !== 0) {
        return refused('another session of the migration login is connected. Find out what it is and let it end; this command does not end it');
      }
    }
    const prepared = (await client.query(`SELECT count(*)::int AS prepared FROM pg_prepared_xacts WHERE database = current_database()`)).rows[0]?.prepared;
    if (prepared !== 0) return refused('a prepared transaction exists, or the check could not be made');

    const done = await client.query(
      `UPDATE ${DEMO_MIGRATION_HOLD_TABLE}
          SET state = 'released', released_at = now(), released_by = '${attestation.holder} (${claims.keyId})',
              release_note = '${claims.reconciliation}', release_key_id = '${claims.keyId}', release_attestation_sha256 = '${attestation.digest}'
        WHERE run_id = '${request.runId}' AND release_sha = '${claims.build}' AND state = 'held'
          AND ${HELD_AT_SQL} = '${claims.heldAt}' AND ${DEMO_MIGRATION_LOCK_HELD_SQL}
        RETURNING 1 AS done`,
    );
    return done.rows.length === 1 ? [] : refused('the hold changed, or the lock was lost, while it was being released');
  } catch {
    return refused('the database could not be checked');
  } finally {
    await close(client);
  }
}

/**
 * Adopts a run from before holds existed into a hold. Returns the reasons
 * nothing was adopted; empty means the hold now stands. Changes no state,
 * deletes nothing, and enables no retry: it is the same block a hold is.
 */
export async function adoptLegacyDemoMigrationRun(
  env: NodeJS.ProcessEnv,
  request: { runId: string },
  phases: DemoHoldReleasePhases = {},
): Promise<string[]> {
  if (!isDemoMigrationRunId(request.runId)) return ['--run must be the run ID recorded in the migration record'];
  const opened = await open(env, phases);
  if ('problems' in opened) return opened.problems;
  const { client } = opened;
  try {
    await client.connect();
    if (!(await takeDemoMigrationLock((text) => client.query(text)))) return ['not adopted: a migration holds the database lock right now'];
    const state = (await client.query(`SELECT to_regclass('${DEMO_MIGRATION_STATE_TABLE}') IS NOT NULL AS present`)).rows[0]?.present;
    if (state !== true) return ['not adopted: there is no migration record'];
    const record = await client.query(`SELECT status, run_id::text AS run_id FROM ${DEMO_MIGRATION_STATE_TABLE}`);
    if (!(record.rows.length === 1 && record.rows[0].status === 'in_progress' && record.rows[0].run_id === request.runId)) {
      return ['not adopted: the migration record is not "in progress" under that run ID'];
    }
    const hasTable = (await client.query(`SELECT to_regclass('${DEMO_MIGRATION_HOLD_TABLE}') IS NOT NULL AS present`)).rows[0]?.present;
    if (typeof hasTable !== 'boolean') return ['not adopted: the hold record could not be read'];
    if (hasTable) {
      const existing = await client.query(`SELECT state FROM ${DEMO_MIGRATION_HOLD_TABLE} WHERE run_id = '${request.runId}' OR state <> 'released'`);
      if (existing.rows.length > 0) return ['not adopted: a hold already exists for that run, or another hold is open'];
    }
    // One transaction: a hold table that exists but is empty must never be left behind without its row.
    await client.query('BEGIN');
    try {
      for (const statement of DEMO_MIGRATION_HOLD_DDL) await client.query(statement);
      await client.query(`INSERT INTO ${DEMO_MIGRATION_HOLD_TABLE} (run_id, release_sha, state) VALUES ('${request.runId}', '${DEMO_LEGACY_HOLD_BUILD}', 'held')`);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
    return [];
  } catch {
    return ['not adopted: the database could not be checked'];
  } finally {
    await close(client);
  }
}
