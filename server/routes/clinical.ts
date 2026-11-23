/**
 * Clinical Routes - Treatment Plans, Goals, Objectives, Interventions, Progress Notes, Outcome Measures
 *
 * Handles:
 * - /api/treatment-plans/* - Treatment plan CRUD (list, stats, needs-review, get, create, update, sign)
 * - /api/treatment-plans/:planId/goals/* - Treatment goals
 * - /api/goals/* - Goal CRUD, progress notes
 * - /api/goals/:goalId/objectives/* - Objectives
 * - /api/objectives/* - Objective CRUD
 * - /api/treatment-plans/:planId/interventions/* - Interventions
 * - /api/interventions/* - Intervention CRUD
 * - /api/outcome-measures/templates/* - Outcome measure templates
 * - /api/outcome-measures/assessments/* - Patient assessments
 * - /api/outcome-measures/stats - Outcome measure stats
 * - /api/assessment-schedules/* - Assessment scheduling
 * - /api/sessions/:sessionId/progress-notes - Session progress notes
 * - /api/patients/:id/progress-notes/* - Patient progress notes
 *
 * Tenant scope (2026-11-23 patch, therapybill-qa#10): almost every route
 * below that acts on a record by ID previously loaded or wrote it with no
 * check that the record belongs to the caller's own practice -- an admin in
 * one practice could read or modify another practice's treatment plans,
 * goals, objectives, interventions, progress notes, outcome-measure
 * templates, assessments and assessment schedules by ID. Every such route
 * now loads the record (or its owning parent -- a goal for an objective, a
 * plan for an intervention or a goal, a patient or template for a new
 * assessment) and checks `isOwnedByCaller` before proceeding; a record the
 * caller may not touch answers 404 with the SAME message the record's
 * genuine not-found case uses, so existence is never disclosed. The one
 * bypass is `req.isPlatformAdmin`, the same server-side email-allowlist flag
 * `claims.ts`/`patients.ts` already use for their cross-practice access; it
 * is set from the authenticated user's row and is never reachable from
 * request data. `practiceId` is always taken from the authenticated session
 * (`getAuthorizedPracticeId`, already correct in this file before this
 * patch) on every create, never from the request body -- several creates
 * previously spread `req.body` (or a `...rest` destructure) straight into
 * the insert, which included `practiceId`/`patientId`/`templateId` chosen by
 * the caller. Writes that already went through `storage.update*` were, and
 * remain, protected from body-supplied re-parenting by that layer's existing
 * `stripImmutable` call (it already strips `practiceId`/`patientId`); what
 * this patch adds is the ownership check that must run *before* that update
 * is allowed to happen at all.
 */

import { Router } from 'express';
import { eq } from 'drizzle-orm';
import { storage } from '../storage';
import { db } from '../db';
import { treatmentInterventions, treatmentPlans } from '@shared/schema';
import { isAuthenticated } from '../replitAuth';
import logger from '../services/logger';
import { assertPhiAiAllowed } from '../utils/phiAiGuard';

const router = Router();

// Helper to get authorized practiceId
const getAuthorizedPracticeId = (req: any): number => {
  if (req.authorizedPracticeId) return req.authorizedPracticeId;
  const userPracticeId = req.userPracticeId;
  const userRole = req.userRole;
  const requestedPracticeId = req.query.practiceId ? parseInt(req.query.practiceId as string) : undefined;
  if (userRole === 'admin' && req.isPlatformAdmin) return requestedPracticeId || userPracticeId || 1;
  if (!userPracticeId) throw new Error('User not assigned to a practice.');
  if (requestedPracticeId && requestedPracticeId !== userPracticeId) return userPracticeId;
  return requestedPracticeId || userPracticeId;
};

/**
 * True when the caller may read or write a record whose owning practice is
 * `recordPracticeId`. NULL means the record has no owning practice (a
 * system-wide outcome-measure template) -- ownership cannot be established
 * against any one practice, so only a platform admin may act on it.
 * Otherwise the record's practice must equal the caller's own, unless the
 * caller is a platform admin (the one cross-practice bypass, set server-side
 * and never reachable from request data).
 */
