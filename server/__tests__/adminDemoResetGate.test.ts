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
  runGatedDemoPracticeReset: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: h.storage }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}) }));
vi.mock('../seeds', () => ({ seedDatabase: vi.fn() }));
vi.mock('../services/demoReset', () => ({ resetDemoPracticeData: h.resetDemoPracticeData, runGatedDemoPracticeReset: h.runGatedDemoPracticeReset }));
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
  // By default the gated reset succeeds.
  h.runGatedDemoPracticeReset.mockResolvedValue({ kind: 'reset', outcome: { deletedRows: 12, failedSteps: [], reseededPracticeId: DEMO } });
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
    expect(h.runGatedDemoPracticeReset).not.toHaveBeenCalled();
    expect(h.resetDemoPracticeData).toHaveBeenCalledWith(DEMO);
  });
});

describe('demo switch on', () => {
  beforeEach(() => {
    process.env.DEMO_ENVIRONMENT = 'true';
  });

  it('runs the gate-tied reset, never the ungated one, and answers as before', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Deleted 12 rows and re-seeded demo data.', deletedRows: 12 });
    expect(h.runGatedDemoPracticeReset).toHaveBeenCalledTimes(1);
    expect(h.runGatedDemoPracticeReset).toHaveBeenCalledWith(DEMO);
    expect(h.resetDemoPracticeData).not.toHaveBeenCalled();
    expect(h.storage.createAuditLog).toHaveBeenCalledTimes(1);
  });

  it('the gate is busy: 503 with Retry-After, nothing audited as done', async () => {
    h.runGatedDemoPracticeReset.mockResolvedValue({ kind: 'busy' });
    const res = await post();
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('10');
    expect(h.storage.createAuditLog).not.toHaveBeenCalled();
  });

  it('interrupted and confirmed undone: only then is the caller told to try again', async () => {
    h.runGatedDemoPracticeReset.mockResolvedValue({ kind: 'stopped', undone: true });
    const res = await post();
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('10');
    expect(h.storage.createAuditLog).not.toHaveBeenCalled();
  });

  it('interrupted and NOT confirmed undone: 500, no Retry-After, not reported as done', async () => {
    h.runGatedDemoPracticeReset.mockResolvedValue({ kind: 'stopped', undone: false });
    const res = await post();
    expect(res.status).toBe(500);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.body.message).toMatch(/could not be confirmed/);
    expect(h.storage.createAuditLog).not.toHaveBeenCalled();
  });

  it('removed but not seeded again: 500 saying so, no Retry-After', async () => {
    h.runGatedDemoPracticeReset.mockResolvedValue({ kind: 'incomplete' });
    const res = await post();
    expect(res.status).toBe(500);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.body.message).toMatch(/Run the reset again/);
    expect(h.storage.createAuditLog).not.toHaveBeenCalled();
  });

  it('the practice was replaced while this request waited: 409, nothing audited', async () => {
    h.runGatedDemoPracticeReset.mockResolvedValue({ kind: 'replaced' });
    const res = await post();
    expect(res.status).toBe(409);
    expect(h.storage.createAuditLog).not.toHaveBeenCalled();
  });

  it('the caller-practice, role and confirmation checks all come before the gate', async () => {
    expect((await request(app).post('/api/admin/reset-demo-data').send({})).status).toBe(400);
    h.storage.getPractice.mockResolvedValue({ id: DEMO, isDemo: false });
    expect((await post()).status).toBe(403);
    expect(h.runGatedDemoPracticeReset).not.toHaveBeenCalled();
  });
});
