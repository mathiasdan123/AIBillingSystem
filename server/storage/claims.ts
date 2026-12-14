import {
  claims,
  appointments,
  treatmentSessions,
  claimLineItems,
  claimFollowUps,
  recoveryEvents,
  expenses,
  payments,
  cptCodes,
  practiceCptRates,
  icd10Codes,
  insurances,
  cptCodeMappings,
  reimbursementOptimizations,
  insuranceRates,
  cptCodeEquivalencies,
  appeals,
  patients,
  claimOutcomes,
  type Claim,
  type InsertClaim,
  type ClaimLineItem,
  type InsertClaimLineItem,
  type Expense,
  type InsertExpense,
  type Payment,
  type InsertPayment,
  type CptCode,
  type PracticeCptRate,
  type PracticeCptCode,
  type Icd10Code,
  type Insurance,
  type CptCodeMapping,
  type ReimbursementOptimization,
  type InsertReimbursementOptimization,
  type InsuranceRate,
  type InsertInsuranceRate,
  type CptCodeEquivalency,
  type InsertCptCodeEquivalency,
  type Appeal,
  type InsertAppeal,
  type Patient,
  type ClaimOutcome,
  type InsertClaimOutcome,
} from "@shared/schema";
import { db } from "../db";
import { eq, desc, and, or, gte, lte, isNull, inArray, sql, count, sum, ilike, type SQL } from "drizzle-orm";
import { stripImmutable } from "../utils/sanitizeUpdate";
import { claimCohortAggregates } from "./claimCohort";
import { cache, CacheKeys } from "../services/cacheService";
import { getBusinessTimeZone, zonedDateString } from "../utils/timezone";

// ==================== CLAIMS ====================

/**
 * Was the visit behind this treatment session a telehealth appointment?
 *
 * Treatment sessions carry no appointment id, so the match is the patient's
 * non-cancelled telehealth appointment with the same therapist on the same
 * calendar day (practice time zone). Any failure reads as "not telehealth":
 * a claim is never held up, and a biller can still set the flag by hand.
 */
export async function sessionWasTelehealth(sessionId: number): Promise<boolean> {
  try {
    const [session] = await db.select().from(treatmentSessions).where(eq(treatmentSessions.id, sessionId));
    if (!session?.sessionDate) return false;
    const day = String(session.sessionDate).slice(0, 10);
    const dayMs = Date.parse(`${day}T12:00:00Z`);
    if (Number.isNaN(dayMs)) return false;
    const candidates = await db
      .select()
      .from(appointments)
      .where(and(
        eq(appointments.practiceId, session.practiceId),
        eq(appointments.patientId, session.patientId),
        eq(appointments.isTelehealth, true),
        gte(appointments.startTime, new Date(dayMs - 36 * 3600_000)),
        lte(appointments.startTime, new Date(dayMs + 36 * 3600_000)),
      ));
    const tz = getBusinessTimeZone();
    return candidates.some((a: any) =>
      a.status !== 'cancelled' &&
      (!a.therapistId || a.therapistId === session.therapistId) &&
      zonedDateString(new Date(a.startTime), tz) === day);
  } catch {
    return false;
  }
}

export async function createClaim(claim: InsertClaim): Promise<Claim> {
  // Every claim-creation path funnels through here, so the telehealth flag is
  // derived once: an explicit value wins, otherwise it follows the session's visit.
  if (claim.isTelehealth === undefined && claim.sessionId) {
    claim = { ...claim, isTelehealth: await sessionWasTelehealth(claim.sessionId) };
  }
  const [newClaim] = await db
    .insert(claims)
    .values(claim)
    .returning();
  if (claim.practiceId) {
    await cache.delPattern(CacheKeys.analyticsPattern(claim.practiceId));
  }
  return newClaim;
}

export async function getClaims(practiceId: number, opts?: { limit?: number; offset?: number }): Promise<Claim[]> {
  let query = db
    .select()
    .from(claims)
    .where(eq(claims.practiceId, practiceId))
    .orderBy(desc(claims.createdAt))
    .$dynamic();
  if (opts?.limit) query = query.limit(opts.limit);
  if (opts?.offset) query = query.offset(opts.offset);
  return await query;
}

export async function countClaims(practiceId: number): Promise<number> {
  const [result] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(claims)
    .where(eq(claims.practiceId, practiceId));
  return result?.total ?? 0;
}

export interface ClaimListFilters {
  status?: string;   // exact status, or 'all'/undefined for no status filter
  // `search` matches the claim NUMBER only. Patient names are PHI-encrypted at
  // rest (PATIENT_PHI_STRING_FIELDS), so they can't be searched in SQL — the
  // client resolves a name query against the decrypted patient list and passes
  // the matching ids in `patientIds`. The two are OR'd: a search matches if the
  // claim number matches OR the claim belongs to one of the named patients.
  search?: string;
  patientIds?: number[];
  limit?: number;
  offset?: number;
}

function claimListWhere(practiceId: number, filters: ClaimListFilters) {
  const conds: any[] = [eq(claims.practiceId, practiceId)];
  if (filters.status && filters.status !== 'all') {
    conds.push(eq(claims.status, filters.status));
  }
  const term = filters.search?.trim();
  const patientIds = filters.patientIds?.filter((n) => Number.isFinite(n));
  const searchConds: any[] = [];
  if (term) searchConds.push(ilike(claims.claimNumber, `%${term}%`));
  if (patientIds && patientIds.length > 0) searchConds.push(inArray(claims.patientId, patientIds));
  if (searchConds.length === 1) conds.push(searchConds[0]);
  else if (searchConds.length > 1) conds.push(or(...searchConds));
  return and(...conds);
}

