/**
 * AI Routes
 *
 * Handles:
 * - /api/estimate-reimbursement - AI-enhanced reimbursement estimation
 * - /api/upload-reimbursement-data - Upload historical reimbursement data
 * - /api/reimbursement-insights/:provider/:code - AI prediction insights
 * - /api/export-training-data - Export ML training data
 * - /api/oon-predict - OON reimbursement prediction (single)
 * - /api/oon-predict/batch - OON reimbursement prediction (batch)
 * - /api/oon-predict/payers - Supported payers list
 * - /api/oon-predict/cpt-codes - Supported CPT codes
 * - /api/oon-estimate - Quick patient-facing OON estimate
 * - /api/claim-outcomes - Record/get claim outcomes for ML
 * - /api/ai/generate-soap-billing - AI SOAP note + billing generation
 * - /api/voice/* - Voice transcription
 * - /api/session-recorder/* - Session recording + transcription
 * - /api/tts/* - Text-to-speech (ElevenLabs)
 */

import { Router, type Response, type NextFunction } from 'express';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { callerUserId } from '../utils/callerUser';
import logger from '../services/logger';
import { normalizeActivityAssessments, deriveGlobalAssessment } from '../utils/soapAssessment';
import AIReimbursementPredictor from '../aiReimbursementPredictor';
import { generateSoapNoteAndBilling } from '../services/aiSoapBillingService';
import { transcribeAudioBase64, isVoiceTranscriptionAvailable } from '../services/voiceService';
import { processSessionRecording, processTranscriptionText } from '../services/sessionRecorderService';
import { predictOONReimbursement, predictMultipleOON, getSupportedPayers, getSupportedCPTCodes, type OONPredictionInput } from '../services/oonReimbursementPredictor';
import { textToSpeech, isTextToSpeechAvailable, getAvailableVoices, soapNoteToSpeech, appealLetterToSpeech, VOICE_PRESETS } from '../services/textToSpeechService';
import { uploadLimiter, exportLimiter } from '../middleware/rate-limiter';

const router = Router();

// Initialize AI predictor
const reimbursementPredictor = new AIReimbursementPredictor();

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

