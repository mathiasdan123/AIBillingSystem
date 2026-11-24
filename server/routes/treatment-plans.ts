/**
 * Treatment Plans Routes
 *
 * Handles:
 * - /api/patients/:id/treatment-plans - CRUD for patient treatment plans
 * - /api/treatment-plans/:id - Get/update individual treatment plan
 * - /api/treatment-plans/:id/goals - CRUD for goals within a plan
 * - /api/treatment-plans/:id/goals/:goalId/progress - Add progress entry
 * - /api/treatment-plans/:id/progress-summary - Aggregate progress across all goals
 * - /api/soap-notes/:id/goal-progress - Link goal progress to SOAP notes
 *
 * Tenant scope (therapybill-qa#10): every route below acts on a record by ID,
 * so each one first loads the record and checks it belongs to the caller's
 * own practice (utils/clinicalOwnership.ts). A record the caller may not
 * touch answers the SAME 404 a nonexistent ID does. For the nested paths the
 * goal must also sit under the plan named in the URL, and any session or goal
 * a body attaches must belong to the same practice and patient as the record
 * it is attached to.
 *
 * Registration order matters here: this router is mounted at /api BEFORE
 * routes/clinical.ts (server/routes.ts), so for the paths both files define
 * -- GET /treatment-plans/:id and GET/POST /treatment-plans/:id/goals --
 * these handlers are the ones that serve the request, and they are the ones
 * the treatment-plans page calls. Both copies are ownership-checked.
 */

import { Router, type Response } from 'express';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import logger from '../services/logger';
import { hasRef, isOwnedByCaller, parseRefId, sessionBelongsTo } from '../utils/clinicalOwnership';

const router = Router();

// ==================== OWNERSHIP LOADERS ====================
// Each loader sends the response itself and returns null when the request
// must stop, so a handler is `const x = await load...; if (!x) return;`.

async function loadOwnedPatient(req: any, res: Response) {
  const patientId = parseInt(req.params.id);
  if (isNaN(patientId)) {
    res.status(400).json({ message: 'Invalid patient ID' });
    return null;
  }
  const patient = await storage.getPatient(patientId);
  if (!patient || !isOwnedByCaller(req, patient.practiceId)) {
    res.status(404).json({ message: 'Patient not found' });
    return null;
  }
  return patient;
}

async function loadOwnedPlan(req: any, res: Response) {
  const planId = parseInt(req.params.id);
  if (isNaN(planId)) {
    res.status(400).json({ message: 'Invalid plan ID' });
    return null;
  }
  const plan = await storage.getTreatmentPlan(planId);
  if (!plan || !isOwnedByCaller(req, plan.practiceId)) {
    res.status(404).json({ message: 'Treatment plan not found' });
    return null;
  }
  return plan;
}

// The goal must exist AND sit under the (already ownership-checked) plan in
// the URL -- a goal ID alone never selects a record.
async function loadOwnedGoalInPlan(req: any, res: Response) {
  const goalId = parseInt(req.params.goalId);
  if (isNaN(goalId)) {
    res.status(400).json({ message: 'Invalid goal ID' });
    return null;
  }
  const plan = await loadOwnedPlan(req, res);
  if (!plan) return null;
  const goal = await storage.getTreatmentGoal(goalId);
  if (!goal || goal.treatmentPlanId !== plan.id) {
    res.status(404).json({ message: 'Goal not found' });
    return null;
  }
  return { plan, goal };
}

// soap_notes has no practice column; ownership is via its treatment session.
async function loadOwnedSoapNoteSession(req: any, res: Response) {
  const soapNoteId = parseInt(req.params.id);
  if (isNaN(soapNoteId)) {
    res.status(400).json({ message: 'Invalid SOAP note ID' });
    return null;
  }
  const soapNote = await storage.getSoapNote(soapNoteId);
  const session = soapNote ? await storage.getTreatmentSession(soapNote.sessionId) : undefined;
  if (!soapNote || !session || !isOwnedByCaller(req, session.practiceId)) {
    res.status(404).json({ message: 'SOAP note not found' });
    return null;
  }
  return { soapNoteId, session };
}

