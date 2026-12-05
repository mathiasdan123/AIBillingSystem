/**
 * ERA line-item auto-matching — the match/post split.
 *
 * What these pin, and why each matters with real money:
 *
 *  - CLP01 claim-reference matching: the 837 sends claims.claimNumber as
 *    patientControlNumber and the payer echoes it back, so a reference match
 *    names OUR OWN claim. It links even when the payer mangles the patient
 *    name — but never when the money disagrees with the claim.
 *  - Ambiguity is a human's call: several plausible claims, or a reference
 *    that fits more than one, leaves the line unmatched with a visible
 *    review reason. Auto-match never guesses where dollars land.
 *  - Idempotency: the poller re-sees transactions by design (the cursor
 *    rewinds 90 minutes every run), so re-matching must be a no-op for
 *    every line already matched — and a manual match is never overwritten.
 *  - Matching posts nothing. Posting is a separate step, gated by
 *    ERA_AUTO_POST in the poller, and autoMatchRemittance posts each
 *    auto-matched line's payment exactly once.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const H = vi.hoisted(() => ({
  state: {
    remittance: null as any,
    claims: [] as any[],
    claimLines: [] as any[],
    cptCodes: [] as any[],
    feeSchedules: [] as any[],
    lineItemUpdateCount: 0,
    claimUpdates: [] as any[],
    remitUpdates: [] as any[],
    postings: [] as any[],
    failLineUpdate: null as null | ((values: any) => boolean),
  },
  postPayment: vi.fn(),
  ensureFollowUp: vi.fn(),
  applyDenial: vi.fn(),
  applyTakebacks: vi.fn(async (..._args: any[]) => ({ takebacksRecorded: 0, takebackFailures: [] as any[] })),
}));

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../services/phiEncryptionService', () => ({
  decryptRemittanceLineItem: (i: any) => i,
  decryptField: (v: any) => v,
}));
vi.mock('../services/paymentPostingService', () => ({ postPayment: H.postPayment }));
vi.mock('../services/eraDenialService', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  applyRemittanceDenialToLine: H.applyDenial,
}));
vi.mock('../services/underpaymentPipelineService', () => ({
  ensureUnderpaymentFollowUp: H.ensureFollowUp,
}));
vi.mock('../services/eraTakebackService', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  applyPendingTakebacks: H.applyTakebacks,
}));
vi.mock('../storage', () => ({ storage: {} }));

vi.mock('../db', async () => {
  // Pull real table objects so from(table) can be told apart by identity.
  // (schema has no dependency on ../db, so importing it here is safe.)
  const schema = await import('@shared/schema');
  const tables = () => schema;

  /** Recursively pull bound parameter values out of a drizzle SQL tree. */
  const paramValues = (node: any, out: any[] = []): any[] => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const n of node) paramValues(n, out);
      return out;
    }
    if ('value' in node && 'encoder' in node) {
      out.push(node.value);
      return out;
    }
    if (node.queryChunks) paramValues(node.queryChunks, out);
    return out;
  };

  const rowsFor = (table: any, shape: any): any[] => {
    const { claims, claimLineItems, cptCodes, remittanceLineItems, feeSchedules } = tables();
    const s = H.state;
    if (table === claims) {
      if (shape && 'patientFirstName' in shape) return s.claims.map((c: any) => ({ ...c }));
      return s.claims.map((c: any) => ({ claimId: c.claimId, claimNumber: c.claimNumber }));
    }
    if (table === claimLineItems) return s.claimLines.map((l: any) => ({ ...l }));
    if (table === cptCodes) return s.cptCodes.map((c: any) => ({ ...c }));
    if (table === feeSchedules) return s.feeSchedules.map((f: any) => ({ ...f }));
    if (table === remittanceLineItems) return s.remittance.lineItems.map((li: any) => ({ ...li }));
    return [];
  };

  const makeBuilder = (shape: any) => {
    let table: any = null;
    const b: any = {
      from: (t: any) => ((table = t), b),
      innerJoin: () => b,
      where: () => b,
      orderBy: () => b,
      limit: () => b,
      then: (resolve: any, reject: any) => {
        try {
          return Promise.resolve(rowsFor(table, shape)).then(resolve, reject);
        } catch (e) {
          return Promise.reject(e).then(resolve, reject);
        }
      },
    };
    return b;
  };

  const db: any = {
    select: (shape?: any) => makeBuilder(shape),
    selectDistinct: (shape?: any) => makeBuilder(shape),
    update: (table: any) => ({
      set: (values: any) => ({
        where: (cond: any) => {
          const { claims, remittanceLineItems, remittanceAdvice } = tables();
          const s = H.state;
          if (table === remittanceLineItems) {
            if (s.failLineUpdate && s.failLineUpdate(values)) return Promise.reject(new Error('db down'));
            const id = paramValues(cond).find((v) => typeof v === 'number');
            const line = s.remittance.lineItems.find((li: any) => li.id === id);
            if (line) Object.assign(line, values);
            s.lineItemUpdateCount++;
          } else if (table === claims) {
            s.claimUpdates.push(values);
          } else if (table === remittanceAdvice) {
            s.remitUpdates.push(values);
            H.state.remittance.status = values.status;
          }
          return Promise.resolve([]);
        },
      }),
    }),
    query: {
      remittanceAdvice: {
        findFirst: async () => {
          const r = H.state.remittance;
          if (!r) return undefined;
          return { ...r, lineItems: r.lineItems.map((li: any) => ({ ...li })) };
        },
      },
    },
  };
  return { db, getDb: () => db };
});

