/**
 * Appointment Reminder Service
 * Handles scheduling and sending of appointment reminders via email and SMS
 */

import { storage } from '../storage';
import { sendAppointmentReminderSMS, isSMSConfigured } from './smsService';
import { isEmailConfigured } from '../email';
import logger from './logger';
import { sendEmail } from './emailService';
import { appointmentReminder } from './emailTemplates';
import { shouldSendNotification } from './notificationPreferencesService';
import { reminderJoinUrl } from './telehealthVisit';

/**
 * Whether a reminder email may go to this patient. Two gates that were
 * missing until 2026-11-04 (masked while SES was sandboxed, live once it
 * got production access):
 *   - the practice is the isolated demo sandbox (practices.isDemo) -- its
 *     seeded patients use fake or third-party addresses, and a prospect
 *     clicking around the public demo can create a real "scheduled"
 *     appointment for one of them;
 *   - the patient's notification preferences say no email, which is also
 *     how an SES hard bounce / complaint is recorded (suppressEmailForAddress).
 * The transport-level guard (emailTransportFactory.ts) enforces the same
 * rules as a backstop; checking here first avoids the send attempt and the
 * misleading "reminder sent" bookkeeping.
 */
async function reminderEmailAllowed(
  patient: { id: number },
  practice: { isDemo?: boolean | null } | null | undefined,
): Promise<boolean> {
  if (practice?.isDemo) return false;
  try {
    const pref = await shouldSendNotification(patient.id, 'appointmentReminders');
    return pref.channels.email;
  } catch {
    return true; // fail open: a preferences lookup error must not stop real reminders
  }
}

interface ReminderResult {
  appointmentId: number;
  patientName: string;
  emailSent: boolean;
  smsSent: boolean;
  error?: string;
}

/**
 * Send appointment reminder email using the centralized email service and templates.
 *
 * P0.5: when `practiceId` is supplied and the practice has an active custom
 * notification_template row for ('appointment_reminder', 'email'), the
 * custom body+subject is used instead of the default — with the same
 * {{variable}} substitution. Falls back to the hardcoded default
 * automatically when no custom row exists.
 */
async function sendAppointmentReminderEmail(
  to: string,
  data: {
    patientName: string;
    appointmentDate: Date;
    appointmentTime: string;
    practiceName: string;
    practiceAddress?: string;
    practicePhone?: string;
    therapistName?: string;
    practiceId?: number;
    /** Video visit: the family's join link. */
    telehealthJoinUrl?: string | null;
  }
): Promise<{ success: boolean; error?: string }> {
  if (!isEmailConfigured()) {
    return { success: false, error: 'Email not configured' };
  }

  const defaultRendered = appointmentReminder({
    patientName: data.patientName,
    appointmentDate: data.appointmentDate,
    appointmentTime: data.appointmentTime,
    providerName: data.therapistName,
    practiceName: data.practiceName,
    practiceAddress: data.practiceAddress,
    practicePhone: data.practicePhone,
    telehealthJoinUrl: data.telehealthJoinUrl || undefined,
  });

  let subject = defaultRendered.subject;
  let html = defaultRendered.html;
  let text = defaultRendered.text;

  if (data.practiceId) {
    try {
      const { renderNotification } = await import('./notificationTemplateRenderer');
      const formattedDate = data.appointmentDate.toLocaleDateString('en-US', {
        weekday: 'long', month: 'long', day: 'numeric',
      });
      const custom = await renderNotification({
        practiceId: data.practiceId,
        type: 'appointment_reminder',
        channel: 'email',
        defaultSubject: defaultRendered.subject,
        defaultBody: defaultRendered.text,
        variables: {
          patientName: data.patientName,
          appointmentDate: formattedDate,
          appointmentTime: data.appointmentTime,
          practiceName: data.practiceName,
          practicePhone: data.practicePhone,
          providerName: data.therapistName,
          telehealthJoinUrl: data.telehealthJoinUrl || '',
        },
      });
      if (custom.customTemplateUsed) {
        subject = custom.subject ?? subject;
        // Custom templates are plain-text bodies; we send the same body
        // as both html and text so it renders identically in either
        // client. A future iteration could let practices supply an HTML
        // body too if needed.
        text = custom.body;
        html = custom.body;
        // A practice's own wording must not silently drop the join link.
        if (data.telehealthJoinUrl && !custom.body.includes(data.telehealthJoinUrl)) {
          text = `${custom.body}\n\nJoin your video visit: ${data.telehealthJoinUrl}`;
          html = text;
        }
      }
    } catch {
      // Renderer failures fall through to the default — never block a
      // reminder over a custom-template issue.
    }
  }

  return sendEmail({
    to,
    subject,
    html,
    text,
    fromName: data.practiceName,
  });
}

