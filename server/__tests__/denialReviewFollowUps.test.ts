/**
 * The daily follow-up sweep and the denial review task. A denied claim has
 * one open denial task: `denial_appeal` or `denial_review`. The sweep must
 * not add an appeal task on top of a review task that triage created.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({ selects: [] as any[][], inserted: [] as any[], updates: [] as any[] }));

vi.mock('../db', () => {
  const selectChain = () => {
    const chain: any = {};
    for (const step of ['from', 'where', 'orderBy', 'groupBy', 'innerJoin', 'leftJoin']) chain[step] = () => chain;
    chain.then = (resolve: any) => resolve(state.selects.shift() ?? []);
    return chain;
  };
  return {
    db: {
      select: () => selectChain(),
      insert: () => ({
        values: (rows: any[]) => ({
          returning: async () => {
            state.inserted.push(...rows);
            return rows.map((r, i) => ({ id: 500 + i, ...r }));
          },
        }),
      }),
      update: () => ({
        set: (values: any) => ({
          where: (condition: any) => {
            state.updates.push({ values, condition });
            const done: any = Promise.resolve([]);
            done.returning = async () => [];
            return done;
          },
        }),
      }),
    },
  };
});
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { generateFollowUps } from '../services/claimFollowUpService';
import { summarizeOpenQueue } from '../services/revenueAtRiskService';

const denied = (id: number) => ({ id, practiceId: 7, status: 'denied', claimNumber: `SYN-${id}`, denialReason: 'CO-18: Duplicate claim/service' });
const openTask = (id: number, claimId: number, followUpType: string) => ({ id, claimId, practiceId: 7, followUpType, status: 'pending' });

beforeEach(() => {
  state.selects = [];
  state.inserted = [];
  state.updates = [];
});

describe('generateFollowUps and the denial review task', () => {
  it('adds nothing to a denied claim that already has an open review task', async () => {
    state.selects = [[denied(1)], [openTask(90, 1, 'denial_review')]];
    expect(await generateFollowUps(7)).toEqual([]);
    expect(state.inserted).toEqual([]);
  });

  it('still adds an appeal task to a denied claim with no denial task at all', async () => {
    state.selects = [[denied(1), denied(2)], [openTask(90, 1, 'denial_review')]];
    const created = await generateFollowUps(7);
    expect(created).toHaveLength(1);
    expect(state.inserted).toEqual([expect.objectContaining({ claimId: 2, followUpType: 'denial_appeal', priority: 'high' })]);
  });

  it('a review task on a claim that was reopened to draft becomes a correction task', async () => {
    state.selects = [[{ ...denied(1), status: 'draft' }], [openTask(90, 1, 'denial_review'), openTask(91, 1, 'aging_30')]];
    await generateFollowUps(7);
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].values).toMatchObject({ followUpType: 'correction_resubmit' });
    expect(state.inserted).toEqual([]);
  });
});

describe('the open queue headline', () => {
  it('counts a denial under review as an open denial, once per claim', () => {
    const { openDenials } = summarizeOpenQueue([
      { claimId: 1, followUpType: 'denial_review', amount: 100, overdue: false },
      { claimId: 2, followUpType: 'denial_appeal', amount: 150, overdue: false },
      { claimId: 2, followUpType: 'denial_review', amount: 150, overdue: false },
      { claimId: 3, followUpType: 'aging_30', amount: 80, overdue: false },
    ]);
    expect(openDenials).toBe(250);
  });
});
