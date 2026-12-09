/**
 * Practice-ownership helpers shared by the clinical route files
 * (routes/clinical.ts and routes/treatment-plans.ts).
 *
 * Two different questions are answered here and they are kept apart on
 * purpose:
 *
 *  - "May this CALLER act on this record?"  -> isOwnedByCaller(req, practiceId)
 *  - "May this REFERENCE be stored on that record?" -> the *BelongsTo helpers,
 *    which compare the referenced row with the practice (and patient) of the
 *    record it is being attached to, never with the caller. A platform admin
 *    may act on any practice's record, but a record must still only point at
 *    rows of its own practice and patient.
 */
import { storage } from '../storage';

/**
 * True when the caller may read or write a record whose owning practice is
 * `recordPracticeId`. NULL means the record has no owning practice (a
 * system-wide outcome-measure template) -- ownership cannot be established
 * against any one practice, so only a platform admin may act on it (set
 * server-side from the authenticated user's row and never reachable from
 * request data). Otherwise the record's practice must equal the caller's own,
 * for every caller: a platform admin has no cross-practice reach.
 */
export function isOwnedByCaller(req: any, recordPracticeId: number | null | undefined): boolean {
  if (recordPracticeId == null) return !!req.isPlatformAdmin;
  return recordPracticeId === req.userPracticeId;
}

/** True when the request body carries a value for an optional reference. */
export function hasRef(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** A caller-supplied reference as a positive integer, or null when it is not one. */
export function parseRefId(value: unknown): number | null {
  const n =
    typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value)
    : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * An outcome-measure template may be linked to a record of `practiceId` when
 * it is system-wide (NULL practiceId, shared by design) or that practice's own.
 */
export function isTemplateUsableByPractice(
  template: { practiceId: number | null } | null | undefined,
  practiceId: number,
): boolean {
  return !!template && (template.practiceId == null || template.practiceId === practiceId);
}

/** True when the session exists and belongs to exactly this practice and patient. */
export async function sessionBelongsTo(sessionId: unknown, practiceId: number, patientId: number): Promise<boolean> {
  const id = parseRefId(sessionId);
  if (id === null) return false;
  const session = await storage.getTreatmentSession(id);
  return !!session && session.practiceId === practiceId && session.patientId === patientId;
}

/** True when the treatment plan exists and belongs to exactly this practice and patient. */
export async function treatmentPlanBelongsTo(planId: unknown, practiceId: number, patientId: number): Promise<boolean> {
  const id = parseRefId(planId);
  if (id === null) return false;
  const plan = await storage.getTreatmentPlan(id);
  return !!plan && plan.practiceId === practiceId && plan.patientId === patientId;
}

/** True when the goal exists and sits under exactly this treatment plan. */
export async function goalBelongsToPlan(goalId: unknown, treatmentPlanId: number): Promise<boolean> {
  const id = parseRefId(goalId);
  if (id === null) return false;
  const goal = await storage.getTreatmentGoal(id);
  return !!goal && goal.treatmentPlanId === treatmentPlanId;
}
