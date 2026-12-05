/**
 * The dispute queue: one list of what the practice has open with payers.
 *
 * The assembler is pure, so most of this file feeds it rows and reads the
 * result. The last block checks that the loader asks the database for one
 * practice's rows only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const dbState: { selects: any[][]; wheres: any[] } = { selects: [], wheres: [] };

vi.mock('../db', () => {
  const makeSelectChain = () => {
    const chain: any = {};
    const pass = () => chain;
    chain.from = pass;
    chain.leftJoin = pass;
    chain.innerJoin = pass;
    chain.where = (condition: any) => {
      dbState.wheres.push(condition);
      return chain;
    };
    chain.orderBy = pass;
    chain.then = (resolve: any) => resolve(dbState.selects.shift() ?? []);
    return chain;
  };
  return { db: { select: () => makeSelectChain() } };
});

vi.mock('../services/phiEncryptionService', () => ({
  decryptField: (value: string | null) => (value == null ? value : value.replace(/^enc:/, '')),
}));

import {
  assembleDisputeQueue,
  daysBetween,
  getDisputeQueue,
  DEADLINE_SOON_DAYS,
  type DisputeAppealRow,
  type DisputeEventRow,
  type DisputeFollowUpRow,
} from '../services/disputeQueueService';

const TODAY = '2026-12-05';

let nextId = 1;
function followUp(overrides: Partial<DisputeFollowUpRow> = {}): DisputeFollowUpRow {
  const id = nextId++;
  return {
    followUpId: id,
    followUpType: 'denial_appeal',
    priority: 'high',
    dueDate: null,
    snoozedUntil: null,
    claimId: 100 + id,
    claimNumber: `CLM-${100 + id}`,
    claimStatus: 'denied',
    totalAmount: '150.00',
    paidAmount: null,
    expectedAmount: null,
    patientName: 'Sample Patient',
    payerName: 'Sample Payer',
    ...overrides,
  };
}

function appeal(claimId: number, overrides: Partial<DisputeAppealRow> = {}): DisputeAppealRow {
  return {
    id: nextId++,
    claimId,
    status: 'draft',
    appealLevel: 'initial',
    deadlineDate: '2027-01-15',
    denialDate: '2026-11-16',
    deadlineSource: 'payer_policy',
    deadlinePolicyDays: 60,
    readinessIssues: [],
    appealedAmount: null,
    ...overrides,
  };
}

function verdictEvent(claimId: number, verdict: string, codes: string[] = ['CO-50'], extra: Record<string, unknown> = {}): DisputeEventRow {
  return {
    claimId,
    eventType: 'note_added',
    metadata: { triage: { verdict, codes, draftAppeal: verdict === 'appeal_candidate', basis: 'reason_code', mixed: false, rulesVersion: 1, ...extra } },
  };
}

const assemble = (input: { followUps?: DisputeFollowUpRow[]; appeals?: DisputeAppealRow[]; events?: DisputeEventRow[] }) =>
  assembleDisputeQueue({ followUps: input.followUps ?? [], appeals: input.appeals ?? [], events: input.events ?? [], today: TODAY, now: new Date(`${TODAY}T15:00:00Z`) });

beforeEach(() => {
  nextId = 1;
  dbState.selects = [];
  dbState.wheres = [];
});

describe('daysBetween', () => {
  it('counts whole calendar days, negative when the second day is earlier', () => {
    expect(daysBetween('2026-12-05', '2026-12-05')).toBe(0);
    expect(daysBetween('2026-12-05', '2026-12-19')).toBe(14);
    expect(daysBetween('2026-12-05', '2026-12-01')).toBe(-4);
    // Across a clock change the count is still a whole number of days.
    expect(daysBetween('2026-10-30', '2026-11-03')).toBe(4);
  });
});

describe('which tasks are disputes', () => {
  it('lists a denial only while the claim is denied or under appeal', () => {
    const rows = ['denied', 'appeal', 'draft', 'paid', 'voided', 'submitted', null].map((claimStatus) => followUp({ claimStatus }));
    const queue = assemble({ followUps: rows });
    expect(queue.items.map((i) => i.claimStatus).sort()).toEqual(['appeal', 'denied']);
  });

  it('lists an underpayment whatever the claim status', () => {
    const queue = assemble({ followUps: [followUp({ followUpType: 'underpayment', claimStatus: 'paid', expectedAmount: '120', paidAmount: '95.50' })] });
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]).toMatchObject({ kind: 'underpayment', amount: 24.5, amountBasis: 'underpaid', verdict: null, deadline: null, appeal: null });
  });

  it('shows one row per claim when two denial tasks point at it, the appeal task first', () => {
    const review = followUp({ followUpType: 'denial_review', claimId: 7 });
    const appealTask = followUp({ followUpType: 'denial_appeal', claimId: 7 });
    const queue = assemble({ followUps: [review, appealTask] });
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0].followUpId).toBe(appealTask.followUpId);
  });

  it('keeps a denial and an underpayment on the same claim as two rows', () => {
    const queue = assemble({
      followUps: [followUp({ claimId: 7 }), followUp({ claimId: 7, followUpType: 'underpayment', expectedAmount: '100', paidAmount: '80' })],
    });
    expect(queue.items.map((i) => i.kind).sort()).toEqual(['denial', 'underpayment']);
  });
});

describe('amounts', () => {
  it('uses the billed amount until an appeal names its own figure', () => {
    const a = followUp({ totalAmount: '216.00' });
    const b = followUp({ totalAmount: '216.00' });
    const queue = assemble({ followUps: [a, b], appeals: [appeal(b.claimId, { appealedAmount: '180.25' })] });
    const byClaim = Object.fromEntries(queue.items.map((i) => [i.claimId, i]));
    expect(byClaim[a.claimId]).toMatchObject({ amount: 216, amountBasis: 'billed' });
    expect(byClaim[b.claimId]).toMatchObject({ amount: 180.25, amountBasis: 'appealed' });
  });

  it('never shows a negative underpayment', () => {
    const queue = assemble({ followUps: [followUp({ followUpType: 'underpayment', expectedAmount: '90', paidAmount: '95' })] });
    expect(queue.items[0].amount).toBe(0);
  });

  it('reads an unreadable amount as zero rather than NaN', () => {
    const queue = assemble({ followUps: [followUp({ totalAmount: 'n/a' })] });
    expect(queue.items[0].amount).toBe(0);
  });
});

describe('the verdict', () => {
  it('comes from the verdict recorded on the claim timeline', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], events: [verdictEvent(row.claimId, 'correct_and_resend', ['CO-16'])] });
    expect(queue.items[0].verdict).toEqual({ verdict: 'correct_and_resend', label: 'Correct and resend', codes: ['CO-16'], setByBiller: false });
    expect(queue.items[0].nextStep).toMatch(/correct what the payer flagged/i);
  });

  it('is the latest one, and says when a biller set it', () => {
    const row = followUp();
    const queue = assemble({
      followUps: [row],
      events: [verdictEvent(row.claimId, 'coverage'), verdictEvent(row.claimId, 'appeal_candidate', ['CO-50'], { basis: 'manual', overriddenBy: 'u1' })],
    });
    expect(queue.items[0].verdict).toMatchObject({ verdict: 'appeal_candidate', setByBiller: true });
  });

  it('is not carried over from an earlier round of the same claim', () => {
    const row = followUp();
    const queue = assemble({
      followUps: [row],
      events: [verdictEvent(row.claimId, 'duplicate'), { claimId: row.claimId, eventType: 'submitted', metadata: null }],
    });
    expect(queue.items[0].verdict).toBeNull();
    expect(queue.items[0].nextStep).toMatch(/read the denial reason/i);
  });

  it('is read per claim', () => {
    const a = followUp();
    const b = followUp();
    const queue = assemble({ followUps: [a, b], events: [verdictEvent(a.claimId, 'coverage')] });
    const byClaim = Object.fromEntries(queue.items.map((i) => [i.claimId, i]));
    expect(byClaim[a.claimId].verdict?.verdict).toBe('coverage');
    expect(byClaim[b.claimId].verdict).toBeNull();
  });

  it('makes a takeback its own kind', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], events: [verdictEvent(row.claimId, 'takeback', [])] });
    expect(queue.items[0].kind).toBe('takeback');
    expect(queue.summary.byKind.takeback.count).toBe(1);
  });
});

describe('rows the verdict says to confirm and close', () => {
  it.each(['duplicate', 'patient_responsibility', 'contractual'])('%s is listed but not counted as money in dispute', (verdict) => {
    const row = followUp({ totalAmount: '150' });
    const disputed = followUp({ totalAmount: '80' });
    const queue = assemble({ followUps: [row, disputed], events: [verdictEvent(row.claimId, verdict)] });
    const item = queue.items.find((i) => i.claimId === row.claimId)!;
    expect(item.likelyNotDispute).toBe(true);
    expect(queue.summary.total).toBe(1);
    expect(queue.summary.totalAmount).toBe(80);
    expect(queue.summary.likelyNotDispute).toEqual({ count: 1, amount: 150 });
    // After everything in dispute.
    expect(queue.items.at(-1)!.claimId).toBe(row.claimId);
  });

  it.each(['correct_and_resend', 'coverage', 'appeal_candidate', 'takeback'])('%s stays in dispute', (verdict) => {
    const row = followUp();
    const queue = assemble({ followUps: [row], events: [verdictEvent(row.claimId, verdict)] });
    expect(queue.items[0].likelyNotDispute).toBe(false);
    expect(queue.summary.total).toBe(1);
  });

  it('counts as in dispute once someone has opened an appeal on it', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], events: [verdictEvent(row.claimId, 'duplicate')], appeals: [appeal(row.claimId)] });
    expect(queue.items[0].likelyNotDispute).toBe(false);
    expect(queue.summary.likelyNotDispute.count).toBe(0);
  });
});

describe('the appeal and the filing deadline', () => {
  it('shows the deadline with how it was arrived at', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], appeals: [appeal(row.claimId, { status: 'ready' })] });
    expect(queue.items[0]).toMatchObject({
      deadline: '2027-01-15',
      deadlineBasis: 'Denial date + 60 days (payer plan appeal rights)',
      deadlineEstimated: false,
      daysToDeadline: 41,
      deadlinePassed: false,
    });
    expect(queue.items[0].nextStep).toBe(`Review appeal #${queue.items[0].appeal!.id} and send it by 2027-01-15.`);
  });

  it('marks an assumed window, or an assumed start date, as an estimate', () => {
    const a = followUp();
    const b = followUp();
    const c = followUp();
    const queue = assemble({
      followUps: [a, b, c],
      appeals: [
        appeal(a.claimId, { deadlineSource: 'estimated', deadlinePolicyDays: 180 }),
        appeal(b.claimId, { deadlineSource: 'payer_policy', denialDate: null }),
        appeal(c.claimId, { deadlineSource: 'manual', denialDate: null }),
      ],
    });
    const byClaim = Object.fromEntries(queue.items.map((i) => [i.claimId, i]));
    expect(byClaim[a.claimId].deadlineEstimated).toBe(true);
    expect(byClaim[b.claimId].deadlineEstimated).toBe(true);
    expect(byClaim[c.claimId]).toMatchObject({ deadlineEstimated: false, deadlineBasis: 'Set manually' });
  });

  it('says how many items a draft still needs', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], appeals: [appeal(row.claimId, { readinessIssues: [{ code: 'a' }, { code: 'b' }] })] });
    const item = queue.items[0];
    expect(item.appeal).toMatchObject({ status: 'draft', readinessIssueCount: 2 });
    expect(item.nextStep).toBe(`Complete 2 items on appeal #${item.appeal!.id}, then send it by 2027-01-15.`);
    expect(queue.summary.draftsNotReady).toBe(1);
  });

  it('uses the singular for one item', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], appeals: [appeal(row.claimId, { readinessIssues: [{ code: 'a' }] })] });
    expect(queue.items[0].nextStep).toMatch(/^Complete 1 item on appeal/);
  });

  it('prefers a ready appeal to a newer draft, and ignores closed ones', () => {
    const row = followUp();
    const ready = appeal(row.claimId, { status: 'ready' });
    const newerDraft = appeal(row.claimId, { status: 'draft' });
    const lost = appeal(row.claimId, { status: 'lost' });
    const queue = assemble({ followUps: [row], appeals: [lost, newerDraft, ready] });
    expect(queue.items[0].appeal!.id).toBe(ready.id);
  });

  it('picks the newest when none is ready', () => {
    const row = followUp();
    const older = appeal(row.claimId);
    const newer = appeal(row.claimId);
    const queue = assemble({ followUps: [row], appeals: [newer, older] });
    expect(queue.items[0].appeal!.id).toBe(newer.id);
  });

  it('drops the deadline once the appeal is with the payer', () => {
    const row = followUp({ claimStatus: 'appeal' });
    const queue = assemble({ followUps: [row], appeals: [appeal(row.claimId, { status: 'submitted', deadlineDate: '2026-11-01' })] });
    const item = queue.items[0];
    expect(item).toMatchObject({ deadline: null, deadlineBasis: null, deadlinePassed: false, daysToDeadline: null });
    expect(item.nextStep).toMatch(/is with the payer \(submitted\)/);
    expect(queue.summary.deadlinePassed).toBe(0);
    // Sent, so no clock is running on it.
    expect(queue.summary.noDeadline).toBe(0);
  });

  it('flags a passed deadline', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], appeals: [appeal(row.claimId, { deadlineDate: '2026-12-01' })] });
    expect(queue.items[0]).toMatchObject({ deadlinePassed: true, daysToDeadline: -4 });
    expect(queue.summary.deadlinePassed).toBe(1);
  });

  it.each(['draft', 'ready'])('does not say "send it by" a day that has gone (%s appeal)', (status) => {
    const row = followUp();
    const queue = assemble({ followUps: [row], appeals: [appeal(row.claimId, { status, deadlineDate: '2026-12-01', readinessIssues: [{ code: 'a' }] })] });
    const item = queue.items[0];
    expect(item.nextStep).toBe(
      `The filing deadline (2026-12-01) has passed. Ask the payer whether a late appeal will be accepted before sending appeal #${item.appeal!.id}.`,
    );
  });

  it('still says "send it by" on the deadline day itself', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], appeals: [appeal(row.claimId, { status: 'ready', deadlineDate: TODAY })] });
    expect(queue.items[0]).toMatchObject({ deadlinePassed: false, daysToDeadline: 0 });
    expect(queue.items[0].nextStep).toMatch(/send it by 2026-12-05\.$/);
  });

  it('accepts a deadline handed back as a Date', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], appeals: [appeal(row.claimId, { deadlineDate: new Date('2027-01-15T00:00:00Z') })] });
    expect(queue.items[0].deadline).toBe('2027-01-15');
  });

  it('points an appeal candidate with no appeal at the Appeals page', () => {
    const row = followUp();
    const queue = assemble({ followUps: [row], events: [verdictEvent(row.claimId, 'appeal_candidate')] });
    expect(queue.items[0].nextStep).toBe('Create the appeal from the Appeals page.');
    expect(queue.items[0].deadline).toBeNull();
    expect(queue.summary.noDeadline).toBe(1);
  });
});

describe('the task day is not the payer deadline', () => {
  it('reports the task day separately and says when it has passed', () => {
    const queue = assemble({ followUps: [followUp({ dueDate: new Date('2026-12-01T00:00:00Z') }), followUp({ dueDate: '2026-12-05' })] });
    const [late, today] = queue.items;
    expect(late).toMatchObject({ taskDueDate: '2026-12-01', taskOverdue: true, deadline: null, deadlinePassed: false });
    expect(today).toMatchObject({ taskDueDate: '2026-12-05', taskOverdue: false });
  });

  it('keeps a snoozed task on the list and says until when', () => {
    const queue = assemble({
      followUps: [followUp({ snoozedUntil: new Date('2026-12-10T00:00:00Z') }), followUp({ snoozedUntil: new Date('2026-12-01T00:00:00Z') })],
    });
    expect(queue.items.map((i) => i.snoozedUntil)).toEqual(['2026-12-10T00:00:00.000Z', null]);
  });
});

describe('order', () => {
  it('is soonest payer deadline first, then the task day, then the larger amount', () => {
    const late = followUp({ claimNumber: 'late-deadline' });
    const soon = followUp({ claimNumber: 'soon-deadline' });
    const taskOnly = followUp({ claimNumber: 'task-day', dueDate: '2026-12-08' });
    const small = followUp({ claimNumber: 'small', totalAmount: '50' });
    const large = followUp({ claimNumber: 'large', totalAmount: '500' });
    const queue = assemble({
      followUps: [small, late, taskOnly, large, soon],
      appeals: [appeal(late.claimId, { deadlineDate: '2027-03-01' }), appeal(soon.claimId, { deadlineDate: '2026-12-09' })],
    });
    expect(queue.items.map((i) => i.claimNumber)).toEqual(['soon-deadline', 'late-deadline', 'task-day', 'large', 'small']);
  });
});

describe('the summary', () => {
  it('adds up what is in dispute by kind and counts the deadlines', () => {
    const soon = followUp({ totalAmount: '100' });
    const edge = followUp({ totalAmount: '100' });
    const far = followUp({ totalAmount: '100' });
    const passed = followUp({ totalAmount: '100' });
    const none = followUp({ totalAmount: '40.10' });
    const under = followUp({ followUpType: 'underpayment', expectedAmount: '60.20', paidAmount: '50' });
    const queue = assemble({
      followUps: [soon, edge, far, passed, none, under],
      appeals: [
        appeal(soon.claimId, { deadlineDate: '2026-12-06', status: 'ready' }),
        appeal(edge.claimId, { deadlineDate: '2026-12-19', status: 'ready' }),
        appeal(far.claimId, { deadlineDate: '2026-12-20', status: 'ready' }),
        appeal(passed.claimId, { deadlineDate: '2026-12-04' }),
      ],
    });
    expect(DEADLINE_SOON_DAYS).toBe(14);
    expect(queue.generatedOn).toBe(TODAY);
    expect(queue.summary).toEqual({
      total: 6,
      totalAmount: 450.3,
      byKind: {
        denial: { count: 5, amount: 440.1 },
        underpayment: { count: 1, amount: 10.2 },
        takeback: { count: 0, amount: 0 },
      },
      likelyNotDispute: { count: 0, amount: 0 },
      deadlinePassed: 1,
      deadlineSoon: 2,
      // The denial with no appeal. Not the underpayment.
      noDeadline: 1,
      draftsNotReady: 1,
    });
  });

  it('is all zeroes for an empty queue', () => {
    const queue = assemble({});
    expect(queue.items).toEqual([]);
    expect(queue.summary.total).toBe(0);
    expect(queue.summary.totalAmount).toBe(0);
  });
});

describe('getDisputeQueue', () => {
  /** Every literal bound into a drizzle condition, however deeply nested. */
  function boundValues(node: any, seen = new Set<any>()): unknown[] {
    if (node == null || typeof node !== 'object' || seen.has(node)) return [];
    seen.add(node);
    if (Array.isArray(node)) return node.flatMap((n) => boundValues(n, seen));
    const own = node.constructor?.name === 'Param' ? [node.value] : [];
    return [...own, ...boundValues(node.queryChunks, seen), ...boundValues(node.value, seen)];
  }

  it('asks for one practice in every query and decrypts the patient name', async () => {
    dbState.selects = [
      [
        {
          followUpId: 1,
          followUpType: 'denial_appeal',
          priority: 'high',
          dueDate: null,
          snoozedUntil: null,
          claimId: 55,
          claimNumber: 'CLM-55',
          claimStatus: 'denied',
          totalAmount: '150.00',
          paidAmount: null,
          expectedAmount: null,
          patientFirstName: 'enc:Sample',
          patientLastName: 'enc:Patient',
          payerName: 'Sample Payer',
        },
      ],
      [appeal(55, { status: 'ready' })],
      [verdictEvent(55, 'appeal_candidate')],
    ];
    const queue = await getDisputeQueue(4242);
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]).toMatchObject({ claimId: 55, patientName: 'Sample Patient', payerName: 'Sample Payer', deadline: '2027-01-15' });
    expect(queue.items[0].verdict?.verdict).toBe('appeal_candidate');
    // Follow-ups, appeals, events: each condition names the practice.
    expect(dbState.wheres).toHaveLength(3);
    for (const where of dbState.wheres) expect(boundValues(where)).toContain(4242);
  });

  it('skips the appeal and event lookups when there is no denial to look up', async () => {
    dbState.selects = [
      [
        {
          followUpId: 2,
          followUpType: 'underpayment',
          priority: 'medium',
          dueDate: null,
          snoozedUntil: null,
          claimId: 56,
          claimNumber: 'CLM-56',
          claimStatus: 'paid',
          totalAmount: '150.00',
          paidAmount: '90.00',
          expectedAmount: '120.00',
          patientFirstName: null,
          patientLastName: null,
          payerName: null,
        },
      ],
    ];
    const queue = await getDisputeQueue(4242);
    expect(queue.items[0]).toMatchObject({ kind: 'underpayment', amount: 30, patientName: null, payerName: null });
    expect(dbState.wheres).toHaveLength(1);
  });
});

