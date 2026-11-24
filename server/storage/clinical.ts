import {
  soapNotes,
  soapNoteDrafts,
  treatmentSessions,
  patients,
  treatmentPlans,
  treatmentGoals,
  treatmentObjectives,
  treatmentInterventions,
  goalProgressNotes,
  soapNoteGoalProgress,
  outcomeMeasureTemplates,
  patientAssessments,
  assessmentSchedules,
  referralSources,
  referrals,
  referralCommunications,
  therapyBank,
  exerciseBank,
  initialEvaluations,
  users,
  type SoapNote,
  type InsertSoapNote,
  type SoapNoteDraft,
  type InsertSoapNoteDraft,
  type TreatmentPlan,
  type InsertTreatmentPlan,
  type TreatmentGoal,
  type InsertTreatmentGoal,
  type TreatmentObjective,
  type InsertTreatmentObjective,
  type TreatmentIntervention,
  type InsertTreatmentIntervention,
  type GoalProgressNote,
  type InsertGoalProgressNote,
  type SoapNoteGoalProgress,
  type InsertSoapNoteGoalProgress,
  type OutcomeMeasureTemplate,
  type InsertOutcomeMeasureTemplate,
  type PatientAssessment,
  type InsertPatientAssessment,
  type AssessmentSchedule,
  type InsertAssessmentSchedule,
  type ReferralSource,
  type InsertReferralSource,
  type Referral,
  type InsertReferral,
  type ReferralCommunication,
  type InsertReferralCommunication,
  type TherapyBank,
  type InsertTherapyBank,
  type ExerciseBank,
  type InsertExerciseBank,
  type InitialEvaluation,
  type InsertInitialEvaluation,
} from "@shared/schema";
import { db } from "../db";
import { eq, desc, and, gte, lte, isNull, inArray, sql, or } from "drizzle-orm";
import { stripImmutable } from "../utils/sanitizeUpdate";
import {
  checkSoapNoteSigning,
  type SignSoapNoteResult,
  type SoapNoteSigningState,
} from "../utils/soapNoteSigning";
import {
  encryptSoapNoteRecord,
  decryptSoapNoteRecord,
  encryptSoapDraftRecord,
  decryptSoapDraftRecord,
} from "../services/phiEncryptionService";
import { getUser } from "./users";

// ==================== SOAP NOTES ====================

export async function createSoapNote(soapNote: InsertSoapNote): Promise<SoapNote> {
  let cosignStatus = 'not_required';
  if (soapNote.therapistId) {
    const therapist = await getUser(soapNote.therapistId);
    if (therapist?.requiresCosign) {
      cosignStatus = 'pending';
    }
  }

  const noteWithCosignStatus = { ...soapNote, cosignStatus };
  const encrypted = encryptSoapNoteRecord(noteWithCosignStatus as any);
  const [created] = await db.insert(soapNotes).values(encrypted as any).returning();
  return decryptSoapNoteRecord(created) as SoapNote;
}

export async function getSoapNotes(practiceId?: number): Promise<SoapNote[]> {
  if (practiceId) {
    const results = await db
      .select({
        id: soapNotes.id,
        sessionId: soapNotes.sessionId,
        subjective: soapNotes.subjective,
        objective: soapNotes.objective,
        assessment: soapNotes.assessment,
        plan: soapNotes.plan,
        location: soapNotes.location,
        sessionType: soapNotes.sessionType,
        interventions: soapNotes.interventions,
        progressNotes: soapNotes.progressNotes,
        homeProgram: soapNotes.homeProgram,
        aiSuggestedCptCodes: soapNotes.aiSuggestedCptCodes,
        originalCptCode: soapNotes.originalCptCode,
        optimizedCptCode: soapNotes.optimizedCptCode,
        cptOptimizationReason: soapNotes.cptOptimizationReason,
        dataSource: soapNotes.dataSource,
        createdAt: soapNotes.createdAt,
        updatedAt: soapNotes.updatedAt,
      })
      .from(soapNotes)
      .innerJoin(treatmentSessions, eq(soapNotes.sessionId, treatmentSessions.id))
      .where(eq(treatmentSessions.practiceId, practiceId))
      .orderBy(desc(soapNotes.createdAt));
    return results.map((r: any) => decryptSoapNoteRecord(r) as SoapNote);
  }
  const rows = await db.select().from(soapNotes).orderBy(desc(soapNotes.createdAt));
  return rows.map((r: any) => decryptSoapNoteRecord(r) as SoapNote);
}

export async function getSoapNote(id: number): Promise<SoapNote | undefined> {
  const [soapNote] = await db.select().from(soapNotes).where(eq(soapNotes.id, id));
  return soapNote ? decryptSoapNoteRecord(soapNote) as SoapNote : undefined;
}

/**
 * Pre-charting helper: return the N most recent SOAP notes for a patient,
 * scoped to a practice (tenant guard happens here, not at the route).
 *
 * Used by both the SOAP-creation UI (side panel showing prior session
 * context) and the get_prior_session_notes Blanche tool. Joins through
 * treatment_sessions because soap_notes itself has no patientId column
 * (FK chain: soap_note → treatment_session → patient).
 *
 * Returns the notes ordered by session date desc, so index 0 is the most
 * recent. Signed and unsigned notes both included — the caller decides
 * whether to filter (pre-charting often wants the LAST SIGNED note as
 * the canonical "what we did last time").
 */