// Enhanced reimbursement estimation with AI predictions (admin/billing only)
router.post('/estimate-reimbursement', isAuthenticated, isAdminOrBilling, async (req, res) => {
  try {
    const { insuranceProvider, cptCodes, sessionCount, deductibleMet, planType, region, patientAge } = req.body;

    if (!insuranceProvider || !cptCodes || !Array.isArray(cptCodes)) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const predictions = reimbursementPredictor.predictMultipleCodes(
      insuranceProvider,
      cptCodes,
      {
        insuranceProvider,
        practiceCharge: 150,
        deductibleMet: deductibleMet || false,
        planType: planType || 'PPO',
        region: region || 'National',
        patientAge: patientAge || 35,
        sessionType: 'follow-up'
      }
    );

    const estimates = cptCodes.map((cptCode: string) => {
      const prediction = predictions[cptCode];
      const practiceCharge = 150;
      const insuranceReimbursement = prediction.predictedReimbursement;
      const patientResponsibility = Math.max(0, practiceCharge - insuranceReimbursement);

      return {
        cptCode,
        practiceCharge,
        insuranceReimbursement,
        patientResponsibility,
        confidence: prediction.confidenceScore,
        dataPoints: prediction.dataPoints,
        trends: prediction.trends,
        recommendations: prediction.recommendations
      };
    });

    res.json({
      estimates,
      totalSessions: sessionCount || 1,
      insuranceProvider,
      metadata: {
        predictionAccuracy: 'AI-enhanced estimates',
        lastUpdated: new Date().toISOString()
      }
    });
  } catch (error) {
    logger.error('Error estimating reimbursement', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to estimate reimbursement' });
  }
});

// Upload historical reimbursement data (admin/billing only)
router.post('/upload-reimbursement-data', uploadLimiter, isAuthenticated, isAdminOrBilling, async (req, res) => {
  try {
    const { records } = req.body;

    if (!Array.isArray(records)) {
      return res.status(400).json({ error: 'Records must be an array' });
    }

    const validRecords = records.filter(record =>
      record.insuranceProvider &&
      record.cptCode &&
      typeof record.practiceCharge === 'number' &&
      typeof record.insuranceReimbursement === 'number' &&
      record.dateOfService
    );

    if (validRecords.length === 0) {
      return res.status(400).json({ error: 'No valid records found' });
    }

    reimbursementPredictor.importHistoricalData(validRecords);

    res.json({
      message: 'Historical data imported successfully',
      importedRecords: validRecords.length,
      skippedRecords: records.length - validRecords.length
    });
  } catch (error) {
    logger.error('Error uploading reimbursement data', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to upload data' });
  }
});

// Get AI prediction insights (admin/billing only)
router.get('/reimbursement-insights/:insuranceProvider/:cptCode', isAuthenticated, isAdminOrBilling, async (req, res) => {
  try {
    const { insuranceProvider, cptCode } = req.params;

    const prediction = reimbursementPredictor.predictReimbursement({
      insuranceProvider,
      cptCode,
      practiceCharge: 150,
      deductibleMet: false,
      planType: 'PPO'
    });

    res.json({
      prediction,
      insights: {
        dataQuality: prediction.dataPoints > 10 ? 'Good' : 'Limited',
        recommendedActions: prediction.recommendations,
        trendAnalysis: prediction.trends
      }
    });
  } catch (error) {
    logger.error('Error getting insights', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to get insights' });
  }
});

// Export training data for external ML systems (admin/billing only)
router.get('/export-training-data', exportLimiter, isAuthenticated, isAdminOrBilling, async (req, res) => {
  try {
    const trainingData = reimbursementPredictor.exportTrainingData();

    res.json({
      success: true,
      data: trainingData,
      exportDate: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error exporting training data', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to export training data' });
  }
});

// Predict OON reimbursement for a single CPT code
router.post('/oon-predict', isAuthenticated, async (req, res) => {
  try {
    const {
      cptCode, insuranceProvider, zipCode, billedAmount,
      planType, deductibleMet, deductibleRemaining,
      coinsuranceOverride, providerCredential
    } = req.body;

    if (!cptCode || !insuranceProvider || !billedAmount) {
      return res.status(400).json({
        error: 'Missing required fields: cptCode, insuranceProvider, and billedAmount are required'
      });
    }

    const prediction = predictOONReimbursement({
      cptCode,
      insuranceProvider,
      zipCode: zipCode || '00000',
      billedAmount: parseFloat(billedAmount),
      planType,
      deductibleMet,
      deductibleRemaining: deductibleRemaining ? parseFloat(deductibleRemaining) : undefined,
      coinsuranceOverride: coinsuranceOverride ? parseFloat(coinsuranceOverride) : undefined,
      providerCredential
    });

    res.json({
      success: true,
      prediction,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error predicting OON reimbursement', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to predict reimbursement' });
  }
});

// Predict OON reimbursement for multiple CPT codes (full session)
router.post('/oon-predict/batch', isAuthenticated, async (req, res) => {
  try {
    const {
      cptCodes, insuranceProvider, zipCode, billedAmounts,
      planType, deductibleMet, deductibleRemaining, coinsuranceOverride
    } = req.body;

    if (!cptCodes || !Array.isArray(cptCodes) || !insuranceProvider || !billedAmounts) {
      return res.status(400).json({
        error: 'Missing required fields: cptCodes (array), insuranceProvider, and billedAmounts (object) are required'
      });
    }

    const result = predictMultipleOON(
      cptCodes,
      insuranceProvider,
      zipCode || '00000',
      billedAmounts,
      {
        planType,
        deductibleMet,
        deductibleRemaining: deductibleRemaining ? parseFloat(deductibleRemaining) : undefined,
        coinsuranceOverride: coinsuranceOverride ? parseFloat(coinsuranceOverride) : undefined
      }
    );

    res.json({
      success: true,
      ...result,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error predicting batch OON reimbursement', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to predict batch reimbursement' });
  }
});

// Get list of supported payers with their typical OON characteristics
router.get('/oon-predict/payers', async (req, res) => {
  try {
    const payers = getSupportedPayers();
    res.json({ success: true, payers, count: payers.length });
  } catch (error) {
    logger.error('Error getting supported payers', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to get payers' });
  }
});

// Get list of supported CPT codes with Medicare rates
router.get('/oon-predict/cpt-codes', async (req, res) => {
  try {
    const codes = getSupportedCPTCodes();
    res.json({ success: true, codes, count: codes.length });
  } catch (error) {
    logger.error('Error getting supported CPT codes', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to get CPT codes' });
  }
});

// Quick estimate endpoint for patient-facing use (no auth required for patient portal)
router.get('/oon-estimate', async (req, res) => {
  try {
    const { cptCode, insuranceProvider, billedAmount, zipCode } = req.query;

    if (!cptCode || !insuranceProvider || !billedAmount) {
      return res.status(400).json({
        error: 'Missing required query params: cptCode, insuranceProvider, billedAmount'
      });
    }

    const prediction = predictOONReimbursement({
      cptCode: cptCode as string,
      insuranceProvider: insuranceProvider as string,
      zipCode: (zipCode as string) || '00000',
      billedAmount: parseFloat(billedAmount as string)
    });

    res.json({
      estimatedInsurancePays: prediction.estimatedReimbursement,
      estimatedYouPay: prediction.estimatedPatientResponsibility,
      confidence: prediction.confidenceLevel,
      range: {
        lowEstimate: prediction.range.low,
        highEstimate: prediction.range.high
      },
      note: 'This is an estimate only. Actual reimbursement may vary based on your specific plan benefits.'
    });
  } catch (error) {
    logger.error('Error getting quick OON estimate', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to get estimate' });
  }
});

// Record claim outcome for ML training (authenticated)
router.post('/claim-outcomes', isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    const user = await storage.getUser(userId);

    if (!user?.practiceId) {
      return res.status(400).json({ error: 'User not associated with a practice' });
    }

    const outcomeData = { ...req.body, practiceId: user.practiceId };

    if (!outcomeData.cptCode || !outcomeData.insuranceProvider || !outcomeData.billedAmount || !outcomeData.serviceDate) {
      return res.status(400).json({
        error: 'Missing required fields: cptCode, insuranceProvider, billedAmount, serviceDate'
      });
    }

    const outcome = await storage.createClaimOutcome(outcomeData);

    res.json({
      success: true,
      outcome,
      message: 'Claim outcome recorded. Thank you for helping improve our predictions!'
    });
  } catch (error) {
    logger.error('Error recording claim outcome', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to record claim outcome' });
  }
});

// Get claim outcomes for practice (authenticated, admin/billing only)
router.get('/claim-outcomes', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    const user = await storage.getUser(userId);

    if (!user?.practiceId) {
      return res.status(400).json({ error: 'User not associated with a practice' });
    }

    const outcomes = await storage.getClaimOutcomes(user.practiceId);

    res.json({ success: true, outcomes, count: outcomes.length });
  } catch (error) {
    logger.error('Error fetching claim outcomes', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to fetch claim outcomes' });
  }
});

// AI SOAP Note and Billing Generation
// Uses chunked transfer + periodic keepalive bytes so the ALB idle timeout
// doesn't fire during long generations. JSON.parse ignores leading whitespace,
// so the client calls response.json() as normal.
/**
 * POST /api/ai/progress-report — draft a clinical progress summary across a
 * date range from the patient's signed notes and recorded goal progress.
 * Prototype; returns a draft the therapist edits.
 */
router.post('/ai/progress-report', isAuthenticated, async (req: any, res) => {
  try {
    const { generateProgressReport } = await import('../services/progressReportService');
    const { storage } = await import('../storage');
    const user = await storage.getUser(req.user.claims.sub);
    // Role-gating audit F18: practiceId is REQUIRED. A caller with no
    // practice must not be able to pull any patient's signed notes — with
    // practiceId undefined the service used to skip its tenant check and
    // summarize cross-practice PHI by patientId alone.
    if (!user?.practiceId) {
      return res.status(403).json({ error: 'User not assigned to a practice' });
    }
    const { patientId, from, to } = req.body ?? {};
    if (!patientId || !from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return res.status(400).json({ error: 'patientId, from and to (YYYY-MM-DD) are required' });
    }
    const result = await generateProgressReport({
      patientId,
      practiceId: user.practiceId,
      from: String(from),
      to: String(to),
    });
    res.json(result);
  } catch (error: any) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('unavailable') || msg.includes('not configured')) {
      return res.status(503).json({ error: 'Progress report is unavailable right now.' });
    }
    if (msg.includes('No signed notes')) {
      return res.status(400).json({ error: msg });
    }
    logger.error('Progress report failed', { error: msg });
    res.status(500).json({ error: 'Could not draft the progress report. Please try again.' });
  }
});

/**
 * POST /api/ai/soap-doc-check — pre-sign documentation review. Returns a
 * pass/warn checklist for skilled-care / medical-necessity elements plus
 * targeted questions for gaps. Reviewer only: never writes note content.
 */
router.post('/ai/soap-doc-check', isAuthenticated, async (req: any, res) => {
  try {
    const { runSoapDocCheck } = await import('../services/soapDocCheckService');
    const { storage } = await import('../storage');
    const user = await storage.getUser(req.user.claims.sub);
    const { patientId, subjective, objective, assessment, plan, activityDetails } = req.body ?? {};
    if (!patientId || !subjective || !objective || !assessment || !plan) {
      return res.status(400).json({ error: 'patientId and all four SOAP sections are required' });
    }
    const result = await runSoapDocCheck({
      patientId,
      practiceId: user?.practiceId ?? undefined,
      subjective: String(subjective),
      objective: String(objective),
      assessment: String(assessment),
      plan: String(plan),
      activityDetails: Array.isArray(activityDetails) ? activityDetails : undefined,
    });
    res.json(result);
  } catch (error: any) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('unavailable') || msg.includes('not configured')) {
      return res.status(503).json({ error: 'Documentation check is unavailable right now.' });
    }
    logger.error('SOAP doc check failed', { error: msg });
    res.status(500).json({ error: 'Documentation check failed. Please try again.' });
  }
});