describe('takebacks', () => {
  const takebackNote = (claimId: number, takeback: Record<string, unknown>): DisputeEventRow => ({
    claimId,
    eventType: 'note_added',
    metadata: { source: 'era', takeback: { remittanceId: 500, remittanceLineItemId: 1, date: '2026-12-01', codes: ['CO-45'], ...takeback } },
  });

  it.each(['paid', 'partial', 'submitted', 'denied', null])('lists a takeback task whatever the claim status (%s)', (claimStatus) => {
    const row = followUp({ followUpType: 'takeback_review', claimStatus, totalAmount: '250.00', paidAmount: '0.00' });
    const queue = assemble({ followUps: [row], events: [takebackNote(row.claimId, { amount: 160 })] });
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]).toMatchObject({
      kind: 'takeback',
      amount: 160,
      amountBasis: 'taken_back',
      verdict: { verdict: 'takeback', label: 'Takeback', codes: ['CO-45'], setByBiller: false },
      likelyNotDispute: false,
      appeal: null,
      deadline: null,
    });
    expect(queue.items[0].nextStep).toBe(
      'The payer reversed $160.00 on 2026-12-01. Compare the reversal with the original payment and the reason codes. If the original payment was correct, dispute the takeback with the payer.',
    );
  });

  it('adds up the lines one remittance reversed, and ignores an older remittance', () => {
    const row = followUp({ followUpType: 'takeback_review', claimStatus: 'paid' });
    const queue = assemble({
      followUps: [row],
      events: [
        takebackNote(row.claimId, { amount: 300, remittanceId: 400, date: '2026-10-01', codes: ['CO-97'] }),
        takebackNote(row.claimId, { amount: 100.1, remittanceLineItemId: 1 }),
        takebackNote(row.claimId, { amount: 60.2, remittanceLineItemId: 2, codes: ['CO-253'] }),
      ],
    });
    expect(queue.items[0]).toMatchObject({ amount: 160.3, verdict: { codes: ['CO-45', 'CO-253'] } });
  });

  it('counts in the dollar total and under its own type, and has no deadline to chase', () => {
    const row = followUp({ followUpType: 'takeback_review', claimStatus: 'paid' });
    const queue = assemble({ followUps: [row], events: [takebackNote(row.claimId, { amount: 160 })] });
    expect(queue.summary).toMatchObject({
      total: 1,
      totalAmount: 160,
      byKind: { takeback: { count: 1, amount: 160 }, denial: { count: 0, amount: 0 } },
      noDeadline: 0,
      deadlinePassed: 0,
      deadlineSoon: 0,
    });
  });

  it('still lists the task when its note cannot be found, without inventing an amount', () => {
    const row = followUp({ followUpType: 'takeback_review', claimStatus: 'paid', totalAmount: '250.00' });
    const queue = assemble({ followUps: [row] });
    expect(queue.items[0]).toMatchObject({ kind: 'takeback', amount: 0, verdict: { codes: [] } });
    expect(queue.items[0].nextStep).toMatch(/^The payer reversed a previous payment\. Compare/);
  });

  it('keeps a denial and a takeback on the same claim as two rows, each with its own figures', () => {
    const denial = followUp({ claimId: 9, claimStatus: 'denied', totalAmount: '250.00' });
    const takeback = followUp({ claimId: 9, followUpType: 'takeback_review', claimStatus: 'denied' });
    const queue = assemble({
      followUps: [denial, takeback],
      events: [takebackNote(9, { amount: 160 }), verdictEvent(9, 'appeal_candidate')],
    });
    const byKind = Object.fromEntries(queue.items.map((i) => [i.kind, i]));
    expect(byKind.denial).toMatchObject({ amount: 250, verdict: { verdict: 'appeal_candidate' } });
    expect(byKind.takeback).toMatchObject({ amount: 160, verdict: { verdict: 'takeback' } });
  });

  it("does not read another claim's takeback note", () => {
    const row = followUp({ followUpType: 'takeback_review', claimStatus: 'paid' });
    const queue = assemble({ followUps: [row], events: [takebackNote(row.claimId + 1, { amount: 999 })] });
    expect(queue.items[0].amount).toBe(0);
  });

  it('a takeback note does not turn a denial row into a takeback or change its verdict', () => {
    const denial = followUp({ claimStatus: 'denied' });
    const queue = assemble({ followUps: [denial], events: [verdictEvent(denial.claimId, 'coverage'), takebackNote(denial.claimId, { amount: 160 })] });
    expect(queue.items[0]).toMatchObject({ kind: 'denial', verdict: { verdict: 'coverage' } });
  });
});

