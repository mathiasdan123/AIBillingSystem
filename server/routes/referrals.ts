/**
 * Referral Routes
 *
 * Handles:
 * - /api/referral-sources/* - Referral source CRUD
 * - /api/referrals/* - Referral CRUD, stats, status updates
 * - /api/referrals/:id/communications/* - Referral communications
 */

import { Router } from 'express';
import { z } from 'zod';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import logger from '../services/logger';
import { callerPracticeOrRefuse, getAuthorizedPracticeId } from '../utils/practiceScope';
import { parseRefId } from '../utils/clinicalOwnership';
import { coerceTimestamps, InvalidFieldError, pickAllowed } from '../utils/sanitizeUpdate';

const router = Router();

const SOURCE_NOT_FOUND = { message: 'Referral source not found' };
const REFERRAL_NOT_FOUND = { message: 'Referral not found' };

/**
 * A referral source / referral of the caller's own practice, or undefined.
 * A record of another practice reads exactly like one that does not exist.
 */
async function ownReferralSource(id: unknown, practiceId: number) {
  const sourceId = parseRefId(id);
  if (sourceId === null) return undefined;
  const source = await storage.getReferralSource(sourceId);
  return source && source.practiceId === practiceId ? source : undefined;
}
async function ownReferral(id: unknown, practiceId: number) {
  const referralId = parseRefId(id);
  if (referralId === null) return undefined;
  const referral = await storage.getReferral(referralId);
  return referral && referral.practiceId === practiceId ? referral : undefined;
}

/** What an update to a referral source may change: its descriptive fields. */
const SOURCE_UPDATABLE = [
  'type', 'name', 'organization', 'specialty', 'email', 'phone', 'fax', 'address', 'npi', 'credentials', 'notes', 'isActive',
] as const;
/**
 * What an update to a referral may change. Not the patient, and not who last
 * changed the status or when: those are not taken from a request body.
 */
const REFERRAL_UPDATABLE = [
  'direction', 'referralSourceId', 'externalProviderName', 'externalProviderOrg', 'externalProviderPhone',
  'externalProviderFax', 'externalProviderEmail', 'referralDate', 'receivedDate', 'reason', 'diagnosisCodes',
  'urgency', 'status', 'referredToSpecialty', 'referralLetterSent', 'referralLetterSentAt', 'firstContactDate',
  'firstAppointmentDate', 'appointmentId', 'authorizationRequired', 'authorizationNumber', 'authorizationStatus',
  'followUpRequired', 'followUpDate', 'followUpCompleted', 'followUpNotes', 'notes', 'internalNotes',
] as const;
/** What a new referral may carry: the same fields, and the patient it is for. */
const REFERRAL_CREATABLE = [...REFERRAL_UPDATABLE, 'patientId'] as const;
/** What a new communication on a referral may carry. Not its referral, and not who filed it. */
const COMMUNICATION_FIELDS = ['type', 'direction', 'subject', 'content', 'sentAt', 'receivedAt', 'attachments'] as const;

/** Non-empty text (after trimming). */
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const isHttpUrl = (value: string) => {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * What a communication's free fields may hold. The subject fits its column
 * (255 characters). Attachments are a short list of {name, url, type}; other
 * keys are dropped and the url must be http or https.
 */
const communicationExtrasSchema = z.object({
  subject: z.string().max(255).nullable().optional(),
  attachments: z
    .array(
      z.object({
        name: z.string().min(1).max(255),
        url: z.string().max(2048).refine(isHttpUrl, 'url must be http or https'),
        type: z.string().max(100).optional(),
      }),
    )
    .max(20)
    .nullable()
    .optional(),
});

const named = (value: unknown) => value !== undefined && value !== null && value !== '';

/**
 * The records a referral body may point at -- a patient, a referral source,
 * an appointment -- must each belong to `practiceId`. Returns the message to
 * answer 404 with for the first one that does not, or null when all do.
 */
async function foreignReference(body: any, practiceId: number): Promise<string | null> {
  if (named(body?.patientId)) {
    const id = parseRefId(body.patientId);
    const patient = id === null ? undefined : await storage.getPatient(id);
    if (!patient || patient.practiceId !== practiceId) return 'Patient not found';
  }
  if (named(body?.referralSourceId)) {
    if (!(await ownReferralSource(body.referralSourceId, practiceId))) return SOURCE_NOT_FOUND.message;
  }
  if (named(body?.appointmentId)) {
    const id = parseRefId(body.appointmentId);
    const appointment = id === null ? undefined : await storage.getAppointment(id);
    if (!appointment || appointment.practiceId !== practiceId) return 'Appointment not found';
  }
  return null;
}

// ==================== REFERRAL SOURCES ====================

router.get('/referral-sources', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const filters = {
      type: req.query.type as string | undefined,
      isActive: req.query.isActive === 'true' ? true : req.query.isActive === 'false' ? false : undefined,
    };
    const sources = await storage.getReferralSources(practiceId, filters);
    res.json(sources);
  } catch (error) {
    logger.error('Error fetching referral sources', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch referral sources' });
  }
});

