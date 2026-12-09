/**
 * Treatment Authorization Routes
 *
 * Handles:
 * - GET    /api/treatment-authorizations              - List authorizations with filters
 * - GET    /api/treatment-authorizations/:id           - Get single authorization
 * - POST   /api/treatment-authorizations               - Create authorization
 * - PATCH  /api/treatment-authorizations/:id           - Update authorization
 * - POST   /api/treatment-authorizations/:id/use-units - Increment used units
 * - GET    /api/treatment-authorizations/expiring      - Get expiring authorizations
 * - GET    /api/treatment-authorizations/utilization   - Get utilization summary
 */

import { Router, type Response } from 'express';
import { isAuthenticated } from '../replitAuth';
import logger from '../services/logger';
import {
  createAuthorization,
  getAuthorizations,
  getAuthorization,
  updateAuthorization,
  incrementUsedUnits,
  getExpiringAuthorizations,
  getAuthorizationUtilization,
  getAtRiskAuthorizations,
} from '../services/authorizationService';
import { getAuthorizedPracticeId } from '../utils/practiceScope';
import { storage } from '../storage';
import { looksLikeEmail } from '../utils/emailFormat';

const router = Router();

// Safe error response helper
const safeErrorResponse = (res: Response, statusCode: number, publicMessage: string, error?: any) => {
  if (error) {
    logger.error(publicMessage, {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
  }
  return res.status(statusCode).json({ message: publicMessage });
};

// GET /expiring - Get expiring authorizations (must be before /:id)
router.get('/expiring', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const daysAhead = req.query.daysAhead ? parseInt(req.query.daysAhead as string) : 14;
    const results = await getExpiringAuthorizations(practiceId, daysAhead);
    res.json(results);
  } catch (error) {
    safeErrorResponse(res, 500, 'Failed to fetch expiring authorizations', error);
  }
});

// GET /at-risk - Combined expiry + pace-based exhaustion prediction (must be before /:id)
router.get('/at-risk', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const daysAhead = req.query.daysAhead ? parseInt(req.query.daysAhead as string) : 30;
    const results = await getAtRiskAuthorizations(practiceId, daysAhead);
    res.json(results);
  } catch (error) {
    safeErrorResponse(res, 500, 'Failed to fetch at-risk authorizations', error);
  }
});

// GET /utilization - Get utilization summary (must be before /:id)
router.get('/utilization', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const summary = await getAuthorizationUtilization(practiceId);
    res.json(summary);
  } catch (error) {
    safeErrorResponse(res, 500, 'Failed to fetch authorization utilization', error);
  }
});

// GET / - List authorizations with optional filters
router.get('/', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const filters = {
      patientId: req.query.patientId ? parseInt(req.query.patientId as string) : undefined,
      status: req.query.status as string | undefined,
      expiringSoon: req.query.expiringSoon === 'true',
    };
    const results = await getAuthorizations(practiceId, filters);
    res.json(results);
  } catch (error) {
    safeErrorResponse(res, 500, 'Failed to fetch treatment authorizations', error);
  }
});

// GET /:id - Get single authorization
router.get('/:id', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: 'Invalid authorization ID' });
    }
    const authorization = await getAuthorization(id, practiceId);
    if (!authorization) {
      return res.status(404).json({ message: 'Authorization not found' });
    }
    res.json(authorization);
  } catch (error) {
    safeErrorResponse(res, 500, 'Failed to fetch authorization', error);
  }
});

