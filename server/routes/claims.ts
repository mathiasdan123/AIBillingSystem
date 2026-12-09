/**
 * Claims Routes
 *
 * Handles:
 * - /api/claims - Claims CRUD operations
 * - /api/claims/:id/line-items - Claim line items management
 * - /api/claims/batch-submit - Batch claim submission
 * - /api/claims/:id/submit - Claim submission (with pre-submission scrubbing)
 * - /api/claims/:id/scrub - Dry-run claim scrub (no submission)
 * - /api/claims/:id/authorization - Enter authorization number / release hold
 * - /api/claims/:id/check-status - Status verification
 * - /api/claims/:id/paid - Mark claim as paid
 * - /api/claims/:id/deny - Deny claim (with AI appeal generation)
 * - /api/claims/:id/appeals - Appeal management
 * - /api/claims/:id/regenerate-appeal - Regenerate AI appeal
 * - /api/claims/:id/submit-secondary - Submit claim to secondary insurance
 * - /api/claims/analytics/* - Claims analytics
 */

import { Router, type Response, type NextFunction } from 'express';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { validate } from '../middleware/validate';
import { createClaimSchema } from '../validation/schemas';
import { AiClaimOptimizer } from '../aiClaimOptimizer';
import { appealGenerator } from '../aiAppealGenerator';
import { parsePagination, paginatedResponse } from '../utils/pagination';
import { listLifecycleClaims, type LifecycleStatus } from '../services/claimLifecycleService';
import { getStediApiKeyForPractice } from '../services/stediService';
import { classifyIdSegment } from '../utils/routeIdSegment';
import logger from '../services/logger';
import type { ClaimSubmission } from '../services/stediService';
import { checkClaimUnderpayment } from './payerContracts';
import { recordClaimEvent, clip } from '../services/claimEventService';
import { reclassifyDenialAppealFollowUps } from '../services/claimFollowUpService';
import { voidClaim, voidRefusalFor } from '../services/claimVoidService';
import { callerPracticeOrRefuse } from '../utils/practiceScope';

/**
 * Phase 6 Slice 2 — resolve the rendering therapist's taxonomy for a claim.
 * Looks up the treatment session tied to the claim (if any), then the
 * therapist user on that session, then returns their `taxonomyCode` or
 * null. The null case lets the downstream resolver fall through to the
 * practice-level default.
 *
 * Swallows errors so a missing session/therapist never blocks claim
 * submission — we just default to practice-level taxonomy.
 */
async function resolveRenderingTherapistTaxonomy(
  claim: { sessionId?: number | null }
): Promise<string | null> {
  try {
    if (!claim.sessionId) return null;
    const session: any = await storage.getTreatmentSession?.(claim.sessionId);
    if (!session?.therapistId) return null;
    const therapist: any = await storage.getUser?.(session.therapistId);
    return therapist?.taxonomyCode ?? null;
  } catch {
    return null;
  }
}
import { predictDenial } from '../services/aiDenialPredictor';
import { buildPredictDenialClaimInput } from '../services/claimDenialInputs';
import { recordClaimOutcome } from '../services/aiLearningService';
import { sendEmail } from '../services/emailService';
import { claimStatusUpdate } from '../services/emailTemplates';
import {
  bulkSubmitClaims,
  bulkUpdateClaimStatus,
  bulkExportClaims,
} from '../services/bulkOperationsService';
import { scrubClaim } from '../services/claimScrubber';
import { assessComplianceRisk } from '../services/complianceRiskService';

const router = Router();
const claimOptimizer = new AiClaimOptimizer();

// Helper to validate positive integers
const validatePositiveInt = (value: string | undefined, defaultValue: number = 0): number | null => {
  if (!value) return defaultValue;
  const parsed = parseInt(value, 10);
  if (isNaN(parsed) || parsed < 0) return null;
  return parsed;
};

// Security: Safe error response helper
const safeErrorResponse = (res: Response, statusCode: number, publicMessage: string, error?: any) => {
  if (error) {
    logger.error(publicMessage, {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
  }
  return res.status(statusCode).json({ message: publicMessage });
};

// Helper to get authorized practiceId from request
const getAuthorizedPracticeId = (req: any): number => {
  if (req.authorizedPracticeId) {
    return req.authorizedPracticeId;
  }

  const userPracticeId = req.userPracticeId;
  const userRole = req.userRole;
  const requestedPracticeId = req.query.practiceId
    ? parseInt(req.query.practiceId as string)
    : undefined;

  if (userRole === 'admin' && req.isPlatformAdmin) {
    return requestedPracticeId || userPracticeId || 1;
  }

  if (!userPracticeId) {
    throw new Error('User not assigned to a practice. Contact administrator.');
  }

  if (requestedPracticeId && requestedPracticeId !== userPracticeId) {
    logger.warn(`Practice access restricted: User requested practice ${requestedPracticeId} but assigned to ${userPracticeId}`);
    return userPracticeId;
  }

  return requestedPracticeId || userPracticeId;
};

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

// Generate secure claim number
const generateSecureClaimNumber = (prefix: string): string => {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 8);
  return `${prefix}-${timestamp}-${random}`.toUpperCase();
};

// ==================== CLAIMS CRUD ====================

/**
 * @openapi
 * /api/claims:
 *   get:
 *     tags: [Claims]
 *     summary: List all claims
 *     description: Returns a paginated list of claims for the authenticated user's practice.
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *       - in: query
 *         name: practiceId
 *         schema:
 *           type: integer
 *         description: Practice ID (admin only)
 *     responses:
 *       200:
 *         description: Paginated claims list
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/PaginatedResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Claim'
 *       401:
 *         description: Not authenticated
 *       500:
 *         description: Server error
 */
/**
 * GET /api/claims/lifecycle — clearinghouse-side view of submitted claims
 * from Stedi's Claim Lifecycle API: acknowledgment/adjudication status and
 * paid amounts, keyed by patientControlNumber (= platform claim id).
 * Read-only; does not modify platform claim records. Mounted before /:id.
 */
router.get('/lifecycle', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const { apiKey, isSandbox } = await getStediApiKeyForPractice(practiceId);
    if (isSandbox) {
      return res.json({ claims: [], sandbox: true });
    }
    const submittedAfter =
      typeof req.query.submittedAfter === 'string' && req.query.submittedAfter
        ? req.query.submittedAfter
        : new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const statuses =
      typeof req.query.status === 'string' && req.query.status
        ? (req.query.status.split(',') as LifecycleStatus[])
        : undefined;

    const claims = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const page = await listLifecycleClaims({ apiKey, submittedAfter, statuses, pageToken });
      claims.push(...page.claims);
      pageToken = page.nextPageToken ?? undefined;
      pages++;
    } while (pageToken && pages < 10);

    res.json({ claims, truncated: Boolean(pageToken) });
  } catch (error) {
    logger.error('Claim lifecycle fetch failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(502).json({ message: 'Could not fetch claim lifecycle data from the clearinghouse' });
  }
});

router.get('/', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const { page, limit, offset } = parsePagination(req.query);
    const usePagination = !!(req.query.page || req.query.limit);
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    // Patient-name searches are resolved to ids on the client (names are
    // PHI-encrypted and unsearchable in SQL); accept a comma-separated list.
    const patientIds = typeof req.query.patientIds === 'string'
      ? req.query.patientIds.split(',').map((s: string) => parseInt(s, 10)).filter((n: number) => Number.isFinite(n))
      : undefined;
    const hasFilters = (!!status && status !== 'all') || !!(search && search.trim()) || !!(patientIds && patientIds.length > 0);
    // Export/select-all path: return every matching row (bounded high) for CSV
    // export and cross-page "select all drafts".
    const isExport = req.query.all === '1' || req.query.export === '1';
    // Default (no pagination, no filters, no export) is bounded so we never scan
    // or ship the whole table — dashboard and analytics no longer hit this path.
    const DEFAULT_CAP = 100;

    let claims: any[];
    let total: number;
    if (isExport) {
      claims = await storage.getClaimsFiltered(practiceId, { status, search, patientIds, limit: 10000 });
      total = claims.length;
    } else if (usePagination || hasFilters) {
      [claims, total] = await Promise.all([
        storage.getClaimsFiltered(practiceId, { status, search, patientIds, limit, offset }),
        storage.countClaimsFiltered(practiceId, { status, search, patientIds }),
      ]);
    } else {
      claims = await storage.getClaimsFiltered(practiceId, { limit: DEFAULT_CAP });
      total = claims.length;
    }

    // Phase 5 — attach STC-aware rejection hints to every rejected/denied
    // claim so billers see the actionable context inline in the list view,
    // not just when they open the detail. Skip the work entirely for healthy
    // claims to keep the list endpoint cheap.
    let enrichedClaims: any[] = claims as any[];
    try {
      const { buildRejectionHints, isClaimInRejectionState } = await import(
        '../services/rejectionHints'
      );
      const rejectedClaims = (claims as any[]).filter((c) => isClaimInRejectionState(c));
      if (rejectedClaims.length > 0) {
        // Batch every lookup up front (3 queries total) instead of 2 per claim
        // — the old per-claim loop was an N+1 that got slow for practices with
        // many denials.
        const claimIds = rejectedClaims.map((c) => c.id);
        const patientIds = Array.from(new Set(rejectedClaims.map((c) => c.patientId)));
        const [cptCodes, lineItemsByClaim, eligibilityByPatient] = await Promise.all([
          storage.getCptCodes(),
          storage.getClaimLineItemsForClaims(claimIds),
          storage.getPatientEligibilityForPatients(patientIds),
        ]);
        const hintsByClaimId = new Map<number, string[]>();
        for (const c of rejectedClaims) {
          try {
            const lineItems = lineItemsByClaim.get(c.id) ?? [];
            const eligibility = eligibilityByPatient.get(c.patientId);
            const enrichedItems = (lineItems || []).map((li: any) => {
              const cpt = cptCodes.find((x: any) => x.id === li.cptCodeId);
              return {
                ...li,
                cptCode: cpt
                  ? {
                      code: cpt.code,
                      description: cpt.description,
                      therapyCategory: (cpt as any).therapyCategory ?? null,
                    }
                  : null,
              };
            });
            const hints = buildRejectionHints({
              claim: c,
              lineItems: enrichedItems as any,
              eligibility: eligibility ?? null,
            });
            if (hints.length > 0) hintsByClaimId.set(c.id, hints);
          } catch (innerErr) {
            logger.warn('Per-claim hint build failed (list)', {
              claimId: c.id,
              error: innerErr instanceof Error ? innerErr.message : String(innerErr),
            });
          }
        }
        if (hintsByClaimId.size > 0) {
          enrichedClaims = (claims as any[]).map((c) =>
            hintsByClaimId.has(c.id) ? { ...c, rejectionHints: hintsByClaimId.get(c.id) } : c
          );
        }
      }
    } catch (err) {
      // Hint enrichment is strictly additive — any failure falls back to
      // returning the claims list as-is.
      logger.warn('Rejection hint enrichment failed for list', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (isExport) {
      res.json(enrichedClaims); // bare array of all matching rows
    } else if (usePagination || hasFilters) {
      res.json(paginatedResponse(enrichedClaims, total, page, limit));
    } else {
      res.json(enrichedClaims); // bounded bare array (default)
    }
  } catch (error) {
    logger.error('Error fetching claims', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch claims' });
  }
});

// Status counts + dollar sums across ALL of the practice's claims — powers the
// claims page stat tiles without shipping the whole list to the client.
router.get('/summary', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const summary = await storage.getClaimsStatusSummary(practiceId);
    res.json(summary);
  } catch (error) {
    logger.error('Error fetching claims summary', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch claims summary' });
  }
});

/**
 * @openapi
 * /api/claims/{id}:
 *   get:
 *     tags: [Claims]
 *     summary: Get a claim by ID
 *     description: Returns a single claim with its line items enriched with CPT and ICD-10 details.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Claim with line items
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Claim'
 *       400:
 *         description: Invalid claim ID
 *       403:
 *         description: Access denied
 *       404:
 *         description: Claim not found
 *       500:
 *         description: Server error
 */

/**
 * Tenant-isolation guard for EVERY `/:id/*` claim route below.
 *
 * Runs after GET / and before each /:id sub-route. Closes the IDOR on
 * PATCH /:id, /:id/submit, and /:id/preview-payload (which had no practice
 * check — letting one practice edit or submit another's claim under the wrong
 * NPI, and leak full patient PHI via preview). Non-numeric first segments
 * (/batch-submit, /bulk-*, /analytics/*) fall through to their own routes.
 * 404 for not-found and cross-tenant alike. Loaded claim cached on req.claim.
 */
router.use('/:id', isAuthenticated, async (req: any, res: Response, next: NextFunction) => {
  const segment = classifyIdSegment(req.params.id);
  if (segment.kind === 'name') {
    return next(); // not a claim id — let sibling routes handle it
  }
  if (segment.kind === 'malformed') {
    // Not the plain spelling of an id. Refused here, because a handler
    // below may read it as a different number than this guard would.
    return res.status(404).json({ message: 'Claim not found' });
  }
  const claimId = segment.id;
  try {
    const claim = await storage.getClaim(claimId);
    if (!claim) return res.status(404).json({ message: 'Claim not found' });
    if (!req.isPlatformAdmin && claim.practiceId !== req.userPracticeId) {
      logger.warn('Unauthorized claim access attempt', {
        userId: req.user?.claims?.sub, userPracticeId: req.userPracticeId, claimPracticeId: claim.practiceId, claimId,
      });
      return res.status(404).json({ message: 'Claim not found' });
    }
    req.claim = claim;
    next();
  } catch (error) {
    logger.error('Claim access guard failed', { claimId, error: error instanceof Error ? error.message : String(error) });
    return res.status(500).json({ message: 'Failed to verify claim access' });
  }
});

