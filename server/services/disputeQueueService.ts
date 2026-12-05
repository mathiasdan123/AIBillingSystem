/**
 * Dispute queue.
 *
 * One list of what the practice has open with payers: denials, underpayments
 * and takebacks. Each row carries the triage verdict, the amount in dispute,
 * the payer's filing deadline with how it was arrived at, and the next step.
 * Sorted by deadline, soonest first.
 *
 * Built on the work-queue tasks that already exist (claim_follow_ups), the
 * verdict recorded on the claim timeline, and the claim's appeal. It stores
 * nothing of its own.
 */
import { db } from '../db';
import { and, asc, eq, inArray, notInArray } from 'drizzle-orm';
import { appeals, claimEvents, claimFollowUps, claims, insurances, patients } from '../../shared/schema';
import { decryptField } from './phiEncryptionService';
import { describeDeadlineBasis } from './appealGroundingService';
import { storedTriageFromEvents, triageFromStored, type DenialVerdict } from './denialTriageService';
import { getBusinessTimeZone, zonedDateString } from '../utils/timezone';
import { TAKEBACK_FOLLOW_UP_TYPE, latestTakebackFromEvents } from './takebackRecord';
import { describeSubmission, latestSubmissionsByAppeal, responseDueDate, type AppealSubmissionMethod } from './appealSubmissionService';

export type DisputeKind = 'denial' | 'underpayment' | 'takeback';

/** Follow-up types that are a dispute with a payer. */
export const DISPUTE_FOLLOW_UP_TYPES = ['denial_appeal', 'denial_review', 'underpayment', TAKEBACK_FOLLOW_UP_TYPE] as const;
/** A denial task counts only while its claim is still denied or under appeal. */
const DENIAL_CLAIM_STATUSES = new Set(['denied', 'appeal']);
/** Appeals that are still in play. */
const CLOSED_APPEAL_STATUSES = ['won', 'lost', 'partial'];
/**
 * Verdicts that say the payer is probably right. The row stays on the list so
 * someone confirms it, but it is kept out of the dollars in dispute.
 */
const NOT_A_DISPUTE = new Set<DenialVerdict>(['duplicate', 'patient_responsibility', 'contractual']);
/** "Due soon" on the page. */
export const DEADLINE_SOON_DAYS = 14;

export interface DisputeAppeal {
  id: number;
  status: string;
  level: string;
  /** How many readiness items are open on a draft. 0 for a ready or sent appeal. */
  readinessIssueCount: number;
  /** How and when it was sent, where the biller recorded that. Null before sending or when nothing was recorded. */
  sent: {
    method: AppealSubmissionMethod | null;
    sentDate: string;
    confirmationNumber: string | null;
    /** The day to call the payer if nothing has come back: the sending day plus 30. */
    followUpBy: string;
    followUpDue: boolean;
  } | null;
}

export interface DisputeQueueItem {
  id: string;
  kind: DisputeKind;
  followUpId: number;
  followUpType: string;
  claimId: number;
  claimNumber: string | null;
  claimStatus: string | null;
  patientName: string | null;
  payerName: string | null;
  /** Dollars in dispute, and what that figure is. */
  amount: number;
  amountBasis: 'billed' | 'appealed' | 'underpaid' | 'taken_back';
  verdict: { verdict: DenialVerdict; label: string; codes: string[]; setByBiller: boolean } | null;
  /**
   * True when the verdict says the payer is probably right (a duplicate, the
   * patient's share, a contractual adjustment) and no appeal is open. Listed
   * to be confirmed and closed, not counted as money in dispute.
   */
  likelyNotDispute: boolean;
  nextStep: string;
  appeal: DisputeAppeal | null;
  /** The payer's filing deadline (YYYY-MM-DD), known only once an appeal carries one. */
  deadline: string | null;
  deadlineBasis: string | null;
  /** True when the deadline rests on an assumed window or an assumed start date. */
  deadlineEstimated: boolean;
  daysToDeadline: number | null;
  deadlinePassed: boolean;
  /** The work-queue task's own act-by day (YYYY-MM-DD). Not a payer deadline. */
  taskDueDate: string | null;
  taskOverdue: boolean;
  priority: string;
  snoozedUntil: string | null;
}

