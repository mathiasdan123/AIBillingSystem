/**
 * Waitlist Routes
 *
 * Handles:
 * - GET /api/waitlist - List waitlist entries with filters
 * - GET /api/waitlist/stats - Get waitlist statistics (count, avg wait, fill rate)
 * - GET /api/waitlist/:id - Get single waitlist entry
 * - POST /api/waitlist - Create waitlist entry
 * - PUT /api/waitlist/:id - Update waitlist entry
 * - PATCH /api/waitlist/:id - Partial update (backward compat)
 * - DELETE /api/waitlist/:id - Delete waitlist entry
 * - POST /api/waitlist/auto-fill - Auto-find and offer cancelled slot to waitlist
 * - POST /api/waitlist/:id/accept - Patient accepts offered slot
 * - POST /api/waitlist/:id/decline - Patient declines offered slot, offer to next
 * - POST /api/waitlist/find-matches - Find matching entries for cancellation slot
 * - POST /api/waitlist/:id/notify - Notify waitlist patient about opening
 * - POST /api/waitlist/:id/schedule - Mark waitlist entry as scheduled
 * - POST /api/waitlist/expire - Expire old waitlist entries
 *
 * Mounted at /api so all paths include their full prefix.
 */

import { refuseSendRequestInDemo } from '../services/demoOutbound';
import { Router, type Response, type NextFunction } from 'express';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import logger from '../services/logger';
import { weekdayOfDateString, formatDateOnlyLong } from '../utils/dateOnly';
import { zonedInstant } from '../utils/timezone';
import { callerPracticeOrRefuse, getAuthorizedPracticeId } from '../utils/practiceScope';
import { parseRefId } from '../utils/clinicalOwnership';
import { coerceTimestamps, InvalidFieldError, pickAllowed } from '../utils/sanitizeUpdate';

const router = Router();

const ENTRY_NOT_FOUND = { message: 'Waitlist entry not found' };

/**
 * A waitlist entry of the caller's own practice, or undefined. An entry of
 * another practice reads exactly like one that does not exist.
 */
async function ownWaitlistEntry(id: unknown, practiceId: number) {
  const entryId = parseRefId(id);
  if (entryId === null) return undefined;
  const entry = await storage.getWaitlistEntry(entryId);
  return entry && entry.practiceId === practiceId ? entry : undefined;
}

/**
 * What a new waitlist entry or an update to one may carry: what the patient
 * asked for and how staff rank it. The offer, notification and scheduling columns are
 * written by the offer, notify, accept, decline and schedule routes only.
 */
const WAITLIST_UPDATABLE = [
  'therapistId', 'preferredDays', 'preferredTimeStart', 'preferredTimeEnd', 'appointmentType',
  'priority', 'status', 'reason', 'notes', 'expiresAt',
] as const;
/** The statuses staff set by hand. The others belong to the routes named above. */
const WAITLIST_STAFF_STATUSES = ['waiting', 'cancelled'];

type Refusal = { refuse: number; message: string };

/**
 * The update to apply for a request body, or the refusal to answer with.
 * Fields outside the list are dropped, as the storage layer already dropped
 * the id, practice and patient.
 */
async function waitlistUpdates(body: unknown, existing: { status: string | null }, practiceId: number): Promise<{ updates: Record<string, any> } | Refusal> {
  const updates = pickAllowed(body, WAITLIST_UPDATABLE);
  if ('status' in updates) {
    if (updates.status === existing.status) delete updates.status;
    else if (!WAITLIST_STAFF_STATUSES.includes(updates.status)) {
      return { refuse: 400, message: 'That status is set by the offer, accept, decline and schedule actions.' };
    }
  }
  if ('therapistId' in updates) {
    if (updates.therapistId === null || updates.therapistId === '') updates.therapistId = null;
    else {
      // A preferred therapist is a member of the caller's practice. Anyone
      // else reads exactly like a user that does not exist.
      const therapist = typeof updates.therapistId === 'string' ? await storage.getUser(updates.therapistId) : undefined;
      if (!therapist || therapist.practiceId !== practiceId) return { refuse: 404, message: 'Therapist not found' };
    }
  }
  try {
    coerceTimestamps(updates, ['expiresAt']);
  } catch (error) {
    if (error instanceof InvalidFieldError) return { refuse: 400, message: error.message };
    throw error;
  }
  return { updates };
}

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

