/**
 * Takebacks on remittances.
 *
 * An 835 line with claim status 22 (CLP02) reverses a payment the payer made
 * earlier. The posting paths already record its money: the paid amount on a
 * reversal is negative, and postPayment sums it with the claim's other
 * postings. What nothing did was say so. The claim's paid total dropped with
 * no note on its timeline and nothing in the work queue, so a takeback could
 * only be noticed by someone reading the remittance.
 *
 * This module adds the two missing records, after the posting succeeded:
 *  - a note on the claim timeline with the amount, the payer's reason codes
 *    and which remittance it came from;
 *  - one open `takeback_review` task for the claim, which is also what puts
 *    it on the Disputes page.
 *
 * It posts no money and does not change the claim's status. It is safe to
 * run again for the same line: the note is keyed by the remittance line and
 * the task is one per claim.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { claimFollowUps } from '../../shared/schema';
import { storage } from '../storage';
import { clip } from './claimEventService';
import {
  CLAIM_STATUS_REVERSAL,
  adjustmentReasonCodeEntries,
  isPostingConfirmed,
  remarkCodeEntries,
  type DenialPendingLineLike,
  type RemittanceLineLike,
} from './eraDenialService';
import logger from './logger';
import { TAKEBACK_FOLLOW_UP_TYPE, storedTakebackFromEvent, type StoredTakeback } from './takebackRecord';

export { TAKEBACK_FOLLOW_UP_TYPE, storedTakebackFromEvent, type StoredTakeback };

/** Days the work-queue task gives the biller. Not a payer deadline. */
const TAKEBACK_TASK_DAYS = 14;

/** The payer said this line reverses an earlier payment (CLP02 22). */
export function isReversalRemittanceLine(line: RemittanceLineLike): boolean {
  return String(line.claimStatusCode ?? '').trim() === CLAIM_STATUS_REVERSAL;
}

/**
 * Dollars the line takes back, as a positive figure. A reversal carries a
 * negative paid amount; a line that reverses nothing reads as 0.
 */
export function takebackAmount(line: RemittanceLineLike): number {
  const paid = Number(line.paidAmount ?? 0);
  if (!Number.isFinite(paid) || paid >= 0) return 0;
  return Math.round(-paid * 100) / 100;
}

function priorityForAmount(amount: number): 'low' | 'medium' | 'high' | 'urgent' {
  if (amount >= 100) return 'urgent';
  if (amount >= 50) return 'high';
  if (amount >= 20) return 'medium';
  return 'low';
}

const dollars = (n: number) => `$${n.toFixed(2)}`;

export interface TakebackOptions {
  remittanceId: number;
  payerName?: string | null;
  checkNumber?: string | null;
  postedBy?: string | null;
  /** The remittance's date (YYYY-MM-DD). */
  remittanceDate?: string | null;
}

export interface TakebackResult {
  claimId: number;
  amount: number;
  /** This call wrote the timeline note. */
  noteRecorded: boolean;
  /** The note for this remittance line was already there. */
  alreadyRecorded: boolean;
  /** This call opened the work-queue task. False when one was already open. */
  followUpCreated: boolean;
  skippedReason?: 'not_reversal' | 'claim_not_found';
  error?: string;
}

/**
 * Record a reversal line against its claim. Call after the line's payment
 * posting succeeded. Never throws: a failure comes back as `error` so the
 * caller can report it and a later run can try again.
 */
