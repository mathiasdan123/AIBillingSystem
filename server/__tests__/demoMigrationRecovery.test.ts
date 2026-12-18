/**
 * Demo migration recovery, with the database lock, the schema push and the
 * health answer all simulated. No database, no process, no network.
 *
 *   - a retry hold is recorded before anything else is written, survives the
 *     lock, the session and the process, and only a clean end or an
 *     authorized operator releases it;
 *   - the lock is watched for the whole run, not read once at the end;
 *   - losing it stops the work, records no success, and an uncertain stop is
 *     marked as such and exits differently;
 *   - an earlier success never reopens traffic; only a clean, finished run
 *     for the build that is running does.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

type Record_ = { status: 'in_progress' | 'complete'; run_id: string; fingerprint: string | null; digest: string | null };
type Hold = { run_id: string; release: string; state: 'held' | 'released'; heldAt?: string; by?: string; note?: string; keyId?: string; digest?: string };
let heldClock = 0;
const nextHeldAt = () => `2026-12-14T10:00:${String(++heldClock % 60).padStart(2, '0')}.000000Z`;
interface Store {
  /** The migration record's table exists but holds no row. */
  emptyRecord?: boolean;
  /** The connection that holds the migration lock right now. */
  lockOwner: object | null;
  record: Record_ | null;
  /** null: the hold table does not exist. */
  holds: Hold[] | null;
  completeAttempts: number;
  statements: string[];
  /** Statement texts that must fail, as the database would refuse them. */
  failing: RegExp[];
  /** How many statements that would end a session or a transaction were sent. Must stay 0. */
  killStatements: number;
}
const newStore = (): Store => ({ lockOwner: null, record: null, holds: null, completeAttempts: 0, statements: [], failing: [], killStatements: 0 });
const RUN = '3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b';

/** A stand-in for the one connection that holds the lock. */
class FakeConnection {
  lockHeld = true;
  /** The lock cannot be taken: something else holds it. */
  lockTaken = false;
  ended = false;
  hangLockChecks = false;
  strays = 0;
  /** Answers for the next session reads, in order; then `strays`. */
  straySequence: number[] = [];
  prepared = 0;
  /** Runs before each statement is processed. Lets a test do something at an exact moment. */
  onQuery?: (text: string) => Promise<void> | void;
  private listeners: Record<string, Array<() => void>> = {};
  constructor(private store: Store) {}
  async connect() {}
  /** Whether this session still holds the lock, as the database would say. */
  holdsLock() { return this.lockHeld && this.store.lockOwner === this; }
  on(event: string, listener: () => void) { (this.listeners[event] ??= []).push(listener); }
  emit(event: 'error' | 'end') { this.ended = true; this.lockHeld = false; if (this.store.lockOwner === this) this.store.lockOwner = null; (this.listeners[event] ?? []).forEach((l) => l()); }
  async end() { this.ended = true; if (this.store.lockOwner === this) this.store.lockOwner = null; }
  async query(text: string): Promise<{ rows: Array<Record<string, unknown>> }> {
    if (this.ended) throw new Error('connection closed');
    const s = this.store;
    await this.onQuery?.(text);
    s.statements.push(text);
    if (/pg_terminate_backend|pg_cancel_backend|ROLLBACK PREPARED|COMMIT PREPARED/.test(text)) s.killStatements++;
    if (s.failing.some((pattern) => pattern.test(text))) throw new Error('refused');
    const runId = /run_id = '([0-9a-f-]{36})'/.exec(text)?.[1] ?? /'([0-9a-f-]{36})'/.exec(text)?.[1];
    if (/pg_try_advisory_lock/.test(text)) {
      const free = !this.lockTaken && (s.lockOwner === null || s.lockOwner === this);
      if (free) s.lockOwner = this;
      return { rows: [{ locked: free }] };
    }
    if (/AS held(?!_at)/.test(text)) {
      if (this.hangLockChecks) return new Promise(() => {});
      return { rows: [{ held: this.holdsLock() }] };
    }
    if (/pg_stat_activity/.test(text)) return { rows: [{ others: this.straySequence.length > 0 ? this.straySequence.shift() : this.strays }] };
    if (/pg_prepared_xacts/.test(text)) return { rows: [{ prepared: this.prepared }] };
    if (/non_demo/.test(text)) return { rows: [{ non_demo: 0 }] };

    // --- the retry hold table ---
    if (/to_regclass\('demo_ops\.migration_holds'\)/.test(text)) return { rows: [{ present: s.holds !== null }] };
    if (/CREATE TABLE IF NOT EXISTS demo_ops\.migration_holds/.test(text)) { s.holds ??= []; return { rows: [] }; }
    if (/INSERT INTO demo_ops\.migration_holds/.test(text)) {
      if (!s.holds) throw new Error('relation does not exist');
      const state = /'(held|released)'/.exec(text.split('VALUES')[1] ?? '')?.[1] as 'held' | 'released';
      // The partial unique index: never two open holds.
      if (state === 'held' && s.holds.some((h) => h.state === 'held')) throw new Error('duplicate key');
      s.holds.push({ run_id: runId!, release: /VALUES \('[^']+', '([^']+)'/.exec(text)![1], state, heldAt: nextHeldAt() });
      if (state === 'released') { const h = s.holds[s.holds.length - 1]; h.by = /'(?:released)', now\(\), '([^']+)'/.exec(text)?.[1]; }
      return { rows: [] };
    }
    if (/count\(\*\) FILTER/.test(text)) {
      const open = (s.holds ?? []).filter((h) => h.state !== 'released').length;
      const mine = (s.holds ?? []).filter((h) => h.state === 'held' && h.run_id === runId).length;
      return { rows: [{ open, mine }] };
    }
    if (/count\(\*\)::int AS open FROM demo_ops\.migration_holds/.test(text)) {
      if (!s.holds) throw new Error('relation does not exist');
      return { rows: [{ open: s.holds.filter((h) => h.state !== 'released').length }] };
    }
    if (/SELECT run_id::text AS run_id, release_sha FROM demo_ops\.migration_holds/.test(text)) {
      return { rows: (s.holds ?? []).filter((h) => h.state !== 'released').map((h) => ({ run_id: h.run_id, release_sha: h.release })) };
    }
    if (/SELECT state FROM demo_ops\.migration_holds/.test(text)) {
      const orOpen = /OR state <> 'released'/.test(text);
      return { rows: (s.holds ?? []).filter((h) => h.run_id === runId || (orOpen && h.state !== 'released')).map((h) => ({ state: h.state })) };
    }
    if (/count\(\*\)::int AS holds FROM demo_ops\.migration_holds/.test(text)) return { rows: [{ holds: (s.holds ?? []).length }] };
    if (/SELECT run_id::text AS run_id, release_sha, state, to_char/.test(text)) {
      return { rows: (s.holds ?? []).filter((h) => h.run_id === runId).map((h) => ({ run_id: h.run_id, release_sha: h.release, state: h.state, held_at: h.heldAt })) };
    }
    if (/UPDATE demo_ops\.migration_holds/.test(text)) {
      const hold = (s.holds ?? []).find((h) => h.run_id === runId && h.state === 'held');
      // The real statement names the lock, and for a finished run the recorded success, in its own WHERE clause.
      if (!hold || !/pg_locks/.test(text) || !this.holdsLock()) return { rows: [] };
      if (/status = 'complete'/.test(text) && !(s.record?.status === 'complete' && s.record.run_id === runId)) return { rows: [] };
      // An operator's release also names the build and the moment the hold was recorded.
      const build = /release_sha = '([^']+)'/.exec(text)?.[1];
      const at = /= '(\d{4}-[^']+Z)'/.exec(text)?.[1];
      if (build !== undefined && build !== hold.release) return { rows: [] };
      if (at !== undefined && at !== hold.heldAt) return { rows: [] };
      hold.state = 'released';
      hold.by = /released_by = '([^']+)'/.exec(text)![1];
      hold.note = /release_note = '([^']+)'/.exec(text)![1];
      hold.keyId = /release_key_id = '([^']+)'/.exec(text)?.[1];
      hold.digest = /release_attestation_sha256 = '([^']+)'/.exec(text)?.[1];
      return { rows: [{ done: 1 }] };
    }

    // --- the migration record ---
    if (/to_regclass\('demo_ops\.migration_state'\)/.test(text) || /to_regclass/.test(text)) return { rows: [{ present: s.record !== null || s.emptyRecord === true }] };
    if (/SET status = 'complete'/.test(text)) {
      s.completeAttempts++;
      if (!/pg_locks/.test(text) || !this.holdsLock() || !s.record || s.record.status !== 'in_progress' || s.record.run_id !== runId) return { rows: [] };
      s.record = { status: 'complete', run_id: s.record.run_id, fingerprint: /fingerprint = '([0-9a-f]{64})'/.exec(text)![1], digest: 'a'.repeat(64) };
      return { rows: [{ done: 1 }] };
    }
    if (/migration_state SET status = 'in_progress'/.test(text)) {
      if (s.record) s.record = { status: 'in_progress', run_id: runId!, fingerprint: null, digest: null };
      return { rows: [] };
    }
    if (/INSERT INTO demo_ops\.migration_state/.test(text)) {
      s.record = { status: 'in_progress', run_id: runId!, fingerprint: null, digest: null };
      return { rows: [] };
    }
    if (/SELECT status FROM demo_ops\.migration_state/.test(text)) return { rows: s.record ? [{ status: s.record.status }] : [] };
    if (/SELECT status, run_id::text/.test(text)) return { rows: s.record ? [{ status: s.record.status, run_id: s.record.run_id }] : [] };
    if (/SELECT status, fingerprint, catalog_digest/.test(text)) {
      return { rows: s.record ? [{ status: s.record.status, fingerprint: s.record.fingerprint, catalog_digest: s.record.digest }] : [] };
    }
    if (/AS digest/.test(text)) return { rows: [{ digest: 'a'.repeat(64) }] };
    return { rows: [] };
  }
}

