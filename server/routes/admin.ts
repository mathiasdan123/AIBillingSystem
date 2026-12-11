/**
 * Admin Routes
 *
 * Handles:
 * - GET /api/admin/payer-integrations - List payer integrations
 * - POST /api/admin/payer-credentials - Save payer credentials
 * - POST /api/admin/payer-integrations/:name/health-check - Payer health check
 * - POST /api/admin/hard-delete-expired - Hard delete expired patients
 * - POST /api/admin/cache/clear - Clear application cache
 * - GET /api/admin/cache/stats - Cache statistics
 *
 * Mounted at /api so all paths include their full prefix.
 */

import { Router, type Response, type NextFunction } from 'express';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { getAuthorizedPracticeId } from '../utils/practiceScope';
import { StediAdapter } from '../payer-integrations/adapters/payers/StediAdapter';
import { triggerHardDeletionNow } from '../scheduler';
import { cache } from '../services/cacheService';
import { isDemoEnvironment } from '../services/demoEnvironment';
import logger from '../services/logger';
import { callerPracticeOrRefuse } from '../utils/practiceScope';

const router = Router();

// Middleware to check if user has admin or billing role
const isAdminOrBilling = async (req: any, res: Response, next: NextFunction) => {
  try {
    if (!req.user?.claims?.sub) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const user = await storage.getUser(req.user.claims.sub);
    if (!user || (user.role !== 'admin' && user.role !== 'billing')) {
      return res.status(403).json({ message: "Access denied. Admin or billing role required." });
    }

    next();
  } catch (error) {
    logger.error("Error checking user role", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to verify permissions" });
  }
};

// Middleware to check if user has admin role
const isAdmin = async (req: any, res: Response, next: NextFunction) => {
  try {
    if (!req.user?.claims?.sub) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const user = await storage.getUser(req.user.claims.sub);
    if (!user || user.role !== 'admin') {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    next();
  } catch (error) {
    logger.error("Error checking user role", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to verify permissions" });
  }
};

// Operations that act on the whole platform rather than on one practice.
const isPlatformAdmin = (req: any, res: Response, next: NextFunction) => {
  if (!req.isPlatformAdmin) {
    return res.status(403).json({ message: 'Platform administrator access required.' });
  }
  next();
};

// Get payer integrations list (the caller's own practice; stored secrets are never returned)
router.get('/admin/payer-integrations', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const creds = await storage.getAllPayerCredentialsList(practiceId);
    res.json(
      creds.map(({ encryptedCredentials, credentialsIv, credentialsTag, ...metadata }: any) => metadata),
    );
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch payer integrations' });
  }
});

// Save payer credentials
router.post('/admin/payer-credentials', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const { payerName, apiKey } = req.body;
    await storage.upsertPayerCredentials(practiceId, { payerName, apiKey });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: 'Failed to save credentials' });
  }
});

// Payer health check
router.post('/admin/payer-integrations/:name/health-check', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const { name } = req.params;
    if (name === 'stedi') {
      const practiceId = callerPracticeOrRefuse(req, res);
      if (practiceId === null) return;
      const creds = await storage.getPayerCredentials(practiceId, 'stedi');
      if (!creds) return res.status(404).json({ message: 'No Stedi credentials found' });
      const adapter = new StediAdapter((creds.credentials as any).apiKey);
      const result = await adapter.healthCheck();
      await storage.updatePayerHealthStatus(creds.id, result.healthy ? 'healthy' : 'down');
      res.json(result);
    } else {
      res.status(404).json({ message: 'Unknown payer' });
    }
  } catch (error) {
    res.status(500).json({ message: 'Health check failed' });
  }
});

// Hard delete expired patients (runs across every practice: platform admin only)
router.post('/admin/hard-delete-expired', isAuthenticated, isAdmin, isPlatformAdmin, async (req: any, res) => {
  try {
    logger.info('Manual hard deletion triggered', { userId: req.user?.claims?.sub });
    const result = await triggerHardDeletionNow();

    await storage.createAuditLog({
      userId: req.user?.claims?.sub || 'unknown',
      eventType: 'delete',
      eventCategory: 'data_retention',
      resourceType: 'system',
      resourceId: 'hard-deletion',
      details: { deletedCount: result.deletedCount, errors: result.errors },
      ipAddress: req.ip || '0.0.0.0',
    });

    res.json({
      message: `Hard deletion completed. ${result.deletedCount} patient(s) permanently removed.`,
      deletedCount: result.deletedCount,
      errors: result.errors,
    });
  } catch (error: any) {
    logger.error('Manual hard deletion failed', { error: error.message });
    res.status(500).json({ message: 'Hard deletion failed' });
  }
});

// ==================== CACHE MANAGEMENT ====================

