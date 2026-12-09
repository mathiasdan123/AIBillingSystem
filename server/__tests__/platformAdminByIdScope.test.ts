/**
 * A platform admin has no cross-practice reach on records reached by id:
 * every such route answers a platform admin exactly as it answers any other
 * caller from a different practice.
 *
 *   claims            every /api/claims/:id route, including the line-item
 *                     routes that carry their own practice check
 *   isOwnedByCaller   a record of another practice is not the caller's, for
 *                     every caller; a record with no practice (a system-wide
 *                     template) belongs to a platform admin only
 *
 * Storage is mocked. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;

const { mockStorage, auth } = vi.hoisted(() => ({
  mockStorage: new Proxy({} as Record<string, any>, { get(t: any, p: string) { return (t[p] ??= vi.fn()); } }),
  auth: { platform: false },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: { select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })) } }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-77' } };
    req.userPracticeId = OWN;
    req.userRole = 'admin';
    req.isPlatformAdmin = auth.platform;
    next();
  },
}));
vi.mock('../aiClaimOptimizer', () => ({ AiClaimOptimizer: class { async optimize() { return {}; } } }));
vi.mock('../aiAppealGenerator', () => ({ appealGenerator: { generate: vi.fn() } }));
vi.mock('../services/claimLifecycleService', () => ({ listLifecycleClaims: vi.fn(async () => []) }));
vi.mock('../services/stediService', () => ({
  getStediApiKeyForPractice: vi.fn(async () => ({ apiKey: 'k' })),
  checkClaimStatus: vi.fn(), parseOneLineAddress: vi.fn(() => ({})),
}));
vi.mock('../services/stripeService', () => ({
  chargeCopay: vi.fn(), isStripeConfigured: () => false, createPatientPaymentLink: vi.fn(),
  practiceMayCollectPatientPayments: () => true,
}));

import claimsRouter from '../routes/claims';
import { isOwnedByCaller } from '../utils/clinicalOwnership';

const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/claims', claimsRouter);
  return a;
};

beforeEach(() => {
  vi.clearAllMocks();
  auth.platform = false;
  mockStorage.getClaim.mockImplementation(async (id: number) =>
    ({ 5: { id: 5, practiceId: OWN, status: 'draft' }, 80: { id: 80, practiceId: OTHER, status: 'draft' } } as any)[id]);
  mockStorage.getClaimLineItems.mockResolvedValue([]);
});

const claimRoutes: Array<[string, string, string]> = [
  ['get', '/api/claims/80', 'read'],
  ['get', '/api/claims/80/line-items', 'line items'],
  ['patch', '/api/claims/80/line-items/3', 'edit a line item'],
  ['delete', '/api/claims/80/line-items/3', 'delete a line item'],
  ['post', '/api/claims/80/line-items', 'add a line item'],
  ['post', '/api/claims/80/predict-denial', 'predict denial'],
  ['delete', '/api/claims/80', 'delete the claim'],
];

describe.each([['a practice admin', false], ['a platform admin', true]])('%s and a claim of another practice', (_who, platform) => {
  for (const [method, path, what] of claimRoutes) {
    it(`${what}: answers like a missing claim and changes nothing`, async () => {
      auth.platform = platform as boolean;
      const foreign = await (request(app()) as any)[method](path).send({});
      const missing = await (request(app()) as any)[method](path.replace('/80', '/9999')).send({});
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      for (const fn of ['deleteClaim', 'createClaimLineItem', 'updateClaimLineItem', 'deleteClaimLineItem', 'updateClaim']) {
        expect(mockStorage[fn]).not.toHaveBeenCalled();
      }
    });
  }
});

describe('isOwnedByCaller', () => {
  const caller = (platform: boolean) => ({ userPracticeId: OWN, isPlatformAdmin: platform });

  it('the caller\'s own practice is owned, for every caller', () => {
    expect(isOwnedByCaller(caller(false), OWN)).toBe(true);
    expect(isOwnedByCaller(caller(true), OWN)).toBe(true);
  });

  it('another practice is not owned, even by a platform admin', () => {
    expect(isOwnedByCaller(caller(false), OTHER)).toBe(false);
    expect(isOwnedByCaller(caller(true), OTHER)).toBe(false);
  });

  it('a record with no practice belongs to a platform admin only', () => {
    expect(isOwnedByCaller(caller(false), null)).toBe(false);
    expect(isOwnedByCaller(caller(true), null)).toBe(true);
  });

  it('a caller with no practice owns nothing that has one', () => {
    expect(isOwnedByCaller({ isPlatformAdmin: true }, OTHER)).toBe(false);
    expect(isOwnedByCaller({}, OWN)).toBe(false);
  });
});
