import type { Express, Request, Response, NextFunction } from 'express';
import { storage } from '../storage';
import { db } from '../db';
import { auditLog, patients } from '@shared/schema';
import { eq, and, desc } from 'drizzle-orm';
import { logAuditEvent } from '../middleware/auditMiddleware';
import { isAuthenticated } from '../replitAuth';
import { isOwnedByCaller } from '../utils/clinicalOwnership';
import logger from '../services/logger';

async function isAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    const sub = (req as any).user?.claims?.sub || (req as any).user?.id;
    if (!sub) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const user = await storage.getUser(sub);
    if (!user || user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    next();
  } catch (err) {
    return res.status(500).json({ error: 'Failed to verify admin status' });
  }
}

/** The decisions a reviewer may record on an amendment request. */
const AMENDMENT_REVIEW_STATUSES = ['approved', 'denied', 'extended'];

/** A positive whole-number id from a route or query value; null for anything else. */
function parseRouteId(value: unknown): number | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^[1-9]\d{0,9}$/.test(text)) return null;
  const id = Number(text);
  return id <= 2147483647 ? id : null;
}

/**
 * The five patient-facing routes below (export, deletion request,
 * disclosures, amendment request, amendment list) are not offered yet. This
 * guard answers every caller the same way, before anything is looked up.
 * It is deliberate: opening any of them needs its own design (who may run
 * it, what it returns, how long records must be kept), not the removal of
 * this line.
 */
function patientRightsNotAvailable(_req: Request, res: Response) {
  return res.status(403).json({
    error: 'This function is not available.',
    code: 'PATIENT_RIGHTS_NOT_AVAILABLE',
  });
}

function verifyPracticeAccess(user: any, patient: any, res: Response): boolean {
  if (!user?.practiceId || user.practiceId !== patient.practiceId) {
    res.status(403).json({ message: 'Access denied: patient belongs to a different practice' });
    return false;
  }
  return true;
}

