/**
 * Patient Routes
 *
 * Handles:
 * - /api/patients - Patient CRUD operations
 * - /api/patients/:id/consents - Patient consent management
 * - /api/patients/:id/eligibility - Eligibility verification
 * - /api/patients/:id/cost-estimate - Cost estimation
 * - /api/patients/:id/documents - Patient documents
 * - /api/patients/:id/statements - Patient statements
 * - /api/patients/:id/treatment-plans - Treatment plans
 * - /api/patients/:id/assessments - Patient assessments
 * - /api/patients/:id/referrals - Patient referrals
 * - /api/patients/:id/payment-methods - Payment methods
 * - /api/patients/:id/transactions - Payment transactions
 * - /api/patients/:id/balance - Patient balance
 * - /api/patients/:id/payment-plans - Payment plans
 * - /api/patients/:id/portal-access - Portal access management
 * - /api/patients/:id/insurance-data - Insurance data
 */

import { Router, type Response, type NextFunction } from 'express';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { validate } from '../middleware/validate';
import { requirePatientConsent } from '../middleware/consentCheck';
import { createPatientSchema } from '../validation/schemas';
import { parsePagination, paginatedResponse } from '../utils/pagination';
import { parseDateOnly } from '../utils/dateOnly';
import logger from '../services/logger';
import { sendEmail } from '../services/emailService';
import { portalWelcome, intakeSubmissionNotification } from '../services/emailTemplates';
import { CONSENT_MAPPINGS } from '../services/consentTypes';

const router = Router();

