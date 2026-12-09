/**
 * Denial triage on a claim: read the verdict, and let a biller set a
 * different one.
 *
 * The verdict comes from a fixed rule table (denialTriageService) and is a
 * suggestion. A biller who reads the denial differently records their own
 * verdict with a reason; it stands until the claim is reopened or resent,
 * and the work-queue task follows it. Nothing here sends anything to a
 * payer or drafts a letter.
 *
 * Mounted at /api/claims, ahead of the claims router.
 */
import { Router } from 'express';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { claimFollowUps } from '../../shared/schema';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { callerPracticeOrRefuse } from '../utils/practiceScope';
import { recordClaimEvent, clip } from '../services/claimEventService';
import {
  DENIAL_FOLLOW_UP_TYPES,
  followUpPriorityForVerdict,
  followUpTypeForVerdict,
} from '../services/denialPipelineService';
import {
  DENIAL_TRIAGE_RULES_VERSION,
  OVERRIDE_VERDICTS,
  describeTriage,
  reasonCodesFromText,
  storedTriageFromEvents,
  triageDenial,
  triageFromStored,
  verdictText,
  type DenialTriage,
  type StoredTriage,
} from '../services/denialTriageService';
import logger from '../services/logger';

const router = Router();

const overrideSchema = z.object({
  verdict: z.enum(OVERRIDE_VERDICTS),
  note: z.string().trim().min(3, 'Give a short reason (3 characters or more).').max(500),
});

function parseClaimId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** The caller's own claim, or null after answering 404. Another practice's claim reads as missing. */
async function loadOwnClaim(req: any, res: any): Promise<{ claim: any; practiceId: number } | null> {
  const claimId = parseClaimId(req.params.id);
  if (claimId == null) {
    res.status(400).json({ message: 'Invalid claim ID' });
    return null;
  }
  const practiceId = callerPracticeOrRefuse(req, res);
  if (practiceId == null) return null;
  const claim = await storage.getClaim(claimId);
  if (!claim || claim.practiceId !== practiceId) {
    res.status(404).json({ message: 'Claim not found' });
    return null;
  }
  return { claim, practiceId };
}

function present(triage: DenialTriage, stored: StoredTriage | null) {
  return {
    verdict: triage.verdict,
    label: triage.label,
    nextStep: triage.nextStep,
    summary: describeTriage(triage),
    codes: triage.codes.map((c) => c.code),
    mixed: triage.mixed,
    basis: triage.basis,
    rulesVersion: triage.rulesVersion,
    /** False when no verdict is on the claim's timeline yet and this one was worked out for display only. */
    recorded: stored != null,
    setByBiller: triage.basis === 'manual',
    note: stored?.basis === 'manual' ? stored.note ?? null : null,
  };
}

const CHOICES = OVERRIDE_VERDICTS.map((verdict) => ({ verdict, label: verdictText(verdict).label }));

/**
 * GET /api/claims/:id/triage — the verdict for the claim's current denial,
 * or `triage: null` when the claim is not denied.
 */
router.get('/:id/triage', isAuthenticated, async (req: any, res) => {
  try {
    const own = await loadOwnClaim(req, res);
    if (!own) return;
    const { claim, practiceId } = own;
    if (claim.status !== 'denied') {
      return res.json({ claimId: claim.id, claimStatus: claim.status ?? null, triage: null, choices: CHOICES });
    }
    const stored = storedTriageFromEvents(await storage.getClaimEvents(practiceId, claim.id));
    const triage = stored
      ? triageFromStored(stored)
      : triageDenial({ claimStatusCode: '4', adjustmentReasonCodes: reasonCodesFromText(claim.denialReason) });
    res.json({ claimId: claim.id, claimStatus: claim.status, triage: present(triage, stored), choices: CHOICES });
  } catch (error) {
    logger.error('Error reading claim triage', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to read the denial triage' });
  }
});

/**
 * POST /api/claims/:id/triage — a biller sets the verdict for a denied
 * claim, with a reason. Admin or billing only. The open denial task in the
 * work queue is moved to match.
 */
router.post('/:id/triage', isAuthenticated, async (req: any, res) => {
  try {
    if (req.userRole !== 'admin' && req.userRole !== 'billing') {
      return res.status(403).json({ message: 'Access denied. Admin or billing role required.' });
    }
    const parsed = overrideSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0]?.message ?? 'Invalid request', code: 'invalid_request' });
    }
    const own = await loadOwnClaim(req, res);
    if (!own) return;
    const { claim, practiceId } = own;
    if (claim.status !== 'denied') {
      return res.status(400).json({ message: 'Only a denied claim has a denial verdict to change.', code: 'not_denied' });
    }

    const { verdict, note } = parsed.data;
    const userId: string | null = req.user?.claims?.sub ?? null;
    const previous = storedTriageFromEvents(await storage.getClaimEvents(practiceId, claim.id));
    if (previous?.verdict === verdict && previous.basis === 'manual') {
      return res.status(400).json({ message: `The verdict is already "${verdictText(verdict).label}".`, code: 'unchanged' });
    }

    const stored: StoredTriage = {
      verdict,
      codes: previous?.codes ?? reasonCodesFromText(claim.denialReason),
      draftAppeal: false,
      basis: 'manual',
      mixed: previous?.mixed ?? false,
      rulesVersion: DENIAL_TRIAGE_RULES_VERSION,
      source: 'biller',
      overriddenBy: userId,
      note,
    };
    const triage = triageFromStored(stored);

    await recordClaimEvent({
      claimId: claim.id,
      practiceId,
      eventType: 'note_added',
      summary: `Denial triage set by biller: ${describeTriage(triage)}${previous ? ` (was ${verdictText(previous.verdict).label})` : ''}. Reason: ${clip(note, 120)}`,
      metadata: { triage: stored, previousVerdict: previous?.verdict ?? null },
      createdBy: userId,
    });

    // Move the open denial task to match. A claim has at most one.
    const label = claim.claimNumber || String(claim.id);
    const updated = await db
      .update(claimFollowUps)
      .set({
        followUpType: followUpTypeForVerdict(verdict),
        priority: followUpPriorityForVerdict(verdict),
        notes:
          `Claim ${label} denied${claim.denialReason ? `: ${claim.denialReason}` : ''}. ` +
          `Triage set by biller: ${describeTriage(triage)}. Reason: ${note}. Suggested next step: ${triage.nextStep}`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(claimFollowUps.claimId, claim.id),
          eq(claimFollowUps.practiceId, practiceId),
          inArray(claimFollowUps.followUpType, [...DENIAL_FOLLOW_UP_TYPES]),
          inArray(claimFollowUps.status, ['pending', 'in_progress']),
        ),
      )
      .returning({ id: claimFollowUps.id });

    logger.info('Denial triage set by biller', { claimId: claim.id, practiceId, verdict, previousVerdict: previous?.verdict ?? null });
    res.json({
      claimId: claim.id,
      claimStatus: claim.status,
      triage: present(triage, stored),
      choices: CHOICES,
      followUpsUpdated: updated.length,
      message: `Verdict set to "${triage.label}". Nothing was sent to the payer.`,
    });
  } catch (error) {
    logger.error('Error setting claim triage', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to set the denial triage' });
  }
});

export default router;
