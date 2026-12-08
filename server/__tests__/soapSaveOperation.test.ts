/**
 * The SOAP save operation, without a database:
 *
 *   POST /api/soap-notes/save                  (routes/soap-notes.ts)
 *   POST /api/soap-notes/:id/goal-progress     (routes/treatment-plans.ts)
 *
 * Covered here:
 *  - request validation, and that nothing is asked of the save service for a
 *    request that is refused;
 *  - what the route hands the save service: the caller's own practice and
 *    user, the allow-listed session and note fields only, and a draft claim
 *    priced from the practice's charges;
 *  - the response for every outcome the service can report, each with its
 *    machine-readable code, and which of them carry a saved id;
 *  - the goal-link route's mapping of the same kind;
 *  - the fingerprints: stable, independent of member order, different for
 *    different content, key or practice, and not computed with the PHI
 *    encryption key itself.
 *
 * MOCKED so this runs under plain `npm test`: storage, the database, the
 * logger, the billing accuracy review, isAuthenticated (the stand-in leaves
 * the request shape the real one does) and the three service functions that
 * touch the database (findSoapSaveOperation, resolveSoapSaveReplay,
 * saveSoapOperation, plus the two goal-link writers) and the code-row lookup
 * (findMissingSessionCodes). The fingerprint and
 * key-format functions are the real ones. Because the service's writes are
 * mocked, this file says nothing about what ends up stored, about locking or
 * about transactions -- that is soapSaveOperation.integration.test.ts (real
 * PostgreSQL, real password login, real isAuthenticated). The global /api
 * middleware (audit, MFA, rate limiting) is not mounted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const SYNTHETIC_PHI_KEY = 'ab'.repeat(32);
process.env.PHI_ENCRYPTION_KEY = SYNTHETIC_PHI_KEY;

const { mockStorage, service, review } = vi.hoisted(() => {
  const names = [
    'getPatient', 'hasRequiredTreatmentConsents', 'getCptCodes', 'getIcd10Codes', 'resolvePracticeCptRate',
    'getSoapNote', 'getTreatmentSession', 'getTreatmentGoal', 'createSoapNoteGoalProgress', 'getSoapNoteOwnership',
    'createSoapNote', 'createSession', 'createClaim', 'createClaimLineItem',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return {
    mockStorage,
    service: {
      findMissingSessionCodes: vi.fn(),
      findSoapSaveOperation: vi.fn(),
      resolveSoapSaveReplay: vi.fn(),
      saveSoapOperation: vi.fn(),
      writeGoalLinks: vi.fn(),
      writeGoalLinksForOperation: vi.fn(),
    },
    review: { getInsuranceBillingRules: vi.fn(), reviewBillingCodeAccuracy: vi.fn() },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: () => ({}) }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../services/aiBillingAccuracyReview', () => review);
vi.mock('../services/soapSaveService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/soapSaveService')>()),
  ...service,
}));

let caller: { sub?: string; practiceId?: number; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
}));

import soapNotesRouter from '../routes/soap-notes';
import treatmentPlansRouter from '../routes/treatment-plans';
import { fingerprintGoalSelection, fingerprintSoapSave, isOperationKey } from '../services/soapSaveService';

const SERVER_DIR = path.resolve(__dirname, '..');
const MINE = 1;
const THEIRS = 2;
const ME = 'therapist-1';
const KEY = '3f2b8c1e-5d4a-4b6f-9a7c-0e1d2c3b4a59';
const OTHER_KEY = '9d8c7b6a-1f2e-4d3c-8b5a-6e7f8a9b0c1d';

const patients: Record<number, any> = {
  20: { id: 20, practiceId: MINE, insuranceProvider: 'Synthetic Payer' },
  21: { id: 21, practiceId: THEIRS },
};
const CPT = [{ id: 5, code: '97530-SYN', description: 'synthetic', category: 'x', baseRate: '1.00' }, { id: 6, code: '97112-SYN', description: 'synthetic', category: 'x', baseRate: '1.00' }];
const ICD = [{ id: 9, code: 'Z00-SYN', description: 'synthetic' }];

const validBody = (over: Record<string, any> = {}) => ({
  operationKey: KEY,
  patientId: 20,
  session: { sessionDate: '2026-01-15', duration: 45, cptCodeId: 5, icd10CodeId: 9, units: 2, notes: 'synthetic', status: 'completed', dataSource: 'ai_generated' },
  note: { subjective: 'S', objective: 'O', assessment: 'A', plan: 'P', location: 'Gym', sessionType: 'individual', dataSource: 'ai_generated', aiSuggestedCptCodes: [], interventions: ['swing'] },
  ...over,
});
const SAVED = { outcome: 'saved', replayed: false, sessionId: 500, soapNoteId: 600, claim: { id: 700, claimNumber: 'SB-SYN', totalAmount: '240.00' }, claimRemoved: false, goalLinkState: 'none' };

let app: Express;
beforeEach(() => {
  vi.clearAllMocks();
  caller = { sub: ME, practiceId: MINE, role: 'therapist', isPlatformAdmin: false };
  mockStorage.getPatient.mockImplementation(async (id: number) => patients[id]);
  mockStorage.hasRequiredTreatmentConsents.mockResolvedValue({ hasConsent: true, missingConsents: [] });
  mockStorage.getCptCodes.mockResolvedValue(CPT);
  mockStorage.getIcd10Codes.mockResolvedValue(ICD);
  mockStorage.resolvePracticeCptRate.mockImplementation(async (_practiceId: number, cptCodeId: number) => (cptCodeId === 5 ? '120.00' : null));
  review.getInsuranceBillingRules.mockResolvedValue({ rules: [], preferences: null });
  review.reviewBillingCodeAccuracy.mockResolvedValue({
    lineItems: [
      { cptCodeId: 5, cptCode: '97530-SYN', description: 'synthetic', units: 2, modifier: null, reasoning: 'synthetic reason' },
      { cptCodeId: 6, cptCode: '97112-SYN', description: 'synthetic', units: 1, modifier: null, reasoning: 'no charge set' },
    ],
    totalUnits: 3, estimatedAmount: 0, complianceScore: 95, accuracyNotes: 'synthetic notes', suppressedCodes: [],
  });
  service.findSoapSaveOperation.mockResolvedValue(undefined);
  service.findMissingSessionCodes.mockResolvedValue({ cptCode: false, icd10Code: false });
  service.saveSoapOperation.mockResolvedValue(SAVED);

  app = express();
  app.use(express.json());
  app.use('/api/soap-notes', soapNotesRouter);
  app.use('/api', treatmentPlansRouter);
});

const save = (payload: unknown) => request(app).post('/api/soap-notes/save').send(payload as object);
const noServiceCalls = () => {
  expect(service.findSoapSaveOperation).not.toHaveBeenCalled();
  expect(service.resolveSoapSaveReplay).not.toHaveBeenCalled();
  expect(service.saveSoapOperation).not.toHaveBeenCalled();
};

describe('POST /api/soap-notes/save -- what is refused before the save service is asked', () => {
  it('no signed-in user: 401', async () => {
    caller.sub = undefined;
    expect((await save(validBody())).status).toBe(401);
    noServiceCalls();
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });

  it('a caller with no practice: 400, and nothing is read (no default practice)', async () => {
    caller.practiceId = undefined;
    const res = await save(validBody());
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'User has no practice context' });
    noServiceCalls();
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing key', { operationKey: undefined }],
    ['a key that is not a UUID', { operationKey: 'abc' }],
    ['a numeric key', { operationKey: 12345 }],
    ['a UUID with trailing text', { operationKey: `${KEY}x` }],
  ])('%s: 400 INVALID_OPERATION_KEY', async (_label, over) => {
    const res = await save(validBody(over));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_OPERATION_KEY');
    noServiceCalls();
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });

  it.each([
    ['patientId not a positive whole number', { patientId: '20abc' }],
    ['patientId zero', { patientId: 0 }],
    ['session missing', { session: undefined }],
    ['session an array', { session: [] }],
    ['note missing', { note: undefined }],
    ['sessionDate not YYYY-MM-DD', { session: { ...validBody().session, sessionDate: 'yesterday' } }],
    ['sessionDate missing', { session: { ...validBody().session, sessionDate: undefined } }],
    ['cptCodeId missing', { session: { ...validBody().session, cptCodeId: undefined } }],
    ['cptCodeId a string', { session: { ...validBody().session, cptCodeId: '5' } }],
    ['duration zero', { session: { ...validBody().session, duration: 0 } }],
    ['units fractional', { session: { ...validBody().session, units: 1.5 } }],
    ['session notes not text', { session: { ...validBody().session, notes: { a: 1 } } }],
    ['subjective missing', { note: { ...validBody().note, subjective: undefined } }],
    ['plan not text', { note: { ...validBody().note, plan: 7 } }],
    ['subjective empty', { note: { ...validBody().note, subjective: '' } }],
    ['objective empty', { note: { ...validBody().note, objective: '' } }],
    ['assessment empty', { note: { ...validBody().note, assessment: '' } }],
    ['plan empty', { note: { ...validBody().note, plan: '' } }],
  ])('%s: 400', async (_label, over) => {
    const res = await save(validBody(over));
    expect(res.status).toBe(400);
    noServiceCalls();
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });

  it("a patient of another practice or a missing patient: the one 'Patient not found' answer", async () => {
    const bodies = [];
    for (const patientId of [21, 999]) {
      const res = await save(validBody({ patientId }));
      expect(res.status).toBe(404);
      bodies.push(res.body);
    }
    expect(bodies[0]).toEqual({ message: 'Patient not found' });
    expect(bodies[1]).toEqual(bodies[0]);
    noServiceCalls();
    expect(mockStorage.hasRequiredTreatmentConsents).not.toHaveBeenCalled();
  });

  it('a platform admin gets no cross-practice exemption: the patient must be in their own practice', async () => {
    caller.isPlatformAdmin = true;
    expect((await save(validBody({ patientId: 21 }))).status).toBe(404);
    noServiceCalls();
  });

  it('a consent check that cannot be completed: 503, checked for the request patient', async () => {
    mockStorage.hasRequiredTreatmentConsents.mockRejectedValue(new Error('synthetic'));
    const res = await save(validBody());
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('CONSENT_VERIFICATION_FAILED');
    expect(mockStorage.hasRequiredTreatmentConsents).toHaveBeenCalledWith(20);
    noServiceCalls();
  });

  it('an empty required section is named in the 400, and one that is only spaces is still accepted as before', async () => {
    const empty = await save(validBody({ note: { ...validBody().note, assessment: '' } }));
    expect(empty.status).toBe(400);
    expect(empty.body).toEqual({ message: 'note.assessment must not be empty' });
    noServiceCalls();

    const spaces = await save(validBody({ note: { ...validBody().note, assessment: ' ' } }));
    expect(spaces.status).toBe(200);
    expect(service.saveSoapOperation).toHaveBeenCalledTimes(1);
  });

  it('a code id with no row at all: 400, and the save itself is not attempted', async () => {
    service.findMissingSessionCodes.mockResolvedValueOnce({ cptCode: true, icd10Code: false });
    const cpt = await save(validBody());
    expect(cpt.status).toBe(400);
    expect(cpt.body).toEqual({ message: 'session.cptCodeId is not a known code' });
    service.findMissingSessionCodes.mockResolvedValueOnce({ cptCode: false, icd10Code: true });
    const icd = await save(validBody());
    expect(icd.status).toBe(400);
    expect(icd.body).toEqual({ message: 'session.icd10CodeId is not a known code' });
    expect(service.findMissingSessionCodes).toHaveBeenCalledWith({ cptCodeId: 5, icd10CodeId: 9 });
    expect(service.saveSoapOperation).not.toHaveBeenCalled();
    expect(review.reviewBillingCodeAccuracy).not.toHaveBeenCalled();
  });

  it('a code whose row exists but is not in the active catalog (inactive, or no active flag) is accepted', async () => {
    // 77 and 88 are not in the active lists the storage mock returns; their rows exist.
    const session = { ...validBody().session, cptCodeId: 77, icd10CodeId: 88 };
    const res = await save(validBody({ session }));
    expect(res.status).toBe(200);
    expect(service.findMissingSessionCodes).toHaveBeenCalledWith({ cptCodeId: 77, icd10CodeId: 88 });
    const given = service.saveSoapOperation.mock.calls[0][0];
    expect(given.session).toMatchObject({ cptCodeId: 77, icd10CodeId: 88 });
    // The accuracy review still works from the active catalog only.
    expect(review.reviewBillingCodeAccuracy.mock.calls[0][1].map((c: any) => c.id)).toEqual([5, 6]);
    // No active diagnosis row to describe: the review is given none, as on the direct note route.
    expect(review.reviewBillingCodeAccuracy.mock.calls[0][5]).toBeUndefined();
  });

  it('a session without a diagnosis code asks only about the procedure code', async () => {
    const session: Record<string, unknown> = { ...validBody().session };
    delete session.icd10CodeId;
    expect((await save(validBody({ session }))).status).toBe(200);
    expect(service.findMissingSessionCodes).toHaveBeenCalledWith({ cptCodeId: 5, icd10CodeId: undefined });
  });
});

describe('POST /api/soap-notes/save -- what the save service is given', () => {
  it("the caller's own practice and user, the request patient, and only allow-listed fields", async () => {
    const res = await save(validBody({
      practiceId: THEIRS,
      therapistId: 'someone-else',
      session: { ...validBody().session, practiceId: THEIRS, patientId: 21, therapistId: 'someone-else', id: 1, aiExtractedData: { x: 1 } },
      note: {
        ...validBody().note, therapistId: 'someone-else', therapistSignature: 'forged', therapistSignedAt: '2026-01-01',
        cosignStatus: 'approved', cosignedBy: 'someone-else', sessionId: 1, id: 1, activityAssists: [{ name: 'x' }],
      },
    }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual(SAVED);
    expect(service.saveSoapOperation).toHaveBeenCalledTimes(1);
    const given = service.saveSoapOperation.mock.calls[0][0];
    expect(given).toMatchObject({ practiceId: MINE, userId: ME, patientId: 20, operationKey: KEY });
    expect(given.session).toEqual(validBody().session);
    expect(given.note).toEqual(validBody().note);
    expect(given.fingerprint).toBe(fingerprintSoapSave({ practiceId: MINE, operationKey: KEY }, { patientId: 20, session: validBody().session, note: validBody().note }));
  });

  it('the key is lower-cased before it is used', async () => {
    await save(validBody({ operationKey: KEY.toUpperCase() }));
    expect(service.findSoapSaveOperation).toHaveBeenCalledWith(MINE, KEY);
    expect(service.saveSoapOperation.mock.calls[0][0].operationKey).toBe(KEY);
  });

  it('a draft claim priced from the practice charges; a code with no charge set is left off', async () => {
    await save(validBody());
    const draft = service.saveSoapOperation.mock.calls[0][0].claimDraft;
    expect(draft.claimNumber).toMatch(/^SB-\d{8}-[0-9A-F]{8}$/);
    expect(draft).toMatchObject({ icd10CodeId: 9, dateOfService: '2026-01-15' });
    expect(draft.aiReviewNotes).toBe('AI Billing Accuracy Review (95% compliance): synthetic notes');
    expect(draft.lines).toEqual([{ cptCodeId: 5, units: 2, rate: '120.00', amount: '240.00', modifier: null, notes: 'synthetic reason' }]);
    expect(mockStorage.resolvePracticeCptRate).toHaveBeenCalledWith(MINE, 5);
    // The review is given the request's own note content.
    expect(review.reviewBillingCodeAccuracy.mock.calls[0][0]).toMatchObject({ duration: 45, subjective: 'S', objective: 'O', assessment: 'A', plan: 'P' });
    // And the caller's practice, which is the practice its payer rates are read for.
    expect(review.reviewBillingCodeAccuracy.mock.calls[0][6]).toBe(MINE);
  });

  it('the review failing does not stop the save: it is attempted with no draft claim', async () => {
    review.reviewBillingCodeAccuracy.mockRejectedValue(new Error('synthetic review failure'));
    const res = await save(validBody());
    expect(res.status).toBe(200);
    expect(service.saveSoapOperation.mock.calls[0][0].claimDraft).toBeNull();
  });

  it('a key that already has a stored operation is answered from it; no review, no second save', async () => {
    const stored = { id: 1, practiceId: MINE, operationKey: KEY };
    service.findSoapSaveOperation.mockResolvedValue(stored);
    service.resolveSoapSaveReplay.mockResolvedValue({ ...SAVED, replayed: true });
    const res = await save(validBody());
    expect(res.status).toBe(200);
    expect(res.body.replayed).toBe(true);
    expect(service.resolveSoapSaveReplay).toHaveBeenCalledWith(stored, expect.objectContaining({ practiceId: MINE, userId: ME, patientId: 20 }));
    expect(service.saveSoapOperation).not.toHaveBeenCalled();
    expect(review.reviewBillingCodeAccuracy).not.toHaveBeenCalled();
  });

  it('the authorization checks run before the stored operation is looked at', async () => {
    service.findSoapSaveOperation.mockResolvedValue({ id: 1 });
    expect((await save(validBody({ patientId: 21 }))).status).toBe(404);
    expect(service.findSoapSaveOperation).not.toHaveBeenCalled();
    expect(service.resolveSoapSaveReplay).not.toHaveBeenCalled();
  });
});

describe('POST /api/soap-notes/save -- one response per outcome', () => {
  it.each([
    ['in_progress', { outcome: 'in_progress' }, 409, 'SAVE_IN_PROGRESS'],
    ['content_changed', { outcome: 'content_changed', soapNoteId: 600 }, 409, 'SAVE_CONTENT_CHANGED'],
    ['original_removed', { outcome: 'original_removed' }, 409, 'ORIGINAL_REMOVED'],
    ['key_unavailable', { outcome: 'key_unavailable' }, 409, 'OPERATION_KEY_UNAVAILABLE'],
  ])('%s -> %i %s, from a first save and from a repeat alike', async (_label, result, status, code) => {
    service.saveSoapOperation.mockResolvedValue(result);
    const first = await save(validBody());
    service.findSoapSaveOperation.mockResolvedValue({ id: 1 });
    service.resolveSoapSaveReplay.mockResolvedValue(result);
    const repeat = await save(validBody());
    for (const res of [first, repeat]) {
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
      expect(typeof res.body.message).toBe('string');
      // Only the changed-content answer names the saved note; none names a session or claim.
      expect(res.body.soapNoteId).toBe(code === 'SAVE_CONTENT_CHANGED' ? 600 : undefined);
      expect(res.body.sessionId).toBeUndefined();
      expect(res.body.claim).toBeUndefined();
    }
  });

  it('patient_not_found (the patient went away while saving) -> 404', async () => {
    service.saveSoapOperation.mockResolvedValue({ outcome: 'patient_not_found' });
    const res = await save(validBody());
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Patient not found' });
  });

  it('an unexpected failure -> 500 with a fixed message and no detail', async () => {
    service.saveSoapOperation.mockRejectedValue(new Error('synthetic database detail'));
    const res = await save(validBody());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to save SOAP note' });
  });

  it('the router is mounted twice, so the same handler also answers /api/save', async () => {
    const twice = express();
    twice.use(express.json());
    twice.use('/api/soap-notes', soapNotesRouter);
    twice.use('/api', soapNotesRouter);
    const res = await request(twice).post('/api/save').send(validBody());
    expect(res.status).toBe(200);
    expect(service.saveSoapOperation).toHaveBeenCalledTimes(1);
    expect(service.saveSoapOperation.mock.calls[0][0]).toMatchObject({ practiceId: MINE, userId: ME });
  });
});

describe('POST /api/soap-notes/:id/goal-progress -- with and without an operation key', () => {
  const NOTE = 60;
  const goals: Record<number, any> = {
    30: { id: 30, practiceId: MINE, patientId: 20 },
    31: { id: 31, practiceId: MINE, patientId: 22 },   // mine, another patient
    32: { id: 32, practiceId: THEIRS, patientId: 21 }, // another practice
  };
  const entries = [{ goalId: 30, progressNote: 'synthetic', progressPercentage: 40 }];
  const link = (payload: unknown, noteId: number | string = NOTE) =>
    request(app).post(`/api/soap-notes/${noteId}/goal-progress`).send(payload as object);

  beforeEach(() => {
    mockStorage.getSoapNote.mockImplementation(async (id: number) => (id === NOTE ? { id: NOTE, sessionId: 50 } : id === 61 ? { id: 61, sessionId: 51 } : undefined));
    mockStorage.getTreatmentSession.mockImplementation(async (id: number) =>
      id === 50 ? { id: 50, practiceId: MINE, patientId: 20 } : id === 51 ? { id: 51, practiceId: THEIRS, patientId: 21 } : undefined);
    mockStorage.getTreatmentGoal.mockImplementation(async (id: number) => goals[id]);
    service.writeGoalLinks.mockResolvedValue([{ id: 1, soapNoteId: NOTE, goalId: 30 }]);
  });

  it('without a key: validated goals are written as one group through writeGoalLinks', async () => {
    const res = await link({ goalProgressEntries: entries });
    expect(res.status).toBe(201);
    expect(service.writeGoalLinks).toHaveBeenCalledWith(NOTE, [{ goalId: 30, progressNote: 'synthetic', progressPercentage: 40 }]);
    expect(service.writeGoalLinksForOperation).not.toHaveBeenCalled();
    expect(mockStorage.createSoapNoteGoalProgress).not.toHaveBeenCalled();
  });

  it('without a key: one refused goal refuses the whole request and nothing is written', async () => {
    for (const bad of [31, 32, 999]) {
      const res = await link({ goalProgressEntries: [...entries, { goalId: bad }] });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Goal not found' });
    }
    expect(service.writeGoalLinks).not.toHaveBeenCalled();
  });

  it('a key that is not a UUID: 400, nothing looked up or written', async () => {
    const res = await link({ goalProgressEntries: entries, operationKey: 'abc' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_OPERATION_KEY');
    expect(mockStorage.getSoapNote).not.toHaveBeenCalled();
    expect(service.writeGoalLinksForOperation).not.toHaveBeenCalled();
  });

  it("another practice's note with a key: the answer a missing note gets, before the operation is looked at", async () => {
    const foreign = await link({ goalProgressEntries: entries, operationKey: KEY }, 61);
    const missing = await link({ goalProgressEntries: entries, operationKey: KEY }, 999);
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(service.writeGoalLinksForOperation).not.toHaveBeenCalled();
  });

  it("a platform admin acting on another practice's note with a key is bound to their own practice's operations", async () => {
    caller.isPlatformAdmin = true;
    service.writeGoalLinksForOperation.mockResolvedValue({ outcome: 'operation_not_found' });
    const res = await link({ goalProgressEntries: entries, operationKey: KEY }, 61);
    expect(res.status).toBe(404);
    expect(service.writeGoalLinksForOperation.mock.calls[0][0]).toMatchObject({ practiceId: MINE, userId: ME, soapNoteId: 61 });
  });

  it('with a key: the operation is looked up for the caller, this note and the selection as sent', async () => {
    service.writeGoalLinksForOperation.mockResolvedValue({ outcome: 'written', links: [{ id: 1 }] });
    const res = await link({ goalProgressEntries: entries, operationKey: KEY.toUpperCase() });
    expect(res.status).toBe(201);
    const given = service.writeGoalLinksForOperation.mock.calls[0][0];
    expect(given).toMatchObject({ practiceId: MINE, userId: ME, operationKey: KEY, soapNoteId: NOTE });
    expect(given.selectionFingerprint).toBe(fingerprintGoalSelection({ practiceId: MINE, operationKey: KEY }, entries));
    // validate() is the same goal check: entries to write, or null when a goal is refused.
    expect(await given.validate()).toEqual([{ goalId: 30, progressNote: 'synthetic', progressPercentage: 40 }]);
    expect(service.writeGoalLinks).not.toHaveBeenCalled();
  });

  it('with a key: validate() refuses a selection containing a goal of another patient or practice', async () => {
    service.writeGoalLinksForOperation.mockResolvedValue({ outcome: 'goal_not_found' });
    for (const bad of [31, 32, 999]) {
      const res = await link({ goalProgressEntries: [...entries, { goalId: bad }], operationKey: KEY });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Goal not found' });
      const given = service.writeGoalLinksForOperation.mock.calls.at(-1)![0];
      expect(await given.validate()).toBeNull();
    }
  });

  it.each([
    ['written', { outcome: 'written', links: [{ id: 1 }] }, 201, undefined],
    ['replayed', { outcome: 'replayed', links: [{ id: 1 }] }, 200, undefined],
    ['goal_not_found', { outcome: 'goal_not_found' }, 404, undefined],
    ['operation_not_found', { outcome: 'operation_not_found' }, 404, undefined],
    ['changed', { outcome: 'changed' }, 409, 'GOAL_LINKS_CHANGED'],
    ['in_progress', { outcome: 'in_progress' }, 409, 'GOAL_LINKS_IN_PROGRESS'],
  ])('with a key: %s -> %i', async (_label, result, status, code) => {
    service.writeGoalLinksForOperation.mockResolvedValue(result);
    const res = await link({ goalProgressEntries: entries, operationKey: KEY });
    expect(res.status).toBe(status);
    expect(res.body.code).toBe(code);
    if (result.outcome === 'operation_not_found') expect(res.body).toEqual({ message: 'SOAP note not found' });
    if (result.outcome === 'goal_not_found') expect(res.body).toEqual({ message: 'Goal not found' });
  });
});

describe('fingerprints', () => {
  const scope = { practiceId: MINE, operationKey: KEY };
  const content = () => ({ patientId: 20, session: { ...validBody().session }, note: { ...validBody().note } });

  it('64 hex characters, the same every time, whatever order the members arrive in', () => {
    const a = fingerprintSoapSave(scope, content());
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintSoapSave(scope, content())).toBe(a);
    const c = content();
    const reordered = {
      note: Object.fromEntries(Object.entries(c.note).reverse()),
      session: Object.fromEntries(Object.entries(c.session).reverse()),
      patientId: c.patientId,
    };
    expect(fingerprintSoapSave(scope, reordered as any)).toBe(a);
    expect(fingerprintSoapSave({ practiceId: MINE, operationKey: KEY.toUpperCase() }, content())).toBe(a);
  });

  it('changes with any stored field, the patient, the key and the practice', () => {
    const a = fingerprintSoapSave(scope, content());
    const variants = [
      fingerprintSoapSave(scope, { ...content(), patientId: 22 }),
      fingerprintSoapSave(scope, { ...content(), note: { ...content().note, plan: 'P.' } }),
      fingerprintSoapSave(scope, { ...content(), note: { ...content().note, interventions: ['swing', 'bridge'] } }),
      fingerprintSoapSave(scope, { ...content(), session: { ...content().session, duration: 46 } }),
      fingerprintSoapSave(scope, { ...content(), session: { ...content().session, sessionDate: '2026-01-16' } }),
      fingerprintSoapSave({ practiceId: MINE, operationKey: OTHER_KEY }, content()),
      fingerprintSoapSave({ practiceId: THEIRS, operationKey: KEY }, content()),
    ];
    expect(new Set([a, ...variants]).size).toBe(variants.length + 1);
  });

  it('goal selections: order does not matter; goal, note and percentage do', () => {
    const one = { goalId: 30, progressNote: 'n1', progressPercentage: 40 };
    const two = { goalId: 33, progressNote: 'n2', progressPercentage: 70 };
    const a = fingerprintGoalSelection(scope, [one, two]);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintGoalSelection(scope, [two, one])).toBe(a);
    const variants = [
      fingerprintGoalSelection(scope, [one]),
      fingerprintGoalSelection(scope, [one, { ...two, progressPercentage: 71 }]),
      fingerprintGoalSelection(scope, [one, { ...two, progressNote: 'n2.' }]),
      fingerprintGoalSelection(scope, [one, { ...two, goalId: 34 }]),
      fingerprintGoalSelection({ practiceId: MINE, operationKey: OTHER_KEY }, [one, two]),
    ];
    expect(new Set([a, ...variants]).size).toBe(variants.length + 1);
    // A note fingerprint and a goal fingerprint never coincide for the same input.
    expect(fingerprintGoalSelection(scope, [])).not.toBe(fingerprintSoapSave(scope, [] as any));
  });

  it('depends on the configured key, but is not an HMAC under that key itself', () => {
    const a = fingerprintSoapSave(scope, content());
    const service_ = fs.readFileSync(path.join(SERVER_DIR, 'services', 'soapSaveService.ts'), 'utf8');
    // The derivation step exists and carries its own fixed label.
    expect(service_).toMatch(/hkdfSync\('sha256'/);
    expect(service_).toMatch(/FINGERPRINT_KEY_LABEL = 'therapybill\/soap-save-operation\/fingerprint-key\/v1'/);
    // Recompute with the configured key used directly: it must NOT match.
    const canonical = (v: any): string =>
      v === null || v === undefined ? 'null'
      : Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
      : typeof v === 'object' ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
      : JSON.stringify(v);
    const message = `soap-save/note/v1\n${MINE}\n${KEY}\n${canonical(content())}`;
    const direct = crypto.createHmac('sha256', Buffer.from(SYNTHETIC_PHI_KEY, 'hex')).update(message).digest('hex');
    expect(a).not.toBe(direct);
    // ...and DOES match the same message under the derived key, so the only difference is the derivation.
    const derived = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(SYNTHETIC_PHI_KEY, 'hex'), Buffer.alloc(0), 'therapybill/soap-save-operation/fingerprint-key/v1', 32));
    expect(a).toBe(crypto.createHmac('sha256', derived).update(message).digest('hex'));

    process.env.PHI_ENCRYPTION_KEY = 'cd'.repeat(32);
    try {
      expect(fingerprintSoapSave(scope, content())).not.toBe(a);
    } finally {
      process.env.PHI_ENCRYPTION_KEY = SYNTHETIC_PHI_KEY;
    }
  });

  it('refuses to fingerprint without a usable key, without echoing whatever is configured', () => {
    for (const bad of [undefined, '', 'short', 'zz'.repeat(32)]) {
      if (bad === undefined) delete process.env.PHI_ENCRYPTION_KEY;
      else process.env.PHI_ENCRYPTION_KEY = bad;
      try {
        let message = '';
        try {
          fingerprintSoapSave(scope, content());
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toMatch(/PHI_ENCRYPTION_KEY is not configured/);
        if (bad) expect(message).not.toContain(bad);
      } finally {
        process.env.PHI_ENCRYPTION_KEY = SYNTHETIC_PHI_KEY;
      }
    }
  });

  it('the service never logs or returns the key or a fingerprint key', () => {
    const src = fs.readFileSync(path.join(SERVER_DIR, 'services', 'soapSaveService.ts'), 'utf8');
    // The only reads of the environment key and of the derived key are inside fingerprintKey / keyedFingerprint.
    expect(src.match(/process\.env\.PHI_ENCRYPTION_KEY/g)).toHaveLength(1);
    expect(src.match(/fingerprintKey\(\)/g)).toHaveLength(2); // its definition and its one use
    for (const line of src.split('\n').filter((l) => /logger\.(info|warn|error|debug)/.test(l))) {
      expect(line).not.toMatch(/fingerprint|PHI_ENCRYPTION_KEY|hex/i);
    }
  });

  it('isOperationKey accepts canonical UUID text only', () => {
    for (const ok of [KEY, KEY.toUpperCase(), '00000000-0000-0000-0000-000000000000']) expect(isOperationKey(ok)).toBe(true);
    for (const bad of [undefined, null, 1, '', 'abc', KEY.replace(/-/g, ''), `${KEY} `, `{${KEY}}`, [KEY], { key: KEY }]) {
      expect(isOperationKey(bad)).toBe(false);
    }
  });
});

describe('route registration', () => {
  /**
   * Source scan of every router server/routes.ts mounts by prefix: list every
   * registered POST / all / use route whose full path could match the request.
   * Regex-based: it sees routes declared with a literal path string, which is
   * how every route file here declares them.
   */
  it('only the save handler answers the save paths, and the goal-link path is still served by treatment-plans', () => {
    const index = fs.readFileSync(path.join(SERVER_DIR, 'routes', 'index.ts'), 'utf8');
    const fileOf: Record<string, string> = {};
    for (const m of index.matchAll(/export \{([^}]+)\} from '\.\/([^']+)'/g)) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name) fileOf[name] = `${m[2]}.ts`;
      }
    }
    const routesTs = fs.readFileSync(path.join(SERVER_DIR, 'routes.ts'), 'utf8');
    const used = [...routesTs.matchAll(/app\.use\(\s*'([^']+)'\s*,\s*(\w+)\s*\)/g)].map((m) => ({ prefix: m[1], name: m[2] }));
    const mounts = used.filter((u) => fileOf[u.name]);
    expect(mounts.length).toBeGreaterThan(80);
    expect([...new Set(used.filter((u) => !fileOf[u.name]).map((u) => u.name))].sort()).toEqual(
      ['auditMiddleware', 'conditionalMfaRequired', 'conditionalRequireMfaSetup', 'mfaSetupRequired', 'requireFinancialRole'],
    );
    for (const prefix of used.filter((u) => u.name === 'requireFinancialRole').map((u) => u.prefix)) {
      expect('/api/soap-notes/save'.startsWith(prefix), `${prefix} gates the save`).toBe(false);
      expect('/api/save'.startsWith(prefix), `${prefix} gates the save alias`).toBe(false);
    }

    const toRegex = (pattern: string, prefixOnly: boolean) => {
      const body = pattern
        .replace(/\/+$/, '')
        .split('/')
        .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg === '*' ? '.*' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('/');
      return new RegExp(`^${body}${prefixOnly ? '(/.*)?' : '/?'}$`);
    };
    const answers = (target: string) => {
      const hits: string[] = [];
      for (const mount of mounts) {
        const src = fs.readFileSync(path.join(SERVER_DIR, 'routes', fileOf[mount.name]), 'utf8');
        for (const m of src.matchAll(/router\.(post|all|use)\(\s*(['"`])([^'"`]*)\2/g)) {
          const full = `${mount.prefix}${m[3] === '/' ? '' : m[3]}`;
          if (toRegex(full, m[1] === 'use').test(target)) hits.push(`${fileOf[mount.name]} ${m[1]} ${m[3]} @ ${mount.prefix}`);
        }
        if (/router\.use\(\s*[A-Za-z_(]/.test(src) && toRegex(mount.prefix, true).test(target)) {
          hits.push(`${fileOf[mount.name]} use (router-wide) @ ${mount.prefix}`);
        }
      }
      return hits;
    };

    expect(answers('/api/soap-notes/save')).toEqual(['soap-notes.ts post /save @ /api/soap-notes']);
    // The second mount of the same router: the same handler, nothing else.
    expect(answers('/api/save')).toEqual(['soap-notes.ts post /save @ /api']);
    expect(answers('/api/soap-notes/7/goal-progress')).toEqual(['treatment-plans.ts post /soap-notes/:id/goal-progress @ /api']);
  });

  it('the existing note, signing and co-sign handlers are still registered as they were', () => {
    const src = fs.readFileSync(path.join(SERVER_DIR, 'routes', 'soap-notes.ts'), 'utf8');
    const routes = [...src.matchAll(/^router\.(get|post|put|patch|delete)\('([^']+)'/gm)].map((m) => `${m[1]} ${m[2]}`);
    expect(routes).toEqual([
      'get /', 'get /recent', 'post /', 'post /save', 'post /:id/sign', 'get /pending-cosign', 'post /:id/cosign',
      'get /therapy-bank', 'post /therapy-bank', 'delete /therapy-bank/:id',
    ]);
  });
});
