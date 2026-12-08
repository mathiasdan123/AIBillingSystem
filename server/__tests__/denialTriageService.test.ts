/**
 * Denial triage: the rule table, checked against synthetic 835 files. No
 * real remittance, payer or patient data is used here.
 */
import { describe, it, expect } from 'vitest';
import { parse835, flattenToLineItems } from '../services/edi835Parser';
import { normalizeStedi835 } from '../services/stedi835Normalizer';
import {
  DENIAL_TRIAGE_RULES_VERSION,
  describeTriage,
  normalizeReasonCodes,
  reasonCodesFromText,
  storedTriageFromEvents,
  toStoredTriage,
  triageDenial,
  triageFromStored,
  type DenialVerdict,
} from '../services/denialTriageService';

/** One claim on a synthetic 835: claim status, then CAS segments as [group, reason, amount]. */
function synthetic835(claimStatus: string, cas: Array<[string, string, string]>): string {
  return [
    'ISA*00*          *00*          *ZZ*SYNPAYER       *ZZ*PRACTICE       *270105*1200*^*00501*000000001*0*T*:~',
    'GS*HP*SYNPAYER*PRACTICE*20270105*1200*1*X*005010X221A1~',
    'ST*835*0001~',
    'BPR*I*0.00*C*ACH*CCP*01*999999992*DA*123456*1234567890**01*999999993*DA*654321*20270105~',
    'TRN*1*SYN-TRIAGE-1*1234567890~',
    'N1*PR*SYNTHETIC PAYER~',
    'N1*PE*DEMO PRACTICE*XX*1234567890~',
    `CLP*CLM-SYN-1*${claimStatus}*100.00*0.00*0.00*12*PAYER-REF~`,
    'NM1*QC*1*EXAMPLE*ROWAN****MI*W1~',
    'SVC*HC:97530*100.00*0.00**1~',
    'DTM*472*20270104~',
    ...cas.map(([group, reason, amount]) => `CAS*${group}*${reason}*${amount}~`),
    'SE*12*0001~',
    'GE*1*1~',
    'IEA*1*000000001~',
  ].join('\n');
}

/** The verdict for the single line of a synthetic 835, read the way the app stores it. */
function triage835(claimStatus: string, cas: Array<[string, string, string]>) {
  const [line] = flattenToLineItems(parse835(synthetic835(claimStatus, cas)));
  expect(line.claimStatusCode).toBe(claimStatus);
  return triageDenial({ claimStatusCode: line.claimStatusCode, adjustmentReasonCodes: line.adjustmentReasonCodes });
}

