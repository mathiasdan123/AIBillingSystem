/**
 * Takebacks on remittances: an 835 line with claim status 22 reverses an
 * earlier payment. The posting paths record the money; this step writes the
 * note on the claim timeline and opens the work-queue task. It posts
 * nothing, changes no claim status, and is safe to run twice.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const H = vi.hoisted(() => ({
  state: {
    claim: null as any,
    events: [] as any[],
    tasks: [] as any[],
    inserts: [] as any[],
    failEventWrite: false,
    failTaskInsert: false,
  },
  getClaim: vi.fn(),
  getClaimEvents: vi.fn(),
  createClaimEvent: vi.fn(),
  updateClaim: vi.fn(),
}));

vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../storage', () => ({
  storage: { getClaim: H.getClaim, getClaimEvents: H.getClaimEvents, createClaimEvent: H.createClaimEvent, updateClaim: H.updateClaim },
}));
// The denial service is imported for its line readers only; its pipeline is never reached from here.
vi.mock('../services/denialPipelineService', () => ({ processDeniedClaim: vi.fn() }));
vi.mock('../db', () => {
  const select = () => {
    const chain: any = {};
    chain.from = () => chain;
    chain.where = () => chain;
    chain.then = (resolve: any, reject: any) => Promise.resolve(H.state.tasks).then(resolve, reject);
    return chain;
  };
  return {
    db: {
      select,
      insert: () => ({
        values: (values: any) => {
          if (H.state.failTaskInsert) return Promise.reject(new Error('insert failed'));
          H.state.inserts.push(values);
          H.state.tasks.push({ id: 900 + H.state.inserts.length, status: values.status });
          return Promise.resolve([]);
        },
      }),
      update: () => {
        throw new Error('the takeback step must not update anything');
      },
    },
  };
});

import {
  applyPendingTakebacks,
  applyRemittanceTakeback,
  isReversalRemittanceLine,
  takebackAmount,
  TAKEBACK_FOLLOW_UP_TYPE,
} from '../services/eraTakebackService';
import { latestTakebackFromEvents, storedTakebackFromEvent } from '../services/takebackRecord';
import { POSTING_CONFIRMED_MARKER } from '../services/eraDenialService';

const REVERSAL_LINE = (extra: Record<string, unknown> = {}) => ({
  id: 41,
  claimId: 73,
  status: 'matched',
  cptCode: '97530',
  chargedAmount: '-250.00',
  paidAmount: '-160.00',
  adjustmentAmount: '-90.00',
  claimStatusCode: '22',
  adjustmentReasonCodes: [{ code: 'CO-45', description: 'Contractual Obligations: Charge exceeds fee schedule' }],
  remarkCodes: [{ code: 'N130', description: 'N130' }],
  autoPostedAt: new Date('2026-12-01T10:00:00Z'),
  denialAppliedAt: null,
  denialError: POSTING_CONFIRMED_MARKER,
  ...extra,
});
const OPTS = { remittanceId: 500, payerName: 'Sample Payer', checkNumber: 'EFT-9', postedBy: 'biller-1', remittanceDate: '2026-12-01' };
const apply = (line: any = REVERSAL_LINE(), practiceId = 1, claimId = 73) => applyRemittanceTakeback(practiceId, claimId, line, OPTS);

beforeEach(() => {
  vi.clearAllMocks();
  H.state.claim = { id: 73, practiceId: 1, claimNumber: 'CLM-73', status: 'paid', totalAmount: '250.00', paidAmount: '0.00' };
  H.state.events = [];
  H.state.tasks = [];
  H.state.inserts = [];
  H.state.failEventWrite = false;
  H.state.failTaskInsert = false;
  H.getClaim.mockImplementation(async () => H.state.claim);
  H.getClaimEvents.mockImplementation(async () => H.state.events);
  H.createClaimEvent.mockImplementation(async (event: any) => {
    if (H.state.failEventWrite) throw new Error('event write failed');
    H.state.events.push(event);
    return event;
  });
});

describe('reading a remittance line', () => {
  it('is a reversal only when the payer said so in the claim status', () => {
    expect(isReversalRemittanceLine({ claimStatusCode: '22' })).toBe(true);
    expect(isReversalRemittanceLine({ claimStatusCode: ' 22 ' })).toBe(true);
    for (const code of ['1', '2', '3', '4', '', null, undefined, '220', '2']) {
      expect(isReversalRemittanceLine({ claimStatusCode: code as any }), String(code)).toBe(false);
    }
    // A negative amount alone is not a reversal.
    expect(isReversalRemittanceLine({ claimStatusCode: '1', paidAmount: '-10.00' })).toBe(false);
  });

  it('reads the amount taken back as a positive figure, and nothing as zero', () => {
    expect(takebackAmount({ paidAmount: '-160.00' })).toBe(160);
    expect(takebackAmount({ paidAmount: -0.1 - 0.2 })).toBe(0.3);
    expect(takebackAmount({ paidAmount: '160.00' })).toBe(0);
    expect(takebackAmount({ paidAmount: '0' })).toBe(0);
    expect(takebackAmount({ paidAmount: null })).toBe(0);
    expect(takebackAmount({ paidAmount: 'n/a' })).toBe(0);
  });
});

describe('applyRemittanceTakeback', () => {
  it('writes the note and opens one task', async () => {
    const result = await apply();
    expect(result).toMatchObject({ claimId: 73, amount: 160, noteRecorded: true, alreadyRecorded: false, followUpCreated: true });
    expect(result.error).toBeUndefined();

    expect(H.createClaimEvent).toHaveBeenCalledTimes(1);
    const event = H.createClaimEvent.mock.calls[0][0];
    expect(event).toMatchObject({ claimId: 73, practiceId: 1, eventType: 'note_added', createdBy: 'biller-1' });
    expect(event.summary).toBe(
      'Takeback: Sample Payer on 2026-12-01 (check/EFT EFT-9) reversed $160.00 on line 97530. Reason: CO-45: Contractual Obligations: Charge exceeds fee schedule',
    );
    expect(event.metadata).toMatchObject({
      source: 'era',
      remittanceId: 500,
      remittanceLineItemId: 41,
      claimStatusCode: '22',
      adjustmentReasonCodes: ['CO-45'],
      remarkCodes: ['N130'],
      takeback: { amount: 160, remittanceId: 500, remittanceLineItemId: 41, date: '2026-12-01', codes: ['CO-45'] },
    });
    // Not a denial verdict: nothing here should read as one on the claim.
    expect(event.metadata.triage).toBeUndefined();

    expect(H.state.inserts).toHaveLength(1);
    const task = H.state.inserts[0];
    expect(task).toMatchObject({ claimId: 73, practiceId: 1, followUpType: TAKEBACK_FOLLOW_UP_TYPE, status: 'pending', priority: 'urgent' });
    expect(task.notes).toContain('Claim CLM-73: Sample Payer on 2026-12-01 (check/EFT EFT-9) took back $160.00.');
    expect(task.notes).toContain('If the original payment was correct, dispute the takeback with the payer.');
    // The task day is a calendar day, 14 days out, stored at UTC midnight.
    expect(task.dueDate.toISOString()).toMatch(/T00:00:00\.000Z$/);
    const days = Math.round((task.dueDate.getTime() - Date.now()) / 86_400_000);
    expect(days === 13 || days === 14).toBe(true);
  });

  it('posts no money and leaves the claim as it is', async () => {
    await apply();
    expect(H.updateClaim).not.toHaveBeenCalled();
  });

  it.each([
    [160, 'urgent'],
    [100, 'urgent'],
    [99.99, 'high'],
    [50, 'high'],
    [20, 'medium'],
    [19.99, 'low'],
  ])('sets the task priority by the amount (%s -> %s)', async (amount, priority) => {
    await apply(REVERSAL_LINE({ paidAmount: String(-amount) }));
    expect(H.state.inserts[0].priority).toBe(priority);
  });

  it('does nothing for a line that is not a reversal', async () => {
    for (const code of ['1', '4', null]) {
      const result = await apply(REVERSAL_LINE({ claimStatusCode: code }));
      expect(result.skippedReason).toBe('not_reversal');
    }
    expect(H.getClaim).not.toHaveBeenCalled();
    expect(H.createClaimEvent).not.toHaveBeenCalled();
    expect(H.state.inserts).toHaveLength(0);
  });

  it("writes nothing on a claim that is not the practice's own", async () => {
    const result = await apply(REVERSAL_LINE(), 2);
    expect(result.skippedReason).toBe('claim_not_found');
    expect(H.getClaimEvents).not.toHaveBeenCalled();
    expect(H.createClaimEvent).not.toHaveBeenCalled();
    expect(H.state.inserts).toHaveLength(0);
  });

  it('writes nothing when the claim does not exist', async () => {
    H.state.claim = null;
    expect((await apply()).skippedReason).toBe('claim_not_found');
    expect(H.createClaimEvent).not.toHaveBeenCalled();
    expect(H.state.inserts).toHaveLength(0);
  });

  it('reads the events of the practice it was given', async () => {
    await apply();
    expect(H.getClaimEvents).toHaveBeenCalledWith(1, 73);
  });

  it('is a no-op the second time for the same line', async () => {
    await apply();
    const second = await apply();
    expect(second).toMatchObject({ noteRecorded: false, alreadyRecorded: true, followUpCreated: false });
    expect(H.createClaimEvent).toHaveBeenCalledTimes(1);
    expect(H.state.inserts).toHaveLength(1);
  });

  it('does not reopen a task the biller has closed when the same line is seen again', async () => {
    await apply();
    H.state.tasks[0].status = 'completed';
    const again = await apply();
    expect(again).toMatchObject({ alreadyRecorded: true, followUpCreated: false });
    expect(H.state.inserts).toHaveLength(1);
  });

  it('a second reversal line on the same claim adds its own note and shares the open task', async () => {
    await apply();
    const second = await apply(REVERSAL_LINE({ id: 42, cptCode: '97110', paidAmount: '-40.00' }));
    expect(second).toMatchObject({ noteRecorded: true, followUpCreated: false, amount: 40 });
    expect(H.createClaimEvent).toHaveBeenCalledTimes(2);
    expect(H.state.inserts).toHaveLength(1);
  });

  it('a later remittance reversing the same claim opens a new task once the first is closed', async () => {
    await apply();
    H.state.tasks[0].status = 'completed';
    const later = await applyRemittanceTakeback(1, 73, REVERSAL_LINE({ id: 77 }), { ...OPTS, remittanceId: 501, remittanceDate: '2026-12-20' });
    expect(later).toMatchObject({ noteRecorded: true, followUpCreated: true });
    expect(H.state.inserts).toHaveLength(2);
  });

  it('a failed note leaves nothing behind and is reported, so a later run starts clean', async () => {
    H.state.failEventWrite = true;
    const failed = await apply();
    expect(failed.error).toBe('event write failed');
    expect(failed.noteRecorded).toBe(false);
    expect(H.state.inserts).toHaveLength(0);

    H.state.failEventWrite = false;
    const retried = await apply();
    expect(retried).toMatchObject({ noteRecorded: true, followUpCreated: true });
    expect(retried.error).toBeUndefined();
  });

  it('a note written but a task that failed: the next run opens the task and does not repeat the note', async () => {
    H.state.failTaskInsert = true;
    const failed = await apply();
    expect(failed).toMatchObject({ noteRecorded: true, followUpCreated: false, error: 'insert failed' });

    H.state.failTaskInsert = false;
    const retried = await apply();
    expect(retried).toMatchObject({ noteRecorded: false, alreadyRecorded: true, followUpCreated: true });
    expect(H.createClaimEvent).toHaveBeenCalledTimes(1);
    expect(H.state.inserts).toHaveLength(1);
  });

  it('never throws', async () => {
    H.getClaim.mockRejectedValue(new Error('db down'));
    await expect(apply()).resolves.toMatchObject({ error: 'db down', noteRecorded: false, followUpCreated: false });
  });

  it('says so when the payer gave no reason code or amount', async () => {
    await apply(REVERSAL_LINE({ adjustmentReasonCodes: [], paidAmount: '0.00', cptCode: null }));
    const event = H.createClaimEvent.mock.calls[0][0];
    expect(event.summary).toBe('Takeback: Sample Payer on 2026-12-01 (check/EFT EFT-9) reversed a previous payment. Reason: no reason code given');
    expect(H.state.inserts[0].priority).toBe('low');
  });
});

describe('applyPendingTakebacks', () => {
  const remittance = { id: 500, payerName: 'Sample Payer', checkNumber: 'EFT-9' };
  const run = (lines: any[]) => applyPendingTakebacks(1, remittance, lines, { postedBy: null, remittanceDate: '2026-12-01' });

  it('acts on reversal lines with a confirmed posting and on nothing else', async () => {
    const result = await run([
      REVERSAL_LINE(),
      REVERSAL_LINE({ id: 43, denialError: null }), // matched, but its posting is not confirmed
      REVERSAL_LINE({ id: 44, status: 'unmatched', claimId: null }),
      REVERSAL_LINE({ id: 45, claimStatusCode: '1' }),
      REVERSAL_LINE({ id: 46, claimStatusCode: '4' }),
    ]);
    expect(result).toEqual({ takebacksRecorded: 1, takebackFailures: [] });
    expect(H.createClaimEvent).toHaveBeenCalledTimes(1);
    expect(H.createClaimEvent.mock.calls[0][0].metadata.remittanceLineItemId).toBe(41);
  });

  it('counts nothing on a second pass over the same lines', async () => {
    await run([REVERSAL_LINE()]);
    expect(await run([REVERSAL_LINE()])).toEqual({ takebacksRecorded: 0, takebackFailures: [] });
  });

  it('reports a failure per line and carries on with the rest', async () => {
    H.getClaim.mockImplementation(async (id: number) => {
      if (id === 74) throw new Error('db down');
      return H.state.claim;
    });
    const result = await run([REVERSAL_LINE({ id: 51, claimId: 74 }), REVERSAL_LINE()]);
    expect(result.takebackFailures).toEqual([{ claimId: 74, lineItemId: 51, error: 'db down' }]);
    expect(result.takebacksRecorded).toBe(1);
  });

  it('reports a line whose claim is not in the practice as a failure, not a success', async () => {
    H.state.claim = { ...H.state.claim, practiceId: 9 };
    const result = await run([REVERSAL_LINE()]);
    expect(result).toEqual({ takebacksRecorded: 0, takebackFailures: [{ claimId: 73, lineItemId: 41, error: 'claim not found' }] });
  });
});

describe('reading takeback notes back', () => {
  const note = (takeback: unknown) => ({ metadata: { takeback } });

  it('reads a well-formed note and ignores anything else', () => {
    expect(storedTakebackFromEvent(note({ amount: 160, remittanceId: 500, remittanceLineItemId: 41, date: '2026-12-01', codes: ['CO-45'] }))).toEqual({
      amount: 160,
      remittanceId: 500,
      remittanceLineItemId: 41,
      date: '2026-12-01',
      codes: ['CO-45'],
    });
    for (const bad of [null, undefined, {}, { metadata: null }, note(null), note('x'), note({ amount: 'x', remittanceId: 1 }), note({ amount: 5 }), note({ amount: -5, remittanceId: 1 })]) {
      expect(storedTakebackFromEvent(bad as any)).toBeNull();
    }
  });

  it('tolerates a missing date, line id and codes', () => {
    expect(storedTakebackFromEvent(note({ amount: '12.345', remittanceId: 7, date: 'soon' }))).toEqual({
      amount: 12.35,
      remittanceId: 7,
      remittanceLineItemId: null,
      date: null,
      codes: [],
    });
  });

  it('adds up the lines of the most recent remittance only', () => {
    const events = [
      { metadata: { triage: { verdict: 'duplicate' } } },
      note({ amount: 300, remittanceId: 400, date: '2026-10-01', codes: ['CO-97'] }),
      note({ amount: 0.1, remittanceId: 500, remittanceLineItemId: 1, date: '2026-12-01', codes: ['CO-45'] }),
      note({ amount: 0.2, remittanceId: 500, remittanceLineItemId: 2, date: '2026-12-01', codes: ['CO-45', 'CO-253'] }),
    ];
    expect(latestTakebackFromEvents(events)).toEqual({ amount: 0.3, date: '2026-12-01', codes: ['CO-45', 'CO-253'], remittanceId: 500 });
    expect(latestTakebackFromEvents([])).toBeNull();
    expect(latestTakebackFromEvents(null)).toBeNull();
  });
});
