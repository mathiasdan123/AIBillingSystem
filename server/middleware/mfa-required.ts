/**
 * MFA Enforcement Middleware for PHI Access
 *
 * HIPAA Security Rule 45 CFR 164.312(d) requires covered entities to implement
 * procedures to verify that a person seeking access to electronic protected
 * health information (ePHI) is the one claimed.
 *
 * This middleware enforces Multi-Factor Authentication for:
 * - Admin users accessing any sensitive operation
 * - Any user accessing Protected Health Information (PHI)
 * - Data export operations
 * - User management and administrative functions
 *
 * MFA VERIFICATION REQUIREMENTS:
 * - MFA must be enabled on the user's account (mfaEnabled: true)
 * - MFA must be verified within the current session (mfaVerifiedAt timestamp)
 * - Verification expires after MFA_SESSION_TIMEOUT of PHI inactivity (default: 60 minutes, sliding)
 */

import type { Request, Response, NextFunction } from 'express';
import { storage } from '../storage';
import logger from '../services/logger';
import { isMfaExemptDemoUser } from './demoPracticeExemption';

// MFA re-verification window for PHI/admin routes. Sliding: refreshed by PHI
// activity (see touchMfaSession), so it measures idleness, not wall-clock time
// since login. Override via MFA_SESSION_TIMEOUT_MS.
//
// Was a fixed 15 minutes, and *absolute* — mfaVerifiedAt was set at login and
// never refreshed, so a user working continuously was re-challenged four times
// an hour. On 2026-08-06 that repeatedly interrupted a biller mid-edit and was
// a large part of why an MFA problem took a full afternoon to unpick.
//
// No regulation prescribes an interval. 45 CFR 164.312(d) requires
// authentication without specifying frequency; 164.312(a)(2)(iii) (automatic
// logoff) is *addressable* and is written in terms of "inactivity" — which a
// sliding window models and a fixed one does not. The old 15-minute figure
// matches PCI DSS 8.2.8, which governs cardholder data, not PHI.
const MFA_SESSION_TIMEOUT = Number(process.env.MFA_SESSION_TIMEOUT_MS) || 60 * 60 * 1000;

// Don't write the session store on every single PHI request. Refreshing at most
// once a minute keeps the sliding window accurate to within a minute out of
// sixty while avoiding a store write per request.
const MFA_TOUCH_INTERVAL_MS = 60 * 1000;

// Absolute ceiling on how long one MFA challenge can authorize PHI access,
// regardless of activity. Anchored to mfaChallengedAt, which only a real
// challenge sets — touchMfaSession deliberately cannot move it.
//
// Without this, a sliding window plus continuous use means a single morning
// challenge authorizes an entire day, and 164.312(d) re-verification becomes
// login-only in practice. The cap keeps a bounded, defensible answer to "how
// often does a user actually re-prove identity?" while staying far away from
// the every-15-minutes behaviour that made the app unusable.
const MFA_ABSOLUTE_MAX = Number(process.env.MFA_ABSOLUTE_MAX_MS) || 8 * 60 * 60 * 1000;

// Extend Express session type to include MFA verification
declare module 'express-session' {
  interface SessionData {
    mfaVerifiedAt?: number;
    /** Last real MFA challenge. Anchors MFA_ABSOLUTE_MAX; activity never moves it. */
    mfaChallengedAt?: number;
    mfaUserId?: string;
  }
}

