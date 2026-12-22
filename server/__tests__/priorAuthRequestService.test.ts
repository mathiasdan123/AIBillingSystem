/**
 * Prior authorization request service (services/priorAuthRequestService.ts):
 * practice scoping, the rules for each step (draft → sent → decided), and
 * that clinical text is encrypted before it is stored.
 *
 * The database is a stand-in that answers each query from a per-table queue
 * and records what was written. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.PHI_ENCRYPTION_KEY = 'ab'.repeat(32);

const { state, mockStorage } = vi.hoisted(() => ({
  state: {
    names: new Map<any, string>(),
    results: new Map<string, any[][]>(),
    writes: [] as Array<{ op: string; table: string; values?: any; set?: any }>,
  },
  mockStorage: { getPatient: vi.fn(), getPractice: vi.fn(), getInsurance: vi.fn(), getCptCodes: vi.fn(), getIcd10Codes: vi.fn() },
}));

vi.mock('../db', () => {
  function chain(op: string, table?: any) {
    let key = '';
    const record: any = { op, table: '' };
    const setTable = (t: any) => {
      record.table = state.names.get(t) ?? 'unknown';
      key = `${op}:${record.table}`;
      if (op !== 'select') state.writes.push(record);
    };
    if (table) setTable(table);
    const self: any = {
      from: (t: any) => (setTable(t), self),
      where: () => self,
      orderBy: () => self,
      returning: () => self,
      values: (v: any) => ((record.values = v), self),
      set: (v: any) => ((record.set = v), self),
      then: (resolve: any, reject: any) => {
        const queue = state.results.get(key);
        const result = queue && queue.length > 0 ? queue.shift()! : [];
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return self;
  }
  const db: any = {
    select: () => chain('select'),
    insert: (t: any) => chain('insert', t),
    update: (t: any) => chain('update', t),
    delete: (t: any) => chain('delete', t),
    transaction: async (fn: any) => fn(db),
  };
  return { db, getDb: async () => db };
});
vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { priorAuthRequirements, priorAuthRequests, priorAuthRequestEvents, treatmentAuthorizations, patients } from '@shared/schema';
import {
  PriorAuthError,
  createRequest,
  createRequirement,
  getFollowUpQueue,
  markSubmitted,
  recordDecision,
  recordFollowUp,
  todayIso,
  updateRequest,
} from '../services/priorAuthRequestService';
import { addDays } from '../services/priorAuthCheck';
import { decryptField } from '../services/phiEncryptionService';

state.names.set(priorAuthRequirements, 'requirements');
state.names.set(priorAuthRequests, 'requests');
state.names.set(priorAuthRequestEvents, 'events');
state.names.set(treatmentAuthorizations, 'authorizations');
state.names.set(patients, 'patients');

const OWN = 22;
const OTHER = 11;
const TODAY = todayIso();

const queue = (key: string, ...results: any[][]) => state.results.set(key, [...(state.results.get(key) ?? []), ...results]);
const writesTo = (op: string, table: string) => state.writes.filter((w) => w.op === op && w.table === table);

const requestRow = (overrides: Record<string, any> = {}) => ({
  id: 9,
  practiceId: OWN,
  patientId: 5,
  insuranceId: null,
  payerName: 'Synthetic Health',
  cptCode: '97530',
  diagnosisCode: 'F82',
  requestedUnits: 24,
  requestedStartDate: addDays(TODAY, 30),
  requestedEndDate: addDays(TODAY, 120),
  frequency: null,
  status: 'draft',
  attachedDocuments: ['Plan of care'],
  letterEnc: { ciphertext: 'x', iv: 'y', tag: 'z' },
  submissionMethod: null,
  submittedDate: null,
  payerReferenceNumber: null,
  nextFollowUpDate: null,
  lastFollowUpDate: null,
  followUpCount: 0,
  decisionDate: null,
  deniedReason: null,
  treatmentAuthorizationId: null,
  createdBy: 'u1',
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

const ruleRow = (overrides: Record<string, any> = {}) => ({
  id: 1, practiceId: OWN, insuranceId: null, payerName: 'Synthetic Health', cptCode: null, authRequired: 'yes', visitThreshold: null,
  requiredDocuments: ['Plan of care'], submissionMethod: 'portal', portalUrl: null, phone: null, reviewOrganization: null,
  typicalTurnaroundDays: null, followUpIntervalDays: 3, notes: null, lastVerifiedDate: TODAY, ...overrides,
});

const expectError = async (promise: Promise<unknown>, status: number, message?: RegExp) => {
  const error = await promise.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(PriorAuthError);
  expect((error as PriorAuthError).status).toBe(status);
  if (message) expect((error as PriorAuthError).message).toMatch(message);
  return error as PriorAuthError;
};

beforeEach(() => {
  state.results.clear();
  state.writes.length = 0;
  for (const fn of Object.values(mockStorage)) fn.mockReset();
  mockStorage.getPatient.mockImplementation(async (id: number) =>
    id === 5
      ? { id: 5, practiceId: OWN, firstName: 'Test', lastName: 'Patient', dateOfBirth: '2018-05-05', insuranceId: 'M123', insuranceProvider: 'Synthetic Health' }
      : id === 80
        ? { id: 80, practiceId: OTHER, firstName: 'Other', lastName: 'Person' }
        : undefined,
  );
  mockStorage.getPractice.mockResolvedValue({ id: OWN, name: 'Synthetic Therapy', npi: '1234567893', taxId: '00-0000000', address: '1 Test St', phone: '555-0100' });
  mockStorage.getInsurance.mockImplementation(async (id: number) => (id === 7 ? { id: 7, name: 'Synthetic Health' } : undefined));
});

describe('createRequest', () => {
  const body = { patientId: 5, cptCode: '97530', diagnosisCode: 'f82', requestedUnits: '24', letter: 'Synthetic clinical letter.' };

  it("refuses a patient of another practice exactly like one that does not exist, and writes nothing", async () => {
    const theirs = await expectError(createRequest(OWN, 'u1', { ...body, patientId: 80 }), 404);
    const missing = await expectError(createRequest(OWN, 'u1', { ...body, patientId: 999 }), 404);
    expect(theirs.message).toBe(missing.message);
    expect(state.writes).toEqual([]);
  });

  it('stores the request as a draft in the caller’s practice, with the letter encrypted and never in plain text', async () => {
    queue('insert:requests', [requestRow()]);
    const view = await createRequest(OWN, 'u1', { ...body, practiceId: OTHER, status: 'approved', treatmentAuthorizationId: 3 });
    const [insert] = writesTo('insert', 'requests');
    expect(insert.values).toMatchObject({ practiceId: OWN, patientId: 5, status: 'draft', cptCode: '97530', diagnosisCode: 'F82', requestedUnits: 24, payerName: 'Synthetic Health', createdBy: 'u1' });
    expect(insert.values.treatmentAuthorizationId).toBeUndefined();
    expect(JSON.stringify(insert.values)).not.toContain('Synthetic clinical letter.');
    expect(decryptField(insert.values.letterEnc)).toBe('Synthetic clinical letter.');
    expect(writesTo('insert', 'events')[0].values).toMatchObject({ requestId: 9, practiceId: OWN, eventType: 'created' });
    expect(view).not.toHaveProperty('letterEnc');
    expect(view.patientName).toBe('Test Patient');
  });

  it('rejects bad input before touching the database', async () => {
    await expectError(createRequest(OWN, 'u1', { ...body, requestedUnits: 0 }), 400, /requestedUnits/);
    await expectError(createRequest(OWN, 'u1', { ...body, requestedStartDate: '04/01/2027' }), 400, /YYYY-MM-DD/);
    await expectError(createRequest(OWN, 'u1', { ...body, cptCode: ' ' }), 400, /cptCode/);
    await expectError(createRequest(OWN, 'u1', { ...body, insuranceId: 99 }), 404, /Insurance/);
    expect(state.writes).toEqual([]);
  });
});

describe('updateRequest', () => {
  it('after sending, only the documents and letter can change', async () => {
    queue('select:requests', [requestRow({ status: 'submitted' })], [requestRow({ status: 'submitted' })]);
    await expectError(updateRequest(9, OWN, { cptCode: '97110' }), 409, /Only its documents and letter/);
    expect(writesTo('update', 'requests')).toEqual([]);

    queue('update:requests', [requestRow({ status: 'submitted' })]);
    queue('select:patients', [{ id: 5, firstName: 'Test', lastName: 'Patient' }]);
    await updateRequest(9, OWN, { attachedDocuments: ['Plan of care', 'plan of care', 'Progress note'] });
    expect(writesTo('update', 'requests')[0].set.attachedDocuments).toEqual(['Plan of care', 'Progress note']);
  });

  it('a decided request cannot be changed, and one the query does not return is not found', async () => {
    queue('select:requests', [requestRow({ status: 'approved' })]);
    await expectError(updateRequest(9, OWN, { attachedDocuments: [] }), 409);
    await expectError(updateRequest(9, OWN, { attachedDocuments: [] }), 404);
  });
});

describe('markSubmitted', () => {
  const primeCheck = (row: any, rules: any[]) => {
    queue('select:requests', [row], [row], []); // loadRow, runCheck loadRow, open requests
    queue('select:requirements', rules);
    queue('select:authorizations', []);
  };

  it('refuses while the pre-send check has blockers and says which', async () => {
    primeCheck(requestRow({ attachedDocuments: [] }), [ruleRow()]);
    const error = await expectError(markSubmitted(9, OWN, 'u1', { submissionMethod: 'portal' }), 409, /not ready/);
    expect((error.details as any).findings.map((f: any) => f.code)).toEqual(['document_missing']);
    expect(writesTo('update', 'requests')).toEqual([]);
  });

  it('records the send and sets the first follow-up from the payer rule interval', async () => {
    primeCheck(requestRow(), [ruleRow({ followUpIntervalDays: 3 })]);
    queue('update:requests', [requestRow({ status: 'submitted' })]);
    queue('select:patients', [{ id: 5, firstName: 'Test', lastName: 'Patient' }]);
    await markSubmitted(9, OWN, 'u1', { payerReferenceNumber: ' REF-1 ', note: 'Uploaded to the portal.' });
    const [update] = writesTo('update', 'requests');
    expect(update.set).toMatchObject({ status: 'submitted', submissionMethod: 'portal', submittedDate: TODAY, nextFollowUpDate: addDays(TODAY, 3), payerReferenceNumber: 'REF-1' });
    const [event] = writesTo('insert', 'events');
    expect(event.values).toMatchObject({ eventType: 'submitted', contactMethod: 'portal', createdBy: 'u1' });
    expect(decryptField(event.values.noteEnc)).toBe('Uploaded to the portal.');
  });

  it('uses the default interval with no rule, and needs a method when the rule gives none', async () => {
    primeCheck(requestRow(), []);
    await expectError(markSubmitted(9, OWN, 'u1', {}), 400, /submissionMethod/);

    primeCheck(requestRow(), []);
    queue('update:requests', [requestRow({ status: 'submitted' })]);
    await markSubmitted(9, OWN, 'u1', { submissionMethod: 'phone' });
    expect(writesTo('update', 'requests')[0].set.nextFollowUpDate).toBe(addDays(TODAY, 5));
  });

  it('refuses a send date in the future and a request that is not a draft', async () => {
    primeCheck(requestRow(), []);
    await expectError(markSubmitted(9, OWN, 'u1', { submissionMethod: 'portal', submittedDate: addDays(TODAY, 1) }), 400, /future/);
    queue('select:requests', [requestRow({ status: 'submitted' })]);
    await expectError(markSubmitted(9, OWN, 'u1', { submissionMethod: 'portal' }), 409, /Only a draft/);
    expect(writesTo('update', 'requests')).toEqual([]);
  });
});

describe('recordFollowUp', () => {
  it('needs a note and a request that is waiting on the payer', async () => {
    queue('select:requests', [requestRow({ status: 'submitted' })]);
    await expectError(recordFollowUp(9, OWN, 'u1', { note: '  ' }), 400, /note is required/);
    queue('select:requests', [requestRow({ status: 'draft' })]);
    await expectError(recordFollowUp(9, OWN, 'u1', { note: 'Called.' }), 409);
    expect(state.writes).toEqual([]);
  });

  it('counts the contact, moves the next follow-up, and marks when the payer asked for more', async () => {
    queue('select:requests', [requestRow({ status: 'submitted', followUpCount: 2 })]);
    queue('select:requirements', [ruleRow({ followUpIntervalDays: 4 })]);
    queue('update:requests', [requestRow({ status: 'pending_info' })]);
    await recordFollowUp(9, OWN, 'u1', { note: 'Rep asked for the evaluation.', outcome: 'info_requested', contactMethod: 'phone' });
    expect(writesTo('update', 'requests')[0].set).toMatchObject({ status: 'pending_info', followUpCount: 3, lastFollowUpDate: TODAY, nextFollowUpDate: addDays(TODAY, 4) });
    const [event] = writesTo('insert', 'events');
    expect(event.values).toMatchObject({ eventType: 'info_requested', contactMethod: 'phone' });
    expect(JSON.stringify(event.values)).not.toContain('Rep asked');
  });

  it('refuses a next follow-up date in the past', async () => {
    queue('select:requests', [requestRow({ status: 'submitted' })]);
    await expectError(recordFollowUp(9, OWN, 'u1', { note: 'Called.', nextFollowUpDate: addDays(TODAY, -1) }), 400, /past/);
  });
});

describe('recordDecision', () => {
  it('an approval creates an active tracked authorization in the same practice and links it', async () => {
    queue('select:requests', [requestRow({ status: 'submitted', submittedDate: addDays(TODAY, -6) })]);
    queue('insert:authorizations', [{ id: 77 }]);
    queue('update:requests', [requestRow({ status: 'approved', treatmentAuthorizationId: 77 })]);
    await recordDecision(9, OWN, 'u1', { decision: 'approved', authorizationNumber: 'AUTH-9', authorizedUnits: 20, practiceId: OTHER });
    expect(writesTo('insert', 'authorizations')[0].values).toMatchObject({
      practiceId: OWN, patientId: 5, authorizationNumber: 'AUTH-9', authorizedUnits: 20, usedUnits: 0, status: 'active',
      cptCode: '97530', diagnosisCode: 'F82', startDate: addDays(TODAY, 30), endDate: addDays(TODAY, 120), approvedDate: TODAY, requestedDate: addDays(TODAY, -6),
    });
    expect(writesTo('update', 'requests')[0].set).toMatchObject({ status: 'approved', decisionDate: TODAY, treatmentAuthorizationId: 77, nextFollowUpDate: null });
    expect(writesTo('insert', 'events')[0].values.eventType).toBe('approved');
  });

  it('an approval needs an authorization number; a denial needs the reason and creates no authorization', async () => {
    queue('select:requests', [requestRow({ status: 'submitted' })], [requestRow({ status: 'submitted' })], [requestRow({ status: 'submitted' })]);
    await expectError(recordDecision(9, OWN, 'u1', { decision: 'approved' }), 400, /authorizationNumber/);
    await expectError(recordDecision(9, OWN, 'u1', { decision: 'denied' }), 400, /deniedReason/);
    queue('update:requests', [requestRow({ status: 'denied' })]);
    await recordDecision(9, OWN, 'u1', { decision: 'denied', deniedReason: 'Not medically necessary per reviewer.' });
    expect(writesTo('insert', 'authorizations')).toEqual([]);
    expect(writesTo('update', 'requests')[0].set).toMatchObject({ status: 'denied', deniedReason: 'Not medically necessary per reviewer.', treatmentAuthorizationId: null });
  });

  it('a draft can only be withdrawn, and a decided request cannot be decided again', async () => {
    queue('select:requests', [requestRow({ status: 'draft' })], [requestRow({ status: 'approved' })], [requestRow({ status: 'draft' })]);
    await expectError(recordDecision(9, OWN, 'u1', { decision: 'approved', authorizationNumber: 'A' }), 409, /draft/);
    await expectError(recordDecision(9, OWN, 'u1', { decision: 'denied', deniedReason: 'x' }), 409, /already recorded/);
    queue('update:requests', [requestRow({ status: 'withdrawn' })]);
    await recordDecision(9, OWN, 'u1', { decision: 'withdrawn' });
    expect(writesTo('update', 'requests')[0].set.status).toBe('withdrawn');
  });

  it('if the request changed underneath, nothing is kept', async () => {
    queue('select:requests', [requestRow({ status: 'submitted' })]);
    queue('insert:authorizations', [{ id: 77 }]);
    queue('update:requests', []); // the guarded update matched no row
    await expectError(recordDecision(9, OWN, 'u1', { decision: 'approved', authorizationNumber: 'AUTH-9' }), 409, /already recorded/);
    expect(writesTo('insert', 'events')).toEqual([]);
  });
});

describe('getFollowUpQueue', () => {
  it('puts requests with no follow-up date first, then most overdue; dueOnly drops those not yet due; no letter is returned', async () => {
    const rows = [
      requestRow({ id: 1, status: 'submitted', nextFollowUpDate: addDays(TODAY, 2) }),
      requestRow({ id: 2, status: 'submitted', nextFollowUpDate: addDays(TODAY, -3) }),
      requestRow({ id: 3, status: 'pending_info', nextFollowUpDate: TODAY }),
      requestRow({ id: 4, status: 'submitted', nextFollowUpDate: null }),
    ];
    queue('select:requests', rows, rows);
    queue('select:patients', [{ id: 5, firstName: 'Test', lastName: 'Patient' }], [{ id: 5, firstName: 'Test', lastName: 'Patient' }]);
    const all = await getFollowUpQueue(OWN, { today: TODAY });
    expect(all.map((r) => [r.id, r.daysOverdue])).toEqual([[4, null], [2, 3], [3, 0], [1, -2]]);
    const due = await getFollowUpQueue(OWN, { today: TODAY, dueOnly: true });
    expect(due.map((r) => r.id)).toEqual([4, 2, 3]);
    for (const view of all) {
      expect(view).not.toHaveProperty('letterEnc');
      expect(view).not.toHaveProperty('letter');
      expect(view.hasLetter).toBe(true);
    }
  });
});

describe('createRequirement', () => {
  it('accepts only web addresses for the portal link and known values for the choices', async () => {
    await expectError(createRequirement(OWN, 'u1', { payerName: 'Synthetic Health', portalUrl: 'javascript:alert(1)' }), 400, /portalUrl/);
    await expectError(createRequirement(OWN, 'u1', { payerName: 'Synthetic Health', authRequired: 'maybe' }), 400, /authRequired/);
    await expectError(createRequirement(OWN, 'u1', { payerName: '  ' }), 400, /payerName/);
    expect(state.writes).toEqual([]);
  });

  it('stores the rule in the caller’s practice with cleaned values', async () => {
    queue('insert:requirements', [ruleRow()]);
    await createRequirement(OWN, 'u1', { payerName: ' Synthetic Health ', cptCode: '97530 ', practiceId: OTHER, requiredDocuments: ['Plan of care', '', 'plan of care'], portalUrl: 'https://portal.example.test' });
    expect(writesTo('insert', 'requirements')[0].values).toMatchObject({
      practiceId: OWN, payerName: 'Synthetic Health', cptCode: '97530', authRequired: 'unknown', requiredDocuments: ['Plan of care'], portalUrl: 'https://portal.example.test', createdBy: 'u1',
    });
  });
});
