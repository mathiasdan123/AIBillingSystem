/**
 * Signing integrity for SOAP notes, against a real PostgreSQL:
 *
 *   - a signed note is never signed again -- a repeat writes nothing and
 *     reports the existing signer and time;
 *   - an unsigned note with a recorded author is signed only by that user;
 *   - an unsigned note with no author is signable by a practice member, and
 *     signing fills the author in; a recorded author is never replaced;
 *   - signing leaves every co-sign field alone;
 *   - simultaneous requests produce exactly one signature.
 *
 * What is real here:
 *  - storage, including the conditional UPDATE in signSoapNote that enforces
 *    all of the above, PHI encryption and the database;
 *  - the web route POST /api/soap-notes/:id/sign, with the routers mounted
 *    in the order server/routes.ts registers them, the REAL /api/auth/login
 *    route (password login, argon2 hashes) and the REAL isAuthenticated
 *    middleware, so the signer is the account that actually signed in;
 *  - the assistant tool, through the real executeTool() dispatcher;
 *  - the MCP tool's own handler.
 *
 * What is not (by design):
 *  - the MCP audit and confirmation wrappers are replaced by pass-throughs,
 *    and the tool is registered on a stand-in server object, so the handler
 *    is called directly rather than over the MCP transport;
 *  - the assistant tool is called through executeTool() with a practice and
 *    user id, not through the chat endpoint (no model is involved);
 *  - the logger and outbound email are mocked; the session store is
 *    in-memory with a non-secure cookie (supertest speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, rate limiting) and the other
 *    routers from registerRoutes() are not mounted.
 *
 * "Nothing changed" is asserted by comparing the note's whole row, including
 * updated_at. Synthetic data only.
 *
 * Self-skips unless SOAP_SIGNING_DATABASE_URL is set (an EMPTY local scratch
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

const DB_URL = process.env.SOAP_SIGNING_DATABASE_URL ?? '';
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
// Pass-throughs: the MCP tool's handler runs directly (see the file header).
vi.mock('../mcp/audit', () => ({ withAudit: (_n: string, _t: string, _p: boolean, handler: any) => handler }));
vi.mock('../mcp/confirmation', () => ({ withMcpMutationGate: (handler: any) => handler }));
vi.mock('../db', async () => {
  const url = process.env.SOAP_SIGNING_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'soap-signing-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('SOAP_SIGNING_DATABASE_URL must point at an empty database');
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

run('SOAP note signing integrity against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let executeTool: (name: string, args: Record<string, unknown>, practiceId: number, userId?: string) => Promise<string>;
  let mcpSign: (context: { practiceId: number; userId: string; role: string }, noteId: number) => Promise<any>;

  const PRACTICE_A = 96001;
  const PRACTICE_B = 96002;
  const PATIENT_A = 96001;
  const PATIENT_B = 96002;
  const CPT_CODE_ID = 96001;
  const MISSING = 99999999; // an id that exists nowhere
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const NOT_FOUND = { message: 'SOAP note not found' };
  const SIGNED = 'SOAP note signed successfully';
  const signatureOf = (name: string) => `data:image/png;base64,SYNTHETIC-${name}`;

  // practice A: members with a signature, one without, a supervisor and their supervisee
  const users: Record<string, string> = {};
  const agents: Record<string, request.SuperAgentTest> = {};
  // Accounts that sign in through the web route. Kept to five because the
  // real login route is rate-limited per address; memberTwo and memberThree
  // act only through the assistant and MCP callers and direct storage calls.
  const WEB_USERS = ['memberOne', 'supervisor', 'supervisee', 'noSignature', 'memberB'];

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  async function newSession(practiceId: number, patientId: number, therapist: string): Promise<number> {
    return (await q(
      'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3,CURRENT_DATE,$4) RETURNING id',
      [practiceId, patientId, therapist, CPT_CODE_ID],
    ))[0].id;
  }
  /** A fresh unsigned note in practice A (or the given practice), optionally with a recorded author. */
  async function newNote(author?: string, practiceId = PRACTICE_A, patientId = PATIENT_A): Promise<number> {
    return (await storage.createSoapNote({
      sessionId: await newSession(practiceId, patientId, users.memberOne),
      subjective: 'synthetic S', objective: 'synthetic O', assessment: 'synthetic A', plan: 'synthetic P',
      ...(author ? { therapistId: author } : {}),
    })).id;
  }
  /** The note's whole row, for "nothing changed" comparisons (includes updated_at). */
  const row = async (id: number) => (await q('SELECT * FROM soap_notes WHERE id = $1', [id]))[0];
  const signing = async (id: number) => (await q(
    `SELECT therapist_id, therapist_signature, therapist_signed_name, therapist_credentials, signature_ip_address,
            therapist_signed_at IS NOT NULL AS signed FROM soap_notes WHERE id = $1`, [id],
  ))[0];
  const cosign = async (id: number) => (await q(
    'SELECT cosign_status, cosigned_by, cosigned_at, cosign_rejection_reason FROM soap_notes WHERE id = $1', [id],
  ))[0];
  const sign = (who: string, id: number | string, base = '/api/soap-notes') => agents[who].post(`${base}/${id}/sign`).send({});
  const name = (who: string) => `Syn ${who}`;

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');

    await q('INSERT INTO practices (id, name) VALUES ($1,$2), ($3,$4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);
    await q(
      'INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8)',
      [PATIENT_A, PRACTICE_A, 'Fake', 'PatientA', PATIENT_B, PRACTICE_B, 'Fake', 'PatientB'],
    );
    await q('INSERT INTO cpt_codes (id, code, description) VALUES ($1,$2,$3)', [CPT_CODE_ID, '97530-SYN', 'Synthetic CPT']);

    const passwordHash = await hashPassword(PASSWORD);
    const mkUser = async (key: string, practiceId: number, withSignature = true) => {
      const id: string = (await storage.createUserWithPassword({
        email: `${key.toLowerCase()}@synthetic.test`, passwordHash, firstName: 'Syn', lastName: key, practiceId, role: 'therapist',
      })).id;
      await q('UPDATE users SET digital_signature = $1, credentials = $2 WHERE id = $3', [withSignature ? signatureOf(key) : null, 'OTR/L', id]);
      users[key] = id;
    };
    await mkUser('memberOne', PRACTICE_A);
    await mkUser('memberTwo', PRACTICE_A);
    await mkUser('memberThree', PRACTICE_A);
    await mkUser('noSignature', PRACTICE_A, false);
    await mkUser('supervisor', PRACTICE_A);
    await mkUser('supervisee', PRACTICE_A);
    await q('UPDATE users SET supervisor_id = $1, requires_cosign = true WHERE id = $2', [users.supervisor, users.supervisee]);
    await mkUser('memberB', PRACTICE_B);

    const { default: localAuthRoutes } = await import('../routes/localAuth');
    const routers: Record<string, any> = {
      soapNotesRouter: (await import('../routes/soap-notes')).default,
      treatmentPlansRouter: (await import('../routes/treatment-plans')).default,
      clinicalRouter: (await import('../routes/clinical')).default,
      sessionsRouter: (await import('../routes/sessions')).default,
    };
    ({ executeTool } = await import('../routes/ai-assistant'));
    const { registerSoapTools } = await import('../mcp/tools/soap');
    mcpSign = (context, noteId) => {
      const handlers: Record<string, any> = {};
      registerSoapTools({ tool: (n: string, _d: string, _s: unknown, handler: any) => { handlers[n] = handler; } } as any, context);
      return handlers.sign_soap_note({ noteId });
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

    for (const key of WEB_USERS) {
      const agent = request.agent(app);
      const res = await agent.post('/api/auth/login').send({ email: `${key.toLowerCase()}@synthetic.test`, password: PASSWORD });
      expect(res.status, `login ${key}`).toBe(200);
      agents[key] = agent;
    }
  }, 180_000);

  afterAll(async () => {
    if (pool) {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;').catch(() => {});
      await pool.end();
    }
  });

  // ==================== first signature ====================

  describe('first signature', () => {
    it('a note with no author: a practice member signs it, and becomes its recorded author', async () => {
      const id = await newNote();
      const before = await cosign(id);
      const res = await sign('memberOne', id);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ message: SIGNED, signedBy: name('memberOne') });
      expect(res.body.alreadySigned).toBeUndefined();
      expect(await signing(id)).toMatchObject({
        therapist_id: users.memberOne, therapist_signature: signatureOf('memberOne'),
        therapist_signed_name: name('memberOne'), therapist_credentials: 'OTR/L', signed: true,
      });
      expect(await cosign(id)).toEqual(before);
    });

    it('a note with a recorded author: another practice member gets 403 and nothing changes; the author can sign and stays the author', async () => {
      const id = await newNote(users.memberOne);
      const before = await row(id);
      for (const who of ['supervisor', 'supervisee', 'noSignature']) {
        const res = await sign(who, id);
        expect(res.status, who).toBe(403);
        expect(res.body).toEqual({ message: "Only the therapist recorded as this note's author can sign it" });
      }
      expect(await row(id)).toEqual(before);

      const res = await sign('memberOne', id);
      expect(res.status).toBe(200);
      expect(res.body.message).toBe(SIGNED);
      expect(await signing(id)).toMatchObject({ therapist_id: users.memberOne, therapist_signed_name: name('memberOne'), signed: true });
    });

    it('signature-on-file validation is unchanged for a new signature: 400 and nothing written', async () => {
      const id = await newNote();
      const before = await row(id);
      const res = await sign('noSignature', id);
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/No signature on file/);
      expect(await row(id)).toEqual(before);
    });
  });

  // ==================== repeats ====================

  describe('a signed note is never signed again', () => {
    it('repeats by the signer, by other practice members and by a member with no signature all write nothing and report the existing signer and time', async () => {
      const id = await newNote();
      expect((await sign('memberOne', id)).body.message).toBe(SIGNED);
      const before = await row(id);

      for (const who of ['memberOne', 'supervisor', 'supervisee', 'noSignature']) {
        for (const base of ['/api/soap-notes', '/api']) {
          const res = await sign(who, id, base);
          expect(res.status, `${who} ${base}`).toBe(200);
          expect(res.body).toEqual({
            message: 'SOAP note is already signed', alreadySigned: true,
            signedAt: new Date(before.therapist_signed_at).toISOString(), signedBy: name('memberOne'),
          });
        }
      }
      // every column, including the signature image, the author and updated_at
      expect(await row(id)).toEqual(before);
    });

    it('a note with a recorded author, once signed, reports already signed to everyone (not the author refusal)', async () => {
      const id = await newNote(users.memberOne);
      expect((await sign('memberOne', id)).body.message).toBe(SIGNED);
      const before = await row(id);
      const res = await sign('supervisor', id);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ alreadySigned: true, signedBy: name('memberOne') });
      expect(await row(id)).toEqual(before);
    });
  });

  // ==================== practice boundary ====================

  describe('practice boundary', () => {
    it("another practice's note, a missing note and a malformed id get the same 404 whether the note is signed or not, and nothing changes", async () => {
      const unsignedA = await newNote();
      const signedA = await newNote();
      expect((await sign('memberOne', signedA)).body.message).toBe(SIGNED);
      const before = [await row(unsignedA), await row(signedA)];

      for (const id of [unsignedA, signedA, MISSING, 'abc', '0', `${unsignedA}abc`]) {
        const res = await sign('memberB', id);
        expect(res.status, `id ${id}`).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect([await row(unsignedA), await row(signedA)]).toEqual(before);
    });

    it('the write itself refuses a note outside the given practice, without the route in front of it', async () => {
      const id = await newNote();
      const before = await row(id);
      const signature = {
        therapistId: users.memberB, therapistSignature: signatureOf('memberB'), therapistSignedAt: new Date(),
        therapistSignedName: name('memberB'), therapistCredentials: 'OTR/L', signatureIpAddress: '203.0.113.9',
      };
      expect(await storage.signSoapNote(id, PRACTICE_B, signature)).toEqual({ outcome: 'foreign' });
      expect(await storage.signSoapNote(MISSING, PRACTICE_B, signature)).toEqual({ outcome: 'missing' });
      expect(await row(id)).toEqual(before);
    });

    it('the write itself refuses a signed note and a wrong author, and says which', async () => {
      const authored = await newNote(users.memberOne);
      const signedNote = await newNote();
      expect((await sign('memberOne', signedNote)).body.message).toBe(SIGNED);
      const before = [await row(authored), await row(signedNote)];
      const signature = {
        therapistId: users.memberTwo, therapistSignature: signatureOf('memberTwo'), therapistSignedAt: new Date(),
        therapistSignedName: name('memberTwo'), therapistCredentials: 'OTR/L', signatureIpAddress: '203.0.113.9',
      };
      expect(await storage.signSoapNote(authored, PRACTICE_A, signature)).toEqual({ outcome: 'not_author' });
      expect(await storage.signSoapNote(signedNote, PRACTICE_A, signature)).toMatchObject({
        outcome: 'already_signed', signedBy: name('memberOne'),
      });
      expect([await row(authored), await row(signedNote)]).toEqual(before);
    });
  });

  // ==================== supervision and co-sign ====================

  describe('supervision and co-sign are left as they were', () => {
    it("a refused signature leaves a pending note with its author, on the supervisor's pending list and co-signable", async () => {
      const id = await newNote(users.supervisee);
      expect((await cosign(id)).cosign_status).toBe('pending');
      const before = await row(id);

      // someone who is not the author -- including the supervisor -- cannot sign it
      for (const who of ['memberOne', 'supervisor']) expect((await sign(who, id)).status, who).toBe(403);
      expect(await row(id)).toEqual(before);

      const pending = await agents.supervisor.get('/api/soap-notes/pending-cosign');
      expect(pending.status).toBe(200);
      expect(pending.body.map((n: any) => n.id)).toContain(id);

      const approve = await agents.supervisor.post(`/api/soap-notes/${id}/cosign`).send({ action: 'approve' });
      expect(approve.status).toBe(200);
      expect((await row(id)).therapist_id).toBe(users.supervisee);
    });

    it('a co-signed but still unsigned note: the author signs it, and every co-sign field is preserved', async () => {
      const id = await newNote(users.supervisee);
      expect((await agents.supervisor.post(`/api/soap-notes/${id}/cosign`).send({ action: 'approve' })).status).toBe(200);
      const cosigned = await cosign(id);
      expect(cosigned).toMatchObject({ cosign_status: 'approved', cosigned_by: users.supervisor });

      const res = await sign('supervisee', id);
      expect(res.status).toBe(200);
      expect(res.body.message).toBe(SIGNED);
      expect(await signing(id)).toMatchObject({ therapist_id: users.supervisee, signed: true });
      expect(await cosign(id)).toEqual(cosigned);
    });

    it('a signed and co-signed note: a further sign attempt changes neither the signature nor the co-sign fields', async () => {
      const id = await newNote(users.supervisee);
      expect((await sign('supervisee', id)).body.message).toBe(SIGNED);
      expect((await agents.supervisor.post(`/api/soap-notes/${id}/cosign`).send({ action: 'approve' })).status).toBe(200);
      const before = await row(id);

      for (const who of ['supervisee', 'supervisor', 'memberOne']) {
        const res = await sign(who, id);
        expect(res.status, who).toBe(200);
        expect(res.body).toMatchObject({ alreadySigned: true, signedBy: name('supervisee') });
      }
      expect(await row(id)).toEqual(before);
    });
  });

  // ==================== simultaneous requests ====================

  describe('simultaneous requests', () => {
    it('several practice members signing a note with no author at once: exactly one signature is written, the rest report it', async () => {
      const id = await newNote();
      const signers = ['memberOne', 'supervisor', 'supervisee', 'memberOne', 'supervisor', 'supervisee', 'memberOne', 'supervisor'];
      const results = await Promise.all(signers.map((who) => sign(who, id)));

      expect(results.map((r) => r.status)).toEqual(signers.map(() => 200));
      const wins = results.filter((r) => r.body.message === SIGNED);
      const repeats = results.filter((r) => r.body.alreadySigned === true);
      expect(wins.length).toBe(1);
      expect(repeats.length).toBe(signers.length - 1);

      // the stored signature is the winner's, complete and consistent
      const winner = signers[results.indexOf(wins[0])];
      expect(await signing(id)).toEqual({
        therapist_id: users[winner], therapist_signature: signatureOf(winner), therapist_signed_name: name(winner),
        therapist_credentials: 'OTR/L', signature_ip_address: expect.any(String), signed: true,
      });
      // and every other request was told who that was
      for (const r of repeats) expect(r.body.signedBy).toBe(name(winner));
    });

    it('the author signing their own note several times at once: exactly one new signature', async () => {
      const id = await newNote(users.memberOne);
      const results = await Promise.all(Array.from({ length: 6 }, () => sign('memberOne', id)));
      expect(results.map((r) => r.status)).toEqual(results.map(() => 200));
      expect(results.filter((r) => r.body.message === SIGNED).length).toBe(1);
      expect(results.filter((r) => r.body.alreadySigned === true).length).toBe(5);
      expect((await signing(id)).therapist_id).toBe(users.memberOne);
    });

    it('the three callers at once (web route, assistant tool, MCP tool): exactly one signature', async () => {
      const id = await newNote();
      const [web, assistant, mcp] = await Promise.all([
        sign('memberOne', id),
        executeTool('sign_soap_note', { noteId: id }, PRACTICE_A, users.memberTwo).then((s) => JSON.parse(s)),
        mcpSign({ practiceId: PRACTICE_A, userId: users.memberThree, role: 'therapist' }, id),
      ]);
      const newSignatures = [web.body.message === SIGNED, !!assistant.note, !mcp.alreadySigned].filter(Boolean).length;
      const reported = [web.body.alreadySigned === true, assistant.alreadySigned === true, mcp.alreadySigned === true].filter(Boolean).length;
      expect(newSignatures).toBe(1);
      expect(reported).toBe(2);
      expect((await signing(id)).signed).toBe(true);
    });
  });

  // ==================== the assistant and MCP callers ====================

  describe('the assistant tool applies the same rules', () => {
    const tool = async (userKey: string, noteId: number, practiceId = PRACTICE_A) =>
      JSON.parse(await executeTool('sign_soap_note', { noteId }, practiceId, users[userKey]));

    it('first signature, repeat, wrong author and practice denials', async () => {
      const id = await newNote();
      const first = await tool('memberOne', id);
      expect(first).toMatchObject({ success: true, note: { id, signedBy: name('memberOne') } });
      expect(await signing(id)).toMatchObject({ therapist_id: users.memberOne, signature_ip_address: 'blanche', signed: true });

      const before = await row(id);
      const repeat = await tool('memberTwo', id);
      expect(repeat).toMatchObject({ success: true, alreadySigned: true, signedBy: name('memberOne') });
      expect(repeat.note).toBeUndefined();
      expect(await row(id)).toEqual(before);

      const authored = await newNote(users.memberOne);
      const authoredBefore = await row(authored);
      const wrong = await tool('memberTwo', authored);
      expect(wrong.success).toBeUndefined();
      expect(wrong.error).toMatch(/author/i);
      expect(await row(authored)).toEqual(authoredBefore);

      expect((await tool('memberB', authored, PRACTICE_B)).error).toMatch(/not in this practice/i);
      expect((await tool('memberB', MISSING, PRACTICE_B)).error).toMatch(/not found/i);
      expect(await row(authored)).toEqual(authoredBefore);
    });
  });

  describe('the MCP tool applies the same rules', () => {
    const ctx = (userKey: string, practiceId = PRACTICE_A) => ({ practiceId, userId: users[userKey], role: 'therapist' });

    it('first signature, repeat, wrong author and practice denials', async () => {
      const id = await newNote();
      const first = await mcpSign(ctx('memberOne'), id);
      expect(first).toMatchObject({ noteId: id, signedBy: name('memberOne') });
      expect(first.alreadySigned).toBeUndefined();
      expect(await signing(id)).toMatchObject({ therapist_id: users.memberOne, signature_ip_address: 'mcp', signed: true });

      const before = await row(id);
      expect(await mcpSign(ctx('memberTwo'), id)).toMatchObject({ alreadySigned: true, noteId: id, signedBy: name('memberOne') });
      expect(await row(id)).toEqual(before);

      const authored = await newNote(users.memberOne);
      const authoredBefore = await row(authored);
      await expect(mcpSign(ctx('memberTwo'), authored)).rejects.toThrow(/author/);
      await expect(mcpSign(ctx('memberB', PRACTICE_B), authored)).rejects.toThrow(/different practice/);
      await expect(mcpSign(ctx('memberB', PRACTICE_B), MISSING)).rejects.toThrow(/not found/);
      expect(await row(authored)).toEqual(authoredBefore);
    });
  });

  // ==================== a partial row ====================

  describe('a row with signature fields but no signed-at time', () => {
    it('counts as unsigned, as it does everywhere else: the first real signature replaces the stray fields', async () => {
      const id = await newNote();
      await q("UPDATE soap_notes SET therapist_signature = 'data:stray', therapist_signed_name = 'Stray Name' WHERE id = $1", [id]);
      const res = await sign('supervisor', id);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ message: SIGNED, signedBy: name('supervisor') });
      expect(await signing(id)).toMatchObject({
        therapist_id: users.supervisor, therapist_signature: signatureOf('supervisor'), therapist_signed_name: name('supervisor'), signed: true,
      });
    });
  });
});
