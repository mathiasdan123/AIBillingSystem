/**
 * Telehealth Routes
 *
 * Handles:
 * - GET /api/telehealth/settings - Get telehealth settings
 * - POST /api/telehealth/settings - Save telehealth settings
 * - GET /api/telehealth/sessions - List telehealth sessions
 * - GET /api/telehealth/sessions/today - Get today's sessions
 * - GET /api/telehealth/sessions/:id - Get single session
 * - POST /api/telehealth/sessions - Create a session
 * - PATCH /api/telehealth/sessions/:id - Update a session
 * - POST /api/telehealth/sessions/:id/join - Join a session
 * - POST /api/telehealth/sessions/:id/end - End a session
 * - POST /api/telehealth/appointments/:id/zoom-token - Host token for the therapist's visit
 * - POST /api/public/telehealth/zoom-token/:code - Participant token for the family, once the host has started
 * - GET /api/public/telehealth/join/:code - Patient join by access code
 * - POST /api/public/telehealth/waiting/:code - Patient enters waiting room
 * - GET /api/public/telehealth/status/:code - Check session status (polling)
 *
 * Mounted at /api so all paths include their full prefix.
 */

import { stripImmutable } from '../utils/sanitizeUpdate';
import { Router, type Response, type NextFunction } from 'express';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import logger from '../services/logger';
import { telehealthJoinLimiter, telehealthTokenLimiter } from '../middleware/rate-limiter';
import { isZoomConfigured, signZoomSessionToken, zoomPhiGate } from '../services/zoomVideoService';
import { ensureTelehealthSession, visitPagePath } from '../services/telehealthVisit';
import { callerPracticeOrRefuse, getAuthorizedPracticeId } from '../utils/practiceScope';
import { parseRefId } from '../utils/clinicalOwnership';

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

// ==================== AUTHENTICATED TELEHEALTH ROUTES ====================

// Get telehealth settings
router.get('/telehealth/settings', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const settings = await storage.getTelehealthSettings(practiceId);
    res.json(settings || { isEnabled: true, practiceId });
  } catch (error) {
    logger.error('Error fetching telehealth settings', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch telehealth settings' });
  }
});

// Save telehealth settings
router.post('/telehealth/settings', isAuthenticated, isAdminOrBilling, async (req: any, res) => {
  try {
    const data = { ...stripImmutable(req.body ?? {}), practiceId: getAuthorizedPracticeId(req) };
    const settings = await storage.upsertTelehealthSettings(data);
    res.json(settings);
  } catch (error) {
    logger.error('Error saving telehealth settings', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to save telehealth settings' });
  }
});

// Get telehealth sessions
router.get('/telehealth/sessions', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const filters = {
      status: req.query.status as string | undefined,
      therapistId: req.query.therapistId as string | undefined,
      patientId: req.query.patientId ? parseInt(req.query.patientId as string) : undefined,
      startDate: req.query.startDate ? new Date(req.query.startDate as string) : undefined,
      endDate: req.query.endDate ? new Date(req.query.endDate as string) : undefined,
    };
    const sessions = await storage.getTelehealthSessions(practiceId, filters);
    res.json(sessions);
  } catch (error) {
    logger.error('Error fetching telehealth sessions', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch telehealth sessions' });
  }
});

// Get today's telehealth sessions
router.get('/telehealth/sessions/today', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const therapistId = req.query.therapistId as string | undefined;
    const sessions = await storage.getTodaysTelehealthSessions(practiceId, therapistId);

    // Enrich with patient info (batch query, not N+1)
    const sessionPatientIds = Array.from(new Set(sessions.map(s => s.patientId).filter((id): id is number => id != null)));
    const sessionPatientsMap = await storage.getPatientsByIds(sessionPatientIds);
    const enrichedSessions = sessions.map((session) => {
      let patientName = 'Unknown Patient';
      if (session.patientId) {
        const patient = sessionPatientsMap.get(session.patientId);
        if (patient) {
          patientName = `${patient.firstName} ${patient.lastName}`;
        }
      }
      return { ...session, patientName };
    });

    res.json(enrichedSessions);
  } catch (error) {
    logger.error('Error fetching today\'s sessions', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch sessions' });
  }
});

