import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

/**
 * The appeals routes for sending: the packet download, and recording how an
 * appeal was sent (the proof kept on the claim timeline and the follow-up
 * task that brings an unanswered appeal back).
 */

const H = vi.hoisted(() => ({
  caller: { practiceId: 7, role: 'billing' as string },
  storage: {
    getAppealById: vi.fn(),
    getClaim: vi.fn(),
    getPatient: vi.fn(async () => ({ id: 1, firstName: 'Ava', lastName: 'Sample', insuranceProvider: 'Sample Payer' })),
    updateAppealRecord: vi.fn(async (id: number, data: any) => ({ id, ...data })),
    updateClaim: vi.fn(async () => ({})),
    getAppeals: vi.fn(),
    getClaimsByIds: vi.fn(),
    getPatientsByIds: vi.fn(async () => new Map()),
    createClaimEvent: vi.fn(async (e: any) => ({ id: 1, ...e })),
  },
  ensureReminder: vi.fn(),
  closeReminders: vi.fn(async () => 1),
  loadSubmissions: vi.fn(async () => new Map()),
  loadPacket: vi.fn(),
  today: '2026-12-05',
}));

vi.mock('../storage', () => ({ storage: H.storage }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/appealOutcomeLearningService', () => ({ recordAppealOutcome: vi.fn() }));
vi.mock('../aiAppealGenerator', () => ({ appealGenerator: { generateAppeal: vi.fn() } }));
vi.mock('../services/logger', () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('../utils/timezone', () => ({ getBusinessTimeZone: () => 'America/New_York', zonedDateString: () => H.today }));
vi.mock('../services/appealSubmissionService', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  ensureAppealResponseReminder: H.ensureReminder,
  closeAppealResponseReminders: H.closeReminders,
  loadSubmissionsForClaims: H.loadSubmissions,
}));
vi.mock('../services/appealPacketService', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  loadAppealPacket: H.loadPacket,
}));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'biller-7' } };
    req.userPracticeId = H.caller.practiceId;
    req.userRole = H.caller.role;
    next();
  },
}));

import appealsRouter from '../routes/appeals';
import { buildAppealPacketContent } from '../services/appealPacketService';

function makeApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', appealsRouter);
  return app;
}

const appeal = (over: any = {}) => ({
  id: 5, claimId: 42, practiceId: 7, appealLevel: 'initial', status: 'ready', appealLetter: 'Dear payer,\n\nPlease reconsider.',
  appealedAmount: '216.00', readinessIssues: [], supportingDocs: [], deadlineDate: '2027-01-15', ...over,
});
const claim = (over: any = {}) => ({ id: 42, practiceId: 7, patientId: 1, claimNumber: 'CLM-42', totalAmount: '216.00', paidAmount: '0.00', denialReason: 'CO-197', ...over });
const packetFor = (a: any) =>
  buildAppealPacketContent({ appeal: a, claim: claim(), patient: { firstName: 'Ava', lastName: 'Sample' }, practice: { name: 'Sample Practice' }, lineItems: [], remittanceLines: [], generatedOn: H.today });
const binary = (res: any, cb: any) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

beforeEach(() => {
  vi.clearAllMocks();
  H.caller = { practiceId: 7, role: 'billing' };
  H.today = '2026-12-05';
  H.storage.getAppealById.mockResolvedValue(appeal());
  H.storage.getClaim.mockResolvedValue(claim());
  H.storage.createClaimEvent.mockImplementation(async (e: any) => ({ id: 1, ...e }));
  H.ensureReminder.mockResolvedValue({ dueDate: '2027-01-02', created: true, updated: false });
  H.loadSubmissions.mockResolvedValue(new Map());
  H.loadPacket.mockImplementation(async (_practiceId: number, a: any) => packetFor(a));
});

