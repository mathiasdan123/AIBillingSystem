/**
 * Insurance Routes
 *
 * Handles:
 * - /api/insurances - List all insurances
 * - /api/insurance-rates/* - Fee schedules CRUD
 * - /api/insurance/eligibility - Check eligibility
 * - /api/eligibility-alerts/* - Eligibility alerts CRUD
 * - /api/eligibility/batch-verify - Batch eligibility verification
 * - /api/patients/:patientId/plan-documents/* - Plan document upload/parse
 * - /api/patients/:patientId/plan-benefits/* - Plan benefits CRUD
 * - /api/patients/:patientId/oon-predict - Patient-specific OON prediction
 * - /api/test-plan-parser - Dev test endpoint
 * - /api/reimbursement/* - Reimbursement optimization
 * - /api/cost-estimate - Patient cost estimation
 * - /api/patient-consents - Consent CRUD
 */

import { Router, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { z } from 'zod';
// pdf-parse imported dynamically to avoid pdfjs-dist DOMMatrix crash at startup in Node.js
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { refuseDemoCatalogEdit } from '../services/demoCatalog';
import { isDemoEnvironment } from '../services/demoEnvironment';
import { callerUserId } from '../utils/callerUser';
import logger from '../services/logger';
import { StediAdapter } from '../payer-integrations/adapters/payers/StediAdapter';
import { parsePlanDocument, parsePlanDocumentFromPDF, benefitsToInsertFormat } from '../services/planDocumentParser';
import { parseInsuranceContract, saveContractRates } from '../services/insuranceCostEstimator';
import { estimatePatientCost, getQuickEstimate } from '../services/insuranceCostEstimator';
import { predictOONReimbursement, type OONPredictionInput } from '../services/oonReimbursementPredictor';
import { uploadLimiter } from '../middleware/rate-limiter';
import { createFileValidator, FileValidationContexts } from '../middleware/file-validator';
import { cache, CacheKeys, CacheTTL } from '../services/cacheService';
import { requireFinancialRole } from '../middleware/financial-access';
import { getAuthorizedPracticeId, callerPracticeOrRefuse } from '../utils/practiceScope';
import { stripImmutable } from '../utils/sanitizeUpdate';
import { MAX_FEE_SCHEDULE_ROWS } from '../services/reimbursementOptimizer';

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

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['application/pdf', 'text/plain', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only PDF, TXT, DOC, DOCX allowed.'));
    }
  }
});

const planDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['application/pdf', 'image/png', 'image/jpeg', 'image/jpg'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only PDF and images are allowed.'));
    }
  }
});

// ==================== INSURANCE CARD SCAN ====================
// POST /api/insurance-cards/scan — OCR an insurance card image with Claude
// vision. Pure extraction, no storage, no patient binding. Used by the
// intake form (where the patient doesn't yet exist) and anywhere else that
// wants quick card data extraction.
router.post('/insurance-cards/scan', isAuthenticated, async (req: any, res) => {
  try {
    const { front, back } = req.body || {};
    if (!front || typeof front !== 'string') {
      return res.status(400).json({ error: 'front (base64 or data URL) is required' });
    }
    const imageRe = /^data:image\/(jpeg|jpg|png|heic|heif|webp);base64,/i;
    if (!imageRe.test(front)) {
      return res.status(400).json({ error: 'front must be a JPEG/PNG/HEIC/HEIF/WEBP data URL' });
    }
    if (back && typeof back === 'string' && !imageRe.test(back)) {
      return res.status(400).json({ error: 'back must be a JPEG/PNG/HEIC/HEIF/WEBP data URL' });
    }
    if (front.length > 7 * 1024 * 1024) {
      return res.status(413).json({ error: 'front image too large (max ~5 MB)' });
    }
    if (back && back.length > 7 * 1024 * 1024) {
      return res.status(413).json({ error: 'back image too large (max ~5 MB)' });
    }

    const { parseInsuranceCardFromImage } = await import('../services/insuranceCardParser');
    const result = await parseInsuranceCardFromImage(front, back || null);
    if (!result.success) {
      return res.status(502).json({
        error: result.error || 'OCR failed',
        processingTimeMs: result.processingTimeMs,
      });
    }
    logger.info('Insurance card scanned (non-scoped)', {
      userId: callerUserId(req),
      confidence: result.confidence,
      processingTimeMs: result.processingTimeMs,
    });
    res.json(result);
  } catch (error) {
    logger.error('Error scanning insurance card', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to scan insurance card' });
  }
});

// ==================== INSURANCES ====================

router.get('/insurances', isAuthenticated, async (req: any, res) => {
  try {
    const insurances = await cache.wrap(
      CacheKeys.payers(),
      CacheTTL.CODE_LOOKUPS,
      () => storage.getInsurances()
    );
    res.json(insurances);
  } catch (error) {
    logger.error('Error fetching insurances', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch insurances' });
  }
});

/**
 * POST /api/insurances — add a payer to the directory.
 *
 * The catalog was seed-only: the single insert lived in seeds.ts, so a
 * practice whose payer mix included anything outside the founder's seed list
 * (a regional Blues subsidiary, an EAP, a state plan) had no way to bill it
 * without database surgery. Claim submission resolves the payer from
 * claim.insuranceId, so an unbillable payer meant an unbillable patient.
 *
 * Entries are keyed on a real clearinghouse payer ID rather than free text.
 * A directory of hand-typed names cannot route a claim — "Blue Cross Blue
 * Shield" names ~35 different companies — and the payer ID is what actually
 * reaches the 837P. Callers get one from GET /api/payer-mapping/search,
 * which queries the clearinghouse's payer registry.
 */
router.post('/insurances', isAuthenticated, requireFinancialRole, async (req: any, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const payerCode = typeof req.body?.payerCode === 'string' ? req.body.payerCode.trim() : '';

    if (!name) {
      return res.status(400).json({ message: 'Payer name is required' });
    }
    if (!payerCode) {
      return res.status(400).json({
        message:
          'A clearinghouse payer ID is required. Search for the payer so the claim can be routed to them.',
      });
    }
    if (!/^[A-Za-z0-9._-]{2,40}$/.test(payerCode)) {
      return res.status(400).json({ message: 'That payer ID does not look valid' });
    }

    // Demo environment: the shared payer list is read-only. A payer already
    // on the list is returned as it is; anything else is explained, and no
    // write is attempted.
    if (isDemoEnvironment()) {
      const listed = (await storage.getInsurances()).find((entry: any) => entry.payerCode === payerCode);
      if (listed) return res.status(200).json({ ...listed, created: false });
      if (refuseDemoCatalogEdit(res, 'payer')) return;
    }

    const { insurance, created } = await storage.findOrCreateInsurance({ name, payerCode });

    // The payer list is cached globally; a new entry must appear immediately
    // or the user who just added it will not see it in their dropdown.
    await cache.del(CacheKeys.payers());

    logger.info(created ? 'Payer added to directory' : 'Payer already in directory', {
      payerCode,
      insuranceId: insurance.id,
      by: req.user?.claims?.sub,
    });

    res.status(created ? 201 : 200).json({ ...insurance, created });
  } catch (error) {
    logger.error('Error adding payer', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to add payer' });
  }
});

// ==================== INSURANCE RATES / FEE SCHEDULES ====================
// Role-gating audit F1: contracted rates are practice financials —
// requireFinancialRole on every route (defense in depth; routes.ts also
// gates the /api/insurance-rates prefix), and every read/write is scoped to
// the caller's practice. Legacy rows with NULL practice_id are visible to
// practice 1 only (they were created when it was the only real practice —
// see insuranceRateScope in server/storage/claims.ts).

router.get('/insurance-rates', isAuthenticated, requireFinancialRole, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const { provider } = req.query;
    const rates = await storage.getInsuranceRates(provider, practiceId);
    res.json(rates);
  } catch (error) {
    logger.error('Error fetching insurance rates', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch insurance rates' });
  }
});

router.get('/insurance-rates/providers', isAuthenticated, requireFinancialRole, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const providers = await storage.getUniqueInsuranceProviders(practiceId);
    res.json(providers);
  } catch (error) {
    logger.error('Error fetching providers', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch providers' });
  }
});