const env = (): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  DEMO_ENVIRONMENT: 'true',
  DEMO_DATABASE_HOST: 'demo-db.example.test',
  DATABASE_URL: 'postgres://migrator:x@demo-db.example.test/demo',
  APP_URL: 'https://demo.example.test',
  ALLOWED_ORIGINS: 'https://demo.example.test',
  AI_PROVIDER: 'bedrock',
  RELEASE_SHA: process.env.RELEASE_SHA,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const untilAborted = (signal: AbortSignal) => new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

const load = async () => {
  const demo = await import('../services/demoEnvironment');
  const grants = await import('../services/demoRuntimeGrants');
  return { ...demo, ...grants };
};

import { generateKeyPairSync } from 'node:crypto';

/** The approver's key pair, made for the test. The private half never touches the "runner" side below. */
const approver = generateKeyPairSync('ed25519');
const privatePem = approver.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const publicPem = approver.publicKey.export({ type: 'spki', format: 'pem' }) as string;
const AUTHORITIES = [{ keyId: 'approver-1', holder: 'Release Approver', publicKeyPem: publicPem }];
const RECONCILED = 'Reconciled committed tables against the schema and seed counts';

/** What the approver signs for one hold, read off the hold's own row. */
const attestFor = async (store: Store, runId: string, over: Record<string, unknown> = {}, key: string = privatePem, now?: Date) => {
  const { createDemoHoldAttestation } = await import('../services/demoHoldReleaseAuthority');
  const hold = store.holds!.find((h) => h.run_id === runId)!;
  return createDemoHoldAttestation(
    key,
    { runId, build: hold.release, heldAt: hold.heldAt!, keyId: 'approver-1', reconciliation: RECONCILED, validForMs: 60 * 60_000, ...over } as any,
    now,
  );
};

/** An operator releasing a hold, against the same simulated database. By default the attestation is a good one. */
const release = async (store: Store, runId: string, over: { attestation?: string; authorities?: unknown; now?: Date } = {}, conn: FakeConnection = new FakeConnection(store)) => {
  const { releaseDemoMigrationHold } = await import('../services/demoMigrationHold');
  return releaseDemoMigrationHold(
    env(),
    { runId, attestation: over.attestation ?? (await attestFor(store, runId)) },
    { connect: () => conn as any, authorities: (over.authorities ?? AUTHORITIES) as any, now: over.now ? () => over.now! : undefined, settleReads: 3, settleGapMs: 2 },
  );
};

/** The run, with the fake in place of the real connection and quick lock checks. */
const run = async (conn: FakeConnection, phases: Record<string, unknown>) => {
  const { runGuardedDemoMigration } = await load();
  return runGuardedDemoMigration(env(), {
    pushArgs: ['--force'],
    connect: () => conn as any,
    lockCheckIntervalMs: 15,
    lockCheckTimeoutMs: 40,
    ...phases,
  } as any);
};

/** A last step that records success the way the real one does. */
const recordingFinalize = (seen?: { recorded?: boolean }) => async (query: any, runId: string) => {
  const { recordDemoMigrationComplete } = await load();
  const done = await recordDemoMigrationComplete(query, runId);
  if (seen) seen.recorded = done;
  return done ? [] : ['not recorded'];
};

describe('normal completion', () => {
  it('a run that keeps its lock records success, for its own run, and a gate on the same build then opens', async () => {
    vi.stubEnv('RELEASE_SHA', 'a'.repeat(40));
    const store = newStore();
    const conn = new FakeConnection(store);
    const seen: { recorded?: boolean } = {};
    const problems = await run(conn, {
      push: async (_env: unknown, _args: unknown, control: { signal: AbortSignal }) => { await sleep(60); return control.signal.aborted ? 1 : 0; },
      finalize: recordingFinalize(seen),
    });
    expect(problems).toEqual([]);
    expect(seen.recorded).toBe(true);
    expect(store.record?.status).toBe('complete');
    expect(conn.ended).toBe(true);

    const { demoMigrationProofProblems } = await load();
    expect(await demoMigrationProofProblems((text) => new FakeConnection(store).query(text))).toEqual([]);
  });
});

