/**
 * Voiding a claim: closing a sent claim with a recorded reason.
 *
 * Covers who may void, when it is refused, what is written when it succeeds,
 * and that a voided claim stays closed (no deny, no bulk status change).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { appeals, claimFollowUps } from '@shared/schema';

const { mockStorage, dbUpdates, state, recordClaimEvent } = vi.hoisted(() => ({
  mockStorage: {
    getClaim: vi.fn(),
    updateClaim: vi.fn(),
    getUser: vi.fn(),
    getAppealsByClaimId: vi.fn(),
    createAuditLog: vi.fn(),
    getClaims: vi.fn(),
    getPractice: vi.fn(),
    getPatient: vi.fn(),
  },
  dbUpdates: [] as Array<{ table: unknown; values: any }>,
  state: { openFollowUps: [] as Array<{ id: number }>, caller: { practiceId: 1, platformAdmin: false } },
  recordClaimEvent: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })),
    update: (table: unknown) => ({
      set: (values: any) => ({
        where: () => {
          dbUpdates.push({ table, values });
          const done: any = Promise.resolve([]);
          done.returning = () => Promise.resolve(state.openFollowUps);
          return done;
        },
      }),
    }),
  },
}));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../services/claimEventService', () => ({
  recordClaimEvent,
  clip: (s: string) => s,
}));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'u1' } };
    req.userPracticeId = state.caller.practiceId;
    req.userRole = 'admin';
    req.isPlatformAdmin = state.caller.platformAdmin;
    next();
  },
}));
vi.mock('../services/stripeService', () => ({
  chargeCopay: vi.fn(),
  isStripeConfigured: () => false,
  createPatientPaymentLink: vi.fn(),
  practiceMayCollectPatientPayments: () => true,
}));

import claimsRouter from '../routes/claims';
import { voidRefusalFor } from '../services/claimVoidService';
import { bulkUpdateClaimStatus } from '../services/bulkOperationsService';

const SENT = new Date('2026-09-01T12:00:00Z');
const sentClaim = (over: Record<string, unknown> = {}) => ({
  id: 5,
  practiceId: 1,
  status: 'submitted',
  claimNumber: 'CLM-5',
  totalAmount: '100.00',
  paidAmount: null,
  submittedAt: SENT,
  clearinghouseClaimId: 'ch-5',
  ...over,
});

let app: Express;

beforeEach(() => {
  vi.clearAllMocks();
  dbUpdates.length = 0;
  state.openFollowUps = [];
  state.caller = { practiceId: 1, platformAdmin: false };
  app = express();
  app.use(express.json());
  app.use('/api/claims', claimsRouter);
  mockStorage.updateClaim.mockImplementation(async (id: number, patch: any) => ({ id, ...patch }));
  mockStorage.getUser.mockResolvedValue({ id: 'u1', role: 'billing', practiceId: 1 });
  mockStorage.getAppealsByClaimId.mockResolvedValue([]);
});

const nothingWritten = () => {
  expect(mockStorage.updateClaim).not.toHaveBeenCalled();
  expect(dbUpdates).toEqual([]);
  expect(recordClaimEvent).not.toHaveBeenCalled();
};

describe('POST /api/claims/:id/void', () => {
  it('closes a sent claim, records who and why, and says nothing was sent to the payer', async () => {
    mockStorage.getClaim.mockResolvedValue(sentClaim());
    state.openFollowUps = [{ id: 31 }, { id: 32 }];

    const res = await request(app).post('/api/claims/5/void').send({ reason: '  Duplicate of a claim already paid  ' });

    expect(res.status).toBe(200);
    expect(mockStorage.updateClaim).toHaveBeenCalledTimes(1);
    expect(mockStorage.updateClaim).toHaveBeenCalledWith(5, { status: 'voided' });
    expect(res.body.claim).toMatchObject({ id: 5, status: 'voided' });
    expect(res.body.message).toMatch(/nothing was sent to the payer/i);
    expect(res.body.followUpsDismissed).toBe(2);
    expect(res.body.appealsWithdrawn).toEqual([]);

    // Open work-queue tasks for the claim are dismissed.
    const followUpWrites = dbUpdates.filter((u) => u.table === claimFollowUps);
    expect(followUpWrites).toHaveLength(1);
    expect(followUpWrites[0].values.status).toBe('dismissed');

    expect(recordClaimEvent).toHaveBeenCalledTimes(1);
    expect(recordClaimEvent.mock.calls[0][0]).toMatchObject({
      claimId: 5,
      practiceId: 1,
      eventType: 'voided',
      createdBy: 'u1',
      metadata: { reason: 'Duplicate of a claim already paid', previousStatus: 'submitted' },
    });
    expect(mockStorage.createAuditLog).toHaveBeenCalledTimes(1);
    expect(mockStorage.createAuditLog.mock.calls[0][0].details).toMatchObject({ action: 'void', fromStatus: 'submitted' });
  });

  it('withdraws appeal drafts that were never sent', async () => {
    mockStorage.getClaim.mockResolvedValue(sentClaim({ status: 'denied' }));
    mockStorage.getAppealsByClaimId.mockResolvedValue([
      { id: 70, status: 'ready', notes: 'Auto-drafted.' },
      { id: 71, status: 'lost', notes: null },
    ]);

    const res = await request(app).post('/api/claims/5/void').send({ reason: 'Sent in error' });

    expect(res.status).toBe(200);
    expect(res.body.appealsWithdrawn).toEqual([70]);
    const appealWrites = dbUpdates.filter((u) => u.table === appeals);
    expect(appealWrites).toHaveLength(1);
    expect(appealWrites[0].values.status).toBe('withdrawn');
    expect(appealWrites[0].values.notes).toContain('Auto-drafted.');
    expect(appealWrites[0].values.notes).toContain('Sent in error');
  });

  it('accepts a claim that was sent and has since been reopened to draft', async () => {
    mockStorage.getClaim.mockResolvedValue(sentClaim({ status: 'draft' }));
    const res = await request(app).post('/api/claims/5/void').send({ reason: 'Sent in error' });
    expect(res.status).toBe(200);
    expect(mockStorage.updateClaim).toHaveBeenCalledWith(5, { status: 'voided' });
  });

  it.each([
    ['no body', undefined],
    ['an empty reason', { reason: '   ' }],
    ['a two-character reason', { reason: 'no' }],
    ['a reason over the limit', { reason: 'x'.repeat(501) }],
  ])('requires a usable reason: %s', async (_label, body) => {
    mockStorage.getClaim.mockResolvedValue(sentClaim());
    const res = await request(app).post('/api/claims/5/void').send(body as any);
    expect(res.status).toBe(400);
    nothingWritten();
  });

  it.each([
    ['already voided', sentClaim({ status: 'voided' }), [], 'already_voided'],
    ['a draft that was never sent', { id: 5, practiceId: 1, status: 'draft' }, [], 'never_sent'],
    ['a held claim that was never sent', { id: 5, practiceId: 1, status: 'held' }, [], 'never_sent'],
    ['a paid claim', sentClaim({ status: 'paid', paidAmount: '80.00' }), [], 'has_payments'],
    ['a claim with a payment recorded', sentClaim({ status: 'denied', paidAmount: '12.50' }), [], 'has_payments'],
    ['a claim with a primary payment recorded', sentClaim({ primaryPaidAmount: '40.00' }), [], 'has_payments'],
    ['a claim whose appeal has been sent', sentClaim({ status: 'denied' }), [{ id: 70, status: 'submitted' }], 'appeal_in_progress'],
    ['a claim whose appeal is in review', sentClaim({ status: 'appeal' }), [{ id: 70, status: 'in_review' }], 'appeal_in_progress'],
  ])('refuses %s', async (_label, claim, claimAppeals, code) => {
    mockStorage.getClaim.mockResolvedValue(claim);
    mockStorage.getAppealsByClaimId.mockResolvedValue(claimAppeals);

    const res = await request(app).post('/api/claims/5/void').send({ reason: 'Sent in error' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe(code);
    nothingWritten();
  });

  it.each(['therapist', 'front_desk', undefined])('is refused for role %s', async (role) => {
    mockStorage.getClaim.mockResolvedValue(sentClaim());
    mockStorage.getUser.mockResolvedValue({ id: 'u1', role, practiceId: 1 });
    const res = await request(app).post('/api/claims/5/void').send({ reason: 'Sent in error' });
    expect(res.status).toBe(403);
    nothingWritten();
  });

  it("answers for another practice's claim exactly as for a claim that does not exist", async () => {
    mockStorage.getClaim.mockResolvedValue(undefined);
    const missing = await request(app).post('/api/claims/5/void').send({ reason: 'Sent in error' });
    expect(missing.status).toBe(404);

    for (const platformAdmin of [false, true]) {
      state.caller = { practiceId: 1, platformAdmin };
      mockStorage.getClaim.mockResolvedValue(sentClaim({ practiceId: 2 }));
      const res = await request(app).post('/api/claims/5/void?practiceId=2').send({ reason: 'Sent in error', practiceId: 2 });
      expect(res.status, `platformAdmin=${platformAdmin}`).toBe(404);
      expect(res.body).toEqual(missing.body);
    }
    nothingWritten();
  });
});

describe('a voided claim stays closed', () => {
  it('cannot be marked denied', async () => {
    mockStorage.getClaim.mockResolvedValue(sentClaim({ status: 'voided' }));
    const res = await request(app).post('/api/claims/5/deny').send({ denialReason: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('voided');
    expect(mockStorage.updateClaim).not.toHaveBeenCalled();
  });

  it('is skipped by a bulk status change, which still applies to the other claims', async () => {
    mockStorage.getClaim.mockImplementation(async (id: number) =>
      id === 5 ? sentClaim({ status: 'voided' }) : sentClaim({ id, status: 'submitted' }),
    );
    const results = await bulkUpdateClaimStatus([5, 6], 'denied', 1);
    expect(results.find((r) => r.claimId === 5)).toMatchObject({ success: false });
    expect(results.find((r) => r.claimId === 6)).toMatchObject({ success: true });
    expect(mockStorage.updateClaim).toHaveBeenCalledTimes(1);
    expect(mockStorage.updateClaim.mock.calls[0][0]).toBe(6);
  });
});

describe('voidRefusalFor', () => {
  it('allows sent claims with no money and no sent appeal', () => {
    for (const status of ['submitted', 'denied', 'rejected', 'appeal']) {
      expect(voidRefusalFor(sentClaim({ status }) as any, [{ id: 1, status: 'draft' }, { id: 2, status: 'won' }]), status).toBeNull();
    }
  });

  it('treats send evidence on any of the three fields as sent', () => {
    const base = { id: 5, practiceId: 1, status: 'draft' };
    expect(voidRefusalFor(base as any, [])?.code).toBe('never_sent');
    expect(voidRefusalFor({ ...base, submittedAt: SENT } as any, [])).toBeNull();
    expect(voidRefusalFor({ ...base, clearinghouseSubmittedAt: SENT } as any, [])).toBeNull();
    expect(voidRefusalFor({ ...base, clearinghouseClaimId: 'ch-1' } as any, [])).toBeNull();
  });
});