/** A record id sent in a body: a positive whole number, or text made of digits. Anything else is null. */
function parseRefId(value: unknown): number | null {
  const id = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const isNamed = (value: unknown) => value !== undefined && value !== null && value !== '';

/**
 * The records an authorization body may point at. The patient must belong to
 * the caller's practice. The insurance is a payer from the shared payer
 * directory (it has no practice of its own), so it only has to exist. Anything
 * else reads exactly like a record that does not exist. Returns the message to
 * answer 404 with, or null when all are fine; ids that pass come back as
 * numbers in `ids` (a null or empty insuranceId clears it).
 */
async function checkReferences(
  body: any,
  practiceId: number,
): Promise<{ error: string | null; ids: { patientId?: number; insuranceId?: number | null } }> {
  const ids: { patientId?: number; insuranceId?: number | null } = {};
  if (isNamed(body?.patientId)) {
    const id = parseRefId(body.patientId);
    const patient = id === null ? undefined : await storage.getPatient(id);
    if (!patient || patient.practiceId !== practiceId) return { error: 'Patient not found', ids };
    ids.patientId = id as number;
  }
  if (isNamed(body?.insuranceId)) {
    const id = parseRefId(body.insuranceId);
    const insurance = id === null ? undefined : await storage.getInsurance(id);
    if (!insurance) return { error: 'Insurance not found', ids };
    ids.insuranceId = id as number;
  } else if (body?.insuranceId === null || body?.insuranceId === '') {
    ids.insuranceId = null;
  }
  return { error: null, ids };
}

// POST / - Create authorization
router.post('/', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const { patientId, authorizedUnits, startDate, endDate } = req.body;

    if (!patientId || !authorizedUnits || !startDate || !endDate) {
      return res.status(400).json({
        message: 'Missing required fields: patientId, authorizedUnits, startDate, endDate',
      });
    }

    // The patient and any insurance record must belong to the caller's practice.
    const { error, ids } = await checkReferences(req.body, practiceId);
    if (error) return res.status(404).json({ message: error });

    const authorization = await createAuthorization(practiceId, { ...req.body, ...ids });
    res.status(201).json(authorization);
  } catch (error) {
    safeErrorResponse(res, 500, 'Failed to create treatment authorization', error);
  }
});

// PATCH /:id - Update authorization
router.patch('/:id', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: 'Invalid authorization ID' });
    }
    const { error, ids } = await checkReferences(req.body, practiceId);
    if (error) return res.status(404).json({ message: error });
    const authorization = await updateAuthorization(id, practiceId, { ...req.body, ...ids });
    res.json(authorization);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update authorization';
    const statusCode = message.includes('not found') ? 404 : 500;
    safeErrorResponse(res, statusCode, message, error);
  }
});

// POST /:id/use-units - Increment used units
router.post('/:id/use-units', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: 'Invalid authorization ID' });
    }
    const units = req.body.units ? parseInt(req.body.units) : 1;
    const authorization = await incrementUsedUnits(id, practiceId, units);
    res.json(authorization);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to increment units';
    const statusCode = message.includes('not found') ? 404 : message.includes('not active') ? 409 : 500;
    safeErrorResponse(res, statusCode, message, error);
  }
});

/**
 * POST /draft-request — AI-drafted PA request letter.
 * Body: { patientId, cptCode, diagnosisCode, requestedUnits, ... }
 * Pulls the patient, practice, latest SOAP note, and calls Claude to
 * produce a formatted request letter + summary. Does NOT save — biller
 * reviews + exports.
 */