describe('the rule table, from synthetic 835 files', () => {
  const DENIED: Array<[string, string, DenialVerdict]> = [
    ['CO', '18', 'duplicate'],
    ['OA', '18', 'duplicate'],
    ['PR', '1', 'patient_responsibility'],
    ['PR', '2', 'patient_responsibility'],
    ['PR', '3', 'patient_responsibility'],
    ['CO', '4', 'correct_and_resend'],
    ['CO', '11', 'correct_and_resend'],
    ['CO', '16', 'correct_and_resend'],
    ['CO', '22', 'coverage'],
    ['PR', '27', 'coverage'],
    ['CO', '109', 'coverage'],
    ['CO', '29', 'appeal_candidate'],
    ['CO', '50', 'appeal_candidate'],
    ['CO', '97', 'appeal_candidate'],
    ['CO', '197', 'appeal_candidate'],
  ];

  it.each(DENIED)('a denied claim with %s-%s is read as %s', (group, reason, verdict) => {
    const triage = triage835('4', [[group, reason, '100.00']]);
    expect(triage.verdict).toBe(verdict);
    expect(triage.basis).toBe('reason_code');
    expect(triage.mixed).toBe(false);
    expect(triage.codes).toEqual([{ code: `${group}-${reason}`, group, reason, verdict, listed: true }]);
    expect(triage.rulesVersion).toBe(DENIAL_TRIAGE_RULES_VERSION);
  });

  it('only an appeal candidate gets an appeal draft', () => {
    for (const [group, reason, verdict] of DENIED) {
      expect(triage835('4', [[group, reason, '100.00']]).draftAppeal, `${group}-${reason}`).toBe(verdict === 'appeal_candidate');
    }
  });

  it('a code that is not in the table is an appeal candidate, and says it was not listed', () => {
    const triage = triage835('4', [['CO', '252', '100.00']]);
    expect(triage).toMatchObject({ verdict: 'appeal_candidate', draftAppeal: true, basis: 'unlisted_code' });
    expect(triage.codes[0]).toMatchObject({ code: 'CO-252', listed: false });
  });

  it('a denied claim with no reason code is an appeal candidate, as before', () => {
    const triage = triage835('4', []);
    expect(triage).toMatchObject({ verdict: 'appeal_candidate', draftAppeal: true, basis: 'no_code', codes: [] });
    expect(describeTriage(triage)).toBe('Appeal candidate (no reason code)');
  });

  it('a processed claim with CO-45 is a contractual adjustment; with PR-2 it is patient responsibility', () => {
    expect(triage835('1', [['CO', '45', '40.00']])).toMatchObject({ verdict: 'contractual', draftAppeal: false });
    expect(triage835('1', [['PR', '2', '20.00']])).toMatchObject({ verdict: 'patient_responsibility', draftAppeal: false });
    // Both on one processed claim: the patient balance is the thing to act on.
    expect(triage835('1', [['CO', '45', '40.00'], ['PR', '2', '20.00']])).toMatchObject({ verdict: 'patient_responsibility', mixed: true });
  });

  it.each(['1', '2', '3', '19', '20', '21'])('CO-45 is contractual only when the payer processed the claim (status %s)', (status) => {
    expect(triageDenial({ claimStatusCode: status, adjustmentReasonCodes: ['CO-45'] }).verdict).toBe('contractual');
  });

  it.each([['4'], [''], [null], [undefined], ['17'], ['abc']])('CO-45 with claim status %j is NOT waved through as contractual', (status) => {
    const result = triageDenial({ claimStatusCode: status as any, adjustmentReasonCodes: ['CO-45'] });
    expect(result.verdict).not.toBe('contractual');
  });

  it('the contractual next step says the patient is not billed for it', () => {
    expect(triageDenial({ claimStatusCode: '1', adjustmentReasonCodes: ['CO-45'] }).nextStep).toMatch(/patient is not billed/i);
  });

  it('CO-45 on a claim the payer denied outright is not waved through as contractual', () => {
    const triage = triage835('4', [['CO', '45', '100.00']]);
    expect(triage).toMatchObject({ verdict: 'appeal_candidate', basis: 'unlisted_code' });
  });

  it('a deductible, coinsurance or copay code outside the patient group is not read as a patient balance', () => {
    expect(triage835('4', [['CO', '1', '100.00']])).toMatchObject({ verdict: 'appeal_candidate', basis: 'unlisted_code' });
  });

  it('a reversal (claim status 22) is a takeback whatever the reason code', () => {
    const triage = triage835('22', [['CR', '18', '-100.00']]);
    expect(triage).toMatchObject({ verdict: 'takeback', draftAppeal: false, basis: 'claim_status', mixed: false });
  });

  it('more than one reason code: the first thing to check wins', () => {
    // Duplicate ahead of everything.
    expect(triage835('4', [['CO', '197', '50.00'], ['CO', '18', '50.00']])).toMatchObject({ verdict: 'duplicate', mixed: true });
    // Coverage ahead of a correction: no point correcting a claim for a patient the payer does not cover.
    expect(triage835('4', [['CO', '16', '50.00'], ['CO', '27', '50.00']])).toMatchObject({ verdict: 'coverage', mixed: true });
    // A correction ahead of an appeal.
    expect(triage835('4', [['CO', '197', '50.00'], ['CO', '16', '50.00']])).toMatchObject({ verdict: 'correct_and_resend', mixed: true });
    // An appeal candidate with a patient share alongside is still an appeal candidate.
    expect(triage835('4', [['CO', '197', '80.00'], ['PR', '3', '20.00']])).toMatchObject({ verdict: 'appeal_candidate', mixed: true, draftAppeal: true });
    // Two appeal reasons are not "mixed".
    expect(triage835('4', [['CO', '197', '50.00'], ['CO', '50', '50.00']])).toMatchObject({ verdict: 'appeal_candidate', mixed: false, draftAppeal: true });
    expect(triage835('4', [['CO', '197', '50.00'], ['CO', '18', '50.00']]).nextStep).toMatch(/more than one reason code/);
  });

  it('a mix with a code from the appeal row still gets an appeal draft, whatever verdict leads', () => {
    for (const [lead, verdict] of [['18', 'duplicate'], ['27', 'coverage'], ['16', 'correct_and_resend']] as const) {
      for (const appealCode of ['29', '50', '97', '197']) {
        const triage = triage835('4', [['CO', lead, '50.00'], ['CO', appealCode, '50.00']]);
        expect(triage).toMatchObject({ verdict, mixed: true, draftAppeal: true });
        // The text names the draft and no longer says there is none.
        expect(triage.nextStep).toMatch(/an appeal draft was also prepared/);
        expect(triage.nextStep).not.toMatch(/No appeal draft was prepared/);
        expect(triage.nextStep).toMatch(/more than one reason code/);
      }
    }
  });

  it('a mix with no code from the appeal row gets no draft', () => {
    const triage = triage835('4', [['CO', '16', '50.00'], ['CO', '27', '50.00']]);
    expect(triage).toMatchObject({ verdict: 'coverage', mixed: true, draftAppeal: false });
    expect(triage.nextStep).toMatch(/No appeal draft was prepared/);
    // A code the table does not list is not an appeal code: it decides only when nothing listed applies.
    expect(triage835('4', [['CO', '18', '50.00'], ['CO', '999', '50.00']])).toMatchObject({ verdict: 'duplicate', mixed: true, draftAppeal: false });
    expect(triage835('4', [['CO', '999', '100.00']])).toMatchObject({ verdict: 'appeal_candidate', basis: 'unlisted_code', draftAppeal: true });
  });

  it('a takeback gets no draft whatever codes it carries', () => {
    expect(triage835('22', [['CO', '197', '-50.00'], ['CO', '18', '-50.00']])).toMatchObject({ verdict: 'takeback', draftAppeal: false });
  });

  it('a recorded mixed verdict reads back with the same draft flag and wording; a biller verdict drafts nothing', () => {
    const triage = triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: ['CO-16', 'CO-197'] });
    const stored = toStoredTriage(triage, 'era');
    expect(stored).toMatchObject({ verdict: 'correct_and_resend', draftAppeal: true, mixed: true });
    expect(triageFromStored(stored)).toMatchObject({ verdict: 'correct_and_resend', draftAppeal: true, nextStep: triage.nextStep });
    expect(triageFromStored({ ...stored, basis: 'manual', draftAppeal: false, note: 'set by hand' })).toMatchObject({ draftAppeal: false });
  });
});

