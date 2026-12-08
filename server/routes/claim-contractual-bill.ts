/**
 * Opt-in: bill the patient part of a contractual adjustment (CO-45).
 *
 * Off by default. Nothing here runs unless a biller asks, enters an amount and
 * confirms the warning. See contractualPatientBillService.
 *
 * Mounted at /api/claims, ahead of the claims router.
 */
import { Router } from 'express';
import { z } from 'zod';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { callerPracticeOrRefuse } from '../utils/practiceScope';
import { recordClaimEvent, clip } from '../services/claimEventService';
import { billPatientContractual, contractualBillState } from '../services/contractualPatientBillService';
import logger from '../services/logger';

const router = Router();

const billSchema = z.object({
  amount: z.coerce.number().positive('Enter an amount above zero.').max(1_000_000),
  acknowledgeWarning: z.literal(true, { errorMap: () => ({ message: 'Confirm the warning to continue.' }) }),
  note: z.string().trim().min(3, 'Give a short reason (3 characters or more).').max(500),
});

async function loadOwnClaim(req: any, res: any) {
  const claimId = Number(req.params.id);
  if (!Number.isInteger(claimId) || claimId <= 0) {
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

const present = (s: Awaited<ReturnType<typeof contractualBillState>>) => ({
  eligible: s.eligible,
  adjustmentAmount: (s.adjustmentCents / 100).toFixed(2),
  billedAmount: (s.billedCents / 100).toFixed(2),
  remainingAmount: (s.remainingCents / 100).toFixed(2),
  warning: s.warning,
});

/** GET /api/claims/:id/contractual-bill: what the option would allow, and the warning to show. */
router.get('/:id/contractual-bill', isAuthenticated, async (req: any, res) => {
  try {
    const own = await loadOwnClaim(req, res);
    if (!own) return;
    res.json({ claimId: own.claim.id, ...present(await contractualBillState(own.practiceId, own.claim.id)) });
  } catch (error) {
    logger.error('Error reading contractual bill option', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to read the option' });
  }
});

/** POST /api/claims/:id/contractual-bill: bill the patient an amount. Admin or billing only. */
router.post('/:id/contractual-bill', isAuthenticated, async (req: any, res) => {
  try {
    if (req.userRole !== 'admin' && req.userRole !== 'billing') {
      return res.status(403).json({ message: 'Access denied. Admin or billing role required.' });
    }
    const parsed = billSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0]?.message ?? 'Invalid request', code: 'invalid_request' });
    }
    const own = await loadOwnClaim(req, res);
    if (!own) return;
    const userId: string | null = req.user?.claims?.sub ?? null;
    const amountCents = Math.round(parsed.data.amount * 100);

    const result = await billPatientContractual(own.practiceId, own.claim, amountCents, parsed.data.note, userId);
    if (!result.ok) {
      return res.status(result.code === 'not_eligible' ? 409 : 400).json({ message: result.message, code: result.code });
    }
    await recordClaimEvent({
      claimId: own.claim.id,
      practiceId: own.practiceId,
      eventType: 'note_added',
      summary: `Patient billed ${(amountCents / 100).toFixed(2)} of a contractual adjustment (opt-in). Reason: ${clip(parsed.data.note, 120)}`,
      metadata: { contractualPatientBill: { amountCents, postingId: result.postingId } },
      createdBy: userId,
    });
    logger.info('Patient billed part of a contractual adjustment', { claimId: own.claim.id, practiceId: own.practiceId, amountCents });
    res.status(201).json({
      claimId: own.claim.id,
      postingId: result.postingId,
      ...present(await contractualBillState(own.practiceId, own.claim.id)),
      message: 'The patient was billed. It appears on their next statement.',
    });
  } catch (error) {
    logger.error('Error billing contractual adjustment', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to bill the patient' });
  }
});

export default router;