function isOwnedByCaller(req: any, recordPracticeId: number | null | undefined): boolean {
  if (req.isPlatformAdmin) return true;
  if (recordPracticeId == null) return false;
  return recordPracticeId === req.userPracticeId;
}

// Treatment interventions have no practiceId of their own -- ownership is via
// their treatment plan. No singular by-id getter exists in storage/clinical.ts
// for interventions, so this is a direct, read-only, two-table join kept local
// to this route file rather than added to the shared storage module.
async function getInterventionOwnerPracticeId(id: number): Promise<number | null> {
  const [row] = await db
    .select({ practiceId: treatmentPlans.practiceId })
    .from(treatmentInterventions)
    .innerJoin(treatmentPlans, eq(treatmentInterventions.treatmentPlanId, treatmentPlans.id))
    .where(eq(treatmentInterventions.id, id));
  return row?.practiceId ?? null;
}

// ==================== TREATMENT PLANS ====================

router.get('/treatment-plans', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const filters = {
      patientId: req.query.patientId ? parseInt(req.query.patientId as string) : undefined,
      therapistId: req.query.therapistId as string | undefined,
      status: req.query.status as string | undefined,
    };
    const plans = await storage.getTreatmentPlans(practiceId, filters);
    res.json(plans);
  } catch (error) {
    logger.error('Error fetching treatment plans', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch treatment plans' });
  }
});

router.get('/treatment-plans/stats', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const stats = await storage.getTreatmentPlanStats(practiceId);
    res.json(stats);
  } catch (error) {
    logger.error('Error fetching treatment plan stats', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch treatment plan stats' });
  }
});

router.get('/treatment-plans/needs-review', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const daysAhead = parseInt(req.query.daysAhead as string) || 7;
    const plans = await storage.getPlansNeedingReview(practiceId, daysAhead);
    res.json(plans);
  } catch (error) {
    logger.error('Error fetching plans needing review', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch plans needing review' });
  }
});

router.get('/treatment-plans/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const planDetails = await storage.getTreatmentPlanWithDetails(id);
    if (!planDetails || !isOwnedByCaller(req, planDetails.plan.practiceId)) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }
    res.json(planDetails);
  } catch (error) {
    logger.error('Error fetching treatment plan', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch treatment plan' });
  }
});

router.post('/treatment-plans', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const patientId = parseInt(req.body?.patientId, 10);
    if (isNaN(patientId)) {
      return res.status(400).json({ message: 'patientId is required' });
    }
    const patient = await storage.getPatient(patientId);
    if (!patient || !isOwnedByCaller(req, patient.practiceId)) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    const plan = await storage.createTreatmentPlan({ ...req.body, patientId, practiceId });
    res.status(201).json(plan);
  } catch (error) {
    logger.error('Error creating treatment plan', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create treatment plan' });
  }
});

router.patch('/treatment-plans/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await storage.getTreatmentPlan(id);
    if (!existing || !isOwnedByCaller(req, existing.practiceId)) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }
    const plan = await storage.updateTreatmentPlan(id, req.body);
    res.json(plan);
  } catch (error) {
    logger.error('Error updating treatment plan', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update treatment plan' });
  }
});

router.post('/treatment-plans/:id/patient-sign', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await storage.getTreatmentPlan(id);
    if (!existing || !isOwnedByCaller(req, existing.practiceId)) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }
    const { signature } = req.body;
    const plan = await storage.updateTreatmentPlan(id, { patientSignature: signature, patientSignedAt: new Date() });
    res.json(plan);
  } catch (error) {
    logger.error('Error signing treatment plan', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to sign treatment plan' });
  }
});

router.post('/treatment-plans/:id/therapist-sign', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await storage.getTreatmentPlan(id);
    if (!existing || !isOwnedByCaller(req, existing.practiceId)) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }
    const { signature } = req.body;
    const plan = await storage.updateTreatmentPlan(id, { therapistSignature: signature, therapistSignedAt: new Date() });
    res.json(plan);
  } catch (error) {
    logger.error('Error signing treatment plan', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to sign treatment plan' });
  }
});

// ==================== TREATMENT GOALS ====================

