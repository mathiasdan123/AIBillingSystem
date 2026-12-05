import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Chainable db mock. `mockDbState.selects` is a FIFO queue — each awaited
 * select chain resolves to the next entry. Inserts/updates are captured.
 */
const mockDbState: { selects: any[][]; inserts: any[]; updates: any[] } = {
  selects: [],
  inserts: [],
  updates: [],
};

vi.mock('../db', () => {
  const makeSelectChain = () => {
    const chain: any = {};
    const pass = () => chain;
    chain.from = pass;
    chain.leftJoin = pass;
    chain.innerJoin = pass;
    chain.where = pass;
    chain.orderBy = pass;
    chain.limit = pass;
    chain.then = (resolve: any) => resolve(mockDbState.selects.shift() ?? []);
    return chain;
  };
  return {
    db: {
      select: () => makeSelectChain(),
      insert: (table: any) => ({
        values: (vals: any) => {
          mockDbState.inserts.push({ table, vals });
          return {
            then: (resolve: any) => resolve([]),
            returning: () => ({ then: (resolve: any) => resolve([{ id: 999 }]) }),
          };
        },
      }),
    },
  };
});

// vi.hoisted: these are referenced inside vi.mock factories, which are
// hoisted above normal declarations — so they must be hoisted too.
const { mockStorage, mockGenerateAppeal, mockApplyAutoFix } = vi.hoisted(() => ({
  mockStorage: {
    getClaim: vi.fn(),
    getAppealsByClaimId: vi.fn(),
    getPatient: vi.fn(),
    getClaimLineItems: vi.fn(),
    createAppeal: vi.fn(),
    getClaimEvents: vi.fn(),
    createClaimEvent: vi.fn(),
    getPractice: vi.fn(),
    getCptCodes: vi.fn(),
    getIcd10Codes: vi.fn(),
    getRecentSoapNotesForPatient: vi.fn(),
    getPatientPlanBenefits: vi.fn(),
  },
  mockGenerateAppeal: vi.fn(),
  mockApplyAutoFix: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: mockStorage }));

vi.mock('../aiAppealGenerator', () => ({
  appealGenerator: { generateAppeal: mockGenerateAppeal },
}));

// Grounding looks authorizations up through this service, which reads the
// db directly; stubbed so it does not eat the follow-up select queue.
vi.mock('../services/authorizationService', () => ({
  getAuthorizations: vi.fn().mockResolvedValue([]),
}));

vi.mock('../services/claimAutoFixService', () => ({
  applyAutoFixableCorrections: mockApplyAutoFix,
}));

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

import { processDeniedClaim, runDenialPipeline } from '../services/denialPipelineService';

const deniedClaim = {
  id: 1,
  status: 'denied',
  practiceId: 7,
  patientId: 5,
  claimNumber: 'CLM-1',
  denialReason: 'medical necessity',
  totalAmount: '200.00',
};

