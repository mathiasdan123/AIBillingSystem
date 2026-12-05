/**
 * Marking a claim's stored appeal recommendation sent / completed / failed.
 * The recommendation is reached through its claim: the claim must be the
 * caller's practice's, and the row must be one of that claim's.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { storageStub } = vi.hoisted(() => ({
  storageStub: {
    getUser: vi.fn(async () => ({ id: 'biller-1', role: 'billing', practiceId: 1 })),
    getClaim: vi.fn(),
    getClaimAppeals: vi.fn(),
    updateAppealStatus: vi.fn(async (id: number, status: string) => ({ id, status, claimId: 3, practiceId: 1 })),
    createAuditLog: vi.fn(async () => ({})),
  },
}));

vi.mock('../storage', () => ({ storage: storageStub }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/logger', () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'biller-1' } };
    req.userRole = 'billing';
    req.userPracticeId = 1;
    next();
  },
}));

import claimsRouter from '../routes/claims';

const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/claims', claimsRouter);
  return a;
};

const ACTIONS = [
  ['sent', 'Appeal marked as sent'],
  ['completed', 'Appeal marked as completed'],
  ['failed', 'Appeal marked as failed'],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  storageStub.getClaim.mockImplementation(async (id: number) =>
    id === 3 ? { id: 3, practiceId: 1, status: 'denied' } : id === 42 ? { id: 42, practiceId: 7, status: 'denied' } : undefined,
  );
  // Claim 3 has two recommendations of its own; row 900 belongs to some other claim.
  storageStub.getClaimAppeals.mockImplementation(async (claimId: number) => (claimId === 3 ? [{ id: 11 }, { id: 12 }] : [{ id: 900 }]));
});

describe.each(ACTIONS)('POST /api/claims/:id/appeals/:appealId/%s', (action, message) => {
  it("marks one of the claim's own recommendations", async () => {
    const res = await request(app()).post(`/api/claims/3/appeals/12/${action}`).send({});
    expect(res.status).toBe(200);
    expect(res.body.message).toBe(message);
    expect(storageStub.getClaimAppeals).toHaveBeenCalledWith(3);
    expect(storageStub.updateAppealStatus).toHaveBeenCalledTimes(1);
    expect(storageStub.updateAppealStatus.mock.calls[0].slice(0, 2)).toEqual([12, action]);
  });

  it('answers 404 and changes nothing for a row that is not one of this claim\'s', async () => {
    const res = await request(app()).post(`/api/claims/3/appeals/900/${action}`).send({});
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Appeal not found' });
    expect(storageStub.updateAppealStatus).not.toHaveBeenCalled();
  });

  it.each(['0x384', '900abc', '-900', '0', 'abc'])('answers 404 for the row id "%s"', async (appealId) => {
    const res = await request(app()).post(`/api/claims/3/appeals/${appealId}/${action}`).send({});
    expect(res.status).toBe(404);
    expect(storageStub.updateAppealStatus).not.toHaveBeenCalled();
  });

  it.each(['42', '0x3', 'abc', '0'])('answers 404 and reads no rows when the claim in the path is "%s"', async (claimId) => {
    const res = await request(app()).post(`/api/claims/${claimId}/appeals/12/${action}`).send({});
    expect(res.status).toBe(404);
    expect(storageStub.getClaimAppeals).not.toHaveBeenCalled();
    expect(storageStub.updateAppealStatus).not.toHaveBeenCalled();
  });
});