// Helper to get authorized practiceId from request
export const getAuthorizedPracticeId = (req: any): number => {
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

/**
 * Security: Verify user has access to the specified patient
 * Prevents IDOR attacks by checking patient belongs to user's practice
 */
export const verifyPatientAccess = async (req: any, patientId: number): Promise<{
  patient: any | null;
  authorized: boolean;
  error?: string;
}> => {
  try {
    const patient = await storage.getPatient(patientId);
    if (!patient) {
      return { patient: null, authorized: false, error: 'Patient not found' };
    }

    const userPracticeId = req.userPracticeId;

    // Platform (founder) admin may reach any patient. A practice's own admin
    // is NOT a platform admin and is scoped to their practice below — the
    // previous `userRole === 'admin'` bypass let any practice admin read any
    // patient by id (cross-tenant IDOR).
    if (req.isPlatformAdmin) {
      return { patient, authorized: true };
    }

    if (!userPracticeId) {
      logger.warn('User has no practice assigned', { userId: req.user?.claims?.sub });
      return { patient: null, authorized: false, error: 'User not assigned to a practice' };
    }

    if (patient.practiceId !== userPracticeId) {
      logger.warn('Unauthorized patient access attempt', {
        userId: req.user?.claims?.sub,
        userPracticeId,
        patientPracticeId: patient.practiceId,
        patientId,
      });
      return { patient: null, authorized: false, error: 'Access denied' };
    }

    return { patient, authorized: true };
  } catch (error) {
    logger.error('Error verifying patient access', { patientId, error });
    return { patient: null, authorized: false, error: 'Failed to verify access' };
  }
};

// ==================== PATIENT CRUD ====================

/**
 * @openapi
 * /api/patients:
 *   get:
 *     tags: [Patients]
 *     summary: List all patients
 *     description: Returns a paginated list of patients for the authenticated user's practice. Includes consent status for each patient.
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *         description: Items per page
 *       - in: query
 *         name: practiceId
 *         schema:
 *           type: integer
 *         description: Practice ID (admin only — non-admins are scoped to their own practice)
 *     responses:
 *       200:
 *         description: Paginated patient list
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
 *                         allOf:
 *                           - $ref: '#/components/schemas/Patient'
 *                           - type: object
 *                             properties:
 *                               consentStatus:
 *                                 type: object
 *                                 properties:
 *                                   hasRequiredConsents:
 *                                     type: boolean
 *                                   missingConsents:
 *                                     type: array
 *                                     items:
 *                                       type: string
 *       401:
 *         description: Not authenticated
 *       500:
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
// Search patients by name, email, or phone
router.get('/search', isAuthenticated, async (req: any, res) => {
  try {
    const query = (req.query.q as string || '').trim();
    if (!query || query.length < 2) {
      return res.json([]);
    }
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 50);
    const results = await storage.searchPatients(getAuthorizedPracticeId(req), query, limit);
    // Return minimal fields for the search results
    res.json(results.map((p: any) => ({
      id: p.id,
      firstName: p.firstName,
      lastName: p.lastName,
      email: p.email || null,
      phone: p.phone || null,
    })));
  } catch (error) {
    logger.error('Error searching patients', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to search patients' });
  }
});

router.get('/', isAuthenticated, async (req: any, res) => {
  try {
    const { page, limit, offset } = parsePagination(req.query);
    const usePagination = !!(req.query.page || req.query.limit);

    const practiceId = getAuthorizedPracticeId(req);
    // ?archived=only backs the Patients page's Archived view; ?archived=include
    // is for reports. Default excludes archived patients (QA 2026-11-18).
    const archivedParam = String(req.query.archived ?? '');
    const archived = archivedParam === 'only' || archivedParam === 'include' ? archivedParam : 'exclude';
    const [patients, total] = await Promise.all([
      storage.getAllPatients(practiceId, { ...(usePagination ? { limit, offset } : {}), archived }),
      usePagination ? storage.countAllPatients(practiceId, { archived }) : Promise.resolve(0),
    ]);

    // HIPAA: Include consent status for each patient (batch query, not N+1)
    const patientIds = patients.map((p: any) => p.id);
    const consentStatusMap = await storage.batchGetConsentStatus(patientIds);
    const patientsWithConsent = patients.map((patient: any) => {
      const consentStatus = consentStatusMap.get(patient.id) || {
        hasConsent: false,
        missingConsents: ['hipaa_release', 'treatment'],
      };
      return {
        ...patient,
        consentStatus: {
          hasRequiredConsents: consentStatus.hasConsent,
          missingConsents: consentStatus.missingConsents,
        },
      };
    });

    // Return plain array for backwards compatibility when no pagination params specified
    if (!usePagination) {
      res.json(patientsWithConsent);
    } else {
      res.json(paginatedResponse(patientsWithConsent, total, page, limit));
    }
  } catch (error) {
    logger.error('Error fetching patients', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to fetch patients' });
  }
});

/**
 * @openapi
 * /api/patients:
 *   post:
 *     tags: [Patients]
 *     summary: Create a new patient
 *     description: Creates a patient record for the authenticated user's practice.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/InsertPatient'
 *     responses:
 *       200:
 *         description: Created patient
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Patient'
 *       401:
 *         description: Not authenticated
 *       422:
 *         description: Validation error
 *       500:
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/', isAuthenticated, validate(createPatientSchema), async (req: any, res) => {
  try {
    // Normalize intake fields:
    // - intakeData may arrive as a JSON string from legacy callers; the DB
    //   column is jsonb so we parse to an object before insert.
    // - intakeCompletedAt is a Postgres timestamp; Drizzle requires a Date,
    //   not an ISO string, so we coerce here.
    const payload: Record<string, any> = { ...req.body };
    // Tenant safety: never trust a client-supplied practiceId on create — bind
    // the new patient to the caller's own practice so a user in practice A can't
    // plant records in practice B.
    payload.practiceId = getAuthorizedPracticeId(req);
    if (typeof payload.intakeData === 'string') {
      try {
        payload.intakeData = JSON.parse(payload.intakeData);
      } catch {
        // Leave as-is — storage layer will surface the error if invalid.
      }
    }
    if (typeof payload.intakeCompletedAt === 'string') {
      const d = new Date(payload.intakeCompletedAt);
      if (!isNaN(d.getTime())) payload.intakeCompletedAt = d;
    }

    const patient = await storage.createPatient(payload as any);

    // Create real, auditable consent records for the signatures captured on
    // the staff intake wizard (Steps 1/13/14). Previously these only lived
    // as a typed name inside intakeData's jsonb blob — never written to
    // patientConsents, so they weren't real e-signature records and (until
    // Step 1 was un-skipped for this flow) a staff-added patient could end
    // up with waiver/financial consents but no hipaa_privacy_practices row,
    // which the PHI-access gate requires. Best-effort: a consent-save issue
    // must not fail patient creation, same as the email notification below.
    try {
      const consents = payload.intakeData?.consents;
      if (consents) {
        const staffIp = (req.headers['x-forwarded-for'] as string) || req.socket?.remoteAddress || 'unknown';
        const staffLabel = req.user?.claims?.email || req.user?.claims?.sub || 'Staff';
        const consentTypeByKey: Record<string, string> = {
          hipaa: 'hipaa_privacy_practices',
          waiver: 'waiver_release',
          financial: 'financial_responsibility',
          smsReminders: 'sms_reminders',
        };
        for (const [key, consentType] of Object.entries(consentTypeByKey)) {
          const entry = consents[key];
          if (!entry?.signed) continue;
          // SMS consent has no separate typed signature — the checkbox next
          // to the disclosure text is the affirmative action itself, so the
          // guardian's name (already captured elsewhere in the form) stands
          // in for it rather than gating on a redundant re-type.
          if (consentType !== 'sms_reminders' && !entry?.signature) continue;
          const mapping = CONSENT_MAPPINGS[consentType];
          const signatureDate = entry.date ? new Date(entry.date) : new Date();
          await storage.createPatientConsent({
            practiceId: patient.practiceId,
            patientId: patient.id,
            consentType,
            purposeOfDisclosure: mapping.purpose,
            informationToBeDisclosed: mapping.info,
            recipientOfInformation: mapping.recipient,
            effectiveDate: signatureDate.toISOString().split('T')[0],
            expirationDate: null,
            signatureType: 'electronic',
            signatureName: entry.signature || 'Not separately signed (checkbox opt-in)',
            signatureDate,
            signatureIpAddress: Array.isArray(staffIp) ? staffIp[0] : staffIp,
            notes: `Recorded by practice staff (${staffLabel}) via in-office intake form, not patient self-serve portal.`,
          } as any);
          // appointmentReminderService.ts's send gate checks the patient row
          // directly (not a join against patientConsents), so this must be
          // set here too, not just recorded as a consent row.
          if (consentType === 'sms_reminders') {
            await storage.updatePatient(patient.id, {
              smsConsentGiven: true,
              smsConsentDate: signatureDate,
            } as any);
          }
        }
      }
    } catch (consentError) {
      logger.warn('Failed to record intake-wizard consent signatures', {
        patientId: patient.id,
        error: consentError instanceof Error ? consentError.message : String(consentError),
      });
    }

    // Send front desk notification if this is an intake form submission
    if (payload.intakeCompletedAt || payload.intakeData) {
      try {
        const practice = await storage.getPractice(patient.practiceId);
        const practiceEmail = practice?.email;
        if (practiceEmail) {
          const intakeData = typeof payload.intakeData === 'string'
            ? JSON.parse(payload.intakeData)
            : payload.intakeData;
          const emailData = intakeSubmissionNotification({
            patientFirstName: patient.firstName,
            patientLastName: patient.lastName,
            patientEmail: patient.email || undefined,
            patientPhone: patient.phone || undefined,
            practiceName: practice.name || 'Your Practice',
            hasInsuranceCard: !!(intakeData?.insuranceCardFront || intakeData?.insuranceCardBack),
            hasInsuranceInfo: !!(patient.insuranceProvider),
            reviewUrl: `${process.env.APP_URL || 'https://app.therapybillai.com'}/patients?id=${patient.id}`,
          });
          sendEmail({
            to: practiceEmail,
            ...emailData,
          }).catch(err => {
            logger.warn('Failed to send intake notification email', { error: err instanceof Error ? err.message : String(err) });
          });
        }
      } catch (emailError) {
        // Don't fail patient creation if email fails
        logger.warn('Error sending intake notification', { error: emailError instanceof Error ? emailError.message : String(emailError) });
      }
    }

    res.json(patient);
  } catch (error) {
    logger.error('Error creating patient', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to create patient' });
  }
});

/**
 * PATCH /api/patients/:id/insurance
 *
 * Edit a patient's primary + secondary insurance fields. This is the gap
 * the reviewer hit: previously the patient detail page only displayed
 * insurance info — there was no way to update member ID / policy / effective
 * dates after the initial intake form, which meant claims would fail the
 * pre-submission scrub with no obvious recovery path.
 *
 * Field allowlist below — anything else in the body is dropped silently
 * so a caller can't sneak in non-insurance updates through this endpoint.
 */
const INSURANCE_FIELDS = new Set([
  'insuranceProvider',
  'insurancePayerId',
  'insuranceId',
  'policyNumber',
  'groupNumber',
  'effectiveDate',
  'terminationDate',
  // Primary-insurance subscriber — CMS-1500 Boxes 4, 6, 11a. Needed whenever
  // the patient is not the policyholder.
  'insuranceRelationship',
  'insuranceSubscriberFirstName',
  'insuranceSubscriberLastName',
  'insuranceSubscriberDob',
  'insuranceSubscriberSex',
  // The practice's own copay figure. Editable here so it can be corrected
  // when the payer's eligibility response is wrong or absent.
  'copayAmount',
  // Percentage share for plans with no copay (out-of-network especially).
  'coinsurancePercent',
  'secondaryInsuranceProvider',
  'secondaryInsurancePayerId',
  'secondaryInsuranceMemberId',
  'secondaryInsurancePolicyNumber',
  'secondaryInsuranceGroupNumber',
  'secondaryInsuranceRelationship',
  'secondaryInsuranceSubscriberName',
  'secondaryInsuranceSubscriberDob',
]);

/**
 * Tenant-isolation guard for EVERY `/:id/*` patient route below this point.
 *
 * Mounted with router.use so it runs after the non-:id routes above (/, /search,
 * POST /) have had their chance to match, and BEFORE every /:id sub-route — which
 * is why it lives here rather than as a router.param (param callbacks run before
 * the route's own isAuthenticated, so the practice context wouldn't be populated
 * yet). It enforces practice ownership uniformly, closing the IDOR class where
 * handlers loaded a patient by raw id with no practice check. The consent
 * middleware is NOT an authorization check and fails open, so this must precede
 * it. Non-numeric segments (e.g. /bulk-eligibility) fall through to their own
 * routes. Returns 404 for both not-found and cross-tenant to avoid enumeration;
 * the loaded patient is cached on req.patient for handlers to reuse.
 */
router.use('/:id', isAuthenticated, async (req: any, res: Response, next: NextFunction) => {
  const patientId = parseInt(req.params.id, 10);
  if (!Number.isFinite(patientId) || patientId <= 0) {
    return next(); // not a patient id — let sibling routes (e.g. /bulk-eligibility) handle it
  }
  try {
    const { patient, authorized } = await verifyPatientAccess(req, patientId);
    if (!authorized || !patient) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    req.patient = patient;
    next();
  } catch (error) {
    logger.error('Patient access guard failed', { patientId, error: error instanceof Error ? error.message : String(error) });
    return res.status(500).json({ error: 'Failed to verify patient access' });
  }
});

/**
 * PATCH /:id/details — edit a patient's demographics.
 *
 * There was NO way to edit these anywhere. The Details tab is display-only,
 * "Edit insurance" covers only insurance fields, and the intake wizard
 * explicitly creates a new record (its own comment marks PATCH-editing as a
 * future slice). So whatever was typed at intake was permanent — discovered
 * when a patient's address turned out to be the PRACTICE'S address and the
 * biller preparing a real claim had no way to correct it. The subscriber
 * address goes on the 837P; the payer matches it against their member record,
 * so "frozen at intake" is not acceptable for claim data.
 *
 * Mirrors the /:id/insurance PATCH: allowlisted fields, same tenant scoping,
 * empty string clears. storage.updatePatient handles PHI encryption — these
 * columns are encrypted at rest and must never be written raw.
 */
const DETAIL_FIELDS = new Set([
  'firstName', 'lastName', 'email', 'phone', 'address',
  // Administrative sex for CMS-1500 Box 3. 'gender' was listed here for a
  // column that has never existed, so it silently went nowhere.
  'sex',
  // Quick-add flows (calendar, walk-in, SOAP) create patients with no DOB
  // since #457, and the only way to complete the record was... nothing: this
  // route didn't accept it (QA sweep 2026-11-18). Storage encrypts it into
  // dateOfBirthEnc exactly as createPatient does; '' clears both columns.
  'dateOfBirth',
]);

router.patch('/:id/details', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid patient id' });

    const existing = await storage.getPatient(id);
    if (!existing) return res.status(404).json({ error: 'Patient not found' });

    const userPracticeId = req.userPracticeId ?? req.user?.practiceId;
    if (!userPracticeId || existing.practiceId !== userPracticeId) {
      return res.status(403).json({ error: 'Patient is not in your practice' });
    }

    const patch: Record<string, any> = {};
    for (const [k, v] of Object.entries(req.body ?? {})) {
      if (!DETAIL_FIELDS.has(k)) continue;
      patch[k] = v === '' ? null : v;
    }

    // Names are claim-matching identity: the payer matches on them, so a
    // clear gesture that nulls one would break every future claim. Refuse.
    if ('firstName' in patch && !patch.firstName) {
      return res.status(400).json({ error: 'First name cannot be empty' });
    }
    if ('lastName' in patch && !patch.lastName) {
      return res.status(400).json({ error: 'Last name cannot be empty' });
    }

    // DOB goes on every eligibility check and claim, so a malformed or future
    // value is a guaranteed payer rejection — refuse it here rather than store
    // it. YYYY-MM-DD only (a leading date part of a longer string is accepted).
    if ('dateOfBirth' in patch && patch.dateOfBirth !== null) {
      const parsed = parseDateOnly(String(patch.dateOfBirth));
      if (!parsed) {
        return res.status(400).json({ error: 'Date of birth must be a valid date (YYYY-MM-DD)' });
      }
      if (parsed.getTime() > Date.now()) {
        return res.status(400).json({ error: 'Date of birth cannot be in the future' });
      }
      patch.dateOfBirth = String(patch.dateOfBirth).slice(0, 10);
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'No editable fields supplied' });
    }

    const updated = await storage.updatePatient(id, patch as any);

    logger.info('Patient details updated', {
      patientId: id,
      fields: Object.keys(patch),
      userId: req.user?.claims?.sub,
    });

    res.json(updated);
  } catch (error) {
    logger.error('Error updating patient details', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to update patient details' });
  }
});

