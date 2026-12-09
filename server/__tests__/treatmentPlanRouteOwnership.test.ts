/**
 * Practice ownership on the treatment-plan / goal / progress routes and on
 * linked clinical records, with the two routers mounted in the order
 * server/routes.ts registers them (therapybill-qa#10 follow-up).
 *
 * routes/treatment-plans.ts is registered before routes/clinical.ts, so for
 * the paths both define it is the treatment-plans.ts handler that answers.
 * Mounting clinical.ts alone (as its own tests do) never exercises it.
 *
 * Storage, the database and isAuthenticated are MOCKED here so this runs
 * under plain `npm test`; identity is injected per test. The same behaviour
 * against real PostgreSQL, real sessions and the real isAuthenticated is in
 * clinicalRoutingIsolation.integration.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';

const { mockStorage, dbRow, writeGoalLinks } = vi.hoisted(() => {
  const names = [
    'getPatient', 'getPatientTreatmentPlans', 'createTreatmentPlan',
    'getTreatmentPlan', 'getTreatmentPlanWithDetails', 'updateTreatmentPlan',
    'getTreatmentGoals', 'getTreatmentGoal', 'createTreatmentGoal', 'updateTreatmentGoal', 'deleteTreatmentGoal',
    'getTreatmentObjective', 'updateTreatmentObjective',
    'createTreatmentIntervention', 'updateTreatmentIntervention',
    'createGoalProgressNote', 'getGoalProgressNotes',
    'getSoapNote', 'getTreatmentSession', 'createSoapNoteGoalProgress',
    'getSoapNoteGoalProgressBySoapNote', 'getSoapNoteGoalProgressByGoal', 'getSoapNoteGoalProgressByGoalWithDetails',
    'getOutcomeMeasureTemplate', 'getPatientAssessment', 'updatePatientAssessment', 'createPatientAssessment',
    'getAssessmentSchedule', 'updateAssessmentSchedule', 'createAssessmentSchedule',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return { mockStorage, dbRow: { value: undefined as any }, writeGoalLinks: vi.fn() };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
// clinical.ts resolves an intervention's owning plan with one direct join.
vi.mock('../db', () => {
  const chain: any = {};
  chain.select = () => chain;
  chain.from = () => chain;
  chain.innerJoin = () => chain;
  chain.where = () => Promise.resolve(dbRow.value ? [dbRow.value] : []);
  return { db: chain };
});
// The goal-link route writes all links of a request in one transaction
// through this service function; the rest of the module stays real.
vi.mock('../services/soapSaveService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/soapSaveService')>()),
  writeGoalLinks,
}));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let caller: { practiceId?: number; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-1' } };
    req.userPracticeId = caller.practiceId;
    req.userRole = 'admin';
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
}));

import treatmentPlansRouter from '../routes/treatment-plans';
import clinicalRouter from '../routes/clinical';

const MINE = 1;
const THEIRS = 2;

// practice / patient of each fixture row
const plans: Record<number, any> = {
  10: { id: 10, practiceId: THEIRS, patientId: 20, status: 'active' },
  11: { id: 11, practiceId: MINE, patientId: 21, status: 'active' },
  12: { id: 12, practiceId: MINE, patientId: 22, status: 'active' }, // mine, another patient
};
const goals: Record<number, any> = {
  30: { id: 30, treatmentPlanId: 10, practiceId: THEIRS, patientId: 20 },
  31: { id: 31, treatmentPlanId: 11, practiceId: MINE, patientId: 21 },
  32: { id: 32, treatmentPlanId: 12, practiceId: MINE, patientId: 22 },
};
const sessions: Record<number, any> = {
  50: { id: 50, practiceId: THEIRS, patientId: 20 },
  51: { id: 51, practiceId: MINE, patientId: 21 },
  52: { id: 52, practiceId: MINE, patientId: 22 },
};
const soapNotes: Record<number, any> = { 60: { id: 60, sessionId: 50 }, 61: { id: 61, sessionId: 51 } };
const templates: Record<number, any> = {
  70: { id: 70, practiceId: null }, // system-wide
  71: { id: 71, practiceId: MINE },
  72: { id: 72, practiceId: THEIRS },
};

const WRITES = [
  'createTreatmentPlan', 'updateTreatmentPlan', 'createTreatmentGoal', 'updateTreatmentGoal', 'deleteTreatmentGoal',
  'updateTreatmentObjective', 'createTreatmentIntervention', 'updateTreatmentIntervention', 'createGoalProgressNote',
  'createSoapNoteGoalProgress', 'updatePatientAssessment', 'createPatientAssessment', 'updateAssessmentSchedule',
  'createAssessmentSchedule',
];
const DETAIL_READS = [
  'getTreatmentPlanWithDetails', 'getTreatmentGoals', 'getGoalProgressNotes',
  'getSoapNoteGoalProgressBySoapNote', 'getSoapNoteGoalProgressByGoal', 'getSoapNoteGoalProgressByGoalWithDetails',
];
const expectNothingTouched = () => {
  for (const fn of [...WRITES, ...DETAIL_READS]) expect(mockStorage[fn], fn).not.toHaveBeenCalled();
};

/** Mount the two routers in the order server/routes.ts registers them. */
function buildApp(): Express {
  const routesTs = fs.readFileSync(path.resolve(__dirname, '../routes.ts'), 'utf8');
  const routers: Record<string, any> = { treatmentPlansRouter, clinicalRouter };
  const re = /app\.use\('\/api',\s*(treatmentPlansRouter|clinicalRouter)\)/g;
  const app = express();
  app.use(express.json());
  let mounted = 0;
  for (let m = re.exec(routesTs); m; m = re.exec(routesTs)) {
    app.use('/api', routers[m[1]]);
    mounted++;
  }
  if (mounted !== 2) throw new Error(`expected both routers mounted at /api in server/routes.ts, found ${mounted}`);
  return app;
}