// ==================== WAITLIST CRUD ====================

// Get waitlist entries
router.get('/waitlist', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const filters = {
      status: req.query.status as string | undefined,
      therapistId: req.query.therapistId as string | undefined,
      patientId: req.query.patientId ? parseInt(req.query.patientId as string) : undefined,
      priority: req.query.priority ? parseInt(req.query.priority as string) : undefined,
    };
    const entries = await storage.getWaitlist(practiceId, filters);
    res.json(entries);
  } catch (error) {
    logger.error('Error fetching waitlist', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch waitlist' });
  }
});

// Get waitlist statistics (enhanced with fill rate)
router.get('/waitlist/stats', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const stats = await storage.getWaitlistStats(practiceId);

    // Calculate fill rate and monthly stats from all entries
    const allEntries = await storage.getWaitlist(practiceId);
    const scheduledCount = allEntries.filter((e: any) => e.status === 'scheduled').length;
    const expiredOrCancelledCount = allEntries.filter((e: any) =>
      e.status === 'expired' || e.status === 'cancelled'
    ).length;
    const totalResolved = scheduledCount + expiredOrCancelledCount;
    const fillRate = totalResolved > 0 ? Math.round((scheduledCount / totalResolved) * 100) : 0;

    // Count slots filled this month
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const filledThisMonth = allEntries.filter((e: any) => {
      if (e.status !== 'scheduled') return false;
      const updated = new Date(e.updatedAt);
      return updated >= monthStart;
    }).length;

    // Count offered entries
    const offeredCount = allEntries.filter((e: any) => e.status === 'offered').length;

    res.json({
      ...stats,
      offered: offeredCount,
      fillRate,
      filledThisMonth,
    });
  } catch (error) {
    logger.error('Error fetching waitlist stats', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch waitlist stats' });
  }
});

// Get a single waitlist entry
router.get('/waitlist/:id', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const entry = await ownWaitlistEntry(req.params.id, practiceId);
    if (!entry) return res.status(404).json(ENTRY_NOT_FOUND);
    res.json(entry);
  } catch (error) {
    logger.error('Error fetching waitlist entry', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch waitlist entry' });
  }
});

// Create a new waitlist entry
router.post('/waitlist', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    // The patient must be a patient of the caller's practice. Anything else
    // reads exactly like a patient that does not exist.
    const patientId = parseRefId(req.body?.patientId);
    const patient = patientId === null ? undefined : await storage.getPatient(patientId);
    if (!patient || patientId === null || patient.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    // The same named fields an update may carry. A new entry starts as
    // waiting, filed under the caller's practice and the patient checked above.
    const allowed = await waitlistUpdates(req.body, { status: 'waiting' }, practiceId);
    if ('refuse' in allowed) return res.status(allowed.refuse).json({ message: allowed.message });
    if ('status' in allowed.updates) return res.status(400).json({ message: 'A new waitlist entry starts as waiting.' });
    const entry = await storage.createWaitlistEntry({ ...allowed.updates, patientId, practiceId } as any);
    res.status(201).json(entry);
  } catch (error) {
    logger.error('Error creating waitlist entry', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create waitlist entry' });
  }
});

// Update a waitlist entry (PUT)
router.put('/waitlist/:id', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownWaitlistEntry(req.params.id, practiceId);
    if (!existing) return res.status(404).json(ENTRY_NOT_FOUND);
    const allowed = await waitlistUpdates(req.body, existing, practiceId);
    if ('refuse' in allowed) return res.status(allowed.refuse).json({ message: allowed.message });
    const entry = await storage.updateWaitlistEntry(existing.id, allowed.updates);
    res.json(entry);
  } catch (error) {
    logger.error('Error updating waitlist entry', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update waitlist entry' });
  }
});