describe('lock loss', () => {
  it('lost while the push runs: the push is told to stop, nothing is recorded, and the last step never starts', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    const events: string[] = [];
    const problems = await run(conn, {
      push: async (_e: unknown, _a: unknown, control: { signal: AbortSignal }) => {
        setTimeout(() => { conn.lockHeld = false; }, 40); // the database stops reporting the lock as held
        await untilAborted(control.signal);
        events.push('push stopped');
        return 1;
      },
      finalize: async () => { events.push('finalize'); return []; },
    });
    expect(problems[0]).toMatch(/lost its hold on the database/);
    expect(problems[problems.length - 1]).toMatch(/retry hold for this run is still in place/);
    expect(events).toEqual(['push stopped']);
    expect(store.completeAttempts).toBe(0);
    expect(store.record?.status).toBe('in_progress');
  });

  it('a push that finishes with exit 0 after the lock went still does not count', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    const finalize = vi.fn(async () => []);
    const problems = await run(conn, {
      push: async (_e: unknown, _a: unknown, control: { signal: AbortSignal }) => {
        conn.lockHeld = false;
        await untilAborted(control.signal);
        return 0; // an unaware push reports success
      },
      finalize,
    });
    expect(problems[0]).toMatch(/lost its hold/);
    expect(finalize).not.toHaveBeenCalled();
    expect(store.record?.status).toBe('in_progress');
  });

  it('the connection ending counts at once, without waiting for the next check', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    const started = Date.now();
    const problems = await run(conn, {
      lockCheckIntervalMs: 5_000,
      push: async (_e: unknown, _a: unknown, control: { signal: AbortSignal }) => {
        setTimeout(() => conn.emit('end'), 20);
        await untilAborted(control.signal);
        return 1;
      },
    });
    expect(problems[0]).toMatch(/lost its hold/);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(store.record?.status).toBe('in_progress');
  });

  it('a lock check that gets no answer in time counts as lost', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    const problems = await run(conn, {
      push: async (_e: unknown, _a: unknown, control: { signal: AbortSignal }) => {
        conn.hangLockChecks = true;
        await untilAborted(control.signal);
        return 1;
      },
    });
    expect(problems[0]).toMatch(/lost its hold/);
    expect(store.completeAttempts).toBe(0);
  });

  it('lost during the last step: the step is abandoned, and the success write is refused by the lock condition itself', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    let lateWrite: boolean | undefined;
    const { recordDemoMigrationComplete } = await load();
    const problems = await run(conn, {
      push: async () => 0,
      finalize: async (query: any, runId: string, control: { signal: AbortSignal }) => {
        conn.lockHeld = false; // the database no longer shows the lock...
        await untilAborted(control.signal);
        // ...and a write that got through anyway is still refused: the statement names the lock.
        const otherSession = new FakeConnection(store); // a session that does not hold the lock
        otherSession.lockHeld = false;
        lateWrite = await recordDemoMigrationComplete((text) => otherSession.query(text) as any, runId);
        return [];
      },
    });
    expect(problems[0]).toMatch(/lost its hold/);
    await sleep(30); // the abandoned step carries on after the run has returned
    expect(lateWrite).toBe(false);
    expect(store.record?.status).toBe('in_progress');
  });
});

describe('uncertain shutdown, and retries', () => {
  it('a push that cannot be shown to have stopped is UNCERTAIN, exits 75, and records nothing', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    const { demoMigrationExitCode, DEMO_MIGRATION_UNCERTAIN_PREFIX } = await load();
    const problems = await run(conn, {
      push: async (_e: unknown, _a: unknown, control: { signal: AbortSignal }) => {
        conn.lockHeld = false;
        await untilAborted(control.signal);
        return 'uncertain';
      },
    });
    expect(problems).toHaveLength(2); // the uncertain stop, then the note that the hold stays
    expect(problems[0].startsWith(DEMO_MIGRATION_UNCERTAIN_PREFIX)).toBe(true);
    expect(demoMigrationExitCode(problems)).toBe(75);
    expect(demoMigrationExitCode(['Demo environment: the schema push failed (exit 1). The migration is not complete'])).toBe(1);
    expect(store.record?.status).toBe('in_progress');
    expect(store.completeAttempts).toBe(0);
  });

  it('a retry does not start while another session of the migration login is still connected', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    conn.strays = 1;
    const push = vi.fn(async () => 0);
    const problems = await run(conn, { push });
    expect(problems[0]).toMatch(/still connected/);
    expect(push).not.toHaveBeenCalled();
    expect(store.record).toBeNull(); // nothing was changed or recorded
  });

  it('an unreadable answer from that check is read as "there are some"', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    const { otherSessionsOfThisLogin } = await load();
    expect(await otherSessionsOfThisLogin(async () => ({ rows: [{ others: null }] }))).toBe(1);
    expect(await otherSessionsOfThisLogin(async () => ({ rows: [] }))).toBe(1);
    expect(await otherSessionsOfThisLogin(async () => ({ rows: [{ others: 0 }] }))).toBe(0);
    void conn;
  });

  it('the lock watch stops with the run: no check is sent after it returns', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    await run(conn, { push: async () => 0, finalize: async () => [] });
    const before = store.statements.length;
    await sleep(80);
    expect(store.statements.length).toBe(before);
  });
});

