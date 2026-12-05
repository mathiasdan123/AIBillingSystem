/**
 * Marking a claim denied by hand. The route records the denial, then hands
 * the claim to the same steps a payer's denial gets from a remittance
 * (triage, an appeal draft through the shared drafting path when triage
 * calls for one, the follow-up task). It no longer writes a letter of its
 * own.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { storageStub, pipelineMock, generateMock } = vi.hoisted(() => ({
  storageStub: {
    getUser: vi.fn(async () => ({ id: 'biller-1', role: 'billing', practiceId: 1 })),
    getClaim: vi.fn(),
    updateClaim: vi.fn(async (id: number, data: any) => ({ id, practiceId: 1, ...data })),
    createClaimEvent: vi.fn(async (e: any) => ({ id: 1, createdAt: new Date(), ...e })),
    createAuditLog: vi.fn(async () => ({})),
    getPatient: vi.fn(async () => null),
    getPractice: vi.fn(async () => null),
    getAdminsByPractice: vi.fn(async () => []),
    createReimbursementOptimization: vi.fn(async () => ({})),
    getClaimLineItems: vi.fn(async () => []),
    getCptCodes: vi.fn(async () => []),
    getIcd10Codes: vi.fn(async () => []),
  },
  pipelineMock: vi.fn(),
  generateMock: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: storageStub }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/logger', () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('../services/aiLearningService', () => ({ recordClaimOutcome: vi.fn(async () => ({})) }));
vi.mock('../aiAppealGenerator', () => ({ appealGenerator: { generateAppealWithClaude: generateMock, generateAppeal: generateMock } }));
vi.mock('../services/denialPipelineService', () => ({ processDeniedClaim: pipelineMock }));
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
const deny = (body: Record<string, unknown>, id: string | number = 42) => request(app()).post(`/api/claims/${id}/deny`).send(body);

const DRAFTED = {
  claimId: 42,
  appealCreated: true,
  appealId: 91,
  appealReady: false,
  appealReadinessIssues: ['Denial date not recorded (needed for the filing deadline)'],
  appealDeadline: { date: '2027-02-03', basis: 'Estimated: 60 days' },
  followUpCreated: true,
  autoFixesApplied: 0,
  triage: { verdict: 'appeal_candidate', label: 'Appeal candidate', nextStep: 'Review the draft.', draftAppeal: true },
};

beforeEach(() => {
  vi.clearAllMocks();
  storageStub.getClaim.mockResolvedValue({ id: 42, practiceId: 1, claimNumber: 'CLM-42', status: 'submitted', totalAmount: '216.00', patientId: 9 });
  pipelineMock.mockResolvedValue(DRAFTED);
});

describe('POST /api/claims/:id/deny', () => {
  it('records the denial, then runs the denial steps for the claim as a manual denial', async () => {
    const res = await deny({ denialReason: 'Not medically necessary' });

    expect(res.status).toBe(200);
    expect(storageStub.updateClaim).toHaveBeenCalledWith(42, { status: 'denied', denialReason: 'Not medically necessary' });
    expect(pipelineMock).toHaveBeenCalledTimes(1);
    expect(pipelineMock).toHaveBeenCalledWith(42, { source: 'manual', denialDate: null });
    // The claim is denied before the steps run, which is what they require.
    expect(storageStub.updateClaim.mock.invocationCallOrder[0]).toBeLessThan(pipelineMock.mock.invocationCallOrder[0]);
  });

  it('writes no letter of its own: the generator and the older store are not touched', async () => {
    await deny({ denialReason: 'Not medically necessary' });

    expect(generateMock).not.toHaveBeenCalled();
    expect(storageStub.createReimbursementOptimization).not.toHaveBeenCalled();
    // Only the status change; no "appeal generated" note is written on the claim.
    expect(storageStub.updateClaim).toHaveBeenCalledTimes(1);
  });

  it('reports the draft as it is: not ready, what is missing, and the deadline with its basis', async () => {
    const res = await deny({ denialReason: 'Not medically necessary' });

    expect(res.body).toMatchObject({
      message: 'Claim marked as denied',
      appealGenerated: true,
      appeal: {
        id: 91,
        ready: false,
        readinessIssues: ['Denial date not recorded (needed for the filing deadline)'],
        deadline: { date: '2027-02-03', basis: 'Estimated: 60 days' },
      },
      triage: { verdict: 'appeal_candidate', label: 'Appeal candidate', draftAppeal: true },
      followUpCreated: true,
      denialStepsError: null,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/successProbability/);
  });

  it('passes a denial date through to anchor the deadline', async () => {
    const res = await deny({ denialReason: 'x', denialDate: '2026-11-20' });
    expect(res.status).toBe(200);
    expect(pipelineMock).toHaveBeenCalledWith(42, { source: 'manual', denialDate: '2026-11-20' });
  });

  it.each(['2026-02-31', '11/20/2026', '2026-11-20T10:00:00Z', '2999-01-01', 20261120, 'yesterday'])(
    'refuses the denial date %j before anything changes',
    async (denialDate) => {
      const res = await deny({ denialReason: 'x', denialDate });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_denial_date');
      expect(storageStub.updateClaim).not.toHaveBeenCalled();
      expect(storageStub.createClaimEvent).not.toHaveBeenCalled();
      expect(pipelineMock).not.toHaveBeenCalled();
    },
  );

  it.each(['', null, undefined])('treats a denial date of %j as not given', async (denialDate) => {
    const res = await deny({ denialReason: 'x', denialDate });
    expect(res.status).toBe(200);
    expect(pipelineMock).toHaveBeenCalledWith(42, { source: 'manual', denialDate: null });
  });

  it('a verdict that calls for no appeal is reported, with no appeal in the response', async () => {
    pipelineMock.mockResolvedValue({
      claimId: 42, appealCreated: false, followUpCreated: true, autoFixesApplied: 0, skippedReason: 'triage_duplicate',
      triage: { verdict: 'duplicate', label: 'Duplicate', nextStep: 'Check the original claim.', draftAppeal: false },
    });

    const res = await deny({ denialReason: 'CO-18: duplicate' });

    expect(res.body).toMatchObject({ appealGenerated: false, appeal: null, triage: { verdict: 'duplicate', draftAppeal: false }, followUpCreated: true, denialStepsError: null });
  });

  it('an appeal that already existed is returned as kept, not as generated', async () => {
    pipelineMock.mockResolvedValue({
      claimId: 42, appealCreated: false, appealId: 7, followUpCreated: false, autoFixesApplied: 0, skippedReason: 'appeal_exists',
      triage: DRAFTED.triage,
    });

    const res = await deny({ denialReason: 'x' });

    expect(res.body).toMatchObject({ appealGenerated: false, appeal: { id: 7, ready: null }, followUpCreated: false });
  });

  it('the denial stands when the steps report an error, and the response says so', async () => {
    pipelineMock.mockResolvedValue({ claimId: 42, appealCreated: false, followUpCreated: false, autoFixesApplied: 0, error: 'db down' });

    const res = await deny({ denialReason: 'x' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'Claim marked as denied', appealGenerated: false, appeal: null, denialStepsError: 'db down' });
    expect(storageStub.updateClaim).toHaveBeenCalledWith(42, { status: 'denied', denialReason: 'x' });
  });

  it('the denial stands when the steps throw', async () => {
    pipelineMock.mockRejectedValue(new Error('boom'));

    const res = await deny({ denialReason: 'x' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ appealGenerated: false, appeal: null, triage: null, followUpCreated: false });
    expect(res.body.denialStepsError).toBe('The triage and follow-up steps did not run.');
  });

  it("another practice's claim is refused and the steps never run", async () => {
    storageStub.getClaim.mockResolvedValue({ id: 42, practiceId: 7, status: 'submitted' });

    const res = await deny({ denialReason: 'x' });

    expect(res.status).toBe(404);
    expect(storageStub.updateClaim).not.toHaveBeenCalled();
    expect(pipelineMock).not.toHaveBeenCalled();
  });
});

describe('the separate letter route', () => {
  it('is gone: a letter for a claim is drafted only through the shared path', async () => {
    storageStub.getClaim.mockResolvedValue({ id: 42, practiceId: 1, claimNumber: 'CLM-42', status: 'denied', totalAmount: '216.00', patientId: 9 });

    const res = await request(app()).post('/api/claims/42/regenerate-appeal').send({});

    expect(res.status).toBe(404);
    expect(generateMock).not.toHaveBeenCalled();
    expect(storageStub.createReimbursementOptimization).not.toHaveBeenCalled();
  });
});
