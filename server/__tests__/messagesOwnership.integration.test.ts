/**
 * Practice ownership on the staff messaging routes, against a real PostgreSQL
 * with real signed-in sessions (routes/messages.ts):
 *
 *   GET   /api/messages/conversations/:id
 *   POST  /api/messages/conversations
 *   POST  /api/messages/conversations/:id/messages
 *   PATCH /api/messages/conversations/:id/archive
 *
 * and, unchanged but re-checked here, the patient-link routes
 * (/api/public/messages/:token/...).
 *
 * What is real here:
 *  - the messaging router, mounted at the prefix server/routes.ts registers
 *    it under;
 *  - authentication: express-session + passport with the same pass-through
 *    serializers as setupAuth(), the REAL /api/auth/login route (password
 *    login, argon2 hashes) and the REAL isAuthenticated middleware, so the
 *    caller's practice is re-read from the database on every request;
 *  - storage, PHI encryption and the database.
 *
 * What is not (by design):
 *  - the logger and outbound email are mocked;
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, rate limiting) and the other
 *    routers from registerRoutes() are not mounted. That no other route file
 *    declares these paths is checked by a source scan below.
 *
 * Refusals are asserted as a status plus unchanged rows. No test reads
 * another practice's record through the API as an ordinary user; the one
 * platform-admin case asserts a status and an id only. Synthetic data only.
 *
 * Self-skips unless MESSAGING_DATABASE_URL is set (an EMPTY local scratch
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

const DB_URL = process.env.MESSAGING_DATABASE_URL ?? '';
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
  const url = process.env.MESSAGING_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'messaging-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('MESSAGING_DATABASE_URL must point at an empty database');
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

/** The prefix server/routes.ts registers the messaging router under. */
function messagingPrefix(): string {
  const routesTs = readFileSync(path.join(REPO_ROOT, 'server', 'routes.ts'), 'utf8');
  const found = [...routesTs.matchAll(/app\.use\('([^']+)',\s*messagesRouter\)/g)].map((m) => m[1]);
  expect(found, 'messagesRouter registrations in server/routes.ts').toEqual(['/api']);
  return found[0];
}

run('staff messaging routes: practice ownership against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let asTherapistA: request.SuperAgentTest; // practice A, assigned to practice A's conversations
  let asColleagueA: request.SuperAgentTest; // practice A, billing role, assigned to nothing
  let asAdminB: request.SuperAgentTest; // practice B admin
  let asPlatform: request.SuperAgentTest; // platform admin, member of practice B
  let asNoPractice: request.SuperAgentTest; // belongs to no practice

  const PRACTICE_A = 96001;
  const PRACTICE_B = 96002;
  const PATIENT_A = 96001;
  const PATIENT_A_NEW = 96003; // practice A, no conversation yet
  const PATIENT_B = 96002;
  const PATIENT_B_NEW = 96004; // practice B, no conversation yet
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const MISSING_ID = 2_000_000_000;
  const NOT_FOUND = { message: 'Conversation not found' };

  let therapistA: string;
  let therapistB: string;
  let convA: number; // practice A, one unread message from the patient
  let convAArchive: number; // practice A, archived by its own practice below
  let convB: number; // practice B, one unread message from the patient
  let convBArchive: number; // practice B, archived by its own practice below
  let tokenA: string; // patient link of convA
  let tokenB: string; // patient link of convB

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  /** Everything a refused request could have changed, as one comparable value. */
  async function snapshot() {
    return {
      conversations: await q(
        'SELECT id, practice_id, patient_id, therapist_id, status, unread_by_therapist, unread_by_patient, last_message_at, updated_at FROM conversations ORDER BY id',
      ),
      messages: await q('SELECT id, conversation_id, sender_type, read_at, read_by_recipient, deleted_at FROM messages ORDER BY id'),
      notifications: (await q('SELECT count(*)::int AS n FROM message_notifications'))[0].n,
    };
  }
  /** Runs `attempt` and requires that it left every messaging row as it was. */
  async function expectNoChange(attempt: () => Promise<void>) {
    const before = await snapshot();
    await attempt();
    expect(await snapshot()).toEqual(before);
  }
  const conversationRow = async (id: number) => (await q('SELECT * FROM conversations WHERE id = $1', [id]))[0];
  const messageCount = async (id: number) =>
    (await q('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [id]))[0].n as number;

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');

    await q('INSERT INTO practices (id, name) VALUES ($1,$2), ($3,$4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);
    await q(
      'INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8), ($9,$10,$11,$12), ($13,$14,$15,$16)',
      [
        PATIENT_A, PRACTICE_A, 'Fake', 'PatientA', PATIENT_A_NEW, PRACTICE_A, 'Fake', 'PatientANew',
        PATIENT_B, PRACTICE_B, 'Fake', 'PatientB', PATIENT_B_NEW, PRACTICE_B, 'Fake', 'PatientBNew',
      ],
    );

    const passwordHash = await hashPassword(PASSWORD);
    const mkUser = async (email: string, practiceId: number | undefined, role: string) =>
      (await storage.createUserWithPassword({
        email, passwordHash, firstName: 'Syn', lastName: email.split('@')[0], practiceId, role,
      })).id as string;
    therapistA = await mkUser('therapist-a@synthetic.test', PRACTICE_A, 'therapist');
    await mkUser('colleague-a@synthetic.test', PRACTICE_A, 'billing');
    therapistB = await mkUser('admin-b@synthetic.test', PRACTICE_B, 'admin');
    await mkUser('platform-admin@synthetic.test', PRACTICE_B, 'admin');
    await mkUser('no-practice@synthetic.test', undefined, 'therapist');

    const mkConversation = async (practiceId: number, patientId: number, therapistId: string, withPatientMessage: boolean) => {
      const conversation = await storage.createConversation({
        practiceId, patientId, therapistId, subject: 'synthetic subject', status: 'active',
      });
      if (withPatientMessage) {
        await storage.createMessage({
          conversationId: conversation.id, senderId: null, senderType: 'patient', senderName: 'Fake Patient',
          content: 'synthetic patient message', attachments: [], containsPhi: true,
        });
      }
      return conversation as { id: number; patientAccessToken: string };
    };
    const a = await mkConversation(PRACTICE_A, PATIENT_A, therapistA, true);
    const b = await mkConversation(PRACTICE_B, PATIENT_B, therapistB, true);
    convA = a.id; tokenA = a.patientAccessToken;
    convB = b.id; tokenB = b.patientAccessToken;
    convAArchive = (await mkConversation(PRACTICE_A, PATIENT_A, therapistA, false)).id;
    convBArchive = (await mkConversation(PRACTICE_B, PATIENT_B, therapistB, false)).id;

    // The fixtures are what the tests below assume.
    expect((await conversationRow(convA)).unread_by_therapist).toBe(1);
    expect((await conversationRow(convB)).unread_by_therapist).toBe(1);
    expect(tokenA).toBeTruthy();
    expect(tokenB).toBeTruthy();

    const { default: localAuthRoutes } = await import('../routes/localAuth');
    const { default: messagesRouter } = await import('../routes/messages');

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
    app.use(messagingPrefix(), messagesRouter);

    const login = async (email: string) => {
      const agent = request.agent(app);
      const res = await agent.post('/api/auth/login').send({ email, password: PASSWORD });
      expect(res.status, `login ${email}`).toBe(200);
      return agent;
    };
    asTherapistA = await login('therapist-a@synthetic.test');
    asColleagueA = await login('colleague-a@synthetic.test');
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

  it('no other route file declares the staff messaging paths', () => {
    const dir = path.join(REPO_ROOT, 'server', 'routes');
    const declaring = readdirSync(dir)
      .filter((f) => f.endsWith('.ts'))
      .filter((f) => /['"`]\/(api\/)?messages\/(conversations|unread-count|:id)/.test(readFileSync(path.join(dir, f), 'utf8')));
    expect(declaring).toEqual(['messages.ts']);
  });

  it('an unauthenticated request is refused before anything is looked up', async () => {
    await expectNoChange(async () => {
      expect((await request(app).get(`/api/messages/conversations/${convA}`)).status).toBe(401);
      expect((await request(app).post(`/api/messages/conversations/${convA}/messages`).send({ content: 'x' })).status).toBe(401);
      expect((await request(app).patch(`/api/messages/conversations/${convA}/archive`)).status).toBe(401);
    });
  });

  describe("refused: another practice's conversation", () => {
    it('reading it is answered like a missing id and marks nothing read', async () => {
      await expectNoChange(async () => {
        const other = await asAdminB.get(`/api/messages/conversations/${convA}`);
        const missing = await asAdminB.get(`/api/messages/conversations/${MISSING_ID}`);
        expect(other.status).toBe(404);
        expect(other.body).toEqual(NOT_FOUND);
        expect(missing.status).toBe(404);
        expect(missing.body).toEqual(other.body);
      });
      expect((await conversationRow(convA)).unread_by_therapist).toBe(1);
    });

    it('sending into it adds no message and no notification', async () => {
      await expectNoChange(async () => {
        const other = await asAdminB.post(`/api/messages/conversations/${convA}/messages`).send({ content: 'synthetic' });
        const missing = await asAdminB.post(`/api/messages/conversations/${MISSING_ID}/messages`).send({ content: 'synthetic' });
        expect(other.status).toBe(404);
        expect(other.body).toEqual(NOT_FOUND);
        expect(missing.body).toEqual(other.body);
      });
    });

    it('archiving it leaves it active', async () => {
      await expectNoChange(async () => {
        const other = await asAdminB.patch(`/api/messages/conversations/${convA}/archive`);
        const missing = await asAdminB.patch(`/api/messages/conversations/${MISSING_ID}/archive`);
        expect(other.status).toBe(404);
        expect(other.body).toEqual(NOT_FOUND);
        expect(missing.body).toEqual(other.body);
      });
      expect((await conversationRow(convA)).status).toBe('active');
    });

    it('the same holds in the other direction', async () => {
      await expectNoChange(async () => {
        expect((await asTherapistA.get(`/api/messages/conversations/${convB}`)).status).toBe(404);
        expect((await asColleagueA.get(`/api/messages/conversations/${convB}`)).status).toBe(404);
        expect((await asTherapistA.post(`/api/messages/conversations/${convB}/messages`).send({ content: 'synthetic' })).status).toBe(404);
        expect((await asTherapistA.patch(`/api/messages/conversations/${convB}/archive`)).status).toBe(404);
      });
    });

    it('a user who belongs to no practice is refused everywhere', async () => {
      await expectNoChange(async () => {
        for (const id of [convA, convB]) {
          expect((await asNoPractice.get(`/api/messages/conversations/${id}`)).status).toBe(403);
          expect((await asNoPractice.post(`/api/messages/conversations/${id}/messages`).send({ content: 'synthetic' })).status).toBe(403);
          expect((await asNoPractice.patch(`/api/messages/conversations/${id}/archive`)).status).toBe(403);
        }
      });
    });

    it('a malformed id is answered as not found', async () => {
      await expectNoChange(async () => {
        for (const id of ['abc', '0', '-1', '1.5', `${convA}abc`, '99999999999']) {
          expect((await asTherapistA.get(`/api/messages/conversations/${id}`)).status, id).toBe(404);
          expect((await asTherapistA.patch(`/api/messages/conversations/${id}/archive`)).status, id).toBe(404);
        }
      });
    });
  });

  describe('refused: creating a conversation for a patient outside the practice', () => {
    it("another practice's patient is answered like a missing patient and nothing is created", async () => {
      await expectNoChange(async () => {
        const other = await asTherapistA.post('/api/messages/conversations').send({ patientId: PATIENT_B_NEW, initialMessage: 'synthetic' });
        const missing = await asTherapistA.post('/api/messages/conversations').send({ patientId: MISSING_ID, initialMessage: 'synthetic' });
        expect(other.status).toBe(404);
        expect(other.body).toEqual({ message: 'Patient not found' });
        expect(missing.body).toEqual(other.body);
      });
    });

    it('a practice id in the request does not change which practice an ordinary user acts in', async () => {
      await expectNoChange(async () => {
        const res = await asTherapistA
          .post(`/api/messages/conversations?practiceId=${PRACTICE_B}`)
          .send({ patientId: PATIENT_B_NEW, practiceId: PRACTICE_B });
        expect(res.status).toBe(404);
      });
    });

    it('a user who belongs to no practice creates nothing', async () => {
      await expectNoChange(async () => {
        const res = await asNoPractice.post('/api/messages/conversations').send({ patientId: PATIENT_A_NEW });
        expect(res.status).toBeGreaterThanOrEqual(400);
      });
    });
  });

  describe("allowed: the caller's own practice", () => {
    it('any member of the practice can open a conversation, and opening it marks it read', async () => {
      const asColleague = await asColleagueA.get(`/api/messages/conversations/${convA}`);
      expect(asColleague.status).toBe(200);
      expect(asColleague.body.conversation.id).toBe(convA);
      expect(asColleague.body.messages).toHaveLength(1);
      expect((await conversationRow(convA)).unread_by_therapist).toBe(0);

      const asAssigned = await asTherapistA.get(`/api/messages/conversations/${convA}`);
      expect(asAssigned.status).toBe(200);
      expect(asAssigned.body.conversation.patientAccessToken).toBe(tokenA);
    });

    it('sending adds one message and one notification to that conversation only', async () => {
      const before = { a: await messageCount(convA), b: await messageCount(convB) };
      const res = await asTherapistA.post(`/api/messages/conversations/${convA}/messages`).send({ content: 'synthetic reply' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ conversationId: convA, senderType: 'therapist', senderId: therapistA });
      expect(await messageCount(convA)).toBe(before.a + 1);
      expect(await messageCount(convB)).toBe(before.b);
      expect((await conversationRow(convA)).unread_by_patient).toBe(1);
      expect((await conversationRow(convB)).unread_by_patient).toBe(0);
    });

    it('archiving changes only that conversation', async () => {
      const res = await asTherapistA.patch(`/api/messages/conversations/${convAArchive}/archive`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: convAArchive, status: 'archived' });
      expect((await conversationRow(convAArchive)).status).toBe('archived');
      expect((await conversationRow(convBArchive)).status).toBe('active');

      const b = await asAdminB.patch(`/api/messages/conversations/${convBArchive}/archive`);
      expect(b.status).toBe(200);
      expect((await conversationRow(convBArchive)).status).toBe('archived');
    });

    it("creating a conversation for the practice's own patient files it under that practice", async () => {
      const res = await asTherapistA.post('/api/messages/conversations').send({ patientId: PATIENT_A_NEW, initialMessage: 'synthetic first message' });
      expect(res.status).toBe(201);
      expect(res.body.isExisting).toBe(false);
      const row = await conversationRow(res.body.conversation.id);
      expect(row).toMatchObject({ practice_id: PRACTICE_A, patient_id: PATIENT_A_NEW, therapist_id: therapistA, status: 'active' });
      expect(await messageCount(row.id)).toBe(1);
    });

    it('the list and the unread count stay scoped to the practice', async () => {
      const list = await asAdminB.get('/api/messages/conversations');
      expect(list.status).toBe(200);
      expect(list.body.map((c: any) => c.practiceId)).toEqual(list.body.map(() => PRACTICE_B));
      expect(list.body.map((c: any) => c.id)).toContain(convB);
      const count = await asAdminB.get('/api/messages/unread-count');
      expect(count.status).toBe(200);
      expect(typeof count.body.count).toBe('number');
    });
  });

  describe('platform admin', () => {
    it("can open another practice's conversation, as on the other record routes", async () => {
      const res = await asPlatform.get(`/api/messages/conversations/${convAArchive}`);
      expect(res.status).toBe(200);
      expect(res.body.conversation.id).toBe(convAArchive);
    });

    it('cannot start a conversation in a practice the request names: the patient there reads as not found', async () => {
      await expectNoChange(async () => {
        const res = await asPlatform
          .post(`/api/messages/conversations?practiceId=${PRACTICE_A}`)
          .send({ patientId: PATIENT_A_NEW });
        expect(res.status).toBe(404);
      });
    });
  });

  describe('patient-link routes (unchanged)', () => {
    it("a patient's link lists and opens that patient's conversations", async () => {
      const list = await request(app).get(`/api/public/messages/${tokenA}/conversations`);
      expect(list.status).toBe(200);
      expect(list.body.map((c: any) => c.patientId)).toEqual(list.body.map(() => PATIENT_A));
      const open = await request(app).get(`/api/public/messages/${tokenA}/conversations/${convA}`);
      expect(open.status).toBe(200);
      expect(open.body.conversation.id).toBe(convA);
    });

    it("a patient's link does not open or write to another patient's conversation", async () => {
      await expectNoChange(async () => {
        expect((await request(app).get(`/api/public/messages/${tokenA}/conversations/${convB}`)).status).toBe(404);
        expect((await request(app).post(`/api/public/messages/${tokenA}/conversations/${convB}/messages`).send({ content: 'synthetic' })).status).toBe(404);
        expect((await request(app).get('/api/public/messages/not-a-real-token/conversations')).status).toBe(404);
      });
    });

    it("a patient's reply lands in that patient's own conversation", async () => {
      const before = await messageCount(convB);
      const res = await request(app).post(`/api/public/messages/${tokenB}/conversations/${convB}/messages`).send({ content: 'synthetic patient reply' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ conversationId: convB, senderType: 'patient' });
      expect(await messageCount(convB)).toBe(before + 1);
    });
  });
});
