import { describe, it, expect, vi } from 'vitest';

/**
 * Dispute outcomes: counted per claim from what the appeals record, never
 * estimated, never double counted.
 */

vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/logger', () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

import {
  assembleDisputeOutcomes,
  parseOutcomePeriod,
  periodStart,
  reasonLabel,
  type OutcomeAppealRow,
} from '../services/disputeOutcomesService';

const TODAY = '2026-12-05';
const NOW = new Date('2026-12-05T17:00:00Z');
let nextId = 1;

function appeal(over: Partial<OutcomeAppealRow> = {}): OutcomeAppealRow {
  const id = nextId++;
  return {
    id,
    claimId: 1000 + id,
    status: 'draft',
    appealLevel: 'initial',
    denialCategory: 'medical_necessity',
    appealedAmount: '100.00',
    recoveredAmount: null,
    claimTotal: '150.00',
    payerName: 'Sample Payer',
    createdAt: '2026-10-01T15:00:00Z',
    submittedDate: null,
    resolvedDate: null,
    ...over,
  };
}
const report = (appeals: OutcomeAppealRow[], period: '90d' | '12m' | 'all' = '12m') =>
  assembleDisputeOutcomes({ appeals, period, today: TODAY, now: NOW, timeZone: 'America/New_York' });

describe('helpers', () => {
  it('reads a reason as words', () => {
    expect(reasonLabel('medical_necessity')).toBe('Medical necessity');
    expect(reasonLabel('TIMELY-FILING')).toBe('Timely filing');
    expect(reasonLabel(null)).toBe('Not categorized');
    expect(reasonLabel('  ')).toBe('Not categorized');
  });

  it('works out where a period starts', () => {
    expect(periodStart('90d', TODAY)).toBe('2026-09-06');
    expect(periodStart('12m', TODAY)).toBe('2025-12-05');
    expect(periodStart('12m', '2028-02-29')).toBe('2027-03-01');
    expect(periodStart('all', TODAY)).toBeNull();
  });

  it('only accepts the three periods', () => {
    expect(parseOutcomePeriod('90d')).toBe('90d');
    expect(parseOutcomePeriod('all')).toBe('all');
    for (const bad of [undefined, null, '', 'forever', ['90d', 'all'], 12]) expect(parseOutcomePeriod(bad)).toBe('12m');
  });
});

