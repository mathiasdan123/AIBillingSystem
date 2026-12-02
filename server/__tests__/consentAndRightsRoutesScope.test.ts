/**
 * Practice scope and response shape on the consent, estimate, patient-facing
 * request, portal-link and authorization routes:
 *
 *   routes/insurance.ts                  POST /api/patient-consents
 *                                        POST /api/patient-consents/:id/revoke
 *                                        POST /api/cost-estimate
 *   routes/patientRightsRoutes.ts        the five patient-facing request routes
 *   routes/patients.ts                   POST /api/patients/:id/portal-access
 *                                        POST /api/patients/:id/send-portal-link
 *   routes/insuranceAuthorizationRoutes  POST /api/insurance-authorizations
 *   routes/auth.ts                       POST /api/invites (what it logs)
 *
 * A consent is recorded, a consent is revoked and an estimate is built only
 * for a patient of the caller's own practice; another practice's record is
 * answered exactly like one that does not exist. The five patient-facing
 * request routes answer every caller the same way. A link that belongs to
 * the patient is delivered to the patient, not returned to staff.
 *
 * MOCKED here so this runs under plain `npm test`: storage, the database
 * handle, the estimator, outbound email, audit logging, the logger, the MFA
 * and rate-limit middleware, and isAuthenticated -- the stand-in sets the
 * same request shape the real one leaves behind. What the database holds
 * afterwards is checked in consentAndRightsRoutesScope.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { readFileSync } from 'fs';
import path from 'path';

process.env.BASE_URL = 'https://synthetic.test';

const { mockStorage, mockConsentById, mockEstimator, mockSendEmail, mockAuthEmail, mockLogger } = vi.hoisted(() => {
  const names = [
    'getUser', 'getAllUsers', 'getPatient', 'getPractice', 'createPatientConsent', 'revokeConsent', 'getPatientConsents',
    'hasRequiredTreatmentConsents', 'softDeletePatient', 'getEligibilityHistory', 'getCachedInsuranceData',
    'createAmendmentRequest', 'getAmendmentRequestsByPatient', 'getAmendmentRequest', 'updateAmendmentRequest',
    'getPatientPortalAccess', 'createPatientPortalAccess', 'createMagicLink', 'createInsuranceAuthorization',
    'createAuditLogEntry', 'getInviteByEmail', 'createInvite',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return {
    mockStorage,
    mockConsentById: vi.fn(),
    mockEstimator: { estimatePatientCost: vi.fn(), getQuickEstimate: vi.fn(), parseInsuranceContract: vi.fn(), saveContractRates: vi.fn() },
    mockSendEmail: vi.fn(),
    mockAuthEmail: {
      sendAuthorizationRequestEmail: vi.fn(), sendAuthorizationReminderEmail: vi.fn(),
      sendAuthorizationConfirmationEmail: vi.fn(), sendAuthorizationSMS: vi.fn(),
    },
    mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../storage/patients', () => ({ getPatientConsentById: mockConsentById }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}), dbReady: Promise.resolve() }));
vi.mock('../services/insuranceCostEstimator', () => mockEstimator);
vi.mock('../services/emailService', () => ({ sendEmail: mockSendEmail }));
vi.mock('../services/emailTemplates', () => ({
  portalWelcome: vi.fn(() => ({ subject: 's', html: 'h', text: 't' })),
  intakeSubmissionNotification: vi.fn(),
}));
vi.mock('../email', () => mockAuthEmail);
vi.mock('../middleware/auditMiddleware', () => ({ logAuditEvent: vi.fn() }));
vi.mock('../services/logger', () => ({ default: mockLogger }));
vi.mock('../middleware/mfa-required', () => ({
  setMfaVerified: vi.fn(),
  clearMfaVerification: vi.fn(),
  isMfaSessionValid: vi.fn().mockReturnValue(true),
  getMfaSessionTimeRemaining: vi.fn().mockReturnValue(1_800_000),
  MFA_PROTECTED_ROUTES: [],
  MFA_CONFIG: { sessionTimeout: 1_800_000, sessionTimeoutMinutes: 30 },
}));
vi.mock('../middleware/rate-limiter', async (importOriginal) => {
  const pass = (_req: any, _res: any, next: any) => next();
  return { ...(await importOriginal<typeof import('../middleware/rate-limiter')>()), authLimiter: pass, mfaChallengeLimiter: pass, uploadLimiter: pass };
});

let caller: { sub: string; practiceId?: number; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
  setupAuth: vi.fn(),
}));

import insuranceRouter from '../routes/insurance';
import patientsRouter from '../routes/patients';
import insuranceAuthorizationRoutes from '../routes/insuranceAuthorizationRoutes';
import authRouter from '../routes/auth';
import { registerPatientRightsRoutes } from '../routes/patientRightsRoutes';

const PRACTICE_A = 11;
const PRACTICE_B = 22;
const PATIENT_A = 1001; // practice A, has an email address
const PATIENT_A_NO_EMAIL = 1003; // practice A, no email address
const PATIENT_B = 2002; // practice B
const CONSENT_A = 301;
const CONSENT_B = 302;
const MISSING = 909;
const PORTAL_TOKEN = 'portal-token-synthetic-0001';
const MAGIC_TOKEN = 'magic-token-synthetic-0002';
const AUTHORIZATION_TOKEN = 'authorization-token-synthetic-0003';

const patients: Record<number, any> = {
  [PATIENT_A]: { id: PATIENT_A, practiceId: PRACTICE_A, firstName: 'Syn', lastName: 'PatientA', email: 'patient-a@synthetic.test' },
  [PATIENT_A_NO_EMAIL]: { id: PATIENT_A_NO_EMAIL, practiceId: PRACTICE_A, firstName: 'Syn', lastName: 'NoEmail', email: null },
  [PATIENT_B]: { id: PATIENT_B, practiceId: PRACTICE_B, firstName: 'Syn', lastName: 'PatientB', email: 'patient-b@synthetic.test' },
};
const consents: Record<number, any> = {
  [CONSENT_A]: { id: CONSENT_A, practiceId: PRACTICE_A, patientId: PATIENT_A, isRevoked: false },
  [CONSENT_B]: { id: CONSENT_B, practiceId: PRACTICE_B, patientId: PATIENT_B, isRevoked: false },
};
const users: Record<string, any> = {
  'admin-a': { id: 'admin-a', email: 'admin-a@synthetic.test', practiceId: PRACTICE_A, role: 'admin' },
  'therapist-a': { id: 'therapist-a', email: 'therapist-a@synthetic.test', practiceId: PRACTICE_A, role: 'therapist' },
  'admin-b': { id: 'admin-b', email: 'admin-b@synthetic.test', practiceId: PRACTICE_B, role: 'admin' },
  'therapist-b': { id: 'therapist-b', email: 'therapist-b@synthetic.test', practiceId: PRACTICE_B, role: 'therapist' },
  'platform': { id: 'platform', email: 'platform-admin@synthetic.test', practiceId: PRACTICE_B, role: 'admin' },
  'no-practice': { id: 'no-practice', email: 'no-practice@synthetic.test', practiceId: null, role: 'admin' },
};
const as = (sub: string, isPlatformAdmin = false) => {
  const u = users[sub];
  caller = { sub, practiceId: u.practiceId ?? undefined, role: u.role, isPlatformAdmin };
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  // Same order as server/routes.ts: the patient-facing request routes are
  // registered ahead of the patients router.
  const rightsRouter = express.Router();
  registerPatientRightsRoutes(rightsRouter as unknown as Express);
  app.use(rightsRouter);
  app.use('/api', authRouter);
  app.use('/api/patients', patientsRouter);
  app.use('/api', insuranceRouter);
  app.use('/api/insurance-authorizations', insuranceAuthorizationRoutes);
  return app;
}

const CONSENT_BODY = {
  consentType: 'treatment', purposeOfDisclosure: 'synthetic purpose', informationToBeDisclosed: 'synthetic information',
  recipientOfInformation: 'synthetic recipient', signatureName: 'Syn Signer',
};
const RIGHTS_ROUTES: Array<[string, (app: Express, id: number | string) => request.Test]> = [
  ['GET /api/patients/:id/export', (a, id) => request(a).get(`/api/patients/${id}/export`)],
  ['POST /api/patients/:id/delete-request', (a, id) => request(a).post(`/api/patients/${id}/delete-request`).send({ reason: 'synthetic' })],
  ['GET /api/patients/:id/disclosures', (a, id) => request(a).get(`/api/patients/${id}/disclosures`)],
  ['POST /api/patients/:id/amendment-request', (a, id) => request(a).post(`/api/patients/${id}/amendment-request`).send({ fieldToAmend: 'f', requestedValue: 'v' })],
  ['GET /api/patients/:id/amendments', (a, id) => request(a).get(`/api/patients/${id}/amendments`)],
];
/** Every argument of every logger call, as one searchable string. */
const everythingLogged = () =>
  JSON.stringify(Object.values(mockLogger).flatMap((fn: any) => fn.mock.calls));