describe('POST /api/appeals/:id/submit', () => {
  const SENT = { method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-88213', sentTo: '800-555-0100' };

  it('records how the appeal was sent on the claim timeline, then marks it sent', async () => {
    const res = await request(makeApp()).post('/api/appeals/5/submit').send(SENT);

    expect(res.status).toBe(200);
    expect(H.storage.createClaimEvent).toHaveBeenCalledTimes(1);
    expect(H.storage.createClaimEvent.mock.calls[0][0]).toEqual({
      claimId: 42,
      practiceId: 7,
      eventType: 'appeal_submitted',
      summary: 'Appeal #5 (initial) sent to payer by fax on 2026-12-03, confirmation FX-88213, to 800-555-0100',
      metadata: {
        appealId: 5,
        appealLevel: 'initial',
        submission: { method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-88213', sentTo: '800-555-0100', note: null },
      },
      createdBy: 'biller-7',
    });
    // The proof is written before the status changes.
    expect(H.storage.createClaimEvent.mock.invocationCallOrder[0]).toBeLessThan(H.storage.updateAppealRecord.mock.invocationCallOrder[0]);
    const [id, update] = H.storage.updateAppealRecord.mock.calls[0];
    expect(id).toBe(5);
    expect(update.status).toBe('submitted');
    // An earlier day is kept as that calendar day.
    expect((update.submittedDate as Date).toISOString()).toBe('2026-12-03T12:00:00.000Z');

    expect(res.body.submission).toEqual({ appealId: 5, method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-88213', sentTo: '800-555-0100', note: null });
    expect(res.body.followUp).toEqual({ dueDate: '2027-01-02', created: true, updated: false, error: null });
    expect(res.body.message).toBe("Appeal marked as submitted. A task to check for the payer's answer is due 2027-01-02.");
  });

  it('opens the follow-up task for the claim with what was recorded', async () => {
    await request(makeApp()).post('/api/appeals/5/submit').send(SENT);
    expect(H.ensureReminder).toHaveBeenCalledTimes(1);
    expect(H.ensureReminder.mock.calls[0][0]).toEqual({
      practiceId: 7,
      claimId: 42,
      appealId: 5,
      claimLabel: 'CLM-42',
      submission: { method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-88213', sentTo: '800-555-0100', note: null },
    });
  });

  it('still works with no details, as the button did before', async () => {
    const res = await request(makeApp()).post('/api/appeals/5/submit');
    expect(res.status).toBe(200);
    const event = H.storage.createClaimEvent.mock.calls[0][0];
    expect(event.summary).toBe('Appeal #5 (initial) submitted to payer');
    expect(event.metadata.submission).toEqual({ method: null, sentDate: '2026-12-05', confirmationNumber: null, sentTo: null, note: null });
    const update = H.storage.updateAppealRecord.mock.calls[0][1];
    expect(Math.abs((update.submittedDate as Date).getTime() - Date.now())).toBeLessThan(5000);
  });

  it.each([
    [{ method: 'carrier pigeon' }, /^How it was sent must be one of/],
    [{ method: 'fax', sentDate: '2026-12-06' }, /^The date sent cannot be in the future$/],
    [{ method: 'fax', sentDate: '12/03/2026' }, /^The date sent must be a real date/],
    [{ method: 'fax', confirmationNumber: 'x'.repeat(101) }, /confirmation number is too long/],
  ])('refuses %j and changes nothing', async (body, message) => {
    const res = await request(makeApp()).post('/api/appeals/5/submit').send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(H.storage.createClaimEvent).not.toHaveBeenCalled();
    expect(H.storage.updateAppealRecord).not.toHaveBeenCalled();
    expect(H.ensureReminder).not.toHaveBeenCalled();
  });

  it('does not mark the appeal sent when the proof could not be written', async () => {
    H.storage.createClaimEvent.mockRejectedValue(new Error('db down'));
    const res = await request(makeApp()).post('/api/appeals/5/submit').send(SENT);
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('The sending could not be recorded. Nothing was changed; please try again.');
    expect(H.storage.updateAppealRecord).not.toHaveBeenCalled();
    expect(H.ensureReminder).not.toHaveBeenCalled();
  });

  it('says so when the follow-up task could not be created; the appeal is still sent', async () => {
    H.ensureReminder.mockResolvedValue({ dueDate: '2027-01-02', created: false, updated: false, error: 'insert failed' });
    const res = await request(makeApp()).post('/api/appeals/5/submit').send(SENT);
    expect(res.status).toBe(200);
    expect(H.storage.updateAppealRecord).toHaveBeenCalledTimes(1);
    expect(res.body.message).toBe('Appeal marked as submitted. The follow-up task could not be created; add a reminder to check with the payer.');
    expect(res.body.followUp.error).toBe('insert failed');
  });

  it('refuses an appeal with no letter, and one that already has an outcome', async () => {
    H.storage.getAppealById.mockResolvedValue(appeal({ appealLetter: null }));
    expect((await request(makeApp()).post('/api/appeals/5/submit').send(SENT)).status).toBe(400);
    for (const status of ['won', 'lost', 'partial']) {
      H.storage.getAppealById.mockResolvedValue(appeal({ status }));
      const res = await request(makeApp()).post('/api/appeals/5/submit').send(SENT);
      expect(res.status, status).toBe(409);
    }
    expect(H.storage.createClaimEvent).not.toHaveBeenCalled();
    expect(H.storage.updateAppealRecord).not.toHaveBeenCalled();
  });

  it("answers 404 for another practice's appeal and writes nothing", async () => {
    H.caller.practiceId = 8;
    const res = await request(makeApp()).post('/api/appeals/5/submit').send(SENT);
    expect(res.status).toBe(404);
    expect(H.storage.createClaimEvent).not.toHaveBeenCalled();
    expect(H.storage.updateAppealRecord).not.toHaveBeenCalled();
    expect(H.ensureReminder).not.toHaveBeenCalled();
  });
});

describe('POST /api/appeals/:id/resolve', () => {
  it("closes the claim's follow-up task once the payer has answered", async () => {
    H.storage.getAppealById.mockResolvedValue(appeal({ status: 'submitted' }));
    const res = await request(makeApp()).post('/api/appeals/5/resolve').send({ outcome: 'lost' });
    expect(res.status).toBe(200);
    expect(H.closeReminders).toHaveBeenCalledWith(7, 42, 'biller-7');
  });

  it("does not touch another practice's task", async () => {
    H.caller.practiceId = 8;
    H.storage.getAppealById.mockResolvedValue(appeal({ status: 'submitted' }));
    const res = await request(makeApp()).post('/api/appeals/5/resolve').send({ outcome: 'lost' });
    expect(res.status).toBe(404);
    expect(H.closeReminders).not.toHaveBeenCalled();
  });
});

describe('how an appeal was sent, on the list and on one appeal', () => {
  const stored = { appealId: 5, method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-88213', sentTo: null, note: null };

  it('GET /api/appeals carries each appeal’s sending, read for the caller’s practice', async () => {
    H.storage.getAppeals.mockResolvedValue([appeal({ status: 'submitted' }), appeal({ id: 6, claimId: 43 })]);
    H.storage.getClaimsByIds.mockResolvedValue(new Map([[42, claim()], [43, claim({ id: 43 })]]));
    H.loadSubmissions.mockResolvedValue(new Map([[5, stored]]));

    const res = await request(makeApp()).get('/api/appeals');

    expect(res.status).toBe(200);
    expect(H.loadSubmissions).toHaveBeenCalledWith(7, [42, 43]);
    expect(res.body[0].submission).toEqual(stored);
    expect(res.body[1].submission).toBeNull();
  });

  it('GET /api/appeals/:id carries it too', async () => {
    H.loadSubmissions.mockResolvedValue(new Map([[5, stored]]));
    const res = await request(makeApp()).get('/api/appeals/5');
    expect(res.status).toBe(200);
    expect(H.loadSubmissions).toHaveBeenCalledWith(7, [42]);
    expect(res.body.submission).toEqual(stored);
  });
});

describe('GET /api/appeals/:id/packet.pdf', () => {
  it('returns the packet as a PDF download that is not cached', async () => {
    const res = await request(makeApp()).get('/api/appeals/5/packet.pdf').buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="appeal-5-CLM-42.pdf"');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-appeal-packet-ready']).toBe('true');
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect(H.loadPacket).toHaveBeenCalledWith(7, expect.objectContaining({ id: 5, practiceId: 7 }), '2026-12-05');
  });

  it('marks a packet that is not ready in the file name and a header', async () => {
    H.storage.getAppealById.mockResolvedValue(appeal({ status: 'draft', readinessIssues: ['placeholder'] }));
    const res = await request(makeApp()).get('/api/appeals/5/packet.pdf').buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe('attachment; filename="appeal-5-CLM-42-DRAFT.pdf"');
    expect(res.headers['x-appeal-packet-ready']).toBe('false');
  });

  it('changes nothing: it is a read', async () => {
    await request(makeApp()).get('/api/appeals/5/packet.pdf').buffer(true).parse(binary);
    expect(H.storage.updateAppealRecord).not.toHaveBeenCalled();
    expect(H.storage.updateClaim).not.toHaveBeenCalled();
    expect(H.storage.createClaimEvent).not.toHaveBeenCalled();
  });

  it("answers 404 for another practice's appeal without building anything", async () => {
    H.caller.practiceId = 8;
    const res = await request(makeApp()).get('/api/appeals/5/packet.pdf');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Appeal not found' });
    expect(H.loadPacket).not.toHaveBeenCalled();
  });

  it('answers 404 when the records behind the appeal are not the practice’s', async () => {
    H.loadPacket.mockResolvedValue(null);
    const res = await request(makeApp()).get('/api/appeals/5/packet.pdf');
    expect(res.status).toBe(404);
  });

  it.each(['abc', '0', '-3', '5.5'])('answers 404 for the id %s without a lookup', async (id) => {
    const res = await request(makeApp()).get(`/api/appeals/${id}/packet.pdf`);
    expect(res.status).toBe(404);
    expect(H.storage.getAppealById).not.toHaveBeenCalled();
  });

  it('answers 500 with a plain message when the packet cannot be built', async () => {
    H.loadPacket.mockRejectedValue(new Error('boom: internal detail'));
    const res = await request(makeApp()).get('/api/appeals/5/packet.pdf');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'Failed to build the appeal packet' });
  });
});
