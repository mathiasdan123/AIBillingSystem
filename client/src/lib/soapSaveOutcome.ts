/**
 * Saving a SOAP note and linking its goal progress are two separate requests
 * with two separate results. This module keeps those outcomes apart so the
 * page never reports a plain "Saved" when the goal links are in doubt.
 *
 * A rejected link request does NOT tell the client what the server stored:
 * the response can be lost after the links were written, and an error status
 * alone is not proof that nothing was. So any rejection is reported as
 * "unconfirmed" -- never as "saved" and never as "not saved".
 */

/**
 * none: no goals were tracked. saved: the links are stored.
 * unconfirmed: the request was rejected in a way that does not show what the
 * server stored.
 * The last two are only reported for a link request that carried the save's
 * operation key, because only then does the server give a typed answer:
 * rejected: a selected goal may not be linked; nothing was linked and a
 * corrected selection can be sent for the same note.
 * changed: links are already stored for this note with a different selection;
 * this selection was not applied.
 */
export type GoalLinkStatus = 'none' | 'saved' | 'unconfirmed' | 'rejected' | 'changed';

/** The status and JSON body of a rejected API request, as far as the error shows them. */
export function parseApiError(error: unknown): { status: number | null; body: any } {
  const message = error instanceof Error ? error.message : '';
  const match = /^(\d{3}): ([\s\S]*)$/.exec(message);
  if (!match) return { status: null, body: null };
  let body: any = null;
  try {
    body = JSON.parse(match[2]);
  } catch {
    body = null;
  }
  return { status: Number(match[1]), body };
}

export interface GoalProgressEntry {
  goalId: number;
  progressNote: string;
  progressPercentage: number;
}

type PostJson = (url: string, body: unknown) => Promise<unknown>;

/**
 * Link tracked goal progress to an already-saved note. One request, no retry.
 * Never throws: the note is saved by the time this runs, so a rejection here
 * is reported as an outcome rather than turned into a failed save.
 *
 * With the operation key of the save that stored the note, the server binds
 * the links to that save: sending the same selection again cannot link it
 * twice, and two of its refusals are definite answers (see GoalLinkStatus).
 * Without a key every rejection stays "unconfirmed", as before.
 */
export async function linkGoalProgress(
  post: PostJson,
  soapNoteId: number | null | undefined,
  entries: GoalProgressEntry[],
  operationKey?: string,
): Promise<GoalLinkStatus> {
  if (entries.length === 0) return 'none';
  // No note id to link to or to point the user at: nothing can be confirmed.
  if (soapNoteId == null) return 'unconfirmed';
  try {
    await post(`/api/soap-notes/${soapNoteId}/goal-progress`, {
      goalProgressEntries: entries.map((e) => ({
        goalId: e.goalId,
        progressNote: e.progressNote,
        progressPercentage: e.progressPercentage,
      })),
      ...(operationKey ? { operationKey } : {}),
    });
    return 'saved';
  } catch (error) {
    if (operationKey) {
      const { status, body } = parseApiError(error);
      if (status === 404 && body?.message === 'Goal not found') return 'rejected';
      if (status === 409 && body?.code === 'GOAL_LINKS_CHANGED') return 'changed';
    }
    console.error('Goal progress link request was rejected; outcome unconfirmed:', error);
    return 'unconfirmed';
  }
}

/**
 * Save the note, then link its goals. A failed note save rejects (and no
 * link is attempted); a rejected link request resolves with goalLinkStatus
 * 'unconfirmed' and the saved note intact.
 */
export async function saveNoteThenLinkGoals<T extends { id?: number | null }>(
  saveNote: () => Promise<T>,
  post: PostJson,
  entries: GoalProgressEntry[],
  operationKey?: string,
): Promise<{ savedSoapNote: T; goalLinkStatus: GoalLinkStatus }> {
  const savedSoapNote = await saveNote();
  const goalLinkStatus = await linkGoalProgress(post, savedSoapNote?.id, entries, operationKey);
  return { savedSoapNote, goalLinkStatus };
}

export const GOAL_LINKS_UNCONFIRMED_WARNING =
  "The note was saved, but we couldn't confirm whether its goal links were saved. " +
  "Check the saved note's links in Treatment Plans before taking further action. " +
  'Do not save the note again just to retry linking.';

export const GOAL_LINKS_REJECTED_WARNING =
  'The note was saved, but its goal links were not: a selected goal can no longer be linked to this note. ' +
  'Nothing was linked. Correct the goal selection and retry the links for this note. ' +
  'Do not save the note again.';

export const GOAL_LINKS_CHANGED_WARNING =
  'The note was saved. Goal links were already saved for it with a different selection, so this selection was not applied. ' +
  "Check the saved note's links in Treatment Plans. Do not save the note again.";

