import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

/**
 * Tenant scoping: every single-appeal route under /api/appeals/:id must refuse
 * to act on an appeal that belongs to a different practice than the caller's.
 * The route should return 404 (not 403) to avoid leaking the existence of
 * cross-practice records.
 */

const { storageStub, generateAppealMock } = vi.hoisted(() => ({
  storageStub: {
    getAppealById: vi.fn(),
    getClaim: vi.fn(async () => ({ id: 1, patientId: 1 })),
    getPatient: vi.fn(async () => ({ id: 1, firstName: 'X', lastName: 'Y' })),
    getClaimLineItems: vi.fn(async () => []),
    getPractice: vi.fn(async () => ({ id: 99, name: 'P', npi: '1', address: 'A', phone: 'P' })),
    updateAppealRecord: vi.fn(async (id: number, data: any) => ({ id, ...data })),
    updateClaim: vi.fn(async () => ({})),
    submitAppeal: vi.fn(async (id: number) => ({ id, status: 'submitted' })),
    createAppeal: vi.fn(async (data: any) => ({ id: 999, ...data })),
  },
  generateAppealMock: vi.fn(async () => ({
    appealLetter: 'X',
    denialCategory: null,
    keyArguments: [],
  })),
}));

vi.mock('../storage', () => ({ storage: storageStub }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/appealOutcomeLearningService', () => ({
  recordAppealOutcome: vi.fn(),
}));
vi.mock('../aiAppealGenerator', () => ({
  appealGenerator: { generateAppeal: generateAppealMock },
}));
vi.mock('../services/logger', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

// Simulate an authenticated user belonging to practice 7.
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-1' } };
    req.userPracticeId = 7;
    req.userRole = 'therapist';
    next();
  },
}));

import appealsRouter from '../routes/appeals';

function makeApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', appealsRouter);
  return app;
}

beforeEach(() => {
  Object.values(storageStub).forEach((fn) => (fn as any).mockReset?.());
  generateAppealMock.mockClear();

  // Re-arm safe defaults after mockReset.
  storageStub.getClaim.mockResolvedValue({ id: 1, patientId: 1 } as any);
  storageStub.getPatient.mockResolvedValue({ id: 1, firstName: 'X', lastName: 'Y' } as any);
  storageStub.getClaimLineItems.mockResolvedValue([] as any);
  storageStub.getPractice.mockResolvedValue({ id: 7, name: 'P', npi: '1' } as any);
  storageStub.updateAppealRecord.mockImplementation(async (id: number, data: any) => ({ id, ...data }) as any);
  storageStub.updateClaim.mockResolvedValue({} as any);
  storageStub.submitAppeal.mockImplementation(async (id: number) => ({ id, status: 'submitted' }) as any);
});

const FOREIGN_APPEAL = {
  id: 42,
  practiceId: 99, // <-- belongs to a DIFFERENT practice
  claimId: 1,
  status: 'pending',
  appealLetter: 'old',
  resolvedDate: null,
};

const OWN_APPEAL = {
  id: 42,
  practiceId: 7, // <-- same practice as the authenticated user
  claimId: 1,
  status: 'pending',
  appealLetter: 'old',
  resolvedDate: null,
};

describe('appeals tenant scoping — cross-practice access returns 404', () => {
  // (method, path, body) — covers every single-appeal route.
  const cases: Array<[string, string, any]> = [
    ['get', '/api/appeals/42', undefined],
    ['patch', '/api/appeals/42', { notes: 'edit' }],
    ['post', '/api/appeals/42/submit', {}],
    ['post', '/api/appeals/42/resolve', { outcome: 'won' }],
    ['post', '/api/appeals/42/escalate', {}],
    ['post', '/api/appeals/42/regenerate-letter', { additionalContext: '' }],
  ];

  for (const [method, path, body] of cases) {
    it(`${method.toUpperCase()} ${path} returns 404 when the appeal belongs to another practice`, async () => {
      storageStub.getAppealById.mockResolvedValueOnce(FOREIGN_APPEAL as any);
      const req = (request(makeApp()) as any)[method](path);
      const res = await (method === 'get' ? req : req.send(body ?? {}));
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Appeal not found' });
      // None of the mutation paths should have fired.
      expect(storageStub.updateAppealRecord).not.toHaveBeenCalled();
      expect(storageStub.submitAppeal).not.toHaveBeenCalled();
      expect(storageStub.createAppeal).not.toHaveBeenCalled();
      expect(generateAppealMock).not.toHaveBeenCalled();
    });
  }

  it('GET /api/appeals/:id returns 200 when the appeal is in the caller’s practice', async () => {
    storageStub.getAppealById.mockResolvedValueOnce(OWN_APPEAL as any);
    const res = await request(makeApp()).get('/api/appeals/42');
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(42);
  });

  it('returns 404 (not 403) — must not leak existence', async () => {
    storageStub.getAppealById.mockResolvedValueOnce(FOREIGN_APPEAL as any);
    const res = await request(makeApp()).get('/api/appeals/42');
    expect(res.status).not.toBe(403);
    expect(res.body.message).toBe('Appeal not found'); // identical to "no such id" wording
  });
});

