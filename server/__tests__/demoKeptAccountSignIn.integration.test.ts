/**
 * The demo sign-in accounts inside the dedicated demo environment, against a
 * real disposable Postgres, the real session store, the real sign-in routes
 * and the same gates server/routes.ts puts in front of the API.
 *
 * What is proven here:
 *   - a freshly created and a just-reset account both reach the signed-in
 *     sample routes with no second-factor enrollment, and none is recorded;
 *   - the gated demo sign-in is the only way to get a usable session for
 *     one of those accounts: password, sign-up, recovery, invite and single
 *     sign-on paths create nothing and change nothing;
 *   - a session without the sign-in's mark, with a copied or edited mark,
 *     from another reset epoch, for an account that is no longer the seeded
 *     one, or that cannot be verified, is refused on protected routes while
 *     its sign-in state keeps the ordinary answer;
 *   - nothing a visitor sends changes the account;
 *   - a session ends two hours after it was issued however active it is,
 *     and after thirty idle minutes, and a request already under way cannot
 *     bring an ended session back;
 *   - other accounts, and everything outside the demo environment, behave
 *     as before.
 *
 * Synthetic data only. Self-skips unless DEMO_STARTUP_DATABASE_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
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
const DB_NAME = `demo_kept_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const dbUrl = () => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB_NAME}`;
  return url.toString();
};

vi.hoisted(() => {
  process.env.NODE_ENV = 'production';
  process.env.SESSION_SECRET = 'synthetic-session-secret-for-tests-only-0123456789';
  if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
});

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
const mail = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock('../email', () => ({
  sendPasswordResetEmail: vi.fn(async (to: string) => { mail.sent.push(`reset:${to}`); }),
  sendEmailVerificationEmail: vi.fn(async (to: string) => { mail.sent.push(`verify:${to}`); }),
  sendSecurityAlertEmail: vi.fn(async (to: string) => { mail.sent.push(`alert:${to}`); }),
  sendBreachNotificationAlert: vi.fn(),
}));
vi.mock('../services/emailService', () => ({
  sendEmail: vi.fn(async (message: { to?: string }) => { mail.sent.push(`email:${message?.to}`); }),
  isSmtpConfigured: () => false,
}));
vi.mock('../middleware/rate-limiter', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { ...actual, demoLoginLimiter: pass, authLimiter: pass, registrationLimiter: pass, passwordResetLimiter: pass, mfaChallengeLimiter: pass };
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

const KEPT = 'demo@therapybill.com';
const KEPT_TWO = 'reviewer1@demo.com';
const OTHER_ADMIN = 'other-admin@synthetic.test';
const OTHER_PASSWORD = 'Synthetic-Passw0rd!-for-tests';
const MIN = 60_000;

/** The signed-in sample tour: every list a tour screen opens with. */
const TOUR: Array<[string, string]> = [
  ['dashboard figures', '/api/analytics/dashboard'],
  ['patients', '/api/patients'],
  ['calendar', '/api/appointments'],
  ['session notes', '/api/soap-notes'],
  ['claims', '/api/claims'],
  ['claims summary', '/api/claims/summary'],
  ['claims by status', '/api/analytics/claims-by-status'],
  ['revenue', '/api/analytics/revenue'],
  ['collection rate', '/api/analytics/collection-rate'],
];

