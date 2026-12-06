/**
 * Payer rates behind an estimate are read for one practice: the practice the
 * billing review is run for, the patient's own practice for a patient cost
 * estimate, and the practice named by the caller for a quick estimate.
 *
 * The storage layer and the AI client are stand-ins; no outside service is
 * called.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockStorage, aiCreate } = vi.hoisted(() => ({
  mockStorage: {
    getPatient: vi.fn(),
    getPractice: vi.fn(),
    getCptCodes: vi.fn(),
    getInsuranceRates: vi.fn(),
    getInsuranceRateByCode: vi.fn(),
  },
  aiCreate: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: () => ({}) }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../services/aiProvider', () => ({
  isAiConfigured: () => true,
  createAiClient: () => ({ messages: { create: aiCreate } }),
}));

import { reviewBillingCodeAccuracy } from '../services/aiBillingAccuracyReview';
import { estimatePatientCost, getQuickEstimate } from '../services/insuranceCostEstimator';

// Each practice has its own rate for the same payer and code.
const RATE_BY_PRACTICE: Record<number, string> = { 1: '111.00', 2: '50.00', 3: '75.00' };
const rateRow = (practiceId: number) => ({
  practiceId,
  insuranceProvider: 'Synthetic Payer',
  cptCode: '97110',
  inNetworkRate: RATE_BY_PRACTICE[practiceId],
  coinsurancePercent: '20',
  copayAmount: null,
  deductibleApplies: false,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockStorage.getCptCodes.mockResolvedValue([{ id: 1, code: '97110', description: 'Therapeutic exercise', baseRate: '300.00' }]);
  mockStorage.getPractice.mockResolvedValue({ id: 2, networkStatus: 'in_network' });
  mockStorage.getInsuranceRates.mockImplementation(async (_payer: string, practiceId?: number) =>
    practiceId != null && RATE_BY_PRACTICE[practiceId] ? [rateRow(practiceId)] : [],
  );
  mockStorage.getInsuranceRateByCode.mockImplementation(async (_payer: string, _code: string, practiceId?: number) =>
    practiceId != null && RATE_BY_PRACTICE[practiceId] ? rateRow(practiceId) : undefined,
  );
  aiCreate.mockResolvedValue({
    content: [{
      type: 'text',
      text: JSON.stringify({
        lineItems: [{ cptCode: '97110', units: 2, modifier: null, reasoning: 'Documented skilled exercise' }],
        suppressedCodes: [],
        accuracyNotes: 'Synthetic',
        complianceScore: 90,
      }),
    }],
  });
});

describe('billing accuracy review', () => {
  const run = (practiceId: number) =>
    reviewBillingCodeAccuracy(
      { duration: 30, subjective: 'S', objective: 'O', assessment: 'A', plan: 'P', interventions: ['therapeutic_exercise'] },
      [{ id: 1, code: '97110', description: 'Therapeutic exercise', category: 'treatment', baseRate: '300.00' }] as any,
      'Synthetic Payer',
      [],
      null,
      undefined,
      practiceId,
    );

  it('reads payer rates for the practice the review is for', async () => {
    const result = await run(2);
    expect(mockStorage.getInsuranceRates).toHaveBeenCalledTimes(1);
    expect(mockStorage.getInsuranceRates).toHaveBeenCalledWith('Synthetic Payer', 2);
    expect(mockStorage.getInsuranceRateByCode.mock.calls.length).toBeGreaterThan(0);
    for (const call of mockStorage.getInsuranceRateByCode.mock.calls) {
      expect(call).toEqual(['Synthetic Payer', '97110', 2]);
    }
    expect(result.lineItems[0].reimbursementRate).toBe(50);
    expect(result.reimbursementOptimized).toBe(true);
  });

  it('a different practice gets its own rate for the same payer and code', async () => {
    const result = await run(3);
    expect(mockStorage.getInsuranceRates).toHaveBeenCalledWith('Synthetic Payer', 3);
    expect(result.lineItems[0].reimbursementRate).toBe(75);
  });

  it('a practice with no rates on file gets no rate from another practice', async () => {
    const result = await run(9);
    expect(result.reimbursementOptimized).toBe(false);
    expect(result.lineItems[0].reimbursementRate).not.toBe(111);
    expect(result.lineItems[0].reimbursementRate).not.toBe(50);
  });
});

describe('patient cost estimate', () => {
  it('reads payer rates for the patient\'s own practice', async () => {
    mockStorage.getPatient.mockResolvedValue({ id: 9, practiceId: 2, insuranceProvider: 'Synthetic Payer' });
    const estimate = await estimatePatientCost(9, [{ code: '97110', units: 1 }], 300);
    expect(mockStorage.getInsuranceRateByCode.mock.calls.length).toBeGreaterThan(0);
    for (const call of mockStorage.getInsuranceRateByCode.mock.calls) {
      expect(call).toEqual(['Synthetic Payer', '97110', 2]);
    }
    expect(estimate.cptCodes[0].insuranceRate).toBe(50);
  });

  it('a patient in another practice is estimated from that practice\'s rate', async () => {
    mockStorage.getPatient.mockResolvedValue({ id: 10, practiceId: 3, insuranceProvider: 'Synthetic Payer' });
    const estimate = await estimatePatientCost(10, [{ code: '97110', units: 1 }], 300);
    for (const call of mockStorage.getInsuranceRateByCode.mock.calls) {
      expect(call[2]).toBe(3);
    }
    expect(estimate.cptCodes[0].insuranceRate).toBe(75);
  });
});

describe('quick estimate', () => {
  it('uses the named practice\'s rates', async () => {
    const estimate = await getQuickEstimate(2, 'Synthetic Payer', 15, 300);
    expect(mockStorage.getInsuranceRates).toHaveBeenCalledTimes(1);
    expect(mockStorage.getInsuranceRates).toHaveBeenCalledWith('Synthetic Payer', 2);
    // One unit at 50, less 20% coinsurance.
    expect(estimate.estimatedInsurancePayment).toBe(40);
    expect(estimate.confidence).toBe('medium');
  });

  it('a practice with no rates on file gets the general estimate, not another practice\'s rates', async () => {
    const estimate = await getQuickEstimate(9, 'Synthetic Payer', 15, 300);
    expect(mockStorage.getInsuranceRates).toHaveBeenCalledWith('Synthetic Payer', 9);
    expect(estimate.confidence).toBe('low');
    expect(estimate.estimatedInsurancePayment).toBe(180);
  });
});
