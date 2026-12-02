/**
 * Practice scope on the list of SOAP notes awaiting the caller's
 * co-signature, against a real PostgreSQL with a real signed-in session:
 *
 *   GET /api/soap-notes/pending-cosign   (routes/soap-notes.ts)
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
 *  - storage: the pending co-sign query itself (supervisor link, pending
 *    status and practice scope, all in SQL), PHI encryption and the database.
 *
 * What is not (by design):
 *  - the logger and outbound email are mocked;
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, rate limiting) and the other
 *    routers from registerRoutes() are not mounted. That no other router can
 *    answer this path is checked by the source scan in
 *    soapPendingCosignScope.test.ts.
 *
 * The supervisor links that cross practices are written straight into the
 * fixture rows: PATCH /api/users/:id/supervision refuses to create one, so
 * they stand for rows that predate that check or for an account that moved
 * practice afterwards.
 *
 * Lists are asserted by note id; the one test about the response shape reads
 * a note of the caller's own practice. Synthetic data only.
 *
 * Self-skips unless SOAP_PENDING_COSIGN_DATABASE_URL is set (an EMPTY local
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

const DB_URL = process.env.SOAP_PENDING_COSIGN_DATABASE_URL ?? '';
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
  const url = process.env.SOAP_PENDING_COSIGN_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'soap-pending-cosign-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('SOAP_PENDING_COSIGN_DATABASE_URL must point at an empty database');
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

run('pending co-sign list in registration order: practice scope against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let asSupervisorA: request.SuperAgentTest; // practice A; supervises therapist A
  let asSupervisorA2: request.SuperAgentTest; // practice A; supervises a different practice-A therapist
  let asSupervisorB: request.SuperAgentTest; // practice B; supervises therapist B and (cross-practice) one practice-A therapist
  let asPlatform: request.SuperAgentTest; // platform admin, member of practice B; supervises one practice-B and (cross-practice) one practice-A therapist
  let asNoPractice: request.SuperAgentTest; // belongs to no practice; (cross-practice) supervises one practice-A therapist

  const PRACTICE_A = 95001;
  const PRACTICE_B = 95002;
  const PATIENT_A = 95001;
  const PATIENT_A_ERASED = 95003; // practice A, soft-deleted after the fixtures are written
  const PATIENT_B = 95002;
  const CPT_CODE_ID = 95001;
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const URLS = ['/api/soap-notes/pending-cosign', '/api/pending-cosign'];

  let therapistA: string;
  // practice A, written by the therapist supervisor A supervises
  let notePendingA1: number, notePendingA2: number, notePendingAErased: number; // pending
  let noteApprovedA: number; // no longer pending
  let noteOtherSupervisor: number; // practice A, pending, therapist supervised by supervisor A2
  let noteMixed: number; // pending, therapist A; session filed under practice A, but its patient is practice B's
  // practice A, pending, written by practice-A therapists whose supervisor is OUTSIDE practice A
  let noteSupervisedFromB: number, noteSupervisedByPlatform: number, noteSupervisedByNoPractice: number;
  let notePendingB: number; // practice B, pending, therapist supervised by supervisor B
  let notePendingBPlatform: number; // practice B, pending, therapist supervised by the platform admin

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  async function newSession(practiceId: number, patientId: number, therapist: string): Promise<number> {
    return (await q(
      'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3,CURRENT_DATE,$4) RETURNING id',
      [practiceId, patientId, therapist, CPT_CODE_ID],
    ))[0].id;
  }
  /** A note by a therapist who requires co-signature: created "pending". */
  async function newPendingNote(practiceId: number, patientId: number, therapist: string): Promise<number> {
    return (await storage.createSoapNote({
      sessionId: await newSession(practiceId, patientId, therapist),
      subjective: 'synthetic S', objective: 'synthetic O', assessment: 'synthetic A', plan: 'synthetic P',
      therapistId: therapist,
    })).id;
  }
  const ids = (res: request.Response) => (res.body as Array<{ id: number }>).map((n) => n.id).sort((x, y) => x - y);
  const sorted = (...list: number[]) => [...list].sort((x, y) => x - y);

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

    const supervisorA = await mkUser('supervisor-a@synthetic.test', PRACTICE_A, 'therapist');
    const supervisorA2 = await mkUser('supervisor-a2@synthetic.test', PRACTICE_A, 'therapist');
    const supervisorB = await mkUser('supervisor-b@synthetic.test', PRACTICE_B, 'admin');
    const platform = await mkUser('platform-admin@synthetic.test', PRACTICE_B, 'admin');
    const noPractice = await mkUser('no-practice@synthetic.test', undefined, 'therapist');

    therapistA = await mkSupervised('therapist-a@synthetic.test', PRACTICE_A, supervisorA);
    const therapistA2 = await mkSupervised('therapist-a2@synthetic.test', PRACTICE_A, supervisorA2);
    const therapistB = await mkSupervised('therapist-b@synthetic.test', PRACTICE_B, supervisorB);
    const therapistBPlatform = await mkSupervised('therapist-b-sup-platform@synthetic.test', PRACTICE_B, platform);
    const therapistASupervisedFromB = await mkSupervised('therapist-a-sup-b@synthetic.test', PRACTICE_A, supervisorB);
    const therapistASupervisedByPlatform = await mkSupervised('therapist-a-sup-platform@synthetic.test', PRACTICE_A, platform);
    const therapistASupervisedByNoPractice = await mkSupervised('therapist-a-sup-nopractice@synthetic.test', PRACTICE_A, noPractice);

    notePendingA1 = await newPendingNote(PRACTICE_A, PATIENT_A, therapistA);
    notePendingA2 = await newPendingNote(PRACTICE_A, PATIENT_A, therapistA);
    notePendingAErased = await newPendingNote(PRACTICE_A, PATIENT_A_ERASED, therapistA);
    noteApprovedA = await newPendingNote(PRACTICE_A, PATIENT_A, therapistA);
    await q("UPDATE soap_notes SET cosign_status = 'approved', cosigned_by = $1, cosigned_at = now() WHERE id = $2", [supervisorA, noteApprovedA]);
    noteOtherSupervisor = await newPendingNote(PRACTICE_A, PATIENT_A, therapistA2);
    noteMixed = await newPendingNote(PRACTICE_A, PATIENT_B, therapistA);
    noteSupervisedFromB = await newPendingNote(PRACTICE_A, PATIENT_A, therapistASupervisedFromB);
    noteSupervisedByPlatform = await newPendingNote(PRACTICE_A, PATIENT_A, therapistASupervisedByPlatform);
    noteSupervisedByNoPractice = await newPendingNote(PRACTICE_A, PATIENT_A, therapistASupervisedByNoPractice);
    notePendingB = await newPendingNote(PRACTICE_B, PATIENT_B, therapistB);
    notePendingBPlatform = await newPendingNote(PRACTICE_B, PATIENT_B, therapistBPlatform);
    await storage.softDeletePatient(PATIENT_A_ERASED);

    // The fixtures are what the tests below assume: everything pending except the approved note.
    const pending = (await q("SELECT id FROM soap_notes WHERE cosign_status = 'pending' ORDER BY id")).map((r) => r.id);
    expect(pending).toEqual(sorted(
      notePendingA1, notePendingA2, notePendingAErased, noteOtherSupervisor, noteMixed, noteSupervisedFromB,
      noteSupervisedByPlatform, noteSupervisedByNoPractice, notePendingB, notePendingBPlatform,
    ));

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
    asSupervisorA2 = await login('supervisor-a2@synthetic.test');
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

    it('an unauthenticated request gets no list', async () => {
      for (const url of URLS) {
        const res = await request(app).get(url);
        expect(res.status, `GET ${url}`).toBe(401);
        expect(Array.isArray(res.body)).toBe(false);
      }
    });
  });

  // ==================== the practice scope ====================

  describe('only notes of the caller\'s own practice are listed', () => {
    it("the supervisor's list is exactly their supervisee's pending notes in their own practice, at both registered paths", async () => {
      for (const url of URLS) {
        const res = await asSupervisorA.get(url);
        expect(res.status, `GET ${url}`).toBe(200);
        expect(ids(res), `GET ${url}`).toEqual(sorted(notePendingA1, notePendingA2, notePendingAErased));
      }
    });

    it("a supervisor link that crosses practices lists nothing from the other practice", async () => {
      // Supervisor B (practice B) is named by a practice-A therapist whose pending note sits in practice A.
      for (const url of URLS) {
        const res = await asSupervisorB.get(url);
        expect(res.status, `GET ${url}`).toBe(200);
        expect(ids(res), `GET ${url}`).not.toContain(noteSupervisedFromB);
        expect(ids(res), `GET ${url}`).toEqual([notePendingB]);
      }
    });

    it('a note whose session is filed under the practice but whose patient belongs to another practice is left out of both practices\' lists', async () => {
      expect(ids(await asSupervisorA.get(URLS[0]))).not.toContain(noteMixed);
      expect(ids(await asSupervisorB.get(URLS[0]))).not.toContain(noteMixed);
    });

    it('nothing in the query string changes whose list or which practice is read', async () => {
      const res = await asSupervisorA.get(`${URLS[0]}?practiceId=${PRACTICE_B}&supervisorId=someone-else`);
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual(sorted(notePendingA1, notePendingA2, notePendingAErased));
    });

    it('an account that belongs to no practice gets the same refusal as the note list, not a list', async () => {
      for (const url of URLS) {
        const res = await asNoPractice.get(url);
        expect(res.status, `GET ${url}`).toBe(403);
        expect(res.body).toEqual({ message: 'Your account is not assigned to a practice.', code: 'NO_PRACTICE' });
      }
    });

    it("no platform-admin exemption on this route: a platform admin's list is their own practice's only", async () => {
      for (const url of [URLS[0], `${URLS[0]}?practiceId=${PRACTICE_A}`]) {
        const res = await asPlatform.get(url);
        expect(res.status, `GET ${url}`).toBe(200);
        expect(ids(res), `GET ${url}`).not.toContain(noteSupervisedByPlatform);
        expect(ids(res), `GET ${url}`).toEqual([notePendingBPlatform]);
      }
    });
  });

  // ==================== what the list already did ====================

  describe('unchanged within the caller\'s practice', () => {
    it('a note that is no longer pending is not listed', async () => {
      expect(ids(await asSupervisorA.get(URLS[0]))).not.toContain(noteApprovedA);
    });

    it("another supervisor's supervisee's pending note is not listed, and is listed for that supervisor", async () => {
      expect(ids(await asSupervisorA.get(URLS[0]))).not.toContain(noteOtherSupervisor);
      const other = await asSupervisorA2.get(URLS[0]);
      expect(other.status).toBe(200);
      expect(ids(other)).toEqual([noteOtherSupervisor]);
    });

    it('the notes come back as full, readable records, newest first (response shape unchanged)', async () => {
      const res = await asSupervisorA.get(URLS[0]);
      const note = res.body.find((n: any) => n.id === notePendingA1);
      expect(note).toMatchObject({
        id: notePendingA1, subjective: 'synthetic S', objective: 'synthetic O', assessment: 'synthetic A', plan: 'synthetic P',
        cosignStatus: 'pending', therapistId: therapistA, cosignedBy: null,
      });
      expect(note).toHaveProperty('sessionId');
      expect(note).toHaveProperty('therapistSignedAt');
      const created = res.body.map((n: any) => new Date(n.createdAt).getTime());
      expect(created).toEqual([...created].sort((x: number, y: number) => y - x));
    });

    it("a soft-deleted patient's pending note is still listed for the supervisor within its practice", async () => {
      expect(ids(await asSupervisorA.get(URLS[0]))).toContain(notePendingAErased);
    });
  });
});
