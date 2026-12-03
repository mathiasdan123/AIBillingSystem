/**
 * Practice scope on the two insurance routes that take a patient id in the
 * request body:
 *
 *   routes/insurance.ts   POST /api/insurance/eligibility
 *                         POST /api/insurance/detailed-benefits
 *
 * Both act on a patient of the caller's own practice only. Another
 * practice's patient is answered exactly like a missing one, before any
 * clearinghouse call and before anything is written. Nothing is read from
 * the request to decide the practice.
 *
 * MOCKED so this runs under plain `npm test`: storage, the database handle,
 * the eligibility and benefits services, the logger and isAuthenticated --
 * the stand-in sets the request shape the real one leaves behind. What the
 * database holds afterwards is checked in
 * consentAndRightsRoutesScope.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, mockEligibility, mockBenefits } = vi.hoisted(() => {
  const names = ['getPatient', 'getPractice', 'getInsurances', 'createEligibilityCheck', 'getUser'];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return {
    mockStorage,
    mockEligibility: {
      resolveStediApiKey: vi.fn(),
      performStediEligibilityCheck: vi.fn(),
      generateDemoEligibility: vi.fn(),
    },
    mockBenefits: { getDetailedBenefits: vi.fn() },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/eligibilityVerificationService', () => ({
  ...mockEligibility,
  ELIGIBILITY_NOT_CONFIGURED_MESSAGE: 'not configured (synthetic)',
  ELIGIBILITY_CHECK_FAILED_MESSAGE: 'check failed (synthetic)',
}));
vi.mock('../services/stediService', () => ({
  ...mockBenefits,
  stcsForSpecialty: () => ['30'],
  getStediApiKeyForPractice: vi.fn(async () => null),
}));
vi.mock('../payer-integrations/adapters/payers/StediAdapter', () => ({ StediAdapter: class {} }));

let caller: { sub: string; practiceId?: number; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
}));

import insuranceRouter from '../routes/insurance';

const PRACTICE_A = 11;
const PRACTICE_B = 22;
const PATIENT_A = 1001;
const PATIENT_B = 2002;
const MISSING = 909;

const patients: Record<number, any> = {
  [PATIENT_A]: { id: PATIENT_A, practiceId: PRACTICE_A, firstName: 'Fake', lastName: 'PatientA', insuranceId: 'MEM-A', insuranceProvider: 'Synthetic Payer', groupNumber: 'G-A' },
  [PATIENT_B]: { id: PATIENT_B, practiceId: PRACTICE_B, firstName: 'Fake', lastName: 'PatientB', insuranceId: 'MEM-B', insuranceProvider: 'Synthetic Payer', groupNumber: 'G-B' },
};

const BENEFITS = { planStatus: 'active', planType: 'PPO', copay: 20, deductible: { individual: 500, individualMet: 100 }, authRequired: false };
const ELIGIBILITY = { status: 'active', coverageType: 'PPO', copay: 20 };

const as = (role: string, practiceId: number | undefined, isPlatformAdmin = false) => {
  caller = { sub: `${role}-${practiceId ?? 'none'}`, practiceId, role, isPlatformAdmin };
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', insuranceRouter);
  return app;
}

const ROUTES: Array<[string, (app: Express, patientId: unknown) => request.Test]> = [
  ['POST /api/insurance/eligibility', (app, patientId) => request(app).post('/api/insurance/eligibility').send({ patientId })],
  ['POST /api/insurance/detailed-benefits', (app, patientId) => request(app).post('/api/insurance/detailed-benefits').send({ patientId })],
];

/** Callers who do not belong to practice A: three roles of practice B, a platform admin of B, an account with no practice. */
const OUTSIDERS: Array<[string, () => void]> = [
  ['admin of B', () => as('admin', PRACTICE_B)],
  ['therapist of B', () => as('therapist', PRACTICE_B)],
  ['billing of B', () => as('billing', PRACTICE_B)],
  ['platform admin of B', () => as('admin', PRACTICE_B, true)],
  ['admin with no practice', () => as('admin', undefined)],
];

const nothingHappened = () => {
  expect(mockEligibility.resolveStediApiKey).not.toHaveBeenCalled();
  expect(mockEligibility.performStediEligibilityCheck).not.toHaveBeenCalled();
  expect(mockEligibility.generateDemoEligibility).not.toHaveBeenCalled();
  expect(mockBenefits.getDetailedBenefits).not.toHaveBeenCalled();
  expect(mockStorage.createEligibilityCheck).not.toHaveBeenCalled();
  expect(mockStorage.getInsurances).not.toHaveBeenCalled();
  expect(mockStorage.getPractice).not.toHaveBeenCalled();
};

