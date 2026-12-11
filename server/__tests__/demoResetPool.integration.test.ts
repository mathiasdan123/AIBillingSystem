/**
 * The reset gate under a deliberately small application pool, against a real
 * disposable Postgres, the real session store and the real demo sign-in
 * route.
 *
 * The application pool here has 2 connections. The gate has 3 of its own
 * (DEMO_GATE_CONNECTIONS) and never takes one from the application pool, so
 * however many callers wait at the gate, the work a gate holder does
 * (sign-in, storing the session, seeding, reading the ledger after an
 * uncertain commit) can always get a connection.
 *
 * What each case proves: everything finishes or gets a retryable answer
 * within a stated bound, and afterwards no lock is held, nobody is waiting
 * in either pool, and both pools still work.
 *
 * Self-skips unless DEMO_STARTUP_DATABASE_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Client, Pool } from 'pg';
import express from 'express';
import request from 'supertest';

const ADMIN_URL = process.env.DEMO_STARTUP_DATABASE_URL ?? '';
const run = ADMIN_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DB_NAME = `demo_pool_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const dbUrl = () => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB_NAME}`;
  return url.toString();
};

// The server builds its session middleware from these at import time.
vi.hoisted(() => {
  process.env.NODE_ENV = 'production';
  process.env.SESSION_SECRET = 'synthetic-session-secret-for-tests-only-0123456789';
  if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
});

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../middleware/rate-limiter', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { ...actual, demoLoginLimiter: pass, authLimiter: pass };
});
vi.mock('../db', async () => {
  const APP_POOL_SIZE = 2; // deliberately small: see the file comment
  const url = process.env.DEMO_RESET_TEST_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: async () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url, max: APP_POOL_SIZE });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: async () => pool };
});


const APP_POOL = 2;
/** Every request must be answered within this: 10 s at the gate, then the work. */
const REQUEST_BOUND_MS = 20_000;