export async function getRecentSoapNotesForPatient(
  patientId: number,
  practiceId: number,
  limit = 5,
): Promise<SoapNote[]> {
  const rows = await db
    .select({
      id: soapNotes.id,
      sessionId: soapNotes.sessionId,
      subjective: soapNotes.subjective,
      objective: soapNotes.objective,
      assessment: soapNotes.assessment,
      plan: soapNotes.plan,
      location: soapNotes.location,
      sessionType: soapNotes.sessionType,
      interventions: soapNotes.interventions,
      progressNotes: soapNotes.progressNotes,
      homeProgram: soapNotes.homeProgram,
      aiSuggestedCptCodes: soapNotes.aiSuggestedCptCodes,
      originalCptCode: soapNotes.originalCptCode,
      optimizedCptCode: soapNotes.optimizedCptCode,
      cptOptimizationReason: soapNotes.cptOptimizationReason,
      dataSource: soapNotes.dataSource,
      therapistId: soapNotes.therapistId,
      therapistSignedAt: soapNotes.therapistSignedAt,
      therapistSignedName: soapNotes.therapistSignedName,
      createdAt: soapNotes.createdAt,
      updatedAt: soapNotes.updatedAt,
    })
    .from(soapNotes)
    .innerJoin(treatmentSessions, eq(soapNotes.sessionId, treatmentSessions.id))
    .where(
      and(
        eq(treatmentSessions.patientId, patientId),
        eq(treatmentSessions.practiceId, practiceId),
      ),
    )
    .orderBy(desc(treatmentSessions.sessionDate), desc(soapNotes.createdAt))
    .limit(Math.max(1, Math.min(limit, 20))); // bound 1..20 — defensive
  return rows.map((r: any) => decryptSoapNoteRecord(r) as SoapNote);
}

export async function getSoapNoteBySession(sessionId: number): Promise<SoapNote | undefined> {
  const [soapNote] = await db.select().from(soapNotes).where(eq(soapNotes.sessionId, sessionId));
  return soapNote ? decryptSoapNoteRecord(soapNote) as SoapNote : undefined;
}

/**
 * What a signing decision needs to know about a note, without reading the
 * note itself: whose it is (the practice of its session and of that
 * session's patient), its recorded author and whether it is signed.
 * Undefined when the note does not exist.
 */
export async function getSoapNoteSigningState(id: number): Promise<SoapNoteSigningState | undefined> {
  const [row] = await db
    .select({
      sessionPracticeId: treatmentSessions.practiceId,
      patientPracticeId: patients.practiceId,
      therapistId: soapNotes.therapistId,
      therapistSignedAt: soapNotes.therapistSignedAt,
      therapistSignedName: soapNotes.therapistSignedName,
    })
    .from(soapNotes)
    .innerJoin(treatmentSessions, eq(soapNotes.sessionId, treatmentSessions.id))
    .innerJoin(patients, eq(treatmentSessions.patientId, patients.id))
    .where(eq(soapNotes.id, id));
  return row;
}

/**
 * Sign a note of `practiceId` as signatureData.therapistId -- once.
 *
 * Every rule is a condition of the single UPDATE, so it holds however many
 * requests arrive together and whichever caller (web route, assistant tool,
 * MCP tool) they come from:
 *  - the note is unsigned (a signature is never overwritten);
 *  - its recorded author is empty or is the signer (an author is never
 *    replaced; an empty one is filled with the signer);
 *  - it belongs to `practiceId`: its session is filed under that practice
 *    and the session's patient is a patient of it.
 * Only the signature fields, the (empty) author and updatedAt are written;
 * the co-sign fields are not touched.
 *
 * When the UPDATE changes no row the note is read back and the reason is
 * reported (missing / foreign / already_signed / not_author) rather than
 * guessed. A request that lost a race to another signer therefore reports
 * already_signed with the winner's name and time.
 */
export async function signSoapNote(id: number, practiceId: number, signatureData: {
  therapistId: string;
  therapistSignature: string;
  therapistSignedAt: Date;
  therapistSignedName: string;
  therapistCredentials: string;
  signatureIpAddress: string;
}): Promise<SignSoapNoteResult<SoapNote>> {
  const signerId = signatureData.therapistId;
  const sessionsOfPractice = db
    .select({ id: treatmentSessions.id })
    .from(treatmentSessions)
    .innerJoin(patients, eq(treatmentSessions.patientId, patients.id))
    .where(practiceSoapNoteScope(practiceId));

  // Second pass only if the note read back as signable after an UPDATE that
  // wrote nothing, which no ordinary sequence of requests produces.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [updated] = await db
      .update(soapNotes)
      .set({
        therapistId: sql`COALESCE(${soapNotes.therapistId}, ${signerId})`,
        therapistSignature: signatureData.therapistSignature,
        therapistSignedAt: signatureData.therapistSignedAt,
        therapistSignedName: signatureData.therapistSignedName,
        therapistCredentials: signatureData.therapistCredentials,
        signatureIpAddress: signatureData.signatureIpAddress,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(soapNotes.id, id),
          isNull(soapNotes.therapistSignedAt),
          or(isNull(soapNotes.therapistId), eq(soapNotes.therapistId, signerId)),
          inArray(soapNotes.sessionId, sessionsOfPractice)
        )
      )
      .returning();
    if (updated) return { outcome: 'signed', note: decryptSoapNoteRecord(updated) as SoapNote };

    const check = checkSoapNoteSigning(await getSoapNoteSigningState(id), practiceId, signerId);
    if (check.outcome !== 'signable') return check;
  }
  return { outcome: 'conflict' };
}

export async function updateSoapNoteCosignStatus(id: number, data: {
  cosignedBy?: string;
  cosignedAt?: Date;
  cosignStatus: string;
  cosignRejectionReason?: string;
}): Promise<SoapNote | undefined> {
  const [updated] = await db
    .update(soapNotes)
    .set({
      cosignedBy: data.cosignedBy,
      cosignedAt: data.cosignedAt,
      cosignStatus: data.cosignStatus,
      cosignRejectionReason: data.cosignRejectionReason,
      updatedAt: new Date()
    })
    .where(eq(soapNotes.id, id))
    .returning();
  return updated ? decryptSoapNoteRecord(updated) as SoapNote : undefined;
}

/**
 * Notes awaiting co-signature by `supervisorId`, within ONE practice.
 *
 * Two conditions, both in the query: the note's therapist names this
 * supervisor (as before), and the note belongs to `practiceId` -- its
 * session is filed under that practice and the session's patient is a
 * patient of it (practiceSoapNoteScope, the same rule as the note list).
 * The supervisor link alone used to be the only condition, so a link that
 * crossed practices returned another practice's notes. Soft-deleted
 * patients are not filtered out, as before.
 */