let app: Express;

beforeEach(() => {
  vi.clearAllMocks();
  caller = { practiceId: MINE, isPlatformAdmin: false };
  dbRow.value = undefined;
  mockStorage.getTreatmentPlan.mockImplementation(async (id: number) => plans[id]);
  mockStorage.getTreatmentGoal.mockImplementation(async (id: number) => goals[id]);
  mockStorage.getTreatmentSession.mockImplementation(async (id: number) => sessions[id]);
  mockStorage.getSoapNote.mockImplementation(async (id: number) => soapNotes[id]);
  mockStorage.getOutcomeMeasureTemplate.mockImplementation(async (id: number) => templates[id]);
  mockStorage.getPatient.mockImplementation(async (id: number) =>
    id === 21 ? { id: 21, practiceId: MINE } : id === 20 ? { id: 20, practiceId: THEIRS } : undefined);
  mockStorage.getTreatmentPlanWithDetails.mockImplementation(async (id: number) =>
    plans[id] ? { plan: plans[id], goals: [], objectives: [], interventions: [] } : null);
  mockStorage.getTreatmentGoals.mockResolvedValue([]);
  mockStorage.getGoalProgressNotes.mockResolvedValue([]);
  mockStorage.getSoapNoteGoalProgressByGoal.mockResolvedValue([]);
  mockStorage.getSoapNoteGoalProgressByGoalWithDetails.mockResolvedValue([]);
  mockStorage.getSoapNoteGoalProgressBySoapNote.mockResolvedValue([]);
  for (const fn of WRITES) mockStorage[fn].mockImplementation(async (...args: any[]) => ({ id: 900, args }));
  app = buildApp();
});