router.get('/:id', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = validatePositiveInt(req.params.id);
    if (claimId === null) {
      return res.status(400).json({ message: 'Invalid claim ID' });
    }

    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    // Security: Verify user has access to this claim's practice
    const userPracticeId = req.userPracticeId;
    if (!req.isPlatformAdmin && claim.practiceId !== userPracticeId) {
      logger.warn('Unauthorized claim access attempt', {
        userId: req.user?.claims?.sub,
        userPracticeId,
        claimPracticeId: claim.practiceId,
        claimId,
      });
      return res.status(403).json({ message: 'Access denied' });
    }

    // Get line items for this claim
    const lineItems = await storage.getClaimLineItems(claim.id);

    // Enrich line items with CPT and ICD-10 details
    const cptCodes = await storage.getCptCodes();
    const icd10Codes = await storage.getIcd10Codes();

    const enrichedLineItems = lineItems.map((item: any) => {
      const cptCode = cptCodes.find((c: any) => c.id === item.cptCodeId);
      const icd10Code = icd10Codes.find((i: any) => i.id === item.icd10CodeId);
      return {
        ...item,
        cptCode: cptCode
          ? {
              code: cptCode.code,
              description: cptCode.description,
              therapyCategory: (cptCode as any).therapyCategory ?? null,
            }
          : null,
        icd10Code: icd10Code ? { code: icd10Code.code, description: icd10Code.description } : null,
      };
    });

    // Phase 5 — STC-aware rejection hints. Builds actionable guidance for
    // the biller when a claim is denied/rejected and we have enough context
    // (eligibility + cpt.therapyCategory) to explain the likely root cause.
    let rejectionHints: string[] = [];
    try {
      const { buildRejectionHints, isClaimInRejectionState } = await import(
        '../services/rejectionHints'
      );
      if (isClaimInRejectionState(claim as any)) {
        const eligibility = await storage.getPatientEligibility(claim.patientId);
        rejectionHints = buildRejectionHints({
          claim: claim as any,
          lineItems: enrichedLineItems as any,
          eligibility: eligibility ?? null,
        });
      }
    } catch (err) {
      // Non-fatal — if the hint builder throws, we just return the claim
      // without hints. The denial banner still shows the raw reason.
      logger.warn('Rejection hint build failed', {
        claimId: claim.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // If this is a secondary claim, include primary claim info
    let primaryClaimInfo = null;
    if (claim.billingOrder === 'secondary' && claim.primaryClaimId) {
      const primaryClaim = await storage.getClaim(claim.primaryClaimId);
      if (primaryClaim) {
        primaryClaimInfo = {
          id: primaryClaim.id,
          claimNumber: primaryClaim.claimNumber,
          paidAmount: primaryClaim.paidAmount,
          status: primaryClaim.status,
        };
      }
    }

    // Check if this primary claim has secondary claims
    let secondaryClaimInfo = null;
    if (claim.billingOrder === 'primary' || !claim.billingOrder) {
      const allClaims = await storage.getClaims(claim.practiceId);
      const secondaryClaims = allClaims.filter(
        (c: any) => c.primaryClaimId === claim.id && c.billingOrder === 'secondary'
      );
      if (secondaryClaims.length > 0) {
        secondaryClaimInfo = secondaryClaims.map((sc: any) => ({
          id: sc.id,
          claimNumber: sc.claimNumber,
          status: sc.status,
          totalAmount: sc.totalAmount,
          paidAmount: sc.paidAmount,
        }));
      }
    }

    res.json({
      ...claim,
      lineItems: enrichedLineItems,
      primaryClaimInfo,
      secondaryClaimInfo,
      rejectionHints,
    });
  } catch (error) {
    logger.error('Error fetching claim', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch claim' });
  }
});

/**
 * @openapi
 * /api/claims:
 *   post:
 *     tags: [Claims]
 *     summary: Create a new claim
 *     description: Creates a claim with optional AI optimization of billing codes. If a sessionId is provided, the system runs AI review on the associated SOAP note.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/InsertClaim'
 *     responses:
 *       200:
 *         description: Created claim
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Claim'
 *       401:
 *         description: Not authenticated
 *       422:
 *         description: Validation error
 *       500:
 *         description: Server error
 */
router.post('/', isAuthenticated, validate(createClaimSchema), async (req: any, res) => {
  try {
    const { patientId, insuranceId, totalAmount, submittedAmount, sessionId, billingOrder, primaryClaimId } = req.body;
    const practiceId = getAuthorizedPracticeId(req);

    // Tenant guard (2026-11-18): the patient must exist in the caller's
    // practice. storage.createClaim is a plain insert and the schema only
    // checks patientId is a positive integer, so until this check a claim
    // could be filed under one practice for another practice's patient,
    // and every later route that loads the claim's patient (submit,
    // superbill, statements) would then read that patient's record. 404,
    // not 403, so cross-practice ids are not confirmed. A lookup FAILURE
    // is also a 404 here: creating a claim against a patient we could not
    // verify is the wrong default. (insuranceId is not checked: insurances
    // is a global payer catalog with no practice column.)
    const patient: any = Number.isInteger(Number(patientId)) ? await storage.getPatient(Number(patientId)) : null;
    if (!patient || patient.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    // An archived patient takes no new claims (QA 2026-11-18).
    if (patient.archivedAt) {
      return res.status(400).json({ message: 'This patient is archived. Unarchive the patient before creating a claim.' });
    }

    const prefix = billingOrder === 'secondary' ? 'SEC' : 'CLM';
    const claimNumber = generateSecureClaimNumber(prefix);

    let aiReviewScore = null;
    let aiReviewNotes = null;

    // If there's a session, try to run AI optimization on the SOAP note
    if (sessionId) {
      try {
        const soapNotes = await storage.getSoapNotes(practiceId);
        const sessionSoapNote = soapNotes.find((note: any) => note.sessionId === sessionId);
        // By id, not via the practice list: the list excludes archived
        // patients by default, and a by-id lookup is what every other claim
        // route uses (QA 2026-11-18). Creation for an archived patient was
        // already refused above, so this only removes the list round-trip.
        const patient = await storage.getPatient(patientId);

        // Tenant guard: a patient id from another practice must never reach
        // the AI review (it would read that patient's record). Skip the
        // review entirely unless the patient belongs to the caller's practice.
        if (sessionSoapNote && patient && patient.practiceId === practiceId) {
          const optimization = await claimOptimizer.optimizeClaim(
            sessionSoapNote,
            patient,
            undefined
          );
          aiReviewScore = optimization.aiReviewScore.toString();
          aiReviewNotes = optimization.aiReviewNotes;
        }
      } catch (aiError) {
        logger.error('AI optimization failed, continuing without', { error: aiError instanceof Error ? aiError.message : String(aiError) });
      }
    }

    const claim = await storage.createClaim({
      practiceId,
      patientId,
      insuranceId: insuranceId || null,
      sessionId: sessionId || null,
      claimNumber,
      totalAmount: totalAmount.toString(),
      submittedAmount: submittedAmount?.toString() || null,
      status: 'draft',
      aiReviewScore,
      aiReviewNotes,
      billingOrder: billingOrder || 'primary',
      primaryClaimId: primaryClaimId || null,
    });

    res.json({
      message: 'Claim created successfully',
      claim
    });
  } catch (error: any) {
    logger.error('Error creating claim', { error: error instanceof Error ? error.message : String(error) });
    safeErrorResponse(res, 500, 'Failed to create claim', error);
  }
});

// Update claim
/**
 * Fields this generic endpoint may change.
 *
 * Everything omitted is either tenancy (practiceId, patientId), an identity
 * (claimNumber), or DERIVED from something that already has its own audited
 * route: paidAmount and status come from payment postings and the dedicated
 * /paid, /deny and /reopen endpoints; submittedAt and the clearinghouse_*
 * columns come from submission. Letting those through here meant a claim's
 * money and lifecycle could be rewritten with no record of who did it or
 * why — and, before the ownership check below, on another practice's claim.
 */
const CLAIM_PATCHABLE_FIELDS = new Set([
  'insuranceId',
  'sessionId',
  'totalAmount',
  'expectedAmount',
  'denialReason',
  'authorizationNumber',
  'holdReason',
  'billingOrder',
]);

router.patch('/:id', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const existingClaim = await storage.getClaim(claimId);

    if (!existingClaim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    // Tenant isolation: a claim id from another practice is not found, not
    // forbidden — a distinguishable 403 would confirm the claim exists.
    const practiceId = getAuthorizedPracticeId(req);
    if (existingClaim.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    // Only allow updates to draft claims (or admin override)
    if (existingClaim.status !== 'draft') {
      const user = await storage.getUser(req.user?.claims?.sub);
      if (user?.role !== 'admin') {
        return res.status(400).json({ message: 'Can only edit draft claims' });
      }
    }

    const updates: Record<string, any> = {};
    for (const [key, value] of Object.entries(req.body ?? {})) {
      if (CLAIM_PATCHABLE_FIELDS.has(key)) updates[key] = value;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        message: 'No editable fields supplied. Payment and status changes use their own endpoints.',
      });
    }

    const updatedClaim = await storage.updateClaim(claimId, updates);
    logger.info('Claim updated', {
      claimId,
      practiceId,
      fields: Object.keys(updates),
      by: req.user?.claims?.sub,
    });
    res.json(updatedClaim);
  } catch (error) {
    logger.error('Error updating claim', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update claim' });
  }
});

// ==================== LINE ITEMS ====================

// Get line items for a claim
router.get('/:id/line-items', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = validatePositiveInt(req.params.id);
    if (claimId === null) {
      return res.status(400).json({ message: 'Invalid claim ID' });
    }

    // Security: Verify user has access to this claim
    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }
    const userPracticeId = req.userPracticeId;
    if (!req.isPlatformAdmin && claim.practiceId !== userPracticeId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const lineItems = await storage.getClaimLineItems(claimId);

    // Enrich with CPT and ICD-10 details
    const cptCodes = await storage.getCptCodes();
    const icd10Codes = await storage.getIcd10Codes();

    const enrichedLineItems = lineItems.map((item: any) => {
      const cptCode = cptCodes.find((c: any) => c.id === item.cptCodeId);
      const icd10Code = icd10Codes.find((i: any) => i.id === item.icd10CodeId);
      return {
        ...item,
        cptCode: cptCode ? { code: cptCode.code, description: cptCode.description } : null,
        icd10Code: icd10Code ? { code: icd10Code.code, description: icd10Code.description } : null,
      };
    });

    res.json(enrichedLineItems);
  } catch (error) {
    logger.error('Error fetching claim line items', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch line items' });
  }
});

/**
 * Parse a per-line rate override into a fixed-2 string, or null if it isn't
 * a sane charge. Same bounds as the fee-schedule editor — this value goes on
 * an 837P, so a typo must not sail through.
 */
function parseLineRate(value: unknown): string | null {
  const num = typeof value === 'number' ? value : Number(String(value).replace(/[$,]/g, ''));
  if (!Number.isFinite(num) || num < 0 || num > 100000) return null;
  return num.toFixed(2);
}

/**
 * Load a line item and confirm the caller may write to it.
 *
 * Line items are only editable while the claim is a draft. Once a claim has
 * been submitted the payer has the version we sent; silently amending it
 * would leave our record disagreeing with theirs. A submitted claim that
 * needs changing gets a corrected claim instead.
 */
async function loadEditableLineItem(req: any, claimId: number, lineItemId: number) {
  const claim = await storage.getClaim(claimId);
  if (!claim) return { error: { status: 404, message: 'Claim not found' } };
  if (!req.isPlatformAdmin && claim.practiceId !== req.userPracticeId) {
    return { error: { status: 403, message: 'Access denied' } };
  }
  const status = (claim.status || '').toLowerCase();
  if (status && status !== 'draft') {
    return {
      error: {
        status: 400,
        message: `This claim is ${status}, so its line items can't be changed. Draft a corrected claim instead.`,
      },
    };
  }
  const lineItem = await storage.getClaimLineItem(lineItemId);
  if (!lineItem || lineItem.claimId !== claimId) {
    return { error: { status: 404, message: 'Line item not found on this claim' } };
  }
  return { claim, lineItem };
}

/**
 * PATCH /api/claims/:id/line-items/:lineItemId — correct a line item.
 *
 * Units, modifier, diagnosis, date and the charge itself. `amount` is always
 * recomputed from rate × units in the storage layer rather than accepted from
 * the caller, so the two can never disagree.
 */
router.patch('/:id/line-items/:lineItemId', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = validatePositiveInt(req.params.id);
    const lineItemId = validatePositiveInt(req.params.lineItemId);
    if (claimId === null || lineItemId === null) {
      return res.status(400).json({ message: 'Invalid claim or line item ID' });
    }

    const loaded = await loadEditableLineItem(req, claimId, lineItemId);
    if (loaded.error) return res.status(loaded.error.status).json({ message: loaded.error.message });
    const { lineItem } = loaded;

    const patch: Record<string, any> = {};

    if (req.body.units !== undefined) {
      // Deliberately not parseInt: parseInt('1.5') is 1, so a biller typing
      // 1.5 units would silently bill 1. Reject rather than truncate.
      const raw = req.body.units;
      const units = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isInteger(units) || units < 1 || units > 999) {
        return res.status(400).json({ message: 'Units must be a whole number between 1 and 999.' });
      }
      patch.units = units;
    }

    if (req.body.rate !== undefined) {
      if (req.body.rate === null || req.body.rate === '') {
        // Clearing the override returns this line to the fee schedule.
        const standard = lineItem!.standardRate
          ?? (await storage.resolvePracticeCptRate(loaded.claim!.practiceId, lineItem!.cptCodeId));
        if (standard === null) {
          return res.status(400).json({
            message: 'No charge is set for this code, so there is no standard rate to revert to.',
            code: 'RATE_NOT_SET',
          });
        }
        patch.rate = standard;
        patch.rateOverrideReason = null;
      } else {
        const parsed = parseLineRate(req.body.rate);
        if (parsed === null) {
          return res.status(400).json({ message: 'Rate must be a number between 0 and 100000.' });
        }
        patch.rate = parsed;
        if (req.body.rateOverrideReason !== undefined) {
          patch.rateOverrideReason = req.body.rateOverrideReason || null;
        }
      }
    } else if (req.body.rateOverrideReason !== undefined) {
      patch.rateOverrideReason = req.body.rateOverrideReason || null;
    }

    if (req.body.modifier !== undefined) patch.modifier = req.body.modifier || null;
    if (req.body.icd10CodeId !== undefined) {
      patch.icd10CodeId = req.body.icd10CodeId ? parseInt(req.body.icd10CodeId, 10) : null;
    }
    if (req.body.dateOfService !== undefined) patch.dateOfService = req.body.dateOfService || null;
    if (req.body.notes !== undefined) patch.notes = req.body.notes || null;

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ message: 'Nothing to update' });
    }

    const updated = await storage.updateClaimLineItem(lineItemId, patch);
    const newTotal = await storage.recalculateClaimTotal(claimId);

    logger.info('Claim line item updated', {
      claimId, lineItemId, fields: Object.keys(patch),
      previousAmount: lineItem!.amount, newAmount: updated?.amount,
      userId: req.user?.claims?.sub,
    });

    res.json({ ...updated, claimTotal: newTotal });
  } catch (error) {
    logger.error('Error updating line item', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update line item' });
  }
});