/**
 * Practice-scoped, filtered, paginated claims for the claims management page.
 */
export async function getClaimsFiltered(
  practiceId: number,
  filters: ClaimListFilters,
): Promise<Claim[]> {
  let q: any = db
    .select()
    .from(claims)
    .where(claimListWhere(practiceId, filters))
    .orderBy(desc(claims.createdAt))
    .$dynamic();
  if (filters.limit) q = q.limit(filters.limit);
  if (filters.offset) q = q.offset(filters.offset);
  return await q;
}

/** Count of claims matching the same filters as getClaimsFiltered. */
export async function countClaimsFiltered(
  practiceId: number,
  filters: ClaimListFilters,
): Promise<number> {
  const [result] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(claims)
    .where(claimListWhere(practiceId, filters));
  return result?.total ?? 0;
}

/**
 * Status counts and dollar sums across ALL of a practice's claims — the source
 * for the claims page stat tiles, computed in one query instead of shipping the
 * whole list to the client.
 */
export async function getClaimsStatusSummary(practiceId: number): Promise<{
  total: number;
  draft: number;
  submitted: number;
  paid: number;
  denied: number;
  held: number;
  /** Closed on purpose with a recorded reason; outside the cohort and the amounts below. */
  voided: number;
  /** Transmitted cohort (storage/claimCohort.ts), excluding demo-tagged rows: the base for the paid rate. */
  transmitted: number;
  transmittedPaid: number;
  transmittedDenied: number;
  totalAmount: number;
  paidAmount: number;
  pendingAmount: number;
}> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      draft: sql<number>`count(*) FILTER (WHERE ${claims.status} = 'draft')::int`,
      submitted: sql<number>`count(*) FILTER (WHERE ${claims.status} = 'submitted')::int`,
      paid: sql<number>`count(*) FILTER (WHERE ${claims.status} = 'paid')::int`,
      denied: sql<number>`count(*) FILTER (WHERE ${claims.status} = 'denied')::int`,
      held: sql<number>`count(*) FILTER (WHERE ${claims.status} = 'held')::int`,
      voided: sql<number>`count(*) FILTER (WHERE ${claims.status} = 'voided')::int`,
      // Same cohort and demo exclusion as the dashboard rate (claimCohort.ts).
      ...claimCohortAggregates(),
      totalAmount: sql<string>`COALESCE(SUM(${claims.totalAmount}::numeric) FILTER (WHERE ${claims.status} IS DISTINCT FROM 'voided'), 0)`,
      paidAmount: sql<string>`COALESCE(SUM(${claims.paidAmount}::numeric) FILTER (WHERE ${claims.status} = 'paid'), 0)`,
      pendingAmount: sql<string>`COALESCE(SUM(${claims.totalAmount}::numeric) FILTER (WHERE ${claims.status} = 'submitted'), 0)`,
    })
    .from(claims)
    .where(eq(claims.practiceId, practiceId));
  return {
    total: row?.total ?? 0,
    draft: row?.draft ?? 0,
    submitted: row?.submitted ?? 0,
    paid: row?.paid ?? 0,
    denied: row?.denied ?? 0,
    held: row?.held ?? 0,
    voided: row?.voided ?? 0,
    transmitted: row?.transmitted ?? 0,
    transmittedPaid: row?.transmittedPaid ?? 0,
    transmittedDenied: row?.transmittedDenied ?? 0,
    totalAmount: parseFloat(row?.totalAmount ?? '0'),
    paidAmount: parseFloat(row?.paidAmount ?? '0'),
    pendingAmount: parseFloat(row?.pendingAmount ?? '0'),
  };
}

export async function getClaim(id: number): Promise<Claim | undefined> {
  const [claim] = await db
    .select()
    .from(claims)
    .where(eq(claims.id, id));
  return claim;
}

export async function getClaimsByIds(ids: number[]): Promise<Map<number, Claim>> {
  const result = new Map<number, Claim>();
  if (ids.length === 0) return result;

  const rows = await db
    .select()
    .from(claims)
    .where(inArray(claims.id, ids));

  for (const row of rows) {
    result.set(row.id, row);
  }

  return result;
}

export async function updateClaim(id: number, claim: Partial<InsertClaim>): Promise<Claim> {
  const [updatedClaim] = await db
    .update(claims)
    .set({ ...stripImmutable(claim), updatedAt: new Date() })
    .where(eq(claims.id, id))
    .returning();
  if (updatedClaim.practiceId) {
    await cache.delPattern(CacheKeys.analyticsPattern(updatedClaim.practiceId));
  }
  return updatedClaim;
}

// ==================== CLAIM LINE ITEMS ====================

export async function createClaimLineItem(lineItem: InsertClaimLineItem): Promise<ClaimLineItem> {
  const [newLineItem] = await db
    .insert(claimLineItems)
    .values(lineItem)
    .returning();
  return newLineItem;
}

/**
 * Create a claim and all of its line items atomically. Use this whenever a
 * claim is meaningless without its lines (e.g. a secondary/COB claim) — a crash
 * partway through a per-item insert loop would otherwise leave an orphaned claim
 * whose totalAmount doesn't match its (partial) line items.
 */
