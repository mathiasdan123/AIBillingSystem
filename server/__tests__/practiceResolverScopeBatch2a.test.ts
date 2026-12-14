/**
 * Which practice the scheduling, booking, telehealth, waitlist, intake form,
 * survey, referral, document and time tracking route files act in, now that
 * they use the shared helper (utils/practiceScope.ts): the caller's own, for
 * every caller.
 *
 * A practice named in the request, in the query string or the body, does not
 * change the practice a route acts in, and a caller with no practice gets no
 * data and causes no write: no route here acts in some default practice.
 *
 * MOCKED so this runs under plain `npm test`: storage (every method is a
 * recording stand-in), the database handle (which records the conditions and
 * rows it is handed), the scheduling, intake form, document and time tracking
 * services, email, and isAuthenticated -- the stand-in sets the request shape
 * the real one leaves behind and does NOT apply the real one's no-practice
 * check, so what is tested here is each route's own behavior. The real
 * middleware and the database are exercised in
 * practiceResolverScope.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { storageFns, storageImpl, services, dbState } = vi.hoisted(() => {
  const serviceNames = [
    // schedulingOptimizer
    'analyzeSchedule', 'suggestOptimalSlots', 'generateScheduleInsights', 'getUtilizationHeatmap',
    // intakeFormService
    'createTemplate', 'getTemplates', 'getTemplate', 'updateTemplate', 'submitForm', 'getSubmissions', 'getSubmission',
    'markReviewed', 'getPendingSubmissions',
    // documentService
    'getDocumentStats', 'getDocuments', 'getDocument', 'uploadDocument', 'deleteDocument',
    // timeTrackingService
    'startTimer', 'createManualEntry', 'getTimeSummary', 'getTimeEntries',
  ];
  const services: Record<string, any> = {};
  for (const n of serviceNames) services[n] = vi.fn();
  return {
    storageFns: {} as Record<string, any>,
    storageImpl: {} as Record<string, (...args: any[]) => any>,
    services,
    dbState: { count: 0, handed: [] as any[] },
  };
});

/** What a storage method answers when a test has not said otherwise. */
const defaultAnswer = (name: string, args: any[]): any => {
  if (/Stats$/.test(name)) return {};
  if (/^(get|expire)/.test(name) && /(s|Availability|Waitlist|ForSlot|FollowUp)$/.test(name)) return [];
  if (/^(create|upsert|set|add|update|start|end)/.test(name)) {
    const row = [...args].reverse().find((a) => a && typeof a === 'object' && !Array.isArray(a)) ?? {};
    return { id: 31, ...row };
  }
  return undefined;
};

vi.mock('../storage', () => ({
  storage: new Proxy({}, {
    get: (_t, name: string) => {
      if (!storageFns[name]) {
        storageFns[name] = vi.fn(async (...args: any[]) =>
          storageImpl[name] ? storageImpl[name](...args) : defaultAnswer(name, args));
      }
      return storageFns[name];
    },
  }),
}));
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
vi.mock('../services/schedulingOptimizer', () => ({
  analyzeSchedule: services.analyzeSchedule,
  suggestOptimalSlots: services.suggestOptimalSlots,
  generateScheduleInsights: services.generateScheduleInsights,
  getUtilizationHeatmap: services.getUtilizationHeatmap,
}));
vi.mock('../services/intakeFormService', () => ({
  createTemplate: services.createTemplate,
  getTemplates: services.getTemplates,
  getTemplate: services.getTemplate,
  updateTemplate: services.updateTemplate,
  submitForm: services.submitForm,
  getSubmissions: services.getSubmissions,
  getSubmission: services.getSubmission,
  markReviewed: services.markReviewed,
  getPendingSubmissions: services.getPendingSubmissions,
}));
vi.mock('../services/documentService', () => ({
  getDocumentStats: services.getDocumentStats,
  getDocuments: services.getDocuments,
  getDocument: services.getDocument,
  uploadDocument: services.uploadDocument,
  deleteDocument: services.deleteDocument,
}));
vi.mock('../services/timeTrackingService', () => ({
  startTimer: services.startTimer,
  createManualEntry: services.createManualEntry,
  getTimeSummary: services.getTimeSummary,
  getTimeEntries: services.getTimeEntries,
}));
vi.mock('../services/emailService', () => ({ sendEmail: vi.fn().mockResolvedValue({ success: true }) }));
vi.mock('../email', () => ({ isEmailConfigured: () => false }));
vi.mock('../services/smsService', () => ({ sendSMS: vi.fn(), isSMSConfigured: () => false }));
vi.mock('../services/phiEncryptionService', () => ({ decryptField: (v: any) => v }));
vi.mock('../middleware/rate-limiter', () => ({ telehealthJoinLimiter: (_req: any, _res: any, next: any) => next(), telehealthTokenLimiter: (_req: any, _res: any, next: any) => next() }));

