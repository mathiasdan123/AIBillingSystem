/**
 * Which practice the patient- and insurance-data route files act in, now
 * that they import the shared helper (utils/practiceScope.ts): the caller's
 * own, for every caller.
 *
 *   routes/patients.ts        GET|POST /api/patients
 *   routes/insurance.ts       GET|POST /api/insurance-rates
 *   routes/eligibility.ts     GET /api/eligibility/expiring, POST /api/eligibility/queue
 *   routes/authorizations.ts  GET|POST /api/treatment-authorizations
 *   routes/pdms2.ts           GET|POST /api/pdms2-assessments
 *
 * A practice named in the request, in the query string or the body, does not
 * change the practice a route acts in, and a caller with no practice gets no
 * data and causes no write: no route here acts in some default practice.
 *
 * MOCKED so this runs under plain `npm test`: storage, the database handle,
 * the eligibility, authorization and clearinghouse services, and
 * isAuthenticated -- the stand-in sets the request shape the real one leaves
 * behind and does NOT apply the real one's no-practice check, so what is
 * tested here is each route's own behavior. The real middleware and the
 * database are exercised in practiceResolverScope.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, mockEligibility, mockAuthorizations, dbCalls } = vi.hoisted(() => {
  const names = [
    'getUser', 'getPractice', 'getPatient', 'getAllPatients', 'countAllPatients', 'batchGetConsentStatus', 'createPatient',
    'createPatientConsent', 'getInsuranceRates', 'upsertInsuranceRate', 'getPdms2AssessmentsForPatient', 'createPdms2Assessment',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return {
    mockStorage,
    mockEligibility: { queueEligibilityCheck: vi.fn(), getExpiringEligibility: vi.fn(), getQueueStatus: vi.fn(), processBatchEligibility: vi.fn(), getEligibilityHistory: vi.fn(), clearQueue: vi.fn() },
    mockAuthorizations: { createAuthorization: vi.fn(), getAuthorizations: vi.fn(), getAuthorization: vi.fn(), updateAuthorization: vi.fn(), incrementUsedUnits: vi.fn(), getExpiringAuthorizations: vi.fn(), getAuthorizationUtilization: vi.fn(), getAtRiskAuthorizations: vi.fn() },
    dbCalls: { count: 0 },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => {
  const chain: any = new Proxy(function () {}, {
    get: (_t, prop) => (prop === 'then' ? (resolve: any) => resolve([]) : chain),
    apply: () => chain,
  });
  const db = new Proxy({}, { get: () => (...args: any[]) => { dbCalls.count++; return chain(...args); } });
  return { db, pool: null, getDb: async () => db, getPool: () => null, dbReady: Promise.resolve() };
});
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/batchEligibilityService', () => mockEligibility);
vi.mock('../services/authorizationService', () => mockAuthorizations);
vi.mock('../services/stediService', () => ({ checkEligibility: vi.fn(), isStediConfigured: () => false, stcsForSpecialty: () => ['30'], getStediApiKeyForPractice: vi.fn(async () => null), getDetailedBenefits: vi.fn() }));
vi.mock('../services/payerMappingService', () => ({ resolvePracticePayer: vi.fn() }));
vi.mock('../services/emailService', () => ({ sendEmail: vi.fn() }));
vi.mock('../services/emailTemplates', () => ({ portalWelcome: vi.fn(), intakeSubmissionNotification: vi.fn() }));
vi.mock('../payer-integrations/adapters/payers/StediAdapter', () => ({ StediAdapter: class {} }));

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

import patientsRouter from '../routes/patients';
import insuranceRouter from '../routes/insurance';
import eligibilityRouter from '../routes/eligibility';
import authorizationsRouter from '../routes/authorizations';
import pdms2Router from '../routes/pdms2';

const OWN = 22;
const OTHER = 11;
const PATIENT = 5; // a patient of the caller's own practice

const as = (role: string, practiceId: number | null, isPlatformAdmin = false) => {
  caller = { sub: 'caller', practiceId, role, isPlatformAdmin };
  mockStorage.getUser.mockResolvedValue({ id: 'caller', email: 'caller@synthetic.test', practiceId, role });
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api/patients', patientsRouter);
  app.use('/api', insuranceRouter);
  app.use('/api/eligibility', eligibilityRouter);
  app.use('/api/treatment-authorizations', authorizationsRouter);
  app.use('/api', pdms2Router);
  return app;
}

/**
 * Every practice id handed to any mocked storage method or service, wherever
 * it sits in the arguments. createAuthorization takes the practice as its own
 * first argument and the request body as its second; the body is checked for
 * the practice it names only in that first argument.
 */
