/**
 * Voiding a claim.
 *
 * A claim that was sent and should no longer be worked had nowhere to go:
 * delete is for never-sent drafts, "paid" records money, "denied" drafts an
 * appeal. Void closes it in this system with a required reason. It is a
 * bookkeeping status only: nothing is sent to the payer, and a claim the payer
 * must be told to cancel still needs a void/replacement filing.
 *
 * A voided claim:
 *   - is terminal here (no deny, no bulk status change, no auto-match),
 *   - leaves the transmitted cohort and the billed totals (see
 *     storage/claimCohort.ts), and is counted on its own instead,
 *   - has its open work-queue tasks dismissed and its unsent appeal drafts
 *     withdrawn, so nothing about it is left waiting for a person.
 *
 * Refused when money is recorded on the claim, when an appeal has already
 * been sent, and for a draft that was never sent (delete that instead).
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { appeals, claimFollowUps } from '@shared/schema';
import { storage } from '../storage';
import { recordClaimEvent, clip } from './claimEventService';
import logger from './logger';

export const VOIDED_CLAIM_STATUS = 'voided';
export const WITHDRAWN_APPEAL_STATUS = 'withdrawn';

/** Appeal statuses that mean the letter has gone to the payer and is unresolved. */
const SENT_APPEAL_STATUSES = ['submitted', 'in_review'];
/** Appeal statuses that mean a letter exists but was never sent. */
const UNSENT_APPEAL_STATUSES = ['draft', 'ready'];

export type VoidRefusalCode = 'already_voided' | 'never_sent' | 'has_payments' | 'appeal_in_progress';

export interface VoidRefusal {
  code: VoidRefusalCode;
  message: string;
}

interface ClaimLike {
  id: number;
  practiceId: number;
  status?: string | null;
  claimNumber?: string | null;
  paidAmount?: string | number | null;
  primaryPaidAmount?: string | number | null;
  submittedAt?: Date | string | null;
  clearinghouseSubmittedAt?: Date | string | null;
  clearinghouseClaimId?: string | null;
}

interface AppealLike {
  id: number;
  status: string;
  notes?: string | null;
}

const money = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Why this claim cannot be voided, or null when it can. */
export function voidRefusalFor(claim: ClaimLike, claimAppeals: AppealLike[]): VoidRefusal | null {
  const status = String(claim.status ?? '').toLowerCase();

  if (status === VOIDED_CLAIM_STATUS) {
    return { code: 'already_voided', message: 'This claim is already voided.' };
  }

  const wasSent = Boolean(claim.submittedAt || claim.clearinghouseSubmittedAt || claim.clearinghouseClaimId);
  if ((status === 'draft' || status === 'held') && !wasSent) {
    return {
      code: 'never_sent',
      message: 'This claim was never sent, so there is nothing to void. Delete the draft instead.',
    };
  }

  if (status === 'paid' || status === 'partial' || money(claim.paidAmount) > 0 || money(claim.primaryPaidAmount) > 0) {
    return {
      code: 'has_payments',
      message: 'A payment is recorded on this claim, so it cannot be voided.',
    };
  }

  if (claimAppeals.some((a) => SENT_APPEAL_STATUSES.includes(a.status))) {
    return {
      code: 'appeal_in_progress',
      message: 'An appeal for this claim has been sent to the payer. Resolve the appeal before voiding the claim.',
    };
  }

  return null;
}

export interface VoidClaimResult {
  claim: unknown;
  previousStatus: string | null;
  followUpsDismissed: number;
  appealsWithdrawn: number[];
}

/**
 * Void a claim the caller has already been shown to own and that
 * voidRefusalFor accepted. The status change is the one step that must
 * succeed; the tidy-up after it is best-effort and logged, the same way the
 * reopen route treats its follow-up handoff.
 */
export async function voidClaim(params: {
  claim: ClaimLike;
  claimAppeals: AppealLike[];
  practiceId: number;
  reason: string;
  userId?: string | null;
}): Promise<VoidClaimResult> {
  const { claim, claimAppeals, practiceId, reason, userId = null } = params;
  const previousStatus = claim.status ?? null;

  const updated = await storage.updateClaim(claim.id, { status: VOIDED_CLAIM_STATUS } as any);

  let followUpsDismissed = 0;
  try {
    const dismissed = await db
      .update(claimFollowUps)
      .set({ status: 'dismissed', updatedAt: new Date() } as any)
      .where(and(
        eq(claimFollowUps.claimId, claim.id),
        eq(claimFollowUps.practiceId, practiceId),
        inArray(claimFollowUps.status, ['pending', 'in_progress']),
      ))
      .returning({ id: claimFollowUps.id });
    followUpsDismissed = dismissed.length;
  } catch (error) {
    logger.error('Void: could not dismiss open follow-ups', {
      claimId: claim.id,
      practiceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const appealsWithdrawn: number[] = [];
  for (const appeal of claimAppeals.filter((a) => UNSENT_APPEAL_STATUSES.includes(a.status))) {
    try {
      const note = `Withdrawn before sending: the claim was voided (${clip(reason)}).`;
      await db
        .update(appeals)
        .set({
          status: WITHDRAWN_APPEAL_STATUS,
          notes: appeal.notes ? `${appeal.notes}\n${note}` : note,
          updatedAt: new Date(),
        })
        .where(and(eq(appeals.id, appeal.id), eq(appeals.practiceId, practiceId)));
      appealsWithdrawn.push(appeal.id);
    } catch (error) {
      logger.error('Void: could not withdraw an unsent appeal', {
        claimId: claim.id,
        appealId: appeal.id,
        practiceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await recordClaimEvent({
    claimId: claim.id,
    practiceId,
    eventType: 'voided',
    summary: `Voided: ${clip(reason)}`,
    metadata: { reason, previousStatus, followUpsDismissed, appealsWithdrawn },
    createdBy: userId,
  });

  return { claim: updated, previousStatus, followUpsDismissed, appealsWithdrawn };
}
