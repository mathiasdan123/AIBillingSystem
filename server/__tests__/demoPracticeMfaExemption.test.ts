/**
 * Demo-practice MFA exemption.
 *
 * Live failure this guards (2026-10-26 to 2026-11-04): the mfaSecret
 * encryption fix force-reset every enrollment, including the shared
 * demo@therapybill.com account behind the public "Try Free Demo" button.
 * mfa-setup-required reads mfaEnabled from the account record, so every
 * prospect was walled off with "Set Up Two-Factor Authentication" until an
 * admin happened to re-enroll that account by hand. Demo-practice users
 * must never be gated on MFA; real-practice users must always be.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockStorage = vi.hoisted(() => ({
  getUser: vi.fn(),
  getPractice: vi.fn(),
}));
vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../services/platformAdmin', () => ({
  isPlatformAdminEmail: (email: string | null | undefined) => email === 'platform@therapybill.com',
}));

import { isMfaExemptDemoUser, clearDemoPracticeCache } from '../middleware/demoPracticeExemption';
import express from 'express';
import request from 'supertest';
import { mfaRequired, conditionalMfaRequired, conditionalRequireMfaSetup, requireMfaSetup } from '../middleware/mfa-required';
import { mfaSetupRequired } from '../middleware/mfa-setup-required';

function req(overrides: any = {}): any {
  return {
    path: '/api/patients',
    originalUrl: '/api/patients',
    user: { claims: { sub: 'user-1' } },
    session: {},
    ...overrides,
  };
}
function res(): any {
  const r: any = {};
  r.status = vi.fn().mockReturnValue(r);
  r.json = vi.fn().mockReturnValue(r);
  return r;
}

const DEMO_PRACTICE = { id: 42, isDemo: true };
const REAL_PRACTICE = { id: 7, isDemo: false };

beforeEach(() => {
  vi.clearAllMocks();
  clearDemoPracticeCache();
  delete process.env.SKIP_MFA_ENFORCEMENT;
});

describe('isMfaExemptDemoUser', () => {
  it('is true for a user of the demo practice', async () => {
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    expect(await isMfaExemptDemoUser({ practiceId: 42, email: 'demo@therapybill.com' })).toBe(true);
  });

  it('is false for a real practice, a missing practice, and no practiceId', async () => {
    mockStorage.getPractice.mockResolvedValue(REAL_PRACTICE);
    expect(await isMfaExemptDemoUser({ practiceId: 7, email: 'x@example.com' })).toBe(false);
    mockStorage.getPractice.mockResolvedValue(undefined);
    expect(await isMfaExemptDemoUser({ practiceId: 99, email: 'x@example.com' })).toBe(false);
    expect(await isMfaExemptDemoUser({ practiceId: null, email: 'x@example.com' })).toBe(false);
  });

  it('never exempts a platform admin, even on the demo practice', async () => {
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    expect(await isMfaExemptDemoUser({ practiceId: 42, email: 'platform@therapybill.com' })).toBe(false);
  });

  it('fails closed when the practice lookup throws', async () => {
    mockStorage.getPractice.mockRejectedValue(new Error('db down'));
    expect(await isMfaExemptDemoUser({ practiceId: 42, email: 'demo@therapybill.com' })).toBe(false);
  });

  it('caches the practice flag so repeated checks do not hit the database', async () => {
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    await isMfaExemptDemoUser({ practiceId: 42, email: 'demo@therapybill.com' });
    await isMfaExemptDemoUser({ practiceId: 42, email: 'demo@therapybill.com' });
    expect(mockStorage.getPractice).toHaveBeenCalledTimes(1);
  });
});

describe('mfaSetupRequired with the demo practice', () => {
  it('lets an un-enrolled demo-practice user through (the Try Free Demo path)', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', email: 'demo@therapybill.com', practiceId: 42, mfaEnabled: false, role: 'admin' });
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    const next = vi.fn();
    const r = res();

    await mfaSetupRequired(req(), r, next);

    expect(next).toHaveBeenCalled();
    expect(r.status).not.toHaveBeenCalled();
  });

  it('still blocks an un-enrolled real-practice user', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', email: 'therapist@clinic.com', practiceId: 7, mfaEnabled: false, role: 'therapist' });
    mockStorage.getPractice.mockResolvedValue(REAL_PRACTICE);
    const next = vi.fn();
    const r = res();

    await mfaSetupRequired(req(), r, next);

    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(403);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'MFA_SETUP_REQUIRED' }));
  });
});

describe('mfaRequired with the demo practice', () => {
  it('skips the session challenge for a demo-practice user whose MFA window lapsed', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', email: 'demo@therapybill.com', practiceId: 42, mfaEnabled: true, role: 'admin' });
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    const next = vi.fn();
    const r = res();

    await mfaRequired(req({ session: {} }), r, next); // no mfaVerifiedAt at all

    expect(next).toHaveBeenCalled();
    expect(r.status).not.toHaveBeenCalled();
  });

  it('still challenges a real-practice user whose MFA window lapsed', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', email: 'therapist@clinic.com', practiceId: 7, mfaEnabled: true, role: 'therapist' });
    mockStorage.getPractice.mockResolvedValue(REAL_PRACTICE);
    const next = vi.fn();
    const r = res();

    await mfaRequired(req({ session: {} }), r, next);

    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(403);
  });

  it('still challenges a platform admin attached to the demo practice', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', email: 'platform@therapybill.com', practiceId: 42, mfaEnabled: true, role: 'admin' });
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    const next = vi.fn();
    const r = res();

    await mfaRequired(req({ session: {} }), r, next);

    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(403);
  });
});

describe('requireMfaSetup with the demo practice', () => {
  it('lets an un-enrolled demo-practice user through', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', practiceId: 42, email: 'demo@therapybill.com', role: 'admin', mfaEnabled: false });
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    const next = vi.fn();
    const r = res();
    await requireMfaSetup(req(), r, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(r.status).not.toHaveBeenCalled();
  });

  it('still blocks an un-enrolled real-practice user', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', practiceId: 7, email: 'x@example.com', role: 'admin', mfaEnabled: false });
    mockStorage.getPractice.mockResolvedValue(REAL_PRACTICE);
    const next = vi.fn();
    const r = res();
    await requireMfaSetup(req(), r, next);
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(403);
  });

  it('still blocks an un-enrolled platform admin attached to the demo practice', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'user-1', practiceId: 42, email: 'platform@therapybill.com', role: 'admin', mfaEnabled: false });
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    const next = vi.fn();
    const r = res();
    await requireMfaSetup(req(), r, next);
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(403);
  });
});

/**
 * The three gates together, in the order server/routes.ts mounts them. Each
 * gate was tested alone before; the demo still broke because the middle one
 * was never asked the question the other two answer.
 */