describe('stale success never reopens traffic; a clean retry on a healthy build does', () => {
  const gateFor = async (store: Store, release: string | undefined, extra: Record<string, unknown> = {}) => {
    vi.stubEnv('RELEASE_SHA', release ?? '');
    const { createDemoTrafficGate } = await import('../services/demoTrafficGate');
    const { demoMigrationProofProblems } = await load();
    let clock = 0;
    const gate = createDemoTrafficGate({
      release: () => release,
      check: () => demoMigrationProofProblems((text) => new FakeConnection(store).query(text)),
      ttlMs: 1_000,
      now: () => clock,
      ...extra,
    });
    return { gate, advance: (ms: number) => { clock += ms; } };
  };
  const finished = async (store: Store, release: string) => {
    vi.stubEnv('RELEASE_SHA', release);
    const problems = await run(new FakeConnection(store), { push: async () => 0, finalize: recordingFinalize() });
    expect(problems).toEqual([]);
  };
  const OLD = 'a'.repeat(40);
  const NEW = 'b'.repeat(40);

  it('an earlier success is withdrawn the moment a new run starts, and stays withdrawn when that run fails', async () => {
    const store = newStore();
    await finished(store, OLD);
    expect(store.record?.status).toBe('complete');
    vi.stubEnv('RELEASE_SHA', NEW);
    const conn = new FakeConnection(store);
    const problems = await run(conn, { push: async () => { conn.lockHeld = false; await sleep(60); return 1; } });
    expect(problems.length).toBeGreaterThan(0);
    expect(store.record).toMatchObject({ status: 'in_progress', fingerprint: null });
  });

  it('closed for every unknown: no record, in progress, another build, unreadable, silent, or a build that does not know itself', async () => {
    const store = newStore();
    expect((await (await gateFor(store, NEW)).gate.state())).toBe('closed'); // no record

    store.record = { status: 'in_progress', run_id: '3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b', fingerprint: null, digest: null };
    expect((await (await gateFor(store, NEW)).gate.state())).toBe('closed'); // in progress

    const done = newStore();
    await finished(done, OLD);
    expect((await (await gateFor(done, OLD)).gate.state())).toBe('open'); // the build that was migrated
    expect((await (await gateFor(done, NEW)).gate.state())).toBe('closed'); // an earlier success is for another build
    expect((await (await gateFor(done, undefined)).gate.state())).toBe('closed'); // does not know its release
    expect((await (await gateFor(done, 'unknown')).gate.state())).toBe('closed');

    expect((await (await gateFor(done, OLD, { check: async () => { throw new Error('x'); } })).gate.state())).toBe('closed'); // unreadable
    expect((await (await gateFor(done, OLD, { check: () => new Promise(() => {}), timeoutMs: 30 })).gate.state())).toBe('closed'); // silent
  });

  it('an older task that is still healthy is closed once the record is for the newer build, and a failed newer run keeps both closed', async () => {
    const store = newStore();
    await finished(store, OLD);
    const { gate: oldTask, advance } = await gateFor(store, OLD);
    expect(await oldTask.state()).toBe('open');

    // A new run for NEW starts: the success for OLD is withdrawn, and the old task, healthy as it is, closes.
    vi.stubEnv('RELEASE_SHA', NEW);
    const conn = new FakeConnection(store);
    await run(conn, { push: async () => { conn.lockHeld = false; await sleep(60); return 1; } });
    advance(2_000);
    expect(await oldTask.state()).toBe('closed');
    expect((await (await gateFor(store, NEW)).gate.state())).toBe('closed');
  });

  it('after an operator releases the hold and a clean retry finishes, only the build that was migrated opens; the older one stays closed', async () => {
    const store = newStore();
    await finished(store, OLD);
    // first attempt for NEW: uncertain
    vi.stubEnv('RELEASE_SHA', NEW);
    const first = new FakeConnection(store);
    const failed = await run(first, { push: async (_e: unknown, _a: unknown, c: { signal: AbortSignal }) => { first.lockHeld = false; await untilAborted(c.signal); return 'uncertain'; } });
    expect(failed[0]).toMatch(/UNCERTAIN/);
    const { gate: newTask, advance } = await gateFor(store, NEW);
    expect(await newTask.state()).toBe('closed');

    // the retry is refused outright until an operator has released the hold
    const refused = await run(new FakeConnection(store), { push: vi.fn(async () => 0) });
    expect(refused[0]).toMatch(/HELD/);
    expect(await release(store, store.holds![store.holds!.length - 1].run_id)).toEqual([]);

    // the retry, with nothing of the first left running, finishes
    await finished(store, NEW);
    advance(2_000);
    expect(await newTask.state()).toBe('open');
    expect((await (await gateFor(store, OLD)).gate.state())).toBe('closed');
  });

  it('the middleware answers 503 on API paths while closed, lets health through, and does nothing outside the demo environment', async () => {
    const { demoTrafficGateMiddleware } = await import('../services/demoTrafficGate');
    const closed = { state: async () => 'closed' as const };
    const open = { state: async () => 'open' as const };
    const call = async (gate: any, path: string, isDemo: boolean) => {
      const res: any = { statusCode: 200, headers: {} as Record<string, string>, setHeader(k: string, v: string) { this.headers[k] = v; }, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
      let passed = false;
      await demoTrafficGateMiddleware(gate, () => isDemo)({ path } as any, res, () => { passed = true; });
      return { passed, status: res.statusCode, body: res.body };
    };
    expect(await call(closed, '/patients', true)).toEqual({ passed: false, status: 503, body: { error: 'demo_unavailable' } });
    expect(await call(closed, '/health', true)).toMatchObject({ passed: true });
    expect(await call(closed, '/release', true)).toMatchObject({ passed: true });
    expect(await call(open, '/patients', true)).toMatchObject({ passed: true });
    expect(await call(closed, '/patients', false)).toMatchObject({ passed: true }); // production: untouched
  });
});

// ---------------------------------------------------------------------------
// The retry hold
// ---------------------------------------------------------------------------

const writesOf = (store: Store) => store.statements.filter((t) => /^\s*(INSERT|UPDATE|CREATE|ALTER|DROP|GRANT|REVOKE|DELETE)/i.test(t));
const A = 'a'.repeat(40);

describe('the retry hold is recorded before anything else is written', () => {
  it('it is the first write, for this run and this build, and is already in place when the push and the last step run', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const store = newStore();
    const seen: { push?: Hold[]; last?: Hold[] } = {};
    const problems = await run(new FakeConnection(store), {
      push: async () => { seen.push = JSON.parse(JSON.stringify(store.holds)); return 0; },
      finalize: async (query: any, runId: string) => {
        seen.last = JSON.parse(JSON.stringify(store.holds));
        const { recordDemoMigrationComplete } = await load();
        return (await recordDemoMigrationComplete(query, runId)) ? [] : ['not recorded'];
      },
    });
    expect(problems).toEqual([]);

    // Order of every write the run sent: the hold's own table and row first.
    const writes = writesOf(store);
    expect(writes[0]).toMatch(/CREATE SCHEMA IF NOT EXISTS demo_ops/);
    const holdInsert = writes.findIndex((t) => /INSERT INTO demo_ops\.migration_holds/.test(t));
    const firstOther = writes.findIndex((t) => /migration_state|reset_runs|ai_daily_usage/.test(t));
    expect(holdInsert).toBeGreaterThan(-1);
    expect(firstOther).toBeGreaterThan(holdInsert);
    // Nothing but the hold's own statements came before it.
    expect(writes.slice(0, holdInsert).every((t) => /migration_holds|CREATE SCHEMA IF NOT EXISTS demo_ops/.test(t))).toBe(true);

    // Tied to this run and this build, and open while the push and the last step ran.
    expect(seen.push).toEqual([expect.objectContaining({ state: 'held', release: A })]);
    expect(seen.last).toEqual([expect.objectContaining({ state: 'held', release: A })]);
    expect(seen.push![0].run_id).toBe(store.record!.run_id);
  });

  it('a run that finishes releases its own hold, and only after success is recorded', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const store = newStore();
    expect(await run(new FakeConnection(store), { push: async () => 0, finalize: recordingFinalize() })).toEqual([]);
    expect(store.holds).toEqual([expect.objectContaining({ state: 'released', by: 'migration run' })]);
    const { demoMigrationProofProblems } = await load();
    expect(await demoMigrationProofProblems((t) => new FakeConnection(store).query(t))).toEqual([]);
  });

  it('a last step that returns without recording success cannot release the hold', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const store = newStore();
    const problems = await run(new FakeConnection(store), { push: async () => 0, finalize: async () => [] });
    expect(problems[problems.length - 1]).toMatch(/retry hold for this run is still in place/);
    expect(store.holds).toEqual([expect.objectContaining({ state: 'held' })]);
  });
});

