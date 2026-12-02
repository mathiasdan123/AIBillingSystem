/**
 * Which practice a staff request acts in (utils/practiceScope.ts), the
 * no-practice check in isAuthenticated (replitAuth.ts), and the platform
 * admin allowlist (services/platformAdmin.ts).
 *
 * A request acts in the caller's own practice. The practice is never taken
 * from the request and there is no default practice; an account with no
 * practice reaches only its own sign-in and second-factor routes. Nobody is a
 * platform admin unless the allowlist variable names them.
 *
 * Storage and the logger are mocked; isAuthenticated itself is the real one.
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockStorage, mockLogger } = vi.hoisted(() => ({
  mockStorage: { getUser: vi.fn() },
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, pool: null, getDb: async () => ({}), getPool: () => null, dbReady: Promise.resolve() }));
vi.mock('../services/logger', () => ({ default: mockLogger }));
vi.mock('../routes/localAuth', () => ({ default: (_req: any, _res: any, next: any) => next() }));

import {
  getAuthorizedPracticeId, callerPracticeOrRefuse, isAllowedWithoutPractice, NoPracticeError, NO_PRACTICE_RESPONSE,
} from '../utils/practiceScope';
import { isPlatformAdminEmail } from '../services/platformAdmin';
import { isAuthenticated } from '../replitAuth';

const OWN = 42;
const OTHER = 77;

function fakeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
}
/** A request as isAuthenticated leaves it for a signed-in caller. */
function scoped(extra: Record<string, any> = {}) {
  return { userPracticeId: OWN, userRole: 'admin', isPlatformAdmin: false, query: {}, body: {}, headers: {}, user: { claims: { sub: 'u1' } }, ...extra };
}

describe('getAuthorizedPracticeId / callerPracticeOrRefuse', () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the caller's own practice", () => {
    expect(getAuthorizedPracticeId(scoped())).toBe(OWN);
    const res = fakeRes();
    expect(callerPracticeOrRefuse(scoped(), res)).toBe(OWN);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('is not moved by a practice named anywhere in the request, for any caller', () => {
    const named = [
      { query: { practiceId: String(OTHER) } },
      { query: { practiceId: '1' } },
      { query: { practiceId: [String(OTHER), '1'] } },
      { body: { practiceId: OTHER } },
      { headers: { 'x-practice-id': String(OTHER) } },
      { params: { practiceId: String(OTHER) } },
      { authorizedPracticeId: OTHER },
      { practiceId: OTHER },
      { user: { claims: { sub: 'u1', practiceId: OTHER }, practiceId: OTHER } },
    ];
    for (const who of [{}, { isPlatformAdmin: true }, { userRole: 'therapist' }, { userRole: 'billing' }]) {
      for (const extra of named) {
        const req = scoped({ ...who, ...extra });
        expect(getAuthorizedPracticeId(req), JSON.stringify({ who, extra })).toBe(OWN);
        expect(callerPracticeOrRefuse(req, fakeRes()), JSON.stringify({ who, extra })).toBe(OWN);
      }
    }
  });

  it('logs a warning when the query names another practice, and stays quiet otherwise', () => {
    getAuthorizedPracticeId(scoped({ query: { practiceId: String(OWN) } }));
    getAuthorizedPracticeId(scoped());
    expect(mockLogger.warn).not.toHaveBeenCalled();
    getAuthorizedPracticeId(scoped({ query: { practiceId: String(OTHER) } }));
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn.mock.calls[0][1]).toMatchObject({ practiceId: OWN, userId: 'u1' });
  });

  it('has no default practice: a caller who belongs to none is refused, whoever they are', () => {
    for (const userPracticeId of [undefined, null, 0, -1, NaN, '42', 1.5]) {
      for (const who of [{}, { isPlatformAdmin: true }, { userRole: 'therapist' }]) {
        const req = scoped({ ...who, userPracticeId, query: { practiceId: '1' }, body: { practiceId: 1 }, authorizedPracticeId: 1 });
        expect(() => getAuthorizedPracticeId(req), String(userPracticeId)).toThrow(NoPracticeError);
        const res = fakeRes();
        expect(callerPracticeOrRefuse(req, res), String(userPracticeId)).toBeNull();
        expect(res.statusCode).toBe(403);
        expect(res.body).toEqual(NO_PRACTICE_RESPONSE);
      }
    }
    try { getAuthorizedPracticeId(scoped({ userPracticeId: undefined })); } catch (error: any) {
      expect(error.status).toBe(403);
      expect(error.code).toBe('NO_PRACTICE');
    }
  });
});

