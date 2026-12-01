/**
 * Practice scope on the two admin review routes in routes/patientRightsRoutes.ts:
 *
 *   PATCH /api/amendment-requests/:id        (approve / deny / extend)
 *   GET   /api/admin/audit-integrity-check   (verify the audit hash chain)
 *
 * An amendment request is reviewed only when it belongs to the caller's
 * practice (platform admin exempt); another practice's request is answered
 * exactly like a missing one, and nothing else about it is read, written or
 * audited. Only a recognised decision is recorded. The integrity check runs
 * over one chain shared by every practice, so only a platform admin may run it.
 *
 * The five patient-facing routes in the same file are not changed by this
 * work; a check below pins that they still refuse a practice admin.
 *
 * MOCKED here so this runs under plain `npm test`: storage, the database
 * handle, audit logging and isAuthenticated -- the stand-in sets the same
 * request shape the real one leaves behind (req.user.claims.sub plus
 * userPracticeId / userRole / isPlatformAdmin). The file's own admin guard
 * still runs against the mocked storage.getUser. What the database holds
 * afterwards is checked in reviewRoutesOwnership.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, mockAudit } = vi.hoisted(() => {
  const names = [
    'getUser', 'getPatient', 'getAmendmentRequest', 'updateAmendmentRequest', 'createAmendmentRequest',
    'getAmendmentRequestsByPatient', 'verifyAuditLogIntegrity', 'getEligibilityHistory', 'getCachedInsuranceData',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return { mockStorage, mockAudit: { logAuditEvent: vi.fn() } };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../middleware/auditMiddleware', () => mockAudit);
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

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

import { registerPatientRightsRoutes } from '../routes/patientRightsRoutes';

const PRACTICE_A = 11;
const PRACTICE_B = 22;
const PATIENT_A = 1001;
const REQUEST_A = 101; // practice A
const REQUEST_B = 202; // practice B
const MISSING = 909;
const NOT_FOUND = { error: 'Amendment request not found' };
const DEADLINE = new Date('2026-03-01T00:00:00Z');

function amendment(id: number, practiceId: number, patientId: number) {
  return {
    id, practiceId, patientId, requestedBy: 'someone', requestDate: new Date('2026-01-02T00:00:00Z'),
    fieldToAmend: 'synthetic_field', currentValue: null, requestedValue: 'synthetic value', reason: null,
    status: 'pending', reviewedBy: null, reviewDate: null, denialReason: null, responseDeadline: DEADLINE,
  };
}
const requests: Record<number, any> = {
  [REQUEST_A]: amendment(REQUEST_A, PRACTICE_A, PATIENT_A),
  [REQUEST_B]: amendment(REQUEST_B, PRACTICE_B, 2002),
};
const users: Record<string, any> = {
  'admin-a': { id: 'admin-a', practiceId: PRACTICE_A, role: 'admin' },
  'therapist-a': { id: 'therapist-a', practiceId: PRACTICE_A, role: 'therapist' },
  'admin-b': { id: 'admin-b', practiceId: PRACTICE_B, role: 'admin' },
  'platform': { id: 'platform', practiceId: PRACTICE_B, role: 'admin' },
  'no-practice': { id: 'no-practice', practiceId: null, role: 'admin' },
};
const asAdminA = () => { caller = { sub: 'admin-a', practiceId: PRACTICE_A, role: 'admin', isPlatformAdmin: false }; };
const asTherapistA = () => { caller = { sub: 'therapist-a', practiceId: PRACTICE_A, role: 'therapist', isPlatformAdmin: false }; };
const asAdminB = () => { caller = { sub: 'admin-b', practiceId: PRACTICE_B, role: 'admin', isPlatformAdmin: false }; };
const asPlatform = () => { caller = { sub: 'platform', practiceId: PRACTICE_B, role: 'admin', isPlatformAdmin: true }; };
const asNoPractice = () => { caller = { sub: 'no-practice', practiceId: undefined, role: 'admin', isPlatformAdmin: false }; };

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  // Registered on a sub-router, as server/routes.ts does for the router-based files.
  const router = express.Router();
  registerPatientRightsRoutes(router as unknown as Express);
  app.use(router);
  return app;
}

const review = (app: Express, id: number | string, body: any = { status: 'approved' }) =>
  request(app).patch(`/api/amendment-requests/${id}`).send(body);
const integrity = (app: Express, query = '') => request(app).get(`/api/admin/audit-integrity-check${query}`);

/** Everything a refused request must not do. */
function expectNothingBeyondLookup() {
  for (const name of ['updateAmendmentRequest', 'createAmendmentRequest', 'verifyAuditLogIntegrity']) {
    expect(mockStorage[name], name).not.toHaveBeenCalled();
  }
  expect(mockAudit.logAuditEvent).not.toHaveBeenCalled();
}
const MALFORMED_IDS = ['abc', '0', '-1', '1.5', '1e3', '0x10', '99999999999', '101abc'];

