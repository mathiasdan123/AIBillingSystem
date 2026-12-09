/**
 * Denial triage on a claim: reading the verdict and a biller setting a
 * different one. Storage and the database are stand-ins; no real data.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  caller: { role: 'billing', practiceId: 22, platform: false, sub: 'biller-1' } as any,
  claims: new Map<number, any>(),
  events: [] as any[],
  followUpUpdates: [] as any[],
  openFollowUps: 1,
}));

vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: H.caller.sub } };
    req.userRole = H.caller.role;
    req.userPracticeId = H.caller.practiceId;
    req.isPlatformAdmin = H.caller.platform;
    next();
  },
}));
vi.mock('../storage', () => ({
  storage: {
    getClaim: vi.fn(async (id: number) => H.claims.get(id)),
    getClaimEvents: vi.fn(async (practiceId: number, claimId: number) =>
      H.events.filter((e) => e.practiceId === practiceId && e.claimId === claimId)),
    createClaimEvent: vi.fn(async (event: any) => {
      H.events.push(event);
      return event;
    }),
  },
}));
vi.mock('../db', () => ({
  db: {
    update: () => ({
      set: (values: any) => ({
        where: () => ({
          returning: async () => {
            H.followUpUpdates.push(values);
            return Array.from({ length: H.openFollowUps }, (_, i) => ({ id: 900 + i }));
          },
        }),
      }),
    }),
  },
}));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../aiAppealGenerator', () => ({ appealGenerator: { generateAppeal: vi.fn() } }));
vi.mock('../services/claimAutoFixService', () => ({ applyAutoFixableCorrections: vi.fn() }));

import claimTriageRouter from '../routes/claim-triage';
import { storedTriageFromEvents } from '../services/denialTriageService';

const OWN = 22;
const OTHER = 11;
const app = express();
app.use(express.json());
app.use('/api/claims', claimTriageRouter);

const duplicateEvent = (claimId: number, practiceId = OWN) => ({
  claimId, practiceId, eventType: 'note_added', summary: 'Denial triage: Duplicate (CO-18).',
  metadata: { triage: { verdict: 'duplicate', codes: ['CO-18'], draftAppeal: false, basis: 'reason_code', mixed: false, rulesVersion: 1, source: 'era' } },
});

beforeEach(() => {
  H.caller = { role: 'billing', practiceId: OWN, platform: false, sub: 'biller-1' };
  H.claims = new Map<number, any>([
    [7, { id: 7, practiceId: OWN, status: 'denied', claimNumber: 'SYN-7', denialReason: 'CO-18: Contractual Obligations: Duplicate claim/service' }],
    [8, { id: 8, practiceId: OWN, status: 'submitted', claimNumber: 'SYN-8', denialReason: null }],
    [9, { id: 9, practiceId: OTHER, status: 'denied', claimNumber: 'SYN-9', denialReason: 'CO-197: Contractual Obligations: Precertification absent' }],
    [10, { id: 10, practiceId: OWN, status: 'denied', claimNumber: 'SYN-10', denialReason: 'medical necessity' }],
  ]);
  H.events = [];
  H.followUpUpdates = [];
  H.openFollowUps = 1;
});

describe('GET /api/claims/:id/triage', () => {
  it('returns the recorded verdict with its label, next step and codes', async () => {
    H.events.push(duplicateEvent(7));
    const res = await request(app).get('/api/claims/7/triage');
    expect(res.status).toBe(200);
    expect(res.body.triage).toMatchObject({
      verdict: 'duplicate', label: 'Duplicate', summary: 'Duplicate (CO-18)', codes: ['CO-18'],
      basis: 'reason_code', recorded: true, setByBiller: false, note: null,
    });
    expect(res.body.triage.nextStep).toMatch(/Confirm the original claim was processed/);
    expect(res.body.choices.map((c: any) => c.verdict)).toEqual(['appeal_candidate', 'correct_and_resend', 'coverage', 'duplicate', 'patient_responsibility']);
  });

  it('with nothing recorded, works the verdict out from the denial reason and says it is not recorded', async () => {
    const res = await request(app).get('/api/claims/7/triage');
    expect(res.body.triage).toMatchObject({ verdict: 'duplicate', recorded: false, setByBiller: false });
    const freeText = await request(app).get('/api/claims/10/triage');
    expect(freeText.body.triage).toMatchObject({ verdict: 'appeal_candidate', basis: 'no_code', codes: [], recorded: false });
    expect(H.events).toEqual([]); // reading never records
  });

  it('a claim that is not denied has no verdict', async () => {
    const res = await request(app).get('/api/claims/8/triage');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ claimId: 8, claimStatus: 'submitted', triage: null });
  });

  it("another practice's claim reads as missing, for every kind of caller, whatever practice the request names", async () => {
    const missing = await request(app).get('/api/claims/999/triage');
    expect(missing.status).toBe(404);
    for (const caller of [
      { role: 'billing', practiceId: OWN, platform: false, sub: 'biller-1' },
      { role: 'admin', practiceId: OWN, platform: false, sub: 'admin-1' },
      { role: 'admin', practiceId: OWN, platform: true, sub: 'platform-1' },
    ]) {
      H.caller = caller;
      for (const url of ['/api/claims/9/triage', `/api/claims/9/triage?practiceId=${OTHER}`]) {
        const res = await request(app).get(url);
        expect(res.status, `${caller.sub} ${url}`).toBe(404);
        expect(res.body, `${caller.sub} ${url}`).toEqual(missing.body);
      }
    }
  });

  it('an account with no practice is refused', async () => {
    H.caller = { role: 'admin', practiceId: null, platform: true, sub: 'orphan' };
    const res = await request(app).get('/api/claims/7/triage');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NO_PRACTICE');
  });

  it('rejects an id that is not a positive whole number', async () => {
    for (const id of ['abc', '0', '-3', '1.5']) {
      expect((await request(app).get(`/api/claims/${id}/triage`)).status, id).toBe(400);
    }
  });
});

describe('POST /api/claims/:id/triage', () => {
  const set = (id: number | string, body: any) => request(app).post(`/api/claims/${id}/triage`).send(body);

  it('records the biller\'s verdict with who and why, and moves the open task to match', async () => {
    H.events.push(duplicateEvent(7));
    const res = await set(7, { verdict: 'appeal_candidate', note: '  Original was never processed; payer confirmed by phone.  ' });

    expect(res.status).toBe(200);
    expect(res.body.triage).toMatchObject({
      verdict: 'appeal_candidate', label: 'Appeal candidate', basis: 'manual', setByBiller: true, recorded: true,
      codes: ['CO-18'], note: 'Original was never processed; payer confirmed by phone.',
    });
    expect(res.body.triage.nextStep).toMatch(/Create the appeal from the claim/);
    expect(res.body.message).toBe('Verdict set to "Appeal candidate". Nothing was sent to the payer.');
    expect(res.body.followUpsUpdated).toBe(1);

    const event = H.events.at(-1);
    expect(event).toMatchObject({ claimId: 7, practiceId: OWN, eventType: 'note_added', createdBy: 'biller-1' });
    expect(event.summary).toMatch(/^Denial triage set by biller: Appeal candidate \(CO-18\) \(was Duplicate\)\. Reason: Original was never processed/);
    expect(event.metadata).toMatchObject({
      previousVerdict: 'duplicate',
      triage: { verdict: 'appeal_candidate', basis: 'manual', draftAppeal: false, source: 'biller', overriddenBy: 'biller-1', codes: ['CO-18'] },
    });
    // What the pipeline will read on its next run.
    expect(storedTriageFromEvents(H.events)).toMatchObject({ verdict: 'appeal_candidate', basis: 'manual', note: 'Original was never processed; payer confirmed by phone.' });

    expect(H.followUpUpdates).toHaveLength(1);
    expect(H.followUpUpdates[0]).toMatchObject({ followUpType: 'denial_appeal', priority: 'high' });
    expect(H.followUpUpdates[0].notes).toContain('Triage set by biller: Appeal candidate (CO-18).');
  });

  it('a verdict that is not an appeal moves the task to a review task', async () => {
    const res = await set(10, { verdict: 'patient_responsibility', note: 'Deductible not met, per the payer portal.' });
    expect(res.status).toBe(200);
    expect(H.followUpUpdates[0]).toMatchObject({ followUpType: 'denial_review', priority: 'medium' });
    expect(H.events.at(-1).summary).not.toMatch(/\(was /);
    expect(H.events.at(-1).metadata.previousVerdict).toBeNull();
  });

  it('works when the claim has no open task, and says none was updated', async () => {
    H.openFollowUps = 0;
    const res = await set(7, { verdict: 'coverage', note: 'Coverage ended before the visit.' });
    expect(res.status).toBe(200);
    expect(res.body.followUpsUpdated).toBe(0);
  });

  it('admin and billing may set it; a therapist may not', async () => {
    H.caller = { role: 'admin', practiceId: OWN, platform: false, sub: 'admin-1' };
    expect((await set(7, { verdict: 'coverage', note: 'Coverage ended.' })).status).toBe(200);
    H.caller = { role: 'therapist', practiceId: OWN, platform: false, sub: 'therapist-1' };
    const res = await set(7, { verdict: 'duplicate', note: 'Looks like a duplicate.' });
    expect(res.status).toBe(403);
    expect(H.events).toHaveLength(1);
  });

  it('needs a known verdict and a reason', async () => {
    for (const body of [
      {},
      { verdict: 'duplicate' },
      { verdict: 'duplicate', note: 'ok' },
      { verdict: 'duplicate', note: '   ' },
      { verdict: 'takeback', note: 'Reversal of the September payment.' },
      { verdict: 'contractual', note: 'Agreed write-off.' },
      { verdict: 'write_off', note: 'Just close it.' },
      { verdict: 'duplicate', note: 'x'.repeat(501) },
    ]) {
      const res = await set(7, body);
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect(H.events).toEqual([]);
    expect(H.followUpUpdates).toEqual([]);
  });

  it('only a denied claim can have its verdict set', async () => {
    const res = await set(8, { verdict: 'duplicate', note: 'Sent twice.' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('not_denied');
    expect(H.events).toEqual([]);
  });

  it('setting the same verdict twice is refused, not recorded twice', async () => {
    expect((await set(7, { verdict: 'coverage', note: 'Coverage ended.' })).status).toBe(200);
    const again = await set(7, { verdict: 'coverage', note: 'Coverage ended, still.' });
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('unchanged');
    expect(H.events).toHaveLength(1);
  });

  it("another practice's claim cannot be set, by anyone, and nothing is written", async () => {
    for (const caller of [
      { role: 'billing', practiceId: OWN, platform: false, sub: 'biller-1' },
      { role: 'admin', practiceId: OWN, platform: true, sub: 'platform-1' },
    ]) {
      H.caller = caller;
      for (const url of ['/api/claims/9/triage', `/api/claims/9/triage?practiceId=${OTHER}`]) {
        const res = await request(app).post(url).send({ verdict: 'duplicate', note: 'Sent twice.', practiceId: OTHER });
        expect(res.status, `${caller.sub} ${url}`).toBe(404);
      }
    }
    expect(H.events).toEqual([]);
    expect(H.followUpUpdates).toEqual([]);
  });

  it('an account with no practice is refused and nothing is written', async () => {
    H.caller = { role: 'admin', practiceId: null, platform: true, sub: 'orphan' };
    const res = await set(7, { verdict: 'duplicate', note: 'Sent twice.' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NO_PRACTICE');
    expect(H.events).toEqual([]);
  });
});
