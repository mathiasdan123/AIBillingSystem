/**
 * Demo sign-in, browser sessions and the nightly reset, together, against a
 * real disposable Postgres and the real session store.
 *
 * Real here: the session middleware exactly as the server builds it
 * (getSession: express-session on connect-pg-simple, with the demo guard),
 * passport, the demo sign-in route, storage, seeding, the reset service.
 * Replaced: the logger, the sign-in rate limiter (so one address can sign in
 * many times), and the database handle (pointed at the scratch database).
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
const DB_NAME = `demo_session_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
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
  const url = process.env.DEMO_RESET_TEST_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: async () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url, max: 20 });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: async () => pool };
});

run('demo sign-in and sessions across the nightly reset (real Postgres, real session store)', () => {
  let pool: Pool;
  let app: express.Express;
  let reset: typeof import('../services/demoReset');
  let host = '';
  const saved: Record<string, string | undefined> = {};

  // Requests held open inside a handler until the test lets them go.
  let holdEntered: (() => void) | null = null;
  let holdUntil: Promise<void> = Promise.resolve();

  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const one = async (text: string, params: unknown[] = []) => (await q(text, params))[0];
  let nights = 0;
  const nextNight = () => new Date(Date.UTC(2027, 0, 11 + nights++, 8, 5, 0)); // 03:05 Eastern, a new date each time
  const runReset = (options: Parameters<typeof reset.runNightlyDemoReset>[0] = {}) =>
    reset.runNightlyDemoReset({ now: options.now ?? nextNight(), ...options });

  const https = (req: request.Test) => req.set('X-Forwarded-Proto', 'https');
  const signIn = async (email?: string) => {
    const res = await https(request(app).post('/api/demo-login')).send(email ? { email } : {});
    const cookie = (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0]?.split(';')[0] ?? '';
    return { res, cookie, sid: decodeURIComponent(cookie.split('=')[1] ?? '').slice(2).split('.')[0] };
  };
  const whoAmI = (cookie: string) => https(request(app).get('/api/auth/user')).set('Cookie', cookie);
  const stored = async (sid: string) => one('SELECT sess FROM sessions WHERE sid = $1', [sid]);

  beforeAll(async () => {
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    await admin.end();
    host = new URL(ADMIN_URL).hostname.toLowerCase();

    const out = mkdtempSync(path.join(tmpdir(), 'demo-session-schema-'));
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
    await (await import('../services/demoEnvironment')).provisionDemoAiUsage((text) => setup.query(text));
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
    // A signed-in request that stays open, then changes its session and answers.
    app.get('/api/test/held', isAuthenticated, async (req: any, res) => {
      holdEntered?.();
      await holdUntil;
      req.session.changedAfterWait = Date.now(); // forces the session to be written back
      res.json({ practiceId: req.userPracticeId ?? null });
    });
  }, 300_000);

  afterAll(async () => {
    await reset?.closeDemoGatePool().catch(() => {});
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

  it('the session middleware in the demo environment is the real Postgres store with the guard on it', async () => {
    const { res, cookie, sid } = await signIn();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(cookie).toMatch(/^therapybill\.sid=/);
    const row = await stored(sid);
    expect(row.sess.passport.user.claims.sub).toBeTruthy();
    expect(row.sess.demoResetEpoch).toBe(await reset.readDemoResetEpoch());
    expect((await whoAmI(cookie)).status).toBe(200);
  }, 120_000);

  it('every session from before the reset is signed out: three accounts, an idle one and one used a moment before', async () => {
    const sessions = [await signIn(), await signIn('reviewer1@demo.com'), await signIn('reviewer2@demo.com')];
    for (const s of sessions) expect((await whoAmI(s.cookie)).status).toBe(200);
    const epochBefore = await reset.readDemoResetEpoch();

    const result = await runReset();
    expect(result.outcome, result.reason ?? '').toBe('completed');
    expect(await reset.readDemoResetEpoch()).toBeGreaterThan(epochBefore);
    expect((await one('SELECT count(*)::int AS n FROM sessions')).n).toBe(0);

    for (const s of sessions) {
      const after = await whoAmI(s.cookie);
      expect(after.status).toBe(401);
      expect(await stored(s.sid)).toBeUndefined();
    }
    // Signing in again works, on the new practice.
    const fresh = await signIn();
    expect(fresh.res.status).toBe(200);
    const me = await whoAmI(fresh.cookie);
    expect(me.status).toBe(200);
    expect(me.body.practiceId).toBe(result.practiceId);
  }, 240_000);

  it('a request already running when the reset happens cannot bring its session back', async () => {
    const { cookie, sid } = await signIn();
    const oldPractice = (await whoAmI(cookie)).body.practiceId;

    let release!: () => void;
    holdUntil = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { holdEntered = resolve; });
    const inFlight = https(request(app).get('/api/test/held')).set('Cookie', cookie).then((res) => res);
    await entered; // it has loaded its session and passed the sign-in check

    const result = await runReset();
    expect(result.outcome, result.reason ?? '').toBe('completed');
    expect(await stored(sid)).toBeUndefined();

    release();
    const answered = await inFlight;
    holdEntered = null;
    // It finishes with what it had when it started...
    expect(answered.status).toBe(200);
    expect(answered.body.practiceId).toBe(oldPractice);
    // ...but its session was not written back, and the cookie is dead.
    expect(await stored(sid)).toBeUndefined();
    expect((await whoAmI(cookie)).status).toBe(401);
    expect((await https(request(app).get('/api/test/held')).set('Cookie', cookie)).status).toBe(401);
    expect(await stored(sid)).toBeUndefined();
  }, 240_000);

  it('a session row from before the reset that reappears anyway is refused and destroyed', async () => {
    const { cookie, sid } = await signIn();
    const before = await stored(sid);
    expect((await runReset()).outcome).toBe('completed');
    // As if a write had slipped through between the stamp check and the commit.
    await pool.query("INSERT INTO sessions (sid, sess, expire) VALUES ($1, $2, NOW() + interval '1 hour')", [sid, JSON.stringify(before.sess)]);

    expect((await whoAmI(cookie)).status).toBe(401);
    expect(await stored(sid)).toBeUndefined();
  }, 240_000);

  it('a session row with no stamp at all (stored before this guard existed) is refused', async () => {
    const { cookie, sid } = await signIn();
    await pool.query("UPDATE sessions SET sess = (sess::jsonb - 'demoResetEpoch')::json WHERE sid = $1", [sid]);
    expect((await whoAmI(cookie)).status).toBe(401);
    expect(await stored(sid)).toBeUndefined();
  }, 120_000);

  it('sign-ins and a reset started together never leave a session or an account pointing at the replaced practice', async () => {
    for (let round = 0; round < 3; round += 1) {
      const night = nextNight();
      const [result, ...signIns] = await Promise.all([
        runReset({ now: night }),
        signIn(), signIn('reviewer1@demo.com'), signIn('reviewer2@demo.com'), signIn(),
      ]);
      expect(result.outcome, result.reason ?? '').toBe('completed');
      const practices = await q('SELECT id FROM practices');
      expect(practices).toHaveLength(1);
      // Every account is bound to the one practice that exists.
      expect(await q('SELECT 1 FROM users WHERE practice_id IS DISTINCT FROM $1', [practices[0].id])).toEqual([]);
      for (const s of signIns) {
        expect(s.res.status, JSON.stringify(s.res.body)).toBe(200);
        const me = await whoAmI(s.cookie);
        // Signed in before the reset: signed out by it. Signed in after: on the new practice. Never anything else.
        if (me.status === 200) expect(me.body.practiceId).toBe(practices[0].id);
        else expect(me.status).toBe(401);
      }
    }
  }, 300_000);

  it('a sign-in that arrives during a reset waits for it and lands on the new practice', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const resetInProgress = reset.withDemoResetGate('exclusive', async () => { entered(); await held; });
    await inside;

    let answered = false;
    const pending = signIn().then((s) => { answered = true; return s; });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(answered).toBe(false); // waiting at the gate, nothing looked up yet

    release();
    await resetInProgress;
    const s = await pending;
    expect(s.res.status).toBe(200);
    expect((await whoAmI(s.cookie)).status).toBe(200);
  }, 120_000);

  it('the AI budget is not per sign-in: once spent, new sign-ins, other accounts and a reset do not reopen it', async () => {
    const { admitDemoAiCall } = await import('../services/demoAiBudget');
    const query = (text: string, values: unknown[]) => pool.query(text, values);
    const now = new Date('2027-09-14T07:02:00Z'); // 03:02 EDT
    await pool.query('TRUNCATE demo_ops.ai_daily_usage');

    const first = await signIn();
    expect(first.res.status).toBe(200);
    for (let n = 0; n < 50; n++) await admitDemoAiCall({ query, now });
    const refused = () => expect(admitDemoAiCall({ query, now })).rejects.toMatchObject({ code: 'demo_ai_daily_limit' });
    await refused();

    // A second visitor, a brand-new session.
    const second = await signIn();
    expect(second.res.status).toBe(200);
    expect(second.cookie).not.toBe(first.cookie);
    await refused();

    // The nightly reset: new practice, everyone signed out.
    expect((await reset.runNightlyDemoReset({ now })).outcome).toBe('completed');
    expect((await whoAmI(first.cookie)).status).toBe(401);
    const third = await signIn();
    expect(third.res.status).toBe(200);
    expect((await whoAmI(third.cookie)).status).toBe(200);
    await refused();

    expect((await pool.query("SELECT usage_date::text AS day, admitted FROM demo_ops.ai_daily_usage")).rows).toEqual([{ day: '2027-09-14', admitted: 50 }]);
    await pool.query('TRUNCATE demo_ops.ai_daily_usage');
  }, 120_000);

  it('if the reset epoch cannot be read, a request with a session fails closed instead of being let through', async () => {
    const { cookie } = await signIn();
    await pool.query('ALTER TABLE demo_ops.reset_runs RENAME TO reset_runs_hidden');
    try {
      const res = await whoAmI(cookie);
      expect(res.status).toBe(500);
    } finally {
      await pool.query('ALTER TABLE demo_ops.reset_runs_hidden RENAME TO reset_runs');
    }
    expect((await whoAmI(cookie)).status).toBe(200);
  }, 120_000);
});
