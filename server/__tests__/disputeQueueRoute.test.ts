/**
 * GET /api/disputes/queue.
 *
 * The queue is built for the caller's own practice and nobody else's, an
 * account with no practice is refused, and because the rows carry patient
 * names the path is treated as PHI by the MFA gate and the audit trail.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { getDisputeQueue, getDisputeOutcomes, createAuditLog, caller } = vi.hoisted(() => ({
  getDisputeQueue: vi.fn(),
  getDisputeOutcomes: vi.fn(),
  createAuditLog: vi.fn(async () => ({ id: 1 })),
  caller: { signedIn: true, practiceId: 12 as number | null },
}));

vi.mock('../services/disputeQueueService', () => ({ getDisputeQueue }));
vi.mock('../services/disputeOutcomesService', async () => {
  const OUTCOME_PERIODS = ['90d', '12m', 'all'];
  return {
    getDisputeOutcomes,
    parseOutcomePeriod: (v: unknown) => (OUTCOME_PERIODS.includes(String(v)) ? v : '12m'),
  };
});
vi.mock('../storage/audit', () => ({ createAuditLog }));
vi.mock('../storage', () => ({ storage: {} }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, res: any, next: any) => {
    if (!caller.signedIn) return res.status(401).json({ message: 'Unauthorized' });
    req.user = { claims: { sub: 'user-1' } };
    if (caller.practiceId !== null) req.userPracticeId = caller.practiceId;
    next();
  },
}));

import disputesRouter from '../routes/disputes';
import { auditMiddleware } from '../middleware/auditMiddleware';
import { requiresMfaEnforcement } from '../middleware/mfa-required';

const QUEUE = { generatedOn: '2026-12-05', summary: { total: 0 }, items: [] };
const OUTCOMES = { period: '12m', from: '2025-12-05', to: '2026-12-05', totals: { disputed: { count: 0, amount: 0 } }, byPayer: [], byReason: [] };

function makeApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', auditMiddleware);
  app.use('/api/disputes', disputesRouter);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  caller.signedIn = true;
  caller.practiceId = 12;
  getDisputeQueue.mockResolvedValue(QUEUE);
  getDisputeOutcomes.mockResolvedValue(OUTCOMES);
});

describe('GET /api/disputes/queue', () => {
  it("returns the queue for the caller's own practice", async () => {
    const res = await request(makeApp()).get('/api/disputes/queue').expect(200);
    expect(res.body).toEqual(QUEUE);
    expect(getDisputeQueue).toHaveBeenCalledTimes(1);
    expect(getDisputeQueue).toHaveBeenCalledWith(12);
  });

  it.each(['?practiceId=99', '?practiceId=0', '?practiceId=12%20OR%201=1'])(
    'ignores a practice named in the request (%s)',
    async (query) => {
      await request(makeApp()).get(`/api/disputes/queue${query}`).expect(200);
      expect(getDisputeQueue).toHaveBeenCalledWith(12);
    },
  );

  it('refuses an account that belongs to no practice, without reading anything', async () => {
    caller.practiceId = null;
    const res = await request(makeApp()).get('/api/disputes/queue').expect(403);
    expect(res.body.code).toBe('NO_PRACTICE');
    expect(getDisputeQueue).not.toHaveBeenCalled();
  });

  it('refuses a request with no session', async () => {
    caller.signedIn = false;
    await request(makeApp()).get('/api/disputes/queue').expect(401);
    expect(getDisputeQueue).not.toHaveBeenCalled();
  });

  it('answers 500 without detail when the queue cannot be built', async () => {
    getDisputeQueue.mockRejectedValue(new Error('relation "claim_follow_ups" does not exist'));
    const res = await request(makeApp()).get('/api/disputes/queue').expect(500);
    expect(res.body).toEqual({ message: 'Failed to load the dispute queue' });
  });

  it('has no write routes', async () => {
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      await request(makeApp())[method]('/api/disputes/queue').expect(404);
    }
    expect(getDisputeQueue).not.toHaveBeenCalled();
  });
});

describe('the path is treated as PHI', () => {
  it('is behind the MFA gate for every role', () => {
    for (const role of ['admin', 'billing', 'therapist', undefined]) {
      expect(requiresMfaEnforcement('/api/disputes/queue', role)).toBe(true);
    }
  });

  it('is written to the audit trail as PHI access', async () => {
    await request(makeApp()).get('/api/disputes/queue').expect(200);
    await vi.waitFor(() => expect(createAuditLog).toHaveBeenCalled());
    const entry = createAuditLog.mock.calls.at(-1)?.[0] as any;
    expect(entry.eventCategory).toBe('phi_access');
    expect(entry.resourceType).toBe('dispute');
  });
});

describe('GET /api/disputes/outcomes', () => {
  it("returns the report for the caller's own practice, for the last 12 months unless asked otherwise", async () => {
    const res = await request(makeApp()).get('/api/disputes/outcomes').expect(200);
    expect(res.body).toEqual(OUTCOMES);
    expect(getDisputeOutcomes).toHaveBeenCalledWith(12, '12m');
  });

  it.each(['90d', '12m', 'all'])('accepts the period %s', async (period) => {
    await request(makeApp()).get(`/api/disputes/outcomes?period=${period}`).expect(200);
    expect(getDisputeOutcomes).toHaveBeenCalledWith(12, period);
  });

  it('falls back to 12 months for a period it does not know', async () => {
    for (const period of ['forever', '', '90d;drop', '12m&period=all']) {
      getDisputeOutcomes.mockClear();
      await request(makeApp()).get(`/api/disputes/outcomes?period=${encodeURIComponent(period)}`).expect(200);
      expect(getDisputeOutcomes).toHaveBeenCalledWith(12, '12m');
    }
  });

  it('answers for the caller whatever practice the request names', async () => {
    await request(makeApp()).get('/api/disputes/outcomes?practiceId=99').expect(200);
    await request(makeApp()).get('/api/disputes/outcomes').send({ practiceId: 99 }).expect(200);
    for (const call of getDisputeOutcomes.mock.calls) expect(call[0]).toBe(12);
  });

  it('refuses an account with no practice, and a request with no session', async () => {
    caller.practiceId = null;
    await request(makeApp()).get('/api/disputes/outcomes').expect(403);
    caller.signedIn = false;
    await request(makeApp()).get('/api/disputes/outcomes').expect(401);
    expect(getDisputeOutcomes).not.toHaveBeenCalled();
  });

  it('answers 500 with a plain message when the report cannot be built', async () => {
    getDisputeOutcomes.mockRejectedValue(new Error('boom: internal detail'));
    const res = await request(makeApp()).get('/api/disputes/outcomes').expect(500);
    expect(res.body).toEqual({ message: 'Failed to load dispute outcomes' });
  });

  it('is treated as PHI by the MFA gate and recorded in the audit trail', async () => {
    for (const role of ['admin', 'billing', 'therapist', undefined]) {
      expect(requiresMfaEnforcement('/api/disputes/outcomes', role)).toBe(true);
    }
    await request(makeApp()).get('/api/disputes/outcomes').expect(200);
    await vi.waitFor(() => expect(createAuditLog).toHaveBeenCalled());
    const entry = createAuditLog.mock.calls.at(-1)?.[0] as any;
    expect(entry.eventCategory).toBe('phi_access');
    expect(entry.resourceType).toBe('dispute');
  });
});
