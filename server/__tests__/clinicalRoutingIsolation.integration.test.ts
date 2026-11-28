/**
 * Clinical tenant isolation through the routers IN PRODUCTION REGISTRATION
 * ORDER, against a real PostgreSQL (therapybill-qa#10 follow-up).
 *
 * clinicalTenantIsolation.integration.test.ts mounts routes/clinical.ts
 * alone. In the real app routes/treatment-plans.ts is registered at /api
 * before it, so for the paths both define it is treatment-plans.ts that
 * answers -- and that file had no practice checks at all. This file therefore:
 *
 *  - reads server/routes.ts and mounts patientsRouter, treatmentPlansRouter
 *    and clinicalRouter in the order found there;
 *  - authenticates the way the app does: express-session + passport with the
 *    same pass-through serializers as setupAuth(), the REAL /api/auth/login
 *    route (password login, argon2 hashes), and the REAL isAuthenticated
 *    middleware, which re-reads practice/role from the database per request;
 *  - seeds two synthetic practices (fake data only) and expects every
 *    cross-practice request and every foreign reference to be refused with
 *    the same response a nonexistent ID gets, leaving the database unchanged,
 *    alongside the same-practice requests that must keep working.
 *
 * Not production-identical, by design: the session store is in-memory with a
 * non-secure cookie (supertest speaks plain HTTP); outbound email is mocked;
 * the global audit, MFA, rate-limit and financial-role middleware and the
 * ~85 other routers from registerRoutes() are not mounted.
 *
 * Self-skips unless CLINICAL_ROUTING_DATABASE_URL is set (an EMPTY local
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

const DB_URL = process.env.CLINICAL_ROUTING_DATABASE_URL ?? '';
const run = DB_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');

if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
// Deterministic allowlist for this file rather than the real default.
process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@synthetic.test';

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
// No outbound email from the login / patients routers.
vi.mock('../email', () => ({
  sendPasswordResetEmail: vi.fn(),
  sendEmailVerificationEmail: vi.fn(),
  sendSecurityAlertEmail: vi.fn(),
}));
vi.mock('../services/emailService', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
// storage/*, the routers and replitAuth all resolve this same module, so the
// whole request path runs against the scratch database.
vi.mock('../db', async () => {
  const url = process.env.CLINICAL_ROUTING_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'clinical-routing-schema-'));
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
    if (existing.rows[0].n > 0) throw new Error('CLINICAL_ROUTING_DATABASE_URL must point at an empty database');
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

/** The order server/routes.ts registers the three routers this file mounts. */
function registrationOrder(): Array<{ prefix: string; name: string }> {
  const routesTs = readFileSync(path.join(REPO_ROOT, 'server', 'routes.ts'), 'utf8');
  const re = /app\.use\('([^']+)',\s*(patientsRouter|treatmentPlansRouter|clinicalRouter)\)/g;
  const found: Array<{ prefix: string; name: string }> = [];
  for (let m = re.exec(routesTs); m; m = re.exec(routesTs)) found.push({ prefix: m[1], name: m[2] });
  return found;
}

