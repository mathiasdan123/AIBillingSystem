/**
 * Tenant isolation for server/routes/clinical.ts, against a REAL PostgreSQL
 * (therapybill-qa#10): almost every route here loaded or wrote a treatment
 * plan, goal, objective, intervention, progress note, outcome-measure
 * template/assessment, or assessment schedule by bare ID, with no check that
 * it belonged to the caller's own practice.
 *
 * This seeds two synthetic practices (fake data only -- no real patients, no
 * production database) and exercises the real router end to end: each
 * practice's admin keeps full access to its own clinical records, and is
 * refused for the other's, including by guessing a foreign record's ID.
 * Blocked writes are confirmed to leave the row unchanged by re-reading it
 * from the database afterward, not just by checking the HTTP status.
 *
 * Self-skips unless CLINICAL_DATABASE_URL is set (a local scratch Postgres).
 * The full schema (shared/schema.ts) is generated fresh into the target
 * database and dropped afterward.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Client, Pool } from 'pg';

const DB_URL = process.env.CLINICAL_DATABASE_URL ?? '';
const run = DB_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// getPatient() decrypts PHI fields on read; give it a key so plain fixture
// text round-trips rather than erroring when there is no real ciphertext.
if (!process.env.PHI_ENCRYPTION_KEY) {
  process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
}

let currentUser: { userPracticeId?: number; userRole: string; isPlatformAdmin: boolean };

vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'test-user' }, id: 'test-user', firstName: 'Syn', lastName: 'User' };
    req.userPracticeId = currentUser.userPracticeId;
    req.userRole = currentUser.userRole;
    req.isPlatformAdmin = currentUser.isPlatformAdmin;
    next();
  },
}));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
// Both ../storage (used throughout clinical.ts) and clinical.ts's own direct
// `db` import (for the intervention-ownership join) resolve this same module,
// so mocking it here points the whole route at the scratch database.
vi.mock('../db', async () => {
  const url = process.env.CLINICAL_DATABASE_URL ?? '';
  if (!url) return { db: {} };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  return { db: drizzle(new P({ connectionString: url })) };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'clinical-iso-schema-'));
  execFileSync('npx', ['drizzle-kit', 'generate', '--dialect', 'postgresql', '--schema', 'shared/schema.ts', '--out', out], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
    timeout: 180_000,
  });
  const sqlFile = readdirSync(out).find((f) => f.endsWith('.sql'));
  if (!sqlFile) throw new Error(`drizzle-kit generate produced no SQL in ${out}`);
  const statements = readFileSync(path.join(out, sqlFile), 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
    if (existing.rows[0].n > 0) throw new Error('CLINICAL_DATABASE_URL must point at an empty database');
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

run('clinical routes: tenant isolation against real Postgres', () => {
  let pool: Pool;
  let app: Express;

  // Fixed, obviously-synthetic IDs -- no sequence dependency between tests.
  const PRACTICE_A = 90001; // "victim"
  const PRACTICE_B = 90002; // "attacker" (the caller, in most tests)
  const PATIENT_A = 90001;
  const PATIENT_B = 90002;
  // Matches req.user.id/sub in the mocked isAuthenticated above -- routes use
  // req.user?.id (therapistId, sharedBy), both FKs to users(id).
  const THERAPIST = 'test-user';
  const CPT_CODE_ID = 90001;

  let planA: number, planB: number;
  let goalA: number, goalB: number;
  let objectiveA: number, objectiveB: number;
  let interventionA: number, interventionB: number;
  let templateShared: number; // system-wide (practiceId NULL)
  let templateA: number; // practice A's own
  let assessmentA: number;
  let scheduleA: number;
  let progressNoteA: number;
  let sessionA: number; // belongs to practice A AND patient A
  let sessionAOtherPatient: number; // practice A, but a DIFFERENT patient
  let progressNoteIdCounter = 0;

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  async function insertReturningId(sql: string, params: any[]): Promise<number> {
    const r = await q(`${sql} RETURNING id`, params);
    return r[0].id;
  }

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    await q('INSERT INTO practices (id, name) VALUES ($1, $2), ($3, $4)', [PRACTICE_A, 'Synthetic A', PRACTICE_B, 'Synthetic B']);
    await q('INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8)', [
      PATIENT_A, PRACTICE_A, 'Fake', 'PatientA', PATIENT_B, PRACTICE_B, 'Fake', 'PatientB',
    ]);
    await q('INSERT INTO users (id, first_name, last_name) VALUES ($1, $2, $3)', [THERAPIST, 'Syn', 'Therapist']);
    await q('INSERT INTO cpt_codes (id, code, description) VALUES ($1, $2, $3)', [CPT_CODE_ID, '97110-TEST', 'Synthetic CPT for tests']);

    planA = await insertReturningId(
      'INSERT INTO treatment_plans (patient_id, practice_id, title) VALUES ($1,$2,$3)',
      [PATIENT_A, PRACTICE_A, 'Plan A'],
    );
    planB = await insertReturningId(
      'INSERT INTO treatment_plans (patient_id, practice_id, title) VALUES ($1,$2,$3)',
      [PATIENT_B, PRACTICE_B, 'Plan B'],
    );
    goalA = await insertReturningId(
      'INSERT INTO treatment_goals (treatment_plan_id, patient_id, practice_id, goal_number, description) VALUES ($1,$2,$3,1,$4)',
      [planA, PATIENT_A, PRACTICE_A, 'Goal A'],
    );
    goalB = await insertReturningId(
      'INSERT INTO treatment_goals (treatment_plan_id, patient_id, practice_id, goal_number, description) VALUES ($1,$2,$3,1,$4)',
      [planB, PATIENT_B, PRACTICE_B, 'Goal B'],
    );
    objectiveA = await insertReturningId(
      'INSERT INTO treatment_objectives (goal_id, treatment_plan_id, objective_number, description) VALUES ($1,$2,1,$3)',
      [goalA, planA, 'Objective A'],
    );
    objectiveB = await insertReturningId(
      'INSERT INTO treatment_objectives (goal_id, treatment_plan_id, objective_number, description) VALUES ($1,$2,1,$3)',
      [goalB, planB, 'Objective B'],
    );
    interventionA = await insertReturningId(
      'INSERT INTO treatment_interventions (treatment_plan_id, name) VALUES ($1,$2)',
      [planA, 'Intervention A'],
    );
    interventionB = await insertReturningId(
      'INSERT INTO treatment_interventions (treatment_plan_id, name) VALUES ($1,$2)',
      [planB, 'Intervention B'],
    );
    templateShared = await insertReturningId(
      "INSERT INTO outcome_measure_templates (practice_id, name, questions) VALUES (NULL, $1, '[]'::jsonb)",
      ['Shared Template'],
    );
    templateA = await insertReturningId(
      "INSERT INTO outcome_measure_templates (practice_id, name, questions) VALUES ($1, $2, '[]'::jsonb)",
      [PRACTICE_A, 'A-only Template'],
    );
    assessmentA = await insertReturningId(
      "INSERT INTO patient_assessments (patient_id, practice_id, template_id, responses) VALUES ($1,$2,$3,'[]'::jsonb)",
      [PATIENT_A, PRACTICE_A, templateA],
    );
    scheduleA = await insertReturningId(
      "INSERT INTO assessment_schedules (patient_id, practice_id, template_id, frequency) VALUES ($1,$2,$3,'weekly')",
      [PATIENT_A, PRACTICE_A, templateA],
    );
    sessionA = await insertReturningId(
      'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3, CURRENT_DATE, $4)',
      [PRACTICE_A, PATIENT_A, THERAPIST, CPT_CODE_ID],
    );
    // Same practice as A, but a DIFFERENT patient -- used to prove a session
    // is checked against the TARGET patient, not just the practice.
    const otherPatientSamePractice = await insertReturningId(
      'INSERT INTO patients (practice_id, first_name, last_name) VALUES ($1,$2,$3)',
      [PRACTICE_A, 'Fake', 'OtherPatientA'],
    );
    sessionAOtherPatient = await insertReturningId(
      'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3, CURRENT_DATE, $4)',
      [PRACTICE_A, otherPatientSamePractice, THERAPIST, CPT_CODE_ID],
    );
    progressNoteA = await insertReturningId(
      "INSERT INTO patient_progress_notes (patient_id, practice_id, session_date, therapist_name, summary) VALUES ($1,$2,CURRENT_DATE,'Dr. A','Summary A')",
      [PATIENT_A, PRACTICE_A],
    );

    const { default: clinicalRouter } = await import('../routes/clinical');
    app = express();
    app.use(express.json());
    app.use('/api', clinicalRouter);
  }, 120_000);

  afterAll(async () => {
    if (pool) {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;').catch(() => {});
      await pool.end();
    }
  });

  const asAdminOf = (practiceId: number) => {
    currentUser = { userPracticeId: practiceId, userRole: 'admin', isPlatformAdmin: false };
  };
  const asPlatformAdmin = (practiceId: number) => {
    currentUser = { userPracticeId: practiceId, userRole: 'admin', isPlatformAdmin: true };
  };

  // ==================== TREATMENT PLANS ====================

  describe('treatment plans', () => {
    it("practice A's admin can read, sign and update plan A", async () => {
      asAdminOf(PRACTICE_A);
      expect((await request(app).get(`/api/treatment-plans/${planA}`)).status).toBe(200);
      expect((await request(app).patch(`/api/treatment-plans/${planA}`).send({ title: 'Updated A' })).status).toBe(200);
      const signed = await request(app).post(`/api/treatment-plans/${planA}/therapist-sign`).send({ signature: 'sig' });
      expect(signed.status).toBe(200);
    });

    it("practice B's admin is refused plan A by guessed ID, and the row is unchanged", async () => {
      asAdminOf(PRACTICE_B);
      expect((await request(app).get(`/api/treatment-plans/${planA}`)).status).toBe(404);
      const patch = await request(app).patch(`/api/treatment-plans/${planA}`).send({ title: 'HIJACKED' });
      expect(patch.status).toBe(404);
      const sign = await request(app).post(`/api/treatment-plans/${planA}/patient-sign`).send({ signature: 'x' });
      expect(sign.status).toBe(404);

      const row = (await q('SELECT title, patient_signature FROM treatment_plans WHERE id = $1', [planA]))[0];
      expect(row.title).not.toBe('HIJACKED');
      expect(row.patient_signature).toBeNull();
    });

    it('creating a plan ignores a client-supplied practiceId and is refused for a foreign patientId', async () => {
      asAdminOf(PRACTICE_B);
      const foreignPatient = await request(app).post('/api/treatment-plans').send({
        patientId: PATIENT_A, practiceId: PRACTICE_A, title: 'should not exist',
      });
      expect(foreignPatient.status).toBe(404);

      const ok = await request(app).post('/api/treatment-plans').send({
        patientId: PATIENT_B, practiceId: PRACTICE_A, title: 'B plan', // practiceId in body is attacker-chosen
      });
      expect(ok.status).toBe(201);
      expect(ok.body.practiceId).toBe(PRACTICE_B); // session practice wins, not the body
      await q('DELETE FROM treatment_plans WHERE id = $1', [ok.body.id]);
    });

    it('a platform admin acting as practice B can neither read nor edit plan A', async () => {
      asPlatformAdmin(PRACTICE_B);
      const before = (await q('SELECT title FROM treatment_plans WHERE id = $1', [planA]))[0];
      expect((await request(app).get(`/api/treatment-plans/${planA}`)).status).toBe(404);
      expect((await request(app).patch(`/api/treatment-plans/${planA}`).send({ title: 'Platform edit' })).status).toBe(404);
      const row = (await q('SELECT title FROM treatment_plans WHERE id = $1', [planA]))[0];
      expect(row.title).toBe(before.title);
    });
  });

  // ==================== TREATMENT GOALS ====================

  describe('treatment goals', () => {
    it("practice B cannot list, read, edit or delete practice A's goals, and nothing changes", async () => {
      asAdminOf(PRACTICE_B);
      expect((await request(app).get(`/api/treatment-plans/${planA}/goals`)).status).toBe(404);
      expect((await request(app).get(`/api/goals/${goalA}`)).status).toBe(404);
      expect((await request(app).patch(`/api/goals/${goalA}`).send({ description: 'HIJACKED' })).status).toBe(404);
      expect((await request(app).delete(`/api/goals/${goalA}`)).status).toBe(404);

      const row = (await q('SELECT description FROM treatment_goals WHERE id = $1', [goalA]))[0];
      expect(row).toBeTruthy();
      expect(row.description).not.toBe('HIJACKED');
    });

    it("practice A's admin can list, read and edit its own goal", async () => {
      asAdminOf(PRACTICE_A);
      expect((await request(app).get(`/api/treatment-plans/${planA}/goals`)).status).toBe(200);
      expect((await request(app).get(`/api/goals/${goalA}`)).status).toBe(200);
      expect((await request(app).patch(`/api/goals/${goalA}`).send({ description: 'Goal A v2' })).status).toBe(200);
    });

    it('creating a goal under a foreign plan is refused, and under own plan derives patientId/practiceId from the plan, not the body', async () => {
      asAdminOf(PRACTICE_B);
      const foreign = await request(app).post(`/api/treatment-plans/${planA}/goals`).send({ goalNumber: 2, description: 'x' });
      expect(foreign.status).toBe(404);

      const ok = await request(app).post(`/api/treatment-plans/${planB}/goals`).send({
        goalNumber: 2, description: 'B goal 2', patientId: PATIENT_A, practiceId: PRACTICE_A, // attacker-chosen, must be ignored
      });
      expect(ok.status).toBe(201);
      expect(ok.body.practiceId).toBe(PRACTICE_B);
      expect(ok.body.patientId).toBe(PATIENT_B);
      await q('DELETE FROM treatment_goals WHERE id = $1', [ok.body.id]);
    });
  });

  // ==================== OBJECTIVES ====================

  describe('treatment objectives', () => {
    it("practice B cannot list practice A's objectives, or read/edit/delete one by guessed ID", async () => {
      asAdminOf(PRACTICE_B);
      expect((await request(app).get(`/api/goals/${goalA}/objectives`)).status).toBe(404);
      const patch = await request(app).patch(`/api/objectives/${objectiveA}`).send({ description: 'HIJACKED' });
      expect(patch.status).toBe(404);
      const del = await request(app).delete(`/api/objectives/${objectiveA}`);
      expect(del.status).toBe(404);

      const row = (await q('SELECT description FROM treatment_objectives WHERE id = $1', [objectiveA]))[0];
      expect(row).toBeTruthy();
      expect(row.description).not.toBe('HIJACKED');
    });

    it("practice A's admin can list and edit its own objective, and create a new one under its own goal", async () => {
      asAdminOf(PRACTICE_A);
      expect((await request(app).get(`/api/goals/${goalA}/objectives`)).status).toBe(200);
      expect((await request(app).patch(`/api/objectives/${objectiveA}`).send({ description: 'Objective A v2' })).status).toBe(200);
      const created = await request(app).post(`/api/goals/${goalA}/objectives`).send({ objectiveNumber: 2, description: 'new' });
      expect(created.status).toBe(201);
      await q('DELETE FROM treatment_objectives WHERE id = $1', [created.body.id]);
    });

    it('creating an objective under a foreign goal is refused', async () => {
      asAdminOf(PRACTICE_B);
      const res = await request(app).post(`/api/goals/${goalA}/objectives`).send({ objectiveNumber: 2, description: 'x' });
      expect(res.status).toBe(404);
    });
  });

  // ==================== INTERVENTIONS ====================

  describe('treatment interventions', () => {
    it("practice B cannot list practice A's interventions, or edit/delete one by guessed ID (no practiceId column -- owned via the plan)", async () => {
      asAdminOf(PRACTICE_B);
      expect((await request(app).get(`/api/treatment-plans/${planA}/interventions`)).status).toBe(404);
      const patch = await request(app).patch(`/api/interventions/${interventionA}`).send({ name: 'HIJACKED' });
      expect(patch.status).toBe(404);
      const del = await request(app).delete(`/api/interventions/${interventionA}`);
      expect(del.status).toBe(404);

      const row = (await q('SELECT name FROM treatment_interventions WHERE id = $1', [interventionA]))[0];
      expect(row).toBeTruthy();
      expect(row.name).not.toBe('HIJACKED');
    });

    it("practice A's admin can list, edit and create interventions under its own plan", async () => {
      asAdminOf(PRACTICE_A);
      expect((await request(app).get(`/api/treatment-plans/${planA}/interventions`)).status).toBe(200);
      expect((await request(app).patch(`/api/interventions/${interventionA}`).send({ name: 'Intervention A v2' })).status).toBe(200);
      const created = await request(app).post(`/api/treatment-plans/${planA}/interventions`).send({ name: 'new' });
      expect(created.status).toBe(201);
      await q('DELETE FROM treatment_interventions WHERE id = $1', [created.body.id]);
    });
  });

  // ==================== GOAL PROGRESS NOTES ====================

  describe('goal progress notes', () => {
    it("practice B cannot read or add progress notes on practice A's goal, and nothing is inserted", async () => {
      asAdminOf(PRACTICE_B);
      expect((await request(app).get(`/api/goals/${goalA}/progress`)).status).toBe(404);
      const before = (await q('SELECT count(*)::int AS n FROM goal_progress_notes WHERE goal_id = $1', [goalA]))[0].n;
      const create = await request(app).post(`/api/goals/${goalA}/progress`).send({ notes: 'hijacked note' });
      expect(create.status).toBe(404);
      const after = (await q('SELECT count(*)::int AS n FROM goal_progress_notes WHERE goal_id = $1', [goalA]))[0].n;
      expect(after).toBe(before);
    });

    it("practice A's admin can read and add progress notes on its own goal", async () => {
      asAdminOf(PRACTICE_A);
      expect((await request(app).get(`/api/goals/${goalA}/progress`)).status).toBe(200);
      const create = await request(app).post(`/api/goals/${goalA}/progress`).send({ notes: 'legit note' });
      expect(create.status).toBe(201);
    });
  });

  describe('session progress notes', () => {
    it("practice B cannot list practice A's session's progress notes", async () => {
      asAdminOf(PRACTICE_B);
      expect((await request(app).get(`/api/sessions/${sessionA}/progress-notes`)).status).toBe(404);
    });

    it("practice A's admin can list its own session's progress notes", async () => {
      asAdminOf(PRACTICE_A);
      expect((await request(app).get(`/api/sessions/${sessionA}/progress-notes`)).status).toBe(200);
    });
  });

  // ==================== OUTCOME MEASURE TEMPLATES ====================

  describe('outcome measure templates', () => {
    it('the shared (system-wide) template is listed and readable by both practices', async () => {
      asAdminOf(PRACTICE_A);
      const listA = await request(app).get('/api/outcome-measures/templates');
      expect(listA.body.map((t: any) => t.id)).toContain(templateShared);
      expect((await request(app).get(`/api/outcome-measures/templates/${templateShared}`)).status).toBe(200);

      asAdminOf(PRACTICE_B);
      const listB = await request(app).get('/api/outcome-measures/templates');
      expect(listB.body.map((t: any) => t.id)).toContain(templateShared);
      expect((await request(app).get(`/api/outcome-measures/templates/${templateShared}`)).status).toBe(200);
    });

    it("practice B does not see practice A's own template in the list, and is refused reading or editing it by ID", async () => {
      asAdminOf(PRACTICE_B);
      const list = await request(app).get('/api/outcome-measures/templates');
      expect(list.body.map((t: any) => t.id)).not.toContain(templateA);

      expect((await request(app).get(`/api/outcome-measures/templates/${templateA}`)).status).toBe(404);
      const patch = await request(app).patch(`/api/outcome-measures/templates/${templateA}`).send({ name: 'HIJACKED' });
      expect(patch.status).toBe(404);

      const row = (await q('SELECT name FROM outcome_measure_templates WHERE id = $1', [templateA]))[0];
      expect(row.name).not.toBe('HIJACKED');
    });

    it('a non-platform-admin cannot edit the system-wide template, even their own practice', async () => {
      asAdminOf(PRACTICE_A);
      const patch = await request(app).patch(`/api/outcome-measures/templates/${templateShared}`).send({ name: 'HIJACKED' });
      expect(patch.status).toBe(404);
    });

    it('a platform admin can edit the system-wide template; a non-platform-admin posting systemWide:true is scoped to their own practice instead', async () => {
      asPlatformAdmin(PRACTICE_A);
      expect((await request(app).patch(`/api/outcome-measures/templates/${templateShared}`).send({ name: 'Shared v2' })).status).toBe(200);

      asAdminOf(PRACTICE_B);
      const res = await request(app).post('/api/outcome-measures/templates').send({ name: 'attempted system', systemWide: true, questions: [] });
      expect(res.status).toBe(201);
      expect(res.body.practiceId).toBe(PRACTICE_B); // NOT null -- the attempt was scoped down
      await q('DELETE FROM outcome_measure_templates WHERE id = $1', [res.body.id]);
    });
  });

  // ==================== PATIENT ASSESSMENTS ====================

  describe('patient assessments', () => {
    it("practice B is refused reading practice A's assessment by guessed ID", async () => {
      asAdminOf(PRACTICE_B);
      expect((await request(app).get(`/api/outcome-measures/assessments/${assessmentA}`)).status).toBe(404);
    });

    it("practice A's admin can read its own assessment, and edit it", async () => {
      asAdminOf(PRACTICE_A);
      expect((await request(app).get(`/api/outcome-measures/assessments/${assessmentA}`)).status).toBe(200);
      expect((await request(app).patch(`/api/outcome-measures/assessments/${assessmentA}`).send({ clinicianNotes: 'note' })).status).toBe(200);
    });

    it('creating an assessment for a foreign patient, or against a foreign template, is refused', async () => {
      asAdminOf(PRACTICE_B);
      const foreignPatient = await request(app).post('/api/outcome-measures/assessments').send({
        patientId: PATIENT_A, templateId: templateShared, responses: [],
      });
      expect(foreignPatient.status).toBe(404);

      const foreignTemplate = await request(app).post('/api/outcome-measures/assessments').send({
        patientId: PATIENT_B, templateId: templateA, responses: [],
      });
      expect(foreignTemplate.status).toBe(404);

      const ok = await request(app).post('/api/outcome-measures/assessments').send({
        patientId: PATIENT_B, templateId: templateShared, responses: [], practiceId: PRACTICE_A,
      });
      expect(ok.status).toBe(201);
      expect(ok.body.practiceId).toBe(PRACTICE_B);
      await q('DELETE FROM patient_assessments WHERE id = $1', [ok.body.id]);
    });
  });

  // ==================== ASSESSMENT SCHEDULES ====================

  describe('assessment schedules', () => {
    it("practice B is refused editing or deleting practice A's schedule by guessed ID, and nothing changes", async () => {
      asAdminOf(PRACTICE_B);
      const patch = await request(app).patch(`/api/assessment-schedules/${scheduleA}`).send({ frequency: 'monthly' });
      expect(patch.status).toBe(404);
      const del = await request(app).delete(`/api/assessment-schedules/${scheduleA}`);
      expect(del.status).toBe(404);

      const row = (await q('SELECT frequency FROM assessment_schedules WHERE id = $1', [scheduleA]))[0];
      expect(row).toBeTruthy();
      expect(row.frequency).toBe('weekly');
    });

    it("practice A's admin can edit its own schedule", async () => {
      asAdminOf(PRACTICE_A);
      expect((await request(app).patch(`/api/assessment-schedules/${scheduleA}`).send({ frequency: 'monthly' })).status).toBe(200);
    });

    it('creating a schedule for a foreign patient is refused', async () => {
      asAdminOf(PRACTICE_B);
      const res = await request(app).post('/api/assessment-schedules').send({
        patientId: PATIENT_A, templateId: templateShared, frequency: 'weekly',
      });
      expect(res.status).toBe(404);
    });
  });

  // ==================== PATIENT PROGRESS NOTES ====================

  describe('patient progress notes', () => {
    it("practice B cannot list or create progress notes for practice A's patient", async () => {
      asAdminOf(PRACTICE_B);
      expect((await request(app).get(`/api/patients/${PATIENT_A}/progress-notes`)).status).toBe(404);
      const before = (await q('SELECT count(*)::int AS n FROM patient_progress_notes WHERE patient_id = $1', [PATIENT_A]))[0].n;
      const create = await request(app).post(`/api/patients/${PATIENT_A}/progress-notes`).send({ summary: 'hijacked' });
      expect(create.status).toBe(404);
      const after = (await q('SELECT count(*)::int AS n FROM patient_progress_notes WHERE patient_id = $1', [PATIENT_A]))[0].n;
      expect(after).toBe(before);
    });

    it("practice A's admin can list and create progress notes for its own patient", async () => {
      asAdminOf(PRACTICE_A);
      expect((await request(app).get(`/api/patients/${PATIENT_A}/progress-notes`)).status).toBe(200);
      const create = await request(app).post(`/api/patients/${PATIENT_A}/progress-notes`).send({ summary: 'legit summary' });
      expect(create.status).toBe(200);
    });

    it('a sessionId belonging to a DIFFERENT patient in the same practice is not attached to the new note', async () => {
      asAdminOf(PRACTICE_A);
      const res = await request(app).post(`/api/patients/${PATIENT_A}/progress-notes`).send({
        summary: 'summary', sessionId: sessionAOtherPatient, // same practice, wrong patient
      });
      expect(res.status).toBe(200);
      expect(res.body.sessionId).toBeNull();
    });

    it('a sessionId belonging to a foreign practice is not attached to the new note', async () => {
      const sessionB = await insertReturningId(
        'INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, cpt_code_id) VALUES ($1,$2,$3, CURRENT_DATE, $4)',
        [PRACTICE_B, PATIENT_B, THERAPIST, CPT_CODE_ID],
      );
      asAdminOf(PRACTICE_A);
      const res = await request(app).post(`/api/patients/${PATIENT_A}/progress-notes`).send({
        summary: 'summary', sessionId: sessionB,
      });
      expect(res.status).toBe(200);
      expect(res.body.sessionId).toBeNull();
      await q('DELETE FROM treatment_sessions WHERE id = $1', [sessionB]);
    });

    it("sharing or unsharing practice A's progress note is refused for practice B, and leaves it unshared", async () => {
      asAdminOf(PRACTICE_B);
      const share = await request(app).put(`/api/patients/${PATIENT_A}/progress-notes/${progressNoteA}/share`);
      expect(share.status).toBe(404);
      const row = (await q('SELECT shared_at FROM patient_progress_notes WHERE id = $1', [progressNoteA]))[0];
      expect(row.shared_at).toBeNull();
    });

    it("practice A's admin can share and unshare its own progress note", async () => {
      asAdminOf(PRACTICE_A);
      const share = await request(app).put(`/api/patients/${PATIENT_A}/progress-notes/${progressNoteA}/share`);
      expect(share.status).toBe(200);
      expect(share.body.sharedAt).not.toBeNull();
      const unshare = await request(app).put(`/api/patients/${PATIENT_A}/progress-notes/${progressNoteA}/unshare`);
      expect(unshare.status).toBe(200);
      expect(unshare.body.sharedAt).toBeNull();
    });
  });
});