const practicesAskedFor = (): number[] => {
  const out: number[] = [];
  for (const fn of [...Object.values(mockStorage), ...Object.values(mockEligibility), ...Object.values(mockAuthorizations)] as any[]) {
    if (fn === mockStorage.getUser) continue;
    for (const call of fn.mock.calls) {
      for (const arg of fn === mockAuthorizations.createAuthorization ? call.slice(0, 1) : call) {
        if (typeof arg === 'number') out.push(arg);
        else if (arg && typeof arg === 'object' && typeof arg.practiceId === 'number') out.push(arg.practiceId);
      }
    }
  }
  return out;
};

type Case = [string, (app: Express, named: number) => request.Test, () => number[]];
/** One list and one create route per file; the third column reads the practice each call acted in. */
const CASES: Case[] = [
  ['GET /api/patients', (a, n) => request(a).get(`/api/patients?practiceId=${n}`), () => mockStorage.getAllPatients.mock.calls.map((c: any[]) => c[0])],
  ['POST /api/patients', (a, n) => request(a).post(`/api/patients?practiceId=${n}`).send({ firstName: 'Syn', lastName: 'Thetic', practiceId: n }), () => mockStorage.createPatient.mock.calls.map((c: any[]) => c[0].practiceId)],
  ['GET /api/insurance-rates', (a, n) => request(a).get(`/api/insurance-rates?practiceId=${n}`), () => mockStorage.getInsuranceRates.mock.calls.map((c: any[]) => c[1])],
  ['POST /api/insurance-rates', (a, n) => request(a).post(`/api/insurance-rates?practiceId=${n}`).send({ insuranceProvider: 'Synthetic Payer', cptCode: '97110', inNetworkRate: '100.00', practiceId: n }), () => mockStorage.upsertInsuranceRate.mock.calls.map((c: any[]) => c[0].practiceId)],
  ['GET /api/eligibility/expiring', (a, n) => request(a).get(`/api/eligibility/expiring?practiceId=${n}`), () => mockEligibility.getExpiringEligibility.mock.calls.map((c: any[]) => c[0])],
  ['POST /api/eligibility/queue', (a, n) => request(a).post(`/api/eligibility/queue?practiceId=${n}`).send({ patientId: PATIENT, insuranceId: 3, practiceId: n }), () => mockEligibility.queueEligibilityCheck.mock.calls.map((c: any[]) => c[1])],
  ['GET /api/treatment-authorizations', (a, n) => request(a).get(`/api/treatment-authorizations?practiceId=${n}`), () => mockAuthorizations.getAuthorizations.mock.calls.map((c: any[]) => c[0])],
  ['POST /api/treatment-authorizations', (a, n) => request(a).post(`/api/treatment-authorizations?practiceId=${n}`).send({ patientId: PATIENT, authorizedUnits: 8, startDate: '2026-01-02', endDate: '2026-12-31', practiceId: n }), () => mockAuthorizations.createAuthorization.mock.calls.map((c: any[]) => c[0])],
  ['GET /api/pdms2-assessments', (a, n) => request(a).get(`/api/pdms2-assessments?patientId=${PATIENT}&practiceId=${n}`), () => mockStorage.getPdms2AssessmentsForPatient.mock.calls.map((c: any[]) => c[1])],
  ['POST /api/pdms2-assessments', (a, n) => request(a).post(`/api/pdms2-assessments?practiceId=${n}`).send({ patientId: PATIENT, ageInMonths: 24, practiceId: n }), () => mockStorage.createPdms2Assessment.mock.calls.map((c: any[]) => c[0].practiceId)],
];
/** The fee-schedule routes are for the financial roles; a therapist is turned away by role, whatever the practice. */
const FINANCIAL_ONLY = new Set(['GET /api/insurance-rates', 'POST /api/insurance-rates']);

