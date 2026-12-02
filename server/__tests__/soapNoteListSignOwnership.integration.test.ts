/**
 * Practice ownership on listing and signing SOAP notes, against a real
 * PostgreSQL with a real signed-in session:
 *
 *   GET  /api/soap-notes            (routes/soap-notes.ts)
 *   POST /api/soap-notes/:id/sign   (routes/soap-notes.ts)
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
 *  - storage (including the new practice-scoped queries), PHI encryption and
 *    the database.
 *
 * What is not (by design):
 *  - the logger and outbound email are mocked;
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, rate limiting) and the other
 *    routers from registerRoutes() are not mounted. That no other router can
 *    answer these paths is checked by the source scan in
 *    soapNoteListSignOwnership.test.ts.
 *
 * Refusals are asserted by status, by a body equal to the one a nonexistent
 * id gets, and by every soap_notes row being unchanged. Lists are asserted
 * by note id only. Synthetic data only.
 *
 * Self-skips unless SOAP_LIST_SIGN_DATABASE_URL is set (an EMPTY local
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

const DB_URL = process.env.SOAP_LIST_SIGN_DATABASE_URL ?? '';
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
  const url = process.env.SOAP_LIST_SIGN_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'soap-list-sign-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('SOAP_LIST_SIGN_DATABASE_URL must point at an empty database');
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

run('SOAP note list and sign in registration order: practice ownership against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let asA: request.SuperAgentTest; // therapist of practice A, signature on file
  let asANoSignature: request.SuperAgentTest; // therapist of practice A, no signature on file
  let asB: request.SuperAgentTest; // admin of practice B, signature on file
  let asPlatform: request.SuperAgentTest; // platform admin, a member of practice B
  let asNoPractice: request.SuperAgentTest; // an account that belongs to no practice

  const PRACTICE_A = 93001;
  const PRACTICE_B = 93002;
  const PATIENT_A = 93001;
  const PATIENT_A_ERASED = 93003; // practice A, soft-deleted after the fixtures are written
  const PATIENT_B = 93002;
  const CPT_CODE_ID = 93001;
  const MISSING = 99999999; // an id that exists nowhere
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const SIGNATURE_A = 'data:image/png;base64,SYNTHETIC-SIGNATURE-A';
  const NOT_FOUND = { message: 'SOAP note not found' };

  let userA: string;
  let noteA1: number, noteA2: number, noteAErased: number; // practice A
  let noteB: number; // practice B
  let noteMixed: number; // session filed under practice A, but its patient is practice B's
  const ownA = () => [noteA1, noteA2, noteAErased].sort((x, y) => x - y);

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  async function newSession(practiceId: number, patientId: number, therapist: string): Promise<number> {
    return (await q(
      'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3,CURRENT_DATE,$4) RETURNING id',
      [practiceId, patientId, therapist, CPT_CODE_ID],
    ))[0].id;
  }
  async function newNote(sessionId: number): Promise<number> {
    return (await storage.createSoapNote({
      sessionId, subjective: 'synthetic S', objective: 'synthetic O', assessment: 'synthetic A', plan: 'synthetic P',
    })).id;
  }
  /** Every SOAP note row, for before/after comparison. */
  const snapshot = () => q('SELECT * FROM soap_notes ORDER BY id');
  const ids = (res: request.Response) => (res.body as Array<{ id: number }>).map((n) => n.id).sort((x, y) => x - y);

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
    const mkUser = async (email: string, practiceId: number | undefined, role: string, signature: string | null) => {
      const id: string = (await storage.createUserWithPassword({
        email, passwordHash, firstName: 'Syn', lastName: email.split('@')[0], practiceId, role,
      })).id;
      await q('UPDATE users SET digital_signature = $1, credentials = $2 WHERE id = $3', [signature, 'OTR/L', id]);
      return id;
    };
    userA = await mkUser('therapist-a@synthetic.test', PRACTICE_A, 'therapist', SIGNATURE_A);
    await mkUser('therapist-a-nosig@synthetic.test', PRACTICE_A, 'therapist', null);
    const userB = await mkUser('admin-b@synthetic.test', PRACTICE_B, 'admin', 'data:image/png;base64,SYNTHETIC-SIGNATURE-B');
    await mkUser('platform-admin@synthetic.test', PRACTICE_B, 'admin', 'data:image/png;base64,SYNTHETIC-SIGNATURE-P');
    await mkUser('no-practice@synthetic.test', undefined, 'therapist', 'data:image/png;base64,SYNTHETIC-SIGNATURE-N');

    noteA1 = await newNote(await newSession(PRACTICE_A, PATIENT_A, userA));
    noteA2 = await newNote(await newSession(PRACTICE_A, PATIENT_A, userA));
    noteAErased = await newNote(await newSession(PRACTICE_A, PATIENT_A_ERASED, userA));
    noteB = await newNote(await newSession(PRACTICE_B, PATIENT_B, userB));
    noteMixed = await newNote(await newSession(PRACTICE_A, PATIENT_B, userA));
    await storage.softDeletePatient(PATIENT_A_ERASED);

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
    asA = await login('therapist-a@synthetic.test');
    asANoSignature = await login('therapist-a-nosig@synthetic.test');
    asB = await login('admin-b@synthetic.test');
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
      for (const url of ['/api/soap-notes', '/api']) {
        const res = await request(app).get(url);
        expect(res.status, `GET ${url}`).toBe(401);
        expect(Array.isArray(res.body)).toBe(false);
      }
      expect((await request(app).post(`/api/soap-notes/${noteA1}/sign`).send({})).status).toBe(401);
      expect(await snapshot()).toEqual(before);
    });
  });

  // ==================== GET /api/soap-notes ====================

  describe('GET /api/soap-notes', () => {
    it("lists the caller's own practice's notes and none of another practice's, at both registered paths", async () => {
      for (const url of ['/api/soap-notes', '/api']) {
        const res = await asA.get(url);
        expect(res.status, `GET ${url}`).toBe(200);
        expect(ids(res), `GET ${url}`).toEqual(ownA());
        expect(ids(res)).not.toContain(noteB);
      }
      const b = await asB.get('/api/soap-notes');
      expect(b.status).toBe(200);
      expect(ids(b)).toEqual([noteB]);
    });

    it('leaves out a note whose session is filed under the practice but whose patient belongs to another practice', async () => {
      // Excluded from both practices' lists: neither owns the whole chain.
      expect(ids(await asA.get('/api/soap-notes'))).not.toContain(noteMixed);
      expect(ids(await asB.get('/api/soap-notes'))).not.toContain(noteMixed);
    });

    it('same practice: the notes come back as full, readable records, as before', async () => {
      const res = await asA.get('/api/soap-notes');
      const note = res.body.find((n: any) => n.id === noteA1);
      expect(note).toMatchObject({ id: noteA1, subjective: 'synthetic S', plan: 'synthetic P', cosignStatus: 'not_required' });
      expect(note).toHaveProperty('therapistSignedAt');
    });

    it("paginated: the page and the total are the caller's practice's, not every practice's", async () => {
      const first = await asA.get('/api/soap-notes?page=1&limit=2');
      expect(first.status).toBe(200);
      expect(first.body.pagination).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2, hasMore: true });
      const second = await asA.get('/api/soap-notes?page=2&limit=2');
      expect(second.body.pagination).toMatchObject({ page: 2, total: 3, hasMore: false });
      const paged = [...first.body.data, ...second.body.data].map((n: any) => n.id).sort((x: number, y: number) => x - y);
      expect(paged).toEqual(ownA());
    });

    it('a practiceId in the query string does not change whose notes are listed', async () => {
      const res = await asA.get(`/api/soap-notes?practiceId=${PRACTICE_B}`);
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual(ownA());
    });

    it('an account that belongs to no practice gets no notes', async () => {
      const res = await asNoPractice.get('/api/soap-notes');
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ message: 'Your account is not assigned to a practice.', code: 'NO_PRACTICE' });
    });

    it("no platform-admin exemption on this route: a platform admin lists their own practice's notes only", async () => {
      for (const url of ['/api/soap-notes', `/api/soap-notes?practiceId=${PRACTICE_A}`]) {
        const res = await asPlatform.get(url);
        expect(res.status).toBe(200);
        expect(ids(res), `GET ${url}`).toEqual([noteB]);
      }
    });

    it("unchanged: a soft-deleted patient's existing notes still appear in their practice's list", async () => {
      expect(ids(await asA.get('/api/soap-notes'))).toContain(noteAErased);
    });
  });

  // ==================== POST /api/soap-notes/:id/sign ====================

  describe('POST /api/soap-notes/:id/sign', () => {
    it("another practice's note is refused exactly as a nonexistent one, at both registered paths, and no note changes", async () => {
      const before = await snapshot();
      for (const base of ['/api/soap-notes', '/api']) {
        const foreign = await asA.post(`${base}/${noteB}/sign`).send({});
        const missing = await asA.post(`${base}/${MISSING}/sign`).send({});
        expect(foreign.status, `${base} foreign`).toBe(404);
        expect(missing.status, `${base} missing`).toBe(404);
        expect(foreign.body).toEqual(missing.body);
        expect(foreign.body).toEqual(NOT_FOUND);
      }
      expect(await snapshot()).toEqual(before);
    });

    it('a malformed id gets the same answer and no note changes', async () => {
      const before = await snapshot();
      for (const id of ['abc', '0', '-1', '1.5', `${noteB}abc`]) {
        const res = await asA.post(`/api/soap-notes/${id}/sign`).send({});
        expect(res.status, `id ${id}`).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect(await snapshot()).toEqual(before);
    });

    it("a note whose session is filed under the caller's practice but whose patient is another practice's is refused the same way", async () => {
      const before = await snapshot();
      for (const agent of [asA, asB]) {
        const res = await agent.post(`/api/soap-notes/${noteMixed}/sign`).send({});
        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect(await snapshot()).toEqual(before);
    });

    it('a caller with no signature on file gets the not-found answer for a foreign note, and the unchanged 400 for their own', async () => {
      const before = await snapshot();
      const foreign = await asANoSignature.post(`/api/soap-notes/${noteB}/sign`).send({});
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(NOT_FOUND);

      const own = await asANoSignature.post(`/api/soap-notes/${noteA2}/sign`).send({});
      expect(own.status).toBe(400);
      expect(own.body.message).toMatch(/No signature on file/);
      expect(await snapshot()).toEqual(before);
    });

    it('an account that belongs to no practice cannot sign any note', async () => {
      const before = await snapshot();
      for (const id of [noteA1, noteB]) {
        const res = await asNoPractice.post(`/api/soap-notes/${id}/sign`).send({});
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ message: 'Your account is not assigned to a practice.', code: 'NO_PRACTICE' });
      }
      expect(await snapshot()).toEqual(before);
    });

    it('no platform-admin exemption on this route: a platform admin cannot sign a note of another practice', async () => {
      const before = await snapshot();
      for (const url of [`/api/soap-notes/${noteA1}/sign`, `/api/soap-notes/${noteA1}/sign?practiceId=${PRACTICE_A}`]) {
        const res = await asPlatform.post(url).send({});
        expect(res.status, url).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect(await snapshot()).toEqual(before);
    });

    it('same practice: the note is signed as the signed-in user with the signature on their account; other notes are untouched', async () => {
      const others = async () => q('SELECT * FROM soap_notes WHERE id <> $1 ORDER BY id', [noteA1]);
      const before = await others();
      const res = await asA
        .post(`/api/soap-notes/${noteA1}/sign`)
        // Nothing about the signer is taken from the body.
        .send({ therapistId: 'someone-else', therapistSignature: 'data:forged', therapistSignedName: 'Forged Name' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ message: 'SOAP note signed successfully', signedBy: 'Syn therapist-a' });

      const [row] = await q(
        `SELECT therapist_id, therapist_signature, therapist_signed_name, therapist_credentials,
                therapist_signed_at IS NOT NULL AS signed, cosign_status, cosigned_by
           FROM soap_notes WHERE id = $1`,
        [noteA1],
      );
      // therapist_id is the id of the account that signed in through /api/auth/login.
      expect(row).toEqual({
        therapist_id: userA, therapist_signature: SIGNATURE_A, therapist_signed_name: 'Syn therapist-a',
        therapist_credentials: 'OTR/L', signed: true, cosign_status: 'not_required', cosigned_by: null,
      });
      expect(await others()).toEqual(before);
    });

    it("unchanged: a soft-deleted patient's existing note can still be signed within its practice", async () => {
      const res = await asA.post(`/api/soap-notes/${noteAErased}/sign`).send({});
      expect(res.status).toBe(200);
      expect(await q('SELECT therapist_id FROM soap_notes WHERE id = $1', [noteAErased])).toEqual([{ therapist_id: userA }]);
    });
  });
});