describe('an interrupted or unclear run blocks later runs, with the lock free and no session visible', () => {
  /** What a later run finds: the lock is free and nothing else is connected. It must write nothing and push nothing. */
  const retryIsRefused = async (store: Store) => {
    const before = writesOf(store).length;
    const push = vi.fn(async () => 0);
    const finalize = vi.fn(async () => []);
    const later = new FakeConnection(store); // lockTaken false, strays 0
    const problems = await run(later, { push, finalize });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^Demo environment: HELD/);
    expect(push).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(writesOf(store).length).toBe(before);
    const { demoMigrationExitCode } = await load();
    expect(demoMigrationExitCode(problems)).toBe(76);
  };

  it('lock lost during the push', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const store = newStore();
    const conn = new FakeConnection(store);
    const problems = await run(conn, { push: async (_e: unknown, _a: unknown, c: { signal: AbortSignal }) => { conn.lockHeld = false; await untilAborted(c.signal); return 1; } });
    expect(problems[0]).toMatch(/lost its hold/);
    expect(store.holds).toEqual([expect.objectContaining({ state: 'held', release: A })]);
    await retryIsRefused(store);
  });

  it('connection gone for good: the run cannot even try to release, and the hold is still there', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    await run(conn, { push: async (_e: unknown, _a: unknown, c: { signal: AbortSignal }) => { setTimeout(() => conn.emit('end'), 10); await untilAborted(c.signal); return 1; } });
    expect(store.holds?.[0].state).toBe('held');
    await retryIsRefused(store);
  });

  it('uncertain stop', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    const problems = await run(conn, { push: async (_e: unknown, _a: unknown, c: { signal: AbortSignal }) => { conn.lockHeld = false; await untilAborted(c.signal); return 'uncertain'; } });
    expect(problems[0]).toMatch(/UNCERTAIN/);
    expect(problems[0]).toMatch(/retry hold stays/);
    await retryIsRefused(store);
  });

  it('an unexpected error in the push step, or in the last step (a crash of the work), leaves the hold', async () => {
    for (const phases of [
      { push: async () => { throw new Error('boom'); } },
      { push: async () => 0, finalize: async () => { throw new Error('boom'); } },
      { push: async () => 0, finalize: async () => ['A required schema statement or reference data step failed. The migration is not complete'] },
    ]) {
      const store = newStore();
      const problems = await run(new FakeConnection(store), phases);
      expect(problems.length).toBeGreaterThan(0);
      expect(store.holds).toEqual([expect.objectContaining({ state: 'held' })]);
      await retryIsRefused(store);
    }
  });

  it('a runner that vanished (its process gone, nothing run after the hold): the row alone blocks', async () => {
    const store = newStore();
    store.holds = [{ run_id: RUN, release: A, state: 'held' }];
    store.record = { status: 'in_progress', run_id: RUN, fingerprint: null, digest: null };
    await retryIsRefused(store);
  });

  it('a push that reports failure on its own keeps the hold, with its process gone and no session in sight: neither shows that nothing was committed', async () => {
    for (const result of [1, 2, 127]) {
      const store = newStore();
      const problems = await run(new FakeConnection(store), { push: async () => result });
      expect(problems[0]).toMatch(new RegExp(`schema push failed \\(exit ${result}\\)`));
      expect(store.holds).toEqual([expect.objectContaining({ state: 'held' })]);
      await retryIsRefused(store);
    }
  });

  it('a failure while the run records itself as started, or sets up the demo tables, keeps the hold: a statement that errored may still have committed', async () => {
    for (const failing of [/UPDATE demo_ops\.migration_state|INSERT INTO demo_ops\.migration_state|CREATE TABLE IF NOT EXISTS demo_ops\.migration_state/, /reset_runs/, /ai_daily_usage/]) {
      const store = newStore();
      store.failing = [failing];
      const push = vi.fn(async () => 0);
      const problems = await run(new FakeConnection(store), { push });
      expect(problems.length).toBeGreaterThan(0);
      expect(push).not.toHaveBeenCalled();
      expect(store.holds).toEqual([expect.objectContaining({ state: 'held' })]);
      await retryIsRefused(store);
    }
  });

  it('a stopped push, a quiet session list and an empty process list are never consulted: no session read is sent after a failed push', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    let readsBefore = 0;
    await run(conn, { push: async () => { readsBefore = store.statements.filter((t) => /pg_stat_activity/.test(t)).length; return 1; } });
    expect(store.statements.filter((t) => /pg_stat_activity/.test(t)).length).toBe(readsBefore);
  });
});

describe('an unreadable record keeps a run from writing', () => {
  const refusedWithNothingWritten = async (store: Store, conn = new FakeConnection(store)) => {
    const push = vi.fn(async () => 0);
    const before = writesOf(store).length;
    const problems = await run(conn, { push });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^Demo environment: HELD/);
    expect(push).not.toHaveBeenCalled();
    expect(writesOf(store).length).toBe(before);
  };

  it('the hold record cannot be read', async () => {
    const store = newStore();
    store.holds = [];
    store.failing = [/SELECT run_id::text AS run_id, release_sha/];
    await refusedWithNothingWritten(store);
  });

  it('the existence check itself fails, or answers with something that is not yes or no', async () => {
    const failing = newStore();
    failing.failing = [/to_regclass/];
    await refusedWithNothingWritten(failing);

    const odd = newStore();
    const conn = new FakeConnection(odd);
    const real = conn.query.bind(conn);
    conn.query = async (text: string) => (/to_regclass/.test(text) ? { rows: [{ present: null }] } : real(text));
    await refusedWithNothingWritten(odd, conn);
  });

  it('an earlier run left "in progress" and no hold (from before holds existed), or an empty record', async () => {
    const legacy = newStore();
    legacy.record = { status: 'in_progress', run_id: RUN, fingerprint: null, digest: null };
    await refusedWithNothingWritten(legacy);

    // An empty or unreadable record is no better.
    const empty = newStore();
    empty.record = { status: 'in_progress', run_id: RUN, fingerprint: null, digest: null };
    empty.failing = [/SELECT status, run_id::text AS run_id FROM demo_ops\.migration_state/];
    await refusedWithNothingWritten(empty);
  });

  it('legacy state cannot get past the hold by making the hold table: an empty table, or a released hold for some other run, still blocks', async () => {
    const emptyTable = newStore();
    emptyTable.holds = [];
    emptyTable.record = { status: 'in_progress', run_id: RUN, fingerprint: null, digest: null };
    await refusedWithNothingWritten(emptyTable);

    const otherRun = newStore();
    otherRun.holds = [{ run_id: '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d', release: A, state: 'released', heldAt: nextHeldAt(), by: 'x' }];
    otherRun.record = { status: 'in_progress', run_id: RUN, fingerprint: null, digest: null };
    await refusedWithNothingWritten(otherRun);
  });

  it('an empty migration record is only explained by a hold that was recorded; without one, it blocks', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const bare = newStore();
    bare.emptyRecord = true;
    await refusedWithNothingWritten(bare);
    const emptyHolds = newStore();
    emptyHolds.emptyRecord = true;
    emptyHolds.holds = [];
    await refusedWithNothingWritten(emptyHolds);
    const explained = newStore();
    explained.emptyRecord = true;
    explained.holds = [{ run_id: RUN, release: A, state: 'released', heldAt: nextHeldAt(), by: 'x' }];
    expect(await run(new FakeConnection(explained), { push: async () => 0, finalize: recordingFinalize() })).toEqual([]);
  });

  it('a database last migrated by a finished build, with no hold table yet, is allowed to start', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const store = newStore();
    store.record = { status: 'complete', run_id: RUN, fingerprint: 'f'.repeat(64), digest: 'a'.repeat(64) };
    expect(await run(new FakeConnection(store), { push: async () => 0, finalize: recordingFinalize() })).toEqual([]);
  });

  it('a hold that cannot be recorded stops the run before any other write', async () => {
    const store = newStore();
    store.failing = [/INSERT INTO demo_ops\.migration_holds/];
    const push = vi.fn(async () => 0);
    const problems = await run(new FakeConnection(store), { push });
    expect(problems[0]).toMatch(/retry hold could not be recorded/);
    expect(push).not.toHaveBeenCalled();
    expect(store.record).toBeNull();
    expect(writesOf(store).some((t) => /migration_state|reset_runs|ai_daily_usage/.test(t))).toBe(false);
  });

  it('two open holds cannot exist: a second run that got past the checks is refused by the table itself', async () => {
    const store = newStore();
    store.holds = [{ run_id: RUN, release: A, state: 'held' }];
    const { recordDemoMigrationHold } = await load();
    await expect(recordDemoMigrationHold((t) => new FakeConnection(store).query(t), '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d', A)).rejects.toThrow();
  });
});