/**
 * PATCH /:id/archive and /:id/unarchive — retire a patient record without
 * deleting anything (QA sweep 2026-11-18: there was no delete or archive
 * control at all). Archived patients drop out of the default list, search and
 * pickers and cannot take new appointments or claims; everything on file
 * stays and unarchive reverses it. The right-to-erasure soft delete
 * (patientRightsRoutes) is a different thing and stays separate.
 *
 * Tenant scope: the router.use('/:id') guard above has already 404'd any
 * patient outside the caller's practice, and the storage WHERE carries the
 * practice id again.
 */
router.patch('/:id/archive', isAuthenticated, async (req: any, res) => {
  try {
    const patient = req.patient;
    const practiceId = getAuthorizedPracticeId(req);
    if (!patient || patient.practiceId !== practiceId) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    if (patient.archivedAt) return res.json(patient);
    const updated = await storage.archivePatient(patient.id, practiceId);
    if (!updated) return res.status(404).json({ error: 'Patient not found' });
    logger.info('Patient archived', { patientId: patient.id, practiceId, by: req.user?.claims?.sub });
    res.json(updated);
  } catch (error) {
    logger.error('Error archiving patient', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to archive patient' });
  }
});

router.patch('/:id/unarchive', isAuthenticated, async (req: any, res) => {
  try {
    const patient = req.patient;
    const practiceId = getAuthorizedPracticeId(req);
    if (!patient || patient.practiceId !== practiceId) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    if (!patient.archivedAt) return res.json(patient);
    const updated = await storage.unarchivePatient(patient.id, practiceId);
    if (!updated) return res.status(404).json({ error: 'Patient not found' });
    logger.info('Patient unarchived', { patientId: patient.id, practiceId, by: req.user?.claims?.sub });
    res.json(updated);
  } catch (error) {
    logger.error('Error unarchiving patient', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to unarchive patient' });
  }
});

router.patch('/:id/insurance', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid patient id' });

    const existing = await storage.getPatient(id);
    if (!existing) return res.status(404).json({ error: 'Patient not found' });

    // Tenant isolation — admins can cross practices when explicitly asked
    // elsewhere, but insurance edits stay scoped to the user's practice.
    const userPracticeId = req.userPracticeId ?? req.user?.practiceId;
    // Insurance edits stay scoped to the user's practice (even for admins, by
    // design). Fail closed: a missing practice context is a deny.
    if (!userPracticeId || existing.practiceId !== userPracticeId) {
      return res.status(403).json({ error: 'Patient is not in your practice' });
    }

    const patch: Record<string, any> = {};
    for (const [k, v] of Object.entries(req.body ?? {})) {
      if (!INSURANCE_FIELDS.has(k)) continue;
      // Normalize empty strings to null so the form's "Clear" gesture
      // actually clears the column instead of writing "" into a date.
      patch[k] = v === '' ? null : v;
    }

    // copayAmount ends up on a card charge at check-in, so it is validated
    // rather than trusted: a stray character must not become a $0 copay, and
    // a mistyped 3000 must not be chargeable.
    if (patch.coinsurancePercent != null) {
      const pct = Number(String(patch.coinsurancePercent).replace(/%/g, '').trim());
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        return res.status(400).json({ error: 'Coinsurance must be a percentage between 0 and 100' });
      }
      patch.coinsurancePercent = pct.toFixed(2);
    }

    if (patch.copayAmount != null) {
      const amount = Number(String(patch.copayAmount).replace(/[$,]/g, ''));
      if (!Number.isFinite(amount) || amount < 0) {
        return res.status(400).json({ error: 'Copay must be a positive dollar amount' });
      }
      if (amount > 1000) {
        return res.status(400).json({ error: 'Copay over $1,000 looks wrong — check the amount' });
      }
      patch.copayAmount = amount.toFixed(2);
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'No insurance fields supplied' });
    }

    const updated = await storage.updatePatient(id, patch as any);
    res.json(updated);
  } catch (error) {
    logger.error('Error updating patient insurance', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to update insurance' });
  }
});

/**
 * POST /api/patients/:id/consents/migrate
 *
 * Records that a patient's consent was already obtained by some other means
 * before this system existed — a paper intake form, a prior EHR, etc. —
 * without staff typing a name into a field that would otherwise look like a
 * live e-signature. Distinct from a real signature: signatureType is
 * 'migrated', signatureIpAddress stays null (there was no browser session),
 * and signatureDate is the ORIGINAL date on the source document, not today.
 * Used for the one-off "this existing patient already consented" case (the
 * bulk practice-onboarding case is POST /api/data-import/consents/migrate).
 */
