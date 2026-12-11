/**
 * POST /api/admin/reset-demo-data and the nightly reset.
 *
 * With the demo switch off the route does not use the reset gate at all
 * (its behaviour there is covered, unchanged, by adminDemoResetScope.test.ts).
 * With the switch on it runs only while holding the gate, and gives way if
 * the nightly reset has it or has replaced the practice meanwhile.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const DEMO = 77;
const CONFIRM = { confirm: 'RESET_ALL_DATA' };

const h = vi.hoisted(() => ({
  storage: { getUser: vi.fn(), getPractice: vi.fn(), createAuditLog: vi.fn() },
  resetDemoPracticeData: vi.fn(),
  withDemoResetGate: vi.fn(),
  DemoGateHoldExceeded: Error as unknown as new () => Error,
}));

vi.mock('../storage', () => ({ storage: h.storage }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}) }));
vi.mock('../seeds', () => ({ seedDatabase: vi.fn() }));
vi.mock('../services/demoReset', () => {
  class DemoGateHoldExceeded extends Error {}
  h.DemoGateHoldExceeded = DemoGateHoldExceeded;
  return { resetDemoPracticeData: h.resetDemoPracticeData, withDemoResetGate: h.withDemoResetGate, DemoGateHoldExceeded };
});
vi.mock('../services/cacheService', () => ({ cache: { clear: vi.fn(), getStats: vi.fn(() => ({})) } }));
vi.mock('../scheduler', () => ({ triggerHardDeletionNow: vi.fn() }));
vi.mock('../payer-integrations/adapters/payers/StediAdapter', () => ({ StediAdapter: class {} }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'u1' } };
    req.userPracticeId = DEMO;
    req.userRole = 'admin';
    next();
  },
}));

import adminRouter from '../routes/admin';

let app: Express;
const post = () => request(app).post('/api/admin/reset-demo-data').send(CONFIRM);

beforeEach(() => {
  vi.clearAllMocks();
  app = express();
  app.use(express.json());
  app.use('/api', adminRouter);
  h.storage.getUser.mockResolvedValue({ id: 'u1', role: 'admin', practiceId: DEMO });
  h.storage.getPractice.mockResolvedValue({ id: DEMO, isDemo: true });
  h.resetDemoPracticeData.mockResolvedValue({ deletedRows: 12, failedSteps: [], reseededPracticeId: DEMO });
  // By default the gate is free: run what it is given.
  h.withDemoResetGate.mockImplementation(async (_mode: string, fn: () => Promise<unknown>) => ({ ran: true, value: await fn() }));
  delete process.env.DEMO_ENVIRONMENT;
});
afterEach(() => {
  delete process.env.DEMO_ENVIRONMENT;
});

describe('demo switch off', () => {
  it('the gate is not used; the reset runs directly and answers as before', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Deleted 12 rows and re-seeded demo data.', deletedRows: 12 });
    expect(h.withDemoResetGate).not.toHaveBeenCalled();
    expect(h.resetDemoPracticeData).toHaveBeenCalledWith(DEMO);
  });
});

describe('demo switch on', () => {
  beforeEach(() => {
    process.env.DEMO_ENVIRONMENT = 'true';
  });

  it('runs holding the gate exclusively, and answers as before', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Deleted 12 rows and re-seeded demo data.', deletedRows: 12 });
    expect(h.withDemoResetGate).toHaveBeenCalledTimes(1);
    expect(h.withDemoResetGate.mock.calls[0][0]).toBe('exclusive');
    expect(h.resetDemoPracticeData).toHaveBeenCalledWith(DEMO);
    expect(h.storage.createAuditLog).toHaveBeenCalledTimes(1);
  });

  it('the nightly reset (or another manual reset) holds the gate: 503, nothing is reset, nothing is audited as done', async () => {
    h.withDemoResetGate.mockResolvedValue({ ran: false });
    const res = await post();
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('10');
    expect(h.resetDemoPracticeData).not.toHaveBeenCalled();
    expect(h.storage.createAuditLog).not.toHaveBeenCalled();
  });

  it('a reset that runs past the gate\'s hold limit: 503 with Retry-After, not reported as done', async () => {
    h.withDemoResetGate.mockImplementation(async () => { throw new h.DemoGateHoldExceeded(); });
    const res = await post();
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('10');
    expect(h.storage.createAuditLog).not.toHaveBeenCalled();
  });

  it('the nightly reset replaced the practice while this request waited: 409, and the stale practice is not reset or re-seeded', async () => {
    h.storage.getPractice
      .mockResolvedValueOnce({ id: DEMO, isDemo: true }) // the check before the wait
      .mockResolvedValueOnce(undefined); // inside the gate: gone
    const res = await post();
    expect(res.status).toBe(409);
    expect(h.resetDemoPracticeData).not.toHaveBeenCalled();
    expect(h.storage.createAuditLog).not.toHaveBeenCalled();
  });

  it('inside the gate the practice must still be a demo practice', async () => {
    h.storage.getPractice.mockResolvedValueOnce({ id: DEMO, isDemo: true }).mockResolvedValueOnce({ id: DEMO, isDemo: false });
    expect((await post()).status).toBe(409);
    expect(h.resetDemoPracticeData).not.toHaveBeenCalled();
  });

  it('the caller-practice, role and confirmation checks all come before the gate', async () => {
    expect((await request(app).post('/api/admin/reset-demo-data').send({})).status).toBe(400);
    h.storage.getPractice.mockResolvedValue({ id: DEMO, isDemo: false });
    expect((await post()).status).toBe(403);
    expect(h.withDemoResetGate).not.toHaveBeenCalled();
  });
});
