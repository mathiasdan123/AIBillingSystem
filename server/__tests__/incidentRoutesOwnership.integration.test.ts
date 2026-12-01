/**
 * Practice scope on the incident record routes, against a real PostgreSQL
 * with real signed-in sessions. Three route files act on the same table:
 *
 *   routes/breach-management.ts        /api/breach-management/incidents[/:id[/notify-*]]
 *   routes/breachNotificationRoutes.ts /api/admin/breach-incidents[/:id[/notify]]
 *   routes/compliance.ts               /api/compliance/breach-incidents[/:id[/notify]]
 *
 * What is real here:
 *  - the three route files, registered the way server/routes.ts registers them;
 *  - authentication: express-session + passport with the same pass-through
 *    serializers as setupAuth(), the REAL /api/auth/login route (password
 *    login, argon2 hashes), the REAL isAuthenticated middleware and each
 *    file's own admin guard, so the caller's practice and role are re-read
 *    from the database on every request;
 *  - storage, audit logging, PHI encryption and the database. The letter and
 *    report generators run for real; only the outbound mail is a stub.
 *
 * What is not (by design):
 *  - the logger and the two mail sends are mocked;
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, rate limiting) and the other
 *    routers from registerRoutes() are not mounted. That no other route file
 *    declares these paths is checked by a source scan below.
 *
 * Refusals are asserted as a status plus unchanged rows. No test reads
 * another practice's record through the API as an ordinary user; the
 * platform-admin cases assert a status and an id only. Synthetic data only.
 *
 * Self-skips unless INCIDENT_ROUTES_DATABASE_URL is set (an EMPTY local
 * scratch Postgres). The full schema is generated into it and dropped after.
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

const DB_URL = process.env.INCIDENT_ROUTES_DATABASE_URL ?? '';
const run = DB_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');

if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
// Deterministic allowlist for this file rather than the real default.
process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@synthetic.test';

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../email')>()),
  sendBreachNotificationAlert: vi.fn().mockResolvedValue(undefined),
  sendPatientBreachNotification: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../services/emailService', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../db', async () => {
  const url = process.env.INCIDENT_ROUTES_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'incident-routes-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('INCIDENT_ROUTES_DATABASE_URL must point at an empty database');
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

/** The three families of incident paths, and the file each is declared in. */
const PATH_FAMILIES: Array<[RegExp, string]> = [
  [/['"`]\/api\/breach-management\//, 'breach-management.ts'],
  [/['"`]\/api\/admin\/breach-incidents/, 'breachNotificationRoutes.ts'],
  [/['"`]\/api\/compliance\/breach-incidents/, 'compliance.ts'],
];

type Agent = request.SuperAgentTest;
type Send = (agent: Agent | request.SuperTest<request.Test>, id: number | string) => request.Test;
/** Every route that acts on one incident by id, across the three files. */
const ID_ROUTES: Array<[string, Send]> = [
  ['GET /api/breach-management/incidents/:id', (a, id) => a.get(`/api/breach-management/incidents/${id}`)],
  ['PATCH /api/breach-management/incidents/:id', (a, id) => a.patch(`/api/breach-management/incidents/${id}`).send({ status: 'investigating' })],
  ['POST /api/breach-management/incidents/:id/notify-individuals', (a, id) => a.post(`/api/breach-management/incidents/${id}/notify-individuals`).send({})],
  ['POST /api/breach-management/incidents/:id/notify-hhs', (a, id) => a.post(`/api/breach-management/incidents/${id}/notify-hhs`).send({})],
  ['POST /api/breach-management/incidents/:id/notify-state-ag', (a, id) => a.post(`/api/breach-management/incidents/${id}/notify-state-ag`).send({ stateName: 'Synthetic State' })],
  ['POST /api/breach-management/incidents/:id/notify-media', (a, id) => a.post(`/api/breach-management/incidents/${id}/notify-media`).send({})],
  ['GET /api/admin/breach-incidents/:id', (a, id) => a.get(`/api/admin/breach-incidents/${id}`)],
  ['PATCH /api/admin/breach-incidents/:id', (a, id) => a.patch(`/api/admin/breach-incidents/${id}`).send({ status: 'investigating' })],
  ['POST /api/admin/breach-incidents/:id/notify', (a, id) => a.post(`/api/admin/breach-incidents/${id}/notify`).send({ notifyType: 'hhs' })],
  ['PUT /api/compliance/breach-incidents/:id', (a, id) => a.put(`/api/compliance/breach-incidents/${id}`).send({ status: 'investigating' })],
  ['POST /api/compliance/breach-incidents/:id/notify', (a, id) => a.post(`/api/compliance/breach-incidents/${id}/notify`).send({ notifyType: 'hhs' })],
];
const UPDATE_ROUTES: Array<[string, (a: Agent, id: number) => request.Test]> = [
  ['PATCH /api/breach-management/incidents/:id', (a, id) => a.patch(`/api/breach-management/incidents/${id}`)],
  ['PATCH /api/admin/breach-incidents/:id', (a, id) => a.patch(`/api/admin/breach-incidents/${id}`)],
  ['PUT /api/compliance/breach-incidents/:id', (a, id) => a.put(`/api/compliance/breach-incidents/${id}`)],
];
const MALFORMED_IDS = ['abc', '0', '-1', '1.5', '1e3', '99999999999'];
const NOT_FOUND = { error: 'Breach incident not found' };

run('incident record routes: practice scope against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let asAdminA: Agent; // practice A admin
  let asTherapistA: Agent; // practice A, not an admin
  let asAdminB: Agent; // practice B admin
  let asPlatform: Agent; // platform admin, member of practice B
  let asNoPractice: Agent; // admin who belongs to no practice

  const PRACTICE_A = 97001;
  const PRACTICE_B = 97002;
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const MISSING_ID = 2_000_000_000;

  let adminA: string;
  let adminB: string;
  let incA: number; // practice A, left untouched by the allowed tests
  let incA2: number; // practice A, written to by the allowed tests
  let incB: number; // practice B, left untouched
  let incB2: number; // practice B, written to by the allowed tests

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  /** Everything a refused request could have changed, as one comparable value. */
  async function snapshot() {
    return {
      incidents: await q('SELECT * FROM breach_incidents ORDER BY id'),
      audit: (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n,
    };
  }
  /** Runs `attempt` and requires that it left every incident and audit row as it was. */
  async function expectNoChange(attempt: () => Promise<void>) {
    const before = await snapshot();
    await attempt();
    expect(await snapshot()).toEqual(before);
  }
  const incidentRow = async (id: number) => (await q('SELECT * FROM breach_incidents WHERE id = $1', [id]))[0];
  const incidentIds = async (practiceId: number) =>
    (await q('SELECT id FROM breach_incidents WHERE practice_id = $1 ORDER BY id', [practiceId])).map((r) => r.id as number);

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');

    await q('INSERT INTO practices (id, name, email) VALUES ($1,$2,$3), ($4,$5,$6)', [
      PRACTICE_A, 'Synthetic A', 'practice-a@synthetic.test', PRACTICE_B, 'Synthetic B', 'practice-b@synthetic.test',
    ]);

    const passwordHash = await hashPassword(PASSWORD);
    const mkUser = async (email: string, practiceId: number | undefined, role: string) =>
      (await storage.createUserWithPassword({
        email, passwordHash, firstName: 'Syn', lastName: email.split('@')[0], practiceId, role,
      })).id as string;
    adminA = await mkUser('admin-a@synthetic.test', PRACTICE_A, 'admin');
    await mkUser('therapist-a@synthetic.test', PRACTICE_A, 'therapist');
    adminB = await mkUser('admin-b@synthetic.test', PRACTICE_B, 'admin');
    await mkUser('platform-admin@synthetic.test', PRACTICE_B, 'admin');
    await mkUser('no-practice@synthetic.test', undefined, 'admin');

    const mkIncident = async (practiceId: number, createdBy: string) =>
      (await storage.createBreachIncident({
        practiceId, createdBy, discoveredAt: new Date('2026-01-02T00:00:00Z'), description: 'synthetic incident',
        breachType: 'other', affectedIndividualsCount: 3, status: 'detected', notificationStatus: 'pending',
      })).id as number;
    incA = await mkIncident(PRACTICE_A, adminA);
    incA2 = await mkIncident(PRACTICE_A, adminA);
    incB = await mkIncident(PRACTICE_B, adminB);
    incB2 = await mkIncident(PRACTICE_B, adminB);

    const { default: localAuthRoutes } = await import('../routes/localAuth');
    const { registerBreachManagementRoutes } = await import('../routes/breach-management');
    const { registerBreachNotificationRoutes } = await import('../routes/breachNotificationRoutes');
    const { registerComplianceRoutes } = await import('../routes/compliance');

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
    registerBreachManagementRoutes(app);
    registerBreachNotificationRoutes(app);
    registerComplianceRoutes(app);

    const login = async (email: string) => {
      const agent = request.agent(app);
      const res = await agent.post('/api/auth/login').send({ email, password: PASSWORD });
      expect(res.status, `login ${email}`).toBe(200);
      return agent;
    };
    asAdminA = await login('admin-a@synthetic.test');
    asTherapistA = await login('therapist-a@synthetic.test');
    asAdminB = await login('admin-b@synthetic.test');
    asPlatform = await login('platform-admin@synthetic.test');
    asNoPractice = await login('no-practice@synthetic.test');
  }, 180_000);

  afterAll(async () => {
    if (pool) {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;').catch(() => {});
      await pool.end();
    }
    const mocked: any = await import('../db');
    if (mocked.pool) await mocked.pool.end().catch(() => {});
  });

  it('each family of incident paths is declared in exactly one route file', () => {
    const dir = path.join(REPO_ROOT, 'server', 'routes');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    for (const [pattern, expected] of PATH_FAMILIES) {
      const declaring = files.filter((f) => pattern.test(readFileSync(path.join(dir, f), 'utf8')));
      expect(declaring, String(pattern)).toEqual([expected]);
    }
  });

  it('an unauthenticated request is refused before anything is looked up', async () => {
    await expectNoChange(async () => {
      for (const [name, send] of ID_ROUTES) expect((await send(request(app), incA)).status, name).toBe(401);
      expect((await request(app).get('/api/admin/breach-incidents')).status).toBe(401);
      expect((await request(app).post('/api/admin/breach-incidents').send({})).status).toBe(401);
    });
  });

  it('a signed-in user who is not an admin is refused everywhere', async () => {
    await expectNoChange(async () => {
      for (const [name, send] of ID_ROUTES) expect((await send(asTherapistA, incA)).status, name).toBe(403);
      expect((await asTherapistA.get('/api/admin/breach-incidents')).status).toBe(403);
      expect((await asTherapistA.get('/api/compliance/breach-incidents')).status).toBe(403);
      expect((await asTherapistA.get('/api/breach-management/incidents')).status).toBe(403);
    });
  });

  describe("refused: another practice's incident", () => {
    for (const [name, send] of ID_ROUTES) {
      it(`${name} is answered like a missing id and changes nothing`, async () => {
        await expectNoChange(async () => {
          const other = await send(asAdminB, incA);
          const missing = await send(asAdminB, MISSING_ID);
          expect(other.status).toBe(404);
          expect(other.body).toEqual(NOT_FOUND);
          expect(missing.status).toBe(404);
          expect(missing.body).toEqual(other.body);
        });
      });
    }

    it('the same holds in the other direction', async () => {
      await expectNoChange(async () => {
        for (const [name, send] of ID_ROUTES) {
          const res = await send(asAdminA, incB);
          expect(res.status, name).toBe(404);
          expect(res.body, name).toEqual(NOT_FOUND);
        }
      });
    });

    it('an admin who belongs to no practice is refused everywhere', async () => {
      await expectNoChange(async () => {
        for (const [name, send] of ID_ROUTES) {
          for (const id of [incA, incB]) expect((await send(asNoPractice, id)).status, name).toBe(404);
        }
        expect((await asNoPractice.get(`/api/admin/breach-incidents?practiceId=${PRACTICE_A}`)).status).toBe(400);
        expect((await asNoPractice.post('/api/admin/breach-incidents').send({
          practiceId: PRACTICE_A, discoveredAt: '2026-01-02', description: 'synthetic', breachType: 'other',
        })).status).toBe(400);
        expect((await asNoPractice.get('/api/compliance/breach-incidents')).status).toBe(400);
        expect((await asNoPractice.get('/api/breach-management/incidents')).status).toBe(400);
        expect((await asNoPractice.get('/api/breach-management/dashboard')).status).toBe(400);
      });
    });

    it('a malformed id is rejected and changes nothing', async () => {
      await expectNoChange(async () => {
        for (const [name, send] of ID_ROUTES) {
          for (const id of MALFORMED_IDS) expect((await send(asAdminA, id)).status, `${name} ${JSON.stringify(id)}`).toBe(400);
        }
      });
    });
  });

  describe('the practice a request names does not change which practice an ordinary admin acts in', () => {
    it('the lists stay on the caller’s own practice', async () => {
      for (const url of [
        `/api/admin/breach-incidents?practiceId=${PRACTICE_B}`,
        `/api/compliance/breach-incidents?practiceId=${PRACTICE_B}`,
        `/api/breach-management/incidents?practiceId=${PRACTICE_B}`,
      ]) {
        const res = await asAdminA.get(url);
        expect(res.status, url).toBe(200);
        expect(res.body.map((i: any) => i.id).sort(), url).toEqual(await incidentIds(PRACTICE_A));
      }
      const dashboard = await asAdminA.get(`/api/breach-management/dashboard?practiceId=${PRACTICE_B}`);
      expect(dashboard.status).toBe(200);
      expect(dashboard.body.totalIncidents).toBe((await incidentIds(PRACTICE_A)).length);
    });

    it('a created incident is filed under the caller’s practice and creator', async () => {
      const before = { a: await incidentIds(PRACTICE_A), b: await incidentIds(PRACTICE_B) };
      for (const [url, body] of [
        ['/api/admin/breach-incidents', { practiceId: PRACTICE_B, createdBy: adminB, discoveredAt: '2026-01-03', description: 'synthetic created', breachType: 'other' }],
        ['/api/compliance/breach-incidents', { practiceId: PRACTICE_B, createdBy: adminB, discoveredAt: '2026-01-03', description: 'synthetic created', breachType: 'other' }],
        ['/api/breach-management/incidents', { practiceId: PRACTICE_B, createdBy: adminB, discoveredAt: '2026-01-03', description: 'synthetic created', breachType: 'other' }],
      ] as Array<[string, any]>) {
        const res = await asAdminA.post(`${url}?practiceId=${PRACTICE_B}`).send(body);
        expect(res.status, url).toBe(201);
        const row = await incidentRow(res.body.id);
        expect(row, url).toMatchObject({ practice_id: PRACTICE_A, created_by: adminA });
      }
      expect(await incidentIds(PRACTICE_B)).toEqual(before.b);
      expect((await incidentIds(PRACTICE_A)).length).toBe(before.a.length + 3);
    });

    it('an update cannot move a record to another practice or forge its audit columns', async () => {
      for (const [name, send] of UPDATE_ROUTES) {
        const before = await incidentRow(incA2);
        const res = await send(asAdminA, incA2).send({
          status: 'investigating', practiceId: PRACTICE_B, id: incB, createdBy: adminB, createdAt: '2000-01-01T00:00:00Z',
        });
        expect(res.status, name).toBe(200);
        const after = await incidentRow(incA2);
        expect(after, name).toMatchObject({ id: incA2, practice_id: PRACTICE_A, created_by: adminA, status: 'investigating' });
        expect(after.created_at, name).toEqual(before.created_at);
        expect(await incidentRow(incB)).toMatchObject({ id: incB, practice_id: PRACTICE_B, status: 'detected' });
      }
    });
  });

  describe("allowed: the caller's own practice", () => {
    it('a record route reads and updates the practice’s own incident, and only that one', async () => {
      const get = await asAdminA.get(`/api/breach-management/incidents/${incA2}`);
      expect(get.status).toBe(200);
      expect(get.body.id).toBe(incA2);
      const other = await asAdminB.get(`/api/admin/breach-incidents/${incB2}`);
      expect(other.status).toBe(200);
      expect(other.body.id).toBe(incB2);

      const res = await asAdminA.patch(`/api/breach-management/incidents/${incA2}`).send({ status: 'contained' });
      expect(res.status).toBe(200);
      expect((await incidentRow(incA2)).status).toBe('contained');
      expect((await incidentRow(incB2)).status).toBe('detected');
    });

    it('each notify route stamps the practice’s own incident and nothing in the other practice', async () => {
      const otherBefore = await q('SELECT * FROM breach_incidents WHERE practice_id = $1 ORDER BY id', [PRACTICE_B]);

      expect((await asAdminA.post(`/api/breach-management/incidents/${incA2}/notify-media`).send({})).status).toBe(200);
      expect((await incidentRow(incA2)).notified_media_at).not.toBeNull();
      expect((await asAdminA.post(`/api/breach-management/incidents/${incA2}/notify-state-ag`).send({ stateName: 'Synthetic State' })).status).toBe(200);
      expect((await incidentRow(incA2)).notified_state_ag_at).not.toBeNull();
      expect((await asAdminA.post(`/api/breach-management/incidents/${incA2}/notify-individuals`).send({})).status).toBe(200);
      expect((await incidentRow(incA2)).notified_individuals_at).not.toBeNull();
      expect((await asAdminA.post(`/api/breach-management/incidents/${incA2}/notify-hhs`).send({})).status).toBe(200);
      expect((await incidentRow(incA2)).notified_hhs_at).not.toBeNull();

      expect((await asAdminA.post(`/api/admin/breach-incidents/${incA2}/notify`).send({ notifyType: 'hhs' })).status).toBe(200);
      expect((await asAdminA.post(`/api/compliance/breach-incidents/${incA2}/notify`).send({ notifyType: 'hhs' })).status).toBe(200);

      expect(await q('SELECT * FROM breach_incidents WHERE practice_id = $1 ORDER BY id', [PRACTICE_B])).toEqual(otherBefore);
      expect(await incidentRow(incA)).toMatchObject({ status: 'detected', notified_hhs_at: null, notified_media_at: null });
    });
  });

  describe('platform admin', () => {
    it("reaches another practice's incident on the record routes, as on the other record routes", async () => {
      const bm = await asPlatform.get(`/api/breach-management/incidents/${incA2}`);
      expect(bm.status).toBe(200);
      expect(bm.body.id).toBe(incA2);
      const ad = await asPlatform.get(`/api/admin/breach-incidents/${incA2}`);
      expect(ad.status).toBe(200);
      expect(ad.body.id).toBe(incA2);
      const put = await asPlatform.put(`/api/compliance/breach-incidents/${incA2}`).send({ status: 'resolved' });
      expect(put.status).toBe(200);
      expect((await incidentRow(incA2))).toMatchObject({ status: 'resolved', practice_id: PRACTICE_A });
    });

    it('may name a practice to list or create in, and otherwise acts in their own', async () => {
      const named = await asPlatform.get(`/api/admin/breach-incidents?practiceId=${PRACTICE_A}`);
      expect(named.status).toBe(200);
      expect(named.body.map((i: any) => i.id).sort()).toEqual(await incidentIds(PRACTICE_A));
      const own = await asPlatform.get('/api/admin/breach-incidents');
      expect(own.status).toBe(200);
      expect(own.body.map((i: any) => i.id).sort()).toEqual(await incidentIds(PRACTICE_B));

      const created = await asPlatform.post('/api/admin/breach-incidents').send({
        practiceId: PRACTICE_A, discoveredAt: '2026-01-03', description: 'synthetic created', breachType: 'other',
      });
      expect(created.status).toBe(201);
      expect(await incidentRow(created.body.id)).toMatchObject({ practice_id: PRACTICE_A });
      const unnamed = await asPlatform.post('/api/admin/breach-incidents').send({
        discoveredAt: '2026-01-03', description: 'synthetic created', breachType: 'other',
      });
      expect(unnamed.status).toBe(201);
      expect(await incidentRow(unnamed.body.id)).toMatchObject({ practice_id: PRACTICE_B });
    });
  });
});