export async function getPendingCosignNotes(supervisorId: string, practiceId: number): Promise<SoapNote[]> {
  const superviseeIds = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.supervisorId, supervisorId));

  if (superviseeIds.length === 0) return [];

  const ids = superviseeIds.map((s: { id: string }) => s.id);
  const rows = await db
    .select({ note: soapNotes })
    .from(soapNotes)
    .innerJoin(treatmentSessions, eq(soapNotes.sessionId, treatmentSessions.id))
    .innerJoin(patients, eq(treatmentSessions.patientId, patients.id))
    .where(
      and(
        eq(soapNotes.cosignStatus, 'pending'),
        inArray(soapNotes.therapistId, ids),
        practiceSoapNoteScope(practiceId)
      )
    )
    .orderBy(desc(soapNotes.createdAt));

  return rows.map((r: any) => decryptSoapNoteRecord(r.note) as SoapNote);
}

export async function getAllSoapNotes(opts?: { limit?: number; offset?: number }): Promise<SoapNote[]> {
  let query = db.select().from(soapNotes).orderBy(desc(soapNotes.createdAt)).$dynamic();
  if (opts?.limit) query = query.limit(opts.limit);
  if (opts?.offset) query = query.offset(opts.offset);
  const rows = await query;
  return rows.map((r: any) => decryptSoapNoteRecord(r) as SoapNote);
}

export async function countAllSoapNotes(): Promise<number> {
  const [result] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(soapNotes);
  return result?.total ?? 0;
}

/**
 * SOAP notes of ONE practice. A note has no practice column of its own: it
 * belongs to its treatment session, and the session to a patient. Both are
 * checked in the query -- the session must be filed under `practiceId` and
 * its patient must be a patient of that same practice -- so no other
 * practice's notes are read at all (nothing is loaded and then filtered).
 *
 * Soft-deleted (erased) patients are NOT filtered out here; the note list
 * showed their notes before and still does.
 */
function practiceSoapNoteScope(practiceId: number) {
  return and(eq(treatmentSessions.practiceId, practiceId), eq(patients.practiceId, practiceId));
}

export async function getSoapNotesForPractice(
  practiceId: number,
  opts?: { limit?: number; offset?: number },
): Promise<SoapNote[]> {
  let query = db
    .select({ note: soapNotes })
    .from(soapNotes)
    .innerJoin(treatmentSessions, eq(soapNotes.sessionId, treatmentSessions.id))
    .innerJoin(patients, eq(treatmentSessions.patientId, patients.id))
    .where(practiceSoapNoteScope(practiceId))
    .orderBy(desc(soapNotes.createdAt), desc(soapNotes.id))
    .$dynamic();
  if (opts?.limit) query = query.limit(opts.limit);
  if (opts?.offset) query = query.offset(opts.offset);
  const rows = await query;
  return rows.map((r: any) => decryptSoapNoteRecord(r.note) as SoapNote);
}

export async function countSoapNotesForPractice(practiceId: number): Promise<number> {
  const [result] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(soapNotes)
    .innerJoin(treatmentSessions, eq(soapNotes.sessionId, treatmentSessions.id))
    .innerJoin(patients, eq(treatmentSessions.patientId, patients.id))
    .where(practiceSoapNoteScope(practiceId));
  return result?.total ?? 0;
}

/**
 * Who a SOAP note belongs to, without reading the note itself: the practice
 * its session is filed under and the practice of that session's patient.
 * Undefined when the note does not exist. Callers authorize on this BEFORE
 * loading or changing the note.
 */
export async function getSoapNoteOwnership(
  id: number,
): Promise<{ sessionPracticeId: number; patientPracticeId: number } | undefined> {
  const [row] = await db
    .select({
      sessionPracticeId: treatmentSessions.practiceId,
      patientPracticeId: patients.practiceId,
    })
    .from(soapNotes)
    .innerJoin(treatmentSessions, eq(soapNotes.sessionId, treatmentSessions.id))
    .innerJoin(patients, eq(treatmentSessions.patientId, patients.id))
    .where(eq(soapNotes.id, id));
  return row;
}

// ==================== SOAP NOTE DRAFTS ====================
// One in-progress draft per (therapistId, patientId). Upsert on save; the
// unique partial index in migrations/add_soap_draft_columns.sql enforces this.

export async function getSoapDraftForTherapistPatient(
  practiceId: number,
  therapistId: string,
  patientId: number,
): Promise<SoapNoteDraft | null> {
  const [row] = await db
    .select()
    .from(soapNoteDrafts)
    .where(
      and(
        eq(soapNoteDrafts.practiceId, practiceId),
        eq(soapNoteDrafts.therapistId, therapistId),
        eq(soapNoteDrafts.patientId, patientId),
      ),
    )
    .limit(1);
  return row ? (decryptSoapDraftRecord(row) as SoapNoteDraft) : null;
}

export async function upsertSoapDraft(draft: InsertSoapNoteDraft): Promise<SoapNoteDraft> {
  if (!draft.practiceId || !draft.therapistId || !draft.patientId) {
    throw new Error('practiceId, therapistId, and patientId are required');
  }
  const encrypted = encryptSoapDraftRecord({
    ...draft,
    lastSavedAt: new Date(),
    updatedAt: new Date(),
  });

  // Atomic upsert — relies on the unique index on (therapist_id, patient_id).
  // Avoids the find-then-write race where two concurrent autosaves both miss
  // the SELECT and then collide on INSERT.
  const [row] = await db
    .insert(soapNoteDrafts)
    .values(encrypted as any)
    .onConflictDoUpdate({
      target: [soapNoteDrafts.therapistId, soapNoteDrafts.patientId],
      set: encrypted as any,
    })
    .returning();
  return decryptSoapDraftRecord(row) as SoapNoteDraft;
}

export async function deleteSoapDraft(
  practiceId: number,
  therapistId: string,
  draftId: number,
): Promise<boolean> {
  const result = await db
    .delete(soapNoteDrafts)
    .where(
      and(
        eq(soapNoteDrafts.id, draftId),
        eq(soapNoteDrafts.practiceId, practiceId),
        eq(soapNoteDrafts.therapistId, therapistId),
      ),
    )
    .returning({ id: soapNoteDrafts.id });
  return result.length > 0;
}

// ==================== TREATMENT PLANS ====================