export async function createClaimWithLineItems(
  claim: InsertClaim,
  lineItems: Omit<InsertClaimLineItem, 'claimId'>[],
): Promise<Claim> {
  const newClaim = await db.transaction(async (tx: any) => {
    const [inserted] = await tx.insert(claims).values(claim).returning();
    if (lineItems.length > 0) {
      await tx
        .insert(claimLineItems)
        .values(lineItems.map((li) => ({ ...li, claimId: inserted.id })));
    }
    return inserted;
  });
  if (newClaim.practiceId) {
    await cache.delPattern(CacheKeys.analyticsPattern(newClaim.practiceId));
  }
  return newClaim;
}

export async function getClaimLineItems(claimId: number): Promise<ClaimLineItem[]> {
  return await db
    .select()
    .from(claimLineItems)
    .where(eq(claimLineItems.claimId, claimId));
}

export async function getClaimLineItem(id: number): Promise<ClaimLineItem | undefined> {
  const [row] = await db.select().from(claimLineItems).where(eq(claimLineItems.id, id));
  return row;
}

/**
 * Update one line item's billable fields and return it.
 *
 * `amount` is always recomputed from rate × units rather than accepted from
 * the caller — the two must never disagree, because `amount` is what goes on
 * the 837P and `rate × units` is what anyone reading the claim will check it
 * against.
 */
export async function updateClaimLineItem(
  id: number,
  patch: {
    units?: number;
    rate?: string;
    standardRate?: string | null;
    rateOverrideReason?: string | null;
    modifier?: string | null;
    icd10CodeId?: number | null;
    dateOfService?: string | null;
    notes?: string | null;
  },
): Promise<ClaimLineItem | undefined> {
  const existing = await getClaimLineItem(id);
  if (!existing) return undefined;

  const units = patch.units ?? existing.units;
  const rate = patch.rate ?? existing.rate;
  const set: Record<string, unknown> = {
    units,
    rate,
    amount: (parseFloat(rate) * units).toFixed(2),
    updatedAt: new Date(),
  };
  if (patch.standardRate !== undefined) set.standardRate = patch.standardRate;
  if (patch.rateOverrideReason !== undefined) set.rateOverrideReason = patch.rateOverrideReason;
  if (patch.modifier !== undefined) set.modifier = patch.modifier;
  if (patch.icd10CodeId !== undefined) set.icd10CodeId = patch.icd10CodeId;
  if (patch.dateOfService !== undefined) set.dateOfService = patch.dateOfService;
  if (patch.notes !== undefined) set.notes = patch.notes;

  const [updated] = await db
    .update(claimLineItems)
    .set(set)
    .where(eq(claimLineItems.id, id))
    .returning();
  return updated;
}

export async function deleteClaimLineItem(id: number): Promise<void> {
  await db.delete(claimLineItems).where(eq(claimLineItems.id, id));
}

/**
 * Recompute a claim's stored total from its line items and persist it.
 *
 * Every write to a line item must end here, or the claim's headline amount
 * drifts from the lines it is supposed to be the sum of.
 */
export async function recalculateClaimTotal(claimId: number): Promise<string> {
  const items = await getClaimLineItems(claimId);
  const total = items
    .reduce((sum, item) => sum + parseFloat(item.amount || '0'), 0)
    .toFixed(2);
  await updateClaim(claimId, { totalAmount: total } as any);
  return total;
}

/**
 * Batch variant of getClaimLineItems: fetches line items for many claims in a
 * single query, grouped by claimId. Used to avoid an N+1 when enriching a
 * claims list. Claims with no line items are absent from the map.
 */
export async function getClaimLineItemsForClaims(
  claimIds: number[],
): Promise<Map<number, ClaimLineItem[]>> {
  const map = new Map<number, ClaimLineItem[]>();
  if (claimIds.length === 0) return map;
  const rows = await db
    .select()
    .from(claimLineItems)
    .where(inArray(claimLineItems.claimId, claimIds));
  for (const row of rows) {
    const arr = map.get(row.claimId);
    if (arr) arr.push(row);
    else map.set(row.claimId, [row]);
  }
  return map;
}

export async function deleteClaimLineItems(claimId: number): Promise<void> {
  await db
    .delete(claimLineItems)
    .where(eq(claimLineItems.claimId, claimId));
}

/**
 * Permanently remove a claim and its line items.
 *
 * DRAFT ONLY — enforced by the caller. A claim that has been transmitted is a
 * record of something we told a payer, and deleting it would leave our history
 * disagreeing with theirs. A draft has been sent nowhere and is just working
 * data.
 */
export async function deleteDraftClaim(claimId: number): Promise<void> {
  await db.transaction(async (tx: any) => {
    // Rows a DRAFT can legitimately carry, all derived from the draft itself
    // and meaningless once it is gone:
    //  - recovery_events, ONLY the draft's own risk-check evidence: the
    //    pre-submit check writes a count-only "denial_risk_flagged" row for
    //    a high-risk prediction (demo pass 2026-11-19: every draft that had
    //    been through Submit then failed to delete with a foreign-key
    //    violation, surfaced as a bare 500). Any other event type is money
    //    evidence (underpayment / appeal recovery) that a true draft cannot
    //    have; it is deliberately left in place so the FK blocks the delete
    //    and the route answers 409 instead of erasing ledger history.
    //  - claim_follow_ups: work-queue items pointing at the draft.
    //  - claim_line_items: the draft's own procedures.
    await tx.delete(recoveryEvents).where(
      and(
        eq(recoveryEvents.claimId, claimId),
        inArray(recoveryEvents.eventType, ['denial_risk_flagged', 'denial_risk_remediated']),
      ),
    );
    await tx.delete(claimFollowUps).where(eq(claimFollowUps.claimId, claimId));
    await tx.delete(claimLineItems).where(eq(claimLineItems.claimId, claimId));
    // status = 'draft' here, not only in the route's pre-check: a submission
    // landing between that check and this statement must not be erased.
    await tx.delete(claims).where(and(eq(claims.id, claimId), eq(claims.status, 'draft')));
  });
}

