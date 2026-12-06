/**
 * The reimbursement rate routes act in the caller's own practice: rates are
 * read and saved for that practice, and a fee schedule body is checked and
 * bounded before anything is written.
 *
 * The real service runs here against a mocked storage layer, so the tests
 * cover the route and the service together.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, caller } = vi.hoisted(() => ({
  mockStorage: {
    getUser: vi.fn(),
    getCptCodes: vi.fn(),
    getInsuranceRateByCode: vi.fn(),
    getRatesRankedByReimbursement: vi.fn(),
    upsertInsuranceRate: vi.fn(),
  },
  caller: { practiceId: 2 as number | null },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'u1' } };
    if (caller.practiceId !== null) req.userPracticeId = caller.practiceId;
    next();
  },
}));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../payer-integrations/adapters/payers/StediAdapter', () => ({ StediAdapter: class {} }));
vi.mock('../services/planDocumentParser', () => ({
  parsePlanDocument: vi.fn(), parsePlanDocumentFromPDF: vi.fn(), benefitsToInsertFormat: vi.fn(),
}));
vi.mock('../services/insuranceCostEstimator', () => ({
  parseInsuranceContract: vi.fn(), saveContractRates: vi.fn(), estimatePatientCost: vi.fn(), getQuickEstimate: vi.fn(),
}));
vi.mock('../services/oonReimbursementPredictor', () => ({ predictOONReimbursement: vi.fn(() => ({ estimatedReimbursement: 0 })) }));
vi.mock('../middleware/rate-limiter', () => ({ uploadLimiter: (_r: any, _s: any, n: any) => n() }));
vi.mock('../middleware/file-validator', () => ({
  createFileValidator: () => (_r: any, _s: any, n: any) => n(),
  FileValidationContexts: { INSURANCE_CONTRACT: 'insurance_contract' },
}));
vi.mock('../services/cacheService', () => ({
  cache: { get: async () => null, set: async () => {}, del: async () => {} },
  CacheKeys: new Proxy({}, { get: () => () => 'k' }),
  CacheTTL: new Proxy({}, { get: () => 60 }),
}));
vi.mock('../middleware/financial-access', () => ({ requireFinancialRole: (_r: any, _s: any, n: any) => n() }));

import insuranceRouter from '../routes/insurance';
import { analyzeFeeSchedule, MAX_FEE_SCHEDULE_ROWS } from '../services/reimbursementOptimizer';

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', insuranceRouter);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  caller.practiceId = 2;
  mockStorage.getCptCodes.mockResolvedValue(
    ['97110', '97530', '97533', '97112'].map((code, i) => ({ id: i + 1, code, description: `Code ${code}` })),
  );
  mockStorage.getInsuranceRateByCode.mockResolvedValue({ inNetworkRate: '50.00' });
  mockStorage.getRatesRankedByReimbursement.mockResolvedValue([
    { cptCode: '97530', inNetworkRate: '60.00' },
    { cptCode: '97110', inNetworkRate: '50.00' },
  ]);
  mockStorage.upsertInsuranceRate.mockImplementation(async (rate: any) => ({ id: 1, ...rate }));
});

describe('reimbursement rate routes read rates for the caller\'s practice', () => {
  it('payer summary asks for the caller\'s practice', async () => {
    const res = await request(buildApp()).get('/api/reimbursement/payer-summary/Synthetic%20Payer');
    expect(res.status).toBe(200);
    expect(res.body.rates).toHaveLength(2);
    expect(mockStorage.getRatesRankedByReimbursement).toHaveBeenCalledTimes(1);
    expect(mockStorage.getRatesRankedByReimbursement).toHaveBeenCalledWith('Synthetic Payer', 2);
  });

  it('payer summary follows the caller, not a practice named in the request', async () => {
    caller.practiceId = 3;
    const res = await request(buildApp()).get('/api/reimbursement/payer-summary/Synthetic%20Payer?practiceId=2');
    expect(res.status).toBe(200);
    expect(mockStorage.getRatesRankedByReimbursement).toHaveBeenCalledWith('Synthetic Payer', 3);
  });

  it('code lookup for an intervention asks for the caller\'s practice on every rate read', async () => {
    const res = await request(buildApp())
      .get('/api/reimbursement/optimal-code')
      .query({ interventionCategory: 'therapeutic_exercise', insuranceProvider: 'Synthetic Payer' });
    expect(res.status).toBe(200);
    expect(mockStorage.getInsuranceRateByCode.mock.calls.length).toBeGreaterThan(0);
    for (const call of mockStorage.getInsuranceRateByCode.mock.calls) {
      expect(call[0]).toBe('Synthetic Payer');
      expect(call[2]).toBe(2);
    }
  });

  it('session code lookup asks for the caller\'s practice on every rate read', async () => {
    const res = await request(buildApp())
      .post('/api/reimbursement/optimize-session')
      .send({ sessionDurationMinutes: 60, interventions: ['therapeutic_exercise', 'sensory_processing'], insuranceProvider: 'Synthetic Payer' });
    expect(res.status).toBe(200);
    expect(mockStorage.getInsuranceRateByCode.mock.calls.length).toBeGreaterThan(0);
    for (const call of mockStorage.getInsuranceRateByCode.mock.calls) {
      expect(call[2]).toBe(2);
    }
  });

  it('an account with no practice is refused on all four routes and nothing is read or written', async () => {
    caller.practiceId = null;
    const app = buildApp();
    const answers = await Promise.all([
      request(app).get('/api/reimbursement/payer-summary/Synthetic%20Payer'),
      request(app).get('/api/reimbursement/optimal-code').query({ interventionCategory: 'therapeutic_exercise', insuranceProvider: 'Synthetic Payer' }),
      request(app).post('/api/reimbursement/optimize-session').send({ sessionDurationMinutes: 60, interventions: ['therapeutic_exercise'], insuranceProvider: 'Synthetic Payer' }),
      request(app).post('/api/reimbursement/analyze-fee-schedule').send({ insuranceProvider: 'Synthetic Payer', feeScheduleData: [{ cptCode: '97110', rate: 50 }] }),
    ]);
    for (const res of answers) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('NO_PRACTICE');
    }
    expect(mockStorage.getRatesRankedByReimbursement).not.toHaveBeenCalled();
    expect(mockStorage.getInsuranceRateByCode).not.toHaveBeenCalled();
    expect(mockStorage.upsertInsuranceRate).not.toHaveBeenCalled();
  });
});

describe('fee schedule upload', () => {
  const post = (body: unknown) => request(buildApp()).post('/api/reimbursement/analyze-fee-schedule').send(body as object);

  it('saves each rate under the caller\'s practice', async () => {
    const res = await post({
      insuranceProvider: 'Synthetic Payer',
      feeScheduleData: [{ cptCode: '97110', rate: 50 }, { cptCode: '97530', rate: 62.5 }],
    });
    expect(res.status).toBe(200);
    expect(res.body.saved).toBe(2);
    expect(mockStorage.upsertInsuranceRate).toHaveBeenCalledTimes(2);
    for (const [rate] of mockStorage.upsertInsuranceRate.mock.calls) {
      expect(rate.practiceId).toBe(2);
      expect(rate.insuranceProvider).toBe('Synthetic Payer');
    }
    expect(mockStorage.upsertInsuranceRate.mock.calls.map(([r]: any[]) => `${r.cptCode}=${r.inNetworkRate}`).sort())
      .toEqual(['97110=50', '97530=62.5']);
  });

  it('a practice sent in the body does not change where the rates are saved', async () => {
    const res = await post({
      practiceId: 9,
      insuranceProvider: 'Synthetic Payer',
      feeScheduleData: [{ cptCode: '97110', rate: 50, practiceId: 9 }],
    });
    expect(res.status).toBe(200);
    expect(mockStorage.upsertInsuranceRate).toHaveBeenCalledTimes(1);
    expect(mockStorage.upsertInsuranceRate.mock.calls[0][0].practiceId).toBe(2);
  });

  it('accepts a schedule at the row limit and refuses one row over, writing nothing', async () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ cptCode: String(10000 + i), rate: 10 }));

    const atLimit = await post({ insuranceProvider: 'Synthetic Payer', feeScheduleData: rows(MAX_FEE_SCHEDULE_ROWS) });
    expect(atLimit.status).toBe(200);
    expect(mockStorage.upsertInsuranceRate).toHaveBeenCalledTimes(MAX_FEE_SCHEDULE_ROWS);

    mockStorage.upsertInsuranceRate.mockClear();
    const over = await post({ insuranceProvider: 'Synthetic Payer', feeScheduleData: rows(MAX_FEE_SCHEDULE_ROWS + 1) });
    expect(over.status).toBe(400);
    expect(over.body.code).toBe('invalid_fee_schedule');
    expect(mockStorage.upsertInsuranceRate).not.toHaveBeenCalled();
  });

  it.each([
    ['rows that are not a list', { insuranceProvider: 'Synthetic Payer', feeScheduleData: { length: 1000000 } }],
    ['an empty list', { insuranceProvider: 'Synthetic Payer', feeScheduleData: [] }],
    ['a rate that is not a number', { insuranceProvider: 'Synthetic Payer', feeScheduleData: [{ cptCode: '97110', rate: '50' }] }],
    ['a negative rate', { insuranceProvider: 'Synthetic Payer', feeScheduleData: [{ cptCode: '97110', rate: -1 }] }],
    ['a rate too large to store', { insuranceProvider: 'Synthetic Payer', feeScheduleData: [{ cptCode: '97110', rate: 1000000 }] }],
    ['a code with a line break', { insuranceProvider: 'Synthetic Payer', feeScheduleData: [{ cptCode: '97110\nx', rate: 50 }] }],
    ['a code that is too long', { insuranceProvider: 'Synthetic Payer', feeScheduleData: [{ cptCode: '97110971109', rate: 50 }] }],
    ['a payer name that is not text', { insuranceProvider: { a: 1 }, feeScheduleData: [{ cptCode: '97110', rate: 50 }] }],
    ['a payer name that is too long', { insuranceProvider: 'P'.repeat(101), feeScheduleData: [{ cptCode: '97110', rate: 50 }] }],
  ])('refuses %s and writes nothing', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(mockStorage.upsertInsuranceRate).not.toHaveBeenCalled();
  });

  it('the service itself refuses an oversized or non-list schedule, whoever calls it', async () => {
    const rows = Array.from({ length: MAX_FEE_SCHEDULE_ROWS + 1 }, (_, i) => ({ cptCode: String(10000 + i), rate: 10 }));
    await expect(analyzeFeeSchedule(rows, 'Synthetic Payer', 2)).rejects.toThrow(/at most 500 rows/);
    await expect(analyzeFeeSchedule({ length: 3 } as any, 'Synthetic Payer', 2)).rejects.toThrow(/at most 500 rows/);
    expect(mockStorage.upsertInsuranceRate).not.toHaveBeenCalled();
  });

  it('a missing payer name or missing rows gets the same answer as before', async () => {
    const res = await post({ feeScheduleData: [{ cptCode: '97110', rate: 50 }] });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('feeScheduleData and insuranceProvider are required');
  });
});
