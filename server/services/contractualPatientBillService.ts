/**
 * Billing the patient for part of a contractual adjustment (CO-45).
 *
 * A contractual adjustment is the amount a practice agreed with the payer to
 * write off. Billing the patient for it can be prohibited for in-network
 * claims, so it is off by default: the triage verdict says "no action" and
 * patient statements bill only what the payer assigned to the patient (PR).
 *
 * This is the opt-in. A biller chooses an amount (for example, the payer paid
 * $1 and the rest is CO-45) and confirms the warning. The amount is recorded
 * as a zero-dollar manual posting that carries only a patient responsibility,
 * so statements and A/R read it from the same place as every other balance and
 * the claim's paid total and status do not move. It can be undone with the
 * ordinary posting reversal.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { paymentPostings } from '@shared/schema';
import { postPayment } from './paymentPostingService';

export const CONTRACTUAL_BILL_WARNING =
  'Billing a patient for a contractual adjustment can be prohibited for in-network claims, and may breach your payer contract or state law. Only continue if you have confirmed it is allowed for this payer and plan.';

/** Marks the postings this option writes, so they are never mistaken for payer adjudication. */
export const CONTRACTUAL_BILL_REASON = 'Patient billed part of a contractual adjustment (opt-in)';

const CO45 = /\bCO-?45\b/i;

const toCents = (v: unknown): number => Math.round((parseFloat(String(v ?? '0')) || 0) * 100);

export interface ContractualBillState {
  /** The payer adjudicated the claim and cited CO-45 on a posting that is still in force. */
  eligible: boolean;
  /** Upper bound: the adjustment on the postings that cite CO-45 (a posting may carry other codes too). */
  adjustmentCents: number;
  billedCents: number;
  remainingCents: number;
  warning: string;
}

export async function contractualBillState(practiceId: number, claimId: number): Promise<ContractualBillState> {
  const rows = (await db
    .select()
    .from(paymentPostings)
    .where(and(eq(paymentPostings.practiceId, practiceId), eq(paymentPostings.claimId, claimId)))) as any[];
  const live = rows.filter((p) => p.reversed !== true);
  const optIn = (p: any) => p.source === 'manual' && p.adjustmentReason === CONTRACTUAL_BILL_REASON;

  // Only what a payer adjudicated counts: an ERA posting, or a hand-entered
  // one, that cites CO-45. A posting inferred from claim status has no CARC.
  const adjudicated = live.filter((p) => !optIn(p) && p.source !== 'claim_status' && CO45.test(String(p.adjustmentReason ?? '')));
  const adjustmentCents = adjudicated.reduce((sum, p) => sum + Math.max(0, toCents(p.adjustmentAmount)), 0);
  const billedCents = live.filter(optIn).reduce((sum, p) => sum + toCents(p.patientResponsibility), 0);
  return {
    eligible: adjudicated.length > 0 && adjustmentCents > 0,
    adjustmentCents,
    billedCents,
    remainingCents: Math.max(0, adjustmentCents - billedCents),
    warning: CONTRACTUAL_BILL_WARNING,
  };
}

export type BillResult =
  | { ok: true; postingId: number; amountCents: number }
  | { ok: false; code: 'not_eligible' | 'over_limit'; message: string };

export async function billPatientContractual(
  practiceId: number,
  claim: { id: number },
  amountCents: number,
  note: string,
  postedBy: string | null,
): Promise<BillResult> {
  const state = await contractualBillState(practiceId, claim.id);
  if (!state.eligible) {
    return { ok: false, code: 'not_eligible', message: 'This claim has no payer-adjudicated CO-45 adjustment to bill from.' };
  }
  if (amountCents > state.remainingCents) {
    return {
      ok: false,
      code: 'over_limit',
      message: `The amount is more than the ${(state.remainingCents / 100).toFixed(2)} still available from the CO-45 adjustment.`,
    };
  }
  const posting: any = await postPayment(practiceId, {
    source: 'manual',
    claimId: claim.id,
    payerName: 'Patient (contractual adjustment)',
    paymentDate: new Date().toISOString().split('T')[0],
    paymentAmount: '0.00',
    adjustmentAmount: '0.00',
    patientResponsibility: (amountCents / 100).toFixed(2),
    adjustmentReason: CONTRACTUAL_BILL_REASON,
    remarkCode: null,
    postedBy,
    // The reason in the biller's words stays on the claim's timeline (the route records it).
  } as any);
  return { ok: true, postingId: posting.id, amountCents };
}
