/**
 * Dedicated demo environment only: what makes a session of a demo sign-in
 * account usable.
 *
 * A demo sign-in account is shared by every visitor and holds sample data
 * only. Inside the demo environment it may be used through exactly one
 * door, the gated demo sign-in, and only for as long as all of this holds:
 *
 *   - the environment is the demo and the demo sign-in is switched on;
 *   - the session carries the mark that sign-in wrote, with a signature
 *     that binds it to this session id and to what it says;
 *   - the mark, the session and the database agree on who is signed in;
 *   - the mark is from the current reset epoch, and so is the session;
 *   - less than DEMO_SESSION_ABSOLUTE_MS has passed since the sign-in,
 *     however active the session has been;
 *   - the account is still exactly the seeded one: a demo sign-in address,
 *     never a platform administrator, on the sample practice, with the
 *     baseline role.
 *
 * Anything that cannot be verified counts as not holding. Nothing here is
 * taken from the request body, a header, a cookie value or any flag the
 * browser sends, and neither the address nor the practice's demo flag is
 * enough by itself.
 *
 * Outside the demo environment none of this applies and nothing here
 * changes any answer.
 */
import { timingSafeEqual } from 'crypto';
import type { Request, RequestHandler } from 'express';
import { storage } from '../storage';
import logger from './logger';
import { isDemoEnvironment } from './demoEnvironment';
import { isDemoLoginEnabled } from './demoLoginGate';
import { isPlatformAdminEmail } from './platformAdmin';
import { DEMO_ENVIRONMENT_ACCOUNT_ROLE, isDemoAccountEmail } from './demoAccounts';
import { demoSessionMarkExpired, readDemoSessionMark, signDemoSessionMark, type SessionLike } from './demoSessionMark';

/** Session key of the reset epoch stamp (services/demoSessionStore.ts). */
const EPOCH_STAMP = 'demoResetEpoch';

export {
  DEMO_SESSION_MARK,
  DEMO_SESSION_ABSOLUTE_MS,
  demoSessionMarkExpired,
  hasDemoSessionMark,
  mintDemoSessionMark,
  readDemoSessionMark,
} from './demoSessionMark';
export type { DemoSessionMark } from './demoSessionMark';

/** Demo environment on and demo sign-in on. */
export function demoSignInActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDemoEnvironment(env) && isDemoLoginEnabled(env);
}

/** Demo environment only: is this address one of the demo sign-in accounts? */
export function isKeptAccountInDemo(email: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return isDemoEnvironment(env) && isDemoAccountEmail(email);
}

export type DemoSessionVerdict = { ok: true } | { ok: false; reason: string };

interface AccountLike {
  id?: string | null;
  email?: string | null;
  practiceId?: number | null;
  role?: string | null;
}

const readEpoch = async (): Promise<number> => (await import('./demoReset')).readDemoResetEpoch();

/**
 * Does this request's session entitle it to act as the demo sign-in account
 * `account`? Never throws: a failure to verify is a "no".
 */