router.post('/:id/consents/migrate', isAuthenticated, async (req: any, res) => {
  try {
    const patient = req.patient; // populated + tenant-checked by the router.use('/:id', ...) guard above
    const { consentTypes, signatureName, originalDate, attestationSource, signerRelationship } = req.body ?? {};

    if (!Array.isArray(consentTypes) || consentTypes.length === 0) {
      return res.status(400).json({ error: 'consentTypes must be a non-empty array' });
    }
    if (!signatureName || !originalDate || !attestationSource) {
      return res.status(400).json({ error: 'signatureName, originalDate, and attestationSource are required' });
    }
    const unknownTypes = consentTypes.filter((t: string) => !CONSENT_MAPPINGS[t]);
    if (unknownTypes.length > 0) {
      return res.status(400).json({ error: `Unknown consent type(s): ${unknownTypes.join(', ')}` });
    }

    const signatureDate = new Date(originalDate);
    if (isNaN(signatureDate.getTime())) {
      return res.status(400).json({ error: 'originalDate is not a valid date' });
    }

    const created = [];
    for (const consentType of consentTypes) {
      const mapping = CONSENT_MAPPINGS[consentType];
      created.push(
        await storage.createPatientConsent({
          practiceId: patient.practiceId,
          patientId: patient.id,
          consentType,
          purposeOfDisclosure: mapping.purpose,
          informationToBeDisclosed: mapping.info,
          recipientOfInformation: mapping.recipient,
          effectiveDate: signatureDate.toISOString().split('T')[0],
          expirationDate: null,
          signatureType: 'migrated',
          signatureName,
          signatureDate,
          signatureIpAddress: null,
          signerRelationship: signerRelationship || null,
          attestationSource,
          attestedByUserId: req.user?.claims?.sub || null,
        } as any),
      );
    }

    // Same as the live-intake path: appointmentReminderService.ts's send
    // gate checks patients.smsConsentGiven directly, so a migrated
    // sms_reminders consent must flip it too, not just the audit row.
    if (consentTypes.includes('sms_reminders')) {
      await storage.updatePatient(patient.id, {
        smsConsentGiven: true,
        smsConsentDate: signatureDate,
      } as any);
    }

    res.json({ success: true, consents: created });
  } catch (error) {
    logger.error('Error recording migrated consent', {
      patientId: req.patient?.id,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to record consent' });
  }
});

// ==================== INTAKE INVITE (Slice β) ====================
// POST /api/patients/:id/send-intake-invite
// Generates a 15-minute magic link that lands the patient directly in the
// portal's intake flow, and emails it to them. Reuses the existing
// patient_portal_access.magicLinkToken infrastructure — no new tables.
router.post('/:id/send-intake-invite', isAuthenticated, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    if (isNaN(patientId)) {
      return res.status(400).json({ error: 'Invalid patient ID' });
    }
    const patient = await storage.getPatient(patientId);
    if (!patient) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    // Practice guard — staff can only invite patients in their own practice.
    if (req.userPracticeId && patient.practiceId !== req.userPracticeId && req.userRole !== 'admin') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (!patient.email) {
      return res.status(400).json({
        error: 'Patient has no email on file. Add an email on the Details tab first.',
      });
    }

    const crypto = await import('crypto');
    const magicLinkToken = crypto.randomBytes(32).toString('hex');
    const magicLinkExpiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 min

    // Attach magic link to existing portal access, or create fresh.
    const existing = await storage.getPatientPortalAccess(patientId);
    if (existing) {
      await storage.updatePatientPortalMagicLink(existing.id, magicLinkToken, magicLinkExpiresAt);
    } else {
      const portalToken = crypto.randomBytes(32).toString('hex');
      const portalTokenExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000); // 90 days
      await storage.createPatientPortalAccess({
        patientId,
        practiceId: patient.practiceId,
        portalToken,
        portalTokenExpiresAt,
        magicLinkToken,
        magicLinkExpiresAt,
      });
    }

    const baseUrl = process.env.APP_URL || process.env.BASE_URL || 'https://app.therapybillai.com';
    const inviteUrl = `${baseUrl}/patient-portal/login/${magicLinkToken}?dest=intake`;
    const practice = await storage.getPractice(patient.practiceId);
    const practiceName = practice?.name || 'Your provider';

    // Fire-and-forget email; we still return 200 if the queue accepts it.
    try {
      await sendEmail({
        to: patient.email,
        subject: `${practiceName} — Please complete your intake forms`,
        html: `
          <div style="font-family: system-ui, -apple-system, Segoe UI, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #0f172a;">
            <h2 style="font-size: 20px; font-weight: 600; margin-bottom: 12px;">Your intake forms are ready</h2>
            <p style="font-size: 15px; line-height: 1.55; color: #334155;">
              Hi ${patient.firstName || 'there'},
            </p>
            <p style="font-size: 15px; line-height: 1.55; color: #334155;">
              ${practiceName} has invited you to complete your intake paperwork before your visit.
              This takes about 10 minutes and you can fill it out on your phone or computer.
            </p>
            <p style="margin: 28px 0;">
              <a href="${inviteUrl}"
                 style="display: inline-block; padding: 12px 20px; background: #2563eb; color: #fff; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 15px;">
                Start intake forms
              </a>
            </p>
            <p style="font-size: 13px; color: #64748b;">
              This secure link expires in 15 minutes. Request a new one from ${practiceName} if it expires.
            </p>
          </div>
        `,
        text: `Hi ${patient.firstName || 'there'},\n\n${practiceName} has invited you to complete your intake forms.\n\nStart here: ${inviteUrl}\n\nThis link expires in 15 minutes.\n\n— ${practiceName}`,
      });
    } catch (emailErr) {
      logger.warn('Intake invite email send failed', {
        error: emailErr instanceof Error ? emailErr.message : String(emailErr),
        patientId,
      });
      return res.status(502).json({ error: 'Could not send intake invite email. Try again shortly.' });
    }

    logger.info('Intake invite sent', {
      patientId,
      practiceId: patient.practiceId,
      sentBy: req.user?.id,
    });

    res.json({
      ok: true,
      sentTo: patient.email,
      expiresAt: magicLinkExpiresAt.toISOString(),
    });
  } catch (error) {
    logger.error('Error sending intake invite', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to send intake invite' });
  }
});

// ==================== PATIENT CONSENTS ====================

// Get patient consents
/**
 * GET /:id/last-diagnosis — the diagnosis used on this patient's most recent
 * claim line.
 *
 * A therapy patient's diagnosis rarely changes between weekly sessions, yet
 * every New Claim asked the biller to re-pick it per line from a dropdown —
 * the single most repetitive click in the claim flow. The client prefills
 * from this; it is a default, always editable. Tenant scoping comes from the
 * router-level '/:id' guard (cross-tenant answers 404).
 */
router.get('/:id/last-diagnosis', isAuthenticated, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id, 10);
    const { db } = await import('../db');
    const { claims, claimLineItems, icd10Codes } = await import('@shared/schema');
    const { eq, and, desc, isNotNull } = await import('drizzle-orm');

    const [row] = await db
      .select({
        icd10CodeId: claimLineItems.icd10CodeId,
        code: icd10Codes.code,
        description: icd10Codes.description,
      })
      .from(claimLineItems)
      .innerJoin(claims, eq(claimLineItems.claimId, claims.id))
      .leftJoin(icd10Codes, eq(claimLineItems.icd10CodeId, icd10Codes.id))
      .where(and(eq(claims.patientId, patientId), isNotNull(claimLineItems.icd10CodeId)))
      .orderBy(desc(claimLineItems.id))
      .limit(1);

    res.json(row ?? {});
  } catch (error) {
    logger.error('Error fetching last diagnosis', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: 'Failed to fetch last diagnosis' });
  }
});

router.get('/:id/consents', isAuthenticated, async (req: any, res) => {
  try {
    const consents = await storage.getPatientConsents(parseInt(req.params.id));
    res.json(consents);
  } catch (error) {
    logger.error('Error fetching consents', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch consents' });
  }
});

// Get active consent by type
router.get('/:id/consents/:type', isAuthenticated, async (req: any, res) => {
  try {
    const consent = await storage.getActiveConsent(parseInt(req.params.id), req.params.type);
    res.json(consent || null);
  } catch (error) {
    logger.error('Error fetching consent', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch consent' });
  }
});

// ==================== PATIENT ELIGIBILITY ====================

// Get most recent eligibility for a patient
router.get('/:id/eligibility', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const eligibility = await storage.getPatientEligibility(patientId);
    res.json(eligibility || null);
  } catch (error) {
    logger.error('Error fetching eligibility', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch eligibility' });
  }
});

// Get eligibility history for a patient
router.get('/:id/eligibility/history', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const history = await storage.getEligibilityHistory(patientId);
    res.json(history);
  } catch (error) {
    logger.error('Error fetching eligibility history', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch eligibility history' });
  }
});

// ==================== COST ESTIMATION ====================

// Get cost estimate for a specific patient
router.get('/:id/cost-estimate', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const { getQuickEstimate } = await import('../services/insuranceCostEstimator');
    const patientId = parseInt(req.params.id);
    const { sessionRate } = req.query;

    const access = await verifyPatientAccess(req, patientId);
    if (!access.authorized || !access.patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    const patient = access.patient;

    const insurance = patient.insuranceProvider || 'Unknown';
    const estimate = await getQuickEstimate(insurance, 45, parseInt(sessionRate as string) || 300);

    res.json({
      patient: {
        id: patient.id,
        name: `${patient.firstName} ${patient.lastName}`,
        insurance,
      },
      ...estimate,
    });
  } catch (error) {
    logger.error('Error getting patient cost estimate', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to get estimate' });
  }
});

