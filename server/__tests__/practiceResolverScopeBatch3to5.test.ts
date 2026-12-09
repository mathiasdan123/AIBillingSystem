/**
 * The claims, payments/billing and reporting route files now use the shared
 * practice helper (utils/practiceScope.ts): a request acts in the caller's own
 * practice, whoever the caller is. A practice named in the query string does
 * not change it (not even for a platform admin), and a caller with no
 * practice reads nothing and gets no default practice. Representative routes
 * from the migrated files are exercised; the rest of the migration is held in
 * place by practiceScopeRatchet.test.ts.
 *
 * Storage and services are mocked. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;

const { mockStorage, svc, auth } = vi.hoisted(() => ({
  mockStorage: { getExpenses: vi.fn() },
  svc: { getFeeSchedule: vi.fn(), getRevenueAtRiskSummary: vi.fn() },
  auth: { practiceId: 22 as number | undefined, platform: false },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../services/feeScheduleService', () => ({
  createFeeScheduleEntry: vi.fn(), bulkImportFeeSchedule: vi.fn(), getFeeSchedule: svc.getFeeSchedule,
  getExpectedReimbursement: vi.fn(), updateFeeScheduleEntry: vi.fn(), deleteFeeScheduleEntry: vi.fn(),
  compareActualVsExpected: vi.fn(), exportFeeSchedule: vi.fn(),
}));
vi.mock('../services/revenueAtRiskService', () => ({
  getRevenueAtRiskSummary: svc.getRevenueAtRiskSummary, QUEUE_VIEWS: ['open', 'snoozed', 'completed'],
}));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-77' } };
    req.userPracticeId = auth.practiceId;
    req.userRole = 'admin';
    req.isPlatformAdmin = auth.platform;
    next();
  },
}));

import expensesRouter from '../routes/expenses';
import feeSchedulesRouter from '../routes/fee-schedules';
import revenueRouter from '../routes/revenue-at-risk';

const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/expenses', expensesRouter);
  a.use('/api/fee-schedules', feeSchedulesRouter);
  a.use('/api/revenue-at-risk', revenueRouter);
  return a;
};

const routes: Array<[string, string, () => any]> = [
  ['expenses', '/api/expenses', () => mockStorage.getExpenses],
  ['fee schedules', '/api/fee-schedules', () => svc.getFeeSchedule],
  ['revenue at risk', '/api/revenue-at-risk/summary', () => svc.getRevenueAtRiskSummary],
];

beforeEach(() => {
  vi.clearAllMocks();
  auth.practiceId = OWN;
  auth.platform = false;
  mockStorage.getExpenses.mockResolvedValue([]);
  svc.getFeeSchedule.mockResolvedValue([]);
  svc.getRevenueAtRiskSummary.mockResolvedValue({});
});

describe.each(routes)('%s', (_name, path, reader) => {
  it('acts in the caller\'s own practice', async () => {
    await request(app()).get(path).expect(200);
    expect(reader().mock.calls[0][0]).toBe(OWN);
  });

  it('a platform admin naming another practice still gets their own', async () => {
    auth.platform = true;
    await request(app()).get(`${path}?practiceId=${OTHER}`).expect(200);
    expect(reader().mock.calls[0][0]).toBe(OWN);
  });

  it('a platform admin with no practice gets no data and no default practice', async () => {
    auth.platform = true;
    auth.practiceId = undefined;
    const res = await request(app()).get(path);
    expect(res.status).not.toBe(200);
    expect(reader()).not.toHaveBeenCalled();
  });

  it('a caller with no practice gets no data and no default practice', async () => {
    auth.practiceId = undefined;
    const res = await request(app()).get(`${path}?practiceId=${OTHER}`);
    expect(res.status).not.toBe(200);
    expect(reader()).not.toHaveBeenCalled();
  });
});
