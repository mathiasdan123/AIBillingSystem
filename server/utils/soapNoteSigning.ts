/**
 * The rules for signing a SOAP note, in one place.
 *
 * A note is SIGNED when therapistSignedAt is set -- the definition every
 * reader of signed state already uses (signing tools, progress notes,
 * reports, the prior-notes badge).
 *
 *  - A signed note is never signed again: a repeat attempt writes nothing
 *    and reports who signed and when.
 *  - An unsigned note with a recorded author (therapistId) can be signed
 *    only by that user. No supervisor or admin override.
 *  - An unsigned note with no recorded author can be signed by a member of
 *    its practice; signing then records the signer as the author. A recorded
 *    author is never replaced.
 *
 * checkSoapNoteSigning() is the single decision used both before a signing
 * attempt (by the web route, the assistant tool and the MCP tool) and inside
 * storage to explain an update that changed no row, so the three callers and
 * the write itself cannot disagree about the outcome.
 */

/** What a signing decision needs to know about a note -- no clinical content. */
export interface SoapNoteSigningState {
  /** Practice the note's treatment session is filed under. */
  sessionPracticeId: number;
  /** Practice of that session's patient. */
  patientPracticeId: number;
  /** The note's recorded author, if any. */
  therapistId: string | null;
  therapistSignedAt: Date | null;
  therapistSignedName: string | null;
}

export type SoapNoteSigningCheck =
  /** No such note. */
  | { outcome: 'missing' }
  /** The note is not this practice's (its session or that session's patient belongs elsewhere). */
  | { outcome: 'foreign' }
  | { outcome: 'already_signed'; signedAt: Date; signedBy: string | null }
  /** Unsigned, but its recorded author is someone else. */
  | { outcome: 'not_author' }
  | { outcome: 'signable' };

export type SignSoapNoteResult<TNote> =
  | { outcome: 'signed'; note: TNote }
  | Exclude<SoapNoteSigningCheck, { outcome: 'signable' }>
  /** The note looked signable but could not be written (not expected in practice). */
  | { outcome: 'conflict' };

/**
 * Decide what a signing attempt on a note comes to. Practice ownership is
 * decided first, so nothing about a note outside the practice (not even
 * whether it is signed) is reported.
 */
export function checkSoapNoteSigning(
  state: SoapNoteSigningState | null | undefined,
  practiceId: number | null | undefined,
  signerId: string | null | undefined,
): SoapNoteSigningCheck {
  if (!state) return { outcome: 'missing' };
  if (!practiceId || state.sessionPracticeId !== practiceId || state.patientPracticeId !== practiceId) {
    return { outcome: 'foreign' };
  }
  if (state.therapistSignedAt) {
    return { outcome: 'already_signed', signedAt: state.therapistSignedAt, signedBy: state.therapistSignedName };
  }
  if (state.therapistId && state.therapistId !== signerId) return { outcome: 'not_author' };
  return { outcome: 'signable' };
}
