/**
 * Proof that an appeal was sent.
 *
 * "Mark as Submitted" used to record only that it happened and when the
 * button was pressed. A payer that later says it never received the appeal
 * is answered with how it was sent, on what day, and the confirmation
 * number: this module is where those are checked, written down and read
 * back.
 *
 * The record lives in the metadata of the claim's `appeal_submitted`
 * timeline event (under `submission`), so it needs no new columns. Sending
 * also opens one `appeal_response` task per claim, due 30 days after the
 * appeal went out, so an appeal the payer never answers comes back to the
 * work queue.
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { claimEvents, claimFollowUps } from '../../shared/schema';
import { isValidDateOnly } from './appealGroundingService';
import { clip } from './claimEventService';
import logger from './logger';

export const APPEAL_SUBMISSION_METHODS = ['portal', 'fax', 'mail', 'email', 'phone', 'other'] as const;
export type AppealSubmissionMethod = (typeof APPEAL_SUBMISSION_METHODS)[number];

/** The work-queue task that brings an unanswered appeal back. */
export const APPEAL_RESPONSE_FOLLOW_UP_TYPE = 'appeal_response';
/** Days after sending before the task asks the biller to check. Not a payer rule. */
export const APPEAL_RESPONSE_DAYS = 30;

export const MAX_CONFIRMATION_CHARS = 100;
export const MAX_SENT_TO_CHARS = 200;
export const MAX_SUBMISSION_NOTE_CHARS = 500;

export interface AppealSubmission {
  /** How it was sent. Null when the biller only marked it sent. */
  method: AppealSubmissionMethod | null;
  /** The day it went out (YYYY-MM-DD). */
  sentDate: string;
  /** Fax confirmation, portal reference, certified-mail tracking number. */
  confirmationNumber: string | null;
  /** Fax number, address or portal it went to. */
  sentTo: string | null;
  note: string | null;
}

export interface StoredAppealSubmission extends AppealSubmission {
  appealId: number;
}

const METHOD_PHRASE: Record<AppealSubmissionMethod, string> = {
  portal: 'through the payer portal',
  fax: 'by fax',
  mail: 'by mail',
  email: 'by email',
  phone: 'by phone',
  other: '',
};

function optionalText(value: unknown, max: number, name: string): { ok: true; value: string | null } | { ok: false; message: string } {
  if (value == null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, message: `${name} must be text` };
  // Control characters have no business in a reference number or an address.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (cleaned.length > max) return { ok: false, message: `${name} is too long (${max} characters at most)` };
  return { ok: true, value: cleaned || null };
}

/**
 * Check what the biller entered about the sending. An empty body is allowed
 * and means "sent today, nothing else recorded", which is what the button
 * did before. `today` is the practice's calendar day.
 */
export function parseAppealSubmission(
  body: unknown,
  today: string,
): { ok: true; value: AppealSubmission } | { ok: false; message: string } {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};

  let method: AppealSubmissionMethod | null = null;
  if (raw.method != null && raw.method !== '') {
    if (typeof raw.method !== 'string' || !(APPEAL_SUBMISSION_METHODS as readonly string[]).includes(raw.method)) {
      return { ok: false, message: `How it was sent must be one of: ${APPEAL_SUBMISSION_METHODS.join(', ')}` };
    }
    method = raw.method as AppealSubmissionMethod;
  }

  let sentDate = today;
  if (raw.sentDate != null && raw.sentDate !== '') {
    if (!isValidDateOnly(raw.sentDate)) return { ok: false, message: 'The date sent must be a real date (YYYY-MM-DD)' };
    if (raw.sentDate > today) return { ok: false, message: 'The date sent cannot be in the future' };
    sentDate = raw.sentDate;
  }

  const confirmation = optionalText(raw.confirmationNumber, MAX_CONFIRMATION_CHARS, 'The confirmation number');
  if (!confirmation.ok) return confirmation;
  const sentTo = optionalText(raw.sentTo, MAX_SENT_TO_CHARS, 'Where it was sent');
  if (!sentTo.ok) return sentTo;
  const note = optionalText(raw.note, MAX_SUBMISSION_NOTE_CHARS, 'The note');
  if (!note.ok) return note;

  return { ok: true, value: { method, sentDate, confirmationNumber: confirmation.value, sentTo: sentTo.value, note: note.value } };
}

/** "by fax on 2026-12-03, confirmation 12345" — the part after "sent". */
export function describeSubmission(submission: AppealSubmission): string {
  const how = submission.method ? METHOD_PHRASE[submission.method] : '';
  const parts = [`${how ? `${how} ` : ''}on ${submission.sentDate}`];
  if (submission.confirmationNumber) parts.push(`confirmation ${submission.confirmationNumber}`);
  return parts.join(', ');
}