describe('reason codes in the shapes the app stores them', () => {
  it('codes from the clearinghouse report are read the same with or without their group', () => {
    const report = (reason: string) => ({
      transactions: [{
        financialInformation: { totalActualProviderPaymentAmount: 0 },
        detailInfo: [{
          paymentInfo: [{
            patientName: { firstName: 'Rowan', lastName: 'Example', memberId: 'W1' },
            claimPaymentInfo: { patientControlNumber: 'CLM-SYN-2', claimStatusCode: '4', totalClaimChargeAmount: 100, claimPaymentAmount: 0, claimStatementPeriodStart: '20270104' },
            serviceLines: [{
              serviceDate: '20270104',
              servicePaymentInformation: { adjudicatedProcedureCode: '97530', lineItemChargeAmount: 100, lineItemProviderPaymentAmount: 0 },
              serviceAdjustments: [{ claimAdjustmentGroupCode: 'CO', adjustmentReasonCode1: reason, adjustmentAmount1: 100 }],
            }],
          }],
        }],
      }],
    });
    const verdictFor = (reason: string) => {
      const [line] = normalizeStedi835(report(reason)).lineItems;
      // Read whatever this path stores for the one adjustment, with or without its group.
      expect(line.adjustmentReasonCodes).toHaveLength(1);
      return triageDenial({ claimStatusCode: line.claimStatusCode, adjustmentReasonCodes: line.adjustmentReasonCodes }).verdict;
    };
    expect(verdictFor('18')).toBe('duplicate');
    expect(verdictFor('16')).toBe('correct_and_resend');
    expect(verdictFor('27')).toBe('coverage');
    expect(verdictFor('197')).toBe('appeal_candidate');

    // A bare code and a grouped code give the same verdict, whatever shape they arrive in.
    for (const codes of [['18'], ['CO-18'], [{ code: 'CO-18', description: 'x' }], [18]]) {
      expect(triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: codes }).verdict, JSON.stringify(codes)).toBe('duplicate');
    }
    expect(triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: ['2'] }).verdict).toBe('patient_responsibility');
    expect(triageDenial({ claimStatusCode: '1', adjustmentReasonCodes: ['45'] }).verdict).toBe('contractual');
  });

  it('normalizes, de-duplicates and drops what is not a code', () => {
    expect(normalizeReasonCodes(['co-197', 'CO-197', ' 16 ', '', null, 'see notes', { code: 'PR-2' }, { nope: 1 }])).toEqual([
      { code: 'CO-197', group: 'CO', reason: '197' },
      { code: '16', group: null, reason: '16' },
      { code: 'PR-2', group: 'PR', reason: '2' },
    ]);
    expect(normalizeReasonCodes('CO-197')).toEqual([]);
    expect(normalizeReasonCodes(undefined)).toEqual([]);
  });

  it('reads grouped codes out of a denial reason the remittance path wrote, and never a bare number', () => {
    expect(reasonCodesFromText('CO-197: Contractual Obligations: Precertification absent; PR-2: Patient Responsibility: Coinsurance amount')).toEqual(['CO-197', 'PR-2']);
    // A status check answers with claim status codes, a different list: 18 there is not "duplicate".
    expect(reasonCodesFromText('18: Entity acknowledges receipt')).toEqual([]);
    expect(reasonCodesFromText('Denied, see code 197')).toEqual([]);
    expect(reasonCodesFromText('medical necessity')).toEqual([]);
    expect(reasonCodesFromText(null)).toEqual([]);
  });
});

