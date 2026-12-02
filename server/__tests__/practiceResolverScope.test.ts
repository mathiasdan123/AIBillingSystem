/**
 * Which practice the route files on the shared helper act in
 * (utils/practiceScope.ts): the caller's own, for every caller.
 *
 *   routes/appointments.ts       GET /api/appointments
 *   routes/notifications.ts      GET /api/reminders/upcoming, GET|PATCH /api/notification-preferences/me
 *   routes/treatment-plans.ts    GET /api/goal-templates
 *   routes/onboarding.ts         GET /api/onboarding/status, PUT /step, POST /complete
 *   routes/billing-tasks.ts      GET /api/billing-tasks, GET /summary
 *   routes/baaRoutes.ts          GET|POST /api/baa
 *
 * A practice named in the request does not change the practice a route acts
 * in, and a caller with no practice is refused: no route here acts in some
 * default practice.
 *
 * MOCKED so this runs under plain `npm test`: storage, the database handle
 * and isAuthenticated -- the stand-in sets the request shape the real one
 * leaves behind and does NOT apply the real one's no-practice check, so what
 * is tested here is each route's own behavior. The real middleware and the
 * database are exercised in practiceResolverScope.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, dbCalls } = vi.hoisted(() => {
  const names = [
    'getUser', 'getPractice', 'updatePractice', 'getAppointments', 'getAppointmentsByDateRange', 'countAppointmentsByDateRange',
    'getAppointment', 'getUpcomingAppointments', 'getGoalTemplates', 'getBaaRecords', 'createBaaRecord', 'getBaaRecordById',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return { mockStorage, dbCalls: { count: 0 } };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => {
  // Any query builder call is counted and resolves to no rows.
  const chain: any = new Proxy(function () {}, {
    get: (_t, prop) => (prop === 'then' ? (resolve: any) => resolve([]) : chain),
    apply: () => chain,
  });
  const db = new Proxy({}, { get: () => (...args: any[]) => { dbCalls.count++; return chain(...args); } });
  return { db, pool: null, getDb: async () => db, getPool: () => null, dbReady: Promise.resolve() };
});
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/stripeService', () => ({}));
vi.mock('../services/notificationPreferencesService', () => ({
  getStaffPreferences: vi.fn(async (_userId: string, practiceId: number) => ({ practiceId })),
  updatePreferences: vi.fn(async () => ({})),
}));

let caller: { sub: string; practiceId?: number | null; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId ?? undefined;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
  setupAuth: vi.fn(),
}));

import appointmentsRouter from '../routes/appointments';
import notificationsRouter from '../routes/notifications';
import treatmentPlansRouter from '../routes/treatment-plans';
import onboardingRouter from '../routes/onboarding';
import billingTasksRouter from '../routes/billing-tasks';
import { registerBaaRoutes } from '../routes/baaRoutes';
import { getStaffPreferences } from '../services/notificationPreferencesService';

const OWN = 22;
const OTHER = 11;
const NO_PRACTICE = { message: 'Your account is not assigned to a practice.', code: 'NO_PRACTICE' };

const as = (role: string, practiceId: number | null, isPlatformAdmin = false) => {
  caller = { sub: 'caller', practiceId, role, isPlatformAdmin };
  mockStorage.getUser.mockResolvedValue({ id: 'caller', email: 'caller@synthetic.test', practiceId, role });
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  const baa = express.Router();
  registerBaaRoutes(baa as unknown as Express);
  app.use(baa);
  app.use('/api/appointments', appointmentsRouter);
  app.use('/api', treatmentPlansRouter);
  app.use('/api/onboarding', onboardingRouter);
  app.use('/api', notificationsRouter);
  app.use('/api/billing-tasks', billingTasksRouter);
  return app;
}

/** Every practice id any mocked storage method was handed as its first argument. */
const practicesAskedFor = () =>
  Object.values(mockStorage).flatMap((fn: any) => fn.mock.calls.map((c: any[]) => c[0])).filter((v) => typeof v === 'number');

