/**
 * Practice ownership on co-signing a SOAP note, against a real PostgreSQL
 * with a real signed-in session:
 *
 *   POST /api/soap-notes/:id/cosign   (routes/soap-notes.ts)
 *
 * What is real here:
 *  - the routers, mounted in the order server/routes.ts registers them
 *    (soap-notes.ts at both of its prefixes, then treatment-plans.ts and
 *    clinical.ts -- the other files that declare a /soap-notes path under
 *    /api -- then sessions.ts);
 *  - authentication: express-session + passport with the same pass-through
 *    serializers as setupAuth(), the REAL /api/auth/login route (password
 *    login, argon2 hashes) and the REAL isAuthenticated middleware, so
 *    req.user has the shape a production session has and the practice is
 *    re-read from the database on every request;
 *  - storage (the ownership lookup, the note read, the user reads and the
 *    co-sign update), PHI encryption and the database.
 *
 * What is not (by design):
 *  - the logger and outbound email are mocked;
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, rate limiting) and the other
 *    routers from registerRoutes() are not mounted. That no other router can
 *    answer this path is checked by the source scan in
 *    soapNoteCosignOwnership.test.ts.
 *
 * The supervisor links that cross practices are written straight into the
 * fixture rows: PATCH /api/users/:id/supervision refuses to create one, so
 * they stand for rows that predate that check or for an account that moved
 * practice afterwards.
 *
 * Refusals are asserted by status, by a body equal to the one a nonexistent
 * id gets, and by every soap_notes row being unchanged. Synthetic data only.
 *
 * Self-skips unless SOAP_COSIGN_DATABASE_URL is set (an EMPTY local scratch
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

const DB_URL = process.env.SOAP_COSIGN_DATABASE_URL ?? '';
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
  const url = process.env.SOAP_COSIGN_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'soap-cosign-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('SOAP_COSIGN_DATABASE_URL must point at an empty database');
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

run('SOAP note co-sign in registration order: practice ownership against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let asSupervisorA: request.SuperAgentTest; // practice A; supervises therapist A
  let asOtherA: request.SuperAgentTest; // practice A; supervises nobody
  let asSupervisorB: request.SuperAgentTest; // practice B; supervises therapist B and (cross-practice) one practice-A therapist
  let asPlatform: request.SuperAgentTest; // platform admin, member of practice B; (cross-practice) supervises one practice-A therapist
  let asNoPractice: request.SuperAgentTest; // belongs to no practice; (cross-practice) supervises one practice-A therapist

  const PRACTICE_A = 94001;
  const PRACTICE_B = 94002;
  const PATIENT_A = 94001;
  const PATIENT_A_ERASED = 94003; // practice A, soft-deleted after the fixtures are written
  const PATIENT_B = 94002;
  const CPT_CODE_ID = 94001;
  const MISSING = 99999999; // an id that exists nowhere
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const NOT_FOUND = { message: 'SOAP note not found' };
  const APPROVE = { action: 'approve' };

  let supervisorA: string;
  // practice A, pending, written by the therapist supervisor A supervises
  let noteApprove: number, noteReject: number, noteNotSupervisor: number, noteErased: number;
  let noteNotPending: number; // practice A, not awaiting co-signature
  let noteNoTherapist: number; // practice A, pending, no therapist recorded
  // practice A, pending, written by practice-A therapists whose supervisor is OUTSIDE practice A
  let noteSupervisedFromB: number, noteSupervisedByPlatform: number, noteSupervisedByNoPractice: number;
  let noteB: number, noteBNotPending: number; // practice B
  let noteMixed: number; // session filed under practice A, but its patient is practice B's

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  async function newSession(practiceId: number, patientId: number, therapist: string): Promise<number> {
    return (await q(
      'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3,CURRENT_DATE,$4) RETURNING id',
      [practiceId, patientId, therapist, CPT_CODE_ID],
    ))[0].id;
  }
  /** A note; with a therapist who requires co-signature it is created "pending". */
  async function newNote(practiceId: number, patientId: number, sessionTherapist: string, noteTherapist?: string): Promise<number> {
    return (await storage.createSoapNote({
      sessionId: await newSession(practiceId, patientId, sessionTherapist),
      subjective: 'synthetic S', objective: 'synthetic O', assessment: 'synthetic A', plan: 'synthetic P',
      ...(noteTherapist ? { therapistId: noteTherapist } : {}),
    })).id;
  }
  /** Every SOAP note row, for before/after comparison. */
  const snapshot = () => q('SELECT * FROM soap_notes ORDER BY id');
  const cosignState = async (id: number) =>
    (await q('SELECT cosign_status, cosigned_by, cosigned_at IS NOT NULL AS cosigned, cosign_rejection_reason FROM soap_notes WHERE id = $1', [id]))[0];

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');

    await q('INSERT INTO practices (id, name) VALUES ($1,$2), ($3,$4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);
    await q(
      'INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8), ($9,$10,$11,$12)',
      [PATIENT_A, PRACTICE_A, 'Fake', 'PatientA', PATIENT_A_ERASED, PRACTICE_A, 'Fake', 'PatientAErased', PATIENT_B, PRACTICE_B, 'Fake', 'PatientB'],
    );
    await q('INSERT INTO cpt_codes (id, code, description) VALUES ($1,$2,$3)', [CPT_CODE_ID, '97530-SYN', 'Synthetic CPT']);

    const passwordHash = await hashPassword(PASSWORD);
    const mkUser = async (email: string, practiceId: number | undefined, role: string) =>
      (await storage.createUserWithPassword({
        email, passwordHash, firstName: 'Syn', lastName: email.split('@')[0], practiceId, role,
      })).id as string;
    /** A therapist who requires co-signature by `supervisor` (written directly, see the file header). */
    const mkSupervised = async (email: string, practiceId: number, supervisor: string) => {
      const id = await mkUser(email, practiceId, 'therapist');
      await q('UPDATE users SET supervisor_id = $1, requires_cosign = true WHERE id = $2', [supervisor, id]);
      return id;
    };

    supervisorA = await mkUser('supervisor-a@synthetic.test', PRACTICE_A, 'therapist');
    await mkUser('other-a@synthetic.test', PRACTICE_A, 'therapist');
    const supervisorB = await mkUser('supervisor-b@synthetic.test', PRACTICE_B, 'admin');
    const platform = await mkUser('platform-admin@synthetic.test', PRACTICE_B, 'admin');
    const noPractice = await mkUser('no-practice@synthetic.test', undefined, 'therapist');

    const therapistA = await mkSupervised('therapist-a@synthetic.test', PRACTICE_A, supervisorA);
    const therapistB = await mkSupervised('therapist-b@synthetic.test', PRACTICE_B, supervisorB);
    const therapistASupervisedFromB = await mkSupervised('therapist-a-sup-b@synthetic.test', PRACTICE_A, supervisorB);
    const therapistASupervisedByPlatform = await mkSupervised('therapist-a-sup-platform@synthetic.test', PRACTICE_A, platform);
    const therapistASupervisedByNoPractice = await mkSupervised('therapist-a-sup-nopractice@synthetic.test', PRACTICE_A, noPractice);

    noteApprove = await newNote(PRACTICE_A, PATIENT_A, therapistA, therapistA);
    noteReject = await newNote(PRACTICE_A, PATIENT_A, therapistA, therapistA);
    noteNotSupervisor = await newNote(PRACTICE_A, PATIENT_A, therapistA, therapistA);
    noteErased = await newNote(PRACTICE_A, PATIENT_A_ERASED, therapistA, therapistA);
    noteNotPending = await newNote(PRACTICE_A, PATIENT_A, therapistA);
    noteNoTherapist = await newNote(PRACTICE_A, PATIENT_A, therapistA);
    await q("UPDATE soap_notes SET cosign_status = 'pending' WHERE id = $1", [noteNoTherapist]);
    noteSupervisedFromB = await newNote(PRACTICE_A, PATIENT_A, therapistASupervisedFromB, therapistASupervisedFromB);
    noteSupervisedByPlatform = await newNote(PRACTICE_A, PATIENT_A, therapistASupervisedByPlatform, therapistASupervisedByPlatform);
    noteSupervisedByNoPractice = await newNote(PRACTICE_A, PATIENT_A, therapistASupervisedByNoPractice, therapistASupervisedByNoPractice);
    noteB = await newNote(PRACTICE_B, PATIENT_B, therapistB, therapistB);
    noteBNotPending = await newNote(PRACTICE_B, PATIENT_B, therapistB);
    noteMixed = await newNote(PRACTICE_A, PATIENT_B, therapistA, therapistA);
    await storage.softDeletePatient(PATIENT_A_ERASED);

    // The fixtures are what the tests below assume.
    const pending = (await q("SELECT id FROM soap_notes WHERE cosign_status = 'pending' ORDER BY id")).map((r) => r.id);
    expect(pending).toEqual(
      [noteApprove, noteReject, noteNotSupervisor, noteErased, noteNoTherapist, noteSupervisedFromB,
        noteSupervisedByPlatform, noteSupervisedByNoPractice, noteB, noteMixed].sort((x, y) => x - y),
    );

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

    const login = async (email: string) => {
      const agent = request.agent(app);
      const res = await agent.post('/api/auth/login').send({ email, password: PASSWORD });
      expect(res.status, `login ${email}`).toBe(200);
      return agent;
    };
    asSupervisorA = await login('supervisor-a@synthetic.test');
    asOtherA = await login('other-a@synthetic.test');
    asSupervisorB = await login('supervisor-b@synthetic.test');
    asPlatform = await login('platform-admin@synthetic.test');
    asNoPractice = await login('no-practice@synthetic.test');
  }, 180_000);

  afterAll(async () => {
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

    it('an unauthenticated request is refused before any note is looked up', async () => {
      const before = await snapshot();
      for (const url of [`/api/soap-notes/${noteApprove}/cosign`, `/api/${noteApprove}/cosign`]) {
        expect((await request(app).post(url).send(APPROVE)).status, url).toBe(401);
      }
      expect(await snapshot()).toEqual(before);
    });
  });

  // ==================== a note outside the caller's practice ====================

  describe("a note outside the caller's practice", () => {
    it("the therapist's supervisor in ANOTHER practice cannot co-sign: refused as a nonexistent note is, at both registered paths, nothing changed", async () => {
      const before = await snapshot();
      for (const base of ['/api/soap-notes', '/api']) {
        for (const body of [APPROVE, { action: 'reject', rejectionReason: 'synthetic' }]) {
          const foreign = await asSupervisorB.post(`${base}/${noteSupervisedFromB}/cosign`).send(body);
          const missing = await asSupervisorB.post(`${base}/${MISSING}/cosign`).send(body);
          expect(foreign.status, `${base} ${body.action}`).toBe(404);
          expect(missing.status).toBe(404);
          expect(foreign.body).toEqual(missing.body);
          expect(foreign.body).toEqual(NOT_FOUND);
        }
      }
      expect(await snapshot()).toEqual(before);
    });

    it("the answer does not show whether another practice's note exists, is pending, or is the caller's to co-sign", async () => {
      const before = await snapshot();
      // To supervisor A: noteB is pending under another supervisor, noteBNotPending is not pending.
      for (const id of [noteB, noteBNotPending, MISSING]) {
        const res = await asSupervisorA.post(`/api/soap-notes/${id}/cosign`).send(APPROVE);
        expect(res.status, `note ${id}`).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect(await snapshot()).toEqual(before);
    });

    it('a malformed id gets the same answer and no note changes', async () => {
      const before = await snapshot();
      for (const id of ['abc', '0', '-1', '1.5', `${noteApprove}abc`]) {
        const res = await asSupervisorA.post(`/api/soap-notes/${id}/cosign`).send(APPROVE);
        expect(res.status, `id ${id}`).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect(await snapshot()).toEqual(before);
    });

    it("a note whose session is filed under the caller's practice but whose patient is another practice's is refused, even to the therapist's own supervisor", async () => {
      const before = await snapshot();
      const res = await asSupervisorA.post(`/api/soap-notes/${noteMixed}/cosign`).send(APPROVE);
      expect(res.status).toBe(404);
      expect(res.body).toEqual(NOT_FOUND);
      expect(await snapshot()).toEqual(before);
    });

    it("an account that belongs to no practice cannot co-sign, even a note of a therapist it supervises", async () => {
      const before = await snapshot();
      const res = await asNoPractice.post(`/api/soap-notes/${noteSupervisedByNoPractice}/cosign`).send(APPROVE);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ message: 'Your account is not assigned to a practice.', code: 'NO_PRACTICE' });
      expect(await snapshot()).toEqual(before);
    });

    it('no platform-admin exemption on this route: a platform admin cannot co-sign a note of another practice, even as the supervisor', async () => {
      const before = await snapshot();
      for (const url of [
        `/api/soap-notes/${noteSupervisedByPlatform}/cosign`,
        `/api/soap-notes/${noteSupervisedByPlatform}/cosign?practiceId=${PRACTICE_A}`,
      ]) {
        const res = await asPlatform.post(url).send(APPROVE);
        expect(res.status, url).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect(await snapshot()).toEqual(before);
    });
  });

  // ==================== within the caller's practice ====================

  describe("within the caller's practice (unchanged rules)", () => {
    it('the supervisor approves a pending note of their supervisee; the co-signer is the signed-in account and other notes are untouched', async () => {
      const others = () => q('SELECT * FROM soap_notes WHERE id <> $1 ORDER BY id', [noteApprove]);
      const before = await others();
      const res = await asSupervisorA
        .post(`/api/soap-notes/${noteApprove}/cosign`)
        // Nothing about the co-signer is taken from the body.
        .send({ action: 'approve', cosignedBy: 'someone-else', supervisorId: 'someone-else' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ message: 'SOAP note approved', cosignStatus: 'approved', cosignedBy: 'Syn supervisor-a' });
      // cosigned_by is the id of the account that signed in through /api/auth/login.
      expect(await cosignState(noteApprove)).toEqual({
        cosign_status: 'approved', cosigned_by: supervisorA, cosigned: true, cosign_rejection_reason: null,
      });
      expect(await others()).toEqual(before);
    });

    it('the supervisor rejects a pending note with a reason, at the second registered path too', async () => {
      const res = await asSupervisorA.post(`/api/${noteReject}/cosign`).send({ action: 'reject', rejectionReason: 'synthetic reason' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ message: 'SOAP note rejected', cosignStatus: 'rejected', rejectionReason: 'synthetic reason' });
      expect(await cosignState(noteReject)).toEqual({
        cosign_status: 'rejected', cosigned_by: supervisorA, cosigned: true, cosign_rejection_reason: 'synthetic reason',
      });
    });

    it("someone in the practice who is not the therapist's supervisor still answers 403 and changes nothing", async () => {
      const before = await snapshot();
      const res = await asOtherA.post(`/api/soap-notes/${noteNotSupervisor}/cosign`).send(APPROVE);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ message: 'You are not authorized to co-sign this note' });
      expect(await snapshot()).toEqual(before);
    });

    it('a missing or invalid action, a note that is not pending, and a note with no therapist still answer 400 and change nothing', async () => {
      const before = await snapshot();
      for (const body of [{}, { action: 'nonsense' }]) {
        const res = await asSupervisorA.post(`/api/soap-notes/${noteNotSupervisor}/cosign`).send(body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.message).toMatch(/Invalid action/);
      }
      const notPending = await asSupervisorA.post(`/api/soap-notes/${noteNotPending}/cosign`).send(APPROVE);
      expect(notPending.status).toBe(400);
      expect(notPending.body).toEqual({ message: 'SOAP note is not pending co-signature' });

      const noTherapist = await asSupervisorA.post(`/api/soap-notes/${noteNoTherapist}/cosign`).send(APPROVE);
      expect(noTherapist.status).toBe(400);
      expect(noTherapist.body).toEqual({ message: 'SOAP note has no associated therapist' });
      expect(await snapshot()).toEqual(before);
    });

    it("unchanged: a soft-deleted patient's pending note can still be co-signed by the supervisor within its practice", async () => {
      const res = await asSupervisorA.post(`/api/soap-notes/${noteErased}/cosign`).send(APPROVE);
      expect(res.status).toBe(200);
      expect(await cosignState(noteErased)).toMatchObject({ cosign_status: 'approved', cosigned_by: supervisorA });
    });
  });
});