router.post('/insurance-rates', isAuthenticated, requireFinancialRole, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    // New writes always carry the caller-practice's id — the client cannot
    // stamp a rate onto another practice.
    const rate = await storage.upsertInsuranceRate({ ...stripImmutable(req.body ?? {}), practiceId } as any);
    res.json(rate);
  } catch (error) {
    logger.error('Error saving insurance rate', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to save insurance rate' });
  }
});

router.delete('/insurance-rates/:id', isAuthenticated, requireFinancialRole, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    await storage.deleteInsuranceRate(parseInt(req.params.id), practiceId);
    res.json({ success: true });
  } catch (error) {
    logger.error('Error deleting insurance rate', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to delete insurance rate' });
  }
});

router.post('/insurance-rates/extract-text', uploadLimiter, isAuthenticated, requireFinancialRole, upload.single('file'), createFileValidator(FileValidationContexts.INSURANCE_CONTRACT), async (req: any, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    let text = '';
    const mimeType = req.file.mimetype;

    if (mimeType === 'application/pdf') {
      const pdfParse = await import('pdf-parse');
      const pdfData = await (pdfParse as any).default(req.file.buffer);
      text = pdfData.text;
    } else if (mimeType === 'text/plain') {
      text = req.file.buffer.toString('utf-8');
    } else if (mimeType === 'application/msword' ||
               mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      text = req.file.buffer.toString('utf-8').replace(/[^\x20-\x7E\n\r\t]/g, ' ');
    }

    text = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

    if (!text || text.length < 50) {
      return res.status(400).json({
        message: 'Could not extract sufficient text from the file. Try pasting the text directly.'
      });
    }

    res.json({ text, filename: req.file.originalname, size: req.file.size, type: mimeType });
  } catch (error) {
    logger.error('Error extracting text from file', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to extract text from file' });
  }
});

router.post('/insurance-rates/parse-contract', isAuthenticated, requireFinancialRole, async (req: any, res) => {
  try {
    const { contractText, insuranceProvider } = req.body;
    if (!contractText || !insuranceProvider) {
      return res.status(400).json({ message: 'Contract text and insurance provider are required' });
    }
    const parseResult = await parseInsuranceContract(contractText, insuranceProvider);
    res.json(parseResult);
  } catch (error) {
    logger.error('Error parsing contract', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to parse contract' });
  }
});

router.post('/insurance-rates/save-parsed', isAuthenticated, requireFinancialRole, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const result = await saveContractRates(req.body, practiceId);
    res.json(result);
  } catch (error) {
    logger.error('Error saving parsed rates', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to save parsed rates' });
  }
});

// ==================== REIMBURSEMENT OPTIMIZATION ====================

// A fee schedule is one payer's rate list. The row cap keeps one request to
// a bounded number of writes; the code and rate limits match the
// insurance_rates columns.
const feeScheduleBodySchema = z.object({
  insuranceProvider: z.string().trim().min(1).max(100),
  feeScheduleData: z
    .array(
      z.object({
        cptCode: z.string().trim().regex(/^[A-Za-z0-9]{1,10}$/),
        rate: z.number().finite().min(0).max(999999.99),
      }),
    )
    .min(1)
    .max(MAX_FEE_SCHEDULE_ROWS),
});

router.get('/reimbursement/payer-summary/:provider', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const { getPayerRatesSummary } = await import('../services/reimbursementOptimizer');
    const summary = await getPayerRatesSummary(req.params.provider, practiceId);
    res.json(summary);
  } catch (error) {
    logger.error('Error getting payer summary', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to get payer summary' });
  }
});

