/**
 * Denial Pipeline Service
 *
 * Closes the loop between claim-status polling and appeals. When a claim is
 * detected as denied, this orchestrator:
 *  1. Triages the denial with a fixed rule table (denialTriageService) and
 *     records the verdict on the claim's timeline.
 *  2. For an appeal candidate only, auto-drafts an appeal letter through
 *     the same drafting path as Create Appeal and stores it: `ready` when
 *     the readiness check passes, `draft` otherwise. The letter is
 *     prepared but a human still reviews and sends it. A duplicate, a patient
 *     balance, a correction or a coverage problem gets no draft.
 *  3. Creates a follow-up task so the denial surfaces in the billing work
 *     queue: `denial_appeal` for an appeal candidate, `denial_review` for
 *     the rest, with the verdict and the suggested next step in its notes.
 *
 * Idempotent: re-running for the same claim will not duplicate appeals or
 * follow-ups. Safe to call from both the automated poller and manual status
 * checks.
 */

import { db } from '../db';
import { claims, claimFollowUps } from '../../shared/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { storage } from '../storage';
import { prepareAppealDraft } from './appealDraftService';
import { describeDeadlineBasis, isValidDateOnly } from './appealGroundingService';
import { applyAutoFixableCorrections } from './claimAutoFixService';
import { recordClaimEvent } from './claimEventService';
import {
  describeTriage,
  normalizeReasonCodes,
  reasonCodesFromText,
  storedTriageFromEvents,
  toStoredTriage,
  triageDenial,
  triageFromStored,
  type DenialTriage,
} from './denialTriageService';
import logger from './logger';

const APPEAL_FILING_WINDOW_DAYS = 14;

/** Follow-up types this pipeline creates for a denied claim. At most one is open per claim. */
export const DENIAL_FOLLOW_UP_TYPES = ['denial_appeal', 'denial_review'] as const;

/** Claim status on a remittance that means the payer denied the claim (835 CLP02). */
const CLAIM_STATUS_DENIED = '4';

/** What the caller knows about the denial beyond the claim row. */
export interface DenialContext {
  /** Reason codes from the remittance line: `['CO-197']`, `['197']` or `[{ code }]`. */
  adjustmentReasonCodes?: unknown;
  /** Where the denial came from, e.g. 'era'. Kept with the verdict. */
  source?: string | null;
  /** The day the payer issued the denial (YYYY-MM-DD), from the remittance. Anchors the appeal deadline. */
  denialDate?: string | null;
}

export interface DenialPipelineResult {
  claimId: number;
  appealCreated: boolean;
  appealId?: number;
  /**
   * Set when this run drafted the appeal: whether the draft passed the
   * readiness check, and what is still missing when it did not.
   */
  appealReady?: boolean;
  appealReadinessIssues?: string[];
  /** The draft's filing deadline (YYYY-MM-DD) and how it was arrived at. */
  appealDeadline?: { date: string | null; basis: string };
  followUpCreated: boolean;
  autoFixesApplied: number;
  /** The triage verdict the steps below followed. Absent when the claim was skipped before triage. */
  triage?: Pick<DenialTriage, 'verdict' | 'label' | 'nextStep' | 'draftAppeal'>;
  skippedReason?: string;
  error?: string;
}

/**
 * Processes a single denied claim: triages it, drafts an appeal when the
 * verdict calls for one, and creates a follow-up. Idempotent — skips work
 * that already exists.
 */
export async function processDeniedClaim(claimId: number, context: DenialContext = {}): Promise<DenialPipelineResult> {
  const result: DenialPipelineResult = {
    claimId,
    appealCreated: false,
    followUpCreated: false,
    autoFixesApplied: 0,
  };

  try {
    const claim = await storage.getClaim(claimId);
    if (!claim) {
      result.skippedReason = 'claim_not_found';
      return result;
    }
    if (claim.status !== 'denied') {
      result.skippedReason = `claim_status_${claim.status}`;
      return result;
    }

    // --- Triage (rule table, no AI): decides whether an appeal is drafted ---
    const triage = await triageClaim(claim, context);
    result.triage = { verdict: triage.verdict, label: triage.label, nextStep: triage.nextStep, draftAppeal: triage.draftAppeal };

    // --- Appeal draft (idempotent: skip if an appeal already exists) ---
    const existingAppeals = await storage.getAppealsByClaimId(claimId);
    if (existingAppeals.length > 0) {
      result.skippedReason = 'appeal_exists';
      result.appealId = existingAppeals[0].id;
    } else if (!triage.draftAppeal) {
      result.skippedReason = `triage_${triage.verdict}`;
    } else {
      const drafted = await draftAppeal(claim, context);
      if (drafted) {
        result.appealCreated = true;
        result.appealId = drafted.id;
        result.appealReady = drafted.ready;
        result.appealReadinessIssues = drafted.issues;
        result.appealDeadline = drafted.deadline;
      }
    }

    // --- Follow-up task (idempotent: one open denial task per claim) ---
    result.followUpCreated = await ensureDenialFollowUp(claim, triage, result.appealId != null, result);

    // --- Auto-fix: persist corrections and apply the unambiguous ones ---
    const autoFix = await applyAutoFixableCorrections(claimId, claim.practiceId);
    result.autoFixesApplied = autoFix.fixesApplied;

    return result;
  } catch (error: any) {
    logger.error('Denial pipeline failed for claim', { claimId, error: error.message });
    result.error = error.message || 'Unknown error';
    return result;
  }
}

