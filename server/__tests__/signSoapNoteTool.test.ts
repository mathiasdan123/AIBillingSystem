/**
 * Tests for the sign_soap_note Blanche tool.
 *
 * Behavior mirrors POST /api/soap-notes/:id/sign with extra guards
 * relevant to the conversational surface:
 *   - Tenant guard via the note's treatment session and that session's
 *     patient (soap_notes itself has no practiceId column).
 *   - Idempotent re-signing: returns alreadySigned:true rather than
 *     erroring or re-stamping.
 *   - A note with a recorded author is signed only by that author.
 *   - Pre-flight digital-signature check with a clear error message
 *     pointing at the Settings page where it's configured.
 *   - signatureIpAddress is set to "blanche" so the audit trail can
 *     distinguish conversational signing from web-UI signing.
 *
 * Storage is MOCKED here: getSoapNoteSigningState supplies the note's state
 * and signSoapNote supplies the outcome of the write. The decision itself
 * (utils/soapNoteSigning.ts) is the real one. That the write enforces the
 * same rules in SQL is covered by soapNoteSigningIntegrity.integration.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockStorage } = vi.hoisted(() => ({
  mockStorage: {
    getSoapNoteSigningState: vi.fn(),
    getSoapNote: vi.fn(),
    getTreatmentSession: vi.fn(),
    getUser: vi.fn(),
    signSoapNote: vi.fn(),
    getPatient: vi.fn(),
    getPatients: vi.fn(),
  },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({
  db: { select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })) },
}));

import { executeTool } from '../routes/ai-assistant';

const PRACTICE_ID = 1;
const OTHER_PRACTICE = 99;
const USER_ID = 'therapist-1';
const NOTE_ID = 100;
const SIGNED_AT = new Date('2026-05-20T10:00:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  mockStorage.signSoapNote.mockImplementation(async (id: number, _practiceId: number, data: any) => ({
    outcome: 'signed',
    note: { id, therapistSignedAt: data.therapistSignedAt, therapistSignedName: data.therapistSignedName },
  }));
});

/** An unsigned note of this practice with no recorded author. */
const unsigned = (over: Record<string, unknown> = {}) => ({
  sessionPracticeId: PRACTICE_ID, patientPracticeId: PRACTICE_ID,
  therapistId: null, therapistSignedAt: null, therapistSignedName: null,
  ...over,
});
const goodTherapist = () => ({
  id: USER_ID, firstName: 'Daniel', lastName: 'Kramer',
  digitalSignature: 'data:image/png;base64,abc...',
  credentials: 'OTR/L',
});
const sign = async (args: Record<string, unknown> = { noteId: NOTE_ID }) =>
  JSON.parse(await executeTool('sign_soap_note', args, PRACTICE_ID, USER_ID));