router.get('/reimbursement/optimal-code', isAuthenticated, async (req: any, res) => {
  try {
    const { interventionCategory, insuranceProvider } = req.query;
    if (!interventionCategory || !insuranceProvider) {
      return res.status(400).json({ message: 'interventionCategory and insuranceProvider are required' });
    }
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const { getOptimalCodeForIntervention } = await import('../services/reimbursementOptimizer');
    const result = await getOptimalCodeForIntervention(interventionCategory as string, insuranceProvider as string, practiceId);
    res.json(result);
  } catch (error) {
    logger.error('Error getting optimal code', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to get optimal code' });
  }
});

router.post('/reimbursement/optimize-session', isAuthenticated, async (req: any, res) => {
  try {
    const { sessionDurationMinutes, interventions, insuranceProvider } = req.body;
    if (!sessionDurationMinutes || !interventions || !insuranceProvider) {
      return res.status(400).json({
        message: 'sessionDurationMinutes, interventions, and insuranceProvider are required'
      });
    }
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const { optimizeSessionCodes } = await import('../services/reimbursementOptimizer');
    const result = await optimizeSessionCodes(sessionDurationMinutes, interventions, insuranceProvider, practiceId);
    res.json(result);
  } catch (error) {
    logger.error('Error optimizing session codes', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to optimize session codes' });
  }
});

router.post('/reimbursement/analyze-fee-schedule', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    if (!req.body?.feeScheduleData || !req.body?.insuranceProvider) {
      return res.status(400).json({ message: 'feeScheduleData and insuranceProvider are required' });
    }
    const parsed = feeScheduleBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message:
          `The fee schedule could not be read. Send a payer name and up to ${MAX_FEE_SCHEDULE_ROWS} rows, ` +
          'each with a procedure code and a rate of zero or more.',
        code: 'invalid_fee_schedule',
      });
    }
    const { feeScheduleData, insuranceProvider } = parsed.data;
    const { analyzeFeeSchedule } = await import('../services/reimbursementOptimizer');
    const result = await analyzeFeeSchedule(feeScheduleData, insuranceProvider, practiceId);
    res.json(result);
  } catch (error) {
    logger.error('Error analyzing fee schedule', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to analyze fee schedule' });
  }
});