// Update a waitlist entry (PATCH - backward compat)
router.patch('/waitlist/:id', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownWaitlistEntry(req.params.id, practiceId);
    if (!existing) return res.status(404).json(ENTRY_NOT_FOUND);
    const allowed = await waitlistUpdates(req.body, existing, practiceId);
    if ('refuse' in allowed) return res.status(allowed.refuse).json({ message: allowed.message });
    const entry = await storage.updateWaitlistEntry(existing.id, allowed.updates);
    res.json(entry);
  } catch (error) {
    logger.error('Error updating waitlist entry', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update waitlist entry' });
  }
});

// Delete a waitlist entry
router.delete('/waitlist/:id', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownWaitlistEntry(req.params.id, practiceId);
    if (!existing) return res.status(404).json(ENTRY_NOT_FOUND);
    await storage.deleteWaitlistEntry(existing.id);
    res.json({ message: 'Waitlist entry deleted' });
  } catch (error) {
    logger.error('Error deleting waitlist entry', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to delete waitlist entry' });
  }
});

// ==================== AUTO-FILL SYSTEM ====================

/**
 * POST /api/waitlist/auto-fill
 *
 * When an appointment is cancelled, automatically find matching waitlist patients.
 * Matches by: therapist preference, day of week, time window, appointment type.
 * Ranks by priority (desc), then wait time (longest first).
 * Offers the slot to the top match with a 24-hour response deadline.
 */
router.post('/waitlist/auto-fill', isAuthenticated, async (req: any, res) => {
  try {
    const { appointmentId, therapistId, date, startTime, endTime, appointmentType } = req.body;
    const practiceId = getAuthorizedPracticeId(req);

    if (!date || !startTime) {
      return res.status(400).json({ message: 'date and startTime are required' });
    }

    const result = await autoFillSlot(practiceId, {
      appointmentId,
      therapistId,
      date,
      startTime,
      endTime,
      appointmentType,
    });

    res.json(result);
  } catch (error) {
    logger.error('Error auto-filling waitlist slot', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to auto-fill slot' });
  }
});

/**
 * POST /api/waitlist/:id/accept
 * Patient accepts the offered slot, creates an appointment.
 */
router.post('/waitlist/:id/accept', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const entry = await ownWaitlistEntry(req.params.id, practiceId);
    if (!entry) return res.status(404).json(ENTRY_NOT_FOUND);
    const entryId = entry.id;
    if (entry.status !== 'offered') {
      return res.status(400).json({ message: 'Entry is not in offered status' });
    }

    // Check if respondBy deadline has passed
    if (entry.respondBy && new Date(entry.respondBy) < new Date()) {
      await storage.updateWaitlistEntry(entryId, {
        status: 'waiting',
        offeredAt: null,
        offeredSlot: null,
        respondBy: null,
      } as any);
      return res.status(400).json({ message: 'Offer has expired. The slot may no longer be available.' });
    }

    const offeredSlot = entry.offeredSlot as { date: string; startTime: string; endTime: string } | null;
    if (!offeredSlot) {
      return res.status(400).json({ message: 'No offered slot data found' });
    }

    // Create appointment from the offered slot
    const appointment = await storage.createAppointment({
      practiceId: entry.practiceId,
      patientId: entry.patientId,
      therapistId: entry.therapistId || undefined,
      title: entry.appointmentType || 'Waitlist Appointment',
      startTime: zonedInstant(offeredSlot.date, offeredSlot.startTime),
      endTime: zonedInstant(offeredSlot.date, offeredSlot.endTime),
      status: 'scheduled',
      notes: `Booked from waitlist entry #${entryId}`,
    });

    // Mark waitlist entry as scheduled
    await storage.updateWaitlistEntry(entryId, {
      status: 'scheduled',
      scheduledAppointmentId: appointment.id,
    } as any);

    logger.info('Waitlist entry accepted and appointment created', {
      waitlistEntryId: entryId,
      appointmentId: appointment.id,
    });

    res.json({
      message: 'Slot accepted and appointment created',
      appointment,
      waitlistEntry: { ...entry, status: 'scheduled', scheduledAppointmentId: appointment.id },
    });
  } catch (error) {
    logger.error('Error accepting waitlist offer', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to accept waitlist offer' });
  }
});

