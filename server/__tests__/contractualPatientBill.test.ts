/**
 * Opt-in: bill the patient part of a contractual adjustment (CO-45).
 *
 * Off by default. Nothing is billed unless an admin or billing user names an
 * amount, confirms the warning and gives a reason, on a claim whose payer
 * adjudicated posting cites CO-45, and never more than that adjustment.
 * The amount lands as a zero-dollar manual posting that carries only a patient
 * responsibility, so the claim's paid total and status do not move.
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  role: 'billing',
  claims: {} as Record<number, any>,
  postings: [] as any[],
  postPayment: vi.fn(),
  recordEvent: vi.fn(),
}));

vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../services/paymentPostingService', () => ({ postPayment: H.postPayment }));
vi.mock('../services/claimEventService', () => ({ recordClaimEvent: H.recordEvent, clip: (t: any) => String(t) }));
vi.mock('../storage', () => ({ storage: { getClaim: async (id: number) => H.claims[id] } }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'biller-1' } };
    req.userRole = H.role;
    req.userPracticeId = 1;
    next();
  },
}));
vi.mock('../db', () => {
  const b: any = { from: () => b, where: () => b, orderBy: () => b, then: (r: any, j: any) => Promise.resolve(H.postings).then(r, j) };
  const db: any = { select: () => b };
  return { db, getDb: () => db };
});

import router from '../routes/claim-contractual-bill';
import { CONTRACTUAL_BILL_REASON } from '../services/contractualPatientBillService';

const ERA_CO45 = { id: 1, claimId: 7, practiceId: 1, source: 'era', reversed: false, paymentAmount: '1.00', adjustmentAmount: '99.00', patientResponsibility: '0.00', adjustmentReason: 'CO-45: Charge exceeds fee schedule' };
const BODY = { amount: 5, acknowledgeWarning: true, note: 'Out-of-network plan, agreed with the patient.' };

const app = (): Express => {
  const a = express();
  a.use(express.json());
  a.use('/api/claims', router);
  return a;
};
const get = () => request(app()).get('/api/claims/7/contractual-bill');
const post = (body: any = BODY, id = 7) => request(app()).post(`/api/claims/${id}/contractual-bill`).send(body);

beforeEach(() => {
  vi.clearAllMocks();
  H.role = 'billing';
  H.claims = { 7: { id: 7, practiceId: 1, claimNumber: 'CLM-7', status: 'partial' }, 8: { id: 8, practiceId: 2, status: 'partial' } };
  H.postings = [ERA_CO45];
  H.postPayment.mockResolvedValue({ id: 55 });
});

describe('GET /:id/contractual-bill — off unless the payer adjudicated a CO-45 adjustment', () => {
  it('is eligible with the warning and the available amount when an ERA posting cites CO-45', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ eligible: true, adjustmentAmount: '99.00', billedAmount: '0.00', remainingAmount: '99.00' });
    expect(res.body.warning).toMatch(/prohibited for in-network claims/);
  });

  it.each([
    ['no CO-45 posting', [{ ...ERA_CO45, adjustmentReason: 'PR-2: Coinsurance' }]],
    ['no postings at all', []],
    ['a posting inferred from claim status', [{ ...ERA_CO45, source: 'claim_status' }]],
    ['a reversed posting', [{ ...ERA_CO45, reversed: true }]],
  ])('is not eligible with %s', async (_n, postings) => {
    H.postings = postings as any[];
    expect((await get()).body.eligible).toBe(false);
  });

  it('counts what was already billed against the adjustment', async () => {
    H.postings = [ERA_CO45, { id: 2, source: 'manual', reversed: false, paymentAmount: '0.00', adjustmentAmount: '0.00', patientResponsibility: '30.00', adjustmentReason: CONTRACTUAL_BILL_REASON }];
    const res = await get();
    expect(res.body).toMatchObject({ billedAmount: '30.00', remainingAmount: '69.00' });
  });
});

describe('POST /:id/contractual-bill', () => {
  it('records a zero-dollar manual posting that carries only the patient amount, and a claim event', async () => {
    const res = await post();

    expect(res.status).toBe(201);
    expect(H.postPayment).toHaveBeenCalledTimes(1);
    const [practiceId, posting] = H.postPayment.mock.calls[0];
    expect(practiceId).toBe(1);
    expect(posting).toMatchObject({
      source: 'manual', claimId: 7, paymentAmount: '0.00', adjustmentAmount: '0.00', patientResponsibility: '5.00',
      adjustmentReason: CONTRACTUAL_BILL_REASON, postedBy: 'biller-1',
    });
    expect(H.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ claimId: 7, practiceId: 1, summary: expect.stringMatching(/Patient billed 5\.00/) }));
  });

  it('refuses a therapist, and records nothing', async () => {
    H.role = 'therapist';
    expect((await post()).status).toBe(403);
    expect(H.postPayment).not.toHaveBeenCalled();
  });

  it.each([
    ['no warning confirmation', { ...BODY, acknowledgeWarning: false }],
    ['a missing confirmation', { amount: 5, note: BODY.note }],
    ['a zero amount', { ...BODY, amount: 0 }],
    ['a negative amount', { ...BODY, amount: -3 }],
    ['no reason', { ...BODY, note: '' }],
  ])('refuses %s with a 400 and records nothing', async (_n, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(H.postPayment).not.toHaveBeenCalled();
    expect(H.recordEvent).not.toHaveBeenCalled();
  });

  it('refuses a claim with no CO-45 adjustment (409) and one asking for more than is available (400)', async () => {
    H.postings = [{ ...ERA_CO45, adjustmentReason: 'PR-2: Coinsurance' }];
    const none = await post();
    expect(none.status).toBe(409);
    expect(none.body.code).toBe('not_eligible');

    H.postings = [ERA_CO45];
    const over = await post({ ...BODY, amount: 99.01 });
    expect(over.status).toBe(400);
    expect(over.body.code).toBe('over_limit');
    expect(H.postPayment).not.toHaveBeenCalled();
  });

  it('allows exactly the available amount', async () => {
    const res = await post({ ...BODY, amount: 99 });
    expect(res.status).toBe(201);
    expect(H.postPayment.mock.calls[0][1].patientResponsibility).toBe('99.00');
  });

  it("another practice's claim reads exactly like a missing one", async () => {
    const theirs = await post(BODY, 8);
    const missing = await post(BODY, 999);
    expect(theirs.status).toBe(404);
    expect(theirs.status).toBe(missing.status);
    expect(theirs.body).toEqual(missing.body);
    expect(H.postPayment).not.toHaveBeenCalled();
  });
});