router.get('/reimbursement/intervention-categories', isAuthenticated, async (req: any, res) => {
  try {
    const { OT_INTERVENTION_CATEGORIES, PAYERS_REQUIRING_DIFFERENT_CODES } = await import('../services/reimbursementOptimizer');
    res.json({
      categories: OT_INTERVENTION_CATEGORIES,
      payersRequiringDifferentCodes: PAYERS_REQUIRING_DIFFERENT_CODES
    });
  } catch (error) {
    logger.error('Error getting intervention categories', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to get intervention categories' });
  }
});

// ==================== ELIGIBILITY VERIFICATION ====================

router.post('/insurance/eligibility', isAuthenticated, async (req: any, res) => {
  try {
    const { patientId, insuranceId } = req.body;

    if (!patientId) {
      return res.status(400).json({ message: 'Patient ID is required' });
    }

    // Eligibility is checked for a patient of the caller's own practice only;
    // another practice's patient is answered like a missing one.
    const patient = await loadOwnPatient(req, patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    let insurance = null;
    if (insuranceId) {
      const insurances = await storage.getInsurances();
      insurance = insurances.find((i: any) => i.id === insuranceId);
    }

    const {
      resolveStediApiKey,
      performStediEligibilityCheck,
      generateDemoEligibility,
      ELIGIBILITY_NOT_CONFIGURED_MESSAGE,
      ELIGIBILITY_CHECK_FAILED_MESSAGE,
    } = await import('../services/eligibilityVerificationService');

    const practiceId = patient.practiceId;
    const practice = await storage.getPractice(practiceId);

    let eligibilityResult;

    if (practice?.isDemo) {
      // Demo practices keep generated data so the seeded demo stays lively.
      eligibilityResult = generateDemoEligibility(patient, insurance);
    } else {
      const stediApiKey = await resolveStediApiKey(practiceId);
      if (!stediApiKey) {
        // Real practice, no clearinghouse key: fail loudly. Never invent data.
        return res.status(503).json({ message: ELIGIBILITY_NOT_CONFIGURED_MESSAGE });
      }
      try {
        eligibilityResult = await performStediEligibilityCheck({
          patient,
          insurance,
          practice,
          stediApiKey,
        });
      } catch (stediError: any) {
        logger.error('Stedi eligibility check failed', { error: stediError.message, patientId });
        // No mock fallback: a fabricated copay/deductible would be saved and
        // shown to the front desk as payer truth. Fail honestly instead.
        return res.status(502).json({
          message: ELIGIBILITY_CHECK_FAILED_MESSAGE,
          detail: stediError.message,
        });
      }
    }

    const savedCheck = await storage.createEligibilityCheck({
      patientId: patient.id,
      insuranceId: insuranceId || null,
      status: eligibilityResult.status,
      coverageType: eligibilityResult.coverageType,
      // Stedi/EDI payers frequently omit plan dates, returning "" rather than
      // omitting the field — Postgres rejects "" for a date column outright
      // (invalid input syntax for type date), which threw here, was caught
      // as a generic failure, and surfaced to the front desk as "coverage is
      // not active" even when Stedi's actual answer was active. Empty string
      // must become null, same as the `|| null` guard already used below.
      effectiveDate: eligibilityResult.effectiveDate || null,
      terminationDate: eligibilityResult.terminationDate || null,
      copay: eligibilityResult.copay?.toString(),
      deductible: eligibilityResult.deductible?.toString(),
      deductibleMet: eligibilityResult.deductibleMet?.toString(),
      outOfPocketMax: eligibilityResult.outOfPocketMax?.toString(),
      outOfPocketMet: eligibilityResult.outOfPocketMet?.toString(),
      coinsurance: eligibilityResult.coinsurance,
      visitsAllowed: eligibilityResult.visitsAllowed,
      visitsUsed: eligibilityResult.visitsUsed,
      authRequired: eligibilityResult.authRequired,
      rawResponse: eligibilityResult,
      // Tier-separated benefits (in-network vs out-of-network) so the client
      // can lead with the tier matching the practice's network participation.
      benefitsDetail: (eligibilityResult as any).networkTiers
        ? { networkTiers: (eligibilityResult as any).networkTiers }
        : null,
      serviceTypeCodes: (eligibilityResult as any).sentServiceTypeCodes ?? null,
      returnedServiceTypeCodes: (eligibilityResult as any).returnedServiceTypeCodes ?? null,
      stcDowngraded: (eligibilityResult as any).stcDowngraded ?? false,
    } as any);

    res.json({
      success: true,
      eligibility: savedCheck,
      patient: {
        id: patient.id,
        name: `${patient.firstName} ${patient.lastName}`,
        memberId: patient.insuranceId,
        groupNumber: patient.groupNumber,
      },
      insurance: insurance ? { id: insurance.id, name: insurance.name } : null,
    });
  } catch (error: any) {
    // Drizzle's thrown Error carries only "Failed query: <sql> params: <...>";
    // the actual Postgres complaint (e.g. `invalid input syntax for type
    // integer: "0.5"`) sits on error.cause and is lost unless pulled out
    // explicitly. On 2026-08-06 that gap turned a one-line diagnosis into a
    // hunt through information_schema for a schema drift that didn't exist.
    const cause = (error as any)?.cause;
    logger.error('Error checking eligibility', {
      error: error instanceof Error ? error.message : String(error),
      causeMessage: cause?.message,
      causeCode: cause?.code,
      causeDetail: cause?.detail,
      causeColumn: cause?.column,
    });
    res.status(500).json({ message: 'Failed to check eligibility' });
  }
});

// ==================== DETAILED BENEFITS VERIFICATION ====================

router.post('/insurance/detailed-benefits', isAuthenticated, async (req: any, res) => {
  try {
    const { patientId } = req.body;

    if (!patientId) {
      return res.status(400).json({ message: 'Patient ID is required' });
    }

    // Benefits are read for a patient of the caller's own practice only;
    // another practice's patient is answered like a missing one.
    const patient = await loadOwnPatient(req, patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    const practiceId = patient.practiceId;

    const { getDetailedBenefits } = await import('../services/stediService');
    const benefits = await getDetailedBenefits(patient.id, practiceId);

    // Store the result in eligibility_checks with benefitsDetail
    const savedCheck = await storage.createEligibilityCheck({
      patientId: patient.id,
      practiceId,
      insuranceId: null,
      status: benefits.planStatus,
      coverageType: benefits.planType || null,
      effectiveDate: benefits.effectiveDate || null,
      terminationDate: benefits.terminationDate || null,
      copay: benefits.copay?.toString() || null,
      deductible: benefits.deductible?.individual?.toString() || null,
      deductibleMet: benefits.deductible?.individualMet?.toString() || null,
      outOfPocketMax: benefits.outOfPocketMax?.individual?.toString() || null,
      outOfPocketMet: benefits.outOfPocketMax?.individualMet?.toString() || null,
      coinsurance: benefits.coinsurance != null ? Math.round(benefits.coinsurance) : null,
      visitsAllowed: benefits.therapyVisits?.combined?.allowed || benefits.therapyVisits?.ot?.allowed || null,
      visitsUsed: benefits.therapyVisits?.combined?.used || benefits.therapyVisits?.ot?.used || null,
      authRequired: benefits.authRequired,
      rawResponse: benefits,
      benefitsDetail: benefits,
    });

    res.json({
      success: true,
      benefits,
      eligibilityCheck: savedCheck,
      patient: {
        id: patient.id,
        name: `${patient.firstName} ${patient.lastName}`,
        insurance: patient.insuranceProvider,
        memberId: patient.insuranceId,
        groupNumber: patient.groupNumber,
      },
    });
  } catch (error: any) {
    logger.error('Error getting detailed benefits', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to get detailed benefits' });
  }
});

// ==================== ELIGIBILITY ALERTS ====================

router.get('/eligibility-alerts', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const filters = {
      status: req.query.status as string | undefined,
      severity: req.query.severity as string | undefined,
      alertType: req.query.alertType as string | undefined,
      patientId: req.query.patientId ? parseInt(req.query.patientId as string) : undefined,
      limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
    };
    const alerts = await storage.getEligibilityAlerts(practiceId, filters);
    res.json(alerts);
  } catch (error) {
    logger.error('Error fetching eligibility alerts', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch eligibility alerts' });
  }
});

router.get('/eligibility-alerts/stats', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const stats = await storage.getEligibilityAlertStats(practiceId);
    res.json(stats);
  } catch (error) {
    logger.error('Error fetching eligibility alert stats', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch eligibility alert stats' });
  }
});

router.get('/eligibility-alerts/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const alert = await storage.getEligibilityAlert(id);
    if (!alert) return res.status(404).json({ message: 'Alert not found' });
    res.json(alert);
  } catch (error) {
    logger.error('Error fetching eligibility alert', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch eligibility alert' });
  }
});

router.post('/eligibility-alerts', isAuthenticated, async (req: any, res) => {
  try {
    const alert = await storage.createEligibilityAlert(req.body);
    res.status(201).json(alert);
  } catch (error) {
    logger.error('Error creating eligibility alert', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create eligibility alert' });
  }
});

router.patch('/eligibility-alerts/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const alert = await storage.updateEligibilityAlert(id, req.body);
    if (!alert) return res.status(404).json({ message: 'Alert not found' });
    res.json(alert);
  } catch (error) {
    logger.error('Error updating eligibility alert', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update eligibility alert' });
  }
});

router.post('/eligibility-alerts/:id/acknowledge', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const userId = callerUserId(req);
    if (!userId) return res.status(401).json({ message: 'User not authenticated' });
    const alert = await storage.acknowledgeEligibilityAlert(id, userId);
    if (!alert) return res.status(404).json({ message: 'Alert not found' });
    res.json(alert);
  } catch (error) {
    logger.error('Error acknowledging eligibility alert', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to acknowledge eligibility alert' });
  }
});