export async function createTreatmentPlan(plan: InsertTreatmentPlan): Promise<TreatmentPlan> {
  const [created] = await db.insert(treatmentPlans).values(plan).returning();
  return created;
}

export async function getTreatmentPlans(practiceId: number, filters?: {
  patientId?: number;
  status?: string;
  therapistId?: string;
}): Promise<TreatmentPlan[]> {
  const conditions: any[] = [eq(treatmentPlans.practiceId, practiceId)];
  if (filters?.patientId) conditions.push(eq(treatmentPlans.patientId, filters.patientId));
  if (filters?.status) conditions.push(eq(treatmentPlans.status, filters.status));
  if (filters?.therapistId) conditions.push(eq(treatmentPlans.therapistId, filters.therapistId));

  return await db
    .select()
    .from(treatmentPlans)
    .where(and(...conditions))
    .orderBy(desc(treatmentPlans.createdAt));
}

export async function getTreatmentPlan(id: number): Promise<TreatmentPlan | undefined> {
  const [plan] = await db.select().from(treatmentPlans).where(eq(treatmentPlans.id, id));
  return plan;
}

export async function updateTreatmentPlan(id: number, updates: Partial<InsertTreatmentPlan>): Promise<TreatmentPlan | undefined> {
  const [updated] = await db
    .update(treatmentPlans)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(treatmentPlans.id, id))
    .returning();
  return updated;
}

export async function getTreatmentPlanWithDetails(id: number): Promise<{
  plan: TreatmentPlan;
  goals: TreatmentGoal[];
  objectives: TreatmentObjective[];
  interventions: TreatmentIntervention[];
} | null> {
  const plan = await getTreatmentPlan(id);
  if (!plan) return null;

  const goals = await getTreatmentGoals(id);
  const interventions = await getTreatmentInterventions(id);

  const allObjectives: TreatmentObjective[] = [];
  for (const goal of goals) {
    const objs = await getTreatmentObjectives(goal.id);
    allObjectives.push(...objs);
  }

  return { plan, goals, objectives: allObjectives, interventions };
}

export async function getPatientTreatmentPlans(patientId: number): Promise<TreatmentPlan[]> {
  return await db
    .select()
    .from(treatmentPlans)
    .where(eq(treatmentPlans.patientId, patientId))
    .orderBy(desc(treatmentPlans.createdAt));
}

export async function getActiveTreatmentPlan(patientId: number): Promise<TreatmentPlan | undefined> {
  const plans = await db
    .select()
    .from(treatmentPlans)
    .where(and(
      eq(treatmentPlans.patientId, patientId),
      or(
        eq(treatmentPlans.status, 'active'),
        eq(treatmentPlans.status, 'in_progress')
      )
    ))
    .orderBy(desc(treatmentPlans.createdAt))
    .limit(1);
  return plans[0];
}

// ==================== TREATMENT GOALS ====================

export async function createTreatmentGoal(goal: InsertTreatmentGoal): Promise<TreatmentGoal> {
  const [created] = await db.insert(treatmentGoals).values(goal).returning();
  return created;
}

export async function getTreatmentGoals(treatmentPlanId: number): Promise<TreatmentGoal[]> {
  return await db
    .select()
    .from(treatmentGoals)
    .where(eq(treatmentGoals.treatmentPlanId, treatmentPlanId))
    .orderBy(treatmentGoals.goalNumber);
}

export async function getTreatmentGoal(id: number): Promise<TreatmentGoal | undefined> {
  const [goal] = await db.select().from(treatmentGoals).where(eq(treatmentGoals.id, id));
  return goal;
}

export async function updateTreatmentGoal(id: number, updates: Partial<InsertTreatmentGoal> & {
  progressPercentage?: number;
  lastUpdated?: Date;
}): Promise<TreatmentGoal | undefined> {
  const [updated] = await db
    .update(treatmentGoals)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(treatmentGoals.id, id))
    .returning();
  return updated;
}

export async function deleteTreatmentGoal(id: number): Promise<void> {
  await db.delete(treatmentObjectives).where(eq(treatmentObjectives.goalId, id));
  await db.delete(goalProgressNotes).where(eq(goalProgressNotes.goalId, id));
  await db.delete(treatmentGoals).where(eq(treatmentGoals.id, id));
}

// ==================== TREATMENT OBJECTIVES ====================

export async function createTreatmentObjective(objective: InsertTreatmentObjective): Promise<TreatmentObjective> {
  const [created] = await db.insert(treatmentObjectives).values(objective).returning();
  return created;
}

export async function getTreatmentObjectives(goalId: number): Promise<TreatmentObjective[]> {
  return await db
    .select()
    .from(treatmentObjectives)
    .where(eq(treatmentObjectives.goalId, goalId))
    .orderBy(treatmentObjectives.objectiveNumber);
}

export async function getTreatmentObjective(id: number): Promise<TreatmentObjective | undefined> {
  const [obj] = await db.select().from(treatmentObjectives).where(eq(treatmentObjectives.id, id));
  return obj;
}

export async function updateTreatmentObjective(id: number, updates: Partial<InsertTreatmentObjective> & {
  progressPercentage?: number;
}): Promise<TreatmentObjective | undefined> {
  const [updated] = await db
    .update(treatmentObjectives)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(treatmentObjectives.id, id))
    .returning();
  return updated;
}

export async function deleteTreatmentObjective(id: number): Promise<void> {
  await db.delete(treatmentObjectives).where(eq(treatmentObjectives.id, id));
}

// ==================== TREATMENT INTERVENTIONS ====================

export async function createTreatmentIntervention(intervention: InsertTreatmentIntervention): Promise<TreatmentIntervention> {
  const [created] = await db.insert(treatmentInterventions).values(intervention).returning();
  return created;
}

export async function getTreatmentInterventions(treatmentPlanId: number): Promise<TreatmentIntervention[]> {
  return await db
    .select()
    .from(treatmentInterventions)
    .where(eq(treatmentInterventions.treatmentPlanId, treatmentPlanId))
    .orderBy(treatmentInterventions.createdAt);
}

