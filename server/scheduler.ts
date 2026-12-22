import { appBaseUrlOr, getAppBaseUrl } from './services/appBaseUrl';
import { isDemoEnvironment } from './services/demoEnvironment';
import cron from 'node-cron';
import { getPool } from './db';
import { storage } from './storage';
import { sendDeniedClaimsReport, isEmailConfigured, type DeniedClaimsReportInput, sendWeeklyCancellationReport, type WeeklyCancellationReportInput, sendBaaExpirationAlert, sendCoverageChangeAlert, sendBreachNotificationAlert, sendAmendmentDeadlineAlert } from './email';
import logger from './services/logger';
import { buildDailyReport, generateEmailHtml, generateEmailText, reportSubscribers } from './routes/daily-report';
import { sendEmail } from './services/emailService';
import { generateDailyReport, generateWeeklyReport } from './services/insightsReportService';
import { buildDailyInsightsEmailHtml, buildDailyInsightsEmailText } from './routes/analytics';
import { generateInsightNarrativesBatch, type NarrativeRequest } from './services/insightsAiNarrativeService';

// Store scheduled tasks for management
const scheduledTasks: Map<string, ReturnType<typeof cron.schedule>> = new Map();

// Email recipients for daily reports (could be stored in DB per practice)
let dailyReportRecipients: string[] = [];

export function setDailyReportRecipients(emails: string[]) {
  dailyReportRecipients = emails;
  logger.info('Daily report recipients updated', { emails });
}

export function getDailyReportRecipients(): string[] {
  return dailyReportRecipients;
}


/**
 * Who receives a practice's operational report.
 *
 * These reports contain that practice's claim and patient activity, so they
 * must go to that practice's own admins — the reports previously ran for
 * practice 1 only and sent to a single global env-configured list, which
 * meant every other practice got nothing at all. Naively iterating practices
 * without fixing recipients would have been worse than the bug: it would have
 * mailed one practice's data to another's inbox.
 *
 * The globally-configured list is kept for the founder's own practice so
 * today's behaviour there is unchanged.
 */
const FOUNDER_PRACTICE_ID = 1;

export async function reportRecipientsForPractice(practiceId: number): Promise<string[]> {
  const recipients = new Set<string>();
  try {
    const admins = await storage.getAdminsByPractice(practiceId);
    for (const admin of admins) {
      if ((admin as any)?.email) recipients.add((admin as any).email);
    }
  } catch (error) {
    logger.warn('Could not resolve report recipients for practice', {
      practiceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (practiceId === FOUNDER_PRACTICE_ID) {
    for (const email of dailyReportRecipients) recipients.add(email);
  }
  return Array.from(recipients);
}

/** Every real practice — the demo sandbox is never emailed a report. */
async function realPracticeIds(): Promise<number[]> {
  const ids = await storage.getAllPracticeIds();
  try {
    const demo = await storage.getDemoPractice();
    return demo ? ids.filter((id) => id !== demo.id) : ids;
  } catch {
    return ids;
  }
}

async function generateAndSendDailyDeniedClaimsReport(practiceId: number = 1) {
  logger.info('Running daily denied claims report for practice', { practiceId });

  if (!isEmailConfigured()) {
    logger.info('Email not configured, skipping daily report');
    return;
  }

  const recipients = await reportRecipientsForPractice(practiceId);
  if (recipients.length === 0) {
    logger.info('No recipients for daily report', { practiceId });
    return;
  }

  try {
    // Get yesterday's denied claims
    const endDate = new Date();
    endDate.setHours(0, 0, 0, 0);
    const startDate = new Date(endDate);
    startDate.setDate(startDate.getDate() - 1);

    const deniedClaimsWithDetails = await storage.getDeniedClaimsWithDetails(
      practiceId,
      startDate,
      endDate
    );
    const denialReasons = await storage.getTopDenialReasons(practiceId);
    const practice = await storage.getPractice(practiceId);

    // Calculate summary
    const totalAmount = deniedClaimsWithDetails.reduce(
      (sum, item) => sum + parseFloat(item.claim.totalAmount || '0'),
      0
    );
    const appealsGenerated = deniedClaimsWithDetails.filter(
      (item) => item.appeal !== null
    ).length;
    const appealsSent = deniedClaimsWithDetails.filter(
      (item) => item.appeal && item.appeal.status === 'sent'
    ).length;
    const appealsWon = deniedClaimsWithDetails.filter(
      (item) => item.appeal && item.appeal.status === 'completed'
    ).length;

    const reportData: DeniedClaimsReportInput = {
      practiceName: practice?.name || 'Your Practice',
      reportDate: new Date(),
      period: 'Yesterday',
      summary: {
        totalDenied: deniedClaimsWithDetails.length,
        totalAmountAtRisk: totalAmount,
        appealsGenerated,
        appealsSent,
        appealsWon,
      },
      topDenialReasons: denialReasons,
      claims: deniedClaimsWithDetails.map((item) => ({
        claimNumber: item.claim.claimNumber || 'Unknown',
        patientName: item.patient
          ? `${item.patient.firstName} ${item.patient.lastName}`
          : 'Unknown',
        amount: item.claim.totalAmount || '0',
        denialReason: item.claim.denialReason,
        deniedAt: item.claim.updatedAt,
        appealStatus: item.appeal?.status || 'none',
      })),
      reportUrl: getAppBaseUrl() ? `${getAppBaseUrl()}/reports` : undefined,
    };

    const result = await sendDeniedClaimsReport(recipients, reportData);

    if (result.success) {
      logger.info('Daily denied claims report sent successfully');
    } else {
      logger.error('Failed to send daily denied claims report', { error: result.error });
    }
  } catch (error) {
    logger.error('Error generating daily denied claims report', { error: error instanceof Error ? error.message : String(error) });
  }
}

async function generateAndSendWeeklyCancellationReport(practiceId: number = 1) {
  logger.info('Running weekly cancellation report for practice', { practiceId });

  if (!isEmailConfigured()) {
    logger.info('Email not configured, skipping weekly cancellation report');
    return;
  }

  const recipients = await reportRecipientsForPractice(practiceId);
  if (recipients.length === 0) {
    logger.info('No recipients configured for weekly cancellation report');
    return;
  }

  try {
    const end = new Date();
    const start = new Date();
    start.setDate(start.getDate() - 7);

    const practice = await storage.getPractice(practiceId);
    const stats = await storage.getCancellationStats(practiceId, start, end);
    const byPatient = await storage.getCancellationsByPatient(practiceId, start, end);

    // Get cancelled appointments for reason/cancelledBy breakdown
    const appts = await storage.getAppointmentsByDateRange(practiceId, start, end);
    const cancelled = appts.filter((a: any) => a.status === 'cancelled');

    // Group by reason
    const reasonMap: Record<string, number> = {};
    for (const a of cancelled) {
      const reason = (a as any).cancellationReason || 'unknown';
      reasonMap[reason] = (reasonMap[reason] || 0) + 1;
    }
    const byReason = Object.entries(reasonMap)
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count);

    // Group by cancelledBy
    const byMap: Record<string, number> = {};
    for (const a of cancelled) {
      const who = (a as any).cancelledBy || 'unknown';
      byMap[who] = (byMap[who] || 0) + 1;
    }
    const byCancelledBy = Object.entries(byMap)
      .map(([who, count]) => ({ who, count }))
      .sort((a, b) => b.count - a.count);

    // Repeat cancellers (2+ cancellations)
    const repeatCancellers = byPatient
      .filter(p => p.cancellations >= 2)
      .map(p => ({ patientName: p.patientName, cancellations: p.cancellations, noShows: p.noShows }));

    const reportData: WeeklyCancellationReportInput = {
      practiceName: practice?.name || 'Your Practice',
      reportDate: new Date(),
      totalCancellations: stats.totalCancelled,
      totalScheduled: stats.totalScheduled,
      cancellationRate: stats.cancellationRate,
      lateCancellations: stats.lateCancellations,
      byReason,
      byCancelledBy,
      repeatCancellers,
      reportUrl: getAppBaseUrl() ? `${getAppBaseUrl()}/calendar` : undefined,
    };

    const result = await sendWeeklyCancellationReport(recipients, reportData);
    if (result.success) {
      logger.info('Weekly cancellation report sent successfully');
    } else {
      logger.error('Failed to send weekly cancellation report', { error: result.error });
    }
  } catch (error) {
    logger.error('Error generating weekly cancellation report', { error: error instanceof Error ? error.message : String(error) });
  }
}

// ─── Leader election ────────────────────────────────────────────────────────
//
// Production runs 2+ ECS tasks. Without coordination, all 24 cron jobs below
// fire on EVERY task — duplicate reminder emails/SMS to patients, double-billed
// Stedi API calls, and (worst) the PHI hard-deletion purge running twice.
//
// We elect a single leader with a session-level Postgres advisory lock held on
// a DEDICATED connection for the process lifetime (same idiom as
// demoPractice.ts). Exactly one task acquires the lock and registers the jobs;
// the rest stand by. If the leader dies, its connection drops, Postgres frees
// the lock automatically, and a standby promotes on its next election tick — no
// external coordinator, no orphaned lock.
const SCHEDULER_LEADER_LOCK_KEY = 728104953;
const ELECTION_RETRY_MS = 60_000;

let leaderClient: any = null;
let electionTimer: ReturnType<typeof setInterval> | null = null;

// Give up leadership: stop the jobs and drop the lock-holding connection so a
// standby can take over. Idempotent and safe to call from an event handler or
// the liveness check. Passing a truthy arg to release() destroys the client
// (ends the PG session → Postgres auto-frees the advisory lock).
function relinquishLeadership(reason: string): void {
  if (!leaderClient) return;
  logger.warn('Scheduler: relinquishing leadership', { reason });
  const client = leaderClient;
  leaderClient = null;
  stopJobs();
  try { client.release(true); } catch { /* already gone */ }
}

async function tryBecomeLeaderAndRegister(): Promise<void> {
  if (leaderClient) {
    // Already leading — but the held connection could have been silently dropped
    // (NLB/NAT idle timeout with no RST), which frees the lock in Postgres while
    // we keep running. Ping it; if the ping fails, relinquish so a standby (or
    // this task on the next tick) can re-acquire the freed lock. This closes the
    // split-brain window that TCP keepalive alone might miss.
    try {
      await leaderClient.query('SELECT 1');
      return; // still healthy — stay leader
    } catch (err: any) {
      relinquishLeadership(`liveness ping failed: ${err?.message}`);
      // fall through and attempt to re-acquire below
    }
  }

  const pool = await getPool();
  let client: any;
  try {
    client = await pool.connect();
  } catch (err: any) {
    logger.warn('Scheduler election: could not get DB connection, will retry', { error: err?.message });
    return;
  }

  try {
    const result = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SCHEDULER_LEADER_LOCK_KEY]);
    const acquired = result.rows?.[0]?.locked === true;
    if (!acquired) {
      // Another task is the leader — release this probe connection and stand by.
      client.release();
      return;
    }
  } catch (err: any) {
    logger.warn('Scheduler election: advisory-lock probe failed, will retry', { error: err?.message });
    client.release();
    return;
  }

  // Won the lock. Guard against a concurrent probe that also just won on this
  // same process (shouldn't happen — the lock is a cross-session mutex — but be
  // defensive): if we somehow already have a leader connection, drop this one.
  if (leaderClient) {
    try { client.query('SELECT pg_advisory_unlock($1)', [SCHEDULER_LEADER_LOCK_KEY]).catch(() => {}); } catch { /* noop */ }
    try { client.release(); } catch { /* noop */ }
    return;
  }

  // We are the leader. Hold this connection open for the process lifetime so the
  // session-level lock persists. If it errors/ends (task dying, RDS failover),
  // relinquish leadership and let the next election tick re-elect a survivor.
  leaderClient = client;
  client.on('error', (err: Error) => {
    if (leaderClient === client) relinquishLeadership(`connection error: ${err.message}`);
  });
  client.on('end', () => {
    if (leaderClient === client) relinquishLeadership('connection ended');
  });

  logger.info('Scheduler: acquired leadership, registering jobs');
  registerJobs();
}

