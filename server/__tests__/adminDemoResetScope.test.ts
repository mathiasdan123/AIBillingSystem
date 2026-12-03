/**
 * POST /api/admin/reset-demo-data acts only in the caller's own practice,
 * and only when that practice is the demo practice. A practice named in the
 * request is ignored, and the re-seed goes through the demo practice's own
 * routine.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const DEMO = 77;
const REAL = 12;
const CONFIRM = { confirm: 'RESET_ALL_DATA' };

const { mockStorage, execute, ensureDemoPractice, seedDatabase, authCtx } = vi.hoisted(() => ({
  mockStorage: {
    getUser: vi.fn(),
    getPractice: vi.fn(),
    createAuditLog: vi.fn(),
  },
  execute: vi.fn(),
  ensureDemoPractice: vi.fn(),
  seedDatabase: vi.fn(),
  authCtx: { role: 'admin', practiceId: 12 as number | null, isPlatformAdmin: false },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: { execute }, getDb: async () => ({ execute }) }));
vi.mock('../seeds', () => ({ seedDatabase }));
vi.mock('../services/demoPractice', () => ({ ensureDemoPractice }));
vi.mock('../services/cacheService', () => ({ cache: { clear: vi.fn(), getStats: vi.fn(() => ({})) } }));
vi.mock('../scheduler', () => ({ triggerHardDeletionNow: vi.fn() }));
vi.mock('../payer-integrations/adapters/payers/StediAdapter', () => ({ StediAdapter: class {} }));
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

import adminRouter from '../routes/admin';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', adminRouter);
  return app;
}

/** Every number bound into the statements that were executed. */
function boundNumbers(): number[] {
  const numbers: number[] = [];
  for (const [statement] of execute.mock.calls) {
    for (const chunk of (statement as any)?.queryChunks ?? []) if (typeof chunk === 'number') numbers.push(chunk);
  }
  return numbers;
}
function expectNothingDone() {
  expect(execute).not.toHaveBeenCalled();
  expect(ensureDemoPractice).not.toHaveBeenCalled();
  expect(seedDatabase).not.toHaveBeenCalled();
  expect(mockStorage.createAuditLog).not.toHaveBeenCalled();
}

let app: Express;
beforeEach(() => {
  vi.clearAllMocks();
  authCtx.role = 'admin';
  authCtx.practiceId = REAL;
  authCtx.isPlatformAdmin = false;
  mockStorage.getUser.mockImplementation(async () => ({ id: 'u1', role: authCtx.role, practiceId: authCtx.practiceId }));
  mockStorage.getPractice.mockImplementation(async (id: number) =>
    id === DEMO ? { id: DEMO, isDemo: true } : id === REAL ? { id: REAL, isDemo: false } : undefined);
  execute.mockResolvedValue({ rows: [{ count: 0 }], rowCount: 1 });
  ensureDemoPractice.mockResolvedValue({ id: DEMO, isDemo: true });
  app = buildApp();
});

describe('POST /api/admin/reset-demo-data — demo practice only', () => {
  const NAMING_DEMO: Array<[string, any]> = [
    ['', CONFIRM],
    [`?practiceId=${DEMO}`, CONFIRM],
    [`?practiceId=${DEMO}`, { ...CONFIRM, practiceId: DEMO }],
  ];

  it.each([
    ['an admin', 'admin', false],
    ['a billing user', 'billing', false],
    ['a platform admin', 'admin', true],
  ])('%s of an ordinary practice is refused, whatever practice the request names', async (_who, role, platform) => {
    authCtx.role = role;
    authCtx.isPlatformAdmin = platform;
    for (const [query, body] of NAMING_DEMO) {
      const res = await request(app).post(`/api/admin/reset-demo-data${query}`).send(body);
      expect(res.status, query).toBe(403);
    }
    expectNothingDone();
  });

  it('a caller with no practice, or whose practice cannot be found, is refused', async () => {
    authCtx.practiceId = null;
    expect((await request(app).post(`/api/admin/reset-demo-data?practiceId=${DEMO}`).send(CONFIRM)).status).toBe(403);
    authCtx.practiceId = 999;
    expect((await request(app).post('/api/admin/reset-demo-data').send(CONFIRM)).status).toBe(403);
    expectNothingDone();
  });

  it('a therapist is still turned away by the role check, in the demo practice too', async () => {
    authCtx.role = 'therapist';
    authCtx.practiceId = DEMO;
    expect((await request(app).post('/api/admin/reset-demo-data').send(CONFIRM)).status).toBe(403);
    expectNothingDone();
  });

  it('the demo practice still needs the confirmation value', async () => {
    authCtx.practiceId = DEMO;
    expect((await request(app).post('/api/admin/reset-demo-data').send({})).status).toBe(400);
    expect((await request(app).post('/api/admin/reset-demo-data').send({ confirm: 'yes' })).status).toBe(400);
    expectNothingDone();
  });

  it.each(['admin', 'billing'])('a demo practice %s resets the demo practice and nothing else', async (role) => {
    authCtx.role = role;
    authCtx.practiceId = DEMO;

    const res = await request(app)
      .post(`/api/admin/reset-demo-data?practiceId=${REAL}`)
      .send({ ...CONFIRM, practiceId: REAL });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // Every statement is bound to the demo practice, and to nothing else.
    expect(execute.mock.calls.length).toBeGreaterThan(50);
    expect(new Set(boundNumbers())).toEqual(new Set([DEMO]));
    // Re-seeded through the demo practice's own routine, never the general seed.
    expect(ensureDemoPractice).toHaveBeenCalledTimes(1);
    expect(seedDatabase).not.toHaveBeenCalled();
    expect(mockStorage.createAuditLog).toHaveBeenCalledTimes(1);
    expect(mockStorage.createAuditLog.mock.calls[0][0]).toMatchObject({
      userId: 'u1', practiceId: DEMO, resourceType: 'practice', resourceId: String(DEMO),
      details: expect.objectContaining({ action: 'reset_demo_data' }),
    });
  });
});