/** DELETE /api/claims/:id/line-items/:lineItemId — remove a line item. */
// DELETE /:id — remove a DRAFT claim entirely.
//
// There was no way to remove a claim at all. A claim created in error — and
// this system created several, from a bug that made the New Claim dialog
// report failure while the claim was in fact saved — sat in the list forever
// with no codes and a $0 total, inflating "claims this month" and the
// unsubmitted-review count.
//
// Draft only, deliberately. A transmitted claim is a record of something we
// told a payer; deleting it would leave our history disagreeing with theirs.
// A draft has been sent nowhere.
router.delete('/:id', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id, 10);
    if (isNaN(claimId)) {
      return res.status(400).json({ message: 'Invalid claim ID' });
    }

    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }
    if (!req.isPlatformAdmin && claim.practiceId !== req.userPracticeId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const status = (claim.status || '').toLowerCase();
    if (status !== 'draft') {
      return res.status(400).json({
        message: `This claim is ${status}, so it can't be deleted. Only drafts — which have never been sent anywhere — can be removed.`,
        code: 'not_a_draft',
      });
    }
    // A draft that reached the clearinghouse is not really a draft. Refuse
    // rather than erase evidence of a transmission.
    if ((claim as any).clearinghouseClaimId) {
      return res.status(400).json({
        message: 'This claim has a clearinghouse reference, so it cannot be deleted.',
        code: 'transmitted',
      });
    }

    await storage.deleteDraftClaim(claimId);

    logger.info('Draft claim deleted', {
      claimId,
      claimNumber: claim.claimNumber,
      practiceId: claim.practiceId,
      userId: req.user?.claims?.sub,
    });

    res.json({ message: 'Draft claim deleted', claimId });
  } catch (error: any) {
    // Postgres foreign-key violation (23503): some other record still points
    // at this claim. storage.deleteDraftClaim clears what a draft can carry
    // (line items, follow-ups, risk-check evidence); anything left means this
    // is not just working data. Say which record blocks it instead of a bare
    // 500 (demo pass 2026-11-19).
    if (error?.code === '23503') {
      const linked = String(error?.table ?? '').replace(/_/g, ' ') || 'other records';
      logger.warn('Draft claim delete blocked by linked records', {
        claimId: req.params.id,
        table: error?.table,
        constraint: error?.constraint,
      });
      return res.status(409).json({
        message: `This claim still has linked ${linked}, so it can't be deleted.`,
        code: 'has_linked_records',
      });
    }
    return safeErrorResponse(res, 500, 'Failed to delete claim', error);
  }
});

router.delete('/:id/line-items/:lineItemId', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = validatePositiveInt(req.params.id);
    const lineItemId = validatePositiveInt(req.params.lineItemId);
    if (claimId === null || lineItemId === null) {
      return res.status(400).json({ message: 'Invalid claim or line item ID' });
    }

    const loaded = await loadEditableLineItem(req, claimId, lineItemId);
    if (loaded.error) return res.status(loaded.error.status).json({ message: loaded.error.message });

    await storage.deleteClaimLineItem(lineItemId);
    const newTotal = await storage.recalculateClaimTotal(claimId);

    logger.info('Claim line item deleted', {
      claimId, lineItemId,
      removedAmount: loaded.lineItem!.amount,
      userId: req.user?.claims?.sub,
    });

    res.json({ success: true, claimTotal: newTotal });
  } catch (error) {
    logger.error('Error deleting line item', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to delete line item' });
  }
});

// Add line item to claim
router.post('/:id/line-items', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = validatePositiveInt(req.params.id);
    if (claimId === null) {
      return res.status(400).json({ message: 'Invalid claim ID' });
    }
    const { cptCodeId, icd10CodeId, units, dateOfService, modifier, notes } = req.body;

    // Security: verify the caller may write to this claim. The GET on this
    // same path has always checked; this POST did not, so any authenticated
    // user could append a billable line to another practice's claim by id.
    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }
    if (!req.isPlatformAdmin && claim.practiceId !== req.userPracticeId) {
      return res.status(403).json({ message: 'Access denied' });
    }
    // Draft-only, matching the PATCH/DELETE above and Blanche's tool. Adding
    // a billable line to a claim the payer has already received would leave
    // our record disagreeing with theirs.
    const claimStatus = (claim.status || '').toLowerCase();
    if (claimStatus && claimStatus !== 'draft') {
      return res.status(400).json({
        message: `This claim is ${claimStatus}, so line items can't be added. Draft a corrected claim instead.`,
      });
    }

    // Get CPT code for rate
    const cptCodes = await storage.getCptCodes();
    const cptCode = cptCodes.find((c: any) => c.id === cptCodeId);
    if (!cptCode) {
      return res.status(400).json({ message: 'Invalid CPT code' });
    }

    // Price from THIS practice's fee schedule. No fallback to the catalog
    // figure — that column is a platform suggestion shared by every practice,
    // and billing it would put an amount nobody chose on a real claim.
    const practiceRate = await storage.resolvePracticeCptRate(claim.practiceId, cptCodeId);
    if (practiceRate === null) {
      return res.status(400).json({
        message: `No charge is set for CPT ${(cptCode as any).code}. Set your charge under Insurance Rates → Your Charges before billing this code.`,
        code: 'RATE_NOT_SET',
        cptCode: (cptCode as any).code,
      });
    }

    // A one-off charge for this line, deviating from the fee schedule. The
    // schedule rate is still recorded as standardRate so the deviation stays
    // visible after the schedule later changes.
    let overrideRate: string | null = null;
    if (req.body.rate !== undefined && req.body.rate !== null && req.body.rate !== '') {
      const parsed = parseLineRate(req.body.rate);
      if (parsed === null) {
        return res.status(400).json({ message: 'Rate must be a number between 0 and 100000.' });
      }
      overrideRate = parsed;
    }

    const rate = parseFloat(overrideRate ?? practiceRate);
    const lineUnits = units || 1;
    const amount = (rate * lineUnits).toFixed(2);

    const lineItem = await storage.createClaimLineItem({
      claimId,
      cptCodeId,
      icd10CodeId: icd10CodeId || null,
      units: lineUnits,
      rate: rate.toFixed(2),
      amount,
      standardRate: practiceRate,
      rateOverrideReason: overrideRate ? (req.body.rateOverrideReason || null) : null,
      dateOfService: dateOfService || new Date().toISOString().split('T')[0],
      modifier: modifier || null,
      notes: notes || null,
    });

    // Update claim total
    const existingLineItems = await storage.getClaimLineItems(claimId);
    const newTotal = existingLineItems.reduce((sum: number, item: any) =>
      sum + parseFloat(item.amount), 0);
    await storage.updateClaim(claimId, { totalAmount: newTotal.toFixed(2) });

    res.json({
      ...lineItem,
      cptCode: { code: cptCode.code, description: cptCode.description },
    });
  } catch (error) {
    logger.error('Error adding line item', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to add line item' });
  }
});

// ==================== CLAIM SUBMISSION ====================

// Batch submit claims
/**
 * @openapi
 * /api/claims/batch-submit:
 *   post:
 *     tags: [Claims]
 *     summary: Batch-submit claims
 *     description: Submits multiple claims at once. Maximum 50 claims per batch.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [claimIds]
 *             properties:
 *               claimIds:
 *                 type: array
 *                 items:
 *                   type: integer
 *                 minItems: 1
 *                 maxItems: 50
 *                 description: Array of claim IDs to submit
 *     responses:
 *       200:
 *         description: Batch submission results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 submitted:
 *                   type: integer
 *                   description: Number of successfully submitted claims
 *                 failed:
 *                   type: integer
 *                   description: Number of failed submissions
 *                 results:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       claimId:
 *                         type: integer
 *                       success:
 *                         type: boolean
 *                       error:
 *                         type: string
 *       400:
 *         description: Invalid request (empty array, too many claims)
 *       401:
 *         description: Not authenticated
 *       500:
 *         description: Server error
 */
router.post('/batch-submit', isAuthenticated, async (req: any, res) => {
  try {
    const { claimIds } = req.body;

    if (!Array.isArray(claimIds) || claimIds.length === 0) {
      return res.status(400).json({ message: 'claimIds must be a non-empty array' });
    }

    if (claimIds.length > 50) {
      return res.status(400).json({ message: 'Maximum 50 claims per batch submission' });
    }

    // Validate all IDs are positive integers
    const parsedIds: number[] = [];
    for (const id of claimIds) {
      const parsed = parseInt(id, 10);
      if (isNaN(parsed) || parsed <= 0) {
        return res.status(400).json({ message: `Invalid claim ID: ${id}` });
      }
      parsedIds.push(parsed);
    }

    // Deduplicate
    const uniqueIds = Array.from(new Set(parsedIds));

    const practiceId = getAuthorizedPracticeId(req);

    // Practice-level firewall (B7): refuse the whole batch for the demo
    // practice — its seeded claims are isDemo=false so the per-claim check
    // below misses them, and a demo-session admin must not transmit real
    // 837Ps. Mirrors the single-submit and MCP guards.
    const batchPractice = await storage.getPractice(practiceId);
    if ((batchPractice as any)?.isDemo) {
      return res.status(400).json({
        message: 'This is the demo practice — claims are not transmitted to a real payer.',
        code: 'demo_practice_refused',
      });
    }

    // Validate all claims exist and are submittable
    const validationErrors: Array<{ claimId: number; error: string }> = [];
    const validClaims: Array<{ claim: any; patient: any; practice: any; insurance: any; lineItems: any[] }> = [];

    for (const claimId of uniqueIds) {
      const claim = await storage.getClaim(claimId);
      if (!claim) {
        validationErrors.push({ claimId, error: 'Claim not found' });
        continue;
      }

      // Security: a claim must belong to the resolved practice. (Previously a
      // plain `userRole !== 'admin'` bypass let any practice admin submit
      // another tenant's claims; practiceId is now the tenant-clamped value
      // from getAuthorizedPracticeId.)
      if (claim.practiceId !== practiceId) {
        validationErrors.push({ claimId, error: 'Access denied' });
        continue;
      }

      // Phase 5 firewall: demo claims never reach the clearinghouse,
      // even when bundled into a batch with real ones.
      if ((claim as any).isDemo) {
        validationErrors.push({
          claimId,
          error: "Demo claim — can't be submitted. Demo data is for practice only.",
        });
        continue;
      }

      if (claim.status !== 'draft' && claim.status !== 'held') {
        validationErrors.push({ claimId, error: `Claim is in '${claim.status}' status, only draft or held claims can be submitted` });
        continue;
      }

      // Run pre-submission claim scrubber
      const batchScrubResult = await scrubClaim(claimId, practiceId);
      if (!batchScrubResult.passed) {
        if (batchScrubResult.holdReason) {
          await storage.updateClaim(claimId, {
            status: 'held',
            holdReason: batchScrubResult.holdReason,
          } as any);
        }
        validationErrors.push({
          claimId,
          error: `Scrub failed: ${batchScrubResult.errors.join('; ')}`,
        });
        continue;
      }

      // Check co-sign requirements
      if (claim.sessionId) {
        const soapNote = await storage.getSoapNoteBySession(claim.sessionId);
        if (soapNote && soapNote.cosignStatus === 'pending') {
          validationErrors.push({ claimId, error: 'SOAP note requires supervisor co-signature' });
          continue;
        }
        if (soapNote && soapNote.cosignStatus === 'rejected') {
          validationErrors.push({ claimId, error: 'SOAP note was rejected by supervisor' });
          continue;
        }
      }

      const patient = await storage.getPatient(claim.patientId);
      if (!patient) {
        validationErrors.push({ claimId, error: 'Patient not found' });
        continue;
      }

      const practice = await storage.getPractice(claim.practiceId);
      if (!practice) {
        validationErrors.push({ claimId, error: 'Practice not found' });
        continue;
      }

      const lineItems = await storage.getClaimLineItems(claimId);
      if (!lineItems || lineItems.length === 0) {
        validationErrors.push({ claimId, error: 'Claim has no line items' });
        continue;
      }

      let insurance = null;
      if (claim.insuranceId) {
        const insurances = await storage.getInsurances();
        insurance = insurances.find((i: any) => i.id === claim.insuranceId);
      }

      validClaims.push({ claim, patient, practice, insurance, lineItems });
    }

    // If all claims failed validation, return error
    if (validClaims.length === 0) {
      return res.status(400).json({
        message: 'No claims passed validation',
        results: [],
        errors: validationErrors,
        summary: { total: uniqueIds.length, succeeded: 0, failed: validationErrors.length },
      });
    }

    // Submit valid claims sequentially with a small delay for rate limiting
    const { getStediApiKeyForPractice } = await import('../services/stediService');
    const stediKeyInfo = await getStediApiKeyForPractice(getAuthorizedPracticeId(req)).catch(() => null);
    const stediApiKey = stediKeyInfo?.apiKey || process.env.STEDI_API_KEY;
    const results: Array<{
      claimId: number;
      claimNumber: string;
      success: boolean;
      submissionMethod: string;
      stediClaimId?: string;
      error?: string;
    }> = [];

    let stediService: typeof import('../services/stediService') | null = null;
    let cptCodes: any[] | null = null;
    let icd10Codes: any[] | null = null;

    if (stediApiKey) {
      stediService = await import('../services/stediService');
      cptCodes = await storage.getCptCodes();
      icd10Codes = await storage.getIcd10Codes();
    }

    for (let i = 0; i < validClaims.length; i++) {
      const { claim, patient, practice, insurance, lineItems } = validClaims[i];

      // Defense in depth: the scrubber above already rejects a claim whose
      // line items carry no diagnosis. Never transmit one regardless — the
      // old code substituted a hardcoded F41.1 (generalized anxiety) to make
      // the 837P validate, putting a fabricated diagnosis on the patient's
      // insurance record.
      if (!lineItems.some((item: any) => item.icd10CodeId)) {
        results.push({
          claimId: claim.id,
          claimNumber: claim.claimNumber,
          success: false,
          submissionMethod: 'none',
          error: 'Claim has no diagnosis code — add the diagnosis to each line item before submitting',
        });
        continue;
      }

      let clearinghouseResult: any = null;
      let submissionMethod = 'manual';

      if (stediService && stediApiKey && insurance && cptCodes && icd10Codes) {
        try {
          // Rate limiting: add a small delay between submissions (except the first)
          if (i > 0) {
            await new Promise(resolve => setTimeout(resolve, 200));
          }

          // Build service lines from claim line items
          const serviceLines = lineItems.map((item: any) => {
            const cpt = cptCodes!.find((c: any) => c.id === item.cptCodeId);
            const icd = item.icd10CodeId ? icd10Codes!.find((c: any) => c.id === item.icd10CodeId) : null;
            return {
              procedureCode: cpt?.code || '',
              modifiers: item.modifier ? [item.modifier] : [],
              diagnosisCodes: icd ? [icd.code] : [],
              amount: parseFloat(item.amount) || 0,
              units: item.units || 1,
              dateOfService: item.dateOfService || new Date().toISOString().split('T')[0],
              description: cpt?.description || '',
            };
          });

          const diagnosisCodeSet = new Set(
            lineItems
              .filter((item: any) => item.icd10CodeId)
              .map((item: any) => {
                const icd = icd10Codes!.find((c: any) => c.id === item.icd10CodeId);
                return icd?.code;
              })
              .filter(Boolean) as string[]
          );
          const diagnosisCodes = Array.from(diagnosisCodeSet);

          const patientAddr = stediService.parseOneLineAddress(patient.address);
          const practiceAddr = (practice as any).addressStreet
            ? {
                line1: (practice as any).addressStreet,
                city: (practice as any).addressCity || '',
                state: (practice as any).addressState || '',
                zip: (practice as any).addressZip || '',
              }
            : stediService.parseOneLineAddress(practice.address);

          // Resolve payer ID via crosswalk for sub-plan routing
          const batchPayerRouting = await stediService.resolvePayerId(
            insurance.name || '',
            patient.insuranceProvider || null,
            // Catalog payerCode first, then the patient-level payer ID set by
            // the payer-search dropdown at intake/edit.
            insurance.payerCode || patient.insurancePayerId || null,
          );

          logger.info('Batch claim payer routing resolved', {
            claimId: claim.id,
            insuranceName: insurance.name,
            patientPlan: patient.insuranceProvider,
            resolvedPayerId: batchPayerRouting.tradingPartnerId,
            matchedSubPlan: batchPayerRouting.matchedSubPlan,
            routingSource: batchPayerRouting.routingSource,
          });

          // Phase 3 — pull STCs from the patient's most-recent eligibility
          // check so the 837P envelope can include them when strict STC
          // validation is enabled on this practice.
          const eligForStc = await storage.getPatientEligibility(claim.patientId).catch(() => null);
          const stcsForClaim = Array.isArray((eligForStc as any)?.serviceTypeCodes)
            ? ((eligForStc as any).serviceTypeCodes as string[])
            : undefined;

          const claimSubmission: ClaimSubmission = {
            claimId: claim.claimNumber || `CLM${claim.id}`,
            totalAmount: parseFloat(claim.totalAmount as any) || 0,
            placeOfService: '11',
            dateOfService: lineItems[0]?.dateOfService || new Date().toISOString().split('T')[0],
            patient: {
              firstName: patient.firstName,
              lastName: patient.lastName,
              dateOfBirth: patient.dateOfBirth || '',
              gender: stediService.toStediSex((patient as any).sex),
              address: patientAddr,
              memberId: patient.insuranceId || '',
            },
            // Undefined when the patient is the policyholder — the builder
            // then files them as the subscriber, as it always has.
            subscriber: stediService.buildSubscriberFromPatient(patient),
            provider: {
              npi: practice.npi || '',
              taxId: practice.taxId || '',
              contactPhone: stediService.toStediPhone(
                (practice as any).billingContactPhone || (practice as any).phone,
              ) ?? undefined,
              organizationName: practice.name,
              address: practiceAddr,
              // Phase 6 — let build837P resolve from practice. Was hardcoded
              // 101YM0800X (Mental Health Counselor) for every claim regardless
              // of discipline — soft-deny risk on therapy CPTs. Slice 2 adds
              // renderingProviderTaxonomy which overrides the practice default
              // for the rendering block only (supports mixed-discipline staff).
              practiceTaxonomy: (practice as any)?.taxonomyCode ?? null,
              practiceSpecialty: (practice as any)?.specialty ?? null,
              renderingProviderTaxonomy: await resolveRenderingTherapistTaxonomy(claim),
            },
            payer: {
              id: batchPayerRouting.tradingPartnerId,
              name: insurance.name || 'Unknown',
            },
            serviceLines,
            diagnosisCodes,
            serviceTypeCodes: stcsForClaim,
            strictStcValidation: Boolean((practice as any)?.strictStcValidation),
            // Resubmission path — after reopen, send as 837P replacement (freq '7').
            isResubmission: ((claim as any).resubmissionCount ?? 0) > 0,
          };

          clearinghouseResult = await stediService.submitClaim(claimSubmission, claim.practiceId ?? practiceId);
          submissionMethod = 'stedi';

          logger.info('Batch claim submitted via Stedi', {
            claimId: claim.id,
            stediClaimId: clearinghouseResult.stediClaimId,
            status: clearinghouseResult.status,
            stcInEnvelope: Boolean((practice as any)?.strictStcValidation && stcsForClaim?.length),
          });
        } catch (stediError: any) {
          logger.error('Batch Stedi claim submission failed', { claimId: claim.id, error: stediError.message });
          clearinghouseResult = {
            success: false,
            status: 'pending',
            errors: [stediError.message],
          };
        }
      }

      // A claim the clearinghouse didn't accept must not be recorded as
      // 'submitted' or counted as a success in the batch summary — see the
      // single-submit path above.
      if (submissionMethod === 'stedi' && clearinghouseResult?.success === false) {
        const failureErrors: string[] = clearinghouseResult?.errors?.length
          ? clearinghouseResult.errors
          : ['Clearinghouse did not accept the claim'];
        try {
          await storage.updateClaim(claim.id, {
            status: 'held',
            holdReason: `Clearinghouse submission failed: ${failureErrors.join('; ')}`.slice(0, 500),
            clearinghouseClaimId: clearinghouseResult?.stediClaimId || null,
            clearinghouseStatus: clearinghouseResult?.status || 'rejected',
            clearinghouseResponse: clearinghouseResult || null,
            clearinghouseSubmittedAt: new Date(),
          } as any);
        } catch (holdError: any) {
          logger.error('Failed to hold claim after failed submission', {
            claimId: claim.id,
            error: holdError.message,
          });
        }
        logger.warn('Batch claim not accepted by clearinghouse', {
          claimId: claim.id,
          status: clearinghouseResult?.status,
          errors: failureErrors,
        });
        results.push({
          claimId: claim.id,
          claimNumber: claim.claimNumber,
          success: false,
          submissionMethod,
          error: failureErrors.join('; '),
        });
        continue;
      }

      // Update claim with submission info
      try {
        await storage.updateClaim(claim.id, {
          status: 'submitted',
          submittedAt: new Date(),
          submittedAmount: claim.totalAmount,
          clearinghouseClaimId: clearinghouseResult?.stediClaimId || null,
          clearinghouseStatus: clearinghouseResult?.status || 'pending',
          clearinghouseResponse: clearinghouseResult || null,
          clearinghouseSubmittedAt: new Date(),
        });
        {
          const isResubmission = ((claim as any).resubmissionCount ?? 0) > 0;
          await recordClaimEvent({
            claimId: claim.id,
            practiceId: claim.practiceId ?? practiceId,
            eventType: 'submitted',
            summary: isResubmission
              ? `Resubmitted as a replacement claim (837P frequency 7) via ${submissionMethod} (batch)`
              : `Submitted via ${submissionMethod} (batch)`,
            metadata: {
              isResubmission,
              submissionMethod,
              clearinghouseStatus: clearinghouseResult?.status || 'pending',
            },
            createdBy: req.user?.claims?.sub,
          });
        }

        results.push({
          claimId: claim.id,
          claimNumber: claim.claimNumber,
          success: true,
          submissionMethod,
          stediClaimId: clearinghouseResult?.stediClaimId,
        });
      } catch (updateError: any) {
        logger.error('Failed to update claim after submission', { claimId: claim.id, error: updateError.message });
        results.push({
          claimId: claim.id,
          claimNumber: claim.claimNumber,
          success: false,
          submissionMethod,
          error: 'Failed to update claim status',
        });
      }
    }

    const succeeded = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length + validationErrors.length;

    res.json({
      message: `Batch submission complete: ${succeeded} succeeded, ${failed} failed`,
      results,
      errors: validationErrors,
      summary: {
        total: uniqueIds.length,
        succeeded,
        failed,
      },
    });
  } catch (error: any) {
    logger.error('Error in batch claim submission', { error: error instanceof Error ? error.message : String(error) });
    safeErrorResponse(res, 500, 'Failed to process batch claim submission', error);
  }
});