// The cache is shared by every practice: platform admin only.
router.post('/admin/cache/clear', isAuthenticated, isAdmin, isPlatformAdmin, async (req: any, res) => {
  try {
    await cache.clear();
    const stats = cache.getStats();
    logger.info('Cache cleared by admin', { userId: req.user?.claims?.sub });
    res.json({ message: 'Cache cleared successfully', stats });
  } catch (error) {
    logger.error('Error clearing cache', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to clear cache' });
  }
});

router.get('/admin/cache/stats', isAuthenticated, isAdmin, isPlatformAdmin, async (_req, res) => {
  try {
    const stats = cache.getStats();
    res.json(stats);
  } catch (error) {
    logger.error('Error fetching cache stats', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch cache stats' });
  }
});

// POST /api/admin/reset-demo-data - Wipe the demo practice's data and re-seed it
// Demo practice only: the caller's own practice must be the demo practice.
// Protected by admin role + confirmation parameter to prevent accidental use
router.post('/admin/reset-demo-data', isAuthenticated, isAdminOrBilling, async (req: any, res: Response) => {
  try {
    // The practice is the caller's own, never one named in the request, and
    // it must be a demo practice. Checked before anything else so that no
    // other practice's data can be reset through this route.
    const practiceId: number | null = req.userPracticeId ?? null;
    const practice = practiceId ? await storage.getPractice(practiceId) : undefined;
    if (!practiceId || !practice || (practice as any).isDemo !== true) {
      logger.warn('Demo data reset refused: the caller is not in a demo practice', {
        practiceId,
        userId: req.user?.claims?.sub,
      });
      return res.status(403).json({ message: 'This action is only available in the demo practice.' });
    }

    const { confirm } = req.body ?? {};
    if (confirm !== 'RESET_ALL_DATA') {
      return res.status(400).json({
        message: 'Safety check failed. Send { "confirm": "RESET_ALL_DATA" } to proceed.',
      });
    }

    logger.warn('Admin: resetting all demo data', {
      practiceId,
      userId: req.user?.claims?.sub,
    });

    // The ordered deletes and the re-seed live in the shared reset service.
    const { resetDemoPracticeData, runGatedDemoPracticeReset } = await import('../services/demoReset');
    let outcome: Awaited<ReturnType<typeof resetDemoPracticeData>>;
    if (!isDemoEnvironment()) {
      outcome = await resetDemoPracticeData(practiceId);
    } else {
      // Demo environment: never at the same time as the nightly reset or a
      // demo sign-in, and every removal is tied to the gate (it runs on the
      // gate's connection, in one transaction).
      const gated = await runGatedDemoPracticeReset(practiceId);
      if (gated.kind === 'busy' || (gated.kind === 'stopped' && gated.undone)) {
        // Nothing was removed and nothing is still running.
        res.set('Retry-After', '10');
        return res.status(503).json({ message: 'The demo is being reset. Try again in a moment.' });
      }
      if (gated.kind === 'replaced') {
        return res.status(409).json({ message: 'The demo was reset while this request was waiting. Sign in again.' });
      }
      if (gated.kind === 'stopped') {
        logger.error('Admin: demo data reset was interrupted and its state could not be confirmed', { practiceId });
        return res.status(500).json({ message: 'The reset was interrupted and its state could not be confirmed.' });
      }
      if (gated.kind === 'incomplete') {
        logger.error('Admin: demo data was removed but seeding again did not finish', { practiceId });
        return res.status(500).json({ message: 'Sample data was removed but not all of it was put back. Run the reset again.' });
      }
      outcome = gated.outcome;
    }
    const { deletedRows: deleted, failedSteps } = outcome;
    if (failedSteps.length > 0) {
      logger.warn('Admin: demo data reset had steps that failed', { practiceId, tables: failedSteps.map((step) => step.table) });
    }

    await storage.createAuditLog({
      userId: req.user?.claims?.sub || 'unknown',
      eventType: 'delete',
      eventCategory: 'admin',
      resourceType: 'practice',
      resourceId: String(practiceId),
      practiceId,
      details: { action: 'reset_demo_data', deletedRows: deleted },
      ipAddress: req.ip || '0.0.0.0',
    });

    logger.warn('Admin: demo data reset complete', { practiceId, deletedRows: deleted });

    res.json({
      success: true,
      message: `Deleted ${deleted} rows and re-seeded demo data.`,
      deletedRows: deleted,
    });
  } catch (error) {
    logger.error('Failed to reset demo data', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to reset demo data' });
  }
});

// ==================== ELIGIBILITY SWEEP ====================

// POST /api/admin/eligibility-sweep/run
// Manually trigger the daily eligibility sweep for the calling practice.
// Useful for admins who don't want to wait for the 5am cron after they
// add new appointments or update insurance records.
router.post(
  '/admin/eligibility-sweep/run',
  isAuthenticated,
  isAdminOrBilling,
  async (req: any, res: Response) => {
    try {
      const practiceId = getAuthorizedPracticeId(req);
      const daysAheadRaw = req.body?.daysAhead;
      const daysAhead =
        typeof daysAheadRaw === 'number' && daysAheadRaw > 0 && daysAheadRaw <= 30
          ? daysAheadRaw
          : 7;

      logger.info('Manual eligibility sweep triggered', {
        practiceId,
        userId: req.user?.claims?.sub,
        daysAhead,
      });

      const { runDailyEligibilitySweep } = await import(
        '../services/dailyEligibilitySweepService'
      );
      const summary = await runDailyEligibilitySweep({ practiceId, daysAhead });
      res.json(summary);
    } catch (error: any) {
      logger.error('Manual eligibility sweep failed', {
        error: error?.message || String(error),
      });
      res.status(500).json({ message: 'Eligibility sweep failed' });
    }
  },
);

// ==================== STEDI ENROLLMENT SYNC ====================

// POST /api/admin/stedi-enrollment-sync/run
// Manually pull Stedi's enrollment list and reconcile into our local
// payer_enrollments table. Useful when an operator enrolled on Stedi's
// UI and wants /stedi-readiness updated without waiting for the 4am cron.
router.post(
  '/admin/stedi-enrollment-sync/run',
  isAuthenticated,
  isAdminOrBilling,
  async (req: any, res: Response) => {
    try {
      const practiceId = getAuthorizedPracticeId(req);
      logger.info('Manual Stedi enrollment sync triggered', {
        practiceId,
        userId: req.user?.claims?.sub,
      });
      const { syncStediEnrollments } = await import('../services/stediEnrollmentSyncService');
      const result = await syncStediEnrollments({ practiceId });
      res.json(result);
    } catch (error) {
      logger.error('Manual Stedi enrollment sync failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ message: 'Failed to run Stedi enrollment sync' });
    }
  },
);

export default router;