// ==================== TREATMENT PLAN CRUD ====================

// GET /api/patients/:id/treatment-plans - List treatment plans for a patient
router.get('/patients/:id/treatment-plans', isAuthenticated, async (req: any, res) => {
  try {
    const patient = await loadOwnedPatient(req, res);
    if (!patient) return;
    const plans = await storage.getPatientTreatmentPlans(patient.id);
    res.json(plans);
  } catch (error) {
    logger.error('Error fetching patient treatment plans', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch treatment plans' });
  }
});

// POST /api/patients/:id/treatment-plans - Create a treatment plan
router.post('/patients/:id/treatment-plans', isAuthenticated, async (req: any, res) => {
  try {
    const patient = await loadOwnedPatient(req, res);
    if (!patient) return;

    const userId = req.user?.claims?.sub;

    // The plan's practice is the verified patient's practice, never the body's.
    const plan = await storage.createTreatmentPlan({
      ...req.body,
      patientId: patient.id,
      practiceId: patient.practiceId,
      therapistId: req.body.therapistId || userId,
    });

    res.status(201).json(plan);
  } catch (error) {
    logger.error('Error creating treatment plan', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create treatment plan' });
  }
});

// GET /api/treatment-plans/:id - Get a single treatment plan with details
router.get('/treatment-plans/:id', isAuthenticated, async (req: any, res) => {
  try {
    const plan = await loadOwnedPlan(req, res);
    if (!plan) return;

    const details = await storage.getTreatmentPlanWithDetails(plan.id);
    if (!details) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }

    res.json(details);
  } catch (error) {
    logger.error('Error fetching treatment plan', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch treatment plan' });
  }
});

// PUT /api/treatment-plans/:id - Update a treatment plan
router.put('/treatment-plans/:id', isAuthenticated, async (req: any, res) => {
  try {
    const plan = await loadOwnedPlan(req, res);
    if (!plan) return;

    const updated = await storage.updateTreatmentPlan(plan.id, req.body);
    if (!updated) {
      return res.status(404).json({ message: 'Treatment plan not found' });
    }

    res.json(updated);
  } catch (error) {
    logger.error('Error updating treatment plan', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update treatment plan' });
  }
});

// ==================== GOALS CRUD ====================

// GET /api/treatment-plans/:id/goals - List goals for a treatment plan
router.get('/treatment-plans/:id/goals', isAuthenticated, async (req: any, res) => {
  try {
    const plan = await loadOwnedPlan(req, res);
    if (!plan) return;

    const goals = await storage.getTreatmentGoals(plan.id);
    res.json(goals);
  } catch (error) {
    logger.error('Error fetching treatment goals', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch goals' });
  }
});

// POST /api/treatment-plans/:id/goals - Create a goal
router.post('/treatment-plans/:id/goals', isAuthenticated, async (req: any, res) => {
  try {
    const plan = await loadOwnedPlan(req, res);
    if (!plan) return;

    // Auto-determine goal number
    const existingGoals = await storage.getTreatmentGoals(plan.id);
    const goalNumber = req.body.goalNumber || existingGoals.length + 1;

    // Plan, patient and practice come from the verified plan, never the body.
    const goal = await storage.createTreatmentGoal({
      ...req.body,
      treatmentPlanId: plan.id,
      patientId: plan.patientId,
      practiceId: plan.practiceId,
      goalNumber,
    });

    res.status(201).json(goal);
  } catch (error) {
    logger.error('Error creating treatment goal', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create goal' });
  }
});

// PUT /api/treatment-plans/:id/goals/:goalId - Update a goal
router.put('/treatment-plans/:id/goals/:goalId', isAuthenticated, async (req: any, res) => {
  try {
    const owned = await loadOwnedGoalInPlan(req, res);
    if (!owned) return;

    // A goal's plan is fixed at creation; a body-supplied treatmentPlanId is
    // discarded (practiceId/patientId are stripped by the storage layer).
    const { treatmentPlanId: _ignoredPlanId, ...updates }: any = req.body ?? {};
    if (updates.status === 'achieved' && !updates.achievedAt) {
      updates.achievedAt = new Date();
    }

    const updated = await storage.updateTreatmentGoal(owned.goal.id, updates);
    if (!updated) {
      return res.status(404).json({ message: 'Goal not found' });
    }

    res.json(updated);
  } catch (error) {
    logger.error('Error updating treatment goal', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to update goal' });
  }
});

// DELETE /api/treatment-plans/:id/goals/:goalId - Delete a goal
router.delete('/treatment-plans/:id/goals/:goalId', isAuthenticated, async (req: any, res) => {
  try {
    const owned = await loadOwnedGoalInPlan(req, res);
    if (!owned) return;

    await storage.deleteTreatmentGoal(owned.goal.id);
    res.json({ success: true });
  } catch (error) {
    logger.error('Error deleting treatment goal', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to delete goal' });
  }
});

// ==================== GOAL PROGRESS ====================

// POST /api/treatment-plans/:id/goals/:goalId/progress - Add progress entry
router.post('/treatment-plans/:id/goals/:goalId/progress', isAuthenticated, async (req: any, res) => {
  try {
    const owned = await loadOwnedGoalInPlan(req, res);
    if (!owned) return;
    const { goal } = owned;

    const userId = req.user?.claims?.sub;

    // An attached session must be this goal's own patient's session.
    const sessionId = req.body.sessionId || null;
    if (hasRef(sessionId) && !(await sessionBelongsTo(sessionId, goal.practiceId, goal.patientId))) {
      return res.status(404).json({ message: 'Session not found' });
    }

    const progressNote = await storage.createGoalProgressNote({
      goalId: goal.id,
      therapistId: userId,
      notes: req.body.notes || '',
      progressRating: req.body.progressRating || null,
      sessionId: sessionId === null ? null : parseRefId(sessionId),
      interventionsUsed: req.body.interventionsUsed || null,
      homeworkAssigned: req.body.homeworkAssigned || null,
      nextSessionFocus: req.body.nextSessionFocus || null,
    });

    res.status(201).json(progressNote);
  } catch (error) {
    logger.error('Error creating goal progress note', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to create progress note' });
  }
});

// GET /api/treatment-plans/:id/goals/:goalId/progress - Get progress history for a goal
router.get('/treatment-plans/:id/goals/:goalId/progress', isAuthenticated, async (req: any, res) => {
  try {
    const owned = await loadOwnedGoalInPlan(req, res);
    if (!owned) return;

    const notes = await storage.getGoalProgressNotes(owned.goal.id);
    res.json(notes);
  } catch (error) {
    logger.error('Error fetching goal progress notes', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch progress notes' });
  }
});

// GET /api/treatment-plans/:id/progress-summary - Aggregate progress across all goals
router.get('/treatment-plans/:id/progress-summary', isAuthenticated, async (req: any, res) => {
  try {
    const plan = await loadOwnedPlan(req, res);
    if (!plan) return;
    const planId = plan.id;

    const goals = await storage.getTreatmentGoals(planId);

    const goalSummaries = await Promise.all(
      goals.map(async (goal) => {
        const progressNotes = await storage.getGoalProgressNotes(goal.id);
        const soapProgressEntries = await storage.getSoapNoteGoalProgressByGoal(goal.id);
        return {
          goalId: goal.id,
          goalNumber: goal.goalNumber,
          description: goal.description,
          status: goal.status,
          progressPercentage: goal.progressPercentage || 0,
          targetDate: goal.targetDate,
          totalProgressNotes: progressNotes.length,
          totalSoapLinks: soapProgressEntries.length,
          latestProgressNote: progressNotes.length > 0 ? progressNotes[0] : null,
        };
      })
    );

    const totalGoals = goals.length;
    const achievedGoals = goals.filter(g => g.status === 'achieved').length;
    const inProgressGoals = goals.filter(g => g.status === 'in_progress').length;
    const averageProgress = totalGoals > 0
      ? Math.round(goals.reduce((sum, g) => sum + (g.progressPercentage || 0), 0) / totalGoals)
      : 0;

    res.json({
      planId,
      planStatus: plan.status,
      totalGoals,
      achievedGoals,
      inProgressGoals,
      averageProgress,
      goals: goalSummaries,
    });
  } catch (error) {
    logger.error('Error fetching progress summary', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch progress summary' });
  }
});

// ==================== SOAP-LINKED GOAL PROGRESS WITH DETAILS ====================

// GET /api/treatment-plans/:id/goals/:goalId/soap-progress - Get SOAP-linked progress entries with note details
router.get('/treatment-plans/:id/goals/:goalId/soap-progress', isAuthenticated, async (req: any, res) => {
  try {
    const owned = await loadOwnedGoalInPlan(req, res);
    if (!owned) return;

    const entries = await storage.getSoapNoteGoalProgressByGoalWithDetails(owned.goal.id);
    res.json(entries);
  } catch (error) {
    logger.error('Error fetching SOAP-linked goal progress', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch SOAP-linked goal progress' });
  }
});

// ==================== SOAP NOTE GOAL PROGRESS LINKING ====================

// POST /api/soap-notes/:id/goal-progress - Link goal progress to a SOAP note
router.post('/soap-notes/:id/goal-progress', isAuthenticated, async (req: any, res) => {
  try {
    const { goalProgressEntries } = req.body;
    if (!Array.isArray(goalProgressEntries) || goalProgressEntries.length === 0) {
      return res.status(400).json({ message: 'goalProgressEntries array is required' });
    }

    const owned = await loadOwnedSoapNoteSession(req, res);
    if (!owned) return;
    const { soapNoteId, session } = owned;

    // Every goal must belong to the note's own practice and patient. All
    // entries are checked before anything is written (linking also updates
    // the goal's progress percentage), so a refused request changes nothing.
    const entries: Array<{ goalId: number; progressNote: any; progressPercentage: any }> = [];
    for (const entry of goalProgressEntries) {
      if (!entry?.goalId) continue;
      const goalId = parseRefId(entry.goalId);
      const goal = goalId === null ? undefined : await storage.getTreatmentGoal(goalId);
      if (!goal || goal.practiceId !== session.practiceId || goal.patientId !== session.patientId) {
        return res.status(404).json({ message: 'Goal not found' });
      }
      entries.push({
        goalId: goal.id,
        progressNote: entry.progressNote || null,
        progressPercentage: entry.progressPercentage != null ? entry.progressPercentage : null,
      });
    }

    const results = [];
    for (const entry of entries) {
      const progress = await storage.createSoapNoteGoalProgress({ soapNoteId, ...entry });
      results.push(progress);
    }

    res.status(201).json(results);
  } catch (error) {
    logger.error('Error linking goal progress to SOAP note', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to link goal progress' });
  }
});

// GET /api/soap-notes/:id/goal-progress - Get goal progress linked to a SOAP note
router.get('/soap-notes/:id/goal-progress', isAuthenticated, async (req: any, res) => {
  try {
    const owned = await loadOwnedSoapNoteSession(req, res);
    if (!owned) return;

    const entries = await storage.getSoapNoteGoalProgressBySoapNote(owned.soapNoteId);
    res.json(entries);
  } catch (error) {
    logger.error('Error fetching SOAP note goal progress', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch goal progress' });
  }
});

// GET /api/goal-templates?discipline=OT|ST — the goal bank. Returns system
// defaults + this practice's custom goal templates a therapist can pick from
// when building a treatment plan (Fusion-parity goal bank).
router.get('/goal-templates', isAuthenticated, async (req: any, res) => {
  try {
    const practiceId = req.authorizedPracticeId ?? req.userPracticeId ?? 1;
    const discipline = typeof req.query.discipline === 'string' ? req.query.discipline.toUpperCase() : undefined;
    const allowed = discipline === 'OT' || discipline === 'ST' ? discipline : undefined;
    const templates = await storage.getGoalTemplates(practiceId, allowed);
    res.json(templates);
  } catch (error) {
    logger.error('Error fetching goal templates', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ message: 'Failed to fetch goal templates' });
  }
});

export default router;