/**
 * GET /api/claims/:id/preview-payload
 * Phase 3 — build the exact 837P payload that would be sent to Stedi
 * (including the Phase 3 STC additions if the practice has
 * strictStcValidation enabled), log it, and return it in the response.
 * Does NOT call Stedi. Safe to hit any number of times.
 * Lets you eyeball the envelope shape before flipping the flag.
 */
router.get('/:id/preview-payload', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const claim = await storage.getClaim(claimId);
    if (!claim) return res.status(404).json({ message: 'Claim not found' });

    // Tenant isolation: a claim id from another practice is not found, not
    // forbidden — a distinguishable 403 would confirm the claim exists.
    const practiceId = getAuthorizedPracticeId(req);
    if (claim.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    const [patient, practice, lineItemsRaw, insurance] = await Promise.all([
      storage.getPatient(claim.patientId),
      storage.getPractice(claim.practiceId),
      storage.getClaimLineItems(claimId),
      claim.insuranceId ? storage.getInsurance(claim.insuranceId) : Promise.resolve(null),
    ]);
    if (!patient || !practice || !insurance) {
      return res.status(400).json({ message: 'Claim missing patient, practice, or insurance' });
    }

    const lineItems = lineItemsRaw ?? [];
    // A claim with no line items produces an 837P with zero service lines.
    // The batch path has always rejected this; this single-claim path mapped
    // the empty array and sent the claim anyway. Fail loudly instead — a
    // malformed claim reaching the payer is worse than a blocked submit.
    if (lineItems.length === 0) {
      return res.status(400).json({
        message:
          'This claim has no CPT line items, so there is nothing to bill. Add at least one procedure code to the claim before submitting.',
      });
    }
    const cptCodes = await storage.getCptCodes();
    const icd10Codes = await storage.getIcd10Codes();

    const stediService = await import('../services/stediService');

    // These used to read patient.city / patient.zipCode / practice.city —
    // columns that do not exist — so the preview always rendered a blank
    // city/state/ZIP while the real submit path parsed the address properly.
    // A preview that disagrees with what gets filed is worse than no preview.
    const patientAddr = stediService.parseOneLineAddress(patient.address);
    const practiceAddr = (practice as any).addressStreet
      ? {
          line1: (practice as any).addressStreet,
          city: (practice as any).addressCity || '',
          state: (practice as any).addressState || '',
          zip: (practice as any).addressZip || '',
        }
      : stediService.parseOneLineAddress(practice.address);

    const serviceLines = lineItems.map((item: any) => {
      const cpt = cptCodes.find((c: any) => c.id === item.cptCodeId);
      const icd = item.icd10CodeId ? icd10Codes.find((c: any) => c.id === item.icd10CodeId) : null;
      return {
        procedureCode: cpt?.code || '',
        modifiers: item.modifier ? [item.modifier] : [],
        diagnosisCodes: icd ? [icd.code] : [],
        amount: parseFloat(item.amount) || 0,
        units: item.units || 1,
        dateOfService: item.dateOfService || new Date().toISOString().split('T')[0],
        description: cpt?.description || '',
      };
    });

    const diagnosisCodes = Array.from(
      new Set(
        lineItems
          .map((li: any) => icd10Codes.find((c: any) => c.id === li.icd10CodeId)?.code)
          .filter((c: any): c is string => Boolean(c))
      )
    );

    const eligForStc = await storage.getPatientEligibility(claim.patientId).catch(() => null);
    const stcsForClaim = Array.isArray((eligForStc as any)?.serviceTypeCodes)
      ? ((eligForStc as any).serviceTypeCodes as string[])
      : undefined;

    const submission = {
      claimId: claim.claimNumber || `CLM${claim.id}`,
      totalAmount: parseFloat(claim.totalAmount as any) || 0,
      placeOfService: '11',
      dateOfService: lineItems[0]?.dateOfService || new Date().toISOString().split('T')[0],
      patient: {
        firstName: patient.firstName,
        lastName: patient.lastName,
        dateOfBirth: patient.dateOfBirth || '',
        gender: stediService.toStediSex((patient as any).sex),
        address: patientAddr,
        memberId: patient.insuranceId || '',
      },
      // The preview must show what would actually be filed, subscriber included.
      subscriber: stediService.buildSubscriberFromPatient(patient),
      provider: {
        npi: practice.npi || '',
        taxId: practice.taxId || '',
        organizationName: practice.name,
        address: practiceAddr,
        // Phase 6 — resolver falls back to practice.taxonomyCode or a
        // specialty-based default (e.g. OT → 225X00000X). No regression
        // for unconfigured practices (keeps 101YM0800X as final fallback).
        // Slice 2 — renderingProviderTaxonomy overrides practice for the
        // rendering block only (from treatment session's therapist).
        practiceTaxonomy: (practice as any)?.taxonomyCode ?? null,
        practiceSpecialty: (practice as any)?.specialty ?? null,
        renderingProviderTaxonomy: await resolveRenderingTherapistTaxonomy(claim),
      },
      payer: {
        id: (insurance as any).payerId || (insurance as any).payerCode || '',
        name: insurance.name || 'Unknown',
      },
      serviceLines,
      diagnosisCodes,
      serviceTypeCodes: stcsForClaim,
      strictStcValidation: Boolean((practice as any)?.strictStcValidation),
      isResubmission: ((claim as any).resubmissionCount ?? 0) > 0,
    };

    // Call the actual build fn via dynamic import so we don't export it.
    const stediModule = await import('../services/stediService');
    const buildFn = (stediModule as any).build837P as undefined | ((c: any) => any);
    const payload = buildFn ? buildFn(submission) : submission;

    res.json({
      previewOnly: true,
      strictStcValidationFlag: Boolean((practice as any)?.strictStcValidation),
      serviceTypeCodesFromEligibility: stcsForClaim ?? null,
      submissionInput: submission,
      stediPayload: payload,
    });
  } catch (error) {
    logger.error('Error previewing claim payload', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ message: 'Failed to build preview payload' });
  }
});