describe('isAuthenticated: an account with no practice', () => {
  const session = (sub = 'u1') => ({ isAuthenticated: () => true, user: { claims: { sub } } });
  const run = async (req: any) => {
    const res = fakeRes();
    const next = vi.fn();
    await isAuthenticated(req, res, next);
    return { res, next, req };
  };
  const at = (path: string, extra: Record<string, any> = {}) => ({ ...session(), baseUrl: '', path, query: {}, ...extra });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@synthetic.test';
  });
  afterEach(() => { delete process.env.PLATFORM_ADMIN_EMAILS; });

  it('a signed-in account with a practice goes through and carries its own practice', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'u1', email: 'staff@synthetic.test', practiceId: OWN, role: 'therapist' });
    const { res, next, req } = await run(at('/api/patients', { query: { practiceId: '1' } }));
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.userPracticeId).toBe(OWN);
  });

  it('is refused on every route outside the short list, in any role', async () => {
    for (const role of ['admin', 'billing', 'therapist']) {
      mockStorage.getUser.mockResolvedValue({ id: 'u1', email: 'orphan@synthetic.test', practiceId: null, role });
      for (const path of [
        '/api/patients', '/api/claims', '/api/billing-tasks', '/api/onboarding/status', '/api/daily-report',
        '/api/locations', '/api/payer-contracts', '/api/data-import/history', '/api/auth/users', '/api/users',
        '/api/invites', '/api/auth/user/extra', '/api/mfa', '/api/support/report',
      ]) {
        const { res, next } = await run(at(path, { query: { practiceId: '1' } }));
        expect(next, `${role} ${path}`).not.toHaveBeenCalled();
        expect(res.statusCode, `${role} ${path}`).toBe(403);
        expect(res.body).toEqual(NO_PRACTICE_RESPONSE);
      }
    }
  });

  it('still reaches its own sign-in state and second-factor routes', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'u1', email: 'orphan@synthetic.test', practiceId: null, role: 'therapist' });
    for (const path of ['/api/auth/user', '/api/mfa/setup', '/api/mfa/verify', '/api/mfa/disable', '/api/mfa/challenge', '/api/mfa/status', '/api/setup/make-admin']) {
      const { res, next } = await run(at(path));
      expect(next, path).toHaveBeenCalledTimes(1);
      expect(res.status, path).not.toHaveBeenCalled();
    }
    // The same routes as express sees them under a mounted router.
    const mounted = await run({ ...session(), baseUrl: '/api', path: '/auth/user', query: {} });
    expect(mounted.next).toHaveBeenCalledTimes(1);
    expect(isAllowedWithoutPractice({ baseUrl: '/api', path: '/mfa/status/' })).toBe(true);
    expect(isAllowedWithoutPractice({ baseUrl: '/api', path: '/auth/users' })).toBe(false);
  });

  it('a user row that is missing or cannot be loaded is treated the same way', async () => {
    mockStorage.getUser.mockResolvedValue(undefined);
    expect((await run(at('/api/patients'))).res.statusCode).toBe(403);
    mockStorage.getUser.mockRejectedValue(new Error('synthetic lookup failure'));
    const failed = await run(at('/api/patients'));
    expect(failed.next).not.toHaveBeenCalled();
    expect(failed.res.statusCode).toBe(403);
  });

  it('a platform admin with no practice reaches the platform functions and nothing else', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'u1', email: 'platform-admin@synthetic.test', practiceId: null, role: 'admin' });
    for (const path of [
      '/api/support/reports', '/api/support/reports/5/replies', '/api/support/replies/7/publish', '/api/baa', '/api/baa/12',
      '/api/billing-engine/periods', '/api/billing-engine/run', '/api/admin/audit-integrity-check', '/api/auth/user', '/api/mfa/status',
    ]) {
      const { res, next, req } = await run(at(path));
      expect(next, path).toHaveBeenCalledTimes(1);
      expect(res.status, path).not.toHaveBeenCalled();
      expect(req.isPlatformAdmin, path).toBe(true);
    }
    for (const path of [
      '/api/patients', '/api/patients/1', '/api/claims', '/api/locations', '/api/onboarding/status', '/api/billing-tasks',
      '/api/admin/breach-incidents', '/api/admin/audit-integrity-check/extra', '/api/users', '/api/invites',
      // Near misses of the platform paths are not platform paths.
      '/api/supportx', '/api/support-tickets', '/api/baaa', '/api/baa-records', '/api/billing-engineer', '/api/billing',
    ]) {
      for (const query of [{}, { practiceId: '1' }, { practiceId: String(OTHER) }]) {
        const { res, next } = await run(at(path, { query }));
        expect(next, `${path} ${JSON.stringify(query)}`).not.toHaveBeenCalled();
        expect(res.statusCode, `${path} ${JSON.stringify(query)}`).toBe(403);
        expect(res.body, path).toEqual(NO_PRACTICE_RESPONSE);
      }
    }
  });

  it('the platform functions are not opened to an ordinary account with no practice', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'u1', email: 'orphan@synthetic.test', practiceId: null, role: 'admin' });
    for (const path of ['/api/support/reports', '/api/baa', '/api/billing-engine/periods', '/api/admin/audit-integrity-check']) {
      const { res, next } = await run(at(path));
      expect(next, path).not.toHaveBeenCalled();
      expect(res.statusCode, path).toBe(403);
    }
  });

  it('a platform admin who has a practice goes through everywhere, in that practice', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'u1', email: 'platform-admin@synthetic.test', practiceId: OWN, role: 'admin' });
    for (const path of ['/api/patients', '/api/support/reports', '/api/baa', '/api/claims']) {
      const { next, req } = await run(at(path));
      expect(next, path).toHaveBeenCalledTimes(1);
      expect(req.userPracticeId).toBe(OWN);
    }
  });

  it('a request with no session is answered 401 before any of this', async () => {
    const res = fakeRes();
    const next = vi.fn();
    await isAuthenticated({ isAuthenticated: () => false, path: '/api/patients' } as any, res, next);
    expect(res.statusCode).toBe(401);
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });
});

describe('platform admin allowlist', () => {
  afterEach(() => { delete process.env.PLATFORM_ADMIN_EMAILS; });

  it('names nobody when the variable is unset or blank', () => {
    for (const value of [undefined, '', '   ', ',', ' , ,']) {
      if (value === undefined) delete process.env.PLATFORM_ADMIN_EMAILS; else process.env.PLATFORM_ADMIN_EMAILS = value;
      for (const email of ['daniel@therapybillai.com', 'admin@synthetic.test', '', null, undefined]) {
        expect(isPlatformAdminEmail(email as any), `${JSON.stringify(value)} ${email}`).toBe(false);
      }
    }
  });

  it('names exactly the listed addresses, ignoring case and spacing', () => {
    process.env.PLATFORM_ADMIN_EMAILS = ' One@Synthetic.Test , two@synthetic.test ';
    expect(isPlatformAdminEmail('one@synthetic.test')).toBe(true);
    expect(isPlatformAdminEmail('TWO@synthetic.test')).toBe(true);
    expect(isPlatformAdminEmail('three@synthetic.test')).toBe(false);
    expect(isPlatformAdminEmail('daniel@therapybillai.com')).toBe(false);
  });
});
