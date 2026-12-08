/**
 * SOAP Notes Routes
 *
 * Handles:
 * - /api/soap-notes - CRUD operations for SOAP notes
 * - /api/soap-notes/:id/sign - Sign a SOAP note
 * - /api/soap-notes/pending-cosign - Get notes pending co-signature
 * - /api/soap-notes/:id/cosign - Co-sign (approve/reject) a SOAP note
 * - /api/therapy-bank - Practice-wide saved therapies
 * - /api/ai/generate-soap - AI-generated SOAP note from session
 */

import { Router, type Response, type NextFunction } from 'express';
import * as crypto from 'crypto';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { reviewBillingCodeAccuracy, getInsuranceBillingRules } from '../services/aiBillingAccuracyReview';
import { parsePagination, paginatedResponse } from '../utils/pagination';
import logger from '../services/logger';
import { hasRef, isOwnedByCaller, parseRefId } from '../utils/clinicalOwnership';
import { checkSoapNoteSigning, type SoapNoteSigningCheck } from '../utils/soapNoteSigning';
import {
  findMissingSessionCodes,
  findSoapSaveOperation,
  fingerprintSoapSave,
  isOperationKey,
  resolveSoapSaveReplay,
  saveSoapOperation,
  type SoapSaveClaimDraft,
  type SoapSaveResult,
} from '../services/soapSaveService';

const router = Router();

/**
 * The only request-body fields a new SOAP note is built from: the clinical
 * content and how it was captured. Everything else is decided by the server.
 *  - sessionId comes from the session the caller was authorized for;
 *  - id and the audit timestamps are the database's;
 *  - the author (therapistId), the signature fields and the co-sign state
 *    are never taken from the request -- signing and co-signing have their
 *    own routes, which record the authenticated user.
 */
const SOAP_NOTE_CREATE_FIELDS = [
  'subjective', 'objective', 'assessment', 'plan',
  'location', 'sessionType', 'interventions', 'progressNotes', 'homeProgram',
  'aiSuggestedCptCodes', 'originalCptCode', 'optimizedCptCode', 'cptOptimizationReason',
  'dataSource',
] as const;

// One answer for a session that does not exist, belongs to another practice,
// or does not line up with its own patient, so the response never shows
// which of those it was.
const SESSION_NOT_FOUND = { message: 'Session not found' };
// Likewise for a note that does not exist or belongs to another practice.
const SOAP_NOTE_NOT_FOUND = { message: 'SOAP note not found' };

