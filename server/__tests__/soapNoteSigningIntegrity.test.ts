/**
 * Signing integrity for SOAP notes: the decision, the web route and the MCP
 * tool. (The assistant tool's handling is in signSoapNoteTool.test.ts.)
 *
 *   - a signed note is never signed again: a repeat writes nothing and says
 *     who signed and when;
 *   - an unsigned note with a recorded author is signed only by that user;
 *   - an unsigned note with no author is signable by a practice member, and
 *     signing fills the author in;
 *   - a write that changed no row is reported as what it was (already
 *     signed / not the author / not this practice's / missing), never as a
 *     new signature and never as a 500.
 *
 * MOCKED here so this runs under plain `npm test`: storage (the note's
 * signing state and the outcome of the write are supplied by the test), the
 * database, the logger, the billing accuracy review module, isAuthenticated
 * (the stand-in sets req.user.claims.sub and req.userPracticeId, the shape
 * the real one leaves behind) and, for the MCP tool, the audit and
 * confirmation wrappers (replaced by pass-throughs, so the tool's handler
 * runs directly). checkSoapNoteSigning itself is the REAL function.
 *
 * Because storage is mocked, this file shows what each caller asks storage
 * for and how it words each outcome. That the UPDATE itself enforces the
 * rules, alone and under simultaneous requests, is shown only in
 * soapNoteSigningIntegrity.integration.test.ts (real PostgreSQL).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';

const { mockStorage } = vi.hoisted(() => {
  const names = ['getSoapNoteSigningState', 'getSoapNoteOwnership', 'getSoapNote', 'getTreatmentSession', 'getUser', 'signSoapNote', 'getPatient'];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return { mockStorage };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: () => ({}) }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../services/aiBillingAccuracyReview', () => ({
  getInsuranceBillingRules: vi.fn(),
  reviewBillingCodeAccuracy: vi.fn(),
}));
vi.mock('../services/aiSoapBillingService', () => ({ generateSoapNoteAndBilling: vi.fn() }));
// The MCP wrappers add the PHI gate, audit logging and the confirmation gate
// around a tool handler; here they pass the handler through unchanged.
vi.mock('../mcp/audit', () => ({ withAudit: (_n: string, _t: string, _p: boolean, handler: any) => handler }));
vi.mock('../mcp/confirmation', () => ({ withMcpMutationGate: (handler: any) => handler }));

let caller: { sub?: string; practiceId?: number };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId;
    req.userRole = 'therapist';
    req.isPlatformAdmin = false;
    next();
  },
}));

import soapNotesRouter from '../routes/soap-notes';
import { registerSoapTools } from '../mcp/tools/soap';
import { checkSoapNoteSigning } from '../utils/soapNoteSigning';

const SERVER_DIR = path.resolve(__dirname, '..');
const MINE = 1;
const THEIRS = 2;
const ME = 'user-me';
const OTHER = 'user-other';
const NOTE = 61;
const SIGNED_AT = new Date('2026-05-20T10:00:00.000Z');
const NOT_FOUND = { message: 'SOAP note not found' };

/** An unsigned note of my practice with no recorded author. */
const state = (over: Record<string, unknown> = {}) => ({
  sessionPracticeId: MINE, patientPracticeId: MINE,
  therapistId: null as string | null, therapistSignedAt: null as Date | null, therapistSignedName: null as string | null,
  ...over,
});
const signed = (over: Record<string, unknown> = {}) =>
  state({ therapistId: OTHER, therapistSignedAt: SIGNED_AT, therapistSignedName: 'Original Signer', ...over });
const therapist = (over: Record<string, unknown> = {}) => ({
  id: ME, firstName: 'Syn', lastName: 'Therapist', credentials: 'OTR/L', digitalSignature: 'data:synthetic-signature', ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  caller = { sub: ME, practiceId: MINE };
  mockStorage.getSoapNoteSigningState.mockResolvedValue(state());
  mockStorage.getUser.mockResolvedValue(therapist());
  mockStorage.signSoapNote.mockImplementation(async (id: number, _practiceId: number, sig: any) => ({
    outcome: 'signed',
    note: { id, therapistSignedAt: sig.therapistSignedAt, therapistSignedName: sig.therapistSignedName },
  }));
});