import { DENIAL_PENDING_MARKER, POSTING_CONFIRMED_MARKER } from '../services/eraDenialService';
import {
  matchRemittanceLineItems,
  autoMatchRemittance,
} from '../services/eraAutoMatchService';

const claim = (over: any = {}) => ({
  claimId: 7,
  claimNumber: 'CLM-1001',
  patientId: 70,
  patientFirstName: 'John',
  patientLastName: 'Smith',
  totalAmount: '250.00',
  status: 'submitted',
  createdAt: new Date('2026-08-01'),
  ...over,
});

const line = (over: any = {}) => ({
  id: 1,
  remittanceId: 500,
  claimId: null,
  status: 'unmatched',
  patientName: 'John Smith',
  memberId: 'M1',
  claimReference: null,
  payerClaimId: null,
  serviceDate: '2026-08-12',
  cptCode: '97153',
  chargedAmount: '250.00',
  allowedAmount: '200.00',
  paidAmount: '160.00',
  adjustmentAmount: '90.00',
  patientResponsibility: '40.00',
  matchType: null,
  matchedAt: null,
  matchReviewReason: null,
  autoPostedAt: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  H.state.remittance = {
    id: 500,
    practiceId: 1,
    payerName: 'Horizon BCBS NJ',
    checkNumber: 'CHK-1',
    checkDate: '2026-08-20',
    receivedDate: '2026-08-21',
    status: 'pending',
    lineItems: [],
  };
  H.state.claims = [];
  H.state.failLineUpdate = null;
  H.state.claimLines = [];
  H.state.cptCodes = [];
  H.state.feeSchedules = [];
  H.state.lineItemUpdateCount = 0;
  H.state.claimUpdates = [];
  H.state.remitUpdates = [];
  H.postPayment.mockResolvedValue({ id: 1 });
});

