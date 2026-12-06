/**
 * Practice ownership on the three routes behind "save a SOAP note", against
 * a real PostgreSQL with a real signed-in session:
 *
 *   POST /api/sessions                      (routes/sessions.ts)
 *   POST /api/soap-notes                    (routes/soap-notes.ts)
 *   POST /api/sessions/:id/generate-claim   (routes/sessions.ts)
 *
 * What is real here:
 *  - the routers, mounted in the order server/routes.ts registers them
 *    (soap-notes.ts at both of its prefixes, then treatment-plans.ts and
 *    clinical.ts -- the other files that declare a /soap-notes or /sessions
 *    path under /api -- then sessions.ts);
 *  - authentication: express-session + passport with the same pass-through
 *    serializers as setupAuth(), the REAL /api/auth/login route (password
 *    login, argon2 hashes) and the REAL isAuthenticated middleware, so
 *    req.user has the shape a production session has and practice / role /
 *    platform-admin status are re-read from the database on every request;
 *  - storage, PHI encryption and the database.
 *
 * What is not (by design):
 *  - the billing accuracy review is replaced by a fixed synthetic result, so
 *    no AI client is built and nothing leaves the process;
 *  - the logger and outbound email are mocked;
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, rate limiting) and the other
 *    routers from registerRoutes() are not mounted. That no other router can
 *    answer these paths is checked by the source scan in
 *    soapSessionOwnership.test.ts.
 *
 * Every refusal is asserted the same way: the status and body equal those of
 * a nonexistent id, the body holds nothing but the message, and every row of
 * the tables these routes can write is unchanged. Synthetic data only.
 *
 * Self-skips unless SOAP_OWNERSHIP_DATABASE_URL is set (an EMPTY local
 * scratch Postgres). The full schema is generated into it and dropped after.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import session from 'express-session';
import passport from 'passport';
import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Client, Pool } from 'pg';

const DB_URL = process.env.SOAP_OWNERSHIP_DATABASE_URL ?? '';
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
// A fixed synthetic review: one unit of the first CPT code it is offered.
vi.mock('../services/aiBillingAccuracyReview', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getInsuranceBillingRules: vi.fn(async () => ({ rules: [], preferences: null })),
  reviewBillingCodeAccuracy: vi.fn(async (_note: unknown, cptCodes: Array<{ id: number; code: string }>) => ({
    lineItems: [{ cptCodeId: cptCodes[0].id, cptCode: cptCodes[0].code, description: 'synthetic', units: 1, modifier: null, reasoning: 'synthetic' }],
    totalUnits: 1, estimatedAmount: 0, complianceScore: 100, accuracyNotes: 'synthetic', suppressedCodes: [],
  })),
}));
vi.mock('../db', async () => {
  const url = process.env.SOAP_OWNERSHIP_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'soap-ownership-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('SOAP_OWNERSHIP_DATABASE_URL must point at an empty database');
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

/** The order server/routes.ts registers the routers this file mounts. */
function registrationOrder(): Array<{ prefix: string; name: string }> {
  const routesTs = readFileSync(path.join(REPO_ROOT, 'server', 'routes.ts'), 'utf8');
  const re = /app\.use\('([^']+)',\s*(soapNotesRouter|treatmentPlansRouter|clinicalRouter|sessionsRouter)\)/g;
  const found: Array<{ prefix: string; name: string }> = [];
  for (let m = re.exec(routesTs); m; m = re.exec(routesTs)) found.push({ prefix: m[1], name: m[2] });
  return found;
}