describe('the MFA gates as mounted, for a PHI route', () => {
  const PHI_PATHS = ['/api/patients', '/api/claims', '/api/appeals', '/api/soap-notes'];

  function makeApp(user: Record<string, unknown>) {
    const app = express();
    app.use((r: any, _res, next) => {
      r.user = { claims: { sub: user.id, email: user.email } };
      r.userRole = user.role;
      r.session = {};
      next();
    });
    app.use('/api', mfaSetupRequired);
    app.use('/api', conditionalRequireMfaSetup);
    app.use('/api', conditionalMfaRequired);
    app.use('/api', (_req, r) => r.json({ reached: true }));
    return app;
  }

  it('mounts the gates in this order in server/routes.ts', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const source = readFileSync(resolve(__dirname, '..', 'routes.ts'), 'utf8');
    const at = (gate: string) => source.indexOf(`app.use('/api', ${gate});`);
    expect(at('mfaSetupRequired')).toBeGreaterThan(-1);
    expect(at('conditionalRequireMfaSetup')).toBeGreaterThan(at('mfaSetupRequired'));
    expect(at('conditionalMfaRequired')).toBeGreaterThan(at('conditionalRequireMfaSetup'));
  });

  it.each(['admin', 'billing', 'therapist'])('an un-enrolled demo-practice %s reaches every PHI route', async (role) => {
    const user = { id: 'demo-1', practiceId: 42, email: 'demo@therapybill.com', role, mfaEnabled: false };
    mockStorage.getUser.mockResolvedValue(user);
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    for (const path of PHI_PATHS) {
      const response = await request(makeApp(user)).get(path);
      expect(response.status, path).toBe(200);
      expect(response.body).toEqual({ reached: true });
    }
  });

  it.each(['admin', 'billing', 'therapist'])('an un-enrolled real-practice %s reaches none of them', async (role) => {
    const user = { id: 'real-1', practiceId: 7, email: 'x@example.com', role, mfaEnabled: false };
    mockStorage.getUser.mockResolvedValue(user);
    mockStorage.getPractice.mockResolvedValue(REAL_PRACTICE);
    for (const path of PHI_PATHS) {
      const response = await request(makeApp(user)).get(path);
      expect(response.status, path).toBe(403);
      expect(response.body.reached).toBeUndefined();
    }
  });

  it('an enrolled real-practice user with no verified session is challenged, not let through', async () => {
    const user = { id: 'real-2', practiceId: 7, email: 'y@example.com', role: 'billing', mfaEnabled: true };
    mockStorage.getUser.mockResolvedValue(user);
    mockStorage.getPractice.mockResolvedValue(REAL_PRACTICE);
    for (const path of PHI_PATHS) {
      const response = await request(makeApp(user)).get(path);
      expect(response.status, path).toBe(403);
      expect(response.body.reached).toBeUndefined();
    }
  });

  it('an un-enrolled platform admin attached to the demo practice reaches none of them', async () => {
    const user = { id: 'plat-1', practiceId: 42, email: 'platform@therapybill.com', role: 'admin', mfaEnabled: false };
    mockStorage.getUser.mockResolvedValue(user);
    mockStorage.getPractice.mockResolvedValue(DEMO_PRACTICE);
    for (const path of PHI_PATHS) {
      const response = await request(makeApp(user)).get(path);
      expect(response.status, path).toBe(403);
      expect(response.body.reached).toBeUndefined();
    }
  });
});