// ==================== the decision ====================

describe('checkSoapNoteSigning (the real function)', () => {
  it('a note that does not exist is missing', () => {
    expect(checkSoapNoteSigning(undefined, MINE, ME)).toEqual({ outcome: 'missing' });
    expect(checkSoapNoteSigning(null, MINE, ME)).toEqual({ outcome: 'missing' });
  });

  it("a note outside the caller's practice is foreign, whatever its signature or author", () => {
    const elsewhere = [
      state({ sessionPracticeId: THEIRS, patientPracticeId: THEIRS }),
      state({ patientPracticeId: THEIRS }), // session here, patient elsewhere
      state({ sessionPracticeId: THEIRS }), // patient here, session elsewhere
      signed({ sessionPracticeId: THEIRS, patientPracticeId: THEIRS }),
      state({ sessionPracticeId: THEIRS, patientPracticeId: THEIRS, therapistId: ME }),
    ];
    for (const s of elsewhere) expect(checkSoapNoteSigning(s, MINE, ME)).toEqual({ outcome: 'foreign' });
    // a caller with no practice owns nothing
    for (const practiceId of [undefined, null, 0]) {
      expect(checkSoapNoteSigning(state(), practiceId, ME)).toEqual({ outcome: 'foreign' });
    }
  });

  it('a signed note is already signed for everyone, including its author, and carries the signer and time', () => {
    for (const signer of [ME, OTHER, undefined]) {
      expect(checkSoapNoteSigning(signed({ therapistId: ME }), MINE, signer)).toEqual({
        outcome: 'already_signed', signedAt: SIGNED_AT, signedBy: 'Original Signer',
      });
    }
    // signed with no name on record: still signed, name reported as absent
    expect(checkSoapNoteSigning(signed({ therapistSignedName: null }), MINE, ME)).toEqual({
      outcome: 'already_signed', signedAt: SIGNED_AT, signedBy: null,
    });
  });

  it('an unsigned note with a recorded author is signable by that author only', () => {
    expect(checkSoapNoteSigning(state({ therapistId: ME }), MINE, ME)).toEqual({ outcome: 'signable' });
    expect(checkSoapNoteSigning(state({ therapistId: OTHER }), MINE, ME)).toEqual({ outcome: 'not_author' });
    expect(checkSoapNoteSigning(state({ therapistId: OTHER }), MINE, undefined)).toEqual({ outcome: 'not_author' });
  });

  it('an unsigned note with no recorded author is signable by a member of its practice', () => {
    expect(checkSoapNoteSigning(state(), MINE, ME)).toEqual({ outcome: 'signable' });
    expect(checkSoapNoteSigning(state(), MINE, OTHER)).toEqual({ outcome: 'signable' });
  });

  it('signed state is the signed-at time alone: signature fields without it are an unsigned note', () => {
    // therapistSignedName present but no signed-at time (a partial row)
    expect(checkSoapNoteSigning(state({ therapistSignedName: 'Stray Name' }), MINE, ME)).toEqual({ outcome: 'signable' });
  });
});

// ==================== the web route ====================