export async function verifyDemoKeptSession(req: Request, account: AccountLike | null | undefined): Promise<DemoSessionVerdict> {
  const no = (reason: string): DemoSessionVerdict => ({ ok: false, reason });
  try {
    if (!demoSignInActive()) return no('demo sign-in is not active');
    if (!account?.id || !isDemoAccountEmail(account.email)) return no('not a demo sign-in account');
    if (isPlatformAdminEmail(account.email)) return no('platform administrator');

    const session = (req as any).session as SessionLike;
    const sid = (req as any).sessionID as string | undefined;
    const signedInAs = (req as any).user?.claims?.sub;
    if (!session || !sid || !signedInAs) return no('no session');
    if (signedInAs !== account.id) return no('session is for another account');

    const mark = readDemoSessionMark(session);
    if (!mark) return no('no mark');
    const expected = Buffer.from(signDemoSessionMark(sid, mark), 'hex');
    const given = Buffer.from(mark.sig, 'hex');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return no('mark signature');
    if (mark.userId !== account.id) return no('mark is for another account');
    if (demoSessionMarkExpired(session)) return no('absolute lifetime reached');

    const epoch = await readEpoch();
    if (mark.epoch !== epoch || session[EPOCH_STAMP] !== epoch) return no('not the current reset epoch');

    const practice = await storage.getDemoPractice();
    if (!practice || practice.isDemo !== true) return no('no sample practice');
    if (account.practiceId !== practice.id || mark.practiceId !== practice.id) return no('not on the sample practice');
    if (account.role !== DEMO_ENVIRONMENT_ACCOUNT_ROLE) return no('not the baseline role');
    return { ok: true };
  } catch (error) {
    logger.warn('Demo session check could not be completed; treating the session as not usable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return no('could not be verified');
  }
}

/**
 * Paths (below /api) a demo sign-in account's session may always reach:
 * reading its own sign-in state (which keeps its ordinary answer when the
 * session is not usable), signing out, signing in again, and the public
 * status endpoints.
 */
const ALWAYS_REACHABLE: ReadonlyArray<RegExp> = [
  /^\/auth\/user\/?$/,
  /^\/auth\/logout\/?$/,
  /^\/logout\/?$/,
  /^\/demo-login\/?$/,
  /^\/health(\/.*)?$/,
  /^\/release\/?$/,
];

/**
 * What a demo sign-in account may never do, usable session or not: change
 * how the account is entered, what it may do, or who else can get in.
 */
const NEVER_FOR_A_DEMO_ACCOUNT: ReadonlyArray<RegExp> = [
  /^\/mfa\/(setup|verify|disable|challenge)\/?$/,
  /^\/users\/[^/]+\/(role|mfa\/reset)\/?$/,
  /^\/setup\/make-admin\/?$/,
  /^\/invites(\/.*)?$/,
  /^\/sso(\/.*)?$/,
  /^\/mcp-api-keys(\/.*)?$/,
  /^\/api-keys(\/.*)?$/,
];

const READ_ONLY = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Mounted on /api ahead of the second-factor gates. Outside the demo
 * environment it does nothing at all. Inside it, a request signed in as a
 * demo sign-in account goes no further unless its session is usable (see
 * the top of this file), and never reaches the routes listed above with
 * anything but a read. Every other account passes through to the existing
 * gates unchanged.
 */
export const demoKeptAccountBoundary: RequestHandler = async (req, res, next) => {
  if (!isDemoEnvironment()) return next();
  const userId = (req as any).user?.claims?.sub;
  if (!userId) return next();

  let account: Awaited<ReturnType<typeof storage.getUser>>;
  try {
    account = await storage.getUser(userId);
  } catch (error) {
    logger.warn('Demo boundary: account lookup failed; request refused', {
      error: error instanceof Error ? error.message : String(error),
    });
    return res.status(401).json({ message: 'Unauthorized' });
  }
  if (!account || !isDemoAccountEmail(account.email)) return next();

  const path = req.path;
  if (ALWAYS_REACHABLE.some((pattern) => pattern.test(path))) return next();

  const verdict = await verifyDemoKeptSession(req, account);
  if (!verdict.ok) {
    logger.warn('Demo boundary: demo sign-in account session is not usable', { path, reason: verdict.reason });
    return res.status(401).json({ message: 'Unauthorized' });
  }
  if (!READ_ONLY.has(req.method) && NEVER_FOR_A_DEMO_ACCOUNT.some((pattern) => pattern.test(path))) {
    return res.status(403).json({ message: 'This is not available in the demo.', code: 'DEMO_ACCOUNT_FIXED' });
  }
  (req as any).demoKeptSessionVerified = true;
  return next();
};

/**
 * Demo environment only: a change aimed at a demo sign-in account by id
 * (its role, its second factor) is refused whoever asks. A target that
 * cannot be looked up is refused too. Reads pass. Outside the demo
 * environment this does nothing.
 */
export const demoKeptAccountTargetGuard: RequestHandler = async (req, res, next) => {
  if (!isDemoEnvironment() || READ_ONLY.has(req.method)) return next();
  const refuse = () => res.status(403).json({ message: 'This is not available in the demo.', code: 'DEMO_ACCOUNT_FIXED' });
  try {
    const target = await storage.getUser(String(req.params.id ?? ''));
    if (target && isDemoAccountEmail(target.email)) return refuse();
    return next();
  } catch {
    return refuse();
  }
};