/**
 * Start the scheduler. Safe to call on every task — leader election ensures the
 * jobs run on exactly one instance. Set DISABLE_SCHEDULER=1 to opt a task out
 * entirely (e.g. a dedicated web-only fleet).
 */
export function startScheduler() {
  // Demo environment: none of these jobs run. No election, no lock, no timer.
  if (isDemoEnvironment()) {
    logger.info('Scheduler not started: the demo environment runs no scheduled jobs');
    return;
  }
  if (process.env.DISABLE_SCHEDULER === '1') {
    logger.info('Scheduler disabled via DISABLE_SCHEDULER=1');
    return;
  }
  // Fire an election now, then keep retrying so a standby can promote if the
  // current leader dies. tryBecomeLeaderAndRegister() no-ops once we're leader.
  void tryBecomeLeaderAndRegister();
  if (!electionTimer) {
    electionTimer = setInterval(() => { void tryBecomeLeaderAndRegister(); }, ELECTION_RETRY_MS);
    electionTimer.unref?.(); // don't keep the event loop alive just for elections
  }
}

function registerJobs() {
  // Second check, in case this is ever reached by another route than
  // startScheduler: the jobs below are never registered in the demo environment.
  if (isDemoEnvironment()) {
    logger.error('registerJobs called in the demo environment; refusing to register jobs');
    return;
  }
  // Defensive: never double-register. cron.schedule auto-starts each task, and
  // scheduledTasks.set would overwrite the map entry while leaving the old task
  // running — so a second call must be a no-op, not a silent duplicate.
  if (scheduledTasks.size > 0) {
    logger.warn('registerJobs called while jobs already registered — skipping');
    return;
  }

  // Schedule daily report at 8:00 AM
  // Cron format: minute hour day-of-month month day-of-week
  const dailyReportTask = cron.schedule('0 8 * * *', () => {
    void (async () => {
      for (const practiceId of await realPracticeIds()) {
        await generateAndSendDailyDeniedClaimsReport(practiceId);
      }
    })();
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });

  scheduledTasks.set('dailyDeniedClaimsReport', dailyReportTask);

  // Billing engine — percentage of collections, on the 2nd of each month at
  // 6:00 AM for the month just ended. The 2nd, not the 1st, so late ERA
  // postings for the final days of the month have landed before we compute a
  // basis we will invoice on.
  //
  // Produces DRAFT invoices only. Nothing is charged without a human sending
  // the invoice — see billingEngineService for why.
  const billingEngineTask = cron.schedule('0 6 2 * *', async () => {
    try {
      const { runBillingEngineForMonth, previousMonth } = await import('./services/billingEngineService');
      const result = await runBillingEngineForMonth(previousMonth(new Date()));
      logger.info('Billing engine monthly run finished', {
        periodMonth: result.periodMonth,
        invoicesDrafted: result.invoicesDrafted,
        skippedZero: result.skippedZero,
        errors: result.errors,
      });
    } catch (error) {
      logger.error('Billing engine monthly run failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });

  scheduledTasks.set('billingEngineMonthly', billingEngineTask);

  // Close sessions at their scheduled end so the front desk does not have to
  // click a button at exactly the right moment. Every 5 minutes: frequent
  // enough that the in-session board stays honest, cheap enough to ignore.
  const sessionAutoEndTask = cron.schedule('*/5 * * * *', async () => {
    try {
      const { autoEndDueSessions } = await import('./services/sessionAutoEndService');
      await autoEndDueSessions();
    } catch (error) {
      logger.error('Session auto-end run failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });

  scheduledTasks.set('sessionAutoEnd', sessionAutoEndTask);

  // Daily billing summary report - 7:00 AM
  const dailyBillingSummaryTask = cron.schedule('0 7 * * *', async () => {
    try {
      logger.info('Running daily billing summary report');
      const practiceIds = await storage.getAllPracticeIds();

      for (const practiceId of practiceIds) {
        const subscribers = reportSubscribers.get(practiceId) || new Set();
        const admins = await storage.getAdminsByPractice(practiceId);
        const adminEmails = admins.map((a: any) => a.email).filter(Boolean);
        const recipientSet = new Set<string>(adminEmails);
        subscribers.forEach((s: string) => recipientSet.add(s));
        const allRecipients = Array.from(recipientSet);

        if (allRecipients.length === 0) continue;

        // Report for yesterday
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);

        const report = await buildDailyReport(practiceId, yesterday);
        const html = generateEmailHtml(report);
        const text = generateEmailText(report);

        for (const email of allRecipients) {
          await sendEmail({
            to: email,
            subject: `Daily Billing Summary - ${report.practiceName} - ${report.reportDate}`,
            html,
            text,
            fromName: 'TherapyBill AI Reports',
          });
        }

        logger.info('Daily billing summary sent', { practiceId, recipientCount: allRecipients.length });
      }
    } catch (error: any) {
      logger.error('Daily billing summary task failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('dailyBillingSummary', dailyBillingSummaryTask);

  // BAA expiration check - daily at 9:00 AM
  const baaExpirationTask = cron.schedule('0 9 * * *', async () => {
    try {
      const expiringRecords = await storage.getExpiringBaaRecords(30);
      if (expiringRecords.length > 0) {
        logger.warn('BAA records expiring within 30 days', {
          count: expiringRecords.length,
          vendors: expiringRecords.map(r => r.vendorName),
        });

        // Group expiring records by practiceId and send alerts
        const byPractice: Record<number, typeof expiringRecords> = {};
        for (const record of expiringRecords) {
          const pid = record.practiceId;
          if (!byPractice[pid]) byPractice[pid] = [];
          byPractice[pid].push(record);
        }

        for (const [practiceIdStr, records] of Object.entries(byPractice)) {
          const practiceId = Number(practiceIdStr);
          const admins = await storage.getAdminsByPractice(practiceId);
          if (admins.length === 0) continue;

          const practice = await storage.getPractice(practiceId);
          const emails = admins.map(a => a.email);
          const now = new Date();

          await sendBaaExpirationAlert(emails, {
            practiceName: practice?.name || 'Your Practice',
            records: records.map(r => ({
              vendorName: r.vendorName,
              baaType: r.vendorType || 'Standard',
              expirationDate: r.expirationDate || 'Unknown',
              daysRemaining: r.expirationDate
                ? Math.max(0, Math.ceil((new Date(r.expirationDate).getTime() - now.getTime()) / (1000 * 60 * 60 * 24)))
                : 0,
            })),
          });

          logger.info('BAA expiration alert sent', { practiceId, adminCount: admins.length, recordCount: records.length });
        }
      }
    } catch (error: any) {
      logger.error('BAA expiration check failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('baaExpirationCheck', baaExpirationTask);

  // Provider credentialing deadline alert — daily at 9:15 AM.
  // Flags credentials whose expiration OR re-credentialing deadline falls
  // within 60 days AND that are still in an active workflow status
  // (active / in_progress / pending). Emails practice admins with a
  // grouped summary so they can queue up renewals before lapse.
  const credentialingAlertTask = cron.schedule('15 9 * * *', async () => {
    try {
      const practiceIds = await storage.getAllPracticeIds();
      const { getAtRiskCredentials } = await import('./routes/credentialing');
      for (const practiceId of practiceIds) {
        const atRisk = await getAtRiskCredentials(practiceId, 60);
        if (atRisk.length === 0) continue;

        const admins = await storage.getAdminsByPractice(practiceId);
        const emails = admins.map((a: any) => a.email).filter(Boolean);
        if (emails.length === 0) continue;

        const practice = await storage.getPractice(practiceId);
        const rowsHtml = atRisk.map((e: any) => {
          const deadline = e.reason === 'expiring'
            ? `Credential expires in ${e.daysUntilExpiration}d`
            : e.reason === 're_credentialing'
              ? `Re-credentialing due in ${e.daysUntilReCredentialing}d`
              : `Expires in ${e.daysUntilExpiration}d · Re-credentialing due in ${e.daysUntilReCredentialing}d`;
          const urgencyColor =
            e.daysUntilAction <= 7 ? '#dc2626'
              : e.daysUntilAction <= 14 ? '#f59e0b'
                : '#64748b';
          return `
            <tr>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;">${e.credential.providerName}</td>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;">${e.credential.payerName}</td>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;">${e.credential.enrollmentStatus}</td>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;font-weight:600;color:${urgencyColor};">${deadline}</td>
            </tr>
          `;
        }).join('');

        const html = `
          <div style="font-family:Arial,sans-serif;max-width:700px;margin:0 auto;padding:20px;">
            <div style="background:linear-gradient(135deg,#7c3aed,#5b21b6);color:white;padding:24px;border-radius:12px 12px 0 0;">
              <h2 style="margin:0 0 4px 0;">Credentialing Deadlines Approaching</h2>
              <p style="margin:0;opacity:.9;">${practice?.name ?? 'Your Practice'}</p>
            </div>
            <div style="background:white;padding:24px;border:1px solid #e2e8f0;border-top:none;">
              <p>The following provider credentials have expiration or re-credentialing deadlines within 60 days. Request renewals now to avoid claim denials from lapsed credentialing.</p>
              <table style="width:100%;border-collapse:collapse;font-size:14px;">
                <thead>
                  <tr style="background:#f8fafc;">
                    <th style="padding:12px;text-align:left;font-weight:600;color:#475569;">Provider</th>
                    <th style="padding:12px;text-align:left;font-weight:600;color:#475569;">Payer</th>
                    <th style="padding:12px;text-align:left;font-weight:600;color:#475569;">Status</th>
                    <th style="padding:12px;text-align:left;font-weight:600;color:#475569;">Deadline</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
            </div>
            <div style="background:#f1f5f9;padding:16px;border-radius:0 0 12px 12px;text-align:center;font-size:12px;color:#64748b;">
              Automated alert from TherapyBill AI — see the Credentialing page for details.
            </div>
          </div>`;

        const textFallback = atRisk
          .map((e: any) => `${e.credential.providerName} / ${e.credential.payerName}: ${e.daysUntilAction} days`)
          .join('\n');
        for (const email of emails) {
          await sendEmail({
            to: email,
            subject: `${atRisk.length} credentialing deadline${atRisk.length === 1 ? '' : 's'} this quarter — ${practice?.name ?? 'Your Practice'}`,
            html,
            text: textFallback,
            fromName: 'TherapyBill AI Alerts',
          });
        }
        logger.info('Credentialing deadline alert sent', {
          practiceId,
          atRiskCount: atRisk.length,
          recipientCount: emails.length,
        });
      }
    } catch (err: any) {
      logger.error('Credentialing deadline task failed', { error: err.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('credentialingDeadlines', credentialingAlertTask);

  // Provider license expiration alert — daily at 9:30 AM.
  // Flags therapists whose state license expiration falls within 60 days so
  // admins can push renewals before the license lapses (which would otherwise
  // invalidate their claims).
  const providerLicenseAlertTask = cron.schedule('30 9 * * *', async () => {
    try {
      const practiceIds = await storage.getAllPracticeIds();
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const horizon = new Date(today);
      horizon.setDate(horizon.getDate() + 60);
      const MS_PER_DAY = 1000 * 60 * 60 * 24;

      for (const practiceId of practiceIds) {
        const therapists = await storage.getTherapistsByPractice(practiceId);
        const expiring = therapists
          .map((t: any) => {
            if (!t.licenseExpirationDate) return null;
            const exp = new Date(t.licenseExpirationDate);
            if (isNaN(exp.getTime())) return null;
            exp.setHours(0, 0, 0, 0);
            if (exp < today || exp > horizon) return null;
            const daysRemaining = Math.round((exp.getTime() - today.getTime()) / MS_PER_DAY);
            return { therapist: t, expirationDate: exp, daysRemaining };
          })
          .filter((x: any): x is { therapist: any; expirationDate: Date; daysRemaining: number } => x !== null)
          .sort((a, b) => a.daysRemaining - b.daysRemaining);

        if (expiring.length === 0) continue;

        const admins = await storage.getAdminsByPractice(practiceId);
        const emails = admins.map((a: any) => a.email).filter(Boolean);
        if (emails.length === 0) continue;

        const practice = await storage.getPractice(practiceId);
        const rowsHtml = expiring.map((e) => {
          const providerName = [e.therapist.firstName, e.therapist.lastName].filter(Boolean).join(' ') || e.therapist.email || 'Unknown';
          const urgencyColor =
            e.daysRemaining <= 7 ? '#dc2626'
              : e.daysRemaining <= 14 ? '#f59e0b'
                : '#64748b';
          return `
            <tr>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;">${providerName}</td>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;">${e.therapist.licenseNumber ?? '—'}</td>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;">${e.expirationDate.toISOString().slice(0, 10)}</td>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;font-weight:600;color:${urgencyColor};">${e.daysRemaining}d</td>
            </tr>
          `;
        }).join('');

        const html = `
          <div style="font-family:Arial,sans-serif;max-width:700px;margin:0 auto;padding:20px;">
            <div style="background:linear-gradient(135deg,#7c3aed,#5b21b6);color:white;padding:24px;border-radius:12px 12px 0 0;">
              <h2 style="margin:0 0 4px 0;">Provider License Expirations Approaching</h2>
              <p style="margin:0;opacity:.9;">${practice?.name ?? 'Your Practice'}</p>
            </div>
            <div style="background:white;padding:24px;border:1px solid #e2e8f0;border-top:none;">
              <p>The following provider licenses expire within 60 days. Coordinate renewals now to avoid lapses — claims from a provider with an expired license are subject to recoupment.</p>
              <table style="width:100%;border-collapse:collapse;font-size:14px;">
                <thead>
                  <tr style="background:#f8fafc;">
                    <th style="padding:12px;text-align:left;font-weight:600;color:#475569;">Provider</th>
                    <th style="padding:12px;text-align:left;font-weight:600;color:#475569;">License Number</th>
                    <th style="padding:12px;text-align:left;font-weight:600;color:#475569;">Expiration</th>
                    <th style="padding:12px;text-align:left;font-weight:600;color:#475569;">Days Remaining</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
            </div>
            <div style="background:#f1f5f9;padding:16px;border-radius:0 0 12px 12px;text-align:center;font-size:12px;color:#64748b;">
              Automated alert from TherapyBill AI — update license expirations in Settings → Therapists.
            </div>
          </div>`;

        const textFallback = expiring
          .map((e) => {
            const providerName = [e.therapist.firstName, e.therapist.lastName].filter(Boolean).join(' ') || e.therapist.email || 'Unknown';
            return `${providerName} (${e.therapist.licenseNumber ?? '—'}): expires ${e.expirationDate.toISOString().slice(0, 10)} (${e.daysRemaining}d)`;
          })
          .join('\n');

        for (const email of emails) {
          await sendEmail({
            to: email,
            subject: `${expiring.length} provider license${expiring.length === 1 ? '' : 's'} expiring soon — ${practice?.name ?? 'Your Practice'}`,
            html,
            text: textFallback,
            fromName: 'TherapyBill AI Alerts',
          });
        }
        logger.info('Provider license expiration alert sent', {
          practiceId,
          expiringCount: expiring.length,
          recipientCount: emails.length,
        });
      }
    } catch (err: any) {
      logger.error('Provider license alert task failed', { error: err.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('providerLicenseAlert', providerLicenseAlertTask);

  // Pre-session auth coverage — daily at 7:00 AM. Looks at the next 2
  // days of scheduled appointments and emails admins about any whose
  // patient lacks an active auth with units remaining. Forward-looking
  // complement to the at-risk-authorizations widget.
  const preSessionAuthCheckTask = cron.schedule('0 7 * * *', async () => {
    try {
      const practiceIds = await storage.getAllPracticeIds();
      const { getAppointmentsNeedingAuthCoverage } = await import('./services/preSessionAuthCheckService');
      for (const practiceId of practiceIds) {
        const flagged = await getAppointmentsNeedingAuthCoverage(practiceId, 2);
        if (flagged.length === 0) continue;

        const admins = await storage.getAdminsByPractice(practiceId);
        const emails = admins.map((a: any) => a.email).filter(Boolean);
        if (emails.length === 0) continue;
        const practice = await storage.getPractice(practiceId);

        const reasonLabel = (r: string) =>
          r === 'no_active_auth' ? 'No active auth' :
          r === 'expired_by_date' ? 'Auth expired by appointment date' :
          'Units exhausted';

        const rowsHtml = flagged.map((f) => {
          const when = new Date(f.appointment.startTime).toLocaleString('en-US', {
            weekday: 'short', month: 'short', day: 'numeric',
            hour: 'numeric', minute: '2-digit',
          });
          return `
            <tr>
              <td style="padding:10px;border-bottom:1px solid #e2e8f0;">${f.patientName}</td>
              <td style="padding:10px;border-bottom:1px solid #e2e8f0;">${when}</td>
              <td style="padding:10px;border-bottom:1px solid #e2e8f0;font-weight:600;color:#dc2626;">${reasonLabel(f.reason)}</td>
            </tr>
          `;
        }).join('');

        const html = `
          <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;padding:20px;">
            <div style="background:linear-gradient(135deg,#f59e0b,#d97706);color:white;padding:20px;border-radius:12px 12px 0 0;">
              <h2 style="margin:0;">Sessions needing auth coverage</h2>
              <p style="margin:4px 0 0 0;opacity:.9;">${practice?.name ?? 'Your practice'} · next 2 days</p>
            </div>
            <div style="background:white;padding:20px;border:1px solid #e2e8f0;border-top:none;">
              <p>The following upcoming appointments don't have an active authorization with units remaining covering the scheduled date. Get an auth in place before the session — claims billed without coverage are likely to deny.</p>
              <table style="width:100%;font-size:14px;border-collapse:collapse;">
                <thead>
                  <tr style="background:#f8fafc;">
                    <th style="padding:10px;text-align:left;">Patient</th>
                    <th style="padding:10px;text-align:left;">Appointment</th>
                    <th style="padding:10px;text-align:left;">Issue</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
            </div>
            <p style="font-size:11px;color:#94a3b8;text-align:center;margin-top:12px;">
              Automated alert from TherapyBill AI · See the dashboard widget for live status
            </p>
          </div>
        `;
        const text = flagged.map((f) =>
          `${f.patientName} · ${new Date(f.appointment.startTime).toISOString()} · ${reasonLabel(f.reason)}`
        ).join('\n');
        for (const email of emails) {
          await sendEmail({
            to: email,
            subject: `${flagged.length} session${flagged.length === 1 ? '' : 's'} need${flagged.length === 1 ? 's' : ''} auth before ${flagged.length === 1 ? 'it' : 'they'} happen${flagged.length === 1 ? 's' : ''} — ${practice?.name ?? 'Practice'}`,
            html,
            text,
            fromName: 'TherapyBill AI Alerts',
          });
        }
        logger.info('Pre-session auth coverage alert sent', {
          practiceId,
          flaggedCount: flagged.length,
          recipientCount: emails.length,
        });
      }
    } catch (err: any) {
      logger.error('Pre-session auth coverage task failed', { error: err.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('preSessionAuthCheck', preSessionAuthCheckTask);

  // Prior authorization follow-ups — daily at 7:15 AM. Emails admins when
  // requests sent to a payer are due a follow-up. The email carries counts
  // and payer names only; the patient list is in the app.
  const priorAuthFollowUpTask = cron.schedule('15 7 * * *', async () => {
    try {
      const practiceIds = await storage.getAllPracticeIds();
      const { getFollowUpQueue } = await import('./services/priorAuthRequestService');
      const { buildFollowUpReminder } = await import('./services/priorAuthFollowUpReminder');
      for (const practiceId of practiceIds) {
        try {
          const due = await getFollowUpQueue(practiceId, { dueOnly: true });
          if (due.length === 0) continue;
          const practice = await storage.getPractice(practiceId);
          // The demo practice has no real staff to remind.
          if ((practice as any)?.isDemo) continue;
          const reminder = buildFollowUpReminder(due, practice?.name ?? null);
          if (!reminder) continue;
          const admins = await storage.getAdminsByPractice(practiceId);
          const emails = admins.map((a: any) => a.email).filter(Boolean);
          if (emails.length === 0) continue;
          for (const email of emails) {
            await sendEmail({ to: email, ...reminder, fromName: 'TherapyBill AI Alerts' });
          }
          logger.info('Prior auth follow-up reminder sent', {
            practiceId,
            dueCount: due.length,
            recipientCount: emails.length,
          });
        } catch (err: any) {
          // One practice failing must not stop the others.
          logger.error('Prior auth follow-up reminder failed for a practice', { practiceId, error: err.message });
        }
      }
    } catch (err: any) {
      logger.error('Prior auth follow-up task failed', { error: err.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('priorAuthFollowUp', priorAuthFollowUpTask);

  // Automated eligibility refresh - daily at 2:00 AM
  const eligibilityRefreshTask = cron.schedule('0 2 * * *', async () => {
    try {
      logger.info('Starting automated eligibility refresh');
      const stalePatients = await storage.getPatientsWithStaleEligibility(7);
      logger.info('Found patients with stale eligibility', { count: stalePatients.length });

      for (const patient of stalePatients) {
        try {
          // Get Stedi credentials
          const practiceId = patient.practiceId;
          const cred = await storage.getPayerCredentials(practiceId, 'stedi');
          if (!cred || !cred.apiKey) continue;

          const { decryptField } = await import('./services/phiEncryptionService');
          const apiKey = decryptField(cred.apiKey);
          if (!apiKey) continue;

          const practice = await storage.getPractice(practiceId);
          if (!practice) continue;

          const { StediAdapter } = await import('./payer-integrations/adapters/payers/StediAdapter');
          const adapter = new StediAdapter(apiKey);
          const result = await adapter.checkEligibility({
            providerNpi: practice.npi || '',
            providerName: practice.name,
            memberFirstName: patient.firstName,
            memberLastName: patient.lastName,
            memberDob: patient.dateOfBirth || '',
            memberId: patient.insuranceId || '',
            groupNumber: patient.groupNumber || undefined,
            // Explicit payer ID (payer-search dropdown) wins over name matching.
            tradingPartnerServiceId: patient.insurancePayerId || undefined,
            payerName: patient.insuranceProvider || '',
          });

          // Compare with cached data for coverage change detection
          const previousCache = await storage.getCachedInsuranceData(patient.id);
          const previousStatus = (previousCache?.rawResponse as any)?.status;
          // Three-state; 'unknown' stays 'unknown' so a payer rejection can't
          // fire a false coverage-terminated alert (2026-08-12).
          const newStatus = result.eligibility.status ?? (result.eligibility.isEligible ? 'active' : 'unknown');

          if (previousStatus && previousStatus !== newStatus) {
            logger.warn('Coverage change detected', {
              patientId: patient.id,
              previousStatus,
              newStatus,
            });

            // Send coverage change alert to practice admins
            const admins = await storage.getAdminsByPractice(patient.practiceId);
            if (admins.length > 0) {
              const practiceName = practice?.name || 'Your Practice';
              const patientName = `${patient.firstName} ${patient.lastName}`;
              let recommendedAction = 'Review the patient\'s insurance information and update records accordingly.';
              if (newStatus === 'inactive') {
                recommendedAction = 'Coverage has been terminated. Contact the patient to obtain updated insurance information before the next session. Consider pausing scheduled appointments until coverage is confirmed.';
              } else if (newStatus === 'active' && previousStatus === 'inactive') {
                recommendedAction = 'Coverage has been reinstated. Verify benefits and any changes to copay, deductible, or authorized visits before the next session.';
              }

              await sendCoverageChangeAlert(admins.map(a => a.email), {
                practiceName,
                patientName,
                previousStatus,
                newStatus,
                recommendedAction,
              });

              logger.info('Coverage change alert sent', { patientId: patient.id, practiceId: patient.practiceId });
            }
          }

          // Cache the new result
          const auth = await storage.getPatientInsuranceAuth(patient.id);
          await storage.cacheInsuranceData({
            patientId: patient.id,
            practiceId,
            authorizationId: auth?.id || 0,
            dataType: 'eligibility',
            normalizedData: result.eligibility as any,
            rawResponse: result.raw,
            status: 'success',
            fetchedAt: new Date(),
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          });

          logger.info('Eligibility refreshed for patient', { patientId: patient.id });
        } catch (err: any) {
          logger.error('Failed to refresh eligibility for patient', {
            patientId: patient.id,
            error: err.message,
          });
        }
      }
    } catch (error: any) {
      logger.error('Automated eligibility refresh failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('eligibilityRefresh', eligibilityRefreshTask);

  // Weekly cancellation report - Monday 8:00 AM
  const weeklyCancellationTask = cron.schedule('0 8 * * 1', () => {
    void (async () => {
      for (const practiceId of await realPracticeIds()) {
        await generateAndSendWeeklyCancellationReport(practiceId);
      }
    })();
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('weeklyCancellationReport', weeklyCancellationTask);

  // Daily insights report email - 6:00 PM (end of day summary).
  // Two-phase: generate all reports → submit one Anthropic Batch API call
  // for AI narratives → email each practice with narrative injected.
  // Falls back to no-narrative emails if the batch fails or times out.
  const dailyInsightsTask = cron.schedule('0 18 * * *', async () => {
    try {
      logger.info('Running daily insights report');
      const practiceIds = await storage.getAllPracticeIds();

      // Phase 1: build per-practice report bundles.
      type Bundle = {
        practiceId: number;
        recipients: string[];
        report: Awaited<ReturnType<typeof generateDailyReport>>;
      };
      const bundles: Bundle[] = [];
      for (const practiceId of practiceIds) {
        const admins = await storage.getAdminsByPractice(practiceId);
        const recipients = admins.map((a: any) => a.email).filter(Boolean);
        if (recipients.length === 0) continue;
        const report = await generateDailyReport(practiceId);
        bundles.push({ practiceId, recipients, report });
      }

      // Phase 2: submit narratives to Anthropic Batch API in one call.
      const narrativeRequests: NarrativeRequest[] = bundles.map((b) => ({
        customId: `daily-${b.practiceId}`,
        kind: 'daily',
        practiceName: b.report.practiceName,
        report: b.report,
      }));
      const narratives = await generateInsightNarrativesBatch(narrativeRequests);

      // Phase 3: email each practice (with narrative if we got one).
      for (const b of bundles) {
        const narrative = narratives.get(`daily-${b.practiceId}`);
        const html = buildDailyInsightsEmailHtml(b.report, narrative);
        const text = buildDailyInsightsEmailText(b.report, narrative);
        const subject = `Daily Insights Report - ${b.report.practiceName} - ${b.report.reportDate}`;

        for (const email of b.recipients) {
          await sendEmail({
            to: email,
            subject,
            html,
            text,
            fromName: 'TherapyBill AI Reports',
          });
        }
        logger.info('Daily insights report sent', {
          practiceId: b.practiceId,
          recipientCount: b.recipients.length,
          hasNarrative: Boolean(narrative),
        });
      }
    } catch (error: any) {
      logger.error('Daily insights report task failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('dailyInsightsReport', dailyInsightsTask);

  // Weekly insights report email - Monday 8:00 AM.
  // Same two-phase pattern as daily: generate all reports → batch narratives
  // via Anthropic Batch API → email each practice with narrative injected.
  const weeklyInsightsTask = cron.schedule('0 8 * * 1', async () => {
    try {
      logger.info('Running weekly insights report');
      const practiceIds = await storage.getAllPracticeIds();

      type Bundle = {
        practiceId: number;
        recipients: string[];
        report: Awaited<ReturnType<typeof generateWeeklyReport>>;
      };
      const bundles: Bundle[] = [];
      for (const practiceId of practiceIds) {
        const admins = await storage.getAdminsByPractice(practiceId);
        const recipients = admins.map((a: any) => a.email).filter(Boolean);
        if (recipients.length === 0) continue;
        const report = await generateWeeklyReport(practiceId);
        bundles.push({ practiceId, recipients, report });
      }

      const narrativeRequests: NarrativeRequest[] = bundles.map((b) => ({
        customId: `weekly-${b.practiceId}`,
        kind: 'weekly',
        practiceName: b.report.practiceName,
        report: b.report,
      }));
      const narratives = await generateInsightNarrativesBatch(narrativeRequests);

      for (const b of bundles) {
        const report = b.report;
        const narrative = narratives.get(`weekly-${b.practiceId}`);
        const subject = `Weekly Insights Report - ${report.practiceName} - Week of ${report.weekOf}`;

        const narrativeText = narrative ? `\nAI SUMMARY\n${narrative}\n` : '';
        const narrativeHtml = narrative
          ? `<div style="margin:16px 0;padding:14px 16px;background:#f5f3ff;border-left:4px solid #7c3aed;border-radius:4px;">
               <div style="font-size:11px;font-weight:bold;letter-spacing:0.04em;text-transform:uppercase;color:#6d28d9;margin-bottom:6px;">AI Summary</div>
               <p style="margin:0;font-size:14px;line-height:1.5;color:#1f2937;">${narrative.replace(/\n/g, '<br/>')}</p>
             </div>`
          : '';

        const recommendations = report.recommendations.map((r, i) => `${i + 1}. ${r}`).join('\n');
        const text = [
          `Weekly Insights Report - ${report.practiceName}`,
          `Week of ${report.weekOf} to ${report.weekEnd}`,
          narrativeText,
          'CLAIM TRENDS (this week / last week)',
          `  Total: ${report.claimTrends.thisWeek.total} / ${report.claimTrends.lastWeek.total}`,
          `  Paid: ${report.claimTrends.thisWeek.paid} / ${report.claimTrends.lastWeek.paid}`,
          `  Denied: ${report.claimTrends.thisWeek.denied} / ${report.claimTrends.lastWeek.denied}`,
          '',
          'REVENUE',
          `  Collected: $${report.revenueSummary.totalCollected.toFixed(2)}`,
          `  Outstanding: $${report.revenueSummary.totalOutstanding.toFixed(2)}`,
          '',
          `Top Denial Reasons: ${report.topDenialReasons.map(r => `${r.reason} (${r.count})`).join(', ') || 'None'}`,
          '',
          'RECOMMENDATIONS',
          recommendations,
          '',
          `Generated by TherapyBill AI`,
        ].join('\n');

        const html = `
          <div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#1a1a1a;">
            <h2 style="color:#1e40af;">Weekly Insights Report</h2>
            <p style="color:#6b7280;">${report.practiceName} &mdash; Week of ${report.weekOf}</p>
            ${narrativeHtml}
            <h3>Claim Trends</h3>
            <p>Total: ${report.claimTrends.thisWeek.total} (prev: ${report.claimTrends.lastWeek.total}) |
               Paid: ${report.claimTrends.thisWeek.paid} | Denied: ${report.claimTrends.thisWeek.denied}</p>
            <h3>Revenue</h3>
            <p>Collected: $${report.revenueSummary.totalCollected.toFixed(2)} |
               Outstanding: $${report.revenueSummary.totalOutstanding.toFixed(2)}</p>
            ${report.topDenialReasons.length > 0 ? `<h3>Top Denial Reasons</h3><p>${report.topDenialReasons.map(r => `${r.reason} (${r.count})`).join(', ')}</p>` : ''}
            <h3>Recommendations</h3>
            <ol>${report.recommendations.map(r => `<li>${r}</li>`).join('')}</ol>
            <p style="color:#9ca3af;font-size:12px;">Generated by TherapyBill AI</p>
          </div>`;

        for (const email of b.recipients) {
          await sendEmail({
            to: email,
            subject,
            html,
            text,
            fromName: 'TherapyBill AI Reports',
          });
        }
        logger.info('Weekly insights report sent', {
          practiceId: b.practiceId,
          recipientCount: b.recipients.length,
          hasNarrative: Boolean(narrative),
        });
      }
    } catch (error: any) {
      logger.error('Weekly insights report task failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('weeklyInsightsReport', weeklyInsightsTask);

  // Hard deletion of expired soft-deleted patients - daily at 3:00 AM
  const hardDeletionTask = cron.schedule('0 3 * * *', async () => {
    try {
      logger.info('Starting hard deletion of expired soft-deleted patients');
      // Default 7-year retention covers federal (6 years) and most state requirements.
      // Configure via DATA_RETENTION_DAYS env var.
      const retentionDays = parseInt(process.env.DATA_RETENTION_DAYS || '2555');
      if (retentionDays < 2190) {
        logger.warn('DATA_RETENTION_DAYS is set below 2190 (6 years) — this may not comply with federal HIPAA retention requirements', { retentionDays });
      }
      const expiredPatients = await storage.getExpiredSoftDeletedPatients(retentionDays);
      logger.info('Found expired soft-deleted patients', { count: expiredPatients.length });

      for (const patient of expiredPatients) {
        try {
          await storage.hardDeletePatient(patient.id);
          await storage.createAuditLog({
            userId: 'system',
            eventType: 'delete',
            eventCategory: 'data_retention',
            resourceType: 'patient',
            resourceId: patient.id.toString(),
            details: { reason: `Retention period of ${retentionDays} days exceeded`, deletedAt: patient.deletedAt },
            ipAddress: '0.0.0.0',
          });
          logger.info('Hard deleted patient', { patientId: patient.id });
        } catch (err: any) {
          logger.error('Failed to hard delete patient', { patientId: patient.id, error: err.message });
        }
      }

      logger.info('Hard deletion job completed', { deletedCount: expiredPatients.length });
    } catch (error: any) {
      logger.error('Hard deletion job failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('hardDeletion', hardDeletionTask);

  // Breach notification deadline check - daily at 8:30 AM
  const breachDeadlineTask = cron.schedule('30 8 * * *', async () => {
    try {
      const breaches = await storage.getBreachesRequiringNotification();
      for (const breach of breaches) {
        const daysSinceDiscovery = Math.floor(
          (Date.now() - new Date(breach.discoveredAt).getTime()) / (1000 * 60 * 60 * 24)
        );
        if (daysSinceDiscovery >= 50) {
          const practice = await storage.getPractice(breach.practiceId);
          const adminEmail = practice?.email;
          if (adminEmail) {
            await sendBreachNotificationAlert(adminEmail, {
              practiceName: practice?.name || 'Practice',
              breachDescription: `[DEADLINE ALERT - ${60 - daysSinceDiscovery} days remaining] ${breach.description}`,
              discoveredAt: breach.discoveredAt,
              phiInvolved: breach.phiInvolved || 'Not specified',
              remediationSteps: breach.remediationSteps || 'Not specified',
              affectedCount: breach.affectedIndividualsCount || 0,
              breachType: breach.breachType,
            });
          }
          logger.warn('Breach approaching 60-day notification deadline', {
            breachId: breach.id,
            daysSinceDiscovery,
            daysRemaining: 60 - daysSinceDiscovery,
          });
        }
      }
    } catch (error: any) {
      logger.error('Breach deadline check failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('breachDeadlineCheck', breachDeadlineTask);

  // Amendment request deadline check - daily at 8:45 AM
  const amendmentDeadlineTask = cron.schedule('45 8 * * *', async () => {
    try {
      const practices = [1];
      for (const practiceId of practices) {
        const pending = await storage.getPendingAmendmentRequests(practiceId);
        for (const request of pending) {
          const daysUntilDeadline = Math.floor(
            (new Date(request.responseDeadline).getTime() - Date.now()) / (1000 * 60 * 60 * 24)
          );
          if (daysUntilDeadline <= 7 && daysUntilDeadline >= 0) {
            const practice = await storage.getPractice(practiceId);
            const patient = await storage.getPatient(request.patientId);
            const adminEmail = practice?.email;
            if (adminEmail && patient) {
              await sendAmendmentDeadlineAlert(adminEmail, {
                patientName: `${patient.firstName} ${patient.lastName}`,
                fieldToAmend: request.fieldToAmend,
                deadline: request.responseDeadline,
                daysRemaining: daysUntilDeadline,
                practiceName: practice?.name || 'Practice',
              });
            }
            logger.warn('Amendment request deadline approaching', {
              requestId: request.id,
              daysRemaining: daysUntilDeadline,
            });
          }
        }
      }
    } catch (error: any) {
      logger.error('Amendment deadline check failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('amendmentDeadlineCheck', amendmentDeadlineTask);

  // Appointment reminders - daily at 9:00 AM
  const appointmentReminderTask = cron.schedule('0 9 * * *', async () => {
    try {
      const { sendAppointmentReminders } = await import('./services/appointmentReminderService');
      const { isSMSConfigured } = await import('./services/smsService');
      const { isEmailConfigured: isEmailReady } = await import('./email');

      if (!isSMSConfigured() && !isEmailReady()) {
        logger.info('Neither SMS nor email configured, skipping appointment reminders');
        return;
      }

      const results = await sendAppointmentReminders();
      if (results.length > 0) {
        logger.info('Daily appointment reminders processed', {
          total: results.length,
          emailsSent: results.filter(r => r.emailSent).length,
          smsSent: results.filter(r => r.smsSent).length,
          errors: results.filter(r => r.error).length,
        });
      }
    } catch (error: any) {
      logger.error('Appointment reminder task failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('appointmentReminders', appointmentReminderTask);

  // Pre-appointment eligibility check. Runs every 6 hours AND once at
  // startup (Phase 6 P1 cleanup) so freshly-deployed instances back-check
  // upcoming appointments instead of waiting up to 6h for the first tick.
  // Extracted as a local const so cron + setTimeout share the same body.
  const runPreAppointmentEligibility = async () => {
    try {
      logger.info('Starting pre-appointment eligibility verification');

      // Check for all practices
      const practiceIds = await storage.getAllPracticeIds();

      for (const practiceId of practiceIds) {
        const appointmentsToCheck = await storage.getAppointmentsNeedingEligibilityCheck(practiceId, 24);
        logger.info('Found appointments needing eligibility check', {
          practiceId,
          count: appointmentsToCheck.length
        });

        const alertsToCreate = [];

        for (const appointment of appointmentsToCheck) {
          if (!appointment.patientId) continue;

          const patient = await storage.getPatient(appointment.patientId);
          if (!patient?.insuranceId) continue;

          // Check if we already have a recent eligibility check (within 24 hours)
          const recentCheck = await storage.getPatientEligibility(patient.id);
          if (recentCheck?.checkDate) {
            const hoursSinceCheck = (Date.now() - new Date(recentCheck.checkDate).getTime()) / (1000 * 60 * 60);
            if (hoursSinceCheck < 24) {
              // Still have a recent check, just verify the status
              if (recentCheck.status === 'inactive') {
                alertsToCreate.push({
                  patientId: patient.id,
                  practiceId,
                  appointmentId: appointment.id ?? undefined,
                  alertType: 'coverage_inactive',
                  severity: 'critical',
                  title: 'Coverage Inactive',
                  message: `${patient.firstName} ${patient.lastName}'s insurance coverage is inactive. Appointment scheduled for ${new Date(appointment.startTime).toLocaleString()}.`,
                  currentStatus: recentCheck,
                });
              }
              continue;
            }
          }

          // Need to perform a new eligibility check - find insurance by provider name
          const allInsurances = await storage.getInsurances();
          const insurance = patient.insuranceProvider
            ? allInsurances.find((i: any) => i.name.toLowerCase() === patient.insuranceProvider?.toLowerCase())
            : null;

          try {
            // Get Stedi credentials for real API call
            const cred = await storage.getPayerCredentials(practiceId, 'stedi');
            if (cred?.apiKey) {
              const { decryptField } = await import('./services/phiEncryptionService');
              const apiKey = decryptField(cred.apiKey);
              if (apiKey) {
                const practice = await storage.getPractice(practiceId);
                if (practice) {
                  const { StediAdapter } = await import('./payer-integrations/adapters/payers/StediAdapter');
                  const {
                    stcsForSpecialty,
                    extractReturnedStcsFromRawStediResponse,
                    isStcDowngrade,
                  } = await import('./services/stediService');
                  const adapter = new StediAdapter(apiKey);
                  const result = await adapter.checkEligibility({
                    providerNpi: practice.npi || '',
                    providerName: practice.name,
                    memberFirstName: patient.firstName,
                    memberLastName: patient.lastName,
                    memberDob: patient.dateOfBirth || '',
                    memberId: patient.insuranceId || '',
                    groupNumber: patient.groupNumber || undefined,
                    // Catalog payerCode first, then the patient-level payer ID
                    // (payer-search dropdown); name matching is last resort.
                    tradingPartnerServiceId: insurance?.payerCode || patient.insurancePayerId || undefined,
                    payerName: insurance?.name || patient.insuranceProvider || '',
                    practiceSpecialty: practice.specialty,
                  });

                  // Phase 4 — compute STC audit metadata so BenefitsSummary + the
                  // claim scrubber can reason about coverage fidelity.
                  const sentStcs = stcsForSpecialty(practice.specialty);
                  const returnedStcs = extractReturnedStcsFromRawStediResponse(result.raw);
                  const stcDowngraded = isStcDowngrade(sentStcs, returnedStcs);

                  // Save the eligibility check (including STC audit fields)
                  await storage.createEligibilityCheck({
                    patientId: patient.id,
                    insuranceId: insurance?.id || null,
                    status: result.eligibility.status ?? (result.eligibility.isEligible ? 'active' : 'unknown'),
                    coverageType: result.eligibility.planName || 'Unknown',
                    effectiveDate: result.eligibility.effectiveDate,
                    terminationDate: result.eligibility.terminationDate,
                    rawResponse: result.raw,
                    serviceTypeCodes: sentStcs as any,
                    returnedServiceTypeCodes: returnedStcs as any,
                    stcDowngraded,
                  });

                  // Create alert if coverage is inactive
                  if (!result.eligibility.isEligible) {
                    alertsToCreate.push({
                      patientId: patient.id,
                      practiceId,
                      appointmentId: appointment.id ?? undefined,
                      alertType: 'coverage_inactive',
                      severity: 'critical',
                      title: 'Coverage Inactive',
                      message: `${patient.firstName} ${patient.lastName}'s insurance coverage is inactive. Appointment scheduled for ${new Date(appointment.startTime).toLocaleString()}.`,
                      currentStatus: result.eligibility,
                    });
                  }

                  // Phase 4 — alert on STC downgrade. Coverage is active but
                  // the payer answered our therapy-specific question with
                  // generic benefits. Receptionist should call the payer to
                  // confirm therapy visit limits / copays before the session.
                  if (result.eligibility.isEligible && stcDowngraded) {
                    alertsToCreate.push({
                      patientId: patient.id,
                      practiceId,
                      appointmentId: appointment.id ?? undefined,
                      alertType: 'stc_downgraded',
                      severity: 'warning',
                      title: 'Generic coverage only — therapy STCs not verified',
                      message: `${patient.firstName} ${patient.lastName}'s payer returned only generic benefits in response to ${practice.specialty || 'therapy-specific'} service type codes. Visit limits and copays shown may not reflect therapy-specific coverage. Consider calling the payer before the ${new Date(appointment.startTime).toLocaleString()} appointment.`,
                      currentStatus: { sentStcs, returnedStcs },
                    });
                  }

                  logger.info('Pre-appointment eligibility checked', {
                    patientId: patient.id,
                    appointmentId: appointment.id,
                    eligible: result.eligibility.isEligible,
                    sentStcs,
                    returnedStcs,
                    stcDowngraded,
                  });
                }
              }
            }
          } catch (err: any) {
            logger.error('Failed pre-appointment eligibility check', {
              patientId: patient.id,
              appointmentId: appointment.id,
              error: err.message,
            });
          }
        }

        // Create alerts in batch
        if (alertsToCreate.length > 0) {
          await storage.createEligibilityAlertsBatch(alertsToCreate);
          logger.info('Created eligibility alerts', {
            practiceId,
            alertCount: alertsToCreate.length
          });
        }
      }

      logger.info('Pre-appointment eligibility verification completed');
    } catch (error: any) {
      logger.error('Pre-appointment eligibility task failed', { error: error.message });
    }
  };

  const preAppointmentEligibilityTask = cron.schedule(
    '0 */6 * * *',
    runPreAppointmentEligibility,
    { timezone: process.env.TIMEZONE || 'America/New_York' }
  );
  scheduledTasks.set('preAppointmentEligibility', preAppointmentEligibilityTask);

  // Startup back-check — fire the same logic once on boot, after a small
  // delay so DB connections are warm before the fan-out.
  setTimeout(() => {
    runPreAppointmentEligibility().catch((err: any) => {
      logger.error('Startup pre-appointment eligibility check failed', {
        error: err?.message ?? String(err),
      });
    });
  }, 30_000);

  // Daily eligibility sweep — runs each morning at 5:00 AM local time and
  // probes a 7-day forward window. Complements the 6h pre-appointment task
  // by giving admins multi-day lead time to chase down inactive coverage.
  // Per-patient errors are tolerated (logged + recorded as 'error' rows);
  // one bad payer does NOT abort the sweep.
  const dailyEligibilitySweepTask = cron.schedule('0 5 * * *', async () => {
    try {
      const { runDailyEligibilitySweep } = await import('./services/dailyEligibilitySweepService');
      const result = await runDailyEligibilitySweep({ daysAhead: 7 });
      logger.info('Daily eligibility sweep cron complete', { totals: result.totals });
    } catch (error: any) {
      logger.error('Daily eligibility sweep cron failed', { error: error?.message ?? String(error) });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('dailyEligibilitySweep', dailyEligibilitySweepTask);

  // Claim status reaper — runs daily at 6:00 AM (one hour after the
  // eligibility sweep). Symmetrical follow-on to the eligibility sweep:
  // same architecture pattern, different transaction type (276/277 instead
  // of 270/271). Polls every claim still in 'submitted' status with
  // submittedAt older than 24h and auto-transitions it to 'paid' / 'denied'
  // / 'pending' based on the Stedi response. Per-claim errors are tolerated;
  // one bad poll does NOT abort the run.
  const claimStatusReaperTask = cron.schedule('0 6 * * *', async () => {
    try {
      const { runClaimStatusReap } = await import('./services/claimStatusReaperService');
      const result = await runClaimStatusReap({ olderThanHours: 24 });
      logger.info('Claim status reaper cron complete', { totals: result.totals });
    } catch (error: any) {
      logger.error('Claim status reaper cron failed', { error: error?.message ?? String(error) });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('claimStatusReaper', claimStatusReaperTask);

  // Automated review requests - runs daily at 10:00 AM
  // Sends review requests to patients 24-48 hours after completed appointments
  const automatedReviewRequestTask = cron.schedule('0 10 * * *', async () => {
    try {
      logger.info('Starting automated review request processing');
      const crypto = await import('crypto');

      const practiceIds = await storage.getAllPracticeIds();

      for (const practiceId of practiceIds) {
        // Get practice settings
        const practice = await storage.getPractice(practiceId);
        if (!practice) continue;

        // Find eligible appointments (completed 24-48 hours ago, no review request sent)
        const eligibleAppointments = await storage.getPatientsEligibleForReview(practiceId);
        logger.info('Found appointments eligible for review request', {
          practiceId,
          count: eligibleAppointments.length
        });

        const { generateFeedbackRequestMessage } = await import('./services/reviewResponseService');
        const baseUrl = appBaseUrlOr('http://localhost:5000');

        for (const appointment of eligibleAppointments) {
          try {
            const patient = await storage.getPatient(appointment.patientId);
            if (!patient) continue;

            // Check if patient was asked for a review in the last 30 days
            const recentRequests = await storage.getReviewRequests(practiceId, {
              patientId: patient.id,
              startDate: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
            });
            if (recentRequests.length > 0) {
              logger.debug('Patient already received review request recently', { patientId: patient.id });
              continue;
            }

            // Determine send method based on patient preferences
            const canEmail = patient.email && patient.preferredContactMethod !== 'sms';
            const canSms = patient.phone && patient.smsConsentGiven && patient.preferredContactMethod !== 'email';

            if (!canEmail && !canSms) {
              logger.debug('No valid contact method for patient', { patientId: patient.id });
              continue;
            }

            // Generate unique feedback token
            const feedbackToken = crypto.randomBytes(32).toString('hex');
            const feedbackUrl = `${baseUrl}/feedback/${feedbackToken}`;

            // Create the review request record with feedback token
            const reviewRequest = await storage.createReviewRequest({
              practiceId,
              patientId: patient.id,
              appointmentId: appointment.appointmentId,
              feedbackToken,
              status: 'pending',
              emailSent: false,
              smsSent: false,
            });

            let emailSent = false;
            let smsSent = false;

            // Send email with feedback link (not Google link)
            if (canEmail && patient.email) {
              try {
                const { isEmailConfigured } = await import('./email');
                if (isEmailConfigured()) {
                  const message = generateFeedbackRequestMessage(patient.firstName, practice.name, feedbackUrl, 'email');
                  const { createDirectSmtpTransporter } = await import('./services/emailTransportFactory');
                  const transporter = createDirectSmtpTransporter({
                    host: process.env.SMTP_HOST || 'smtp.gmail.com',
                    port: parseInt(process.env.SMTP_PORT || '587'),
                    secure: process.env.SMTP_SECURE === 'true',
                    auth: {
                      user: process.env.SMTP_USER,
                      pass: process.env.SMTP_PASS,
                    },
                  });

                  await transporter.sendMail({
                    from: process.env.SMTP_FROM || process.env.SMTP_USER,
                    to: patient.email,
                    subject: message.subject,
                    html: message.body,
                  });
                  emailSent = true;
                }
              } catch (err: any) {
                logger.error('Failed to send review request email', { patientId: patient.id, error: err.message });
              }
            }

            // Send SMS with feedback link
            if (canSms && patient.phone) {
              try {
                const twilioSid = process.env.TWILIO_ACCOUNT_SID;
                const twilioToken = process.env.TWILIO_AUTH_TOKEN;
                const twilioPhone = process.env.TWILIO_PHONE_NUMBER;

                if (twilioSid && twilioToken && twilioPhone) {
                  const { createDirectTwilioClient } = await import('./services/smsService');
                  const client = await createDirectTwilioClient(twilioSid, twilioToken);
                  const message = generateFeedbackRequestMessage(patient.firstName, practice.name, feedbackUrl, 'sms');

                  await client.messages.create({
                    body: message.body,
                    from: twilioPhone,
                    to: patient.phone,
                  });
                  smsSent = true;
                }
              } catch (err: any) {
                logger.error('Failed to send review request SMS', { patientId: patient.id, error: err.message });
              }
            }

            // Update the review request with send status
            if (emailSent || smsSent) {
              await storage.updateReviewRequest(reviewRequest.id, {
                status: 'sent',
                emailSent,
                smsSent,
                sentVia: emailSent && smsSent ? 'both' : emailSent ? 'email' : 'sms',
                sentAt: new Date(),
              });
              logger.info('Automated review request sent', {
                patientId: patient.id,
                emailSent,
                smsSent,
                feedbackToken: feedbackToken.substring(0, 8) + '...',
              });
            }
          } catch (err: any) {
            logger.error('Failed to process review request for appointment', {
              appointmentId: appointment.appointmentId,
              error: err.message,
            });
          }
        }
      }

      logger.info('Automated review request processing completed');
    } catch (error: any) {
      logger.error('Automated review request task failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('automatedReviewRequests', automatedReviewRequestTask);

  // Automated claim status polling - every 4 hours
  const automatedClaimStatusTask = cron.schedule('0 */4 * * *', async () => {
    try {
      logger.info('Starting automated claim status polling');
      const { pollClaimStatuses } = await import('./services/automatedClaimStatusService');
      const result = await pollClaimStatuses();
      logger.info('Automated claim status polling completed', {
        checked: result.checked,
        statusChanges: result.statusChanges,
        newDenials: result.newDenials,
        newPayments: result.newPayments,
        errors: result.errors.length,
      });

      // Close the loop: every freshly-detected denial gets an auto-drafted
      // appeal and a follow-up task so it can't silently age out.
      if (result.deniedClaimIds.length > 0) {
        const { runDenialPipeline } = await import('./services/denialPipelineService');
        await runDenialPipeline(result.deniedClaimIds);
      }
    } catch (error: any) {
      logger.error('Automated claim status polling failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('automatedClaimStatusCheck', automatedClaimStatusTask);

  // Appeal insights refresh - weekly on Sunday at 2 AM
  const appealInsightsTask = cron.schedule('0 2 * * 0', async () => {
    try {
      logger.info('Starting weekly appeal insights refresh');
      const { getAppealSuccessRates } = await import('./services/appealOutcomeLearningService');
      const rates = await getAppealSuccessRates(1);
      logger.info('Appeal insights refresh completed', { categoriesTracked: rates.length });
    } catch (error: any) {
      logger.error('Appeal insights refresh failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('appealInsightsRefresh', appealInsightsTask);

  // Auto-fix analysis for denied claims - daily at 10 AM
  const autoFixAnalysisTask = cron.schedule('0 10 * * *', async () => {
    try {
      logger.info('Starting daily auto-fix analysis');
      const { analyzeRecentDenialsForFixesAllPractices } = await import('./services/claimAutoFixService');
      const result = await analyzeRecentDenialsForFixesAllPractices();
      logger.info('Auto-fix analysis completed', result);
    } catch (error: any) {
      logger.error('Auto-fix analysis failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('autoFixAnalysis', autoFixAnalysisTask);

  // Claim follow-up generation - daily at 6 AM. Safety net across all
  // practices for denials/aging claims and underpayments the real-time
  // pipelines didn't catch.
  const claimFollowUpTask = cron.schedule('0 6 * * *', async () => {
    try {
      logger.info('Starting daily claim follow-up generation');
      const { generateFollowUpsForAllPractices } = await import('./services/claimFollowUpService');
      const result = await generateFollowUpsForAllPractices();
      logger.info('Claim follow-up generation completed', result);
    } catch (error: any) {
      logger.error('Claim follow-up generation failed', { error: error.message });
    }

    try {
      const { generateUnderpaymentFollowUpsForAllPractices } = await import(
        './services/underpaymentPipelineService'
      );
      const result = await generateUnderpaymentFollowUpsForAllPractices();
      logger.info('Underpayment follow-up sweep completed', result);
    } catch (error: any) {
      logger.error('Underpayment follow-up sweep failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('claimFollowUpGeneration', claimFollowUpTask);

  // Stedi enrollment sync — daily at 4 AM (one hour before the 5 AM
  // eligibility sweep so that fresh enrollment status is in place
  // before the sweep tries to use it). Pulls Stedi's source-of-truth
  // enrollment list and reconciles into our payer_enrollments table
  // so /stedi-readiness reflects reality when operators forget to
  // mirror Stedi-side changes locally.
  const stediEnrollmentSyncTask = cron.schedule('0 4 * * *', async () => {
    try {
      logger.info('Starting daily Stedi enrollment sync');
      const { syncStediEnrollments } = await import('./services/stediEnrollmentSyncService');
      const result = await syncStediEnrollments();
      logger.info('Stedi enrollment sync completed', {
        practicesProcessed: result.practices.length,
        totals: result.totals,
      });
    } catch (error: any) {
      logger.error('Stedi enrollment sync task failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('stediEnrollmentSync', stediEnrollmentSyncTask);

  // ERA (835) polling — every 2 hours.
  //
  // Payers drop remittances throughout the day, and until this ran the only
  // way one entered the system was a human downloading an 835 and pasting it
  // in. Everything downstream (matching, posting, underpayment detection,
  // patient responsibility) already worked; it just sat behind a manual step.
  // Two-hourly keeps posted payments close to same-day without hammering
  // Stedi — the poll window overlaps by design, so nothing is missed between
  // runs and re-seen transactions are deduped on Stedi's transaction id.
  const eraPollTask = cron.schedule('30 */2 * * *', async () => {
    try {
      const { pollAndIngestEras } = await import('./services/eraPollingService');
      const summary = await pollAndIngestEras();
      logger.info('ERA poll completed', summary);
      if (summary.postingFailures > 0) {
        // Matched but not recorded: the claim looks reconciled while the money
        // is missing from collections. Never let this sit only in a summary.
        logger.error('ERA poll finished with payment postings that failed', {
          postingFailures: summary.postingFailures,
        });
      }
    } catch (error: any) {
      logger.error('ERA poll task failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('eraPoll', eraPollTask);

  // Support-ticket triage — every 10 minutes.
  //
  // The 24/7 first responder: classifies untriaged open tickets, drafts a
  // reply grounded in the FAQ + live system status (created as a DRAFT the
  // reporter cannot see until an admin publishes it from /support-tickets),
  // and escalates cannot-work tickets by email. Same discipline as the ERA
  // poller: every processed ticket is marked triaged exactly once, and a
  // ticket with an existing agent reply is never drafted twice. Kill switch:
  // SUPPORT_TRIAGE_DISABLED=1.
  const supportTriageTask = cron.schedule('*/10 * * * *', async () => {
    try {
      const { triageOpenTickets } = await import('./services/supportTriageService');
      const summary = await triageOpenTickets();
      if (summary.scanned > 0 || summary.failures > 0) {
        logger.info('Support triage completed', summary as unknown as Record<string, unknown>);
      }
    } catch (error: any) {
      logger.error('Support triage task failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('supportTriage', supportTriageTask);

  // ERA silence check — daily 07:45.
  //
  // An absence is the hardest fault to notice, and this system has already
  // been bitten once: the Stedi endpoints 404'd on every call for months and
  // the only symptom was nothing happening, which is indistinguishable from
  // nothing having happened yet. The ERA poller is exposed to the same trap
  // and its envelope shape has never been seen against a live account. So
  // when a practice is ERA-enrolled AND claims are being paid AND no
  // remittance has arrived through the poller, say so out loud.
  const eraSilenceTask = cron.schedule('45 7 * * *', async () => {
    try {
      const { runEraSilenceCheck, describeFinding, SILENCE_DAYS } = await import(
        './services/eraSilenceMonitor'
      );
      const report = await runEraSilenceCheck();
      if (report.findings.length === 0) return;

      for (const finding of report.findings) {
        const admins = await storage.getAdminsByPractice(finding.practiceId);
        const recipients = admins.map((a: any) => a.email).filter(Boolean);
        if (recipients.length === 0) continue;

        const summary = describeFinding(finding);
        for (const email of recipients) {
          await sendEmail({
            to: email,
            subject: `Action needed: no electronic remittances received in ${SILENCE_DAYS} days`,
            html: `<p>${summary}</p><p>Payments may be arriving at the bank without being
                   recorded in TherapyBill, which means claims stay open in A/R and patients
                   are not billed their share.</p>`,
            text: summary,
            fromName: 'TherapyBill AI Alerts',
          });
        }
      }
    } catch (error: any) {
      logger.error('ERA silence check failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('eraSilenceCheck', eraSilenceTask);

  // Investor metrics snapshot — daily at 11:55 PM, after the day's payer
  // syncs, so the persisted KPI time series (claims, first-pass %, recovered
  // dollars) reflects the full day. Global rollup over real practices only.
  const investorMetricsTask = cron.schedule('55 23 * * *', async () => {
    try {
      const { storeDailySnapshot } = await import('./services/investorMetricsService');
      await storeDailySnapshot(new Date());
    } catch (error: any) {
      logger.error('Investor metrics snapshot task failed', { error: error.message });
    }
  }, {
    timezone: process.env.TIMEZONE || 'America/New_York',
  });
  scheduledTasks.set('investorMetrics', investorMetricsTask);

  logger.info('Scheduler started', {
    tasks: ['dailyDeniedClaimsReport', 'dailyBillingSummary', 'baaExpirationCheck', 'eligibilityRefresh', 'weeklyCancellationReport', 'hardDeletion', 'breachDeadlineCheck', 'amendmentDeadlineCheck', 'appointmentReminders', 'preAppointmentEligibility', 'automatedReviewRequests', 'automatedClaimStatusCheck', 'appealInsightsRefresh', 'autoFixAnalysis', 'claimFollowUpGeneration', 'stediEnrollmentSync'],
  });
}

// Stop and clear the cron jobs only (used when leadership is lost — the process
// keeps running as a standby and may re-register later).
function stopJobs() {
  scheduledTasks.forEach((task, name) => {
    task.stop();
    logger.info('Stopped scheduled task', { name });
  });
  scheduledTasks.clear();
}

// Full teardown for process shutdown: stop jobs, stop electing, and release the
// leader lock so a peer can take over immediately instead of waiting out the
// TCP timeout on our dropped connection.
export function stopScheduler() {
  stopJobs();
  if (electionTimer) {
    clearInterval(electionTimer);
    electionTimer = null;
  }
  if (leaderClient) {
    const client = leaderClient;
    leaderClient = null;
    client.query('SELECT pg_advisory_unlock($1)', [SCHEDULER_LEADER_LOCK_KEY])
      .catch(() => {})
      .finally(() => { try { client.release(); } catch { /* already gone */ } });
  }
}

// Manual trigger for testing
export async function triggerDailyReportNow(practiceId: number = 1) {
  logger.info('Manually triggering daily denied claims report', { practiceId });
  await generateAndSendDailyDeniedClaimsReport(practiceId);
}

// Manual trigger for hard deletion of expired patients
export async function triggerHardDeletionNow(): Promise<{ deletedCount: number; errors: string[] }> {
  // Default 7-year retention covers federal (6 years) and most state requirements.
  // Configure via DATA_RETENTION_DAYS env var.
  const retentionDays = parseInt(process.env.DATA_RETENTION_DAYS || '2555');
  if (retentionDays < 2190) {
    logger.warn('DATA_RETENTION_DAYS is set below 2190 (6 years) — this may not comply with federal HIPAA retention requirements', { retentionDays });
  }
  const errors: string[] = [];
  const expiredPatients = await storage.getExpiredSoftDeletedPatients(retentionDays);

  for (const patient of expiredPatients) {
    try {
      await storage.hardDeletePatient(patient.id);
      await storage.createAuditLog({
        userId: 'system-manual',
        eventType: 'delete',
        eventCategory: 'data_retention',
        resourceType: 'patient',
        resourceId: patient.id.toString(),
        details: { reason: `Manual trigger - retention period of ${retentionDays} days exceeded`, deletedAt: patient.deletedAt },
        ipAddress: '0.0.0.0',
      });
    } catch (err: any) {
      errors.push(`Patient ${patient.id}: ${err.message}`);
    }
  }

  return { deletedCount: expiredPatients.length - errors.length, errors };
}

// Manual trigger for review requests (uses automated feedback flow)
export async function triggerReviewRequestsNow(practiceId: number = 1): Promise<{ sent: number; errors: string[] }> {
  const errors: string[] = [];
  let sent = 0;
  const crypto = await import('crypto');

  try {
    const practice = await storage.getPractice(practiceId);
    if (!practice) {
      return { sent: 0, errors: ['Practice not found'] };
    }

    const eligibleAppointments = await storage.getPatientsEligibleForReview(practiceId);
    const { generateFeedbackRequestMessage } = await import('./services/reviewResponseService');
    const baseUrl = appBaseUrlOr('http://localhost:5000');

    for (const appointment of eligibleAppointments) {
      try {
        const patient = await storage.getPatient(appointment.patientId);
        if (!patient) continue;

        // Check for recent requests
        const recentRequests = await storage.getReviewRequests(practiceId, {
          patientId: patient.id,
          startDate: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
        });
        if (recentRequests.length > 0) continue;

        const canEmail = patient.email && patient.preferredContactMethod !== 'sms';
        if (!canEmail) continue;

        // Generate feedback token and URL
        const feedbackToken = crypto.randomBytes(32).toString('hex');
        const feedbackUrl = `${baseUrl}/feedback/${feedbackToken}`;

        const reviewRequest = await storage.createReviewRequest({
          practiceId,
          patientId: patient.id,
          appointmentId: appointment.appointmentId,
          feedbackToken,
          status: 'pending',
          emailSent: false,
          smsSent: false,
        });

        const { isEmailConfigured } = await import('./email');
        if (isEmailConfigured() && patient.email) {
          const message = generateFeedbackRequestMessage(patient.firstName, practice.name, feedbackUrl, 'email');
          const { createDirectSmtpTransporter } = await import('./services/emailTransportFactory');
          const transporter = createDirectSmtpTransporter({
            host: process.env.SMTP_HOST || 'smtp.gmail.com',
            port: parseInt(process.env.SMTP_PORT || '587'),
            secure: process.env.SMTP_SECURE === 'true',
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
          });

          await transporter.sendMail({
            from: process.env.SMTP_FROM || process.env.SMTP_USER,
            to: patient.email,
            subject: message.subject,
            html: message.body,
          });

          await storage.updateReviewRequest(reviewRequest.id, {
            status: 'sent',
            emailSent: true,
            sentVia: 'email',
            sentAt: new Date(),
          });
          sent++;
        }
      } catch (err: any) {
        errors.push(`Patient ${appointment.patientId}: ${err.message}`);
      }
    }
  } catch (err: any) {
    errors.push(err.message);
  }

  return { sent, errors };
}

// Export for route handlers
export { generateAndSendDailyDeniedClaimsReport, generateAndSendWeeklyCancellationReport };
