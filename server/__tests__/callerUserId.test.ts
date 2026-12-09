/**
 * Who did it: routes that record the signed-in user read their id from
 * req.user.claims.sub. A real session sets nothing at req.user.id, so reading
 * that stored no author (or, for the intake review, always answered 401).
 *
 * Storage, the database and the services behind each route are mocked; the
 * stand-in for isAuthenticated leaves the same request shape the real one
 * does (claims.sub only, no req.user.id). Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { readdirSync, readFileSync } from 'fs';
import { resolve } from 'path';

const { mockStorage, mockIntake } = vi.hoisted(() => {
  const mockStorage: Record<string, any> = new Proxy({}, {
    get(target: any, prop: string) { return (target[prop] ??= vi.fn()); },
  });
  return {
    mockStorage,
    mockIntake: {
      createTemplate: vi.fn(), getTemplates: vi.fn(), getTemplate: vi.fn(), updateTemplate: vi.fn(), submitForm: vi.fn(),
      getSubmissions: vi.fn(), getSubmission: vi.fn(), markReviewed: vi.fn(), getPendingSubmissions: vi.fn(),
    },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}) }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/intakeFormService', () => mockIntake);
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-77' } }; // no req.user.id, like a real session
    req.userPracticeId = 22;
    req.userRole = 'admin';
    next();
  },
}));

import { callerUserId } from '../utils/callerUser';
import intakeFormsRouter from '../routes/intake-forms';
import reviewsRouter from '../routes/reviews';
import insuranceRouter from '../routes/insurance';
import clinicalRouter from '../routes/clinical';

let app: Express;
beforeEach(() => {
  for (const fn of [...Object.values(mockIntake)]) fn.mockReset();
  for (const k of Object.keys(mockStorage)) delete (mockStorage as any)[k];
  app = express();
  app.use(express.json());
  app.use('/api/intake-forms', intakeFormsRouter);
  app.use('/api', reviewsRouter);
  app.use('/api', insuranceRouter);
  app.use('/api', clinicalRouter);
});

describe('callerUserId', () => {
  it('reads claims.sub and nothing else', () => {
    expect(callerUserId({ user: { claims: { sub: 'u1' } } })).toBe('u1');
    expect(callerUserId({ user: { id: 'u1' } })).toBeNull();
    expect(callerUserId({ user: { claims: { sub: '' } } })).toBeNull();
    expect(callerUserId({ user: { claims: { sub: 12 } } })).toBeNull();
    expect(callerUserId({ user: {}, userId: 'u1' })).toBeNull();
    expect(callerUserId(undefined)).toBeNull();
  });
});

describe('routes record the signed-in user', () => {
  it('intake form review: reviewer is the signed-in user (was always 401)', async () => {
    mockIntake.markReviewed.mockResolvedValue({ id: 4, status: 'reviewed' });
    const res = await request(app).post('/api/intake-forms/submissions/4/review').send({});
    expect(res.status).toBe(200);
    expect(mockIntake.markReviewed.mock.calls).toEqual([[4, 22, 'user-77']]);
  });

  it('goal progress note: therapistId is the signed-in user, whatever the body says', async () => {
    mockStorage.getTreatmentGoal.mockResolvedValue({ id: 9, practiceId: 22, patientId: 3 });
    mockStorage.createGoalProgressNote.mockImplementation(async (d: any) => ({ id: 1, ...d }));
    const res = await request(app).post('/api/goals/9/progress').send({ note: 'synthetic', therapistId: 'someone-else' });
    expect(res.status).toBe(201);
    expect(mockStorage.createGoalProgressNote.mock.calls[0][0].therapistId).toBe('user-77');
  });

  it('google review reply: respondedBy is the signed-in user', async () => {
    mockStorage.updateGoogleReview.mockResolvedValue({ id: 5 });
    const res = await request(app).post('/api/reviews/google/5/respond').send({ finalResponse: 'Thank you' });
    expect(res.status).toBe(200);
    expect(mockStorage.updateGoogleReview.mock.calls[0][1].respondedBy).toBe('user-77');
  });

  it('feedback addressed: addressedBy is the signed-in user', async () => {
    mockStorage.updatePatientFeedback.mockResolvedValue({ id: 6 });
    const res = await request(app).post('/api/feedback/6/address').send({ addressNotes: 'synthetic' });
    expect(res.status).toBe(200);
    expect(mockStorage.updatePatientFeedback.mock.calls[0][1].addressedBy).toBe('user-77');
  });

  it.each([
    ['acknowledge', 'acknowledgeEligibilityAlert', [8, 'user-77']],
    ['resolve', 'resolveEligibilityAlert', [8, 'user-77', 'synthetic note']],
    ['dismiss', 'dismissEligibilityAlert', [8, 'user-77', 'synthetic note']],
  ])('eligibility alert %s: recorded as the signed-in user, not "system"', async (action, fn, args) => {
    mockStorage[fn].mockResolvedValue({ id: 8 });
    const res = await request(app).post(`/api/eligibility-alerts/8/${action}`).send({ notes: 'synthetic note' });
    expect(res.status).toBe(200);
    expect(mockStorage[fn].mock.calls[0]).toEqual(args.slice(0, mockStorage[fn].mock.calls[0].length));
    expect(mockStorage[fn].mock.calls[0][1]).toBe('user-77');
  });
});

describe('no route reads the user id from the wrong place', () => {
  it('no file under server/routes reads req.user?.id or req.userId without claims', () => {
    const dir = resolve(__dirname, '../routes');
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      readFileSync(resolve(dir, file), 'utf8').split('\n').forEach((line, i) => {
        if (/req\.userId\b/.test(line) || (/req\.user\?\.id\b/.test(line) && !/claims/.test(line))) offenders.push(`${file}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('the log-only sites use the helper', () => {
    const dir = resolve(__dirname, '../routes');
    for (const [file, text] of [['ai.ts', 'userId: callerUserId(req)'], ['patients.ts', 'sentBy: callerUserId(req)'], ['insurance.ts', 'userId: callerUserId(req),\n      confidence']] as const) {
      expect(readFileSync(resolve(dir, file), 'utf8'), file).toContain(text);
    }
  });
});