describe('a run releases its own hold only after verified success, and a check-only run writes nothing', () => {
  it('a check-only run records no hold and writes nothing at all', async () => {
    const store = newStore();
    expect(await run(new FakeConnection(store), { pushArgs: null })).toEqual([]);
    expect(store.holds).toBeNull();
    expect(store.record).toBeNull();
    expect(writesOf(store)).toEqual([]);
  });

  it('a run that recorded success releases its hold, and only a run whose own success write went through', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const done = newStore();
    expect(await run(new FakeConnection(done), { push: async () => 0, finalize: recordingFinalize() })).toEqual([]);
    expect(done.holds).toEqual([expect.objectContaining({ state: 'released', by: 'migration run' })]);

    // Success reported by the last step but not recorded (the write was refused): nothing is released.
    const notRecorded = newStore();
    const out = await run(new FakeConnection(notRecorded), { push: async () => 0, finalize: async () => [] });
    expect(out[out.length - 1]).toMatch(/retry hold for this run is still in place/);
    expect(notRecorded.holds).toEqual([expect.objectContaining({ state: 'held' })]);

    // Recorded as complete under ANOTHER run's ID: not this run's success, so not released.
    const other = newStore();
    const conn = new FakeConnection(other);
    await run(conn, { push: async () => 0, finalize: async () => { other.record = { status: 'complete', run_id: RUN, fingerprint: 'f'.repeat(64), digest: 'a'.repeat(64) }; return []; } });
    expect(other.holds).toEqual([expect.objectContaining({ state: 'held' })]);
  });

  it('losing the lock after success was recorded cannot release: the statement itself names the lock', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    const problems = await run(conn, {
      push: async () => 0,
      finalize: async (query: any, runId: string) => {
        const { recordDemoMigrationComplete } = await load();
        const ok = await recordDemoMigrationComplete(query, runId);
        conn.lockHeld = false; // gone just after success was written
        return ok ? [] : ['not recorded'];
      },
    });
    expect(problems[problems.length - 1]).toMatch(/retry hold for this run is still in place/);
    expect(store.holds).toEqual([expect.objectContaining({ state: 'held' })]);
  });

  it('never sends a statement that ends a session or a transaction, in any of the above', async () => {
    const store = newStore();
    const conn = new FakeConnection(store);
    await run(conn, { push: async (_e: unknown, _a: unknown, c: { signal: AbortSignal }) => { conn.lockHeld = false; await untilAborted(c.signal); return 'uncertain'; } });
    await run(new FakeConnection(store), { push: async () => 0 });
    expect(store.killStatements).toBe(0);
  });
});

describe('stale success never reopens traffic while a hold is open', () => {
  it('a recorded success for this very build, with a matching fingerprint, is not enough if a hold is open', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const store = newStore();
    expect(await run(new FakeConnection(store), { push: async () => 0, finalize: recordingFinalize() })).toEqual([]);
    const { createDemoTrafficGate } = await import('../services/demoTrafficGate');
    const { demoMigrationProofProblems } = await load();
    const gate = () => createDemoTrafficGate({ release: () => A, check: () => demoMigrationProofProblems((t) => new FakeConnection(store).query(t)), ttlMs: 0 });
    expect(await gate().state()).toBe('open');

    // The next run records its hold and crashes before it withdraws anything: the old success still reads "complete".
    store.holds!.push({ run_id: RUN, release: 'b'.repeat(40), state: 'held' });
    expect(store.record?.status).toBe('complete');
    expect(await gate().state()).toBe('closed');
  });

  it('a hold table that is missing, or unreadable, closes the gate too', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const store = newStore();
    expect(await run(new FakeConnection(store), { push: async () => 0, finalize: recordingFinalize() })).toEqual([]);
    const { demoMigrationProofProblems } = await load();
    const check = () => demoMigrationProofProblems((t) => new FakeConnection(store).query(t));
    expect(await check()).toEqual([]);
    store.failing = [/count\(\*\)::int AS open/];
    expect(await check()).not.toEqual([]);
    store.failing = [];
    store.holds = null;
    expect(await check()).not.toEqual([]);
  });
});