/**
 * POST /api/ai/soap-weave-answers — incorporates the therapist's typed
 * answers to doc-check questions into the draft note (minimal-diff edit;
 * answers are the only new information).
 */
router.post('/ai/soap-weave-answers', isAuthenticated, async (req: any, res) => {
  try {
    const { weaveAnswersIntoNote } = await import('../services/soapAnswerWeaveService');
    const { storage } = await import('../storage');
    const user = await storage.getUser(req.user.claims.sub);
    const { patientId, subjective, objective, assessment, plan, answers } = req.body ?? {};
    if (!patientId || !subjective || !objective || !assessment || !plan || !Array.isArray(answers)) {
      return res.status(400).json({ error: 'patientId, all four SOAP sections, and answers are required' });
    }
    const result = await weaveAnswersIntoNote({
      patientId,
      practiceId: user?.practiceId ?? undefined,
      subjective: String(subjective),
      objective: String(objective),
      assessment: String(assessment),
      plan: String(plan),
      answers,
    });
    res.json(result);
  } catch (error: any) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('unavailable') || msg.includes('not configured')) {
      return res.status(503).json({ error: 'Answer weaving is unavailable right now.' });
    }
    if (msg.includes('No answers provided')) {
      return res.status(400).json({ error: 'Type at least one answer first.' });
    }
    logger.error('SOAP answer weaving failed', { error: msg });
    res.status(500).json({ error: 'Could not weave the answers in. Please try again.' });
  }
});

