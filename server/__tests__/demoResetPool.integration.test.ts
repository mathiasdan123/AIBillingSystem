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
  /** The manual reset as the admin route runs it in the demo environment. */
  const manualReset = async () => {
    const started = Date.now();
    const practice = await one('SELECT id FROM practices WHERE is_demo = true ORDER BY id LIMIT 1');
    const { storage } = await import('../storage');
    const gate = await reset.withDemoResetGate('exclusive', async () => {
      const current = await storage.getPractice(practice.id);
      if (!current || (current as any).isDemo !== true) return null;
      return reset.resetDemoPracticeData(practice.id);
    });
    return { outcome: !gate.ran ? 'busy' : gate.value ? 'reset' : 'replaced', ms: Date.now() - started };
  };
  const advisoryLocks = async () =>
    (await one("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).n;

  /** Nothing held, nobody waiting, and both pools still do work. */
  const expectQuiet = async () => {
    for (let i = 0; i < 100 && ((await advisoryLocks()) > 0 || pool.waitingCount > 0 || reset.demoGatePoolState().waiting > 0); i++) await sleep(50);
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

  it('work that never finishes loses the gate after the hold limit, and others get in', async () => {
    const started = Date.now();
    await expect(
      reset.withDemoResetGate('exclusive', () => new Promise<void>(() => {}), { maxHoldMs: 300 }),
    ).rejects.toBeInstanceOf(reset.DemoGateHoldExceeded);
    expect(Date.now() - started).toBeLessThan(3_000);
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

  it('a gate connection dropped by the database while held: no crash, the lock is gone, and the gate works again', async () => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => { release = resolve; });
    const holder = reset.withDemoResetGate('exclusive', () => until);
    for (let i = 0; i < 100 && (await advisoryLocks()) < 1; i++) await sleep(20);
    const killed = await q(
      "SELECT pg_terminate_backend(l.pid) AS done FROM pg_locks l WHERE l.locktype = 'advisory' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    );
    expect(killed.length).toBe(1);
    await sleep(300); // the drop arrives while nothing is being asked of the connection
    expect(await advisoryLocks()).toBe(0);
    release();
    await holder;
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
});