/**
 * POST /api/waitlist/:id/decline
 * Patient declines the offered slot. Reverts to waiting and offers to next match.
 */
router.post('/waitlist/:id/decline', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const entry = await ownWaitlistEntry(req.params.id, practiceId);
    if (!entry) return res.status(404).json(ENTRY_NOT_FOUND);
    const entryId = entry.id;
    if (entry.status !== 'offered') {
      return res.status(400).json({ message: 'Entry is not in offered status' });
    }

    const offeredSlot = entry.offeredSlot as { date: string; startTime: string; endTime: string } | null;

    // Revert entry back to waiting
    await storage.updateWaitlistEntry(entryId, {
      status: 'waiting',
      offeredAt: null,
      offeredSlot: null,
      respondBy: null,
    } as any);

    logger.info('Waitlist offer declined', { waitlistEntryId: entryId });

    // Offer to next match
    let nextOffer = null;
    if (offeredSlot) {
      nextOffer = await autoFillSlot(entry.practiceId, {
        therapistId: entry.therapistId || undefined,
        date: offeredSlot.date,
        startTime: offeredSlot.startTime,
        endTime: offeredSlot.endTime,
        appointmentType: entry.appointmentType || undefined,
        excludeEntryIds: [entryId],
      });
    }

    res.json({
      message: 'Offer declined',
      nextOffer,
    });
  } catch (error) {
    logger.error('Error declining waitlist offer', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to decline waitlist offer' });
  }
});

// ==================== LEGACY ENDPOINTS ====================

