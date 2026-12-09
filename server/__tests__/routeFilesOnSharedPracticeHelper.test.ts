/**
 * Eight more route files on the shared practice helper
 * (utils/practiceScope.ts): each acts in the caller's own practice, and a
 * caller with no practice is refused before anything is read.
 *
 *   routes/ai-insights.ts        POST /api/ai-insights/generate
 *   routes/audit-reports.ts      GET  /api/audit-reports/logs
 *   routes/payer-enrollments.ts  POST /api/payer-enrollments/submit
 *   routes/payer-intel.ts        POST /api/payer-intel/cob
 *   routes/payer-mapping.ts      GET  /api/payer-mapping/search
 *   routes/provider-profile.ts   GET  /api/provider-profile
 *   routes/reconciliation.ts     POST /api/reconciliation/link-token
 *   routes/stedi-readiness.ts    GET  /api/admin/stedi-readiness
 *
 * The stand-in for isAuthenticated can also leave another practice id on the
 * request under a second property name and in the query string; neither may
 * change the practice a route acts in.
 *
 * MOCKED: storage, the database handle, isAuthenticated and the services the
 * routes call. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const h = vi.hoisted(() => {
  const fns: Record<string, any> = {};
  const fn = (name: string) => (fns[name] ??= vi.fn());
  const mockStorage: any = new Proxy({}, { get: (_t, prop: string) => fn(`storage.${prop}`) });
  return { fns, fn, mockStorage, dbCalls: { count: 0 } };
});

vi.mock('../storage', () => ({ storage: h.mockStorage }));
vi.mock('../db', () => {
  const chain: any = new Proxy(function () {}, {
    get: (_t, prop) => (prop === 'then' ? (resolve: any) => resolve([]) : chain),
    apply: () => chain,
  });
  const db = new Proxy({}, { get: () => (...args: any[]) => { h.dbCalls.count++; return chain(...args); } });
  return { db, pool: null, getDb: async () => db, getPool: () => null, dbReady: Promise.resolve() };
});
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../middleware/mfa-required', () => ({ adminMfaRequired: (_q: any, _s: any, next: any) => next() }));
vi.mock('../services/aiLearningService', () => ({
  generateInsights: h.fn('generateInsights'),
  getRecommendationsForClaim: h.fn('getRecommendationsForClaim'),
}));
vi.mock('../services/auditReportService', () => ({
  getAuditLogs: h.fn('getAuditLogs'),
  getAuditSummary: vi.fn(), getUserActivityReport: vi.fn(), getPhiAccessReport: vi.fn(),
  exportAuditLogs: vi.fn(), getSecurityEvents: vi.fn(),
}));
vi.mock('../services/payerEnrollmentSubmitService', () => ({ submitEnrollmentForPractice: h.fn('submitEnrollmentForPractice') }));
vi.mock('../services/stediService', () => ({
  isStediConfigured: () => true,
  getStediApiKeyForPractice: h.fn('getStediApiKeyForPractice'),
  searchPayers: h.fn('searchPayers'),
}));
vi.mock('../services/stediEnrollmentService', () => ({ ensureStediProvider: vi.fn() }));
vi.mock('../payer-integrations/adapters/payers/StediAdapter', () => ({
  StediAdapter: class { checkCoordinationOfBenefits = async () => ({ ok: true }); },
}));
vi.mock('../services/payerMappingService', () => ({ resolveDistinctPayers: vi.fn(), normalizePayerName: (s: string) => s }));
vi.mock('../services/reconciliation/plaidService', () => ({
  isPlaidConfigured: () => true,
  createLinkToken: h.fn('createLinkToken'),
  exchangePublicToken: vi.fn(), markItemLoginRequired: vi.fn(), syncItem: vi.fn(), verifyPlaidWebhook: vi.fn(),
}));
vi.mock('../services/reconciliation/reconciliationService', () => ({ depositStatement: vi.fn(), reconcilePractice: vi.fn() }));

const OWN = 22;
const OTHER = 11;
const NO_PRACTICE = { message: 'Your account is not assigned to a practice.', code: 'NO_PRACTICE' };

let caller: { practiceId: number | null; role: string; isPlatformAdmin: boolean; strayPracticeId?: number };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (_req: any, _res: any, next: any) => next(),
  setupAuth: vi.fn(),
}));

import aiInsightsRouter from '../routes/ai-insights';
import auditReportsRouter from '../routes/audit-reports';
import payerEnrollmentsRouter from '../routes/payer-enrollments';
import payerIntelRouter from '../routes/payer-intel';
import payerMappingRouter from '../routes/payer-mapping';
import providerProfileRouter from '../routes/provider-profile';
import reconciliationRouter from '../routes/reconciliation';
import stediReadinessRouter from '../routes/stedi-readiness';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  // What the real isAuthenticated leaves on the request (audit-reports is
  // mounted behind it rather than applying it per route).
  app.use((req: any, _res, next) => {
    req.user = { claims: { sub: 'caller' } };
    req.userPracticeId = caller.practiceId ?? undefined;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    if (caller.strayPracticeId) req.authorizedPracticeId = caller.strayPracticeId;
    next();
  });
  app.use('/api/ai-insights', aiInsightsRouter);
  app.use('/api/audit-reports', auditReportsRouter);
  app.use('/api/payer-enrollments', payerEnrollmentsRouter);
  app.use('/api/payer-intel', payerIntelRouter);
  app.use('/api/payer-mapping', payerMappingRouter);
  app.use('/api/provider-profile', providerProfileRouter);
  app.use('/api/reconciliation', reconciliationRouter);
  app.use('/api/admin/stedi-readiness', stediReadinessRouter);
  return app;
}

type Case = {
  file: string;
  method: 'get' | 'post';
  url: string;
  body?: Record<string, unknown>;
  /** The practice id(s) the route handed on, read from the mocks. */
  practicesUsed: () => unknown[];
};

