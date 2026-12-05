/**
 * Dispute outcomes: what was disputed, what came back, what is still out,
 * and what was lost, by payer and by denial reason.
 *
 * Read-only, and built only from what the appeals themselves record: the
 * amount under appeal, whether it was sent, the outcome the biller entered
 * and the amount the payer then paid. Nothing here is estimated.
 *
 * Counted per claim, not per appeal. A claim appealed twice (lost at the
 * first level, sent on to the second) is one disputed claim whose state is
 * that of its latest appeal, so its dollars are never counted twice and a
 * loss that was later overturned reads as a win.
 *
 * A claim falls in the period by the day its first appeal was created.
 */
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db';
import { appeals, claims, insurances, patients } from '../../shared/schema';
import { decryptField } from './phiEncryptionService';
import { getBusinessTimeZone, zonedDateString } from '../utils/timezone';

export const OUTCOME_PERIODS = ['90d', '12m', 'all'] as const;
export type OutcomePeriod = (typeof OUTCOME_PERIODS)[number];

/** Days after sending with no outcome recorded before an appeal counts as overdue for an answer. */
export const ANSWER_OVERDUE_DAYS = 30;

export interface OutcomeAppealRow {
  id: number;
  claimId: number;
  status: string;
  appealLevel: string | null;
  denialCategory: string | null;
  appealedAmount: string | number | null;
  recoveredAmount: string | number | null;
  claimTotal: string | number | null;
  payerName: string | null;
  createdAt: Date | string | null;
  submittedDate: Date | string | null;
  resolvedDate: Date | string | null;
}

export interface CountAmount {
  count: number;
  amount: number;
}

export interface OutcomeBucket {
  key: string;
  label: string;
  /** Claims disputed, and the dollars under appeal on them. */
  disputed: CountAmount;
  /** Appeal written but not yet sent. */
  notSent: CountAmount;
  /** Sent, no outcome recorded yet. */
  withPayer: CountAmount;
  /** Of those with the payer: sent more than 30 days ago. */
  answerOverdue: CountAmount;
  won: CountAmount;
  partial: CountAmount;
  lost: CountAmount;
  /** Won + partial + lost. */
  resolved: CountAmount;
  /** Dollars the payer paid on resolved appeals. */
  recovered: number;
  /** Dollars under appeal on resolved claims that did not come back. */
  notRecovered: number;
  /** Percent of resolved claims where the payer paid something. Null until one is resolved. */
  winRate: number | null;
  /** Percent of resolved dollars that came back. Null until one is resolved. */
  recoveryRate: number | null;
  /** Average days from sending to the outcome, over resolved claims with both dates. */
  avgDaysToAnswer: number | null;
}

export interface DisputeOutcomes {
  period: OutcomePeriod;
  /** First and last day counted (YYYY-MM-DD). `from` is null for all time. */
  from: string | null;
  to: string;
  generatedOn: string;
  totals: OutcomeBucket;
  /** Appeals filed on the claims counted (more than the claims when some were escalated). */
  appealsFiled: number;
  /** Claims with more than one appeal. */
  claimsEscalated: number;
  byPayer: OutcomeBucket[];
  byReason: OutcomeBucket[];
}

const RESOLVED = new Set(['won', 'partial', 'lost']);
const NOT_SENT = new Set(['draft', 'ready']);

const cents = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const dollars = (c: number): number => Math.round(c) / 100;
const time = (value: unknown): number | null => {
  if (value == null) return null;
  const t = value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  return Number.isNaN(t) ? null : t;
};
const DAY_MS = 86_400_000;

/** "medical_necessity" -> "Medical necessity" */
export function reasonLabel(category: string | null | undefined): string {
  const cleaned = String(category ?? '').trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!cleaned) return 'Not categorized';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
}

/** The first day a period covers, counting back from `today` (YYYY-MM-DD). */
export function periodStart(period: OutcomePeriod, today: string): string | null {
  if (period === 'all') return null;
  const d = new Date(`${today}T00:00:00Z`);
  if (period === '90d') d.setUTCDate(d.getUTCDate() - 90);
  else d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d.toISOString().slice(0, 10);
}

export function parseOutcomePeriod(value: unknown): OutcomePeriod {
  return (OUTCOME_PERIODS as readonly string[]).includes(String(value)) ? (value as OutcomePeriod) : '12m';
}

