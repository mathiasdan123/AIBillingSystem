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

export type GoalLinkStatus = 'none' | 'saved' | 'unconfirmed';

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
 */
export async function linkGoalProgress(
  post: PostJson,
  soapNoteId: number | null | undefined,
  entries: GoalProgressEntry[],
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
    });
    return 'saved';
  } catch (error) {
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
): Promise<{ savedSoapNote: T; goalLinkStatus: GoalLinkStatus }> {
  const savedSoapNote = await saveNote();
  const goalLinkStatus = await linkGoalProgress(post, savedSoapNote?.id, entries);
  return { savedSoapNote, goalLinkStatus };
}

export const GOAL_LINKS_UNCONFIRMED_WARNING =
  "The note was saved, but we couldn't confirm whether its goal links were saved. " +
  "Check the saved note's links in Treatment Plans before taking further action. " +
  'Do not save the note again just to retry linking.';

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
  if (outcome.goalLinkStatus !== 'unconfirmed') {
    return {
      linksUnconfirmed: false,
      toastTitle: outcome.hasClaim ? 'SOAP Note Saved & Claim Created' : 'SOAP Note Saved',
      bannerTitle: 'SOAP Note Saved',
      buttonLabel: 'Saved',
      goalLinkWarning: null,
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