describe('matchRemittanceLineItems — claim reference (CLP01)', () => {
  it('links a line to the claim named by its claim reference', async () => {
    H.state.claims = [claim()];
    // Payer mangled the name — the reference is OUR claim number and wins.
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001', patientName: 'SMITH^JOHN Q' })];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result).not.toBeNull();
    expect(result!.linked).toBe(1);
    const li = H.state.remittance.lineItems[0];
    expect(li.claimId).toBe(7);
    expect(li.status).toBe('matched');
    expect(li.matchType).toBe('claim_number');
    expect(li.matchReviewReason).toBeNull();
  });

  it('matches the reference case-insensitively and via the CLM{id} fallback', async () => {
    H.state.claims = [claim({ claimId: 9, claimNumber: null })];
    H.state.remittance.lineItems = [line({ claimReference: 'clm9', patientName: 'Nobody Known' })];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result!.linked).toBe(1);
    expect(H.state.remittance.lineItems[0].claimId).toBe(9);
  });

  it('leaves the line unmatched when the referenced claim disagrees on amount', async () => {
    H.state.claims = [claim({ totalAmount: '250.00' })];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001', chargedAmount: '990.00' })];

    const result = await matchRemittanceLineItems(1, 500);

    // The reference says one claim, the money says otherwise — a human must
    // decide. Never link on a guess.
    expect(result!.linked).toBe(0);
    expect(result!.needsReview).toBe(1);
    const li = H.state.remittance.lineItems[0];
    expect(li.claimId).toBeNull();
    expect(li.status).toBe('unmatched');
    expect(li.matchReviewReason).toBe('claim_number_amount_mismatch');
  });

  it('tolerates a sub-dollar amount difference on a reference match', async () => {
    H.state.claims = [claim({ totalAmount: '250.00' })];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001', chargedAmount: '250.75' })];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result!.linked).toBe(1);
    expect(H.state.remittance.lineItems[0].claimId).toBe(7);
  });

  it('accepts a per-service-line charge on a multi-line claim', async () => {
    H.state.claims = [claim({ totalAmount: '400.00' })];
    H.state.claimLines = [
      { id: 1, claimId: 7, cptCodeId: 1, dateOfService: '2026-08-12', amount: '250.00' },
      { id: 2, claimId: 7, cptCodeId: 2, dateOfService: '2026-08-12', amount: '150.00' },
    ];
    // An 835 SVC line carries the line charge, not the claim total.
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001', chargedAmount: '150.00' })];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result!.linked).toBe(1);
  });

  it('flags a reference that fits more than one claim instead of picking one', async () => {
    H.state.claims = [
      claim({ claimId: 7, claimNumber: 'CLM-1001' }),
      claim({ claimId: 8, claimNumber: 'clm-1001', patientId: 71 }),
    ];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001' })];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result!.linked).toBe(0);
    expect(H.state.remittance.lineItems[0].matchReviewReason).toBe('ambiguous_claim_reference');
    expect(H.state.remittance.lineItems[0].claimId).toBeNull();
  });
});

describe('matchRemittanceLineItems — scored fallback and ambiguity', () => {
  it('falls back to identity scoring when there is no usable reference', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [line({ claimReference: null })];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result!.linked).toBe(1);
    const li = H.state.remittance.lineItems[0];
    expect(li.claimId).toBe(7);
    expect(li.matchType).toContain('exact_name');
  });

  it('leaves the line unmatched when several claims are equally plausible', async () => {
    // Same patient, two submitted claims, and the line carries nothing that
    // separates them: both score identically on name alone.
    H.state.claims = [
      claim({ claimId: 7, claimNumber: 'A', totalAmount: '999.00' }),
      claim({ claimId: 8, claimNumber: 'B', totalAmount: '888.00' }),
    ];
    H.state.remittance.lineItems = [
      line({ claimReference: null, serviceDate: null, cptCode: null, chargedAmount: null }),
    ];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result!.linked).toBe(0);
    expect(result!.needsReview).toBe(1);
    const li = H.state.remittance.lineItems[0];
    expect(li.status).toBe('unmatched');
    expect(li.claimId).toBeNull();
    expect(li.matchReviewReason).toBe('multiple_candidates');
  });

  it('still links when corroboration clearly separates one claim from the rest', async () => {
    H.state.cptCodes = [{ id: 42, code: '97153' }];
    H.state.claimLines = [
      { id: 1, claimId: 7, cptCodeId: 42, dateOfService: '2026-08-12', amount: '250.00' },
    ];
    H.state.claims = [
      claim({ claimId: 7, claimNumber: 'A' }), // name + date + cpt + amount
      claim({ claimId: 8, claimNumber: 'B', totalAmount: '888.00' }), // name only
    ];
    H.state.remittance.lineItems = [line({ claimReference: null })];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result!.linked).toBe(1);
    expect(H.state.remittance.lineItems[0].claimId).toBe(7);
  });

  it('matches nothing below the identity threshold', async () => {
    H.state.claims = [claim({ patientFirstName: 'Ada', patientLastName: 'Lovelace' })];
    H.state.remittance.lineItems = [line({ patientName: 'John Smith', claimReference: null })];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result!.linked).toBe(0);
    expect(result!.needsReview).toBe(0);
    expect(H.state.remittance.lineItems[0].status).toBe('unmatched');
  });
});