describe('POST /api/soap-notes/:id/sign', () => {
  function buildApp(): Express {
    const routesTs = fs.readFileSync(path.join(SERVER_DIR, 'routes.ts'), 'utf8');
    const prefixes = [...routesTs.matchAll(/app\.use\('([^']+)',\s*soapNotesRouter\)/g)].map((m) => m[1]);
    expect(prefixes).toEqual(['/api/soap-notes', '/api']);
    const app = express();
    app.use(express.json());
    for (const prefix of prefixes) app.use(prefix, soapNotesRouter);
    return app;
  }
  const post = (url = `/api/soap-notes/${NOTE}/sign`) => request(buildApp()).post(url).send({});
  const expectNoWrite = () => expect(mockStorage.signSoapNote).not.toHaveBeenCalled();

  it('first signature on a note with no author: signs as the caller, in the caller\'s practice', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'SOAP note signed successfully', signedBy: 'Syn Therapist' });
    expect(res.body.alreadySigned).toBeUndefined();
    expect(mockStorage.getSoapNoteSigningState.mock.calls).toEqual([[NOTE]]);
    const [id, practiceId, signature] = mockStorage.signSoapNote.mock.calls[0];
    expect([id, practiceId]).toEqual([NOTE, MINE]);
    expect(signature).toMatchObject({ therapistId: ME, therapistSignature: 'data:synthetic-signature', therapistCredentials: 'OTR/L' });
  });

  it('first signature by the recorded author succeeds', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(state({ therapistId: ME }));
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('SOAP note signed successfully');
    expect(mockStorage.signSoapNote).toHaveBeenCalledTimes(1);
  });

  it('a repeat on a signed note: 200 with alreadySigned, the existing signer and time, and no write', async () => {
    for (const s of [signed({ therapistId: ME }), signed({ therapistId: OTHER })]) {
      mockStorage.getSoapNoteSigningState.mockResolvedValue(s);
      for (const url of [`/api/soap-notes/${NOTE}/sign`, `/api/${NOTE}/sign`]) {
        const res = await post(url);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          message: 'SOAP note is already signed', alreadySigned: true,
          signedAt: SIGNED_AT.toISOString(), signedBy: 'Original Signer',
        });
        expect(res.body.message).not.toMatch(/successfully/);
      }
    }
    expectNoWrite();
    // decided before the caller's own account or signature is looked at
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });

  it('a repeat by a caller with no signature on file is still "already signed", not a signature error', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(signed());
    mockStorage.getUser.mockResolvedValue(therapist({ digitalSignature: null }));
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.alreadySigned).toBe(true);
    expectNoWrite();
  });

  it("an unsigned note with another recorded author: 403, no write", async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(state({ therapistId: OTHER }));
    const res = await post();
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ message: "Only the therapist recorded as this note's author can sign it" });
    expectNoWrite();
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });

  it('practice denials are unchanged: foreign, mixed-chain, missing and malformed all answer the same 404', async () => {
    for (const s of [
      state({ sessionPracticeId: THEIRS, patientPracticeId: THEIRS }),
      state({ patientPracticeId: THEIRS }),
      signed({ sessionPracticeId: THEIRS, patientPracticeId: THEIRS }), // a signed foreign note says nothing about its signature
      state({ sessionPracticeId: THEIRS, patientPracticeId: THEIRS, therapistId: OTHER }), // nor about its author
      undefined,
    ]) {
      mockStorage.getSoapNoteSigningState.mockResolvedValue(s);
      const res = await post();
      expect(res.status).toBe(404);
      expect(res.body).toEqual(NOT_FOUND);
    }
    for (const id of ['abc', '0', '-1', '1.5', '61abc']) {
      const res = await post(`/api/soap-notes/${id}/sign`);
      expect(res.status, `id ${id}`).toBe(404);
      expect(res.body).toEqual(NOT_FOUND);
    }
    caller = { sub: ME, practiceId: undefined };
    mockStorage.getSoapNoteSigningState.mockResolvedValue(state());
    expect((await post()).status).toBe(404);
    expectNoWrite();
  });

  it('signature-on-file validation still applies to a new signature', async () => {
    mockStorage.getUser.mockResolvedValue(therapist({ digitalSignature: null }));
    const noSignature = await post();
    expect(noSignature.status).toBe(400);
    expect(noSignature.body.message).toMatch(/No signature on file/);

    mockStorage.getUser.mockResolvedValue(undefined);
    const noAccount = await post();
    expect(noAccount.status).toBe(404);
    expect(noAccount.body).toEqual({ message: 'Therapist not found' });
    expectNoWrite();
  });

  // The note looked signable when checked; the write then reports otherwise.
  describe('when the write reports an outcome other than "signed"', () => {
    it('another request signed first: 200 alreadySigned with the winner -- not a new signature, not a 500', async () => {
      mockStorage.signSoapNote.mockResolvedValue({ outcome: 'already_signed', signedAt: SIGNED_AT, signedBy: 'Concurrent Winner' });
      const res = await post();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        message: 'SOAP note is already signed', alreadySigned: true,
        signedAt: SIGNED_AT.toISOString(), signedBy: 'Concurrent Winner',
      });
    });

    it('an author was recorded in the meantime: 403', async () => {
      mockStorage.signSoapNote.mockResolvedValue({ outcome: 'not_author' });
      const res = await post();
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/author/);
    });

    it('the note is not this practice\'s or is gone: the same 404 as the pre-check', async () => {
      for (const outcome of ['foreign', 'missing']) {
        mockStorage.signSoapNote.mockResolvedValue({ outcome });
        const res = await post();
        expect(res.status, outcome).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
    });

    it('nothing could be written: 409 asking for a retry, never a success', async () => {
      mockStorage.signSoapNote.mockResolvedValue({ outcome: 'conflict' });
      const res = await post();
      expect(res.status).toBe(409);
      expect(res.body.message).not.toMatch(/successfully/);
    });
  });
});