describe('an appeal draft withdrawn because its claim was voided', () => {
  const WITHDRAWN = { ...OWN_APPEAL, status: 'withdrawn' };
  const changes: Array<[string, string, any]> = [
    ['patch', '/api/appeals/42', { status: 'ready' }],
    ['post', '/api/appeals/42/submit', {}],
    ['post', '/api/appeals/42/resolve', { outcome: 'won' }],
    ['post', '/api/appeals/42/escalate', {}],
    ['post', '/api/appeals/42/regenerate-letter', { additionalContext: '' }],
  ];

  for (const [method, path, body] of changes) {
    it(`${method.toUpperCase()} ${path} is refused and changes nothing`, async () => {
      storageStub.getAppealById.mockResolvedValueOnce(WITHDRAWN as any);
      const res = await (request(makeApp()) as any)[method](path).send(body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('withdrawn');
      expect(storageStub.updateAppealRecord).not.toHaveBeenCalled();
      expect(storageStub.submitAppeal).not.toHaveBeenCalled();
      expect(storageStub.createAppeal).not.toHaveBeenCalled();
      expect(generateAppealMock).not.toHaveBeenCalled();
    });
  }

  it('can still be read', async () => {
    storageStub.getAppealById.mockResolvedValueOnce(WITHDRAWN as any);
    const res = await request(makeApp()).get('/api/appeals/42');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('withdrawn');
  });
});

describe('appeals PATCH - tenant fields and claim re-pointing', () => {
  it('never writes practiceId, patientId or id from the body', async () => {
    storageStub.getAppealById.mockResolvedValue(OWN_APPEAL as any);
    const res = await request(makeApp())
      .patch('/api/appeals/42')
      .send({ notes: 'edit', practiceId: 99, patientId: 5, id: 1 });
    expect(res.status).toBe(200);
    const written = storageStub.updateAppealRecord.mock.calls[0][1] as any;
    expect(written.notes).toBe('edit');
    expect(written).not.toHaveProperty('practiceId');
    expect(written).not.toHaveProperty('patientId');
    expect(written).not.toHaveProperty('id');
  });

  it('refuses a claimId in another practice exactly like a missing claim', async () => {
    storageStub.getAppealById.mockResolvedValue(OWN_APPEAL as any);
    storageStub.getClaim.mockImplementation((async (id: number) =>
      id === 500 ? { id: 500, practiceId: 99, patientId: 9 } : undefined) as any);
    const foreign = await request(makeApp()).patch('/api/appeals/42').send({ claimId: 500 });
    const missing = await request(makeApp()).patch('/api/appeals/42').send({ claimId: 501 });
    expect(foreign.status).toBe(404);
    expect(foreign.status).toBe(missing.status);
    expect(foreign.body).toEqual(missing.body);
    expect(storageStub.updateAppealRecord).not.toHaveBeenCalled();
  });

  it('allows re-pointing at a claim in the caller\'s own practice', async () => {
    storageStub.getAppealById.mockResolvedValue(OWN_APPEAL as any);
    storageStub.getClaim.mockImplementation((async (id: number) =>
      ({ id, practiceId: 7, patientId: 1 })) as any);
    const res = await request(makeApp()).patch('/api/appeals/42').send({ claimId: 2 });
    expect(res.status).toBe(200);
    expect((storageStub.updateAppealRecord.mock.calls[0][1] as any).claimId).toBe(2);
  });
});