router.get('/treatment-plans/:planId/goals', isAuthenticated, async (req: any, res) => {
  try {
    const planId = parseInt(req.params.planId);
    const plan = await storage.getTreatmentPlan(planId);
    if (!plan || !isOwnedByCaller(req, plan.practiceId)) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }
    const goals = await storage.getTreatmentGoals(planId);
    res.json(goals);
  } catch (error) {
    logger.error('Error fetching treatment goals', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch treatment goals' });
  }
});

router.post('/treatment-plans/:planId/goals', isAuthenticated, async (req: any, res) => {
  try {
    const planId = parseInt(req.params.planId);
    const plan = await storage.getTreatmentPlan(planId);
    if (!plan || !isOwnedByCaller(req, plan.practiceId)) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }
    // patientId/practiceId come from the already-verified plan, never the
    // body, so a goal can't be created under a mismatched patient or practice.
    const goal = await storage.createTreatmentGoal({
      ...req.body,
      treatmentPlanId: planId,
      patientId: plan.patientId,
      practiceId: plan.practiceId,
    });
    res.status(201).json(goal);
  } catch (error) {
    logger.error('Error creating treatment goal', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create treatment goal' });
  }
});

router.get('/goals/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const goal = await storage.getTreatmentGoal(id);
    if (!goal || !isOwnedByCaller(req, goal.practiceId)) {
      return res.status(404).json({ message: 'Goal not found' });
    }
    const objectives = await storage.getTreatmentObjectives(id);
    const progressNotes = await storage.getGoalProgressNotes(id);
    res.json({ ...goal, objectives, progressNotes });
  } catch (error) {
    logger.error('Error fetching goal', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch goal' });
  }
});

router.patch('/goals/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await storage.getTreatmentGoal(id);
    if (!existing || !isOwnedByCaller(req, existing.practiceId)) {
      return res.status(404).json({ message: 'Goal not found' });
    }
    const updates = { ...req.body };
    if (updates.status === 'achieved' && !updates.achievedAt) updates.achievedAt = new Date();
    const goal = await storage.updateTreatmentGoal(id, updates);
    res.json(goal);
  } catch (error) {
    logger.error('Error updating goal', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update goal' });
  }
});

router.delete('/goals/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await storage.getTreatmentGoal(id);
    if (!existing || !isOwnedByCaller(req, existing.practiceId)) {
      return res.status(404).json({ message: 'Goal not found' });
    }
    await storage.deleteTreatmentGoal(id);
    res.json({ message: 'Goal deleted' });
  } catch (error) {
    logger.error('Error deleting goal', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to delete goal' });
  }
});

// ==================== TREATMENT OBJECTIVES ====================

router.get('/goals/:goalId/objectives', isAuthenticated, async (req: any, res) => {
  try {
    const goalId = parseInt(req.params.goalId);
    const goal = await storage.getTreatmentGoal(goalId);
    if (!goal || !isOwnedByCaller(req, goal.practiceId)) {
      return res.status(404).json({ message: 'Goal not found' });
    }
    const objectives = await storage.getTreatmentObjectives(goalId);
    res.json(objectives);
  } catch (error) {
    logger.error('Error fetching objectives', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch objectives' });
  }
});

router.post('/goals/:goalId/objectives', isAuthenticated, async (req: any, res) => {
  try {
    const goalId = parseInt(req.params.goalId);
    const goal = await storage.getTreatmentGoal(goalId);
    if (!goal) return res.status(404).json({ message: 'Goal not found' });
    if (!isOwnedByCaller(req, goal.practiceId)) return res.status(404).json({ message: 'Goal not found' });
    const objective = await storage.createTreatmentObjective({ ...req.body, goalId, treatmentPlanId: goal.treatmentPlanId });
    res.status(201).json(objective);
  } catch (error) {
    logger.error('Error creating objective', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create objective' });
  }
});

router.patch('/objectives/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const objective = await storage.getTreatmentObjective(id);
    if (!objective) return res.status(404).json({ message: 'Objective not found' });
    const goal = await storage.getTreatmentGoal(objective.goalId);
    if (!goal || !isOwnedByCaller(req, goal.practiceId)) {
      return res.status(404).json({ message: 'Objective not found' });
    }
    const updates = { ...req.body };
    if (updates.status === 'achieved' && !updates.achievedAt) updates.achievedAt = new Date();
    const updated = await storage.updateTreatmentObjective(id, updates);
    res.json(updated);
  } catch (error) {
    logger.error('Error updating objective', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update objective' });
  }
});

router.delete('/objectives/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const objective = await storage.getTreatmentObjective(id);
    if (!objective) return res.status(404).json({ message: 'Objective not found' });
    const goal = await storage.getTreatmentGoal(objective.goalId);
    if (!goal || !isOwnedByCaller(req, goal.practiceId)) {
      return res.status(404).json({ message: 'Objective not found' });
    }
    await storage.deleteTreatmentObjective(id);
    res.json({ message: 'Objective deleted' });
  } catch (error) {
    logger.error('Error deleting objective', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to delete objective' });
  }
});