run('the reset gate with a small application pool (real Postgres)', () => {
  let pool: Pool; // the application pool, 2 connections
  let observer: Pool; // the test's own, so checks never use the application pool
  let app: express.Express;
  let server: import('http').Server;
  let port = 0;
  let reset: typeof import('../services/demoReset');
  let host = '';
  const saved: Record<string, string | undefined> = {};

  let lateEntered: (() => void) | null = null;
  let lateUntil: Promise<void> = Promise.resolve();
  const q = async (text: string, params: unknown[] = []) => (await observer.query(text, params)).rows;
  const one = async (text: string, params: unknown[] = []) => (await q(text, params))[0];
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let nights = 0;
  const nextNight = () => new Date(Date.UTC(2027, 0, 11 + nights++, 8, 5, 0)); // 03:05 Eastern, a new date each time
  const runReset = (options: Parameters<typeof reset.runNightlyDemoReset>[0] = {}) =>
    reset.runNightlyDemoReset({ now: options.now ?? nextNight(), ...options });

  const signIn = async () => {
    const started = Date.now();
    const res = await request(app).post('/api/demo-login').set('X-Forwarded-Proto', 'https').send({});
    return { status: res.status, retryAfter: res.headers['retry-after'], ms: Date.now() - started };
  };
  /** A sign-in with everything the caller would receive. */
  const signInFull = async () => {
    const started = Date.now();
    const res = await request(app).post('/api/demo-login').set('X-Forwarded-Proto', 'https').send({});
    const cookie = (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0]?.split(';')[0] ?? '';
    return { status: res.status, cookie, retryAfter: res.headers['retry-after'], ms: Date.now() - started };
  };
  const whoAmI = (cookie: string) => request(app).get('/api/auth/user').set('X-Forwarded-Proto', 'https').set('Cookie', cookie);
  const epochNow = async () => (await one('SELECT COALESCE(max(id), 0)::int AS epoch FROM demo_ops.reset_runs')).epoch as number;
  const sessionRows = async () => q("SELECT sid, (sess->>'demoResetEpoch')::int AS stamp FROM sessions ORDER BY sid");
  /** The manual reset exactly as the admin route runs it in the demo environment. */
  const manualReset = async () => {
    const started = Date.now();
    const practice = await one('SELECT id FROM practices WHERE is_demo = true ORDER BY id LIMIT 1');
    const result = await reset.runGatedDemoPracticeReset(practice.id);
    return { outcome: result.kind === 'stopped' || result.kind === 'incomplete' ? 'failed' : result.kind === 'reset' ? 'reset' : result.kind, ms: Date.now() - started };
  };
  const practiceRows = async (practiceId: number) =>
    one(
      `SELECT (SELECT count(*) FROM patients WHERE practice_id = $1)::int AS patients,
              (SELECT count(*) FROM appointments WHERE practice_id = $1)::int AS appointments,
              (SELECT count(*) FROM claims WHERE practice_id = $1)::int AS claims,
              (SELECT count(*) FROM treatment_sessions WHERE practice_id = $1)::int AS treatment_sessions`,
      [practiceId],
    );
  /** Database sessions in this database that are running, or waiting to run, a DELETE. */
  const deletesInFlight = async () =>
    q("SELECT pid, wait_event_type FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query ILIKE 'DELETE %' AND pid <> pg_backend_pid()");
  const until = async <T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (ok(value) || Date.now() > end) return value;
      await sleep(25);
    }
  };
  const advisoryLocks = async () =>
    (await one("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).n;

  /**
   * Nothing held, nobody waiting, and both pools still do work.
   *
   * A sign-in is answered while it still holds the gate; only then does the
   * server unlock, restore the connection's settings and hand the connection
   * back. So a caller can have its answer a moment before the gate's
   * connection is idle again. The settling wait below therefore covers every
   * condition asserted after it, including that last hand-back. It is
   * bounded: a connection that is never handed back still fails the
   * assertion.
   */
  const expectQuiet = async () => {
    const settling = async () => {
      const gate = reset.demoGatePoolState();
      return (await advisoryLocks()) > 0 || pool.waitingCount > 0 || gate.waiting > 0 || gate.idle !== gate.total;
    };
    for (let i = 0; i < 100 && (await settling()); i++) await sleep(50);
    expect(await advisoryLocks(), 'advisory locks still held').toBe(0);
    expect(pool.waitingCount, 'callers waiting for the application pool').toBe(0);
    expect(pool.totalCount).toBeLessThanOrEqual(APP_POOL);
    const gate = reset.demoGatePoolState();
    expect(gate.waiting, 'callers waiting at the gate').toBe(0);
    expect(gate.total).toBeLessThanOrEqual(reset.DEMO_GATE_CONNECTIONS);
    expect(gate.idle).toBe(gate.total);
    expect((await pool.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
    expect((await signIn()).status).toBe(200);
    const done = await reset.withDemoResetGate('exclusive', async () => 'ok', { waitMs: 2_000 });
    expect(done).toEqual({ ran: true, value: 'ok' });
    expect(await q('SELECT 1 FROM practices WHERE is_demo IS NOT TRUE')).toEqual([]);
    expect((await one('SELECT count(*)::int AS n FROM practices WHERE is_demo = true')).n).toBe(1);
  };

  beforeAll(async () => {
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    await admin.end();
    host = new URL(ADMIN_URL).hostname.toLowerCase();

    const out = mkdtempSync(path.join(tmpdir(), 'demo-pool-schema-'));
    execFileSync('npx', ['drizzle-kit', 'generate', '--dialect', 'postgresql', '--schema', 'shared/schema.ts', '--out', out], {
      cwd: REPO_ROOT, stdio: 'pipe', timeout: 180_000,
    });
    const sqlFile = readdirSync(out).find((file) => file.endsWith('.sql'));
    if (!sqlFile) throw new Error('no schema SQL generated');
    const setup = new Client({ connectionString: dbUrl() });
    await setup.connect();
    for (const statement of readFileSync(path.join(out, sqlFile), 'utf8').split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean)) {
      await setup.query(statement);
    }
    // The ledger, created the way the demo pre-migration check creates it.
    await (await import('../services/demoEnvironment')).provisionDemoResetLedger((text) => setup.query(text));
    await setup.end();

    const env: Record<string, string> = {
      DEMO_RESET_TEST_DATABASE_URL: dbUrl(),
      DATABASE_URL: dbUrl(),
      DEMO_ENVIRONMENT: 'true',
      DEMO_DATABASE_HOST: host,
      DEMO_LOGIN_ENABLED: 'true',
      APP_URL: 'https://demo.therapybillai.com',
      ALLOWED_ORIGINS: 'https://demo.therapybillai.com',
      AI_PROVIDER: 'bedrock',
    };
    for (const [key, value] of Object.entries(env)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }

    pool = (await import('../db') as any).pool;
    reset = await import('../services/demoReset');
    const { setupAuth, isAuthenticated } = await import('../replitAuth');
    const authRouter = (await import('../routes/auth')).default;

    app = express();
    app.use(express.json());
    await setupAuth(app);
    app.use('/api', authRouter);
    // A request that is not the demo sign-in and so is not under the gate:
    // it waits, then signs a user in. Stands for any request that began
    // before a reset and stores a session after it.
    app.post('/api/test/late-login', async (req: any, res) => {
      lateEntered?.();
      await lateUntil;
      req.login({ claims: { sub: req.body.userId } }, (error: unknown) => res.status(error ? 500 : 200).json({ ok: !error }));
    });
    observer = new Pool({ connectionString: dbUrl(), max: 4 });
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    port = (server.address() as import('net').AddressInfo).port;
    expect((pool as any).options.max).toBe(APP_POOL);
    expect((await signIn()).status).toBe(200);
  }, 300_000);

  afterAll(async () => {
    await new Promise((resolve) => server?.close(() => resolve(null)));
    await reset?.closeDemoGatePool().catch(() => {});
    await observer?.end().catch(() => {});
    await pool?.end().catch(() => {});
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  it('the gate does not use the application pool: with every gate connection held, the application pool is untouched and still works', async () => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => { release = resolve; });
    const holders = Array.from({ length: reset.DEMO_GATE_CONNECTIONS }, () => reset.withDemoResetGate('shared', () => until));
    for (let i = 0; i < 100 && (await advisoryLocks()) < reset.DEMO_GATE_CONNECTIONS; i++) await sleep(20);
    expect(await advisoryLocks()).toBe(reset.DEMO_GATE_CONNECTIONS);
    expect(pool.totalCount - pool.idleCount, 'application connections in use').toBe(0);
    // Both application connections at once, while the gate is full.
    const both = await Promise.all([pool.query('SELECT 1 AS ok'), pool.query('SELECT 2 AS ok')]);
    expect(both.map((r) => r.rows[0].ok)).toEqual([1, 2]);

    // One more caller: waits in line for its stated time, then is told "busy".
    const started = Date.now();
    const extra = await reset.withDemoResetGate('shared', async () => 'ran', { waitMs: 400 });
    expect(extra).toEqual({ ran: false });
    expect(Date.now() - started).toBeLessThan(2_000);

    release();
    await Promise.all(holders);
    await expectQuiet();
  }, 60_000);

  it('24 sign-ins at once on a 2-connection pool: each is answered 200 or a retryable 503 within the bound', async () => {
    const results = await Promise.all(Array.from({ length: 24 }, signIn));
    for (const result of results) {
      expect([200, 503]).toContain(result.status);
      if (result.status === 503) expect(result.retryAfter).toBe('10');
      expect(result.ms).toBeLessThan(REQUEST_BOUND_MS);
    }
    expect(results.filter((r) => r.status === 200).length).toBeGreaterThan(0);
    await expectQuiet();
  }, 120_000);

  it('sign-ins, a manual reset and the nightly reset all at once: all finish within the bound', async () => {
    const started = Date.now();
    const [signIns, manual, nightly] = await Promise.all([
      Promise.all(Array.from({ length: 12 }, signIn)),
      manualReset(),
      runReset(),
    ]);
    expect(Date.now() - started).toBeLessThan(60_000);
    for (const result of signIns) {
      expect([200, 503]).toContain(result.status);
      expect(result.ms).toBeLessThan(REQUEST_BOUND_MS);
    }
    expect(['reset', 'replaced', 'busy']).toContain(manual.outcome);
    expect(manual.ms).toBeLessThan(REQUEST_BOUND_MS);
    expect(['completed', 'skipped_busy']).toContain(nightly.outcome);
    // A reset that found the demo busy is retried, and then runs.
    if (nightly.outcome === 'skipped_busy') {
      expect((await runReset({ now: new Date(Date.UTC(2027, 0, 11 + nights - 1, 8, 6, 0)) })).outcome).toBe('completed');
    }
    await expectQuiet();
  }, 180_000);

  it('seeding during a reset gets its connections while sign-ins queue behind the gate', async () => {
    const seen: number[] = [];
    const { ensureDemoPractice } = await import('../services/demoPractice');
    const flood: Promise<{ status: number; ms: number }>[] = [];
    const result = await runReset({
      reseed: async () => {
        // The reset holds the gate here. Start sign-ins: they wait at the gate
        // on the gate's own connections, not the application's.
        for (let i = 0; i < 10; i++) flood.push(signIn());
        await sleep(300);
        seen.push(pool.totalCount - pool.idleCount, pool.waitingCount);
        return ensureDemoPractice();
      },
    });
    expect(result.outcome).toBe('completed');
    expect(seen).toEqual([0, 0]); // nothing of the application pool was taken by the waiting sign-ins
    for (const signed of await Promise.all(flood)) {
      expect([200, 503]).toContain(signed.status);
      expect(signed.ms).toBeLessThan(REQUEST_BOUND_MS);
    }
    await expectQuiet();
  }, 180_000);

  it('an uncertain commit is reconciled from the ledger while sign-ins are waiting, and the next call only seeds', async () => {
    const flood: Promise<{ status: number; ms: number }>[] = [];
    const night = nextNight();
    const started = Date.now();
    const result = await runReset({
      now: night,
      commit: async (client) => {
        for (let i = 0; i < 10; i++) flood.push(signIn());
        await sleep(200);
        await client.query('COMMIT'); // it did commit...
        throw new Error('connection lost'); // ...but the caller never heard
      },
    });
    expect(result.outcome).toBe('failed_after_removal'); // read from the ledger: the removal did commit
    expect(Date.now() - started).toBeLessThan(30_000);
    for (const signed of await Promise.all(flood)) {
      expect([200, 500, 503]).toContain(signed.status); // the practice is gone until seeding is finished
      expect(signed.ms).toBeLessThan(REQUEST_BOUND_MS);
    }
    const again = await runReset({ now: new Date(night.getTime() + 60_000) });
    expect(again).toMatchObject({ outcome: 'recovered', removedByThisCall: false, removedTotal: 0 });
    await expectQuiet();
  }, 180_000);

  it('work that fails inside the gate gives the gate up', async () => {
    await expect(reset.withDemoResetGate('exclusive', async () => { throw new Error('failed inside'); })).rejects.toThrow('failed inside');
    await expectQuiet();
  }, 60_000);

  it('work that never finishes has the gate taken away after the hold limit: its database session is confirmed ended, and others get in', async () => {
    const started = Date.now();
    const failure = await reset.withDemoResetGate('exclusive', () => new Promise<void>(() => {}), { maxHoldMs: 300 }).then(() => null, (error) => error);
    expect(failure).toBeInstanceOf(reset.DemoGateHoldExceeded);
    expect(failure.stopped).toBe(true);
    // The limit, then a bounded wait for the work to notice (it never does here).
    expect(Date.now() - started).toBeLessThan(300 + 5_000 + 3_000);
    await expectQuiet();
  }, 60_000);

  it('a caller that hangs up while waiting at the gate leaves nothing held', async () => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => { release = resolve; });
    const holder = reset.withDemoResetGate('exclusive', () => until);
    for (let i = 0; i < 100 && (await advisoryLocks()) < 1; i++) await sleep(20);

    const http = await import('http');
    const aborted = await new Promise<string>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/demo-login', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' } });
      req.on('error', () => resolve('aborted'));
      req.on('response', () => resolve('answered'));
      req.end('{}');
      setTimeout(() => req.destroy(), 300);
    });
    expect(aborted).toBe('aborted');
    const sessionsBefore = (await one('SELECT count(*)::int AS n FROM sessions')).n;
    release();
    await holder;
    await sleep(500);
    expect((await one('SELECT count(*)::int AS n FROM sessions')).n).toBe(sessionsBefore); // the abandoned sign-in stored nothing
    await expectQuiet();
  }, 60_000);

  it('a response cut off mid sign-in ends the hold', async () => {
    const http = await import('http');
    // Many at once so some are cut while inside the gate.
    await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise<void>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/demo-login', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' } });
      req.on('error', () => resolve());
      req.on('response', (res) => { res.resume(); res.on('end', () => resolve()); res.on('error', () => resolve()); });
      req.end('{}');
      setTimeout(() => req.destroy(), 5 + i * 15);
    })));
    await expectQuiet();
  }, 60_000);

  it('a gate connection dropped by the database while held: no crash, the holder is told the gate is lost, and the gate works again', async () => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => { release = resolve; });
    let inside!: () => void;
    const entered = new Promise<void>((resolve) => { inside = resolve; });
    const holder = reset.withDemoResetGate('exclusive', () => { inside(); return until; });
    await entered;
    const killed = await q(
      "SELECT pg_terminate_backend(l.pid) AS done FROM pg_locks l WHERE l.locktype = 'advisory' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    );
    expect(killed.length).toBe(1);
    // The drop arrives while nothing is being asked of the connection. The
    // holder is told: the gate is reported lost, not quietly kept.
    const failure = await holder.then(() => null, (error) => error);
    expect(failure).toBeInstanceOf(reset.DemoGateLost);
    expect(failure.stopped).toBe(true);
    expect(await advisoryLocks()).toBe(0);
    release();
    await expectQuiet();
  }, 60_000);

  it('the nightly reset waits its stated time for a busy gate, reports it, and removes nothing', async () => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => { release = resolve; });
    const holder = reset.withDemoResetGate('shared', () => until);
    for (let i = 0; i < 100 && (await advisoryLocks()) < 1; i++) await sleep(20);
    const before = (await one('SELECT count(*)::int AS n FROM patients')).n;
    const started = Date.now();
    const result = await runReset({ lockTimeoutMs: 500 });
    expect(result).toMatchObject({ outcome: 'skipped_busy', removedByThisCall: false });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect((await one('SELECT count(*)::int AS n FROM patients')).n).toBe(before);
    release();
    await holder;
    await expectQuiet();
  }, 60_000);
  describe('the manual reset is tied to the gate', () => {
    /** Holds one of the practice's patient rows locked, so the reset's DELETE FROM patients has to wait. */
    const blockPatientDelete = async (practiceId: number) => {
      const blocker = await observer.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM patients WHERE practice_id = $1 ORDER BY id LIMIT 1 FOR UPDATE', [practiceId]);
      return async () => {
        await blocker.query('ROLLBACK').catch(() => {});
        blocker.release();
      };
    };
    const blockedDelete = () =>
      until(deletesInFlight, (rows) => rows.some((row) => row.wait_event_type === 'Lock'));

    it('hold limit reached during a blocked delete, with a second caller waiting: the removal is undone before anyone is told or let in, and no delete runs afterwards', async () => {
      const practice = await one('SELECT id FROM practices WHERE is_demo = true');
      const before = await practiceRows(practice.id);
      expect(before.patients).toBeGreaterThan(0);
      expect(before.appointments).toBeGreaterThan(0);
      const unblock = await blockPatientDelete(practice.id);
      try {
        const first = reset.runGatedDemoPracticeReset(practice.id, { maxHoldMs: 1_000 });
        const waiting = await blockedDelete();
        expect(waiting.length).toBe(1); // a real DELETE, really waiting, with earlier deletes already done in its transaction
        const firstPid = waiting[0].pid;
        // From anyone else's view nothing is gone: the removal is not committed.
        expect(await practiceRows(practice.id)).toEqual(before);

        // A second caller, waiting for the gate.
        let seenBySecond: { firstAlive: number; deletes: number; rows: unknown } | null = null;
        const second = reset.withDemoResetGate('shared', async () => {
          seenBySecond = {
            firstAlive: (await q('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [firstPid])).length,
            deletes: (await deletesInFlight()).length,
            rows: await practiceRows(practice.id),
          };
          return 'entered';
        }, { waitMs: 20_000 });

        const result = await first;
        // What the first caller is told: stopped, and confirmed undone (so "try again" is true).
        expect(result).toEqual({ kind: 'stopped', undone: true });
        // At that moment its database session no longer exists and no delete is running or waiting.
        expect(await q('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [firstPid])).toEqual([]);
        expect(await deletesInFlight()).toEqual([]);
        expect(await practiceRows(practice.id)).toEqual(before);

        // The second caller got in only after that.
        expect(await second).toEqual({ ran: true, value: 'entered' });
        expect(seenBySecond).toEqual({ firstAlive: 0, deletes: 0, rows: before });
      } finally {
        await unblock();
      }
      // The lock that blocked the delete is gone now. Nothing resumes.
      await sleep(750);
      expect(await deletesInFlight()).toEqual([]);
      expect(await practiceRows(practice.id)).toEqual(before);
      await expectQuiet();
    }, 90_000);

    it('gate connection lost during a blocked delete: the removal is undone with it, reported only once confirmed, and no delete runs afterwards', async () => {
      const practice = await one('SELECT id FROM practices WHERE is_demo = true');
      const before = await practiceRows(practice.id);
      const unblock = await blockPatientDelete(practice.id);
      try {
        const first = reset.runGatedDemoPracticeReset(practice.id);
        const waiting = await blockedDelete();
        expect(waiting.length).toBe(1);
        const firstPid = waiting[0].pid;
        let enteredAfterFirstGone = false;
        const second = reset.withDemoResetGate('exclusive', async () => {
          enteredAfterFirstGone = (await q('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [firstPid])).length === 0;
          return 'entered';
        }, { waitMs: 20_000 });

        // The database drops the connection that holds both the gate and the removal.
        await q('SELECT pg_terminate_backend($1)', [firstPid]);

        expect(await first).toEqual({ kind: 'stopped', undone: true });
        expect(await deletesInFlight()).toEqual([]);
        expect(await practiceRows(practice.id)).toEqual(before);
        expect(await second).toEqual({ ran: true, value: 'entered' });
        expect(enteredAfterFirstGone).toBe(true);
      } finally {
        await unblock();
      }
      await sleep(750);
      expect(await deletesInFlight()).toEqual([]);
      expect(await practiceRows(practice.id)).toEqual(before);
      await expectQuiet();
    }, 90_000);

    it('a removal that is not interrupted commits once and seeds again, on a 2-connection pool', async () => {
      const practice = await one('SELECT id FROM practices WHERE is_demo = true');
      const before = await practiceRows(practice.id);
      await observer.query("INSERT INTO patients (practice_id, first_name, last_name) VALUES ($1, 'Visitor', 'Entered')", [practice.id]);
      const result = await reset.runGatedDemoPracticeReset(practice.id);
      expect(result.kind).toBe('reset');
      expect(await q("SELECT 1 FROM patients WHERE practice_id = $1 AND first_name = 'Visitor'", [practice.id])).toEqual([]);
      expect(await practiceRows(practice.id)).toEqual(before);
      await expectQuiet();
    }, 90_000);

    it('the practice was replaced while the request waited: nothing is removed', async () => {
      expect(await reset.runGatedDemoPracticeReset(987_654_321)).toEqual({ kind: 'replaced' });
      await expectQuiet();
    }, 60_000);
  });

  describe('a demo sign-in is tied to the gate through the session store', () => {
    /** Makes the next sign-in stop in the middle of its work (after the practice is resolved, before the session exists) until let go. */
    const pauseNextSignIn = async () => {
      const { storage } = await import('../storage');
      const original = storage.getUserByEmail.bind(storage);
      let reached!: () => void;
      let letGo!: () => void;
      const atPause = new Promise<void>((resolve) => { reached = resolve; });
      const go = new Promise<void>((resolve) => { letGo = resolve; });
      let resumed!: () => void;
      const afterResume = new Promise<void>((resolve) => { resumed = resolve; });
      const spy = vi.spyOn(storage, 'getUserByEmail').mockImplementationOnce(async (email: string) => {
        reached();
        await go;
        setTimeout(resumed, 1_500); // time for whatever the late work goes on to do
        return original(email);
      });
      return { atPause, letGo, afterResume, restore: () => spy.mockRestore() };
    };

    it('hold limit reached mid sign-in, a reset completes, then the old sign-in carries on: it gets no session, stamps nothing, and a fresh sign-in works', async () => {
      process.env.DEMO_GATE_HOLD_MS = '500';
      const pause = await pauseNextSignIn();
      try {
        const delayed = signInFull();
        await pause.atPause;
        const answer = await delayed;
        // Told to try again; given no session.
        expect(answer.status).toBe(503);
        expect(answer.retryAfter).toBe('10');
        expect(answer.cookie).toBe('');
        delete process.env.DEMO_GATE_HOLD_MS;

        const before = await epochNow();
        expect((await runReset()).outcome).toBe('completed');
        const after = await epochNow();
        expect(after).toBeGreaterThan(before);
        expect(await sessionRows()).toEqual([]);

        // The old sign-in's work resumes after the reset.
        pause.letGo();
        await pause.afterResume;
        expect(await sessionRows()).toEqual([]); // nothing stored, under the old stamp or the new one

        const fresh = await signInFull();
        expect(fresh.status).toBe(200);
        expect((await whoAmI(fresh.cookie)).status).toBe(200);
        const rows = await sessionRows();
        expect(rows.length).toBe(1);
        expect(rows[0].stamp).toBe(after);
      } finally {
        delete process.env.DEMO_GATE_HOLD_MS;
        pause.letGo();
        pause.restore();
      }
      await expectQuiet();
    }, 120_000);

    it('gate connection lost mid sign-in, a reset completes, then the old sign-in carries on: same result', async () => {
      const pause = await pauseNextSignIn();
      try {
        const delayed = signInFull();
        await pause.atPause;
        // The database drops the connection holding this sign-in's place at the gate.
        const dropped = await q(
          "SELECT pg_terminate_backend(l.pid) FROM pg_locks l WHERE l.locktype = 'advisory' AND l.mode = 'ShareLock' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        );
        expect(dropped.length).toBe(1);
        const answer = await delayed;
        expect(answer.status).toBe(503);
        expect(answer.cookie).toBe('');

        const before = await epochNow();
        expect((await runReset()).outcome).toBe('completed');
        const after = await epochNow();
        expect(after).toBeGreaterThan(before);

        pause.letGo();
        await pause.afterResume;
        expect(await sessionRows()).toEqual([]);

        const fresh = await signInFull();
        expect(fresh.status).toBe(200);
        expect((await whoAmI(fresh.cookie)).status).toBe(200);
        expect((await sessionRows()).map((row) => row.stamp)).toEqual([after]);
      } finally {
        pause.letGo();
        pause.restore();
      }
      await expectQuiet();
    }, 120_000);

    it('a sign-in that has lost the gate cannot store a session even when it reaches the store: refused, nothing written, nothing stamped', async () => {
      const { DemoSignInFence, DemoSignInFenced } = await import('../services/demoSessionStore');
      const { getSession } = await import('../replitAuth');
      // The real session middleware and store, driven directly.
      const middleware = getSession();
      const run = (req: any) => new Promise<void>((resolve, reject) => middleware(req, { on() {}, getHeader() {}, setHeader() {}, end() {}, writeHead() {} } as any, (error?: unknown) => (error ? reject(error) : resolve())));
      const fakeRequest = () => ({ headers: {}, url: '/', originalUrl: '/', method: 'GET', connection: { encrypted: true }, secure: true } as any);
      const save = (req: any) => new Promise<unknown>((resolve) => req.session.save((error: unknown) => resolve(error ?? null)));

      const epoch = await epochNow();
      const gate = { held: true, verify: async () => {} };

      // While the gate is held the session is stored, stamped with the gate's generation.
      const good = fakeRequest();
      await run(good);
      const goodFence = new DemoSignInFence(epoch, gate);
      goodFence.attach(good);
      good.session.userNote = 'held';
      expect(await save(good)).toBeNull();
      expect(await q('SELECT (sess->>\'demoResetEpoch\')::int AS stamp FROM sessions WHERE sid = $1', [good.sessionID])).toEqual([{ stamp: epoch }]);

      // The gate goes: what it stored is removed, and later writes are refused.
      gate.held = false;
      await goodFence.revoke();
      expect(await q('SELECT 1 FROM sessions WHERE sid = $1', [good.sessionID])).toEqual([]);
      good.session.userNote = 'late';
      expect(await save(good)).toBeInstanceOf(DemoSignInFenced);
      expect(await q('SELECT 1 FROM sessions WHERE sid = $1', [good.sessionID])).toEqual([]);
      expect(await goodFence.commit(good)).toBe(false);

      // A reset happens. A sign-in still carrying the old generation is refused
      // at the store even if it believes it holds the gate.
      expect((await runReset()).outcome).toBe('completed');
      const stale = fakeRequest();
      await run(stale);
      const staleFence = new DemoSignInFence(epoch, { held: true, verify: async () => {} });
      staleFence.attach(stale);
      stale.session.userNote = 'old generation';
      expect(await save(stale)).toBeInstanceOf(DemoSignInFenced);
      expect(await staleFence.commit(stale)).toBe(false);
      expect(await sessionRows()).toEqual([]);
      await expectQuiet();
    }, 120_000);

    it('a request that began before a reset and signs in after it: its session carries the old generation, is not stored, and is not accepted', async () => {
      const user = await one("SELECT id FROM users WHERE email = 'demo@therapybill.com'");
      let release!: () => void;
      lateUntil = new Promise<void>((resolve) => { release = resolve; });
      const entered = new Promise<void>((resolve) => { lateEntered = resolve; });
      const late = request(app).post('/api/test/late-login').set('X-Forwarded-Proto', 'https').send({ userId: user.id }).then((res) => res);
      await entered;
      expect((await runReset()).outcome).toBe('completed');
      const after = await epochNow();
      release();
      const res = await late;
      lateEntered = null;
      lateUntil = Promise.resolve();
      const cookie = (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0]?.split(';')[0] ?? '';
      // Whatever it was sent, nothing was stored for it and nothing accepts it.
      expect(await sessionRows()).toEqual([]);
      if (cookie) expect((await whoAmI(cookie)).status).toBe(401);
      const fresh = await signInFull();
      expect(fresh.status).toBe(200);
      expect((await sessionRows()).map((row) => row.stamp)).toEqual([after]);
      await expectQuiet();
    }, 120_000);

    it('a caller cut off before the answer arrives is left with no stored session', async () => {
      const pause = await pauseNextSignIn();
      const http = await import('http');
      try {
        const before = (await sessionRows()).length;
        const outcome = new Promise<string>((resolve) => {
          const req = http.request({ host: '127.0.0.1', port, path: '/api/demo-login', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' } });
          req.on('error', () => resolve('cut off'));
          req.on('response', () => resolve('answered'));
          req.end('{}');
          void pause.atPause.then(() => req.destroy());
        });
        expect(await outcome).toBe('cut off');
        pause.letGo();
        await pause.afterResume;
        expect((await sessionRows()).length).toBe(before);
      } finally {
        pause.letGo();
        pause.restore();
      }
      await expectQuiet();
    }, 120_000);
  });
});