const firstArgs = (name: string) => (h.fns[name]?.mock.calls ?? []).map((c: any[]) => c[0]);

const CASES: Case[] = [
  { file: 'ai-insights.ts', method: 'post', url: '/api/ai-insights/generate', practicesUsed: () => firstArgs('generateInsights') },
  { file: 'audit-reports.ts', method: 'get', url: '/api/audit-reports/logs', practicesUsed: () => firstArgs('getAuditLogs') },
  {
    file: 'payer-enrollments.ts', method: 'post', url: '/api/payer-enrollments/submit',
    body: { payerName: 'Synthetic Payer', payerId: 'SYN01', transactionType: 'eligibility' },
    practicesUsed: () => firstArgs('submitEnrollmentForPractice'),
  },
  {
    file: 'payer-intel.ts', method: 'post', url: '/api/payer-intel/cob', body: { patientId: 5 },
    practicesUsed: () => [...firstArgs('storage.getPractice'), ...firstArgs('getStediApiKeyForPractice')],
  },
  {
    file: 'payer-mapping.ts', method: 'get', url: '/api/payer-mapping/search?q=synthetic',
    practicesUsed: () => (h.fns.searchPayers?.mock.calls ?? []).map((c: any[]) => c[1]?.practiceId),
  },
  { file: 'provider-profile.ts', method: 'get', url: '/api/provider-profile', practicesUsed: () => firstArgs('storage.getPractice') },
  { file: 'reconciliation.ts', method: 'post', url: '/api/reconciliation/link-token', practicesUsed: () => firstArgs('createLinkToken') },
  { file: 'stedi-readiness.ts', method: 'get', url: '/api/admin/stedi-readiness', practicesUsed: () => firstArgs('storage.getPractice') },
];