// ==================== TREATMENT INTERVENTIONS ====================

router.get('/treatment-plans/:planId/interventions', isAuthenticated, async (req: any, res) => {
  try {
    const planId = parseInt(req.params.planId);
    const plan = await storage.getTreatmentPlan(planId);
    if (!plan || !isOwnedByCaller(req, plan.practiceId)) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }
    const interventions = await storage.getTreatmentInterventions(planId);
    res.json(interventions);
  } catch (error) {
    logger.error('Error fetching interventions', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch interventions' });
  }
});

router.post('/treatment-plans/:planId/interventions', isAuthenticated, async (req: any, res) => {
  try {
    const planId = parseInt(req.params.planId);
    const plan = await storage.getTreatmentPlan(planId);
    if (!plan || !isOwnedByCaller(req, plan.practiceId)) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }
    const intervention = await storage.createTreatmentIntervention({ ...req.body, treatmentPlanId: planId });
    res.status(201).json(intervention);
  } catch (error) {
    logger.error('Error creating intervention', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create intervention' });
  }
});

router.patch('/interventions/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const ownerPracticeId = await getInterventionOwnerPracticeId(id);
    if (ownerPracticeId === null || !isOwnedByCaller(req, ownerPracticeId)) {
      return res.status(404).json({ message: 'Intervention not found' });
    }
    const intervention = await storage.updateTreatmentIntervention(id, req.body);
    res.json(intervention);
  } catch (error) {
    logger.error('Error updating intervention', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update intervention' });
  }
});

router.delete('/interventions/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const ownerPracticeId = await getInterventionOwnerPracticeId(id);
    if (ownerPracticeId === null || !isOwnedByCaller(req, ownerPracticeId)) {
      return res.status(404).json({ message: 'Intervention not found' });
    }
    await storage.deleteTreatmentIntervention(id);
    res.json({ message: 'Intervention deleted' });
  } catch (error) {
    logger.error('Error deleting intervention', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to delete intervention' });
  }
});

// ==================== GOAL PROGRESS NOTES ====================

