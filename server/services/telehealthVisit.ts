/**
 * Telehealth visit plumbing shared by the routes, the reminders and Blanche:
 * one telehealth_sessions row per appointment, the family's join link, and the
 * therapist's visit page path.
 */
import { storage } from '../storage';
import { getAppBaseUrl } from './appBaseUrl';

export function visitPagePath(appointmentId: number): string {
  return `/telehealth/visit/${appointmentId}`;
}

/** The family's join link, or null when APP_URL is not configured. */
export function familyJoinUrl(accessCode: string): string | null {
  const base = getAppBaseUrl();
  return base ? `${base}/join/${accessCode}` : null;
}

/** Finds or creates the session row for a telehealth appointment. */
export async function ensureTelehealthSession(appointment: {
  id: number; practiceId: number | null; patientId: number | null; therapistId: string | null;
  startTime: Date | string; endTime: Date | string;
}) {
  const existing = await storage.getTelehealthSessionByAppointment(appointment.id);
  if (existing) return existing;
  if (!appointment.practiceId) throw new Error('Appointment has no assigned practice');
  const roomName = storage.generateTelehealthRoomName();
  return storage.createTelehealthSession({
    practiceId: appointment.practiceId,
    appointmentId: appointment.id,
    patientId: appointment.patientId || undefined,
    therapistId: appointment.therapistId || undefined,
    roomName,
    roomUrl: `/telehealth/room/${roomName}`,
    hostUrl: `/telehealth/room/${roomName}?host=true`,
    patientAccessCode: storage.generatePatientAccessCode(),
    scheduledStart: new Date(appointment.startTime),
    scheduledEnd: new Date(appointment.endTime),
    status: 'scheduled',
    waitingRoomEnabled: true,
    // Cloud recording is never on for a visit.
    recordingEnabled: false,
  } as any);
}

/**
 * The join link to put in a reminder for this appointment: null for an
 * in-person visit, or when no link can be built (never throws; a reminder is
 * never held up by it).
 */
export async function reminderJoinUrl(appointment: any): Promise<string | null> {
  if (!appointment?.isTelehealth) return null;
  try {
    const session = await ensureTelehealthSession(appointment);
    return session.patientAccessCode ? familyJoinUrl(session.patientAccessCode) : null;
  } catch {
    return null;
  }
}

export interface PreparedVisit {
  appointmentId: number;
  sessionId: number;
  action: 'start' | 'rejoin';
  /** In-app path the therapist opens (signed in) to start or rejoin. */
  hostVisitPath: string;
  /** The family's join link, when APP_URL is configured. */
  familyJoinUrl: string | null;
  status: string | null;
  familyWaiting: boolean;
  startsAt: string;
  testDataOnly: boolean;
}

/**
 * Blanche's "start or join a telehealth visit", shared by the in-app
 * assistant and the MCP tool. It prepares the visit and hands back links.
 * It never returns a Zoom token or any secret: the token is issued only when
 * the signed-in therapist opens the visit page.
 *
 * Throws Error with a message safe to show the user.
 */
export async function prepareTelehealthVisit(input: {
  appointmentId: number;
  practiceId: number;
  userId: string;
  markAsTelehealth?: boolean;
}): Promise<PreparedVisit> {
  const { isZoomConfigured, zoomPhiGate } = await import('./zoomVideoService');
  const appointment: any = await storage.getAppointment(input.appointmentId);
  if (!appointment || appointment.practiceId !== input.practiceId) throw new Error('Appointment not found.');

  const user: any = await storage.getUser(input.userId);
  const isOwnTherapist = !!user && !!appointment.therapistId && appointment.therapistId === user.id;
  if (!user || (!isOwnTherapist && user.role !== 'admin')) {
    throw new Error("Only the appointment's therapist or a practice admin can start this visit.");
  }
  if (appointment.status === 'cancelled' || appointment.status === 'no_show') throw new Error('This appointment was cancelled.');

  const practice: any = await storage.getPractice(input.practiceId);
  const blocked = zoomPhiGate(practice);
  if (blocked) throw new Error(blocked);
  if (!isZoomConfigured()) throw new Error('Video visits are not configured yet.');

  if (!appointment.isTelehealth) {
    if (!input.markAsTelehealth) {
      throw new Error('This appointment is not marked as a telehealth visit. Ask again with markAsTelehealth set to true to convert it.');
    }
    await storage.updateAppointment(appointment.id, { isTelehealth: true } as any);
    appointment.isTelehealth = true;
  }

  const session = await ensureTelehealthSession(appointment);
  return {
    appointmentId: appointment.id,
    sessionId: session.id,
    action: session.status === 'in_progress' ? 'rejoin' : 'start',
    hostVisitPath: visitPagePath(appointment.id),
    familyJoinUrl: session.patientAccessCode ? familyJoinUrl(session.patientAccessCode) : null,
    status: session.status ?? null,
    familyWaiting: !!session.patientJoinedAt && session.status !== 'in_progress',
    startsAt: new Date(session.scheduledStart).toISOString(),
    testDataOnly: process.env.ZOOM_BAA_CONFIRMED !== 'true',
  };
}
