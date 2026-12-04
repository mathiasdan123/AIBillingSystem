/**
 * Which practice the account, admin, messaging, credentialing, webhook and
 * incident route files act in, now that they use the shared helper
 * (utils/practiceScope.ts): the caller's own, for every caller.
 *
 *   routes/auth.ts            GET /api/users, /api/invites, /api/therapists,
 *                             POST /api/therapists, PATCH /api/users/:id/role
 *   routes/admin.ts           POST /api/admin/payer-credentials,
 *                             /eligibility-sweep/run, /stedi-enrollment-sync/run
 *   routes/messages.ts        GET|POST /api/messages/conversations,
 *                             GET /api/messages/unread-count
 *   routes/credentialing.ts   GET /api/credentialing, /at-risk, /expiring,
 *                             POST /api/credentialing, /draft-packet
 *   routes/webhooks.ts        GET|POST /api/webhooks, DELETE /api/webhooks/:id
 *   routes/breachNotificationRoutes.ts
 *                             GET|POST /api/admin/breach-incidents
 *
 * A practice named in the request, in the query string or the body, does not
 * change the practice a route acts in, and a caller with no practice gets no
 * data and causes no write: no route here acts in some default practice.
 *
 * MOCKED so this runs under plain `npm test`: storage, the database handle
 * (which records the conditions and rows it is handed), the sweep, sync,
 * webhook and drafting services (so nothing leaves the process and no model
 * is called), the outbound-URL check, and isAuthenticated -- the stand-in
 * sets the request shape the real one leaves behind and does NOT apply the
 * real one's no-practice check, so what is tested here is each route's own
 * behavior. The real middleware and the database are exercised in
 * practiceResolverScope.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, mockServices, mockAudit, dbState } = vi.hoisted(() => {
  const names = [
    'getUser', 'getUsersByPractice', 'getInvitesByPractice', 'getTherapistsByPractice', 'upsertUser', 'updateUserRole',
    'upsertPayerCredentials', 'getPatient', 'getConversations', 'createConversation', 'createMessage', 'getUnreadCount',
    'getPractice', 'getBreachIncidentsByPractice', 'createBreachIncident', 'createAuditLog',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return {
    mockStorage,
    mockServices: {
      runDailyEligibilitySweep: vi.fn(),
      syncStediEnrollments: vi.fn(),
      registerWebhook: vi.fn(),
      listWebhooks: vi.fn(),
      deleteWebhook: vi.fn(),
      draftCredentialingPacketLetter: vi.fn(),
    },
    mockAudit: { logAuditEvent: vi.fn() },
    dbState: { count: 0, handed: [] as any[] },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => {
  const link = (): any => new Proxy(function () {}, {
    get: (_t, prop) => {
      if (prop === 'then') return (resolve: any) => resolve([]);
      return (...args: any[]) => {
        if (prop === 'where' || prop === 'values' || prop === 'set') dbState.handed.push(...args);
        return link();
      };
    },
  });
  const db = new Proxy({}, { get: () => () => { dbState.count++; return link(); } });
  return { db, pool: null, getDb: async () => db, getPool: () => null, dbReady: Promise.resolve() };
});
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/dailyEligibilitySweepService', () => ({ runDailyEligibilitySweep: mockServices.runDailyEligibilitySweep }));
vi.mock('../services/stediEnrollmentSyncService', () => ({ syncStediEnrollments: mockServices.syncStediEnrollments }));
vi.mock('../services/webhookService', () => ({
  registerWebhook: mockServices.registerWebhook,
  listWebhooks: mockServices.listWebhooks,
  deleteWebhook: mockServices.deleteWebhook,
  WEBHOOK_EVENT_TYPES: ['claim.submitted', 'claim.paid'],
}));
vi.mock('../services/credentialingAiService', () => ({ draftCredentialingPacketLetter: mockServices.draftCredentialingPacketLetter }));
vi.mock('../utils/ssrf', () => ({ assertSafeOutboundUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../middleware/auditMiddleware', () => mockAudit);
vi.mock('../email', () => ({ sendBreachNotificationAlert: vi.fn() }));
vi.mock('../scheduler', () => ({ triggerHardDeletionNow: vi.fn() }));
vi.mock('../services/cacheService', () => ({ cache: { clear: vi.fn(), getStats: vi.fn(), del: vi.fn() } }));
vi.mock('../payer-integrations/adapters/payers/StediAdapter', () => ({ StediAdapter: class {} }));
vi.mock('../middleware/mfa-required', () => ({
  setMfaVerified: vi.fn(),
  clearMfaVerification: vi.fn(),
  isMfaSessionValid: vi.fn().mockReturnValue(true),
  getMfaSessionTimeRemaining: vi.fn().mockReturnValue(1_800_000),
  MFA_PROTECTED_ROUTES: [],
  MFA_CONFIG: { sessionTimeout: 1_800_000, sessionTimeoutMinutes: 30 },
}));
vi.mock('../middleware/rate-limiter', () => ({
  authLimiter: (_req: any, _res: any, next: any) => next(),
  mfaChallengeLimiter: (_req: any, _res: any, next: any) => next(),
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

import authRouter from '../routes/auth';
import adminRouter from '../routes/admin';
import messagesRouter from '../routes/messages';
import credentialingRouter from '../routes/credentialing';
import webhooksRouter from '../routes/webhooks';
import { registerBreachNotificationRoutes } from '../routes/breachNotificationRoutes';

const OWN = 22;
const OTHER = 11;
const PATIENT = 5; // a patient of the caller's own practice
const PATIENT_ELSEWHERE = 6; // a patient of the practice the request names

/** Staff other than the caller, looked up by id by the role-change route. */
const STAFF: Record<string, any> = {
  'staff-own': { id: 'staff-own', email: 'staff-own@synthetic.test', practiceId: OWN, role: 'therapist' },
  'staff-elsewhere': { id: 'staff-elsewhere', email: 'staff-elsewhere@synthetic.test', practiceId: OTHER, role: 'therapist' },
};