export async function updateTreatmentIntervention(id: number, updates: Partial<InsertTreatmentIntervention>): Promise<TreatmentIntervention | undefined> {
  const [updated] = await db
    .update(treatmentInterventions)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(treatmentInterventions.id, id))
    .returning();
  return updated;
}

export async function deleteTreatmentIntervention(id: number): Promise<void> {
  await db.delete(treatmentInterventions).where(eq(treatmentInterventions.id, id));
}

// ==================== GOAL PROGRESS NOTES ====================

export async function createGoalProgressNote(note: InsertGoalProgressNote): Promise<GoalProgressNote> {
  const [created] = await db.insert(goalProgressNotes).values(note).returning();

  if (note.progressRating) {
    await db
      .update(treatmentGoals)
      .set({ progressPercentage: note.progressRating * 10, updatedAt: new Date() })
      .where(eq(treatmentGoals.id, note.goalId));
  }

  return created;
}

export async function getGoalProgressNotes(goalId: number): Promise<GoalProgressNote[]> {
  return await db
    .select()
    .from(goalProgressNotes)
    .where(eq(goalProgressNotes.goalId, goalId))
    .orderBy(desc(goalProgressNotes.createdAt));
}

export async function getSessionProgressNotes(sessionId: number): Promise<GoalProgressNote[]> {
  return await db
    .select()
    .from(goalProgressNotes)
    .where(eq(goalProgressNotes.sessionId, sessionId))
    .orderBy(desc(goalProgressNotes.createdAt));
}

// ==================== SOAP NOTE GOAL PROGRESS ====================

export async function createSoapNoteGoalProgress(entry: InsertSoapNoteGoalProgress): Promise<SoapNoteGoalProgress> {
  const [created] = await db.insert(soapNoteGoalProgress).values(entry).returning();

  if (entry.progressPercentage != null) {
    await db
      .update(treatmentGoals)
      .set({ progressPercentage: entry.progressPercentage, updatedAt: new Date() })
      .where(eq(treatmentGoals.id, entry.goalId));
  }

  return created;
}

export async function getSoapNoteGoalProgressBySoapNote(soapNoteId: number): Promise<SoapNoteGoalProgress[]> {
  return await db
    .select()
    .from(soapNoteGoalProgress)
    .where(eq(soapNoteGoalProgress.soapNoteId, soapNoteId));
}

export async function getSoapNoteGoalProgressByGoal(goalId: number): Promise<SoapNoteGoalProgress[]> {
  return await db
    .select()
    .from(soapNoteGoalProgress)
    .where(eq(soapNoteGoalProgress.goalId, goalId))
    .orderBy(desc(soapNoteGoalProgress.createdAt));
}

export async function getSoapNoteGoalProgressByGoalWithDetails(goalId: number): Promise<Array<{
  progress: SoapNoteGoalProgress;
  soapNote: SoapNote | null;
}>> {
  const progressList = await getSoapNoteGoalProgressByGoal(goalId);
  return await Promise.all(progressList.map(async (progress) => {
    const [note] = await db.select().from(soapNotes).where(eq(soapNotes.id, progress.soapNoteId));
    return {
      progress,
      soapNote: note ? decryptSoapNoteRecord(note) as SoapNote : null,
    };
  }));
}

// ==================== TREATMENT PLAN ANALYTICS ====================

export async function getTreatmentPlanStats(practiceId: number): Promise<{
  totalActive: number;
  totalCompleted: number;
  avgGoalsPerPlan: number;
  avgProgressPercentage: number;
  plansNeedingReview: number;
}> {
  const plans = await db.select().from(treatmentPlans).where(eq(treatmentPlans.practiceId, practiceId));

  const totalActive = plans.filter((p: TreatmentPlan) => p.status === 'active' || p.status === 'in_progress').length;
  const totalCompleted = plans.filter((p: TreatmentPlan) => p.status === 'completed').length;

  const allGoals = await db
    .select()
    .from(treatmentGoals)
    .where(inArray(treatmentGoals.treatmentPlanId, plans.map((p: TreatmentPlan) => p.id)));

  const avgGoalsPerPlan = plans.length > 0 ? allGoals.length / plans.length : 0;
  const avgProgressPercentage = allGoals.length > 0
    ? allGoals.reduce((sum: number, g: TreatmentGoal) => sum + (g.progressPercentage || 0), 0) / allGoals.length
    : 0;

  const reviewDate = new Date();
  reviewDate.setDate(reviewDate.getDate() + 7);
  const plansNeedingReview = plans.filter((p: TreatmentPlan) =>
    p.nextReviewDate && new Date(p.nextReviewDate) <= reviewDate
  ).length;

  return { totalActive, totalCompleted, avgGoalsPerPlan, avgProgressPercentage, plansNeedingReview };
}

export async function getPlansNeedingReview(practiceId: number, daysAhead: number = 7): Promise<TreatmentPlan[]> {
  const reviewDate = new Date();
  reviewDate.setDate(reviewDate.getDate() + daysAhead);

  return await db
    .select()
    .from(treatmentPlans)
    .where(and(
      eq(treatmentPlans.practiceId, practiceId),
      or(
        eq(treatmentPlans.status, 'active'),
        eq(treatmentPlans.status, 'in_progress')
      ),
      lte(treatmentPlans.nextReviewDate, reviewDate.toISOString().split('T')[0])
    ))
    .orderBy(treatmentPlans.nextReviewDate);
}

// ==================== OUTCOME MEASURE TEMPLATES ====================

export async function createOutcomeMeasureTemplate(template: InsertOutcomeMeasureTemplate): Promise<OutcomeMeasureTemplate> {
  const [created] = await db.insert(outcomeMeasureTemplates).values(template).returning();
  return created;
}

export async function getOutcomeMeasureTemplates(practiceId?: number): Promise<OutcomeMeasureTemplate[]> {
  if (practiceId) {
    return await db
      .select()
      .from(outcomeMeasureTemplates)
      .where(or(
        isNull(outcomeMeasureTemplates.practiceId),
        eq(outcomeMeasureTemplates.practiceId, practiceId)
      ))
      .orderBy(outcomeMeasureTemplates.name);
  }
  return await db.select().from(outcomeMeasureTemplates).orderBy(outcomeMeasureTemplates.name);
}

