import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';

// Mock storage
const mockStorage = vi.hoisted(() => ({
  getUser: vi.fn(),
}));

vi.mock('../storage', () => ({
  storage: mockStorage,
}));

// Mock logger
vi.mock('../services/logger', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  requireMfaSetup,
  conditionalRequireMfaSetup,
  requiresMfaEnforcement,
  isMfaSessionValid,
  setMfaVerified,
  clearMfaVerification,
  getMfaSessionTimeRemaining,
  mfaRequired,
  adminMfaRequired,
  MFA_CONFIG,
} from '../middleware/mfa-required';

function createMockReq(overrides: any = {}): any {
  return {
    path: '/api/patients',
    originalUrl: '/api/patients',
    user: { claims: { sub: 'user-1' } },
    session: {},
    ...overrides,
  };
}

function createMockRes() {
  const res: any = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return res;
}

describe('MFA Required Middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ---- requiresMfaEnforcement ----

  it('should require MFA for PHI routes', () => {
    expect(requiresMfaEnforcement('/api/patients')).toBe(true);
    expect(requiresMfaEnforcement('/api/patients/1')).toBe(true);
    expect(requiresMfaEnforcement('/api/soap-notes')).toBe(true);
    expect(requiresMfaEnforcement('/api/claims')).toBe(true);
    // PDMS-2 assessments are per-child motor scores + clinical narrative —
    // PHI on par with evaluations (role-gating audit).
    expect(requiresMfaEnforcement('/api/pdms2-assessments')).toBe(true);
    expect(requiresMfaEnforcement('/api/pdms2-assessments/5')).toBe(true);
  });

  it('should require MFA for analytics, reports and payer lookups, for every role', () => {
    const paths = [
      '/api/analytics',
      '/api/analytics/dashboard',
      '/api/analytics/patient-ar-aging',
      '/api/analytics/cancellations/by-patient?start=2026-01-01',
      '/api/analytics/biller-cockpit',
      '/api/analytics/reports/daily-insights',
      '/api/reports',
      '/api/reports/timely-filing',
      '/api/reports/patient-credits?start=2026-01-01',
      '/api/reports/custom/generate',
      '/api/reports/custom/saved/3/run',
      '/api/payer-intel/cob',
      '/api/payer-intel/discovery',
    ];
    for (const role of [undefined, 'admin', 'billing', 'therapist']) {
      for (const path of paths) {
        expect(requiresMfaEnforcement(path, role), `${path} as ${role}`).toBe(true);
      }
    }
  });

  it('should require MFA for deposit reconciliation, for every role', () => {
    const paths = [
      '/api/reconciliation',
      '/api/reconciliation/link-token',
      '/api/reconciliation/exchange',
      '/api/reconciliation/items',
      '/api/reconciliation/run',
      '/api/reconciliation/exceptions',
      '/api/reconciliation/exceptions/12',
      '/api/reconciliation/statement?from=2026-01-01&to=2026-01-31',
    ];
    for (const role of [undefined, 'admin', 'billing', 'therapist']) {
      for (const path of paths) {
        expect(requiresMfaEnforcement(path, role), `${path} as ${role}`).toBe(true);
      }
    }
  });

  it('should require MFA for treatment authorizations, for every role', () => {
    const paths = [
      '/api/treatment-authorizations',
      '/api/treatment-authorizations?patientId=12',
      '/api/treatment-authorizations/12',
      '/api/treatment-authorizations/12/use-units',
      '/api/treatment-authorizations/expiring',
      '/api/treatment-authorizations/utilization',
      '/api/treatment-authorizations/draft-request',
    ];
    for (const role of [undefined, 'admin', 'billing', 'therapist']) {
      for (const path of paths) {
        expect(requiresMfaEnforcement(path, role), `${path} as ${role}`).toBe(true);
      }
      expect(requiresMfaEnforcement('/api/treatment-authorizations-summary', role)).toBe(false);
    }
  });

  it('those patterns stop at the path boundary and leave other prefixes alone', () => {
    const paths = [
      '/api/practice-analytics',
      '/api/practice-analytics/summary',
      '/api/analytics-events',
      '/api/reportsx',
      '/api/payer-intelligence',
      '/api/reconciliation-export-log',
      '/api/reconciliations',
    ];
    for (const role of [undefined, 'admin', 'billing', 'therapist']) {
      for (const path of paths) {
        expect(requiresMfaEnforcement(path, role), `${path} as ${role}`).toBe(false);
      }
    }
  });

  it('should require MFA for the revenue-at-risk queue, for every role', () => {
    for (const role of [undefined, 'admin', 'billing', 'therapist']) {
      expect(requiresMfaEnforcement('/api/revenue-at-risk/summary', role)).toBe(true);
      expect(requiresMfaEnforcement('/api/revenue-at-risk/summary?queue=completed', role)).toBe(true);
    }
  });

  it('should require MFA for export routes', () => {
    expect(requiresMfaEnforcement('/api/export-training-data')).toBe(true);
    expect(requiresMfaEnforcement('/api/patients/1/documents')).toBe(true);
    expect(requiresMfaEnforcement('/api/some/export')).toBe(true);
  });

  it('should require MFA for admin routes', () => {
    expect(requiresMfaEnforcement('/api/admin')).toBe(true);
    expect(requiresMfaEnforcement('/api/users')).toBe(true);
    expect(requiresMfaEnforcement('/api/breach')).toBe(true);
    // Support ticket admin queue lives OUTSIDE /api/admin — it needs its own
    // pattern (role-gating audit). Ticket intake itself stays un-listed.
    expect(requiresMfaEnforcement('/api/support/reports')).toBe(true);
    expect(requiresMfaEnforcement('/api/support/reports/3/replies')).toBe(true);
  });

  it('should NOT require MFA for non-sensitive routes', () => {
    expect(requiresMfaEnforcement('/api/health')).toBe(false);
    expect(requiresMfaEnforcement('/api/settings')).toBe(false);
    expect(requiresMfaEnforcement('/login')).toBe(false);
  });

  // ---- isMfaSessionValid ----

  it('should return false if session has no mfaVerifiedAt', () => {
    expect(isMfaSessionValid({}, 'user-1')).toBe(false);
    expect(isMfaSessionValid({ mfaVerifiedAt: Date.now() }, 'user-1')).toBe(false); // missing mfaUserId
  });

  it('should return false if mfaUserId does not match', () => {
    const session = { mfaVerifiedAt: Date.now(), mfaUserId: 'user-2' };
    expect(isMfaSessionValid(session, 'user-1')).toBe(false);
  });

  it('should return true if MFA was verified recently for the correct user', () => {
    const session = { mfaVerifiedAt: Date.now(), mfaUserId: 'user-1' };
    expect(isMfaSessionValid(session, 'user-1')).toBe(true);
  });

  it('should return false if MFA session has expired (>8 hours)', () => {
    const session = {
      mfaVerifiedAt: Date.now() - (9 * 60 * 60 * 1000), // 9 hours ago
      mfaUserId: 'user-1',
    };
    expect(isMfaSessionValid(session, 'user-1')).toBe(false);
  });

  // ---- setMfaVerified / clearMfaVerification ----

  it('should set and clear MFA verification on session', () => {
    const session: any = {};
    setMfaVerified(session, 'user-1');
    expect(session.mfaVerifiedAt).toBeDefined();
    expect(session.mfaUserId).toBe('user-1');

    clearMfaVerification(session);
    expect(session.mfaVerifiedAt).toBeUndefined();
    expect(session.mfaUserId).toBeUndefined();
  });

  // ---- getMfaSessionTimeRemaining ----

  it('should return 0 when no mfaVerifiedAt in session', () => {
    expect(getMfaSessionTimeRemaining({})).toBe(0);
  });

  it('should return positive time when session is still valid', () => {
    const session = { mfaVerifiedAt: Date.now() - (5 * 60 * 1000) }; // 5 min ago
    const remaining = getMfaSessionTimeRemaining(session);
    // Should be roughly 10 min (15-min timeout - 5 min elapsed)
    expect(remaining).toBeGreaterThan(8 * 60 * 1000);
    expect(remaining).toBeLessThanOrEqual(60 * 60 * 1000);
  });

  // ---- requireMfaSetup middleware ----

  it('should return 401 if no user ID is present', async () => {
    const req = createMockReq({ user: {} });
    const res = createMockRes();
    const next = vi.fn();
    await requireMfaSetup(req as Request, res as Response, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
  });

  it('should return 401 if user not found in database', async () => {
    const req = createMockReq();
    const res = createMockRes();
    const next = vi.fn();
    mockStorage.getUser.mockResolvedValue(null);
    await requireMfaSetup(req as Request, res as Response, next);
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('should call next() if MFA is enabled on the user account', async () => {
    const req = createMockReq();
    const res = createMockRes();
    const next = vi.fn();
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', mfaEnabled: true, role: 'therapist' });
    await requireMfaSetup(req as Request, res as Response, next);
    expect(next).toHaveBeenCalled();
  });

  it('should return 403 with MFA_REQUIRED if MFA is not enabled', async () => {
    const req = createMockReq();
    const res = createMockRes();
    const next = vi.fn();
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', mfaEnabled: false, role: 'therapist' });
    await requireMfaSetup(req as Request, res as Response, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'MFA_REQUIRED' }),
      }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('should return 500 if storage throws an error', async () => {
    const req = createMockReq();
    const res = createMockRes();
    const next = vi.fn();
    mockStorage.getUser.mockRejectedValue(new Error('DB down'));
    await requireMfaSetup(req as Request, res as Response, next);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'MFA_CHECK_FAILED' }));
  });

  // ---- conditionalRequireMfaSetup ----

  it('should skip MFA check for non-sensitive routes', async () => {
    const req = createMockReq({ originalUrl: '/api/health', path: '/api/health' });
    const res = createMockRes();
    const next = vi.fn();
    await conditionalRequireMfaSetup(req as Request, res as Response, next);
    expect(next).toHaveBeenCalled();
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });

  it('should enforce MFA setup for PHI routes via conditionalRequireMfaSetup', async () => {
    const req = createMockReq({ originalUrl: '/api/patients/1', path: '/api/patients/1' });
    const res = createMockRes();
    const next = vi.fn();
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', mfaEnabled: false, role: 'therapist' });
    await conditionalRequireMfaSetup(req as Request, res as Response, next);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  // ---- adminMfaRequired ----

  it('should return 403 for non-admin users on admin MFA route', async () => {
    const req = createMockReq();
    const res = createMockRes();
    const next = vi.fn();
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', role: 'therapist', mfaEnabled: true });
    await adminMfaRequired(req as Request, res as Response, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ADMIN_REQUIRED' }));
  });

  it('should proceed to MFA check for admin users on admin MFA route', async () => {
    const req = createMockReq({
      session: { mfaVerifiedAt: Date.now(), mfaUserId: 'user-1' },
    });
    const res = createMockRes();
    const next = vi.fn();
    // adminMfaRequired calls getUser once, then mfaRequired calls it again
    mockStorage.getUser
      .mockResolvedValueOnce({ id: 'user-1', role: 'admin', mfaEnabled: true })
      .mockResolvedValueOnce({ id: 'user-1', role: 'admin', mfaEnabled: true });
    await adminMfaRequired(req as Request, res as Response, next);
    expect(next).toHaveBeenCalled();
  });

  // ---- MFA_CONFIG ----

  it('should export correct MFA session timeout config', () => {
    // 60-minute SLIDING window, refreshed by PHI activity (touchMfaSession).
    // No regulation sets this interval — 164.312(a)(2)(iii) is addressable and
    // speaks of inactivity, which is what a sliding window measures.
    expect(MFA_CONFIG.sessionTimeout).toBe(60 * 60 * 1000);
    expect(MFA_CONFIG.sessionTimeoutMinutes).toBe(60);
  });
});

describe('invite route MFA scoping (anonymous invite landing must work)', () => {

  it('still gates the admin list/create endpoint', () => {
    expect(requiresMfaEnforcement('/api/invites')).toBe(true);
    expect(requiresMfaEnforcement('/api/invites/')).toBe(true);
    expect(requiresMfaEnforcement('/api/invites?status=pending')).toBe(true);
  });

  it('does NOT gate token-based invite subroutes (anonymous landing + accept)', () => {
    expect(requiresMfaEnforcement('/api/invites/f608904abc123')).toBe(false);
    expect(requiresMfaEnforcement('/api/invites/f608904abc123/accept')).toBe(false);
  });
});

describe('mfaSetupRequired — anonymous requests fall through to route auth', () => {
  it('calls next() for sessionless requests (public endpoints must work)', async () => {
    const { mfaSetupRequired } = await import('../middleware/mfa-setup-required');
    const req: any = { path: '/public/book/some-practice', user: undefined };
    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const next = vi.fn();
    await mfaSetupRequired(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('still blocks a logged-in user without MFA from non-exempt paths', async () => {
    const { mfaSetupRequired } = await import('../middleware/mfa-setup-required');
    mockStorage.getUser.mockResolvedValueOnce({ id: 'u1', role: 'billing', mfaEnabled: false });
    const req: any = { path: '/claims', user: { claims: { sub: 'u1' } } };
    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const next = vi.fn();
    await mfaSetupRequired(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('lets a logged-in user with MFA proceed', async () => {
    const { mfaSetupRequired } = await import('../middleware/mfa-setup-required');
    mockStorage.getUser.mockResolvedValueOnce({ id: 'u1', role: 'billing', mfaEnabled: true });
    const req: any = { path: '/claims', user: { claims: { sub: 'u1' } } };
    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const next = vi.fn();
    await mfaSetupRequired(req, res, next);
    expect(next).toHaveBeenCalled();
  });
});