router.get('/referral-sources/:id', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const source = await ownReferralSource(req.params.id, practiceId);
    if (!source) return res.status(404).json(SOURCE_NOT_FOUND);
    res.json(source);
  } catch (error) {
    logger.error('Error fetching referral source', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch referral source' });
  }
});

router.post('/referral-sources', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    // The same named fields an update may carry, filed under the caller's practice.
    const fields = pickAllowed(req.body, SOURCE_UPDATABLE);
    // type and name are required columns; name fits its 255-character column.
    if (!isText(fields.type) || !isText(fields.name) || fields.name.length > 255) {
      return res.status(400).json({ message: 'type and name are required, and name is at most 255 characters' });
    }
    const source = await storage.createReferralSource({ ...fields, practiceId } as any);
    res.status(201).json(source);
  } catch (error) {
    logger.error('Error creating referral source', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create referral source' });
  }
});

router.patch('/referral-sources/:id', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownReferralSource(req.params.id, practiceId);
    if (!existing) return res.status(404).json(SOURCE_NOT_FOUND);
    const source = await storage.updateReferralSource(existing.id, pickAllowed(req.body, SOURCE_UPDATABLE));
    if (!source) return res.status(404).json(SOURCE_NOT_FOUND);
    res.json(source);
  } catch (error) {
    logger.error('Error updating referral source', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update referral source' });
  }
});

router.delete('/referral-sources/:id', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownReferralSource(req.params.id, practiceId);
    if (!existing) return res.status(404).json(SOURCE_NOT_FOUND);
    await storage.deleteReferralSource(existing.id);
    res.json({ message: 'Referral source deleted' });
  } catch (error) {
    logger.error('Error deleting referral source', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to delete referral source' });
  }
});

// ==================== REFERRALS ====================

router.get('/referrals', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const filters = {
      direction: req.query.direction as string | undefined,
      status: req.query.status as string | undefined,
      patientId: req.query.patientId ? parseInt(req.query.patientId as string) : undefined,
      referralSourceId: req.query.referralSourceId ? parseInt(req.query.referralSourceId as string) : undefined,
      startDate: req.query.startDate ? new Date(req.query.startDate as string) : undefined,
      endDate: req.query.endDate ? new Date(req.query.endDate as string) : undefined,
    };
    const referralsList = await storage.getReferrals(practiceId, filters);
    res.json(referralsList);
  } catch (error) {
    logger.error('Error fetching referrals', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch referrals' });
  }
});

router.get('/referrals/stats', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const startDate = req.query.startDate ? new Date(req.query.startDate as string) : undefined;
    const endDate = req.query.endDate ? new Date(req.query.endDate as string) : undefined;
    const stats = await storage.getReferralStats(practiceId, startDate, endDate);
    res.json(stats);
  } catch (error) {
    logger.error('Error fetching referral stats', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch referral stats' });
  }
});

router.get('/referrals/pending', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const pending = await storage.getPendingReferrals(practiceId);
    res.json(pending);
  } catch (error) {
    logger.error('Error fetching pending referrals', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch pending referrals' });
  }
});

router.get('/referrals/needs-followup', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const needsFollowUp = await storage.getReferralsNeedingFollowUp(practiceId);
    res.json(needsFollowUp);
  } catch (error) {
    logger.error('Error fetching referrals needing follow-up', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch referrals needing follow-up' });
  }
});

router.get('/referrals/:id', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownReferral(req.params.id, practiceId);
    if (!existing) return res.status(404).json(REFERRAL_NOT_FOUND);
    const referralDetails = await storage.getReferralWithDetails(existing.id);
    if (!referralDetails) return res.status(404).json(REFERRAL_NOT_FOUND);
    // A source is shown only when it is this practice's own.
    const source = referralDetails.source && referralDetails.source.practiceId === practiceId
      ? referralDetails.source
      : null;
    res.json({ ...referralDetails, source });
  } catch (error) {
    logger.error('Error fetching referral', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch referral' });
  }
});