router.post('/eligibility-alerts/:id/resolve', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const userId = callerUserId(req);
    if (!userId) return res.status(401).json({ message: 'User not authenticated' });
    const { notes } = req.body;
    const alert = await storage.resolveEligibilityAlert(id, userId, notes);
    if (!alert) return res.status(404).json({ message: 'Alert not found' });
    res.json(alert);
  } catch (error) {
    logger.error('Error resolving eligibility alert', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to resolve eligibility alert' });
  }
});

router.post('/eligibility-alerts/:id/dismiss', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const userId = callerUserId(req);
    if (!userId) return res.status(401).json({ message: 'User not authenticated' });
    const { notes } = req.body;
    const alert = await storage.dismissEligibilityAlert(id, userId, notes);
    if (!alert) return res.status(404).json({ message: 'Alert not found' });
    res.json(alert);
  } catch (error) {
    logger.error('Error dismissing eligibility alert', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to dismiss eligibility alert' });
  }
});

// Batch eligibility verification for upcoming appointments
router.post('/eligibility/batch-verify', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const hoursAhead = parseInt(req.body.hoursAhead) || 24;

    const {
      resolveStediApiKey,
      performStediEligibilityCheck,
      generateDemoEligibility,
      ELIGIBILITY_NOT_CONFIGURED_MESSAGE,
    } = await import('../services/eligibilityVerificationService');

    const practice = await storage.getPractice(practiceId);
    const isDemo = !!practice?.isDemo;
    const stediApiKey = isDemo ? null : await resolveStediApiKey(practiceId);
    if (!isDemo && !stediApiKey) {
      // Real practice, no clearinghouse key: refuse the whole batch rather
      // than fabricating checks and alerts for every upcoming appointment.
      return res.status(503).json({ message: ELIGIBILITY_NOT_CONFIGURED_MESSAGE });
    }

    const appointmentsToCheck = await storage.getAppointmentsNeedingEligibilityCheck(practiceId, hoursAhead);
    const results = [];
    const alertsToCreate = [];
    const allInsurances = await storage.getInsurances();

    for (const appointment of appointmentsToCheck) {
      if (!appointment.patientId) continue;

      const patient = await storage.getPatient(appointment.patientId);
      if (!patient?.insuranceId && !patient?.insuranceProvider) continue;

      const insurance = patient.insuranceProvider
        ? allInsurances.find((i: any) => i.name.toLowerCase() === patient.insuranceProvider?.toLowerCase())
        : null;

      let eligibilityResult;
      if (isDemo) {
        eligibilityResult = generateDemoEligibility(patient, insurance);
      } else {
        try {
          eligibilityResult = await performStediEligibilityCheck({
            patient,
            insurance,
            practice,
            stediApiKey: stediApiKey!,
          });
        } catch (err: any) {
          // Per-patient failure: report it, persist nothing, create no alerts.
          logger.error('Batch eligibility check failed for patient', {
            patientId: patient.id, error: err?.message,
          });
          results.push({
            appointmentId: appointment.id,
            patientId: patient.id,
            patientName: `${patient.firstName} ${patient.lastName}`,
            status: 'error',
            error: err?.message ?? 'Eligibility check failed',
          });
          continue;
        }
      }

      const savedCheck = await storage.createEligibilityCheck({
        patientId: patient.id,
        insuranceId: insurance?.id || null,
        status: eligibilityResult.status,
        coverageType: eligibilityResult.coverageType,
        effectiveDate: eligibilityResult.effectiveDate || null,
        terminationDate: eligibilityResult.terminationDate || null,
        copay: eligibilityResult.copay?.toString(),
        deductible: eligibilityResult.deductible?.toString(),
        deductibleMet: eligibilityResult.deductibleMet?.toString(),
        outOfPocketMax: eligibilityResult.outOfPocketMax?.toString(),
        outOfPocketMet: eligibilityResult.outOfPocketMet?.toString(),
        coinsurance: eligibilityResult.coinsurance,
        visitsAllowed: eligibilityResult.visitsAllowed,
        visitsUsed: eligibilityResult.visitsUsed,
        authRequired: eligibilityResult.authRequired,
        rawResponse: eligibilityResult,
        benefitsDetail: (eligibilityResult as any).networkTiers
          ? { networkTiers: (eligibilityResult as any).networkTiers }
          : null,
      });

      if (eligibilityResult.status === 'inactive') {
        alertsToCreate.push({
          patientId: patient.id, practiceId,
          appointmentId: appointment.id,
          alertType: 'coverage_inactive', severity: 'critical',
          title: 'Coverage Inactive',
          message: `${patient.firstName} ${patient.lastName}'s insurance coverage is inactive. Appointment on ${new Date(appointment.startTime).toLocaleDateString()}.`,
          currentStatus: eligibilityResult,
        });
      } else if (eligibilityResult.authRequired) {
        alertsToCreate.push({
          patientId: patient.id, practiceId,
          appointmentId: appointment.id,
          alertType: 'auth_required', severity: 'warning',
          title: 'Authorization Required',
          message: `Prior authorization may be required for ${patient.firstName} ${patient.lastName}'s appointment on ${new Date(appointment.startTime).toLocaleDateString()}.`,
          currentStatus: eligibilityResult,
        });
      } else if (eligibilityResult.deductibleMet === 0) {
        alertsToCreate.push({
          patientId: patient.id, practiceId,
          appointmentId: appointment.id,
          alertType: 'deductible_not_met', severity: 'info',
          title: 'Deductible Not Met',
          message: `${patient.firstName} ${patient.lastName} has not met their deductible ($${eligibilityResult.deductible}). Patient responsibility may be higher.`,
          currentStatus: eligibilityResult,
        });
      } else if (eligibilityResult.copay && Number(eligibilityResult.copay) >= 50) {
        alertsToCreate.push({
          patientId: patient.id, practiceId,
          appointmentId: appointment.id,
          alertType: 'high_copay', severity: 'info',
          title: 'High Copay',
          message: `${patient.firstName} ${patient.lastName} has a $${eligibilityResult.copay} copay for this visit.`,
          currentStatus: eligibilityResult,
        });
      }

      results.push({
        appointmentId: appointment.id, patientId: patient.id,
        patientName: `${patient.firstName} ${patient.lastName}`,
        eligibility: savedCheck, status: eligibilityResult.status,
      });
    }

    if (alertsToCreate.length > 0) {
      await storage.createEligibilityAlertsBatch(alertsToCreate);
    }

    res.json({ verified: results.length, alertsCreated: alertsToCreate.length, results });
  } catch (error) {
    logger.error('Error in batch eligibility verification', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to perform batch eligibility verification' });
  }
});