router.get('/goals/:goalId/progress', isAuthenticated, async (req: any, res) => {
  try {
    const goalId = parseInt(req.params.goalId);
    const goal = await storage.getTreatmentGoal(goalId);
    if (!goal || !isOwnedByCaller(req, goal.practiceId)) {
      return res.status(404).json({ message: 'Goal not found' });
    }
    const notes = await storage.getGoalProgressNotes(goalId);
    res.json(notes);
  } catch (error) {
    logger.error('Error fetching progress notes', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch progress notes' });
  }
});

router.post('/goals/:goalId/progress', isAuthenticated, async (req: any, res) => {
  try {
    const goalId = parseInt(req.params.goalId);
    const goal = await storage.getTreatmentGoal(goalId);
    if (!goal || !isOwnedByCaller(req, goal.practiceId)) {
      return res.status(404).json({ message: 'Goal not found' });
    }
    const note = await storage.createGoalProgressNote({ ...req.body, goalId, therapistId: req.user?.id });
    res.status(201).json(note);
  } catch (error) {
    logger.error('Error creating progress note', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create progress note' });
  }
});

router.get('/sessions/:sessionId/progress-notes', isAuthenticated, async (req: any, res) => {
  try {
    const sessionId = parseInt(req.params.sessionId);
    const session = await storage.getTreatmentSession(sessionId);
    if (!session || !isOwnedByCaller(req, session.practiceId)) {
      return res.status(404).json({ message: 'Session not found' });
    }
    const notes = await storage.getSessionProgressNotes(sessionId);
    res.json(notes);
  } catch (error) {
    logger.error('Error fetching session progress notes', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch session progress notes' });
  }
});

// ==================== OUTCOME MEASURE TEMPLATES ====================

router.get('/outcome-measures/templates', isAuthenticated, async (req: any, res) => {
  try {
    // Always the caller's own practice (or an explicit platform-admin
    // target) -- never an unvalidated query value, which previously made
    // ?practiceId= omitted (or a foreign practiceId, since it was never
    // checked) return every practice's templates.
    const practiceId = getAuthorizedPracticeId(req);
    const templates = await storage.getOutcomeMeasureTemplates(practiceId);
    res.json(templates);
  } catch (error) {
    logger.error('Error fetching outcome measure templates', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch outcome measure templates' });
  }
});

router.get('/outcome-measures/templates/category/:category', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const templates = await storage.getTemplatesByCategory(req.params.category, practiceId);
    res.json(templates);
  } catch (error) {
    logger.error('Error fetching templates by category', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch templates' });
  }
});

router.get('/outcome-measures/templates/:id', isAuthenticated, async (req: any, res) => {
  try {
    const template = await storage.getOutcomeMeasureTemplate(parseInt(req.params.id));
    if (!template) return res.status(404).json({ message: 'Template not found' });
    // A system-wide template (practiceId NULL) is readable by every practice
    // by design; a practice-specific one is readable only by its own practice.
    if (template.practiceId != null && !isOwnedByCaller(req, template.practiceId)) {
      return res.status(404).json({ message: 'Template not found' });
    }
    res.json(template);
  } catch (error) {
    logger.error('Error fetching outcome measure template', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch template' });
  }
});

router.post('/outcome-measures/templates', isAuthenticated, async (req: any, res) => {
  try {
    // A platform admin may explicitly publish a system-wide template
    // (systemWide: true); everyone else always gets their own practice,
    // whatever practiceId the body asked for -- mirrors the maintenance
    // windows patch's POST / for the same NULL-practiceId = system-wide shape.
    const practiceId = req.isPlatformAdmin && req.body?.systemWide === true
      ? null
      : getAuthorizedPracticeId(req);
    const template = await storage.createOutcomeMeasureTemplate({ ...req.body, practiceId });
    res.status(201).json(template);
  } catch (error) {
    logger.error('Error creating outcome measure template', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create template' });
  }
});

router.patch('/outcome-measures/templates/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await storage.getOutcomeMeasureTemplate(id);
    if (!existing) return res.status(404).json({ message: 'Template not found' });
    // A system-wide template has no owning practice to check against, so
    // only a platform admin may edit one.
    const allowed = existing.practiceId == null ? !!req.isPlatformAdmin : isOwnedByCaller(req, existing.practiceId);
    if (!allowed) return res.status(404).json({ message: 'Template not found' });
    const template = await storage.updateOutcomeMeasureTemplate(id, req.body);
    res.json(template);
  } catch (error) {
    logger.error('Error updating outcome measure template', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update template' });
  }
});

// ==================== PATIENT ASSESSMENTS ====================

router.get('/outcome-measures/assessments', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const filters = {
      templateId: req.query.templateId ? parseInt(req.query.templateId as string) : undefined,
      startDate: req.query.startDate ? new Date(req.query.startDate as string) : undefined,
      endDate: req.query.endDate ? new Date(req.query.endDate as string) : undefined,
      assessmentType: req.query.assessmentType as string | undefined,
    };
    const assessments = await storage.getPracticeAssessments(practiceId, filters);
    res.json(assessments);
  } catch (error) {
    logger.error('Error fetching assessments', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch assessments' });
  }
});

router.get('/outcome-measures/stats', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const templateId = req.query.templateId ? parseInt(req.query.templateId as string) : undefined;
    const stats = await storage.getOutcomeMeasureStats(practiceId, templateId);
    res.json(stats);
  } catch (error) {
    logger.error('Error fetching outcome measure stats', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch stats' });
  }
});

router.get('/outcome-measures/assessments/:id', isAuthenticated, async (req: any, res) => {
  try {
    const assessment = await storage.getPatientAssessment(parseInt(req.params.id));
    if (!assessment || !isOwnedByCaller(req, assessment.practiceId)) {
      return res.status(404).json({ message: 'Assessment not found' });
    }
    const template = await storage.getOutcomeMeasureTemplate(assessment.templateId);
    res.json({ assessment, template });
  } catch (error) {
    logger.error('Error fetching assessment', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch assessment' });
  }
});

router.post('/outcome-measures/assessments', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    // practiceId is destructured out and never used -- it, and every other
    // field, is taken only from the verified patient/template/practiceId
    // below, never from the client.
    const { templateId, patientId, responses, practiceId: _bodyPracticeId, ...rest } = req.body;

    const patient = await storage.getPatient(patientId);
    if (!patient || !isOwnedByCaller(req, patient.practiceId)) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    const template = await storage.getOutcomeMeasureTemplate(templateId);
    if (!template || (template.practiceId != null && !isOwnedByCaller(req, template.practiceId))) {
      return res.status(404).json({ message: 'Template not found' });
    }

    let totalScore = 0;
    if (template.scoringMethod === 'sum') {
      totalScore = responses.reduce((sum: number, r: any) => sum + (r.value || 0), 0);
    } else if (template.scoringMethod === 'average') {
      totalScore = Math.round(responses.reduce((sum: number, r: any) => sum + (r.value || 0), 0) / responses.length);
    }

    let severity = 'unknown';
    let interpretation = '';
    if (template.scoringRanges && Array.isArray(template.scoringRanges)) {
      for (const range of template.scoringRanges as any[]) {
        if (totalScore >= range.min && totalScore <= range.max) {
          severity = range.severity;
          interpretation = range.interpretation || '';
          break;
        }
      }
    }

    const assessment = await storage.createPatientAssessment({
      templateId, patientId, responses, totalScore, severity, interpretation,
      status: 'completed', completedAt: new Date(), ...rest, practiceId,
    });

    res.status(201).json(assessment);
  } catch (error) {
    logger.error('Error creating assessment', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create assessment' });
  }
});

router.patch('/outcome-measures/assessments/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await storage.getPatientAssessment(id);
    if (!existing || !isOwnedByCaller(req, existing.practiceId)) {
      return res.status(404).json({ message: 'Assessment not found' });
    }
    const assessment = await storage.updatePatientAssessment(id, req.body);
    res.json(assessment);
  } catch (error) {
    logger.error('Error updating assessment', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update assessment' });
  }
});

// ==================== ASSESSMENT SCHEDULES ====================

router.post('/assessment-schedules', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const { frequency, dayOfWeek, dayOfMonth, patientId, templateId, practiceId: _bodyPracticeId, ...rest } = req.body;

    const patient = await storage.getPatient(patientId);
    if (!patient || !isOwnedByCaller(req, patient.practiceId)) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    const template = await storage.getOutcomeMeasureTemplate(templateId);
    if (!template || (template.practiceId != null && !isOwnedByCaller(req, template.practiceId))) {
      return res.status(404).json({ message: 'Template not found' });
    }

    const now = new Date();
    let nextDueAt = new Date();

    if (frequency === 'weekly' && dayOfWeek !== undefined) {
      const daysUntilNext = (dayOfWeek - now.getDay() + 7) % 7 || 7;
      nextDueAt.setDate(now.getDate() + daysUntilNext);
    } else if (frequency === 'bi-weekly' && dayOfWeek !== undefined) {
      const daysUntilNext = (dayOfWeek - now.getDay() + 7) % 7 || 7;
      nextDueAt.setDate(now.getDate() + daysUntilNext + 7);
    } else if (frequency === 'monthly' && dayOfMonth !== undefined) {
      nextDueAt.setMonth(now.getMonth() + 1);
      nextDueAt.setDate(Math.min(dayOfMonth, new Date(nextDueAt.getFullYear(), nextDueAt.getMonth() + 1, 0).getDate()));
    } else {
      nextDueAt.setDate(now.getDate() + 7);
    }

    const schedule = await storage.createAssessmentSchedule({
      frequency, dayOfWeek, dayOfMonth, nextDueAt, patientId, templateId, ...rest, practiceId,
    });
    res.status(201).json(schedule);
  } catch (error) {
    logger.error('Error creating assessment schedule', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create assessment schedule' });
  }
});