/** The day the follow-up task comes due: the sending day plus 30. */
export function responseDueDate(sentDate: string): string {
  const due = new Date(`${sentDate}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() + APPEAL_RESPONSE_DAYS);
  return due.toISOString().slice(0, 10);
}

/** The sending recorded on a timeline event, if it is one. */
export function submissionFromEvent(event: { eventType?: string | null; metadata?: unknown } | null | undefined): StoredAppealSubmission | null {
  if (!event || event.eventType !== 'appeal_submitted') return null;
  const meta = event.metadata as any;
  const raw = meta?.submission;
  const appealId = Number(meta?.appealId);
  if (!raw || typeof raw !== 'object' || !Number.isInteger(appealId)) return null;
  if (!isValidDateOnly(raw.sentDate)) return null;
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    appealId,
    method: (APPEAL_SUBMISSION_METHODS as readonly string[]).includes(raw.method) ? raw.method : null,
    sentDate: raw.sentDate,
    confirmationNumber: text(raw.confirmationNumber),
    sentTo: text(raw.sentTo),
    note: text(raw.note),
  };
}

/** The most recent sending on record for each appeal. Events arrive oldest first. */
export function latestSubmissionsByAppeal(
  events: Array<{ eventType?: string | null; metadata?: unknown }> | null | undefined,
): Map<number, StoredAppealSubmission> {
  const byAppeal = new Map<number, StoredAppealSubmission>();
  for (const event of events ?? []) {
    const stored = submissionFromEvent(event);
    if (stored) byAppeal.set(stored.appealId, stored);
  }
  return byAppeal;
}

/**
 * The sendings on record for a practice's claims, by appeal. A failed read
 * returns nothing rather than failing the page that asked: the appeal is
 * still shown, without its sending details.
 */
export async function loadSubmissionsForClaims(practiceId: number, claimIds: number[]): Promise<Map<number, StoredAppealSubmission>> {
  const ids = Array.from(new Set(claimIds.filter((id) => Number.isInteger(id))));
  if (ids.length === 0) return new Map();
  try {
    const rows = await db
      .select({ eventType: claimEvents.eventType, metadata: claimEvents.metadata })
      .from(claimEvents)
      .where(and(eq(claimEvents.practiceId, practiceId), inArray(claimEvents.claimId, ids), eq(claimEvents.eventType, 'appeal_submitted')))
      .orderBy(asc(claimEvents.createdAt), asc(claimEvents.id));
    return latestSubmissionsByAppeal(rows as any[]);
  } catch (error) {
    logger.warn('Appeal sending details could not be read', { practiceId, error: error instanceof Error ? error.message : String(error) });
    return new Map();
  }
}

export interface ReminderResult {
  dueDate: string;
  created: boolean;
  updated: boolean;
  error?: string;
}

/**
 * One open "check for the payer's answer" task per claim, due 30 days after
 * the appeal went out. Sending again (a corrected appeal, the next level)
 * moves the existing task's day instead of opening a second one. Never
 * throws: the appeal is already recorded as sent, and a task that could not
 * be written is reported, not allowed to undo that.
 */
export async function ensureAppealResponseReminder(params: {
  practiceId: number;
  claimId: number;
  appealId: number;
  claimLabel: string;
  submission: AppealSubmission;
}): Promise<ReminderResult> {
  const { practiceId, claimId, appealId, claimLabel, submission } = params;
  const dueDate = responseDueDate(submission.sentDate);
  const result: ReminderResult = { dueDate, created: false, updated: false };
  const notes = clip(
    `Appeal #${appealId} on claim ${claimLabel} was sent ${describeSubmission(submission)}. ` +
      `If the payer has not answered by ${dueDate}, call for status and note what they say. Record the outcome on the appeal when it arrives.`,
    1000,
  );
  try {
    const open = await db
      .select({ id: claimFollowUps.id })
      .from(claimFollowUps)
      .where(
        and(
          eq(claimFollowUps.practiceId, practiceId),
          eq(claimFollowUps.claimId, claimId),
          eq(claimFollowUps.followUpType, APPEAL_RESPONSE_FOLLOW_UP_TYPE),
          inArray(claimFollowUps.status, ['pending', 'in_progress']),
        ),
      );
    const due = new Date(`${dueDate}T00:00:00Z`);
    if (open.length > 0) {
      await db
        .update(claimFollowUps)
        .set({ dueDate: due, notes, snoozedUntil: null, updatedAt: new Date() })
        .where(and(eq(claimFollowUps.practiceId, practiceId), eq(claimFollowUps.id, open[0].id)));
      result.updated = true;
    } else {
      await db.insert(claimFollowUps).values({
        claimId,
        practiceId,
        followUpType: APPEAL_RESPONSE_FOLLOW_UP_TYPE,
        status: 'pending',
        priority: 'medium',
        notes,
        dueDate: due,
      });
      result.created = true;
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    logger.error('Appeal follow-up task could not be written', { practiceId, claimId, appealId, error: result.error });
  }
  return result;
}

/**
 * The payer answered: close the claim's open "check for an answer" task.
 * Never throws. Returns how many were closed.
 */
export async function closeAppealResponseReminders(practiceId: number, claimId: number, userId?: string | null): Promise<number> {
  try {
    const closed = await db
      .update(claimFollowUps)
      .set({ status: 'completed', completedAt: new Date(), completedBy: userId ?? null, updatedAt: new Date() })
      .where(
        and(
          eq(claimFollowUps.practiceId, practiceId),
          eq(claimFollowUps.claimId, claimId),
          eq(claimFollowUps.followUpType, APPEAL_RESPONSE_FOLLOW_UP_TYPE),
          inArray(claimFollowUps.status, ['pending', 'in_progress']),
        ),
      )
      .returning({ id: claimFollowUps.id });
    return closed.length;
  } catch (error) {
    logger.warn('Appeal follow-up task could not be closed', { practiceId, claimId, error: error instanceof Error ? error.message : String(error) });
    return 0;
  }
}