describe('release needs a verified attestation, and ships disabled', () => {
  const held = (): Store => {
    const store = newStore();
    store.holds = [{ run_id: RUN, release: A, state: 'held', heldAt: nextHeldAt() }];
    store.record = { status: 'in_progress', run_id: RUN, fingerprint: null, digest: null };
    return store;
  };
  const stillHeld = (store: Store) => { expect(store.holds![0].state).toBe('held'); expect(store.killStatements).toBe(0); };

  it('ships with no release authority registered, so release is disabled, and touches no database', async () => {
    const { DEMO_HOLD_RELEASE_AUTHORITIES } = await import('../services/demoHoldReleaseAuthority');
    expect(DEMO_HOLD_RELEASE_AUTHORITIES).toEqual([]);
    const { releaseDemoMigrationHold } = await import('../services/demoMigrationHold');
    const store = held();
    const attestation = await attestFor(store, RUN); // a perfectly good signature, but its key is not registered
    const out = await releaseDemoMigrationHold(env(), { runId: RUN, attestation }, { connect: () => new FakeConnection(store) as any });
    expect(out[0]).toMatch(/release is disabled: no release authority is registered/);
    expect(store.statements).toEqual([]);
    stillHeld(store);
  });

  it('the migration login, a typed name and the old confirmation flags are not authority: nothing without a valid signature releases', async () => {
    const store = held();
    for (const attestation of ['', 'Demo Operator', 'a.b', 'x'.repeat(5000)]) {
      const out = await release(store, RUN, { attestation });
      expect(out[0]).toMatch(/^not released: /);
    }
    expect(store.statements).toEqual([]); // refused before the database was contacted
    stillHeld(store);
  });

  it('refuses a signature by an unregistered key, a tampered body, an expired or future-dated token, and one missing a confirmation', async () => {
    const { createDemoHoldAttestation } = await import('../services/demoHoldReleaseAuthority');
    const { sign } = await import('node:crypto');
    const store = held();
    const stranger = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

    const strangerKey = await attestFor(store, RUN, {}, stranger);
    expect((await release(store, RUN, { attestation: strangerKey }))[0]).toMatch(/signature is not valid/);

    const unknownKeyId = await attestFor(store, RUN, { keyId: 'someone-else' });
    expect((await release(store, RUN, { attestation: unknownKeyId }))[0]).toMatch(/not signed by a registered release authority/);

    const good = await attestFor(store, RUN);
    const [body, sig] = good.split('.');
    const edited = Buffer.from(Buffer.from(body, 'base64url').toString().replace('Reconciled', 'Reconcilxd'));
    expect((await release(store, RUN, { attestation: `${edited.toString('base64url')}.${sig}` }))[0]).toMatch(/signature is not valid/);

    const old = await attestFor(store, RUN, {}, privatePem, new Date(Date.now() - 3 * 3_600_000));
    expect((await release(store, RUN, { attestation: old }))[0]).toMatch(/has expired/);
    const future = await attestFor(store, RUN, {}, privatePem, new Date(Date.now() + 3_600_000));
    expect((await release(store, RUN, { attestation: future }))[0]).toMatch(/dated in the future/);

    // Signed with a registered key, but without all three confirmations.
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
    claims.attests = ['writers-cannot-reconnect', 'transactions-settled'];
    const segment = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const partial = `${segment}.${sign(null, Buffer.from(segment), privatePem as any).toString('base64url')}`;
    expect((await release(store, RUN, { attestation: partial }))[0]).toMatch(/all three required confirmations/);
    void createDemoHoldAttestation;

    expect(store.statements).toEqual([]);
    stillHeld(store);
  });

  it('an attestation is for one hold: another run, another build, or another moment of the same run is refused, and so is a replay', async () => {
    const store = held();
    const OTHER = '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d';
    expect((await release(store, OTHER, { attestation: await attestFor(store, RUN) }))[0]).toMatch(/different hold/);
    expect((await release(store, RUN, { attestation: await attestFor(store, RUN, { build: 'c'.repeat(40) }) }))[0]).toMatch(/different build/);
    expect((await release(store, RUN, { attestation: await attestFor(store, RUN, { heldAt: '2026-01-01T00:00:00.000000Z' }) }))[0]).toMatch(/different hold of that run/);
    stillHeld(store);

    const token = await attestFor(store, RUN);
    expect(await release(store, RUN, { attestation: token })).toEqual([]);
    expect((await release(store, RUN, { attestation: token }))[0]).toMatch(/no open hold has that run ID/); // replay
    // The same token cannot release a later hold, even for the same build.
    store.holds!.push({ run_id: OTHER, release: A, state: 'held', heldAt: nextHeldAt() });
    expect((await release(store, OTHER, { attestation: token }))[0]).toMatch(/different hold/);
    expect(store.holds![1].state).toBe('held');
  });

  it('a valid attestation releases exactly that hold and records the signer, the key, the reconciliation and the token digest', async () => {
    vi.stubEnv('RELEASE_SHA', 'b'.repeat(40));
    const store = held();
    expect(await release(store, RUN)).toEqual([]);
    expect(store.holds![0]).toMatchObject({
      state: 'released', by: 'Release Approver (approver-1)', keyId: 'approver-1', note: RECONCILED, digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(store.killStatements).toBe(0);
    // and only now does a retry start
    expect(await run(new FakeConnection(store), { push: async () => 0, finalize: recordingFinalize() })).toEqual([]);
    expect(store.record?.status).toBe('complete');
  });

  it('still refuses, whatever the signature says, when the database shows a lock, a session or a prepared transaction', async () => {
    const running = held();
    const busy = new FakeConnection(running); busy.lockTaken = true;
    expect((await release(running, RUN, {}, busy))[0]).toMatch(/migration holds the database lock/);

    const session = held();
    const withSession = new FakeConnection(session); withSession.straySequence = [0, 0, 1];
    expect((await release(session, RUN, {}, withSession))[0]).toMatch(/another session of the migration login is connected/);

    const prepared = held();
    const withPrepared = new FakeConnection(prepared); withPrepared.prepared = 1;
    expect((await release(prepared, RUN, {}, withPrepared))[0]).toMatch(/prepared transaction/);

    const unreadable = held();
    unreadable.failing = [/pg_stat_activity/];
    expect((await release(unreadable, RUN))[0]).toMatch(/could not be checked/);

    const noTable = newStore(); // nothing to release
    noTable.holds = [{ run_id: RUN, release: A, state: 'held', heldAt: nextHeldAt() }];
    const token = await attestFor(noTable, RUN);
    noTable.holds = null;
    expect((await release(noTable, RUN, { attestation: token }))[0]).toMatch(/no hold record/);

    for (const store of [running, session, prepared, unreadable]) stillHeld(store);
  });
});

describe('release cannot race a migration run', () => {
  const held = (): Store => {
    const store = newStore();
    store.holds = [{ run_id: RUN, release: A, state: 'held', heldAt: nextHeldAt() }];
    store.record = { status: 'in_progress', run_id: RUN, fingerprint: null, digest: null };
    return store;
  };

  it('a release attempted while a run is in progress is refused, and the run is untouched', async () => {
    vi.stubEnv('RELEASE_SHA', A);
    const store = newStore();
    let attempt: string[] | undefined;
    let runId = '';
    const problems = await run(new FakeConnection(store), {
      push: async () => {
        runId = store.holds![0].run_id;
        attempt = await release(store, runId);
        return 0;
      },
      finalize: recordingFinalize(),
    });
    expect(attempt?.[0]).toMatch(/migration holds the database lock/);
    expect(problems).toEqual([]);
    expect(store.record?.status).toBe('complete');
  });

  it('a run that starts while a release is in progress is refused at the lock and writes nothing; the release completes', async () => {
    const store = held();
    const releaser = new FakeConnection(store);
    const token = await attestFor(store, RUN);
    let later: string[] | undefined;
    let writesDuring = -1;
    releaser.onQuery = async (text) => {
      if (/UPDATE demo_ops\.migration_holds/.test(text)) {
        const before = writesOf(store).length;
        later = await run(new FakeConnection(store), { push: vi.fn(async () => 0) });
        writesDuring = writesOf(store).length - before;
      }
    };
    expect(await release(store, RUN, { attestation: token }, releaser)).toEqual([]);
    expect(later?.[0]).toMatch(/another migration is running/);
    expect(writesDuring).toBe(0);
    expect(store.holds).toEqual([expect.objectContaining({ state: 'released' })]);
  });

  it('a lock that is lost between the checks and the release statement releases nothing', async () => {
    const store = held();
    const releaser = new FakeConnection(store);
    const token = await attestFor(store, RUN);
    releaser.onQuery = (text) => { if (/UPDATE demo_ops\.migration_holds/.test(text)) releaser.lockHeld = false; };
    expect((await release(store, RUN, { attestation: token }, releaser))[0]).toMatch(/lock was lost/);
    expect(store.holds![0].state).toBe('held');
  });

  it('a hold that was replaced between the read and the release statement (same run, other moment) releases nothing', async () => {
    const store = held();
    const releaser = new FakeConnection(store);
    const token = await attestFor(store, RUN);
    releaser.onQuery = (text) => { if (/UPDATE demo_ops\.migration_holds/.test(text)) store.holds![0].heldAt = '2026-12-14T11:11:11.000000Z'; };
    expect((await release(store, RUN, { attestation: token }, releaser))[0]).toMatch(/hold changed/);
    expect(store.holds![0].state).toBe('held');
  });
});

describe('older in-progress runs are adopted into a hold, not released or deleted', () => {
  const legacy = (): Store => {
    const store = newStore();
    store.record = { status: 'in_progress', run_id: RUN, fingerprint: null, digest: null };
    return store;
  };
  const adopt = async (store: Store, runId: string, conn: FakeConnection = new FakeConnection(store)) => {
    const { adoptLegacyDemoMigrationRun } = await import('../services/demoMigrationHold');
    return adoptLegacyDemoMigrationRun(env(), { runId }, { connect: () => conn as any });
  };

  it('adopting records a held row for that run, atomically, changes and deletes no state, and enables no retry', async () => {
    const store = legacy();
    const before = JSON.stringify(store.record);
    expect(await adopt(store, RUN)).toEqual([]);
    expect(JSON.stringify(store.record)).toBe(before);
    expect(store.holds).toEqual([expect.objectContaining({ run_id: RUN, state: 'held', release: 'legacy-unknown' })]);
    expect(store.statements.filter((t) => /^(BEGIN|COMMIT|ROLLBACK)$/.test(t.trim()))).toEqual(['BEGIN', 'COMMIT']);
    expect(store.killStatements).toBe(0);
    // still blocked, and nothing written by the retry
    const push = vi.fn(async () => 0);
    const later = await run(new FakeConnection(store), { push });
    expect(later[0]).toMatch(/^Demo environment: HELD/);
    expect(push).not.toHaveBeenCalled();
  });

  it('is refused for the wrong run, for a record that is not in progress, twice, or while a migration holds the lock', async () => {
    const wrong = legacy();
    expect((await adopt(wrong, '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d'))[0]).toMatch(/not "in progress" under that run ID/);
    expect(wrong.holds).toBeNull();

    const finished = newStore();
    finished.record = { status: 'complete', run_id: RUN, fingerprint: 'f'.repeat(64), digest: 'a'.repeat(64) };
    expect((await adopt(finished, RUN))[0]).toMatch(/not "in progress"/);

    const twice = legacy();
    expect(await adopt(twice, RUN)).toEqual([]);
    expect((await adopt(twice, RUN))[0]).toMatch(/already exists/);

    const busy = legacy();
    const conn = new FakeConnection(busy); conn.lockTaken = true;
    expect((await adopt(busy, RUN, conn))[0]).toMatch(/holds the database lock/);
    expect(busy.holds).toBeNull();

    const failing = legacy();
    failing.failing = [/INSERT INTO demo_ops\.migration_holds/];
    expect((await adopt(failing, RUN))[0]).toMatch(/could not be checked/);
    expect(failing.statements.filter((t) => /^(BEGIN|COMMIT|ROLLBACK)$/.test(t.trim()))).toEqual(['BEGIN', 'ROLLBACK']);
  });

  it('the adopted hold is released only by the same signed attestation, bound to the legacy build, and then one clean retry runs', async () => {
    vi.stubEnv('RELEASE_SHA', 'b'.repeat(40));
    const store = legacy();
    await adopt(store, RUN);
    // an attestation naming some real-looking build is for a different hold
    expect((await release(store, RUN, { attestation: await attestFor(store, RUN, { build: 'b'.repeat(40) }) }))[0]).toMatch(/different build/);
    expect((await release(store, RUN, { attestation: '' }))[0]).toMatch(/^not released/);
    expect(store.holds![0].state).toBe('held');
    expect(await release(store, RUN)).toEqual([]);
    expect(await run(new FakeConnection(store), { push: async () => 0, finalize: recordingFinalize() })).toEqual([]);
    expect(store.record?.status).toBe('complete');
  });

  it('an unadopted legacy run cannot be released at all: there is nothing to attest against', async () => {
    const store = legacy();
    store.holds = [{ run_id: RUN, release: 'legacy-unknown', state: 'held', heldAt: nextHeldAt() }];
    const token = await attestFor(store, RUN);
    store.holds = null;
    expect((await release(store, RUN, { attestation: token }))[0]).toMatch(/no hold record/);
    expect(store.record?.status).toBe('in_progress');
  });
});

describe('the schema push group: only members that can still run count', () => {
  const stat = (pid: number, name: string, state: string, pgrp: number) => `${pid} (${name}) ${state} 1 ${pgrp} ${pgrp} 0 -1 0`;
  const makeProc = (rows: Array<[number, string, string, number]>) => {
    const root = mkdtempSync(path.join(tmpdir(), 'fake-proc-'));
    for (const [pid, name, state, pgrp] of rows) {
      mkdirSync(path.join(root, String(pid)));
      writeFileSync(path.join(root, String(pid), 'stat'), stat(pid, name, state, pgrp));
    }
    mkdirSync(path.join(root, 'self')); // not a process id: ignored
    return root;
  };
  const roots: string[] = [];
  afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });
  const proc = (rows: Array<[number, string, string, number]>) => { const r = makeProc(rows); roots.push(r); return r; };

  it('a zombie alone is not alive (an unreaped orphan in a container must not hold the run uncertain)', async () => {
    const { demoProcessGroupHasLiveMember } = await import('../services/demoEnvironment');
    expect(demoProcessGroupHasLiveMember(500, proc([[501, 'esbuild', 'Z', 500]]))).toBe(false);
    expect(demoProcessGroupHasLiveMember(500, proc([[501, 'esbuild', 'X', 500]]))).toBe(false);
  });
  it('a running or sleeping member keeps the group alive, whatever its name looks like', async () => {
    const { demoProcessGroupHasLiveMember } = await import('../services/demoEnvironment');
    expect(demoProcessGroupHasLiveMember(500, proc([[501, 'node', 'S', 500]]))).toBe(true);
    expect(demoProcessGroupHasLiveMember(500, proc([[501, 'a) Z 1 500 (b', 'R', 500]]))).toBe(true);
    expect(demoProcessGroupHasLiveMember(500, proc([[501, 'esbuild', 'Z', 500], [502, 'node', 'D', 500]]))).toBe(true);
  });
  it('members of other groups do not count', async () => {
    const { demoProcessGroupHasLiveMember } = await import('../services/demoEnvironment');
    expect(demoProcessGroupHasLiveMember(500, proc([[601, 'node', 'S', 600]]))).toBe(false);
  });
  it('an unreadable /proc gives no answer, so the stricter signal check decides', async () => {
    const { demoProcessGroupHasLiveMember } = await import('../services/demoEnvironment');
    expect(demoProcessGroupHasLiveMember(500, path.join(tmpdir(), 'no-such-proc-dir'))).toBeUndefined();
    expect(demoProcessGroupHasLiveMember(500, proc([]))).toBeUndefined();
  });
});