router.post('/referrals', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    // The fields an update may carry, and the patient. Who last changed the
    // status, and when, is not taken from a request body here either.
    const fields = pickAllowed(req.body, REFERRAL_CREATABLE);
    // direction, referralDate and reason are required columns; the date column takes a calendar date.
    if (!isText(fields.direction) || !isText(fields.reason) || !isText(fields.referralDate)) {
      return res.status(400).json({ message: 'direction, referralDate and reason are required' });
    }
    if (!/^\d{4}-\d{2}-\d{2}/.test(fields.referralDate) || Number.isNaN(new Date(fields.referralDate).getTime())) {
      return res.status(400).json({ message: 'referralDate is not a valid date' });
    }
    const foreign = await foreignReference(fields, practiceId);
    if (foreign) return res.status(404).json({ message: foreign });
    try {
      coerceTimestamps(fields, ['referralLetterSentAt']);
    } catch (error) {
      if (error instanceof InvalidFieldError) return res.status(400).json({ message: error.message });
      throw error;
    }
    // Filed under the caller's practice, whatever the body says.
    const referral = await storage.createReferral({ ...fields, practiceId } as any);
    res.status(201).json(referral);
  } catch (error) {
    logger.error('Error creating referral', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create referral' });
  }
});

router.patch('/referrals/:id', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownReferral(req.params.id, practiceId);
    if (!existing) return res.status(404).json(REFERRAL_NOT_FOUND);
    // Only the listed fields can be changed here. The patient is not one of
    // them; a source or appointment is, but only to one of the same practice.
    const updates = pickAllowed(req.body, REFERRAL_UPDATABLE);
    const foreign = await foreignReference(updates, practiceId);
    if (foreign) return res.status(404).json({ message: foreign });
    try {
      coerceTimestamps(updates, ['referralLetterSentAt']);
    } catch (error) {
      if (error instanceof InvalidFieldError) return res.status(400).json({ message: error.message });
      throw error;
    }
    const referral = await storage.updateReferral(existing.id, updates);
    if (!referral) return res.status(404).json(REFERRAL_NOT_FOUND);
    res.json(referral);
  } catch (error) {
    logger.error('Error updating referral', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update referral' });
  }
});

router.post('/referrals/:id/status', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownReferral(req.params.id, practiceId);
    if (!existing) return res.status(404).json(REFERRAL_NOT_FOUND);
    const { status } = req.body ?? {};
    // Who changed it is the signed-in user, never a value from the body.
    const referral = await storage.updateReferralStatus(existing.id, status, req.user?.claims?.sub);
    if (!referral) return res.status(404).json(REFERRAL_NOT_FOUND);
    res.json(referral);
  } catch (error) {
    logger.error('Error updating referral status', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update referral status' });
  }
});

// ==================== REFERRAL COMMUNICATIONS ====================

router.get('/referrals/:id/communications', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownReferral(req.params.id, practiceId);
    if (!existing) return res.status(404).json(REFERRAL_NOT_FOUND);
    const communications = await storage.getReferralCommunications(existing.id);
    res.json(communications);
  } catch (error) {
    logger.error('Error fetching referral communications', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch referral communications' });
  }
});

router.post('/referrals/:id/communications', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownReferral(req.params.id, practiceId);
    if (!existing) return res.status(404).json(REFERRAL_NOT_FOUND);
    const fields = pickAllowed(req.body, COMMUNICATION_FIELDS);
    if (!named(fields.type) || !named(fields.direction)) {
      return res.status(400).json({ message: 'type and direction are required' });
    }
    const extras = communicationExtrasSchema.safeParse({ subject: fields.subject, attachments: fields.attachments });
    if (!extras.success) {
      return res.status(400).json({ message: 'subject must be at most 255 characters and attachments a list of at most 20 {name, url, type} with an http(s) url', error: 'invalid_communication' });
    }
    if (extras.data.subject !== undefined) fields.subject = extras.data.subject;
    if (extras.data.attachments !== undefined) fields.attachments = extras.data.attachments;
    try {
      coerceTimestamps(fields, ['sentAt', 'receivedAt']);
    } catch (error) {
      if (error instanceof InvalidFieldError) return res.status(400).json({ message: error.message });
      throw error;
    }
    // Filed on the referral in the path, by the signed-in user.
    const communication = await storage.createReferralCommunication({
      ...fields,
      referralId: existing.id,
      sentBy: req.user?.claims?.sub,
    } as any);
    res.status(201).json(communication);
  } catch (error) {
    logger.error('Error creating referral communication', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create referral communication' });
  }
});

export default router;