function primeHappyPath() {
  mockStorage.getClaim.mockResolvedValue({ ...deniedClaim });
  mockStorage.getAppealsByClaimId.mockResolvedValue([]);
  mockStorage.getPatient.mockResolvedValue({
    firstName: 'A',
    lastName: 'B',
    dateOfBirth: '1990-01-01',
    insuranceProvider: 'X',
    insuranceId: '123',
  });
  mockStorage.getClaimLineItems.mockResolvedValue([]);
  mockStorage.getPractice.mockResolvedValue({
    id: 7,
    name: 'Riverside Therapy',
    npi: '1234567893',
    address: '12 Main St, Newark, NJ 07102',
    phone: '555-0100',
  });
  mockStorage.getCptCodes.mockResolvedValue([]);
  mockStorage.getIcd10Codes.mockResolvedValue([]);
  mockStorage.getRecentSoapNotesForPatient.mockResolvedValue([{ id: 1 }]);
  mockStorage.getPatientPlanBenefits.mockResolvedValue(null);
  mockGenerateAppeal.mockResolvedValue({
    appealLetter: 'Dear payer, we ask that this claim be reconsidered.',
    denialCategory: 'medical_necessity',
    keyArguments: ['arg1'],
    successProbability: 60,
    suggestedActions: [],
  });
  mockStorage.createAppeal.mockResolvedValue({ id: 42 });
  mockApplyAutoFix.mockResolvedValue({
    claimId: 1,
    correctionsFound: 0,
    correctionsPersisted: 0,
    fixesApplied: 0,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDbState.selects = [];
  mockDbState.inserts = [];
  mockDbState.updates = [];
  mockStorage.getClaimEvents.mockResolvedValue([]);
  mockStorage.createClaimEvent.mockResolvedValue({});
});

/** The appeal-drafted events written in this test. */
const appealEvents = () =>
  mockStorage.createClaimEvent.mock.calls.map((c: any[]) => c[0]).filter((e: any) => e.eventType === 'appeal_created');
/** The triage events written in this test, as their metadata. */
const triageEvents = () =>
  mockStorage.createClaimEvent.mock.calls.map((c: any[]) => c[0]).filter((e: any) => e.metadata?.triage);
/** The one follow-up row inserted in this test. */
const followUp = () => mockDbState.inserts[0]?.vals;

describe('denialPipelineService.processDeniedClaim', () => {
  it('skips when the claim does not exist', async () => {
    mockStorage.getClaim.mockResolvedValue(undefined);
    const result = await processDeniedClaim(1);
    expect(result.skippedReason).toBe('claim_not_found');
    expect(result.appealCreated).toBe(false);
    expect(mockStorage.createAppeal).not.toHaveBeenCalled();
  });

  it('skips when the claim is not denied', async () => {
    mockStorage.getClaim.mockResolvedValue({ ...deniedClaim, status: 'paid' });
    const result = await processDeniedClaim(1);
    expect(result.skippedReason).toBe('claim_status_paid');
    expect(result.appealCreated).toBe(false);
  });

  it('drafts an appeal, follow-up and runs auto-fix on the happy path', async () => {
    primeHappyPath();
    mockDbState.selects = [[]]; // ensureDenialFollowUp: no existing follow-up

    const result = await processDeniedClaim(1, { denialDate: '2026-11-20' });

    expect(result.appealCreated).toBe(true);
    expect(result.appealId).toBe(42);
    expect(result.followUpCreated).toBe(true);
    expect(result.autoFixesApplied).toBe(0);
    // Everything the readiness check asks for is on file, so the draft is
    // `ready`: drafted, not yet submitted.
    expect(mockStorage.createAppeal).toHaveBeenCalledWith(
      expect.objectContaining({ claimId: 1, status: 'ready', practiceId: 7, readinessIssues: [] }),
    );
    expect(result.appealReady).toBe(true);
    // One follow-up insert captured.
    expect(mockDbState.inserts).toHaveLength(1);
    expect(mockApplyAutoFix).toHaveBeenCalledWith(1, 7);
  });

  it('does not draft a second appeal when one already exists', async () => {
    primeHappyPath();
    mockStorage.getAppealsByClaimId.mockResolvedValue([{ id: 7 }]);
    mockDbState.selects = [[]]; // follow-up still gets created

    const result = await processDeniedClaim(1);

    expect(result.appealCreated).toBe(false);
    expect(result.skippedReason).toBe('appeal_exists');
    expect(result.appealId).toBe(7);
    expect(mockStorage.createAppeal).not.toHaveBeenCalled();
    expect(result.followUpCreated).toBe(true);
  });

  it('does not create a duplicate follow-up when an active one exists', async () => {
    primeHappyPath();
    mockStorage.getAppealsByClaimId.mockResolvedValue([{ id: 7 }]);
    mockDbState.selects = [[{ id: 99 }]]; // ensureDenialFollowUp finds an active one

    const result = await processDeniedClaim(1);

    expect(result.followUpCreated).toBe(false);
    expect(mockDbState.inserts).toHaveLength(0);
  });
});

describe('denialPipelineService.runDenialPipeline', () => {
  it('returns an empty array for no claim ids', async () => {
    const results = await runDenialPipeline([]);
    expect(results).toEqual([]);
  });

  it('processes each claim id and returns one result per claim', async () => {
    primeHappyPath();
    mockDbState.selects = [[]]; // single claim, single follow-up check
    const results = await runDenialPipeline([1]);
    expect(results).toHaveLength(1);
    expect(results[0].claimId).toBe(1);
    expect(results[0].appealCreated).toBe(true);
  });
});

describe('denialPipelineService: triage decides whether an appeal is drafted', () => {
  it.each([
    ['CO-18', 'duplicate', 'Duplicate', 'medium'],
    ['PR-1', 'patient_responsibility', 'Patient responsibility', 'medium'],
    ['CO-16', 'correct_and_resend', 'Correct and resend', 'high'],
    ['CO-27', 'coverage', 'Coverage or other payer', 'high'],
  ])('%s: no appeal draft, a review task, and the verdict on the timeline', async (code, verdict, label, priority) => {
    primeHappyPath();
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: [code], source: 'era' });

    expect(result).toMatchObject({ appealCreated: false, followUpCreated: true, skippedReason: `triage_${verdict}` });
    expect(result.appealId).toBeUndefined();
    expect(result.triage).toMatchObject({ verdict, label, draftAppeal: false });
    expect(result.error).toBeUndefined();
    // The letter generator is never asked, so no letter can argue the wrong case.
    expect(mockGenerateAppeal).not.toHaveBeenCalled();
    expect(mockStorage.createAppeal).not.toHaveBeenCalled();

    expect(followUp()).toMatchObject({ claimId: 1, practiceId: 7, followUpType: 'denial_review', status: 'pending', priority });
    expect(followUp().notes).toContain(`Triage: ${label} (${code}).`);
    expect(followUp().notes).toContain('You can still create an appeal by hand.');
    expect(followUp().notes).not.toMatch(/appeal draft is prepared/i);

    expect(triageEvents()).toHaveLength(1);
    expect(triageEvents()[0]).toMatchObject({
      claimId: 1,
      practiceId: 7,
      eventType: 'note_added',
      metadata: { triage: { verdict, codes: [code], draftAppeal: false, basis: 'reason_code', source: 'era' } },
    });
    expect(triageEvents()[0].summary).toContain(`Denial triage: ${label} (${code}).`);
  });

  it('CO-197: an appeal candidate gets the draft and the appeal task, as before', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: ['CO-197'], source: 'era' });

    expect(result).toMatchObject({ appealCreated: true, appealId: 42, followUpCreated: true });
    expect(result.skippedReason).toBeUndefined();
    expect(result.triage).toMatchObject({ verdict: 'appeal_candidate', draftAppeal: true });
    expect(mockGenerateAppeal).toHaveBeenCalledTimes(1);
    expect(followUp()).toMatchObject({ followUpType: 'denial_appeal', priority: 'high' });
    expect(followUp().notes).toContain('Triage: Appeal candidate (CO-197).');
    expect(followUp().notes).toContain('An appeal draft is prepared.');
    expect(triageEvents()[0].metadata.triage).toMatchObject({ verdict: 'appeal_candidate', codes: ['CO-197'], draftAppeal: true });
  });

  it('a denial with no reason code (a status check, a typed reason) is drafted as before', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1);

    expect(result).toMatchObject({ appealCreated: true, appealId: 42 });
    expect(result.triage).toMatchObject({ verdict: 'appeal_candidate', draftAppeal: true });
    expect(triageEvents()[0].metadata.triage).toMatchObject({ basis: 'no_code', codes: [], source: null });
    expect(followUp().followUpType).toBe('denial_appeal');
  });

  it('a later run with only the claim id follows the recorded verdict and does not record it twice', async () => {
    primeHappyPath();
    mockDbState.selects = [[{ id: 99 }]]; // the review task from the first run is still open
    mockStorage.getClaimEvents.mockResolvedValue([
      { eventType: 'denied', metadata: { source: 'era' } },
      { eventType: 'note_added', metadata: { triage: { verdict: 'duplicate', codes: ['18'], draftAppeal: false, basis: 'reason_code', mixed: false, rulesVersion: 1, source: 'era' } } },
    ]);

    const result = await processDeniedClaim(1);

    expect(mockStorage.getClaimEvents).toHaveBeenCalledWith(7, 1);
    expect(result).toMatchObject({ appealCreated: false, followUpCreated: false, skippedReason: 'triage_duplicate' });
    expect(mockGenerateAppeal).not.toHaveBeenCalled();
    expect(triageEvents()).toHaveLength(0);
    expect(mockDbState.inserts).toHaveLength(0);
  });

  it('a second denied line adds its code to the recorded ones and the new verdict is recorded', async () => {
    primeHappyPath();
    mockStorage.getAppealsByClaimId.mockResolvedValue([{ id: 7 }]); // drafted when the first line arrived
    mockDbState.selects = [[{ id: 99 }]];
    mockStorage.getClaimEvents.mockResolvedValue([
      { eventType: 'note_added', metadata: { triage: { verdict: 'appeal_candidate', codes: ['CO-197'], draftAppeal: true, basis: 'reason_code', mixed: false, rulesVersion: 1, source: 'era' } } },
    ]);

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: ['CO-18'], source: 'era' });

    expect(result.triage).toMatchObject({ verdict: 'duplicate', draftAppeal: false });
    // The existing draft is kept, not removed, and no second one is made.
    expect(result).toMatchObject({ appealCreated: false, appealId: 7, skippedReason: 'appeal_exists' });
    expect(mockStorage.createAppeal).not.toHaveBeenCalled();
    expect(triageEvents()).toHaveLength(1);
    expect(triageEvents()[0].metadata.triage).toMatchObject({ verdict: 'duplicate', codes: ['CO-197', 'CO-18'], mixed: true });
  });

  it('a verdict from before the claim was reopened and resent is not carried forward', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];
    mockStorage.getClaimEvents.mockResolvedValue([
      { eventType: 'note_added', metadata: { triage: { verdict: 'correct_and_resend', codes: ['CO-16'], draftAppeal: false, basis: 'reason_code', mixed: false, rulesVersion: 1, source: 'era' } } },
      { eventType: 'reopened', metadata: null },
      { eventType: 'submitted', metadata: null },
      { eventType: 'denied', metadata: { source: 'era' } },
    ]);

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: ['CO-197'], source: 'era' });

    expect(result.triage).toMatchObject({ verdict: 'appeal_candidate', draftAppeal: true });
    expect(result.appealCreated).toBe(true);
    expect(triageEvents()[0].metadata.triage.codes).toEqual(['CO-197']);
  });

  it('with no codes from the caller, grouped codes in the claim\'s denial reason are used', async () => {
    primeHappyPath();
    mockStorage.getClaim.mockResolvedValue({ ...deniedClaim, denialReason: 'CO-18: Contractual Obligations: Duplicate claim/service' });
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1);

    expect(result).toMatchObject({ appealCreated: false, skippedReason: 'triage_duplicate' });
    expect(mockGenerateAppeal).not.toHaveBeenCalled();
    expect(followUp().followUpType).toBe('denial_review');
  });

  it('an appeal candidate whose draft fails still gets a task, and the task does not claim a draft exists', async () => {
    primeHappyPath();
    mockGenerateAppeal.mockRejectedValue(new Error('generator unavailable'));
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: ['CO-197'] });

    expect(result).toMatchObject({ appealCreated: false, followUpCreated: true });
    expect(followUp().followUpType).toBe('denial_appeal');
    expect(followUp().notes).toContain('No appeal draft could be prepared.');
    expect(followUp().notes).not.toContain('An appeal draft is prepared.');
  });

  it('a verdict the biller set stands: later codes do not replace it and it is not recorded again', async () => {
    primeHappyPath();
    mockDbState.selects = [[{ id: 99 }]];
    mockStorage.getClaimEvents.mockResolvedValue([
      { eventType: 'note_added', metadata: { triage: { verdict: 'appeal_candidate', codes: ['CO-197'], draftAppeal: true, basis: 'reason_code', mixed: false, rulesVersion: 1, source: 'era' } } },
      { eventType: 'note_added', metadata: { triage: { verdict: 'coverage', codes: ['CO-197'], draftAppeal: false, basis: 'manual', mixed: false, rulesVersion: 1, source: 'biller', overriddenBy: 'biller-1', note: 'Coverage ended.' } } },
    ]);

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: ['CO-18'], source: 'era' });

    expect(result.triage).toMatchObject({ verdict: 'coverage', draftAppeal: false });
    expect(result.skippedReason).toBe('triage_coverage');
    expect(mockGenerateAppeal).not.toHaveBeenCalled();
    expect(triageEvents()).toHaveLength(0);
  });

  it('a biller who calls it an appeal candidate gets the appeal task and no unasked draft', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];
    mockStorage.getClaimEvents.mockResolvedValue([
      { eventType: 'note_added', metadata: { triage: { verdict: 'appeal_candidate', codes: ['CO-18'], draftAppeal: false, basis: 'manual', mixed: false, rulesVersion: 1, source: 'biller', overriddenBy: 'biller-1', note: 'Original never processed.' } } },
    ]);

    const result = await processDeniedClaim(1);

    expect(result).toMatchObject({ appealCreated: false, skippedReason: 'triage_appeal_candidate', followUpCreated: true });
    expect(mockGenerateAppeal).not.toHaveBeenCalled();
    expect(followUp()).toMatchObject({ followUpType: 'denial_appeal', priority: 'high' });
    expect(followUp().notes).toContain('Create the appeal from the claim');
    expect(followUp().notes).not.toContain('No appeal draft could be prepared');
  });

  it('a timeline that cannot be read does not stop the pipeline', async () => {
    primeHappyPath();
    mockStorage.getClaimEvents.mockRejectedValue(new Error('db down'));
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: ['CO-18'] });

    expect(result).toMatchObject({ skippedReason: 'triage_duplicate', followUpCreated: true });
    expect(result.error).toBeUndefined();
  });
});