const as = (role: string, practiceId: number | null, isPlatformAdmin = false) => {
  caller = { sub: 'caller', practiceId, role, isPlatformAdmin };
  mockStorage.getUser.mockImplementation(async (id: string) =>
    id === 'caller' ? { id: 'caller', email: 'caller@synthetic.test', firstName: 'Syn', lastName: 'Caller', practiceId, role } : STAFF[id]);
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  registerBreachNotificationRoutes(app);
  app.use('/api', authRouter);
  app.use('/api', messagesRouter);
  app.use('/api', adminRouter);
  app.use('/api', webhooksRouter);
  app.use('/api/credentialing', credentialingRouter);
  return app;
}

/** Every practice id the database handle was handed: in a row to write, or bound into a condition. */
const practicesHandedToDb = (): number[] => {
  const out: number[] = [];
  const walk = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (Array.isArray(node.queryChunks)) return walk(node.queryChunks);
    if ('encoder' in node && typeof node.value === 'number') out.push(node.value);
  };
  for (const handed of dbState.handed) {
    if (handed && typeof handed.practiceId === 'number') out.push(handed.practiceId);
    else walk(handed);
  }
  return out;
};

/** Every practice id handed to any mocked storage method, service or the database, wherever it sits in the arguments. */
const practicesAskedFor = (): number[] => {
  const out: number[] = [...practicesHandedToDb()];
  for (const fn of [...Object.values(mockStorage), ...Object.values(mockServices), mockAudit.logAuditEvent] as any[]) {
    if (fn === mockStorage.getUser || fn === mockStorage.getPatient) continue; // looked up by record id, not by practice
    for (const call of fn.mock.calls) {
      for (const arg of call) {
        if (typeof arg === 'number') out.push(arg);
        else if (arg && typeof arg === 'object' && typeof arg.practiceId === 'number') out.push(arg.practiceId);
      }
    }
  }
  return out;
};

