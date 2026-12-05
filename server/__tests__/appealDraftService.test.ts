/**
 * The one drafting path for appeal letters. Create Appeal and the automatic
 * denial pipeline both call prepareAppealDraft, so what is pinned here holds
 * for every letter: the codes are the codes as billed, a deadline has a
 * recorded basis, and "ready" is only ever the readiness check's answer.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { storageStub, generateAppeal } = vi.hoisted(() => ({
  storageStub: {
    getPatient: vi.fn(),
    getPractice: vi.fn(),
    getUser: vi.fn(),
    getClaimLineItems: vi.fn(),
    getCptCodes: vi.fn(),
    getIcd10Codes: vi.fn(),
    getRecentSoapNotesForPatient: vi.fn(),
    getPatientPlanBenefits: vi.fn(),
  },
  generateAppeal: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: storageStub }));
vi.mock('../aiAppealGenerator', () => ({ appealGenerator: { generateAppeal } }));
vi.mock('../services/authorizationService', () => ({ getAuthorizations: vi.fn().mockResolvedValue([]) }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

import { prepareAppealDraft } from '../services/appealDraftService';

const CLAIM = { id: 9, practiceId: 3, patientId: 5, claimNumber: 'CLM-9', status: 'denied', denialReason: 'Not medically necessary', totalAmount: '240.00' };
const LETTER = 'We ask that claim CLM-9 be reconsidered on the records enclosed.';

beforeEach(() => {
  vi.clearAllMocks();
  storageStub.getPatient.mockResolvedValue({ id: 5, firstName: 'Noa', lastName: 'Levi', dateOfBirth: '2016-04-02', insuranceProvider: 'Aetna', insuranceId: 'W123' });
  storageStub.getPractice.mockResolvedValue({ id: 3, name: 'Harbor OT', npi: '1234567893', address: '4 Dock Rd, Hoboken, NJ 07030', phone: '555-0101' });
  storageStub.getUser.mockResolvedValue({ firstName: 'Dana', lastName: 'Reyes' });
  storageStub.getClaimLineItems.mockResolvedValue([{ id: 1, cptCodeId: 40, icd10CodeId: 70, units: 4, amount: '240.00' }]);
  storageStub.getCptCodes.mockResolvedValue([{ id: 40, code: '97530', description: 'Therapeutic activities' }]);
  storageStub.getIcd10Codes.mockResolvedValue([{ id: 70, code: 'F82', description: 'Developmental coordination disorder' }]);
  storageStub.getRecentSoapNotesForPatient.mockResolvedValue([{ id: 1 }, { id: 2 }]);
  storageStub.getPatientPlanBenefits.mockResolvedValue(null);
  generateAppeal.mockResolvedValue({ appealLetter: LETTER, denialCategory: 'medical_necessity', keyArguments: ['Progress is documented'], successProbability: 55, suggestedActions: [] });
});

const draft = (over: Record<string, unknown> = {}) =>
  prepareAppealDraft({ practiceId: 3, claim: CLAIM, inputs: { denialDate: '2026-11-20' }, userId: 'user-1', ...over } as any);

describe('prepareAppealDraft', () => {
  it('hands the generator the codes as billed and the practice letterhead', async () => {
    await draft();

    const [claimArg, lines, patientArg, practiceArg, grounding] = generateAppeal.mock.calls[0];
    expect(claimArg).toMatchObject({ id: 9, denialReason: 'Not medically necessary' });
    expect(lines).toEqual([
      { cptCode: { code: '97530', description: 'Therapeutic activities' }, icd10Code: { code: 'F82', description: 'Developmental coordination disorder' }, units: 4, amount: '240.00' },
    ]);
    expect(patientArg).toMatchObject({ firstName: 'Noa', lastName: 'Levi', insuranceId: 'W123' });
    expect(practiceArg).toEqual({ name: 'Harbor OT', npi: '1234567893', address: '4 Dock Rd, Hoboken, NJ 07030', phone: '555-0101', providerName: 'Dana Reyes' });
    expect(grounding).toMatchObject({ hasSoapNotes: true, soapNoteCount: 2, hasClinicalDocumentation: true, inputs: { denialDate: '2026-11-20' } });
  });

  it('a row id never stands in for a code: an unresolved code is left out', async () => {
    storageStub.getClaimLineItems.mockResolvedValue([{ id: 1, cptCodeId: 4041, icd10CodeId: 7071, units: 1, amount: '60.00' }]);

    await draft();

    const lines = generateAppeal.mock.calls[0][1];
    expect(lines).toEqual([{ cptCode: undefined, icd10Code: undefined, units: 1, amount: '60.00' }]);
    expect(JSON.stringify(lines)).not.toMatch(/4041|7071/);
  });

  it('a code list that cannot be loaded leaves the codes out and the draft still comes back', async () => {
    storageStub.getCptCodes.mockRejectedValue(new Error('db down'));

    const d = await draft();

    expect(generateAppeal.mock.calls[0][1][0]).toMatchObject({ cptCode: undefined, icd10Code: { code: 'F82' } });
    expect(d.appealLetter).toBe(LETTER);
  });

  it('is ready only when the readiness check finds nothing', async () => {
    const d = await draft();
    expect(d.readiness).toEqual({ ready: true, issues: [] });
    expect(d.status).toBe('ready');
    expect(d.appealFields).toMatchObject({
      claimId: 9,
      practiceId: 3,
      appealLevel: 'initial',
      status: 'ready',
      denialCategory: 'medical_necessity',
      denialDate: '2026-11-20',
      deadlineDate: '2027-01-19',
      deadlineSource: 'estimated',
      deadlinePolicyDays: 60,
      appealedAmount: '240.00',
      appealLetter: LETTER,
      keyArguments: ['Progress is documented'],
      readinessIssues: [],
    });
  });

  it('stays a draft, with the reason listed, when the denial date is not known', async () => {
    const d = await draft({ inputs: {} });
    expect(d.status).toBe('draft');
    expect(d.appealFields.readinessIssues).toEqual(['Denial date not recorded (needed for the filing deadline)']);
    expect(d.appealFields).toMatchObject({ denialDate: null, deadlineSource: 'estimated' });
  });

  it('the practice\'s own appeal window is used when the plan states none, and labeled as such', async () => {
    storageStub.getPractice.mockResolvedValue({ id: 3, name: 'Harbor OT', npi: '1234567893', address: '4 Dock Rd', appealWindowDays: 90 });
    const d = await draft();
    expect(d.appealFields).toMatchObject({ deadlineDate: '2027-02-18', deadlineSource: 'practice_default', deadlinePolicyDays: 90 });
  });

  it('a deadline the biller typed wins and is recorded as manual', async () => {
    const d = await draft({ manualDeadline: '2026-12-31T00:00:00.000Z' });
    expect(d.appealFields).toMatchObject({ deadlineDate: '2026-12-31', deadlineSource: 'manual', deadlinePolicyDays: null });
  });

  it('a letter that could not be generated is no letter, a draft, and says so', async () => {
    generateAppeal.mockRejectedValue(new Error('generator unavailable'));
    const d = await draft();
    expect(d.appealLetter).toBeNull();
    expect(d.status).toBe('draft');
    expect(d.appealFields.readinessIssues).toContain('No appeal letter yet');
    expect(d.appealFields.keyArguments).toBeNull();
  });

  it('a context that cannot be loaded is not ready, and the generator is never asked', async () => {
    storageStub.getPractice.mockRejectedValue(new Error('db down'));
    const d = await draft();
    expect(generateAppeal).not.toHaveBeenCalled();
    expect(d).toMatchObject({ appealLetter: null, status: 'draft', readiness: { ready: false, issues: ['Letter context could not be loaded'] } });
  });

  it('an automatic draft has no signer name; nobody is looked up', async () => {
    await draft({ userId: null });
    expect(storageStub.getUser).not.toHaveBeenCalled();
    expect(generateAppeal.mock.calls[0][3].providerName).toBeNull();
  });
});
