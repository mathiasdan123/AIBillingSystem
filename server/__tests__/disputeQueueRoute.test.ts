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

const { getDisputeQueue, createAuditLog, caller } = vi.hoisted(() => ({
  getDisputeQueue: vi.fn(),
  createAuditLog: vi.fn(async () => ({ id: 1 })),
  caller: { signedIn: true, practiceId: 12 as number | null },
}));

vi.mock('../services/disputeQueueService', () => ({ getDisputeQueue }));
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
