/**
 * How a takeback is written down, and how it is read back.
 *
 * Kept apart from the service that records one (eraTakebackService) so the
 * Disputes list can read these notes without loading the posting code.
 * Nothing here touches the database.
 */

/** The work-queue task opened for a claim a payer took money back on. */
export const TAKEBACK_FOLLOW_UP_TYPE = 'takeback_review';

/** What is written under `takeback` in the timeline note's metadata. */
export interface StoredTakeback {
  /** Dollars taken back, as a positive figure. */
  amount: number;
  remittanceId: number;
  remittanceLineItemId: number | null;
  /** The remittance's date (YYYY-MM-DD), when it had one. */
  date: string | null;
  /** The payer's adjustment reason codes on the reversal line. */
  codes: string[];
}

/** The takeback recorded on an event, if the event is a takeback note. */
export function storedTakebackFromEvent(event: { metadata?: unknown } | null | undefined): StoredTakeback | null {
  const raw = (event?.metadata as any)?.takeback;
  if (!raw || typeof raw !== 'object') return null;
  const amount = Number(raw.amount);
  const remittanceId = Number(raw.remittanceId);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isInteger(remittanceId)) return null;
  return {
    amount: Math.round(amount * 100) / 100,
    remittanceId,
    remittanceLineItemId: Number.isInteger(raw.remittanceLineItemId) ? raw.remittanceLineItemId : null,
    date: typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw.date) ? raw.date.slice(0, 10) : null,
    codes: Array.isArray(raw.codes) ? raw.codes.map((c: unknown) => String(c)) : [],
  };
}

/**
 * The takeback a claim's open task is about: the most recent remittance that
 * reversed money on it, with every line of that remittance added up. Events
 * arrive oldest first.
 */
export function latestTakebackFromEvents(
  events: Array<{ metadata?: unknown }> | null | undefined,
): { amount: number; date: string | null; codes: string[]; remittanceId: number } | null {
  const all = (events ?? []).map(storedTakebackFromEvent).filter((t): t is StoredTakeback => t != null);
  if (all.length === 0) return null;
  const last = all[all.length - 1];
  const sameRemittance = all.filter((t) => t.remittanceId === last.remittanceId);
  const cents = sameRemittance.reduce((sum, t) => sum + Math.round(t.amount * 100), 0);
  const codes: string[] = [];
  for (const t of sameRemittance) for (const code of t.codes) if (!codes.includes(code)) codes.push(code);
  return { amount: cents / 100, date: last.date, codes, remittanceId: last.remittanceId };
}
