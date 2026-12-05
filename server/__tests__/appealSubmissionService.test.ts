import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Proof that an appeal was sent: what the biller may enter, how it reads
 * back from the claim timeline, and the one follow-up task per claim.
 */

const H = vi.hoisted(() => ({
  state: {
    openTasks: [] as Array<{ id: number }>,
    eventRows: [] as any[],
    inserts: [] as any[],
    updates: [] as any[],
    fail: null as null | 'select' | 'insert' | 'update',
  },
}));

vi.mock('../db', () => {
  const result = (rows: any[], op: 'select' | 'update') => {
    const run = async () => {
      if (H.state.fail === op) throw new Error(`${op} failed`);
      return rows;
    };
    const chain: any = {
      where: () => chain,
      orderBy: () => chain,
      returning: () => chain,
      then: (ok: any, bad: any) => run().then(ok, bad),
    };
    return chain;
  };
  return {
    db: {
      select: () => ({
        from: (table: any) => result(table?.__name === 'claim_events' ? H.state.eventRows : H.state.openTasks, 'select'),
      }),
      insert: () => ({
        values: async (v: any) => {
          if (H.state.fail === 'insert') throw new Error('insert failed');
          H.state.inserts.push(v);
        },
      }),
      update: () => ({
        set: (v: any) => {
          H.state.updates.push(v);
          return result(H.state.openTasks, 'update');
        },
      }),
    },
  };
});
vi.mock('../../shared/schema', () => ({
  claimEvents: { __name: 'claim_events', practiceId: 'p', claimId: 'c', eventType: 'e', metadata: 'm', createdAt: 'ca', id: 'id' },
  claimFollowUps: { __name: 'claim_follow_ups', id: 'id', practiceId: 'p', claimId: 'c', followUpType: 't', status: 's' },
}));
vi.mock('drizzle-orm', () => ({
  and: (...a: any[]) => a,
  asc: (a: any) => a,
  eq: (a: any, b: any) => [a, b],
  inArray: (a: any, b: any) => [a, b],
}));
vi.mock('../services/logger', () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('../storage', () => ({ storage: {} }));

import {
  APPEAL_RESPONSE_FOLLOW_UP_TYPE,
  closeAppealResponseReminders,
  describeSubmission,
  ensureAppealResponseReminder,
  latestSubmissionsByAppeal,
  loadSubmissionsForClaims,
  parseAppealSubmission,
  responseDueDate,
  submissionFromEvent,
} from '../services/appealSubmissionService';

const TODAY = '2026-12-05';
const SENT = { method: 'fax' as const, sentDate: '2026-12-03', confirmationNumber: 'FX-88213', sentTo: '800-555-0100', note: null };
const event = (appealId: number, submission: any, eventType = 'appeal_submitted') => ({ eventType, metadata: { appealId, appealLevel: 'initial', submission } });

beforeEach(() => {
  H.state.openTasks = [];
  H.state.eventRows = [];
  H.state.inserts = [];
  H.state.updates = [];
  H.state.fail = null;
});

describe('parseAppealSubmission', () => {
  it('reads an empty body as sent today with nothing else recorded', () => {
    for (const body of [undefined, null, {}, [], 'x']) {
      expect(parseAppealSubmission(body, TODAY)).toEqual({
        ok: true,
        value: { method: null, sentDate: TODAY, confirmationNumber: null, sentTo: null, note: null },
      });
    }
  });

  it('keeps what the biller entered, trimmed', () => {
    expect(
      parseAppealSubmission({ method: 'fax', sentDate: '2026-12-03', confirmationNumber: '  FX-88213 ', sentTo: ' 800-555-0100 ', note: ' 14 pages ' }, TODAY),
    ).toEqual({ ok: true, value: { method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-88213', sentTo: '800-555-0100', note: '14 pages' } });
  });

  it.each(['portal', 'fax', 'mail', 'email', 'phone', 'other'])('accepts %s', (method) => {
    expect(parseAppealSubmission({ method }, TODAY)).toMatchObject({ ok: true, value: { method } });
  });

  it('refuses a way of sending it does not know', () => {
    for (const method of ['carrier pigeon', 7, {}, 'FAX']) {
      const out = parseAppealSubmission({ method }, TODAY);
      expect(out.ok).toBe(false);
      expect((out as any).message).toMatch(/^How it was sent must be one of: portal, fax, mail, email, phone, other$/);
    }
  });

  it('refuses a date that is not a real day, or is in the future', () => {
    for (const sentDate of ['12/03/2026', '2026-02-30', '2026-13-01', 20261203, 'yesterday']) {
      expect(parseAppealSubmission({ sentDate }, TODAY)).toEqual({ ok: false, message: 'The date sent must be a real date (YYYY-MM-DD)' });
    }
    expect(parseAppealSubmission({ sentDate: '2026-12-06' }, TODAY)).toEqual({ ok: false, message: 'The date sent cannot be in the future' });
    expect(parseAppealSubmission({ sentDate: TODAY }, TODAY)).toMatchObject({ ok: true, value: { sentDate: TODAY } });
  });

  it('refuses text that is too long or is not text', () => {
    expect(parseAppealSubmission({ confirmationNumber: 'x'.repeat(101) }, TODAY)).toMatchObject({ ok: false, message: expect.stringMatching(/confirmation number is too long/) });
    expect(parseAppealSubmission({ confirmationNumber: 'x'.repeat(100) }, TODAY).ok).toBe(true);
    expect(parseAppealSubmission({ sentTo: 'x'.repeat(201) }, TODAY).ok).toBe(false);
    expect(parseAppealSubmission({ note: 'x'.repeat(501) }, TODAY).ok).toBe(false);
    expect(parseAppealSubmission({ confirmationNumber: 12345 }, TODAY)).toEqual({ ok: false, message: 'The confirmation number must be text' });
    expect(parseAppealSubmission({ sentTo: ['a'] }, TODAY).ok).toBe(false);
  });

  it('takes line breaks and other control characters out of a reference', () => {
    expect(parseAppealSubmission({ confirmationNumber: 'FX-1\r\nInjected: line\u0000' }, TODAY)).toMatchObject({
      ok: true,
      value: { confirmationNumber: 'FX-1 Injected: line' },
    });
    expect(parseAppealSubmission({ sentTo: ' \n\t ' }, TODAY)).toMatchObject({ ok: true, value: { sentTo: null } });
  });
});

describe('describeSubmission and responseDueDate', () => {
  it('says how, when and the confirmation number', () => {
    expect(describeSubmission(SENT)).toBe('by fax on 2026-12-03, confirmation FX-88213');
    expect(describeSubmission({ ...SENT, method: 'portal', confirmationNumber: null })).toBe('through the payer portal on 2026-12-03');
    expect(describeSubmission({ ...SENT, method: 'other', confirmationNumber: null })).toBe('on 2026-12-03');
    expect(describeSubmission({ ...SENT, method: null })).toBe('on 2026-12-03, confirmation FX-88213');
  });

  it('puts the follow-up 30 days after the sending day, across a month and a year end', () => {
    expect(responseDueDate('2026-12-03')).toBe('2027-01-02');
    expect(responseDueDate('2026-01-30')).toBe('2026-03-01');
    expect(responseDueDate('2028-01-31')).toBe('2028-03-01');
  });
});

describe('reading a sending back from the timeline', () => {
  it('reads the record written on an appeal_submitted event', () => {
    expect(submissionFromEvent(event(5, SENT))).toEqual({ appealId: 5, ...SENT });
  });

  it('ignores events that are not a recorded sending', () => {
    expect(submissionFromEvent(event(5, SENT, 'note_added'))).toBeNull();
    expect(submissionFromEvent({ eventType: 'appeal_submitted', metadata: { appealId: 5 } })).toBeNull();
    expect(submissionFromEvent({ eventType: 'appeal_submitted', metadata: { submission: SENT } })).toBeNull();
    expect(submissionFromEvent(event(5, { ...SENT, sentDate: 'soon' }))).toBeNull();
    expect(submissionFromEvent(null)).toBeNull();
  });

  it('drops a method it does not know rather than showing it', () => {
    expect(submissionFromEvent(event(5, { ...SENT, method: 'telepathy' }))).toMatchObject({ method: null, sentDate: '2026-12-03' });
  });

  it('keeps the latest sending per appeal', () => {
    const map = latestSubmissionsByAppeal([
      event(5, { ...SENT, confirmationNumber: 'FIRST' }),
      event(6, { ...SENT, method: 'mail' }),
      event(5, { ...SENT, confirmationNumber: 'SECOND', sentDate: '2026-12-04' }),
    ]);
    expect(map.get(5)).toMatchObject({ confirmationNumber: 'SECOND', sentDate: '2026-12-04' });
    expect(map.get(6)).toMatchObject({ method: 'mail' });
    expect(map.size).toBe(2);
  });

  it('loads them for a set of claims, and returns nothing when the read fails', async () => {
    H.state.eventRows = [event(5, SENT)];
    expect((await loadSubmissionsForClaims(7, [42, 42, 43])).get(5)).toMatchObject({ method: 'fax' });
    expect((await loadSubmissionsForClaims(7, [])).size).toBe(0);
    H.state.fail = 'select';
    expect((await loadSubmissionsForClaims(7, [42])).size).toBe(0);
  });
});

describe('the follow-up task', () => {
  const params = { practiceId: 7, claimId: 42, appealId: 5, claimLabel: 'CLM-1001', submission: SENT };

  it('opens one task for the claim, due 30 days after the sending day', async () => {
    const result = await ensureAppealResponseReminder(params);
    expect(result).toEqual({ dueDate: '2027-01-02', created: true, updated: false });
    expect(H.state.inserts).toHaveLength(1);
    expect(H.state.inserts[0]).toMatchObject({
      claimId: 42,
      practiceId: 7,
      followUpType: APPEAL_RESPONSE_FOLLOW_UP_TYPE,
      status: 'pending',
      priority: 'medium',
    });
    expect((H.state.inserts[0].dueDate as Date).toISOString()).toBe('2027-01-02T00:00:00.000Z');
    expect(H.state.inserts[0].notes).toBe(
      'Appeal #5 on claim CLM-1001 was sent by fax on 2026-12-03, confirmation FX-88213. ' +
        'If the payer has not answered by 2027-01-02, call for status and note what they say. Record the outcome on the appeal when it arrives.',
    );
  });

  it('moves the day on the task already open instead of opening a second', async () => {
    H.state.openTasks = [{ id: 31 }];
    const result = await ensureAppealResponseReminder({ ...params, submission: { ...SENT, sentDate: '2026-12-05' } });
    expect(result).toEqual({ dueDate: '2027-01-04', created: false, updated: true });
    expect(H.state.inserts).toHaveLength(0);
    expect(H.state.updates).toHaveLength(1);
    expect((H.state.updates[0].dueDate as Date).toISOString()).toBe('2027-01-04T00:00:00.000Z');
    expect(H.state.updates[0].snoozedUntil).toBeNull();
  });

  it.each(['select', 'insert'] as const)('reports a failed %s and does not throw', async (op) => {
    H.state.fail = op;
    const result = await ensureAppealResponseReminder(params);
    expect(result).toMatchObject({ dueDate: '2027-01-02', created: false, updated: false, error: `${op} failed` });
  });

  it('closes the open task when the payer has answered', async () => {
    H.state.openTasks = [{ id: 31 }];
    expect(await closeAppealResponseReminders(7, 42, 'biller-7')).toBe(1);
    expect(H.state.updates[0]).toMatchObject({ status: 'completed', completedBy: 'biller-7' });
    expect(H.state.updates[0].completedAt).toBeInstanceOf(Date);
  });

  it('closing never throws', async () => {
    H.state.fail = 'update';
    expect(await closeAppealResponseReminders(7, 42)).toBe(0);
  });
});