interface Working {
  key: string;
  label: string;
  disputedCount: number;
  disputedCents: number;
  notSentCount: number;
  notSentCents: number;
  withPayerCount: number;
  withPayerCents: number;
  overdueCount: number;
  overdueCents: number;
  won: number;
  wonCents: number;
  partial: number;
  partialCents: number;
  lost: number;
  lostCents: number;
  recoveredCents: number;
  notRecoveredCents: number;
  answerDays: number;
  answerCount: number;
}

const emptyWorking = (key: string, label: string): Working => ({
  key, label,
  disputedCount: 0, disputedCents: 0, notSentCount: 0, notSentCents: 0, withPayerCount: 0, withPayerCents: 0, overdueCount: 0, overdueCents: 0,
  won: 0, wonCents: 0, partial: 0, partialCents: 0, lost: 0, lostCents: 0, recoveredCents: 0, notRecoveredCents: 0, answerDays: 0, answerCount: 0,
});

function finish(w: Working): OutcomeBucket {
  const resolvedCount = w.won + w.partial + w.lost;
  const resolvedCents = w.wonCents + w.partialCents + w.lostCents;
  const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);
  return {
    key: w.key,
    label: w.label,
    disputed: { count: w.disputedCount, amount: dollars(w.disputedCents) },
    notSent: { count: w.notSentCount, amount: dollars(w.notSentCents) },
    withPayer: { count: w.withPayerCount, amount: dollars(w.withPayerCents) },
    answerOverdue: { count: w.overdueCount, amount: dollars(w.overdueCents) },
    won: { count: w.won, amount: dollars(w.wonCents) },
    partial: { count: w.partial, amount: dollars(w.partialCents) },
    lost: { count: w.lost, amount: dollars(w.lostCents) },
    resolved: { count: resolvedCount, amount: dollars(resolvedCents) },
    recovered: dollars(w.recoveredCents),
    notRecovered: dollars(w.notRecoveredCents),
    winRate: resolvedCount > 0 ? pct(w.won + w.partial, resolvedCount) : null,
    // Capped at 100: a payer can pay more than was appealed (interest), and
    // "110% recovered" would read as an error.
    recoveryRate: resolvedCents > 0 ? Math.min(100, pct(w.recoveredCents, resolvedCents) as number) : null,
    avgDaysToAnswer: w.answerCount > 0 ? Math.round(w.answerDays / w.answerCount) : null,
  };
}

/**
 * Turn the practice's appeals into the report. Pure: `today` is the
 * practice's calendar day and `now` the instant used for "sent more than 30
 * days ago".
 */