export interface DisputeQueueSummary {
  /** Rows in dispute and their dollars. Excludes `likelyNotDispute` rows. */
  total: number;
  totalAmount: number;
  byKind: Record<DisputeKind, { count: number; amount: number }>;
  /** Rows the verdict says to confirm and close. */
  likelyNotDispute: { count: number; amount: number };
  deadlinePassed: number;
  deadlineSoon: number;
  /**
   * Denials with no appeal yet. The payer's clock is running on these,
   * but no filing deadline is on record until an appeal is created.
   */
  noDeadline: number;
  /** Appeal drafts that have not passed the readiness check. */
  draftsNotReady: number;
}

export interface DisputeQueue {
  generatedOn: string;
  summary: DisputeQueueSummary;
  items: DisputeQueueItem[];
}

export interface DisputeFollowUpRow {
  followUpId: number;
  followUpType: string;
  priority: string;
  dueDate: Date | string | null;
  snoozedUntil: Date | string | null;
  claimId: number;
  claimNumber: string | null;
  claimStatus: string | null;
  totalAmount: string | number | null;
  paidAmount: string | number | null;
  expectedAmount: string | number | null;
  patientName: string | null;
  payerName: string | null;
}

export interface DisputeAppealRow {
  id: number;
  claimId: number;
  status: string;
  appealLevel: string | null;
  deadlineDate: string | Date | null;
  denialDate: string | Date | null;
  deadlineSource: string | null;
  deadlinePolicyDays: number | null;
  readinessIssues: unknown;
  appealedAmount: string | number | null;
}

export interface DisputeEventRow {
  claimId: number;
  eventType: string | null;
  metadata: unknown;
}

const dateOnly = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const text = value instanceof Date ? value.toISOString() : String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
};

const money = (value: string | number | null | undefined): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

/** Whole days from one calendar day to another (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** The appeal to show for a claim: the one still in play, a ready one first, else the newest. */
function pickAppeal(rows: DisputeAppealRow[]): DisputeAppealRow | null {
  let chosen: DisputeAppealRow | null = null;
  for (const row of rows) {
    if (CLOSED_APPEAL_STATUSES.includes(row.status)) continue;
    if (!chosen || (row.status === 'ready' && chosen.status !== 'ready') || (chosen.status !== 'ready' && row.id > chosen.id)) {
      chosen = row;
    }
  }
  return chosen;
}

function denialNextStep(
  verdict: DisputeQueueItem['verdict'],
  storedNextStep: string | null,
  appeal: DisputeAppeal | null,
  deadline: string | null,
  deadlinePassed: boolean,
): string {
  if (appeal) {
    if (deadline && deadlinePassed && (appeal.status === 'ready' || appeal.status === 'draft')) {
      // Do not tell someone to send by a day that has gone.
      return `The filing deadline (${deadline}) has passed. Ask the payer whether a late appeal will be accepted before sending appeal #${appeal.id}.`;
    }
    const by = deadline ? ` by ${deadline}` : '';
    if (appeal.status === 'ready') return `Review appeal #${appeal.id} and send it${by}.`;
    if (appeal.status === 'draft') {
      const n = appeal.readinessIssueCount;
      return n > 0
        ? `Complete ${n} ${n === 1 ? 'item' : 'items'} on appeal #${appeal.id}, then send it${by}.`
        : `Finish appeal #${appeal.id} and send it${by}.`;
    }
    if (appeal.sent) {
      const sent = `Appeal #${appeal.id} was sent ${describeSubmission({ ...appeal.sent, sentTo: null, note: null })}.`;
      return appeal.sent.followUpDue
        ? `${sent} No answer is on record and ${appeal.sent.followUpBy} has passed: call the payer for status. Record the outcome when it arrives.`
        : `${sent} If the payer has not answered by ${appeal.sent.followUpBy}, call for status. Record the outcome when it arrives.`;
    }
    return `Appeal #${appeal.id} is with the payer (${appeal.status.replace(/_/g, ' ')}). Record the outcome when it arrives.`;
  }
  if (!verdict) return 'Read the denial reason and decide: correct and resend, or appeal.';
  if (verdict.verdict === 'appeal_candidate') return 'Create the appeal from the Appeals page.';
  return storedNextStep ?? 'Review the denial.';
}

/**
 * Turns the rows into the queue. Pure: `today` is the practice's calendar
 * day (YYYY-MM-DD), `now` the instant used to tell an active snooze.
 */