// Submit claim
router.post('/:id/submit', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    // Dry run: build and transmit the SAME 837P with usageIndicator 'T', which
    // Stedi's test clearinghouse acknowledges and never forwards to the payer.
    // It reuses this whole route on purpose — a separate "validate" path that
    // assembled the claim differently would validate something other than what
    // actually gets filed, which is worse than not validating at all.
    const dryRun = req.body?.dryRun === true || req.query?.dryRun === 'true';
    const claim = await storage.getClaim(claimId);

    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    // Phase 5 firewall: demo claims (created via Blanche's enable_demo_mode)
    // must never reach a real clearinghouse. The button might appear in the
    // UI so the user can practice clicking it, but the request stops here.
    if ((claim as any).isDemo) {
      return res.status(400).json({
        message:
          "This is a demo claim — it can't be submitted to the clearinghouse. " +
          "Demo data is for practice only. To submit for real, create a claim from a real patient, " +
          "or ask Blanche to clear_demo_data and start fresh.",
        code: 'demo_data_refused',
      });
    }

    // Practice-level firewall (B7): the isolated demo practice's seeded rows
    // are deliberately isDemo=false, so the per-claim check above misses them.
    // Any "Try Free Demo" prospect is an admin on the demo practice and could
    // otherwise transmit a fabricated 837P through the real Stedi account.
    //
    // Demo billing test 2026-11-19: this used to answer 400
    // demo_practice_refused, so a prospect could never see the submit →
    // denial → appeal flow the demo exists to show. The demo practice now
    // SIMULATES a clearinghouse acceptance instead: the claim goes through the
    // same scrub and data checks as a real one, is marked submitted with
    // clearinghouseStatus 'simulated', and NOTHING is transmitted — the Stedi
    // branch below is skipped outright for a demo practice, whatever key or
    // insurance it has. Batch submit and the MCP tool still refuse the demo
    // practice (server/mcp/tools/claims.ts).
    const submitPractice = await storage.getPractice(claim.practiceId);
    const demoSimulation = Boolean((submitPractice as any)?.isDemo);

    if (claim.status !== 'draft' && claim.status !== 'held') {
      return res.status(400).json({ message: 'Only draft or held claims can be submitted' });
    }

    // Phase 1 PA tracking — auto-pull an active authorization before the
    // scrubber runs. If the claim has no authorization number and the
    // patient has an active auth matching the CPT (or a wildcard auth
    // with no specific CPT), attach it automatically. Saves the biller
    // from manually re-entering numbers for recurring therapy sessions.
    if (!claim.authorizationNumber) {
      try {
        const lineItems = await storage.getClaimLineItems(claimId);
        const cptCodes = await storage.getCptCodes();
        const claimCpts = (lineItems || [])
          .map((li: any) => cptCodes.find((c: any) => c.id === li.cptCodeId)?.code)
          .filter((c: any): c is string => Boolean(c));

        const { getAuthorizations } = await import('../services/authorizationService');
        const practiceIdForAuth = getAuthorizedPracticeId(req);
        const candidates = await getAuthorizations(practiceIdForAuth, {
          patientId: claim.patientId,
          status: 'active',
        });
        const today = new Date().toISOString().split('T')[0];
        const match = (candidates || []).find((a: any) => {
          if (!a.authorizationNumber) return false;
          if (a.startDate > today || a.endDate < today) return false;
          // Wildcard auth (no specific CPT) OR CPT match OR no CPTs on claim yet.
          if (!a.cptCode) return true;
          if (claimCpts.length === 0) return true;
          return claimCpts.includes(a.cptCode);
        });
        if (match) {
          await storage.updateClaim(claimId, {
            authorizationNumber: match.authorizationNumber,
          } as any);
          logger.info('Claim auto-linked to prior authorization', {
            claimId,
            authorizationId: match.id,
            authorizationNumber: match.authorizationNumber,
          });
          // Refresh local claim object so downstream code sees the number.
          (claim as any).authorizationNumber = match.authorizationNumber;
        }
      } catch (err) {
        // Auto-pull is strictly additive. If anything goes wrong, fall
        // back to the existing "no auth number" scrubber flow.
        logger.warn('PA auto-pull skipped', {
          claimId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Run pre-submission claim scrubber
    const practiceId = getAuthorizedPracticeId(req);
    const scrubResult = await scrubClaim(claimId, practiceId);

    if (!scrubResult.passed) {
      // If authorization is the issue, place claim on hold
      if (scrubResult.holdReason) {
        await storage.updateClaim(claimId, {
          status: 'held',
          holdReason: scrubResult.holdReason,
        } as any);
      }

      return res.status(422).json({
        message: 'Claim failed pre-submission scrubbing',
        scrubResult,
      });
    }

    // Check if the associated SOAP note requires co-signing and is approved
    if (claim.sessionId) {
      const soapNote = await storage.getSoapNoteBySession(claim.sessionId);
      if (soapNote && soapNote.cosignStatus === 'pending') {
        return res.status(400).json({
          message: 'Cannot submit claim: SOAP note requires supervisor co-signature',
          code: 'COSIGN_REQUIRED'
        });
      }
      if (soapNote && soapNote.cosignStatus === 'rejected') {
        return res.status(400).json({
          message: 'Cannot submit claim: SOAP note was rejected by supervisor',
          code: 'COSIGN_REJECTED',
          rejectionReason: soapNote.cosignRejectionReason
        });
      }
    }

    // Get related data for claim submission
    const patient = await storage.getPatient(claim.patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    const practice = await storage.getPractice(claim.practiceId);
    if (!practice) {
      return res.status(404).json({ message: 'Practice not found' });
    }

    // Get claim line items
    const lineItems = await storage.getClaimLineItems(claimId);
    if (!lineItems || lineItems.length === 0) {
      return res.status(400).json({ message: 'Claim has no line items' });
    }

    // Get insurance info
    let insurance = null;
    if (claim.insuranceId) {
      const insurances = await storage.getInsurances();
      insurance = insurances.find((i: any) => i.id === claim.insuranceId);
    }

    const { getStediApiKeyForPractice: getKey2 } = await import('../services/stediService');
    const stediKeyInfo2 = await getKey2(getAuthorizedPracticeId(req)).catch(() => null);
    const stediApiKey = stediKeyInfo2?.apiKey || process.env.STEDI_API_KEY;
    let clearinghouseResult: any = null;
    let submissionMethod = 'manual';

    if (demoSimulation) {
      // Demo practice: a local, clearly-labelled acceptance. No 837P is built
      // and no clearinghouse is contacted. The result shape mirrors a Stedi
      // success so the rest of the route (and the timeline) treats it alike.
      clearinghouseResult = {
        success: true,
        simulated: true,
        status: 'simulated',
        stediClaimId: null,
        message: 'Demo practice: submission simulated locally; nothing was transmitted to a clearinghouse or payer.',
        errors: [],
        warnings: [],
      };
      submissionMethod = 'demo_simulation';
      logger.info('Demo practice claim submission simulated (nothing transmitted)', {
        claimId,
        practiceId: claim.practiceId,
        dryRun,
      });
    } else if (stediApiKey && insurance) {
      // Submit via Stedi
      try {
        const stediService = await import('../services/stediService');

        // Get CPT and ICD codes for line items
        const cptCodes = await storage.getCptCodes();
        const icd10Codes = await storage.getIcd10Codes();

        // Build service lines from claim line items
        const serviceLines = lineItems.map((item: any) => {
          const cpt = cptCodes.find((c: any) => c.id === item.cptCodeId);
          const icd = item.icd10CodeId ? icd10Codes.find((c: any) => c.id === item.icd10CodeId) : null;

          return {
            procedureCode: cpt?.code || '',
            modifiers: item.modifier ? [item.modifier] : [],
            diagnosisCodes: icd ? [icd.code] : [],
            amount: parseFloat(item.amount) || 0,
            units: item.units || 1,
            dateOfService: item.dateOfService || new Date().toISOString().split('T')[0],
            description: cpt?.description || '',
          };
        });

        // Get all diagnosis codes from line items
        const diagnosisCodeSet = new Set(
          lineItems
            .filter((item: any) => item.icd10CodeId)
            .map((item: any) => {
              const icd = icd10Codes.find((c: any) => c.id === item.icd10CodeId);
              return icd?.code;
            })
            .filter(Boolean) as string[]
        );
        const diagnosisCodes = Array.from(diagnosisCodeSet);

        // Defense in depth: the scrubber already errors on a line item with no
        // diagnosis, so this should be unreachable. Refuse rather than
        // transmit a claim with no diagnosis (the old code substituted a
        // hardcoded F41.1 here).
        if (diagnosisCodes.length === 0) {
          return res.status(400).json({
            message:
              'This claim has no diagnosis code. Add the diagnosis to each line item before submitting.',
            code: 'diagnosis_required',
          });
        }

        const patientAddr = stediService.parseOneLineAddress(patient.address);
        // The practice keeps a STRUCTURED address (street/city/state/zip) for
        // enrollment; prefer it over re-parsing the legacy one-liner.
        const practiceAddr = (practice as any).addressStreet
          ? {
              line1: (practice as any).addressStreet,
              city: (practice as any).addressCity || '',
              state: (practice as any).addressState || '',
              zip: (practice as any).addressZip || '',
            }
          : stediService.parseOneLineAddress(practice.address);

        // Refuse incomplete data rather than transmit it. The first validated
        // claim went out with empty city/state and only the CLEARINGHOUSE said
        // so — an hour later, in a server log. Say it here, name the fix.
        //
        // Collect EVERY blocker before returning. These used to be three
        // sequential early-returns, so a practice missing all three learned
        // about them one test run at a time — fix a field, re-run, discover
        // the next one. Same guards, one round trip.
        const blockers: Array<{ code: string; message: string }> = [];

        if (!stediService.isCompleteAddress(patientAddr)) {
          blockers.push({
            code: 'patient_address_incomplete',
            message:
              `The patient's address ("${patient.address || 'not set'}") is missing ` +
              `${stediService.describeIncompleteAddress(patientAddr)}. ` +
              'Edit it on the patient\'s Details tab.',
          });
        }

        if (!stediService.isCompleteAddress(practiceAddr)) {
          blockers.push({
            code: 'practice_address_incomplete',
            message:
              `The practice address is missing ${stediService.describeIncompleteAddress(practiceAddr)} — ` +
              'fill in the billing address on the Provider Profile page.',
          });
        }

        // A relationship of anything but 'self' asserts someone else holds the
        // policy. Half-entered subscriber data would silently fall back to
        // filing the patient as their own policyholder — the exact false
        // statement these fields exist to prevent. Refuse instead.
        const rel = String((patient as any).insuranceRelationship ?? '').trim().toLowerCase();
        if (rel && rel !== 'self') {
          const missingSubscriber: string[] = [];
          if (!(patient as any).insuranceSubscriberFirstName) missingSubscriber.push('first name');
          if (!(patient as any).insuranceSubscriberLastName) missingSubscriber.push('last name');
          if (!(patient as any).insuranceSubscriberDob) missingSubscriber.push('date of birth');
          if (missingSubscriber.length > 0) {
            blockers.push({
              code: 'subscriber_incomplete',
              message:
                `${patient.firstName} is listed as "${rel}" on this policy, so the claim needs the ` +
                `policyholder's ${missingSubscriber.join(', ')}. ` +
                "Add it on the patient's Insurance tab.",
            });
          }
        }

        const submitterPhone = stediService.toStediPhone(
          (practice as any).billingContactPhone || (practice as any).phone,
        );
        if (!submitterPhone) {
          blockers.push({
            code: 'practice_phone_invalid',
            message:
              'The practice needs a valid billing contact phone (10 digits, not starting ' +
              'with 0 or 1) — set it on the Provider Profile page.',
          });
        }

        if (blockers.length > 0) {
          return res.status(400).json({
            message: blockers.map((b) => b.message).join(' '),
            // Keep the single-blocker code stable for existing callers/tests;
            // only the multi-blocker case needs the new umbrella code.
            code: blockers.length === 1 ? blockers[0].code : 'submission_data_incomplete',
            problems: blockers,
          });
        }

        // Resolve payer ID via crosswalk for sub-plan routing
        const payerRouting = await stediService.resolvePayerId(
          insurance.name || '',
          patient.insuranceProvider || null,
          // Catalog payerCode first, then the patient-level payer ID set by
          // the payer-search dropdown at intake/edit.
          insurance.payerCode || patient.insurancePayerId || null,
        );

        logger.info('Claim payer routing resolved', {
          claimId,
          insuranceName: insurance.name,
          patientPlan: patient.insuranceProvider,
          resolvedPayerId: payerRouting.tradingPartnerId,
          matchedSubPlan: payerRouting.matchedSubPlan,
          routingSource: payerRouting.routingSource,
        });

        // Phase 3 — same STC threading as the batch path.
        const eligForStcSingle = await storage.getPatientEligibility(claim.patientId).catch(() => null);
        const stcsForSingle = Array.isArray((eligForStcSingle as any)?.serviceTypeCodes)
          ? ((eligForStcSingle as any).serviceTypeCodes as string[])
          : undefined;

        const claimSubmission: ClaimSubmission = {
          claimId: claim.claimNumber || `CLM${claim.id}`,
          totalAmount: parseFloat(claim.totalAmount as any) || 0,
          placeOfService: '11',
          dateOfService: lineItems[0]?.dateOfService || new Date().toISOString().split('T')[0],
          patient: {
            firstName: patient.firstName,
            lastName: patient.lastName,
            dateOfBirth: patient.dateOfBirth || '',
            gender: stediService.toStediSex((patient as any).sex),
            address: patientAddr,
            memberId: patient.insuranceId || '',
          },
          // Undefined when the patient is the policyholder — the builder
          // then files them as the subscriber, as it always has.
          subscriber: stediService.buildSubscriberFromPatient(patient),
          provider: {
            npi: practice.npi || '',
            taxId: practice.taxId || '',
            // Clearinghouse rejects placeholder phones; the blocker list above
            // returns unless this parsed, so it is non-null here.
            contactPhone: submitterPhone!,
            organizationName: practice.name,
            address: practiceAddr,
            // Phase 6 — resolver falls back to practice.taxonomyCode or a
            // specialty-based default. Slice 2 — renderingProviderTaxonomy
            // from the claim's session therapist takes precedence on the
            // rendering block only. See routes/claims.ts first provider block.
            practiceTaxonomy: (practice as any)?.taxonomyCode ?? null,
            practiceSpecialty: (practice as any)?.specialty ?? null,
            renderingProviderTaxonomy: await resolveRenderingTherapistTaxonomy(claim),
          },
          payer: {
            id: payerRouting.tradingPartnerId,
            name: insurance.name || 'Unknown',
          },
          serviceLines,
          diagnosisCodes,
          serviceTypeCodes: stcsForSingle,
          strictStcValidation: Boolean((practice as any)?.strictStcValidation),
          isResubmission: ((claim as any).resubmissionCount ?? 0) > 0,
        };

        clearinghouseResult = await stediService.submitClaim(
          claimSubmission,
          claim.practiceId ?? practiceId,
          { testMode: dryRun },
        );
        submissionMethod = 'stedi';

        logger.info(dryRun ? 'Claim dry-run validated via Stedi' : 'Claim submitted via Stedi', {
          claimId,
          stediClaimId: clearinghouseResult.stediClaimId,
          status: clearinghouseResult.status,
          stcInEnvelope: Boolean((practice as any)?.strictStcValidation && stcsForSingle?.length),
        });
      } catch (stediError: any) {
        logger.error('Stedi claim submission failed', { error: stediError.message });
        clearinghouseResult = {
          success: false,
          status: 'pending',
          errors: [stediError.message],
        };
      }
    }

    // A dry run must leave no trace on the real record: no status change, no
    // clearinghouseClaimId, no submittedAt. Otherwise "just testing" would
    // mark the claim filed and it would drop out of the work queue while
    // nothing had actually been sent to the payer.
    if (dryRun) {
      // Demo practice: the scrub and data checks above ran; that is all a
      // demo dry run can validate. Say so rather than claiming a
      // clearinghouse accepted anything.
      if (demoSimulation) {
        return res.json({
          success: true,
          dryRun: true,
          simulated: true,
          message:
            'Demo practice: the claim passed local checks. Nothing was sent to a clearinghouse or payer — ' +
            'submitting will simulate an acceptance here.',
          errors: [],
          warnings: [],
          clearinghouse: clearinghouseResult,
          submissionMethod,
          scrubResult,
        });
      }

      // If the claim never reached Stedi at all (no key, no insurance), the
      // run validated NOTHING. Saying "accepted" there would be the same
      // silence-as-success mistake that let the 404'd endpoints look healthy
      // for months — report it as inconclusive instead.
      if (submissionMethod !== 'stedi') {
        return res.status(503).json({
          success: false,
          dryRun: true,
          inconclusive: true,
          message:
            'Dry run could not reach the clearinghouse, so the claim was not validated. ' +
            'Check that the practice has a clearinghouse key and the claim has an insurance attached.',
          errors: clearinghouseResult?.errors ?? [],
          submissionMethod,
          scrubResult,
        });
      }

      const accepted = clearinghouseResult?.success !== false;
      return res.json({
        success: accepted,
        dryRun: true,
        message: accepted
          ? 'Dry run accepted by the clearinghouse. Nothing was sent to the payer — submit for real when ready.'
          : 'Dry run rejected. Fix these errors before filing for real.',
        errors: clearinghouseResult?.errors ?? [],
        warnings: clearinghouseResult?.warnings ?? [],
        clearinghouse: clearinghouseResult,
        submissionMethod,
        scrubResult,
      });
    }

    // A failed clearinghouse submission must NOT be recorded as 'submitted'.
    // It previously was, with a "submitted successfully" message, so a claim
    // the clearinghouse never accepted looked filed — and surfaced only once
    // the timely-filing window had closed. Hold it instead: 'held' keeps the
    // claim submittable again once the problem is fixed.
    if (submissionMethod === 'stedi' && clearinghouseResult?.success === false) {
      const failureErrors: string[] = clearinghouseResult?.errors?.length
        ? clearinghouseResult.errors
        : ['Clearinghouse did not accept the claim'];

      const heldClaim = await storage.updateClaim(claimId, {
        status: 'held',
        holdReason: `Clearinghouse submission failed: ${failureErrors.join('; ')}`.slice(0, 500),
        clearinghouseClaimId: clearinghouseResult?.stediClaimId || null,
        clearinghouseStatus: clearinghouseResult?.status || 'rejected',
        clearinghouseResponse: clearinghouseResult || null,
        clearinghouseSubmittedAt: new Date(),
      } as any);

      logger.warn('Claim submission not accepted by clearinghouse', {
        claimId,
        status: clearinghouseResult?.status,
        errors: failureErrors,
      });

      return res.status(502).json({
        success: false,
        message:
          // 'pending' means we could not read an identifier out of the
          // response — NOT that nothing was sent. Inviting a retry here is how
          // one claim became four. Say stop, and say why.
          clearinghouseResult?.status === 'pending'
            ? 'The claim was sent but could not be confirmed, so it is on hold. DO NOT RESUBMIT — check the clearinghouse portal first; a retry may file a duplicate.'
            : 'The clearinghouse did not accept this claim. It is on hold — fix the errors and resubmit.',
        claim: heldClaim,
        clearinghouse: clearinghouseResult,
        errors: failureErrors,
        submissionMethod,
        scrubResult,
      });
    }

    // Update claim with submission info
    const updatedClaim = await storage.updateClaim(claimId, {
      status: 'submitted',
      submittedAt: new Date(),
      submittedAmount: claim.totalAmount,
      holdReason: null,
      clearinghouseClaimId: clearinghouseResult?.stediClaimId || null,
      clearinghouseStatus: clearinghouseResult?.status || 'pending',
      clearinghouseResponse: clearinghouseResult || null,
      clearinghouseSubmittedAt: new Date(),
    } as any);

    {
      const isResubmission = ((claim as any).resubmissionCount ?? 0) > 0;
      await recordClaimEvent({
        claimId,
        practiceId: claim.practiceId ?? getAuthorizedPracticeId(req),
        eventType: 'submitted',
        summary: demoSimulation
          ? `${isResubmission ? 'Resubmission' : 'Submission'} simulated (demo practice) — nothing was transmitted`
          : isResubmission
            ? `Resubmitted as a replacement claim (837P frequency 7) via ${submissionMethod}`
            : `Submitted via ${submissionMethod}`,
        metadata: {
          isResubmission,
          submissionMethod,
          simulated: demoSimulation,
          clearinghouseStatus: clearinghouseResult?.status || 'pending',
        },
        createdBy: req.user?.claims?.sub,
      });
    }

    res.json({
      success: true,
      simulated: demoSimulation,
      message: demoSimulation
        ? 'Demo practice: submission simulated. The claim is marked submitted here; nothing was sent to a clearinghouse or payer.'
        : submissionMethod === 'stedi'
          ? 'Claim submitted to clearinghouse successfully'
          : 'Claim marked as submitted (manual submission)',
      claim: updatedClaim,
      clearinghouse: clearinghouseResult,
      submissionMethod,
      scrubResult,
    });
  } catch (error: any) {
    logger.error('Error submitting claim', { error: error instanceof Error ? error.message : String(error) });
    safeErrorResponse(res, 500, 'Failed to submit claim', error);
  }
});

// Scrub claim without submitting (dry run)
router.post('/:id/scrub', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const practiceId = getAuthorizedPracticeId(req);
    const result = await scrubClaim(claimId, practiceId);
    res.json(result);
  } catch (error: any) {
    safeErrorResponse(res, 500, 'Failed to scrub claim', error);
  }
});

// Pre-submission compliance-risk assessment (Phase C, advisory). Composes the
// scrubber + denial predictor + documentation-vs-billed-code cross-check into
// a single audit-readiness verdict. Does NOT submit or block — informational.
router.post('/:id/compliance-risk', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const practiceId = getAuthorizedPracticeId(req);
    // Ensure the claim belongs to this practice before assessing.
    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }
    if (claim.practiceId !== practiceId) {
      return res.status(403).json({ message: 'Access denied for this claim' });
    }
    const result = await assessComplianceRisk(claimId, practiceId);
    res.json(result);
  } catch (error: any) {
    safeErrorResponse(res, 500, 'Failed to assess compliance risk', error);
  }
});