// Helper to generate cryptographically secure claim numbers
const generateSecureClaimNumber = (prefix: string = 'CLM'): string => {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randomPart = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${dateStr}-${randomPart}`;
};

/**
 * HIPAA Compliance: Verify patient consent before returning PHI
 * SECURITY: Fails closed - denies access on error to protect PHI
 */
const verifyPatientConsent = async (patientId: number, accessReason: string = 'treatment'): Promise<{
  hasConsent: boolean;
  missingConsents: string[];
  verificationError?: boolean;
}> => {
  try {
    const result = await storage.hasRequiredTreatmentConsents(patientId);

    if (!result.hasConsent) {
      logger.warn('PHI access without complete consent', {
        patientId,
        accessReason,
        missingConsents: result.missingConsents,
        timestamp: new Date().toISOString(),
      });
    }

    return result;
  } catch (error) {
    logger.error('Error verifying patient consent - ACCESS DENIED (fail-closed)', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
      timestamp: new Date().toISOString(),
    });
    return { hasConsent: false, missingConsents: ['verification_failed'], verificationError: true };
  }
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

// ==================== SOAP NOTE CRUD ====================

// List the SOAP notes of the caller's own practice
router.get('/', isAuthenticated, async (req: any, res) => {
  try {
    // The list is scoped to the caller's practice in the query itself (it
    // used to return every practice's notes). Same rule and same answer as
    // GET /recent below for a caller who has no practice.
    const practiceId = req.userPracticeId;
    if (!practiceId) {
      return res.status(400).json({ error: 'User has no practice context' });
    }

    const { page, limit, offset } = parsePagination(req.query);
    const usePagination = !!(req.query.page || req.query.limit);

    const [soapNotes, total] = await Promise.all([
      storage.getSoapNotesForPractice(practiceId, usePagination ? { limit, offset } : undefined),
      usePagination ? storage.countSoapNotesForPractice(practiceId) : Promise.resolve(0),
    ]);

    if (!usePagination) {
      res.json(soapNotes);
    } else {
      res.json(paginatedResponse(soapNotes, total, page, limit));
    }
  } catch (error) {
    logger.error('Error fetching SOAP notes', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to fetch SOAP notes' });
  }
});

/**
 * Pre-charting: get the N most recent SOAP notes for a patient so the
 * therapist (or Blanche) can reference prior sessions when documenting
 * today's. Tenant-guarded in the storage layer via the treatment_session
 * → practiceId join.
 *
 * GET /api/soap-notes/recent?patientId=42&limit=5
 */
router.get('/recent', isAuthenticated, async (req: any, res) => {
  try {
    const patientId = parseInt(req.query.patientId as string);
    if (!Number.isFinite(patientId)) {
      return res.status(400).json({ error: 'patientId query param is required' });
    }
    const userPracticeId = req.userPracticeId ?? req.user?.practiceId;
    if (!userPracticeId) {
      return res.status(400).json({ error: 'User has no practice context' });
    }
    const rawLimit = req.query.limit ? parseInt(req.query.limit as string) : 5;
    const limit = Number.isFinite(rawLimit) ? rawLimit : 5;
    const notes = await storage.getRecentSoapNotesForPatient(patientId, userPracticeId, limit);
    res.json(notes);
  } catch (error) {
    logger.error('Error fetching recent SOAP notes', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to fetch recent SOAP notes' });
  }
});

// Create SOAP note with AI-assisted billing
router.post('/', isAuthenticated, async (req: any, res) => {
  try {
    const body = req.body ?? {};

    // The note is filed against a session, so the session is what gets
    // authorized: it must exist and belong to the caller's practice, and its
    // patient must be a patient of that same practice. Nothing is read from
    // or written for a session that fails this.
    const sessionId = parseRefId(body.sessionId);
    if (sessionId === null) {
      return res.status(400).json({ message: 'A valid sessionId is required' });
    }
    const session = await storage.getTreatmentSession(sessionId);
    if (!session || !isOwnedByCaller(req, session.practiceId)) {
      return res.status(404).json(SESSION_NOT_FOUND);
    }
    const patient = await storage.getPatient(session.patientId);
    if (!patient || patient.practiceId !== session.practiceId) {
      return res.status(404).json(SESSION_NOT_FOUND);
    }

    // The patient is the session's patient. A patientId in the body is only
    // accepted when it names that same patient; it cannot point the note (or
    // the consent check below) at anyone else. Any mismatch gets this one
    // answer whether or not the supplied id exists.
    if (hasRef(body.patientId) && parseRefId(body.patientId) !== session.patientId) {
      return res.status(400).json({ message: 'patientId does not match the session' });
    }

    // HIPAA: Verify patient consent before creating PHI record -- always, and
    // always for the session's own patient (it used to run only when the
    // body carried a patientId, against whatever id that was).
    const consentStatus = await verifyPatientConsent(session.patientId, 'soap_note_creation');
    if (consentStatus.verificationError) {
      return res.status(503).json({
        message: 'Unable to verify patient consent. Please try again or contact support.',
        code: 'CONSENT_VERIFICATION_FAILED'
      });
    }

    const noteFields: Record<string, unknown> = {};
    for (const field of SOAP_NOTE_CREATE_FIELDS) {
      if (body[field] !== undefined) noteFields[field] = body[field];
    }
    const soapNote = await storage.createSoapNote({ ...noteFields, sessionId: session.id } as any);

    // Per-exercise progress (opt-in): log the Level of Assist for any activity
    // the therapist filled it in for. Non-blocking — a note must save even if
    // progress logging hiccups.
    try {
      const activityAssists = Array.isArray(req.body.activityAssists) ? req.body.activityAssists : null;
      if (activityAssists && activityAssists.length > 0 && (soapNote as any).patientId) {
        const user = await storage.getUser(req.user.claims.sub);
        if (user?.practiceId) {
          const { logActivityProgress } = await import('../services/activityProgressService');
          await logActivityProgress({
            practiceId: user.practiceId,
            patientId: (soapNote as any).patientId,
            soapNoteId: soapNote.id,
            sessionDate: req.body.sessionDate,
            activities: activityAssists,
          });
        }
      }
    } catch (progressErr) {
      logger.warn('Activity progress logging failed (non-blocking)', {
        error: progressErr instanceof Error ? progressErr.message : String(progressErr),
      });
    }

    // Auto-generate AI-assisted superbill from the session
    let generatedClaim = null;
    let billingOptimization = null;
    if (soapNote.sessionId) {
      try {
        // `session` is the one authorized above (it used to be looked up
        // again here by scanning every practice's sessions).
        if (session && session.practiceId) {
          const existingClaims = await storage.getClaims(session.practiceId);
          const existingClaim = existingClaims.find((c: any) => c.sessionId === session.id);

          if (!existingClaim) {
            const cptCodes = await storage.getCptCodes();
            const icd10Codes = await storage.getIcd10Codes();

            const patients = await storage.getPatients(session.practiceId);
            const patient = patients.find((p: any) => p.id === session.patientId);
            const insuranceName = patient?.insuranceProvider || 'Unknown Insurance';

            const icd10Code = session.icd10CodeId
              ? icd10Codes.find((i: any) => i.id === session.icd10CodeId)
              : null;

            const { rules, preferences } = await getInsuranceBillingRules(storage, null);

            logger.info(`AI reviewing billing accuracy for session ${session.id}, insurance: ${insuranceName}`);

            const accuracyReview = await reviewBillingCodeAccuracy(
              {
                duration: session.duration || 45,
                subjective: soapNote.subjective,
                objective: soapNote.objective,
                assessment: soapNote.assessment,
                plan: soapNote.plan,
                interventions: soapNote.interventions as string[] || [],
              },
              cptCodes.map((c: any) => ({
                id: c.id,
                code: c.code,
                description: c.description,
                category: c.category,
                baseRate: c.baseRate,
              })),
              insuranceName,
              rules,
              preferences,
              icd10Code ? { code: icd10Code.code, description: icd10Code.description } : undefined,
              session.practiceId
            );

            billingOptimization = accuracyReview;

            const claimNumber = generateSecureClaimNumber("SB");

            const claim = await storage.createClaim({
              practiceId: session.practiceId,
              patientId: session.patientId,
              sessionId: session.id,
              insuranceId: null,
              claimNumber,
              // Starts at zero and is recalculated from the line items below;
              // the AI's estimate is not a charge.
              totalAmount: '0.00',
              status: 'draft',
              aiReviewNotes: `AI Billing Accuracy Review (${accuracyReview.complianceScore}% compliance): ${accuracyReview.accuracyNotes}`,
            });

            const createdLineItems = [];
            for (const item of accuracyReview.lineItems) {
              const cptCode = cptCodes.find((c: any) => c.id === item.cptCodeId);
              // Price from the practice's fee schedule. A code with no charge
              // set is skipped rather than billed at a shared platform figure
              // — the draft claim is still created so the user can set the
              // charge and add the line themselves.
              const practiceRate = await storage.resolvePracticeCptRate(
                session.practiceId,
                item.cptCodeId,
              );
              if (practiceRate === null) {
                logger.warn('Skipping auto-generated claim line — no practice charge set', {
                  practiceId: session.practiceId,
                  cptCode: (cptCode as any)?.code,
                  claimId: claim.id,
                });
                continue;
              }
              const rate = parseFloat(practiceRate);
              const amount = rate * item.units;

              const lineItem = await storage.createClaimLineItem({
                claimId: claim.id,
                cptCodeId: item.cptCodeId,
                icd10CodeId: session.icd10CodeId || null,
                units: item.units,
                rate: rate.toFixed(2),
                amount: amount.toFixed(2),
                dateOfService: session.sessionDate,
                modifier: item.modifier || null,
                notes: item.reasoning,
              });
              createdLineItems.push({
                ...lineItem,
                cptCode: item.cptCode,
                description: item.description,
                reasoning: item.reasoning,
              });
            }

            // The claim header must equal the sum of its own line items.
            // It was set from the AI's REIMBURSEMENT ESTIMATE while the lines
            // priced from the practice fee schedule, and any code with no
            // charge set was skipped above while its dollars stayed in the
            // header. Two harms: a CLM02-vs-SV1 mismatch is a standard 837P
            // front-end rejection, and where the header is honored the
            // practice bills the payer's estimate instead of its own charge —
            // the same under-billing as the $289-vs-$550 OT eval.
            const claimTotal = await storage.recalculateClaimTotal(claim.id);

            generatedClaim = {
              id: claim.id,
              claimNumber: claim.claimNumber,
              totalAmount: claimTotal,
              lineItems: createdLineItems,
              optimization: {
                totalUnits: accuracyReview.totalUnits,
                complianceScore: accuracyReview.complianceScore,
                notes: accuracyReview.accuracyNotes,
                suppressedCodes: accuracyReview.suppressedCodes,
              },
            };

            logger.info(`AI-assisted superbill ${claim.claimNumber} for session ${session.id}: ${accuracyReview.lineItems.length} codes, $${accuracyReview.estimatedAmount.toFixed(2)}, ${accuracyReview.complianceScore}% compliance`);
          }
        }
      } catch (claimError) {
        logger.error('Error auto-generating AI-assisted superbill', { error: claimError instanceof Error ? claimError.message : String(claimError) });
      }
    }

    res.json({
      ...soapNote,
      generatedClaim,
      billingOptimization,
    });
  } catch (error) {
    logger.error('Error creating SOAP note', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to create SOAP note' });
  }
});

// ==================== SAVE (SESSION + NOTE + DRAFT CLAIM, ONCE) ====================

/**
 * The only request-body fields the session of a page save is built from. The
 * practice is the caller's, the patient is the one authorized below and the
 * treating therapist is the signed-in user; none of those is read from the
 * session object.
 */
const SOAP_SAVE_SESSION_FIELDS = [
  'sessionDate', 'duration', 'cptCodeId', 'icd10CodeId', 'units', 'notes', 'status', 'dataSource',
] as const;

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

/**
 * Pick and check the session and note of a save request. Returns the
 * allow-listed fields, or the reason the request cannot be stored.
 */
function parseSoapSaveBody(body: any):
  | { session: Record<string, unknown>; note: Record<string, unknown> }
  | { error: string } {
  const rawSession = body?.session;
  const rawNote = body?.note;
  if (!rawSession || typeof rawSession !== 'object' || Array.isArray(rawSession)) {
    return { error: 'session is required' };
  }
  if (!rawNote || typeof rawNote !== 'object' || Array.isArray(rawNote)) {
    return { error: 'note is required' };
  }

  const session: Record<string, unknown> = {};
  for (const field of SOAP_SAVE_SESSION_FIELDS) {
    if (rawSession[field] !== undefined && rawSession[field] !== null) session[field] = rawSession[field];
  }
  if (typeof session.sessionDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(session.sessionDate)) {
    return { error: 'session.sessionDate must be a YYYY-MM-DD date' };
  }
  if (!isPositiveInteger(session.cptCodeId)) {
    return { error: 'session.cptCodeId is required' };
  }
  for (const field of ['icd10CodeId', 'duration', 'units'] as const) {
    if (session[field] !== undefined && !isPositiveInteger(session[field])) {
      return { error: `session.${field} must be a positive whole number` };
    }
  }
  for (const field of ['notes', 'status', 'dataSource'] as const) {
    if (session[field] !== undefined && typeof session[field] !== 'string') {
      return { error: `session.${field} must be text` };
    }
  }

  // The same allow-list a directly created note is built from.
  const note: Record<string, unknown> = {};
  for (const field of SOAP_NOTE_CREATE_FIELDS) {
    if (rawNote[field] !== undefined) note[field] = rawNote[field];
  }
  // The four sections are required columns. An empty one is stored as "no
  // value", which the note table refuses, so it is refused here first with a
  // message instead of failing inside the transaction.
  for (const field of ['subjective', 'objective', 'assessment', 'plan'] as const) {
    if (typeof note[field] !== 'string') {
      return { error: `note.${field} is required` };
    }
    if (note[field] === '') {
      return { error: `note.${field} must not be empty` };
    }
  }
  return { session, note };
}

/**
 * Work out the draft claim for a save before anything is written: the
 * accuracy review and the practice's charges. Mirrors the draft claim the
 * direct note route creates. Returns null when no draft can be prepared; the
 * note is then saved without one, as it is when that route's claim step fails.
 */
async function prepareSoapSaveClaimDraft(
  practiceId: number,
  patient: any,
  session: Record<string, any>,
  note: Record<string, any>,
  cptCodes: any[],
  icd10Codes: any[],
): Promise<SoapSaveClaimDraft | null> {
  try {
    const insuranceName = patient?.insuranceProvider || 'Unknown Insurance';
    const icd10Code = session.icd10CodeId
      ? icd10Codes.find((i: any) => i.id === session.icd10CodeId)
      : null;
    const { rules, preferences } = await getInsuranceBillingRules(storage, null);

    const accuracyReview = await reviewBillingCodeAccuracy(
      {
        duration: session.duration || 45,
        subjective: note.subjective,
        objective: note.objective,
        assessment: note.assessment,
        plan: note.plan,
        interventions: note.interventions,
      },
      cptCodes.map((c: any) => ({
        id: c.id,
        code: c.code,
        description: c.description,
        category: c.category,
        baseRate: c.baseRate,
      })),
      insuranceName,
      rules,
      preferences,
      icd10Code ? { code: icd10Code.code, description: icd10Code.description } : undefined,
      practiceId,
    );

    const lines: SoapSaveClaimDraft['lines'] = [];
    for (const item of accuracyReview.lineItems) {
      // A code this practice has set no charge for is left off the claim.
      const practiceRate = await storage.resolvePracticeCptRate(practiceId, item.cptCodeId);
      if (practiceRate === null) continue;
      const rate = parseFloat(practiceRate);
      const amount = rate * item.units;
      lines.push({
        cptCodeId: item.cptCodeId,
        units: item.units,
        rate: rate.toFixed(2),
        amount: amount.toFixed(2),
        modifier: item.modifier || null,
        notes: item.reasoning ?? null,
      });
    }

    return {
      claimNumber: generateSecureClaimNumber('SB'),
      aiReviewNotes: `AI Billing Accuracy Review (${accuracyReview.complianceScore}% compliance): ${accuracyReview.accuracyNotes}`,
      icd10CodeId: session.icd10CodeId || null,
      dateOfService: session.sessionDate,
      lines,
    };
  } catch (claimError) {
    logger.error('Could not prepare the draft claim for a SOAP save; the note will be saved without one', {
      error: claimError instanceof Error ? claimError.message : String(claimError),
    });
    return null;
  }
}

/** One response per save outcome, each with a machine-readable code. */
function sendSoapSaveResult(res: Response, result: SoapSaveResult) {
  switch (result.outcome) {
    case 'saved':
      return res.json(result);
    case 'in_progress':
      return res.status(409).json({
        code: 'SAVE_IN_PROGRESS',
        message: 'This save is still being processed. Checking again will not create a second note.',
      });
    case 'content_changed':
      return res.status(409).json({
        code: 'SAVE_CONTENT_CHANGED',
        soapNoteId: result.soapNoteId,
        message: 'A note was already saved for this save request with different content. Nothing new was saved.',
      });
    case 'original_removed':
      return res.status(409).json({
        code: 'ORIGINAL_REMOVED',
        message: 'The note saved for this save request has since been removed. Nothing new was saved.',
      });
    case 'key_unavailable':
      return res.status(409).json({
        code: 'OPERATION_KEY_UNAVAILABLE',
        message: 'This save request cannot be used. Nothing was saved.',
      });
    case 'patient_not_found':
      return res.status(404).json({ message: 'Patient not found' });
  }
}

/**
 * Save a session, its note and a draft claim as ONE operation, identified by
 * an operation key the browser mints per Save click. Repeating the request
 * with the same key returns what the first one stored instead of storing it
 * again (services/soapSaveService.ts). Goal links stay a separate request.
 */
router.post('/save', isAuthenticated, async (req: any, res) => {
  try {
    const userId = req.user?.claims?.sub;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    // The practice is the signed-in user's own. It is never taken from the
    // request and there is no default.
    const practiceId = req.userPracticeId;
    if (!practiceId) {
      return res.status(400).json({ error: 'User has no practice context' });
    }

    const body = req.body ?? {};
    if (!isOperationKey(body.operationKey)) {
      return res.status(400).json({ message: 'A valid operationKey is required', code: 'INVALID_OPERATION_KEY' });
    }
    const operationKey = body.operationKey.toLowerCase();
    const patientId = parseRefId(body.patientId);
    if (patientId === null) {
      return res.status(400).json({ message: 'A valid patientId is required' });
    }
    const parsed = parseSoapSaveBody(body);
    if ('error' in parsed) {
      return res.status(400).json({ message: parsed.error });
    }
    const { session, note } = parsed;

    // The patient must be a current patient of the caller's practice. A
    // patient of another practice, an erased patient and an id that does not
    // exist all get this one answer -- on a first save and on a repeat.
    const patient = await storage.getPatient(patientId);
    if (!patient || patient.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    const consentStatus = await verifyPatientConsent(patientId, 'soap_note_creation');
    if (consentStatus.verificationError) {
      return res.status(503).json({
        message: 'Unable to verify patient consent. Please try again or contact support.',
        code: 'CONSENT_VERIFICATION_FAILED'
      });
    }

    const fingerprint = fingerprintSoapSave({ practiceId, operationKey }, { patientId, session, note });
    const caller = { practiceId, userId, patientId, fingerprint };

    // A key that already has a stored operation is answered from it, without
    // running the accuracy review again.
    const existing = await findSoapSaveOperation(practiceId, operationKey);
    if (existing) {
      return sendSoapSaveResult(res, await resolveSoapSaveReplay(existing, caller));
    }

    // The session's codes must exist as rows -- that is all the session
    // table itself requires, and all the unkeyed session route ever needed.
    // An inactive code, or one with no active flag, is accepted as before;
    // only an id with no row at all is refused, as a bad request rather than
    // a failed write.
    const missing = await findMissingSessionCodes({
      cptCodeId: session.cptCodeId as number,
      icd10CodeId: session.icd10CodeId as number | undefined,
    });
    if (missing.cptCode) {
      return res.status(400).json({ message: 'session.cptCodeId is not a known code' });
    }
    if (missing.icd10Code) {
      return res.status(400).json({ message: 'session.icd10CodeId is not a known code' });
    }
    // The accuracy review works from the active catalog, as it does for the
    // direct note route.
    const cptCodes = await storage.getCptCodes();
    const icd10Codes = await storage.getIcd10Codes();

    // Everything slow (the accuracy review, charge lookups) happens before
    // the transaction, so the transaction is inserts only.
    const claimDraft = await prepareSoapSaveClaimDraft(practiceId, patient, session, note, cptCodes, icd10Codes);

    const result = await saveSoapOperation({ ...caller, operationKey, session, note, claimDraft });
    if (result.outcome === 'saved' && !result.replayed) {
      logger.info(`SOAP save stored session ${result.sessionId}, note ${result.soapNoteId}${result.claim ? `, draft claim ${result.claim.claimNumber}` : ', no draft claim'}`);
    }
    return sendSoapSaveResult(res, result);
  } catch (error) {
    logger.error('Error saving SOAP note', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to save SOAP note' });
  }
});

// ==================== SOAP NOTE SIGNATURES ====================

/**
 * The answer for every signing outcome other than a new signature, so the
 * same outcome reads the same whether it was found before the attempt or
 * reported by the write (a request that lost a race).
 *  - missing / foreign: the one not-found answer, as before;
 *  - already signed: 200 with alreadySigned -- nothing was written, and the
 *    response names the existing signer and time rather than claiming a new
 *    signature;
 *  - recorded author is someone else: 403.
 */
const respondSigningRefusal = (res: Response, check: Exclude<SoapNoteSigningCheck, { outcome: 'signable' }>) => {
  switch (check.outcome) {
    case 'already_signed':
      return res.json({
        message: "SOAP note is already signed",
        alreadySigned: true,
        signedAt: check.signedAt,
        signedBy: check.signedBy,
      });
    case 'not_author':
      return res.status(403).json({ message: "Only the therapist recorded as this note's author can sign it" });
    default:
      return res.status(404).json(SOAP_NOTE_NOT_FOUND);
  }
};

// Sign a SOAP note
router.post('/:id/sign', isAuthenticated, async (req: any, res) => {
  try {
    // The note must exist and belong to the caller's practice -- through its
    // session, whose patient must be a patient of that same practice --
    // before anything about it is reported or changed. A note of another
    // practice, a missing one and a malformed id all get the same answer.
    // Then: a signed note is never signed again, and a note with a recorded
    // author is signed only by that author (see utils/soapNoteSigning.ts).
    const noteId = parseRefId(req.params.id);
    if (noteId === null) return res.status(404).json(SOAP_NOTE_NOT_FOUND);

    const therapistId = req.user?.claims?.sub;
    const practiceId = req.userPracticeId;

    const check = checkSoapNoteSigning(await storage.getSoapNoteSigningState(noteId), practiceId, therapistId);
    if (check.outcome !== 'signable') return respondSigningRefusal(res, check);

    const therapist = await storage.getUser(therapistId);
    if (!therapist) {
      return res.status(404).json({ message: "Therapist not found" });
    }

    if (!therapist.digitalSignature) {
      return res.status(400).json({
        message: "No signature on file. Please upload your signature in Settings -> Therapist Profile first."
      });
    }

    const ipAddress = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';

    // The write re-applies every rule above as a condition of the UPDATE, so
    // a second request arriving between the check and here cannot overwrite
    // anything; it is told what actually happened instead.
    const result = await storage.signSoapNote(noteId, practiceId, {
      therapistId,
      therapistSignature: therapist.digitalSignature,
      therapistSignedAt: new Date(),
      therapistSignedName: `${therapist.firstName} ${therapist.lastName}`,
      therapistCredentials: therapist.credentials || '',
      signatureIpAddress: typeof ipAddress === 'string' ? ipAddress : ipAddress[0]
    });

    if (result.outcome === 'conflict') {
      return res.status(409).json({ message: "The note could not be signed. Please try again." });
    }
    if (result.outcome !== 'signed') return respondSigningRefusal(res, result);

    res.json({
      message: "SOAP note signed successfully",
      signedAt: result.note.therapistSignedAt,
      signedBy: result.note.therapistSignedName
    });
  } catch (error) {
    logger.error("Error signing SOAP note", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to sign SOAP note" });
  }
});

// ==================== SOAP NOTE CO-SIGNING (Supervisor Workflow) ====================

// Get SOAP notes pending co-signature for the current supervisor
router.get('/pending-cosign', isAuthenticated, async (req: any, res) => {
  try {
    const supervisorId = req.user?.claims?.sub;
    if (!supervisorId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    // Only notes of the caller's own practice are listed; the query applies
    // that together with the supervisor link (which used to be the only
    // condition). A caller with no practice gets the same answer as the
    // note list and GET /recent above, and nothing is read.
    const practiceId = req.userPracticeId;
    if (!practiceId) {
      return res.status(400).json({ error: 'User has no practice context' });
    }

    const pendingNotes = await storage.getPendingCosignNotes(supervisorId, practiceId);
    res.json(pendingNotes);
  } catch (error) {
    logger.error("Error fetching pending cosign notes", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to fetch pending notes" });
  }
});

// Co-sign (approve or reject) a SOAP note
router.post('/:id/cosign', isAuthenticated, async (req: any, res) => {
  try {
    const supervisorId = req.user?.claims?.sub;
    const { action, rejectionReason } = req.body;

    if (!supervisorId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    // Same check as signing above: the note must exist and belong to the
    // caller's practice -- through its session, whose patient must be a
    // patient of that same practice -- before the note is loaded or changed.
    // It runs before every other answer this route can give about a note
    // (not pending, no therapist, not your supervisee), so a note of another
    // practice, a missing one and a malformed id all get the same 404 and
    // nothing about a foreign note's co-sign state can be read from the
    // response. Being the therapist's supervisor is still required below; it
    // is no longer sufficient on its own.
    const noteId = parseRefId(req.params.id);
    if (noteId === null) return res.status(404).json(SOAP_NOTE_NOT_FOUND);
    const ownership = await storage.getSoapNoteOwnership(noteId);
    if (
      !ownership ||
      !req.userPracticeId ||
      ownership.sessionPracticeId !== req.userPracticeId ||
      ownership.patientPracticeId !== ownership.sessionPracticeId
    ) {
      return res.status(404).json(SOAP_NOTE_NOT_FOUND);
    }

    if (!action || !['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: "Invalid action. Must be 'approve' or 'reject'" });
    }

    const soapNote = await storage.getSoapNote(noteId);
    if (!soapNote) {
      return res.status(404).json(SOAP_NOTE_NOT_FOUND);
    }

    if (soapNote.cosignStatus !== 'pending') {
      return res.status(400).json({ message: "SOAP note is not pending co-signature" });
    }

    if (soapNote.therapistId) {
      const therapist = await storage.getUser(soapNote.therapistId);
      if (!therapist || therapist.supervisorId !== supervisorId) {
        return res.status(403).json({ message: "You are not authorized to co-sign this note" });
      }
    } else {
      return res.status(400).json({ message: "SOAP note has no associated therapist" });
    }

    const cosignStatus = action === 'approve' ? 'approved' : 'rejected';
    const updatedNote = await storage.updateSoapNoteCosignStatus(noteId, {
      cosignedBy: supervisorId,
      cosignedAt: new Date(),
      cosignStatus,
      cosignRejectionReason: action === 'reject' ? rejectionReason : undefined,
    });

    if (!updatedNote) {
      return res.status(500).json({ message: "Failed to update co-sign status" });
    }

    const supervisor = await storage.getUser(supervisorId);
    const supervisorName = supervisor ? `${supervisor.firstName} ${supervisor.lastName}` : 'Unknown';

    res.json({
      message: action === 'approve' ? "SOAP note approved" : "SOAP note rejected",
      cosignStatus: updatedNote.cosignStatus,
      cosignedBy: supervisorName,
      cosignedAt: updatedNote.cosignedAt,
      rejectionReason: updatedNote.cosignRejectionReason,
    });
  } catch (error) {
    logger.error("Error co-signing SOAP note", { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: "Failed to co-sign SOAP note" });
  }
});

// ==================== THERAPY BANK ====================

// Get therapy bank entries for practice
router.get('/therapy-bank', isAuthenticated, async (req: any, res) => {
  try {
    const user = await storage.getUser(req.user.claims.sub);
    if (!user?.practiceId) {
      return res.status(400).json({ error: 'User not associated with a practice' });
    }
    const therapies = await storage.getTherapyBank(user.practiceId);
    res.json(therapies);
  } catch (error) {
    logger.error('Error fetching therapy bank', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to fetch therapy bank' });
  }
});

// Create therapy bank entry
router.post('/therapy-bank', isAuthenticated, async (req: any, res) => {
  try {
    const user = await storage.getUser(req.user.claims.sub);
    if (!user?.practiceId) {
      return res.status(400).json({ error: 'User not associated with a practice' });
    }

    const { therapyName, category } = req.body;
    if (!therapyName || typeof therapyName !== 'string' || therapyName.trim().length === 0) {
      return res.status(400).json({ error: 'Therapy name is required' });
    }

    const existingTherapies = await storage.getTherapyBank(user.practiceId);
    const exists = existingTherapies.some(
      t => t.therapyName.toLowerCase() === therapyName.trim().toLowerCase()
    );
    if (exists) {
      return res.status(409).json({ error: 'Therapy already exists in bank' });
    }

    const therapy = await storage.createTherapyBankEntry({
      practiceId: user.practiceId,
      therapyName: therapyName.trim(),
      category: category || null,
      createdBy: user.id,
    });

    res.status(201).json(therapy);
  } catch (error) {
    logger.error('Error creating therapy bank entry', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to create therapy bank entry' });
  }
});

// Delete therapy bank entry
router.delete('/therapy-bank/:id', isAuthenticated, async (req: any, res) => {
  try {
    const user = await storage.getUser(req.user.claims.sub);
    if (!user?.practiceId) {
      return res.status(400).json({ error: 'User not associated with a practice' });
    }

    const therapyId = parseInt(req.params.id);
    if (isNaN(therapyId)) {
      return res.status(400).json({ error: 'Invalid therapy ID' });
    }

    // First verify the therapy belongs to this practice
    const therapies = await storage.getTherapyBank(user.practiceId);
    const therapy = therapies.find(t => t.id === therapyId);
    if (!therapy) {
      return res.status(404).json({ error: 'Therapy not found or not authorized to delete' });
    }

    await storage.deleteTherapyBankEntry(therapyId);

    res.json({ success: true });
  } catch (error) {
    logger.error('Error deleting therapy bank entry', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to delete therapy bank entry' });
  }
});

export default router;