export function assembleDisputeQueue(input: {
  followUps: DisputeFollowUpRow[];
  appeals: DisputeAppealRow[];
  events: DisputeEventRow[];
  today: string;
  now?: Date;
}): DisputeQueue {
  const { today } = input;
  const now = input.now ?? new Date();

  const appealsByClaim = new Map<number, DisputeAppealRow[]>();
  for (const row of input.appeals) {
    appealsByClaim.set(row.claimId, [...(appealsByClaim.get(row.claimId) ?? []), row]);
  }
  const eventsByClaim = new Map<number, DisputeEventRow[]>();
  for (const row of input.events) {
    eventsByClaim.set(row.claimId, [...(eventsByClaim.get(row.claimId) ?? []), row]);
  }

  const items: DisputeQueueItem[] = [];
  // One row per claim and kind, however many tasks point at it. The appeal
  // task is listed ahead of the review task, the older task ahead of the newer.
  const ordered = [...input.followUps].sort(
    (a, b) =>
      Number(b.followUpType === 'denial_appeal') - Number(a.followUpType === 'denial_appeal') ||
      a.followUpId - b.followUpId,
  );
  const seen = new Set<string>();
  for (const row of ordered) {
    const isUnderpayment = row.followUpType === 'underpayment';
    const isTakeback = row.followUpType === TAKEBACK_FOLLOW_UP_TYPE;
    if (!isUnderpayment && !isTakeback && !DENIAL_CLAIM_STATUSES.has(String(row.claimStatus))) {
      // Reopened to draft, paid since, voided: no longer a dispute. The task
      // stays in the work queue, where it reads as what it now is.
      continue;
    }
    const key = `${isUnderpayment ? 'underpayment' : isTakeback ? 'takeback' : 'denial'}:${row.claimId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const taskDueDate = dateOnly(row.dueDate);
    const snoozed = row.snoozedUntil && new Date(row.snoozedUntil).getTime() > now.getTime();
    const base = {
      id: `followup-${row.followUpId}`,
      followUpId: row.followUpId,
      followUpType: row.followUpType,
      claimId: row.claimId,
      claimNumber: row.claimNumber,
      claimStatus: row.claimStatus,
      patientName: row.patientName,
      payerName: row.payerName,
      taskDueDate,
      taskOverdue: taskDueDate != null && taskDueDate < today,
      priority: row.priority,
      snoozedUntil: snoozed ? new Date(row.snoozedUntil as any).toISOString() : null,
    };

    if (isUnderpayment) {
      const expected = money(row.expectedAmount);
      const paid = money(row.paidAmount);
      const gap = expected > paid ? money(expected - paid) : 0;
      items.push({
        ...base,
        kind: 'underpayment',
        amount: gap,
        amountBasis: 'underpaid',
        verdict: null,
        likelyNotDispute: false,
        nextStep:
          'Compare the payment with the contracted rate. If the contract supports the difference, dispute it with the payer.',
        appeal: null,
        deadline: null,
        deadlineBasis: null,
        deadlineEstimated: false,
        daysToDeadline: null,
        deadlinePassed: false,
      });
      continue;
    }

    if (isTakeback) {
      // A payer reversed a payment. Listed whatever the claim's status:
      // the claim usually still reads paid or partial.
      const takeback = latestTakebackFromEvents(eventsByClaim.get(row.claimId) ?? []);
      const amount = takeback?.amount ?? 0;
      const what = amount > 0 ? `$${amount.toFixed(2)}` : 'a previous payment';
      items.push({
        ...base,
        kind: 'takeback',
        amount,
        amountBasis: 'taken_back',
        verdict: { verdict: 'takeback', label: 'Takeback', codes: takeback?.codes ?? [], setByBiller: false },
        likelyNotDispute: false,
        nextStep:
          `The payer reversed ${what}${takeback?.date ? ` on ${takeback.date}` : ''}. Compare the reversal with the original payment and the reason codes. ` +
          'If the original payment was correct, dispute the takeback with the payer.',
        appeal: null,
        deadline: null,
        deadlineBasis: null,
        deadlineEstimated: false,
        daysToDeadline: null,
        deadlinePassed: false,
      });
      continue;
    }

    const stored = storedTriageFromEvents(eventsByClaim.get(row.claimId) ?? []);
    const triage = stored ? triageFromStored(stored) : null;
    const verdict = triage && stored
      ? { verdict: triage.verdict, label: triage.label, codes: stored.codes, setByBiller: stored.basis === 'manual' }
      : null;

    const appealRow = pickAppeal(appealsByClaim.get(row.claimId) ?? []);
    const issues = Array.isArray(appealRow?.readinessIssues) ? (appealRow!.readinessIssues as unknown[]).length : 0;
    const sentRecord = appealRow && appealRow.status !== 'draft' && appealRow.status !== 'ready'
      ? latestSubmissionsByAppeal(eventsByClaim.get(row.claimId) ?? []).get(appealRow.id) ?? null
      : null;
    const followUpBy = sentRecord ? responseDueDate(sentRecord.sentDate) : null;
    const appeal: DisputeAppeal | null = appealRow
      ? {
          id: appealRow.id,
          status: appealRow.status,
          level: appealRow.appealLevel ?? 'initial',
          readinessIssueCount: appealRow.status === 'draft' ? issues : 0,
          sent: sentRecord && followUpBy
            ? {
                method: sentRecord.method,
                sentDate: sentRecord.sentDate,
                confirmationNumber: sentRecord.confirmationNumber,
                followUpBy,
                followUpDue: daysBetween(today, followUpBy) < 0,
              }
            : null,
        }
      : null;
    // A deadline matters until the appeal is sent; after that the row waits on the payer.
    const awaitingPayer = appeal != null && appeal.status !== 'draft' && appeal.status !== 'ready';
    const deadline = appealRow && !awaitingPayer ? dateOnly(appealRow.deadlineDate) : null;
    const denialDate = dateOnly(appealRow?.denialDate);
    const daysToDeadline = deadline ? daysBetween(today, deadline) : null;
    const deadlinePassed = daysToDeadline != null && daysToDeadline < 0;

    items.push({
      ...base,
      kind: verdict?.verdict === 'takeback' ? 'takeback' : 'denial',
      amount: appealRow?.appealedAmount != null ? money(appealRow.appealedAmount) : money(row.totalAmount),
      amountBasis: appealRow?.appealedAmount != null ? 'appealed' : 'billed',
      verdict,
      likelyNotDispute: verdict != null && appeal == null && NOT_A_DISPUTE.has(verdict.verdict),
      nextStep: denialNextStep(verdict, triage?.nextStep ?? null, appeal, deadline, deadlinePassed),
      appeal,
      deadline,
      deadlineBasis: deadline
        ? describeDeadlineBasis({ deadlineSource: appealRow!.deadlineSource, deadlinePolicyDays: appealRow!.deadlinePolicyDays, denialDate })
        : null,
      deadlineEstimated: deadline != null && (appealRow!.deadlineSource === 'estimated' || (appealRow!.deadlineSource !== 'manual' && !denialDate)),
      daysToDeadline,
      deadlinePassed,
    });
  }

  // Soonest payer deadline first. Rows with no payer deadline follow, by the
  // task's own act-by day. Larger amounts first within a tie. Rows to confirm
  // and close come after everything in dispute.
  const FAR = '9999-12-31';
  items.sort(
    (a, b) =>
      Number(a.likelyNotDispute) - Number(b.likelyNotDispute) ||
      (a.deadline ?? FAR).localeCompare(b.deadline ?? FAR) ||
      (a.taskDueDate ?? FAR).localeCompare(b.taskDueDate ?? FAR) ||
      b.amount - a.amount ||
      a.followUpId - b.followUpId,
  );

  const summary: DisputeQueueSummary = {
    total: 0,
    totalAmount: 0,
    likelyNotDispute: { count: 0, amount: 0 },
    byKind: {
      denial: { count: 0, amount: 0 },
      underpayment: { count: 0, amount: 0 },
      takeback: { count: 0, amount: 0 },
    },
    deadlinePassed: 0,
    deadlineSoon: 0,
    noDeadline: 0,
    draftsNotReady: 0,
  };
  for (const item of items) {
    if (item.likelyNotDispute) {
      summary.likelyNotDispute.count++;
      summary.likelyNotDispute.amount = money(summary.likelyNotDispute.amount + item.amount);
      continue;
    }
    summary.total++;
    summary.totalAmount = money(summary.totalAmount + item.amount);
    summary.byKind[item.kind].count++;
    summary.byKind[item.kind].amount = money(summary.byKind[item.kind].amount + item.amount);
    if (item.deadline == null) {
      if (item.kind === 'denial' && item.appeal == null) summary.noDeadline++;
    } else if (item.deadlinePassed) summary.deadlinePassed++;
    else if ((item.daysToDeadline as number) <= DEADLINE_SOON_DAYS) summary.deadlineSoon++;
    if (item.appeal?.status === 'draft') summary.draftsNotReady++;
  }

  return { generatedOn: today, summary, items };
}

/** The practice's open disputes. Every query is scoped to `practiceId`. */
export async function getDisputeQueue(practiceId: number): Promise<DisputeQueue> {
  const rows = await db
    .select({
      followUpId: claimFollowUps.id,
      followUpType: claimFollowUps.followUpType,
      priority: claimFollowUps.priority,
      dueDate: claimFollowUps.dueDate,
      snoozedUntil: claimFollowUps.snoozedUntil,
      claimId: claims.id,
      claimNumber: claims.claimNumber,
      claimStatus: claims.status,
      totalAmount: claims.totalAmount,
      paidAmount: claims.paidAmount,
      expectedAmount: claims.expectedAmount,
      patientFirstName: patients.firstName,
      patientLastName: patients.lastName,
      payerName: insurances.name,
      patientInsuranceProvider: patients.insuranceProvider,
    })
    .from(claimFollowUps)
    .innerJoin(claims, and(eq(claimFollowUps.claimId, claims.id), eq(claims.practiceId, practiceId)))
    .leftJoin(patients, eq(claims.patientId, patients.id))
    .leftJoin(insurances, eq(claims.insuranceId, insurances.id))
    .where(
      and(
        eq(claimFollowUps.practiceId, practiceId),
        inArray(claimFollowUps.followUpType, [...DISPUTE_FOLLOW_UP_TYPES]),
        inArray(claimFollowUps.status, ['pending', 'in_progress']),
      ),
    );

  const followUps: DisputeFollowUpRow[] = rows.map((r: any) => ({
    followUpId: r.followUpId,
    followUpType: r.followUpType,
    priority: r.priority,
    dueDate: r.dueDate,
    snoozedUntil: r.snoozedUntil,
    claimId: r.claimId,
    claimNumber: r.claimNumber,
    claimStatus: r.claimStatus,
    totalAmount: r.totalAmount,
    paidAmount: r.paidAmount,
    expectedAmount: r.expectedAmount,
    patientName:
      r.patientFirstName || r.patientLastName
        ? `${decryptField(r.patientFirstName) ?? ''} ${decryptField(r.patientLastName) ?? ''}`.trim()
        : null,
    // The claim's insurance record first; failing that, the payer on the patient's file.
    payerName: r.payerName ?? (r.patientInsuranceProvider ? decryptField(r.patientInsuranceProvider) : null) ?? null,
  }));

  const denialClaimIds = Array.from(
    new Set(followUps.filter((f) => f.followUpType !== 'underpayment').map((f) => f.claimId)),
  );
  let appealRows: DisputeAppealRow[] = [];
  let eventRows: DisputeEventRow[] = [];
  if (denialClaimIds.length > 0) {
    appealRows = (await db
      .select({
        id: appeals.id,
        claimId: appeals.claimId,
        status: appeals.status,
        appealLevel: appeals.appealLevel,
        deadlineDate: appeals.deadlineDate,
        denialDate: appeals.denialDate,
        deadlineSource: appeals.deadlineSource,
        deadlinePolicyDays: appeals.deadlinePolicyDays,
        readinessIssues: appeals.readinessIssues,
        appealedAmount: appeals.appealedAmount,
      })
      .from(appeals)
      .where(
        and(
          eq(appeals.practiceId, practiceId),
          inArray(appeals.claimId, denialClaimIds),
          notInArray(appeals.status, CLOSED_APPEAL_STATUSES),
        ),
      )) as DisputeAppealRow[];
    // Only the events a row is read from: the verdict and takeback notes,
    // the two that start a new round, and the record of an appeal being sent.
    eventRows = (await db
      .select({ claimId: claimEvents.claimId, eventType: claimEvents.eventType, metadata: claimEvents.metadata })
      .from(claimEvents)
      .where(
        and(
          eq(claimEvents.practiceId, practiceId),
          inArray(claimEvents.claimId, denialClaimIds),
          inArray(claimEvents.eventType, ['note_added', 'reopened', 'submitted', 'appeal_submitted']),
        ),
      )
      .orderBy(asc(claimEvents.createdAt), asc(claimEvents.id))) as DisputeEventRow[];
  }

  return assembleDisputeQueue({
    followUps,
    appeals: appealRows,
    events: eventRows,
    today: zonedDateString(new Date(), getBusinessTimeZone()),
  });
}

export default { getDisputeQueue, assembleDisputeQueue };