const first = (fn: any) => () => fn.mock.calls.map((c: any[]) => c[0]);
const firstPractice = (fn: any) => () => fn.mock.calls.map((c: any[]) => c[0].practiceId);
const ANY = ['admin', 'therapist', 'billing'];
const ADMIN = ['admin'];
const FINANCIAL = ['admin', 'billing'];

type Case = [string, string[], (app: Express, named: number) => request.Test, () => number[]];
/** Name, the roles the route is for, the request (naming a practice in query and body), and the practice each call acted in. */
const CASES: Case[] = [
  ['GET /api/users', ADMIN, (a, n) => request(a).get(`/api/users?practiceId=${n}`), first(mockStorage.getUsersByPractice)],
  ['GET /api/invites', ADMIN, (a, n) => request(a).get(`/api/invites?practiceId=${n}`), first(mockStorage.getInvitesByPractice)],
  ['GET /api/therapists', ANY, (a, n) => request(a).get(`/api/therapists?practiceId=${n}`), first(mockStorage.getTherapistsByPractice)],
  ['POST /api/therapists', ADMIN, (a, n) => request(a).post(`/api/therapists?practiceId=${n}`).send({ email: 'new-staff@synthetic.test', firstName: 'Syn', lastName: 'Thetic', practiceId: n }), firstPractice(mockStorage.upsertUser)],
  ['POST /api/admin/payer-credentials', FINANCIAL, (a, n) => request(a).post(`/api/admin/payer-credentials?practiceId=${n}`).send({ payerName: 'synthetic', apiKey: 'synthetic-key', practiceId: n }), first(mockStorage.upsertPayerCredentials)],
  ['POST /api/admin/eligibility-sweep/run', FINANCIAL, (a, n) => request(a).post(`/api/admin/eligibility-sweep/run?practiceId=${n}`).send({ practiceId: n }), firstPractice(mockServices.runDailyEligibilitySweep)],
  ['POST /api/admin/stedi-enrollment-sync/run', FINANCIAL, (a, n) => request(a).post(`/api/admin/stedi-enrollment-sync/run?practiceId=${n}`).send({ practiceId: n }), firstPractice(mockServices.syncStediEnrollments)],
  ['GET /api/messages/conversations', ANY, (a, n) => request(a).get(`/api/messages/conversations?practiceId=${n}`), first(mockStorage.getConversations)],
  ['GET /api/messages/unread-count', ANY, (a, n) => request(a).get(`/api/messages/unread-count?practiceId=${n}`), first(mockStorage.getUnreadCount)],
  ['POST /api/messages/conversations', ANY, (a, n) => request(a).post(`/api/messages/conversations?practiceId=${n}`).send({ patientId: PATIENT, practiceId: n }), firstPractice(mockStorage.createConversation)],
  ['GET /api/credentialing', ANY, (a, n) => request(a).get(`/api/credentialing?practiceId=${n}`), practicesHandedToDb],
  ['GET /api/credentialing/at-risk', ANY, (a, n) => request(a).get(`/api/credentialing/at-risk?practiceId=${n}`), practicesHandedToDb],
  ['GET /api/credentialing/expiring', ANY, (a, n) => request(a).get(`/api/credentialing/expiring?practiceId=${n}`), practicesHandedToDb],
  ['POST /api/credentialing', ADMIN, (a, n) => request(a).post(`/api/credentialing?practiceId=${n}`).send({ providerId: 'staff-own', providerName: 'Syn Thetic', payerName: 'Synthetic Payer', practiceId: n }), practicesHandedToDb],
  ['POST /api/credentialing/draft-packet', ANY, (a, n) => request(a).post(`/api/credentialing/draft-packet?practiceId=${n}`).send({ payerName: 'Synthetic Payer', providerName: 'Syn Thetic', practiceId: n }), first(mockStorage.getPractice)],
  ['GET /api/webhooks', ANY, (a, n) => request(a).get(`/api/webhooks?practiceId=${n}`), first(mockServices.listWebhooks)],
  ['POST /api/webhooks', ANY, (a, n) => request(a).post(`/api/webhooks?practiceId=${n}`).send({ url: 'https://hooks.synthetic.test/in', secret: 'synthetic-secret', events: ['claim.paid'], practiceId: n }), first(mockServices.registerWebhook)],
  ['DELETE /api/webhooks/:id', ANY, (a, n) => request(a).delete(`/api/webhooks/7?practiceId=${n}`), () => mockServices.deleteWebhook.mock.calls.map((c: any[]) => c[1])],
  ['GET /api/admin/breach-incidents', ADMIN, (a, n) => request(a).get(`/api/admin/breach-incidents?practiceId=${n}`), first(mockStorage.getBreachIncidentsByPractice)],
  ['POST /api/admin/breach-incidents', ADMIN, (a, n) => request(a).post(`/api/admin/breach-incidents?practiceId=${n}`).send({ practiceId: n, discoveredAt: '2026-01-02', description: 'synthetic', breachType: 'other' }), firstPractice(mockStorage.createBreachIncident)],
];
const INCIDENT_ROUTES = new Set(['GET /api/admin/breach-incidents', 'POST /api/admin/breach-incidents']);