/** Shown with the retry button when the page was reloaded and the goal selections are no longer on screen. */
export const GOAL_LINKS_RETRY_AFTER_RELOAD_HINT =
  'To retry, select the same goals again in the goal progress section, then press Retry goal links. ' +
  'They are linked to this saved note; links that were already saved are not added twice.';

/** Asked before "Start new note" while the saved note's goal links are still unconfirmed. */
export const START_NEW_NOTE_LINKS_UNCONFIRMED_CONFIRM =
  'The goal links for this saved note are still unconfirmed. ' +
  'Starting a new note gives up the safe retry for them, and you would need to check the links in Treatment Plans yourself. ' +
  'Start a new note anyway?';

/** The banner line for a saved note that was read back after a reload. */
export const RESTORED_SAVED_NOTE_MESSAGE =
  'This note was saved before the page was reloaded. Find it in the Previous sessions panel under Session Information for this patient; a claim created with it is on the Claims page. ' +
  'Use Start new note to write another note for this patient.';

/**
 * Shown whenever the server refuses a save request outright
 * (OPERATION_KEY_UNAVAILABLE). The refusal says nothing about an earlier
 * save made with the same request, and it cannot be asked again -- so the
 * way out is offered every time, and the confirmation says exactly that.
 */
export const SOAP_SAVE_REFUSED_MESSAGE =
  'The server would not use this save request, so the earlier save made with it could not be re-checked. ' +
  'You can discard this save request and start fresh; the next Save then uses a new one.';
/** Added when the stored request was started for a different user or patient than the one on screen. */
export const SOAP_SAVE_REFUSED_IDS_DIFFER_NOTE =
  'It was started for a different user or patient than the one on screen.';
export const SOAP_SAVE_DISCARD_ACTION = 'Discard and start fresh';
export const SOAP_SAVE_DISCARD_CONFIRM =
  'The earlier save made with this save request could not be re-checked. ' +
  'If it did go through, saving again can create a second note -- look in the Previous sessions panel under Session Information for this patient first. ' +
  'Discard this save request and start fresh?';

/** Shown instead of saving when the signed-in user is not known to the page. */
export const SOAP_SAVE_BLOCKED_NO_USER =
  'Your sign-in could not be confirmed, so the note was not sent. Reload the page and sign in again, then save.';

/** True when the link step can be sent again for the same saved note. */
export function goalLinksCanRetry(status: GoalLinkStatus): boolean {
  return status === 'unconfirmed' || status === 'rejected';
}

export interface SoapSaveMessages {
  linksUnconfirmed: boolean;
  toastTitle: string;
  bannerTitle: string;
  buttonLabel: string;
  /** Shown persistently until the user starts a new note; null when the links are not in doubt. */
  goalLinkWarning: string | null;
}

/** The wording for each outcome of a note save that itself succeeded. */
export function describeSoapSave(outcome: { goalLinkStatus: GoalLinkStatus; hasClaim: boolean }): SoapSaveMessages {
  if (outcome.goalLinkStatus === 'saved' || outcome.goalLinkStatus === 'none') {
    return {
      linksUnconfirmed: false,
      toastTitle: outcome.hasClaim ? 'SOAP Note Saved & Claim Created' : 'SOAP Note Saved',
      bannerTitle: 'SOAP Note Saved',
      buttonLabel: 'Saved',
      goalLinkWarning: null,
    };
  }
  if (outcome.goalLinkStatus === 'rejected') {
    return {
      linksUnconfirmed: false,
      toastTitle: 'Note saved; goal links not saved',
      bannerTitle: 'SOAP note saved; goal links not saved',
      buttonLabel: 'Note saved (goal links not saved)',
      goalLinkWarning: GOAL_LINKS_REJECTED_WARNING,
    };
  }
  if (outcome.goalLinkStatus === 'changed') {
    return {
      linksUnconfirmed: false,
      toastTitle: 'Note saved; goal links not changed',
      bannerTitle: 'SOAP note saved; goal links not changed',
      buttonLabel: 'Note saved (goal links not changed)',
      goalLinkWarning: GOAL_LINKS_CHANGED_WARNING,
    };
  }
  return {
    linksUnconfirmed: true,
    toastTitle: 'Note saved; goal links unconfirmed',
    bannerTitle: 'SOAP note saved; goal links unconfirmed',
    buttonLabel: 'Note saved (goal links unconfirmed)',
    goalLinkWarning: GOAL_LINKS_UNCONFIRMED_WARNING,
  };
}

// ==================== NOTE SAVE THAT DID NOT RETURN "SAVED" ====================

