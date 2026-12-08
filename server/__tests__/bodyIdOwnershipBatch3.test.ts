/**
 * A user, patient or appointment id named in a request body must belong to the
 * caller's own practice. Another practice's id answers exactly like a missing
 * one (404, same body) and nothing is stored or changed:
 *
 *   superbills       POST /api/superbills (patientId, providerId, appointmentId)
 *   treatment plans  therapistId on create and update (both route files)
 *   follow-ups       PATCH /api/follow-ups/:id (assignedTo)
 *   waitlist         POST /api/waitlist/auto-fill reads no appointment and uses
 *                    therapistId only as a filter inside the caller's practice
 *
 * Storage and services are mocked. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;

const { mockStorage, mockSuper, mockFollow } = vi.hoisted(() => {
  const mockStorage: Record<string, any> = new Proxy({}, { get(t: any, p: string) { return (t[p] ??= vi.fn()); } });
  return {
    mockStorage,
    mockSuper: { generateSuperbill: vi.fn(), generateFromAppointment: vi.fn(), getSuperbills: vi.fn(), getSuperbill: vi.fn(), finalizeSuperbill: vi.fn(), markSent: vi.fn() },
    mockFollow: {
      generateFollowUps: vi.fn(), getFollowUps: vi.fn(), updateFollowUp: vi.fn(), getFollowUpSummary: vi.fn(),
      dismissFollowUp: vi.fn(), completeFollowUp: vi.fn(), snoozeFollowUp: vi.fn(),
    },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, dbReady: Promise.resolve(), getDb: async () => ({}) }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/superbillService', () => mockSuper);
vi.mock('../services/claimFollowUpService', () => mockFollow);
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-77' } };
    req.userPracticeId = OWN;
    req.authorizedPracticeId = OWN;
    req.userRole = 'admin';
    next();
  },
}));

import superbillsRouter from '../routes/superbills';
import followUpsRouter from '../routes/follow-ups';
import treatmentPlansRouter from '../routes/treatment-plans';
import clinicalRouter from '../routes/clinical';
import waitlistRouter from '../routes/waitlist';

let app: Express;
beforeEach(() => {
  for (const k of Object.keys(mockStorage)) delete (mockStorage as any)[k];
  for (const group of [mockSuper, mockFollow]) for (const fn of Object.values(group)) (fn as any).mockReset();
  mockStorage.getUser.mockImplementation(async (id: string) => ({
    'ther-own': { id: 'ther-own', practiceId: OWN },
    'ther-other': { id: 'ther-other', practiceId: OTHER },
  } as any)[id]);
  mockStorage.getPatient.mockImplementation(async (id: number) => (id === 5 ? { id: 5, practiceId: OWN } : id === 80 ? { id: 80, practiceId: OTHER } : undefined));
  mockStorage.getAppointment.mockImplementation(async (id: number) => (id === 7 ? { id: 7, practiceId: OWN } : id === 90 ? { id: 90, practiceId: OTHER } : undefined));
  mockStorage.getTreatmentPlan.mockImplementation(async (id: number) => (id === 3 ? { id: 3, practiceId: OWN, patientId: 5 } : undefined));
  mockStorage.createTreatmentPlan.mockImplementation(async (d: any) => ({ id: 1, ...d }));
  mockStorage.updateTreatmentPlan.mockImplementation(async (id: number, d: any) => ({ id, ...d }));
  mockStorage.getWaitlist.mockResolvedValue([]);
  mockSuper.generateSuperbill.mockImplementation(async (_p: number, d: any) => ({ id: 1, ...d }));
  mockFollow.updateFollowUp.mockImplementation(async (id: number) => ({ id }));
  app = express();
  app.use(express.json());
  app.use('/api/superbills', superbillsRouter);
  app.use('/api/follow-ups', followUpsRouter);
  app.use('/api', treatmentPlansRouter);
  app.use('/api', clinicalRouter);
  app.use('/api', waitlistRouter);
});

// ------------------------------------------------------------------ superbills
describe('superbills: POST /', () => {
  const BODY = { patientId: 5, providerId: 'ther-own', dateOfService: '2027-01-11', diagnosisCodes: ['F84.0'], procedureCodes: ['97530'], totalAmount: '100.00' };

  it('creates for a patient, provider and appointment of the caller\'s practice', async () => {
    const res = await request(app).post('/api/superbills').send({ ...BODY, appointmentId: 7 });
    expect(res.status).toBe(201);
    expect(mockSuper.generateSuperbill).toHaveBeenCalledTimes(1);
    expect((await request(app).post('/api/superbills').send(BODY)).status).toBe(201);
  });

  it.each([
    ['patientId', { patientId: 80 }, { patientId: 9999 }, 'Patient not found'],
    ['providerId', { providerId: 'ther-other' }, { providerId: 'no-such-user' }, 'Provider not found'],
    ['appointmentId', { appointmentId: 90 }, { appointmentId: 9999 }, 'Appointment not found'],
  ])("%s of another practice reads exactly like a missing one and nothing is stored", async (_n, theirs, missing, message) => {
    const a = await request(app).post('/api/superbills').send({ ...BODY, ...theirs });
    const b = await request(app).post('/api/superbills').send({ ...BODY, ...missing });
    expect(a.status).toBe(404);
    expect(a.body).toEqual({ message });
    expect(b.status).toBe(a.status);
    expect(b.body).toEqual(a.body);
    expect(mockSuper.generateSuperbill).not.toHaveBeenCalled();
  });

  it('missing required fields is still a 400 before any lookup', async () => {
    const res = await request(app).post('/api/superbills').send({ patientId: 80 });
    expect(res.status).toBe(400);
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ treatment plans
describe('treatment plans: therapistId', () => {
  it('create (patient route): own therapist ok, another practice\'s reads like a missing one', async () => {
    expect((await request(app).post('/api/patients/5/treatment-plans').send({ therapistId: 'ther-own' })).status).toBe(201);
    expect((await request(app).post('/api/patients/5/treatment-plans').send({})).status).toBe(201);
    mockStorage.createTreatmentPlan.mockClear();
    const theirs = await request(app).post('/api/patients/5/treatment-plans').send({ therapistId: 'ther-other' });
    const missing = await request(app).post('/api/patients/5/treatment-plans').send({ therapistId: 'no-such-user' });
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Therapist not found' });
    expect(missing.body).toEqual(theirs.body);
    expect(mockStorage.createTreatmentPlan).not.toHaveBeenCalled();
  });

  it('create (POST /treatment-plans): same rule', async () => {
    expect((await request(app).post('/api/treatment-plans').send({ patientId: 5, therapistId: 'ther-own' })).status).toBe(201);
    mockStorage.createTreatmentPlan.mockClear();
    const theirs = await request(app).post('/api/treatment-plans').send({ patientId: 5, therapistId: 'ther-other' });
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Therapist not found' });
    expect(mockStorage.createTreatmentPlan).not.toHaveBeenCalled();
  });

  it.each([['put', '/api/treatment-plans/3'], ['patch', '/api/treatment-plans/3']])('%s update: own therapist ok, another practice\'s is refused and nothing changes', async (method, url) => {
    const send = (body: any) => (request(app) as any)[method](url).send(body);
    expect((await send({ therapistId: 'ther-own' })).status).toBe(200);
    expect((await send({ goalsSummary: 'synthetic' })).status).toBe(200);
    mockStorage.updateTreatmentPlan.mockClear();
    const theirs = await send({ therapistId: 'ther-other' });
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Therapist not found' });
    expect(mockStorage.updateTreatmentPlan).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ follow-ups
describe('follow-ups: PATCH /:id assignedTo', () => {
  it('assigns a user of the caller\'s practice, clears with null, and leaves other edits alone', async () => {
    expect((await request(app).patch('/api/follow-ups/4').send({ assignedTo: 'ther-own' })).status).toBe(200);
    expect((await request(app).patch('/api/follow-ups/4').send({ assignedTo: null })).status).toBe(200);
    mockStorage.getUser.mockClear();
    expect((await request(app).patch('/api/follow-ups/4').send({ notes: 'synthetic' })).status).toBe(200);
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });

  it("another practice's user reads like a missing one and nothing is changed", async () => {
    mockFollow.updateFollowUp.mockClear();
    const theirs = await request(app).patch('/api/follow-ups/4').send({ assignedTo: 'ther-other' });
    const missing = await request(app).patch('/api/follow-ups/4').send({ assignedTo: 'no-such-user' });
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Assignee not found' });
    expect(missing.status).toBe(theirs.status);
    expect(missing.body).toEqual(theirs.body);
    expect(mockFollow.updateFollowUp).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ waitlist (no gap; pinned)
describe('waitlist auto-fill: appointmentId and therapistId', () => {
  it("never reads an appointment, and another practice's therapist matches nothing and is never looked up", async () => {
    const res = await request(app).post('/api/waitlist/auto-fill').send({
      appointmentId: 90, therapistId: 'ther-other', date: '2027-01-11', startTime: '10:00',
    });
    expect(res.status).toBe(200);
    expect(res.body.matched).toBe(false);
    expect(mockStorage.getWaitlist).toHaveBeenCalledWith(OWN, expect.anything());
    expect(mockStorage.getAppointment).not.toHaveBeenCalled();
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });
});