// ==================== PATIENT DOCUMENTS ====================

// Get patient documents
router.get('/:id/documents', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const access = await verifyPatientAccess(req, patientId);
    if (!access.authorized) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    const documents = await storage.getPatientDocuments(patientId);
    res.json(documents);
  } catch (error) {
    logger.error('Error fetching documents', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch documents' });
  }
});

// Upload document for patient
router.post('/:id/documents', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const { fileName, fileType, fileSize, mimeType, storagePath, notes, visibleToPatient, requiresSignature } = req.body;

    if (!fileName || !storagePath || !fileType || !mimeType) {
      return res.status(400).json({ message: 'fileName, fileType, mimeType, and storagePath are required' });
    }

    const patient = await storage.getPatient(patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    if (!patient.practiceId) {
      return res.status(400).json({ message: 'Patient has no assigned practice' });
    }

    const document = await storage.createPatientDocument({
      patientId,
      practiceId: patient.practiceId,
      uploadedBy: req.user?.claims?.sub,
      fileName,
      fileType,
      fileSize: fileSize || 0,
      mimeType,
      storagePath,
      notes: notes || null,
      visibleToPatient: visibleToPatient !== false,
      requiresSignature: requiresSignature || false,
    });

    res.status(201).json(document);
  } catch (error) {
    logger.error('Error creating document', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create document' });
  }
});

// ==================== PATIENT STATEMENTS ====================

// Get patient statements
router.get('/:id/statements', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const statements = await storage.getPatientStatements(patientId);
    res.json(statements);
  } catch (error) {
    logger.error('Error fetching statements', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch statements' });
  }
});

// Create statement for patient (manual or from body data)
router.post('/:id/statements', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const { totalAmount, dueDate, lineItems } = req.body;

    if (!totalAmount) {
      return res.status(400).json({ message: 'Total amount is required' });
    }

    const patient = await storage.getPatient(patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    if (!patient.practiceId) {
      return res.status(400).json({ message: 'Patient has no assigned practice' });
    }

    const dueDateStr = dueDate
      ? new Date(dueDate).toISOString().split('T')[0]
      : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const statement = await storage.createPatientStatement({
      patientId,
      practiceId: patient.practiceId,
      statementDate: new Date().toISOString().split('T')[0],
      dueDate: dueDateStr,
      totalCharges: totalAmount,
      patientBalance: totalAmount,
      lineItems: lineItems || [],
    });

    res.status(201).json(statement);
  } catch (error) {
    logger.error('Error creating statement', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create statement' });
  }
});

// Generate statement from unpaid claim balances
router.post('/:id/statements/generate', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const patient = await storage.getPatient(patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    if (!patient.practiceId) {
      return res.status(400).json({ message: 'Patient has no assigned practice' });
    }

    // Get all claims for this patient's practice, then filter to this patient
    const allClaims = await storage.getClaims(patient.practiceId);
    const patientClaims = allClaims.filter((c: any) => c.patientId === patientId);

    // Find claims that have been paid by insurance but have a remaining patient balance
    // or claims that are denied (patient responsible for full amount)
    const unpaidClaims = patientClaims.filter((c: any) => {
      if (c.status === 'paid') {
        const total = parseFloat(c.totalAmount || '0');
        const paid = parseFloat(c.paidAmount || '0');
        return total > paid; // insurance didn't cover the full amount
      }
      if (c.status === 'denied') {
        return true; // patient owes the full amount
      }
      return false;
    });

    if (unpaidClaims.length === 0) {
      return res.status(400).json({ message: 'No unpaid claim balances found for this patient' });
    }

    // Build line items from unpaid claims
    const lineItems: Array<{
      dateOfService: string;
      description: string;
      charges: string;
      insurancePaid: string;
      patientOwes: string;
    }> = [];
    let totalPatientResponsibility = 0;

    for (const claim of unpaidClaims) {
      const chargeAmount = parseFloat(claim.totalAmount || '0');
      const insurancePaid = claim.status === 'denied' ? 0 : parseFloat(claim.paidAmount || '0');
      const patientResp = chargeAmount - insurancePaid;

      // Try to get line item details
      const claimLineItems = await storage.getClaimLineItems(claim.id);
      if (claimLineItems.length > 0) {
        for (const li of claimLineItems) {
          const liAmount = parseFloat(li.amount || '0');
          const liInsurancePortion = claim.status === 'denied' ? 0 : (insurancePaid / chargeAmount) * liAmount;
          const liPatientResp = liAmount - liInsurancePortion;

          lineItems.push({
            description: `Claim #${claim.claimNumber || claim.id}`,
            dateOfService: li.dateOfService || '',
            charges: liAmount.toFixed(2),
            insurancePaid: liInsurancePortion.toFixed(2),
            patientOwes: liPatientResp.toFixed(2),
          });
          totalPatientResponsibility += liPatientResp;
        }
      } else {
        lineItems.push({
          description: `Claim #${claim.claimNumber || claim.id}${claim.status === 'denied' ? ' (Denied)' : ''}`,
          dateOfService: '',
          charges: chargeAmount.toFixed(2),
          insurancePaid: insurancePaid.toFixed(2),
          patientOwes: patientResp.toFixed(2),
        });
        totalPatientResponsibility += patientResp;
      }
    }

    // Create the statement with a due date 30 days from now
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 30);

    const statement = await storage.createPatientStatement({
      patientId,
      practiceId: patient.practiceId,
      statementDate: new Date().toISOString().split('T')[0],
      dueDate: dueDate.toISOString().split('T')[0],
      totalCharges: totalPatientResponsibility.toFixed(2),
      patientBalance: totalPatientResponsibility.toFixed(2),
      lineItems,
      status: 'draft',
    });

    res.status(201).json(statement);
  } catch (error) {
    logger.error('Error generating statement', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to generate statement' });
  }
});

// Mark statement as sent
router.post('/:id/statements/:statementId/send', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const statementId = parseInt(req.params.statementId);
    const { method } = req.body; // email, mail, portal

    const statement = await storage.getPatientStatement(statementId);
    if (!statement) {
      return res.status(404).json({ message: 'Statement not found' });
    }

    // Verify statement belongs to this patient
    const patientId = parseInt(req.params.id);
    if (statement.patientId !== patientId) {
      return res.status(403).json({ message: 'Statement does not belong to this patient' });
    }

    const updated = await storage.updatePatientStatement(statementId, {
      status: 'sent',
      sentMethod: method || 'email',
      sentAt: new Date(),
    });

    // Placeholder: In production, this would trigger actual email/mail sending
    logger.info('Statement marked as sent', {
      statementId,
      patientId,
      method: method || 'email',
    });

    res.json(updated);
  } catch (error) {
    logger.error('Error sending statement', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to send statement' });
  }
});

// ==================== PATIENT PAYMENTS ====================

// Get patient payments
router.get('/:id/payments', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const payments = await storage.getPatientPayments(patientId);
    res.json(payments);
  } catch (error) {
    logger.error('Error fetching payments', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch payments' });
  }
});

// Record a patient payment
router.post('/:id/payments', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const { amount, paymentMethod, statementId, referenceNumber, notes } = req.body;

    if (!amount || parseFloat(amount) <= 0) {
      return res.status(400).json({ message: 'Valid payment amount is required' });
    }
    if (!paymentMethod) {
      return res.status(400).json({ message: 'Payment method is required (cash, check, card, ach)' });
    }

    const patient = await storage.getPatient(patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    if (!patient.practiceId) {
      return res.status(400).json({ message: 'Patient has no assigned practice' });
    }

    // If a statementId is provided, verify it belongs to this patient
    if (statementId) {
      const statement = await storage.getPatientStatement(statementId);
      if (!statement || statement.patientId !== patientId) {
        return res.status(400).json({ message: 'Invalid statement ID' });
      }
    }

    // Record the payment
    const payment = await storage.createPatientPayment({
      patientId,
      practiceId: patient.practiceId,
      statementId: statementId || null,
      amount: parseFloat(amount).toFixed(2),
      paymentMethod,
      paymentDate: new Date(),
      referenceNumber: referenceNumber || null,
      notes: notes || null,
    });

    // If linked to a statement, update the statement's paid amount and balance
    if (statementId) {
      await storage.markStatementPaid(statementId, {
        paidAmount: parseFloat(amount).toFixed(2),
        paidAt: new Date(),
      });
    }

    res.status(201).json(payment);
  } catch (error) {
    logger.error('Error recording payment', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to record payment' });
  }
});