// ==================== EXPENSES ====================

export async function createExpense(expense: InsertExpense): Promise<Expense> {
  const [newExpense] = await db
    .insert(expenses)
    .values(expense)
    .returning();
  return newExpense;
}

export async function getExpenses(practiceId: number): Promise<Expense[]> {
  return await db
    .select()
    .from(expenses)
    .where(eq(expenses.practiceId, practiceId))
    .orderBy(desc(expenses.expenseDate));
}

export async function getExpense(id: number): Promise<Expense | undefined> {
  const [expense] = await db
    .select()
    .from(expenses)
    .where(eq(expenses.id, id));
  return expense;
}

export async function updateExpense(id: number, expense: Partial<InsertExpense>): Promise<Expense> {
  const [updatedExpense] = await db
    .update(expenses)
    .set({ ...expense, updatedAt: new Date() })
    .where(eq(expenses.id, id))
    .returning();
  return updatedExpense;
}

// ==================== PAYMENTS ====================

/**
 * Look up a recorded payment by its processor transaction id.
 *
 * Stripe retries webhooks, so the payment-recording path needs a way to tell
 * a retry from a second payment. Double-crediting a patient is as wrong as
 * losing the payment entirely.
 */
export async function getPaymentByTransactionId(transactionId: string): Promise<Payment | undefined> {
  const [existing] = await db
    .select()
    .from(payments)
    .where(eq(payments.transactionId, transactionId))
    .limit(1);
  return existing;
}

export async function createPayment(payment: InsertPayment): Promise<Payment> {
  const [newPayment] = await db
    .insert(payments)
    .values(payment)
    .returning();
  return newPayment;
}

export async function getPayments(practiceId: number): Promise<Payment[]> {
  return await db
    .select()
    .from(payments)
    .where(eq(payments.practiceId, practiceId))
    .orderBy(desc(payments.paymentDate));
}

// ==================== CODES ====================

export async function getCptCodes(): Promise<CptCode[]> {
  return await db
    .select()
    .from(cptCodes)
    .where(eq(cptCodes.isActive, true))
    .orderBy(cptCodes.code);
}

export async function getAllCptCodes(): Promise<CptCode[]> {
  return getCptCodes();
}

/**
 * The CPT catalog as one practice sees it: every active code, carrying that
 * practice's own charge. `baseRate` is null when the practice has not set a
 * charge — that code is not billable until they do.
 *
 * The catalog itself is global, so the platform figure is returned separately
 * as `suggestedRate` (a placeholder for the UI) and is never billed.
 */
export async function getPracticeCptCodes(practiceId: number): Promise<PracticeCptCode[]> {
  const catalog = await getCptCodes();
  const rates: PracticeCptRate[] = await db
    .select()
    .from(practiceCptRates)
    .where(eq(practiceCptRates.practiceId, practiceId));
  const byCode = new Map(rates.map((r) => [r.cptCodeId, r]));
  return catalog.map((code) => {
    const own = byCode.get(code.id);
    return {
      ...code,
      baseRate: own ? own.baseRate : null,
      cashRate: own ? own.cashRate : null,
      suggestedRate: code.baseRate ?? null,
      isPracticeRate: !!own,
      // The cutover copied platform defaults into every existing practice, so
      // "has a rate" no longer means "someone chose this number". Rows still
      // stamped by that migration are unreviewed defaults, and the fee-schedule
      // screen needs to say so — otherwise a practice has no way to tell which
      // charges they have actually set.
      isPlatformDefault: own?.updatedBy === 'platform-cutover',
    };
  });
}

/**
 * The practice's billed charge for one code, or null if unset.
 *
 * Deliberately does NOT fall back to the catalog figure. A missing rate must
 * surface as "you have not set this charge", never as a silent platform
 * number on a real claim.
 */
export async function resolvePracticeCptRate(
  practiceId: number,
  cptCodeId: number,
): Promise<string | null> {
  const [rate] = await db
    .select()
    .from(practiceCptRates)
    .where(
      and(
        eq(practiceCptRates.practiceId, practiceId),
        eq(practiceCptRates.cptCodeId, cptCodeId),
      ),
    );
  return rate?.baseRate ?? null;
}

/**
 * Set a practice's charge for a CPT code. Insert-or-update on
 * (practiceId, cptCodeId).
 */
export async function upsertPracticeCptRate(
  practiceId: number,
  cptCodeId: number,
  rates: { baseRate: string; cashRate?: string | null; updatedBy?: string },
): Promise<PracticeCptRate> {
  const [row] = await db
    .insert(practiceCptRates)
    .values({
      practiceId,
      cptCodeId,
      baseRate: rates.baseRate,
      cashRate: rates.cashRate ?? null,
      updatedBy: rates.updatedBy ?? null,
    })
    .onConflictDoUpdate({
      target: [practiceCptRates.practiceId, practiceCptRates.cptCodeId],
      set: {
        baseRate: rates.baseRate,
        cashRate: rates.cashRate ?? null,
        updatedBy: rates.updatedBy ?? null,
        updatedAt: new Date(),
      },
    })
    .returning();
  return row;
}