// ==================== PLAN DOCUMENTS & BENEFITS ====================

router.post('/test-plan-parser', isAuthenticated, isAdmin, async (req: any, res) => {
  try {
    const { documentText } = req.body;
    if (!documentText) return res.status(400).json({ error: 'documentText required' });
    const result = await parsePlanDocument(documentText, 'sbc');
    res.json(result);
  } catch (error) {
    logger.error('Test parser error', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Parser test failed' });
  }
});

router.post('/patients/:patientId/plan-documents/public', uploadLimiter, planDocUpload.single('document'), createFileValidator(FileValidationContexts.PLAN_DOCUMENT), async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.patientId);
    const portalToken = req.headers['x-portal-token'] || req.body.portalToken;

    if (!portalToken) return res.status(401).json({ error: 'Portal token required' });

    const patient = await storage.getPatient(patientId);
    if (!patient) return res.status(404).json({ error: 'Patient not found' });

    const portalAccess = await storage.getPatientPortalByToken(portalToken);
    if (!portalAccess || portalAccess.patientId !== patientId) {
      logger.warn('Invalid portal token for plan document upload', {
        patientId,
        providedToken: typeof portalToken === 'string' ? portalToken.substring(0, 8) + '...' : 'invalid',
      });
      return res.status(403).json({ error: 'Invalid portal token' });
    }

    if (new Date(portalAccess.portalTokenExpiresAt) < new Date()) {
      return res.status(403).json({ error: 'Portal token expired' });
    }

    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const { documentType = 'sbc', consentGiven = 'false' } = req.body;
    if (consentGiven !== 'true') {
      return res.status(400).json({ error: 'Patient consent is required to process document' });
    }

    const document = await storage.createPlanDocument({
      patientId, practiceId: patient.practiceId, documentType,
      fileName: req.file.originalname, fileUrl: 'patient-upload',
      fileSize: req.file.size, mimeType: req.file.mimetype,
      status: 'processing', patientConsentGiven: true,
      consentDate: new Date(), consentMethod: 'portal',
      uploadedBy: null
    });

    let parseResult;
    if (req.file.mimetype === 'application/pdf') {
      const base64Content = req.file.buffer.toString('base64');
      parseResult = await parsePlanDocumentFromPDF(base64Content, documentType as any);
    } else {
      parseResult = { success: false, error: 'Image documents require manual review', documentType, processingTimeMs: 0 };
    }

    if (parseResult.success && parseResult.benefits) {
      await storage.deactivatePlanBenefits(patientId);
      const benefitsData = benefitsToInsertFormat(parseResult.benefits, patientId, patient.practiceId, document.id);
      await storage.createPlanBenefits(benefitsData as any);
      await storage.updatePlanDocument(document.id, { status: 'completed', parsedAt: new Date() });
      res.json({ success: true, message: 'Document uploaded and benefits extracted successfully', documentId: document.id, extractionConfidence: parseResult.benefits.extractionConfidence });
    } else {
      await storage.updatePlanDocument(document.id, { status: 'pending', parseError: parseResult.error || 'Needs manual review' });
      res.json({ success: true, message: 'Document uploaded. Benefits will be reviewed by staff.', documentId: document.id, needsReview: true });
    }
  } catch (error) {
    logger.error('Error in public document upload', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to process document' });
  }
});

