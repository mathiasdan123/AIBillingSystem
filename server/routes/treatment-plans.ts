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
import { userInPractice } from '../utils/practiceUser';
import { hasRef, isOwnedByCaller, parseRefId, sessionBelongsTo } from '../utils/clinicalOwnership';
import {
  fingerprintGoalSelection,
  isOperationKey,
  writeGoalLinks,
  writeGoalLinksForOperation,
  type GoalLinkEntry,
} from '../services/soapSaveService';
import { callerPracticeOrRefuse } from '../utils/practiceScope';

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

    // A named therapist must be a user of the caller's practice.
    if (hasRef(req.body?.therapistId) && !(await userInPractice(req.body.therapistId, patient.practiceId))) {
      return res.status(404).json({ message: 'Therapist not found' });
    }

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

    if (req.body?.therapistId != null && !(await userInPractice(req.body.therapistId, plan.practiceId))) {
      return res.status(404).json({ message: 'Therapist not found' });
    }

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
//
// All links of one request (and the goal progress updates that go with them)
// are written together or not at all.
//
// A request may carry the operationKey of the save that stored the note
// (routes/soap-notes.ts POST /save). The links are then bound to that
// operation: the same selection sent again returns what was written without
// writing again, and a different selection is refused once links are
// committed. A refused selection (a goal that may not be linked) writes
// nothing and binds nothing, so a corrected selection can be sent with the
// same key. Requests without a key behave as before.
router.post('/soap-notes/:id/goal-progress', isAuthenticated, async (req: any, res) => {
  try {
    const { goalProgressEntries, operationKey } = req.body;
    if (!Array.isArray(goalProgressEntries) || goalProgressEntries.length === 0) {
      return res.status(400).json({ message: 'goalProgressEntries array is required' });
    }
    if (operationKey !== undefined && !isOperationKey(operationKey)) {
      return res.status(400).json({ message: 'operationKey is not valid', code: 'INVALID_OPERATION_KEY' });
    }

    const owned = await loadOwnedSoapNoteSession(req, res);
    if (!owned) return;
    const { soapNoteId, session } = owned;

    // Every goal must belong to the note's own practice and patient. All
    // entries are checked before anything is written (linking also updates
    // the goal's progress percentage), so a refused request changes nothing.
    // Returns null when any goal is refused.
    const validateEntries = async (): Promise<GoalLinkEntry[] | null> => {
      const entries: GoalLinkEntry[] = [];
      for (const entry of goalProgressEntries) {
        if (!entry?.goalId) continue;
        const goalId = parseRefId(entry.goalId);
        const goal = goalId === null ? undefined : await storage.getTreatmentGoal(goalId);
        if (!goal || goal.practiceId !== session.practiceId || goal.patientId !== session.patientId) {
          return null;
        }
        entries.push({
          goalId: goal.id,
          progressNote: entry.progressNote || null,
          progressPercentage: entry.progressPercentage != null ? entry.progressPercentage : null,
        });
      }
      return entries;
    };

    if (operationKey === undefined) {
      const entries = await validateEntries();
      if (entries === null) {
        return res.status(404).json({ message: 'Goal not found' });
      }
      const results = await writeGoalLinks(soapNoteId, entries);
      return res.status(201).json(results);
    }

    // With an operation key: the operation must be the one that saved THIS
    // note, in the caller's own practice, by the caller. Anything else gets
    // the answer a note that does not exist gets.
    const userId = req.user?.claims?.sub;
    const practiceId = req.userPracticeId;
    if (!userId || !practiceId) {
      return res.status(404).json({ message: 'SOAP note not found' });
    }
    const key = operationKey.toLowerCase();
    // What was asked for, as sent: the comparison with an earlier committed
    // selection must not depend on whether these goals still validate.
    const selection = goalProgressEntries
      .filter((entry: any) => entry?.goalId)
      .map((entry: any) => ({
        goalId: parseRefId(entry.goalId),
        progressNote: entry.progressNote || null,
        progressPercentage: entry.progressPercentage != null ? entry.progressPercentage : null,
      }));
    const result = await writeGoalLinksForOperation({
      practiceId,
      userId,
      operationKey: key,
      soapNoteId,
      selectionFingerprint: fingerprintGoalSelection({ practiceId, operationKey: key }, selection),
      validate: validateEntries,
    });
    switch (result.outcome) {
      case 'written':
        return res.status(201).json(result.links);
      case 'replayed':
        return res.status(200).json(result.links);
      case 'goal_not_found':
        return res.status(404).json({ message: 'Goal not found' });
      case 'operation_not_found':
        return res.status(404).json({ message: 'SOAP note not found' });
      case 'changed':
        return res.status(409).json({
          code: 'GOAL_LINKS_CHANGED',
          message: 'Goal links were already saved for this note with a different selection. Nothing was changed.',
        });
      case 'in_progress':
        return res.status(409).json({
          code: 'GOAL_LINKS_IN_PROGRESS',
          message: 'Goal links for this note are still being saved. Checking again will not link them twice.',
        });
    }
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
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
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