const CALLERS: Array<[string, string, boolean]> = [
  ['an ordinary admin', 'admin', false],
  ['a therapist', 'therapist', false],
  ['a billing user', 'billing', false],
  ['a platform admin', 'admin', true],
];

function resetMocks() {
  vi.clearAllMocks();
  dbState.count = 0;
  dbState.handed = [];
  mockStorage.getUsersByPractice.mockResolvedValue([]);
  mockStorage.getInvitesByPractice.mockResolvedValue([]);
  mockStorage.getTherapistsByPractice.mockResolvedValue([]);
  mockStorage.upsertUser.mockImplementation(async (d: any) => d);
  mockStorage.updateUserRole.mockImplementation(async (id: string, role: string) => ({ ...STAFF[id], role }));
  mockStorage.upsertPayerCredentials.mockResolvedValue(undefined);
  mockStorage.getPatient.mockImplementation(async (id: number) =>
    id === PATIENT ? { id, practiceId: OWN, firstName: 'Syn', lastName: 'Thetic' }
      : id === PATIENT_ELSEWHERE ? { id, practiceId: OTHER, firstName: 'Syn', lastName: 'Elsewhere' } : undefined);
  mockStorage.getConversations.mockResolvedValue([]);
  mockStorage.createConversation.mockImplementation(async (d: any) => ({ id: 31, ...d }));
  mockStorage.getUnreadCount.mockResolvedValue(0);
  mockStorage.getPractice.mockImplementation(async (id: number) => ({ id, name: 'Synthetic' }));
  mockStorage.getBreachIncidentsByPractice.mockResolvedValue([]);
  mockStorage.createBreachIncident.mockImplementation(async (d: any) => ({ id: 41, ...d }));
  mockServices.runDailyEligibilitySweep.mockResolvedValue({ checked: 0 });
  mockServices.syncStediEnrollments.mockResolvedValue({ synced: 0 });
  mockServices.listWebhooks.mockResolvedValue([]);
  mockServices.registerWebhook.mockImplementation(async (practiceId: number, url: string) => ({ id: 7, practiceId, url, events: [], isActive: true }));
  mockServices.deleteWebhook.mockResolvedValue(true);
  mockServices.draftCredentialingPacketLetter.mockResolvedValue({ letter: 'synthetic letter', checklist: [] });
}