export async function getOutcomeMeasureTemplate(id: number): Promise<OutcomeMeasureTemplate | undefined> {
  const [template] = await db.select().from(outcomeMeasureTemplates).where(eq(outcomeMeasureTemplates.id, id));
  return template;
}

export async function updateOutcomeMeasureTemplate(id: number, updates: Partial<InsertOutcomeMeasureTemplate>): Promise<OutcomeMeasureTemplate | undefined> {
  const [updated] = await db
    .update(outcomeMeasureTemplates)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(outcomeMeasureTemplates.id, id))
    .returning();
  return updated;
}

export async function getTemplatesByCategory(category: string, practiceId?: number): Promise<OutcomeMeasureTemplate[]> {
  const conditions: any[] = [eq(outcomeMeasureTemplates.category, category)];
  if (practiceId) {
    conditions.push(or(
      isNull(outcomeMeasureTemplates.practiceId),
      eq(outcomeMeasureTemplates.practiceId, practiceId)
    ));
  }

  return await db
    .select()
    .from(outcomeMeasureTemplates)
    .where(and(...conditions))
    .orderBy(outcomeMeasureTemplates.name);
}

// ==================== PATIENT ASSESSMENTS ====================

export async function createPatientAssessment(assessment: InsertPatientAssessment): Promise<PatientAssessment> {
  const [created] = await db.insert(patientAssessments).values(assessment).returning();
  return created;
}

export async function getPatientAssessments(patientId: number, templateId?: number): Promise<PatientAssessment[]> {
  const conditions: any[] = [eq(patientAssessments.patientId, patientId)];
  if (templateId) conditions.push(eq(patientAssessments.templateId, templateId));

  return await db
    .select()
    .from(patientAssessments)
    .where(and(...conditions))
    .orderBy(desc(patientAssessments.administeredAt));
}

export async function getPatientAssessment(id: number): Promise<PatientAssessment | undefined> {
  const [assessment] = await db.select().from(patientAssessments).where(eq(patientAssessments.id, id));
  return assessment;
}

export async function getLatestPatientAssessment(patientId: number, templateId: number): Promise<PatientAssessment | undefined> {
  const [assessment] = await db
    .select()
    .from(patientAssessments)
    .where(and(
      eq(patientAssessments.patientId, patientId),
      eq(patientAssessments.templateId, templateId)
    ))
    .orderBy(desc(patientAssessments.administeredAt))
    .limit(1);
  return assessment;
}

export async function updatePatientAssessment(id: number, updates: Partial<InsertPatientAssessment>): Promise<PatientAssessment | undefined> {
  const [updated] = await db
    .update(patientAssessments)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(patientAssessments.id, id))
    .returning();
  return updated;
}

export async function getPracticeAssessments(practiceId: number, filters?: {
  templateId?: number;
  patientId?: number;
  startDate?: Date;
  endDate?: Date;
}): Promise<PatientAssessment[]> {
  const conditions: any[] = [eq(patientAssessments.practiceId, practiceId)];
  if (filters?.templateId) conditions.push(eq(patientAssessments.templateId, filters.templateId));
  if (filters?.patientId) conditions.push(eq(patientAssessments.patientId, filters.patientId));
  if (filters?.startDate) conditions.push(gte(patientAssessments.administeredAt, filters.startDate));
  if (filters?.endDate) conditions.push(lte(patientAssessments.administeredAt, filters.endDate));

  return await db
    .select()
    .from(patientAssessments)
    .where(and(...conditions))
    .orderBy(desc(patientAssessments.administeredAt));
}

export async function getPatientAssessmentHistory(patientId: number, templateId: number): Promise<{
  assessments: PatientAssessment[];
  trend: 'improving' | 'stable' | 'declining' | 'insufficient_data';
  latestScore: number | null;
  changeFromBaseline: number | null;
}> {
  const assessments = await getPatientAssessments(patientId, templateId);

  if (assessments.length < 2) {
    return {
      assessments,
      trend: 'insufficient_data',
      latestScore: assessments[0]?.totalScore ?? null,
      changeFromBaseline: null,
    };
  }

  const latest = assessments[0];
  const baseline = assessments[assessments.length - 1];
  const latestScore = latest.totalScore;
  const baselineScore = baseline.totalScore;

  let changeFromBaseline: number | null = null;
  if (latestScore != null && baselineScore != null) {
    changeFromBaseline = latestScore - baselineScore;
  }

  const recentScores = assessments.slice(0, Math.min(3, assessments.length)).map(a => a.totalScore ?? 0);
  let trend: 'improving' | 'stable' | 'declining' | 'insufficient_data' = 'stable';
  if (recentScores.length >= 2) {
    const avgChange = (recentScores[0] - recentScores[recentScores.length - 1]) / (recentScores.length - 1);
    if (avgChange < -2) trend = 'improving';
    else if (avgChange > 2) trend = 'declining';
    else trend = 'stable';
  }

  return { assessments, trend, latestScore: latestScore ?? null, changeFromBaseline };
}

// ==================== ASSESSMENT SCHEDULES ====================

export async function createAssessmentSchedule(schedule: InsertAssessmentSchedule): Promise<AssessmentSchedule> {
  const [created] = await db.insert(assessmentSchedules).values(schedule).returning();
  return created;
}

export async function getPatientAssessmentSchedules(patientId: number): Promise<AssessmentSchedule[]> {
  return await db
    .select()
    .from(assessmentSchedules)
    .where(eq(assessmentSchedules.patientId, patientId))
    .orderBy(assessmentSchedules.nextDueAt);
}

export async function getAssessmentSchedule(id: number): Promise<AssessmentSchedule | undefined> {
  const [schedule] = await db.select().from(assessmentSchedules).where(eq(assessmentSchedules.id, id));
  return schedule;
}

export async function updateAssessmentSchedule(id: number, updates: Partial<InsertAssessmentSchedule>): Promise<AssessmentSchedule | undefined> {
  const [updated] = await db
    .update(assessmentSchedules)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(assessmentSchedules.id, id))
    .returning();
  return updated;
}

export async function deleteAssessmentSchedule(id: number): Promise<void> {
  await db.delete(assessmentSchedules).where(eq(assessmentSchedules.id, id));
}