// Route patterns that require MFA for all authenticated users
const PHI_ROUTE_PATTERNS = [
  /^\/api\/patients/,
  /^\/api\/soap-notes/,
  /^\/api\/sessions/,
  /^\/api\/claims/,
  /^\/api\/insurance/,
  /^\/api\/eligibility/,
  /^\/api\/patient-consents/,
  /^\/api\/patient-rights/,
  /^\/api\/ai\/(generate-soap|transcribe)/,
  /^\/api\/voice/,
  /^\/api\/appeals/,
  /^\/api\/treatment-plans/,
  /^\/api\/assessments/,
  // Initial evaluations: health history, caregiver concerns, clinical
  // observations — PHI on par with soap-notes/treatment-plans.
  /^\/api\/evaluations/,
  // Progress Notes: per-goal clinical commentary, present-level narrative —
  // PHI on par with soap-notes/evaluations.
  /^\/api\/progress-notes/,
  // PDMS-2 structured assessments: per-child motor scores, clinical notes
  // and AI narratives — PHI on par with evaluations (role-gating audit).
  /^\/api\/pdms2-assessments/,
  // Revenue at Risk: the action queue lists claims by patient name and claim
  // number, the same data /api/claims and /api/appeals already gate.
  /^\/api\/revenue-at-risk/,
  // Analytics, reports and payer lookups: several routes under each return
  // rows by patient name or claim number, so the whole prefix is gated. Each
  // pattern ends at a path boundary so a longer name (for example
  // /api/practice-analytics, which holds only totals) is not caught.
  /^\/api\/analytics(\/|\?|$)/,
  /^\/api\/reports(\/|\?|$)/,
  /^\/api\/payer-intel(\/|\?|$)/,
  // Prior authorization requests: patient names, requested services and the
  // letter of medical necessity.
  /^\/api\/prior-auth-requests(\/|\?|$)/,
  // Treatment authorizations: patient names, authorization numbers, payer
  // approval letters and drafted request letters -- the records a prior-auth
  // request turns into, so they sit behind the same gate.
  /^\/api\/treatment-authorizations(\/|\?|$)/,
  // Deposit reconciliation: connected bank details and free-text notes.
  /^\/api\/reconciliation(\/|\?|$)/,
];

// Export route patterns require MFA
const EXPORT_ROUTE_PATTERNS = [
  /\/export/,
  /^\/api\/export-training-data/,
  /^\/api\/patients\/.*\/documents/,
  /^\/api\/patients\/.*\/statements/,
];

// Admin-only routes that require MFA
const ADMIN_ROUTE_PATTERNS = [
  /^\/api\/admin/,
  /^\/api\/users/,
  // Only the exact /api/invites endpoint (admin list/create) — NOT the
  // token-based subroutes: GET /api/invites/:token is the anonymous invite
  // landing lookup (the invitee has no session yet) and /:token/accept
  // carries its own isAuthenticated. Matching the whole prefix broke the
  // invite flow for every anonymous invitee in production.
  /^\/api\/invites\/?(\?|$)/,
  /^\/api\/setup/,
  /^\/api\/baa/,
  /^\/api\/breach/,
  /^\/api\/hard-delete/,
  // Support ticket admin queue: tickets can quote PHI and the queue is an
  // admin surface, but it lives at /api/support/reports rather than
  // /api/admin/* so the first pattern never matched it (role-gating audit).
  /^\/api\/support\/reports/,
];

/**
 * Check if a route path requires MFA enforcement
 */
export function requiresMfaEnforcement(path: string, userRole?: string, userEmail?: string): boolean {
  // Admin users always require MFA for sensitive operations
  if (userRole === 'admin') {
    // Check if it's a sensitive route for admins
    const isSensitiveRoute = [
      ...PHI_ROUTE_PATTERNS,
      ...EXPORT_ROUTE_PATTERNS,
      ...ADMIN_ROUTE_PATTERNS,
    ].some(pattern => pattern.test(path));

    if (isSensitiveRoute) return true;
  }

  // All users require MFA for PHI access
  if (PHI_ROUTE_PATTERNS.some(pattern => pattern.test(path))) {
    return true;
  }

  // All users require MFA for exports
  if (EXPORT_ROUTE_PATTERNS.some(pattern => pattern.test(path))) {
    return true;
  }

  // Admin-only routes always require MFA
  if (ADMIN_ROUTE_PATTERNS.some(pattern => pattern.test(path))) {
    return true;
  }

  return false;
}

