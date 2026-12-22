/**
 * Prior authorization pre-send check (services/priorAuthCheck.ts).
 * Pure functions; synthetic values only.
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_FOLLOW_UP_INTERVAL_DAYS,
  addDays,
  checkPriorAuthRequest,
  daysBetween,
  followUpIntervalFor,
  matchRequirement,
  type CheckInput,
  type RequirementRule,
} from '../services/priorAuthCheck';

const TODAY = '2027-03-10';

const rule = (overrides: Partial<RequirementRule> = {}): RequirementRule => ({
  id: 1,
  insuranceId: null,
  payerName: 'Synthetic Health',
  cptCode: null,
  authRequired: 'yes',
  visitThreshold: null,
  requiredDocuments: ['Plan of care', 'Initial evaluation'],
  submissionMethod: 'portal',
  portalUrl: 'https://portal.example.test',
  phone: null,
  reviewOrganization: null,
  typicalTurnaroundDays: 5,
  followUpIntervalDays: null,
  notes: null,
  lastVerifiedDate: '2027-02-01',
  ...overrides,
});

const input = (overrides: Partial<CheckInput> = {}): CheckInput => ({
  today: TODAY,
  request: {
    id: 9,
    cptCode: '97530',
    diagnosisCode: 'F82',
    requestedUnits: 24,
    requestedStartDate: '2027-04-01',
    requestedEndDate: '2027-06-30',
    attachedDocuments: ['Plan of care', 'Initial evaluation'],
    hasLetter: true,
  },
  patient: { firstName: 'Test', lastName: 'Patient', dateOfBirth: '2018-05-05', memberId: 'M123', payerName: 'Synthetic Health' },
  practice: { name: 'Synthetic Therapy', npi: '1234567893', taxId: '00-0000000', address: '1 Test St', phone: '555-0100' },
  rule: rule(),
  activeAuthorizations: [],
  openRequests: [],
  ...overrides,
});

const codes = (result: { findings: Array<{ code: string }> }) => result.findings.map((f) => f.code);

describe('checkPriorAuthRequest', () => {
  it('a complete request with a current rule is ready and has no findings', () => {
    const result = checkPriorAuthRequest(input());
    expect(result.ready).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it('missing member, provider and service details block sending', () => {
    const base = input();
    const result = checkPriorAuthRequest({
      ...base,
      patient: { ...base.patient, memberId: ' ', dateOfBirth: null },
      practice: { ...base.practice, npi: null },
      request: { ...base.request, cptCode: '', requestedUnits: 0, requestedStartDate: null },
    });
    expect(result.ready).toBe(false);
    expect(codes(result)).toEqual(
      expect.arrayContaining(['member_id_missing', 'patient_dob_missing', 'npi_missing', 'cpt_missing', 'units_invalid', 'start_date_missing']),
    );
    for (const code of ['member_id_missing', 'npi_missing', 'cpt_missing']) {
      expect(result.findings.find((f) => f.code === code)?.severity).toBe('blocker');
    }
  });

  it('a document the payer asks for that is not ready blocks sending; matching ignores case and punctuation', () => {
    const base = input();
    const missing = checkPriorAuthRequest({ ...base, request: { ...base.request, attachedDocuments: ['plan-of-care'] } });
    expect(missing.ready).toBe(false);
    const blockers = missing.findings.filter((f) => f.code === 'document_missing');
    expect(blockers).toHaveLength(1);
    expect(blockers[0].message).toContain('Initial evaluation');
  });

  it('no rule on file is a warning that says so, never a statement that no authorization is needed', () => {
    const result = checkPriorAuthRequest(input({ rule: null }));
    expect(result.ready).toBe(true);
    const finding = result.findings.find((f) => f.code === 'no_rule_on_file');
    expect(finding?.severity).toBe('warning');
    expect(finding?.message).toMatch(/No requirements are on file/);
    expect(codes(result)).not.toContain('rule_says_not_required');
  });

  it('a rule saying no authorization is needed is reported as the practice’s own record', () => {
    const result = checkPriorAuthRequest(input({ rule: rule({ authRequired: 'no', requiredDocuments: [] }) }));
    const finding = result.findings.find((f) => f.code === 'rule_says_not_required');
    expect(finding?.severity).toBe('info');
    expect(finding?.message).toMatch(/^Your record for Synthetic Health/);
  });

  it('flags a rule that was never confirmed or was confirmed more than 180 days ago', () => {
    expect(codes(checkPriorAuthRequest(input({ rule: rule({ lastVerifiedDate: null }) })))).toContain('rule_never_verified');
    expect(codes(checkPriorAuthRequest(input({ rule: rule({ lastVerifiedDate: '2026-09-10' }) })))).toContain('rule_stale');
    expect(codes(checkPriorAuthRequest(input({ rule: rule({ lastVerifiedDate: '2026-09-12' }) })))).not.toContain('rule_stale');
  });

  it('warns on reversed dates, a start date in the past, and too little lead time', () => {
    const base = input();
    const reversed = checkPriorAuthRequest({ ...base, request: { ...base.request, requestedStartDate: '2027-06-30', requestedEndDate: '2027-04-01' } });
    expect(reversed.ready).toBe(false);
    expect(codes(reversed)).toContain('dates_reversed');

    const past = checkPriorAuthRequest({ ...base, request: { ...base.request, requestedStartDate: '2027-03-01' } });
    expect(past.findings.find((f) => f.code === 'start_in_past')?.severity).toBe('warning');

    const soon = checkPriorAuthRequest({ ...base, request: { ...base.request, requestedStartDate: '2027-03-12' } });
    expect(codes(soon)).toContain('short_lead_time');
    const enough = checkPriorAuthRequest({ ...base, request: { ...base.request, requestedStartDate: '2027-03-15' } });
    expect(codes(enough)).not.toContain('short_lead_time');
  });

  it('warns when an active authorization for the same code overlaps, and when another open request exists', () => {
    const overlapping = checkPriorAuthRequest(
      input({ activeAuthorizations: [{ cptCode: '97530', startDate: '2027-01-01', endDate: '2027-04-15', authorizationNumber: 'A-1' }] }),
    );
    expect(codes(overlapping)).toContain('overlaps_active_auth');
    const otherCode = checkPriorAuthRequest(
      input({ activeAuthorizations: [{ cptCode: '97110', startDate: '2027-01-01', endDate: '2027-04-15', authorizationNumber: 'A-2' }] }),
    );
    expect(codes(otherCode)).not.toContain('overlaps_active_auth');

    const duplicate = checkPriorAuthRequest(input({ openRequests: [{ id: 9, cptCode: '97530', status: 'draft' }, { id: 12, cptCode: '97530', status: 'submitted' }] }));
    expect(codes(duplicate)).toContain('open_request_exists');
    const onlyItself = checkPriorAuthRequest(input({ openRequests: [{ id: 9, cptCode: '97530', status: 'draft' }] }));
    expect(codes(onlyItself)).not.toContain('open_request_exists');
  });

  it('a missing letter is a warning, not a blocker', () => {
    const base = input();
    const result = checkPriorAuthRequest({ ...base, request: { ...base.request, hasLetter: false } });
    expect(result.ready).toBe(true);
    expect(result.findings.find((f) => f.code === 'letter_missing')?.severity).toBe('warning');
  });
});

describe('matchRequirement', () => {
  const rules = [
    rule({ id: 1, payerName: 'Synthetic Health', cptCode: null }),
    rule({ id: 2, payerName: 'synthetic  health.', cptCode: '97530' }),
    rule({ id: 3, payerName: 'Other Plan', cptCode: null, insuranceId: 44 }),
  ];

  it('prefers the rule for the exact code over the payer-wide rule', () => {
    expect(matchRequirement(rules, { payerName: 'Synthetic Health', cptCode: '97530' })?.id).toBe(2);
    expect(matchRequirement(rules, { payerName: 'SYNTHETIC HEALTH', cptCode: '97110' })?.id).toBe(1);
  });

  it('matches by payer directory id when the names differ, and returns null for an unknown payer', () => {
    expect(matchRequirement(rules, { insuranceId: 44, payerName: 'Renamed Plan', cptCode: '97110' })?.id).toBe(3);
    expect(matchRequirement(rules, { payerName: 'Nobody', cptCode: '97110' })).toBeNull();
    expect(matchRequirement(rules, { payerName: null, cptCode: '97110' })).toBeNull();
  });

  it('among equal rules the most recently confirmed wins', () => {
    const pair = [rule({ id: 5, lastVerifiedDate: '2026-01-01' }), rule({ id: 6, lastVerifiedDate: '2027-01-01' })];
    expect(matchRequirement(pair, { payerName: 'Synthetic Health', cptCode: '97530' })?.id).toBe(6);
  });
});

describe('dates and follow-up interval', () => {
  it('adds and counts days across month and year ends', () => {
    expect(addDays('2026-12-30', 5)).toBe('2027-01-04');
    expect(daysBetween('2027-02-27', '2027-03-01')).toBe(2);
    expect(daysBetween('2027-03-01', '2027-02-27')).toBe(-2);
  });

  it('uses the rule interval when set, otherwise the default', () => {
    expect(followUpIntervalFor(rule({ followUpIntervalDays: 3 }))).toBe(3);
    expect(followUpIntervalFor(rule({ followUpIntervalDays: null }))).toBe(DEFAULT_FOLLOW_UP_INTERVAL_DAYS);
    expect(followUpIntervalFor(null)).toBe(DEFAULT_FOLLOW_UP_INTERVAL_DAYS);
  });
});