export function registerPatientRightsRoutes(app: Express) {
  // GET /api/patients/:id/export - Full data export (decrypted)
  app.get('/api/patients/:id/export', isAuthenticated, patientRightsNotAvailable, async (req: Request, res: Response) => {
    try {
      const patientId = parseInt(req.params.id, 10);
      if (isNaN(patientId)) {
        return res.status(400).json({ error: 'Invalid patient ID' });
      }

      const patient = await storage.getPatient(patientId);
      if (!patient) {
        return res.status(404).json({ error: 'Patient not found' });
      }

      if (!verifyPracticeAccess((req as any).user, patient, res)) return;

      // Gather all related data
      const eligibility = await storage.getEligibilityHistory(patientId);
      const cachedInsurance = await storage.getCachedInsuranceData(patientId);

      await logAuditEvent({
        eventCategory: 'data_export',
        eventType: 'export',
        resourceType: 'patient',
        resourceId: String(patientId),
        userId: (req as any).user?.claims?.sub || (req as any).user?.id,
        details: { type: 'full_patient_export' },
      });

      return res.json({
        patient,
        eligibilityHistory: eligibility,
        insuranceData: cachedInsurance,
        exportedAt: new Date().toISOString(),
      });
    } catch (err) {
      logger.error('Patient data export failed', { error: err instanceof Error ? err.message : String(err) });
      return res.status(500).json({ error: 'Failed to export patient data' });
    }
  });

  // POST /api/patients/:id/delete-request - Soft delete (anonymize PHI, retain audit trail)
  app.post('/api/patients/:id/delete-request', isAuthenticated, patientRightsNotAvailable, isAdmin, async (req: Request, res: Response) => {
    try {
      const patientId = parseInt(req.params.id, 10);
      if (isNaN(patientId)) {
        return res.status(400).json({ error: 'Invalid patient ID' });
      }

      const patient = await storage.getPatient(patientId);
      if (!patient) {
        return res.status(404).json({ error: 'Patient not found' });
      }

      if (!verifyPracticeAccess((req as any).user, patient, res)) return;

      await storage.softDeletePatient(patientId);

      await logAuditEvent({
        eventCategory: 'data_delete',
        eventType: 'delete',
        resourceType: 'patient',
        resourceId: String(patientId),
        userId: (req as any).user?.claims?.sub || (req as any).user?.id,
        details: { type: 'patient_delete_request', reason: req.body.reason || 'Patient request' },
      });

      return res.json({
        message: 'Patient record deleted and PHI anonymized',
        patientId,
        deletedAt: new Date().toISOString(),
      });
    } catch (err) {
      logger.error('Patient delete request failed', { error: err instanceof Error ? err.message : String(err) });
      return res.status(500).json({ error: 'Failed to process delete request' });
    }
  });

  // GET /api/patients/:id/disclosures - Accounting of all data access events
  app.get('/api/patients/:id/disclosures', isAuthenticated, patientRightsNotAvailable, async (req: Request, res: Response) => {
    try {
      const patientId = parseInt(req.params.id, 10);
      if (isNaN(patientId)) {
        return res.status(400).json({ error: 'Invalid patient ID' });
      }

      const patient = await storage.getPatient(patientId);
      if (!patient) {
        return res.status(404).json({ error: 'Patient not found' });
      }

      if (!verifyPracticeAccess((req as any).user, patient, res)) return;

      const disclosures = await db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.resourceType, 'patient'),
            eq(auditLog.resourceId, String(patientId))
          )
        )
        .orderBy(desc(auditLog.createdAt));

      await logAuditEvent({
        eventCategory: 'phi_access',
        eventType: 'view',
        resourceType: 'patient',
        resourceId: String(patientId),
        userId: (req as any).user?.claims?.sub || (req as any).user?.id,
        details: { type: 'accounting_of_disclosures' },
      });

      return res.json({
        patientId,
        disclosures,
        total: disclosures.length,
      });
    } catch (err) {
      logger.error('Disclosures query failed', { error: err instanceof Error ? err.message : String(err) });
      return res.status(500).json({ error: 'Failed to retrieve disclosures' });
    }
  });

  // ==================== AMENDMENT REQUESTS ====================

  // POST /api/patients/:id/amendment-request — create
  app.post('/api/patients/:id/amendment-request', isAuthenticated, patientRightsNotAvailable, async (req: Request, res: Response) => {
    try {
      const patientId = parseInt(req.params.id, 10);
      if (isNaN(patientId)) return res.status(400).json({ error: 'Invalid patient ID' });

      const patient = await storage.getPatient(patientId);
      if (!patient) return res.status(404).json({ error: 'Patient not found' });

      if (!verifyPracticeAccess((req as any).user, patient, res)) return;

      const userId = (req as any).user?.claims?.sub || (req as any).user?.id;
      const now = new Date();
      const deadline = new Date(now);
      deadline.setDate(deadline.getDate() + 60);

      const request = await storage.createAmendmentRequest({
        patientId,
        practiceId: patient.practiceId,
        requestedBy: userId,
        requestDate: now,
        fieldToAmend: req.body.fieldToAmend,
        currentValue: req.body.currentValue,
        requestedValue: req.body.requestedValue,
        reason: req.body.reason,
        responseDeadline: deadline,
      });

      await logAuditEvent({
        eventCategory: 'phi_access',
        eventType: 'create',
        resourceType: 'amendment_request',
        resourceId: String(request.id),
        userId,
        practiceId: patient.practiceId,
        details: { fieldToAmend: req.body.fieldToAmend, patientId },
      });

      return res.status(201).json(request);
    } catch (err) {
      logger.error('Failed to create amendment request', { error: err instanceof Error ? err.message : String(err) });
      return res.status(500).json({ error: 'Failed to create amendment request' });
    }
  });

  // GET /api/patients/:id/amendments — list for patient
  app.get('/api/patients/:id/amendments', isAuthenticated, patientRightsNotAvailable, async (req: Request, res: Response) => {
    try {
      const patientId = parseInt(req.params.id, 10);
      if (isNaN(patientId)) return res.status(400).json({ error: 'Invalid patient ID' });

      const patient = await storage.getPatient(patientId);
      if (!patient) return res.status(404).json({ error: 'Patient not found' });

      if (!verifyPracticeAccess((req as any).user, patient, res)) return;

      const amendments = await storage.getAmendmentRequestsByPatient(patientId);
      return res.json(amendments);
    } catch (err) {
      logger.error('Failed to list amendment requests', { error: err instanceof Error ? err.message : String(err) });
      return res.status(500).json({ error: 'Failed to list amendment requests' });
    }
  });

  // PATCH /api/amendment-requests/:id — admin approve/deny/extend
  app.patch('/api/amendment-requests/:id', isAuthenticated, isAdmin, async (req: Request, res: Response) => {
    try {
      const id = parseRouteId(req.params.id);
      if (id === null) return res.status(400).json({ error: 'Invalid ID' });

      // The request must belong to the caller's practice (platform admin
      // exempt). Another practice's request is answered exactly like a
      // missing one, and nothing else about it is read, written or audited.
      const existing = await storage.getAmendmentRequest(id);
      if (!existing || !isOwnedByCaller(req, existing.practiceId)) {
        return res.status(404).json({ error: 'Amendment request not found' });
      }

      const userId = (req as any).user?.claims?.sub || (req as any).user?.id;
      const { status, denialReason } = req.body ?? {};

      if (!AMENDMENT_REVIEW_STATUSES.includes(status)) {
        return res.status(400).json({ error: `Invalid status. Must be one of: ${AMENDMENT_REVIEW_STATUSES.join(', ')}` });
      }
      if (status === 'denied' && !denialReason) {
        return res.status(400).json({ error: 'denialReason is required when denying an amendment' });
      }

      const updateData: any = {
        status,
        reviewedBy: userId,
        reviewDate: new Date(),
      };

      if (status === 'denied') {
        updateData.denialReason = denialReason;
      }

      if (status === 'extended') {
        // Add 30 days to current deadline. Counted in UTC so the result is
        // the same instant whatever time zone the server runs in; local-time
        // arithmetic lands an hour off when the 30 days cross a clock change.
        const newDeadline = new Date(existing.responseDeadline);
        newDeadline.setUTCDate(newDeadline.getUTCDate() + 30);
        updateData.responseDeadline = newDeadline;
      }

      const updated = await storage.updateAmendmentRequest(id, updateData);

      await logAuditEvent({
        eventCategory: 'phi_access',
        eventType: 'update',
        resourceType: 'amendment_request',
        resourceId: String(id),
        userId,
        practiceId: existing.practiceId,
        details: { newStatus: status, patientId: existing.patientId },
      });

      return res.json(updated);
    } catch (err) {
      logger.error('Failed to update amendment request', { error: err instanceof Error ? err.message : String(err) });
      return res.status(500).json({ error: 'Failed to update amendment request' });
    }
  });

  // ==================== AUDIT LOG INTEGRITY ====================

  // GET /api/admin/audit-integrity-check — verify hash chain
  app.get('/api/admin/audit-integrity-check', isAuthenticated, isAdmin, async (req: Request, res: Response) => {
    try {
      // The audit log is one hash chain across every practice, and the
      // result names a row of that chain, so there is no practice-scoped
      // version of this check: only a platform admin may run it.
      if (!(req as any).isPlatformAdmin) {
        return res.status(403).json({ error: 'Forbidden: platform admin access required' });
      }

      const limit = parseRouteId(req.query.limit) ?? undefined;
      const result = await storage.verifyAuditLogIntegrity(limit);

      await logAuditEvent({
        eventCategory: 'admin',
        eventType: 'integrity_check',
        resourceType: 'audit_log',
        userId: (req as any).user?.claims?.sub || (req as any).user?.id,
        details: { result },
      });

      return res.json(result);
    } catch (err) {
      logger.error('Audit integrity check failed', { error: err instanceof Error ? err.message : String(err) });
      return res.status(500).json({ error: 'Failed to verify audit log integrity' });
    }
  });
}