// Find matching waitlist entries for a cancellation slot
router.post('/waitlist/find-matches', isAuthenticated, async (req: any, res) => {
  try {
    const { therapistId, date, time } = req.body;
    const practiceId = getAuthorizedPracticeId(req);
    const matches = await storage.getWaitlistForSlot(
      practiceId,
      therapistId,
      // Pass the raw string: the storage layer derives the weekday from the
      // date parts, avoiding the UTC-midnight-vs-local-day parsing trap.
      date,
      time
    );
    res.json(matches);
  } catch (error) {
    logger.error('Error finding waitlist matches', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to find waitlist matches' });
  }
});

/**
 * POST /api/waitlist/:id/confirm-offer — the therapist confirms the freed
 * slot is real and wants it filled; only now does the family get contacted.
 */
router.post('/waitlist/:id/confirm-offer', isAuthenticated, async (req: any, res) => {
  try {
    const entryId = parseInt(req.params.id);
    const practiceId = getAuthorizedPracticeId(req);
    const entry = await storage.getWaitlistEntry(entryId);
    if (!entry || entry.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Waitlist entry not found' });
    }
    if (entry.status !== 'pending_confirmation' || !entry.offeredSlot) {
      return res.status(400).json({ message: 'This entry is not awaiting confirmation' });
    }
    const result = await offerSlotToFamily(entry, practiceId, entry.offeredSlot as any);
    res.json({
      offered: true,
      respondBy: result.respondBy.toISOString(),
      notificationSent: result.notificationSent,
    });
  } catch (error) {
    logger.error('Error confirming waitlist offer', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to confirm the offer' });
  }
});

/**
 * POST /api/waitlist/:id/skip-offer — the therapist passes on this match.
 * mode "next" (default) keeps the slot in play and offers it directly to the
 * next matching family (the therapist is actively managing, so no second
 * confirmation); mode "release" means the slot is not actually available —
 * the entry returns to waiting and nothing else is offered.
 */
router.post('/waitlist/:id/skip-offer', isAuthenticated, async (req: any, res) => {
  try {
    const entryId = parseInt(req.params.id);
    const practiceId = getAuthorizedPracticeId(req);
    const mode = req.body?.mode === 'release' ? 'release' : 'next';
    const entry = await storage.getWaitlistEntry(entryId);
    if (!entry || entry.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Waitlist entry not found' });
    }
    if (entry.status !== 'pending_confirmation' || !entry.offeredSlot) {
      return res.status(400).json({ message: 'This entry is not awaiting confirmation' });
    }
    const slot = entry.offeredSlot as any;

    await storage.updateWaitlistEntry(entryId, {
      status: 'waiting',
      offeredAt: null,
      offeredSlot: null,
    } as any);

    let nextOffer = null;
    if (mode === 'next') {
      nextOffer = await autoFillSlot(practiceId, {
        therapistId: slot.therapistId || entry.therapistId || undefined,
        date: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
        excludeEntryIds: [entryId],
      });
    }
    res.json({ skipped: true, mode, nextOffer });
  } catch (error) {
    logger.error('Error skipping waitlist offer', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to skip the offer' });
  }
});

// Notify a waitlist patient about an opening
router.post('/waitlist/:id/notify', isAuthenticated, async (req: any, res) => {
  try {
    // Demo environment: nothing is sent, so this must not answer as if it were.
    if (refuseSendRequestInDemo(res, 'message')) return;
    const { date, time, therapistId } = req.body ?? {};
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;

    const entry = await ownWaitlistEntry(req.params.id, practiceId);
    if (!entry) return res.status(404).json(ENTRY_NOT_FOUND);
    const entryId = entry.id;

    // Only a patient of the entry's own practice is ever contacted.
    const patient = await storage.getPatient(entry.patientId);
    if (!patient || patient.practiceId !== entry.practiceId) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    const practice = await storage.getPractice(entry.practiceId);
    const practiceName = practice?.name || 'Your Practice';

    const formattedDate = formatDateOnlyLong(date);

    const results: { emailSent?: boolean; smsSent?: boolean; errors: string[] } = { errors: [] };

    if (patient.email) {
      try {
        const { isEmailConfigured } = await import('../email');
        if (isEmailConfigured()) {
          // Shared factory, not a raw SMTP transport: honors EMAIL_PROVIDER=aws
          // (SES, under the AWS BAA) and the outbound suppression/demo guard.
          const { createEmailTransporter } = await import('../services/emailTransportFactory');
          const transporter = createEmailTransporter({
            host: process.env.SMTP_HOST || 'smtp.gmail.com',
            port: parseInt(process.env.SMTP_PORT || '587'),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
              user: process.env.SMTP_USER || '',
              pass: process.env.SMTP_PASS || '',
            },
          });

          await transporter.sendMail({
            from: `"${practiceName}" <${process.env.EMAIL_FROM || 'noreply@therapybill.ai'}>`,
            to: patient.email,
            subject: `Appointment Opening Available - ${formattedDate}`,
            html: `
              <p>Hi ${patient.firstName},</p>
              <p>Great news! An appointment slot has opened up that matches your preferences:</p>
              <p><strong>Date:</strong> ${formattedDate}<br>
              <strong>Time:</strong> ${time}</p>
              <p>If you'd like to book this appointment, please contact us as soon as possible as slots fill up quickly.</p>
              <p>Best regards,<br>${practiceName}</p>
            `,
          });
          results.emailSent = true;
        }
      } catch (err) {
        results.errors.push(`Email failed: ${(err as Error).message}`);
      }
    }

    if (patient.phone) {
      try {
        const { sendSMS, isSMSConfigured } = await import('../services/smsService');
        if (isSMSConfigured()) {
          const smsResult = await sendSMS(
            patient.phone,
            `An appointment slot opened at ${practiceName} on ${formattedDate} at ${time}. Reply YES to book or call us ASAP!`
          );
          results.smsSent = smsResult.success;
          if (!smsResult.success) {
            results.errors.push(`SMS failed: ${smsResult.error}`);
          }
        }
      } catch (err) {
        results.errors.push(`SMS error: ${(err as Error).message}`);
      }
    }

    if (results.emailSent || results.smsSent) {
      await storage.markWaitlistNotified(entryId, { date, time, therapistId });
    }

    res.json({
      message: 'Patient notified',
      ...results,
    });
  } catch (error) {
    logger.error('Error notifying waitlist patient', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to notify patient' });
  }
});

// Mark waitlist entry as scheduled
router.post('/waitlist/:id/schedule', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    const existing = await ownWaitlistEntry(req.params.id, practiceId);
    if (!existing) return res.status(404).json(ENTRY_NOT_FOUND);

    // An appointment, when one is named, must be the same practice's.
    const { appointmentId: rawAppointmentId } = req.body ?? {};
    let appointmentId: number | undefined;
    if (rawAppointmentId !== undefined && rawAppointmentId !== null) {
      const id = parseRefId(rawAppointmentId);
      const appointment = id === null ? undefined : await storage.getAppointment(id);
      if (!appointment || id === null || appointment.practiceId !== practiceId) {
        return res.status(404).json({ message: 'Appointment not found' });
      }
      appointmentId = id;
    }
    const entry = await storage.markWaitlistScheduled(existing.id, appointmentId as number);
    res.json(entry);
  } catch (error) {
    logger.error('Error scheduling waitlist entry', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to schedule waitlist entry' });
  }
});

// Expire old waitlist entries
router.post('/waitlist/expire', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const count = await storage.expireOldWaitlistEntries(practiceId);
    res.json({ message: `Expired ${count} waitlist entries` });
  } catch (error) {
    logger.error('Error expiring waitlist entries', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to expire waitlist entries' });
  }
});

// ==================== AUTO-FILL HELPER ====================

interface AutoFillParams {
  appointmentId?: number;
  therapistId?: string;
  date: string;
  startTime: string;
  endTime?: string;
  appointmentType?: string;
  excludeEntryIds?: number[];
  /**
   * Confirm-first (clinician spec): hold the match in pending_confirmation
   * and notify the slot's therapist instead of contacting the family
   * directly. Used by the cancellation hook; manual auto-fill (a human
   * clicking) offers directly.
   */
  requireTherapistConfirmation?: boolean;
}

/**
 * Find matching waitlist patients for a cancelled slot and offer to the top match.
 * Exported so it can be called from the appointment cancellation flow.
 */
export async function autoFillSlot(practiceId: number, params: AutoFillParams) {
  const { therapistId, date, startTime, endTime, appointmentType, excludeEntryIds = [] } = params;

  // Derive the weekday from the date parts alone — `new Date('YYYY-MM-DD')`
  // parses as UTC midnight, so a local-time weekday read on a server in
  // America/New_York would yield the PREVIOUS day (a Monday slot matching
  // Sunday preferences).
  const dayOfWeek = weekdayOfDateString(date);

  // Get all waiting entries for this practice
  const waitingEntries = await storage.getWaitlist(practiceId, { status: 'waiting' });

  // Filter and score matches
  const matches = waitingEntries
    .filter((entry: any) => {
      // Exclude specific entry IDs (e.g., just-declined entries)
      if (excludeEntryIds.includes(entry.id)) return false;

      // Check expiration
      if (entry.expiresAt && new Date(entry.expiresAt) < new Date()) return false;

      // Check therapist preference (if the entry has a preference, it must match)
      if (entry.therapistId && therapistId && entry.therapistId !== therapistId) return false;

      // Check preferred days
      const preferredDays = entry.preferredDays as string[] | null;
      if (preferredDays && preferredDays.length > 0 && !preferredDays.includes(dayOfWeek)) return false;

      // Check preferred time range
      if (entry.preferredTimeStart && entry.preferredTimeEnd) {
        if (startTime < entry.preferredTimeStart || startTime > entry.preferredTimeEnd) return false;
      }

      // Check appointment type (if both specify one, they must match)
      if (appointmentType && entry.appointmentType && entry.appointmentType !== appointmentType) return false;

      return true;
    })
    .sort((a: any, b: any) => {
      // Sort by priority descending, then by createdAt ascending (longest wait first)
      if ((b.priority || 0) !== (a.priority || 0)) {
        return (b.priority || 0) - (a.priority || 0);
      }
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

  if (matches.length === 0) {
    return { matched: false, message: 'No matching waitlist patients found', matchCount: 0 };
  }

  const topMatch = matches[0] as any;

  // Set 24-hour response deadline
  const respondBy = new Date();
  respondBy.setHours(respondBy.getHours() + 24);

  const offeredSlot = {
    date,
    startTime,
    endTime: endTime || startTime,
  };

  // Confirm-first flow (clinician spec — Megan, Wonder Kids): when a slot
  // frees up via cancellation, the slot's therapist confirms it is really
  // available and that they want it filled BEFORE any family is contacted.
  // Confirm-first holds the match for a human even when the freed slot has no
  // assigned therapist (e.g. an unassigned cancellation). Megan's rule is
  // "never contact a family until a human confirms" — so a missing therapist
  // must NOT fall through to a direct family offer. With no therapist to
  // email, the match still parks in pending_confirmation for a practice admin
  // to confirm from the Waitlist page.
  if (params.requireTherapistConfirmation) {
    await storage.updateWaitlistEntry(topMatch.id, {
      status: 'pending_confirmation',
      offeredAt: new Date(),
      // therapistId (may be undefined) rides in the slot JSON so skip-offer
      // can cascade the same slot to the next family with correct matching.
      offeredSlot: { ...offeredSlot, therapistId },
    } as any);

    let therapistNotified = false;
    try {
      const therapist = therapistId ? await storage.getUser(therapistId) : null;
      const { isEmailConfigured } = await import('../email');
      if (therapist?.email && isEmailConfigured()) {
        const { sendEmail } = await import('../services/emailService');
        const formattedDate = formatDateOnlyLong(date);
        await sendEmail({
          to: therapist.email,
          subject: `Open slot ${formattedDate} ${startTime} — ${matches.length} waitlisted ${matches.length === 1 ? 'family matches' : 'families match'}`,
          html: `<p>Hi ${therapist.firstName || ''},</p>
<p>A slot just opened on your schedule (cancellation): <strong>${formattedDate}, ${startTime}${endTime ? ` - ${endTime}` : ''}</strong>.</p>
<p>${matches.length} waitlisted ${matches.length === 1 ? 'family matches' : 'families match'} this time. Open the Waitlist page to confirm the slot is still available and offer it — nothing is sent to any family until you confirm.</p>`,
          text: `A slot opened ${formattedDate} ${startTime}. ${matches.length} waitlisted families match. Confirm in the Waitlist page to offer it.`,
        });
        therapistNotified = true;
      }
    } catch (err) {
      logger.warn('Waitlist therapist-confirmation email failed (non-blocking)', { error: (err as Error).message });
    }

    logger.info('Waitlist auto-fill: awaiting therapist confirmation', {
      waitlistEntryId: topMatch.id,
      therapistId,
      slot: offeredSlot,
      matchCount: matches.length,
      therapistNotified,
    });

    return {
      matched: true,
      pendingConfirmation: true,
      message: 'Match found — awaiting therapist confirmation before offering to the family',
      matchCount: matches.length,
      offeredTo: {
        waitlistEntryId: topMatch.id,
        patientId: topMatch.patientId,
        priority: topMatch.priority,
      },
      therapistNotified,
    };
  }

  const offerResult = await offerSlotToFamily(topMatch, practiceId, offeredSlot);

  logger.info('Waitlist auto-fill: slot offered', {
    waitlistEntryId: topMatch.id,
    patientId: topMatch.patientId,
    slot: offeredSlot,
    matchCount: matches.length,
    notificationSent: offerResult.notificationSent,
  });

  return {
    matched: true,
    message: 'Slot offered to top matching patient',
    matchCount: matches.length,
    offeredTo: {
      waitlistEntryId: topMatch.id,
      patientId: topMatch.patientId,
      priority: topMatch.priority,
      respondBy: offerResult.respondBy.toISOString(),
    },
    notificationSent: offerResult.notificationSent,
  };
}

/**
 * Offers a slot to a waitlist family: flips the entry to "offered" with a
 * 24-hour response deadline and notifies the family by email/SMS. Shared by
 * the direct auto-fill path and the therapist confirm-offer endpoint.
 */
export async function offerSlotToFamily(
  entry: any,
  practiceId: number,
  offeredSlot: { date: string; startTime: string; endTime: string },
): Promise<{ respondBy: Date; notificationSent: boolean }> {
  const respondBy = new Date();
  respondBy.setHours(respondBy.getHours() + 24);

  await storage.updateWaitlistEntry(entry.id, {
    status: 'offered',
    offeredAt: new Date(),
    offeredSlot,
    respondBy,
  } as any);

  const startTime = offeredSlot.startTime;
  const endTime = offeredSlot.endTime;

  let notificationSent = false;
  try {
    const patient = await storage.getPatient(entry.patientId);
    const practice = await storage.getPractice(practiceId);
    const practiceName = practice?.name || 'Your Practice';

    if (patient) {
      // Date-part-only formatting: TZ-independent so the named weekday always
      // matches the slot's calendar date.
      const formattedDate = formatDateOnlyLong(offeredSlot.date);

      if (patient.email) {
        try {
          const { isEmailConfigured } = await import('../email');
          if (isEmailConfigured()) {
            // Shared factory (SES under the AWS BAA when EMAIL_PROVIDER=aws,
            // plus the outbound suppression/demo guard) -- not a raw SMTP transport.
            const { createEmailTransporter } = await import('../services/emailTransportFactory');
            const transporter = createEmailTransporter({
              host: process.env.SMTP_HOST || 'smtp.gmail.com',
              port: parseInt(process.env.SMTP_PORT || '587'),
              secure: process.env.SMTP_SECURE === 'true',
              auth: {
                user: process.env.SMTP_USER || '',
                pass: process.env.SMTP_PASS || '',
              },
            });

            await transporter.sendMail({
              from: `"${practiceName}" <${process.env.EMAIL_FROM || 'noreply@therapybill.ai'}>`,
              to: patient.email,
              subject: `Appointment Slot Available - ${formattedDate} at ${startTime}`,
              html: `
                <p>Hi ${patient.firstName},</p>
                <p>An appointment slot has opened up that matches your waitlist preferences:</p>
                <p><strong>Date:</strong> ${formattedDate}<br>
                <strong>Time:</strong> ${startTime}${endTime ? ` - ${endTime}` : ''}</p>
                <p>Please respond within 24 hours to secure this slot.</p>
                <p>Best regards,<br>${practiceName}</p>
              `,
            });
            notificationSent = true;
          }
        } catch (err) {
          logger.warn('Auto-fill email notification failed', { error: (err as Error).message });
        }
      }

      if (patient.phone) {
        try {
          const { sendSMS, isSMSConfigured } = await import('../services/smsService');
          if (isSMSConfigured()) {
            const smsResult = await sendSMS(
              patient.phone,
              `A slot opened at ${practiceName} on ${formattedDate} at ${startTime}. Reply within 24hrs to book!`
            );
            if (smsResult.success) notificationSent = true;
          }
        } catch (err) {
          logger.warn('Auto-fill SMS notification failed', { error: (err as Error).message });
        }
      }
    }
  } catch (err) {
    logger.warn('Auto-fill notification error', { error: (err as Error).message });
  }

  return { respondBy, notificationSent };
}

export default router;