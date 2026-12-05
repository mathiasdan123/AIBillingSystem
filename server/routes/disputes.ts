/**
 * Dispute queue routes
 *
 * - GET /api/disputes/queue - the practice's open disputes with payers
 *   (denials, underpayments, takebacks): verdict, amount, filing deadline
 *   with its basis, and next step, soonest deadline first.
 * - GET /api/disputes/outcomes?period=90d|12m|all - what was disputed, what
 *   came back, what is still out and what was lost, by payer and by reason.
 *
 * Read-only. Mounted behind the financial-role gate in server/routes.ts.
 */
import { Router } from 'express';
import { isAuthenticated } from '../replitAuth';
import { callerPracticeOrRefuse } from '../utils/practiceScope';
import { getDisputeQueue } from '../services/disputeQueueService';
import { getDisputeOutcomes, parseOutcomePeriod } from '../services/disputeOutcomesService';
import logger from '../services/logger';

const router = Router();

router.get('/queue', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    res.json(await getDisputeQueue(practiceId));
  } catch (error) {
    logger.error('Error building the dispute queue', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ message: 'Failed to load the dispute queue' });
  }
});

router.get('/outcomes', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    res.json(await getDisputeOutcomes(practiceId, parseOutcomePeriod(req.query.period)));
  } catch (error) {
    logger.error('Error building the dispute outcomes report', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ message: 'Failed to load dispute outcomes' });
  }
});

export default router;