/**
 * Runs the denial pipeline for a batch of claim IDs (e.g. the denials a
 * polling run just detected). Processes sequentially to keep AI/DB load low.
 */
export async function runDenialPipeline(claimIds: number[]): Promise<DenialPipelineResult[]> {
  if (claimIds.length === 0) return [];

  logger.info('Running denial pipeline', { claimCount: claimIds.length });
  const results: DenialPipelineResult[] = [];
  for (const claimId of claimIds) {
    results.push(await processDeniedClaim(claimId));
  }

  const appealsDrafted = results.filter(r => r.appealCreated).length;
  const followUpsCreated = results.filter(r => r.followUpCreated).length;
  const autoFixesApplied = results.reduce((sum, r) => sum + r.autoFixesApplied, 0);
  logger.info('Denial pipeline complete', {
    processed: results.length,
    appealsDrafted,
    followUpsCreated,
    autoFixesApplied,
  });

  return results;
}

/**
 * The verdict for this denial. Reason codes come from the caller (a
 * remittance line), from the verdict already recorded for this submission
 * (a second denied line, or a later run that only has the claim id), and
 * last from a denial reason the remittance path wrote on the claim. The
 * verdict is recorded on the claim's timeline the first time and whenever
 * it changes, never once per run. A verdict the biller set is not replaced.
 */
async function triageClaim(claim: any, context: DenialContext): Promise<DenialTriage> {
  let stored = null;
  try {
    const getEvents = (storage as any).getClaimEvents;
    if (typeof getEvents === 'function') {
      stored = storedTriageFromEvents(await getEvents(claim.practiceId, claim.id));
    }
  } catch (error: any) {
    logger.warn('Denial pipeline could not read the recorded triage', { claimId: claim.id, error: error.message });
  }

  // A verdict the biller set stands until the claim is reopened or resent.
  if (stored?.basis === 'manual') return triageFromStored(stored);

  const fromContext = normalizeReasonCodes(context.adjustmentReasonCodes).map((c) => c.code);
  const known = [...(stored?.codes ?? []), ...fromContext];
  const codes = known.length > 0 ? known : reasonCodesFromText(claim.denialReason);
  const triage = triageDenial({ claimStatusCode: CLAIM_STATUS_DENIED, adjustmentReasonCodes: codes });

  const next = toStoredTriage(triage, context.source ?? stored?.source ?? null);
  const unchanged =
    stored != null && stored.verdict === next.verdict && stored.codes.join(',') === next.codes.join(',');
  if (!unchanged) {
    await recordClaimEvent({
      claimId: claim.id,
      practiceId: claim.practiceId,
      eventType: 'note_added',
      summary: `Denial triage: ${describeTriage(triage)}. Suggested next step: ${triage.nextStep}`,
      metadata: { triage: next },
      createdBy: null,
    });
  }
  return triage;
}

/**
 * Drafts an appeal for a denied claim through the one drafting path
 * (appealDraftService, shared with Create Appeal) and stores it. The appeal
 * is `ready` only when the readiness check passes; otherwise it is a
 * `draft` and carries the list of what is missing. Returns the new appeal
 * id, or null if nothing could be stored (the follow-up task still gets
 * created so the denial isn't lost).
 */
interface DraftedAppeal {
  id: number;
  ready: boolean;
  issues: string[];
  deadline: { date: string | null; basis: string };
}

/**
 * Drafts the appeal through the same path as Create Appeal. An automatic
 * draft has no biller behind it, so the only thing it knows beyond the
 * records on file is the denial date from the remittance; the readiness
 * check decides whether the result is `ready` or stays a `draft`.
 */