export async function getDueAssessments(practiceId: number): Promise<AssessmentSchedule[]> {
  const today = new Date();
  return await db
    .select()
    .from(assessmentSchedules)
    .where(and(
      eq(assessmentSchedules.practiceId, practiceId),
      eq(assessmentSchedules.isActive, true),
      lte(assessmentSchedules.nextDueAt, today)
    ))
    .orderBy(assessmentSchedules.nextDueAt);
}

// ==================== OUTCOME MEASURE ANALYTICS ====================

export async function getOutcomeMeasureStats(practiceId: number, templateId?: number): Promise<{
  totalAssessments: number;
  avgScore: number;
  improvementRate: number;
  bySeverity: { severity: string; count: number }[];
}> {
  const conditions: any[] = [eq(patientAssessments.practiceId, practiceId)];
  if (templateId) conditions.push(eq(patientAssessments.templateId, templateId));

  const assessments = await db
    .select()
    .from(patientAssessments)
    .where(and(...conditions));

  const totalAssessments = assessments.length;
  const avgScore = totalAssessments > 0
    ? assessments.reduce((sum: number, a: PatientAssessment) => sum + (a.totalScore || 0), 0) / totalAssessments
    : 0;

  const assessmentsWithChange = assessments.filter((a: PatientAssessment) => a.scoreChange !== null);
  const improved = assessmentsWithChange.filter((a: PatientAssessment) => (a.scoreChange || 0) < 0).length;
  const improvementRate = assessmentsWithChange.length > 0 ? (improved / assessmentsWithChange.length) * 100 : 0;

  const severityCounts: Record<string, number> = {};
  for (const a of assessments) {
    const sev = a.severity || 'unknown';
    severityCounts[sev] = (severityCounts[sev] || 0) + 1;
  }
  const bySeverity = Object.entries(severityCounts).map(([severity, count]) => ({ severity, count }));

  return { totalAssessments, avgScore, improvementRate, bySeverity };
}

// ==================== REFERRAL SOURCES ====================

export async function createReferralSource(source: InsertReferralSource): Promise<ReferralSource> {
  const [created] = await db.insert(referralSources).values(source).returning();
  return created;
}

export async function getReferralSources(practiceId: number, filters?: {
  type?: string;
  isActive?: boolean;
}): Promise<ReferralSource[]> {
  const conditions: any[] = [eq(referralSources.practiceId, practiceId)];
  if (filters?.type) conditions.push(eq(referralSources.type, filters.type));
  if (filters?.isActive !== undefined) conditions.push(eq(referralSources.isActive, filters.isActive));

  return await db
    .select()
    .from(referralSources)
    .where(and(...conditions))
    .orderBy(referralSources.name);
}

export async function getReferralSource(id: number): Promise<ReferralSource | undefined> {
  const [source] = await db.select().from(referralSources).where(eq(referralSources.id, id));
  return source;
}

export async function updateReferralSource(id: number, updates: Partial<InsertReferralSource>): Promise<ReferralSource | undefined> {
  const [updated] = await db
    .update(referralSources)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(referralSources.id, id))
    .returning();
  return updated;
}

export async function deleteReferralSource(id: number): Promise<void> {
  await db.delete(referralSources).where(eq(referralSources.id, id));
}

// ==================== REFERRALS ====================

export async function createReferral(referral: InsertReferral): Promise<Referral> {
  const [created] = await db.insert(referrals).values(referral).returning();
  return created;
}

export async function getReferrals(practiceId: number, filters?: {
  patientId?: number;
  status?: string;
  referralSourceId?: number;
  startDate?: Date;
  endDate?: Date;
}): Promise<Referral[]> {
  const conditions: any[] = [eq(referrals.practiceId, practiceId)];
  if (filters?.patientId) conditions.push(eq(referrals.patientId, filters.patientId));
  if (filters?.status) conditions.push(eq(referrals.status, filters.status));
  if (filters?.referralSourceId) conditions.push(eq(referrals.referralSourceId, filters.referralSourceId));
  if (filters?.startDate) conditions.push(gte(referrals.referralDate, filters.startDate.toISOString().split('T')[0]));
  if (filters?.endDate) conditions.push(lte(referrals.referralDate, filters.endDate.toISOString().split('T')[0]));

  return await db
    .select()
    .from(referrals)
    .where(and(...conditions))
    .orderBy(desc(referrals.createdAt));
}

export async function getReferral(id: number): Promise<Referral | undefined> {
  const [referral] = await db.select().from(referrals).where(eq(referrals.id, id));
  return referral;
}

export async function updateReferral(id: number, updates: Partial<InsertReferral> & {
  completedAt?: Date;
  scheduledAt?: Date;
}): Promise<Referral | undefined> {
  const [updated] = await db
    .update(referrals)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(eq(referrals.id, id))
    .returning();
  return updated;
}

export async function updateReferralStatus(id: number, status: string, userId: string): Promise<Referral | undefined> {
  const updates: any = { status, updatedAt: new Date() };
  if (status === 'completed') updates.completedAt = new Date();
  if (status === 'scheduled') updates.scheduledAt = new Date();

  const [updated] = await db
    .update(referrals)
    .set(updates)
    .where(eq(referrals.id, id))
    .returning();
  return updated;
}

export async function getPatientReferrals(patientId: number): Promise<Referral[]> {
  return await db
    .select()
    .from(referrals)
    .where(eq(referrals.patientId, patientId))
    .orderBy(desc(referrals.createdAt));
}

export async function getPendingReferrals(practiceId: number): Promise<Referral[]> {
  return await db
    .select()
    .from(referrals)
    .where(and(
      eq(referrals.practiceId, practiceId),
      or(
        eq(referrals.status, 'pending'),
        eq(referrals.status, 'sent')
      )
    ))
    .orderBy(referrals.referralDate);
}

export async function getReferralsNeedingFollowUp(practiceId: number): Promise<Referral[]> {
  const threeDaysAgo = new Date();
  threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);

  return await db
    .select()
    .from(referrals)
    .where(and(
      eq(referrals.practiceId, practiceId),
      or(
        eq(referrals.status, 'sent'),
        eq(referrals.status, 'pending')
      ),
      lte(referrals.referralDate, threeDaysAgo.toISOString().split('T')[0])
    ))
    .orderBy(referrals.referralDate);
}

