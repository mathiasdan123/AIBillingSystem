/**
 * Saving a SOAP note once, against a real PostgreSQL.
 *
 * POST /api/soap-notes/save stores a treatment session, its note and a draft
 * claim as one operation identified by a browser-minted operation key, and
 * POST /api/soap-notes/:id/goal-progress binds a note's goal links to that
 * operation. This file checks what the database holds afterwards:
 *
 *   - the same key sent again (after a lost response, or at the same moment)
 *     stores nothing more and returns the same records;
 *   - a request that fails part way stores nothing, and the same key then
 *     saves once;
 *   - a failed draft claim leaves the session and note saved;
 *   - changed content, a removed note and a deleted draft claim each get
 *     their own answer, and none of them writes anything;
 *   - a key is answered only for the user, patient and practice it was used
 *     by; anyone else is refused without being given a saved id;
 *   - goal links are written together or not at all, once per operation.
 *
 * What is real here:
 *  - the routes, with the routers mounted in the order server/routes.ts
 *    registers them, the REAL /api/auth/login route (password login, argon2
 *    hashes) and the REAL isAuthenticated middleware;
 *  - services/soapSaveService.ts, storage, PHI encryption and the database,
 *    including the unique index and row locks the behaviour depends on.
 *
 * What is not (by design):
 *  - the accuracy review is a fixed synthetic one (no model is called);
 *  - failures "part way" are produced by test-only triggers created in the
 *    scratch database, switched on per test;
 *  - the logger and outbound email are mocked; the session store is
 *    in-memory with a non-secure cookie (supertest speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, rate limiting) and the other
 *    routers from registerRoutes() are not mounted, and no browser is
 *    involved (the page's own retry behaviour is not exercised here).
 *
 * Refusals are asserted as a status plus unchanged row counts. No test reads
 * another practice's record through the API. Synthetic data only.
 *
 * Self-skips unless SOAP_SAVE_DATABASE_URL is set (an EMPTY local scratch
 * Postgres). The full schema is generated into it and dropped after.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import session from 'express-session';
import passport from 'passport';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Client, Pool } from 'pg';

const DB_URL = process.env.SOAP_SAVE_DATABASE_URL ?? '';
const run = DB_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');

if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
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
  const url = process.env.SOAP_SAVE_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url, max: 30 });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'soap-save-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('SOAP_SAVE_DATABASE_URL must point at an empty database');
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

run('SOAP save operations against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let reviewMock: ReturnType<typeof vi.fn>;

  const PRACTICE_A = 97001;
  const PRACTICE_B = 97002;
  const PATIENT_A = 97001;      // practice A
  const PATIENT_A2 = 97003;     // practice A, a second patient
  const PATIENT_B = 97002;      // practice B
  const CPT_CODE_ID = 97001;
  const ICD_CODE_ID = 97001;
  // Rows that exist but are not in the active catalog.
  const CPT_INACTIVE = 97011;   // is_active = false
  const CPT_NO_FLAG = 97012;    // is_active IS NULL
  const ICD_INACTIVE = 97011;
  const ICD_NO_FLAG = 97012;
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const SAVE = '/api/soap-notes/save';

  const users: Record<string, string> = {};
  const agents: Record<string, request.SuperAgentTest> = {};
  // Three web sign-ins (the real login route is rate-limited per address).
  const WEB_USERS: Array<[string, number]> = [['memberOne', PRACTICE_A], ['memberTwo', PRACTICE_A], ['memberB', PRACTICE_B]];

  let goalA1: number;   // patient A's goals
  let goalA2: number;
  let goalA2nd: number; // a goal of patient A2 (same practice, another patient)
  let goalB: number;    // practice B's goal

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  const count = async (table: string, where = 'true', params: any[] = []) =>
    (await q(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, params))[0].n as number;
  /** Row counts of everything a save or a link request can write. */
  const counts = async () => ({
    sessions: await count('treatment_sessions'),
    notes: await count('soap_notes'),
    claims: await count('claims'),
    lines: await count('claim_line_items'),
    operations: await count('soap_save_operations'),
    links: await count('soap_note_goal_progress'),
  });
  const operation = async (key: string, practiceId = PRACTICE_A) =>
    (await q('SELECT * FROM soap_save_operations WHERE practice_id = $1 AND operation_key = $2', [practiceId, key]))[0];
  const goalProgress = async (goalId: number) =>
    (await q('SELECT progress_percentage FROM treatment_goals WHERE id = $1', [goalId]))[0].progress_percentage;

  /** A save request body; `over` replaces top-level members, `note` / `session` merge into theirs. */
  const body = (key: string, over: { patientId?: number; note?: Record<string, unknown>; session?: Record<string, unknown>; extra?: Record<string, unknown> } = {}) => ({
    operationKey: key,
    patientId: over.patientId ?? PATIENT_A,
    session: {
      sessionDate: '2026-01-15', duration: 45, cptCodeId: CPT_CODE_ID, icd10CodeId: ICD_CODE_ID, units: 1,
      notes: 'synthetic session text', status: 'completed', dataSource: 'ai_generated',
      ...(over.session ?? {}),
    },
    note: {
      subjective: 'synthetic S', objective: 'synthetic O', assessment: 'synthetic A', plan: 'synthetic P',
      location: 'Synthetic Gym', sessionType: 'individual', dataSource: 'ai_generated',
      aiSuggestedCptCodes: [{ code: '97530-SYN', units: 1 }], interventions: ['synthetic swing'],
      ...(over.note ?? {}),
    },
    ...(over.extra ?? {}),
  });
  const save = (who: string, payload: unknown) => agents[who].post(SAVE).send(payload as object);
  /** Save a fresh note for memberOne and return its response body. */
  async function saved(key = randomUUID(), over: Parameters<typeof body>[1] = {}) {
    const res = await save('memberOne', body(key, over));
    expect(res.status).toBe(200);
    return { key, ...res.body } as { key: string; sessionId: number; soapNoteId: number; claim: any; replayed: boolean };
  }
  const link = (who: string, noteId: number, goalProgressEntries: unknown, operationKey?: string) =>
    agents[who].post(`/api/soap-notes/${noteId}/goal-progress`).send({ goalProgressEntries, ...(operationKey ? { operationKey } : {}) });
  const linksOf = (noteId: number) => q('SELECT goal_id, progress_note, progress_percentage FROM soap_note_goal_progress WHERE soap_note_id = $1 ORDER BY goal_id', [noteId]);

  /** Switch a test-only failure trigger on or off (see beforeAll). */
  const failOn = (name: string) => q('INSERT INTO test_fail_switch (name) VALUES ($1) ON CONFLICT DO NOTHING', [name]);
  const failOff = () => q('DELETE FROM test_fail_switch');

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');
    reviewMock = (await import('../services/aiBillingAccuracyReview')).reviewBillingCodeAccuracy as any;

    await q('INSERT INTO practices (id, name) VALUES ($1,$2), ($3,$4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);
    await q(
      'INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8), ($9,$10,$11,$12)',
      [PATIENT_A, PRACTICE_A, 'Fake', 'PatientA', PATIENT_A2, PRACTICE_A, 'Fake', 'PatientA2', PATIENT_B, PRACTICE_B, 'Fake', 'PatientB'],
    );
    await q('INSERT INTO cpt_codes (id, code, description) VALUES ($1,$2,$3)', [CPT_CODE_ID, '97530-SYN', 'Synthetic CPT']);
    await q('INSERT INTO icd10_codes (id, code, description) VALUES ($1,$2,$3)', [ICD_CODE_ID, 'Z00-SYN', 'Synthetic ICD']);
    await q(
      'INSERT INTO cpt_codes (id, code, description, is_active) VALUES ($1,$2,$3,false), ($4,$5,$6,NULL)',
      [CPT_INACTIVE, '97531-SYN', 'Synthetic CPT, inactive', CPT_NO_FLAG, '97532-SYN', 'Synthetic CPT, no active flag'],
    );
    await q(
      'INSERT INTO icd10_codes (id, code, description, is_active) VALUES ($1,$2,$3,false), ($4,$5,$6,NULL)',
      [ICD_INACTIVE, 'Z01-SYN', 'Synthetic ICD, inactive', ICD_NO_FLAG, 'Z02-SYN', 'Synthetic ICD, no active flag'],
    );
    await storage.upsertPracticeCptRate(PRACTICE_A, CPT_CODE_ID, { baseRate: '100.00' });
    await storage.upsertPracticeCptRate(PRACTICE_B, CPT_CODE_ID, { baseRate: '100.00' });

    const passwordHash = await hashPassword(PASSWORD);
    for (const [key, practiceId] of WEB_USERS) {
      const id: string = (await storage.createUserWithPassword({
        email: `${key.toLowerCase()}@synthetic.test`, passwordHash, firstName: 'Syn', lastName: key, practiceId, role: 'therapist',
      })).id;
      await q('UPDATE users SET digital_signature = $1, credentials = $2 WHERE id = $3', [`data:image/png;base64,SYNTHETIC-${key}`, 'OTR/L', id]);
      users[key] = id;
    }

    const insertId = async (sql: string, params: any[]) => (await q(`${sql} RETURNING id`, params))[0].id as number;
    const goal = async (practiceId: number, patientId: number, label: string) => {
      const plan = await insertId('INSERT INTO treatment_plans (patient_id, practice_id, title) VALUES ($1,$2,$3)', [patientId, practiceId, `Plan ${label}`]);
      return insertId(
        'INSERT INTO treatment_goals (treatment_plan_id, patient_id, practice_id, goal_number, description) VALUES ($1,$2,$3,1,$4)',
        [plan, patientId, practiceId, `Goal ${label}`],
      );
    };
    goalA1 = await goal(PRACTICE_A, PATIENT_A, 'A1');
    goalA2 = await goal(PRACTICE_A, PATIENT_A, 'A2');
    goalA2nd = await goal(PRACTICE_A, PATIENT_A2, 'A-second-patient');
    goalB = await goal(PRACTICE_B, PATIENT_B, 'B');

    // Test-only failure injection, in the scratch database only: an INSERT
    // into the named table raises while its switch row exists.
    await q('CREATE TABLE test_fail_switch (name text PRIMARY KEY)');
    await q(`
      CREATE FUNCTION test_fail_if() RETURNS trigger AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM test_fail_switch WHERE name = TG_ARGV[0]) THEN
          RAISE EXCEPTION 'synthetic failure: %', TG_ARGV[0];
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    for (const [table, name] of [['soap_notes', 'note'], ['claim_line_items', 'claim_line'], ['claims', 'claim']]) {
      await q(`CREATE TRIGGER test_fail_${name} BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION test_fail_if('${name}')`);
    }
    // Fails only the link row for the second goal, so the first has already been written.
    await q(`
      CREATE FUNCTION test_fail_second_link() RETURNS trigger AS $$
      BEGIN
        IF NEW.goal_id = ${goalA2} AND EXISTS (SELECT 1 FROM test_fail_switch WHERE name = 'second_link') THEN
          RAISE EXCEPTION 'synthetic failure: second_link';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await q('CREATE TRIGGER test_fail_second_link BEFORE INSERT ON soap_note_goal_progress FOR EACH ROW EXECUTE FUNCTION test_fail_second_link()');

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

    for (const [key] of WEB_USERS) {
      const agent = request.agent(app);
      const res = await agent.post('/api/auth/login').send({ email: `${key.toLowerCase()}@synthetic.test`, password: PASSWORD });
      expect(res.status, `login ${key}`).toBe(200);
      agents[key] = agent;
    }
  }, 180_000);

  afterEach(async () => {
    if (pool) await failOff();
  });

  afterAll(async () => {
    if (pool) {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;').catch(() => {});
      await pool.end();
    }
  });

  // ==================== one save ====================

  describe('a first save', () => {
    it('stores one session, one note and one draft claim, filed under the caller', async () => {
      const before = await counts();
      const key = randomUUID();
      const res = await save('memberOne', body(key));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: 'saved', replayed: false, claimRemoved: false, goalLinkState: 'none' });
      expect(res.body.claim).toMatchObject({ totalAmount: '100.00' });
      expect(res.body.claim.claimNumber).toMatch(/^SB-/);

      const after = await counts();
      expect(after).toEqual({
        ...before, sessions: before.sessions + 1, notes: before.notes + 1,
        claims: before.claims + 1, lines: before.lines + 1, operations: before.operations + 1,
      });

      const [sessionRow] = await q('SELECT practice_id, patient_id, therapist_id, session_date::text AS d, cpt_code_id, notes FROM treatment_sessions WHERE id = $1', [res.body.sessionId]);
      expect(sessionRow).toMatchObject({ practice_id: PRACTICE_A, patient_id: PATIENT_A, therapist_id: users.memberOne, d: '2026-01-15', cpt_code_id: CPT_CODE_ID });
      const [noteRow] = await q('SELECT session_id, subjective, therapist_id, therapist_signed_at, cosign_status FROM soap_notes WHERE id = $1', [res.body.soapNoteId]);
      expect(noteRow).toMatchObject({ session_id: res.body.sessionId, therapist_id: null, therapist_signed_at: null, cosign_status: 'not_required' });
      // Clinical text is encrypted at rest, exactly as the storage layer stores it.
      expect(String(noteRow.subjective)).not.toContain('synthetic S');
      expect(String(sessionRow.notes)).not.toContain('synthetic session text');
      expect((await storage.getSoapNote(res.body.soapNoteId)).subjective).toBe('synthetic S');
      const [claimRow] = await q('SELECT practice_id, patient_id, session_id, status, total_amount FROM claims WHERE id = $1', [res.body.claim.id]);
      expect(claimRow).toMatchObject({ practice_id: PRACTICE_A, patient_id: PATIENT_A, session_id: res.body.sessionId, status: 'draft', total_amount: '100.00' });
    });

    it('records the operation with ids and keyed hashes only -- no clinical text', async () => {
      const s = await saved();
      const op = await operation(s.key);
      expect(op).toMatchObject({
        practice_id: PRACTICE_A, patient_id: PATIENT_A, created_by: users.memberOne,
        session_id: s.sessionId, soap_note_id: s.soapNoteId, claim_id: s.claim.id, had_claim: true,
        goal_link_state: 'none', goal_link_count: 0, goal_link_fingerprint: null,
      });
      expect(op.note_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      const stored = JSON.stringify(op);
      for (const text of ['synthetic S', 'synthetic O', 'synthetic A', 'synthetic P', 'synthetic session text', 'Synthetic Gym', 'synthetic swing']) {
        expect(stored).not.toContain(text);
      }
      // The same content under another key gives an unrelated fingerprint.
      const other = await saved();
      expect((await operation(other.key)).note_fingerprint).not.toBe(op.note_fingerprint);
    });

    it('two different keys with the same content are two saves', async () => {
      const before = await counts();
      const one = await saved();
      const two = await saved();
      expect(two.soapNoteId).not.toBe(one.soapNoteId);
      expect(two.sessionId).not.toBe(one.sessionId);
      const after = await counts();
      expect(after.notes).toBe(before.notes + 2);
      expect(after.sessions).toBe(before.sessions + 2);
      expect(after.operations).toBe(before.operations + 2);
    });

    it('control: the unkeyed session and note routes store a second copy when the same requests are repeated', async () => {
      // What a repeated save did before this route existed (and what callers
      // of the unkeyed routes still get).
      const before = await counts();
      for (let i = 0; i < 2; i++) {
        const sessionRes = await agents.memberOne.post('/api/sessions').send({ patientId: PATIENT_A, sessionDate: '2026-01-15', cptCodeId: CPT_CODE_ID, icd10CodeId: ICD_CODE_ID });
        expect(sessionRes.status).toBe(200);
        const noteRes = await agents.memberOne.post('/api/soap-notes').send({ sessionId: sessionRes.body.id, ...body('unused').note });
        expect(noteRes.status).toBe(200);
      }
      const after = await counts();
      expect(after.sessions).toBe(before.sessions + 2);
      expect(after.notes).toBe(before.notes + 2);
      expect(after.operations).toBe(before.operations);
    });
  });

  // ==================== the same key again ====================

  describe('the same key again', () => {
    it('lost response: repeating the request returns the same records and stores nothing', async () => {
      const key = randomUUID();
      const first = await save('memberOne', body(key));
      expect(first.status).toBe(200);
      const before = await counts();
      const noteRow = (await q('SELECT * FROM soap_notes WHERE id = $1', [first.body.soapNoteId]))[0];
      reviewMock.mockClear();

      for (let i = 0; i < 3; i++) {
        const again = await save('memberOne', body(key));
        expect(again.status).toBe(200);
        expect(again.body).toMatchObject({
          outcome: 'saved', replayed: true, sessionId: first.body.sessionId, soapNoteId: first.body.soapNoteId,
          claim: first.body.claim, claimRemoved: false,
        });
      }
      expect(await counts()).toEqual(before);
      expect((await q('SELECT * FROM soap_notes WHERE id = $1', [first.body.soapNoteId]))[0]).toEqual(noteRow);
      // A repeat is answered from the stored operation; the review is not run again.
      expect(reviewMock).not.toHaveBeenCalled();
    });

    it('the key is matched case-insensitively and the member order of the body does not matter', async () => {
      const key = randomUUID();
      const first = await save('memberOne', body(key));
      const before = await counts();
      const b = body(key.toUpperCase());
      const reordered = { note: Object.fromEntries(Object.entries(b.note).reverse()), session: Object.fromEntries(Object.entries(b.session).reverse()), patientId: b.patientId, operationKey: b.operationKey };
      const again = await save('memberOne', reordered);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ replayed: true, soapNoteId: first.body.soapNoteId });
      expect(await counts()).toEqual(before);
    });

    it.each([2, 10])('%i simultaneous requests with one key store one session, one note and one claim', async (n) => {
      const before = await counts();
      const key = randomUUID();
      const results = await Promise.all(Array.from({ length: n }, () => save('memberOne', body(key))));
      for (const res of results) expect(res.status).toBe(200);
      expect(new Set(results.map((r) => r.body.soapNoteId)).size).toBe(1);
      expect(new Set(results.map((r) => r.body.sessionId)).size).toBe(1);
      expect(new Set(results.map((r) => r.body.claim?.id)).size).toBe(1);
      expect(results.filter((r) => r.body.replayed === false)).toHaveLength(1);

      const after = await counts();
      expect(after).toEqual({
        ...before, sessions: before.sessions + 1, notes: before.notes + 1,
        claims: before.claims + 1, lines: before.lines + 1, operations: before.operations + 1,
      });
      expect(await count('soap_notes', 'session_id = $1', [results[0].body.sessionId])).toBe(1);
    });

    it('a request that is still in progress: SAVE_IN_PROGRESS, nothing stored; once it is rolled back the key saves once', async () => {
      const key = randomUUID();
      // Another connection has claimed the key and not finished.
      const holder = new Client({ connectionString: DB_URL });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(
          'INSERT INTO soap_save_operations (practice_id, patient_id, operation_key, created_by, note_fingerprint) VALUES ($1,$2,$3,$4,$5)',
          [PRACTICE_A, PATIENT_A, key, users.memberOne, 'f'.repeat(64)],
        );
        const before = await counts();
        const started = Date.now();
        const res = await save('memberOne', body(key));
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('SAVE_IN_PROGRESS');
        expect(res.body.soapNoteId).toBeUndefined();
        expect(res.body.sessionId).toBeUndefined();
        // It waited for the other request before answering.
        expect(Date.now() - started).toBeGreaterThan(5_000);
        expect(await counts()).toEqual(before);

        await holder.query('ROLLBACK');
        const retry = await save('memberOne', body(key));
        expect(retry.status).toBe(200);
        expect(retry.body).toMatchObject({ outcome: 'saved', replayed: false });
        const after = await counts();
        expect(after.notes).toBe(before.notes + 1);
        expect(after.operations).toBe(before.operations + 1);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
      }
    }, 60_000);

    it('a request waiting on another that then commits replays it instead of saving again', async () => {
      const key = randomUUID();
      const before = await counts();
      // Hold the patient row so both requests stall at the start of their
      // transactions, before either has claimed the key. Releasing it lets
      // them race for the key: one stores, the other waits on it and replays.
      const holder = new Client({ connectionString: DB_URL });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM patients WHERE id = $1 FOR UPDATE', [PATIENT_A]);
        const pending = Promise.all([save('memberOne', body(key)), save('memberOne', body(key))]);
        await new Promise((r) => setTimeout(r, 1_500));
        await holder.query('COMMIT');
        const results = await pending;
        for (const res of results) expect(res.status).toBe(200);
        expect(results[0].body.soapNoteId).toBe(results[1].body.soapNoteId);
        expect(results.filter((r) => r.body.replayed === false)).toHaveLength(1);
        const after = await counts();
        expect(after.notes).toBe(before.notes + 1);
        expect(after.sessions).toBe(before.sessions + 1);
        expect(after.claims).toBe(before.claims + 1);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
      }
    }, 60_000);
  });

  describe('lock waits that run out', () => {
    it('the patient row is held past the lock wait: SAVE_IN_PROGRESS (not a 500), nothing stored; once released the key saves once', async () => {
      const key = randomUUID();
      const holder = new Client({ connectionString: DB_URL });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM patients WHERE id = $1 FOR UPDATE', [PATIENT_A]);
        const before = await counts();
        const started = Date.now();
        const res = await save('memberOne', body(key));
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('SAVE_IN_PROGRESS');
        expect(res.body.soapNoteId).toBeUndefined();
        expect(Date.now() - started).toBeGreaterThan(5_000);
        expect(await counts()).toEqual(before);
        expect(await operation(key)).toBeUndefined();

        await holder.query('ROLLBACK');
        const retry = await save('memberOne', body(key));
        expect(retry.status).toBe(200);
        expect(retry.body).toMatchObject({ outcome: 'saved', replayed: false });
        expect((await counts()).notes).toBe(before.notes + 1);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
      }
    }, 60_000);

    it('the operation row is held past the lock wait: GOAL_LINKS_IN_PROGRESS, nothing linked; once released the links are written once', async () => {
      const s = await saved();
      const selection = [{ goalId: goalA1, progressNote: 'synthetic progress', progressPercentage: 30 }];
      const progressBefore = await goalProgress(goalA1);
      const holder = new Client({ connectionString: DB_URL });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM soap_save_operations WHERE practice_id = $1 AND operation_key = $2 FOR UPDATE', [PRACTICE_A, s.key]);
        const before = await counts();
        const started = Date.now();
        const res = await link('memberOne', s.soapNoteId, selection, s.key);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('GOAL_LINKS_IN_PROGRESS');
        expect(Date.now() - started).toBeGreaterThan(5_000);
        expect(await counts()).toEqual(before);
        expect(await linksOf(s.soapNoteId)).toEqual([]);
        expect(await goalProgress(goalA1)).toBe(progressBefore);

        await holder.query('ROLLBACK');
        expect(await operation(s.key)).toMatchObject({ goal_link_state: 'none' });
        const retry = await link('memberOne', s.soapNoteId, selection, s.key);
        expect(retry.status).toBe(201);
        expect(await linksOf(s.soapNoteId)).toHaveLength(1);
        expect(await operation(s.key)).toMatchObject({ goal_link_state: 'written', goal_link_count: 1 });
        // ...and a repeat of it replays.
        expect((await link('memberOne', s.soapNoteId, selection, s.key)).status).toBe(200);
        expect(await linksOf(s.soapNoteId)).toHaveLength(1);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
      }
    }, 60_000);
  });

  // ==================== failures part way ====================

  describe('a save that fails part way', () => {
    it('stores nothing at all, and the same key then saves once', async () => {
      const key = randomUUID();
      const before = await counts();
      await failOn('note');
      const failed = await save('memberOne', body(key));
      expect(failed.status).toBe(500);
      expect(failed.body).toEqual({ error: 'Failed to save SOAP note' });
      expect(await counts()).toEqual(before);
      expect(await operation(key)).toBeUndefined();

      await failOff();
      const retry = await save('memberOne', body(key));
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ outcome: 'saved', replayed: false });
      const after = await counts();
      expect(after).toEqual({
        ...before, sessions: before.sessions + 1, notes: before.notes + 1,
        claims: before.claims + 1, lines: before.lines + 1, operations: before.operations + 1,
      });
    });

    it('changed content after a failed (uncommitted) attempt is simply saved', async () => {
      const key = randomUUID();
      await failOn('note');
      expect((await save('memberOne', body(key))).status).toBe(500);
      await failOff();
      const res = await save('memberOne', body(key, { note: { plan: 'synthetic P, revised' } }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: 'saved', replayed: false });
      expect((await storage.getSoapNote(res.body.soapNoteId)).plan).toBe('synthetic P, revised');
    });

    it.each([
      ['a claim line cannot be stored', 'claim_line'],
      ['the claim header cannot be stored', 'claim'],
    ])('draft claim step fails (%s): the session and note are saved without a claim, and a repeat says the same', async (_label, switchName) => {
      const key = randomUUID();
      const before = await counts();
      await failOn(switchName);
      const res = await save('memberOne', body(key));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: 'saved', replayed: false, claim: null, claimRemoved: false });
      const after = await counts();
      // No claim header is left behind without its lines.
      expect(after).toEqual({ ...before, sessions: before.sessions + 1, notes: before.notes + 1, operations: before.operations + 1 });
      expect(await operation(key)).toMatchObject({ had_claim: false, claim_id: null, soap_note_id: res.body.soapNoteId });

      await failOff();
      const again = await save('memberOne', body(key));
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ replayed: true, soapNoteId: res.body.soapNoteId, sessionId: res.body.sessionId, claim: null, claimRemoved: false });
      // The claim is not created by the repeat either.
      expect(await counts()).toEqual(after);
    });

    it('the accuracy review itself fails: the session and note are saved without a claim', async () => {
      reviewMock.mockRejectedValueOnce(new Error('synthetic review failure'));
      const before = await counts();
      const res = await save('memberOne', body(randomUUID()));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: 'saved', claim: null });
      const after = await counts();
      expect(after).toEqual({ ...before, sessions: before.sessions + 1, notes: before.notes + 1, operations: before.operations + 1 });
    });
  });

  // ==================== definite answers that write nothing ====================

  describe('changed content and removed records', () => {
    it('different content under a key that already saved: SAVE_CONTENT_CHANGED with the saved note id, nothing written', async () => {
      const s = await saved();
      const before = await counts();
      const noteRow = (await q('SELECT * FROM soap_notes WHERE id = $1', [s.soapNoteId]))[0];
      for (const over of [
        { note: { assessment: 'synthetic A, edited' } },
        { session: { duration: 60 } },
        { session: { sessionDate: '2026-01-16' } },
        { note: { interventions: ['synthetic swing', 'synthetic bridge'] } },
      ]) {
        const res = await save('memberOne', body(s.key, over));
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('SAVE_CONTENT_CHANGED');
        expect(res.body.soapNoteId).toBe(s.soapNoteId);
      }
      expect(await counts()).toEqual(before);
      expect((await q('SELECT * FROM soap_notes WHERE id = $1', [s.soapNoteId]))[0]).toEqual(noteRow);
    });

    it('the draft claim was deleted afterwards: a repeat reports it removed and does not create it again', async () => {
      const s = await saved();
      await q('DELETE FROM claim_line_items WHERE claim_id = $1', [s.claim.id]);
      await q('DELETE FROM claims WHERE id = $1', [s.claim.id]);
      const before = await counts();
      const res = await save('memberOne', body(s.key));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: 'saved', replayed: true, soapNoteId: s.soapNoteId, claim: null, claimRemoved: true });
      expect(await counts()).toEqual(before);
    });

    it('the saved note was removed: ORIGINAL_REMOVED with no ids, nothing written', async () => {
      const s = await saved();
      await q('DELETE FROM soap_notes WHERE id = $1', [s.soapNoteId]);
      const before = await counts();
      for (const payload of [body(s.key), body(s.key, { note: { plan: 'synthetic P, different' } })]) {
        const res = await save('memberOne', payload);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('ORIGINAL_REMOVED');
        expect(res.body.soapNoteId).toBeUndefined();
        expect(res.body.sessionId).toBeUndefined();
      }
      expect(await counts()).toEqual(before);
      // The operation row is still there: it is what makes the refusal possible.
      expect(await operation(s.key)).toBeDefined();
    });

    it('after the patient is hard deleted its operation rows are gone and a repeat is refused', async () => {
      const patientId = (await q(
        "INSERT INTO patients (practice_id, first_name, last_name) VALUES ($1,'Fake','ToDelete') RETURNING id", [PRACTICE_A],
      ))[0].id as number;
      const s = await saved(randomUUID(), { patientId });
      expect(await operation(s.key)).toBeDefined();

      await storage.hardDeletePatient(patientId);
      expect(await operation(s.key)).toBeUndefined();
      expect(await count('soap_notes', 'id = $1', [s.soapNoteId])).toBe(0);

      const before = await counts();
      const res = await save('memberOne', body(s.key, { patientId }));
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Patient not found' });
      expect(await counts()).toEqual(before);
    });
  });

  // ==================== who may use a key ====================

  describe('a key is answered only for its own user, patient and practice', () => {
    it('another user of the same practice is refused without any saved id', async () => {
      const s = await saved();
      const before = await counts();
      for (const payload of [body(s.key), body(s.key, { note: { plan: 'synthetic P, different' } })]) {
        const res = await save('memberTwo', payload);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('OPERATION_KEY_UNAVAILABLE');
        expect(JSON.stringify(res.body)).not.toContain(String(s.soapNoteId));
        expect(res.body.soapNoteId).toBeUndefined();
        expect(res.body.sessionId).toBeUndefined();
        expect(res.body.claim).toBeUndefined();
      }
      expect(await counts()).toEqual(before);
    });

    it('the same user naming another patient is refused without any saved id', async () => {
      const s = await saved();
      const before = await counts();
      const res = await save('memberOne', body(s.key, { patientId: PATIENT_A2 }));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('OPERATION_KEY_UNAVAILABLE');
      expect(res.body.soapNoteId).toBeUndefined();
      expect(await counts()).toEqual(before);
    });

    it("another practice's user cannot use the key against the first practice's patient", async () => {
      const s = await saved();
      const before = await counts();
      const res = await save('memberB', body(s.key));
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Patient not found' });
      expect(await counts()).toEqual(before);
    });

    it('the same key value used in another practice is that practice\'s own, separate operation', async () => {
      const s = await saved();
      const before = await counts();
      const res = await save('memberB', body(s.key, { patientId: PATIENT_B }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: 'saved', replayed: false });
      expect(res.body.soapNoteId).not.toBe(s.soapNoteId);
      expect(res.body.sessionId).not.toBe(s.sessionId);
      expect((await q('SELECT practice_id, patient_id FROM treatment_sessions WHERE id = $1', [res.body.sessionId]))[0])
        .toEqual({ practice_id: PRACTICE_B, patient_id: PATIENT_B });
      expect((await counts()).operations).toBe(before.operations + 1);
      // The first practice's operation is untouched.
      expect(await operation(s.key)).toMatchObject({ soap_note_id: s.soapNoteId, created_by: users.memberOne });
    });

    it('an erased (soft-deleted) patient: a first save and a repeat are both refused', async () => {
      const patientId = (await q(
        "INSERT INTO patients (practice_id, first_name, last_name) VALUES ($1,'Fake','ToErase') RETURNING id", [PRACTICE_A],
      ))[0].id as number;
      const s = await saved(randomUUID(), { patientId });
      await q('UPDATE patients SET deleted_at = now() WHERE id = $1', [patientId]);
      const before = await counts();
      for (const key of [s.key, randomUUID()]) {
        const res = await save('memberOne', body(key, { patientId }));
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ message: 'Patient not found' });
      }
      expect(await counts()).toEqual(before);
    });

    it("a patient of another practice, or one that does not exist: 'Patient not found', nothing written", async () => {
      const before = await counts();
      for (const patientId of [PATIENT_B, 99999999]) {
        const res = await save('memberOne', body(randomUUID(), { patientId }));
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ message: 'Patient not found' });
      }
      expect(await counts()).toEqual(before);
    });
  });

  // ==================== preserved rules ====================

  describe('rules that stay as they were', () => {
    it('practice, therapist, author, signature and co-sign fields in the body are not used', async () => {
      const res = await save('memberOne', body(randomUUID(), {
        session: { practiceId: PRACTICE_B, patientId: PATIENT_B, therapistId: users.memberB },
        note: {
          therapistId: users.memberTwo, therapistSignature: 'data:image/png;base64,FORGED', therapistSignedAt: '2026-01-01T00:00:00Z',
          therapistSignedName: 'Forged Name', cosignStatus: 'approved', cosignedBy: users.memberTwo, sessionId: 1, id: 1,
        },
        extra: { practiceId: PRACTICE_B, therapistId: users.memberB },
      }));
      expect(res.status).toBe(200);
      const [sessionRow] = await q('SELECT practice_id, patient_id, therapist_id FROM treatment_sessions WHERE id = $1', [res.body.sessionId]);
      expect(sessionRow).toEqual({ practice_id: PRACTICE_A, patient_id: PATIENT_A, therapist_id: users.memberOne });
      const [noteRow] = await q(
        'SELECT session_id, therapist_id, therapist_signature, therapist_signed_at, therapist_signed_name, cosign_status, cosigned_by FROM soap_notes WHERE id = $1',
        [res.body.soapNoteId],
      );
      expect(noteRow).toEqual({
        session_id: res.body.sessionId, therapist_id: null, therapist_signature: null, therapist_signed_at: null,
        therapist_signed_name: null, cosign_status: 'not_required', cosigned_by: null,
      });
    });

    it('a saved note is unsigned with no author, appears once in the practice list, and is signed under the existing rules', async () => {
      const s = await saved();
      await save('memberOne', body(s.key)); // a repeat must not add a second list entry

      const list = await agents.memberOne.get('/api/soap-notes');
      expect(list.status).toBe(200);
      const listed = (Array.isArray(list.body) ? list.body : list.body.data ?? []).filter((n: any) => n.id === s.soapNoteId);
      expect(listed).toHaveLength(1);

      // Another practice's user gets the answer a missing note gets.
      const foreign = await agents.memberB.post(`/api/soap-notes/${s.soapNoteId}/sign`).send({});
      expect(foreign.status).toBe(404);
      expect((await q('SELECT therapist_signed_at FROM soap_notes WHERE id = $1', [s.soapNoteId]))[0].therapist_signed_at).toBeNull();

      // No author recorded, so a practice member with a signature may sign; signing records them as author.
      const signedRes = await agents.memberTwo.post(`/api/soap-notes/${s.soapNoteId}/sign`).send({});
      expect(signedRes.status).toBe(200);
      const [noteRow] = await q('SELECT therapist_id, therapist_signed_at IS NOT NULL AS signed FROM soap_notes WHERE id = $1', [s.soapNoteId]);
      expect(noteRow).toEqual({ therapist_id: users.memberTwo, signed: true });

      // Signing does not change what a repeat of the save returns, and the repeat does not touch the signature.
      const again = await save('memberOne', body(s.key));
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ replayed: true, soapNoteId: s.soapNoteId });
      expect((await q('SELECT therapist_id, therapist_signed_at IS NOT NULL AS signed FROM soap_notes WHERE id = $1', [s.soapNoteId]))[0]).toEqual(noteRow);
    });

    it('a request without a session is refused before anything is read or written', async () => {
      const before = await counts();
      const res = await request(app).post(SAVE).send(body(randomUUID()));
      expect(res.status).toBe(401);
      expect(await counts()).toEqual(before);
    });

    it('invalid requests are refused with 400 and leave the key unused', async () => {
      const before = await counts();
      const key = randomUUID();
      const bad: unknown[] = [
        { ...body(key), operationKey: 'not-a-uuid' },
        { ...body(key), operationKey: undefined },
        { ...body(key), patientId: 'abc' },
        { ...body(key), session: undefined },
        { ...body(key), note: undefined },
        body(key, { session: { sessionDate: '15/01/2026' } }),
        body(key, { session: { cptCodeId: 99999999 } }),
        body(key, { session: { icd10CodeId: 99999999 } }),
        body(key, { session: { duration: -5 } }),
        body(key, { note: { subjective: undefined } }),
        body(key, { note: { plan: 42 } }),
      ];
      for (const payload of bad) {
        const res = await save('memberOne', payload);
        expect(res.status, JSON.stringify(payload).slice(0, 120)).toBe(400);
      }
      expect(await counts()).toEqual(before);
      expect(await operation(key)).toBeUndefined();
      // The key was never bound, so a valid request with it saves.
      const ok = await save('memberOne', body(key));
      expect(ok.status).toBe(200);
      expect(ok.body.replayed).toBe(false);
    });

    it.each([
      ['inactive procedure code', { cptCodeId: CPT_INACTIVE }],
      ['procedure code with no active flag', { cptCodeId: CPT_NO_FLAG }],
      ['inactive diagnosis code', { icd10CodeId: ICD_INACTIVE }],
      ['diagnosis code with no active flag', { icd10CodeId: ICD_NO_FLAG }],
      ['both codes outside the active catalog', { cptCodeId: CPT_NO_FLAG, icd10CodeId: ICD_INACTIVE }],
    ])('a code row that exists but is not active is accepted, as the unkeyed session route accepts it (%s)', async (_label, codes) => {
      // The fixture rows really are outside the active catalog the storage layer lists.
      expect((await storage.getCptCodes()).map((c: any) => c.id)).toEqual([CPT_CODE_ID]);
      expect((await storage.getIcd10Codes()).map((c: any) => c.id)).toEqual([ICD_CODE_ID]);

      // What the previous flow did with the same codes: stored.
      const unkeyed = await agents.memberOne.post('/api/sessions').send({ patientId: PATIENT_A, sessionDate: '2026-01-15', cptCodeId: CPT_CODE_ID, icd10CodeId: ICD_CODE_ID, ...codes });
      expect(unkeyed.status).toBe(200);

      const before = await counts();
      const res = await save('memberOne', body(randomUUID(), { session: codes }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: 'saved', replayed: false });
      const [sessionRow] = await q('SELECT cpt_code_id, icd10_code_id FROM treatment_sessions WHERE id = $1', [res.body.sessionId]);
      expect(sessionRow).toEqual({ cpt_code_id: CPT_CODE_ID, icd10_code_id: ICD_CODE_ID, ...Object.fromEntries(
        Object.entries(codes).map(([k, v]) => [k === 'cptCodeId' ? 'cpt_code_id' : 'icd10_code_id', v]),
      ) });
      const after = await counts();
      expect(after.sessions).toBe(before.sessions + 1);
      expect(after.notes).toBe(before.notes + 1);
    });

    it('an empty required section: 400 naming it, nothing stored, and the key stays free for the corrected note', async () => {
      const before = await counts();
      const key = randomUUID();
      for (const field of ['subjective', 'objective', 'assessment', 'plan']) {
        const res = await save('memberOne', body(key, { note: { [field]: '' } }));
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ message: `note.${field} must not be empty` });
      }
      expect(await counts()).toEqual(before);
      expect(await operation(key)).toBeUndefined();
      const ok = await save('memberOne', body(key));
      expect(ok.status).toBe(200);
      expect(ok.body.replayed).toBe(false);
    });

    it('a consent check that cannot be completed refuses the save and stores nothing', async () => {
      const consentSpy = vi.spyOn(storage, 'hasRequiredTreatmentConsents').mockRejectedValue(new Error('synthetic consent lookup failure'));
      try {
        const before = await counts();
        const key = randomUUID();
        const res = await save('memberOne', body(key));
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('CONSENT_VERIFICATION_FAILED');
        expect(await counts()).toEqual(before);
        expect(await operation(key)).toBeUndefined();
      } finally {
        consentSpy.mockRestore();
      }
    });
  });

  // ==================== goal links ====================

  describe('goal links bound to the save operation', () => {
    const selection = () => [
      { goalId: goalA1, progressNote: 'synthetic progress one', progressPercentage: 40 },
      { goalId: goalA2, progressNote: 'synthetic progress two', progressPercentage: 70 },
    ];
    const resetGoals = () => q('UPDATE treatment_goals SET progress_percentage = 0 WHERE id = ANY($1)', [[goalA1, goalA2, goalA2nd, goalB]]);

    it('writes the links once; the same selection again (in any order) returns them without writing', async () => {
      await resetGoals();
      const s = await saved();
      const first = await link('memberOne', s.soapNoteId, selection(), s.key);
      expect(first.status).toBe(201);
      expect(first.body).toHaveLength(2);
      expect(await linksOf(s.soapNoteId)).toEqual([
        { goal_id: goalA1, progress_note: 'synthetic progress one', progress_percentage: 40 },
        { goal_id: goalA2, progress_note: 'synthetic progress two', progress_percentage: 70 },
      ]);
      expect(await goalProgress(goalA1)).toBe(40);
      expect(await goalProgress(goalA2)).toBe(70);
      const op = await operation(s.key);
      expect(op).toMatchObject({ goal_link_state: 'written', goal_link_count: 2 });
      expect(op.goal_link_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(op)).not.toContain('synthetic progress');

      const before = await counts();
      for (const again of [selection(), selection().reverse()]) {
        const res = await link('memberOne', s.soapNoteId, again, s.key);
        expect(res.status).toBe(200);
        expect(res.body.map((l: any) => l.id).sort()).toEqual(first.body.map((l: any) => l.id).sort());
      }
      expect(await counts()).toEqual(before);
      // The save's own replay reports the links as written.
      expect((await save('memberOne', body(s.key))).body.goalLinkState).toBe('written');
    });

    it('a changed selection after links are committed: GOAL_LINKS_CHANGED, nothing written', async () => {
      await resetGoals();
      const s = await saved();
      expect((await link('memberOne', s.soapNoteId, selection(), s.key)).status).toBe(201);
      const before = await counts();
      const links = await linksOf(s.soapNoteId);
      for (const changed of [
        [selection()[0]],
        [{ ...selection()[0], progressPercentage: 55 }, selection()[1]],
        [{ ...selection()[0], progressNote: 'synthetic progress, reworded' }, selection()[1]],
      ]) {
        const res = await link('memberOne', s.soapNoteId, changed, s.key);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('GOAL_LINKS_CHANGED');
      }
      expect(await counts()).toEqual(before);
      expect(await linksOf(s.soapNoteId)).toEqual(links);
      expect(await goalProgress(goalA1)).toBe(40);
    });

    it('a goal that may not be linked: 404, note intact, nothing linked; a corrected selection then links once on the same note and key', async () => {
      await resetGoals();
      const s = await saved();
      const before = await counts();
      for (const refused of [
        [selection()[0], { goalId: goalA2nd, progressNote: 'synthetic', progressPercentage: 10 }], // another patient's goal
        [selection()[0], { goalId: goalB, progressNote: 'synthetic', progressPercentage: 10 }],    // another practice's goal
        [selection()[0], { goalId: 99999999, progressNote: 'synthetic', progressPercentage: 10 }], // no such goal
      ]) {
        const res = await link('memberOne', s.soapNoteId, refused, s.key);
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ message: 'Goal not found' });
      }
      expect(await counts()).toEqual(before);
      expect(await linksOf(s.soapNoteId)).toEqual([]);
      expect(await goalProgress(goalA1)).toBe(0);
      expect(await goalProgress(goalA2nd)).toBe(0);
      expect(await goalProgress(goalB)).toBe(0);
      expect(await count('soap_notes', 'id = $1', [s.soapNoteId])).toBe(1);
      expect(await operation(s.key)).toMatchObject({ goal_link_state: 'none', goal_link_fingerprint: null });

      const corrected = await link('memberOne', s.soapNoteId, selection(), s.key);
      expect(corrected.status).toBe(201);
      expect(await linksOf(s.soapNoteId)).toHaveLength(2);
      expect(await operation(s.key)).toMatchObject({ goal_link_state: 'written', goal_link_count: 2 });
      // ...and from then on that selection replays and any other is refused.
      expect((await link('memberOne', s.soapNoteId, selection(), s.key)).status).toBe(200);
      expect((await link('memberOne', s.soapNoteId, [selection()[0]], s.key)).status).toBe(409);
      expect(await linksOf(s.soapNoteId)).toHaveLength(2);
    });

    it.each([
      ['with an operation key', true],
      ['without an operation key', false],
    ])('a failure part way through the links leaves none of them (%s)', async (_label, keyed) => {
      await resetGoals();
      const s = await saved();
      const before = await counts();
      await failOn('second_link');
      const res = await link('memberOne', s.soapNoteId, selection(), keyed ? s.key : undefined);
      expect(res.status).toBe(500);
      expect(await counts()).toEqual(before);
      expect(await linksOf(s.soapNoteId)).toEqual([]);
      // The first goal's progress update was rolled back with its link.
      expect(await goalProgress(goalA1)).toBe(0);
      expect(await operation(s.key)).toMatchObject({ goal_link_state: 'none' });

      await failOff();
      const retry = await link('memberOne', s.soapNoteId, selection(), keyed ? s.key : undefined);
      expect(retry.status).toBe(201);
      expect(await linksOf(s.soapNoteId)).toHaveLength(2);
      expect(await goalProgress(goalA1)).toBe(40);
    });

    it('simultaneous link requests for one operation write the links once', async () => {
      await resetGoals();
      const s = await saved();
      const results = await Promise.all(Array.from({ length: 6 }, () => link('memberOne', s.soapNoteId, selection(), s.key)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
      expect(await linksOf(s.soapNoteId)).toHaveLength(2);
      expect(await operation(s.key)).toMatchObject({ goal_link_state: 'written', goal_link_count: 2 });
    });

    it("a key is accepted only for the note it saved, by the user who saved it, in that user's practice", async () => {
      await resetGoals();
      const one = await saved();
      const two = await saved();
      const before = await counts();
      const refusals = [
        await link('memberOne', two.soapNoteId, selection(), one.key),      // another note's key
        await link('memberTwo', one.soapNoteId, selection(), one.key),      // another user of the practice
        await link('memberOne', one.soapNoteId, selection(), randomUUID()), // a key that saved nothing
        await link('memberB', one.soapNoteId, selection(), one.key),        // another practice
      ];
      for (const res of refusals) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ message: 'SOAP note not found' });
      }
      expect((await link('memberOne', one.soapNoteId, selection(), 'not-a-uuid')).status).toBe(400);
      expect(await counts()).toEqual(before);
      expect(await goalProgress(goalA1)).toBe(0);
      expect(await operation(one.key)).toMatchObject({ goal_link_state: 'none' });
    });

    it('a request without a key still links, as before, and does not bind the operation', async () => {
      await resetGoals();
      const s = await saved();
      const res = await link('memberOne', s.soapNoteId, [selection()[0]]);
      expect(res.status).toBe(201);
      expect(res.body).toHaveLength(1);
      expect(await linksOf(s.soapNoteId)).toHaveLength(1);
      expect(await goalProgress(goalA1)).toBe(40);
      expect(await operation(s.key)).toMatchObject({ goal_link_state: 'none', goal_link_count: 0 });

      const refused = await link('memberOne', s.soapNoteId, [{ goalId: goalB, progressPercentage: 5 }]);
      expect(refused.status).toBe(404);
      expect(refused.body).toEqual({ message: 'Goal not found' });
      expect(await linksOf(s.soapNoteId)).toHaveLength(1);
    });

    it('a goal problem never undoes the saved note', async () => {
      const s = await saved();
      const noteRow = (await q('SELECT * FROM soap_notes WHERE id = $1', [s.soapNoteId]))[0];
      expect((await link('memberOne', s.soapNoteId, [{ goalId: goalB, progressPercentage: 5 }], s.key)).status).toBe(404);
      await failOn('second_link');
      expect((await link('memberOne', s.soapNoteId, selection(), s.key)).status).toBe(500);
      await failOff();
      expect((await q('SELECT * FROM soap_notes WHERE id = $1', [s.soapNoteId]))[0]).toEqual(noteRow);
      expect(await count('treatment_sessions', 'id = $1', [s.sessionId])).toBe(1);
      expect(await count('claims', 'id = $1', [s.claim.id])).toBe(1);
    });
  });
});