run('demo sign-in accounts in the demo environment (real Postgres, real session store)', () => {
  let pool: Pool;
  let app: express.Express;
  // One listener on 127.0.0.1 for the whole file. Requests are not sent to a
  // per-request wildcard port: on some systems another local test server
  // bound to 127.0.0.1 can be given the same port number and answer instead.
  let server: import('http').Server;
  let reset: typeof import('../services/demoReset');
  let storageModule: typeof import('../storage');
  let accounts: typeof import('../services/demoAccounts');
  let kept: typeof import('../services/demoKeptSession');
  let sso: typeof import('../routes/sso');
  let host = '';
  const saved: Record<string, string | undefined> = {};

  let holdEntered: (() => void) | null = null;
  let holdUntil: Promise<void> = Promise.resolve();

  // The clock, movable. Everything in the server reads Date.now().
  const realNow = Date.now.bind(Date);
  let ahead = 0;
  const advance = (ms: number) => { ahead += ms; };

  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const one = async (text: string, params: unknown[] = []) => (await q(text, params))[0];
  let nights = 0;
  const runReset = () => reset.runNightlyDemoReset({ now: new Date(Date.UTC(2027, 0, 11 + nights++, 8, 5, 0)) });

  const https = (req: request.Test) => req.set('X-Forwarded-Proto', 'https');
  const get = (url: string, cookie?: string) => (cookie ? https(request(server).get(url)).set('Cookie', cookie) : https(request(server).get(url)));
  const post = (url: string, body: unknown = {}, cookie?: string) =>
    (cookie ? https(request(server).post(url)).set('Cookie', cookie) : https(request(server).post(url))).send(body as object);
  const patch = (url: string, body: unknown, cookie: string) => https(request(server).patch(url)).set('Cookie', cookie).send(body as object);
  const cookieOf = (res: request.Response) => (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0]?.split(';')[0] ?? '';
  const sidOf = (cookie: string) => decodeURIComponent(cookie.split('=')[1] ?? '').slice(2).split('.')[0];
  const signIn = async (email?: string) => {
    const res = await post('/api/demo-login', email ? { email } : {});
    const cookie = cookieOf(res);
    return { res, cookie, sid: sidOf(cookie) };
  };
  const whoAmI = (cookie?: string) => get('/api/auth/user', cookie);
  const account = async (email = KEPT) => one('SELECT * FROM users WHERE lower(email) = $1', [email]);
  /** Every column of the account, for "nothing changed". */
  const snapshot = async (email = KEPT) => JSON.stringify(await account(email));
  const sessionCount = async () => (await one('SELECT count(*)::int AS n FROM sessions')).n as number;
  const storedSession = async (sid: string) => (await one('SELECT sess FROM sessions WHERE sid = $1', [sid]))?.sess;
  const editSession = async (sid: string, change: (sess: any) => void) => {
    const sess = await storedSession(sid);
    change(sess);
    await pool.query('UPDATE sessions SET sess = $2 WHERE sid = $1', [sid, JSON.stringify(sess)]);
  };
  const expectTour = async (cookie: string) => {
    for (const [name, url] of TOUR) {
      const res = await get(url, cookie);
      expect(res.status, `${name} (${url}): ${JSON.stringify(res.body).slice(0, 200)}`).toBe(200);
    }
    const patients = await get('/api/patients', cookie);
    expect(patients.body.length).toBeGreaterThanOrEqual(6);
    // a patient's detail panels (there is no single patient-detail route; the screen reads the list and these)
    expect((await get(`/api/patients/${patients.body[0].id}/last-diagnosis`, cookie)).status).toBe(200);
    expect((await get(`/api/patients/${patients.body[0].id}/consents`, cookie)).status).toBe(200);
    const claims = await get('/api/claims', cookie);
    const list = Array.isArray(claims.body) ? claims.body : claims.body.claims ?? claims.body.data ?? [];
    expect(list.length).toBeGreaterThan(0);
    expect((await get(`/api/claims/${list[0].id}`, cookie)).status).toBe(200);
  };
  const expectRefusedEverywhere = async (cookie: string) => {
    for (const [name, url] of TOUR) {
      const res = await get(url, cookie);
      expect(res.status, `${name}: ${JSON.stringify(res.body).slice(0, 200)}`).toBe(401);
      expect(res.body).toEqual({ message: 'Unauthorized' });
    }
  };
  const expectNoEnrollment = async () => {
    for (const row of await q('SELECT email, mfa_enabled, mfa_secret, mfa_backup_codes FROM users')) {
      expect(row.mfa_enabled, row.email).not.toBe(true);
      expect(row.mfa_secret, row.email).toBeNull();
      expect(row.mfa_backup_codes, row.email).toBeNull();
    }
  };

  beforeAll(async () => {
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    await admin.end();
    host = new URL(ADMIN_URL).hostname.toLowerCase();

    const out = mkdtempSync(path.join(tmpdir(), 'demo-kept-schema-'));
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
    await (await import('../services/demoEnvironment')).provisionDemoResetLedger((text) => setup.query(text));
    await (await import('../services/demoEnvironment')).provisionDemoAiUsage((text) => setup.query(text));
    await setup.end();

    const env: Record<string, string> = {
      DEMO_RESET_TEST_DATABASE_URL: dbUrl(),
      DATABASE_URL: dbUrl(),
      DEMO_ENVIRONMENT: 'true',
      DEMO_DATABASE_HOST: host,
      DEMO_LOGIN_ENABLED: 'true',
      SELF_SIGNUP_ENABLED: 'true', // so a refusal below is this change's, not the sign-up switch's
      PLATFORM_ADMIN_EMAILS: 'platform@synthetic.test',
      APP_URL: 'https://demo.therapybillai.com',
      ALLOWED_ORIGINS: 'https://demo.therapybillai.com',
      AI_PROVIDER: 'bedrock',
    };
    for (const [key, value] of Object.entries(env)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }

    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);

    pool = (await import('../db') as any).pool;
    reset = await import('../services/demoReset');
    storageModule = await import('../storage');
    accounts = await import('../services/demoAccounts');
    kept = await import('../services/demoKeptSession');
    sso = await import('../routes/sso');
    const { setupAuth, isAuthenticated } = await import('../replitAuth');
    const { mfaSetupRequired } = await import('../middleware/mfa-setup-required');
    const { conditionalMfaRequired, conditionalRequireMfaSetup } = await import('../middleware/mfa-required');
    const { requireFinancialRole } = await import('../middleware/financial-access');

    app = express();
    app.use(express.json());
    await setupAuth(app); // session store, passport, /api/auth/* (password sign-in, sign-up, recovery)
    // The same order as server/routes.ts.
    app.use('/api', kept.demoKeptAccountBoundary);
    app.use('/api', mfaSetupRequired);
    app.use('/api', conditionalRequireMfaSetup);
    app.use('/api', conditionalMfaRequired);
    app.use('/api/claims', requireFinancialRole);
    app.use('/api', (await import('../routes/auth')).default);
    app.use('/api/analytics', (await import('../routes/analytics')).default);
    app.use('/api/soap-notes', (await import('../routes/soap-notes')).default);
    app.use('/api/patients', (await import('../routes/patients')).default);
    app.use('/api/claims', (await import('../routes/claims')).default);
    app.use('/api/appointments', (await import('../routes/appointments')).default);
    app.use('/api/sso', sso.default);
    app.use('/api/mcp-api-keys', (await import('../routes/mcp-api-keys')).default);
    // A signed-in request that stays open, then changes its session and answers.
    app.get('/api/test/held', isAuthenticated, async (req: any, res) => {
      holdEntered?.();
      await holdUntil;
      req.session.changedAfterWait = Date.now(); // forces the session to be written back
      res.json({ ok: true });
    });
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  }, 300_000);

  afterEach(() => {
    process.env.DEMO_ENVIRONMENT = 'true';
    process.env.DEMO_LOGIN_ENABLED = 'true';
    process.env.PLATFORM_ADMIN_EMAILS = 'platform@synthetic.test';
    mail.sent.length = 0;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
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

  // ------------------------------------------------------------------
  // Before the account exists
  // ------------------------------------------------------------------

  it('before the first demo sign-in, the account\'s address cannot be claimed by signing up or registering', async () => {
    expect(await account()).toBeUndefined();
    const signup = await post('/api/auth/signup', { practiceName: 'Synthetic Practice', email: KEPT, password: OTHER_PASSWORD, firstName: 'A', lastName: 'B' });
    expect(signup.status).toBe(400);
    expect(signup.body).toEqual({ message: 'Unable to create account with this email' });
    const register = await post('/api/auth/register', { email: KEPT.toUpperCase(), password: OTHER_PASSWORD, firstName: 'A', lastName: 'B' });
    expect(register.status).toBe(400);
    expect(register.body).toEqual({ message: 'Unable to create account with this email' });
    expect(await q('SELECT 1 FROM users')).toEqual([]);
    expect(await q('SELECT 1 FROM practices')).toEqual([]);
    expect(await sessionCount()).toBe(0);
    expect(mail.sent).toEqual([]);
  }, 120_000);

  it('signed out: the sample routes and the sign-in state answer 401', async () => {
    expect((await whoAmI()).status).toBe(401);
    for (const [name, url] of TOUR) expect((await get(url)).status, name).toBe(401);
  }, 120_000);

  // ------------------------------------------------------------------
  // Fresh account
  // ------------------------------------------------------------------

  it('a freshly created account: signs in, needs no enrollment, has the tour\'s role, and completes the tour', async () => {
    const { res, cookie, sid } = await signIn();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.user.role).toBe('billing');

    const row = await account();
    expect(row.role).toBe(accounts.DEMO_ENVIRONMENT_ACCOUNT_ROLE);
    expect(row.mfa_enabled).not.toBe(true);
    expect(row.mfa_secret).toBeNull();

    const me = await whoAmI(cookie);
    expect(me.status).toBe(200);
    expect(me.body.mfaRequired).toBe(false);
    expect(me.body.mfaChallengeRequired).toBe(false);
    expect(me.body.role).toBe('billing');

    const sess = await storedSession(sid);
    const practice = await one('SELECT id FROM practices WHERE is_demo = true');
    expect(sess.demoSignIn).toMatchObject({ userId: row.id, practiceId: practice.id, epoch: await reset.readDemoResetEpoch() });
    expect(sess.demoSignIn.sig).toMatch(/^[0-9a-f]{64}$/);
    expect(Math.abs(sess.demoSignIn.issuedAt - Date.now())).toBeLessThan(60_000);

    await expectTour(cookie);
    await expectNoEnrollment();
  }, 180_000);

  it('the tour needs no administrator: user management, invitations and settings are refused to the account', async () => {
    const { cookie } = await signIn();
    expect((await get('/api/users', cookie)).status).toBe(403);
    expect((await get('/api/invites', cookie)).status).toBe(403);
    expect((await get('/api/sso/config', cookie)).status).toBe(403);
    expect((await get('/api/mcp-api-keys', cookie)).status).toBe(403);
    await expectTour(cookie);
  }, 180_000);

  // ------------------------------------------------------------------
  // The only door
  // ------------------------------------------------------------------

  it('password sign-in is refused for the account, with its real password, and leaves no session or trace', async () => {
    const before = await snapshot();
    const sessions = await sessionCount();
    const res = await post('/api/auth/login', { email: KEPT, password: accounts.DEMO_ACCOUNTS[KEPT].password });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
    expect(res.headers['set-cookie']).toBeUndefined();
    const upper = await post('/api/auth/login', { email: ` ${KEPT.toUpperCase()} `, password: accounts.DEMO_ACCOUNTS[KEPT].password });
    expect(upper.status).toBe(401);
    expect(await sessionCount()).toBe(sessions);
    expect(await snapshot()).toBe(before);
  }, 120_000);

  it('recovery cannot change the account: no reset token is created, a planted token is refused and removed, a planted verification token is refused', async () => {
    const before = await snapshot();
    const forgot = await post('/api/auth/forgot-password', { email: KEPT });
    expect(forgot.status).toBe(200);
    expect(forgot.body).toEqual({ message: 'If an account exists with this email, you will receive a password reset link.' });
    expect(await snapshot()).toBe(before);
    expect(mail.sent).toEqual([]);

    // A token that could only be there if something else had put it there.
    await pool.query("UPDATE users SET password_reset_token = 'planted-reset-token', password_reset_expires = NOW() + interval '1 hour' WHERE lower(email) = $1", [KEPT]);
    const hashBefore = (await account()).password_hash;
    const resetAttempt = await post('/api/auth/reset-password', { token: 'planted-reset-token', password: OTHER_PASSWORD });
    expect(resetAttempt.status).toBe(400);
    expect(resetAttempt.body).toEqual({ message: 'Invalid or expired reset token' });
    const after = await account();
    expect(after.password_hash).toBe(hashBefore);
    expect(after.password_reset_token).toBeNull();

    await pool.query("UPDATE users SET email_verification_token = 'planted-verify-token', email_verification_expires = NOW() + interval '1 hour' WHERE lower(email) = $1", [KEPT]);
    const verifiedBefore = (await account()).email_verified;
    const verify = await post('/api/auth/verify-email', { token: 'planted-verify-token' });
    expect(verify.status).toBe(400);
    expect((await account()).email_verified).toBe(verifiedBefore);
    await pool.query('UPDATE users SET email_verification_token = NULL, email_verification_expires = NULL WHERE lower(email) = $1', [KEPT]);
    expect(mail.sent).toEqual([]);
  }, 120_000);

  it('single sign-on cannot enter, link or create the account', async () => {
    const practice = await one('SELECT id FROM practices WHERE is_demo = true');
    const before = await snapshot();
    const sessions = await sessionCount();
    for (const email of [KEPT, KEPT.toUpperCase()]) {
      const redirects: string[] = [];
      const fakeReq: any = { session: { regenerate: () => { throw new Error('must not regenerate'); } }, login: () => { throw new Error('must not sign in'); } };
      const fakeRes: any = { redirect: (to: string) => { redirects.push(to); } };
      await sso.completeOidcLogin(fakeReq, fakeRes, {
        externalId: 'synthetic-external-id', email, firstName: 'X', lastName: 'Y', provider: 'oidc', practiceId: practice.id,
      });
      expect(redirects).toEqual(['/?sso_error=not_available']);
    }
    expect(await snapshot()).toBe(before);
    expect(await sessionCount()).toBe(sessions);
    expect(await q("SELECT 1 FROM users WHERE sso_external_id = 'synthetic-external-id'")).toEqual([]);
  }, 120_000);

  // ------------------------------------------------------------------
  // Nothing a visitor sends changes the account
  // ------------------------------------------------------------------

  it('signed in as the account: enrollment, verification, disable, challenge, role, invitations and keys are refused and write nothing', async () => {
    const { cookie } = await signIn();
    const me = await account();
    const before = await snapshot();
    const invitesBefore = (await one('SELECT count(*)::int AS n FROM invites')).n;
    const attempts: Array<[string, request.Test]> = [
      ['enrol', post('/api/mfa/setup', {}, cookie)],
      ['verify', post('/api/mfa/verify', { token: '123456' }, cookie)],
      ['disable', post('/api/mfa/disable', { token: '123456' }, cookie)],
      ['challenge', post('/api/mfa/challenge', { token: '123456' }, cookie)],
      ['make admin', post('/api/setup/make-admin', {}, cookie)],
      ['own role', patch(`/api/users/${me.id}/role`, { role: 'admin' }, cookie)],
      ['own second-factor reset', post(`/api/users/${me.id}/mfa/reset`, {}, cookie)],
      ['invite', post('/api/invites', { email: 'new-person@synthetic.test', role: 'admin' }, cookie)],
      ['accept invite', post('/api/invites/some-token/accept', {}, cookie)],
      ['api key', post('/api/mcp-api-keys', { name: 'x' }, cookie)],
      ['sso settings', post('/api/sso/config', { protocol: 'oidc' }, cookie)],
    ];
    for (const [name, attempt] of attempts) {
      const res = await attempt;
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body.code, name).toBe('DEMO_ACCOUNT_FIXED');
    }
    expect(await snapshot()).toBe(before);
    expect((await one('SELECT count(*)::int AS n FROM invites')).n).toBe(invitesBefore);
    await expectNoEnrollment();
    expect(mail.sent).toEqual([]);
    // and the session is still good for the tour
    expect((await get('/api/patients', cookie)).status).toBe(200);
  }, 120_000);

  it('another account on the sample practice keeps today\'s behaviour, and still cannot change or invite a demo sign-in account', async () => {
    const practice = await one('SELECT id FROM practices WHERE is_demo = true');
    const { hashPassword } = await import('../services/passwordService');
    await storageModule.storage.createUserWithPassword({
      email: OTHER_ADMIN, passwordHash: await hashPassword(OTHER_PASSWORD), firstName: 'Other', lastName: 'Admin', practiceId: practice.id, role: 'admin',
    } as any);
    await pool.query('UPDATE users SET email_verified = true WHERE email = $1', [OTHER_ADMIN]);

    // Password sign-in works for an account that is not a demo sign-in account.
    const login = await post('/api/auth/login', { email: OTHER_ADMIN, password: OTHER_PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const cookie = cookieOf(login);
    // Its sign-in state is the ordinary one (not enrolled, so enrollment is asked for)...
    const me = await whoAmI(cookie);
    expect(me.body.mfaRequired).toBe(true);
    // ...and the existing sample-practice rule at the gates applies to it as before.
    expect((await get('/api/patients', cookie)).status).toBe(200);
    expect((await get('/api/users', cookie)).status).toBe(200);

    const target = await account();
    const before = await snapshot();
    const role = await patch(`/api/users/${target.id}/role`, { role: 'admin' }, cookie);
    expect(role.status).toBe(403);
    expect(role.body.code).toBe('DEMO_ACCOUNT_FIXED');
    const mfaReset = await post(`/api/users/${target.id}/mfa/reset`, {}, cookie);
    expect(mfaReset.status).toBe(403);
    const invite = await post('/api/invites', { email: KEPT_TWO, role: 'admin' }, cookie);
    expect(invite.status).toBe(400);
    expect(await q('SELECT 1 FROM invites WHERE lower(email) = $1', [KEPT_TWO])).toEqual([]);
    expect(await snapshot()).toBe(before);
    expect(mail.sent).toEqual([]);

    await pool.query('DELETE FROM sessions WHERE sid = $1', [sidOf(cookie)]);
    await pool.query('DELETE FROM users WHERE email = $1', [OTHER_ADMIN]);
  }, 120_000);

  // ------------------------------------------------------------------
  // Sessions that must not work
  // ------------------------------------------------------------------

  describe('a session of the account that the demo sign-in did not issue as it stands', () => {
    const refusedButStateUnchanged = async (cookie: string) => {
      await expectRefusedEverywhere(cookie);
      const me = await whoAmI(cookie);
      // The sign-in state keeps the ordinary answer: not enrolled, so enrollment is asked for.
      expect(me.status).toBe(200);
      expect(me.body.mfaRequired).toBe(true);
      // and nothing can be changed from it either
      expect((await post('/api/mfa/setup', {}, cookie)).status).toBe(401);
    };

    it('no mark', async () => {
      const { cookie, sid } = await signIn();
      await expectTour(cookie);
      await editSession(sid, (sess) => { delete sess.demoSignIn; });
      await refusedButStateUnchanged(cookie);
    }, 120_000);

    it('a mark copied from another session of the same account', async () => {
      const a = await signIn();
      const b = await signIn();
      const markA = (await storedSession(a.sid)).demoSignIn;
      await editSession(b.sid, (sess) => { sess.demoSignIn = markA; });
      await refusedButStateUnchanged(b.cookie);
      expect((await get('/api/patients', a.cookie)).status).toBe(200);
    }, 120_000);

    it('a mark with any field edited: issue time, epoch, practice, account', async () => {
      const edits: Array<[string, (mark: any) => void]> = [
        ['issue time moved later', (mark) => { mark.issuedAt += 30 * MIN; }],
        ['epoch', (mark) => { mark.epoch += 1; }],
        ['practice', (mark) => { mark.practiceId += 1; }],
        ['account', (mark) => { mark.userId = `${mark.userId}x`; }],
        ['signature', (mark) => { mark.sig = mark.sig.replace(/^./, (c: string) => (c === '0' ? '1' : '0')); }],
        ['signature removed', (mark) => { delete mark.sig; }],
        ['not an object', () => {}],
      ];
      for (const [name, change] of edits) {
        const { cookie, sid } = await signIn();
        await editSession(sid, (sess) => {
          if (name === 'not an object') sess.demoSignIn = true;
          else change(sess.demoSignIn);
        });
        const res = await get('/api/patients', cookie);
        expect(res.status, name).toBe(401);
      }
    }, 180_000);

    it('a mark that could only come from the browser is ignored: headers, query and body carry no weight', async () => {
      const { cookie, sid } = await signIn();
      const mark = (await storedSession(sid)).demoSignIn;
      await editSession(sid, (sess) => { delete sess.demoSignIn; });
      const res = await https(request(server).get('/api/patients'))
        .query({ demoSignIn: JSON.stringify(mark), demo: 'true' })
        .set('Cookie', cookie)
        .set('X-Demo-Sign-In', JSON.stringify(mark));
      expect(res.status).toBe(401);
      const me = await https(request(server).get('/api/auth/user')).query({ demoSignIn: JSON.stringify(mark) }).set('Cookie', cookie);
      expect(me.body.mfaRequired).toBe(true);
    }, 120_000);

    it('the session\'s reset stamp and the mark\'s epoch must both be the current one', async () => {
      const { cookie, sid } = await signIn();
      // An earlier epoch in the mark, re-signed by nobody: refused.
      await editSession(sid, (sess) => { sess.demoSignIn.epoch -= 1; });
      expect((await get('/api/patients', cookie)).status).toBe(401);
    }, 120_000);

    it('the account is no longer the seeded one: another practice, no practice, another role', async () => {
      const { cookie } = await signIn();
      const me = await account();
      const other = await storageModule.storage.createPractice({ name: 'Synthetic Other Practice' } as any);
      const cases: Array<[string, string, unknown[]]> = [
        ['another practice', 'UPDATE users SET practice_id = $2 WHERE id = $1', [me.id, other.id]],
        ['no practice', 'UPDATE users SET practice_id = NULL WHERE id = $1', [me.id]],
        ['administrator role', "UPDATE users SET role = 'admin' WHERE id = $1", [me.id]],
        ['therapist role', "UPDATE users SET role = 'therapist' WHERE id = $1", [me.id]],
      ];
      for (const [name, sql, params] of cases) {
        await pool.query(sql, params);
        for (const [tour, url] of TOUR) expect((await get(url, cookie)).status, `${name}: ${tour}`).toBe(401);
        await pool.query('UPDATE users SET practice_id = $2, role = $3 WHERE id = $1', [me.id, me.practice_id, me.role]);
        expect((await get('/api/patients', cookie)).status, `${name}: restored`).toBe(200);
      }
      // The sample practice losing its flag refuses everyone on it.
      await pool.query('UPDATE practices SET is_demo = false WHERE id = $1', [me.practice_id]);
      expect((await get('/api/patients', cookie)).status).toBe(401);
      await pool.query('UPDATE practices SET is_demo = true WHERE id = $1', [me.practice_id]);
      await pool.query('DELETE FROM practices WHERE id = $1', [other.id]);
      expect((await get('/api/patients', cookie)).status).toBe(200);
    }, 180_000);

    it('a platform administrator address is never eligible, even with a session the demo sign-in issued', async () => {
      const { cookie } = await signIn();
      await expectTour(cookie);
      process.env.PLATFORM_ADMIN_EMAILS = `platform@synthetic.test,${KEPT}`;
      await expectRefusedEverywhere(cookie);
      const me = await whoAmI(cookie);
      expect(me.body.mfaRequired).toBe(true);
      // signing in again does not help
      const again = await signIn();
      await expectRefusedEverywhere(again.cookie);
    }, 120_000);

    it('what cannot be verified is refused: the practice lookup, the epoch, the account lookup', async () => {
      const { cookie } = await signIn();
      const practiceLookup = vi.spyOn(storageModule.storage, 'getDemoPractice').mockRejectedValue(new Error('synthetic lookup failure'));
      expect((await get('/api/patients', cookie)).status).toBe(401);
      expect((await whoAmI(cookie)).body.mfaRequired).toBe(true);
      practiceLookup.mockRestore();

      const none = vi.spyOn(storageModule.storage, 'getDemoPractice').mockResolvedValue(undefined as any);
      expect((await get('/api/patients', cookie)).status).toBe(401);
      none.mockRestore();

      const accountLookup = vi.spyOn(storageModule.storage, 'getUser').mockRejectedValue(new Error('synthetic lookup failure'));
      const refused = await get('/api/patients', cookie);
      expect([401, 500]).toContain(refused.status);
      expect(refused.status).not.toBe(200);
      accountLookup.mockRestore();

      expect((await get('/api/patients', cookie)).status).toBe(200);
    }, 120_000);

    it('the sign-in itself refuses when the stored account read back is not the one being signed in', async () => {
      const real = storageModule.storage.getUserByEmail.bind(storageModule.storage);
      const sessions = await sessionCount();
      for (const change of [(u: any) => ({ ...u, practiceId: u.practiceId + 1 }), (u: any) => ({ ...u, id: `${u.id}x` }), () => undefined]) {
        let calls = 0;
        const spy = vi.spyOn(storageModule.storage, 'getUserByEmail').mockImplementation(async (email: string) => {
          const found = await real(email);
          return ++calls >= 2 ? (change(found) as any) : found;
        });
        const res = await post('/api/demo-login');
        spy.mockRestore();
        expect(res.status).toBe(500);
        expect(res.headers['set-cookie']).toBeUndefined();
      }
      expect(await sessionCount()).toBe(sessions);
      expect((await signIn()).res.status).toBe(200);
    }, 120_000);

    it('with the demo sign-in switched off, an existing session is refused and the sign-in answers 404', async () => {
      const { cookie } = await signIn();
      process.env.DEMO_LOGIN_ENABLED = 'false';
      await expectRefusedEverywhere(cookie);
      expect((await whoAmI(cookie)).body.mfaRequired).toBe(true);
      expect((await post('/api/demo-login')).status).toBe(404);
    }, 120_000);
  });

  // ------------------------------------------------------------------
  // Lifetime
  // ------------------------------------------------------------------

  it('ends exactly two hours after it was issued, however active: used every 20 minutes, good at 1:59:59, gone at 2:00:00', async () => {
    const { cookie, sid } = await signIn();
    const issuedAt = (await storedSession(sid)).demoSignIn.issuedAt as number;
    for (let minute = 20; minute <= 100; minute += 20) {
      advance(20 * MIN);
      expect((await get('/api/patients', cookie)).status, `at ${minute} minutes`).toBe(200);
      expect((await whoAmI(cookie)).body.mfaRequired).toBe(false);
      // activity did not move the issue time
      expect((await storedSession(sid)).demoSignIn.issuedAt).toBe(issuedAt);
    }
    advance(issuedAt + 2 * 60 * MIN - 1_000 - Date.now()); // 1:59:59
    expect((await get('/api/patients', cookie)).status).toBe(200);
    advance(issuedAt + 2 * 60 * MIN - Date.now()); // 2:00:00
    expect((await get('/api/patients', cookie)).status).toBe(401);
    expect((await whoAmI(cookie)).status).toBe(401);
    expect(await storedSession(sid)).toBeUndefined();
    // a new sign-in starts a new two hours
    const again = await signIn();
    expect((await get('/api/patients', again.cookie)).status).toBe(200);
  }, 180_000);

  it('ends after thirty idle minutes', async () => {
    const { cookie } = await signIn();
    advance(29 * MIN);
    expect((await get('/api/patients', cookie)).status).toBe(200);
    advance(31 * MIN);
    expect((await get('/api/patients', cookie)).status).toBe(401);
    expect((await whoAmI(cookie)).status).toBe(401);
  }, 120_000);

  it('a request already under way when the two hours end cannot bring the session back or extend it', async () => {
    const { cookie, sid } = await signIn();
    for (let i = 0; i < 5; i++) {
      advance(23 * MIN);
      expect((await get('/api/patients', cookie)).status).toBe(200);
    } // 1:55
    let release: () => void = () => {};
    holdUntil = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { holdEntered = resolve; });
    const held = get('/api/test/held', cookie).then((res) => res);
    await entered;
    advance(6 * MIN); // 2:01, with the request still open
    release();
    await held;
    holdEntered = null;
    holdUntil = Promise.resolve();
    expect(await storedSession(sid)).toBeUndefined();
    expect((await get('/api/patients', cookie)).status).toBe(401);
    expect((await whoAmI(cookie)).status).toBe(401);
  }, 180_000);

  // ------------------------------------------------------------------
  // Reset
  // ------------------------------------------------------------------

  it('after a nightly reset: old sessions are out (one mid-request), the restored account is the baseline, and a new sign-in completes the tour with no enrollment', async () => {
    const idle = await signIn();
    const busy = await signIn(KEPT_TWO);
    let release: () => void = () => {};
    holdUntil = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { holdEntered = resolve; });
    const held = get('/api/test/held', busy.cookie).then((res) => res);
    await entered;

    const epochBefore = await reset.readDemoResetEpoch();
    const result = await runReset();
    expect(result.outcome, result.reason ?? '').toBe('completed');
    expect(await reset.readDemoResetEpoch()).toBeGreaterThan(epochBefore);
    release();
    await held;
    holdEntered = null;
    holdUntil = Promise.resolve();

    expect(await sessionCount()).toBe(0);
    for (const old of [idle, busy]) {
      expect((await whoAmI(old.cookie)).status).toBe(401);
      expect((await get('/api/patients', old.cookie)).status).toBe(401);
    }
    for (const email of [KEPT, KEPT_TWO]) {
      const row = await account(email);
      expect(row.role, email).toBe('billing');
      expect(row.mfa_enabled, email).toBe(false);
      expect(row.mfa_secret, email).toBeNull();
    }

    const fresh = await signIn();
    expect(fresh.res.status, JSON.stringify(fresh.res.body)).toBe(200);
    const me = await whoAmI(fresh.cookie);
    expect(me.body.mfaRequired).toBe(false);
    expect(me.body.mfaChallengeRequired).toBe(false);
    expect((await storedSession(fresh.sid)).demoSignIn.epoch).toBe(await reset.readDemoResetEpoch());
    await expectTour(fresh.cookie);
    await expectNoEnrollment();
  }, 240_000);

  it('an account that had been given the administrator role is put back to the baseline by the next sign-in and by the reset', async () => {
    const me = await account();
    await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [me.id]);
    const { res, cookie } = await signIn();
    expect(res.body.user.role).toBe('billing');
    expect((await account()).role).toBe('billing');
    expect((await get('/api/users', cookie)).status).toBe(403);

    await pool.query("UPDATE users SET role = 'admin', mfa_enabled = true WHERE id = $1", [me.id]);
    expect((await runReset()).outcome).toBe('completed');
    const restored = await account();
    expect(restored.role).toBe('billing');
    expect(restored.mfa_enabled).toBe(false);
  }, 240_000);

  // ------------------------------------------------------------------
  // Outside the demo environment
  // ------------------------------------------------------------------

  it('with the demo environment switch off, every new branch is inert: the ordinary answers come back', async () => {
    const { cookie } = await signIn();
    const me = await account();
    process.env.DEMO_ENVIRONMENT = 'false';

    // Sign-in state: the ordinary answer for an account that is not enrolled,
    // even though the session carries a valid mark.
    const state = await whoAmI(cookie);
    expect(state.body.mfaRequired).toBe(true);
    expect(state.body.mfaChallengeRequired).toBe(false);

    // The boundary does nothing: the existing sample-practice rule at the gates decides, as before.
    expect((await get('/api/patients', cookie)).status).toBe(200);
    await editSession(sidOf(cookie), (sess) => { delete sess.demoSignIn; });
    expect((await get('/api/patients', cookie)).status).toBe(200);

    // The account routes answer as they always have (their own checks, not this change's).
    const setup = await post('/api/mfa/setup', {}, cookie);
    expect(setup.body.code).not.toBe('DEMO_ACCOUNT_FIXED');
    const role = await patch(`/api/users/${me.id}/role`, { role: 'admin' }, cookie);
    expect(role.body.code).not.toBe('DEMO_ACCOUNT_FIXED');

    // Recovery behaves as for any account: a token is created.
    const forgot = await post('/api/auth/forgot-password', { email: KEPT });
    expect(forgot.status).toBe(200);
    expect((await account()).password_reset_token).toBeTruthy();
    await pool.query('UPDATE users SET password_reset_token = NULL, password_reset_expires = NULL, mfa_secret = NULL WHERE id = $1', [me.id]);

    // Password sign-in is evaluated by the ordinary strategy (and succeeds with the account's password).
    const login = await post('/api/auth/login', { email: KEPT, password: accounts.DEMO_ACCOUNTS[KEPT].password });
    expect(login.status, JSON.stringify(login.body)).toBe(200);

    // Outside the demo environment the account's role is the one it has always had.
    expect(accounts.demoAccountBaselineRole(KEPT, false)).toBe('admin');
    expect(accounts.demoAccountBaselineRole(KEPT, true)).toBe('billing');
  }, 180_000);
});