describe('assembleDisputeOutcomes', () => {
  it('reports nothing as nothing, with no rates', () => {
    const out = report([]);
    expect(out).toMatchObject({ period: '12m', from: '2025-12-05', to: TODAY, appealsFiled: 0, claimsEscalated: 0, byPayer: [], byReason: [] });
    expect(out.totals).toMatchObject({
      disputed: { count: 0, amount: 0 },
      resolved: { count: 0, amount: 0 },
      recovered: 0,
      notRecovered: 0,
      winRate: null,
      recoveryRate: null,
      avgDaysToAnswer: null,
    });
  });

  it('sorts each claim into not sent, with the payer, won, partly paid or lost', () => {
    const out = report([
      appeal({ status: 'draft' }),
      appeal({ status: 'ready', appealedAmount: '50.00' }),
      appeal({ status: 'submitted', submittedDate: '2026-12-01T15:00:00Z', appealedAmount: '200.00' }),
      appeal({ status: 'in_review', submittedDate: '2026-11-25T15:00:00Z', appealedAmount: '25.00' }),
      appeal({ status: 'won', recoveredAmount: '100.00', submittedDate: '2026-10-05T15:00:00Z', resolvedDate: '2026-10-25T15:00:00Z' }),
      appeal({ status: 'partial', appealedAmount: '80.00', recoveredAmount: '30.00', submittedDate: '2026-10-05T15:00:00Z', resolvedDate: '2026-11-14T15:00:00Z' }),
      appeal({ status: 'lost', appealedAmount: '60.00', submittedDate: '2026-10-05T15:00:00Z', resolvedDate: '2026-10-15T15:00:00Z' }),
    ]);
    expect(out.totals).toEqual({
      key: 'all',
      label: 'All disputes',
      disputed: { count: 7, amount: 615 },
      notSent: { count: 2, amount: 150 },
      withPayer: { count: 2, amount: 225 },
      answerOverdue: { count: 0, amount: 0 },
      won: { count: 1, amount: 100 },
      partial: { count: 1, amount: 80 },
      lost: { count: 1, amount: 60 },
      resolved: { count: 3, amount: 240 },
      recovered: 130,
      notRecovered: 110,
      winRate: 66.7,
      recoveryRate: 54.2,
      avgDaysToAnswer: 23,
    });
    expect(out.appealsFiled).toBe(7);
    // The four states add up to everything disputed.
    const t = out.totals;
    expect(t.notSent.count + t.withPayer.count + t.resolved.count).toBe(t.disputed.count);
    expect(t.notSent.amount + t.withPayer.amount + t.resolved.amount).toBe(t.disputed.amount);
    expect(t.recovered + t.notRecovered).toBe(t.resolved.amount);
  });

  it('counts a claim appealed twice once, in the state of its latest appeal', () => {
    const first = appeal({ status: 'lost', appealedAmount: '300.00', createdAt: '2026-08-01T15:00:00Z', submittedDate: '2026-08-02T15:00:00Z', resolvedDate: '2026-09-01T15:00:00Z' });
    const second = appeal({ claimId: first.claimId, appealLevel: 'first_appeal', status: 'won', appealedAmount: '300.00', recoveredAmount: '300.00', createdAt: '2026-09-05T15:00:00Z', denialCategory: null });
    const out = report([second, first]);
    expect(out.totals).toMatchObject({
      disputed: { count: 1, amount: 300 },
      won: { count: 1, amount: 300 },
      lost: { count: 0, amount: 0 },
      recovered: 300,
      notRecovered: 0,
      winRate: 100,
    });
    expect(out.appealsFiled).toBe(2);
    expect(out.claimsEscalated).toBe(1);
    // The reason it was first appealed for is kept when a later level has none.
    expect(out.byReason.map((r) => r.label)).toEqual(['Medical necessity']);
  });

  it('a lost first level with the next level still out is pending, not lost', () => {
    const first = appeal({ status: 'lost', createdAt: '2026-08-01T15:00:00Z' });
    const second = appeal({ claimId: first.claimId, status: 'submitted', createdAt: '2026-09-05T15:00:00Z', submittedDate: '2026-12-01T15:00:00Z' });
    const out = report([first, second]);
    expect(out.totals).toMatchObject({ lost: { count: 0, amount: 0 }, withPayer: { count: 1, amount: 100 }, resolved: { count: 0, amount: 0 }, winRate: null });
  });

  it('uses the amount under appeal, and the claim total only when none was recorded', () => {
    const out = report([appeal({ appealedAmount: '87.50' }), appeal({ appealedAmount: null, claimTotal: '150.00' }), appeal({ appealedAmount: null, claimTotal: null })]);
    expect(out.totals.disputed).toEqual({ count: 3, amount: 237.5 });
  });

  it('counts a win with no amount entered as fully paid, and a partial with none as nothing', () => {
    const out = report([
      appeal({ status: 'won', appealedAmount: '120.00', recoveredAmount: null }),
      appeal({ status: 'partial', appealedAmount: '80.00', recoveredAmount: null }),
      // An amount entered on a lost appeal is not money recovered.
      appeal({ status: 'lost', appealedAmount: '40.00', recoveredAmount: '40.00' }),
    ]);
    expect(out.totals).toMatchObject({ recovered: 120, notRecovered: 120, resolved: { count: 3, amount: 240 }, recoveryRate: 50 });
  });

  it('never reports more than everything recovered, or a negative shortfall', () => {
    const out = report([appeal({ status: 'won', appealedAmount: '100.00', recoveredAmount: '112.40' }), appeal({ status: 'partial', appealedAmount: '50.00', recoveredAmount: '-5.00' })]);
    expect(out.totals.recovered).toBe(112.4);
    expect(out.totals.notRecovered).toBe(50);
    expect(out.totals.recoveryRate).toBeLessThanOrEqual(100);
  });

  it('adds cents exactly', () => {
    const out = report(Array.from({ length: 10 }, () => appeal({ appealedAmount: '0.10', status: 'won', recoveredAmount: '0.10' })));
    expect(out.totals.disputed.amount).toBe(1);
    expect(out.totals.recovered).toBe(1);
  });

  it('flags an appeal sent more than 30 days ago with no outcome', () => {
    const out = report([
      appeal({ status: 'submitted', submittedDate: '2026-11-01T15:00:00Z', appealedAmount: '70.00' }),
      appeal({ status: 'submitted', submittedDate: '2026-11-20T15:00:00Z' }),
      // Sent, but the day was never recorded: cannot be called overdue.
      appeal({ status: 'in_review', submittedDate: null }),
    ]);
    expect(out.totals.withPayer).toEqual({ count: 3, amount: 270 });
    expect(out.totals.answerOverdue).toEqual({ count: 1, amount: 70 });
  });

  it('averages days to an answer only over appeals with both days, in order', () => {
    const out = report([
      appeal({ status: 'won', submittedDate: '2026-10-01T15:00:00Z', resolvedDate: '2026-10-11T15:00:00Z' }),
      appeal({ status: 'lost', submittedDate: '2026-10-01T15:00:00Z', resolvedDate: '2026-10-31T15:00:00Z' }),
      appeal({ status: 'won', submittedDate: null, resolvedDate: '2026-10-31T15:00:00Z' }),
      appeal({ status: 'lost', submittedDate: '2026-11-10T15:00:00Z', resolvedDate: '2026-11-01T15:00:00Z' }),
    ]);
    expect(out.totals.avgDaysToAnswer).toBe(20);
  });

  it('breaks the same figures down by payer, largest amount first', () => {
    const out = report([
      appeal({ payerName: 'Payer A', status: 'won', appealedAmount: '100.00', recoveredAmount: '100.00' }),
      appeal({ payerName: 'payer a', status: 'lost', appealedAmount: '50.00' }),
      appeal({ payerName: 'Payer B', status: 'submitted', appealedAmount: '400.00', submittedDate: '2026-12-01T15:00:00Z' }),
      appeal({ payerName: null, appealedAmount: '10.00' }),
      appeal({ payerName: '   ', appealedAmount: '5.00' }),
    ]);
    expect(out.byPayer.map((p) => [p.label, p.disputed.count, p.disputed.amount])).toEqual([
      ['Payer B', 1, 400],
      ['Payer A', 2, 150],
      ['Payer not on file', 2, 15],
    ]);
    expect(out.byPayer[1]).toMatchObject({ won: { count: 1 }, lost: { count: 1 }, recovered: 100, notRecovered: 50, winRate: 50, recoveryRate: 66.7 });
    expect(out.byPayer[0]).toMatchObject({ withPayer: { count: 1, amount: 400 }, winRate: null, recoveryRate: null });
    // Every claim is in exactly one payer row.
    expect(out.byPayer.reduce((n, p) => n + p.disputed.count, 0)).toBe(out.totals.disputed.count);
    expect(out.byPayer.reduce((n, p) => n + p.disputed.amount, 0)).toBe(out.totals.disputed.amount);
  });

  it('breaks them down by reason, with uncategorized appeals in their own row', () => {
    const out = report([
      appeal({ denialCategory: 'authorization', appealedAmount: '300.00' }),
      appeal({ denialCategory: 'Authorization', appealedAmount: '10.00' }),
      appeal({ denialCategory: 'timely_filing', appealedAmount: '20.00' }),
      appeal({ denialCategory: null, appealedAmount: '5.00' }),
    ]);
    expect(out.byReason.map((r) => [r.key, r.label, r.disputed.count, r.disputed.amount])).toEqual([
      ['authorization', 'Authorization', 2, 310],
      ['timely_filing', 'Timely filing', 1, 20],
      ['uncategorized', 'Not categorized', 1, 5],
    ]);
    expect(out.byReason.reduce((n, r) => n + r.disputed.count, 0)).toBe(out.totals.disputed.count);
  });

  it("places a claim in the period by the day its first appeal was created, in the practice's time zone", () => {
    const rows = [
      appeal({ createdAt: '2026-09-06T04:30:00Z' }), // 12:30am Sep 6 Eastern: the first day of the 90
      appeal({ createdAt: '2026-09-06T03:30:00Z' }), // 11:30pm Sep 5 Eastern: one day too old
      appeal({ createdAt: '2025-12-05T15:00:00Z' }), // a year ago today
      appeal({ createdAt: '2025-12-04T15:00:00Z' }), // a year and a day
      appeal({ createdAt: null }),
    ];
    expect(report(rows, '90d').totals.disputed.count).toBe(1);
    expect(report(rows, '12m').totals.disputed.count).toBe(3);
    expect(report(rows, 'all').totals.disputed.count).toBe(5);
    expect(report(rows, 'all').from).toBeNull();
  });

  it('keeps a claim first appealed before the period out, even if it was escalated inside it', () => {
    const first = appeal({ status: 'lost', createdAt: '2025-06-01T15:00:00Z' });
    const second = appeal({ claimId: first.claimId, status: 'won', recoveredAmount: '100.00', createdAt: '2026-11-01T15:00:00Z' });
    expect(report([first, second], '12m').totals.disputed.count).toBe(0);
    expect(report([first, second], 'all').totals).toMatchObject({ disputed: { count: 1 }, won: { count: 1 } });
  });

  it('does not change the rows it was given', () => {
    const rows = [appeal({ createdAt: '2026-11-01T15:00:00Z' }), appeal({ createdAt: '2026-10-01T15:00:00Z' })];
    const copy = JSON.parse(JSON.stringify(rows));
    report(rows);
    expect(rows).toEqual(copy);
  });
});