router.post('/draft-request', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const {
      patientId,
      cptCode,
      diagnosisCode,
      requestedUnits,
      requestedStartDate,
      requestedEndDate,
      frequency,
    } = req.body || {};

    if (!patientId || !cptCode || !diagnosisCode || !requestedUnits) {
      return res.status(400).json({
        message: 'patientId, cptCode, diagnosisCode, and requestedUnits are required.',
      });
    }

    const { storage } = await import('../storage');
    const [patient, practice] = await Promise.all([
      storage.getPatient(patientId),
      storage.getPractice(practiceId),
    ]);
    if (!patient) return res.status(404).json({ message: 'Patient not found' });
    if (!practice) return res.status(404).json({ message: 'Practice not found' });
    if (patient.practiceId !== practiceId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Look up the CPT + ICD descriptions for the letter. Missing is OK —
    // the service writes defensibly without them.
    const [cptCodes, icdCodes] = await Promise.all([
      storage.getCptCodes().catch(() => [] as any[]),
      storage.getIcd10Codes().catch(() => [] as any[]),
    ]);
    const cpt = cptCodes.find((c: any) => c.code === cptCode);
    const icd = icdCodes.find((c: any) => c.code === diagnosisCode);

    // Most recent SOAP note for this patient — used for clinical necessity.
    // Pulls via session → soap-note-by-session path (no direct patient index
    // exists). If anything in the chain fails we draft without SOAP context;
    // Claude is explicitly instructed never to fabricate clinical findings.
    let latestSoap: any = null;
    try {
      const sessions: any[] = (await (storage as any).getTreatmentSessions?.(patientId)) ?? [];
      sessions.sort((a: any, b: any) => {
        const aT = new Date(a.sessionDate ?? a.createdAt ?? 0).getTime();
        const bT = new Date(b.sessionDate ?? b.createdAt ?? 0).getTime();
        return bT - aT;
      });
      for (const s of sessions.slice(0, 5)) {
        const note = await storage.getSoapNoteBySession?.(s.id);
        if (note) {
          latestSoap = note;
          break;
        }
      }
    } catch {
      // Non-fatal — draft without SOAP context.
    }

    // Active auth on file (if any) — referenced as "prior auth on file" so
    // reviewers know this is a renewal, not a net-new request.
    let previousAuthNumber: string | null = null;
    try {
      const { getAuthorizations } = await import('../services/authorizationService');
      const existing = await getAuthorizations(practiceId, {
        patientId,
        status: 'active',
      });
      if (Array.isArray(existing) && existing.length > 0) {
        previousAuthNumber = (existing[0] as any).authorizationNumber ?? null;
      }
    } catch {
      // Non-fatal.
    }

    const { draftPaLetter } = await import('../services/paLetterService');
    const result = await draftPaLetter({
      patient: {
        firstName: patient.firstName,
        lastName: patient.lastName,
        dateOfBirth: (patient as any).dateOfBirth ?? null,
        memberId: (patient as any).insuranceId ?? null,
        insuranceProvider: (patient as any).insuranceProvider ?? null,
      },
      practice: {
        name: practice.name,
        npi: (practice as any).npi ?? null,
        taxId: (practice as any).taxId ?? null,
        address: (practice as any).address ?? null,
        phone: (practice as any).phone ?? null,
        specialty: (practice as any).specialty ?? null,
        ownerName: (practice as any).ownerName ?? null,
        ownerTitle: (practice as any).ownerTitle ?? null,
      },
      request: {
        cptCode,
        cptDescription: cpt?.description ?? null,
        diagnosisCode,
        diagnosisDescription: icd?.description ?? null,
        requestedUnits: parseInt(String(requestedUnits), 10) || 1,
        requestedStartDate: requestedStartDate ?? null,
        requestedEndDate: requestedEndDate ?? null,
        frequency: frequency ?? null,
      },
      clinicalContext: {
        latestSoapSubjective: latestSoap?.subjective ?? null,
        latestSoapAssessment: latestSoap?.assessment ?? null,
        latestSoapPlan: latestSoap?.plan ?? null,
        previousAuthorizationNumber: previousAuthNumber,
      },
    });

    res.json(result);
  } catch (error: any) {
    const msg = error?.message ?? 'Failed to draft PA letter';
    const status = msg.includes('ANTHROPIC_API_KEY') ? 503 : 500;
    safeErrorResponse(res, status, msg, error);
  }
});

/**
 * POST /parse-document — Claude Vision parses a PA approval letter.
 * Body: { image: base64 string (data URL or raw base64) }
 * Returns structured fields for the biller to review before saving.
 */
router.post('/parse-document', isAuthenticated, async (req: any, res: Response) => {
  try {
    const { image } = req.body || {};
    if (!image || typeof image !== 'string' || image.length < 100) {
      return res.status(400).json({
        message: 'An image (base64 or data URL) is required.',
      });
    }
    const { parseAuthDocument } = await import('../services/paLetterService');
    const parsed = await parseAuthDocument(image);
    res.json(parsed);
  } catch (error: any) {
    const msg = error?.message ?? 'Failed to parse document';
    const status = msg.includes('ANTHROPIC_API_KEY') ? 503 : 500;
    safeErrorResponse(res, status, msg, error);
  }
});

/**
 * POST /email-letter — send the drafted PA letter directly via SMTP.
 * Body: { to, cc?, subject?, letter, payerName? }
 * - 'to' validates as a real email
 * - body becomes both plain-text email body AND a PDF attachment
 *   (rendered the same way as /render-letter-pdf)
 * - From / from-name use the practice's email if set, otherwise the
 *   platform default. Reply-to gets the practice email so payer
 *   responses route correctly.
 */