describe('sign_soap_note tool', () => {
  it('signs an unsigned note and stamps the signing fields', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(unsigned());
    mockStorage.getUser.mockResolvedValue(goodTherapist());
    const out = await sign();
    expect(out.success).toBe(true);
    expect(out.alreadySigned).toBeUndefined();
    expect(out.note.id).toBe(NOTE_ID);
    expect(out.note.signedBy).toBe('Daniel Kramer');
    // The write is asked for this note, in this practice.
    const [id, practiceId, stamped] = mockStorage.signSoapNote.mock.calls[0];
    expect(id).toBe(NOTE_ID);
    expect(practiceId).toBe(PRACTICE_ID);
    expect(stamped.therapistId).toBe(USER_ID);
    expect(stamped.therapistSignature).toBe('data:image/png;base64,abc...');
    expect(stamped.therapistSignedName).toBe('Daniel Kramer');
    expect(stamped.therapistCredentials).toBe('OTR/L');
    expect(stamped.signatureIpAddress).toBe('blanche');
    expect(stamped.therapistSignedAt).toBeInstanceOf(Date);
  });

  it('signs a note whose recorded author is the caller', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(unsigned({ therapistId: USER_ID }));
    mockStorage.getUser.mockResolvedValue(goodTherapist());
    const out = await sign();
    expect(out.success).toBe(true);
    expect(mockStorage.signSoapNote).toHaveBeenCalledTimes(1);
  });

  it('returns alreadySigned:true and does NOT re-stamp when note is already signed', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(
      unsigned({ therapistId: 'someone-else', therapistSignedAt: SIGNED_AT, therapistSignedName: 'Original Signer' }),
    );
    const out = await sign();
    expect(out.success).toBe(true);
    expect(out.alreadySigned).toBe(true);
    expect(out.signedBy).toBe('Original Signer');
    expect(new Date(out.signedAt).getTime()).toBe(SIGNED_AT.getTime());
    expect(out.note).toBeUndefined();
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });

  it("refuses an unsigned note whose recorded author is someone else, and writes nothing", async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(unsigned({ therapistId: 'someone-else' }));
    mockStorage.getUser.mockResolvedValue(goodTherapist());
    const out = await sign();
    expect(out.success).toBeUndefined();
    expect(out.error).toMatch(/author/i);
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });

  it('rejects when the note belongs to another practice (tenant guard)', async () => {
    for (const state of [
      unsigned({ sessionPracticeId: OTHER_PRACTICE, patientPracticeId: OTHER_PRACTICE }),
      // session filed here, but its patient belongs elsewhere
      unsigned({ patientPracticeId: OTHER_PRACTICE }),
      // even a signed foreign note reports nothing about its signature
      unsigned({ sessionPracticeId: OTHER_PRACTICE, patientPracticeId: OTHER_PRACTICE, therapistSignedAt: SIGNED_AT, therapistSignedName: 'Original Signer' }),
    ]) {
      mockStorage.getSoapNoteSigningState.mockResolvedValue(state);
      const out = await sign();
      expect(out.error).toMatch(/not in this practice/i);
      expect(out.alreadySigned).toBeUndefined();
      expect(out.signedBy).toBeUndefined();
    }
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
  });

  it('rejects 404 when noteId does not exist', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(undefined);
    const out = await sign({ noteId: 999999 });
    expect(out.error).toMatch(/not found/i);
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
  });

  it('rejects with a clear actionable error when the therapist has no signature on file', async () => {
    mockStorage.getSoapNoteSigningState.mockResolvedValue(unsigned());
    mockStorage.getUser.mockResolvedValue({
      id: USER_ID, firstName: 'D', lastName: 'K',
      digitalSignature: null,
    });
    const out = await sign();
    expect(out.error).toMatch(/no digital signature/i);
    expect(out.error).toMatch(/settings.*therapist profile/i);
    expect(mockStorage.signSoapNote).not.toHaveBeenCalled();
  });

  it('rejects when noteId is missing or non-numeric', async () => {
    const out = await sign({});
    expect(out.error).toMatch(/noteId is required/i);
    expect(mockStorage.getSoapNoteSigningState).not.toHaveBeenCalled();
  });

  // The note looked signable when it was checked, but the write reports a
  // different outcome (another request got there first, or the note changed).
  // The tool must report THAT outcome -- never a signature it did not apply.
  describe('when the write reports an outcome other than "signed"', () => {
    beforeEach(() => {
      mockStorage.getSoapNoteSigningState.mockResolvedValue(unsigned());
      mockStorage.getUser.mockResolvedValue(goodTherapist());
    });

    it('another request signed first: reports already signed with the winner, not a new signature', async () => {
      mockStorage.signSoapNote.mockResolvedValue({ outcome: 'already_signed', signedAt: SIGNED_AT, signedBy: 'Concurrent Winner' });
      const out = await sign();
      expect(out.success).toBe(true);
      expect(out.alreadySigned).toBe(true);
      expect(out.signedBy).toBe('Concurrent Winner');
      expect(out.note).toBeUndefined();
      expect(out.message).not.toMatch(/signed by Daniel Kramer/);
    });

    it('an author was recorded in the meantime: reports the author refusal', async () => {
      mockStorage.signSoapNote.mockResolvedValue({ outcome: 'not_author' });
      const out = await sign();
      expect(out.success).toBeUndefined();
      expect(out.error).toMatch(/author/i);
    });

    it('the note is not this practice\'s or is gone: reports the same denials as the pre-check', async () => {
      mockStorage.signSoapNote.mockResolvedValue({ outcome: 'foreign' });
      expect((await sign()).error).toMatch(/not in this practice/i);
      mockStorage.signSoapNote.mockResolvedValue({ outcome: 'missing' });
      expect((await sign()).error).toMatch(/not found/i);
    });

    it('nothing could be written: asks for a retry rather than claiming success', async () => {
      mockStorage.signSoapNote.mockResolvedValue({ outcome: 'conflict' });
      const out = await sign();
      expect(out.success).toBeUndefined();
      expect(out.error).toMatch(/retry/i);
    });
  });
});