describe('treatment-plan routes, in registration order', () => {
  // [method, path for another practice's record, same path for a nonexistent ID, body]
  const foreign: Array<[string, string, string, any?]> = [
    ['get', '/api/treatment-plans/10', '/api/treatment-plans/999'],
    ['put', '/api/treatment-plans/10', '/api/treatment-plans/999', { title: 'x' }],
    ['get', '/api/treatment-plans/10/goals', '/api/treatment-plans/999/goals'],
    ['post', '/api/treatment-plans/10/goals', '/api/treatment-plans/999/goals', { description: 'x' }],
    ['put', '/api/treatment-plans/10/goals/30', '/api/treatment-plans/999/goals/30', { description: 'x' }],
    ['delete', '/api/treatment-plans/10/goals/30', '/api/treatment-plans/999/goals/30'],
    ['post', '/api/treatment-plans/10/goals/30/progress', '/api/treatment-plans/999/goals/30/progress', { notes: 'x' }],
    ['get', '/api/treatment-plans/10/goals/30/progress', '/api/treatment-plans/999/goals/30/progress'],
    ['get', '/api/treatment-plans/10/progress-summary', '/api/treatment-plans/999/progress-summary'],
    ['get', '/api/treatment-plans/10/goals/30/soap-progress', '/api/treatment-plans/999/goals/30/soap-progress'],
    // the caller's own plan in the URL does not unlock another plan's goal
    ['put', '/api/treatment-plans/11/goals/30', '/api/treatment-plans/11/goals/999', { description: 'x' }],
    ['delete', '/api/treatment-plans/11/goals/30', '/api/treatment-plans/11/goals/999'],
    ['put', '/api/treatment-plans/11/goals/32', '/api/treatment-plans/11/goals/999', { description: 'x' }],
    ['get', '/api/treatment-plans/11/goals/32/progress', '/api/treatment-plans/11/goals/999/progress'],
    ['post', '/api/patients/20/treatment-plans', '/api/patients/999/treatment-plans', { title: 'x' }],
    ['get', '/api/patients/20/treatment-plans', '/api/patients/999/treatment-plans'],
    ['get', '/api/soap-notes/60/goal-progress', '/api/soap-notes/999/goal-progress'],
    ['post', '/api/soap-notes/60/goal-progress', '/api/soap-notes/999/goal-progress', { goalProgressEntries: [{ goalId: 30 }] }],
  ];

  it.each(foreign)('%s %s is refused like a nonexistent ID and touches nothing', async (method, foreignPath, missingPath, body) => {
    const f = await (request(app) as any)[method](foreignPath).send(body);
    const m = await (request(app) as any)[method](missingPath).send(body);
    expect(f.status).toBe(404);
    expect(m.status).toBe(404);
    expect(f.body).toEqual(m.body);
    expectNothingTouched();
  });

  it('the owning practice reads and updates its plan and goal', async () => {
    expect((await request(app).get('/api/treatment-plans/11')).status).toBe(200);
    expect((await request(app).put('/api/treatment-plans/11').send({ title: 'mine' })).status).toBe(200);
    expect(mockStorage.updateTreatmentPlan).toHaveBeenCalledWith(11, { title: 'mine' });
    expect((await request(app).get('/api/treatment-plans/11/goals/31/progress')).status).toBe(200);
    expect((await request(app).delete('/api/treatment-plans/11/goals/31')).status).toBe(200);
    expect(mockStorage.deleteTreatmentGoal).toHaveBeenCalledWith(31);
  });

  it('a platform admin is refused another practice\'s plan, like any other caller', async () => {
    caller = { practiceId: MINE, isPlatformAdmin: true };
    expect((await request(app).get('/api/treatment-plans/10')).status).toBe(404);
  });

  it('a new goal takes its plan, patient and practice from the plan, not the body', async () => {
    const res = await request(app).post('/api/treatment-plans/11/goals')
      .send({ description: 'g', treatmentPlanId: 10, patientId: 20, practiceId: THEIRS });
    expect(res.status).toBe(201);
    expect(mockStorage.createTreatmentGoal).toHaveBeenCalledWith(
      expect.objectContaining({ treatmentPlanId: 11, patientId: 21, practiceId: MINE, goalNumber: 1 }),
    );
  });

  it('a goal update discards a body-supplied plan (PUT and PATCH)', async () => {
    await request(app).put('/api/treatment-plans/11/goals/31').send({ description: 'd', treatmentPlanId: 10 }).expect(200);
    await request(app).patch('/api/goals/31').send({ description: 'd', treatmentPlanId: 10 }).expect(200);
    expect(mockStorage.updateTreatmentGoal).toHaveBeenCalledTimes(2);
    for (const call of mockStorage.updateTreatmentGoal.mock.calls) {
      expect(call[0]).toBe(31);
      expect(call[1]).not.toHaveProperty('treatmentPlanId');
      expect(call[1].description).toBe('d');
    }
  });

  it.each([
    ['/api/treatment-plans/11/goals/31/progress'],
    ['/api/goals/31/progress'],
  ])("POST %s accepts only the goal's own patient's session", async (p) => {
    for (const sessionId of [50, 52, 999]) {
      const res = await request(app).post(p).send({ notes: 'n', sessionId });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Session not found' });
    }
    expect(mockStorage.createGoalProgressNote).not.toHaveBeenCalled();

    expect((await request(app).post(p).send({ notes: 'n', sessionId: 51 })).status).toBe(201);
    expect(mockStorage.createGoalProgressNote).toHaveBeenCalledWith(expect.objectContaining({ goalId: 31, sessionId: 51 }));
  });

  it("a SOAP note links only to its own patient's goals, and a refused request writes nothing", async () => {
    for (const entries of [[{ goalId: 30 }], [{ goalId: 32 }], [{ goalId: 999 }], [{ goalId: 31 }, { goalId: 30 }]]) {
      const res = await request(app).post('/api/soap-notes/61/goal-progress').send({ goalProgressEntries: entries });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Goal not found' });
    }
    expect(mockStorage.createSoapNoteGoalProgress).not.toHaveBeenCalled();
    expect(writeGoalLinks).not.toHaveBeenCalled();

    writeGoalLinks.mockResolvedValue([{ id: 1, soapNoteId: 61, goalId: 31, progressPercentage: 40 }]);
    const ok = await request(app).post('/api/soap-notes/61/goal-progress')
      .send({ goalProgressEntries: [{ goalId: 31, progressPercentage: 40 }] });
    expect(ok.status).toBe(201);
    expect(writeGoalLinks).toHaveBeenCalledTimes(1);
    expect(writeGoalLinks).toHaveBeenCalledWith(61, [
      expect.objectContaining({ goalId: 31, progressPercentage: 40 }),
    ]);
  });
});

