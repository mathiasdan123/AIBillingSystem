/**
 * Practice scope and response shape on the consent, estimate, patient-facing
 * request, portal-link and authorization routes, against a real PostgreSQL
 * with real signed-in sessions:
 *
 *   routes/insurance.ts                  POST /api/patient-consents
 *                                        POST /api/patient-consents/:id/revoke
 *                                        POST /api/insurance/eligibility
 *                                        POST /api/insurance/detailed-benefits
 *                                        POST /api/cost-estimate
 *   routes/patientRightsRoutes.ts        the five patient-facing request routes
 *   routes/patients.ts                   POST /api/patients/:id/portal-access
 *                                        POST /api/patients/:id/send-portal-link
 *   routes/insuranceAuthorizationRoutes  POST /api/insurance-authorizations
 *   routes/auth.ts                       POST /api/invites (what it logs)
 *
 * What is real here:
 *  - the five route files, mounted at the prefixes and in the order
 *    server/routes.ts uses (checked by a source scan below), including the
 *    patients router's own per-patient guard and consent check;
 *  - authentication: express-session + passport with the same pass-through
 *    serializers as setupAuth(), the REAL /api/auth/login route (password
 *    login, argon2 hashes) and the REAL isAuthenticated middleware, so the
 *    caller's practice and role are re-read from the database on every
 *    request;
 *  - storage, PHI encryption and the database.
 *
 * What is not (by design):
 *  - the cost estimator is a stub that records which patient it was asked
 *    about, and outbound email / SMS are stubs;
 *  - the logger is a recording stub, so what would be logged can be read;
 *  - the login rate limiter is a pass-through (this file signs in more
 *    accounts from one address than it allows);
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, role gates) and the other
 *    routers from registerRoutes() are not mounted.
 *
 * Refusals are asserted as a status plus unchanged rows. Synthetic data only.
 *
 * Self-skips unless CONSENT_SCOPE_DATABASE_URL is set (an EMPTY local scratch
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

const DB_URL = process.env.CONSENT_SCOPE_DATABASE_URL ?? '';
const run = DB_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');

if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
// Deterministic allowlist for this file rather than the real default.
process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@synthetic.test';
process.env.BASE_URL = 'https://synthetic.test';
process.env.APP_URL = 'https://synthetic.test';
// No clearinghouse key: a real practice's eligibility check stops at 503 and nothing leaves the process.
delete process.env.STEDI_API_KEY;

const { estimatePatientCost, sendEmail, mockLogger, sendAuthorizationRequestEmail, getDetailedBenefits } = vi.hoisted(() => ({
  estimatePatientCost: vi.fn(),
  getDetailedBenefits: vi.fn(),
  sendEmail: vi.fn(),
  sendAuthorizationRequestEmail: vi.fn(),
  mockLogger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('../services/logger', () => ({ default: mockLogger }));
vi.mock('../email', () => ({
  sendPasswordResetEmail: vi.fn(),
  sendEmailVerificationEmail: vi.fn(),
  sendSecurityAlertEmail: vi.fn(),
  sendAuthorizationRequestEmail,
  sendAuthorizationReminderEmail: vi.fn(),
  sendAuthorizationConfirmationEmail: vi.fn(),
  sendAuthorizationSMS: vi.fn(),
  // Outbound mail is off for the waitlist cases at the end of this file.
  isEmailConfigured: () => false,
}));
vi.mock('../services/emailService', () => ({ sendEmail }));
vi.mock('../services/insuranceCostEstimator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/insuranceCostEstimator')>()),
  estimatePatientCost,
}));
vi.mock('../services/stediService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/stediService')>()),
  getDetailedBenefits,
}));
vi.mock('../middleware/rate-limiter', async (importOriginal) => {
  const pass = (_req: any, _res: any, next: any) => next();
  return { ...(await importOriginal<typeof import('../middleware/rate-limiter')>()), authLimiter: pass, registrationLimiter: pass };
});
vi.mock('../db', async () => {
  const url = process.env.CONSENT_SCOPE_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'consent-scope-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('CONSENT_SCOPE_DATABASE_URL must point at an empty database');
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

type Agent = request.SuperAgentTest;
type AnyAgent = Agent | request.SuperTest<request.Test>;

const CONSENT_BODY = {
  consentType: 'treatment', purposeOfDisclosure: 'synthetic purpose', informationToBeDisclosed: 'synthetic information',
  recipientOfInformation: 'synthetic recipient', signatureName: 'Syn Signer',
};
const CODES = [{ code: '97530', units: 2 }];
const RIGHTS_ROUTES: Array<[string, (a: AnyAgent, id: number | string) => request.Test]> = [
  ['GET /api/patients/:id/export', (a, id) => a.get(`/api/patients/${id}/export`)],
  ['POST /api/patients/:id/delete-request', (a, id) => a.post(`/api/patients/${id}/delete-request`).send({ reason: 'synthetic' })],
  ['GET /api/patients/:id/disclosures', (a, id) => a.get(`/api/patients/${id}/disclosures`)],
  ['POST /api/patients/:id/amendment-request', (a, id) => a.post(`/api/patients/${id}/amendment-request`).send({ fieldToAmend: 'f', requestedValue: 'v' })],
  ['GET /api/patients/:id/amendments', (a, id) => a.get(`/api/patients/${id}/amendments`)],
];

run('consent, estimate, patient request, portal link and authorization routes against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let asAdminA: Agent;
  let asTherapistA: Agent;
  let asAdminB: Agent;
  let asTherapistB: Agent;
  let asPlatform: Agent; // platform admin, member of practice B
  let asNoPractice: Agent; // admin who belongs to no practice

  const PRACTICE_A = 95001;
  const PRACTICE_B = 95002;
  const PATIENT_A = 95001; // practice A: consents are recorded and revoked on this one
  const PATIENT_A_NO_EMAIL = 95003; // practice A, no email address, no consents
  const PATIENT_B = 95002; // practice B
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const MISSING_ID = 2_000_000_000;

  let patientAEmail: number; // practice A, has an email address, no consents
  let consentA: number; // practice A, left in force by every refused request
  let consentA2: number; // practice A, revoked by its own practice below
  let consentB: number; // practice B

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  /** Everything a refused request could have changed, as one comparable value. */
  async function snapshot() {
    return {
      consents: await q('SELECT id, practice_id, patient_id, is_revoked, revoked_by, revoked_date FROM patient_consents ORDER BY id'),
      patients: await q('SELECT id, practice_id, deleted_at, first_name, last_name FROM patients ORDER BY id'),
      amendments: (await q('SELECT count(*)::int AS n FROM amendment_requests'))[0].n,
      portal: (await q('SELECT count(*)::int AS n FROM patient_portal_access'))[0].n,
      authorizations: (await q('SELECT count(*)::int AS n FROM patient_insurance_authorizations'))[0].n,
      eligibility: await q('SELECT id, practice_id, patient_id FROM eligibility_checks ORDER BY id'),
      audit: (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n,
    };
  }
  async function expectNoChange(attempt: () => Promise<void>) {
    const before = await snapshot();
    await attempt();
    expect(await snapshot()).toEqual(before);
  }
  const consentRow = async (id: number) => (await q('SELECT * FROM patient_consents WHERE id = $1', [id]))[0];
  /** Every argument of every logger call, as one searchable string. */
  const everythingLogged = () => JSON.stringify(Object.values(mockLogger).flatMap((fn: any) => fn.mock.calls));

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');

    await q('INSERT INTO practices (id, name) VALUES ($1,$2), ($3,$4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);
    await q(
      'INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8), ($9,$10,$11,$12)',
      [
        PATIENT_A, PRACTICE_A, 'Fake', 'PatientA', PATIENT_A_NO_EMAIL, PRACTICE_A, 'Fake', 'NoEmail',
        PATIENT_B, PRACTICE_B, 'Fake', 'PatientB',
      ],
    );
    patientAEmail = (await storage.createPatient({
      practiceId: PRACTICE_A, firstName: 'Fake', lastName: 'WithEmail', email: 'patient-a@synthetic.test',
    })).id as number;

    const passwordHash = await hashPassword(PASSWORD);
    const mkUser = async (key: string, practiceId: number | undefined, role: string) =>
      (await storage.createUserWithPassword({
        email: `${key}@synthetic.test`, passwordHash, firstName: 'Syn', lastName: key, practiceId, role,
      })).id as string;
    await mkUser('admin-a', PRACTICE_A, 'admin');
    await mkUser('therapist-a', PRACTICE_A, 'therapist');
    await mkUser('admin-b', PRACTICE_B, 'admin');
    await mkUser('therapist-b', PRACTICE_B, 'therapist');
    await mkUser('platform-admin', PRACTICE_B, 'admin');
    await mkUser('no-practice', undefined, 'admin');

    const mkConsent = async (practiceId: number, patientId: number) =>
      (await storage.createPatientConsent({
        ...CONSENT_BODY, practiceId, patientId, signatureDate: new Date(), effectiveDate: '2026-01-02',
      })).id as number;
    consentA = await mkConsent(PRACTICE_A, PATIENT_A);
    consentA2 = await mkConsent(PRACTICE_A, PATIENT_A);
    consentB = await mkConsent(PRACTICE_B, PATIENT_B);

    estimatePatientCost.mockImplementation(async (patientId: number) => ({ patientId, estimatedPatientCost: 10 }));
    sendEmail.mockResolvedValue(undefined);
    sendAuthorizationRequestEmail.mockResolvedValue({ success: true });

    const { default: localAuthRoutes } = await import('../routes/localAuth');
    const { default: authRouter } = await import('../routes/auth');
    const { default: patientsRouter } = await import('../routes/patients');
    const { default: insuranceRouter } = await import('../routes/insurance');
    const { default: insuranceAuthorizationRoutes } = await import('../routes/insuranceAuthorizationRoutes');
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
    const rightsRouter = express.Router();
    registerPatientRightsRoutes(rightsRouter as unknown as Express);
    app.use(rightsRouter);
    app.use('/api', authRouter);
    app.use('/api/patients', patientsRouter);
    app.use('/api', insuranceRouter);
    app.use('/api/insurance-authorizations', insuranceAuthorizationRoutes);
    // For the waitlist, referral and survey cases at the end of this file.
    // None of them declares a path the routers above answer.
    app.use('/api', (await import('../routes/waitlist')).default);
    app.use('/api', (await import('../routes/referrals')).default);
    app.use('/api/surveys', (await import('../routes/surveys')).default);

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

  it('the routers are mounted where, and in the order, this file mounts them', () => {
    const routesTs = readFileSync(path.join(REPO_ROOT, 'server', 'routes.ts'), 'utf8');
    const mounts = (name: string) => [...routesTs.matchAll(new RegExp(`app\\.use\\('([^']+)',\\s*${name}\\)`, 'g'))].map((m) => m[1]);
    expect(mounts('insuranceRouter')).toEqual(['/api']);
    expect(mounts('patientsRouter')).toEqual(['/api/patients']);
    expect(mounts('insuranceAuthorizationRoutes')).toEqual(['/api/insurance-authorizations']);
    expect(routesTs.indexOf('registerPatientRightsRoutes(app)')).toBeGreaterThan(0);
    expect(routesTs.indexOf('registerPatientRightsRoutes(app)')).toBeLessThan(routesTs.indexOf("app.use('/api/patients', patientsRouter)"));
  });

  it('an unauthenticated request is refused everywhere', async () => {
    await expectNoChange(async () => {
      expect((await request(app).post('/api/patient-consents').send({ ...CONSENT_BODY, patientId: PATIENT_A })).status).toBe(401);
      expect((await request(app).post(`/api/patient-consents/${consentA}/revoke`).send({})).status).toBe(401);
      expect((await request(app).post('/api/cost-estimate').send({ patientId: PATIENT_A, cptCodes: CODES })).status).toBe(401);
      for (const [name, send] of RIGHTS_ROUTES) expect((await send(request(app), PATIENT_A)).status, name).toBe(401);
    });
  });

  describe('recording a consent', () => {
    it("for another practice's patient is answered like a missing patient, and nothing is recorded", async () => {
      await expectNoChange(async () => {
        for (const agent of [asTherapistB, asAdminB, asPlatform, asNoPractice]) {
          const other = await agent.post('/api/patient-consents').send({ ...CONSENT_BODY, patientId: PATIENT_A, practiceId: PRACTICE_B });
          const named = await agent.post(`/api/patient-consents?practiceId=${PRACTICE_A}`).send({ ...CONSENT_BODY, patientId: PATIENT_A, practiceId: PRACTICE_A });
          const missing = await agent.post('/api/patient-consents').send({ ...CONSENT_BODY, patientId: MISSING_ID });
          // An account with no practice is stopped before the route; the others are answered by it.
          const refused = agent === asNoPractice ? 403 : 404;
          expect([other.status, named.status, missing.status]).toEqual([refused, refused, refused]);
          expect(other.body).toEqual(missing.body);
        }
        expect((await asTherapistA.post('/api/patient-consents').send({ ...CONSENT_BODY, patientId: PATIENT_B })).status).toBe(404);
      });
    });

    it("for the practice's own patient it is filed under that practice, whatever the request names", async () => {
      const res = await asTherapistA.post('/api/patient-consents').send({
        ...CONSENT_BODY, patientId: PATIENT_A, practiceId: PRACTICE_B, id: consentB, isRevoked: true, revokedBy: 'x',
      });
      expect(res.status).toBe(200);
      expect(res.body.id).not.toBe(consentB);
      expect(await consentRow(res.body.id)).toMatchObject({
        practice_id: PRACTICE_A, patient_id: PATIENT_A, consent_type: 'treatment', is_revoked: false, revoked_by: null,
      });
      expect(await consentRow(consentB)).toMatchObject({ practice_id: PRACTICE_B, patient_id: PATIENT_B, is_revoked: false });
    });
  });

  describe('revoking a consent', () => {
    it("another practice's consent is answered like a missing one and stays in force", async () => {
      await expectNoChange(async () => {
        for (const agent of [asTherapistB, asAdminB, asPlatform, asNoPractice]) {
          const other = await agent.post(`/api/patient-consents/${consentA}/revoke`).send({ reason: 'synthetic' });
          const missing = await agent.post(`/api/patient-consents/${MISSING_ID}/revoke`).send({ reason: 'synthetic' });
          const refused = agent === asNoPractice ? 403 : 404;
          expect([other.status, missing.status]).toEqual([refused, refused]);
          expect(other.body).toEqual(missing.body);
        }
        expect((await asAdminA.post(`/api/patient-consents/${consentB}/revoke`).send({})).status).toBe(404);
        for (const id of ['abc', '0', '-1', '1.5', `${consentA}abc`]) {
          expect((await asAdminA.post(`/api/patient-consents/${id}/revoke`).send({})).status, id).toBe(404);
        }
      });
      expect((await consentRow(consentA)).is_revoked).toBe(false);
      expect((await consentRow(consentB)).is_revoked).toBe(false);
    });

    it("the practice's own consent is revoked, and only that one", async () => {
      const res = await asTherapistA.post(`/api/patient-consents/${consentA2}/revoke`).send({ reason: 'synthetic reason' });
      expect(res.status).toBe(200);
      expect(await consentRow(consentA2)).toMatchObject({ is_revoked: true, revocation_reason: 'synthetic reason' });
      expect((await consentRow(consentA)).is_revoked).toBe(false);
      expect((await consentRow(consentB)).is_revoked).toBe(false);
    });
  });

  describe('a cost estimate', () => {
    it("for another practice's patient is answered like a missing patient, and none is built", async () => {
      estimatePatientCost.mockClear();
      await expectNoChange(async () => {
        for (const agent of [asTherapistB, asAdminB, asPlatform, asNoPractice]) {
          const other = await agent.post('/api/cost-estimate').send({ patientId: PATIENT_A, cptCodes: CODES });
          const missing = await agent.post('/api/cost-estimate').send({ patientId: MISSING_ID, cptCodes: CODES });
          const refused = agent === asNoPractice ? 403 : 404;
          expect([other.status, missing.status]).toEqual([refused, refused]);
          expect(other.body).toEqual(missing.body);
        }
        expect((await asTherapistA.post('/api/cost-estimate').send({ patientId: PATIENT_B, cptCodes: CODES })).status).toBe(404);
      });
      expect(estimatePatientCost).not.toHaveBeenCalled();
    });

    it("is built for the practice's own patient", async () => {
      estimatePatientCost.mockClear();
      const res = await asTherapistA.post('/api/cost-estimate').send({ patientId: PATIENT_A, cptCodes: CODES });
      expect(res.status).toBe(200);
      expect(estimatePatientCost.mock.calls.map((c) => c[0])).toEqual([PATIENT_A]);
    });
  });

  describe('eligibility and detailed benefits by patient id', () => {
    const SEND = [
      (a: AnyAgent, patientId: number) => a.post('/api/insurance/eligibility').send({ patientId }),
      (a: AnyAgent, patientId: number) => a.post('/api/insurance/detailed-benefits').send({ patientId }),
    ];

    it("for another practice's patient are answered like a missing patient, and nothing is checked or saved", async () => {
      getDetailedBenefits.mockClear();
      await expectNoChange(async () => {
        for (const send of SEND) {
          for (const agent of [asTherapistB, asAdminB, asPlatform, asNoPractice]) {
            const other = await send(agent, PATIENT_A);
            const missing = await send(agent, MISSING_ID);
            const refused = agent === asNoPractice ? 403 : 404;
            expect([other.status, missing.status]).toEqual([refused, refused]);
            expect(other.body).toEqual(missing.body);
          }
          expect((await send(asTherapistA, PATIENT_B)).status).toBe(404);
        }
      });
      expect(getDetailedBenefits).not.toHaveBeenCalled();
    });

    it("the practice's own patient: eligibility stops at the missing clearinghouse key, benefits are saved under that practice", async () => {
      getDetailedBenefits.mockClear();
      getDetailedBenefits.mockResolvedValue({ planStatus: 'active', planType: 'PPO', copay: 20, authRequired: false });
      await expectNoChange(async () => {
        const res = await asTherapistA.post(`/api/insurance/eligibility?practiceId=${PRACTICE_B}`).send({ patientId: PATIENT_A });
        expect(res.status).toBe(503);
      });
      const res = await asTherapistA.post('/api/insurance/detailed-benefits').send({ patientId: PATIENT_A, practiceId: PRACTICE_B });
      expect(res.status).toBe(200);
      expect(getDetailedBenefits.mock.calls).toEqual([[PATIENT_A, PRACTICE_A]]);
      const rows = await q('SELECT practice_id, patient_id FROM eligibility_checks');
      expect(rows).toEqual([{ practice_id: PRACTICE_A, patient_id: PATIENT_A }]);
    });
  });

  describe('the five patient-facing request routes', () => {
    it('answer every signed-in caller the same way and change nothing', async () => {
      const answers: string[] = [];
      await expectNoChange(async () => {
        for (const agent of [asAdminA, asTherapistA, asAdminB, asPlatform]) {
          for (const [name, send] of RIGHTS_ROUTES) {
            for (const id of [PATIENT_A, PATIENT_B, MISSING_ID, 'abc']) {
              const res = await send(agent, id);
              expect(res.status, `${name} ${id}`).toBe(403);
              answers.push(JSON.stringify(res.body));
            }
          }
        }
        // An account with no practice is refused as well, before the route.
        for (const [name, send] of RIGHTS_ROUTES) expect((await send(asNoPractice, PATIENT_A)).status, name).toBe(403);
      });
      expect(new Set(answers).size).toBe(1);
      expect(JSON.parse(answers[0])).toMatchObject({ code: 'PATIENT_RIGHTS_NOT_AVAILABLE' });
      expect((await q('SELECT deleted_at FROM patients WHERE id = $1', [PATIENT_A]))[0].deleted_at).toBeNull();
    });
  });

  describe('links that belong to the patient', () => {
    const portalRow = async (patientId: number) =>
      (await q('SELECT portal_token, magic_link_token FROM patient_portal_access WHERE patient_id = $1', [patientId]))[0];
    const bodyHasNoLink = (res: request.Response, row: any) => {
      expect(res.body).not.toHaveProperty('token');
      expect(res.body).not.toHaveProperty('portalUrl');
      expect(res.body).not.toHaveProperty('portalToken');
      expect(res.body).not.toHaveProperty('magicLinkToken');
      for (const value of [row?.portal_token, row?.magic_link_token]) if (value) expect(res.text).not.toContain(value);
    };

    it('without an email address on file the portal link asks for one and creates nothing', async () => {
      sendEmail.mockClear();
      await expectNoChange(async () => {
        const res = await asTherapistA.post(`/api/patients/${PATIENT_A_NO_EMAIL}/send-portal-link`).send({});
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/email address/i);
        bodyHasNoLink(res, undefined);
      });
      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('the portal link is emailed to the patient and not returned', async () => {
      sendEmail.mockClear();
      const res = await asTherapistA.post(`/api/patients/${patientAEmail}/send-portal-link`).send({});
      expect(res.status).toBe(200);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      const row = await portalRow(patientAEmail);
      expect(row.magic_link_token).toBeTruthy();
      bodyHasNoLink(res, row);
      // The link went to the patient's own address.
      expect(sendEmail.mock.calls[0][0].to).toBe('patient-a@synthetic.test');
      expect(JSON.stringify(sendEmail.mock.calls[0][0])).toContain(row.magic_link_token);
    });

    it('when the email cannot be sent it says so and still does not return the link', async () => {
      sendEmail.mockRejectedValueOnce(new Error('synthetic mail failure'));
      const res = await asTherapistA.post(`/api/patients/${patientAEmail}/send-portal-link`).send({});
      expect(res.status).toBe(502);
      bodyHasNoLink(res, await portalRow(patientAEmail));
    });

    it('the portal access record is returned without its tokens', async () => {
      const res = await asAdminA.post(`/api/patients/${patientAEmail}/portal-access`).send({});
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ patientId: patientAEmail, practiceId: PRACTICE_A, isActive: true });
      const row = await portalRow(patientAEmail);
      expect(row.portal_token).toBeTruthy();
      bodyHasNoLink(res, row);
    });

    it("another practice's patient has no portal route for this caller", async () => {
      await expectNoChange(async () => {
        expect((await asAdminB.post(`/api/patients/${patientAEmail}/portal-access`).send({})).status).toBe(404);
        expect((await asAdminB.post(`/api/patients/${patientAEmail}/send-portal-link`).send({})).status).toBe(404);
      });
    });

    it('an insurance authorization request goes to the patient and its link is not returned', async () => {
      sendAuthorizationRequestEmail.mockClear();
      const res = await asTherapistA.post('/api/insurance-authorizations').send({ patientId: patientAEmail, deliveryMethod: 'email' });
      expect(res.status).toBe(201);
      const [row] = await q('SELECT id, token, practice_id FROM patient_insurance_authorizations WHERE patient_id = $1', [patientAEmail]);
      expect(row).toMatchObject({ id: res.body.id, practice_id: PRACTICE_A });
      expect(row.token.length).toBeGreaterThan(20);
      expect(res.body).not.toHaveProperty('token');
      expect(res.text).not.toContain(row.token);
      expect(String(sendAuthorizationRequestEmail.mock.calls[0][2])).toContain(row.token);

      await expectNoChange(async () => {
        expect((await asTherapistB.post('/api/insurance-authorizations').send({ patientId: patientAEmail, deliveryMethod: 'email' })).status).toBe(403);
      });
    });
  });

  describe('what is written to the application log', () => {
    it('creating an invite does not log the invite link', async () => {
      for (const fn of Object.values(mockLogger)) (fn as any).mockClear();
      const res = await asAdminA.post('/api/invites').send({ email: 'new-person@synthetic.test', role: 'therapist' });
      expect(res.status).toBe(200);
      const [row] = await q('SELECT token FROM invites WHERE id = $1', [res.body.invite.id]);
      expect(row.token.length).toBeGreaterThan(20);
      expect(everythingLogged()).not.toContain(row.token);
    });
  });

  // ==================== waitlist, referrals and survey assignment ====================

  describe('waitlist entries, referrals and survey assignments', () => {
    const TABLES = [
      'waitlist', 'appointments', 'referral_sources', 'referrals', 'referral_communications', 'survey_assignments',
    ];
    const SLOT = { date: '2027-01-11', startTime: '10:00', endTime: '11:00' };
    const REFERRAL = { direction: 'incoming', referralDate: '2027-01-04', reason: 'synthetic reason' };
    let therapistA: string;
    let apptA: number, apptB: number;
    let sourceA: number, sourceB: number;
    let referralA: number;
    let templateB: number;

    async function rows() {
      const out: Record<string, any[]> = {};
      for (const t of TABLES) out[t] = await q(`SELECT * FROM ${t} ORDER BY id`);
      return out;
    }
    const one = async (sql: string, params: any[]) => (await q(sql, params))[0].id as number;
    const newEntry = (practiceId: number, patientId: number, status = 'offered') =>
      one(
        'INSERT INTO waitlist (practice_id, patient_id, status, offered_slot, notes) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [practiceId, patientId, status, JSON.stringify(SLOT), 'synthetic private note'],
      );
    const newAppointment = (practiceId: number, patientId: number) =>
      one(
        "INSERT INTO appointments (practice_id, patient_id, title, start_time, end_time) VALUES ($1,$2,'Synthetic','2027-01-07T15:00:00Z','2027-01-07T16:00:00Z') RETURNING id",
        [practiceId, patientId],
      );
    const newSource = (practiceId: number) =>
      one("INSERT INTO referral_sources (practice_id, type, name, phone) VALUES ($1,'provider','Synthetic source','555-0100') RETURNING id", [practiceId]);
    const newReferral = (practiceId: number, patientId: number, sourceId: number) =>
      one(
        "INSERT INTO referrals (practice_id, patient_id, referral_source_id, direction, referral_date, reason) VALUES ($1,$2,$3,'incoming','2027-01-04','synthetic private reason') RETURNING id",
        [practiceId, patientId, sourceId],
      );
    /** The three callers who do not belong to practice A, each with and without naming it. */
    const outsiders = (): Array<[string, Agent, string]> => {
      const out: Array<[string, Agent, string]> = [];
      for (const [who, agent] of [['admin of B', asAdminB], ['therapist of B', asTherapistB], ['platform admin', asPlatform]] as Array<[string, Agent]>) {
        for (const suffix of ['', `?practiceId=${PRACTICE_A}`]) out.push([who, agent, suffix]);
      }
      return out;
    };

    beforeAll(async () => {
      therapistA = (await q("SELECT id FROM users WHERE email = 'therapist-a@synthetic.test'"))[0].id;
      apptA = await newAppointment(PRACTICE_A, PATIENT_A);
      apptB = await newAppointment(PRACTICE_B, PATIENT_B);
      sourceA = await newSource(PRACTICE_A);
      sourceB = await newSource(PRACTICE_B);
      referralA = await newReferral(PRACTICE_A, PATIENT_A, sourceA);
      await q(
        "INSERT INTO referral_communications (referral_id, type, direction, content, sent_by) VALUES ($1,'phone','outbound','synthetic private call note',$2)",
        [referralA, therapistA],
      );
      templateB = await one(
        "INSERT INTO survey_templates (practice_id, name, type, questions) VALUES ($1,'Synthetic survey','custom','[]'::jsonb) RETURNING id",
        [PRACTICE_B],
      );
    });

    it("another practice's waitlist entry is refused on every route exactly as a nonexistent id, and nothing changes", async () => {
      const entryA = await newEntry(PRACTICE_A, PATIENT_A);
      const before = await rows();
      const routes: Array<[string, (a: Agent, id: number, suffix: string) => request.Test]> = [
        ['GET', (a, id, s) => a.get(`/api/waitlist/${id}${s}`)],
        ['PUT', (a, id, s) => a.put(`/api/waitlist/${id}${s}`).send({ status: 'cancelled', notes: 'taken' })],
        ['PATCH', (a, id, s) => a.patch(`/api/waitlist/${id}${s}`).send({ priority: 9 })],
        ['DELETE', (a, id, s) => a.delete(`/api/waitlist/${id}${s}`)],
        ['accept', (a, id, s) => a.post(`/api/waitlist/${id}/accept${s}`).send({})],
        ['decline', (a, id, s) => a.post(`/api/waitlist/${id}/decline${s}`).send({})],
        ['notify', (a, id, s) => a.post(`/api/waitlist/${id}/notify${s}`).send({ date: '2027-01-11', time: '10:00' })],
        ['schedule', (a, id, s) => a.post(`/api/waitlist/${id}/schedule${s}`).send({ appointmentId: apptB })],
      ];
      for (const [who, agent, suffix] of outsiders()) {
        for (const [name, send] of routes) {
          const theirs = await send(agent, entryA, suffix);
          const missing = await send(agent, MISSING_ID, '');
          expect(theirs.status, `${who} ${name} ${suffix}`).toBe(404);
          expect(theirs.body, `${who} ${name} ${suffix}`).toEqual(missing.body);
          expect(Object.keys(theirs.body)).toEqual(['message']);
        }
      }
      expect(await rows()).toEqual(before);
    });

    it("the owning practice keeps its waitlist routes; a new entry takes only that practice's own patient", async () => {
      const entry = await newEntry(PRACTICE_A, PATIENT_A);
      const got = await asTherapistA.get(`/api/waitlist/${entry}`);
      expect(got.status).toBe(200);
      expect(got.body.notes).toBe('synthetic private note');
      expect((await asTherapistA.patch(`/api/waitlist/${entry}`).send({ priority: 4, practiceId: PRACTICE_B })).status).toBe(200);
      expect(await q('SELECT practice_id, priority FROM waitlist WHERE id = $1', [entry])).toEqual([{ practice_id: PRACTICE_A, priority: 4 }]);

      const accepted = await asTherapistA.post(`/api/waitlist/${entry}/accept`).send({});
      expect(accepted.status).toBe(200);
      expect(await q('SELECT practice_id, patient_id FROM appointments WHERE id = $1', [accepted.body.appointment.id])).toEqual([
        { practice_id: PRACTICE_A, patient_id: PATIENT_A },
      ]);

      const toSchedule = await newEntry(PRACTICE_A, PATIENT_A, 'waiting');
      const before = await rows();
      const foreignAppt = await asTherapistA.post(`/api/waitlist/${toSchedule}/schedule`).send({ appointmentId: apptB });
      expect(foreignAppt.status).toBe(404);
      expect(foreignAppt.body).toEqual({ message: 'Appointment not found' });
      expect(await rows()).toEqual(before);
      expect((await asTherapistA.post(`/api/waitlist/${toSchedule}/schedule`).send({ appointmentId: apptA })).status).toBe(200);
      expect(await q('SELECT status, scheduled_appointment_id FROM waitlist WHERE id = $1', [toSchedule])).toEqual([
        { status: 'scheduled', scheduled_appointment_id: apptA },
      ]);
      expect((await asTherapistA.post(`/api/waitlist/${toSchedule}/notify`).send({ date: '2027-01-11', time: '10:00' })).status).toBe(200);
      expect((await asTherapistA.delete(`/api/waitlist/${toSchedule}`)).status).toBe(200);
      expect(await q('SELECT id FROM waitlist WHERE id = $1', [toSchedule])).toEqual([]);

      // Creating: the caller's own patient lands in the caller's practice; anyone else's reads as missing.
      const created = await asTherapistA.post(`/api/waitlist?practiceId=${PRACTICE_B}`).send({ patientId: PATIENT_A, practiceId: PRACTICE_B, priority: 1 });
      expect(created.status).toBe(201);
      expect(await q('SELECT practice_id, patient_id FROM waitlist WHERE id = $1', [created.body.id])).toEqual([
        { practice_id: PRACTICE_A, patient_id: PATIENT_A },
      ]);
      const snapshotBefore = await rows();
      for (const [who, agent, suffix] of outsiders()) {
        const theirs = await agent.post(`/api/waitlist${suffix}`).send({ patientId: PATIENT_A, practiceId: PRACTICE_A });
        const missing = await agent.post('/api/waitlist').send({ patientId: MISSING_ID });
        expect(theirs.status, `${who} ${suffix}`).toBe(404);
        expect(theirs.body).toEqual(missing.body);
      }
      expect(await rows()).toEqual(snapshotBefore);
    });

    it("another practice's referral source or referral is refused on every route exactly as a nonexistent id, and nothing changes", async () => {
      const before = await rows();
      const routes: Array<[string, (a: Agent, sourceId: number, referralId: number, suffix: string) => request.Test]> = [
        ['source GET', (a, sId, _r, s) => a.get(`/api/referral-sources/${sId}${s}`)],
        ['source PATCH', (a, sId, _r, s) => a.patch(`/api/referral-sources/${sId}${s}`).send({ name: 'taken' })],
        ['source DELETE', (a, sId, _r, s) => a.delete(`/api/referral-sources/${sId}${s}`)],
        ['referral GET', (a, _s, rId, s) => a.get(`/api/referrals/${rId}${s}`)],
        ['referral PATCH', (a, _s, rId, s) => a.patch(`/api/referrals/${rId}${s}`).send({ notes: 'taken' })],
        ['referral status', (a, _s, rId, s) => a.post(`/api/referrals/${rId}/status${s}`).send({ status: 'declined' })],
        ['communications GET', (a, _s, rId, s) => a.get(`/api/referrals/${rId}/communications${s}`)],
        ['communications POST', (a, _s, rId, s) => a.post(`/api/referrals/${rId}/communications${s}`).send({ type: 'phone', direction: 'outbound', content: 'x' })],
      ];
      for (const [who, agent, suffix] of outsiders()) {
        for (const [name, send] of routes) {
          const theirs = await send(agent, sourceA, referralA, suffix);
          const missing = await send(agent, MISSING_ID, MISSING_ID, '');
          expect(theirs.status, `${who} ${name} ${suffix}`).toBe(404);
          expect(theirs.body, `${who} ${name} ${suffix}`).toEqual(missing.body);
          expect(JSON.stringify(theirs.body)).not.toContain('synthetic private');
        }
      }
      expect(await rows()).toEqual(before);
    });

    it("a referral source or referral is filed under the caller's practice and may point only at that practice's records", async () => {
      // Whatever the request names, the row lands in the caller's own practice.
      const source = await asAdminB.post(`/api/referral-sources?practiceId=${PRACTICE_A}`).send({ type: 'provider', name: 'New source', practiceId: PRACTICE_A });
      expect(source.status).toBe(201);
      expect(await q('SELECT practice_id FROM referral_sources WHERE id = $1', [source.body.id])).toEqual([{ practice_id: PRACTICE_B }]);

      const referral = await asPlatform.post(`/api/referrals?practiceId=${PRACTICE_A}`).send({ ...REFERRAL, practiceId: PRACTICE_A, patientId: PATIENT_B, referralSourceId: sourceB, appointmentId: apptB });
      expect(referral.status).toBe(201);
      expect(await q('SELECT practice_id, patient_id, referral_source_id, appointment_id FROM referrals WHERE id = $1', [referral.body.id])).toEqual([
        { practice_id: PRACTICE_B, patient_id: PATIENT_B, referral_source_id: sourceB, appointment_id: apptB },
      ]);

      const before = await rows();
      for (const [who, agent] of [['admin of B', asAdminB], ['platform admin', asPlatform]] as Array<[string, Agent]>) {
        for (const foreign of [{ patientId: PATIENT_A }, { referralSourceId: sourceA }, { appointmentId: apptA }]) {
          const created = await agent.post(`/api/referrals?practiceId=${PRACTICE_A}`).send({ ...REFERRAL, practiceId: PRACTICE_A, ...foreign });
          expect(created.status, `${who} create ${JSON.stringify(foreign)}`).toBe(404);
        }
        for (const foreign of [{ referralSourceId: sourceA }, { appointmentId: apptA }]) {
          const updated = await agent.patch(`/api/referrals/${referral.body.id}`).send({ notes: 'n', ...foreign });
          expect(updated.status, `${who} update ${JSON.stringify(foreign)}`).toBe(404);
        }
      }
      expect(await rows()).toEqual(before);

      // The owning practice reads its referral with its source and communications, and adds to them.
      const details = await asTherapistA.get(`/api/referrals/${referralA}`);
      expect(details.status).toBe(200);
      expect(details.body.source.id).toBe(sourceA);
      expect(details.body.communications).toHaveLength(1);
      expect((await asTherapistA.post(`/api/referrals/${referralA}/status`).send({ status: 'contacted' })).status).toBe(200);
      expect((await asTherapistA.post(`/api/referrals/${referralA}/communications`).send({ type: 'email', direction: 'outbound', content: 'own' })).status).toBe(201);
      expect((await asTherapistA.get(`/api/referrals/${referralA}/communications`)).body).toHaveLength(2);
      expect((await asAdminA.patch(`/api/referral-sources/${sourceA}`).send({ name: 'Renamed', practiceId: PRACTICE_B })).status).toBe(200);
      expect(await q('SELECT practice_id, name FROM referral_sources WHERE id = $1', [sourceA])).toEqual([{ practice_id: PRACTICE_A, name: 'Renamed' }]);
    });

    it('a status change and a communication are recorded as made by the signed-in user, whatever the body says', async () => {
      const therapistB = (await q("SELECT id FROM users WHERE email = 'therapist-b@synthetic.test'"))[0].id;
      const source = await newSource(PRACTICE_A);
      const referral = await newReferral(PRACTICE_A, PATIENT_A, source);
      const other = await newReferral(PRACTICE_A, PATIENT_A, source);
      try {
        const changed = await asTherapistA.post(`/api/referrals/${referral}/status`).send({ status: 'contacted', statusUpdatedBy: therapistB, userId: therapistB });
        expect(changed.status).toBe(200);
        expect(await q("SELECT status, status_updated_by, status_updated_at > now() - interval '1 hour' AS fresh FROM referrals WHERE id = $1", [referral]))
          .toEqual([{ status: 'contacted', status_updated_by: therapistA, fresh: true }]);

        const filed = await asTherapistA.post(`/api/referrals/${referral}/communications`).send({
          type: 'phone', direction: 'outbound', content: 'synthetic call note', sentAt: '2027-02-01T10:00:00Z',
          id: 99999984, referralId: other, sentBy: therapistB, createdAt: '2001-01-01T00:00:00Z',
        });
        expect(filed.status).toBe(201);
        expect(filed.body.id).not.toBe(99999984);
        expect(await q(
          "SELECT referral_id, type, direction, content, sent_by, sent_at::text AS sent_at, created_at > now() - interval '1 hour' AS fresh FROM referral_communications WHERE referral_id = ANY($1)", [[referral, other]]))
          .toEqual([{ referral_id: referral, type: 'phone', direction: 'outbound', content: 'synthetic call note', sent_by: therapistA, sent_at: '2027-02-01 10:00:00', fresh: true }]);

        for (const body of [{ type: 'phone' }, { direction: 'outbound' }, { type: 'phone', direction: 'outbound', sentAt: 'not a date' }]) {
          expect((await asTherapistA.post(`/api/referrals/${referral}/communications`).send(body)).status, JSON.stringify(body)).toBe(400);
        }
        expect((await q('SELECT count(*)::int AS n FROM referral_communications WHERE referral_id = ANY($1)', [[referral, other]]))[0].n).toBe(1);
      } finally {
        await q('DELETE FROM referral_communications WHERE referral_id = ANY($1) OR id = 99999984', [[referral, other]]);
        await q('DELETE FROM referrals WHERE id = ANY($1)', [[referral, other]]);
        await q('DELETE FROM referral_sources WHERE id = $1', [source]);
      }
    });

    it('an update changes only the fields staff may change, on a waitlist entry, a referral source and a referral', async () => {
      const therapistB = (await q("SELECT id FROM users WHERE email = 'therapist-b@synthetic.test'"))[0].id;
      const waitlistRow = async (id: number) => (await q(
        'SELECT practice_id, patient_id, therapist_id, priority, status, offered_slot, offered_at, respond_by, notified_at, notified_slot, scheduled_appointment_id, expires_at::text AS expires_at, created_at FROM waitlist WHERE id = $1', [id]))[0];

      // ---- waitlist: the offer, notification and scheduling columns are not writable from the body.
      const entry = await newEntry(PRACTICE_A, PATIENT_A);
      const start = await waitlistRow(entry);
      for (const method of ['put', 'patch'] as const) {
        for (const body of [
          { scheduledAppointmentId: apptB },
          { scheduledAppointmentId: apptA },
          { offeredSlot: { date: '2030-01-01', startTime: '10:00', endTime: '11:00' }, notifiedSlot: { date: '2030-01-01', time: '10:00' } },
          { offeredAt: '2020-01-01T00:00:00Z', respondBy: '2030-01-01T00:00:00Z', notifiedAt: '2020-01-01T00:00:00Z', createdAt: '2001-01-01T00:00:00Z' },
          { id: 99999999, practiceId: PRACTICE_B, patientId: PATIENT_B },
        ]) {
          const res = await (asTherapistA as any)[method](`/api/waitlist/${entry}`).send(body);
          expect(res.status, `${method} ${JSON.stringify(body)}`).toBe(200);
          expect(await waitlistRow(entry), `${method} ${JSON.stringify(body)}`).toEqual(start);
        }
      }
      // A status that belongs to the offer and schedule actions is refused, with or without a slot beside it.
      for (const body of [{ status: 'scheduled' }, { status: 'pending_confirmation', offeredSlot: SLOT }, { status: 'expired' }]) {
        expect((await asTherapistA.patch(`/api/waitlist/${entry}`).send(body)).status, JSON.stringify(body)).toBe(400);
      }
      // A preferred therapist of another practice reads exactly like a user that does not exist.
      const missingTherapist = await asTherapistA.patch(`/api/waitlist/${entry}`).send({ therapistId: 'no-such-user', priority: 9 });
      const foreignTherapist = await asTherapistA.patch(`/api/waitlist/${entry}`).send({ therapistId: therapistB, priority: 9 });
      expect(missingTherapist.status).toBe(404);
      expect(foreignTherapist.status).toBe(404);
      expect(foreignTherapist.body).toEqual(missingTherapist.body);
      expect((await asTherapistA.patch(`/api/waitlist/${entry}`).send({ expiresAt: 'not a date', priority: 9 })).status).toBe(400);
      expect(await waitlistRow(entry)).toEqual(start);

      // What staff may change is changed, in one request that also carries everything above.
      const changed = await asTherapistA.put(`/api/waitlist/${entry}`).send({
        priority: 3, notes: 'updated synthetic note', preferredDays: ['monday'], therapistId: therapistA, expiresAt: '2027-03-01T00:00:00Z',
        scheduledAppointmentId: apptB, offeredSlot: { date: '2030-01-01' }, offeredAt: '2020-01-01T00:00:00Z', practiceId: PRACTICE_B, patientId: PATIENT_B,
      });
      expect(changed.status).toBe(200);
      expect(await waitlistRow(entry)).toEqual({ ...start, priority: 3, therapist_id: therapistA, expires_at: '2027-03-01 00:00:00' });
      const readBack = (await asTherapistA.get(`/api/waitlist/${entry}`)).body;
      expect(readBack.notes).toBe('updated synthetic note');
      expect(readBack.preferredDays).toEqual(['monday']);
      expect((await asTherapistA.patch(`/api/waitlist/${entry}`).send({ status: 'cancelled' })).status).toBe(200);
      expect((await waitlistRow(entry)).status).toBe('cancelled');
      await q('DELETE FROM waitlist WHERE id = $1', [entry]);

      // ---- referral source: descriptive fields only.
      const source = await newSource(PRACTICE_A);
      const sourceRow = async () => (await q('SELECT practice_id, name, is_active, created_at FROM referral_sources WHERE id = $1', [source]))[0];
      const sourceStart = await sourceRow();
      const renamed = await asAdminA.patch(`/api/referral-sources/${source}`).send({
        name: 'Renamed source', isActive: false, id: 99999999, practiceId: PRACTICE_B, createdAt: '2001-01-01T00:00:00Z',
      });
      expect(renamed.status).toBe(200);
      expect(await sourceRow()).toEqual({ ...sourceStart, name: 'Renamed source', is_active: false });

      // ---- referral: not the patient, and not who last changed the status or when.
      const referral = await newReferral(PRACTICE_A, PATIENT_A, source);
      const referralRow = async () => (await q(
        'SELECT practice_id, patient_id, referral_source_id, appointment_id, status_updated_by, status_updated_at, referral_letter_sent, referral_letter_sent_at::text AS referral_letter_sent_at, urgency, created_at FROM referrals WHERE id = $1', [referral]))[0];
      const referralStart = await referralRow();
      for (const body of [
        { statusUpdatedBy: therapistA },
        { statusUpdatedBy: therapistB },
        { statusUpdatedAt: '2001-01-01T00:00:00Z', createdAt: '2001-01-01T00:00:00Z' },
        { id: 99999999, practiceId: PRACTICE_B, patientId: PATIENT_B },
      ]) {
        const res = await asAdminA.patch(`/api/referrals/${referral}`).send(body);
        expect(res.status, JSON.stringify(body)).toBe(200);
        expect(await referralRow(), JSON.stringify(body)).toEqual(referralStart);
      }
      expect((await asAdminA.patch(`/api/referrals/${referral}`).send({ referralLetterSentAt: 'not a date', urgency: 'urgent' })).status).toBe(400);
      expect(await referralRow()).toEqual(referralStart);
      const updated = await asAdminA.patch(`/api/referrals/${referral}`).send({
        urgency: 'urgent', appointmentId: apptA, referralLetterSent: true, referralLetterSentAt: '2027-02-01T10:00:00Z',
        statusUpdatedBy: therapistB, practiceId: PRACTICE_B, patientId: PATIENT_B,
      });
      expect(updated.status).toBe(200);
      expect(await referralRow()).toEqual({
        ...referralStart, urgency: 'urgent', appointment_id: apptA, referral_letter_sent: true, referral_letter_sent_at: '2027-02-01 10:00:00',
      });
      await q('DELETE FROM referrals WHERE id = $1', [referral]);
      await q('DELETE FROM referral_sources WHERE id = $1', [source]);
    });

    it('a new waitlist entry, referral source or referral carries only the fields staff may set', async () => {
      const therapistB = (await q("SELECT id FROM users WHERE email = 'therapist-b@synthetic.test'"))[0].id;
      // Ids a request body asks for. No new record may take one.
      const ASKED = { entry: 99999981, source: 99999982, referral: 99999983 };
      const sweep = async () => {
        await q('DELETE FROM waitlist WHERE id = $1', [ASKED.entry]);
        await q('DELETE FROM referrals WHERE id = $1', [ASKED.referral]);
        await q('DELETE FROM referral_sources WHERE id = $1', [ASKED.source]);
      };
      await sweep();
      const made: { waitlist: number[]; referrals: number[]; referral_sources: number[] } = { waitlist: [], referrals: [], referral_sources: [] };
      try {
        // ---- waitlist: filed as waiting, with no offer, notification or scheduling of its own.
        const waitlistRow = async (id: number) => (await q(
          `SELECT practice_id, patient_id, therapist_id, priority, status, offered_slot, offered_at, respond_by, notified_at, notified_slot,
                  scheduled_appointment_id, expires_at::text AS expires_at, created_at > now() - interval '1 hour' AS fresh FROM waitlist WHERE id = $1`, [id]))[0];
        const blank = {
          practice_id: PRACTICE_A, patient_id: PATIENT_A, therapist_id: null, status: 'waiting', offered_slot: null, offered_at: null, respond_by: null,
          notified_at: null, notified_slot: null, scheduled_appointment_id: null, expires_at: null, fresh: true,
        };
        const first = await asTherapistA.post('/api/waitlist').send({
          patientId: PATIENT_A, priority: 4, id: ASKED.entry, practiceId: PRACTICE_B, scheduledAppointmentId: apptB, offeredSlot: SLOT, notifiedSlot: { date: '2030-01-01', time: '10:00' },
        });
        expect(first.status).toBe(201);
        made.waitlist.push(first.body.id);
        expect(first.body.id).not.toBe(ASKED.entry);
        expect(await waitlistRow(first.body.id)).toEqual({ ...blank, priority: 4 });

        const second = await asTherapistA.post('/api/waitlist').send({
          patientId: PATIENT_A, priority: 5, notes: 'new synthetic note', therapistId: therapistA, expiresAt: '2027-03-01T00:00:00Z', status: 'waiting',
          offeredAt: '2020-01-01T00:00:00Z', respondBy: '2030-01-01T00:00:00Z', notifiedAt: '2020-01-01T00:00:00Z', createdAt: '2001-01-01T00:00:00Z',
        });
        expect(second.status).toBe(201);
        made.waitlist.push(second.body.id);
        expect(await waitlistRow(second.body.id)).toEqual({ ...blank, priority: 5, therapist_id: therapistA, expires_at: '2027-03-01 00:00:00' });
        expect((await asTherapistA.get(`/api/waitlist/${second.body.id}`)).body.notes).toBe('new synthetic note');

        const filed = async () => Number((await q('SELECT count(*)::int AS n FROM waitlist WHERE patient_id = $1', [PATIENT_A]))[0].n);
        const before = await filed();
        for (const body of [{ status: 'scheduled', scheduledAppointmentId: apptA }, { status: 'pending_confirmation', offeredSlot: SLOT }, { status: 'cancelled' }, { expiresAt: 'not a date' }]) {
          expect((await asTherapistA.post('/api/waitlist').send({ patientId: PATIENT_A, ...body })).status, JSON.stringify(body)).toBe(400);
        }
        const missingTherapist = await asTherapistA.post('/api/waitlist').send({ patientId: PATIENT_A, therapistId: 'no-such-user' });
        const foreignTherapist = await asTherapistA.post('/api/waitlist').send({ patientId: PATIENT_A, therapistId: therapistB });
        expect(missingTherapist.status).toBe(404);
        expect(foreignTherapist.status).toBe(404);
        expect(foreignTherapist.body).toEqual(missingTherapist.body);
        expect(await filed()).toBe(before);

        // ---- referral source: descriptive fields only.
        const source = await asAdminA.post('/api/referral-sources').send({ type: 'provider', name: 'New synthetic source', npi: '1234567893', id: ASKED.source, practiceId: PRACTICE_B });
        expect(source.status).toBe(201);
        made.referral_sources.push(source.body.id);
        expect(source.body.id).not.toBe(ASKED.source);
        const dated = await asAdminA.post('/api/referral-sources').send({ type: 'provider', name: 'Dated synthetic source', createdAt: '2001-01-01T00:00:00Z', updatedAt: '2001-01-01T00:00:00Z' });
        expect(dated.status).toBe(201);
        made.referral_sources.push(dated.body.id);
        expect(await q(`SELECT practice_id, name, npi, created_at > now() - interval '1 hour' AS fresh FROM referral_sources WHERE id = ANY($1) ORDER BY id`, [made.referral_sources])).toEqual([
          { practice_id: PRACTICE_A, name: 'New synthetic source', npi: '1234567893', fresh: true },
          { practice_id: PRACTICE_A, name: 'Dated synthetic source', npi: null, fresh: true },
        ]);

        // ---- referral: the patient is taken; who last changed the status, and when, is not.
        const referralRow = async (id: number) => (await q(
          `SELECT practice_id, patient_id, referral_source_id, appointment_id, status, status_updated_by, status_updated_at, urgency,
                  referral_letter_sent_at::text AS referral_letter_sent_at, created_at > now() - interval '1 hour' AS fresh FROM referrals WHERE id = $1`, [id]))[0];
        const base = { patientId: PATIENT_A, direction: 'incoming', referralDate: '2027-01-04', reason: 'synthetic reason', referralSourceId: source.body.id };
        const referral = await asAdminA.post('/api/referrals').send({ ...base, urgency: 'urgent', appointmentId: apptA, statusUpdatedBy: therapistB, id: ASKED.referral, practiceId: PRACTICE_B });
        expect(referral.status).toBe(201);
        made.referrals.push(referral.body.id);
        expect(referral.body.id).not.toBe(ASKED.referral);
        const stored = {
          practice_id: PRACTICE_A, patient_id: PATIENT_A, referral_source_id: source.body.id, appointment_id: null, status: 'pending', status_updated_by: null,
          status_updated_at: null, urgency: 'routine', referral_letter_sent_at: null, fresh: true,
        };
        expect(await referralRow(referral.body.id)).toEqual({ ...stored, urgency: 'urgent', appointment_id: apptA });

        const lettered = await asAdminA.post('/api/referrals').send({
          ...base, referralLetterSentAt: '2027-02-01T10:00:00Z', statusUpdatedBy: therapistA, statusUpdatedAt: '2001-01-01T00:00:00Z', createdAt: '2001-01-01T00:00:00Z',
        });
        expect(lettered.status).toBe(201);
        made.referrals.push(lettered.body.id);
        expect(await referralRow(lettered.body.id)).toEqual({ ...stored, referral_letter_sent_at: '2027-02-01 10:00:00' });

        const referred = async () => Number((await q('SELECT count(*)::int AS n FROM referrals WHERE practice_id = ANY($1)', [[PRACTICE_A, PRACTICE_B]]))[0].n);
        const referredBefore = await referred();
        expect((await asAdminA.post('/api/referrals').send({ ...base, referralLetterSentAt: 'not a date' })).status).toBe(400);
        expect((await asAdminA.post('/api/referrals').send({ ...base, patientId: PATIENT_B })).status).toBe(404);
        expect((await asAdminA.post('/api/referrals').send({ ...base, appointmentId: apptB })).status).toBe(404);
        expect(await referred()).toBe(referredBefore);
      } finally {
        await q('DELETE FROM waitlist WHERE id = ANY($1)', [made.waitlist]);
        await q('DELETE FROM referrals WHERE id = ANY($1)', [made.referrals]);
        await q('DELETE FROM referral_sources WHERE id = ANY($1)', [made.referral_sources]);
        await sweep();
      }
    });

    it("a survey is assigned only to patients of the caller's own practice, and nobody else is contacted", async () => {
      sendEmail.mockClear();
      const before = await rows();
      const missing = await asAdminB.post('/api/surveys/assign').send({ surveyTemplateId: templateB, patientIds: [MISSING_ID] });
      expect(missing.status).toBe(404);
      for (const [who, agent] of [['admin of B', asAdminB], ['therapist of B', asTherapistB], ['platform admin', asPlatform]] as Array<[string, Agent]>) {
        for (const suffix of ['', `?practiceId=${PRACTICE_A}`]) {
          for (const patientIds of [[patientAEmail], [PATIENT_B, patientAEmail], [patientAEmail, PATIENT_B]]) {
            const res = await agent.post(`/api/surveys/assign${suffix}`).send({ surveyTemplateId: templateB, patientIds, practiceId: PRACTICE_A });
            expect(res.status, `${who} ${suffix} ${JSON.stringify(patientIds)}`).toBe(404);
            expect(res.body).toEqual(missing.body);
          }
        }
      }
      expect(await rows()).toEqual(before);
      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('an assignment to a patient of the own practice is stored with the practice, the patient and the signed-in user', async () => {
      const adminB = (await q("SELECT id FROM users WHERE email = 'admin-b@synthetic.test'"))[0].id;
      const res = await asAdminB.post('/api/surveys/assign').send({ surveyTemplateId: templateB, patientIds: [PATIENT_B, PATIENT_B] });
      expect(res.status).toBe(201);
      const stored = await q('SELECT * FROM survey_assignments WHERE survey_template_id = $1', [templateB]);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        practice_id: PRACTICE_B,
        patient_id: PATIENT_B,
        assigned_by: adminB,
        status: 'pending',
      });
      await q('DELETE FROM survey_assignments WHERE id = $1', [stored[0].id]);
    });
  });
});