let caller: { sub: string; practiceId?: number | null; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId ?? undefined;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
}));

import bookingRouter from '../routes/booking';
import schedulingRouter from '../routes/scheduling';
import telehealthRouter from '../routes/telehealth';
import waitlistRouter from '../routes/waitlist';
import intakeFormsRouter from '../routes/intake-forms';
import surveysRouter from '../routes/surveys';
import referralsRouter from '../routes/referrals';
import documentsRouter from '../routes/documents';
import timeTrackingRouter from '../routes/time-tracking';

const OWN = 22;
const OTHER = 11;
const RECORD = 7; // id of a record reached by id
const PATIENT = 5;

const as = (role: string, practiceId: number | null, isPlatformAdmin = false) => {
  caller = { sub: 'caller', practiceId, role, isPlatformAdmin };
  storageImpl.getUser = async () => ({ id: 'caller', email: 'caller@synthetic.test', firstName: 'Syn', lastName: 'Caller', practiceId, role });
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', telehealthRouter);
  app.use('/api/surveys', surveysRouter);
  app.use('/api', waitlistRouter);
  app.use('/api', bookingRouter);
  app.use('/api', referralsRouter);
  app.use('/api/documents', documentsRouter);
  app.use('/api/scheduling', schedulingRouter);
  app.use('/api/time-tracking', timeTrackingRouter);
  app.use('/api/intake-forms', intakeFormsRouter);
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

/** Storage methods that look a record up by its own id; their numeric argument is not a practice. */
const BY_RECORD_ID = /^(getUser|getPatient|getPatientsByIds|getAppointment|getAppointmentType|getAppointmentRequest|getTelehealthSession|getWaitlistEntry|getOnlineBooking|updateAppointmentRequest|updateTelehealthSession|startTelehealthSession|endTelehealthSession|updateWaitlistEntry)$/;

/** Every number that reached storage, a service or the database as a practice. */
const practicesAskedFor = (): number[] => {
  const out: number[] = [...practicesHandedToDb()];
  const scan = (calls: any[][]) => {
    for (const call of calls) {
      for (const arg of call) {
        if (typeof arg === 'number') out.push(arg);
        else if (arg && typeof arg === 'object' && typeof arg.practiceId === 'number') out.push(arg.practiceId);
      }
    }
  };
  for (const [name, fn] of Object.entries(storageFns)) {
    if (BY_RECORD_ID.test(name)) {
      for (const call of fn.mock.calls) for (const arg of call) if (arg && typeof arg === 'object' && typeof arg.practiceId === 'number') out.push(arg.practiceId);
      continue;
    }
    scan(fn.mock.calls);
  }
  for (const [name, fn] of Object.entries(services)) {
    // These two are handed the request body whole and read named fields from it; the practice is positional.
    if (name === 'createTemplate' || name === 'updateTemplate') {
      for (const call of fn.mock.calls) for (const arg of call) if (typeof arg === 'number') out.push(arg);
      continue;
    }
    scan(fn.mock.calls);
  }
  return out;
};

const ANY = ['admin', 'therapist', 'billing'];
const FINANCIAL = ['admin', 'billing'];
const SLOT = { date: '2027-01-11', startTime: '10:00', endTime: '11:00' };

type Send = (app: Express, named: number) => request.Test;
type Case = [string, string[], Send];
const q = (n: number) => `practiceId=${n}`;
const RANGE = 'start=2027-01-01&end=2027-01-31';

/**
 * Routes that hand the practice to storage, a service or the database. Each
 * request names another practice in the query string and, where there is a
 * body, in the body too. Record ids in the paths are not practice ids.
 */
const CASES: Case[] = [
  // booking.ts
  ['GET /api/booking/appointment-types', ANY, (a, n) => request(a).get(`/api/booking/appointment-types?${q(n)}`)],
  ['POST /api/booking/appointment-types', FINANCIAL, (a, n) => request(a).post(`/api/booking/appointment-types?${q(n)}`).send({ name: 'Synthetic', duration: 45, practiceId: n })],
  ['GET /api/booking/availability', ANY, (a, n) => request(a).get(`/api/booking/availability?${q(n)}`)],
  ['POST /api/booking/availability', ANY, (a, n) => request(a).post(`/api/booking/availability?${q(n)}`).send({ therapistId: 'caller', dayOfWeek: 2, startTime: '09:00', endTime: '12:00', practiceId: n })],
  ['POST /api/booking/time-off', ANY, (a, n) => request(a).post(`/api/booking/time-off?${q(n)}`).send({ therapistId: 'caller', startDate: '2027-01-11', endDate: '2027-01-12', practiceId: n })],
  ['GET /api/booking/settings', ANY, (a, n) => request(a).get(`/api/booking/settings?${q(n)}`)],
  ['POST /api/booking/settings', FINANCIAL, (a, n) => request(a).post(`/api/booking/settings?${q(n)}`).send({ isEnabled: true, practiceId: n })],
  ['GET /api/booking/bookings', ANY, (a, n) => request(a).get(`/api/booking/bookings?${q(n)}`)],
  ['GET /api/appointment-requests', ANY, (a, n) => request(a).get(`/api/appointment-requests?${q(n)}`)],
  // scheduling.ts
  ['GET /api/scheduling/utilization', ANY, (a, n) => request(a).get(`/api/scheduling/utilization?${RANGE}&${q(n)}`)],
  ['GET /api/scheduling/insights', ANY, (a, n) => request(a).get(`/api/scheduling/insights?${RANGE}&${q(n)}`)],
  ['GET /api/scheduling/analysis', ANY, (a, n) => request(a).get(`/api/scheduling/analysis?${RANGE}&therapistId=caller&${q(n)}`)],
  ['GET /api/scheduling/optimal-slots', ANY, (a, n) => request(a).get(`/api/scheduling/optimal-slots?${RANGE}&therapistId=caller&${q(n)}`)],
  // telehealth.ts
  ['GET /api/telehealth/settings', ANY, (a, n) => request(a).get(`/api/telehealth/settings?${q(n)}`)],
  ['POST /api/telehealth/settings', FINANCIAL, (a, n) => request(a).post(`/api/telehealth/settings?${q(n)}`).send({ isEnabled: true, practiceId: n })],
  ['GET /api/telehealth/sessions', ANY, (a, n) => request(a).get(`/api/telehealth/sessions?${q(n)}`)],
  ['GET /api/telehealth/sessions/today', ANY, (a, n) => request(a).get(`/api/telehealth/sessions/today?${q(n)}`)],
  // waitlist.ts
  ['GET /api/waitlist', ANY, (a, n) => request(a).get(`/api/waitlist?${q(n)}`)],
  ['GET /api/waitlist/stats', ANY, (a, n) => request(a).get(`/api/waitlist/stats?${q(n)}`)],
  ['POST /api/waitlist/auto-fill', ANY, (a, n) => request(a).post(`/api/waitlist/auto-fill?${q(n)}`).send({ ...SLOT, practiceId: n })],
  ['POST /api/waitlist/find-matches', ANY, (a, n) => request(a).post(`/api/waitlist/find-matches?${q(n)}`).send({ date: SLOT.date, time: SLOT.startTime, practiceId: n })],
  ['POST /api/waitlist/expire', FINANCIAL, (a, n) => request(a).post(`/api/waitlist/expire?${q(n)}`).send({ practiceId: n })],
  // intake-forms.ts
  ['GET /api/intake-forms/templates', ANY, (a, n) => request(a).get(`/api/intake-forms/templates?${q(n)}`)],
  ['GET /api/intake-forms/templates/:id', ANY, (a, n) => request(a).get(`/api/intake-forms/templates/${RECORD}?${q(n)}`)],
  ['POST /api/intake-forms/templates', ANY, (a, n) => request(a).post(`/api/intake-forms/templates?${q(n)}`).send({ name: 'Synthetic', questions: [{ id: 'q', text: 'Q' }], practiceId: n })],
  ['PUT /api/intake-forms/templates/:id', ANY, (a, n) => request(a).put(`/api/intake-forms/templates/${RECORD}?${q(n)}`).send({ name: 'Synthetic', practiceId: n })],
  ['GET /api/intake-forms/submissions', ANY, (a, n) => request(a).get(`/api/intake-forms/submissions?${q(n)}`)],
  ['GET /api/intake-forms/pending', ANY, (a, n) => request(a).get(`/api/intake-forms/pending?${q(n)}`)],
  ['GET /api/intake-forms/submissions/:id', ANY, (a, n) => request(a).get(`/api/intake-forms/submissions/${RECORD}?${q(n)}`)],
  ['POST /api/intake-forms/submissions', ANY, (a, n) => request(a).post(`/api/intake-forms/submissions?${q(n)}`).send({ templateId: RECORD, patientId: PATIENT, responses: { q: 'a' }, practiceId: n })],
  // POST /api/intake-forms/submissions/:id/review is left out: it reads the reviewing user from a field a
  // real session does not set, so it answers 401 before it reaches anything.
  // surveys.ts
  ['GET /api/surveys/templates', ANY, (a, n) => request(a).get(`/api/surveys/templates?${q(n)}`)],
  ['POST /api/surveys/templates', ANY, (a, n) => request(a).post(`/api/surveys/templates?${q(n)}`).send({ name: 'Synthetic', questions: [{ id: 'q', text: 'Q' }], practiceId: n })],
  ['GET /api/surveys/responses', ANY, (a, n) => request(a).get(`/api/surveys/responses?${q(n)}`)],
  ['GET /api/surveys/patient/:id/history', ANY, (a, n) => request(a).get(`/api/surveys/patient/${PATIENT}/history?${q(n)}`)],
  ['GET /api/surveys/assignments', ANY, (a, n) => request(a).get(`/api/surveys/assignments?${q(n)}`)],
  // referrals.ts
  ['GET /api/referral-sources', ANY, (a, n) => request(a).get(`/api/referral-sources?${q(n)}`)],
  ['GET /api/referrals', ANY, (a, n) => request(a).get(`/api/referrals?${q(n)}`)],
  ['GET /api/referrals/stats', ANY, (a, n) => request(a).get(`/api/referrals/stats?${q(n)}`)],
  ['GET /api/referrals/pending', ANY, (a, n) => request(a).get(`/api/referrals/pending?${q(n)}`)],
  ['GET /api/referrals/needs-followup', ANY, (a, n) => request(a).get(`/api/referrals/needs-followup?${q(n)}`)],
  // documents.ts
  ['GET /api/documents/stats', ANY, (a, n) => request(a).get(`/api/documents/stats?${q(n)}`)],
  ['GET /api/documents/patient/:patientId', ANY, (a, n) => request(a).get(`/api/documents/patient/${PATIENT}?${q(n)}`)],
  ['GET /api/documents/:id', ANY, (a, n) => request(a).get(`/api/documents/${RECORD}?${q(n)}`)],
  ['POST /api/documents/patient/:patientId', ANY, (a, n) => request(a).post(`/api/documents/patient/${PATIENT}?${q(n)}`).send({ fileName: 'synthetic.pdf', fileType: 'other', fileSize: 10, mimeType: 'application/pdf', storagePath: 'synthetic/path', practiceId: n })],
  ['DELETE /api/documents/:id', ANY, (a, n) => request(a).delete(`/api/documents/${RECORD}?${q(n)}`)],
  // time-tracking.ts
  ['POST /api/time-tracking/start', ANY, (a, n) => request(a).post(`/api/time-tracking/start?${q(n)}`).send({ activityType: 'documentation', practiceId: n })],
  ['POST /api/time-tracking/manual', ANY, (a, n) => request(a).post(`/api/time-tracking/manual?${q(n)}`).send({ activityType: 'documentation', startTime: '2027-01-11T10:00:00Z', endTime: '2027-01-11T10:30:00Z', practiceId: n })],
  ['GET /api/time-tracking/summary', ANY, (a, n) => request(a).get(`/api/time-tracking/summary?startDate=2027-01-01&endDate=2027-01-31&${q(n)}`)],
  ['GET /api/time-tracking', ANY, (a, n) => request(a).get(`/api/time-tracking?${q(n)}`)],
];

/**
 * Routes that load a record by id and compare its practice to the caller's.
 * [name, loader storage method, the record, request, storage methods that
 * must not run when the record is another practice's].
 */
type ByIdCase = [string, string, Record<string, unknown>, Send, string[]];
const BY_ID: ByIdCase[] = [
  ['GET /api/telehealth/sessions/:id', 'getTelehealthSession', {}, (a, n) => request(a).get(`/api/telehealth/sessions/${RECORD}?${q(n)}`), []],
  ['PATCH /api/telehealth/sessions/:id', 'getTelehealthSession', {}, (a, n) => request(a).patch(`/api/telehealth/sessions/${RECORD}?${q(n)}`).send({ notes: 'synthetic', practiceId: n }), ['updateTelehealthSession']],
  ['POST /api/telehealth/sessions/:id/join', 'getTelehealthSession', {}, (a, n) => request(a).post(`/api/telehealth/sessions/${RECORD}/join?${q(n)}`).send({ practiceId: n }), ['startTelehealthSession']],
  ['POST /api/telehealth/sessions/:id/end', 'getTelehealthSession', {}, (a, n) => request(a).post(`/api/telehealth/sessions/${RECORD}/end?${q(n)}`).send({ practiceId: n }), ['endTelehealthSession']],
  ['POST /api/appointment-requests/:id/reject', 'getAppointmentRequest', { status: 'pending_approval', patientId: PATIENT }, (a, n) => request(a).post(`/api/appointment-requests/${RECORD}/reject?${q(n)}`).send({ reason: 'synthetic', practiceId: n }), ['updateAppointmentRequest']],
  ['POST /api/appointment-requests/:id/approve', 'getAppointmentRequest', { status: 'pending_approval', patientId: PATIENT, appointmentTypeId: 9, requestedDate: '2027-01-11', requestedTime: '10:00' }, (a, n) => request(a).post(`/api/appointment-requests/${RECORD}/approve?${q(n)}`).send({ therapistId: 'caller', startTime: '2027-01-11T15:00:00Z', endTime: '2027-01-11T16:00:00Z', practiceId: n }), ['createAppointment', 'updateAppointmentRequest']],
  ['POST /api/waitlist/:id/skip-offer', 'getWaitlistEntry', { status: 'pending_confirmation', patientId: PATIENT, offeredSlot: SLOT }, (a, n) => request(a).post(`/api/waitlist/${RECORD}/skip-offer?${q(n)}`).send({ practiceId: n }), ['updateWaitlistEntry']],
  ['POST /api/waitlist/:id/confirm-offer', 'getWaitlistEntry', { status: 'pending_confirmation', patientId: PATIENT, offeredSlot: SLOT }, (a, n) => request(a).post(`/api/waitlist/${RECORD}/confirm-offer?${q(n)}`).send({ practiceId: n }), ['updateWaitlistEntry']],
];

const CALLERS: Array<[string, string, boolean]> = [
  ['an ordinary admin', 'admin', false],
  ['a therapist', 'therapist', false],
  ['a billing user', 'billing', false],
  ['a platform admin', 'admin', true],
];

function resetMocks() {
  for (const fn of Object.values(storageFns)) fn.mockClear();
  for (const key of Object.keys(storageImpl)) delete storageImpl[key];
  dbState.count = 0;
  dbState.handed = [];
  for (const fn of Object.values(services)) {
    fn.mockReset();
    fn.mockImplementation(async () => ({ id: 31 }));
  }
  for (const list of ['getTemplates', 'getSubmissions', 'getPendingSubmissions', 'getDocuments', 'getTimeEntries', 'suggestOptimalSlots', 'generateScheduleInsights']) {
    services[list].mockImplementation(async () => []);
  }
  services.deleteDocument.mockImplementation(async () => true);
  storageImpl.getPatient = async (id: number) => ({ id, practiceId: caller?.practiceId ?? OWN, firstName: 'Syn', lastName: 'Thetic' });
  storageImpl.getPatientsByIds = async () => new Map();
  storageImpl.getPractice = async (id: number) => ({ id, name: 'Synthetic', timezone: 'America/New_York' });
  storageImpl.getAppointmentType = async (id: number) => ({ id, practiceId: caller?.practiceId ?? OWN, name: 'Synthetic', duration: 60 });
}

const called = (name: string) => (storageFns[name]?.mock.calls.length ?? 0);

describe('scheduling, booking, telehealth, waitlist, intake form, survey, referral, document and time tracking route files on the shared practice helper', () => {
  let app: Express;

  beforeEach(() => {
    resetMocks();
    app = buildApp();
  });

  describe("act in the caller's own practice, whatever practice the request names", () => {
    for (const [name, roles, send] of CASES) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          for (const named of [OTHER, 1]) {
            resetMocks();
            as(role, OWN, platform);
            const res = await send(app, named);
            const label = `${who} naming ${named}`;
            if (!roles.includes(role)) {
              expect(res.status, label).toBe(403);
              expect(practicesAskedFor(), label).toEqual([]);
              continue;
            }
            expect(res.status, label).toBeLessThan(300);
            expect(practicesAskedFor(), label).toContain(OWN);
            expect(practicesAskedFor(), label).not.toContain(OTHER);
            expect(practicesAskedFor(), label).not.toContain(1);
          }
        }
      });
    }
  });

  describe('a caller who belongs to no practice gets no data and causes no write, and nothing is asked of any practice', () => {
    for (const [name, , send] of CASES) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          for (const named of [OTHER, 1]) {
            resetMocks();
            as(role, null, platform);
            const res = await send(app, named);
            const label = `${who} with no practice naming ${named}`;
            expect(res.status, label).toBeGreaterThanOrEqual(400);
            expect(practicesAskedFor(), label).toEqual([]);
            expect(dbState.count, label).toBe(0);
          }
        }
      });
    }
  });

  describe("a record reached by id is the caller's own practice's, whatever practice the request names", () => {
    for (const [name, loader, record, send, writes] of BY_ID) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          // The record belongs to the practice the request names: refused, exactly as a missing record.
          resetMocks();
          as(role, OWN, platform);
          storageImpl[loader] = async () => undefined;
          const missing = await send(app, OTHER);
          expect(missing.status, `${who}: missing`).toBe(404);

          resetMocks();
          as(role, OWN, platform);
          storageImpl[loader] = async (id: number) => ({ id, practiceId: OTHER, ...record });
          const elsewhere = await send(app, OTHER);
          expect(elsewhere.status, `${who}: another practice's`).toBe(404);
          expect(elsewhere.body, who).toEqual(missing.body);
          for (const w of writes) expect(called(w), `${who}: ${w}`).toBe(0);

          // The caller's own record is reached, and naming another practice does not get in the way.
          resetMocks();
          as(role, OWN, platform);
          storageImpl[loader] = async (id: number) => ({ id, practiceId: OWN, ...record });
          const own = await send(app, OTHER);
          expect(own.status, `${who}: own`).toBeLessThan(300);
          expect(practicesAskedFor(), who).not.toContain(OTHER);

          // A caller with no practice reaches nothing.
          resetMocks();
          as(role, null, platform);
          storageImpl[loader] = async (id: number) => ({ id, practiceId: OTHER, ...record });
          const none = await send(app, OTHER);
          expect(none.status, `${who}: no practice`).toBeGreaterThanOrEqual(400);
          for (const w of writes) expect(called(w), `${who}: no practice ${w}`).toBe(0);
        }
      });
    }
  });
});