async function draftAppeal(claim: any, context: DenialContext): Promise<DraftedAppeal | null> {
  try {
    const denialDate = isValidDateOnly(context.denialDate) ? context.denialDate : null;
    const draft = await prepareAppealDraft({
      practiceId: claim.practiceId,
      claim,
      inputs: denialDate ? { denialDate } : {},
      userId: null,
    });
    if (!draft.appealLetter) {
      // Same as before this path was shared: no letter, no appeal row. The
      // caller reports it and the denial task says no draft could be prepared.
      logger.warn('Denial pipeline: no appeal letter was generated', { claimId: claim.id });
      return null;
    }

    const appeal = await storage.createAppeal({
      ...draft.appealFields,
      notes: draft.status === 'ready'
        ? 'Auto-drafted by denial pipeline. Review before sending.'
        : 'Auto-drafted by denial pipeline. Not ready to send: see the readiness list.',
    } as any);

    const deadline = {
      date: draft.appealFields.deadlineDate ?? null,
      basis: describeDeadlineBasis(draft.appealFields),
    };
    await recordClaimEvent({
      claimId: claim.id,
      practiceId: claim.practiceId,
      eventType: 'appeal_created',
      summary: `Appeal drafted automatically (initial), status ${draft.status}; filing deadline ${deadline.date ?? 'not set'} (${deadline.basis})`,
      metadata: {
        appealId: appeal.id,
        appealLevel: 'initial',
        status: draft.status,
        deadlineDate: deadline.date,
        deadlineSource: draft.appealFields.deadlineSource,
        readinessIssues: draft.readiness.issues,
        automatic: true,
      },
      createdBy: null,
    });

    logger.info('Denial pipeline drafted appeal', { claimId: claim.id, appealId: appeal.id, status: draft.status });
    return { id: appeal.id, ready: draft.status === 'ready', issues: draft.readiness.issues, deadline };
  } catch (error: any) {
    logger.error('Denial pipeline could not draft appeal', {
      claimId: claim.id,
      error: error.message,
    });
    return null;
  }
}

/** A verdict that is not money in dispute with the payer waits behind the ones that are. */
const LOWER_PRIORITY_VERDICTS = new Set(['duplicate', 'patient_responsibility', 'contractual']);

/** The work-queue task for a verdict: an appeal task for an appeal candidate, a review task for the rest. */
export function followUpTypeForVerdict(verdict: string): (typeof DENIAL_FOLLOW_UP_TYPES)[number] {
  return verdict === 'appeal_candidate' ? 'denial_appeal' : 'denial_review';
}

/** The task priority for a verdict. */
export function followUpPriorityForVerdict(verdict: string): 'medium' | 'high' {
  return LOWER_PRIORITY_VERDICTS.has(verdict) ? 'medium' : 'high';
}

/**
 * What the task says about the draft. A draft that did not pass the
 * readiness check is never described as ready to send.
 */
function describePreparedDraft(
  drafted: Pick<DenialPipelineResult, 'appealCreated' | 'appealReady' | 'appealReadinessIssues' | 'appealDeadline'>,
): string {
  const deadline = drafted.appealDeadline?.date
    ? ` Filing deadline ${drafted.appealDeadline.date} (${drafted.appealDeadline.basis}).`
    : '';
  if (drafted.appealCreated && drafted.appealReady === false) {
    const count = drafted.appealReadinessIssues?.length ?? 0;
    const missing = count > 0 ? ` ${count} ${count === 1 ? 'item' : 'items'} to complete first.` : '';
    return `An appeal draft is prepared. It is not ready to send:${missing || ' see the readiness list on the appeal.'} Open the appeal, complete the list, then decide whether to send it.${deadline}`;
  }
  return `An appeal draft is prepared. Review it and decide whether to send it.${deadline}`;
}

/**
 * Creates the denial follow-up for the claim unless an active one already
 * exists: `denial_appeal` when the verdict is an appeal candidate,
 * `denial_review` otherwise. Returns true if a new follow-up was inserted.
 */
async function ensureDenialFollowUp(
  claim: any,
  triage: DenialTriage,
  hasAppeal: boolean,
  drafted: Pick<DenialPipelineResult, 'appealCreated' | 'appealReady' | 'appealReadinessIssues' | 'appealDeadline'> = { appealCreated: false },
): Promise<boolean> {
  const existing = await db
    .select({ id: claimFollowUps.id })
    .from(claimFollowUps)
    .where(
      and(
        eq(claimFollowUps.claimId, claim.id),
        inArray(claimFollowUps.followUpType, [...DENIAL_FOLLOW_UP_TYPES]),
        inArray(claimFollowUps.status, ['pending', 'in_progress']),
      ),
    );

  if (existing.length > 0) return false;

  const denied = `Claim ${claim.claimNumber || claim.id} denied${claim.denialReason ? `: ${claim.denialReason}` : ''}.`;
  const nextStep = triage.verdict !== 'appeal_candidate'
    ? `${triage.nextStep} You can still create an appeal by hand.`
    : hasAppeal
      ? describePreparedDraft(drafted)
      : triage.draftAppeal
        ? 'No appeal draft could be prepared. Create the appeal by hand if the denial should be disputed.'
        : triage.nextStep;

  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + APPEAL_FILING_WINDOW_DAYS);

  await db.insert(claimFollowUps).values({
    claimId: claim.id,
    practiceId: claim.practiceId,
    followUpType: followUpTypeForVerdict(triage.verdict),
    status: 'pending',
    priority: followUpPriorityForVerdict(triage.verdict),
    notes: `${denied} Triage: ${describeTriage(triage)}. Suggested next step: ${nextStep}`,
    dueDate,
  });

  return true;
}

export default { processDeniedClaim, runDenialPipeline };