describe('account, admin, messaging, credentialing, webhook and incident route files on the shared practice helper', () => {
  let app: Express;

  beforeEach(() => {
    resetMocks();
    app = buildApp();
  });

  describe("act in the caller's own practice, whatever practice the request names", () => {
    for (const [name, roles, send, actedIn] of CASES) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          for (const named of [OTHER, 1]) {
            resetMocks();
            as(role, OWN, platform);
            const res = await send(app, named);
            const label = `${who} naming ${named}`;
            if (!roles.includes(role)) {
              expect(res.status, label).toBe(403);
              expect(actedIn(), label).toEqual([]);
            } else {
              expect(res.status, label).toBeLessThan(300);
              expect(actedIn().length, label).toBeGreaterThan(0);
              expect(new Set(actedIn()), label).toEqual(new Set([OWN]));
            }
            expect(practicesAskedFor(), label).not.toContain(OTHER);
            expect(practicesAskedFor(), label).not.toContain(1);
          }
        }
      });
    }
  });

  describe('a caller who belongs to no practice gets no data and causes no write, and nothing is asked of any practice', () => {
    for (const [name, roles, send, actedIn] of CASES) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          for (const named of [OTHER, 1]) {
            resetMocks();
            as(role, null, platform);
            const res = await send(app, named);
            const label = `${who} with no practice naming ${named}`;
            expect(res.status, label).toBeGreaterThanOrEqual(400);
            if (INCIDENT_ROUTES.has(name) && roles.includes(role)) {
              expect(res.status, label).toBe(403);
              expect(res.body.code, label).toBe('NO_PRACTICE');
            }
            expect(actedIn(), label).toEqual([]);
            expect(practicesAskedFor(), label).toEqual([]);
            expect(dbState.count, label).toBe(0);
          }
        }
      });
    }
  });

  describe('records reached through these routes stay in the caller\'s practice', () => {
    it('a role change reaches staff of the caller\'s own practice only, whatever practice the request names', async () => {
      for (const platform of [false, true]) {
        resetMocks();
        as('admin', OWN, platform);
        const elsewhere = await request(app).patch(`/api/users/staff-elsewhere/role?practiceId=${OTHER}`).send({ role: 'admin', practiceId: OTHER });
        expect(elsewhere.status).toBe(404);
        const missing = await request(app).patch(`/api/users/no-such-user/role?practiceId=${OTHER}`).send({ role: 'admin' });
        expect(elsewhere.body).toEqual(missing.body);
        expect(mockStorage.updateUserRole).not.toHaveBeenCalled();

        const own = await request(app).patch(`/api/users/staff-own/role?practiceId=${OTHER}`).send({ role: 'billing' });
        expect(own.status).toBe(200);
        expect(mockStorage.updateUserRole.mock.calls).toEqual([['staff-own', 'billing']]);
      }
    });

    it('a conversation is not started with a patient of the practice the request names', async () => {
      for (const [who, role, platform] of CALLERS) {
        resetMocks();
        as(role, OWN, platform);
        const res = await request(app).post(`/api/messages/conversations?practiceId=${OTHER}`).send({ patientId: PATIENT_ELSEWHERE, practiceId: OTHER });
        expect(res.status, who).toBe(404);
        expect(mockStorage.getConversations, who).not.toHaveBeenCalled();
        expect(mockStorage.createConversation, who).not.toHaveBeenCalled();
      }
    });

    it('a new staff record is created in the caller\'s own practice with the therapist role', async () => {
      as('admin', OWN, true);
      const res = await request(app).post(`/api/therapists?practiceId=${OTHER}`).send({
        email: 'new-staff@synthetic.test', firstName: 'Syn', lastName: 'Thetic', practiceId: OTHER, role: 'admin',
      });
      expect(res.status).toBe(201);
      expect(mockStorage.upsertUser.mock.calls[0][0]).toMatchObject({ practiceId: OWN, role: 'therapist' });
    });
  });
});