describe('denialPipelineService: the automatic draft uses the shared drafting path', () => {
  const draftCodes = { adjustmentReasonCodes: ['CO-197'], source: 'era' as const };
  const stored = () => mockStorage.createAppeal.mock.calls[0][0];

  it('with no denial date the draft is stored as a draft, the list says why, and the deadline is an estimate', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, draftCodes);

    expect(result).toMatchObject({ appealCreated: true, appealId: 42, appealReady: false });
    expect(stored()).toMatchObject({ status: 'draft', denialDate: null, deadlineSource: 'estimated', deadlinePolicyDays: 60 });
    expect(stored().readinessIssues).toEqual(['Denial date not recorded (needed for the filing deadline)']);
    expect(stored().notes).toContain('Not ready to send');
    expect(result.appealReadinessIssues).toEqual(stored().readinessIssues);
    // The task never says a draft that failed the check is ready to send.
    expect(followUp().notes).toContain('It is not ready to send: 1 item to complete first.');
    expect(followUp().notes).not.toContain('Review it and decide whether to send it.');
  });

  it('the remittance date anchors the deadline and its basis is recorded', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, { ...draftCodes, denialDate: '2026-11-20' });

    expect(stored()).toMatchObject({
      status: 'ready',
      denialDate: '2026-11-20',
      deadlineDate: '2027-01-19', // 60 days: no plan document, no practice window
      deadlineSource: 'estimated',
      deadlinePolicyDays: 60,
      groundingInputs: { denialDate: '2026-11-20' },
    });
    expect(result.appealDeadline).toEqual({ date: '2027-01-19', basis: expect.stringContaining('60 days') });
    expect(followUp().notes).toContain('Review it and decide whether to send it. Filing deadline 2027-01-19');
  });

  it('a window stated in the member\'s plan document is used and labeled as the payer\'s', async () => {
    primeHappyPath();
    mockStorage.getPatientPlanBenefits.mockResolvedValue({ rawExtractedData: { appeal_rights: { first_level_days: 180 } } });
    mockDbState.selects = [[]];

    await processDeniedClaim(1, { ...draftCodes, denialDate: '2026-11-20' });

    expect(stored()).toMatchObject({ deadlineDate: '2027-05-19', deadlineSource: 'payer_policy', deadlinePolicyDays: 180 });
  });

  it('a date that is not a real calendar date is ignored, not stored', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];

    await processDeniedClaim(1, { ...draftCodes, denialDate: '2026-02-31' });

    expect(stored()).toMatchObject({ status: 'draft', denialDate: null, deadlineSource: 'estimated' });
  });

  it('the letter is given the practice letterhead, never a placeholder name', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];

    await processDeniedClaim(1, draftCodes);

    expect(mockStorage.getPractice).toHaveBeenCalledWith(7);
    const practiceArg = mockGenerateAppeal.mock.calls[0][3];
    expect(practiceArg).toMatchObject({ name: 'Riverside Therapy', npi: '1234567893', address: '12 Main St, Newark, NJ 07102' });
  });

  it('a practice with no NPI or address on file gets a draft, with both named', async () => {
    primeHappyPath();
    mockStorage.getPractice.mockResolvedValue({ id: 7, name: 'Riverside Therapy', npi: null, address: null });
    mockDbState.selects = [[]];

    await processDeniedClaim(1, { ...draftCodes, denialDate: '2026-11-20' });

    expect(stored().status).toBe('draft');
    expect(stored().readinessIssues).toEqual(expect.arrayContaining([
      'Practice address not on file (Settings → Practice)',
      'Practice NPI not on file (Settings → Practice)',
    ]));
  });

  it('with no clinical record on file the draft is not ready', async () => {
    primeHappyPath();
    mockStorage.getRecentSoapNotesForPatient.mockResolvedValue([]);
    mockDbState.selects = [[]];

    await processDeniedClaim(1, { ...draftCodes, denialDate: '2026-11-20' });

    expect(stored().status).toBe('draft');
    expect(stored().readinessIssues.join(' ')).toContain('No clinical documentation on file');
  });

  it('the generator gets the codes as billed, never the row ids', async () => {
    primeHappyPath();
    mockStorage.getClaimLineItems.mockResolvedValue([
      { id: 1, cptCodeId: 311, icd10CodeId: 902, units: 2, amount: '150.00' },
      { id: 2, cptCodeId: 999, icd10CodeId: null, units: 1, amount: '50.00' }, // code row no longer exists
    ]);
    mockStorage.getCptCodes.mockResolvedValue([{ id: 311, code: '97530', description: 'Therapeutic activities' }]);
    mockStorage.getIcd10Codes.mockResolvedValue([{ id: 902, code: 'F84.0', description: 'Autistic disorder' }]);
    mockDbState.selects = [[]];

    await processDeniedClaim(1, draftCodes);

    const lines = mockGenerateAppeal.mock.calls[0][1];
    expect(lines).toEqual([
      { cptCode: { code: '97530', description: 'Therapeutic activities' }, icd10Code: { code: 'F84.0', description: 'Autistic disorder' }, units: 2, amount: '150.00' },
      { cptCode: undefined, icd10Code: undefined, units: 1, amount: '50.00' },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/311|902|999/);
  });

  it('a sentence the records do not support is removed before the letter is stored', async () => {
    primeHappyPath();
    mockGenerateAppeal.mockResolvedValue({
      appealLetter: 'We ask that this claim be reconsidered. The service was urgent and could not wait. Thank you.',
      denialCategory: 'medical_necessity',
      keyArguments: ['The service was urgent', 'The claim was filed on time'],
      successProbability: 60,
      suggestedActions: [],
    });
    mockDbState.selects = [[]];

    await processDeniedClaim(1, { ...draftCodes, denialDate: '2026-11-20' });

    expect(stored().appealLetter).not.toMatch(/urgent/i);
    expect(stored().appealLetter).toContain('We ask that this claim be reconsidered.');
    expect(JSON.stringify(stored().keyArguments)).not.toMatch(/urgent/i);
  });

  it('the draft is put on the claim timeline as an automatic one, with its status and deadline', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];

    await processDeniedClaim(1, { ...draftCodes, denialDate: '2026-11-20' });

    expect(appealEvents()).toHaveLength(1);
    expect(appealEvents()[0]).toMatchObject({
      claimId: 1,
      practiceId: 7,
      createdBy: null,
      metadata: { appealId: 42, status: 'ready', deadlineDate: '2027-01-19', deadlineSource: 'estimated', automatic: true, readinessIssues: [] },
    });
    expect(appealEvents()[0].summary).toContain('Appeal drafted automatically');
  });

  it('no draft, no timeline entry: a failed letter leaves neither an appeal nor an event', async () => {
    primeHappyPath();
    mockGenerateAppeal.mockRejectedValue(new Error('generator unavailable'));
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, draftCodes);

    expect(result.appealCreated).toBe(false);
    expect(mockStorage.createAppeal).not.toHaveBeenCalled();
    expect(appealEvents()).toHaveLength(0);
  });

  it('a practice row that cannot be read stops the draft, and the task says none was prepared', async () => {
    primeHappyPath();
    mockStorage.getPractice.mockRejectedValue(new Error('db down'));
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, draftCodes);

    expect(result).toMatchObject({ appealCreated: false, followUpCreated: true });
    expect(mockGenerateAppeal).not.toHaveBeenCalled();
    expect(followUp().notes).toContain('No appeal draft could be prepared.');
  });
});