// ==================== TREATMENT PLANS ====================

// Get patient's treatment plans
router.get('/:id/treatment-plans', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const plans = await storage.getPatientTreatmentPlans(patientId);
    res.json(plans);
  } catch (error) {
    logger.error('Error fetching patient treatment plans', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch patient treatment plans' });
  }
});

// Get patient's active treatment plan
router.get('/:id/active-treatment-plan', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const plan = await storage.getActiveTreatmentPlan(patientId);
    if (!plan) {
      return res.json(null);
    }
    const planDetails = await storage.getTreatmentPlanWithDetails(plan.id);
    res.json(planDetails);
  } catch (error) {
    logger.error('Error fetching active treatment plan', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch active treatment plan' });
  }
});

// ==================== ASSESSMENTS ====================

// Get patient's assessments
router.get('/:id/assessments', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const templateId = req.query.templateId ? parseInt(req.query.templateId as string) : undefined;
    const assessments = await storage.getPatientAssessments(patientId, templateId);
    res.json(assessments);
  } catch (error) {
    logger.error('Error fetching patient assessments', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch assessments' });
  }
});

// Get patient's assessment history with trend analysis
router.get('/:id/assessments/:templateId/history', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const templateId = parseInt(req.params.templateId);
    const history = await storage.getPatientAssessmentHistory(patientId, templateId);
    res.json(history);
  } catch (error) {
    logger.error('Error fetching assessment history', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch assessment history' });
  }
});

// Get patient's latest assessment for a template
router.get('/:id/assessments/:templateId/latest', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const templateId = parseInt(req.params.templateId);
    const assessment = await storage.getLatestPatientAssessment(patientId, templateId);
    res.json(assessment || null);
  } catch (error) {
    logger.error('Error fetching latest assessment', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch latest assessment' });
  }
});

// Get patient's assessment schedules
router.get('/:id/assessment-schedules', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const schedules = await storage.getPatientAssessmentSchedules(patientId);
    res.json(schedules);
  } catch (error) {
    logger.error('Error fetching assessment schedules', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch assessment schedules' });
  }
});

// ==================== REFERRALS ====================

// Get patient's referrals
router.get('/:id/referrals', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const patientReferrals = await storage.getPatientReferrals(patientId);
    res.json(patientReferrals);
  } catch (error) {
    logger.error('Error fetching patient referrals', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch patient referrals' });
  }
});

// ==================== PAYMENT METHODS ====================

// Get patient's payment methods
router.get('/:id/payment-methods', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const methods = await storage.getPatientPaymentMethods(patientId);
    res.json(methods);
  } catch (error) {
    logger.error('Error fetching payment methods', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch payment methods' });
  }
});

// Get patient's default payment method
router.get('/:id/payment-methods/default', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const method = await storage.getDefaultPaymentMethod(patientId);
    res.json(method || null);
  } catch (error) {
    logger.error('Error fetching default payment method', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch default payment method' });
  }
});

// Add payment method
router.post('/:id/payment-methods', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const method = await storage.createPatientPaymentMethod({
      ...req.body,
      patientId,
    });
    res.status(201).json(method);
  } catch (error) {
    logger.error('Error creating payment method', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create payment method' });
  }
});

// ==================== TRANSACTIONS ====================

// Get patient's transactions
router.get('/:id/transactions', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const transactions = await storage.getPatientPaymentHistory(patientId);
    res.json(transactions);
  } catch (error) {
    logger.error('Error fetching patient transactions', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch patient transactions' });
  }
});

// Get patient's balance
router.get('/:id/balance', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const balance = await storage.getPatientBalance(patientId);
    res.json({ patientId, balance });
  } catch (error) {
    logger.error('Error fetching patient balance', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch patient balance' });
  }
});

// ==================== PAYMENT PLANS ====================

// Get patient's payment plans
router.get('/:id/payment-plans', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const plans = await storage.getPatientPaymentPlans(patientId);
    res.json(plans);
  } catch (error) {
    logger.error('Error fetching patient payment plans', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch patient payment plans' });
  }
});

// ==================== PORTAL ACCESS ====================

// Create or get portal access for a patient
router.post('/:id/portal-access', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const patient = await storage.getPatient(patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    let access = await storage.getPatientPortalAccess(patientId);
    if (!access) {
      if (!patient.practiceId) {
        return res.status(400).json({ message: 'Patient has no assigned practice' });
      }
      access = await storage.createPatientPortalAccess(patientId, patient.practiceId);
    }

    // The portal tokens belong to the patient: staff get the access record
    // without them.
    const { portalToken, magicLinkToken, ...accessWithoutTokens } = access as any;
    res.json(accessWithoutTokens);
  } catch (error) {
    logger.error('Error creating portal access', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create portal access' });
  }
});

// Send magic link to patient
/**
 * POST /api/patients/:id/portal-access/revoke — kill a patient's portal link.
 *
 * getPatientPortalByToken already refuses an inactive row, but nothing in the
 * codebase ever set isActive=false, so a link that went to the wrong person —
 * a forwarded invite, a shared device, an ex-partner — could not be stopped
 * by anyone. Re-inviting did not help either: the invite reused the same
 * token, handing the leaker's copy straight back. This is the stop button.
 *
 * The patient can be re-invited afterwards; that mints a fresh token.
 */
router.post('/:id/portal-access/revoke', isAuthenticated, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id, 10);
    if (!Number.isFinite(patientId)) {
      return res.status(400).json({ message: 'Invalid patient id' });
    }

    // req.patient is set by the tenant guard on /:id routes above.
    const patient = req.patient ?? (await storage.getPatient(patientId));
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    const revoked = await storage.revokePortalAccess(patientId);

    logger.info('Patient portal access revoked', {
      patientId,
      practiceId: patient.practiceId,
      by: req.user?.claims?.sub,
      hadAccess: revoked,
    });

    res.json({
      revoked,
      message: revoked
        ? 'Portal access revoked. Any existing link for this patient no longer works.'
        : 'This patient had no portal access to revoke.',
    });
  } catch (error) {
    logger.error('Error revoking portal access', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ message: 'Failed to revoke portal access' });
  }
});

router.post('/:id/send-portal-link', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const patient = await storage.getPatient(patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    // The link is only ever delivered to the patient by email, so without an
    // address there is nothing to create.
    if (!patient.email) {
      return res.status(400).json({
        message: 'This patient has no email address on file. Add an email address, then send the portal link.',
      });
    }

    // Ensure portal access exists
    let access = await storage.getPatientPortalAccess(patientId);
    if (!access) {
      if (!patient.practiceId) {
        return res.status(400).json({ message: 'Patient has no assigned practice' });
      }
      access = await storage.createPatientPortalAccess(patientId, patient.practiceId);
    }

    // Create magic link
    const magicLink = await storage.createMagicLink(patientId);
    // Built from configuration, NOT the request. req.get('host') is
    // attacker-controlled: a crafted Host header would make us email the
    // patient a real, valid magic link pointing at someone else's server,
    // which then captures the token as the patient clicks it. The invite is
    // trustworthy precisely because it comes from us.
    const portalBaseUrl = process.env.BASE_URL || process.env.APP_URL;
    if (!portalBaseUrl) {
      logger.error('Cannot send portal link: BASE_URL is not configured');
      return res.status(503).json({
        message: 'Portal links are not configured yet. Set BASE_URL before sending invites.',
      });
    }
    const portalUrl = `${portalBaseUrl.replace(/\/$/, '')}/portal/login/${magicLink.token}`;

    // Send email with magic link
    {
      try {
        if (!patient.practiceId) {
          logger.warn('Patient has no assigned practice, using default name');
        }
        const practice = patient.practiceId ? await storage.getPractice(patient.practiceId) : null;
        const practiceName = practice?.name || 'Your Healthcare Provider';

        const { subject, html, text } = portalWelcome({
          patientName: patient.firstName,
          practiceName,
          portalUrl,
        });

        await sendEmail({
          to: patient.email,
          subject,
          html,
          text,
          fromName: practiceName,
        });

        res.json({ message: 'Portal access link sent', email: patient.email });
      } catch (emailError) {
        logger.error('Error sending portal email', { error: emailError instanceof Error ? emailError.message : String(emailError) });
        res.status(502).json({ message: 'The portal link could not be emailed. Please try again.' });
      }
    }
  } catch (error) {
    logger.error('Error sending portal link', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to send portal link' });
  }
});