describe('matchRemittanceLineItems — idempotency and manual matches', () => {
  it('is a no-op on re-run: matched lines are never re-decided', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001' })];

    const first = await matchRemittanceLineItems(1, 500);
    expect(first!.linked).toBe(1);
    const updatesAfterFirst = H.state.lineItemUpdateCount;

    // The poller rewinds its cursor 90 minutes every run, so the same
    // remittance is re-seen by design. Nothing may change on the re-run.
    const second = await matchRemittanceLineItems(1, 500);
    expect(second!.linked).toBe(0);
    expect(second!.total).toBe(0);
    expect(H.state.lineItemUpdateCount).toBe(updatesAfterFirst);
  });

  it('never overwrites a manual match, even when the reference disagrees', async () => {
    H.state.claims = [claim({ claimId: 7, claimNumber: 'CLM-1001' })];
    // A human already put this line on claim 99. The reference points at 7.
    H.state.remittance.lineItems = [
      line({ status: 'matched', claimId: 99, matchType: 'manual', claimReference: 'CLM-1001' }),
    ];

    const result = await matchRemittanceLineItems(1, 500);

    expect(result!.total).toBe(0);
    expect(H.state.remittance.lineItems[0].claimId).toBe(99);
    expect(H.state.remittance.lineItems[0].matchType).toBe('manual');
    expect(H.state.lineItemUpdateCount).toBe(0);
  });

  it('posts NO payment — matching is not the money step', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001' })];

    await matchRemittanceLineItems(1, 500);

    expect(H.postPayment).not.toHaveBeenCalled();
    expect(H.ensureFollowUp).not.toHaveBeenCalled();
  });

  it('returns null for a remittance that does not exist for the practice', async () => {
    H.state.remittance = null;
    expect(await matchRemittanceLineItems(1, 500)).toBeNull();
  });
});

describe('autoMatchRemittance — posting the matched lines', () => {
  it('matches and posts a fresh remittance in one pass', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001' })];

    const result = await autoMatchRemittance(1, 500, 'user-1');

    expect(result!.matched).toBe(1);
    expect(result!.posted).toBe(1);
    expect(H.postPayment).toHaveBeenCalledTimes(1);
    const [practiceId, posting] = H.postPayment.mock.calls[0];
    expect(practiceId).toBe(1);
    expect(posting.claimId).toBe(7);
    expect(posting.source).toBe('era');
    expect(posting.paymentAmount).toBe('160.00');
    expect(H.state.remittance.lineItems[0].autoPostedAt).not.toBeNull();
    // Everything matched and posted — the remittance is done.
    expect(H.state.remitUpdates.at(-1).status).toBe('processed');
  });

  it('posts a line an earlier match-only pass linked while auto-post was off', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [
      line({ status: 'matched', claimId: 7, matchType: 'claim_number', autoPostedAt: null }),
    ];

    const result = await autoMatchRemittance(1, 500, 'user-1');

    expect(result!.matched).toBe(0); // nothing new to match…
    expect(result!.posted).toBe(1); // …but the money gets recorded
    expect(result!.total).toBe(1);
    expect(H.postPayment).toHaveBeenCalledTimes(1);
  });

  it('never re-posts: a second run records nothing new', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001' })];

    await autoMatchRemittance(1, 500, null);
    await autoMatchRemittance(1, 500, null);

    // The second run must not double-count the payment — postPayment does
    // not dedupe ERA postings, so this gate is the only defence.
    expect(H.postPayment).toHaveBeenCalledTimes(1);
  });

  it('does not post legacy or manual matches', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [
      // Matched before the split existed: posted under the old fused path.
      line({ id: 1, status: 'matched', claimId: 7, matchType: null }),
      // Matched by a human: the manual-match route posted it itself.
      line({ id: 2, status: 'matched', claimId: 7, matchType: 'manual' }),
    ];

    const result = await autoMatchRemittance(1, 500, null);

    expect(result!.posted).toBe(0);
    expect(H.postPayment).not.toHaveBeenCalled();
  });

  it('surfaces a posting failure and leaves the line eligible for retry', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001' })];
    H.postPayment.mockRejectedValueOnce(new Error('db down'));

    const result = await autoMatchRemittance(1, 500, null);

    expect(result!.postingFailures).toEqual([{ claimId: 7, lineItemId: 1 }]);
    expect(H.state.remittance.lineItems[0].autoPostedAt).toBeNull();
    // Matched-but-unposted must NOT read as done.
    expect(H.state.remitUpdates.at(-1).status).toBe('pending');

    // The button can be pressed again once the underlying problem is fixed.
    const retry = await autoMatchRemittance(1, 500, null);
    expect(retry!.posted).toBe(1);
  });
});

