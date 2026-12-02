/**
 * Practice scope on the two admin review routes in routes/patientRightsRoutes.ts,
 * against a real PostgreSQL with real signed-in sessions:
 *
 *   PATCH /api/amendment-requests/:id        (approve / deny / extend)
 *   GET   /api/admin/audit-integrity-check   (verify the audit hash chain)
 *
 * What is real here:
 *  - the route file, registered on a sub-router mounted at the root, which is
 *    where server/routes.ts registers it;
 *  - authentication: express-session + passport with the same pass-through
 *    serializers as setupAuth(), the REAL /api/auth/login route (password
 *    login, argon2 hashes), the REAL isAuthenticated middleware and the
 *    file's own admin guard, so the caller's practice and role are re-read
 *    from the database on every request;
 *  - storage, audit logging (and so the hash chain the integrity check
 *    reads), PHI encryption and the database.
 *
 * What is not (by design):
 *  - the logger and outbound email are mocked;
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, rate limiting) and the other
 *    routers from registerRoutes() are not mounted. That no other route file
 *    declares these paths is checked by a source scan below.
 *
 * The five patient-facing routes in the same file are not changed by this
 * work; a test below pins that they still refuse a practice admin and write
 * nothing.
 *
 * Refusals are asserted as a status plus unchanged rows. No test reads
 * another practice's record through the API as an ordinary user; the
 * platform-admin case asserts a status and an id only. Synthetic data only.
 *
 * Self-skips unless REVIEW_ROUTES_DATABASE_URL is set (an EMPTY local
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

const DB_URL = process.env.REVIEW_ROUTES_DATABASE_URL ?? '';
const run = DB_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');

if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
// Deterministic allowlist for this file rather than the real default.
process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@synthetic.test';

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../email', () => ({
  sendPasswordResetEmail: vi.fn(),
  sendEmailVerificationEmail: vi.fn(),
  sendSecurityAlertEmail: vi.fn(),
}));
vi.mock('../services/emailService', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../db', async () => {
  const url = process.env.REVIEW_ROUTES_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'review-routes-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('REVIEW_ROUTES_DATABASE_URL must point at an empty database');
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

const MALFORMED_IDS = ['abc', '0', '-1', '1.5', '1e3', '99999999999'];
const NOT_FOUND = { error: 'Amendment request not found' };
const DAY = 24 * 60 * 60 * 1000;

run('admin review routes: practice scope against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let asAdminA: request.SuperAgentTest; // practice A admin
  let asTherapistA: request.SuperAgentTest; // practice A, not an admin
  let asAdminB: request.SuperAgentTest; // practice B admin
  let asPlatform: request.SuperAgentTest; // platform admin, member of practice B
  let asNoPractice: request.SuperAgentTest; // admin who belongs to no practice

  const PRACTICE_A = 98001;
  const PRACTICE_B = 98002;
  const PATIENT_A = 98001;
  const PATIENT_B = 98002;
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const MISSING_ID = 2_000_000_000;
  const DEADLINE = new Date('2026-03-01T00:00:00Z');

  let adminA: string;
  let adminB: string;
  let reqA: number; // practice A, left pending by every test
  let reqA2: number; // practice A, reviewed by the allowed tests
  let reqA3: number; // practice A, reviewed by the platform admin
  let reqB: number; // practice B, left pending by every test

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  /** Everything a refused request could have changed, as one comparable value. */
  async function snapshot() {
    return {
      requests: await q('SELECT * FROM amendment_requests ORDER BY id'),
      audit: (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n,
      deletions: await q("SELECT count(*)::int AS n FROM audit_log WHERE event_type = 'delete_request'"),
    };
  }
  async function expectNoChange(attempt: () => Promise<void>) {
    const before = await snapshot();
    await attempt();
    expect(await snapshot()).toEqual(before);
  }
  const requestRow = async (id: number) => (await q('SELECT * FROM amendment_requests WHERE id = $1', [id]))[0];
  const review = (agent: request.SuperAgentTest | request.SuperTest<request.Test>, id: number | string, body: any = { status: 'approved' }) =>
    agent.patch(`/api/amendment-requests/${id}`).send(body);

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');

    await q('INSERT INTO practices (id, name) VALUES ($1,$2), ($3,$4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);
    await q('INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8)', [
      PATIENT_A, PRACTICE_A, 'Fake', 'PatientA', PATIENT_B, PRACTICE_B, 'Fake', 'PatientB',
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

    const mkRequest = async (practiceId: number, patientId: number, requestedBy: string) =>
      (await storage.createAmendmentRequest({
        practiceId, patientId, requestedBy, fieldToAmend: 'synthetic_field', requestedValue: 'synthetic value',
        status: 'pending', responseDeadline: DEADLINE,
      })).id as number;
    reqA = await mkRequest(PRACTICE_A, PATIENT_A, adminA);
    reqA2 = await mkRequest(PRACTICE_A, PATIENT_A, adminA);
    reqA3 = await mkRequest(PRACTICE_A, PATIENT_A, adminA);
    reqB = await mkRequest(PRACTICE_B, PATIENT_B, adminB);

    // A few real audit rows so the integrity check has a chain to verify.
    const { logAuditEvent } = await import('../middleware/auditMiddleware');
    for (let i = 0; i < 3; i++) {
      await logAuditEvent({ eventCategory: 'admin', eventType: 'fixture', resourceType: 'synthetic', userId: adminA, practiceId: PRACTICE_A });
    }

    const { default: localAuthRoutes } = await import('../routes/localAuth');
    const { registerPatientRightsRoutes } = await import('../routes/patientRightsRoutes');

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
    const reviewRouter = express.Router();
    registerPatientRightsRoutes(reviewRouter as unknown as Express);
    app.use(reviewRouter);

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

  it('the review paths are declared in exactly one route file', () => {
    const dir = path.join(REPO_ROOT, 'server', 'routes');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    for (const pattern of [/['"`]\/api\/amendment-requests/, /['"`]\/api\/admin\/audit-integrity-check/]) {
      const declaring = files.filter((f) => pattern.test(readFileSync(path.join(dir, f), 'utf8')));
      expect(declaring, String(pattern)).toEqual(['patientRightsRoutes.ts']);
    }
  });

  it('an unauthenticated request is refused before anything is looked up', async () => {
    await expectNoChange(async () => {
      expect((await review(request(app), reqA)).status).toBe(401);
      expect((await request(app).get('/api/admin/audit-integrity-check')).status).toBe(401);
    });
  });

  it('a signed-in user who is not an admin is refused on both routes', async () => {
    await expectNoChange(async () => {
      expect((await review(asTherapistA, reqA)).status).toBe(403);
      expect((await asTherapistA.get('/api/admin/audit-integrity-check')).status).toBe(403);
    });
  });

  describe("refused: another practice's amendment request", () => {
    it('is answered like a missing id and changes nothing', async () => {
      await expectNoChange(async () => {
        const other = await review(asAdminB, reqA);
        const missing = await review(asAdminB, MISSING_ID);
        expect(other.status).toBe(404);
        expect(other.body).toEqual(NOT_FOUND);
        expect(missing.status).toBe(404);
        expect(missing.body).toEqual(other.body);
        expect((await review(asAdminA, reqB)).status).toBe(404);
      });
      expect((await requestRow(reqA)).status).toBe('pending');
      expect((await requestRow(reqB)).status).toBe('pending');
    });

    it('an admin who belongs to no practice is refused for every request', async () => {
      await expectNoChange(async () => {
        for (const id of [reqA, reqB]) expect((await review(asNoPractice, id)).status).toBe(403);
      });
    });

    it('a malformed id is rejected and changes nothing', async () => {
      await expectNoChange(async () => {
        for (const id of MALFORMED_IDS) expect((await review(asAdminA, id)).status, JSON.stringify(id)).toBe(400);
      });
    });

    it('a decision outside approved / denied / extended is rejected and changes nothing', async () => {
      await expectNoChange(async () => {
        for (const body of [{}, { status: 'pending' }, { status: 'bogus' }, { status: 'denied' }]) {
          expect((await review(asAdminA, reqA, body)).status, JSON.stringify(body)).toBe(400);
        }
      });
    });
  });

  describe("allowed: the caller's own practice", () => {
    it("records the caller's decision on that request only, ignoring ownership fields in the body", async () => {
      const res = await review(asAdminA, reqA2, { status: 'approved', practiceId: PRACTICE_B, patientId: PATIENT_B, reviewedBy: adminB });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: reqA2, status: 'approved' });
      const row = await requestRow(reqA2);
      expect(row).toMatchObject({ practice_id: PRACTICE_A, patient_id: PATIENT_A, status: 'approved', reviewed_by: adminA });
      expect(row.review_date).not.toBeNull();
      expect((await requestRow(reqA)).status).toBe('pending');
      expect((await requestRow(reqB)).status).toBe('pending');
    });

    it('an extension moves the deadline by 30 days, and a denial records its reason', async () => {
      expect((await review(asAdminA, reqA2, { status: 'extended' })).status).toBe(200);
      expect(new Date((await requestRow(reqA2)).response_deadline).getTime()).toBe(DEADLINE.getTime() + 30 * DAY);
      expect((await review(asAdminA, reqA2, { status: 'denied', denialReason: 'synthetic reason' })).status).toBe(200);
      expect(await requestRow(reqA2)).toMatchObject({ status: 'denied', denial_reason: 'synthetic reason' });
    });
  });

  describe('GET /api/admin/audit-integrity-check', () => {
    it('a practice admin is refused and no audit row is written', async () => {
      await expectNoChange(async () => {
        for (const agent of [asAdminA, asAdminB, asNoPractice]) {
          const res = await agent.get('/api/admin/audit-integrity-check');
          expect(res.status).toBe(403);
        }
      });
    });

    it('a platform admin verifies the chain', async () => {
      const res = await asPlatform.get('/api/admin/audit-integrity-check?limit=50');
      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(true);
      expect(res.body.checkedCount).toBeGreaterThan(0);
    });
  });

  describe('platform admin', () => {
    it("may review another practice's request, as on the other record routes", async () => {
      const res = await review(asPlatform, reqA3);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(reqA3);
      expect(await requestRow(reqA3)).toMatchObject({ practice_id: PRACTICE_A, status: 'approved' });
    });
  });

  describe('the patient-facing routes in the same file (not changed here)', () => {
    it('still refuse a practice admin for a patient of their own practice, and write nothing', async () => {
      await expectNoChange(async () => {
        expect((await asAdminA.get(`/api/patients/${PATIENT_A}/export`)).status).toBe(403);
        expect((await asAdminA.post(`/api/patients/${PATIENT_A}/delete-request`).send({ reason: 'synthetic' })).status).toBe(403);
        expect((await asAdminA.get(`/api/patients/${PATIENT_A}/disclosures`)).status).toBe(403);
        expect((await asAdminA.post(`/api/patients/${PATIENT_A}/amendment-request`).send({ fieldToAmend: 'f', requestedValue: 'v' })).status).toBe(403);
        expect((await asAdminA.get(`/api/patients/${PATIENT_A}/amendments`)).status).toBe(403);
      });
    });
  });
});