const CALLERS: Array<[string, string, boolean]> = [
  ['an ordinary admin', 'admin', false],
  ['a therapist', 'therapist', false],
  ['a billing user', 'billing', false],
  ['a platform admin', 'admin', true],
];

describe('patient and insurance route files on the shared practice helper', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    dbCalls.count = 0;
    mockStorage.getPatient.mockImplementation(async (id: number) => (id === PATIENT ? { id, practiceId: OWN, firstName: 'Syn', lastName: 'Thetic' } : undefined));
    mockStorage.getAllPatients.mockResolvedValue([]);
    mockStorage.countAllPatients.mockResolvedValue(0);
    mockStorage.batchGetConsentStatus.mockResolvedValue(new Map());
    mockStorage.createPatient.mockImplementation(async (d: any) => ({ id: 77, ...d }));
    mockStorage.getPractice.mockImplementation(async (id: number) => ({ id, name: 'Synthetic' }));
    mockStorage.getInsuranceRates.mockResolvedValue([]);
    mockStorage.upsertInsuranceRate.mockImplementation(async (d: any) => ({ id: 1, ...d }));
    mockStorage.getPdms2AssessmentsForPatient.mockResolvedValue([]);
    mockStorage.createPdms2Assessment.mockImplementation(async (d: any) => ({ id: 1, ...d }));
    mockEligibility.getExpiringEligibility.mockResolvedValue([]);
    mockEligibility.queueEligibilityCheck.mockReturnValue({ queued: true, position: 1 });
    mockAuthorizations.getAuthorizations.mockResolvedValue([]);
    mockAuthorizations.createAuthorization.mockImplementation(async (practiceId: number, d: any) => ({ id: 1, practiceId, ...d }));
    app = buildApp();
  });

  describe("act in the caller's own practice, whatever practice the request names", () => {
    for (const [name, send, actedIn] of CASES) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          for (const named of [OTHER, 1]) {
            vi.clearAllMocks();
            as(role, OWN, platform);
            const res = await send(app, named);
            const label = `${who} naming ${named}`;
            if (FINANCIAL_ONLY.has(name) && role === 'therapist') {
              expect(res.status, label).toBe(403);
              expect(actedIn(), label).toEqual([]);
            } else {
              expect(res.status, label).toBeLessThan(300);
              expect(actedIn(), label).toEqual([OWN]);
            }
            expect(practicesAskedFor(), label).not.toContain(OTHER);
            expect(practicesAskedFor(), label).not.toContain(1);
          }
        }
      });
    }
  });

  describe('a caller who belongs to no practice gets no data and causes no write, and nothing is asked of any practice', () => {
    for (const [name, send, actedIn] of CASES) {
      it(name, async () => {
        for (const [who, role, platform] of CALLERS) {
          for (const named of [OTHER, 1]) {
            vi.clearAllMocks();
            dbCalls.count = 0;
            as(role, null, platform);
            const res = await send(app, named);
            const label = `${who} with no practice naming ${named}`;
            expect(res.status, label).toBeGreaterThanOrEqual(400);
            expect(actedIn(), label).toEqual([]);
            expect(practicesAskedFor(), label).toEqual([]);
            expect(dbCalls.count, label).toBe(0);
          }
        }
      });
    }
  });
});