describe('route files on the shared practice helper', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    dbCalls.count = 0;
    mockStorage.getPractice.mockImplementation(async (id: number) => ({ id, onboardingStep: 2, onboardingCompleted: false }));
    mockStorage.updatePractice.mockImplementation(async (id: number, d: any) => ({ id, ...d }));
    mockStorage.getAppointments.mockResolvedValue([]);
    mockStorage.getUpcomingAppointments.mockResolvedValue([]);
    mockStorage.getGoalTemplates.mockResolvedValue([]);
    mockStorage.getBaaRecords.mockResolvedValue([]);
    mockStorage.createBaaRecord.mockImplementation(async (d: any) => ({ id: 1, ...d }));
    app = buildApp();
  });

  describe("act in the caller's own practice, whatever practice the request names", () => {
    const LISTS: Array<[string, string, () => any[][]]> = [
      ['GET /api/appointments', `/api/appointments?practiceId=${OTHER}`, () => mockStorage.getAppointments.mock.calls],
      ['GET /api/reminders/upcoming', `/api/reminders/upcoming?practiceId=${OTHER}`, () => mockStorage.getUpcomingAppointments.mock.calls],
      ['GET /api/goal-templates', `/api/goal-templates?practiceId=${OTHER}`, () => mockStorage.getGoalTemplates.mock.calls],
      ['GET /api/onboarding/status', `/api/onboarding/status?practiceId=${OTHER}`, () => mockStorage.getPractice.mock.calls],
      ['GET /api/notification-preferences/me', `/api/notification-preferences/me?practiceId=${OTHER}`, () => (getStaffPreferences as any).mock.calls.map((c: any[]) => [c[1]])],
    ];
    for (const [name, url, calls] of LISTS) {
      it(name, async () => {
        for (const [role, platform] of [['admin', false], ['therapist', false], ['billing', false], ['admin', true]] as Array<[string, boolean]>) {
          vi.clearAllMocks();
          as(role, OWN, platform);
          const res = await request(app).get(url);
          expect(res.status, `${role} platform=${platform}`).toBe(200);
          expect(calls().map((c) => c[0]), `${role} platform=${platform}`).toEqual([OWN]);
          expect(practicesAskedFor()).not.toContain(OTHER);
          expect(practicesAskedFor()).not.toContain(1);
        }
      });
    }

    it('PUT /api/onboarding/step and POST /api/onboarding/complete write to the caller’s own practice', async () => {
      as('admin', OWN, true);
      expect((await request(app).put(`/api/onboarding/step?practiceId=${OTHER}`).send({ step: 3, practiceId: OTHER })).status).toBe(200);
      expect((await request(app).post(`/api/onboarding/complete?practiceId=1`).send({ practiceId: 1 })).status).toBe(200);
      expect(practicesAskedFor().every((id) => id === OWN)).toBe(true);
    });
  });

  describe('a caller who belongs to no practice is refused, and nothing is asked of any practice', () => {
    const REFUSED: Array<[string, (a: Express) => request.Test]> = [
      ['GET /api/goal-templates', (a) => request(a).get('/api/goal-templates?practiceId=1')],
      ['GET /api/onboarding/status', (a) => request(a).get('/api/onboarding/status')],
      ['PUT /api/onboarding/step', (a) => request(a).put('/api/onboarding/step').send({ step: 3 })],
      ['POST /api/onboarding/complete', (a) => request(a).post('/api/onboarding/complete').send({})],
      ['GET /api/onboarding/checklist', (a) => request(a).get('/api/onboarding/checklist')],
      ['GET /api/billing-tasks', (a) => request(a).get('/api/billing-tasks')],
      ['GET /api/billing-tasks/summary', (a) => request(a).get('/api/billing-tasks/summary')],
      ['GET /api/notification-preferences/me', (a) => request(a).get('/api/notification-preferences/me')],
      ['PATCH /api/notification-preferences/me', (a) => request(a).patch('/api/notification-preferences/me').send({})],
    ];
    for (const [name, send] of REFUSED) {
      it(name, async () => {
        for (const [role, platform] of [['admin', false], ['therapist', false], ['billing', false], ['admin', true]] as Array<[string, boolean]>) {
          vi.clearAllMocks();
          dbCalls.count = 0;
          as(role, null, platform);
          const res = await send(app);
          expect(res.status, `${role} platform=${platform}`).toBe(403);
          expect(res.body, `${role} platform=${platform}`).toEqual(NO_PRACTICE);
          expect(practicesAskedFor(), `${role} platform=${platform}`).toEqual([]);
          expect(dbCalls.count, `${role} platform=${platform}`).toBe(0);
          expect((getStaffPreferences as any).mock.calls).toEqual([]);
        }
      });
    }

    it('the routes that resolve the practice by throwing do not answer with data either', async () => {
      for (const url of ['/api/appointments?practiceId=1', '/api/reminders/upcoming?practiceId=1']) {
        for (const [role, platform] of [['admin', false], ['therapist', false], ['admin', true]] as Array<[string, boolean]>) {
          vi.clearAllMocks();
          as(role, null, platform);
          const res = await request(app).get(url);
          expect(res.status, `${url} ${role}`).toBeGreaterThanOrEqual(400);
          expect(practicesAskedFor(), `${url} ${role}`).toEqual([]);
        }
      }
    });
  });

  describe('GET|POST /api/baa', () => {
    it('a platform admin with no practice gets an empty list and creates nothing, instead of acting in a default practice', async () => {
      as('admin', null, true);
      const list = await request(app).get('/api/baa');
      expect(list.status).toBe(200);
      expect(list.body).toEqual([]);
      expect((await request(app).post('/api/baa').send({ vendorName: 'Synthetic Vendor' })).status).toBe(400);
      expect(mockStorage.getBaaRecords).not.toHaveBeenCalled();
      expect(mockStorage.createBaaRecord).not.toHaveBeenCalled();
    });

    it('an ordinary admin stays in their own practice; the platform function is unchanged', async () => {
      as('admin', OWN, false);
      await request(app).get(`/api/baa?practiceId=${OTHER}`);
      expect(mockStorage.getBaaRecords.mock.calls).toEqual([[OWN]]);
      mockStorage.getBaaRecords.mockClear();
      as('admin', OWN, true);
      await request(app).get(`/api/baa?practiceId=${OTHER}`);
      expect(mockStorage.getBaaRecords.mock.calls).toEqual([[OTHER]]);
    });
  });
});