/**
 * Adopt the platform-default charges a practice has not reviewed, as-is.
 *
 * Changes no dollar amounts. It re-stamps rows the cutover wrote so they read
 * as the practice's own choice rather than an unreviewed default, which is
 * what clears the "platform default — review" flag.
 *
 * Deliberately separate from a bulk rate edit: a practice saying "those
 * numbers are right" is a different act from a practice setting new numbers,
 * and only the first one is safe to do in a single click.
 *
 * Returns how many charges were adopted.
 */
export async function acceptPlatformDefaultRates(
  practiceId: number,
  userId: string,
): Promise<number> {
  const result: any = await db
    .update(practiceCptRates)
    .set({ updatedBy: userId, updatedAt: new Date() })
    .where(
      and(
        eq(practiceCptRates.practiceId, practiceId),
        eq(practiceCptRates.updatedBy, 'platform-cutover'),
      ),
    )
    .returning({ id: practiceCptRates.id });
  return Array.isArray(result) ? result.length : 0;
}

/**
 * Clear a practice's charge for a code, returning it to "not set".
 */
export async function deletePracticeCptRate(
  practiceId: number,
  cptCodeId: number,
): Promise<void> {
  await db
    .delete(practiceCptRates)
    .where(
      and(
        eq(practiceCptRates.practiceId, practiceId),
        eq(practiceCptRates.cptCodeId, cptCodeId),
      ),
    );
}

/**
 * Update the platform's SUGGESTED rate on the global catalog row.
 *
 * Not a practice's charge — see upsertPracticeCptRate for that. Only rate
 * fields are writable; code, description and therapy category define what
 * the code *is* and repointing them would rewrite every claim line that
 * references the row.
 */
export async function updateCptCodeRates(
  id: number,
  rates: { baseRate?: string | null; cashRate?: string | null },
): Promise<CptCode | undefined> {
  const patch: Record<string, unknown> = {};
  if (rates.baseRate !== undefined) patch.baseRate = rates.baseRate;
  if (rates.cashRate !== undefined) patch.cashRate = rates.cashRate;
  if (Object.keys(patch).length === 0) {
    const [existing] = await db.select().from(cptCodes).where(eq(cptCodes.id, id));
    return existing;
  }
  // Marks the row as deliberately set so no boot-time default correction
  // can overwrite it.
  patch.rateEditedAt = new Date();
  const [updated] = await db
    .update(cptCodes)
    .set(patch)
    .where(eq(cptCodes.id, id))
    .returning();
  return updated;
}

export async function getIcd10Codes(): Promise<Icd10Code[]> {
  return await db
    .select()
    .from(icd10Codes)
    .where(eq(icd10Codes.isActive, true))
    .orderBy(icd10Codes.code);
}

export async function createIcd10Code(data: { code: string; description: string; category?: string }): Promise<Icd10Code> {
  // Idempotent on the code column: two therapists adding F84.0 concurrently
  // must converge on one row, not throw.
  const [row] = await db
    .insert(icd10Codes)
    .values({ code: data.code, description: data.description, category: data.category ?? 'custom' })
    .onConflictDoNothing({ target: icd10Codes.code })
    .returning();
  if (row) return row;
  const [existing] = await db.select().from(icd10Codes).where(eq(icd10Codes.code, data.code));
  return existing;
}

export async function getInsurances(): Promise<Insurance[]> {
  return await db
    .select()
    .from(insurances)
    .where(eq(insurances.isActive, true))
    .orderBy(insurances.name);
}

/**
 * Add a payer to the directory, or return the existing entry.
 *
 * `insurances` is a GLOBAL catalog — payers are shared entities, so Aetna is
 * the same Aetna for every practice. That is why this de-duplicates on
 * payerCode instead of inserting blindly: without it, each practice that
 * billed Horizon would add its own "Horizon" row and every practice's payer
 * dropdown would fill with near-duplicates nobody could tell apart.
 *
 * Reactivates a soft-deactivated payer rather than creating a second row.
 */
export async function findOrCreateInsurance(input: {
  name: string;
  payerCode: string;
}): Promise<{ insurance: Insurance; created: boolean }> {
  const [existing] = await db
    .select()
    .from(insurances)
    .where(eq(insurances.payerCode, input.payerCode))
    .limit(1);

  if (existing) {
    if (existing.isActive === false) {
      const [reactivated] = await db
        .update(insurances)
        .set({ isActive: true })
        .where(eq(insurances.id, existing.id))
        .returning();
      return { insurance: reactivated, created: false };
    }
    return { insurance: existing, created: false };
  }

  const [created] = await db
    .insert(insurances)
    .values({ name: input.name, payerCode: input.payerCode, isActive: true })
    .returning();

  return { insurance: created, created: true };
}

export async function getInsurance(id: number): Promise<Insurance | undefined> {
  const [insurance] = await db
    .select()
    .from(insurances)
    .where(eq(insurances.id, id));
  return insurance;
}

export async function getCptCodeMappings(insuranceId?: number): Promise<CptCodeMapping[]> {
  if (insuranceId) {
    return await db.select().from(cptCodeMappings)
      .where(and(eq(cptCodeMappings.insuranceId, insuranceId), eq(cptCodeMappings.isActive, true)));
  }
  return await db.select().from(cptCodeMappings).where(eq(cptCodeMappings.isActive, true));
}

export async function createCptCodeMapping(mapping: any): Promise<CptCodeMapping> {
  const [created] = await db.insert(cptCodeMappings).values(mapping).returning();
  return created;
}

// ==================== APPEALS / OPTIMIZATIONS ====================

export async function createReimbursementOptimization(optimization: InsertReimbursementOptimization): Promise<ReimbursementOptimization> {
  const [created] = await db
    .insert(reimbursementOptimizations)
    .values(optimization)
    .returning();
  return created;
}