/**
 * Check if MFA has been verified within the session timeout period
 */
export function isMfaSessionValid(session: any, userId: string): boolean {
  if (!session?.mfaVerifiedAt || !session?.mfaUserId) {
    return false;
  }

  // Ensure MFA was verified for this specific user
  if (session.mfaUserId !== userId) {
    return false;
  }

  const now = Date.now();

  // Sliding window: time since the last PHI activity (or challenge).
  if (now - session.mfaVerifiedAt >= MFA_SESSION_TIMEOUT) {
    return false;
  }

  // Absolute cap: time since the last real challenge, which activity cannot
  // extend. Sessions predating mfaChallengedAt fall back to mfaVerifiedAt
  // rather than being force-expired on deploy.
  const challengedAt = session.mfaChallengedAt ?? session.mfaVerifiedAt;
  if (now - challengedAt >= MFA_ABSOLUTE_MAX) {
    return false;
  }

  return true;
}

/**
 * Set MFA verification status in session
 * Call this after successful MFA verification
 */
export function setMfaVerified(session: any, userId: string): void {
  const now = Date.now();
  session.mfaVerifiedAt = now;
  // Anchor for the absolute cap. Only a real challenge moves this;
  // touchMfaSession must never write it.
  session.mfaChallengedAt = now;
  session.mfaUserId = userId;
}

/**
 * Slide the MFA window forward on PHI activity.
 *
 * Only call this once the session has already been found valid — it must
 * extend an active session, never resurrect an expired one. Throttled to one
 * write per MFA_TOUCH_INTERVAL_MS so a busy page doesn't write the session
 * store on every request.
 *
 * Returns true if the timestamp was moved (useful in tests).
 */
export function touchMfaSession(session: any): boolean {
  if (!session?.mfaVerifiedAt) return false;
  const now = Date.now();
  if (now - session.mfaVerifiedAt < MFA_TOUCH_INTERVAL_MS) return false;
  session.mfaVerifiedAt = now;
  return true;
}

/**
 * Clear MFA verification from session
 * Call this on logout or session invalidation
 */
export function clearMfaVerification(session: any): void {
  delete session.mfaVerifiedAt;
  delete session.mfaChallengedAt;
  delete session.mfaUserId;
}

/**
 * Get remaining MFA session time in milliseconds
 */
export function getMfaSessionTimeRemaining(session: any): number {
  if (!session?.mfaVerifiedAt) {
    return 0;
  }
  const now = Date.now();
  const slidingLeft = MFA_SESSION_TIMEOUT - (now - session.mfaVerifiedAt);
  const challengedAt = session.mfaChallengedAt ?? session.mfaVerifiedAt;
  const absoluteLeft = MFA_ABSOLUTE_MAX - (now - challengedAt);
  return Math.max(0, Math.min(slidingLeft, absoluteLeft));
}

/**
 * MFA Required Middleware
 *
 * Enforces MFA verification for sensitive operations.
 * Returns 403 if MFA is not enabled or not recently verified.
 *
 * Usage:
 *   app.get('/api/patients', isAuthenticated, mfaRequired, handler);
 *
 * Or apply to all PHI routes:
 *   app.use('/api/patients', isAuthenticated, mfaRequired);
 */