// Enter authorization number and release hold
router.patch('/:id/authorization', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const { authorizationNumber } = req.body;

    if (!authorizationNumber || typeof authorizationNumber !== 'string' || authorizationNumber.trim().length === 0) {
      return res.status(400).json({ message: 'Authorization number is required' });
    }

    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    // Security: ensure user has access to this claim's practice
    const practiceId = getAuthorizedPracticeId(req);
    if (claim.practiceId !== practiceId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Update authorization and release hold if that was the hold reason
    const updates: Record<string, any> = {
      authorizationNumber: authorizationNumber.trim(),
    };

    if (claim.status === 'held' && claim.holdReason === 'Authorization Pending') {
      updates.status = 'draft';
      updates.holdReason = null;
    }

    const updatedClaim = await storage.updateClaim(claimId, updates as any);

    logger.info('Authorization number entered', {
      claimId,
      practiceId,
      released: updates.status === 'draft',
    });

    res.json({
      success: true,
      message: updates.status === 'draft'
        ? 'Authorization entered and hold released. Claim is ready for submission.'
        : 'Authorization number saved.',
      claim: updatedClaim,
    });
  } catch (error: any) {
    safeErrorResponse(res, 500, 'Failed to update authorization', error);
  }
});

/**
 * POST /api/claims/:id/void — close a claim that was sent and should no
 * longer be worked (for example a duplicate sent in error). Admin or billing
 * only, and a reason is required. This is a status in this system only:
 * nothing is sent to the payer. See services/claimVoidService.ts for what a
 * voided claim is left out of and when voiding is refused.
 *
 * Body: { reason: string }
 */
router.post('/:id/void', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id, 10);
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 3) {
      return res.status(400).json({ message: 'A short reason is required (why is this claim being voided?).' });
    }
    if (reason.length > 500) {
      return res.status(400).json({ message: 'The reason is too long (limit 500 characters).' });
    }

    // The caller's own practice only: no practice can be named on this route.
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const claim = await storage.getClaim(claimId);
    if (!claim || claim.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    const claimAppeals = await storage.getAppealsByClaimId(claimId);
    const refusal = voidRefusalFor(claim as any, claimAppeals as any);
    if (refusal) {
      return res.status(400).json({ message: refusal.message, code: refusal.code });
    }

    const result = await voidClaim({
      claim: claim as any,
      claimAppeals: claimAppeals as any,
      practiceId,
      reason,
      userId: req.user?.claims?.sub ?? null,
    });

    try {
      await storage.createAuditLog?.({
        userId: req.user?.claims?.sub || 'unknown',
        eventType: 'update',
        eventCategory: 'claim',
        resourceType: 'claim',
        resourceId: String(claimId),
        details: { action: 'void', reason, fromStatus: result.previousStatus },
        ipAddress: req.ip || '0.0.0.0',
      });
    } catch {
      // Audit log is best-effort; never block a void on log failure.
    }

    logger.info('Claim voided', {
      claimId,
      practiceId,
      previousStatus: result.previousStatus,
      followUpsDismissed: result.followUpsDismissed,
      appealsWithdrawn: result.appealsWithdrawn.length,
      by: req.user?.claims?.sub,
    });

    res.json({
      success: true,
      message: 'Claim voided. Nothing was sent to the payer.',
      claim: result.claim,
      followUpsDismissed: result.followUpsDismissed,
      appealsWithdrawn: result.appealsWithdrawn,
    });
  } catch (error: any) {
    safeErrorResponse(res, 500, 'Failed to void claim', error);
  }
});

/**
 * POST /api/claims/:id/reopen — move a denied or rejected claim back to
 * draft so the biller can fix what was wrong (most common: missing prior
 * auth, bad modifier, wrong diagnosis) and resubmit. On the next
 * submission, build837P sends claimFrequencyCode='7' (replacement)
 * instead of '1' (original) so the payer understands this is a
 * correction, not a duplicate.
 *
 * Body: { reason: string } — free-text description of what's being fixed.
 * Logged for audit and shown on the claim detail as "Reopened: <reason>".
 */
router.post('/:id/reopen', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const reason = String(req.body?.reason ?? '').trim();
    if (!reason || reason.length < 3) {
      return res.status(400).json({
        message: 'A short reason is required (what are you fixing?).',
      });
    }

    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    const practiceId = getAuthorizedPracticeId(req);
    if (claim.practiceId !== practiceId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Only claims the payer has actually rejected/denied are eligible for
    // reopen. Draft/held claims don't need reopening; paid claims should
    // never be resubmitted this way.
    const reopenable = new Set(['denied', 'rejected']);
    if (!reopenable.has((claim.status || '') as string)) {
      return res.status(400).json({
        message: `Only denied or rejected claims can be reopened (current status: ${claim.status}).`,
      });
    }

    const prevCount = (claim as any).resubmissionCount ?? 0;
    const previousDenialReason = (claim as any).denialReason ?? null;
    const updated = await storage.updateClaim(claimId, {
      status: 'draft',
      resubmissionCount: prevCount + 1,
      lastResubmissionReason: reason,
      // Clear denial/hold state so the next submit runs through the scrubber
      // cleanly instead of re-triggering the same hold. The denial reason is
      // not lost: it goes into the timeline event below (QA 2026-11-18 —
      // reopen used to erase the only record of why the payer denied).
      denialReason: null,
      holdReason: null,
    } as any);

    await recordClaimEvent({
      claimId,
      practiceId,
      eventType: 'reopened',
      summary: `Reopened to draft for correction: ${clip(reason)}`,
      metadata: {
        reason,
        previousStatus: claim.status,
        previousDenialReason,
        resubmissionCount: prevCount + 1,
      },
      createdBy: req.user?.claims?.sub,
    });

    // The open "Denial — appeal" follow-up for this claim now points at a
    // draft with no appeal path. Reclassify it to a correction/resubmit task
    // (its action link is the claim detail, i.e. the correction draft) and
    // carry the old denial reason in its notes. Best-effort: a task-table
    // error must not undo a reopen that already happened.
    try {
      await reclassifyDenialAppealFollowUps(claimId, practiceId, {
        reason,
        previousDenialReason,
        claimNumber: (claim as any).claimNumber ?? null,
      });
    } catch (followUpError) {
      logger.error('Reopen: could not reclassify denial follow-up', {
        claimId,
        practiceId,
        error: followUpError instanceof Error ? followUpError.message : String(followUpError),
      });
    }

    try {
      await storage.createAuditLog?.({
        userId: req.user?.claims?.sub || 'unknown',
        eventType: 'update',
        eventCategory: 'claim',
        resourceType: 'claim',
        resourceId: String(claimId),
        details: {
          action: 'reopen',
          reason,
          fromStatus: claim.status,
          resubmissionCount: prevCount + 1,
        },
        ipAddress: req.ip || '0.0.0.0',
      });
    } catch {
      // Audit log is best-effort; never block a reopen on log failure.
    }

    logger.info('Claim reopened for resubmission', {
      claimId,
      practiceId,
      resubmissionCount: prevCount + 1,
    });

    res.json({
      success: true,
      message:
        'Claim moved back to draft. Update the field you\'re fixing, then click Submit. ' +
        'The next submission will go out as a replacement (837P frequency 7), not a new claim.',
      claim: updated,
    });
  } catch (error: any) {
    safeErrorResponse(res, 500, 'Failed to reopen claim', error);
  }
});