// Get a single telehealth session
router.get('/telehealth/sessions/:id', isAuthenticated, async (req: any, res) => {
  try {
    const session = await storage.getTelehealthSession(parseInt(req.params.id));
    if (!session) {
      return res.status(404).json({ message: 'Session not found' });
    }
    // Tenant check. Session ids are serial and this response carries
    // patientAccessCode — the single thing needed to join a live therapy
    // session anonymously — so without this any authenticated user of any
    // practice could walk the id space and harvest join codes.
    // 404 rather than 403: a distinguishable error confirms the session exists.
    if (session.practiceId !== getAuthorizedPracticeId(req)) {
      return res.status(404).json({ message: 'Session not found' });
    }
    res.json(session);
  } catch (error) {
    logger.error('Error fetching telehealth session', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch telehealth session' });
  }
});

// Create a telehealth session for an appointment
router.post('/telehealth/sessions', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;

    // The appointment must be the caller's practice's before anything is read
    // or created for it. Another practice's appointment reads exactly like
    // one that does not exist.
    const appointmentId = parseRefId(req.body?.appointmentId);
    const appointment = appointmentId === null ? undefined : await storage.getAppointment(appointmentId);
    if (!appointment || appointmentId === null || appointment.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Appointment not found' });
    }

    // Check if session already exists for this appointment
    const existing = await storage.getTelehealthSessionByAppointment(appointmentId);
    if (existing) {
      if (existing.practiceId !== practiceId) {
        return res.status(404).json({ message: 'Appointment not found' });
      }
      return res.json(existing);
    }

    // Generate room name and access code
    const roomName = storage.generateTelehealthRoomName();
    const patientAccessCode = storage.generatePatientAccessCode();

    // Create the session
    if (!appointment.practiceId) {
      return res.status(400).json({ message: 'Appointment has no assigned practice' });
    }
    const session = await storage.createTelehealthSession({
      practiceId: appointment.practiceId,
      appointmentId,
      patientId: appointment.patientId || undefined,
      therapistId: appointment.therapistId || undefined,
      roomName,
      roomUrl: `/telehealth/room/${roomName}`,
      hostUrl: `/telehealth/room/${roomName}?host=true`,
      patientAccessCode,
      scheduledStart: appointment.startTime,
      scheduledEnd: appointment.endTime,
      status: 'scheduled',
      waitingRoomEnabled: true,
    });

    res.status(201).json(session);
  } catch (error) {
    logger.error('Error creating telehealth session', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create telehealth session' });
  }
});

// Update telehealth session
/** Fields a practice may change on a session. Anything else — practiceId,
 *  patientId, roomUrl, patientAccessCode — is identity or a credential. */
const TELEHEALTH_PATCHABLE = new Set([
  'scheduledStart', 'scheduledEnd', 'status', 'waitingRoomEnabled', 'notes',
]);

router.patch('/telehealth/sessions/:id', isAuthenticated, async (req: any, res) => {
  try {
    const sessionId = parseInt(req.params.id);
    const existing = await storage.getTelehealthSession(sessionId);
    if (!existing || existing.practiceId !== getAuthorizedPracticeId(req)) {
      return res.status(404).json({ message: 'Session not found' });
    }

    // req.body went straight into the update, so a caller could rewrite the
    // room URL or the access code of a session they do not own.
    const updates: Record<string, any> = {};
    for (const [key, value] of Object.entries(req.body ?? {})) {
      if (TELEHEALTH_PATCHABLE.has(key)) updates[key] = value;
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ message: 'No editable fields supplied' });
    }

    const session = await storage.updateTelehealthSession(sessionId, updates);
    res.json(session);
  } catch (error) {
    logger.error('Error updating telehealth session', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update telehealth session' });
  }
});