router.post('/patients/:patientId/plan-documents', uploadLimiter, isAuthenticated, planDocUpload.single('document'), createFileValidator(FileValidationContexts.PLAN_DOCUMENT), async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    const user = await storage.getUser(userId);
    const patientId = parseInt(req.params.patientId);

    if (!user?.practiceId) return res.status(400).json({ error: 'User not associated with a practice' });
    if (!['admin', 'billing', 'therapist'].includes(user.role || '')) {
      return res.status(403).json({ error: 'Staff members can upload plan documents' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const { documentType = 'sbc', consentGiven = 'false' } = req.body;

    const document = await storage.createPlanDocument({
      patientId, practiceId: user.practiceId, documentType,
      fileName: req.file.originalname, fileUrl: 'processing',
      fileSize: req.file.size, mimeType: req.file.mimetype,
      status: 'processing', patientConsentGiven: consentGiven === 'true',
      consentDate: consentGiven === 'true' ? new Date() : null,
      consentMethod: 'portal', uploadedBy: userId
    });

    let parseResult;
    if (req.file.mimetype === 'application/pdf') {
      const base64Content = req.file.buffer.toString('base64');
      parseResult = await parsePlanDocumentFromPDF(base64Content, documentType as any);
    } else {
      const textContent = `Image document: ${req.file.originalname}`;
      parseResult = await parsePlanDocument(textContent, documentType as any);
    }

    if (parseResult.success && parseResult.benefits) {
      await storage.deactivatePlanBenefits(patientId);
      const benefitsData = benefitsToInsertFormat(parseResult.benefits, patientId, user.practiceId, document.id);
      const benefits = await storage.createPlanBenefits(benefitsData as any);
      await storage.updatePlanDocument(document.id, { status: 'completed', parsedAt: new Date() });
      res.json({ success: true, document, benefits, parseResult: { extractionConfidence: parseResult.benefits.extractionConfidence, processingTimeMs: parseResult.processingTimeMs } });
    } else {
      await storage.updatePlanDocument(document.id, { status: 'failed', parseError: parseResult.error });
      res.status(422).json({ success: false, error: parseResult.error || 'Failed to parse document', document });
    }
  } catch (error) {
    logger.error('Error uploading plan document', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to upload and parse document' });
  }
});

router.get('/patients/:patientId/plan-documents', isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    const user = await storage.getUser(userId);
    const patientId = parseInt(req.params.patientId);
    if (!user?.practiceId) return res.status(400).json({ error: 'User not associated with a practice' });
    if (user.role !== 'admin') return res.status(403).json({ error: 'Only administrators can view plan documents' });
    // Tenant isolation: an admin at another practice must not reach this
    // patient's plan documents by guessing a sequential patientId.
    const patient = await storage.getPatient(patientId);
    if (!patient || patient.practiceId !== user.practiceId) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    const documents = await storage.getPlanDocuments(patientId);
    res.json({ success: true, documents });
  } catch (error) {
    logger.error('Error fetching plan documents', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to fetch plan documents' });
  }
});

router.get('/patients/:patientId/plan-benefits', isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    const user = await storage.getUser(userId);
    const patientId = parseInt(req.params.patientId);
    if (!user?.practiceId) return res.status(400).json({ error: 'User not associated with a practice' });
    if (user.role !== 'admin') return res.status(403).json({ error: 'Only administrators can view plan benefits' });
    // Tenant isolation: an admin at another practice must not reach this
    // patient's plan benefits by guessing a sequential patientId.
    const patient = await storage.getPatient(patientId);
    if (!patient || patient.practiceId !== user.practiceId) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    const benefits = await storage.getPatientPlanBenefits(patientId);
    if (!benefits) {
      return res.json({ success: true, benefits: null, message: 'No plan benefits found. Upload a plan document to extract benefits.' });
    }
    res.json({ success: true, benefits });
  } catch (error) {
    logger.error('Error fetching plan benefits', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to fetch plan benefits' });
  }
});

router.post('/patients/:patientId/plan-benefits/:benefitsId/verify', isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    const user = await storage.getUser(userId);
    const patientId = parseInt(req.params.patientId);
    const benefitsId = parseInt(req.params.benefitsId);
    if (!user?.practiceId) return res.status(400).json({ error: 'User not associated with a practice' });
    if (user.role !== 'admin') return res.status(403).json({ error: 'Only administrators can verify benefits' });
    // Tenant isolation: an admin at another practice must not verify this
    // patient's benefits by guessing sequential patientId/benefitsId values.
    const patient = await storage.getPatient(patientId);
    if (!patient || patient.practiceId !== user.practiceId) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    const existingBenefits = await storage.getAllPatientPlanBenefits(patientId);
    if (!existingBenefits.some((b: any) => b.id === benefitsId)) {
      return res.status(404).json({ error: 'Plan benefits record not found for this patient' });
    }
    const verified = await storage.verifyPlanBenefits(benefitsId, userId);
    res.json({ success: true, benefits: verified });
  } catch (error) {
    logger.error('Error verifying plan benefits', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to verify plan benefits' });
  }
});

router.patch('/patients/:patientId/plan-benefits/:benefitsId', isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    const user = await storage.getUser(userId);
    const patientId = parseInt(req.params.patientId);
    const benefitsId = parseInt(req.params.benefitsId);
    if (!user?.practiceId) return res.status(400).json({ error: 'User not associated with a practice' });
    if (user.role !== 'admin') return res.status(403).json({ error: 'Only administrators can update benefits' });
    // Tenant isolation: an admin at another practice must not update this
    // patient's benefits by guessing sequential patientId/benefitsId values.
    const patient = await storage.getPatient(patientId);
    if (!patient || patient.practiceId !== user.practiceId) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    const existingBenefits = await storage.getAllPatientPlanBenefits(patientId);
    if (!existingBenefits.some((b: any) => b.id === benefitsId)) {
      return res.status(404).json({ error: 'Plan benefits record not found for this patient' });
    }
    const changes: Record<string, any> = stripImmutable(req.body ?? {});
    // A source document must be one of this patient's own; a foreign or
    // missing document answers the same way.
    if (changes.documentId != null) {
      const docId = Number(changes.documentId);
      const doc = Number.isInteger(docId) && docId > 0 ? await storage.getPlanDocument(docId) : undefined;
      if (!doc || doc.patientId !== patientId) {
        return res.status(404).json({ error: 'Plan document not found for this patient' });
      }
      changes.documentId = docId;
    }
    const updated = await storage.updatePlanBenefits(benefitsId, changes);
    res.json({ success: true, benefits: updated });
  } catch (error) {
    logger.error('Error updating plan benefits', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to update plan benefits' });
  }
});