/**
 * What a rejected save request tells the client. The save carries an
 * operation key, so repeating it is always safe; what differs is what may be
 * said and offered.
 *
 *  in_progress      the server is still working on a request with this key.
 *  unconfirmed      no usable answer (lost response, timeout, server error):
 *                   the note may or may not be stored.
 *  content_changed  DEFINITE: this key already saved a note, with different
 *                   content. Nothing new was stored.
 *  original_removed DEFINITE: the note this key saved no longer exists.
 *                   Nothing new was stored.
 *  key_unavailable  DEFINITE: the server will not use this key for this
 *                   request. Nothing was stored.
 *  not_saved        DEFINITE: the request was refused before anything was
 *                   stored (validation, authorization, consent check).
 */
export type SoapSaveFailureKind =
  | 'in_progress'
  | 'unconfirmed'
  | 'content_changed'
  | 'original_removed'
  | 'key_unavailable'
  | 'not_saved';

export interface SoapSaveFailure {
  kind: SoapSaveFailureKind;
  /** The note already saved for this key; only present for content_changed. */
  soapNoteId: number | null;
}

/**
 * Map a rejected save request to its outcome.
 *
 * `earlierAttemptUnconfirmed`: an earlier attempt of the SAME operation got no
 * usable answer. A later attempt that is refused before saving ("not_saved")
 * then says nothing about whether that earlier attempt stored the note, so
 * the outcome stays "unconfirmed".
 */
export function classifySoapSaveError(
  error: unknown,
  context: { earlierAttemptUnconfirmed?: boolean } = {},
): SoapSaveFailure {
  const failure = classifySingleSaveError(error);
  if (failure.kind === 'not_saved' && context.earlierAttemptUnconfirmed) {
    return { kind: 'unconfirmed', soapNoteId: null };
  }
  return failure;
}

function classifySingleSaveError(error: unknown): SoapSaveFailure {
  const { status, body } = parseApiError(error);
  const code = typeof body?.code === 'string' ? body.code : null;
  if (status === 409 && code === 'SAVE_IN_PROGRESS') return { kind: 'in_progress', soapNoteId: null };
  if (status === 409 && code === 'SAVE_CONTENT_CHANGED') {
    const id = body?.soapNoteId;
    return { kind: 'content_changed', soapNoteId: Number.isInteger(id) && id > 0 ? id : null };
  }
  if (status === 409 && code === 'ORIGINAL_REMOVED') return { kind: 'original_removed', soapNoteId: null };
  if (status === 409 && code === 'OPERATION_KEY_UNAVAILABLE') return { kind: 'key_unavailable', soapNoteId: null };
  // The consent check runs before anything is stored, whatever its status.
  if (code === 'CONSENT_VERIFICATION_FAILED') return { kind: 'not_saved', soapNoteId: null };
  // No response, a timeout, or a server error: nothing is known.
  if (status === null || status === 408 || status >= 500) return { kind: 'unconfirmed', soapNoteId: null };
  // A 409 without one of the codes above is not one this page knows; nothing
  // is assumed about it.
  if (status === 409) return { kind: 'unconfirmed', soapNoteId: null };
  // Any other 4xx is a refusal made before the save was attempted.
  return { kind: 'not_saved', soapNoteId: null };
}

export interface SoapSaveFailureMessages {
  title: string;
  message: string;
  /**
   * Whether to offer saving the form as a separate new note. Only after the
   * server has definitely answered that the original was saved with different
   * content or has been removed -- never while the outcome is unknown.
   */
  offerSeparateSave: boolean;
}

/** The wording for each outcome of a save request that did not return "saved". */
export function describeSoapSaveFailure(failure: SoapSaveFailure): SoapSaveFailureMessages {
  switch (failure.kind) {
    case 'in_progress':
      return {
        title: 'Save still in progress',
        message:
          'This note is still being saved. Wait a moment, then press Save again to check. ' +
          'Checking again will not create a second note.',
        offerSeparateSave: false,
      };
    case 'unconfirmed':
      return {
        title: 'Save not confirmed',
        message:
          "We couldn't confirm whether this note was saved. Press Save again to check. " +
          'If it was already saved, the saved note is returned and no second note is created.',
        offerSeparateSave: false,
      };
    case 'content_changed':
      return {
        title: 'A note was already saved from this form',
        message:
          'A note was already saved from this form, and its content differs from what is on screen now. ' +
          'Nothing new was saved. Review the saved note in the Previous sessions panel under Session Information for this patient. ' +
          'If the content on screen should be kept as well, you can save it as a separate new note.',
        offerSeparateSave: true,
      };
    case 'original_removed':
      return {
        title: 'The saved note was removed',
        message:
          'The note that was saved from this form has since been removed. Nothing new was saved. ' +
          'If the content on screen should be kept, you can save it as a new note.',
        offerSeparateSave: true,
      };
    case 'key_unavailable':
      return {
        title: 'Note not saved',
        message: 'This save request could not be used. Nothing was saved by this attempt.',
        offerSeparateSave: false,
      };
    case 'not_saved':
      return {
        title: 'Note not saved',
        message: 'The note was not saved. Check the form and try again.',
        offerSeparateSave: false,
      };
  }
}