// ==================== BULK ELIGIBILITY ====================

// Run eligibility checks for multiple patients at once
router.post('/bulk-eligibility', isAuthenticated, async (req: any, res) => {
  try {
    const { patientIds } = req.body;

    if (!Array.isArray(patientIds) || patientIds.length === 0) {
      return res.status(400).json({ message: 'patientIds must be a non-empty array' });
    }

    if (patientIds.length > 50) {
      return res.status(400).json({ message: 'Maximum 50 patients per bulk check' });
    }

    const { StediAdapter } = await import('../payer-integrations/adapters/payers/StediAdapter');
    const { getStediApiKeyForPractice } = await import('../services/stediService');
    const stediKeyInfo = await getStediApiKeyForPractice(getAuthorizedPracticeId(req)).catch(() => null);
    const stediApiKey = stediKeyInfo?.apiKey || process.env.STEDI_API_KEY;

    const summary = {
      checked: 0,
      eligible: 0,
      ineligible: 0,
      errors: 0,
    };
    const results: Array<{
      patientId: number;
      patientName: string;
      status: string;
      eligibility: any;
      error?: string;
    }> = [];

    for (const patientId of patientIds) {
      const id = typeof patientId === 'string' ? parseInt(patientId, 10) : patientId;

      try {
        const patient = await storage.getPatient(id);
        if (!patient) {
          results.push({ patientId: id, patientName: 'Unknown', status: 'error', eligibility: null, error: 'Patient not found' });
          summary.errors++;
          summary.checked++;
          continue;
        }

        if (!patient.insuranceProvider) {
          results.push({ patientId: id, patientName: `${patient.firstName} ${patient.lastName}`, status: 'error', eligibility: null, error: 'No insurance on file' });
          summary.errors++;
          summary.checked++;
          continue;
        }

        let eligibilityResult: any;

        if (stediApiKey && patient.practiceId) {
          try {
            const practice = await storage.getPractice(patient.practiceId);
            const adapter = new StediAdapter(stediApiKey);
            const result = await adapter.checkEligibility({
              providerNpi: practice?.npi || '1234567890',
              providerName: practice?.name || 'Practice',
              memberFirstName: patient.firstName,
              memberLastName: patient.lastName,
              memberDob: patient.dateOfBirth || '',
              memberId: patient.insuranceId || '',
              groupNumber: patient.groupNumber || undefined,
              // Explicit payer ID from the payer-search dropdown wins over
              // name matching — see eligibilityVerificationService.
              tradingPartnerServiceId: patient.insurancePayerId || undefined,
              payerName: patient.insuranceProvider || 'Unknown',
            });

            eligibilityResult = {
              // Three-state; never collapse 'unknown' into 'inactive' (a payer
              // rejection is not a termination — 2026-08-12).
              status: result.eligibility.status ?? (result.eligibility.isEligible ? 'active' : 'unknown'),
              coverageType: result.eligibility.planType || 'Commercial',
              effectiveDate: result.eligibility.effectiveDate,
              terminationDate: result.eligibility.terminationDate,
              copay: result.benefits.copay,
              deductible: result.benefits.deductible?.individual,
              deductibleMet: result.benefits.deductible?.individualMet,
              outOfPocketMax: result.benefits.outOfPocketMax?.individual,
              outOfPocketMet: result.benefits.outOfPocketMax?.individualMet,
              coinsurance: result.benefits.coinsurance,
              visitsAllowed: result.benefits.visitsAllowed,
              visitsUsed: result.benefits.visitsUsed,
              authRequired: result.benefits.priorAuthRequired,
              source: 'stedi',
            };
          } catch (stediError: any) {
            // No mock fallback: fabricated copays/deductibles stored in
            // eligibility_checks read as payer truth to the front desk and to
            // the claim scrubber. Record the failure honestly instead —
            // status 'unknown' + the payer's/transport's actual words.
            logger.warn('Stedi eligibility failed for bulk check', { patientId: id, error: stediError.message });
            await storage.createEligibilityCheck({
              patientId: id,
              insuranceId: null,
              status: 'unknown',
              processingStatus: 'error',
              errorMessage: String(stediError.message ?? stediError).slice(0, 1000),
            } as any);
            results.push({
              patientId: id,
              patientName: `${patient.firstName} ${patient.lastName}`,
              status: 'error',
              eligibility: null,
              error: stediError.message,
            });
            summary.errors++;
            summary.checked++;
            continue;
          }
        } else {
          // Mock data is a demo-practice affordance only. A real practice
          // with no working Stedi key gets an honest error, not invented
          // benefits.
          const practice = patient.practiceId ? await storage.getPractice(patient.practiceId) : null;
          if (!(practice as any)?.isDemo) {
            results.push({
              patientId: id,
              patientName: `${patient.firstName} ${patient.lastName}`,
              status: 'error',
              eligibility: null,
              error: 'Eligibility service is not configured for this practice',
            });
            summary.errors++;
            summary.checked++;
            continue;
          }
          eligibilityResult = generateBulkMockEligibility(patient);
          eligibilityResult.source = 'demo_mock';
        }

        // Store the result
        const savedCheck = await storage.createEligibilityCheck({
          patientId: id,
          insuranceId: null,
          status: eligibilityResult.status,
          coverageType: eligibilityResult.coverageType,
          effectiveDate: eligibilityResult.effectiveDate,
          terminationDate: eligibilityResult.terminationDate,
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

        summary.checked++;
        if (eligibilityResult.status === 'active') {
          summary.eligible++;
        } else {
          summary.ineligible++;
        }

        results.push({
          patientId: id,
          patientName: `${patient.firstName} ${patient.lastName}`,
          status: eligibilityResult.status,
          eligibility: savedCheck,
        });

      } catch (patientError: any) {
        logger.error('Bulk eligibility check failed for patient', { patientId: id, error: patientError.message });
        results.push({ patientId: id, patientName: 'Unknown', status: 'error', eligibility: null, error: patientError.message });
        summary.errors++;
        summary.checked++;
      }

      // Small delay between checks to respect rate limits (200ms)
      if (patientIds.indexOf(patientId) < patientIds.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }

    res.json({ summary, results });
  } catch (error) {
    logger.error('Bulk eligibility check failed', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to run bulk eligibility checks' });
  }
});

// Helper: generate mock eligibility for bulk checks (deterministic per patient)
function generateBulkMockEligibility(patient: any) {
  const patientSeed = patient?.id || 1;
  const consistentRandom = (patientSeed * 9301 + 49297) % 233280 / 233280;

  let status: 'active' | 'inactive' | 'unknown';
  if (consistentRandom < 0.95) {
    status = 'active';
  } else if (consistentRandom < 0.98) {
    status = 'inactive';
  } else {
    status = 'unknown';
  }

  if (status !== 'active') {
    return {
      status,
      coverageType: null,
      effectiveDate: null,
      terminationDate: status === 'inactive' ? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0] : null,
      copay: null,
      deductible: null,
      deductibleMet: null,
      outOfPocketMax: null,
      outOfPocketMet: null,
      coinsurance: null,
      visitsAllowed: null,
      visitsUsed: null,
      authRequired: null,
    };
  }

  const coverageTypes = ['PPO', 'HMO', 'POS', 'EPO'];
  const copayOptions = [20, 25, 30, 35, 40, 50];
  const deductibleOptions = [500, 1000, 1500, 2000, 2500, 3000];
  const outOfPocketOptions = [3000, 4000, 5000, 6000, 7500, 8000];
  const visitLimits = [30, 40, 50, 60];

  // Use deterministic values based on patient seed
  const idx = (n: number) => Math.floor(((patientSeed * 7 + n * 13) % 100) / 100 * n) % n;
  const coverageType = coverageTypes[idx(coverageTypes.length)];
  const copay = copayOptions[idx(copayOptions.length)];
  const deductible = deductibleOptions[idx(deductibleOptions.length)];
  const deductibleMet = Math.round(deductible * consistentRandom * 100) / 100;
  const outOfPocketMax = outOfPocketOptions[idx(outOfPocketOptions.length)];
  const outOfPocketMet = Math.round(outOfPocketMax * consistentRandom * 0.5 * 100) / 100;
  const coinsurance = [10, 20, 30][idx(3)];
  const visitsAllowed = visitLimits[idx(visitLimits.length)];
  const visitsUsed = Math.floor(consistentRandom * visitsAllowed * 0.6);
  const authRequired = consistentRandom < 0.3;

  const currentYear = new Date().getFullYear();

  return {
    status,
    coverageType,
    effectiveDate: new Date(currentYear - 1, 0, 1).toISOString().split('T')[0],
    terminationDate: new Date(currentYear, 11, 31).toISOString().split('T')[0],
    copay,
    deductible,
    deductibleMet,
    outOfPocketMax,
    outOfPocketMet,
    coinsurance,
    visitsAllowed,
    visitsUsed,
    authRequired,
  };
}

// ==================== INSURANCE DATA ====================

// Refresh patient insurance data via Stedi
router.post('/:id/insurance-data/refresh', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id, 10);
    const patient = await storage.getPatient(patientId);
    if (!patient) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    const creds = await storage.getPayerCredentials(patient.practiceId, 'stedi');
    if (!creds) {
      return res.status(400).json({ message: 'Clearinghouse not configured' });
    }

    const { StediAdapter } = await import('../payer-integrations/adapters/payers/StediAdapter');
    const adapter = new StediAdapter((creds.credentials as any).apiKey);
    const practice = await storage.getPractice(patient.practiceId);
    const result = await adapter.checkEligibility({
      providerNpi: practice?.npi || '',
      providerName: practice?.name || '',
      memberFirstName: patient.firstName,
      memberLastName: patient.lastName,
      memberDob: patient.dateOfBirth || '',
      memberId: patient.insuranceId || '',
      payerName: patient.insuranceProvider || '',
    });

    const auth = await storage.getPatientInsuranceAuth(patientId);
    await storage.cacheInsuranceData({
      patientId,
      practiceId: patient.practiceId,
      authorizationId: auth?.id || 0,
      dataType: 'eligibility',
      normalizedData: result.eligibility as any,
      rawResponse: result.raw || null,
      status: 'success',
      fetchedAt: new Date(),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });

    res.json({ eligibility: result.eligibility, benefits: result.benefits, verifiedAt: new Date().toISOString() });
  } catch (error) {
    logger.error('Insurance data refresh failed', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Eligibility check failed' });
  }
});

// Get patient insurance data from cache
router.get('/:id/insurance-data', isAuthenticated, requirePatientConsent, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id, 10);
    const cached = await storage.getCachedInsuranceData(patientId);
    if (!cached) {
      return res.json({ eligibility: null, benefits: null, verifiedAt: null });
    }
    res.json(cached);
  } catch (error) {
    logger.error('Error fetching insurance data', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch insurance data' });
  }
});

