/**
 * POST /api/eligibility/queue only queues a patient of the caller's own
 * practice. A patient that is missing, belongs to another practice, or has a
 * malformed id gets the same 404, and nothing is queued.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;

const { mockStorage, queueMock, authCtx } = vi.hoisted(() => ({
  mockStorage: {
    getPatient: vi.fn(),
    getPractice: vi.fn(),
    getAppointmentsByDateRange: vi.fn(async () => []),
    getInsurances: vi.fn(async () => []),
  },
  queueMock: vi.fn(() => ({ queued: true, position: 1 })),
  authCtx: { role: 'therapist', practiceId: 22 as number | null, isPlatformAdmin: false },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}) }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'u1' } };
    req.userPracticeId = authCtx.practiceId;
    req.userRole = authCtx.role;
    req.isPlatformAdmin = authCtx.isPlatformAdmin;
    next();
  },
}));
vi.mock('../services/batchEligibilityService', () => ({
  queueEligibilityCheck: queueMock,
  getQueueStatus: vi.fn(() => ({ queueLength: 0, items: [] })),
  processBatchEligibility: vi.fn(async () => ({ processed: 0, succeeded: 0, failed: 0, results: [] })),
  getEligibilityHistory: vi.fn(async () => []),
  getExpiringEligibility: vi.fn(async () => []),
  clearQueue: vi.fn(() => 0),
}));
vi.mock('../services/stediService', () => ({
  checkEligibility: vi.fn(),
  isStediConfigured: () => false,
}));
vi.mock('../services/payerMappingService', () => ({
  resolvePracticePayer: vi.fn(async () => null),
}));

import eligibilityRouter from '../routes/eligibility';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api/eligibility', eligibilityRouter);
  return app;
}

let app: Express;
beforeEach(() => {
  vi.clearAllMocks();
  authCtx.role = 'therapist';
  authCtx.practiceId = OWN;
  authCtx.isPlatformAdmin = false;
  queueMock.mockReturnValue({ queued: true, position: 1 });
  app = buildApp();
});

describe('POST /api/eligibility/queue — patient must belong to the caller', () => {
  it.each(['therapist', 'billing', 'admin'])('%s queues a patient of their own practice', async (role) => {
    authCtx.role = role;
    mockStorage.getPatient.mockResolvedValue({ id: 5, practiceId: OWN });

    const res = await request(app).post('/api/eligibility/queue').send({ patientId: 5, insuranceId: 3 });

    expect(res.status).toBe(200);
    expect(res.body.queued).toBe(true);
    expect(mockStorage.getPatient).toHaveBeenCalledWith(5);
    expect(queueMock).toHaveBeenCalledWith(5, OWN, 3);
  });

  it.each(['therapist', 'billing', 'admin'])('%s cannot queue another practice\'s patient', async (role) => {
    authCtx.role = role;
    mockStorage.getPatient.mockResolvedValue({ id: 5, practiceId: OTHER });

    const res = await request(app).post('/api/eligibility/queue').send({ patientId: 5, insuranceId: 3 });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Patient not found' });
    expect(queueMock).not.toHaveBeenCalled();
  });

  it('a platform admin is held to their own practice as well', async () => {
    authCtx.role = 'admin';
    authCtx.isPlatformAdmin = true;
    mockStorage.getPatient.mockResolvedValue({ id: 5, practiceId: OTHER });

    const res = await request(app).post('/api/eligibility/queue').send({ patientId: 5, insuranceId: 3 });

    expect(res.status).toBe(404);
    expect(queueMock).not.toHaveBeenCalled();
  });

  it('a missing patient gets the same answer as a foreign one', async () => {
    mockStorage.getPatient.mockResolvedValue(undefined);

    const res = await request(app).post('/api/eligibility/queue').send({ patientId: 5, insuranceId: 3 });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Patient not found' });
    expect(queueMock).not.toHaveBeenCalled();
  });

  it('a malformed patient id is refused without a lookup', async () => {
    const res = await request(app).post('/api/eligibility/queue').send({ patientId: 'abc', insuranceId: 3 });

    expect(res.status).toBe(404);
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
    expect(queueMock).not.toHaveBeenCalled();
  });

  it('still requires both ids', async () => {
    const res = await request(app).post('/api/eligibility/queue').send({ patientId: 5 });

    expect(res.status).toBe(400);
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
    expect(queueMock).not.toHaveBeenCalled();
  });
});