describe('autoMatchRemittance — denials and reason codes (demo billing test 2026-11-19, #497)', () => {
  const DENIED = {
    claimReference: 'CLM-1001',
    claimStatusCode: '4',
    chargedAmount: '100.00',
    allowedAmount: null,
    paidAmount: '0.00',
    adjustmentAmount: '100.00',
    patientResponsibility: '0.00',
    adjustmentReasonCodes: [{ code: 'CO-197', description: 'Contractual Obligations: Precertification/authorization/notification absent' }],
    remarkCodes: [],
    denialAppliedAt: null,
    denialError: null,
  };
  const applied = { applied: true, denied: true, claimStatus: 'denied', pipeline: { ran: true, appealCreated: true, appealReused: false, appealId: 91, followUpCreated: true } };
  const failed = { applied: false, denied: true, claimStatus: 'denied', pipeline: { ran: true, appealCreated: false, appealReused: false, followUpCreated: false, error: 'AI generator unavailable' } };

  // What the real applyRemittanceDenialToLine leaves on the line in the
  // database (the final 'processed' check re-reads the lines).
  const denialStep = (result: any) => async (_practiceId: number, line: any) => {
    const stored = H.state.remittance.lineItems.find((l: any) => l.id === line.id);
    if (stored) {
      if (result.applied) { stored.denialAppliedAt = new Date(); stored.denialError = null; }
      else stored.denialError = result.pipeline.error;
    }
    return result;
  };

  beforeEach(() => {
    H.applyDenial.mockImplementation(denialStep(applied));
  });

  it('carries the CARC / RARC onto the posting; money posting itself is unchanged', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [
      line({ claimReference: 'CLM-1001', claimStatusCode: '1', adjustmentReasonCodes: ['45', '2'], remarkCodes: ['N130'] }),
    ];

    const result = await autoMatchRemittance(1, 500, 'user-1');

    expect(result!.posted).toBe(1);
    expect(H.postPayment.mock.calls[0][1]).toMatchObject({
      source: 'era',
      claimId: 7,
      paymentAmount: '160.00',
      adjustmentReason: '45: Charge exceeds fee schedule/maximum allowable/contracted/legislated amount; 2: Coinsurance amount',
      remarkCode: 'N130',
    });
    expect(H.state.remittance.lineItems[0].autoPostedAt).not.toBeNull();
    // Processed as primary: a write-off, not a denial — the post-success
    // marker is the posting confirmation, and no denial step runs.
    expect(H.state.remittance.lineItems[0].denialError).toBe(POSTING_CONFIRMED_MARKER);
    expect(H.applyDenial).not.toHaveBeenCalled();
    expect(H.state.remitUpdates.at(-1).status).toBe('processed');
  });

  it('posting succeeds: writes the denial-pending marker in the same flow, then applies the denial', async () => {
    H.state.claims = [claim({ totalAmount: '100.00' })];
    H.state.remittance.lineItems = [line(DENIED)];
    const markerAtCall: any[] = [];
    H.applyDenial.mockImplementation(async (p: number, l: any) => {
      markerAtCall.push(l.denialError);
      return denialStep(applied)(p, l);
    });

    const result = await autoMatchRemittance(1, 500, 'user-1');

    expect(result!.posted).toBe(1);
    expect(result!.denialsApplied).toBe(1);
    expect(result!.denialFailures).toEqual([]);
    expect(result!.linesNeedingReview).toEqual([]);
    expect(H.postPayment.mock.calls[0][1]).toMatchObject({ paymentAmount: '0.00', adjustmentAmount: '100.00' });
    expect(H.applyDenial).toHaveBeenCalledTimes(1);
    const [practiceId, li, opts] = H.applyDenial.mock.calls[0];
    expect([practiceId, li.id, li.claimId]).toEqual([1, 1, 7]);
    expect(markerAtCall).toEqual([DENIAL_PENDING_MARKER]); // the proof the step ran on, written to the DB first
    expect(H.state.lineItemUpdateCount).toBeGreaterThanOrEqual(3); // match, autoPostedAt, denial-pending marker
    expect(opts).toMatchObject({ remittanceId: 500, postedBy: 'user-1' });
    expect(H.postPayment.mock.invocationCallOrder[0]).toBeLessThan(H.applyDenial.mock.invocationCallOrder[0]);
    expect(H.state.remitUpdates.at(-1).status).toBe('processed');
  });

  it('posting fails: no marker, no denial, remittance stays pending', async () => {
    H.state.claims = [claim({ totalAmount: '100.00' })];
    H.state.remittance.lineItems = [line(DENIED)];
    H.postPayment.mockRejectedValueOnce(new Error('db down'));

    const result = await autoMatchRemittance(1, 500, 'user-1');

    expect(result!.postingFailures).toHaveLength(1);
    expect(H.state.remittance.lineItems[0].denialError ?? null).toBeNull();
    expect(H.applyDenial).not.toHaveBeenCalled();
    expect(H.state.remitUpdates.at(-1).status).toBe('pending');
  });

  it('posting succeeds then the denial step fails: the marker holds the error, the money is recorded, the remittance stays pending', async () => {
    H.state.claims = [claim({ totalAmount: '100.00' })];
    H.state.remittance.lineItems = [line(DENIED)];
    H.applyDenial.mockImplementationOnce(denialStep(failed));

    const result = await autoMatchRemittance(1, 500, 'user-1');

    expect(result!.posted).toBe(1);
    expect(result!.postingFailures).toHaveLength(0);
    expect(result!.denialsApplied).toBe(0);
    expect(result!.denialFailures).toEqual([{ claimId: 7, lineItemId: 1, error: 'AI generator unavailable' }]);
    expect(H.state.remittance.lineItems[0].denialError).toBe('AI generator unavailable');
    expect(H.state.remitUpdates.at(-1).status).toBe('pending');
  });

  it('retries a marked pending denial on a later run WITHOUT posting the money again', async () => {
    H.state.claims = [claim({ totalAmount: '100.00' })];
    H.state.remittance.lineItems = [
      line({ ...DENIED, status: 'matched', claimId: 7, matchType: 'claim_number', autoPostedAt: new Date('2026-11-18'), denialError: 'AI generator unavailable' }),
    ];

    const result = await autoMatchRemittance(1, 500, null);

    expect(H.postPayment).not.toHaveBeenCalled();
    expect(result!.posted).toBe(0);
    expect(result!.total).toBe(1);
    expect(H.applyDenial).toHaveBeenCalledTimes(1);
    expect(result!.denialsApplied).toBe(1);
    expect(H.state.remitUpdates.at(-1).status).toBe('processed');
  });

  it('retries a marked pending denial left by the manual match route, and never re-posts a manual line', async () => {
    H.state.claims = [claim({ totalAmount: '100.00' })];
    H.state.remittance.lineItems = [
      line({ ...DENIED, status: 'matched', claimId: 7, matchType: 'manual', autoPostedAt: new Date('2026-11-18'), denialError: DENIAL_PENDING_MARKER }),
    ];

    const result = await autoMatchRemittance(1, 500, null);

    expect(H.postPayment).not.toHaveBeenCalled();
    expect(H.applyDenial).toHaveBeenCalledTimes(1);
    expect(result!.linesNeedingReview).toEqual([]);
  });

  it('a FAILED manual posting (matched manual, no confirmed posting) is never denied by Auto-Match: needs review, stays pending', async () => {
    H.state.claims = [claim({ totalAmount: '100.00' })];
    H.state.remittance.lineItems = [
      line({ ...DENIED, status: 'matched', claimId: 7, matchType: 'manual', autoPostedAt: null }),
    ];

    const result = await autoMatchRemittance(1, 500, null);

    expect(H.postPayment).not.toHaveBeenCalled(); // the auto path never posts manual lines
    expect(H.applyDenial).not.toHaveBeenCalled();
    expect(result!.linesNeedingReview).toEqual([{ claimId: 7, lineItemId: 1 }]);
    expect(H.state.remitUpdates.at(-1).status).toBe('pending');
  });

  it('a denied line posted before the denial step existed (no marker) needs review; nothing is inferred', async () => {
    H.state.claims = [claim({ totalAmount: '100.00' })];
    H.state.remittance.lineItems = [
      line({ ...DENIED, status: 'matched', claimId: 7, matchType: 'claim_number', autoPostedAt: new Date('2026-10-01'), denialError: null }),
    ];

    const result = await autoMatchRemittance(1, 500, null);

    expect(H.applyDenial).not.toHaveBeenCalled();
    expect(result!.linesNeedingReview).toEqual([{ claimId: 7, lineItemId: 1 }]);
    expect(H.state.remitUpdates.at(-1).status).toBe('pending');
  });

  it('never re-applies an applied denial', async () => {
    H.state.claims = [claim({ totalAmount: '100.00' })];
    H.state.remittance.lineItems = [
      line({ ...DENIED, id: 1, status: 'matched', claimId: 7, matchType: 'manual', autoPostedAt: new Date('2026-11-18'), denialAppliedAt: new Date('2026-11-18') }),
    ];

    const result = await autoMatchRemittance(1, 500, null);

    expect(H.applyDenial).not.toHaveBeenCalled();
    expect(result!.linesNeedingReview).toEqual([]);
    expect(H.state.remitUpdates.at(-1).status).toBe('processed');
  });

  it('a remittance is not marked processed while any matched line has no confirmed posting', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [
      line({ id: 1, status: 'matched', claimId: 7, matchType: 'manual', autoPostedAt: new Date('2026-11-18'), denialError: POSTING_CONFIRMED_MARKER }),
      line({ id: 2, status: 'matched', claimId: 7, matchType: 'claim_number', autoPostedAt: null }),
    ];
    H.postPayment.mockRejectedValueOnce(new Error('db down'));

    const result = await autoMatchRemittance(1, 500, null);

    expect(result!.postingFailures).toHaveLength(1);
    expect(H.state.remitUpdates.at(-1).status).toBe('pending');
  });

  it('persisted crash state — pre-payment autoPostedAt set, no payment: needs review, not processed, never reposted', async () => {
    // The auto path wrote autoPostedAt, then the process died before postPayment.
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [
      line({ id: 1, status: 'matched', claimId: 7, matchType: 'claim_number', autoPostedAt: new Date('2026-11-18'), denialError: null, denialAppliedAt: null }),
    ];

    const result = await autoMatchRemittance(1, 500, null);

    expect(H.postPayment).not.toHaveBeenCalled(); // the re-post guard holds
    expect(H.applyDenial).not.toHaveBeenCalled();
    expect(result!.posted).toBe(0);
    expect(result!.linesNeedingReview).toEqual([{ claimId: 7, lineItemId: 1 }]);
    expect(H.state.remitUpdates.at(-1).status).toBe('pending');
  });

  it('postPayment fails AND the marker rollback fails: same — needs review, not processed, never reposted', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001' })];
    H.postPayment.mockRejectedValueOnce(new Error('db down'));
    H.state.failLineUpdate = (values) => values.autoPostedAt === null; // the rollback write

    const first = await autoMatchRemittance(1, 500, null);

    expect(first!.postingFailures).toEqual([{ claimId: 7, lineItemId: 1 }]);
    const li = H.state.remittance.lineItems[0];
    expect(li.autoPostedAt).toBeInstanceOf(Date); // the pre-payment timestamp stuck
    expect(li.denialError ?? null).toBeNull(); // no post-success marker
    expect(H.state.remitUpdates.at(-1).status).toBe('pending');

    // Next run: not reposted (guard), not confirmed (no marker), reported for review.
    H.state.failLineUpdate = null;
    H.postPayment.mockClear();
    const second = await autoMatchRemittance(1, 500, null);
    expect(H.postPayment).not.toHaveBeenCalled();
    expect(second!.linesNeedingReview).toEqual([{ claimId: 7, lineItemId: 1 }]);
    expect(H.state.remitUpdates.at(-1).status).toBe('pending');
  });
});