/**
 * Process appointment reminders for a specific time window
 * @param hoursBeforeAppointment - How many hours before the appointment to send reminder
 */
export async function processAppointmentReminders(
  practiceId: number,
  hoursBeforeAppointment: number = 24
): Promise<ReminderResult[]> {
  const results: ReminderResult[] = [];

  try {
    // Get practice info
    const practice = await storage.getPractice(practiceId);
    if (!practice) {
      console.error('Practice not found:', practiceId);
      return results;
    }

    // Calculate the time window for reminders
    const now = new Date();
    const reminderWindowStart = new Date(now.getTime() + (hoursBeforeAppointment - 1) * 60 * 60 * 1000);
    const reminderWindowEnd = new Date(now.getTime() + hoursBeforeAppointment * 60 * 60 * 1000);

    // Get appointments in the reminder window that haven't been reminded yet
    const appointments = await storage.getAppointmentsForReminder(
      practiceId,
      reminderWindowStart,
      reminderWindowEnd
    );

    console.log(`Found ${appointments.length} appointments needing ${hoursBeforeAppointment}h reminders`);

    for (const appointment of appointments) {
      const result: ReminderResult = {
        appointmentId: appointment.id,
        patientName: '',
        emailSent: false,
        smsSent: false,
      };

      try {
        // Get patient info
        const patient = appointment.patientId
          ? await storage.getPatient(appointment.patientId)
          : null;

        if (!patient) {
          result.error = 'Patient not found';
          results.push(result);
          continue;
        }

        result.patientName = `${patient.firstName} ${patient.lastName}`;

        const appointmentTime = new Date(appointment.startTime).toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        });

        const joinUrl = await reminderJoinUrl(appointment);

        // Send email reminder if patient has email (and is allowed to get one)
        if (patient.email && (await reminderEmailAllowed(patient, practice))) {
          const emailResult = await sendAppointmentReminderEmail(patient.email, {
            patientName: patient.firstName,
            appointmentDate: new Date(appointment.startTime),
            appointmentTime,
            practiceName: practice.name || 'Your Practice',
            practiceAddress: practice.address || undefined,
            practicePhone: practice.phone || undefined,
            practiceId, // P0.5: enables custom-template lookup
            telehealthJoinUrl: joinUrl,
          });
          result.emailSent = emailResult.success;
          if (!emailResult.success) {
            console.error(`Email reminder failed for appointment ${appointment.id}:`, emailResult.error);
          }
        }

        // Send SMS reminder only if the patient has both a phone number AND
        // has actually given SMS consent (smsConsentGiven) — a phone number
        // on file is not consent. Previously this only checked patient.phone,
        // which meant reminders went out to anyone with a phone regardless
        // of whether they'd agreed to receive texts.
        if (patient.phone && (patient as any).smsConsentGiven) {
          const smsResult = await sendAppointmentReminderSMS(
            patient.phone,
            patient.firstName,
            new Date(appointment.startTime),
            practice.name || 'Your Practice',
            practice.phone || undefined,
            undefined, // patientId: unchanged behavior, preference gating is not part of this change
            joinUrl,
          );
          result.smsSent = smsResult.success;
          if (!smsResult.success) {
            console.error(`SMS reminder failed for appointment ${appointment.id}:`, smsResult.error);
          }
        } else if (patient.phone && !(patient as any).smsConsentGiven) {
          logger.info('Appointment reminder SMS skipped — no SMS consent on file', {
            appointmentId: appointment.id,
            patientId: patient.id,
          });
        }

        // Mark appointment as reminded if at least one notification was sent
        if (result.emailSent || result.smsSent) {
          await storage.updateAppointment(appointment.id, { reminderSent: true });
          console.log(`Reminder sent for appointment ${appointment.id} - Email: ${result.emailSent}, SMS: ${result.smsSent}`);
        }
      } catch (error) {
        result.error = error instanceof Error ? error.message : 'Unknown error';
        console.error(`Error processing reminder for appointment ${appointment.id}:`, error);
      }

      results.push(result);
    }
  } catch (error) {
    console.error('Error processing appointment reminders:', error);
  }

  return results;
}

/**
 * Send appointment reminders for all appointments in the next 24 hours
 * that haven't had reminders sent yet. Queries across all practices.
 * If SMS/email fails for one appointment, continues with the others.
 */