export async function getClaimAppeals(claimId: number): Promise<ReimbursementOptimization[]> {
  return await db
    .select()
    .from(reimbursementOptimizations)
    .where(and(
      eq(reimbursementOptimizations.claimId, claimId),
      eq(reimbursementOptimizations.optimizationType, 'appeal')
    ))
    .orderBy(desc(reimbursementOptimizations.createdAt));
}

export async function updateAppealStatus(id: number, status: string, completedAt?: Date): Promise<ReimbursementOptimization | undefined> {
  const [updated] = await db
    .update(reimbursementOptimizations)
    .set({ status, completedAt })
    .where(eq(reimbursementOptimizations.id, id))
    .returning();
  return updated;
}

export async function getDeniedClaimsByDateRange(practiceId: number, startDate: Date, endDate: Date): Promise<Claim[]> {
  return await db
    .select()
    .from(claims)
    .where(and(
      eq(claims.practiceId, practiceId),
      eq(claims.status, "denied"),
      gte(claims.updatedAt, startDate),
      lte(claims.updatedAt, endDate)
    ))
    .orderBy(desc(claims.updatedAt));
}

export async function getDeniedClaimsWithDetails(practiceId: number, startDate: Date, endDate: Date): Promise<{
  claim: Claim;
  patient: Patient | null;
  appeal: ReimbursementOptimization | null;
}[]> {
  const deniedClaims = await getDeniedClaimsByDateRange(practiceId, startDate, endDate);

  const results = await Promise.all(
    deniedClaims.map(async (claim) => {
      let patient: Patient | null = null;
      if (claim.patientId) {
        const { decryptPatientRecord } = await import("../services/phiEncryptionService");
        const [p] = await db.select().from(patients).where(and(eq(patients.id, claim.patientId), isNull(patients.deletedAt)));
        patient = p ? decryptPatientRecord(p) as Patient : null;
      }

      const appeals_list = await getClaimAppeals(claim.id);
      const appeal = appeals_list.length > 0 ? appeals_list[0] : null;

      return { claim, patient, appeal };
    })
  );

  return results;
}

// ==================== INSURANCE RATES ====================

/**
 * The practice whose legacy rows predate tenant scoping. insurance_rates had
 * no practice_id column until the 2026-10 role-gating audit (F1): every row
 * written before then has practice_id NULL, and all of them were created by
 * practice 1 — the only real practice that existed. So NULL rows are treated
 * as practice 1's data, for practice 1 ONLY; every other practice sees and
 * touches only rows explicitly stamped with its own practice_id.
 */
export const LEGACY_INSURANCE_RATES_PRACTICE_ID = 1;

/**
 * Tenant-scope condition for insurance_rates reads/writes/deletes.
 * practice 1: own rows OR legacy NULL rows. Everyone else: own rows only.
 */
export function insuranceRateScope(practiceId: number): SQL {
  if (practiceId === LEGACY_INSURANCE_RATES_PRACTICE_ID) {
    // or() with arguments never returns undefined; the ! narrows drizzle's type.
    return or(eq(insuranceRates.practiceId, practiceId), isNull(insuranceRates.practiceId))!;
  }
  return eq(insuranceRates.practiceId, practiceId);
}

export async function getInsuranceRates(insuranceProvider?: string, practiceId?: number): Promise<InsuranceRate[]> {
  const conditions = [];
  if (insuranceProvider) conditions.push(eq(insuranceRates.insuranceProvider, insuranceProvider));
  if (practiceId != null) conditions.push(insuranceRateScope(practiceId));
  if (conditions.length > 0) {
    return await db
      .select()
      .from(insuranceRates)
      .where(and(...conditions))
      .orderBy(insuranceRates.insuranceProvider, insuranceRates.cptCode);
  }
  return await db.select().from(insuranceRates).orderBy(insuranceRates.insuranceProvider, insuranceRates.cptCode);
}

export async function getInsuranceRateByCode(insuranceProvider: string, cptCode: string, practiceId?: number): Promise<InsuranceRate | undefined> {
  const conditions = [
    eq(insuranceRates.insuranceProvider, insuranceProvider),
    eq(insuranceRates.cptCode, cptCode),
  ];
  if (practiceId != null) conditions.push(insuranceRateScope(practiceId));
  const [rate] = await db
    .select()
    .from(insuranceRates)
    .where(and(...conditions));
  return rate;
}

export async function createInsuranceRate(rate: InsertInsuranceRate): Promise<InsuranceRate> {
  const [created] = await db.insert(insuranceRates).values(rate).returning();
  return created;
}

export async function updateInsuranceRate(id: number, updates: Partial<InsertInsuranceRate>): Promise<InsuranceRate | undefined> {
  const [updated] = await db
    .update(insuranceRates)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(insuranceRates.id, id))
    .returning();
  return updated;
}

export async function deleteInsuranceRate(id: number, practiceId?: number): Promise<void> {
  const condition = practiceId != null
    ? and(eq(insuranceRates.id, id), insuranceRateScope(practiceId))
    : eq(insuranceRates.id, id);
  await db.delete(insuranceRates).where(condition);
}

export async function upsertInsuranceRate(rate: InsertInsuranceRate): Promise<InsuranceRate> {
  // Match the existing row within the caller-practice's scope so one
  // practice's upsert can never overwrite another practice's rate for the
  // same payer/code pair.
  const existing = await getInsuranceRateByCode(
    rate.insuranceProvider,
    rate.cptCode,
    rate.practiceId ?? undefined,
  );
  if (existing) {
    const [updated] = await db
      .update(insuranceRates)
      .set({ ...rate, updatedAt: new Date() })
      .where(eq(insuranceRates.id, existing.id))
      .returning();
    return updated;
  }
  return createInsuranceRate(rate);
}