describe('linked clinical records', () => {
  it('an objective update discards a body-supplied goal and plan', async () => {
    mockStorage.getTreatmentObjective.mockResolvedValue({ id: 40, goalId: 31, treatmentPlanId: 11 });
    await request(app).patch('/api/objectives/40').send({ description: 'd', goalId: 30, treatmentPlanId: 10 }).expect(200);
    const [id, updates] = mockStorage.updateTreatmentObjective.mock.calls[0];
    expect(id).toBe(40);
    expect(updates).toEqual({ description: 'd' });
  });

  it('an intervention links only to a goal of its own plan', async () => {
    for (const goalId of [30, 32, 999]) {
      const res = await request(app).post('/api/treatment-plans/11/interventions').send({ name: 'i', goalId });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Goal not found' });
    }
    expect(mockStorage.createTreatmentIntervention).not.toHaveBeenCalled();
    await request(app).post('/api/treatment-plans/11/interventions').send({ name: 'i', goalId: 31 }).expect(201);

    dbRow.value = { practiceId: MINE, treatmentPlanId: 11 };
    expect((await request(app).patch('/api/interventions/80').send({ goalId: 30 })).status).toBe(404);
    expect(mockStorage.updateTreatmentIntervention).not.toHaveBeenCalled();
    await request(app).patch('/api/interventions/80').send({ goalId: 31, treatmentPlanId: 10, name: 'n' }).expect(200);
    expect(mockStorage.updateTreatmentIntervention).toHaveBeenCalledWith(80, { goalId: 31, name: 'n' });
  });

  it('an assessment update discards the template and accepts only its own patient\'s session or plan', async () => {
    mockStorage.getPatientAssessment.mockResolvedValue({ id: 90, practiceId: MINE, patientId: 21, templateId: 71 });
    for (const body of [{ sessionId: 50 }, { sessionId: 52 }, { treatmentPlanId: 10 }, { treatmentPlanId: 12 }]) {
      expect((await request(app).patch('/api/outcome-measures/assessments/90').send(body)).status).toBe(404);
    }
    expect(mockStorage.updatePatientAssessment).not.toHaveBeenCalled();

    await request(app).patch('/api/outcome-measures/assessments/90')
      .send({ templateId: 72, sessionId: 51, treatmentPlanId: 11 }).expect(200);
    expect(mockStorage.updatePatientAssessment).toHaveBeenCalledWith(90, { sessionId: 51, treatmentPlanId: 11 });
  });

  it('an assessment is created in the patient\'s practice with only in-practice references', async () => {
    const base = { patientId: 21, templateId: 70, responses: [] };
    for (const body of [{ ...base, templateId: 72 }, { ...base, sessionId: 50 }, { ...base, treatmentPlanId: 10 }]) {
      expect((await request(app).post('/api/outcome-measures/assessments').send(body)).status).toBe(404);
    }
    expect(mockStorage.createPatientAssessment).not.toHaveBeenCalled();

    await request(app).post('/api/outcome-measures/assessments')
      .send({ ...base, sessionId: 51, treatmentPlanId: 11, practiceId: THEIRS }).expect(201);
    expect(mockStorage.createPatientAssessment).toHaveBeenCalledWith(
      expect.objectContaining({ patientId: 21, practiceId: MINE, templateId: 70, sessionId: 51, treatmentPlanId: 11 }),
    );
  });

  it('reading an assessment omits a template its practice may not use, and keeps shared and own ones', async () => {
    for (const [templateId, expected] of [[72, null], [70, templates[70]], [71, templates[71]]] as const) {
      mockStorage.getPatientAssessment.mockResolvedValue({ id: 90, practiceId: MINE, patientId: 21, templateId });
      const res = await request(app).get('/api/outcome-measures/assessments/90');
      expect(res.status).toBe(200);
      expect(res.body.template).toEqual(expected);
    }
  });

  it('a schedule\'s template changes only to one its practice may use', async () => {
    mockStorage.getAssessmentSchedule.mockResolvedValue({ id: 95, practiceId: MINE, patientId: 21, templateId: 71 });
    for (const templateId of [72, 999, 'abc']) {
      const res = await request(app).patch('/api/assessment-schedules/95').send({ templateId });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Template not found' });
    }
    expect(mockStorage.updateAssessmentSchedule).not.toHaveBeenCalled();
    await request(app).patch('/api/assessment-schedules/95').send({ templateId: 70 }).expect(200);
    await request(app).patch('/api/assessment-schedules/95').send({ frequency: 'monthly' }).expect(200);
  });
});