describe('consent, estimate, patient request, portal link and authorization routes', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockStorage.getUser.mockImplementation(async (id: string) => users[id]);
    mockStorage.getAllUsers.mockResolvedValue(Object.values(users));
    mockStorage.getPatient.mockImplementation(async (id: number) => patients[id]);
    mockStorage.getPractice.mockImplementation(async (id: number) => ({ id, name: `Synthetic ${id}` }));
    mockStorage.createPatientConsent.mockImplementation(async (c: any) => ({ id: 777, ...c }));
    mockStorage.revokeConsent.mockImplementation(async (id: number) => ({ ...consents[id], isRevoked: true }));
    mockStorage.getPatientConsents.mockResolvedValue([]);
    mockStorage.hasRequiredTreatmentConsents.mockResolvedValue({ hasConsent: true, missingConsents: [] });
    mockStorage.getPatientPortalAccess.mockResolvedValue(undefined);
    mockStorage.createPatientPortalAccess.mockImplementation(async (patientId: number, practiceId: number) => ({
      id: 41, patientId, practiceId, portalToken: PORTAL_TOKEN, magicLinkToken: MAGIC_TOKEN, isActive: true, canViewAppointments: true,
    }));
    mockStorage.createMagicLink.mockResolvedValue({ token: MAGIC_TOKEN });
    mockStorage.createInsuranceAuthorization.mockImplementation(async (d: any) => ({ id: 51, ...d, token: AUTHORIZATION_TOKEN }));
    mockStorage.createAuditLogEntry.mockResolvedValue(undefined);
    mockStorage.getInviteByEmail.mockResolvedValue(undefined);
    mockStorage.createInvite.mockImplementation(async (d: any) => ({ id: 61, ...d }));
    mockConsentById.mockImplementation(async (id: number) => consents[id]);
    mockEstimator.estimatePatientCost.mockImplementation(async (patientId: number) => ({ patientId, estimatedPatientCost: 10 }));
    mockSendEmail.mockResolvedValue(undefined);
    mockAuthEmail.sendAuthorizationRequestEmail.mockResolvedValue({ success: true });
    app = buildApp();
  });

  describe('POST /api/patient-consents', () => {
    it("another practice's patient is answered like a missing one, and nothing is recorded", async () => {
      for (const [sub, platform] of [['therapist-b', false], ['admin-b', false], ['platform', true]] as Array<[string, boolean]>) {
        as(sub, platform);
        const other = await request(app).post('/api/patient-consents').send({ ...CONSENT_BODY, patientId: PATIENT_A, practiceId: PRACTICE_B });
        const named = await request(app).post('/api/patient-consents').send({ ...CONSENT_BODY, patientId: PATIENT_A, practiceId: PRACTICE_A });
        const missing = await request(app).post('/api/patient-consents').send({ ...CONSENT_BODY, patientId: MISSING });
        expect([other.status, named.status, missing.status], sub).toEqual([404, 404, 404]);
        expect(other.body).toEqual(missing.body);
      }
      expect(mockStorage.createPatientConsent).not.toHaveBeenCalled();
    });

    it('a caller with no practice, a missing patient id and a malformed one record nothing', async () => {
      as('no-practice');
      expect((await request(app).post('/api/patient-consents').send({ ...CONSENT_BODY, patientId: PATIENT_A })).status).toBe(404);
      as('admin-a');
      for (const patientId of [undefined, null, 'abc', 0, -1, 1.5, '1001abc', [PATIENT_A]]) {
        expect((await request(app).post('/api/patient-consents').send({ ...CONSENT_BODY, patientId })).status, JSON.stringify(patientId)).toBe(404);
      }
      expect(mockStorage.createPatientConsent).not.toHaveBeenCalled();
    });

    it("is filed under the patient's own practice, with only the fields a client may supply", async () => {
      as('therapist-a');
      const res = await request(app).post('/api/patient-consents').send({
        ...CONSENT_BODY, patientId: String(PATIENT_A), practiceId: PRACTICE_B, id: 5, isRevoked: true,
        revokedBy: 'x', attestedByUserId: 'admin-b', signatureIpAddress: '203.0.113.9', createdAt: '2000-01-01',
      });
      expect(res.status).toBe(200);
      const [data] = mockStorage.createPatientConsent.mock.calls[0];
      expect(data).toMatchObject({ ...CONSENT_BODY, patientId: PATIENT_A, practiceId: PRACTICE_A });
      expect(data.signatureIpAddress).not.toBe('203.0.113.9');
      for (const field of ['id', 'isRevoked', 'revokedBy', 'attestedByUserId', 'createdAt']) expect(data, field).not.toHaveProperty(field);
    });
  });

  describe('POST /api/patient-consents/:id/revoke', () => {
    it("another practice's consent is answered like a missing one, and nothing is revoked", async () => {
      for (const [sub, platform] of [['therapist-b', false], ['admin-b', false], ['platform', true], ['no-practice', false]] as Array<[string, boolean]>) {
        as(sub, platform);
        const other = await request(app).post(`/api/patient-consents/${CONSENT_A}/revoke`).send({ reason: 'synthetic' });
        const missing = await request(app).post(`/api/patient-consents/${MISSING}/revoke`).send({ reason: 'synthetic' });
        expect([other.status, missing.status], sub).toEqual([404, 404]);
        expect(other.body).toEqual(missing.body);
      }
      as('admin-a');
      expect((await request(app).post(`/api/patient-consents/${CONSENT_B}/revoke`).send({})).status).toBe(404);
      for (const id of ['abc', '0', '-1', '1.5', '301abc']) {
        expect((await request(app).post(`/api/patient-consents/${id}/revoke`).send({})).status, id).toBe(404);
      }
      expect(mockStorage.revokeConsent).not.toHaveBeenCalled();
    });

    it("the practice's own consent is revoked by the caller", async () => {
      as('therapist-a');
      const res = await request(app).post(`/api/patient-consents/${CONSENT_A}/revoke`).send({ reason: 'synthetic reason' });
      expect(res.status).toBe(200);
      expect(mockStorage.revokeConsent.mock.calls).toEqual([[CONSENT_A, 'therapist-a', 'synthetic reason']]);
    });
  });

  describe('POST /api/cost-estimate', () => {
    const CODES = [{ code: '97530', units: 2 }];
    it("another practice's patient is answered like a missing one, and no estimate is built", async () => {
      for (const [sub, platform] of [['therapist-b', false], ['platform', true], ['no-practice', false]] as Array<[string, boolean]>) {
        as(sub, platform);
        const other = await request(app).post('/api/cost-estimate').send({ patientId: PATIENT_A, cptCodes: CODES });
        const missing = await request(app).post('/api/cost-estimate').send({ patientId: MISSING, cptCodes: CODES });
        expect([other.status, missing.status], sub).toEqual([404, 404]);
        expect(other.body).toEqual(missing.body);
      }
      expect(mockEstimator.estimatePatientCost).not.toHaveBeenCalled();
    });

    it("is built for the practice's own patient", async () => {
      as('therapist-a');
      const res = await request(app).post('/api/cost-estimate').send({ patientId: PATIENT_A, cptCodes: CODES, sessionRate: 250 });
      expect(res.status).toBe(200);
      expect(mockEstimator.estimatePatientCost.mock.calls).toEqual([[PATIENT_A, CODES, 250]]);
    });
  });

  describe('the five patient-facing request routes', () => {
    it('answer every caller the same way, before anything is looked up', async () => {
      const answers: any[] = [];
      for (const [sub, platform] of [['admin-a', false], ['therapist-a', false], ['admin-b', false], ['platform', true], ['no-practice', false]] as Array<[string, boolean]>) {
        as(sub, platform);
        for (const [name, send] of RIGHTS_ROUTES) {
          for (const id of [PATIENT_A, PATIENT_B, MISSING, 'abc']) {
            const res = await send(app, id);
            expect(res.status, `${sub} ${name} ${id}`).toBe(403);
            answers.push(res.body);
          }
        }
      }
      expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
      expect(answers[0]).toMatchObject({ code: 'PATIENT_RIGHTS_NOT_AVAILABLE' });
      for (const name of ['getPatient', 'softDeletePatient', 'createAmendmentRequest', 'getAmendmentRequestsByPatient', 'getEligibilityHistory', 'getCachedInsuranceData', 'getUser']) {
        expect(mockStorage[name], name).not.toHaveBeenCalled();
      }
    });

    it('the reviewer route in the same file is not covered by that answer', async () => {
      mockStorage.getAmendmentRequest.mockResolvedValue({ id: 5, practiceId: PRACTICE_A, patientId: PATIENT_A, responseDeadline: new Date() });
      mockStorage.updateAmendmentRequest.mockImplementation(async (id: number, d: any) => ({ id, ...d }));
      as('admin-a');
      expect((await request(app).patch('/api/amendment-requests/5').send({ status: 'approved' })).status).toBe(200);
    });
  });

  describe('links that belong to the patient', () => {
    it('POST /api/patients/:id/portal-access returns the access record without its tokens', async () => {
      as('therapist-a');
      const res = await request(app).post(`/api/patients/${PATIENT_A}/portal-access`).send({});
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: 41, patientId: PATIENT_A, practiceId: PRACTICE_A, isActive: true });
      expect(res.text).not.toContain(PORTAL_TOKEN);
      expect(res.text).not.toContain(MAGIC_TOKEN);
      expect(res.body).not.toHaveProperty('portalToken');
      expect(res.body).not.toHaveProperty('magicLinkToken');
    });

    it('POST /api/patients/:id/send-portal-link emails the link and does not return it', async () => {
      as('therapist-a');
      const res = await request(app).post(`/api/patients/${PATIENT_A}/send-portal-link`).send({});
      expect(res.status).toBe(200);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      expect(res.text).not.toContain(MAGIC_TOKEN);
      expect(res.text).not.toContain(PORTAL_TOKEN);
      expect(res.body).not.toHaveProperty('token');
      expect(res.body).not.toHaveProperty('portalUrl');
    });

    it('without an email address on file it asks for one and creates no link', async () => {
      as('therapist-a');
      const res = await request(app).post(`/api/patients/${PATIENT_A_NO_EMAIL}/send-portal-link`).send({});
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/email address/i);
      expect(res.body).not.toHaveProperty('token');
      expect(res.body).not.toHaveProperty('portalUrl');
      expect(mockStorage.createMagicLink).not.toHaveBeenCalled();
      expect(mockStorage.createPatientPortalAccess).not.toHaveBeenCalled();
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('when the email cannot be sent it says so and still does not return the link', async () => {
      mockSendEmail.mockRejectedValue(new Error('synthetic mail failure'));
      as('therapist-a');
      const res = await request(app).post(`/api/patients/${PATIENT_A}/send-portal-link`).send({});
      expect(res.status).toBe(502);
      expect(res.text).not.toContain(MAGIC_TOKEN);
      expect(res.body).not.toHaveProperty('token');
      expect(res.body).not.toHaveProperty('portalUrl');
    });

    it('POST /api/insurance-authorizations sends the request to the patient and does not return its link', async () => {
      as('therapist-a');
      const res = await request(app).post('/api/insurance-authorizations').send({ patientId: PATIENT_A, deliveryMethod: 'email' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ id: 51, deliveryMethod: 'email', notificationSent: true });
      expect(res.body).not.toHaveProperty('token');
      expect(res.text).not.toContain(AUTHORIZATION_TOKEN);
      const [, , url] = mockAuthEmail.sendAuthorizationRequestEmail.mock.calls[0];
      expect(res.text).not.toContain(String(url).split('/').pop());
    });
  });

  describe('what is written to the application log', () => {
    it('creating an invite does not log the invite link', async () => {
      as('admin-a');
      const res = await request(app).post('/api/invites').send({ email: 'new-person@synthetic.test', role: 'therapist' });
      expect(res.status).toBe(200);
      const token = res.body.invite.token as string;
      expect(token.length).toBeGreaterThan(20);
      expect(everythingLogged()).not.toContain(token);
    });

    it('the request and authorization route files log through the structured logger', () => {
      for (const file of ['patientRightsRoutes.ts', 'insuranceAuthorizationRoutes.ts']) {
        const source = readFileSync(path.resolve(__dirname, '..', 'routes', file), 'utf8');
        expect(source, file).not.toMatch(/console\.(log|error|warn|info)\(/);
      }
    });

    it('a failure in those files is logged as a message, not as the error object', async () => {
      mockStorage.createInsuranceAuthorization.mockRejectedValue(Object.assign(new Error('synthetic failure'), { detail: 'Key (email)=(patient-a@synthetic.test)' }));
      as('therapist-a');
      const res = await request(app).post('/api/insurance-authorizations').send({ patientId: PATIENT_A, deliveryMethod: 'email' });
      expect(res.status).toBe(500);
      expect(mockLogger.error).toHaveBeenCalledWith('Error creating authorization', { error: 'synthetic failure' });
      expect(everythingLogged()).not.toContain('patient-a@synthetic.test');
    });
  });
});