// Check claim status via clearinghouse
router.post('/:id/check-status', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const claim = await storage.getClaim(claimId);

    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    // Tenant isolation: never query the clearinghouse (with this practice's
    // own API key) on behalf of a claim that isn't ours.
    const practiceId = getAuthorizedPracticeId(req);
    if (claim.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    if (claim.status === 'draft') {
      return res.status(400).json({ message: 'Claim has not been submitted yet' });
    }

    const patient = await storage.getPatient(claim.patientId);
    const practice = await storage.getPractice(claim.practiceId);

    let insurance = null;
    if (claim.insuranceId) {
      const insurances = await storage.getInsurances();
      insurance = insurances.find((i: any) => i.id === claim.insuranceId);
    }

    const { getStediApiKeyForPractice: getKey3 } = await import('../services/stediService');
    const stediKeyInfo3 = await getKey3(getAuthorizedPracticeId(req)).catch(() => null);
    const stediApiKey = stediKeyInfo3?.apiKey || process.env.STEDI_API_KEY;

    if (!stediApiKey) {
      return res.json({
        success: true,
        message: 'Clearinghouse not configured - status check unavailable',
        claim,
        statusSource: 'local',
      });
    }

    if (!insurance || !patient) {
      return res.status(400).json({ message: 'Missing patient or insurance information' });
    }

    try {
      const stediService = await import('../services/stediService');

      const lineItems = await storage.getClaimLineItems(claimId);
      const dateOfService = lineItems[0]?.dateOfService || new Date().toISOString().split('T')[0];

      // Resolve payer ID via crosswalk for sub-plan routing
      const statusPayerRouting = await stediService.resolvePayerId(
        insurance.name || '',
        patient.insuranceProvider || null,
        // Catalog payerCode first, then the patient-level payer ID set by
        // the payer-search dropdown at intake/edit.
        insurance.payerCode || patient.insurancePayerId || null,
      );

      const statusResult = await stediService.checkClaimStatus({
        claimId: claim.claimNumber || `CLM${claim.id}`,
        payer: {
          id: statusPayerRouting.tradingPartnerId,
        },
        provider: {
          npi: practice?.npi || '',
          taxId: practice?.taxId || '',
        },
        subscriber: {
          memberId: patient.insuranceId || '',
          firstName: patient.firstName,
          lastName: patient.lastName,
          dateOfBirth: patient.dateOfBirth || '',
        },
        dateOfService,
        claimAmount: parseFloat(claim.totalAmount as any),
      }, claim.practiceId);

      let updateData: any = {
        clearinghouseStatus: statusResult.status,
        clearinghouseResponse: statusResult.raw,
      };

      if (statusResult.status === 'paid' && statusResult.paidAmount) {
        updateData.status = 'paid';
        updateData.paidAmount = statusResult.paidAmount;
        updateData.paidAt = statusResult.paidDate ? new Date(statusResult.paidDate) : new Date();
      } else if (statusResult.status === 'finalized_denied') {
        updateData.status = 'denied';
        updateData.denialReason = statusResult.denialReason || 'Claim denied by payer';
      } else if (
        statusResult.status === 'rejected' ||
        statusResult.status === 'rejected_invalid_data' ||
        statusResult.status === 'rejected_relational_error' ||
        statusResult.status === 'returned_for_correction' ||
        statusResult.status === 'error_submission'
      ) {
        updateData.status = 'rejected';
        updateData.denialReason = statusResult.denialReason || statusResult.statusCategoryValue || 'Claim rejected';
        updateData.clearinghouseStatusValue = statusResult.statusCategoryValue ?? null;
      }

      const updatedClaim = await storage.updateClaim(claimId, updateData);

      // Send claim status email when status changes to paid or denied (non-blocking)
      if (updateData.status === 'paid' || updateData.status === 'denied') {
        try {
          const practiceId = getAuthorizedPracticeId(req);
          const practice = await storage.getPractice(practiceId);
          const patient = await storage.getPatient(claim.patientId);
          const admins = await storage.getAdminsByPractice(practiceId);
          const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;

          if (admins.length > 0 && patient && practice) {
            const statusLabel = updateData.status === 'paid' ? 'Paid' : 'Denied';
            const { subject, html, text } = claimStatusUpdate({
              claimNumber: claim.claimNumber || `CLM-${claimId}`,
              patientName: `${patient.firstName} ${patient.lastName}`,
              status: statusLabel,
              billedAmount: parseFloat(claim.totalAmount as any) || 0,
              paidAmount: updateData.status === 'paid' ? parseFloat(String(statusResult.paidAmount || '0')) : undefined,
              denialReason: updateData.status === 'denied' ? (statusResult.denialReason || 'Claim denied by payer') : undefined,
              dateOfService: claim.createdAt?.toISOString().split('T')[0] || 'N/A',
              payerName: 'Insurance',
              practiceName: practice.name || 'Your Practice',
              viewClaimUrl: `${baseUrl}/claims/${claimId}`,
            });

            for (const admin of admins) {
              if (admin.email) {
                sendEmail({ to: admin.email, subject, html, text, fromName: practice.name || 'TherapyBill AI' }).catch((err) => {
                  logger.warn('Claim status email failed (non-blocking)', { error: err instanceof Error ? err.message : String(err) });
                });
              }
            }
          }
        } catch (emailErr) {
          logger.warn('Claim status notification email failed (non-blocking)', { error: emailErr instanceof Error ? emailErr.message : String(emailErr) });
        }
      }

      res.json({
        success: true,
        message: 'Claim status retrieved from clearinghouse',
        claim: updatedClaim,
        statusResult,
        statusSource: 'stedi',
      });
    } catch (stediError: any) {
      logger.error('Stedi status check failed', { error: stediError.message });
      res.json({
        success: false,
        message: 'Failed to check status with clearinghouse',
        claim,
        error: stediError.message,
        statusSource: 'error',
      });
    }
  } catch (error: any) {
    logger.error('Error checking claim status', { error: error instanceof Error ? error.message : String(error) });
    safeErrorResponse(res, 500, 'Failed to check claim status', error);
  }
});

// ==================== CLAIM STATUS UPDATES ====================

// Mark claim as paid
router.post('/:id/paid', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const { paidAmount } = req.body;

    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    if (claim.status !== 'submitted') {
      return res.status(400).json({ message: 'Only submitted claims can be marked as paid' });
    }

    const updatedClaim = await storage.updateClaim(claimId, {
      status: 'paid',
      paidAt: new Date(),
      paidAmount: paidAmount?.toString() || claim.submittedAmount || claim.totalAmount,
    });

    // Check for underpayment against contracted rates
    let underpaymentInfo = null;
    try {
      underpaymentInfo = await checkClaimUnderpayment(claimId);
    } catch (underpaymentError) {
      logger.warn('Underpayment check failed (non-blocking)', {
        claimId,
        error: underpaymentError instanceof Error ? underpaymentError.message : String(underpaymentError),
      });
    }

    // Record outcome for AI learning (non-blocking)
    try {
      const practiceId = getAuthorizedPracticeId(req);
      await recordClaimOutcome({
        claimId,
        practiceId,
        status: 'paid',
        paidAmount: paidAmount?.toString() || claim.submittedAmount || claim.totalAmount,
      });
    } catch (learningError) {
      logger.warn('AI learning record failed (non-blocking)', {
        claimId,
        error: learningError instanceof Error ? learningError.message : String(learningError),
      });
    }

    // Send claim status email to practice admins (non-blocking)
    try {
      const practiceId = getAuthorizedPracticeId(req);
      const practice = await storage.getPractice(practiceId);
      const patient = await storage.getPatient(claim.patientId);
      const admins = await storage.getAdminsByPractice(practiceId);
      const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;

      if (admins.length > 0 && patient && practice) {
        const { subject, html, text } = claimStatusUpdate({
          claimNumber: claim.claimNumber || `CLM-${claimId}`,
          patientName: `${patient.firstName} ${patient.lastName}`,
          status: 'Paid',
          billedAmount: parseFloat(claim.totalAmount as any) || 0,
          paidAmount: parseFloat(paidAmount?.toString() || claim.submittedAmount || claim.totalAmount || '0'),
          dateOfService: claim.createdAt?.toISOString().split('T')[0] || 'N/A',
          payerName: 'Insurance',
          practiceName: practice.name || 'Your Practice',
          viewClaimUrl: `${baseUrl}/claims/${claimId}`,
        });

        for (const admin of admins) {
          if (admin.email) {
            sendEmail({ to: admin.email, subject, html, text, fromName: practice.name || 'TherapyBill AI' }).catch((err) => {
              logger.warn('Claim paid email failed (non-blocking)', { error: err instanceof Error ? err.message : String(err) });
            });
          }
        }
      }
    } catch (emailErr) {
      logger.warn('Claim paid notification email failed (non-blocking)', { error: emailErr instanceof Error ? emailErr.message : String(emailErr) });
    }

    res.json({
      message: 'Claim marked as paid',
      claim: updatedClaim,
      underpayment: underpaymentInfo,
    });
  } catch (error) {
    logger.error('Error marking claim paid', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to mark claim as paid' });
  }
});

// Submit to secondary insurance
router.post('/:id/submit-secondary', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const primaryClaimId = parseInt(req.params.id);
    const practiceId = getAuthorizedPracticeId(req);

    const primaryClaim = await storage.getClaim(primaryClaimId);
    if (!primaryClaim) {
      return res.status(404).json({ message: 'Primary claim not found' });
    }

    // Verify primary claim is paid/adjudicated
    if (primaryClaim.status !== 'paid') {
      return res.status(400).json({
        message: 'Primary claim must be paid/adjudicated before submitting to secondary insurance',
      });
    }

    // Get the patient to check for secondary insurance
    const patient = await storage.getPatient(primaryClaim.patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    if (!patient.secondaryInsuranceProvider) {
      return res.status(400).json({
        message: 'Patient does not have secondary insurance on file',
      });
    }

    // Calculate remaining balance after primary payment
    const totalAmount = parseFloat(primaryClaim.totalAmount || '0');
    const primaryPaidAmount = parseFloat(primaryClaim.paidAmount || '0');
    const primaryAdjustment = totalAmount - primaryPaidAmount;
    const secondaryBilledAmount = totalAmount - primaryPaidAmount;

    if (secondaryBilledAmount <= 0) {
      return res.status(400).json({
        message: 'Primary insurance already covered the full amount. No balance for secondary.',
      });
    }

    // Copy line items from primary claim
    const primaryLineItems = await storage.getClaimLineItems(primaryClaimId);

    // Build COB (Coordination of Benefits) data
    const cobData = {
      primaryInsuranceProvider: patient.insuranceProvider,
      primaryClaimNumber: primaryClaim.claimNumber,
      primaryPaidAmount: primaryPaidAmount,
      primaryAdjustmentAmount: primaryAdjustment,
      primaryPaidAt: primaryClaim.paidAt,
      totalBilledAmount: totalAmount,
      remainingBalance: secondaryBilledAmount,
    };

    // Allocate the secondary balance across the copied line items in integer
    // cents. Rounding each line independently with toFixed(2) drifts, so the
    // lines wouldn't sum back to the claim total. We use the largest-remainder
    // method: floor each proportional share, then hand out the leftover cents
    // one at a time to the lines with the biggest fractional remainder. This
    // guarantees (a) the shares sum EXACTLY to secondaryCents and (b) no share
    // is ever negative — flooring a non-negative proportion can only round down,
    // and we only ever ADD leftover cents (a naive "remainder on the last line"
    // scheme can go negative when earlier lines round past the balance).
    const totalCents = Math.round(totalAmount * 100);
    const secondaryCents = Math.round(secondaryBilledAmount * 100);

    const shareCentsByIdx: number[] = primaryLineItems.map((item) => {
      const itemCents = Math.round(parseFloat(item.amount || '0') * 100);
      const exact = totalCents > 0 ? (itemCents * secondaryCents) / totalCents : 0;
      return Math.floor(exact);
    });
    let leftover = secondaryCents - shareCentsByIdx.reduce((a, b) => a + b, 0);
    if (leftover > 0 && primaryLineItems.length > 0) {
      // Order line indices by descending fractional remainder; the first
      // `leftover` of them each get one extra cent. leftover < line count, so
      // every line gains at most one cent.
      const byFrac = primaryLineItems
        .map((item, idx) => {
          const itemCents = Math.round(parseFloat(item.amount || '0') * 100);
          const exact = totalCents > 0 ? (itemCents * secondaryCents) / totalCents : 0;
          return { idx, frac: exact - Math.floor(exact) };
        })
        .sort((a, b) => b.frac - a.frac);
      for (let k = 0; k < leftover; k++) {
        shareCentsByIdx[byFrac[k % byFrac.length].idx] += 1;
      }
    }

    const secondaryLineItems = primaryLineItems.map((item, idx) => ({
      cptCodeId: item.cptCodeId,
      icd10CodeId: item.icd10CodeId,
      units: item.units,
      rate: item.rate,
      amount: (shareCentsByIdx[idx] / 100).toFixed(2),
      dateOfService: item.dateOfService,
      modifier: item.modifier,
      notes: item.notes ? `${item.notes} (Secondary to ${primaryClaim.claimNumber})` : `Secondary to ${primaryClaim.claimNumber}`,
    }));

    // Create the secondary claim and its line items atomically.
    const claimNumber = generateSecureClaimNumber("SEC");
    const secondaryClaim = await storage.createClaimWithLineItems(
      {
        practiceId,
        patientId: primaryClaim.patientId,
        sessionId: primaryClaim.sessionId,
        claimNumber,
        insuranceId: primaryClaim.insuranceId,
        totalAmount: secondaryBilledAmount.toFixed(2),
        submittedAmount: secondaryBilledAmount.toFixed(2),
        status: 'draft',
        billingOrder: 'secondary',
        primaryClaimId: primaryClaimId,
        primaryPaidAmount: primaryPaidAmount.toFixed(2),
        primaryAdjustmentAmount: primaryAdjustment.toFixed(2),
        cobData,
      },
      secondaryLineItems,
    );

    logger.info('Secondary claim created', {
      primaryClaimId,
      secondaryClaimId: secondaryClaim.id,
      secondaryBilledAmount,
      patientId: patient.id,
    });

    res.json({
      message: 'Secondary claim created successfully',
      claim: secondaryClaim,
      cobData,
    });
  } catch (error) {
    logger.error('Error creating secondary claim', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create secondary claim' });
  }
});

// Deny claim
router.post('/:id/deny', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const { denialReason } = req.body;
    const practiceId = getAuthorizedPracticeId(req);

    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }
    // Tenant check (added 2026-11-18): the claim id is serial, and this route
    // changed status and triggered appeal generation for whatever id it was
    // given. Same rule as /reopen.
    if (claim.practiceId !== practiceId) {
      return res.status(403).json({ message: 'Access denied' });
    }
    if (claim.status === 'voided') {
      return res.status(400).json({ message: 'This claim is voided and cannot be marked denied.', code: 'voided' });
    }

    const updatedClaim = await storage.updateClaim(claimId, {
      status: 'denied',
      denialReason: denialReason || 'No reason provided',
    });

    // Timeline: the claims row keeps only the latest denialReason (reopen
    // clears it), so the denial itself is recorded as an event.
    await recordClaimEvent({
      claimId,
      practiceId,
      eventType: 'denied',
      summary: `Denied: ${clip(denialReason || 'No reason provided')}`,
      metadata: { denialReason: denialReason || 'No reason provided', previousStatus: claim.status },
      createdBy: req.user?.claims?.sub,
    });

    // Record outcome for AI learning (non-blocking)
    try {
      await recordClaimOutcome({
        claimId,
        practiceId,
        status: 'denied',
        denialReason: denialReason || 'No reason provided',
      });
    } catch (learningError) {
      logger.warn('AI learning record failed (non-blocking)', {
        claimId,
        error: learningError instanceof Error ? learningError.message : String(learningError),
      });
    }

    // Auto-generate AI appeal
    let appealResult = null;
    try {
      const lineItems = await storage.getClaimLineItems(claimId);
      const patient = await storage.getPatient(claim.patientId);
      const practice = await storage.getPractice(practiceId);

      const cptCodes = await storage.getCptCodes();
      const icd10Codes = await storage.getIcd10Codes();

      const enrichedLineItems = lineItems.map((item: any) => ({
        ...item,
        cptCode: cptCodes.find((c: any) => c.id === item.cptCodeId),
        icd10Code: icd10Codes.find((c: any) => c.id === item.icd10CodeId),
      }));

      if (patient && practice) {
        appealResult = await appealGenerator.generateAppealWithClaude(
          { ...updatedClaim, denialReason: denialReason || 'No reason provided' },
          enrichedLineItems,
          patient,
          practice
        );

        await storage.createReimbursementOptimization({
          practiceId,
          claimId,
          originalAmount: claim.totalAmount,
          optimizedAmount: claim.totalAmount,
          improvementAmount: "0",
          ourShareAmount: "0",
          optimizationType: 'appeal',
          optimizationNotes: JSON.stringify({
            appealLetter: appealResult.appealLetter,
            denialCategory: appealResult.denialCategory,
            successProbability: appealResult.successProbability,
            suggestedActions: appealResult.suggestedActions,
            keyArguments: appealResult.keyArguments,
            generatedAt: appealResult.generatedAt,
          }),
          status: 'pending',
        });

        await storage.updateClaim(claimId, {
          aiReviewNotes: `AI Appeal Generated (${appealResult.successProbability}% success probability). Category: ${appealResult.denialCategory}`,
        });
      }
    } catch (aiError) {
      logger.error('Error generating AI appeal', { error: aiError instanceof Error ? aiError.message : String(aiError) });
    }

    // Send claim denied email to practice admins (non-blocking)
    try {
      const practice = await storage.getPractice(practiceId);
      const patient = await storage.getPatient(claim.patientId);
      const admins = await storage.getAdminsByPractice(practiceId);
      const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;

      if (admins.length > 0 && patient && practice) {
        const { subject, html, text } = claimStatusUpdate({
          claimNumber: claim.claimNumber || `CLM-${claimId}`,
          patientName: `${patient.firstName} ${patient.lastName}`,
          status: 'Denied',
          billedAmount: parseFloat(claim.totalAmount as any) || 0,
          denialReason: denialReason || 'No reason provided',
          dateOfService: claim.createdAt?.toISOString().split('T')[0] || 'N/A',
          payerName: 'Insurance',
          practiceName: practice.name || 'Your Practice',
          viewClaimUrl: `${baseUrl}/claims/${claimId}`,
        });

        for (const admin of admins) {
          if (admin.email) {
            sendEmail({ to: admin.email, subject, html, text, fromName: practice.name || 'TherapyBill AI' }).catch((err) => {
              logger.warn('Claim denied email failed (non-blocking)', { error: err instanceof Error ? err.message : String(err) });
            });
          }
        }
      }
    } catch (emailErr) {
      logger.warn('Claim denied notification email failed (non-blocking)', { error: emailErr instanceof Error ? emailErr.message : String(emailErr) });
    }

    res.json({
      message: 'Claim marked as denied',
      claim: updatedClaim,
      appealGenerated: !!appealResult,
      appeal: appealResult ? {
        denialCategory: appealResult.denialCategory,
        successProbability: appealResult.successProbability,
        suggestedActions: appealResult.suggestedActions,
      } : null,
    });
  } catch (error) {
    logger.error('Error denying claim', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to deny claim' });
  }
});

