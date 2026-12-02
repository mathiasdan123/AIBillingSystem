/**
 * Which practice a staff request acts in.
 *
 * One rule: a request acts in the caller's OWN practice -- the one on their
 * user row, attached to the request by isAuthenticated as req.userPracticeId.
 * The practice is never taken from the request (query, body or headers) and
 * there is no default practice: an account that belongs to no practice acts
 * in none.
 *
 * Route files import getAuthorizedPracticeId from here instead of defining
 * their own. The files that still define one are listed, and may only
 * shrink, in server/__tests__/practiceScopeRatchet.test.ts.
 */
import type { Response } from 'express';
import logger from '../services/logger';

/** What an account with no practice is told. Shared so every refusal reads the same. */
export const NO_PRACTICE_RESPONSE = {
  message: 'Your account is not assigned to a practice.',
  code: 'NO_PRACTICE',
} as const;

/** Thrown by getAuthorizedPracticeId when the caller belongs to no practice. */
export class NoPracticeError extends Error {
  readonly status = 403;
  readonly code = NO_PRACTICE_RESPONSE.code;
  constructor() {
    super(NO_PRACTICE_RESPONSE.message);
    this.name = 'NoPracticeError';
  }
}

/** The caller's own practice id, or null when they belong to none. */
function ownPracticeId(req: any): number | null {
  const id = req?.userPracticeId;
  return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * A request may still carry ?practiceId= (several pages send it). It is
 * compared for the log only and never changes the answer.
 */
function noteNamedPractice(req: any, own: number): void {
  const named = req?.query?.practiceId;
  if (named === undefined || named === null || named === '') return;
  if (String(named).trim() === String(own)) return;
  logger.warn('Practice named in the request ignored; using the caller’s own practice', {
    userId: req?.user?.claims?.sub,
    practiceId: own,
    path: `${req?.baseUrl || ''}${req?.path || ''}`,
  });
}

/**
 * The practice this request acts in: the caller's own. Throws
 * NoPracticeError when the caller belongs to none.
 */
export function getAuthorizedPracticeId(req: any): number {
  const own = ownPracticeId(req);
  if (own === null) throw new NoPracticeError();
  noteNamedPractice(req, own);
  return own;
}

/**
 * Same answer for handlers that would rather not throw: the caller's own
 * practice, or null after answering 403 for a caller who belongs to none.
 *
 *   const practiceId = callerPracticeOrRefuse(req, res);
 *   if (practiceId === null) return;
 */
export function callerPracticeOrRefuse(req: any, res: Response): number | null {
  const own = ownPracticeId(req);
  if (own === null) {
    res.status(403).json(NO_PRACTICE_RESPONSE);
    return null;
  }
  noteNamedPractice(req, own);
  return own;
}

/**
 * Routes an account with no practice may still reach: its own sign-in state
 * and second-factor setup, and the first-install bootstrap (which has its own
 * guard). Everything else behind isAuthenticated answers NO_PRACTICE_RESPONSE.
 * Matched against the request path without its query string.
 */
const NO_PRACTICE_ALLOWED_PATHS = new Set([
  '/api/auth/user',
  '/api/mfa/setup',
  '/api/mfa/verify',
  '/api/mfa/disable',
  '/api/mfa/challenge',
  '/api/mfa/status',
  '/api/setup/make-admin',
]);

export function isAllowedWithoutPractice(req: any): boolean {
  const path = `${req?.baseUrl || ''}${req?.path || ''}`.replace(/\/+$/, '');
  return NO_PRACTICE_ALLOWED_PATHS.has(path);
}
