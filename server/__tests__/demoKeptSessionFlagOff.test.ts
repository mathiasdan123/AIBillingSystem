/**
 * Outside the dedicated demo environment, the demo sign-in account rules do
 * nothing: no lookup, no refusal, no changed answer. Also the pure rules of
 * the session mark and its absolute lifetime.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const storage = vi.hoisted(() => ({ getUser: vi.fn(), getDemoPractice: vi.fn() }));
vi.mock('../storage', () => ({ storage }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
const epoch = vi.hoisted(() => ({ read: vi.fn(async () => 7) }));
vi.mock('../services/demoReset', () => ({ readDemoResetEpoch: epoch.read }));

import {
  demoKeptAccountBoundary,
  demoKeptAccountTargetGuard,
  demoSignInActive,
  isKeptAccountInDemo,
  verifyDemoKeptSession,
} from '../services/demoKeptSession';
import {
  DEMO_SESSION_ABSOLUTE_MS,
  demoSessionMarkExpired,
  mintDemoSessionMark,
  readDemoSessionMark,
} from '../services/demoSessionMark';
import { DEMO_ACCOUNTS, demoAccountBaselineRole, isDemoAccountEmail } from '../services/demoAccounts';

const KEPT = 'demo@therapybill.com';
const saved = { ...process.env };
const account = { id: 'u1', email: KEPT, practiceId: 2, role: 'billing' };

function markedRequest(now = Date.now()) {
  const req: any = { sessionID: 'sid-1', session: { demoResetEpoch: 7 }, user: { claims: { sub: 'u1' } }, path: '/patients', method: 'GET', params: {} };
  mintDemoSessionMark(req, { userId: 'u1', practiceId: 2, epoch: 7 }, now);
  return req;
}
const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: unknown) => { res.body = body; return res; };
  return res;
};

beforeEach(() => {
  process.env.SESSION_SECRET = 'synthetic-session-secret-for-tests-only-0123456789';
  process.env.DEMO_ENVIRONMENT = 'true';
  process.env.DEMO_LOGIN_ENABLED = 'true';
  delete process.env.PLATFORM_ADMIN_EMAILS;
  storage.getUser.mockReset().mockResolvedValue(account);
  storage.getDemoPractice.mockReset().mockResolvedValue({ id: 2, isDemo: true });
  epoch.read.mockReset().mockResolvedValue(7);
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

describe('outside the demo environment', () => {
  const offValues = [undefined, '', 'false', '0', 'TRUE ', 'yes', 'true-ish'];

  it.each(offValues.filter((v) => v !== 'TRUE '))('DEMO_ENVIRONMENT=%j: the boundary and the target guard call next at once and look nothing up', async (value) => {
    if (value === undefined) delete process.env.DEMO_ENVIRONMENT;
    else process.env.DEMO_ENVIRONMENT = value;
    for (const handler of [demoKeptAccountBoundary, demoKeptAccountTargetGuard]) {
      for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
        const next = vi.fn();
        const res = response();
        // even for a demo sign-in account with no mark, on a route the demo refuses
        await handler({ user: { claims: { sub: 'u1' } }, session: {}, sessionID: 's', path: '/mfa/setup', method, params: { id: 'u1' } } as any, res, next);
        expect(next).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledWith();
        expect(res.body).toBeUndefined();
      }
    }
    expect(storage.getUser).not.toHaveBeenCalled();
    expect(storage.getDemoPractice).not.toHaveBeenCalled();
    expect(epoch.read).not.toHaveBeenCalled();
  });

  it('no address counts as a demo sign-in account for the refusals, and no session is eligible, valid mark or not', async () => {
    process.env.DEMO_ENVIRONMENT = 'false';
    for (const email of Object.keys(DEMO_ACCOUNTS)) expect(isKeptAccountInDemo(email)).toBe(false);
    expect(demoSignInActive()).toBe(false);
    expect(await verifyDemoKeptSession(markedRequest(), account)).toEqual({ ok: false, reason: 'demo sign-in is not active' });
    expect(storage.getDemoPractice).not.toHaveBeenCalled();
  });

  it('the demo environment with the demo sign-in off makes no session eligible either', async () => {
    process.env.DEMO_LOGIN_ENABLED = 'false';
    expect((await verifyDemoKeptSession(markedRequest(), account)).ok).toBe(false);
  });

  it('the account keeps its role outside the demo environment', () => {
    for (const [email, listed] of Object.entries(DEMO_ACCOUNTS)) {
      expect(demoAccountBaselineRole(email, false)).toBe(listed.role);
      expect(demoAccountBaselineRole(email, true)).toBe('billing');
    }
  });

  it('every new branch in the route files is behind the demo environment switch', () => {
    const root = path.resolve(__dirname, '..');
    const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
    // Route files use only the environment-gated helpers, never the bare address check.
    for (const file of ['routes/auth.ts', 'routes/localAuth.ts', 'routes/sso.ts']) {
      const source = read(file);
      expect(source).not.toContain('isDemoAccountEmail');
      expect(source).toContain('isKeptAccountInDemo');
    }
    const auth = read('routes/auth.ts');
    // The sign-in state is relaxed only behind both checks.
    expect(auth).toContain('if (isKeptAccountInDemo(user.email) && (await verifyDemoKeptSession(req, user)).ok) {');
    // The mark is written only where the gate's fence exists, which is the demo environment.
    expect(auth.match(/mintDemoSessionMark\(/g)).toHaveLength(1);
    expect(auth).toMatch(/if \(fence\) \{\s+try \{\s+mintDemoSessionMark\(/);
    expect(auth).toContain("if (!isDemoEnvironment() || !isDemoLoginEnabled()) return demoLogin(req, res);");
    // Nothing else in the server writes the mark.
    const writers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(full); }
        else if (entry.name.endsWith('.ts') && /mintDemoSessionMark\(|\[DEMO_SESSION_MARK\]\s*=/.test(fs.readFileSync(full, 'utf8'))) writers.push(path.relative(root, full));
      }
    };
    walk(root);
    expect(writers.sort()).toEqual(['routes/auth.ts', 'services/demoSessionMark.ts']);
  });
});

describe('who is a demo sign-in account', () => {
  it('matches the listed addresses in any case and nothing else', () => {
    expect(isDemoAccountEmail(KEPT)).toBe(true);
    expect(isDemoAccountEmail(' DEMO@TherapyBill.com ')).toBe(true);
    for (const other of ['demo@therapybill.co', 'xdemo@therapybill.com', 'demo@therapybill.com.evil.test', '', null, undefined]) {
      expect(isDemoAccountEmail(other as any)).toBe(false);
    }
  });
});

describe('the session mark', () => {
  it('a usable session: everything agrees', async () => {
    expect(await verifyDemoKeptSession(markedRequest(), account)).toEqual({ ok: true });
  });

  const refusals: Array<[string, (req: any) => void, Partial<typeof account> | null]> = [
    ['no mark', (req) => { delete req.session.demoSignIn; }, {}],
    ['another session id', (req) => { req.sessionID = 'sid-2'; }, {}],
    ['signed in as someone else', (req) => { req.user.claims.sub = 'u2'; }, {}],
    ['not signed in', (req) => { delete req.user; }, {}],
    ['issue time edited', (req) => { req.session.demoSignIn.issuedAt += 1; }, {}],
    ['epoch edited', (req) => { req.session.demoSignIn.epoch = 8; }, {}],
    ['session stamp from another epoch', (req) => { req.session.demoResetEpoch = 6; }, {}],
    ['no session stamp', (req) => { delete req.session.demoResetEpoch; }, {}],
    ['practice edited', (req) => { req.session.demoSignIn.practiceId = 3; }, {}],
    ['account on another practice', () => {}, { practiceId: 3 }],
    ['account on no practice', () => {}, { practiceId: null as any }],
    ['administrator role', () => {}, { role: 'admin' }],
    ['another address', () => {}, { email: 'someone@synthetic.test' }],
    ['no account', () => {}, null],
  ];
  it.each(refusals)('refused: %s', async (_name, change, accountChange) => {
    const req = markedRequest();
    change(req);
    const verdict = await verifyDemoKeptSession(req, accountChange === null ? null : { ...account, ...accountChange });
    expect(verdict.ok).toBe(false);
  });

  it('refused when the epoch changed, the practice is gone or not a sample practice, or anything throws', async () => {
    epoch.read.mockResolvedValueOnce(8);
    expect((await verifyDemoKeptSession(markedRequest(), account)).ok).toBe(false);
    storage.getDemoPractice.mockResolvedValueOnce(undefined);
    expect((await verifyDemoKeptSession(markedRequest(), account)).ok).toBe(false);
    storage.getDemoPractice.mockResolvedValueOnce({ id: 2, isDemo: false });
    expect((await verifyDemoKeptSession(markedRequest(), account)).ok).toBe(false);
    storage.getDemoPractice.mockRejectedValueOnce(new Error('synthetic'));
    expect(await verifyDemoKeptSession(markedRequest(), account)).toEqual({ ok: false, reason: 'could not be verified' });
    epoch.read.mockRejectedValueOnce(new Error('synthetic'));
    expect((await verifyDemoKeptSession(markedRequest(), account)).ok).toBe(false);
    // without the signing secret nothing can be verified
    const req = markedRequest();
    delete process.env.SESSION_SECRET;
    expect(await verifyDemoKeptSession(req, account)).toEqual({ ok: false, reason: 'could not be verified' });
  });

  it('a platform administrator address is never eligible', async () => {
    process.env.PLATFORM_ADMIN_EMAILS = KEPT;
    expect(await verifyDemoKeptSession(markedRequest(), account)).toEqual({ ok: false, reason: 'platform administrator' });
  });

  it('the absolute lifetime: good one millisecond before two hours, over at two hours, whatever the activity', async () => {
    const issued = 1_800_000_000_000;
    const req = markedRequest(issued);
    expect(DEMO_SESSION_ABSOLUTE_MS).toBe(2 * 60 * 60 * 1000);
    expect(demoSessionMarkExpired(req.session, issued)).toBe(false);
    expect(demoSessionMarkExpired(req.session, issued + DEMO_SESSION_ABSOLUTE_MS - 1)).toBe(false);
    expect(demoSessionMarkExpired(req.session, issued + DEMO_SESSION_ABSOLUTE_MS)).toBe(true);
    // a mark that cannot be read, or claims to be from the future, counts as over
    expect(demoSessionMarkExpired({ demoSignIn: true }, issued)).toBe(true);
    expect(demoSessionMarkExpired({ demoSignIn: { ...req.session.demoSignIn, issuedAt: 'x' } }, issued)).toBe(true);
    expect(demoSessionMarkExpired(req.session, issued - 5 * 60_000)).toBe(true);
    // an unmarked session has no absolute lifetime (ordinary sessions are untouched)
    expect(demoSessionMarkExpired({ passport: {} }, issued + 10 * DEMO_SESSION_ABSOLUTE_MS)).toBe(false);
    expect(demoSessionMarkExpired(null)).toBe(false);
    expect(readDemoSessionMark(req.session)).toMatchObject({ userId: 'u1', practiceId: 2, epoch: 7, issuedAt: issued });
  });
});

describe('the boundary in the demo environment', () => {
  const call = async (req: any) => {
    const res = response();
    const next = vi.fn();
    await demoKeptAccountBoundary(req, res, next);
    return { res, next };
  };

  it('signed-out requests and other accounts pass through to the existing gates', async () => {
    expect((await call({ path: '/patients', method: 'GET' })).next).toHaveBeenCalledTimes(1);
    storage.getUser.mockResolvedValue({ id: 'u9', email: 'someone@synthetic.test', practiceId: 2, role: 'admin' });
    const other = await call({ user: { claims: { sub: 'u9' } }, session: {}, sessionID: 's', path: '/mfa/setup', method: 'POST' });
    expect(other.next).toHaveBeenCalledTimes(1);
    expect(storage.getDemoPractice).not.toHaveBeenCalled();
  });

  it('a demo sign-in account without a usable session: 401 on protected paths, its sign-in state and sign-out still reachable', async () => {
    const bare = (p: string, method = 'GET') => ({ user: { claims: { sub: 'u1' } }, session: { demoResetEpoch: 7 }, sessionID: 's', path: p, method });
    for (const p of ['/patients', '/claims', '/analytics/dashboard', '/users', '/mfa/status']) {
      const { res, next } = await call(bare(p));
      expect(res.statusCode, p).toBe(401);
      expect(res.body).toEqual({ message: 'Unauthorized' });
      expect(next).not.toHaveBeenCalled();
    }
    for (const p of ['/auth/user', '/auth/logout', '/logout', '/demo-login', '/health', '/release']) {
      expect((await call(bare(p))).next, p).toHaveBeenCalledTimes(1);
    }
    // a path that merely starts like a reachable one is not reachable
    expect((await call(bare('/auth/user/../patients'))).res.statusCode).toBe(401);
    expect((await call(bare('/auth/users'))).res.statusCode).toBe(401);
  });

  it('a usable session passes for the tour and is refused the account-changing routes', async () => {
    const usable = (p: string, method: string) => ({ ...markedRequest(), path: p, method });
    expect((await call(usable('/patients', 'GET'))).next).toHaveBeenCalledTimes(1);
    expect((await call(usable('/claims/12', 'PATCH'))).next).toHaveBeenCalledTimes(1);
    for (const p of ['/mfa/setup', '/mfa/verify', '/mfa/disable', '/mfa/challenge', '/users/u1/role', '/users/u1/mfa/reset', '/setup/make-admin', '/invites', '/invites/t/accept', '/sso/config', '/mcp-api-keys']) {
      const { res, next } = await call(usable(p, 'POST'));
      expect(res.statusCode, p).toBe(403);
      expect(res.body.code).toBe('DEMO_ACCOUNT_FIXED');
      expect(next).not.toHaveBeenCalled();
    }
    // reading those is left to the routes' own checks
    expect((await call(usable('/mfa/status', 'GET'))).next).toHaveBeenCalledTimes(1);
  });

  it('an account lookup that fails refuses the request', async () => {
    storage.getUser.mockRejectedValue(new Error('synthetic'));
    const { res, next } = await call({ ...markedRequest(), path: '/patients', method: 'GET' });
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('the target guard refuses a change aimed at a demo sign-in account, lets reads and other targets through, and refuses when the lookup fails', async () => {
    const run = async (method: string) => {
      const res = response();
      const next = vi.fn();
      await demoKeptAccountTargetGuard({ method, params: { id: 'u1' } } as any, res, next);
      return { res, next };
    };
    expect((await run('PATCH')).res.statusCode).toBe(403);
    expect((await run('GET')).next).toHaveBeenCalledTimes(1);
    storage.getUser.mockResolvedValue({ id: 'u9', email: 'someone@synthetic.test' });
    expect((await run('PATCH')).next).toHaveBeenCalledTimes(1);
    storage.getUser.mockRejectedValue(new Error('synthetic'));
    expect((await run('PATCH')).res.statusCode).toBe(403);
  });
});

describe('registration', () => {
  it('server/routes.ts mounts the boundary on /api ahead of the second-factor gates and every router', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '..', 'routes.ts'), 'utf8');
    const at = (text: string) => { const i = source.indexOf(text); expect(i, text).toBeGreaterThan(-1); return i; };
    const boundary = at("app.use('/api', demoKeptAccountBoundary);");
    expect(at('await setupAuth(app);')).toBeLessThan(boundary);
    expect(boundary).toBeLessThan(at("app.use('/api', mfaSetupRequired);"));
    expect(boundary).toBeLessThan(at("app.use('/api', conditionalMfaRequired);"));
    expect(boundary).toBeLessThan(at("app.use('/api', authRouter);"));
    expect(source.match(/demoKeptAccountBoundary/g)).toHaveLength(2);
  });
});