router.post('/patients/:patientId/oon-predict', isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    const user = await storage.getUser(userId);
    const patientId = parseInt(req.params.patientId);
    if (!user?.practiceId) return res.status(400).json({ error: 'User not associated with a practice' });
    if (user.role !== 'admin') return res.status(403).json({ error: 'Only administrators can access OON predictions' });

    const { cptCode, billedAmount } = req.body;
    if (!cptCode || !billedAmount) return res.status(400).json({ error: 'cptCode and billedAmount are required' });

    const patient = await storage.getPatient(patientId);
    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    // Tenant isolation: an admin at another practice must not run OON
    // predictions against this patient by guessing a sequential patientId.
    if (patient.practiceId !== user.practiceId) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    const benefits = await storage.getPatientPlanBenefits(patientId);

    const predictionInput: OONPredictionInput = {
      cptCode,
      insuranceProvider: benefits?.insuranceProvider || patient.insuranceProvider || 'Unknown',
      zipCode: patient.address?.match(/\b(\d{5})(?:-\d{4})?\b/)?.[1] || '00000',
      billedAmount: parseFloat(billedAmount),
      planType: (benefits?.planType as "unknown" | "PPO" | "HMO" | "POS" | "EPO" | "HDHP" | undefined) || undefined,
      deductibleMet: benefits?.oonDeductibleMet ? parseFloat(benefits.oonDeductibleMet) > 0 : undefined,
      deductibleRemaining: benefits?.oonDeductibleMet && benefits?.oonDeductibleIndividual
        ? parseFloat(benefits.oonDeductibleIndividual) - parseFloat(benefits.oonDeductibleMet)
        : undefined,
      coinsuranceOverride: benefits?.oonCoinsurancePercent ? parseFloat(benefits.oonCoinsurancePercent) : undefined
    };

    const prediction = predictOONReimbursement(predictionInput);

    const enhancedPrediction = {
      ...prediction,
      dataSource: benefits ? 'patient_plan' : 'estimate',
      planBenefits: benefits ? {
        oonDeductible: benefits.oonDeductibleIndividual,
        oonDeductibleMet: benefits.oonDeductibleMet,
        oonCoinsurance: benefits.oonCoinsurancePercent,
        oonOutOfPocketMax: benefits.oonOutOfPocketMax,
        allowedAmountMethod: benefits.allowedAmountMethod,
        allowedAmountPercent: benefits.allowedAmountPercent,
        mentalHealthVisitLimit: benefits.mentalHealthVisitLimit,
        verified: !!benefits.verifiedAt
      } : null
    };

    res.json({ success: true, prediction: enhancedPrediction, hasPatientPlanData: !!benefits, timestamp: new Date().toISOString() });
  } catch (error) {
    logger.error('Error predicting OON with patient data', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to generate prediction' });
  }
});

// ==================== PATIENT CONSENTS ====================

/** A positive whole-number id from a route or body value; null for anything else. */
function parseRecordId(value: unknown): number | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^[1-9]\d{0,9}$/.test(text)) return null;
  const id = Number(text);
  return id <= 2147483647 ? id : null;
}

/**
 * The patient with this id when it belongs to the caller's practice, else
 * undefined -- for a missing id and for another practice's patient alike.
 */
async function loadOwnPatient(req: any, rawId: unknown) {
  const id = parseRecordId(rawId);
  if (id === null || !req.userPracticeId) return undefined;
  const patient = await storage.getPatient(id);
  if (!patient || patient.practiceId !== req.userPracticeId) return undefined;
  return patient;
}

/** The fields of a consent a client may supply. Everything else is set here. */
const CONSENT_BODY_FIELDS = [
  'consentType', 'purposeOfDisclosure', 'informationToBeDisclosed', 'recipientOfInformation',
  'expirationDate', 'signatureType', 'signatureName', 'signerRelationship', 'signerName',
  'signatureData', 'consentVersion', 'witnessName', 'notes',
] as const;

router.post('/patient-consents', isAuthenticated, async (req: any, res) => {
  try {
    // A consent is recorded for a patient of the caller's own practice, and
    // is filed under that patient's practice whatever the request names.
    const patient = await loadOwnPatient(req, req.body?.patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    const supplied: Record<string, any> = {};
    for (const field of CONSENT_BODY_FIELDS) {
      if (req.body[field] !== undefined) supplied[field] = req.body[field];
    }
    const consent = await storage.createPatientConsent({
      ...supplied,
      patientId: patient.id,
      practiceId: patient.practiceId,
      signatureDate: new Date(),
      effectiveDate: new Date().toISOString().split('T')[0],
      signatureIpAddress: req.ip || req.connection.remoteAddress,
    } as any);
    res.json(consent);
  } catch (error) {
    logger.error('Error creating consent', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create consent' });
  }
});

router.post('/patient-consents/:id/revoke', isAuthenticated, async (req: any, res) => {
  try {
    // A consent is revoked only by its own practice; another practice's
    // consent is answered exactly like one that does not exist.
    // Loaded here rather than at the top of the file: this is the only
    // route in the file that reads a consent by id.
    const { getPatientConsentById } = await import('../storage/patients');
    const consentId = parseRecordId(req.params.id);
    const existing = consentId === null ? undefined : await getPatientConsentById(consentId);
    if (!existing || !req.userPracticeId || existing.practiceId !== req.userPracticeId) {
      return res.status(404).json({ message: 'Consent not found' });
    }
    const { reason } = req.body ?? {};
    const userId = req.user?.claims?.sub || 'unknown';
    const consent = await storage.revokeConsent(existing.id, userId, reason);
    res.json(consent);
  } catch (error) {
    logger.error('Error revoking consent', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to revoke consent' });
  }
});

// ==================== PATIENT COST ESTIMATION ====================

router.post('/cost-estimate', isAuthenticated, async (req: any, res) => {
  try {
    const { patientId, cptCodes, sessionRate } = req.body;
    if (!patientId || !cptCodes || cptCodes.length === 0) {
      return res.status(400).json({ message: 'Patient ID and CPT codes are required' });
    }
    // The estimate is built from the patient's record, so the patient must
    // belong to the caller's practice.
    const patient = await loadOwnPatient(req, patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    const estimate = await estimatePatientCost(patient.id, cptCodes, sessionRate || 300);
    res.json(estimate);
  } catch (error) {
    logger.error('Error estimating cost', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to estimate cost' });
  }
});

router.get('/cost-estimate/quick', isAuthenticated, async (req: any, res) => {
  try {
    const { insurance, duration, sessionRate } = req.query;
    if (!insurance) return res.status(400).json({ message: 'Insurance provider name is required' });
    const practiceId = getAuthorizedPracticeId(req);
    const estimate = await getQuickEstimate(practiceId, insurance, parseInt(duration) || 45, parseInt(sessionRate) || 300);
    res.json(estimate);
  } catch (error) {
    logger.error('Error getting quick estimate', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to get estimate' });
  }
});

export default router;
