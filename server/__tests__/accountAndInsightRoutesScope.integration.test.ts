/**
 * Practice scope on the staff invite routes (routes/auth.ts) and the AI
 * insights routes (routes/ai-insights.ts), against a real PostgreSQL with
 * real signed-in sessions:
 *
 *   POST /api/invites                 an invite is created only in the
 *                                     inviter's own practice
 *   POST /api/invites/:token/accept   an invite is accepted only by the
 *                                     account it was addressed to, in the
 *                                     invite's practice
 *   /api/ai-insights/*                act in the caller's own practice only
 *   GET /api/therapists/:id/signature the caller's own record, or a colleague
 *                                     in the caller's own practice
 *   POST /api/admin/reset-demo-data   (routes/admin.ts) acts only in the
 *                                     caller's own practice, and only when
 *                                     that is the demo practice
 *
 * What is real here:
 *  - both routers, mounted at the prefixes server/routes.ts registers them
 *    under, and the REAL /api/auth/register route that turns an invite into
 *    an account;
 *  - authentication: express-session + passport with the same pass-through
 *    serializers as setupAuth(), the REAL /api/auth/login route (password
 *    login, argon2 hashes), the REAL isAuthenticated middleware and the
 *    invite routes' own admin guard, so the caller's practice and role are
 *    re-read from the database on every request;
 *  - storage, PHI encryption and the database.
 *
 * What is not (by design):
 *  - the insight generation service is a stub, so no model is ever called;
 *  - the logger and outbound email are mocked;
 *  - the login and registration rate limiters are pass-throughs (this file
 *    signs in more accounts from one address than the login limiter allows);
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA) and the other routers from
 *    registerRoutes() are not mounted. Where the two routers are mounted is
 *    checked by a source scan below.
 *
 * Refusals are asserted as a status plus unchanged rows. Synthetic data only.
 *
 * Self-skips unless ACCOUNT_SCOPE_DATABASE_URL is set (an EMPTY local scratch
 * Postgres). The full schema is generated into it and dropped after.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import session from 'express-session';
import passport from 'passport';
import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Client, Pool } from 'pg';

const DB_URL = process.env.ACCOUNT_SCOPE_DATABASE_URL ?? '';
const run = DB_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');

if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
// Deterministic allowlist for this file rather than the real default.
process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@synthetic.test';

const { generateInsights, triggerHardDeletionNow } = vi.hoisted(() => ({
  generateInsights: vi.fn(),
  triggerHardDeletionNow: vi.fn(),
}));

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../email', () => ({
  sendPasswordResetEmail: vi.fn(),
  sendEmailVerificationEmail: vi.fn(),
  sendSecurityAlertEmail: vi.fn(),
}));
vi.mock('../services/emailService', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../scheduler', () => ({ triggerHardDeletionNow }));
vi.mock('../services/aiLearningService', () => ({
  generateInsights,
  getRecommendationsForClaim: vi.fn().mockResolvedValue([]),
}));
vi.mock('../middleware/rate-limiter', async (importOriginal) => {
  const pass = (_req: any, _res: any, next: any) => next();
  return { ...(await importOriginal<typeof import('../middleware/rate-limiter')>()), authLimiter: pass, registrationLimiter: pass };
});
vi.mock('../db', async () => {
  const url = process.env.ACCOUNT_SCOPE_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'account-scope-schema-'));
  execFileSync(
    'npx',
    ['drizzle-kit', 'generate', '--dialect', 'postgresql', '--schema', 'shared/schema.ts', '--out', out],
    { cwd: REPO_ROOT, stdio: 'pipe', timeout: 180_000 },
  );
  const sqlFile = readdirSync(out).find((f) => f.endsWith('.sql'));
  if (!sqlFile) throw new Error(`drizzle-kit generate produced no SQL in ${out}`);
  const statements = readFileSync(path.join(out, sqlFile), 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'",
    );
    if (existing.rows[0].n > 0) throw new Error('ACCOUNT_SCOPE_DATABASE_URL must point at an empty database');
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

type Agent = request.SuperAgentTest;

run('invite and insight routes: practice scope against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let asAdminA: Agent;
  let asTherapistA: Agent;
  let asAdminB: Agent;
  let asTherapistB: Agent;
  let asPlatform: Agent; // platform admin, member of practice B
  let asNoPractice: Agent; // admin who belongs to no practice

  const PRACTICE_A = 99001;
  const PRACTICE_B = 99002;
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const PAYER_A = 'SYN-PAYER-A';
  const PAYER_B = 'SYN-PAYER-B';

  const ids: Record<string, string> = {};
  let insightA: number;
  let insightA2: number; // dismissed by its own practice below
  let insightB: number;

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  /** Everything a refused request could have changed, as one comparable value. */
  async function snapshot() {
    return {
      invites: await q('SELECT id, practice_id, email, role, status, invited_by_id, accepted_at FROM invites ORDER BY id'),
      users: await q('SELECT id, practice_id, role FROM users ORDER BY id'),
      insights: await q('SELECT id, practice_id, is_active FROM ai_model_insights ORDER BY id'),
      learning: (await q('SELECT count(*)::int AS n FROM ai_learning_data'))[0].n,
    };
  }
  async function expectNoChange(attempt: () => Promise<void>) {
    const before = await snapshot();
    await attempt();
    expect(await snapshot()).toEqual(before);
  }
  const userRow = async (id: string) => (await q('SELECT id, practice_id, role FROM users WHERE id = $1', [id]))[0];
  const inviteRow = async (id: number) => (await q('SELECT * FROM invites WHERE id = $1', [id]))[0];
  const pendingInvitesIn = async (practiceId: number) =>
    (await q("SELECT count(*)::int AS n FROM invites WHERE practice_id = $1 AND status = 'pending'", [practiceId]))[0].n as number;
  /** A pending invite written straight to the table, as if created earlier. */
  const seedInvite = async (practiceId: number, email: string, role: string, invitedBy: string, token: string) =>
    (await storage.createInvite({
      practiceId, email, role, token, invitedById: invitedBy, status: 'pending', expiresAt: new Date(Date.now() + 86_400_000),
    })).id as number;

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');

    await q('INSERT INTO practices (id, name) VALUES ($1,$2), ($3,$4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);

    const passwordHash = await hashPassword(PASSWORD);
    const mkUser = async (key: string, practiceId: number | undefined, role: string) => {
      ids[key] = (await storage.createUserWithPassword({
        email: `${key}@synthetic.test`, passwordHash, firstName: 'Syn', lastName: key, practiceId, role,
      })).id as string;
    };
    await mkUser('admin-a', PRACTICE_A, 'admin');
    await mkUser('therapist-a', PRACTICE_A, 'therapist');
    await mkUser('admin-b', PRACTICE_B, 'admin');
    await mkUser('therapist-b', PRACTICE_B, 'therapist');
    await mkUser('platform-admin', PRACTICE_B, 'admin');
    await mkUser('no-practice', undefined, 'admin');

    const mkInsight = async (practiceId: number, payer: string) =>
      (await q(
        `INSERT INTO ai_model_insights (practice_id, insight_type, payer_name, title, description, confidence, data_points)
         VALUES ($1, 'denial_pattern', $2, $3, 'synthetic description', 0.80, 5) RETURNING id`,
        [practiceId, payer, `synthetic insight ${payer}`],
      ))[0].id as number;
    insightA = await mkInsight(PRACTICE_A, PAYER_A);
    insightA2 = await mkInsight(PRACTICE_A, PAYER_A);
    insightB = await mkInsight(PRACTICE_B, PAYER_B);
    for (const [practiceId, payer] of [[PRACTICE_A, PAYER_A], [PRACTICE_A, PAYER_A], [PRACTICE_B, PAYER_B]] as Array<[number, string]>) {
      await q(
        `INSERT INTO ai_learning_data (practice_id, cpt_code, icd10_code, payer_name, submitted_amount, paid_amount, outcome, denial_reason)
         VALUES ($1, '97530', 'F84.0', $2, 100.00, 0.00, 'denied', $3)`,
        [practiceId, payer, `synthetic reason ${payer}`],
      );
    }

    generateInsights.mockResolvedValue({ generated: 0, openAiAvailable: false });

    const { default: localAuthRoutes } = await import('../routes/localAuth');
    const { default: authRouter } = await import('../routes/auth');
    const { default: aiInsightsRouter } = await import('../routes/ai-insights');
    const { default: adminRouter } = await import('../routes/admin');

    app = express();
    app.use(express.json());
    app.use(session({
      secret: 'synthetic-test-session-secret-at-least-32-characters',
      resave: false,
      saveUninitialized: false,
      rolling: true,
      name: 'therapybill.sid',
      cookie: { httpOnly: true, secure: false, sameSite: 'lax' },
    }));
    app.use(passport.initialize());
    app.use(passport.session());
    passport.serializeUser((user: any, cb) => cb(null, user));
    passport.deserializeUser((user: any, cb) => cb(null, user));
    app.use('/api/auth', localAuthRoutes);
    app.use('/api', authRouter);
    app.use('/api/ai-insights', aiInsightsRouter);
    app.use('/api', adminRouter);

    const login = async (key: string) => {
      const agent = request.agent(app);
      const res = await agent.post('/api/auth/login').send({ email: `${key}@synthetic.test`, password: PASSWORD });
      expect(res.status, `login ${key}`).toBe(200);
      return agent;
    };
    asAdminA = await login('admin-a');
    asTherapistA = await login('therapist-a');
    asAdminB = await login('admin-b');
    asTherapistB = await login('therapist-b');
    asPlatform = await login('platform-admin');
    asNoPractice = await login('no-practice');
  }, 180_000);

  afterAll(async () => {
    if (pool) {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;').catch(() => {});
      await pool.end();
    }
    const mocked: any = await import('../db');
    if (mocked.pool) await mocked.pool.end().catch(() => {});
  });

  it('the two routers are mounted where this file mounts them', () => {
    const routesTs = readFileSync(path.join(REPO_ROOT, 'server', 'routes.ts'), 'utf8');
    expect([...routesTs.matchAll(/app\.use\('([^']+)',\s*authRouter\)/g)].map((m) => m[1])).toEqual(['/api']);
    expect([...routesTs.matchAll(/app\.use\('([^']+)',\s*aiInsightsRouter\)/g)].map((m) => m[1])).toEqual(['/api/ai-insights']);
    expect([...routesTs.matchAll(/app\.use\('([^']+)',\s*adminRouter\)/g)].map((m) => m[1])).toEqual(['/api']);
    const dir = path.join(REPO_ROOT, 'server', 'routes');
    const declaring = readdirSync(dir)
      .filter((f) => f.endsWith('.ts'))
      .filter((f) => /\.post\(\s*['"`]\/invites/.test(readFileSync(path.join(dir, f), 'utf8')));
    expect(declaring).toEqual(['auth.ts']);
  });

  it('an unauthenticated request is refused everywhere', async () => {
    await expectNoChange(async () => {
      expect((await request(app).post('/api/invites').send({ email: 'x@synthetic.test' })).status).toBe(401);
      expect((await request(app).post('/api/invites/any-token/accept').send({})).status).toBe(401);
      expect((await request(app).get('/api/ai-insights')).status).toBe(401);
      expect((await request(app).delete(`/api/ai-insights/${insightA}`)).status).toBe(401);
    });
  });

  describe('creating an invite', () => {
    it('is refused when it names another practice: no invite exists there and no account can be made from it', async () => {
      await expectNoChange(async () => {
        const res = await asAdminA.post('/api/invites').send({ email: 'outsider@synthetic.test', role: 'admin', practiceId: PRACTICE_B });
        expect(res.status).toBe(403);
        expect(res.body).not.toHaveProperty('invite');
        expect((await asAdminA.post(`/api/invites?practiceId=${PRACTICE_B}`).send({ email: 'outsider@synthetic.test', role: 'therapist', practiceId: String(PRACTICE_B) })).status).toBe(403);
        expect((await asAdminB.post('/api/invites').send({ email: 'outsider@synthetic.test', role: 'admin', practiceId: PRACTICE_A })).status).toBe(403);
      });
      expect(await pendingInvitesIn(PRACTICE_B)).toBe(0);
      expect(await pendingInvitesIn(PRACTICE_A)).toBe(0);

      // With no invite, the address cannot be registered into either practice.
      await expectNoChange(async () => {
        const res = await request(app).post('/api/auth/register').send({
          email: 'outsider@synthetic.test', password: PASSWORD, firstName: 'Syn', lastName: 'Outsider', inviteToken: 'not-a-real-token',
        });
        expect(res.status).toBe(400);
      });
    });

    it('a platform admin and an admin with no practice are held to the same rule', async () => {
      await expectNoChange(async () => {
        expect((await asPlatform.post('/api/invites').send({ email: 'outsider@synthetic.test', role: 'admin', practiceId: PRACTICE_A })).status).toBe(403);
        expect((await asNoPractice.post('/api/invites').send({ email: 'outsider@synthetic.test', role: 'admin', practiceId: PRACTICE_A })).status).toBe(403);
        expect((await asNoPractice.post('/api/invites').send({ email: 'outsider@synthetic.test', role: 'admin' })).status).toBe(403);
      });
    });

    it('a non-admin cannot create one', async () => {
      await expectNoChange(async () => {
        expect((await asTherapistA.post('/api/invites').send({ email: 'outsider@synthetic.test' })).status).toBe(403);
      });
    });

    it("in the inviter's own practice it works, and registering with it lands the account in that practice", async () => {
      const res = await asAdminA.post('/api/invites').send({ email: 'new-hire-a@synthetic.test', role: 'billing', practiceId: PRACTICE_A });
      expect(res.status).toBe(200);
      const row = await inviteRow(res.body.invite.id);
      expect(row).toMatchObject({ practice_id: PRACTICE_A, email: 'new-hire-a@synthetic.test', role: 'billing', status: 'pending', invited_by_id: ids['admin-a'] });
      expect(await pendingInvitesIn(PRACTICE_B)).toBe(0);

      const registered = await request(app).post('/api/auth/register').send({
        email: 'new-hire-a@synthetic.test', password: PASSWORD, firstName: 'Syn', lastName: 'NewHire', inviteToken: res.body.invite.token,
      });
      expect(registered.status).toBe(201);
      expect(await userRow(registered.body.user.id)).toMatchObject({ practice_id: PRACTICE_A, role: 'billing' });
      expect((await inviteRow(res.body.invite.id)).status).toBe('accepted');

      // Omitting the practice defaults to the inviter's own.
      const omitted = await asAdminB.post('/api/invites').send({ email: 'new-hire-b@synthetic.test', role: 'therapist' });
      expect(omitted.status).toBe(200);
      expect(await inviteRow(omitted.body.invite.id)).toMatchObject({ practice_id: PRACTICE_B, role: 'therapist' });
    });
  });

  describe('accepting an invite', () => {
    it("is refused for a signed-in user of another practice: their role and the invite are unchanged", async () => {
      const inviteId = await seedInvite(PRACTICE_A, 'someone-new@synthetic.test', 'admin', ids['admin-a'], 'tok-a-admin');
      await expectNoChange(async () => {
        const res = await asTherapistB.post('/api/invites/tok-a-admin/accept').send({});
        expect(res.status).toBe(403);
        expect(res.body).not.toHaveProperty('role');
        expect((await asAdminB.post('/api/invites/tok-a-admin/accept').send({})).status).toBe(403);
        expect((await asPlatform.post('/api/invites/tok-a-admin/accept').send({})).status).toBe(403);
        expect((await asNoPractice.post('/api/invites/tok-a-admin/accept').send({})).status).toBe(403);
      });
      expect(await userRow(ids['therapist-b'])).toMatchObject({ practice_id: PRACTICE_B, role: 'therapist' });
      expect((await inviteRow(inviteId)).status).toBe('pending');
    });

    it('is refused when the address matches but the account is in another practice', async () => {
      const inviteId = await seedInvite(PRACTICE_A, 'therapist-b@synthetic.test', 'admin', ids['admin-a'], 'tok-a-for-b');
      await expectNoChange(async () => {
        expect((await asTherapistB.post('/api/invites/tok-a-for-b/accept').send({})).status).toBe(403);
      });
      expect(await userRow(ids['therapist-b'])).toMatchObject({ practice_id: PRACTICE_B, role: 'therapist' });
      expect((await inviteRow(inviteId)).status).toBe('pending');
    });

    it('is refused when the practice matches but the invite was addressed to someone else', async () => {
      await expectNoChange(async () => {
        expect((await asTherapistA.post('/api/invites/tok-a-admin/accept').send({})).status).toBe(403);
      });
      expect((await userRow(ids['therapist-a'])).role).toBe('therapist');
    });

    it("is accepted by the account it was addressed to, in the invite's practice", async () => {
      const inviteId = await seedInvite(PRACTICE_A, 'Therapist-A@Synthetic.Test', 'billing', ids['admin-a'], 'tok-a-match');
      const res = await asTherapistA.post('/api/invites/tok-a-match/accept').send({});
      expect(res.status).toBe(200);
      expect(await userRow(ids['therapist-a'])).toMatchObject({ practice_id: PRACTICE_A, role: 'billing' });
      expect((await inviteRow(inviteId)).status).toBe('accepted');
      expect(await userRow(ids['therapist-b'])).toMatchObject({ practice_id: PRACTICE_B, role: 'therapist' });
    });
  });

  describe('reading a staff signature', () => {
    const url = (key: string, query = '') => `/api/therapists/${ids[key]}/signature${query}`;

    beforeAll(async () => {
      for (const [key, marker] of [['therapist-a', 'A'], ['therapist-b', 'B']] as const) {
        await q('UPDATE users SET digital_signature = $1, credentials = $2 WHERE id = $3', [`SYN-SIGNATURE-${marker}`, `SYN-CRED-${marker}`, ids[key]]);
      }
    });

    it('is answered for the caller themselves and for a colleague in the same practice', async () => {
      for (const [who, agent] of [['therapist A', asTherapistA], ['admin A', asAdminA]] as const) {
        const res = await agent.get(url('therapist-a'));
        expect(res.status, who).toBe(200);
        expect(res.body, who).toEqual({ signature: 'SYN-SIGNATURE-A', name: 'Syn therapist-a', credentials: 'SYN-CRED-A' });
      }
      expect((await asPlatform.get(url('therapist-b'))).body.signature).toBe('SYN-SIGNATURE-B');
    });

    it('reads as not found from any other practice, whatever practice the request names', async () => {
      const missing = await asAdminB.get('/api/therapists/no-such-user/signature');
      expect(missing.status).toBe(404);
      for (const [who, agent] of [['admin B', asAdminB], ['therapist B', asTherapistB], ['platform admin', asPlatform]] as const) {
        for (const query of ['', `?practiceId=${PRACTICE_A}`]) {
          const res = await agent.get(url('therapist-a', query));
          expect(res.status, `${who} ${query}`).toBe(404);
          expect(res.body, `${who} ${query}`).toEqual(missing.body);
        }
      }
      const res = await asAdminA.get(url('therapist-b', `?practiceId=${PRACTICE_B}`));
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toMatch(/SYN-SIGNATURE|SYN-CRED/);
      // An account in no practice reads nobody's, and nobody else reads theirs.
      expect((await asNoPractice.get(url('therapist-a'))).status).toBe(403);
      expect((await asAdminA.get(url('no-practice'))).status).toBe(404);
      expect((await request(app).get(url('therapist-a'))).status).toBe(401);
    });
  });

  describe('AI insights', () => {
    const NAMED: Array<[string, () => Agent, number, string, string]> = [
      ['an admin', () => asAdminB, PRACTICE_A, PAYER_B, PAYER_A],
      ['a non-admin', () => asTherapistB, PRACTICE_A, PAYER_B, PAYER_A],
      ['a platform admin', () => asPlatform, PRACTICE_A, PAYER_B, PAYER_A],
      ['an admin, in the other direction', () => asAdminA, PRACTICE_B, PAYER_A, PAYER_B],
    ];
    for (const [who, agent, named, ownPayer, otherPayer] of NAMED) {
      it(`${who} naming another practice still gets only their own practice's data`, async () => {
        const own = named === PRACTICE_A ? PRACTICE_B : PRACTICE_A;
        await expectNoChange(async () => {
          const list = await agent().get(`/api/ai-insights?practiceId=${named}`);
          expect(list.status).toBe(200);
          expect(list.body.insights.length).toBeGreaterThan(0);
          expect(list.body.insights.map((i: any) => i.practiceId)).toEqual(list.body.insights.map(() => own));
          expect(list.text).not.toContain(otherPayer);

          const outcomes = await agent().get(`/api/ai-insights/historical-outcomes?practiceId=${named}`);
          expect(outcomes.status).toBe(200);
          expect(outcomes.body.meta.practiceId).toBe(own);
          expect(outcomes.body.outcomes.length).toBeGreaterThan(0);
          expect(outcomes.body.outcomes.map((o: any) => o.practiceId)).toEqual(outcomes.body.outcomes.map(() => own));
          expect(outcomes.text).toContain(ownPayer);
          expect(outcomes.text).not.toContain(otherPayer);

          const dashboard = await agent().get(`/api/ai-insights/dashboard?practiceId=${named}`);
          expect(dashboard.status).toBe(200);
          expect(dashboard.text).not.toContain(otherPayer);

          generateInsights.mockClear();
          const generated = await agent().post(`/api/ai-insights/generate?practiceId=${named}`).send({ practiceId: named });
          expect(generated.status).toBe(200);
          expect(generateInsights.mock.calls).toEqual([[own]]);
        });
      });
    }

    it("dismissing another practice's insight is answered as not found and leaves it active", async () => {
      await expectNoChange(async () => {
        for (const agent of [asAdminB, asTherapistB, asPlatform]) {
          expect((await agent.delete(`/api/ai-insights/${insightA}?practiceId=${PRACTICE_A}`)).status).toBe(404);
          expect((await agent.delete(`/api/ai-insights/${insightA}`)).status).toBe(404);
        }
        expect((await asAdminA.delete(`/api/ai-insights/${insightB}?practiceId=${PRACTICE_B}`)).status).toBe(404);
      });
    });

    it('a caller who belongs to no practice is refused on every route', async () => {
      generateInsights.mockClear();
      await expectNoChange(async () => {
        for (const query of ['', '?practiceId=1', `?practiceId=${PRACTICE_A}`]) {
          expect((await asNoPractice.get(`/api/ai-insights${query}`)).status, query).toBe(403);
          expect((await asNoPractice.get(`/api/ai-insights/dashboard${query}`)).status, query).toBe(403);
          expect((await asNoPractice.get(`/api/ai-insights/historical-outcomes${query}`)).status, query).toBe(403);
          expect((await asNoPractice.post(`/api/ai-insights/generate${query}`)).status, query).toBe(403);
          expect((await asNoPractice.delete(`/api/ai-insights/${insightA}${query}`)).status, query).toBe(403);
        }
      });
      expect(generateInsights).not.toHaveBeenCalled();
    });

    it("the caller's own practice is unchanged: the page data loads and an insight can be dismissed", async () => {
      const list = await asAdminA.get('/api/ai-insights');
      expect(list.status).toBe(200);
      expect(list.body.insights.map((i: any) => i.id).sort()).toEqual([insightA, insightA2].sort());
      expect(list.body.summary.dataPointsAnalyzed).toBe(2);

      expect((await asAdminA.delete(`/api/ai-insights/${insightA2}`)).status).toBe(200);
      expect(await q('SELECT id, is_active FROM ai_model_insights ORDER BY id')).toEqual([
        { id: insightA, is_active: true }, { id: insightA2, is_active: false }, { id: insightB, is_active: true },
      ]);
    });
  });

  describe('payer settings and platform-wide operations', () => {
    let credentialA: number;
    let credentialB: number;

    beforeAll(async () => {
      const integration = (await q(
        `INSERT INTO payer_integrations (payer_name, payer_code, api_type, base_url, auth_method)
         VALUES ('Synthetic Payer', 'SYN-INT', 'rest', 'https://payer.synthetic.test', 'api_key') RETURNING id`,
      ))[0].id as number;
      const mkCredential = async (practiceId: number, marker: string) =>
        (await q(
          `INSERT INTO payer_credentials (practice_id, payer_integration_id, encrypted_credentials, credentials_iv, credentials_tag, credential_type)
           VALUES ($1, $2, $3, $4, $5, 'api_key') RETURNING id`,
          [practiceId, integration, `SYN-CIPHERTEXT-${marker}`, `SYN-IV-${marker}`, `SYN-TAG-${marker}`],
        ))[0].id as number;
      credentialA = await mkCredential(PRACTICE_A, 'A');
      credentialB = await mkCredential(PRACTICE_B, 'B');
      triggerHardDeletionNow.mockResolvedValue({ deletedCount: 0, errors: [] });
    });

    it("the payer list is the caller's own practice, without the stored secret, whatever practice the request names", async () => {
      for (const [who, agent, own, named] of [
        ['admin A', asAdminA, credentialA, PRACTICE_B],
        ['billing A', asTherapistA, credentialA, PRACTICE_B], // made billing staff by the invite accepted above
        ['admin B', asAdminB, credentialB, PRACTICE_A],
        ['platform admin', asPlatform, credentialB, PRACTICE_A],
      ] as const) {
        for (const query of ['', `?practiceId=${named}`]) {
          const res = await agent.get(`/api/admin/payer-integrations${query}`);
          expect(res.status, `${who} ${query}`).toBe(200);
          expect(res.body.map((c: any) => c.id), `${who} ${query}`).toEqual([own]);
          expect(JSON.stringify(res.body), `${who} ${query}`).not.toMatch(/SYN-CIPHERTEXT|SYN-IV|SYN-TAG|encryptedCredentials|credentialsIv|credentialsTag/);
        }
      }
      expect((await asNoPractice.get(`/api/admin/payer-integrations?practiceId=${PRACTICE_A}`)).status).toBe(403);
      expect((await asTherapistB.get('/api/admin/payer-integrations')).status).toBe(403);
    });

    it('the retention purge and the cache routes are refused for a practice admin and run for the platform admin', async () => {
      const routes = [
        ['post', '/api/admin/hard-delete-expired'],
        ['post', '/api/admin/cache/clear'],
        ['get', '/api/admin/cache/stats'],
      ] as const;
      const auditBefore = (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n;
      for (const [who, agent] of [['admin A', asAdminA], ['admin B', asAdminB], ['billing A', asTherapistA], ['therapist B', asTherapistB], ['no practice', asNoPractice]] as const) {
        for (const [method, url] of routes) {
          expect((await (agent as any)[method](url)).status, `${who} ${url}`).toBe(403);
        }
      }
      expect(triggerHardDeletionNow).not.toHaveBeenCalled();
      expect((await q('SELECT count(*)::int AS n FROM audit_log'))[0].n).toBe(auditBefore);

      for (const [method, url] of routes) {
        expect((await (asPlatform as any)[method](url)).status, `platform admin ${url}`).toBe(200);
      }
      expect(triggerHardDeletionNow).toHaveBeenCalledOnce();
    });
  });

  describe('demo data reset', () => {
    const CONFIRM = { confirm: 'RESET_ALL_DATA' };
    const COUNTED = ['patients', 'appointments', 'claims', 'treatment_sessions', 'payments', 'conversations'];
    let demoId: number;
    let asDemoAdmin: Agent;

    /** Row counts per table for one practice, plus its patient ids. */
    async function dataOf(practiceId: number) {
      const out: Record<string, any> = {};
      for (const table of COUNTED) out[table] = (await q(`SELECT count(*)::int AS n FROM ${table} WHERE practice_id = $1`, [practiceId]))[0].n;
      out.soap_notes = (await q('SELECT count(*)::int AS n FROM soap_notes WHERE session_id IN (SELECT id FROM treatment_sessions WHERE practice_id = $1)', [practiceId]))[0].n;
      out.patientIds = (await q('SELECT id FROM patients WHERE practice_id = $1 ORDER BY id', [practiceId])).map((r: any) => r.id);
      return out;
    }

    beforeAll(async () => {
      // Two ordinary practices with patients and no claims at all.
      for (const practiceId of [PRACTICE_A, PRACTICE_B]) {
        for (const n of [1, 2]) {
          await q("INSERT INTO patients (practice_id, first_name, last_name) VALUES ($1, 'Fake', $2)", [practiceId, `Synthetic ${n}`]);
        }
      }
      const { ensureDemoPractice } = await import('../services/demoPractice');
      demoId = (await ensureDemoPractice()).id;
      const { hashPassword } = await import('../services/passwordService');
      await storage.createUserWithPassword({
        email: 'demo-admin@synthetic.test', passwordHash: await hashPassword(PASSWORD), firstName: 'Syn', lastName: 'demo-admin', practiceId: demoId, role: 'admin',
      });
      asDemoAdmin = request.agent(app);
      expect((await asDemoAdmin.post('/api/auth/login').send({ email: 'demo-admin@synthetic.test', password: PASSWORD })).status).toBe(200);
    }, 180_000);

    it('is refused for every caller outside the demo practice, whatever practice the request names', async () => {
      const before = { a: await dataOf(PRACTICE_A), b: await dataOf(PRACTICE_B), demo: await dataOf(demoId) };
      expect(before.a.patients).toBe(2);
      expect(before.demo.patients).toBeGreaterThan(0);
      for (const [who, agent] of [['admin A', asAdminA], ['admin B', asAdminB], ['platform admin', asPlatform], ['no practice', asNoPractice]] as const) {
        for (const query of ['', `?practiceId=${demoId}`]) {
          const res = await agent.post(`/api/admin/reset-demo-data${query}`).send({ ...CONFIRM, practiceId: demoId });
          expect(res.status, `${who} ${query}`).toBe(403);
        }
      }
      expect((await asTherapistA.post('/api/admin/reset-demo-data').send(CONFIRM)).status).toBe(403);
      expect({ a: await dataOf(PRACTICE_A), b: await dataOf(PRACTICE_B), demo: await dataOf(demoId) }).toEqual(before);
    });

    it('from the demo practice it resets the demo practice only, and writes nothing to any other practice', async () => {
      const before = { a: await dataOf(PRACTICE_A), b: await dataOf(PRACTICE_B) };
      const demoBefore = await dataOf(demoId);

      const res = await asDemoAdmin.post(`/api/admin/reset-demo-data?practiceId=${PRACTICE_A}`).send({ ...CONFIRM, practiceId: PRACTICE_A });
      expect(res.status).toBe(200);
      expect(res.body.deletedRows).toBeGreaterThan(0);

      // The other practices are exactly as they were: nothing removed, nothing seeded into them.
      expect({ a: await dataOf(PRACTICE_A), b: await dataOf(PRACTICE_B) }).toEqual(before);
      // The demo practice was emptied and seeded afresh.
      const demoAfter = await dataOf(demoId);
      expect(demoAfter.patients).toBeGreaterThan(0);
      expect(demoAfter.patientIds.filter((id: number) => demoBefore.patientIds.includes(id))).toEqual([]);
      expect(demoAfter.claims).toBeGreaterThan(0);
      const audit = await q("SELECT practice_id, user_id FROM audit_log WHERE details->>'action' = 'reset_demo_data'");
      expect(audit).toHaveLength(1);
      expect(audit[0].practice_id).toBe(demoId);
    }, 180_000);

    it('clears clinical, billing and message records too, with no statement failing', async () => {
      const patientId = (await dataOf(demoId)).patientIds[0] as number;
      const therapistId = (await q("SELECT id FROM users WHERE email = 'demo-admin@synthetic.test'"))[0].id as string;
      const one = async (sql: string, params: any[]) => (await q(`${sql} RETURNING id`, params))[0].id as number;

      const cptId = (await q(
        `INSERT INTO cpt_codes (code, description) VALUES ('SYN01', 'synthetic code')
         ON CONFLICT (code) DO UPDATE SET description = EXCLUDED.description RETURNING id`,
      ))[0].id as number;
      const sessionId = await one(
        'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3,CURRENT_DATE,$4)',
        [demoId, patientId, therapistId, cptId],
      );
      const noteId = await one(
        "INSERT INTO soap_notes (session_id, subjective, objective, assessment, plan) VALUES ($1,'synthetic','synthetic','synthetic','synthetic')",
        [sessionId],
      );
      const planId = await one("INSERT INTO treatment_plans (patient_id, practice_id, title) VALUES ($1,$2,'synthetic plan')", [patientId, demoId]);
      const goalId = await one(
        "INSERT INTO treatment_goals (treatment_plan_id, patient_id, practice_id, goal_number, description) VALUES ($1,$2,$3,1,'synthetic goal')",
        [planId, patientId, demoId],
      );
      const seeded: Array<[string, number]> = [
        ['treatment_sessions', sessionId],
        ['soap_notes', noteId],
        ['treatment_plans', planId],
        ['treatment_goals', goalId],
        ['treatment_objectives', await one(
          "INSERT INTO treatment_objectives (goal_id, treatment_plan_id, objective_number, description) VALUES ($1,$2,1,'synthetic objective')", [goalId, planId])],
        ['treatment_interventions', await one("INSERT INTO treatment_interventions (treatment_plan_id, name) VALUES ($1,'synthetic intervention')", [planId])],
        ['goal_progress_notes', await one("INSERT INTO goal_progress_notes (goal_id, notes) VALUES ($1,'synthetic progress')", [goalId])],
        ['soap_note_goal_progress', await one('INSERT INTO soap_note_goal_progress (soap_note_id, goal_id) VALUES ($1,$2)', [noteId, goalId])],
        ['activity_progress_log', await one(
          "INSERT INTO activity_progress_log (practice_id, patient_id, activity_name, assist_level, assist_score) VALUES ($1,$2,'synthetic activity','independent',1)",
          [demoId, patientId])],
        ['data_capture_events', await one("INSERT INTO data_capture_events (practice_id, event_type) VALUES ($1,'synthetic_event')", [demoId])],
      ];
      const paymentPlanId = await one(
        `INSERT INTO payment_plans (patient_id, practice_id, total_amount, remaining_amount, installment_amount, number_of_installments, frequency, start_date)
         VALUES ($1,$2,100.00,100.00,50.00,2,'monthly',CURRENT_DATE)`,
        [patientId, demoId],
      );
      seeded.push(['payment_plans', paymentPlanId]);
      seeded.push(['payment_plan_installments', await one(
        'INSERT INTO payment_plan_installments (payment_plan_id, installment_number, amount, due_date) VALUES ($1,1,50.00,CURRENT_DATE)', [paymentPlanId])]);
      const conversationId = await one('INSERT INTO conversations (practice_id, patient_id) VALUES ($1,$2)', [demoId, patientId]);
      const messageId = await one("INSERT INTO messages (conversation_id, sender_type, content) VALUES ($1,'therapist','synthetic message')", [conversationId]);
      seeded.push(['conversations', conversationId], ['messages', messageId]);
      seeded.push(['message_notifications', await one(
        "INSERT INTO message_notifications (message_id, recipient_type, notification_type) VALUES ($1,'patient','email')", [messageId])]);

      const payersBefore = await q('SELECT id FROM insurances ORDER BY id');
      const others = { a: await dataOf(PRACTICE_A), b: await dataOf(PRACTICE_B) };
      const logger = (await import('../services/logger')).default as any;
      logger.warn.mockClear();

      const res = await asDemoAdmin.post('/api/admin/reset-demo-data').send(CONFIRM);
      expect(res.status).toBe(200);

      expect(logger.warn.mock.calls.map((c: any[]) => String(c[0])).filter((m: string) => m.includes('Reset: error on'))).toEqual([]);
      for (const [table, id] of seeded) {
        expect((await q(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id]))[0].n, table).toBe(0);
      }
      const demoAfter = await dataOf(demoId);
      expect(demoAfter.patientIds).not.toContain(patientId);
      expect(demoAfter.patients).toBeGreaterThan(0);
      expect(demoAfter.soap_notes).toBe(0);
      // Shared reference data and the other practices are as they were.
      expect(await q('SELECT id FROM insurances ORDER BY id')).toEqual(payersBefore);
      expect({ a: await dataOf(PRACTICE_A), b: await dataOf(PRACTICE_B) }).toEqual(others);
    }, 180_000);
  });
});