// ==================== REFERRAL COMMUNICATIONS ====================

export async function createReferralCommunication(communication: InsertReferralCommunication): Promise<ReferralCommunication> {
  const [created] = await db.insert(referralCommunications).values(communication).returning();
  return created;
}

export async function getReferralCommunications(referralId: number): Promise<ReferralCommunication[]> {
  return await db
    .select()
    .from(referralCommunications)
    .where(eq(referralCommunications.referralId, referralId))
    .orderBy(desc(referralCommunications.createdAt));
}

// ==================== REFERRAL ANALYTICS ====================

export async function getReferralStats(practiceId: number, startDate?: Date, endDate?: Date): Promise<{
  totalIncoming: number;
  totalOutgoing: number;
  conversionRate: number;
  avgTimeToSchedule: number;
  topSources: { name: string; count: number }[];
  byStatus: { status: string; count: number }[];
}> {
  const conditions: any[] = [eq(referrals.practiceId, practiceId)];
  if (startDate) conditions.push(gte(referrals.referralDate, startDate.toISOString().split('T')[0]));
  if (endDate) conditions.push(lte(referrals.referralDate, endDate.toISOString().split('T')[0]));

  const allReferrals = await db.select().from(referrals).where(and(...conditions));

  const totalIncoming = allReferrals.filter((r: Referral) => r.direction === 'incoming').length;
  const totalOutgoing = allReferrals.filter((r: Referral) => r.direction === 'outgoing').length;

  const incomingScheduled = allReferrals.filter((r: Referral) =>
    r.direction === 'incoming' &&
    (r.status === 'scheduled' || r.status === 'completed')
  ).length;
  const conversionRate = totalIncoming > 0 ? (incomingScheduled / totalIncoming) * 100 : 0;

  const avgTimeToSchedule = 0;

  const sourceCounts: Record<string, number> = {};
  for (const r of allReferrals) {
    if (r.referralSourceId) {
      const key = `source_${r.referralSourceId}`;
      sourceCounts[key] = (sourceCounts[key] || 0) + 1;
    }
  }
  const topSources = Object.entries(sourceCounts)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const statusCounts: Record<string, number> = {};
  for (const r of allReferrals) {
    statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
  }
  const byStatus = Object.entries(statusCounts).map(([status, count]) => ({ status, count }));

  return { totalIncoming, totalOutgoing, conversionRate, avgTimeToSchedule, topSources, byStatus };
}

export async function getReferralWithDetails(id: number): Promise<{
  referral: Referral;
  source: ReferralSource | null;
  communications: ReferralCommunication[];
} | null> {
  const referral = await getReferral(id);
  if (!referral) return null;

  let source: ReferralSource | null = null;
  if (referral.referralSourceId) {
    source = (await getReferralSource(referral.referralSourceId)) ?? null;
  }

  const communications = await getReferralCommunications(id);
  return { referral, source, communications };
}

// ==================== THERAPY BANK ====================

export async function getTherapyBank(practiceId: number): Promise<TherapyBank[]> {
  return await db
    .select()
    .from(therapyBank)
    .where(eq(therapyBank.practiceId, practiceId))
    .orderBy(desc(therapyBank.createdAt));
}

export async function createTherapyBankEntry(entry: InsertTherapyBank): Promise<TherapyBank> {
  const [newEntry] = await db
    .insert(therapyBank)
    .values(entry)
    .returning();
  return newEntry;
}

export async function deleteTherapyBankEntry(id: number): Promise<void> {
  await db.delete(therapyBank).where(eq(therapyBank.id, id));
}

// ==================== EXERCISE BANK ====================

export async function getExerciseBank(practiceId: number, category?: string): Promise<ExerciseBank[]> {
  let query = db
    .select()
    .from(exerciseBank)
    .where(eq(exerciseBank.practiceId, practiceId));

  if (category) {
    query = query.where(and(
      eq(exerciseBank.practiceId, practiceId),
      eq(exerciseBank.category, category)
    )) as any;
  }

  return await query.orderBy(exerciseBank.category, exerciseBank.exerciseName);
}

export async function createExerciseBankEntry(entry: InsertExerciseBank): Promise<ExerciseBank> {
  const [newEntry] = await db
    .insert(exerciseBank)
    .values(entry)
    .returning();
  return newEntry;
}

export async function deleteExerciseBankEntry(id: number): Promise<void> {
  await db.delete(exerciseBank).where(eq(exerciseBank.id, id));
}

// ==================== INITIAL EVALUATIONS ====================
// Initial Evaluation module (eval record + AI write-up + proposals). The
// practiceId is stored on the row and every read takes the caller's
// practiceId so cross-tenant ids simply return undefined/[] (fail closed).

export async function createInitialEvaluation(evaluation: InsertInitialEvaluation): Promise<InitialEvaluation> {
  const [created] = await db.insert(initialEvaluations).values(evaluation).returning();
  return created;
}

export async function getInitialEvaluation(id: number, practiceId: number): Promise<InitialEvaluation | undefined> {
  const [row] = await db
    .select()
    .from(initialEvaluations)
    .where(and(eq(initialEvaluations.id, id), eq(initialEvaluations.practiceId, practiceId)));
  return row;
}

export async function getPatientInitialEvaluations(patientId: number, practiceId: number): Promise<InitialEvaluation[]> {
  return await db
    .select()
    .from(initialEvaluations)
    .where(and(eq(initialEvaluations.patientId, patientId), eq(initialEvaluations.practiceId, practiceId)))
    .orderBy(desc(initialEvaluations.createdAt));
}

export async function updateInitialEvaluation(
  id: number,
  practiceId: number,
  updates: Partial<InsertInitialEvaluation>,
): Promise<InitialEvaluation | undefined> {
  const [updated] = await db
    .update(initialEvaluations)
    .set({ ...stripImmutable(updates), updatedAt: new Date() })
    .where(and(eq(initialEvaluations.id, id), eq(initialEvaluations.practiceId, practiceId)))
    .returning();
  return updated;
}