describe('admin review routes: practice scope', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockStorage.getUser.mockImplementation(async (id: string) => users[id]);
    mockStorage.getPatient.mockImplementation(async (id: number) => (id === PATIENT_A ? { id, practiceId: PRACTICE_A } : undefined));
    mockStorage.getAmendmentRequest.mockImplementation(async (id: number) => requests[id]);
    mockStorage.updateAmendmentRequest.mockImplementation(async (id: number, data: any) => ({ ...requests[id], ...data }));
    mockStorage.verifyAuditLogIntegrity.mockResolvedValue({ valid: true, checkedCount: 5 });
    mockStorage.getAmendmentRequestsByPatient.mockResolvedValue([]);
    mockStorage.getEligibilityHistory.mockResolvedValue([]);
    mockStorage.getCachedInsuranceData.mockResolvedValue(null);
    mockAudit.logAuditEvent.mockResolvedValue(undefined);
    app = buildApp();
  });

  describe('PATCH /api/amendment-requests/:id', () => {
    it("another practice's request is answered like a missing id, and nothing else happens", async () => {
      asAdminB();
      const other = await review(app, REQUEST_A);
      expect(other.status).toBe(404);
      expect(other.body).toEqual(NOT_FOUND);
      expect(mockStorage.getAmendmentRequest.mock.calls).toEqual([[REQUEST_A]]);
      expectNothingBeyondLookup();

      vi.clearAllMocks();
      const missing = await review(app, MISSING);
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual(other.body);
      expectNothingBeyondLookup();
    });

    it('the same holds in the other direction, and for an admin with no practice', async () => {
      asAdminA();
      expect((await review(app, REQUEST_B)).status).toBe(404);
      asNoPractice();
      expect((await review(app, REQUEST_A)).status).toBe(404);
      expect((await review(app, REQUEST_B)).status).toBe(404);
      expectNothingBeyondLookup();
    });

    it('a non-admin is refused before any lookup', async () => {
      asTherapistA();
      expect((await review(app, REQUEST_A)).status).toBe(403);
      expect(mockStorage.getAmendmentRequest).not.toHaveBeenCalled();
      expectNothingBeyondLookup();
    });

    it('a malformed id is rejected before any lookup', async () => {
      asAdminA();
      for (const id of MALFORMED_IDS) expect((await review(app, id)).status, JSON.stringify(id)).toBe(400);
      expect(mockStorage.getAmendmentRequest).not.toHaveBeenCalled();
      expectNothingBeyondLookup();
    });

    it('only a recognised decision is recorded', async () => {
      asAdminA();
      for (const body of [{}, { status: 'pending' }, { status: 'bogus' }, { status: 42 }, { status: 'denied' }]) {
        const res = await review(app, REQUEST_A, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      expectNothingBeyondLookup();
    });

    it("records the caller's decision on the practice's own request, and only the decision", async () => {
      asAdminA();
      const res = await review(app, REQUEST_A, { status: 'approved', practiceId: PRACTICE_B, patientId: 7, reviewedBy: 'x' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: REQUEST_A, status: 'approved', reviewedBy: 'admin-a' });
      const [id, data] = mockStorage.updateAmendmentRequest.mock.calls[0];
      expect(id).toBe(REQUEST_A);
      expect(Object.keys(data).sort()).toEqual(['reviewDate', 'reviewedBy', 'status']);
      expect(data.reviewedBy).toBe('admin-a');
      expect(mockAudit.logAuditEvent).toHaveBeenCalledTimes(1);
    });

    it('a denial needs a reason, and an extension moves the deadline by 30 days', async () => {
      asAdminA();
      const denied = await review(app, REQUEST_A, { status: 'denied', denialReason: 'synthetic reason' });
      expect(denied.status).toBe(200);
      expect(mockStorage.updateAmendmentRequest.mock.calls[0][1]).toMatchObject({ status: 'denied', denialReason: 'synthetic reason' });

      const extended = await review(app, REQUEST_A, { status: 'extended' });
      expect(extended.status).toBe(200);
      const data = mockStorage.updateAmendmentRequest.mock.calls[1][1];
      expect(data.status).toBe('extended');
      expect(new Date(data.responseDeadline).getTime()).toBe(DEADLINE.getTime() + 30 * 24 * 60 * 60 * 1000);
    });

    it("a platform admin may review another practice's request", async () => {
      asPlatform();
      const res = await review(app, REQUEST_A);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: REQUEST_A, status: 'approved', reviewedBy: 'platform' });
    });
  });

  describe('GET /api/admin/audit-integrity-check', () => {
    it('a practice admin is refused and the chain is not read', async () => {
      for (const as of [asAdminA, asAdminB, asNoPractice]) {
        as();
        const res = await integrity(app);
        expect(res.status).toBe(403);
      }
      expectNothingBeyondLookup();
    });

    it('a non-admin is refused', async () => {
      asTherapistA();
      expect((await integrity(app)).status).toBe(403);
      expectNothingBeyondLookup();
    });

    it('a platform admin runs it, and only a positive whole-number limit is passed through', async () => {
      asPlatform();
      const res = await integrity(app);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ valid: true, checkedCount: 5 });
      expect(mockStorage.verifyAuditLogIntegrity).toHaveBeenLastCalledWith(undefined);
      expect(mockAudit.logAuditEvent).toHaveBeenCalledTimes(1);

      expect((await integrity(app, '?limit=50')).status).toBe(200);
      expect(mockStorage.verifyAuditLogIntegrity).toHaveBeenLastCalledWith(50);
      for (const bad of ['abc', '0', '-5', '1.5']) {
        expect((await integrity(app, `?limit=${bad}`)).status, bad).toBe(200);
        expect(mockStorage.verifyAuditLogIntegrity, bad).toHaveBeenLastCalledWith(undefined);
      }
    });
  });

  describe('the patient-facing routes in the same file (not changed here)', () => {
    it('still refuse a practice admin, even for a patient of their own practice', async () => {
      asAdminA();
      expect((await request(app).get(`/api/patients/${PATIENT_A}/export`)).status).toBe(403);
      expect((await request(app).post(`/api/patients/${PATIENT_A}/delete-request`).send({ reason: 'synthetic' })).status).toBe(403);
      expect((await request(app).get(`/api/patients/${PATIENT_A}/disclosures`)).status).toBe(403);
      expect((await request(app).post(`/api/patients/${PATIENT_A}/amendment-request`).send({ fieldToAmend: 'f', requestedValue: 'v' })).status).toBe(403);
      expect((await request(app).get(`/api/patients/${PATIENT_A}/amendments`)).status).toBe(403);
      expectNothingBeyondLookup();
    });
  });
});