describe('the recorded verdict', () => {
  const duplicate = toStoredTriage(triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: ['CO-18'] }), 'era');
  const event = (eventType: string, metadata: unknown = null) => ({ eventType, metadata });

  it('keeps the verdict, the codes, the basis and the rules version', () => {
    expect(duplicate).toEqual({ verdict: 'duplicate', codes: ['CO-18'], draftAppeal: false, basis: 'reason_code', mixed: false, rulesVersion: DENIAL_TRIAGE_RULES_VERSION, source: 'era' });
  });

  it('is read back from the latest triage event', () => {
    const later = toStoredTriage(triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: ['CO-18', 'CO-197'] }), 'era');
    expect(storedTriageFromEvents([event('denied'), event('note_added', { triage: duplicate }), event('note_added', { triage: later })])).toEqual(later);
    expect(storedTriageFromEvents([event('denied'), event('note_added', { something: 'else' })])).toBeNull();
    expect(storedTriageFromEvents([])).toBeNull();
    expect(storedTriageFromEvents(null)).toBeNull();
  });

  it('is not carried past a reopen or a new submission', () => {
    expect(storedTriageFromEvents([event('note_added', { triage: duplicate }), event('reopened')])).toBeNull();
    expect(storedTriageFromEvents([event('note_added', { triage: duplicate }), event('submitted'), event('denied')])).toBeNull();
  });

  it('ignores a stored verdict it does not know', () => {
    expect(storedTriageFromEvents([event('note_added', { triage: { verdict: 'write_off_everything', codes: [] } })])).toBeNull();
    expect(storedTriageFromEvents([event('note_added', { triage: { verdict: 'duplicate' } })])).toBeNull();
  });
});

describe('wording', () => {
  it('suggests, and keeps to accuracy wording', () => {
    const everyVerdict = [
      triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: ['CO-18'] }),
      triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: ['PR-1'] }),
      triageDenial({ claimStatusCode: '1', adjustmentReasonCodes: ['CO-45'] }),
      triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: ['CO-16'] }),
      triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: ['CO-27'] }),
      triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: ['CO-197'] }),
      triageDenial({ claimStatusCode: '22', adjustmentReasonCodes: [] }),
    ];
    expect(new Set(everyVerdict.map((t) => t.verdict)).size).toBe(7);
    for (const t of everyVerdict) {
      expect(`${t.label} ${t.nextStep}`).not.toMatch(/optimi[sz]|maximi[sz]/i);
      expect(t.label.length).toBeGreaterThan(0);
      expect(t.nextStep.length).toBeGreaterThan(0);
    }
  });
});