router.post('/ai/generate-soap-billing', isAuthenticated, async (req: any, res) => {
  const startedAt = Date.now();
  logger.info('SOAP generation request received', {
    userId: callerUserId(req),
    patientId: req.body?.patientId,
  });

  const {
    patientId, activities, mood, caregiverReport, duration,
    location, assessment, planNextSteps, nextSessionFocus,
    homeProgram, ratePerUnit, activityAssessments
  } = req.body;

  // Per-activity therapist narratives ("what happened / how did the patient
  // respond") — the primary objective input per clinician feedback — PLUS the
  // per-activity structured ratings. This used to keep only name + narrative,
  // which dropped "Minimal Assist" chosen via Apply to All / per exercise on
  // the floor (post-deploy retest of #464, 2026-11-18); the generators then
  // said assistance was not assessed. See server/utils/soapAssessment.ts.
  const activityDetails = normalizeActivityAssessments(activityAssessments);

  if (!patientId || !activities || !Array.isArray(activities) || activities.length === 0) {
    return res.status(400).json({
      error: 'Missing required fields: patientId and activities array required'
    });
  }

  if (!duration || duration < 15) {
    return res.status(400).json({ error: 'Duration must be at least 15 minutes' });
  }

  // Resolve the caller's practice for tenant isolation. req.user only carries
  // { claims: { sub } }, so practiceId must be looked up. Without a practice
  // context we refuse rather than generate a note for an unknown tenant.
  const soapUser = await storage.getUser(req.user?.claims?.sub);
  if (!soapUser?.practiceId) {
    return res.status(403).json({ error: 'No practice context for this user' });
  }

  // Per-practice daily limit, the same one the assistant uses: one counter
  // per practice per day, with the allowance set by the practice's plan.
  // Checked before any headers are sent so a refusal is a plain 429. A
  // failure to read the plan or the counter never blocks note generation.
  try {
    const { checkPracticeRateLimit, incrementPracticeUsage } = await import('./ai-assistant');
    let billingPlan: string | null = null;
    try {
      billingPlan = (await storage.getPractice(soapUser.practiceId))?.billingPlan || null;
    } catch {
      // Plan unknown: the default allowance applies.
    }
    const rateCheck = await checkPracticeRateLimit(soapUser.practiceId, billingPlan);
    if (!rateCheck.allowed) {
      logger.warn('SOAP generation refused: practice daily limit reached', {
        practiceId: soapUser.practiceId, limit: rateCheck.limit, used: rateCheck.used,
      });
      const message = "Your practice has reached today's limit for AI requests. Please try again tomorrow.";
      return res.status(429).json({ error: message, message, rateLimited: true });
    }
    incrementPracticeUsage(soapUser.practiceId);
  } catch (error) {
    logger.warn('SOAP generation limit check skipped', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Demo-only test fixture (therapybill-qa #2): `forceFallback: true` runs the
  // rule-based fallback generator instead of the model, so the outage path can
  // be exercised in the demo. Silently ignored for every non-demo practice; a
  // real practice can never opt out of AI generation through this flag.
  let forceFallback = false;
  if (req.body?.forceFallback === true) {
    const soapPractice = await storage.getPractice(soapUser.practiceId);
    forceFallback = soapPractice?.isDemo === true;
    logger.info('SOAP forceFallback requested', { practiceId: soapUser.practiceId, honored: forceFallback });
  }

  // Response transport. Either way we flush headers immediately so the ALB
  // sees an open pipe during the multi-second generation.
  //  - SSE (body.stream === true): forward Claude's text deltas as `event:
  //    delta` so the client renders the note materializing live, then a final
  //    `event: done` carrying the full structured result.
  //  - Chunked JSON (default, back-compat for older clients): keepalive space
  //    bytes during generation, then the full JSON. JSON.parse tolerates the
  //    leading whitespace.
  const wantStream = req.body?.stream === true;
  res.status(200);
  res.setHeader('Cache-Control', 'no-store');
  if (wantStream) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Connection', 'keep-alive');
  } else {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
  }
  res.flushHeaders();
  if (!wantStream) res.write(' ');

  const sendEvent = (event: string, data: unknown) => {
    if (res.writableEnded || res.destroyed) return;
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* socket closed */ }
  };
  const writeKeepalive = () => {
    if (!res.writableEnded && !res.destroyed) {
      // SSE comment line (`: ...`) is a no-op keepalive the client ignores.
      try { res.write(wantStream ? ': keepalive\n\n' : ' '); } catch { /* socket closed */ }
    }
  };

  // Safety-net heartbeat in case Claude stalls before streaming any tokens.
  const heartbeat = setInterval(writeKeepalive, 5000);

  // Abort the upstream Claude generation if the client disconnects mid-request
  // (tab closed, navigation, network drop) so an abandoned request doesn't keep
  // burning output tokens to completion.
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });

  try {
    const result = await generateSoapNoteAndBilling(
      {
        patientId,
        practiceId: soapUser.practiceId,
        activities,
        activityDetails,
        // Do NOT default a blank mood/planNextSteps to a plausible-sounding
        // value here — that fabricates therapist input the service never
        // receives as blank, silently defeating both the prompt's own
        // "field not recorded, omit this detail" instructions and the
        // mood-fabrication backstop (whose hasMood check trusts this value).
        // '' (not a fabricated phrase) preserves the required `string` type
        // while every downstream falsy check treats it as "not provided".
        mood: mood || '',
        caregiverReport,
        duration,
        location: location || 'Clinic',
        // An absent assessment object means nothing was documented. The old
        // default here ("Stable", "Minimal Assist", "Adequate", ...) invented
        // therapist observations the generators then narrated as fact. Empty
        // strings keep the required shape and are treated as "not documented"
        // by both the prompt builder and the fallback template.
        //
        // A blank global field IS filled from the per-activity ratings when
        // every rated activity agrees (deriveGlobalAssessment): that value is
        // the therapist's own entry, made through a different control, not
        // an invented default. Disagreement leaves the global blank.
        assessment: deriveGlobalAssessment(
          assessment && typeof assessment === 'object' ? assessment : null,
          activityDetails,
        ),
        planNextSteps: planNextSteps || '',
        nextSessionFocus,
        homeProgram,
        ratePerUnit
      },
      {
        // In streaming mode the deltas themselves keep the pipe warm; the
        // heartbeat interval still covers a stall before the first token.
        onProgress: wantStream ? undefined : writeKeepalive,
        onTextDelta: wantStream ? (t) => sendEvent('delta', { text: t }) : undefined,
        signal: abort.signal,
        forceFallback,
      }
    );

    clearInterval(heartbeat);
    if (wantStream) {
      sendEvent('done', result);
    } else {
      res.write(JSON.stringify(result));
    }
    res.end();
    logger.info('SOAP generation completed', {
      patientId,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    clearInterval(heartbeat);
    logger.error('Error generating AI SOAP note', {
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
    });
    // Headers already flushed, so we can't change the status. Emit an error
    // the client can still surface.
    try {
      if (wantStream) {
        sendEvent('error', { message: 'Failed to generate SOAP note and billing' });
      } else {
        res.write(JSON.stringify({ error: 'Failed to generate SOAP note and billing' }));
      }
    } catch { /* ignore */ }
    res.end();
  }
});

// Voice Transcription routes
router.get('/voice/status', (req, res) => {
  res.json({
    available: isVoiceTranscriptionAvailable(),
    method: isVoiceTranscriptionAvailable() ? 'whisper' : 'browser-only'
  });
});

router.post('/voice/transcribe', isAuthenticated, async (req: any, res) => {
  try {
    const { audio, mimeType, language } = req.body;

    if (!audio) {
      return res.status(400).json({ error: 'No audio data provided' });
    }

    const result = await transcribeAudioBase64(audio, mimeType || 'audio/webm', language || 'en');

    if (result.success) {
      res.json({ text: result.text, method: result.method });
    } else {
      res.status(500).json({ error: result.error, method: result.method });
    }
  } catch (error) {
    logger.error('Voice transcription error', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Transcription failed' });
  }
});

// Session Recorder routes
router.post('/session-recorder/process', isAuthenticated, async (req: any, res) => {
  try {
    const {
      audioBase64, mimeType, patientId, patientName,
      therapistName, sessionDuration, insuranceName,
      diagnosis, sessionType
    } = req.body;

    if (!audioBase64) {
      return res.status(400).json({ error: 'No audio data provided' });
    }

    if (!patientName || !sessionDuration) {
      return res.status(400).json({ error: 'Patient name and session duration are required' });
    }

    logger.info('Processing session recording', { patientId: patientId || null, sessionDuration });

    const result = await processSessionRecording({
      audioBase64,
      mimeType: mimeType || 'audio/webm',
      patientId: patientId || 0,
      patientName,
      therapistName: therapistName || 'Therapist',
      sessionDuration,
      insuranceName,
      diagnosis,
      sessionType
    });

    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Session recording processing error', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to process recording' });
  }
});