// ==================== TIMELINE ====================

/**
 * GET /api/claims/:id/events — the claim's append-only history (denials,
 * reopens, submissions, appeal milestones, internal notes), oldest first.
 * The claim detail's Status tab merges these with the row-level milestones
 * (created / paid) it already renders.
 */
router.get('/:id/events', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id, 10);
    if (!Number.isInteger(claimId) || claimId <= 0) {
      return res.status(400).json({ message: 'Invalid claim ID' });
    }
    const practiceId = getAuthorizedPracticeId(req);
    const claim = await storage.getClaim(claimId);
    if (!claim || claim.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Claim not found' });
    }
    const events = await storage.getClaimEvents(practiceId, claimId);
    res.json(events);
  } catch (error) {
    logger.error('Error fetching claim events', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch claim events' });
  }
});

// ==================== APPEALS ====================

// Get AI appeal recommendations for a claim (reimbursement_optimizations
// rows of type 'appeal'; the appeals table proper is served by
// /api/appeals?claimId=).
router.get('/:id/appeals', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    // Tenant check (added 2026-11-18): this returned appeal letters for any
    // claim id with no ownership check.
    const practiceId = getAuthorizedPracticeId(req);
    const owner = await storage.getClaim(claimId);
    if (!owner || owner.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Claim not found' });
    }
    const appeals = await storage.getClaimAppeals(claimId);

    const parsedAppeals = appeals.map((appeal: any) => {
      let notes = {};
      try {
        notes = JSON.parse(appeal.optimizationNotes || '{}');
      } catch (e) {
        notes = { raw: appeal.optimizationNotes };
      }
      return {
        ...appeal,
        parsedNotes: notes,
      };
    });

    res.json(parsedAppeals);
  } catch (error) {
    logger.error('Error fetching appeals', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch appeals' });
  }
});

/**
 * The stored appeal recommendation named in the path, if it is one of this
 * claim's. The /:id guard has tied the claim to the caller (req.claim); the
 * row is then looked up through that claim, never by its id alone. Answers
 * 404 and returns null otherwise.
 */
async function claimAppealIdOrRefuse(req: any, res: Response): Promise<number | null> {
  const claim = req.claim;
  const segment = classifyIdSegment(req.params.appealId);
  if (claim && segment.kind === 'id') {
    const rows = await storage.getClaimAppeals(claim.id);
    if (rows.some((row: any) => row.id === segment.id)) return segment.id;
  }
  res.status(404).json({ message: 'Appeal not found' });
  return null;
}

// Mark appeal as sent
router.post('/:id/appeals/:appealId/sent', isAuthenticated, async (req: any, res) => {
  try {
    const appealId = await claimAppealIdOrRefuse(req, res);
    if (appealId === null) return;
    const updated = await storage.updateAppealStatus(appealId, 'sent', new Date());

    if (!updated) {
      return res.status(404).json({ message: 'Appeal not found' });
    }

    res.json({
      message: 'Appeal marked as sent',
      appeal: updated,
    });
  } catch (error) {
    logger.error('Error updating appeal status', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update appeal status' });
  }
});

// Mark appeal as completed (won/paid)
router.post('/:id/appeals/:appealId/completed', isAuthenticated, async (req: any, res) => {
  try {
    const appealId = await claimAppealIdOrRefuse(req, res);
    if (appealId === null) return;
    const updated = await storage.updateAppealStatus(appealId, 'completed', new Date());

    if (!updated) {
      return res.status(404).json({ message: 'Appeal not found' });
    }

    res.json({
      message: 'Appeal marked as completed',
      appeal: updated,
    });
  } catch (error) {
    logger.error('Error updating appeal status', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update appeal status' });
  }
});

// Mark appeal as failed
router.post('/:id/appeals/:appealId/failed', isAuthenticated, async (req: any, res) => {
  try {
    const appealId = await claimAppealIdOrRefuse(req, res);
    if (appealId === null) return;
    const updated = await storage.updateAppealStatus(appealId, 'failed', new Date());

    if (!updated) {
      return res.status(404).json({ message: 'Appeal not found' });
    }

    res.json({
      message: 'Appeal marked as failed',
      appeal: updated,
    });
  } catch (error) {
    logger.error('Error updating appeal status', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update appeal status' });
  }
});

// Regenerate appeal for a denied claim
router.post('/:id/regenerate-appeal', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = parseInt(req.params.id);
    const practiceId = getAuthorizedPracticeId(req);

    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    if (claim.status !== 'denied') {
      return res.status(400).json({ message: 'Can only regenerate appeals for denied claims' });
    }

    const lineItems = await storage.getClaimLineItems(claimId);
    const patient = await storage.getPatient(claim.patientId);
    const practice = await storage.getPractice(practiceId);

    if (!patient || !practice) {
      return res.status(400).json({ message: 'Missing patient or practice data' });
    }

    const cptCodes = await storage.getCptCodes();
    const icd10Codes = await storage.getIcd10Codes();

    const enrichedLineItems = lineItems.map((item: any) => ({
      ...item,
      cptCode: cptCodes.find((c: any) => c.id === item.cptCodeId),
      icd10Code: icd10Codes.find((c: any) => c.id === item.icd10CodeId),
    }));

    const appealResult = await appealGenerator.generateAppeal(
      claim,
      enrichedLineItems,
      patient,
      practice
    );

    const newAppeal = await storage.createReimbursementOptimization({
      practiceId,
      claimId,
      originalAmount: claim.totalAmount,
      optimizedAmount: claim.totalAmount,
      improvementAmount: "0",
      ourShareAmount: "0",
      optimizationType: 'appeal',
      optimizationNotes: JSON.stringify({
        appealLetter: appealResult.appealLetter,
        denialCategory: appealResult.denialCategory,
        successProbability: appealResult.successProbability,
        suggestedActions: appealResult.suggestedActions,
        keyArguments: appealResult.keyArguments,
        generatedAt: appealResult.generatedAt,
      }),
      status: 'pending',
    });

    res.json({
      message: 'Appeal regenerated successfully',
      appeal: {
        id: newAppeal.id,
        ...appealResult,
      },
    });
  } catch (error) {
    logger.error('Error regenerating appeal', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to regenerate appeal' });
  }
});

// ==================== ANALYTICS ====================

// Claims by status
router.get('/analytics/by-status', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const statusData = await storage.getClaimsByStatus(practiceId);
    res.json(statusData);
  } catch (error) {
    logger.error('Error fetching claims by status', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch claims analytics' });
  }
});

// Denial reasons
router.get('/analytics/denial-reasons', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const denialData = await storage.getTopDenialReasons(practiceId);
    res.json(denialData);
  } catch (error) {
    logger.error('Error fetching denial reasons', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch denial reasons' });
  }
});

// ==================== AI DENIAL PREDICTION ====================

/**
 * @openapi
 * /api/claims/{id}/predict-denial:
 *   post:
 *     tags: [Claims]
 *     summary: Predict denial risk for a draft claim
 *     description: Uses AI to analyze a draft claim and predict the likelihood of denial, with actionable suggestions.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Denial prediction result
 *       400:
 *         description: Invalid claim ID or claim not in draft status
 *       404:
 *         description: Claim not found
 *       500:
 *         description: Server error
 */
router.post('/:id/predict-denial', isAuthenticated, async (req: any, res) => {
  try {
    const claimId = validatePositiveInt(req.params.id);
    if (claimId === null) {
      return res.status(400).json({ message: 'Invalid claim ID' });
    }

    const claim = await storage.getClaim(claimId);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    // Security: Verify user has access to this claim's practice
    const userPracticeId = req.userPracticeId;
    if (!req.isPlatformAdmin && claim.practiceId !== userPracticeId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Get line items with enriched CPT/ICD-10 data
    const lineItems = await storage.getClaimLineItems(claimId);
    const cptCodesAll = await storage.getCptCodes();
    const icd10CodesAll = await storage.getIcd10Codes();

    const enrichedLineItems = lineItems.map((item: any) => {
      const cptCode = cptCodesAll.find((c: any) => c.id === item.cptCodeId);
      const icd10Code = icd10CodesAll.find((i: any) => i.id === item.icd10CodeId);
      return {
        ...item,
        cptCode: cptCode ? { code: cptCode.code, description: cptCode.description } : null,
        icd10Code: icd10Code ? { code: icd10Code.code, description: icd10Code.description } : null,
      };
    });

    // Get SOAP note if session exists
    let soapNote = null;
    if (claim.sessionId) {
      soapNote = await storage.getSoapNoteBySession(claim.sessionId);
    }

    // Get patient
    const patient = await storage.getPatient(claim.patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    // The claim input every predictDenial caller shares: the claim's own
    // payer (not the chart's plan) and the linked session's date, which is
    // the fallback for a line item without a date of service (the claims
    // table has none). See claimDenialInputs.
    const prediction = await predictDenial(
      await buildPredictDenialClaimInput(claim as any),
      enrichedLineItems,
      soapNote ?? null,
      {
        firstName: patient.firstName,
        lastName: patient.lastName,
        dateOfBirth: patient.dateOfBirth,
        insuranceProvider: patient.insuranceProvider,
        insuranceId: patient.insuranceId,
      }
    );

    // Store prediction on the claim
    await storage.updateClaim(claimId, {
      denialPrediction: prediction as any,
    });

    // Recovery Ledger v2: high-risk flags become count-only evidence events
    // (writer no-ops for non-high risk; idempotent per claim; non-fatal).
    const { recordDenialRiskFlagged } = await import('../services/recoveryEventsService');
    await recordDenialRiskFlagged({
      practiceId: claim.practiceId!,
      claimId,
      riskLevel: (prediction as any)?.riskLevel ?? 'unknown',
      riskScore: (prediction as any)?.riskScore ?? null,
    });

    res.json(prediction);
  } catch (error) {
    logger.error('Error predicting denial', {
      error: error instanceof Error ? error.message : String(error),
    });
    safeErrorResponse(res, 500, 'Failed to predict denial risk', error);
  }
});

// ==================== BULK OPERATIONS ====================

/**
 * POST /api/claims/bulk-submit
 * Submit multiple claims in bulk. Each claim is validated independently.
 */
router.post('/bulk-submit', isAuthenticated, async (req: any, res) => {
  try {
    const { claimIds } = req.body;

    if (!Array.isArray(claimIds) || claimIds.length === 0) {
      return res.status(400).json({ message: 'claimIds must be a non-empty array' });
    }

    if (claimIds.length > 100) {
      return res.status(400).json({ message: 'Maximum 100 claims per bulk submission' });
    }

    // Validate and deduplicate IDs
    const parsedIds: number[] = [];
    for (const id of claimIds) {
      const parsed = parseInt(id, 10);
      if (isNaN(parsed) || parsed <= 0) {
        return res.status(400).json({ message: `Invalid claim ID: ${id}` });
      }
      parsedIds.push(parsed);
    }
    const uniqueIds = Array.from(new Set(parsedIds));

    const practiceId = getAuthorizedPracticeId(req);
    const results = await bulkSubmitClaims(uniqueIds, practiceId);

    const succeeded = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;

    res.json({
      message: `Bulk submission complete: ${succeeded} succeeded, ${failed} failed`,
      results,
      summary: { total: uniqueIds.length, succeeded, failed },
    });
  } catch (error) {
    safeErrorResponse(res, 500, 'Failed to process bulk claim submission', error);
  }
});

/**
 * PATCH /api/claims/bulk-status
 * Update status of multiple claims in bulk.
 */
router.patch('/bulk-status', isAuthenticated, async (req: any, res) => {
  try {
    const { claimIds, status } = req.body;

    if (!Array.isArray(claimIds) || claimIds.length === 0) {
      return res.status(400).json({ message: 'claimIds must be a non-empty array' });
    }

    if (!status || typeof status !== 'string') {
      return res.status(400).json({ message: 'status is required and must be a string' });
    }

    if (claimIds.length > 100) {
      return res.status(400).json({ message: 'Maximum 100 claims per bulk status update' });
    }

    const parsedIds: number[] = [];
    for (const id of claimIds) {
      const parsed = parseInt(id, 10);
      if (isNaN(parsed) || parsed <= 0) {
        return res.status(400).json({ message: `Invalid claim ID: ${id}` });
      }
      parsedIds.push(parsed);
    }
    const uniqueIds = Array.from(new Set(parsedIds));

    const practiceId = getAuthorizedPracticeId(req);
    const results = await bulkUpdateClaimStatus(uniqueIds, status, practiceId);

    const succeeded = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;

    res.json({
      message: `Bulk status update complete: ${succeeded} succeeded, ${failed} failed`,
      results,
      summary: { total: uniqueIds.length, succeeded, failed },
    });
  } catch (error) {
    safeErrorResponse(res, 500, 'Failed to process bulk status update', error);
  }
});

/**
 * GET /api/claims/bulk-export
 * Export claims as CSV with optional filters.
 */
router.get('/bulk-export', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);

    const filters = {
      status: req.query.status as string | undefined,
      dateFrom: req.query.dateFrom as string | undefined,
      dateTo: req.query.dateTo as string | undefined,
      payerName: req.query.payerName as string | undefined,
    };

    const csv = await bulkExportClaims(practiceId, filters);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="claims-export.csv"');
    res.send(csv);
  } catch (error) {
    safeErrorResponse(res, 500, 'Failed to export claims', error);
  }
});

export default router;