export async function sendAppointmentReminders(): Promise<ReminderResult[]> {
  const results: ReminderResult[] = [];

  if (!isEmailConfigured() && !isSMSConfigured()) {
    logger.info('Neither email nor SMS configured, skipping appointment reminders');
    return results;
  }

  try {
    const upcomingAppointments = await storage.getUpcomingAppointmentsForReminders(24);

    logger.info(`Found ${upcomingAppointments.length} appointments needing reminders in the next 24 hours`);

    for (const appointment of upcomingAppointments) {
      const result: ReminderResult = {
        appointmentId: appointment.id,
        patientName: '',
        emailSent: false,
        smsSent: false,
      };

      try {
        const patient = appointment.patientId
          ? await storage.getPatient(appointment.patientId)
          : null;

        if (!patient) {
          result.error = 'Patient not found';
          results.push(result);
          continue;
        }

        result.patientName = `${patient.firstName} ${patient.lastName}`;

        // Look up practice for name and contact info
        const practice = appointment.practiceId
          ? await storage.getPractice(appointment.practiceId)
          : null;
        const practiceName = practice?.name || 'Your Practice';
        const joinUrl = await reminderJoinUrl(appointment);

        const appointmentTime = new Date(appointment.startTime).toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        });

        // Send SMS reminder if Twilio is configured, patient has phone, AND
        // has actually given SMS consent — a phone number is not consent.
        if (isSMSConfigured() && patient.phone && (patient as any).smsConsentGiven) {
          try {
            const smsMessage = `Reminder: You have an appointment with ${practiceName} tomorrow at ${appointmentTime}.${joinUrl ? ` Join your video visit: ${joinUrl}` : ''} Please contact us if you need to reschedule.`;
            const { sendSMS } = await import('./smsService');
            const smsResult = await sendSMS(patient.phone, smsMessage);
            result.smsSent = smsResult.success;
            if (!smsResult.success) {
              logger.error(`SMS reminder failed for appointment ${appointment.id}`, { error: smsResult.error });
            }
          } catch (smsError) {
            logger.error(`SMS reminder error for appointment ${appointment.id}`, {
              error: smsError instanceof Error ? smsError.message : 'Unknown SMS error',
            });
          }
        } else if (isSMSConfigured() && patient.phone && !(patient as any).smsConsentGiven) {
          logger.info('Appointment reminder SMS skipped — no SMS consent on file', {
            appointmentId: appointment.id,
            patientId: patient.id,
          });
        }

        // Send email reminder if SMTP is configured, patient has email, and
        // nothing says not to (demo practice / preferences / bounce-complaint)
        if (isEmailConfigured() && patient.email && (await reminderEmailAllowed(patient, practice))) {
          try {
            const emailResult = await sendAppointmentReminderEmail(patient.email, {
              patientName: patient.firstName,
              appointmentDate: new Date(appointment.startTime),
              appointmentTime,
              practiceName,
              practiceAddress: practice?.address || undefined,
              practicePhone: practice?.phone || undefined,
              practiceId: appointment.practiceId ?? undefined, // P0.5: custom-template lookup
              telehealthJoinUrl: joinUrl,
            });
            result.emailSent = emailResult.success;
            if (!emailResult.success) {
              logger.error(`Email reminder failed for appointment ${appointment.id}`, { error: emailResult.error });
            }
          } catch (emailError) {
            logger.error(`Email reminder error for appointment ${appointment.id}`, {
              error: emailError instanceof Error ? emailError.message : 'Unknown email error',
            });
          }
        }

        // Mark the appointment as reminded if at least one notification was sent
        if (result.emailSent || result.smsSent) {
          await storage.markReminderSent(appointment.id);
          logger.info(`Reminder sent for appointment ${appointment.id}`, {
            patient: result.patientName,
            emailSent: result.emailSent,
            smsSent: result.smsSent,
          });
        }
      } catch (error) {
        result.error = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`Error processing reminder for appointment ${appointment.id}`, { error: result.error });
      }

      results.push(result);
    }
  } catch (error) {
    logger.error('Error in sendAppointmentReminders', {
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }

  return results;
}

/**
 * Get reminder status
 */
export function getReminderStatus() {
  return {
    emailConfigured: isEmailConfigured(),
    smsConfigured: isSMSConfigured(),
  };
}

export default {
  processAppointmentReminders,
  sendAppointmentReminders,
  sendAppointmentReminderEmail,
  getReminderStatus,
};
