/**
 * POST and PATCH /api/treatment-authorizations (routes/authorizations.ts): the patient
 * an authorization is filed for is a patient of the caller's own practice, and
 * an insurance id names a real payer from the shared payer directory.
 *
 * Storage and the authorization service are mocked. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;

const { mockStorage, mockService, authCtx } = vi.hoisted(() => ({
  authCtx: { role: 'therapist', practiceId: 22 as number | null },
  mockStorage: { getPatient: vi.fn(), getInsurance: vi.fn() },
  mockService: {
    createAuthorization: vi.fn(), getAuthorizations: vi.fn(), getAuthorization: vi.fn(), updateAuthorization: vi.fn(),
    incrementUsedUnits: vi.fn(), getExpiringAuthorizations: vi.fn(), getAuthorizationUtilization: vi.fn(), getAtRiskAuthorizations: vi.fn(),
  },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}) }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/authorizationService', () => mockService);
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'u1' } };
    req.userPracticeId = authCtx.practiceId;
    req.userRole = authCtx.role;
    next();
  },
}));

import authorizationsRouter from '../routes/authorizations';

const BODY = { authorizedUnits: 8, startDate: '2027-01-02', endDate: '2027-12-31' };
let app: Express;

beforeEach(() => {
  for (const fn of [...Object.values(mockStorage), ...Object.values(mockService)]) fn.mockReset();
  authCtx.role = 'therapist';
  authCtx.practiceId = OWN;
  mockStorage.getPatient.mockImplementation(async (id: number) => (id === 5 ? { id: 5, practiceId: OWN } : id === 80 ? { id: 80, practiceId: OTHER } : undefined));
  mockStorage.getInsurance.mockImplementation(async (id: number) => (id === 7 ? { id: 7, name: 'Synthetic Payer' } : undefined));
  mockService.updateAuthorization.mockImplementation(async (id: number, practiceId: number, data: any) => ({ id, practiceId, ...data }));
  mockService.createAuthorization.mockImplementation(async (practiceId: number, data: any) => ({ id: 1, practiceId, ...data }));
  app = express();
  app.use(express.json());
  app.use('/api/treatment-authorizations', authorizationsRouter);
});

describe('POST /api/treatment-authorizations', () => {
  it.each(['therapist', 'billing', 'admin'])("%s files an authorization for a patient of their own practice", async (role) => {
    authCtx.role = role;
    for (const patientId of [5, '5']) {
      mockService.createAuthorization.mockClear();
      const res = await request(app).post('/api/treatment-authorizations').send({ ...BODY, patientId });
      expect(res.status, String(patientId)).toBe(201);
      expect(mockService.createAuthorization.mock.calls).toEqual([[OWN, { ...BODY, patientId: 5 }]]);
    }
  });

  it("another practice's patient reads exactly like one that does not exist, and nothing is filed", async () => {
    const missing = await request(app).post('/api/treatment-authorizations').send({ ...BODY, patientId: 999 });
    const theirs = await request(app).post(`/api/treatment-authorizations?practiceId=${OTHER}`).send({ ...BODY, patientId: 80, practiceId: OTHER });
    expect(missing.status).toBe(404);
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual(missing.body);
    for (const patientId of ['5 OR 1=1', '5.5', { id: 5 }, [5]]) {
      expect((await request(app).post('/api/treatment-authorizations').send({ ...BODY, patientId })).status, JSON.stringify(patientId)).toBe(404);
    }
    expect(mockService.createAuthorization).not.toHaveBeenCalled();
  });

  it('a body with a required field missing is still refused before the patient is looked up', async () => {
    expect((await request(app).post('/api/treatment-authorizations').send({ patientId: 5 })).status).toBe(400);
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });
});

describe('insurance id on create', () => {
  it('a payer from the directory is stored as a number', async () => {
    for (const insuranceId of [7, '7']) {
      mockService.createAuthorization.mockClear();
      const res = await request(app).post('/api/treatment-authorizations').send({ ...BODY, patientId: 5, insuranceId });
      expect(res.status, String(insuranceId)).toBe(201);
      expect(mockService.createAuthorization.mock.calls).toEqual([[OWN, { ...BODY, patientId: 5, insuranceId: 7 }]]);
    }
  });

  it('no insurance id, or a cleared one, is still accepted', async () => {
    expect((await request(app).post('/api/treatment-authorizations').send({ ...BODY, patientId: 5 })).status).toBe(201);
    const cleared = await request(app).post('/api/treatment-authorizations').send({ ...BODY, patientId: 5, insuranceId: null });
    expect(cleared.status).toBe(201);
    expect(mockService.createAuthorization.mock.calls.at(-1)).toEqual([OWN, { ...BODY, patientId: 5, insuranceId: null }]);
  });

  it('an id that is not a payer in the directory answers 404 "Insurance not found" and nothing is filed', async () => {
    for (const insuranceId of [999, 0, -1, 'abc', '7 OR 1=1', 7.5, { id: 7 }, [7]]) {
      const res = await request(app).post('/api/treatment-authorizations').send({ ...BODY, patientId: 5, insuranceId });
      expect(res.status, JSON.stringify(insuranceId)).toBe(404);
      expect(res.body).toEqual({ message: 'Insurance not found' });
    }
    expect(mockService.createAuthorization).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/treatment-authorizations/:id', () => {
  it('an update that names no patient or insurance goes to the service as sent', async () => {
    const res = await request(app).patch('/api/treatment-authorizations/3').send({ notes: 'synthetic note', status: 'approved' });
    expect(res.status).toBe(200);
    expect(mockService.updateAuthorization.mock.calls).toEqual([[3, OWN, { notes: 'synthetic note', status: 'approved' }]]);
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
    expect(mockStorage.getInsurance).not.toHaveBeenCalled();
  });

  it('a payer from the directory is stored as a number, and null clears it', async () => {
    const ok = await request(app).patch('/api/treatment-authorizations/3').send({ insuranceId: '7' });
    expect(ok.status).toBe(200);
    expect(mockService.updateAuthorization.mock.calls.at(-1)).toEqual([3, OWN, { insuranceId: 7 }]);
    const cleared = await request(app).patch('/api/treatment-authorizations/3').send({ insuranceId: null });
    expect(cleared.status).toBe(200);
    expect(mockService.updateAuthorization.mock.calls.at(-1)).toEqual([3, OWN, { insuranceId: null }]);
  });

  it('an id that is not a payer in the directory answers 404 and nothing is changed', async () => {
    for (const insuranceId of [999, 'abc', { id: 7 }]) {
      const res = await request(app).patch('/api/treatment-authorizations/3').send({ insuranceId });
      expect(res.status, JSON.stringify(insuranceId)).toBe(404);
      expect(res.body).toEqual({ message: 'Insurance not found' });
    }
    expect(mockService.updateAuthorization).not.toHaveBeenCalled();
  });

  it("moving an authorization to another practice's patient reads like a patient that does not exist, and nothing is changed", async () => {
    const missing = await request(app).patch('/api/treatment-authorizations/3').send({ patientId: 999 });
    const theirs = await request(app).patch('/api/treatment-authorizations/3').send({ patientId: 80 });
    expect(missing.status).toBe(404);
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Patient not found' });
    expect(theirs.body).toEqual(missing.body);
    expect(mockService.updateAuthorization).not.toHaveBeenCalled();
  });

  it("moving an authorization to another patient of the caller's own practice is allowed, with the id as a number", async () => {
    const res = await request(app).patch('/api/treatment-authorizations/3').send({ patientId: '5' });
    expect(res.status).toBe(200);
    expect(mockService.updateAuthorization.mock.calls).toEqual([[3, OWN, { patientId: 5 }]]);
  });
});
