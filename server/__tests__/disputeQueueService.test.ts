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