// ==================== the MCP tool ====================

describe('MCP sign_soap_note tool', () => {
  /** Registers the SOAP tools on a stand-in server and returns the sign handler. */
  function signTool(context = { practiceId: MINE, userId: ME, role: 'therapist' }) {
    const handlers: Record<string, any> = {};
    registerSoapTools({ tool: (name: string, _d: string, _s: unknown, handler: any) => { handlers[name] = handler; } } as any, context);
    expect(Object.keys(handlers)).toContain('sign_soap_note');
    return (noteId: number = NOTE) => handlers.sign_soap_note({ noteId });
  }

  it('first signature: signs as the key\'s user in the key\'s practice, marked "mcp"', async () => {
    const out = await signTool()();
    expect(out).toMatchObject({ noteId: NOTE, signedBy: 'Syn Therapist' });
    expect(out.alreadySigned).toBeUndefined();
    const [id, practiceId, signature] = mockStorage.signSoapNote.mock.calls[0];
    expect([id, practiceId]).toEqual([NOTE, MINE]);
    expect(signature).toMatchObject({ therapistId: ME, signatureIpAddress: 'mcp' });
  });

  it('a repeat reports alreadySigned with the existing signer and time, and writes nothing', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(signed());
    const out = await signTool()();
    expect(out).toEqual({ alreadySigned: true, noteId: NOTE, signedAt: SIGNED_AT, signedBy: 'Original Signer' });
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });

  it('an unsigned note with another recorded author is refused, and nothing is written', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(state({ therapistId: OTHER }));
    await expect(signTool()()).rejects.toThrow(/author/);
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
  });

  it('practice and missing denials keep their wording', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(state({ sessionPracticeId: THEIRS, patientPracticeId: THEIRS }));
    await expect(signTool()()).rejects.toThrow('Access denied: SOAP note belongs to a different practice');
    mockStorage.getSoapNoteSigningState.mockResolvedValue(state({ patientPracticeId: THEIRS }));
    await expect(signTool()()).rejects.toThrow('Access denied: SOAP note belongs to a different practice');
    mockStorage.getSoapNoteSigningState.mockResolvedValue(undefined);
    await expect(signTool()()).rejects.toThrow(`SOAP note ${NOTE} not found`);
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
  });

  it('signature-on-file validation still applies to a new signature', async () => {
    mockStorage.getUser.mockResolvedValue(therapist({ digitalSignature: null }));
    await expect(signTool()()).rejects.toThrow(/No digital signature on file/);
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
  });

  it('reports the outcome of the write when it is not "signed"', async () => {
    mockStorage.signSoapNote.mockResolvedValue({ outcome: 'already_signed', signedAt: SIGNED_AT, signedBy: 'Concurrent Winner' });
    expect(await signTool()()).toEqual({ alreadySigned: true, noteId: NOTE, signedAt: SIGNED_AT, signedBy: 'Concurrent Winner' });

    mockStorage.signSoapNote.mockResolvedValue({ outcome: 'not_author' });
    await expect(signTool()()).rejects.toThrow(/author/);
    mockStorage.signSoapNote.mockResolvedValue({ outcome: 'foreign' });
    await expect(signTool()()).rejects.toThrow(/different practice/);
    mockStorage.signSoapNote.mockResolvedValue({ outcome: 'missing' });
    await expect(signTool()()).rejects.toThrow(/not found/);
    mockStorage.signSoapNote.mockResolvedValue({ outcome: 'conflict' });
    await expect(signTool()()).rejects.toThrow(/retry/);
  });
});
