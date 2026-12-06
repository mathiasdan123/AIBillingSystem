/**
 * Denial Pipeline Service
 *
 * Closes the loop between claim-status polling and appeals. When a claim is
 * detected as denied, this orchestrator:
 *  1. Triages the denial with a fixed rule table (denialTriageService) and
 *     records the verdict on the claim's timeline.
 *  2. For an appeal candidate only, auto-drafts an appeal letter (AI
 *     generator) and stores it as an appeal in `ready` status — the letter
 *     is prepared but a human still submits it. A duplicate, a patient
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
import { appealGenerator } from '../aiAppealGenerator';
import { applyAutoFixableCorrections } from './claimAutoFixService';
import { recordClaimEvent } from './claimEventService';
import {
  describeTriage,
  nextStepFor,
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
}

export interface DenialPipelineResult {
  claimId: number;
  appealCreated: boolean;
  appealId?: number;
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
      const appealId = await draftAppeal(claim);
      if (appealId) {
        result.appealCreated = true;
        result.appealId = appealId;
      }
    }

    // --- Follow-up task (idempotent: one open denial task per claim) ---
    result.followUpCreated = await ensureDenialFollowUp(claim, triage, result.appealId != null);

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
 * Generates an AI appeal letter for a denied claim and persists it as an
 * appeal in `ready` status. Returns the new appeal id, or null if generation
 * failed (the follow-up task still gets created so the denial isn't lost).
 */
async function draftAppeal(claim: any): Promise<number | null> {
  try {
    const patient = claim.patientId ? await storage.getPatient(claim.patientId) : null;
    const lineItems = await storage.getClaimLineItems(claim.id);
    const formattedLineItems = lineItems.map((item: any) => ({
      cptCode: item.cptCodeId ? { code: String(item.cptCodeId), description: '' } : undefined,
      icd10Code: item.diagnosisCodeId ? { code: String(item.diagnosisCodeId), description: '' } : undefined,
      units: item.units || 1,
      amount: item.amount || '0',
    }));
    const practiceData = { name: 'Practice', npi: null, address: null, phone: null };
    const patientData = patient
      ? {
          firstName: patient.firstName,
          lastName: patient.lastName,
          dateOfBirth: patient.dateOfBirth,
          insuranceProvider: patient.insuranceProvider,
          insuranceId: patient.insuranceId,
        }
      : { firstName: 'Unknown', lastName: 'Patient', dateOfBirth: null, insuranceProvider: null, insuranceId: null };

    const appealResult = await appealGenerator.generateAppeal(
      { ...claim, denialReason: claim.denialReason || 'No reason provided' },
      formattedLineItems,
      patientData,
      practiceData,
    );

    // 60-day filing deadline is the conservative default used by the manual
    // appeal flow; billing staff can adjust before submitting.
    const deadlineDate = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000)
      .toISOString()
      .split('T')[0];

    const appeal = await storage.createAppeal({
      claimId: claim.id,
      practiceId: claim.practiceId,
      appealLevel: 'initial',
      status: 'ready',
      denialCategory: appealResult.denialCategory || null,
      deadlineDate,
      appealedAmount: claim.totalAmount,
      appealLetter: appealResult.appealLetter || null,
      keyArguments: appealResult.keyArguments ?? null,
      notes: 'Auto-drafted by denial pipeline. Review and submit.',
      supportingDocs: [],
    });

    logger.info('Denial pipeline drafted appeal', { claimId: claim.id, appealId: appeal.id });
    return appeal.id;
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
 * Creates the denial follow-up for the claim unless an active one already
 * exists: `denial_appeal` when the verdict is an appeal candidate,
 * `denial_review` otherwise. Returns true if a new follow-up was inserted.
 */
async function ensureDenialFollowUp(claim: any, triage: DenialTriage, hasAppeal: boolean): Promise<boolean> {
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
  // A mix of codes with one that can be appealed: the verdict names the
  // first fix and an appeal draft goes with it.
  const alsoAppeal = triage.draftAppeal && triage.verdict !== 'appeal_candidate';
  const nextStep = alsoAppeal
    ? hasAppeal
      ? triage.nextStep
      : `${nextStepFor(triage.verdict, { mixed: triage.mixed })} One of the reason codes can be appealed, but no appeal draft could be prepared. Create the appeal by hand if it should be disputed.`
    : triage.verdict !== 'appeal_candidate'
    ? `${triage.nextStep} You can still create an appeal by hand.`
    : hasAppeal
      ? 'An appeal draft is prepared. Review it and decide whether to send it.'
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
    // An appeal draft means money in dispute with the payer, whatever the verdict.
    priority: alsoAppeal ? 'high' : followUpPriorityForVerdict(triage.verdict),
    notes: `${denied} Triage: ${describeTriage(triage)}. Suggested next step: ${nextStep}`,
    dueDate,
  });

  return true;
}

export default { processDeniedClaim, runDenialPipeline };