describe('an appeal that has been sent', () => {
  const sentEvent = (claimId: number, appealId: number, submission: Record<string, unknown>): DisputeEventRow => ({
    claimId,
    eventType: 'appeal_submitted',
    metadata: { appealId, appealLevel: 'initial', submission: { method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-88213', sentTo: null, note: null, ...submission } },
  });

  it('says how and when it went out, and the day to call if nothing comes back', () => {
    const row = followUp({ claimStatus: 'appeal' });
    const sent = appeal(row.claimId, { status: 'submitted' });
    const queue = assemble({ followUps: [row], appeals: [sent], events: [sentEvent(row.claimId, sent.id, {})] });
    expect(queue.items[0].appeal).toEqual({
      id: sent.id,
      status: 'submitted',
      level: 'initial',
      readinessIssueCount: 0,
      sent: { method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-88213', followUpBy: '2027-01-02', followUpDue: false },
    });
    expect(queue.items[0].nextStep).toBe(
      `Appeal #${sent.id} was sent by fax on 2026-12-03, confirmation FX-88213. If the payer has not answered by 2027-01-02, call for status. Record the outcome when it arrives.`,
    );
  });

  it('says to call once 30 days have passed with no answer', () => {
    const row = followUp({ claimStatus: 'appeal' });
    const sent = appeal(row.claimId, { status: 'in_review' });
    const queue = assemble({ followUps: [row], appeals: [sent], events: [sentEvent(row.claimId, sent.id, { sentDate: '2026-11-01', method: 'mail', confirmationNumber: null })] });
    expect(queue.items[0].appeal!.sent).toMatchObject({ followUpBy: '2026-12-01', followUpDue: true });
    expect(queue.items[0].nextStep).toBe(
      `Appeal #${sent.id} was sent by mail on 2026-11-01. No answer is on record and 2026-12-01 has passed: call the payer for status. Record the outcome when it arrives.`,
    );
  });

  it('the follow-up day itself is not yet overdue', () => {
    const row = followUp({ claimStatus: 'appeal' });
    const sent = appeal(row.claimId, { status: 'submitted' });
    const queue = assemble({ followUps: [row], appeals: [sent], events: [sentEvent(row.claimId, sent.id, { sentDate: '2026-11-05' })] });
    expect(queue.items[0].appeal!.sent).toMatchObject({ followUpBy: TODAY, followUpDue: false });
  });

  it('uses the latest record when it was sent more than once', () => {
    const row = followUp({ claimStatus: 'appeal' });
    const sent = appeal(row.claimId, { status: 'submitted' });
    const queue = assemble({
      followUps: [row],
      appeals: [sent],
      events: [sentEvent(row.claimId, sent.id, { confirmationNumber: 'FIRST', sentDate: '2026-11-20' }), sentEvent(row.claimId, sent.id, { confirmationNumber: 'SECOND' })],
    });
    expect(queue.items[0].appeal!.sent).toMatchObject({ confirmationNumber: 'SECOND', sentDate: '2026-12-03' });
  });

  it('keeps the old wording when nothing about the sending was recorded', () => {
    const row = followUp({ claimStatus: 'appeal' });
    const sent = appeal(row.claimId, { status: 'submitted' });
    const queue = assemble({ followUps: [row], appeals: [sent] });
    expect(queue.items[0].appeal!.sent).toBeNull();
    expect(queue.items[0].nextStep).toBe(`Appeal #${sent.id} is with the payer (submitted). Record the outcome when it arrives.`);
  });

  it("does not read another appeal's record, or one on another claim", () => {
    const row = followUp({ claimStatus: 'appeal' });
    const sent = appeal(row.claimId, { status: 'submitted' });
    const queue = assemble({
      followUps: [row],
      appeals: [sent],
      events: [sentEvent(row.claimId, sent.id + 1000, {}), sentEvent(row.claimId + 1, sent.id, {})],
    });
    expect(queue.items[0].appeal!.sent).toBeNull();
  });

  it('shows nothing as sent on a draft, even if an old record exists', () => {
    const row = followUp();
    const draft = appeal(row.claimId, { status: 'draft' });
    const queue = assemble({ followUps: [row], appeals: [draft], events: [sentEvent(row.claimId, draft.id, {})] });
    expect(queue.items[0].appeal!.sent).toBeNull();
    expect(queue.items[0].nextStep).toMatch(/^Finish appeal #/);
  });

  it('a record of sending does not disturb the verdict read from the same timeline', () => {
    const row = followUp({ claimStatus: 'appeal' });
    const sent = appeal(row.claimId, { status: 'submitted' });
    const queue = assemble({ followUps: [row], appeals: [sent], events: [verdictEvent(row.claimId, 'appeal_candidate'), sentEvent(row.claimId, sent.id, {})] });
    expect(queue.items[0].verdict).toMatchObject({ verdict: 'appeal_candidate' });
  });
});
