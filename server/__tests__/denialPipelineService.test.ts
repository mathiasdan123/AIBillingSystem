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
  },
  mockGenerateAppeal: vi.fn(),
  mockApplyAutoFix: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: mockStorage }));

vi.mock('../aiAppealGenerator', () => ({
  appealGenerator: { generateAppeal: mockGenerateAppeal },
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
  mockGenerateAppeal.mockResolvedValue({
    appealLetter: 'Dear payer...',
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

    const result = await processDeniedClaim(1);

    expect(result.appealCreated).toBe(true);
    expect(result.appealId).toBe(42);
    expect(result.followUpCreated).toBe(true);
    expect(result.autoFixesApplied).toBe(0);
    // Appeal is persisted as `ready` — drafted but not yet submitted.
    expect(mockStorage.createAppeal).toHaveBeenCalledWith(
      expect.objectContaining({ claimId: 1, status: 'ready', practiceId: 7 }),
    );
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

    // The duplicate leads; the appeal code in the mix still calls for a draft.
    expect(result.triage).toMatchObject({ verdict: 'duplicate', draftAppeal: true });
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

  it.each([
    [['CO-16', 'CO-197'], 'correct_and_resend', 'Correct and resend'],
    [['CO-18', 'CO-50'], 'duplicate', 'Duplicate'],
    [['CO-27', 'CO-29'], 'coverage', 'Coverage or other payer'],
  ])('%j: a mix with an appeal code keeps its verdict and still gets the draft', async (codes, verdict, label) => {
    primeHappyPath();
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: codes, source: 'era' });

    expect(result).toMatchObject({ appealCreated: true, appealId: 42, followUpCreated: true });
    expect(result.skippedReason).toBeUndefined();
    expect(result.triage).toMatchObject({ verdict, label, draftAppeal: true });
    expect(mockGenerateAppeal).toHaveBeenCalledTimes(1);
    // The task follows the verdict, at high priority because money is in dispute.
    expect(followUp()).toMatchObject({ followUpType: 'denial_review', priority: 'high' });
    expect(followUp().notes).toContain(`Triage: ${label} (${codes.join(', ')}).`);
    expect(followUp().notes).toMatch(/an appeal draft was also prepared/);
    expect(followUp().notes).not.toMatch(/No appeal draft was prepared/);
    expect(followUp().notes).not.toContain('You can still create an appeal by hand.');
    expect(triageEvents()[0].metadata.triage).toMatchObject({ verdict, codes, draftAppeal: true, mixed: true });
  });

  it('a mix with no appeal code gets no draft, as before', async () => {
    primeHappyPath();
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: ['CO-16', 'CO-27'], source: 'era' });

    expect(result).toMatchObject({ appealCreated: false, followUpCreated: true, skippedReason: 'triage_coverage' });
    expect(mockGenerateAppeal).not.toHaveBeenCalled();
    expect(followUp().notes).toContain('You can still create an appeal by hand.');
  });

  it('a mix whose draft fails says so on the task and does not claim a draft exists', async () => {
    primeHappyPath();
    mockGenerateAppeal.mockRejectedValue(new Error('generator unavailable'));
    mockDbState.selects = [[]];

    const result = await processDeniedClaim(1, { adjustmentReasonCodes: ['CO-16', 'CO-197'] });

    expect(result).toMatchObject({ appealCreated: false, followUpCreated: true });
    expect(followUp()).toMatchObject({ followUpType: 'denial_review', priority: 'high' });
    expect(followUp().notes).toMatch(/no appeal draft could be prepared/);
    expect(followUp().notes).not.toMatch(/was also prepared/);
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