export function assembleDisputeOutcomes(input: {
  appeals: OutcomeAppealRow[];
  period: OutcomePeriod;
  today: string;
  now?: Date;
  timeZone?: string;
}): DisputeOutcomes {
  const now = input.now ?? new Date();
  const timeZone = input.timeZone ?? 'UTC';
  const from = periodStart(input.period, input.today);

  // Oldest first, so the last appeal seen for a claim is its latest.
  const ordered = [...input.appeals].sort((a, b) => (time(a.createdAt) ?? 0) - (time(b.createdAt) ?? 0) || a.id - b.id);
  const byClaim = new Map<number, OutcomeAppealRow[]>();
  for (const row of ordered) byClaim.set(row.claimId, [...(byClaim.get(row.claimId) ?? []), row]);

  const totals = emptyWorking('all', 'All disputes');
  const payers = new Map<string, Working>();
  const reasons = new Map<string, Working>();
  let appealsFiled = 0;
  let claimsEscalated = 0;

  for (const rows of Array.from(byClaim.values())) {
    const first = rows[0];
    const latest = rows[rows.length - 1];
    const firstCreated = time(first.createdAt);
    const firstDay = firstCreated != null ? zonedDateString(new Date(firstCreated), timeZone) : null;
    if (from && (!firstDay || firstDay < from)) continue;
    if (firstDay && firstDay > input.today) continue;

    appealsFiled += rows.length;
    if (rows.length > 1) claimsEscalated++;

    const amount = latest.appealedAmount != null ? cents(latest.appealedAmount) : cents(latest.claimTotal);
    const payerLabel = String(latest.payerName ?? '').trim() || 'Payer not on file';
    // The reason the claim was first appealed for; a later level keeps it.
    const reasonKey = String(rows.find((r: OutcomeAppealRow) => r.denialCategory)?.denialCategory ?? '').trim().toLowerCase();

    const payerKey = payerLabel.toLowerCase();
    if (!payers.has(payerKey)) payers.set(payerKey, emptyWorking(payerKey, payerLabel));
    if (!reasons.has(reasonKey)) reasons.set(reasonKey, emptyWorking(reasonKey || 'uncategorized', reasonLabel(reasonKey)));

    for (const w of [totals, payers.get(payerKey)!, reasons.get(reasonKey)!]) {
      w.disputedCount++;
      w.disputedCents += amount;
      if (RESOLVED.has(latest.status)) {
        const paid = latest.status === 'lost'
          ? 0
          : latest.recoveredAmount != null
            ? Math.max(0, cents(latest.recoveredAmount))
            : latest.status === 'won' ? amount : 0;
        if (latest.status === 'won') { w.won++; w.wonCents += amount; }
        else if (latest.status === 'partial') { w.partial++; w.partialCents += amount; }
        else { w.lost++; w.lostCents += amount; }
        w.recoveredCents += paid;
        w.notRecoveredCents += Math.max(0, amount - paid);
        const sent = time(latest.submittedDate);
        const answered = time(latest.resolvedDate);
        if (sent != null && answered != null && answered >= sent) {
          w.answerDays += (answered - sent) / DAY_MS;
          w.answerCount++;
        }
      } else if (NOT_SENT.has(latest.status)) {
        w.notSentCount++;
        w.notSentCents += amount;
      } else {
        w.withPayerCount++;
        w.withPayerCents += amount;
        const sent = time(latest.submittedDate);
        if (sent != null && now.getTime() - sent > ANSWER_OVERDUE_DAYS * DAY_MS) {
          w.overdueCount++;
          w.overdueCents += amount;
        }
      }
    }
  }

  const sorted = (map: Map<string, Working>) =>
    Array.from(map.values())
      .map(finish)
      .sort((a, b) => b.disputed.amount - a.disputed.amount || b.disputed.count - a.disputed.count || a.label.localeCompare(b.label));

  return {
    period: input.period,
    from,
    to: input.today,
    generatedOn: input.today,
    totals: finish(totals),
    appealsFiled,
    claimsEscalated,
    byPayer: sorted(payers),
    byReason: sorted(reasons),
  };
}

/**
 * The report for one practice. Both the appeal and its claim must be the
 * practice's: an appeal row pointing at another practice's claim is left
 * out rather than reported with that claim's payer and amount.
 */
export async function getDisputeOutcomes(practiceId: number, period: OutcomePeriod): Promise<DisputeOutcomes> {
  const rows = await db
    .select({
      id: appeals.id,
      claimId: appeals.claimId,
      status: appeals.status,
      appealLevel: appeals.appealLevel,
      denialCategory: appeals.denialCategory,
      appealedAmount: appeals.appealedAmount,
      recoveredAmount: appeals.recoveredAmount,
      createdAt: appeals.createdAt,
      submittedDate: appeals.submittedDate,
      resolvedDate: appeals.resolvedDate,
      claimTotal: claims.totalAmount,
      insuranceName: insurances.name,
      patientInsuranceProvider: patients.insuranceProvider,
    })
    .from(appeals)
    .innerJoin(claims, and(eq(appeals.claimId, claims.id), eq(claims.practiceId, practiceId)))
    .leftJoin(insurances, eq(claims.insuranceId, insurances.id))
    .leftJoin(patients, and(eq(claims.patientId, patients.id), eq(patients.practiceId, practiceId)))
    .where(eq(appeals.practiceId, practiceId))
    .orderBy(asc(appeals.createdAt), asc(appeals.id));

  const timeZone = getBusinessTimeZone();
  return assembleDisputeOutcomes({
    appeals: rows.map((r: any) => ({
      id: r.id,
      claimId: r.claimId,
      status: r.status,
      appealLevel: r.appealLevel,
      denialCategory: r.denialCategory,
      appealedAmount: r.appealedAmount,
      recoveredAmount: r.recoveredAmount,
      claimTotal: r.claimTotal,
      payerName: r.insuranceName ?? (r.patientInsuranceProvider ? decryptField(r.patientInsuranceProvider) : null),
      createdAt: r.createdAt,
      submittedDate: r.submittedDate,
      resolvedDate: r.resolvedDate,
    })),
    period,
    today: zonedDateString(new Date(), timeZone),
    timeZone,
  });
}

export default { getDisputeOutcomes, assembleDisputeOutcomes };