const send = (app: Express, c: Case, named?: number) => {
  const url = named ? `${c.url}${c.url.includes('?') ? '&' : '?'}practiceId=${named}` : c.url;
  const r = c.method === 'get' ? request(app).get(url) : request(app).post(url).send({ ...(c.body ?? {}), ...(named ? { practiceId: named } : {}) });
  return r;
};

/** Calls into anything that reads or writes practice data (the role lookup aside). */
const dataCalls = () =>
  Object.entries(h.fns).filter(([name]) => name !== 'storage.getUser').reduce((n, [, f]) => n + f.mock.calls.length, 0) + h.dbCalls.count;

describe('eight route files on the shared practice helper', () => {
  let app: Express;

  beforeEach(() => {
    for (const f of Object.values(h.fns)) f.mockReset();
    h.dbCalls.count = 0;
    h.mockStorage.getUser.mockImplementation(async () => ({ id: 'caller', role: caller.role, practiceId: caller.practiceId }));
    h.mockStorage.getPractice.mockImplementation(async (id: number) => ({ id, name: 'Synthetic Practice', npi: '1234567893' }));
    h.mockStorage.getPatient.mockImplementation(async (id: number) => ({
      id, practiceId: OWN, firstName: 'Test', lastName: 'Person', dateOfBirth: '1990-01-01', insuranceId: 'SYN123',
    }));
    h.fn('generateInsights').mockResolvedValue({ generated: 0, openAiAvailable: false });
    h.fn('getAuditLogs').mockResolvedValue({ logs: [], total: 0 });
    h.fn('submitEnrollmentForPractice').mockResolvedValue({ row: { id: 1 }, stediStatus: 'submitted' });
    h.fn('getStediApiKeyForPractice').mockResolvedValue({ apiKey: 'test_synthetic' });
    h.fn('searchPayers').mockResolvedValue([]);
    h.fn('createLinkToken').mockResolvedValue('link-synthetic');
    app = buildApp();
  });

  describe.each(CASES)('$file  $method $url', (c) => {
    it("acts in the caller's own practice, whatever practice the request carries", async () => {
      for (const isPlatformAdmin of [false, true]) {
        for (const f of Object.values(h.fns)) f.mockClear();
        caller = { practiceId: OWN, role: 'admin', isPlatformAdmin, strayPracticeId: OTHER };
        const res = await send(app, c, OTHER);
        expect(res.status, `platform=${isPlatformAdmin}`).toBe(200);
        const used = c.practicesUsed();
        expect(used.length, `platform=${isPlatformAdmin}`).toBeGreaterThan(0);
        expect(new Set(used), `platform=${isPlatformAdmin}`).toEqual(new Set([OWN]));
      }
    });

    it('refuses a caller with no practice and reads nothing', async () => {
      for (const isPlatformAdmin of [false, true]) {
        for (const f of Object.values(h.fns)) f.mockClear();
        h.dbCalls.count = 0;
        caller = { practiceId: null, role: 'admin', isPlatformAdmin, strayPracticeId: OTHER };
        const res = await send(app, c, OTHER);
        expect(res.status, `platform=${isPlatformAdmin}`).toBe(403);
        expect(res.body).toEqual(NO_PRACTICE);
        expect(dataCalls(), `platform=${isPlatformAdmin}`).toBe(0);
      }
    });
  });

  it('payer-intel: a patient of another practice is not found', async () => {
    caller = { practiceId: OWN, role: 'admin', isPlatformAdmin: true, strayPracticeId: OTHER };
    h.mockStorage.getPatient.mockResolvedValue({ id: 5, practiceId: OTHER, firstName: 'Test', lastName: 'Person', dateOfBirth: '1990-01-01', insuranceId: 'SYN123' });
    const res = await request(app).post('/api/payer-intel/cob').send({ patientId: 5 });
    expect(res.status).toBe(404);
    expect(h.fn('getStediApiKeyForPractice')).not.toHaveBeenCalled();
  });
});