router.post('/session-recorder/process-text', isAuthenticated, async (req: any, res) => {
  try {
    const {
      transcription, patientId, patientName, therapistName,
      sessionDuration, insuranceName, diagnosis, sessionType
    } = req.body;

    if (!transcription) {
      return res.status(400).json({ error: 'No transcription text provided' });
    }

    if (!patientName || !sessionDuration) {
      return res.status(400).json({ error: 'Patient name and session duration are required' });
    }

    logger.info('Processing transcription text', { patientId: patientId || null, sessionDuration });

    const result = await processTranscriptionText(transcription, {
      patientId: patientId || 0,
      patientName,
      therapistName: therapistName || 'Therapist',
      sessionDuration,
      insuranceName,
      diagnosis,
      sessionType
    });

    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Transcription processing error', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to process transcription' });
  }
});

router.get('/session-recorder/status', (req, res) => {
  res.json({
    available: isVoiceTranscriptionAvailable(),
    features: {
      transcription: isVoiceTranscriptionAvailable(),
      soapGeneration: !!process.env.OPENAI_API_KEY,
      billingOptimization: !!process.env.OPENAI_API_KEY
    }
  });
});

// Text-to-Speech routes
router.get('/tts/status', (req, res) => {
  res.json({
    available: isTextToSpeechAvailable(),
    voicePresets: VOICE_PRESETS,
  });
});