export async function getUniqueInsuranceProviders(practiceId?: number): Promise<string[]> {
  const base = db
    .selectDistinct({ provider: insuranceRates.insuranceProvider })
    .from(insuranceRates);
  const result = practiceId != null
    ? await base.where(insuranceRateScope(practiceId)).orderBy(insuranceRates.insuranceProvider)
    : await base.orderBy(insuranceRates.insuranceProvider);
  return result.map((r: any) => r.provider);
}

export async function getRatesRankedByReimbursement(insuranceProvider: string, practiceId?: number): Promise<InsuranceRate[]> {
  const conditions = [eq(insuranceRates.insuranceProvider, insuranceProvider)];
  if (practiceId != null) conditions.push(insuranceRateScope(practiceId));
  return await db
    .select()
    .from(insuranceRates)
    .where(and(...conditions))
    .orderBy(desc(insuranceRates.inNetworkRate));
}

export async function getBestPayingCode(insuranceProvider: string, cptCodeList: string[], practiceId?: number): Promise<InsuranceRate | undefined> {
  if (cptCodeList.length === 0) return undefined;
  const conditions = [
    eq(insuranceRates.insuranceProvider, insuranceProvider),
    inArray(insuranceRates.cptCode, cptCodeList),
  ];
  if (practiceId != null) conditions.push(insuranceRateScope(practiceId));
  const rates = await db
    .select()
    .from(insuranceRates)
    .where(and(...conditions))
    .orderBy(desc(insuranceRates.inNetworkRate))
    .limit(1);
  return rates[0];
}

// ==================== CPT CODE EQUIVALENCIES ====================

export async function createCptCodeEquivalency(equivalency: InsertCptCodeEquivalency): Promise<CptCodeEquivalency> {
  const [created] = await db.insert(cptCodeEquivalencies).values(equivalency).returning();
  return created;
}

export async function getCptCodeEquivalencies(cptCodeId: number): Promise<CptCodeEquivalency[]> {
  return await db
    .select()
    .from(cptCodeEquivalencies)
    .where(
      and(
        or(
          eq(cptCodeEquivalencies.primaryCodeId, cptCodeId),
          eq(cptCodeEquivalencies.equivalentCodeId, cptCodeId)
        ),
        eq(cptCodeEquivalencies.isActive, true)
      )
    );
}

export async function getEquivalentCodesForIntervention(interventionCategory: string): Promise<CptCodeEquivalency[]> {
  return await db
    .select()
    .from(cptCodeEquivalencies)
    .where(eq(cptCodeEquivalencies.interventionCategory, interventionCategory));
}

export async function getAllCptCodeEquivalencies(): Promise<CptCodeEquivalency[]> {
  return await db.select().from(cptCodeEquivalencies);
}

export async function deleteCptCodeEquivalency(id: number): Promise<void> {
  await db.delete(cptCodeEquivalencies).where(eq(cptCodeEquivalencies.id, id));
}

// ==================== APPEALS MANAGEMENT ====================

export async function createAppeal(data: InsertAppeal): Promise<Appeal> {
  const [created] = await db.insert(appeals).values(data).returning();
  return created;
}

export async function getAppeals(practiceId: number, filters?: {
  status?: string;
  appealLevel?: string;
  deadlineWithinDays?: number;
  claimId?: number;
}): Promise<Appeal[]> {
  const conditions: any[] = [eq(appeals.practiceId, practiceId)];

  if (filters?.claimId) {
    conditions.push(eq(appeals.claimId, filters.claimId));
  }
  if (filters?.status) {
    conditions.push(eq(appeals.status, filters.status));
  }
  if (filters?.appealLevel) {
    conditions.push(eq(appeals.appealLevel, filters.appealLevel));
  }
  if (filters?.deadlineWithinDays) {
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + filters.deadlineWithinDays);
    conditions.push(lte(appeals.deadlineDate, futureDate.toISOString().split('T')[0]));
  }

  return await db
    .select()
    .from(appeals)
    .where(and(...conditions))
    .orderBy(appeals.deadlineDate);
}

export async function getAppealById(id: number): Promise<Appeal | undefined> {
  const [appeal] = await db.select().from(appeals).where(eq(appeals.id, id));
  return appeal;
}

export async function getAppealsByClaimId(claimId: number): Promise<Appeal[]> {
  return await db
    .select()
    .from(appeals)
    .where(eq(appeals.claimId, claimId))
    .orderBy(desc(appeals.createdAt));
}

export async function updateAppealRecord(id: number, data: Partial<InsertAppeal>): Promise<Appeal> {
  const [updated] = await db
    .update(appeals)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(appeals.id, id))
    .returning();
  return updated;
}