run('clinical routes in registration order: tenant isolation against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let asA: request.SuperAgentTest; // admin of practice A
  let asB: request.SuperAgentTest; // admin of practice B
  let asPlatform: request.SuperAgentTest; // platform admin, a member of practice B

  const PRACTICE_A = 91001;
  const PRACTICE_B = 91002;
  const PATIENT_A = 91001;
  const PATIENT_A2 = 91003; // practice A, a different patient
  const PATIENT_B = 91002;
  const CPT_CODE_ID = 91001;
  const MISSING = 99999999; // an ID that exists nowhere
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';

  let userA: string;
  let planA: number, planA2: number, planB: number;
  let goalA: number, goalA2: number, goalB: number;
  let objectiveA: number;
  let interventionA: number;
  let sessionA: number, sessionA2: number, sessionB: number;
  let soapA: number, soapB: number;
  let templateShared: number, templateA: number, templateB: number;
  let assessmentA: number, scheduleA: number;

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  async function insertId(sql: string, params: any[]): Promise<number> {
    return (await q(`${sql} RETURNING id`, params))[0].id;
  }
  /** Every row of every table these routes can write, for before/after comparison. */
  async function snapshot() {
    const tables = [
      'treatment_plans', 'treatment_goals', 'treatment_objectives', 'treatment_interventions',
      'goal_progress_notes', 'soap_note_goal_progress', 'patient_assessments', 'assessment_schedules',
    ];
    const out: Record<string, any[]> = {};
    for (const t of tables) out[t] = await q(`SELECT * FROM ${t} ORDER BY id`);
    return out;
  }
  /** Refused exactly as a nonexistent ID is: same status, same body. */
  async function expectRefusedLikeMissing(
    agent: request.SuperAgentTest,
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    foreignPath: string,
    missingPath: string,
    body?: any,
  ) {
    const foreign = await (agent as any)[method](foreignPath).send(body);
    const missing = await (agent as any)[method](missingPath).send(body);
    expect(foreign.status, `${method.toUpperCase()} ${foreignPath}`).toBe(404);
    expect(missing.status, `${method.toUpperCase()} ${missingPath}`).toBe(404);
    expect(foreign.body).toEqual(missing.body);
  }

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    const { storage } = await import('../storage');
    const { hashPassword } = await import('../services/passwordService');

    await q('INSERT INTO practices (id, name) VALUES ($1,$2), ($3,$4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);
    await q(
      'INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8), ($9,$10,$11,$12)',
      [PATIENT_A, PRACTICE_A, 'Fake', 'PatientA', PATIENT_A2, PRACTICE_A, 'Fake', 'PatientA2', PATIENT_B, PRACTICE_B, 'Fake', 'PatientB'],
    );
    await q('INSERT INTO cpt_codes (id, code, description) VALUES ($1,$2,$3)', [CPT_CODE_ID, '97110-SYN', 'Synthetic CPT']);

    const passwordHash = await hashPassword(PASSWORD);
    const mkUser = async (email: string, practiceId: number) =>
      (await storage.createUserWithPassword({ email, passwordHash, firstName: 'Syn', lastName: 'User', practiceId, role: 'admin' })).id;
    userA = await mkUser('admin-a@synthetic.test', PRACTICE_A);
    const userB = await mkUser('admin-b@synthetic.test', PRACTICE_B);
    await mkUser('platform-admin@synthetic.test', PRACTICE_B);

    const plan = (patientId: number, practiceId: number, title: string) =>
      insertId('INSERT INTO treatment_plans (patient_id, practice_id, title) VALUES ($1,$2,$3)', [patientId, practiceId, title]);
    planA = await plan(PATIENT_A, PRACTICE_A, 'Plan A');
    planA2 = await plan(PATIENT_A2, PRACTICE_A, 'Plan A2');
    planB = await plan(PATIENT_B, PRACTICE_B, 'Plan B');

    const goal = (planId: number, patientId: number, practiceId: number, d: string) =>
      insertId(
        'INSERT INTO treatment_goals (treatment_plan_id, patient_id, practice_id, goal_number, description) VALUES ($1,$2,$3,1,$4)',
        [planId, patientId, practiceId, d],
      );
    goalA = await goal(planA, PATIENT_A, PRACTICE_A, 'Goal A');
    goalA2 = await goal(planA2, PATIENT_A2, PRACTICE_A, 'Goal A2');
    goalB = await goal(planB, PATIENT_B, PRACTICE_B, 'Goal B');

    objectiveA = await insertId(
      'INSERT INTO treatment_objectives (goal_id, treatment_plan_id, objective_number, description) VALUES ($1,$2,1,$3)',
      [goalA, planA, 'Objective A'],
    );
    interventionA = await insertId('INSERT INTO treatment_interventions (treatment_plan_id, name) VALUES ($1,$2)', [planA, 'Intervention A']);

    const sess = (practiceId: number, patientId: number, therapist: string) =>
      insertId(
        'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3,CURRENT_DATE,$4)',
        [practiceId, patientId, therapist, CPT_CODE_ID],
      );
    sessionA = await sess(PRACTICE_A, PATIENT_A, userA);
    sessionA2 = await sess(PRACTICE_A, PATIENT_A2, userA);
    sessionB = await sess(PRACTICE_B, PATIENT_B, userB);

    const soap = async (sessionId: number) =>
      (await storage.createSoapNote({
        sessionId, subjective: 'synthetic', objective: 'synthetic', assessment: 'synthetic', plan: 'synthetic',
      } as any)).id;
    soapA = await soap(sessionA);
    soapB = await soap(sessionB);

    const tpl = (practiceId: number | null, name: string) =>
      insertId("INSERT INTO outcome_measure_templates (practice_id, name, questions) VALUES ($1,$2,'[]'::jsonb)", [practiceId, name]);
    templateShared = await tpl(null, 'Shared Template');
    templateA = await tpl(PRACTICE_A, 'A-only Template');
    templateB = await tpl(PRACTICE_B, 'B-only Template');

    assessmentA = await insertId(
      "INSERT INTO patient_assessments (patient_id, practice_id, template_id, responses) VALUES ($1,$2,$3,'[]'::jsonb)",
      [PATIENT_A, PRACTICE_A, templateA],
    );
    scheduleA = await insertId(
      "INSERT INTO assessment_schedules (patient_id, practice_id, template_id, frequency) VALUES ($1,$2,$3,'weekly')",
      [PATIENT_A, PRACTICE_A, templateA],
    );

    // ---- the app: setupAuth()'s session/passport wiring, the real login
    // route, then the routers in the order server/routes.ts registers them.
    const { default: localAuthRoutes } = await import('../routes/localAuth');
    const routers: Record<string, any> = {
      patientsRouter: (await import('../routes/patients')).default,
      treatmentPlansRouter: (await import('../routes/treatment-plans')).default,
      clinicalRouter: (await import('../routes/clinical')).default,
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
    asA = await login('admin-a@synthetic.test');
    asB = await login('admin-b@synthetic.test');
    asPlatform = await login('platform-admin@synthetic.test');
  }, 180_000);

  afterAll(async () => {
    if (pool) {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;').catch(() => {});
      await pool.end();
    }
  });

  // ==================== REGISTRATION ORDER ====================

  describe('registration order', () => {
    it('mounts the three routers in the order server/routes.ts registers them', () => {
      expect(registrationOrder()).toEqual([
        { prefix: '/api/patients', name: 'patientsRouter' },
        { prefix: '/api', name: 'treatmentPlansRouter' },
        { prefix: '/api', name: 'clinicalRouter' },
      ]);
    });

    it('an unauthenticated request is refused before any record is looked up', async () => {
      expect((await request(app).get(`/api/treatment-plans/${planA}`)).status).toBe(401);
      expect((await request(app).put(`/api/treatment-plans/${planA}`).send({ title: 'x' })).status).toBe(401);
    });

    it('POST /treatment-plans/:id/goals is answered by treatment-plans.ts (it numbers the goal itself)', async () => {
      // Only the treatment-plans.ts handler fills in goalNumber; goal_number
      // is NOT NULL, so this request can only succeed through that handler.
      const res = await asA.post(`/api/treatment-plans/${planA}/goals`).send({ description: 'numbered by the server' });
      expect(res.status).toBe(201);
      expect(res.body.goalNumber).toBe(2);
      expect(res.body.practiceId).toBe(PRACTICE_A);
      expect(res.body.patientId).toBe(PATIENT_A);
      expect((await asA.delete(`/api/treatment-plans/${planA}/goals/${res.body.id}`)).status).toBe(200);
      expect(await q('SELECT id FROM treatment_goals WHERE id = $1', [res.body.id])).toHaveLength(0);
    });
  });

  // ==================== EFFECTIVE TREATMENT-PLAN ROUTES ====================

  describe('treatment-plan, goal and progress routes', () => {
    it('another practice is refused on every route exactly as for a nonexistent ID, and nothing changes', async () => {
      const before = await snapshot();
      const P = `/api/treatment-plans/${planA}`;
      const M = `/api/treatment-plans/${MISSING}`;

      await expectRefusedLikeMissing(asB, 'get', P, M);
      await expectRefusedLikeMissing(asB, 'put', P, M, { title: 'changed by another practice' });
      await expectRefusedLikeMissing(asB, 'get', `${P}/goals`, `${M}/goals`);
      await expectRefusedLikeMissing(asB, 'post', `${P}/goals`, `${M}/goals`, { description: 'x' });
      await expectRefusedLikeMissing(asB, 'put', `${P}/goals/${goalA}`, `${M}/goals/${goalA}`, { description: 'x' });
      await expectRefusedLikeMissing(asB, 'delete', `${P}/goals/${goalA}`, `${M}/goals/${goalA}`);
      await expectRefusedLikeMissing(asB, 'get', `${P}/goals/${goalA}/progress`, `${M}/goals/${goalA}/progress`);
      await expectRefusedLikeMissing(asB, 'post', `${P}/goals/${goalA}/progress`, `${M}/goals/${goalA}/progress`, { notes: 'x', progressRating: 9 });
      await expectRefusedLikeMissing(asB, 'get', `${P}/progress-summary`, `${M}/progress-summary`);
      await expectRefusedLikeMissing(asB, 'get', `${P}/goals/${goalA}/soap-progress`, `${M}/goals/${goalA}/soap-progress`);

      expect(await snapshot()).toEqual(before);
    });

    it("a goal ID is honoured only under its own plan, even from the caller's own plan", async () => {
      const before = await snapshot();
      const own = `/api/treatment-plans/${planB}/goals`;

      // Practice B's own plan in the URL, practice A's goal ID.
      await expectRefusedLikeMissing(asB, 'put', `${own}/${goalA}`, `${own}/${MISSING}`, { description: 'x' });
      await expectRefusedLikeMissing(asB, 'delete', `${own}/${goalA}`, `${own}/${MISSING}`);
      await expectRefusedLikeMissing(asB, 'get', `${own}/${goalA}/progress`, `${own}/${MISSING}/progress`);
      await expectRefusedLikeMissing(asB, 'post', `${own}/${goalA}/progress`, `${own}/${MISSING}/progress`, { notes: 'x', progressRating: 9 });
      await expectRefusedLikeMissing(asB, 'get', `${own}/${goalA}/soap-progress`, `${own}/${MISSING}/soap-progress`);

      // Same practice, but the goal belongs to a different plan (and patient).
      const ownA = `/api/treatment-plans/${planA}/goals`;
      await expectRefusedLikeMissing(asA, 'put', `${ownA}/${goalA2}`, `${ownA}/${MISSING}`, { description: 'x' });
      await expectRefusedLikeMissing(asA, 'delete', `${ownA}/${goalA2}`, `${ownA}/${MISSING}`);

      expect(await snapshot()).toEqual(before);
    });

    it('the owning practice keeps full access to its plan, goals and progress', async () => {
      const P = `/api/treatment-plans/${planA}`;

      const plan = await asA.get(P);
      expect(plan.status).toBe(200);
      expect(plan.body.plan.id).toBe(planA);
      expect(plan.body.goals.map((g: any) => g.id)).toEqual([goalA]);

      const put = await asA.put(P).send({ title: 'Plan A (edited)' });
      expect(put.status).toBe(200);
      expect(put.body.title).toBe('Plan A (edited)');

      const goals = await asA.get(`${P}/goals`);
      expect(goals.status).toBe(200);
      expect(goals.body.map((g: any) => g.id)).toEqual([goalA]);

      const putGoal = await asA.put(`${P}/goals/${goalA}`).send({ description: 'Goal A (edited)' });
      expect(putGoal.status).toBe(200);
      expect(putGoal.body.description).toBe('Goal A (edited)');

      const note = await asA.post(`${P}/goals/${goalA}/progress`).send({ notes: 'own note', sessionId: sessionA });
      expect(note.status).toBe(201);
      expect(note.body.goalId).toBe(goalA);
      expect(note.body.sessionId).toBe(sessionA);
      expect(note.body.therapistId).toBe(userA);

      const notes = await asA.get(`${P}/goals/${goalA}/progress`);
      expect(notes.status).toBe(200);
      expect(notes.body.map((n: any) => n.id)).toContain(note.body.id);

      const summary = await asA.get(`${P}/progress-summary`);
      expect(summary.status).toBe(200);
      expect(summary.body.totalGoals).toBe(1);

      expect((await asA.get(`${P}/goals/${goalA}/soap-progress`)).status).toBe(200);
    });

    it("a goal's plan cannot be changed through the update body", async () => {
      for (const target of [planB, planA2]) {
        const res = await asA.put(`/api/treatment-plans/${planA}/goals/${goalA}`).send({ treatmentPlanId: target, targetDate: null });
        expect(res.status).toBe(200);
      }
      const row = (await q('SELECT treatment_plan_id, patient_id, practice_id FROM treatment_goals WHERE id = $1', [goalA]))[0];
      expect(row).toEqual({ treatment_plan_id: planA, patient_id: PATIENT_A, practice_id: PRACTICE_A });
    });

    it("a progress note's session must be the goal's own patient's session", async () => {
      const before = await snapshot();
      const path = `/api/treatment-plans/${planA}/goals/${goalA}/progress`;
      const refusals = [sessionB, sessionA2, MISSING];
      const bodies = [];
      for (const sessionId of refusals) {
        const res = await asA.post(path).send({ notes: 'x', sessionId });
        expect(res.status).toBe(404);
        bodies.push(res.body);
      }
      expect(bodies[0]).toEqual(bodies[2]); // another practice's session == nonexistent
      expect(bodies[1]).toEqual(bodies[2]); // another patient's session == nonexistent
      expect(await snapshot()).toEqual(before);
    });

    it("a plan cannot be created for another practice's patient; for an own patient it lands in that patient's practice", async () => {
      const before = await snapshot();
      const refused = await asB.post(`/api/patients/${PATIENT_A}/treatment-plans`).send({ title: 'x', practiceId: PRACTICE_B });
      expect(refused.status).toBe(404);
      expect(await snapshot()).toEqual(before);

      const ok = await asA.post(`/api/patients/${PATIENT_A}/treatment-plans`).send({ title: 'own plan', practiceId: PRACTICE_B });
      expect(ok.status).toBe(201);
      expect(ok.body.practiceId).toBe(PRACTICE_A);
      expect(ok.body.patientId).toBe(PATIENT_A);
      await q('DELETE FROM treatment_plans WHERE id = $1', [ok.body.id]);
    });

    it("a platform admin keeps cross-practice access, and what it creates stays in the patient's own practice", async () => {
      expect((await asPlatform.get(`/api/treatment-plans/${planA}`)).status).toBe(200);
      expect((await asPlatform.get(`/api/treatment-plans/${planA}/goals/${goalA}/progress`)).status).toBe(200);

      const created = await asPlatform.post(`/api/patients/${PATIENT_A}/treatment-plans`).send({ title: 'by platform admin' });
      expect(created.status).toBe(201);
      expect(created.body.practiceId).toBe(PRACTICE_A); // not the admin's own practice B
      await q('DELETE FROM treatment_plans WHERE id = $1', [created.body.id]);
    });
  });

  // ==================== SOAP NOTE <-> GOAL LINKS ====================

  describe('SOAP note goal-progress links', () => {
    it("another practice's SOAP note is refused exactly as a nonexistent one, and nothing changes", async () => {
      const before = await snapshot();
      const body = { goalProgressEntries: [{ goalId: goalB, progressPercentage: 50 }] };
      await expectRefusedLikeMissing(asB, 'get', `/api/soap-notes/${soapA}/goal-progress`, `/api/soap-notes/${MISSING}/goal-progress`);
      await expectRefusedLikeMissing(asB, 'post', `/api/soap-notes/${soapA}/goal-progress`, `/api/soap-notes/${MISSING}/goal-progress`, body);
      expect(await snapshot()).toEqual(before);
    });

    it("a link is refused unless every goal is the note's own patient's, and a refused request writes nothing", async () => {
      const before = await snapshot();
      const path = `/api/soap-notes/${soapA}/goal-progress`;
      const refused = [
        [{ goalId: goalB, progressPercentage: 50 }], // another practice's goal
        [{ goalId: goalA2, progressPercentage: 50 }], // same practice, another patient's goal
        [{ goalId: MISSING, progressPercentage: 50 }], // nonexistent goal
        [{ goalId: goalA, progressPercentage: 50 }, { goalId: goalB, progressPercentage: 50 }], // one bad entry refuses all
      ];
      const bodies = [];
      for (const goalProgressEntries of refused) {
        const res = await asA.post(path).send({ goalProgressEntries });
        expect(res.status).toBe(404);
        bodies.push(res.body);
      }
      for (const b of bodies) expect(b).toEqual(bodies[2]);
      expect(await snapshot()).toEqual(before);
    });

    it('the owning practice can link its own goal and read the links back', async () => {
      const res = await asA.post(`/api/soap-notes/${soapA}/goal-progress`).send({
        goalProgressEntries: [{ goalId: goalA, progressNote: 'own link', progressPercentage: 40 }],
      });
      expect(res.status).toBe(201);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].goalId).toBe(goalA);

      const list = await asA.get(`/api/soap-notes/${soapA}/goal-progress`);
      expect(list.status).toBe(200);
      expect(list.body.map((e: any) => e.id)).toContain(res.body[0].id);
      void soapB;
    });
  });

  // ==================== LINKED RECORDS (clinical.ts) ====================

  describe('goals, objectives and interventions keep their parents', () => {
    it("PATCH /goals/:id cannot move a goal to another plan", async () => {
      for (const target of [planB, planA2]) {
        expect((await asA.patch(`/api/goals/${goalA}`).send({ treatmentPlanId: target, targetDate: null })).status).toBe(200);
      }
      expect((await q('SELECT treatment_plan_id FROM treatment_goals WHERE id = $1', [goalA]))[0].treatment_plan_id).toBe(planA);
    });

    it('PATCH /objectives/:id cannot move an objective to another goal or plan, and still edits it', async () => {
      for (const body of [{ goalId: goalB, treatmentPlanId: planB }, { goalId: goalA2, treatmentPlanId: planA2 }]) {
        const res = await asA.patch(`/api/objectives/${objectiveA}`).send({ ...body, description: 'Objective A (edited)' });
        expect(res.status).toBe(200);
      }
      const row = (await q('SELECT goal_id, treatment_plan_id, description FROM treatment_objectives WHERE id = $1', [objectiveA]))[0];
      expect(row).toEqual({ goal_id: goalA, treatment_plan_id: planA, description: 'Objective A (edited)' });
    });

    it("an intervention may link only to a goal of its own plan, on create and on update", async () => {
      const before = await snapshot();
      const createPath = `/api/treatment-plans/${planA}/interventions`;
      const bodies = [];
      for (const goalId of [goalB, goalA2, MISSING]) {
        const res = await asA.post(createPath).send({ name: 'x', goalId });
        expect(res.status).toBe(404);
        bodies.push(res.body);
        const patch = await asA.patch(`/api/interventions/${interventionA}`).send({ goalId });
        expect(patch.status).toBe(404);
        expect(patch.body).toEqual(res.body);
      }
      expect(bodies[0]).toEqual(bodies[2]);
      expect(bodies[1]).toEqual(bodies[2]);
      expect(await snapshot()).toEqual(before);

      const created = await asA.post(createPath).send({ name: 'linked', goalId: goalA });
      expect(created.status).toBe(201);
      expect(created.body.goalId).toBe(goalA);
      await q('DELETE FROM treatment_interventions WHERE id = $1', [created.body.id]);

      const linked = await asA.patch(`/api/interventions/${interventionA}`).send({ goalId: goalA, treatmentPlanId: planB });
      expect(linked.status).toBe(200);
      let row = (await q('SELECT treatment_plan_id, goal_id FROM treatment_interventions WHERE id = $1', [interventionA]))[0];
      expect(row).toEqual({ treatment_plan_id: planA, goal_id: goalA }); // plan unchanged, goal linked

      expect((await asA.patch(`/api/interventions/${interventionA}`).send({ goalId: null })).status).toBe(200);
      row = (await q('SELECT treatment_plan_id, goal_id FROM treatment_interventions WHERE id = $1', [interventionA]))[0];
      expect(row).toEqual({ treatment_plan_id: planA, goal_id: null });
    });

    it("POST /goals/:goalId/progress accepts only the goal's own patient's session", async () => {
      const before = await snapshot();
      const bodies = [];
      for (const sessionId of [sessionB, sessionA2, MISSING]) {
        const res = await asA.post(`/api/goals/${goalA}/progress`).send({ notes: 'x', sessionId });
        expect(res.status).toBe(404);
        bodies.push(res.body);
      }
      expect(bodies[0]).toEqual(bodies[2]);
      expect(bodies[1]).toEqual(bodies[2]);
      expect(await snapshot()).toEqual(before);

      const ok = await asA.post(`/api/goals/${goalA}/progress`).send({ notes: 'own session', sessionId: sessionA });
      expect(ok.status).toBe(201);
      expect(ok.body.sessionId).toBe(sessionA);
      expect((await asA.post(`/api/goals/${goalA}/progress`).send({ notes: 'no session' })).status).toBe(201);
    });
  });

  describe('assessments and schedules keep their template, session and plan in-practice', () => {
    const responses = [{ questionId: 1, value: 2 }];

    it('creating an assessment refuses a foreign template, session or plan, and writes nothing', async () => {
      const before = await snapshot();
      const base = { patientId: PATIENT_A, templateId: templateShared, responses };
      const refused: Array<[any, any]> = [
        [{ ...base, templateId: templateB }, { ...base, templateId: MISSING }],
        [{ ...base, sessionId: sessionB }, { ...base, sessionId: MISSING }],
        [{ ...base, sessionId: sessionA2 }, { ...base, sessionId: MISSING }],
        [{ ...base, treatmentPlanId: planB }, { ...base, treatmentPlanId: MISSING }],
        [{ ...base, treatmentPlanId: planA2 }, { ...base, treatmentPlanId: MISSING }],
      ];
      for (const [foreign, missing] of refused) {
        const f = await asA.post('/api/outcome-measures/assessments').send(foreign);
        const m = await asA.post('/api/outcome-measures/assessments').send(missing);
        expect(f.status).toBe(404);
        expect(f.body).toEqual(m.body);
      }
      expect(await snapshot()).toEqual(before);
    });

    it('an assessment with its own session and plan, on the shared template, is created in the patient\'s practice', async () => {
      const res = await asA.post('/api/outcome-measures/assessments').send({
        patientId: PATIENT_A, templateId: templateShared, responses, sessionId: sessionA, treatmentPlanId: planA, practiceId: PRACTICE_B,
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ practiceId: PRACTICE_A, patientId: PATIENT_A, templateId: templateShared, sessionId: sessionA, treatmentPlanId: planA });
      await q('DELETE FROM patient_assessments WHERE id = $1', [res.body.id]);
    });

    it("updating an assessment cannot change its template, and accepts only its own patient's session or plan", async () => {
      const swap = await asA.patch(`/api/outcome-measures/assessments/${assessmentA}`).send({ templateId: templateB, notes: 'edited' });
      expect(swap.status).toBe(200);
      expect((await q('SELECT template_id FROM patient_assessments WHERE id = $1', [assessmentA]))[0].template_id).toBe(templateA);

      const before = await snapshot();
      for (const body of [{ sessionId: sessionB }, { sessionId: sessionA2 }, { treatmentPlanId: planB }, { treatmentPlanId: planA2 }]) {
        const key = Object.keys(body)[0];
        const f = await asA.patch(`/api/outcome-measures/assessments/${assessmentA}`).send(body);
        const m = await asA.patch(`/api/outcome-measures/assessments/${assessmentA}`).send({ [key]: MISSING });
        expect(f.status).toBe(404);
        expect(f.body).toEqual(m.body);
      }
      expect(await snapshot()).toEqual(before);

      const ok = await asA.patch(`/api/outcome-measures/assessments/${assessmentA}`).send({ sessionId: sessionA, treatmentPlanId: planA });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ sessionId: sessionA, treatmentPlanId: planA, templateId: templateA });
    });

    it('reading an assessment returns its template only when its practice may use that template', async () => {
      const own = await asA.get(`/api/outcome-measures/assessments/${assessmentA}`);
      expect(own.status).toBe(200);
      expect(own.body.template.id).toBe(templateA);

      // A row whose stored template is not one its practice may use (as
      // older data could be): the assessment is returned, the template is not.
      const legacy = await insertId(
        "INSERT INTO patient_assessments (patient_id, practice_id, template_id, responses) VALUES ($1,$2,$3,'[]'::jsonb)",
        [PATIENT_B, PRACTICE_B, templateA],
      );
      const res = await asB.get(`/api/outcome-measures/assessments/${legacy}`);
      expect(res.status).toBe(200);
      expect(res.body.assessment.id).toBe(legacy);
      expect(res.body.template).toBeNull();
      await q('DELETE FROM patient_assessments WHERE id = $1', [legacy]);
    });

    it("a schedule's template can change only to one its practice may use", async () => {
      const before = await snapshot();
      const f = await asA.patch(`/api/assessment-schedules/${scheduleA}`).send({ templateId: templateB });
      const m = await asA.patch(`/api/assessment-schedules/${scheduleA}`).send({ templateId: MISSING });
      expect(f.status).toBe(404);
      expect(f.body).toEqual(m.body);
      const created = await asA.post('/api/assessment-schedules').send({ patientId: PATIENT_A, templateId: templateB, frequency: 'weekly' });
      expect(created.status).toBe(404);
      expect(await snapshot()).toEqual(before);

      const shared = await asA.patch(`/api/assessment-schedules/${scheduleA}`).send({ templateId: templateShared });
      expect(shared.status).toBe(200);
      expect(shared.body.templateId).toBe(templateShared);
      const own = await asA.patch(`/api/assessment-schedules/${scheduleA}`).send({ templateId: templateA, frequency: 'monthly' });
      expect(own.status).toBe(200);
      expect(own.body).toMatchObject({ templateId: templateA, frequency: 'monthly', practiceId: PRACTICE_A });
    });

    it("a platform admin's assessment for another practice's patient is bound to that patient's practice and templates", async () => {
      const before = await snapshot();
      // The admin's own practice (B) template is not one practice A may use.
      const refused = await asPlatform.post('/api/outcome-measures/assessments').send({ patientId: PATIENT_A, templateId: templateB, responses });
      expect(refused.status).toBe(404);
      expect(await snapshot()).toEqual(before);

      const ok = await asPlatform.post('/api/outcome-measures/assessments').send({ patientId: PATIENT_A, templateId: templateShared, responses });
      expect(ok.status).toBe(201);
      expect(ok.body.practiceId).toBe(PRACTICE_A);
      await q('DELETE FROM patient_assessments WHERE id = $1', [ok.body.id]);
    });
  });
});