beforeEach(() => {
  for (const fn of [...Object.values(mockStorage), ...Object.values(mockEligibility), ...Object.values(mockBenefits)]) fn.mockReset();
  mockStorage.getPatient.mockImplementation(async (id: number) => patients[id]);
  mockStorage.getPractice.mockImplementation(async (id: number) => ({ id, isDemo: true, name: 'Synthetic' }));
  mockStorage.getInsurances.mockResolvedValue([]);
  mockStorage.createEligibilityCheck.mockImplementation(async (row: any) => ({ id: 1, ...row }));
  mockEligibility.generateDemoEligibility.mockReturnValue(ELIGIBILITY);
  mockBenefits.getDetailedBenefits.mockResolvedValue(BENEFITS);
  as('therapist', PRACTICE_A);
});

describe('insurance eligibility and detailed benefits act on the caller’s own patients only', () => {
  for (const [name, send] of ROUTES) {
    describe(name, () => {
      it("another practice's patient is answered like a missing one, and nothing runs or is written", async () => {
        for (const [who, become] of OUTSIDERS) {
          become();
          const other = await send(buildApp(), PATIENT_A);
          const missing = await send(buildApp(), MISSING);
          expect(other.status, who).toBe(404);
          expect(missing.status, who).toBe(404);
          expect(other.body, who).toEqual(missing.body);
          expect(other.body).toEqual({ message: 'Patient not found' });
        }
        nothingHappened();
      });

      it('the other direction holds too, and the practice in the request changes nothing', async () => {
        as('admin', PRACTICE_A);
        expect((await send(buildApp(), PATIENT_B)).status).toBe(404);
        expect((await request(buildApp()).post(name.split(' ')[1] + `?practiceId=${PRACTICE_B}`).send({ patientId: PATIENT_B, practiceId: PRACTICE_B })).status).toBe(404);
        nothingHappened();
      });

      it('a malformed patient id is answered like a missing one before any lookup', async () => {
        for (const id of ['abc', '0', '-1', '1.5', `${PATIENT_A}abc`, {}, []]) {
          const res = await send(buildApp(), id);
          expect(res.status, JSON.stringify(id)).toBe(404);
          expect(res.body).toEqual({ message: 'Patient not found' });
        }
        expect(mockStorage.getPatient).not.toHaveBeenCalled();
        nothingHappened();
      });

      it('a missing patient id is still a 400', async () => {
        const res = await send(buildApp(), undefined);
        expect(res.status).toBe(400);
        expect(mockStorage.getPatient).not.toHaveBeenCalled();
        nothingHappened();
      });
    });
  }

  it("eligibility for the practice's own patient is checked in that practice and saved on that patient", async () => {
    as('therapist', PRACTICE_A);
    const res = await request(buildApp()).post(`/api/insurance/eligibility?practiceId=${PRACTICE_B}`).send({ patientId: String(PATIENT_A) });
    expect(res.status).toBe(200);
    expect(mockStorage.getPractice).toHaveBeenCalledWith(PRACTICE_A);
    expect(mockEligibility.generateDemoEligibility).toHaveBeenCalledWith(patients[PATIENT_A], null);
    expect(mockStorage.createEligibilityCheck).toHaveBeenCalledTimes(1);
    expect(mockStorage.createEligibilityCheck.mock.calls[0][0]).toMatchObject({ patientId: PATIENT_A, status: 'active' });
    expect(res.body.patient).toMatchObject({ id: PATIENT_A, memberId: 'MEM-A' });
  });

  it("detailed benefits for the practice's own patient are read in that practice and saved on that patient", async () => {
    as('billing', PRACTICE_A);
    const res = await request(buildApp()).post('/api/insurance/detailed-benefits').send({ patientId: String(PATIENT_A), practiceId: PRACTICE_B });
    expect(res.status).toBe(200);
    expect(mockBenefits.getDetailedBenefits).toHaveBeenCalledWith(PATIENT_A, PRACTICE_A);
    expect(mockStorage.createEligibilityCheck).toHaveBeenCalledTimes(1);
    expect(mockStorage.createEligibilityCheck.mock.calls[0][0]).toMatchObject({ patientId: PATIENT_A, practiceId: PRACTICE_A });
    expect(res.body.patient).toMatchObject({ id: PATIENT_A, memberId: 'MEM-A' });
  });
});