router.get('/tts/voices', isAuthenticated, async (req: any, res) => {
  try {
    const voices = await getAvailableVoices();
    res.json({ voices });
  } catch (error) {
    logger.error('Error fetching voices', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to fetch voices' });
  }
});

router.post('/tts/speak', isAuthenticated, async (req: any, res) => {
  try {
    const { text, voiceId, stability, similarityBoost } = req.body;

    if (!text) {
      return res.status(400).json({ error: 'Text is required' });
    }

    const result = await textToSpeech(text, { voiceId, stability, similarityBoost });

    if (result.success) {
      res.json({ audioBase64: result.audioBase64, contentType: result.contentType });
    } else {
      res.status(500).json({ error: result.error });
    }
  } catch (error) {
    logger.error('TTS error', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Text-to-speech failed' });
  }
});

router.post('/tts/soap-note', isAuthenticated, async (req: any, res) => {
  try {
    const { subjective, objective, assessment, plan, voiceId } = req.body;

    const result = await soapNoteToSpeech({ subjective, objective, assessment, plan }, voiceId);

    if (result.success) {
      res.json({ audioBase64: result.audioBase64, contentType: result.contentType });
    } else {
      res.status(500).json({ error: result.error });
    }
  } catch (error) {
    logger.error('SOAP note TTS error', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Text-to-speech failed' });
  }
});

router.post('/tts/appeal', isAuthenticated, async (req: any, res) => {
  try {
    const { appealLetter, voiceId } = req.body;

    if (!appealLetter) {
      return res.status(400).json({ error: 'Appeal letter text is required' });
    }

    const result = await appealLetterToSpeech(appealLetter, voiceId);

    if (result.success) {
      res.json({ audioBase64: result.audioBase64, contentType: result.contentType });
    } else {
      res.status(500).json({ error: result.error });
    }
  } catch (error) {
    logger.error('Appeal TTS error', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Text-to-speech failed' });
  }
});

export default router;