// ==================== INSURANCE CARD IMAGES ====================

// Upload insurance card images (front and back) for a patient
router.post('/:id/insurance-cards', isAuthenticated, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id, 10);
    const { authorized, error } = await verifyPatientAccess(req, patientId);
    if (!authorized) {
      return res.status(error === 'Patient not found' ? 404 : 403).json({ message: error });
    }

    const { front, back } = req.body;

    if (!front && !back) {
      return res.status(400).json({ message: 'At least one card image (front or back) is required' });
    }

    // Validate base64 data URIs
    const dataUriPattern = /^data:image\/(jpeg|jpg|png|heic|heif|webp);base64,/;
    if (front && !dataUriPattern.test(front)) {
      return res.status(400).json({ message: 'Invalid front card image format. Must be a base64-encoded image.' });
    }
    if (back && !dataUriPattern.test(back)) {
      return res.status(400).json({ message: 'Invalid back card image format. Must be a base64-encoded image.' });
    }

    // Size check: ~5MB base64 is roughly 6.67MB string
    const MAX_BASE64_SIZE = 7 * 1024 * 1024;
    if (front && front.length > MAX_BASE64_SIZE) {
      return res.status(400).json({ message: 'Front card image is too large (max 5MB)' });
    }
    if (back && back.length > MAX_BASE64_SIZE) {
      return res.status(400).json({ message: 'Back card image is too large (max 5MB)' });
    }

    // Get existing patient data and merge insurance card images into intakeData
    const patient = await storage.getPatient(patientId);
    const existingIntakeData = (patient?.intakeData as Record<string, unknown>) || {};
    const updatedIntakeData = {
      ...existingIntakeData,
      ...(front !== undefined && { insuranceCardFront: front }),
      ...(back !== undefined && { insuranceCardBack: back }),
      insuranceCardUploadedAt: new Date().toISOString(),
    };

    await storage.updatePatient(patientId, { intakeData: updatedIntakeData });

    logger.info('Insurance card images uploaded', { patientId, hasFront: !!front, hasBack: !!back });
    res.json({ success: true, message: 'Insurance card images saved' });
  } catch (error) {
    logger.error('Error uploading insurance cards', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to upload insurance card images' });
  }
});

// POST /api/patients/:id/insurance-cards/scan — OCR a card image via
// Claude vision. Pure extraction; does NOT save anything. Frontend shows
// the extracted fields in a confirmation step, user edits if needed,
// then saves via the normal PATCH /patients/:id flow.
router.post('/:id/insurance-cards/scan', isAuthenticated, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id, 10);
    const { authorized, error } = await verifyPatientAccess(req, patientId);
    if (!authorized) {
      return res.status(error === 'Patient not found' ? 404 : 403).json({ error });
    }
    const { front, back } = req.body || {};
    if (!front || typeof front !== 'string') {
      return res.status(400).json({ error: 'front (base64 or data URL) is required' });
    }
    // Reuse the same validation we use for upload: images only, reasonable size.
    const imageRe = /^data:image\/(jpeg|jpg|png|heic|heif|webp);base64,/i;
    if (!imageRe.test(front)) {
      return res.status(400).json({
        error: 'front must be a JPEG/PNG/HEIC/HEIF/WEBP data URL',
      });
    }
    if (back && typeof back === 'string' && !imageRe.test(back)) {
      return res.status(400).json({
        error: 'back must be a JPEG/PNG/HEIC/HEIF/WEBP data URL',
      });
    }
    // 7 MB per image (roughly 5MB decoded) — same cap as the upload path.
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

    logger.info('Insurance card scanned', {
      patientId,
      confidence: result.confidence,
      processingTimeMs: result.processingTimeMs,
      hasBack: !!back,
    });

    res.json(result);
  } catch (error) {
    logger.error('Error scanning insurance card', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to scan insurance card' });
  }
});

// Get insurance card images for a patient
router.get('/:id/insurance-cards', isAuthenticated, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id, 10);
    const { authorized, patient, error } = await verifyPatientAccess(req, patientId);
    if (!authorized) {
      return res.status(error === 'Patient not found' ? 404 : 403).json({ message: error });
    }

    const intakeData = (patient?.intakeData as Record<string, unknown>) || {};

    res.json({
      front: intakeData.insuranceCardFront || null,
      back: intakeData.insuranceCardBack || null,
      uploadedAt: intakeData.insuranceCardUploadedAt || null,
    });
  } catch (error) {
    logger.error('Error fetching insurance cards', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch insurance card images' });
  }
});

export default router;