export const mfaRequired = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user;
    const userId = user?.claims?.sub;
    const session = (req as any).session;

    if (!userId) {
      return res.status(401).json({
        message: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    // Fetch user from database to check MFA status
    const dbUser = await storage.getUser(userId);

    if (!dbUser) {
      logger.warn('MFA check failed: User not found', { userId });
      return res.status(401).json({
        message: 'User not found',
        code: 'USER_NOT_FOUND'
      });
    }

    // Demo practice: fictional data only. Skip both the enrollment check and
    // the session challenge so a prospect is never asked for a code that
    // only the shared demo account's owner could produce.
    if (await isMfaExemptDemoUser(dbUser)) {
      return next();
    }

    // Check if MFA is enabled on the account
    if (!dbUser.mfaEnabled) {
      logger.warn('MFA enforcement failed: MFA not enabled', {
        userId,
        path: req.path,
        userRole: dbUser.role
      });
      return res.status(403).json({
        message: 'Multi-Factor Authentication is required for this operation. Please enable MFA in your security settings.',
        code: 'MFA_NOT_ENABLED',
        requiresSetup: true
      });
    }

    // Check if MFA has been verified recently in this session
    if (!isMfaSessionValid(session, userId)) {
      const timeRemaining = getMfaSessionTimeRemaining(session);

      logger.info('MFA verification required', {
        userId,
        path: req.path,
        sessionExpired: timeRemaining === 0,
        userRole: dbUser.role
      });

      return res.status(403).json({
        message: 'MFA verification required. Please complete MFA challenge to continue.',
        code: 'MFA_VERIFICATION_REQUIRED',
        requiresChallenge: true
      });
    }

    // MFA is valid. Slide the window forward so the timeout measures idleness
    // rather than time since login — checked first, extended second, so this
    // can only ever prolong an already-valid session.
    touchMfaSession(session);

    logger.debug('MFA verification passed', {
      userId,
      path: req.path,
      timeRemaining: getMfaSessionTimeRemaining(session)
    });

    next();
  } catch (error) {
    logger.error('MFA middleware error', {
      error: error instanceof Error ? error.message : String(error)
    });
    return res.status(500).json({
      message: 'Failed to verify MFA status',
      code: 'MFA_CHECK_FAILED'
    });
  }
};

/**
 * Conditional MFA Middleware
 *
 * Only enforces MFA for routes that match sensitive patterns.
 * Use this for applying MFA across a router or set of routes.
 *
 * Usage:
 *   app.use('/api', isAuthenticated, conditionalMfaRequired);
 */
export const conditionalMfaRequired = async (req: Request, res: Response, next: NextFunction) => {
  const userRole = (req as any).userRole;
  const userEmail = (req as any).user?.claims?.email || (req as any).userEmail;
  const userId = (req as any).user?.claims?.sub;

  // MFA bypass is restricted to non-production AND an explicit env allowlist.
  // Never bypass on a guessable email domain in production — that would defeat
  // HIPAA 164.312(d) for the whole company domain (e.g. demo@therapybill.com is
  // a real prod admin). Real demo accounts have MFA enrolled and don't need this.
  if (process.env.NODE_ENV !== 'production' && process.env.MFA_BYPASS_EMAILS) {
    const allowlist = process.env.MFA_BYPASS_EMAILS.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (userEmail && allowlist.includes(String(userEmail).toLowerCase())) {
      return next();
    }
  }

  // Use originalUrl to get the full path including mount prefix (e.g., /api/patients not /patients)
  const path = req.originalUrl || req.path;

  // Check if this route requires MFA
  if (!requiresMfaEnforcement(path, userRole, userEmail)) {
    return next();
  }

  // Apply MFA check
  return mfaRequired(req, res, next);
};

/**
 * MFA Required for Admin Operations
 *
 * Specifically checks for admin role AND MFA verification.
 * Use for sensitive admin-only operations.
 */
export const adminMfaRequired = async (req: Request, res: Response, next: NextFunction) => {
  const user = (req as any).user;
  const userId = user?.claims?.sub;

  if (!userId) {
    return res.status(401).json({
      message: 'Authentication required',
      code: 'AUTH_REQUIRED'
    });
  }

  const dbUser = await storage.getUser(userId);

  if (!dbUser || dbUser.role !== 'admin') {
    return res.status(403).json({
      message: 'Admin access required',
      code: 'ADMIN_REQUIRED'
    });
  }

  // Apply MFA check for admin
  return mfaRequired(req, res, next);
};

/**
 * MFA Setup Required Middleware
 *
 * Checks whether the user has MFA enabled on their account.
 * Unlike `mfaRequired` (which also checks session verification),
 * this middleware only checks whether MFA has been set up at all.
 *
 * Returns 403 with MFA_REQUIRED code if MFA is not enabled,
 * allowing the frontend to redirect users to MFA setup before
 * they can access PHI routes.
 *
 * HIPAA Security Rule: MFA must be mandatory for all users
 * accessing electronic Protected Health Information (ePHI).
 *
 * Usage:
 *   app.use('/api/patients', isAuthenticated, requireMfaSetup, mfaRequired);
 */
export const requireMfaSetup = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user;
    const userId = user?.claims?.sub;

    if (!userId) {
      return res.status(401).json({
        message: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    // Fetch user from database to check MFA status
    const dbUser = await storage.getUser(userId);

    if (!dbUser) {
      logger.warn('MFA setup check failed: User not found', { userId });
      return res.status(401).json({
        message: 'User not found',
        code: 'USER_NOT_FOUND'
      });
    }

    // If MFA is already enabled, proceed to next middleware (e.g., mfaRequired for session check)
    if (dbUser.mfaEnabled) {
      return next();
    }

    // Demo practice: fictional data only. The gates on either side of this
    // one (mfaSetupRequired, mfaRequired) already let these users through;
    // without the same check here the demo worked only while the shared
    // demo account happened to be enrolled.
    if (await isMfaExemptDemoUser(dbUser)) {
      return next();
    }

    // MFA is not set up — block access to PHI
    logger.warn('MFA setup required: user has not enabled MFA', {
      userId,
      path: req.path,
      userRole: dbUser.role
    });

    return res.status(403).json({
      error: {
        code: 'MFA_REQUIRED',
        message: 'Multi-factor authentication must be enabled to access this resource. Please set up MFA in your account settings.'
      }
    });
  } catch (error) {
    logger.error('MFA setup check middleware error', {
      error: error instanceof Error ? error.message : String(error)
    });
    return res.status(500).json({
      message: 'Failed to verify MFA status',
      code: 'MFA_CHECK_FAILED'
    });
  }
};

/**
 * Conditional MFA Setup Middleware
 *
 * Only enforces MFA setup for routes that match sensitive patterns.
 * Use this for applying MFA setup enforcement across a router.
 *
 * Usage:
 *   app.use('/api', isAuthenticated, conditionalRequireMfaSetup);
 */
export const conditionalRequireMfaSetup = async (req: Request, res: Response, next: NextFunction) => {
  const userRole = (req as any).userRole;
  const userEmail = (req as any).user?.claims?.email || (req as any).userEmail;
  // Use originalUrl to get the full path including mount prefix (e.g., /api/patients not /patients)
  const path = req.originalUrl || req.path;

  // Check if this route requires MFA
  if (!requiresMfaEnforcement(path, userRole, userEmail)) {
    return next();
  }

  // Apply MFA setup check
  return requireMfaSetup(req, res, next);
};

/**
 * Route patterns requiring MFA (exported for documentation and testing)
 */
export const MFA_PROTECTED_ROUTES = {
  phi: PHI_ROUTE_PATTERNS.map(p => p.toString()),
  exports: EXPORT_ROUTE_PATTERNS.map(p => p.toString()),
  admin: ADMIN_ROUTE_PATTERNS.map(p => p.toString()),
};

/**
 * Configuration constants (exported for testing)
 */
export const MFA_CONFIG = {
  sessionTimeout: MFA_SESSION_TIMEOUT,
  sessionTimeoutMinutes: MFA_SESSION_TIMEOUT / 60000,
  absoluteMax: MFA_ABSOLUTE_MAX,
  absoluteMaxHours: MFA_ABSOLUTE_MAX / 3600000,
};