// Join a telehealth session (updates status)
router.post('/telehealth/sessions/:id/join', isAuthenticated, async (req: any, res) => {
  try {
    const { isTherapist } = req.body;
    const sessionId = parseInt(req.params.id);
    const existingSession = await storage.getTelehealthSession(sessionId);
    if (!existingSession || existingSession.practiceId !== getAuthorizedPracticeId(req)) {
      return res.status(404).json({ message: 'Session not found' });
    }
    const session = await storage.startTelehealthSession(sessionId, isTherapist);
    res.json(session);
  } catch (error) {
    logger.error('Error joining telehealth session', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to join session' });
  }
});

// End a telehealth session
router.post('/telehealth/sessions/:id/end', isAuthenticated, async (req: any, res) => {
  try {
    const endSessionId = parseInt(req.params.id);
    const sessionToEnd = await storage.getTelehealthSession(endSessionId);
    if (!sessionToEnd || sessionToEnd.practiceId !== getAuthorizedPracticeId(req)) {
      return res.status(404).json({ message: 'Session not found' });
    }
    const session = await storage.endTelehealthSession(endSessionId);
    res.json(session);
  } catch (error) {
    logger.error('Error ending telehealth session', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to end session' });
  }
});

// ==================== ZOOM VIDEO SDK TOKENS ====================

/** Token lifetime: until the visit is scheduled to end plus a grace period. */
const GRACE_MS = 30 * 60 * 1000;
const secondsUntil = (end: Date) => Math.ceil((end.getTime() + GRACE_MS - Date.now()) / 1000);

/**
 * Therapist (host) token for one appointment's visit.
 *
 * Only the appointment's own therapist, or an admin of the same practice,
 * gets one. Another practice's appointment reads exactly like one that does
 * not exist. Issuing the token marks the visit started, which is what lets
 * the family's token request through.
 */
router.post('/telehealth/appointments/:appointmentId/zoom-token', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;

    const appointmentId = parseRefId(req.params.appointmentId);
    const appointment: any = appointmentId === null ? undefined : await storage.getAppointment(appointmentId);
    if (!appointment || appointment.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Appointment not found' });
    }

    const userId = req.user?.claims?.sub;
    const user: any = userId ? await storage.getUser(userId) : undefined;
    const isOwnTherapist = !!user && !!appointment.therapistId && appointment.therapistId === user.id;
    const isAdmin = !!user && user.role === 'admin';
    if (!isOwnTherapist && !isAdmin) {
      return res.status(403).json({ message: 'Only the appointment\'s therapist or a practice admin can start this visit.' });
    }

    if (!appointment.isTelehealth) {
      return res.status(400).json({ message: 'This appointment is not marked as a telehealth visit.' });
    }
    if (appointment.status === 'cancelled' || appointment.status === 'no_show') {
      return res.status(400).json({ message: 'This appointment was cancelled.' });
    }

    const practice = await storage.getPractice(practiceId);
    const blocked = zoomPhiGate(practice as any);
    if (blocked) return res.status(403).json({ message: blocked, code: 'VIDEO_BAA_REQUIRED' });
    if (!isZoomConfigured()) {
      return res.status(503).json({ message: 'Video visits are not configured yet.', code: 'VIDEO_NOT_CONFIGURED' });
    }

    const session = await ensureTelehealthSession(appointment);
    const start = new Date(session.scheduledStart);
    const end = new Date(session.scheduledEnd);
    if (Date.now() < start.getTime() - 60 * 60 * 1000) {
      return res.status(400).json({ message: 'This visit can be started up to an hour before its scheduled time.', availableAt: new Date(start.getTime() - 60 * 60 * 1000) });
    }
    if (Date.now() > end.getTime() + 2 * 60 * 60 * 1000 || session.status === 'completed' || session.status === 'cancelled') {
      return res.status(400).json({ message: 'This visit has ended.' });
    }

    const signed = signZoomSessionToken({
      sessionName: session.roomName,
      role: 'host',
      userKey: `u-${user.id}`,
      ttlSeconds: secondsUntil(end),
    });
    await storage.startTelehealthSession(session.id, true);

    // Ids only: the audit trail never carries names or clinical content.
    logger.info('Telehealth host token issued', { sessionId: session.id, appointmentId, practiceId, userId: user.id });

    res.json({
      token: signed.token,
      sessionName: signed.sessionName,
      expiresAt: signed.expiresAt,
      sessionId: session.id,
      userName: [user.firstName, user.lastName].filter(Boolean).join(' ') || 'Therapist',
      role: 'host',
      // No BAA with the video provider yet: the page says so, and the gate above already
      // limits real practices in production.
      testDataOnly: process.env.ZOOM_BAA_CONFIRMED !== 'true',
      visitPath: visitPagePath(appointmentId!),
    });
  } catch (error) {
    logger.error('Error issuing telehealth host token', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to start the video visit' });
  }
});

/**
 * Family (participant) token, by access code. Refused until the therapist has
 * started the visit, so the family waits and cannot sit in an empty room.
 * Zoom itself lets participants in before the host, so this is the gate.
 */
router.post('/public/telehealth/zoom-token/:code', telehealthTokenLimiter, async (req: any, res) => {
  try {
    const session = await storage.getTelehealthSessionByAccessCode(String(req.params.code ?? '').toUpperCase());
    if (!session) return res.status(404).json({ message: 'Session not found. Please check your link.' });

    if (session.status === 'cancelled') return res.status(400).json({ message: 'This session has been cancelled' });
    if (session.status === 'completed') return res.status(400).json({ message: 'This session has already completed' });

    const start = new Date(session.scheduledStart);
    const end = new Date(session.scheduledEnd);
    if (Date.now() < start.getTime() - 15 * 60 * 1000) {
      return res.status(400).json({ message: 'Session not yet available', availableAt: new Date(start.getTime() - 15 * 60 * 1000) });
    }
    if (Date.now() > end.getTime() + 2 * 60 * 60 * 1000) {
      return res.status(400).json({ message: 'This session has ended' });
    }

    const practice = await storage.getPractice(session.practiceId);
    const blocked = zoomPhiGate(practice as any);
    if (blocked) return res.status(403).json({ message: blocked, code: 'VIDEO_BAA_REQUIRED' });
    if (!isZoomConfigured()) {
      return res.status(503).json({ message: 'Video visits are not configured yet.', code: 'VIDEO_NOT_CONFIGURED' });
    }

    if (!session.therapistJoinedAt || session.status !== 'in_progress') {
      return res.status(409).json({ message: 'Your provider has not started the visit yet.', waiting: true });
    }

    let firstName = 'Guest';
    if (session.patientId) {
      const patient = await storage.getPatient(session.patientId);
      if (patient?.firstName) firstName = patient.firstName;
    }

    const signed = signZoomSessionToken({
      sessionName: session.roomName,
      role: 'participant',
      userKey: `f-${session.id}`,
      ttlSeconds: secondsUntil(end),
    });
    await storage.startTelehealthSession(session.id, false);
    logger.info('Telehealth family token issued', { sessionId: session.id, practiceId: session.practiceId });

    res.json({
      token: signed.token,
      sessionName: signed.sessionName,
      expiresAt: signed.expiresAt,
      userName: firstName,
      role: 'participant',
    });
  } catch (error) {
    logger.error('Error issuing telehealth family token', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to join the video visit' });
  }
});

// ==================== PUBLIC TELEHEALTH ENDPOINTS (for patients) ====================

// Join by access code (patient)
router.get('/public/telehealth/join/:code', telehealthJoinLimiter, async (req: any, res) => {
  try {
    const session = await storage.getTelehealthSessionByAccessCode(req.params.code.toUpperCase());
    if (!session) {
      return res.status(404).json({ message: 'Session not found. Please check your access code.' });
    }

    // Check if session is still valid
    const now = new Date();
    const scheduledStart = new Date(session.scheduledStart);
    const scheduledEnd = new Date(session.scheduledEnd);

    // Allow joining 15 minutes before and up to session end
    const earliestJoin = new Date(scheduledStart.getTime() - 15 * 60 * 1000);
    if (now < earliestJoin) {
      return res.status(400).json({
        message: 'Session not yet available',
        availableAt: earliestJoin,
      });
    }

    if (now > scheduledEnd && session.status !== 'in_progress') {
      return res.status(400).json({ message: 'This session has ended' });
    }

    if (session.status === 'cancelled') {
      return res.status(400).json({ message: 'This session has been cancelled' });
    }

    if (session.status === 'completed') {
      return res.status(400).json({ message: 'This session has already completed' });
    }

    // Get patient and practice info
    let patientName = 'Patient';
    if (session.patientId) {
      const patient = await storage.getPatient(session.patientId);
      if (patient) {
        patientName = patient.firstName;
      }
    }

    const practice = await storage.getPractice(session.practiceId);

    res.json({
      sessionId: session.id,
      roomName: session.roomName,
      roomUrl: session.roomUrl,
      patientName,
      practiceName: practice?.name || 'Your Practice',
      scheduledStart: session.scheduledStart,
      scheduledEnd: session.scheduledEnd,
      status: session.status,
      waitingRoomEnabled: session.waitingRoomEnabled,
    });
  } catch (error) {
    logger.error('Error joining by access code', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to join session' });
  }
});

// Patient marks themselves as joined (waiting room)
router.post('/public/telehealth/waiting/:code', async (req: any, res) => {
  try {
    const session = await storage.getTelehealthSessionByAccessCode(req.params.code.toUpperCase());
    if (!session) {
      return res.status(404).json({ message: 'Session not found' });
    }

    // Update patient joined time if not already set
    if (!session.patientJoinedAt) {
      await storage.updateTelehealthSession(session.id, {
        patientJoinedAt: new Date(),
        status: session.status === 'scheduled' ? 'waiting' : session.status,
      });
    }

    res.json({ message: 'Joined waiting room', status: 'waiting' });
  } catch (error) {
    logger.error('Error joining waiting room', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to join waiting room' });
  }
});

// Check session status (for polling)
router.get('/public/telehealth/status/:code', async (req: any, res) => {
  try {
    const session = await storage.getTelehealthSessionByAccessCode(req.params.code.toUpperCase());
    if (!session) {
      return res.status(404).json({ message: 'Session not found' });
    }

    res.json({
      status: session.status,
      therapistJoined: !!session.therapistJoinedAt,
    });
  } catch (error) {
    logger.error('Error checking session status', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to check status' });
  }
});

export default router;
