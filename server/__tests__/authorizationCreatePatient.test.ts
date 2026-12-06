/**
 * POST /api/treatment-authorizations (routes/authorizations.ts): the patient
 * an authorization is filed for is a patient of the caller's own practice.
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
  mockStorage: { getPatient: vi.fn() },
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