export async function getAppealsDashboard(practiceId: number): Promise<{
  totalDeniedAwaitingAppeal: number;
  appealsPendingSubmission: number;
  appealsPastDeadline: number;
  successRate: number;
  totalRecovered: number;
  last90DaysWon: number;
  last90DaysTotal: number;
}> {
  const now = new Date();
  const ninetyDaysAgo = new Date();
  ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

  const allAppeals = await db
    .select()
    .from(appeals)
    .where(eq(appeals.practiceId, practiceId));

  const deniedClaims = await db
    .select()
    .from(claims)
    .where(and(
      eq(claims.practiceId, practiceId),
      eq(claims.status, 'denied')
    ));

  const appealedClaimIds = new Set(allAppeals.map((a: Appeal) => a.claimId));
  const deniedWithoutAppeal = deniedClaims.filter((c: Claim) => !appealedClaimIds.has(c.id));
  const totalDeniedAwaitingAppeal = deniedWithoutAppeal.reduce(
    (sum: number, c: Claim) => sum + Number(c.totalAmount || 0), 0
  );

  const pendingSubmission = allAppeals.filter((a: Appeal) =>
    a.status === 'draft' || a.status === 'ready'
  ).length;

  const pastDeadline = allAppeals.filter((a: Appeal) =>
    a.deadlineDate && new Date(a.deadlineDate) < now &&
    !['won', 'lost', 'partial', 'withdrawn'].includes(a.status)
  ).length;

  const recentAppeals = allAppeals.filter((a: Appeal) =>
    a.resolvedDate && new Date(a.resolvedDate) >= ninetyDaysAgo
  );
  const wonAppeals = recentAppeals.filter((a: Appeal) =>
    a.status === 'won' || a.status === 'partial'
  );

  const last90DaysWon = wonAppeals.length;
  const last90DaysTotal = recentAppeals.length;
  const successRate = last90DaysTotal > 0 ? (last90DaysWon / last90DaysTotal) * 100 : 0;

  const totalRecovered = allAppeals
    .filter((a: Appeal) => a.status === 'won' || a.status === 'partial')
    .reduce((sum: number, a: Appeal) => sum + Number(a.recoveredAmount || 0), 0);

  return {
    totalDeniedAwaitingAppeal,
    appealsPendingSubmission: pendingSubmission,
    appealsPastDeadline: pastDeadline,
    successRate: Math.round(successRate * 10) / 10,
    totalRecovered,
    last90DaysWon,
    last90DaysTotal,
  };
}

export async function getUpcomingDeadlines(practiceId: number, days: number): Promise<Appeal[]> {
  const futureDate = new Date();
  futureDate.setDate(futureDate.getDate() + days);

  return await db
    .select()
    .from(appeals)
    .where(and(
      eq(appeals.practiceId, practiceId),
      lte(appeals.deadlineDate, futureDate.toISOString().split('T')[0]),
      sql`${appeals.status} NOT IN ('won', 'lost', 'partial', 'withdrawn')`
    ))
    .orderBy(appeals.deadlineDate);
}

export async function getDeniedClaimsForAppeals(practiceId: number): Promise<Claim[]> {
  const deniedClaims = await db
    .select()
    .from(claims)
    .where(and(
      eq(claims.practiceId, practiceId),
      eq(claims.status, 'denied')
    ))
    .orderBy(desc(claims.updatedAt));

  const existingAppeals = await db
    .select({ claimId: appeals.claimId })
    .from(appeals)
    .where(and(
      eq(appeals.practiceId, practiceId),
      sql`${appeals.status} NOT IN ('lost')`
    ));

  const appealedClaimIds = new Set(existingAppeals.map((a: { claimId: number }) => a.claimId));
  return deniedClaims.filter((c: Claim) => !appealedClaimIds.has(c.id));
}

// ==================== CLAIM OUTCOMES ====================

export async function createClaimOutcome(outcome: InsertClaimOutcome): Promise<ClaimOutcome> {
  const [newOutcome] = await db
    .insert(claimOutcomes)
    .values(outcome)
    .returning();
  return newOutcome;
}

export async function getClaimOutcomes(practiceId: number, filters?: {
  insuranceProvider?: string;
  cptCode?: string;
  startDate?: Date;
  endDate?: Date;
  hasOutcome?: boolean;
}): Promise<ClaimOutcome[]> {
  const conditions: any[] = [eq(claimOutcomes.practiceId, practiceId)];

  if (filters?.insuranceProvider) {
    conditions.push(eq(claimOutcomes.insuranceProvider, filters.insuranceProvider));
  }
  if (filters?.cptCode) {
    conditions.push(eq(claimOutcomes.cptCode, filters.cptCode));
  }
  if (filters?.hasOutcome === true) {
    conditions.push(sql`${claimOutcomes.allowedAmount} IS NOT NULL`);
  }
  if (filters?.hasOutcome === false) {
    conditions.push(sql`${claimOutcomes.allowedAmount} IS NULL`);
  }

  return await db
    .select()
    .from(claimOutcomes)
    .where(and(...conditions))
    .orderBy(desc(claimOutcomes.createdAt));
}

export async function updateClaimOutcome(id: number, outcome: Partial<InsertClaimOutcome>): Promise<ClaimOutcome> {
  const [updated] = await db
    .update(claimOutcomes)
    .set({ ...outcome, updatedAt: new Date() })
    .where(eq(claimOutcomes.id, id))
    .returning();
  return updated;
}

export async function getClaimOutcomeById(id: number): Promise<ClaimOutcome | undefined> {
  const [outcome] = await db
    .select()
    .from(claimOutcomes)
    .where(eq(claimOutcomes.id, id));
  return outcome;
}

export async function getClaimOutcomesForTraining(minDataPoints: number = 100): Promise<ClaimOutcome[]> {
  return await db
    .select()
    .from(claimOutcomes)
    .where(and(
      eq(claimOutcomes.isTrainingData, true),
      sql`${claimOutcomes.allowedAmount} IS NOT NULL`,
      sql`${claimOutcomes.paidAmount} IS NOT NULL`
    ))
    .orderBy(desc(claimOutcomes.serviceDate))
    .limit(minDataPoints);
}