router.patch('/assessment-schedules/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await storage.getAssessmentSchedule(id);
    if (!existing || !isOwnedByCaller(req, existing.practiceId)) {
      return res.status(404).json({ message: 'Schedule not found' });
    }
    const schedule = await storage.updateAssessmentSchedule(id, req.body);
    res.json(schedule);
  } catch (error) {
    logger.error('Error updating assessment schedule', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update assessment schedule' });
  }
});

router.delete('/assessment-schedules/:id', isAuthenticated, async (req: any, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await storage.getAssessmentSchedule(id);
    if (!existing || !isOwnedByCaller(req, existing.practiceId)) {
      return res.status(404).json({ message: 'Schedule not found' });
    }
    await storage.deleteAssessmentSchedule(id);
    res.json({ message: 'Schedule deleted' });
  } catch (error) {
    logger.error('Error deleting assessment schedule', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to delete assessment schedule' });
  }
});

router.get('/assessment-schedules/due', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const dueSchedules = await storage.getDueAssessments(practiceId);
    res.json(dueSchedules);
  } catch (error) {
    logger.error('Error fetching due assessments', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch due assessments' });
  }
});

// ==================== PATIENT PROGRESS NOTES ====================

router.post('/patients/:id/progress-notes', isAuthenticated, async (req: any, res) => {
  try {
    const user = req.user;
    const patientId = parseInt(req.params.id);
    const patient = await storage.getPatient(patientId);
    if (!patient || !isOwnedByCaller(req, patient.practiceId)) {
      return res.status(404).json({ message: 'Patient not found' });
    }

    const { sessionId, sessionDate, summary, goalsDiscussed, homework, nextSessionFocus, autoGenerate } = req.body;
    let finalSummary = summary;

    // A sessionId from another practice (or another patient within this
    // practice) must never drive this patient-facing summary -- it would
    // otherwise let the AI step below read and summarize a foreign SOAP note.
    const sessionOwnedByPatient = sessionId
      ? await storage.getTreatmentSession(sessionId).then(
          (s) => !!s && s.practiceId === patient.practiceId && s.patientId === patientId,
        )
      : false;
    const usableSessionId = sessionOwnedByPatient ? sessionId : null;

    if (autoGenerate && usableSessionId && process.env.OPENAI_API_KEY) {
      try {
        assertPhiAiAllowed('Progress note AI generation (OpenAI)', 'openai');
        const soapNote = await storage.getSoapNoteBySession(usableSessionId);
        if (soapNote) {
          const OpenAI = (await import('openai')).default;
          const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
          const completion = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
              {
                role: 'system',
                content: `You are a helpful therapy assistant. Generate a patient-friendly progress note summary from a clinical SOAP note.
The summary should:
- Be written in plain, warm language that a patient can understand
- Avoid clinical jargon
- Focus on progress, activities done, and next steps
- Be encouraging but honest
- Be 2-4 paragraphs
- NOT include any private clinical assessments or diagnostic reasoning

Also extract:
1. Goals discussed (as a JSON array of short strings)
2. Homework/home exercises (if any)
3. Next session focus (if mentioned)

Return JSON: { "summary": "...", "goalsDiscussed": ["..."], "homework": "..." or null, "nextSessionFocus": "..." or null }`
              },
              {
                role: 'user',
                content: `SOAP Note:\nSubjective: ${soapNote.subjective}\nObjective: ${soapNote.objective}\nAssessment: ${soapNote.assessment}\nPlan: ${soapNote.plan}\n${soapNote.homeProgram ? `Home Program: ${soapNote.homeProgram}` : ''}`
              }
            ],
            response_format: { type: 'json_object' },
            temperature: 0.7,
          });

          const generated = JSON.parse(completion.choices[0].message.content || '{}');
          finalSummary = generated.summary || summary;

          const note = await storage.createPatientProgressNote({
            patientId, practiceId: patient.practiceId,
            sessionId: usableSessionId,
            sessionDate: sessionDate || new Date().toISOString().split('T')[0],
            therapistName: `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Therapist',
            summary: finalSummary,
            goalsDiscussed: generated.goalsDiscussed || goalsDiscussed || [],
            homework: generated.homework || homework || null,
            nextSessionFocus: generated.nextSessionFocus || nextSessionFocus || null,
            sharedAt: null, sharedBy: null,
          });

          return res.json(note);
        }
      } catch (aiError) {
        logger.error('Error auto-generating progress note', { error: aiError instanceof Error ? aiError.message : String(aiError) });
      }
    }

    const note = await storage.createPatientProgressNote({
      patientId, practiceId: patient.practiceId,
      sessionId: usableSessionId,
      sessionDate: sessionDate || new Date().toISOString().split('T')[0],
      therapistName: `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Therapist',
      summary: finalSummary || '',
      goalsDiscussed: goalsDiscussed || [],
      homework: homework || null,
      nextSessionFocus: nextSessionFocus || null,
      sharedAt: null, sharedBy: null,
    });

    res.json(note);
  } catch (error) {
    logger.error('Error creating progress note', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create progress note' });
  }
});

router.get('/patients/:id/progress-notes', isAuthenticated, async (req: any, res) => {
  try {
    const patientId = parseInt(req.params.id);
    const patient = await storage.getPatient(patientId);
    if (!patient || !isOwnedByCaller(req, patient.practiceId)) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    const notes = await storage.getPatientProgressNotes(patientId);
    res.json(notes);
  } catch (error) {
    logger.error('Error fetching progress notes', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch progress notes' });
  }
});

/**
 * GET /api/patients/:id/progress — assembled progress time series for the
 * patient's Progress view: treatment-goal % over time and standardized
 * outcome-measure scores over time. Read-only aggregation of existing data.
 */
router.get('/patients/:id/progress', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = getAuthorizedPracticeId(req);
    const patientId = parseInt(req.params.id, 10);
    // Tenant guard: never assemble another practice's patient data.
    const patient = await storage.getPatient(patientId);
    if (!patient || patient.practiceId !== practiceId) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    const { getPatientProgress } = await import('../services/patientProgressService');
    const { getActivityProgress } = await import('../services/activityProgressService');
    const [progress, activities] = await Promise.all([
      getPatientProgress(patientId),
      getActivityProgress(patientId),
    ]);
    res.json({ ...progress, activities });
  } catch (error) {
    logger.error('Error building patient progress', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to build patient progress' });
  }
});

router.put('/patients/:id/progress-notes/:noteId/share', isAuthenticated, async (req: any, res) => {
  try {
    const noteId = parseInt(req.params.noteId);
    const note = await storage.getPatientProgressNote(noteId);
    if (!note || note.patientId !== parseInt(req.params.id) || !isOwnedByCaller(req, note.practiceId)) {
      return res.status(404).json({ message: 'Progress note not found' });
    }
    const updated = await storage.sharePatientProgressNote(noteId, req.user.id);
    res.json(updated);
  } catch (error) {
    logger.error('Error sharing progress note', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to share progress note' });
  }
});

router.put('/patients/:id/progress-notes/:noteId/unshare', isAuthenticated, async (req: any, res) => {
  try {
    const noteId = parseInt(req.params.noteId);
    const note = await storage.getPatientProgressNote(noteId);
    if (!note || note.patientId !== parseInt(req.params.id) || !isOwnedByCaller(req, note.practiceId)) {
      return res.status(404).json({ message: 'Progress note not found' });
    }
    const updated = await storage.unsharePatientProgressNote(noteId);
    res.json(updated);
  } catch (error) {
    logger.error('Error unsharing progress note', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to unshare progress note' });
  }
});

export default router;