router.post('/email-letter', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const { to, cc, subject, letter, payerName } = req.body || {};
    if (!letter || typeof letter !== 'string' || letter.length < 50) {
      return res.status(400).json({ message: 'letter is required.' });
    }
    if (!to || typeof to !== 'string' || !looksLikeEmail(to.trim())) {
      return res.status(400).json({ message: 'A valid recipient email (to) is required.' });
    }

    const { storage } = await import('../storage');
    const practice = await storage.getPractice(practiceId);
    if (!practice) return res.status(404).json({ message: 'Practice not found' });

    // Render the same PDF the Download button produces, attach to email.
    const { renderLetterPdf } = await import('../services/letterPdfRenderer');
    const pdfBuffer = await renderLetterPdf({
      practice: {
        name: practice.name,
        address: (practice as any).address ?? null,
        phone: (practice as any).phone ?? null,
        email: (practice as any).email ?? null,
        npi: (practice as any).npi ?? null,
      },
      recipient: payerName
        ? { line1: 'Prior Authorization Review Department', line2: payerName }
        : undefined,
      subject: subject || 'Prior Authorization Request',
      body: letter,
    });

    const { sendEmail } = await import('../services/emailService');
    const finalSubject = subject || 'Prior Authorization Request';
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;color:#0f172a;">
        <p>Please find the attached prior authorization request${payerName ? ` for ${payerName}` : ''} from ${practice.name}.</p>
        <p>The full request is in the attached PDF. Plain-text body included below for accessibility.</p>
        <hr style="border:none;border-top:1px solid #e2e8f0;margin:16px 0;" />
        <pre style="white-space:pre-wrap;font-family:Georgia,serif;font-size:14px;line-height:1.5;">${escapeHtml(letter)}</pre>
        <hr style="border:none;border-top:1px solid #e2e8f0;margin:16px 0;" />
        <p style="font-size:11px;color:#94a3b8;">
          Sent by ${practice.name} via TherapyBill AI.
          ${(practice as any).phone ? ` Phone: ${(practice as any).phone}.` : ''}
          ${(practice as any).email ? ` Reply: ${(practice as any).email}.` : ''}
        </p>
      </div>
    `;

    const result = await sendEmail({
      to: to.trim(),
      ...(cc && typeof cc === 'string' && cc.trim() ? { cc: cc.trim() } : {}),
      subject: finalSubject,
      html,
      text: letter,
      fromName: practice.name,
      ...((practice as any).email ? { replyTo: (practice as any).email } : {}),
      attachments: [
        {
          filename: `pa-request-${Date.now()}.pdf`,
          content: pdfBuffer,
          contentType: 'application/pdf',
        },
      ],
    });

    if (!result?.success) {
      return res.status(502).json({ message: 'Email send failed. Check SMTP settings.' });
    }
    res.json({ success: true });
  } catch (error: any) {
    safeErrorResponse(res, 500, error?.message ?? 'Failed to email letter', error);
  }
});

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * POST /render-letter-pdf — render a PA letter (already drafted client-side
 * after /draft-request) as a properly typeset PDF for download / fax / email.
 * Body: { letter, subject, payerName }
 * Practice info pulled from the requester's authorized practice.
 */
router.post('/render-letter-pdf', isAuthenticated, async (req: any, res: Response) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const { letter, subject, payerName } = req.body || {};
    if (!letter || typeof letter !== 'string' || letter.length < 50) {
      return res.status(400).json({ message: 'letter (string) is required.' });
    }
    const { storage } = await import('../storage');
    const practice = await storage.getPractice(practiceId);
    if (!practice) return res.status(404).json({ message: 'Practice not found' });

    const { renderLetterPdf } = await import('../services/letterPdfRenderer');
    const buffer = await renderLetterPdf({
      practice: {
        name: practice.name,
        address: (practice as any).address ?? null,
        phone: (practice as any).phone ?? null,
        email: (practice as any).email ?? null,
        npi: (practice as any).npi ?? null,
      },
      recipient: payerName
        ? { line1: 'Prior Authorization Review Department', line2: payerName }
        : undefined,
      subject: subject || 'Prior Authorization Request',
      body: letter,
    });

    const filename = `pa-request-${Date.now()}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error: any) {
    safeErrorResponse(res, 500, error?.message ?? 'Failed to render PDF', error);
  }
});

export default router;
