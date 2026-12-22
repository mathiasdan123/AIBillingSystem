/**
 * Prior Authorization Request Routes — /api/prior-auth-requests
 *
 * Payer requirements (what each payer asks for, as the practice recorded it):
 * - GET    /requirements            - List
 * - POST   /requirements            - Add
 * - PATCH  /requirements/:id        - Change
 * - DELETE /requirements/:id        - Remove
 *
 * Requests:
 * - GET    /                        - List (filters: patientId, status)
 * - GET    /queue                   - Requests waiting on a payer (dueOnly=true for those due)
 * - POST   /                        - Create a draft
 * - GET    /:id                     - One request with its letter and history
 * - PATCH  /:id                     - Change a request
 * - GET    /:id/check               - Pre-send check
 * - GET    /:id/form.pdf            - Filled request form + letter
 * - POST   /:id/submit              - Record that it was sent to the payer
 * - POST   /:id/follow-up           - Record a follow-up contact
 * - POST   /:id/decision            - Record approved / denied / withdrawn
 *
 * TherapyBill prepares the request. A person at the practice sends it to the
 * payer; none of these routes contacts a payer.
 */

import { Router, type Response } from 'express';
import { isAuthenticated } from '../replitAuth';
import logger from '../services/logger';
import { callerPracticeOrRefuse } from '../utils/practiceScope';
import {
  PriorAuthError,
  buildFormInput,
  createRequest,
  createRequirement,
  deleteRequirement,
  getFollowUpQueue,
  getRequest,
  listRequests,
  listRequirements,
  markSubmitted,
  recordDecision,
  recordFollowUp,
  runCheck,
  updateRequest,
  updateRequirement,
} from '../services/priorAuthRequestService';
import { renderPriorAuthForm } from '../services/priorAuthFormRenderer';
import { PRIOR_AUTH_REQUEST_STATUSES } from '@shared/schema';

const router = Router();

/** A path id: digits only, above zero. Anything else is null. */
function parseId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function userIdOf(req: any): string | null {
  const sub = req?.user?.claims?.sub;
  return typeof sub === 'string' && sub !== '' ? sub : null;
}

function fail(res: Response, error: unknown, fallback: string) {
  if (error instanceof PriorAuthError) {
    return res.status(error.status).json({
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    });
  }
  logger.error(fallback, {
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  return res.status(500).json({ message: fallback });
}

/**
 * Wraps a handler: resolves the caller's practice, parses :id when the route
 * has one, and turns thrown errors into responses.
 */
function handle(
  fallback: string,
  fn: (ctx: { req: any; res: Response; practiceId: number; id: number; userId: string | null }) => Promise<unknown>,
) {
  return async (req: any, res: Response) => {
    const practiceId = callerPracticeOrRefuse(req, res);
    if (practiceId === null) return;
    let id = 0;
    if (req.params.id !== undefined) {
      const parsed = parseId(req.params.id);
      if (parsed === null) return res.status(400).json({ message: 'Invalid id' });
      id = parsed;
    }
    try {
      await fn({ req, res, practiceId, id, userId: userIdOf(req) });
    } catch (error) {
      fail(res, error, fallback);
    }
  };
}

// ── Payer requirements ──────────────────────────────────────────────

router.get('/requirements', isAuthenticated, handle('Failed to fetch payer requirements', async ({ res, practiceId }) => {
  res.json(await listRequirements(practiceId));
}));

router.post('/requirements', isAuthenticated, handle('Failed to save payer requirement', async ({ req, res, practiceId, userId }) => {
  res.status(201).json(await createRequirement(practiceId, userId, req.body));
}));

router.patch('/requirements/:id', isAuthenticated, handle('Failed to save payer requirement', async ({ req, res, practiceId, id }) => {
  res.json(await updateRequirement(id, practiceId, req.body));
}));

router.delete('/requirements/:id', isAuthenticated, handle('Failed to remove payer requirement', async ({ res, practiceId, id }) => {
  await deleteRequirement(id, practiceId);
  res.status(204).end();
}));

// ── Requests ────────────────────────────────────────────────────────

router.get('/queue', isAuthenticated, handle('Failed to fetch the follow-up queue', async ({ req, res, practiceId }) => {
  res.json(await getFollowUpQueue(practiceId, { dueOnly: req.query.dueOnly === 'true' }));
}));

router.get('/', isAuthenticated, handle('Failed to fetch prior authorization requests', async ({ req, res, practiceId }) => {
  const patientId = req.query.patientId !== undefined ? parseId(String(req.query.patientId)) : undefined;
  if (patientId === null) return res.status(400).json({ message: 'Invalid patientId' });
  const status = typeof req.query.status === 'string' && req.query.status !== '' ? req.query.status : undefined;
  if (status && !(PRIOR_AUTH_REQUEST_STATUSES as readonly string[]).includes(status)) {
    return res.status(400).json({ message: 'Invalid status' });
  }
  res.json(await listRequests(practiceId, { patientId, status }));
}));

router.post('/', isAuthenticated, handle('Failed to create prior authorization request', async ({ req, res, practiceId, userId }) => {
  res.status(201).json(await createRequest(practiceId, userId, req.body));
}));

router.get('/:id', isAuthenticated, handle('Failed to fetch prior authorization request', async ({ res, practiceId, id }) => {
  res.json(await getRequest(id, practiceId));
}));

router.patch('/:id', isAuthenticated, handle('Failed to save prior authorization request', async ({ req, res, practiceId, id }) => {
  res.json(await updateRequest(id, practiceId, req.body));
}));

router.get('/:id/check', isAuthenticated, handle('Failed to check prior authorization request', async ({ res, practiceId, id }) => {
  res.json(await runCheck(id, practiceId));
}));

router.get('/:id/form.pdf', isAuthenticated, handle('Failed to build the request form', async ({ res, practiceId, id }) => {
  const buffer = await renderPriorAuthForm(await buildFormInput(id, practiceId));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="prior-auth-request-${id}.pdf"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(buffer);
}));

router.post('/:id/submit', isAuthenticated, handle('Failed to record submission', async ({ req, res, practiceId, id, userId }) => {
  res.json(await markSubmitted(id, practiceId, userId, req.body));
}));

router.post('/:id/follow-up', isAuthenticated, handle('Failed to record follow-up', async ({ req, res, practiceId, id, userId }) => {
  res.json(await recordFollowUp(id, practiceId, userId, req.body));
}));

router.post('/:id/decision', isAuthenticated, handle('Failed to record decision', async ({ req, res, practiceId, id, userId }) => {
  res.json(await recordDecision(id, practiceId, userId, req.body));
}));

export default router;