run('SOAP save routes in registration order: practice ownership against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let consentSpy: ReturnType<typeof vi.spyOn>;
  let asA: request.SuperAgentTest; // therapist of practice A
  let asB: request.SuperAgentTest; // admin of practice B
  let asPlatform: request.SuperAgentTest; // platform admin, a member of practice B

  const PRACTICE_A = 92001;
  const PRACTICE_B = 92002;
  const PATIENT_A = 92001;
  const PATIENT_A2 = 92003; // practice A, a different patient
  const PATIENT_B = 92002;
  const CPT_CODE_ID = 92001;
  const MISSING = 99999999; // an id that exists nowhere
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const NOTE = { subjective: 'synthetic S', objective: 'synthetic O', assessment: 'synthetic A', plan: 'synthetic P' };
  const SESSION = { sessionDate: '2026-01-05', duration: 45, cptCodeId: CPT_CODE_ID, units: 1, status: 'completed' };

  let userA: string, userB: string, userPlatform: string;
  let sessionB: number; // practice B
  let sessionMixed: number; // filed under practice A, but its patient is practice B's

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  /** A fresh session, so tests do not depend on each other's claims or notes. */
  async function newSession(practiceId: number, patientId: number, therapist: string): Promise<number> {
    return (await q(
      'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3,CURRENT_DATE,$4) RETURNING id',
      [practiceId, patientId, therapist, CPT_CODE_ID],
    ))[0].id;
  }
  /** Every row of every table these routes can write, for before/after comparison. */
  async function snapshot() {
    const out: Record<string, any[]> = {};
    for (const t of ['treatment_sessions', 'soap_notes', 'claims', 'claim_line_items', 'soap_note_goal_progress']) {
      out[t] = await q(`SELECT * FROM ${t} ORDER BY id`);
    }
    out.user_ids = await q('SELECT id FROM users ORDER BY id'); // a placeholder user would show up here
    return out;
  }

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');

    await q('INSERT INTO practices (id, name) VALUES ($1,$2), ($3,$4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);
    await q(
      'INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8), ($9,$10,$11,$12)',
      [PATIENT_A, PRACTICE_A, 'Fake', 'PatientA', PATIENT_A2, PRACTICE_A, 'Fake', 'PatientA2', PATIENT_B, PRACTICE_B, 'Fake', 'PatientB'],
    );
    await q('INSERT INTO cpt_codes (id, code, description) VALUES ($1,$2,$3)', [CPT_CODE_ID, '97530-SYN', 'Synthetic CPT']);
    await storage.upsertPracticeCptRate(PRACTICE_A, CPT_CODE_ID, { baseRate: '100.00' });
    await storage.upsertPracticeCptRate(PRACTICE_B, CPT_CODE_ID, { baseRate: '100.00' });

    const passwordHash = await hashPassword(PASSWORD);
    const mkUser = async (email: string, practiceId: number, role: string) =>
      (await storage.createUserWithPassword({ email, passwordHash, firstName: 'Syn', lastName: 'User', practiceId, role })).id;
    userA = await mkUser('therapist-a@synthetic.test', PRACTICE_A, 'therapist');
    userB = await mkUser('admin-b@synthetic.test', PRACTICE_B, 'admin');
    userPlatform = await mkUser('platform-admin@synthetic.test', PRACTICE_B, 'admin');

    sessionB = await newSession(PRACTICE_B, PATIENT_B, userB);
    sessionMixed = await newSession(PRACTICE_A, PATIENT_B, userA);

    const { default: localAuthRoutes } = await import('../routes/localAuth');
    const routers: Record<string, any> = {
      soapNotesRouter: (await import('../routes/soap-notes')).default,
      treatmentPlansRouter: (await import('../routes/treatment-plans')).default,
      clinicalRouter: (await import('../routes/clinical')).default,
      sessionsRouter: (await import('../routes/sessions')).default,
    };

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
    for (const mount of registrationOrder()) app.use(mount.prefix, routers[mount.name]);
    // The scheduling routers, for the by-id cases at the end of this file.
    // Neither declares a path the routers above answer.
    app.use('/api', (await import('../routes/booking')).default);
    app.use('/api', (await import('../routes/telehealth')).default);

    const login = async (email: string) => {
      const agent = request.agent(app);
      const res = await agent.post('/api/auth/login').send({ email, password: PASSWORD });
      expect(res.status, `login ${email}`).toBe(200);
      return agent;
    };
    asA = await login('therapist-a@synthetic.test');
    asB = await login('admin-b@synthetic.test');
    asPlatform = await login('platform-admin@synthetic.test');

    consentSpy = vi.spyOn(storage, 'hasRequiredTreatmentConsents');
  }, 180_000);

  beforeEach(() => {
    consentSpy?.mockClear();
  });

  afterAll(async () => {
    consentSpy?.mockRestore();
    if (pool) {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;').catch(() => {});
      await pool.end();
    }
  });

  // ==================== registration and authentication ====================

  describe('registration and authentication', () => {
    it('mounts the routers in the order server/routes.ts registers them', () => {
      expect(registrationOrder()).toEqual([
        { prefix: '/api/soap-notes', name: 'soapNotesRouter' },
        { prefix: '/api', name: 'soapNotesRouter' },
        { prefix: '/api', name: 'treatmentPlansRouter' },
        { prefix: '/api', name: 'clinicalRouter' },
        { prefix: '/api', name: 'sessionsRouter' },
      ]);
    });

    it('an unauthenticated request is refused before any record is looked up', async () => {
      const before = await snapshot();
      expect((await request(app).post('/api/sessions').send({ ...SESSION, patientId: PATIENT_A })).status).toBe(401);
      expect((await request(app).post('/api/soap-notes').send({ ...NOTE, sessionId: sessionB })).status).toBe(401);
      expect((await request(app).post(`/api/sessions/${sessionB}/generate-claim`).send({})).status).toBe(401);
      expect(await snapshot()).toEqual(before);
    });
  });

  // ==================== POST /api/sessions ====================

  describe('POST /api/sessions', () => {
    it("another practice's patient is refused exactly as a nonexistent one, and nothing is written", async () => {
      const before = await snapshot();
      // therapistId is sent the way the SOAP page sends it, so the unpatched
      // handler would have accepted the request rather than failing on a
      // missing column.
      const foreign = await asA.post('/api/sessions').send({ ...SESSION, patientId: PATIENT_B, therapistId: userA });
      const missing = await asA.post('/api/sessions').send({ ...SESSION, patientId: MISSING, therapistId: userA });
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(foreign.body).toEqual({ message: 'Patient not found' });
      expect(await snapshot()).toEqual(before);
    });

    it('a practiceId in the body or the query string does not widen an ordinary caller', async () => {
      const before = await snapshot();
      const res = await asA
        .post(`/api/sessions?practiceId=${PRACTICE_B}`)
        .send({ ...SESSION, patientId: PATIENT_B, practiceId: PRACTICE_B, therapistId: userA });
      expect(res.status).toBe(404);
      expect(await snapshot()).toEqual(before);
    });

    it("same practice: the session is filed under the caller's practice with the signed-in user as therapist", async () => {
      const res = await asA.post('/api/sessions').send({ ...SESSION, patientId: PATIENT_A, therapistId: userA, notes: 'synthetic session notes' });
      expect(res.status).toBe(200);
      const [row] = await q('SELECT practice_id, patient_id, therapist_id, duration, units, status FROM treatment_sessions WHERE id = $1', [res.body.id]);
      // therapist_id is the id of the account that signed in through /api/auth/login.
      expect(row).toEqual({ practice_id: PRACTICE_A, patient_id: PATIENT_A, therapist_id: userA, duration: 45, units: 1, status: 'completed' });
      expect(res.body.notes).toBe('synthetic session notes');
    });

    it('a therapistId in the body is not trusted, and no user row is created for one that matches nobody', async () => {
      const usersBefore = await q('SELECT id FROM users ORDER BY id');
      for (const therapistId of [userB, 'ghost-therapist', 'session-recorder']) {
        const res = await asA.post('/api/sessions').send({ ...SESSION, patientId: PATIENT_A, therapistId, practiceId: PRACTICE_B });
        expect(res.status, `therapistId "${therapistId}"`).toBe(200);
        const [row] = await q('SELECT practice_id, therapist_id FROM treatment_sessions WHERE id = $1', [res.body.id]);
        expect(row).toEqual({ practice_id: PRACTICE_A, therapist_id: userA });
      }
      expect(await q('SELECT id FROM users ORDER BY id')).toEqual(usersBefore);
    });

    it("a platform admin acts in their own practice: another practice's patient is not found, with or without ?practiceId=", async () => {
      const before = await snapshot();
      const withoutParam = await asPlatform.post('/api/sessions').send({ ...SESSION, patientId: PATIENT_A, therapistId: userPlatform });
      const withParam = await asPlatform.post(`/api/sessions?practiceId=${PRACTICE_A}`).send({ ...SESSION, patientId: PATIENT_A, practiceId: PRACTICE_A });
      const missing = await asPlatform.post(`/api/sessions?practiceId=${PRACTICE_A}`).send({ ...SESSION, patientId: MISSING });
      for (const res of [withoutParam, withParam]) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(missing.body);
      }
      expect(await snapshot()).toEqual(before);

      // Their own practice's patient gets a session in their own practice, whatever practice the request names.
      const own = await asPlatform.post(`/api/sessions?practiceId=${PRACTICE_A}`).send({ ...SESSION, patientId: PATIENT_B, practiceId: PRACTICE_A });
      expect(own.status).toBe(200);
      const [row] = await q('SELECT practice_id, patient_id, therapist_id FROM treatment_sessions WHERE id = $1', [own.body.id]);
      expect(row).toEqual({ practice_id: PRACTICE_B, patient_id: PATIENT_B, therapist_id: userPlatform });
    });
  });

  // ==================== POST /api/soap-notes ====================

  describe('POST /api/soap-notes', () => {
    it("another practice's session is refused exactly as a nonexistent one: nothing written, consent not read, nothing returned", async () => {
      const before = await snapshot();
      const foreign = await asA.post('/api/soap-notes').send({ ...NOTE, sessionId: sessionB });
      const missing = await asA.post('/api/soap-notes').send({ ...NOTE, sessionId: MISSING });
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(foreign.body).toEqual({ message: 'Session not found' });
      expect(consentSpy).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    });

    it("a patientId of the caller's own practice does not get a note or a claim onto another practice's session", async () => {
      const before = await snapshot();
      const res = await asA.post('/api/soap-notes').send({ ...NOTE, sessionId: sessionB, patientId: PATIENT_A });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Session not found' });
      expect(consentSpy).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    });

    it("a session filed under the caller's practice whose patient belongs to another practice is refused the same way", async () => {
      const before = await snapshot();
      const res = await asA.post('/api/soap-notes').send({ ...NOTE, sessionId: sessionMixed });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Session not found' });
      expect(consentSpy).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    });

    it('a patientId that is not the session patient is rejected with one answer, whoever that id belongs to', async () => {
      const own = await newSession(PRACTICE_A, PATIENT_A, userA);
      const before = await snapshot();
      for (const patientId of [PATIENT_A2, PATIENT_B, MISSING]) {
        const res = await asA.post('/api/soap-notes').send({ ...NOTE, sessionId: own, patientId });
        expect(res.status, `patientId ${patientId}`).toBe(400);
        expect(res.body).toEqual({ message: 'patientId does not match the session' });
      }
      expect(consentSpy).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    });

    it('same practice: the note and its draft claim are saved for the session, and consent is checked for the session patient', async () => {
      const own = await newSession(PRACTICE_A, PATIENT_A, userA);
      const res = await asA.post('/api/soap-notes').send({ ...NOTE, sessionId: own, patientId: PATIENT_A, location: 'Sensory gym' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ sessionId: own, subjective: 'synthetic S', location: 'Sensory gym' });
      expect(consentSpy.mock.calls).toEqual([[PATIENT_A]]);

      expect(await q('SELECT session_id FROM soap_notes WHERE id = $1', [res.body.id])).toEqual([{ session_id: own }]);
      const claims = await q('SELECT id, practice_id, patient_id, status FROM claims WHERE session_id = $1', [own]);
      expect(claims).toEqual([{ id: res.body.generatedClaim.id, practice_id: PRACTICE_A, patient_id: PATIENT_A, status: 'draft' }]);
    });

    it('consent is checked for the session patient even when the body names no patient (the session-recorder shape)', async () => {
      const own = await newSession(PRACTICE_A, PATIENT_A2, userA);
      const res = await asA.post('/api/soap-notes').send({ ...NOTE, sessionId: own, dataSource: 'voice' });
      expect(res.status).toBe(200);
      expect(consentSpy.mock.calls).toEqual([[PATIENT_A2]]);
    });

    it('a consent check that cannot be completed stops the save', async () => {
      const own = await newSession(PRACTICE_A, PATIENT_A, userA);
      const before = await snapshot();
      consentSpy.mockRejectedValueOnce(new Error('synthetic lookup failure'));
      const res = await asA.post('/api/soap-notes').send({ ...NOTE, sessionId: own });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('CONSENT_VERIFICATION_FAILED');
      expect(await snapshot()).toEqual(before);
    });

    it('ownership, author, signature and co-sign fields in the body are not stored; the clinical fields are', async () => {
      const own = await newSession(PRACTICE_A, PATIENT_A, userA);
      const clinical = {
        ...NOTE,
        location: 'Sensory gym', sessionType: 'group', interventions: ['Synthetic activity'],
        progressNotes: 'synthetic progress', homeProgram: 'synthetic home program',
        aiSuggestedCptCodes: [{ code: '97530-SYN', units: 1 }], originalCptCode: CPT_CODE_ID, optimizedCptCode: CPT_CODE_ID,
        cptOptimizationReason: 'synthetic reason', dataSource: 'ai_generated',
      };
      const spoofed = {
        id: 424242, practiceId: PRACTICE_B, therapistId: userB,
        therapistSignature: 'data:forged', therapistSignedName: 'Forged Name',
        therapistCredentials: 'FORGED', signatureIpAddress: '203.0.113.9',
        cosignedBy: userB, cosignStatus: 'approved', cosignRejectionReason: 'none',
      };
      const res = await asA.post('/api/soap-notes').send({ ...clinical, ...spoofed, sessionId: own });
      expect(res.status).toBe(200);
      expect(res.body.id).not.toBe(424242);

      const stored = async (id: number) => (await q(
        `SELECT session_id, therapist_id, therapist_signature, therapist_signed_at, therapist_signed_name, therapist_credentials,
                signature_ip_address, cosigned_by, cosigned_at, cosign_status, cosign_rejection_reason,
                created_at > now() - interval '5 minutes' AS created_now,
                location, session_type, interventions, ai_suggested_cpt_codes, original_cpt_code_id, optimized_cpt_code_id, data_source
           FROM soap_notes WHERE id = $1`,
        [id],
      ))[0];
      const expected = {
        session_id: own, therapist_id: null, therapist_signature: null, therapist_signed_at: null, therapist_signed_name: null,
        therapist_credentials: null, signature_ip_address: null, cosigned_by: null, cosigned_at: null,
        cosign_status: 'not_required', cosign_rejection_reason: null, created_now: true,
        location: 'Sensory gym', session_type: 'group', interventions: ['Synthetic activity'],
        ai_suggested_cpt_codes: [{ code: '97530-SYN', units: 1 }], original_cpt_code_id: CPT_CODE_ID,
        optimized_cpt_code_id: CPT_CODE_ID, data_source: 'ai_generated',
      };
      expect(await stored(res.body.id)).toEqual(expected);
      expect(await q('SELECT id FROM soap_notes WHERE id = 424242')).toEqual([]);

      // The same with signing / co-signing / audit dates in the body as well.
      // (Kept as a second request: the unpatched handler rejected date
      // strings with a 500, so they would have hidden the fields above.)
      const dated = await asA.post('/api/soap-notes').send({
        ...clinical, ...spoofed, sessionId: own,
        therapistSignedAt: '2020-01-01T00:00:00Z', cosignedAt: '2020-01-01T00:00:00Z',
        createdAt: '2001-01-01T00:00:00Z', updatedAt: '2001-01-01T00:00:00Z',
      });
      expect(dated.status).toBe(200);
      expect(await stored(dated.body.id)).toEqual(expected);

      // The encrypted clinical text reads back intact through storage.
      const saved = await storage.getSoapNote(res.body.id);
      expect(saved).toMatchObject({
        ...NOTE, progressNotes: 'synthetic progress', homeProgram: 'synthetic home program', cptOptimizationReason: 'synthetic reason',
      });
    });

    it('existing platform-admin rule: a platform admin may document a session of another practice, filed under that practice', async () => {
      const theirs = await newSession(PRACTICE_A, PATIENT_A, userA);
      const res = await asPlatform.post('/api/soap-notes').send({ ...NOTE, sessionId: theirs });
      expect(res.status).toBe(200);
      expect(consentSpy.mock.calls).toEqual([[PATIENT_A]]);
      expect(await q('SELECT practice_id, patient_id FROM claims WHERE session_id = $1', [theirs])).toEqual([
        { practice_id: PRACTICE_A, patient_id: PATIENT_A },
      ]);
    });
  });

  // ==================== POST /api/sessions/:id/generate-claim ====================

  describe('POST /api/sessions/:id/generate-claim', () => {
    it("another practice's session is refused exactly as a nonexistent or malformed id, with nothing written or returned", async () => {
      const before = await snapshot();
      const foreign = await asA.post(`/api/sessions/${sessionB}/generate-claim`).send({});
      const missing = await asA.post(`/api/sessions/${MISSING}/generate-claim`).send({});
      const malformed = await asA.post('/api/sessions/abc/generate-claim').send({});
      for (const res of [foreign, missing, malformed]) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ message: 'Session not found' });
      }
      expect(await snapshot()).toEqual(before);
    });

    it('a practiceId in the query string does not widen an ordinary caller', async () => {
      const before = await snapshot();
      const res = await asA.post(`/api/sessions/${sessionB}/generate-claim?practiceId=${PRACTICE_B}`).send({});
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Session not found' });
      expect(await snapshot()).toEqual(before);
    });

    it("a session filed under the caller's practice whose patient belongs to another practice is refused the same way", async () => {
      const before = await snapshot();
      const res = await asA.post(`/api/sessions/${sessionMixed}/generate-claim`).send({});
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Session not found' });
      expect(await snapshot()).toEqual(before);
    });

    it('same practice: the claim is generated for the session, its patient and its practice; a second request answers 400', async () => {
      const own = await newSession(PRACTICE_A, PATIENT_A, userA);
      const res = await asA.post(`/api/sessions/${own}/generate-claim`).send({});
      expect(res.status).toBe(200);
      expect(await q('SELECT id, practice_id, patient_id, status FROM claims WHERE session_id = $1', [own])).toEqual([
        { id: res.body.claim.id, practice_id: PRACTICE_A, patient_id: PATIENT_A, status: 'draft' },
      ]);

      const again = await asA.post(`/api/sessions/${own}/generate-claim`).send({});
      expect(again.status).toBe(400);
      expect(again.body.message).toBe('Session already has a claim');
      expect((await q('SELECT id FROM claims WHERE session_id = $1', [own])).length).toBe(1);
    });

    it("a platform admin acts in their own practice: another practice's session is not found, with or without ?practiceId=", async () => {
      const theirs = await newSession(PRACTICE_A, PATIENT_A, userA);
      const before = await snapshot();
      const withoutParam = await asPlatform.post(`/api/sessions/${theirs}/generate-claim`).send({});
      const withParam = await asPlatform.post(`/api/sessions/${theirs}/generate-claim?practiceId=${PRACTICE_A}`).send({});
      const missing = await asPlatform.post(`/api/sessions/${MISSING}/generate-claim?practiceId=${PRACTICE_A}`).send({});
      for (const res of [withoutParam, withParam]) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(missing.body);
      }
      expect(await snapshot()).toEqual(before);
      expect(await q('SELECT id FROM claims WHERE session_id = $1', [theirs])).toEqual([]);

      // Their own practice's session is billed in their own practice, whatever practice the request names.
      const own = await newSession(PRACTICE_B, PATIENT_B, userPlatform);
      const res = await asPlatform.post(`/api/sessions/${own}/generate-claim?practiceId=${PRACTICE_A}`).send({});
      expect(res.status).toBe(200);
      expect(await q('SELECT practice_id, patient_id FROM claims WHERE session_id = $1', [own])).toEqual([
        { practice_id: PRACTICE_B, patient_id: PATIENT_B },
      ]);
    });
  });

  // ==================== scheduling records addressed by id ====================

  describe('scheduling records addressed by id', () => {
    const SCHEDULING_TABLES = [
      'appointment_types', 'therapist_availability', 'therapist_time_off', 'online_bookings',
      'appointments', 'telehealth_sessions', 'claims', 'claim_line_items',
    ];
    const LINES = [{ cptCodeId: CPT_CODE_ID, units: 1 }];
    let typeA: number, typeB: number;
    let apptWithSessionA: number, apptPlainA: number, apptB: number;
    let sessionOwnA: number; // practice A, PATIENT_A

    async function schedulingSnapshot() {
      const out: Record<string, any[]> = {};
      for (const t of SCHEDULING_TABLES) out[t] = await q(`SELECT * FROM ${t} ORDER BY id`);
      return out;
    }
    const one = async (sql: string, params: any[]) => (await q(sql, params))[0].id as number;
    const newType = (practiceId: number) =>
      one('INSERT INTO appointment_types (practice_id, name, duration) VALUES ($1,$2,45) RETURNING id', [practiceId, 'Synthetic type']);
    const newAvailability = (practiceId: number, therapist: string, day: number) =>
      one("INSERT INTO therapist_availability (practice_id, therapist_id, day_of_week, start_time, end_time) VALUES ($1,$2,$3,'09:00','17:00') RETURNING id", [practiceId, therapist, day]);
    const newTimeOff = (practiceId: number, therapist: string) =>
      one("INSERT INTO therapist_time_off (practice_id, therapist_id, start_date, end_date) VALUES ($1,$2,'2027-01-04','2027-01-05') RETURNING id", [practiceId, therapist]);
    const newBooking = (practiceId: number, typeId: number, therapist: string) =>
      one(
        "INSERT INTO online_bookings (practice_id, appointment_type_id, therapist_id, guest_first_name, guest_last_name, guest_email, requested_date, requested_time, notes) VALUES ($1,$2,$3,'Fake','Guest','guest@synthetic.test','2027-01-06','10:00','synthetic note') RETURNING id",
        [practiceId, typeId, therapist],
      );
    const newAppointment = (practiceId: number, patientId: number, therapist: string) =>
      one(
        "INSERT INTO appointments (practice_id, patient_id, therapist_id, title, start_time, end_time) VALUES ($1,$2,$3,'Synthetic','2027-01-07T15:00:00Z','2027-01-07T16:00:00Z') RETURNING id",
        [practiceId, patientId, therapist],
      );

    beforeAll(async () => {
      typeA = await newType(PRACTICE_A);
      typeB = await newType(PRACTICE_B);
      apptWithSessionA = await newAppointment(PRACTICE_A, PATIENT_A, userA);
      apptPlainA = await newAppointment(PRACTICE_A, PATIENT_A, userA);
      apptB = await newAppointment(PRACTICE_B, PATIENT_B, userB);
      await storage.createTelehealthSession({
        practiceId: PRACTICE_A, appointmentId: apptWithSessionA, patientId: PATIENT_A, therapistId: userA,
        roomName: 'synthetic-room-a', roomUrl: '/telehealth/room/synthetic-room-a',
        hostUrl: '/telehealth/room/synthetic-room-a?host=true', patientAccessCode: 'SYNTH-A',
        scheduledStart: new Date('2027-01-07T15:00:00Z'), scheduledEnd: new Date('2027-01-07T16:00:00Z'),
        status: 'scheduled', waitingRoomEnabled: true,
      });
      sessionOwnA = await newSession(PRACTICE_A, PATIENT_A, userA);
    });

    it("another practice's appointment type, availability, time off or booking is refused exactly as a nonexistent id, and nothing changes", async () => {
      const availA = await newAvailability(PRACTICE_A, userA, 1);
      const timeOffA = await newTimeOff(PRACTICE_A, userA);
      const bookingA = await newBooking(PRACTICE_A, typeA, userA);
      const before = await schedulingSnapshot();

      const attempts = (agent: request.SuperAgentTest, suffix: string) => [
        { label: 'type patch', theirs: () => agent.patch(`/api/booking/appointment-types/${typeA}${suffix}`).send({ name: 'taken', practiceId: PRACTICE_B }), missing: () => agent.patch(`/api/booking/appointment-types/${MISSING}`).send({ name: 'taken' }) },
        { label: 'type delete', theirs: () => agent.delete(`/api/booking/appointment-types/${typeA}${suffix}`), missing: () => agent.delete(`/api/booking/appointment-types/${MISSING}`) },
        { label: 'availability delete', theirs: () => agent.delete(`/api/booking/availability/${availA}${suffix}`), missing: () => agent.delete(`/api/booking/availability/${MISSING}`) },
        { label: 'time off delete', theirs: () => agent.delete(`/api/booking/time-off/${timeOffA}${suffix}`), missing: () => agent.delete(`/api/booking/time-off/${MISSING}`) },
        { label: 'booking confirm', theirs: () => agent.post(`/api/booking/bookings/${bookingA}/confirm${suffix}`).send({}), missing: () => agent.post(`/api/booking/bookings/${MISSING}/confirm`).send({}) },
        { label: 'booking cancel', theirs: () => agent.post(`/api/booking/bookings/${bookingA}/cancel${suffix}`).send({ reason: 'x' }), missing: () => agent.post(`/api/booking/bookings/${MISSING}/cancel`).send({ reason: 'x' }) },
      ];
      for (const [who, agent] of [['admin of B', asB], ['platform admin', asPlatform]] as const) {
        for (const suffix of ['', `?practiceId=${PRACTICE_A}`]) {
          for (const attempt of attempts(agent, suffix)) {
            const theirs = await attempt.theirs();
            const missing = await attempt.missing();
            expect(theirs.status, `${who} ${attempt.label} ${suffix}`).toBe(404);
            expect(theirs.body, `${who} ${attempt.label} ${suffix}`).toEqual(missing.body);
            expect(Object.keys(theirs.body)).toEqual(['message']);
          }
        }
      }
      expect(await schedulingSnapshot()).toEqual(before);
    });

    it('the owning practice keeps these routes, and what they write stays in that practice', async () => {
      const availA = await newAvailability(PRACTICE_A, userA, 2);
      const timeOffA = await newTimeOff(PRACTICE_A, userA);
      const toConfirm = await newBooking(PRACTICE_A, typeA, userA);
      const toCancel = await newBooking(PRACTICE_A, typeA, userA);

      expect((await asA.delete(`/api/booking/availability/${availA}`)).status).toBe(200);
      expect(await q('SELECT id FROM therapist_availability WHERE id = $1', [availA])).toEqual([]);
      expect((await asA.delete(`/api/booking/time-off/${timeOffA}`)).status).toBe(200);
      expect(await q('SELECT id FROM therapist_time_off WHERE id = $1', [timeOffA])).toEqual([]);

      const confirmed = await asA.post(`/api/booking/bookings/${toConfirm}/confirm`).send({});
      expect(confirmed.status).toBe(200);
      expect(await q('SELECT practice_id, status FROM online_bookings WHERE id = $1', [toConfirm])).toEqual([
        { practice_id: PRACTICE_A, status: 'confirmed' },
      ]);
      expect(await q('SELECT practice_id FROM appointments WHERE id = $1', [confirmed.body.appointment.id])).toEqual([
        { practice_id: PRACTICE_A },
      ]);

      const cancelled = await asA.post(`/api/booking/bookings/${toCancel}/cancel`).send({ reason: 'synthetic' });
      expect(cancelled.status).toBe(200);
      expect(await q('SELECT status, cancellation_reason FROM online_bookings WHERE id = $1', [toCancel])).toEqual([
        { status: 'cancelled', cancellation_reason: 'synthetic' },
      ]);

      // An admin changes and deletes a type of their own practice; the body
      // cannot move it to another practice.
      const patched = await asB.patch(`/api/booking/appointment-types/${typeB}`).send({ name: 'Renamed', practiceId: PRACTICE_A });
      expect(patched.status).toBe(200);
      expect(await q('SELECT practice_id, name FROM appointment_types WHERE id = $1', [typeB])).toEqual([
        { practice_id: PRACTICE_B, name: 'Renamed' },
      ]);
      const spare = await newType(PRACTICE_B);
      expect((await asB.delete(`/api/booking/appointment-types/${spare}`)).status).toBe(200);
      expect(await q('SELECT id FROM appointment_types WHERE id = $1', [spare])).toEqual([]);
    });

    it("a telehealth session is created or returned only for an appointment of the caller's own practice", async () => {
      const before = await schedulingSnapshot();
      const missing = await asB.post('/api/telehealth/sessions').send({ appointmentId: MISSING });
      expect(missing.status).toBe(404);
      for (const [who, agent] of [['admin of B', asB], ['platform admin', asPlatform]] as const) {
        for (const suffix of ['', `?practiceId=${PRACTICE_A}`]) {
          for (const appointmentId of [apptWithSessionA, apptPlainA]) {
            const res = await agent.post(`/api/telehealth/sessions${suffix}`).send({ appointmentId, practiceId: PRACTICE_A });
            expect(res.status, `${who} ${suffix} ${appointmentId}`).toBe(404);
            expect(res.body).toEqual(missing.body);
            expect(JSON.stringify(res.body)).not.toContain('SYNTH-A');
          }
        }
      }
      expect(await schedulingSnapshot()).toEqual(before);

      // The owning practice gets its existing session back, and a new one for
      // an appointment that has none; another practice does the same for its own.
      const existing = await asA.post('/api/telehealth/sessions').send({ appointmentId: apptWithSessionA });
      expect(existing.status).toBe(200);
      expect(existing.body.patientAccessCode).toBe('SYNTH-A');
      const created = await asA.post('/api/telehealth/sessions').send({ appointmentId: apptPlainA });
      expect(created.status).toBe(201);
      expect(await q('SELECT practice_id, patient_id FROM telehealth_sessions WHERE appointment_id = $1', [apptPlainA])).toEqual([
        { practice_id: PRACTICE_A, patient_id: PATIENT_A },
      ]);
      const own = await asB.post('/api/telehealth/sessions').send({ appointmentId: apptB });
      expect(own.status).toBe(201);
      expect(await q('SELECT practice_id FROM telehealth_sessions WHERE appointment_id = $1', [apptB])).toEqual([
        { practice_id: PRACTICE_B },
      ]);
    });

    it("a superbill is created only for a patient, and a session, of the caller's own practice", async () => {
      const before = await schedulingSnapshot();
      const missing = await asB.post('/api/superbills').send({ patientId: MISSING, lineItems: LINES });
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({ message: 'Patient not found' });
      for (const [who, agent] of [['admin of B', asB], ['platform admin', asPlatform]] as const) {
        for (const suffix of ['', `?practiceId=${PRACTICE_A}`]) {
          const theirs = await agent.post(`/api/superbills${suffix}`).send({ patientId: PATIENT_A, practiceId: PRACTICE_A, lineItems: LINES });
          expect(theirs.status, `${who} ${suffix}`).toBe(404);
          expect(theirs.body).toEqual(missing.body);

          // An own patient does not carry another practice's session onto a claim.
          const session = await agent.post(`/api/superbills${suffix}`).send({ patientId: PATIENT_B, sessionId: sessionOwnA, lineItems: LINES });
          expect(session.status, `${who} ${suffix} session`).toBe(404);
          expect(session.body).toEqual({ message: 'Session not found' });
        }
      }
      // Nor a session filed under the caller's practice for another practice's patient,
      // nor another patient's session inside the caller's own practice.
      for (const body of [
        { patientId: PATIENT_A, sessionId: sessionMixed, lineItems: LINES },
        { patientId: PATIENT_A2, sessionId: sessionOwnA, lineItems: LINES },
        { patientId: PATIENT_B, sessionId: sessionMixed, lineItems: LINES },
      ]) {
        const res = await asA.post('/api/superbills').send(body);
        expect(res.status, JSON.stringify(body)).toBe(404);
      }
      expect(await schedulingSnapshot()).toEqual(before);

      const ok = await asB.post(`/api/superbills?practiceId=${PRACTICE_A}`).send({ patientId: PATIENT_B, sessionId: sessionB, practiceId: PRACTICE_A, lineItems: LINES });
      expect(ok.status).toBe(200);
      expect(await q('SELECT practice_id, patient_id, session_id, total_amount FROM claims WHERE id = $1', [ok.body.claim.id])).toEqual([
        { practice_id: PRACTICE_B, patient_id: PATIENT_B, session_id: sessionB, total_amount: '100.00' },
      ]);
    });
  });
});