export async function applyRemittanceTakeback(
  practiceId: number,
  claimId: number,
  line: RemittanceLineLike,
  opts: TakebackOptions,
): Promise<TakebackResult> {
  const amount = takebackAmount(line);
  const result: TakebackResult = { claimId, amount, noteRecorded: false, alreadyRecorded: false, followUpCreated: false };
  if (!isReversalRemittanceLine(line)) {
    result.skippedReason = 'not_reversal';
    return result;
  }

  try {
    const claim = await storage.getClaim(claimId);
    if (!claim || claim.practiceId !== practiceId) {
      result.skippedReason = 'claim_not_found';
      logger.warn('ERA takeback: claim not found for practice', { practiceId, claimId, remittanceId: opts.remittanceId });
      return result;
    }

    const codes = adjustmentReasonCodeEntries(line);
    const lineId = line.id ?? null;
    const events = await storage.getClaimEvents(practiceId, claimId);
    result.alreadyRecorded = events.some((event: { metadata?: unknown }) => {
      const stored = storedTakebackFromEvent(event);
      if (!stored || stored.remittanceId !== opts.remittanceId) return false;
      // Without a line id there is nothing finer to key on than the remittance.
      return lineId == null || stored.remittanceLineItemId === lineId;
    });

    const label = claim.claimNumber || String(claim.id);
    const reasonText = codes.length ? codes.map((c) => `${c.code}: ${c.description}`).join('; ') : 'no reason code given';
    const from = [opts.payerName || 'the payer', opts.remittanceDate ? `on ${opts.remittanceDate}` : null, opts.checkNumber ? `(check/EFT ${opts.checkNumber})` : null]
      .filter(Boolean)
      .join(' ');

    if (!result.alreadyRecorded) {
      const takeback: StoredTakeback = {
        amount,
        remittanceId: opts.remittanceId,
        remittanceLineItemId: lineId,
        date: opts.remittanceDate ?? null,
        codes: codes.map((c) => c.code),
      };
      // Written directly, not through recordClaimEvent: that helper swallows
      // a failed write, and this note is what makes the step repeatable.
      await (storage as any).createClaimEvent({
        claimId,
        practiceId,
        eventType: 'note_added',
        summary: clip(
          `Takeback: ${from} reversed ${amount > 0 ? dollars(amount) : 'a previous payment'}${line.cptCode ? ` on line ${line.cptCode}` : ''}. Reason: ${reasonText}`,
        ),
        metadata: {
          source: 'era',
          remittanceId: opts.remittanceId,
          remittanceLineItemId: lineId,
          claimStatusCode: CLAIM_STATUS_REVERSAL,
          adjustmentReasonCodes: codes.map((c) => c.code),
          remarkCodes: remarkCodeEntries(line).map((c) => c.code),
          cptCode: line.cptCode ?? null,
          payerName: opts.payerName ?? null,
          checkNumber: opts.checkNumber ?? null,
          takeback,
        },
        createdBy: opts.postedBy ?? null,
      });
      result.noteRecorded = true;
    }

    // One open task per claim. A line recorded on an earlier run gets a task
    // only if the claim never had one (that run failed between the note and
    // the task); a task the biller has since closed is not reopened.
    const tasks = await db
      .select({ id: claimFollowUps.id, status: claimFollowUps.status })
      .from(claimFollowUps)
      .where(
        and(
          eq(claimFollowUps.practiceId, practiceId),
          eq(claimFollowUps.claimId, claimId),
          eq(claimFollowUps.followUpType, TAKEBACK_FOLLOW_UP_TYPE),
        ),
      );
    const hasOpenTask = tasks.some((t: { status: string }) => t.status === 'pending' || t.status === 'in_progress');
    const needsTask = result.alreadyRecorded ? tasks.length === 0 : !hasOpenTask;
    if (needsTask) {
      const dueDate = new Date();
      dueDate.setUTCHours(0, 0, 0, 0);
      dueDate.setUTCDate(dueDate.getUTCDate() + TAKEBACK_TASK_DAYS);
      await db.insert(claimFollowUps).values({
        claimId,
        practiceId,
        followUpType: TAKEBACK_FOLLOW_UP_TYPE,
        status: 'pending',
        priority: priorityForAmount(amount),
        notes: clip(
          `Claim ${label}: ${from} took back ${amount > 0 ? dollars(amount) : 'a previous payment'}. Reason: ${reasonText}. ` +
            'Compare the reversal with the original payment. If the original payment was correct, dispute the takeback with the payer.',
          1000,
        ),
        dueDate,
      });
      result.followUpCreated = true;
    }

    if (result.noteRecorded || result.followUpCreated) {
      logger.info('ERA takeback recorded', {
        practiceId,
        claimId,
        remittanceId: opts.remittanceId,
        amount,
        noteRecorded: result.noteRecorded,
        followUpCreated: result.followUpCreated,
      });
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    logger.error('ERA takeback: recording the takeback failed', { practiceId, claimId, remittanceId: opts.remittanceId, error: result.error });
  }
  return result;
}

export interface PendingTakebackResult {
  /** Lines whose takeback was recorded by this run (note or task written). */
  takebacksRecorded: number;
  takebackFailures: Array<{ claimId: number; lineItemId: number; error: string }>;
}

/**
 * Every reversal line of a remittance whose posting is confirmed. Lines
 * already recorded come back as no-ops, so this also picks up one whose
 * recording failed on an earlier run.
 */
export async function applyPendingTakebacks(
  practiceId: number,
  remittance: { id: number; payerName: string | null; checkNumber: string | null },
  lineItems: Array<DenialPendingLineLike & { id: number }>,
  opts: { postedBy: string | null; remittanceDate: string | null },
): Promise<PendingTakebackResult> {
  const result: PendingTakebackResult = { takebacksRecorded: 0, takebackFailures: [] };
  for (const lineItem of lineItems) {
    if (!isReversalRemittanceLine(lineItem) || !isPostingConfirmed(lineItem)) continue;
    const outcome = await applyRemittanceTakeback(practiceId, lineItem.claimId as number, lineItem, {
      remittanceId: remittance.id,
      payerName: remittance.payerName,
      checkNumber: remittance.checkNumber ?? null,
      postedBy: opts.postedBy,
      remittanceDate: opts.remittanceDate,
    });
    if (outcome.error || outcome.skippedReason === 'claim_not_found') {
      result.takebackFailures.push({
        claimId: lineItem.claimId as number,
        lineItemId: lineItem.id,
        error: outcome.error ?? 'claim not found',
      });
    } else if (outcome.noteRecorded || outcome.followUpCreated) {
      result.takebacksRecorded++;
    }
  }
  return result;
}