describe('autoMatchRemittance: reversal lines (835 claim status 22)', () => {
  const FEE = { practiceId: 1, cptCode: '97153', payerName: 'Horizon BCBS NJ', expectedReimbursement: '200.00', effectiveDate: '2026-01-01' };
  const REVERSAL = { claimReference: 'CLM-1001', claimStatusCode: '22', chargedAmount: '250.00', allowedAmount: null, paidAmount: '-160.00', adjustmentAmount: '0.00', patientResponsibility: '0.00', denialAppliedAt: null, denialError: null };

  it('posts the negative amount as sent and does not read it as an underpayment', async () => {
    H.state.claims = [claim({ status: 'paid' })];
    H.state.feeSchedules = [FEE];
    H.state.remittance.lineItems = [line(REVERSAL)];

    const result = await autoMatchRemittance(1, 500, 'user-1');

    expect(result!.posted).toBe(1);
    expect(H.postPayment.mock.calls[0][1]).toMatchObject({ source: 'era', claimId: 7, paymentAmount: '-160.00' });
    // A reversal is not "paid below the contracted rate".
    expect(H.ensureFollowUp).not.toHaveBeenCalled();
    expect(H.state.claimUpdates.some((u: any) => 'expectedAmount' in u)).toBe(false);
    // Not a denial either.
    expect(H.applyDenial).not.toHaveBeenCalled();
    expect(H.state.remittance.lineItems[0].denialError).toBe(POSTING_CONFIRMED_MARKER);
  });

  it('an ordinary paid line below the contracted rate still opens its underpayment task', async () => {
    H.state.claims = [claim()];
    H.state.feeSchedules = [FEE];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001', claimStatusCode: '1' })];

    await autoMatchRemittance(1, 500, 'user-1');

    expect(H.ensureFollowUp).toHaveBeenCalledTimes(1);
    expect(H.ensureFollowUp.mock.calls[0][0]).toMatchObject({ claimId: 7, expectedAmount: 200, paidAmount: 160 });
  });

  it('hands the remittance lines to the takeback step after posting, with the remittance date', async () => {
    H.state.claims = [claim({ status: 'paid' })];
    H.state.remittance.lineItems = [line(REVERSAL)];
    H.applyTakebacks.mockResolvedValueOnce({ takebacksRecorded: 1, takebackFailures: [] });

    const result = await autoMatchRemittance(1, 500, 'user-1');

    expect(H.applyTakebacks).toHaveBeenCalledTimes(1);
    const [practiceId, remittance, lines, opts] = H.applyTakebacks.mock.calls[0];
    expect(practiceId).toBe(1);
    expect(remittance.id).toBe(500);
    expect(opts).toEqual({ postedBy: 'user-1', remittanceDate: '2026-08-20' });
    // The line arrives already carrying the proof its payment was recorded.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ id: 1, claimId: 7, status: 'matched', claimStatusCode: '22', denialError: POSTING_CONFIRMED_MARKER });
    expect(H.postPayment.mock.invocationCallOrder[0]).toBeLessThan(H.applyTakebacks.mock.invocationCallOrder[0]);
    expect(result).toMatchObject({ takebacksRecorded: 1, takebackFailures: [] });
  });

  it('reports a takeback that could not be recorded; the money stays posted', async () => {
    H.state.claims = [claim({ status: 'paid' })];
    H.state.remittance.lineItems = [line(REVERSAL)];
    H.applyTakebacks.mockResolvedValueOnce({ takebacksRecorded: 0, takebackFailures: [{ claimId: 7, lineItemId: 1, error: 'db down' }] });

    const result = await autoMatchRemittance(1, 500, 'user-1');

    expect(result!.posted).toBe(1);
    expect(result!.postingFailures).toEqual([]);
    expect(result!.takebackFailures).toEqual([{ claimId: 7, lineItemId: 1, error: 'db down' }]);
  });

  it('runs the takeback step again on a later pass without posting again', async () => {
    H.state.claims = [claim({ status: 'paid' })];
    H.state.remittance.lineItems = [line(REVERSAL)];
    await autoMatchRemittance(1, 500, 'user-1');
    await autoMatchRemittance(1, 500, 'user-1');

    expect(H.postPayment).toHaveBeenCalledTimes(1);
    expect(H.applyTakebacks).toHaveBeenCalledTimes(2);
  });

  it('always returns the two takeback fields', async () => {
    H.state.claims = [claim()];
    H.state.remittance.lineItems = [line({ claimReference: 'CLM-1001', claimStatusCode: '1' })];
    const result = await autoMatchRemittance(1, 500, 'user-1');
    expect(result).toMatchObject({ takebacksRecorded: 0, takebackFailures: [] });
  });
});
