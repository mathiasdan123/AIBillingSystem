/**
 * The mark the gated demo sign-in writes on the session it issues, and the
 * absolute lifetime that goes with it. Pure: no database, no storage, so
 * the session store can use it. What the mark is for, and everything else
 * that must hold before a marked session is usable, is in
 * services/demoKeptSession.ts.
 */
import { createHmac } from 'crypto';

/** Session key of the mark. Written only by the gated demo sign-in. */
export const DEMO_SESSION_MARK = 'demoSignIn';
/** A marked session ends this long after it was issued, active or not. */
export const DEMO_SESSION_ABSOLUTE_MS = 2 * 60 * 60 * 1000;

export interface DemoSessionMark {
  userId: string;
  practiceId: number;
  epoch: number;
  issuedAt: number;
  sig: string;
}

export type SessionLike = Record<string, unknown> | null | undefined;

export function signDemoSessionMark(sid: string, mark: Omit<DemoSessionMark, 'sig'>): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('no session secret');
  return createHmac('sha256', secret)
    .update(['demo-sign-in', sid, mark.userId, mark.practiceId, mark.epoch, mark.issuedAt].join('|'))
    .digest('hex');
}

/** The mark as stored, if it has the right shape. Says nothing about validity. */
export function readDemoSessionMark(session: SessionLike): DemoSessionMark | null {
  const raw = session?.[DEMO_SESSION_MARK] as Partial<DemoSessionMark> | undefined;
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.userId !== 'string' || !raw.userId) return null;
  if (!Number.isInteger(raw.practiceId) || !Number.isInteger(raw.epoch)) return null;
  if (typeof raw.issuedAt !== 'number' || !Number.isFinite(raw.issuedAt)) return null;
  if (typeof raw.sig !== 'string' || !raw.sig) return null;
  return raw as DemoSessionMark;
}

/** True when a session carries anything under the mark's key. */
export function hasDemoSessionMark(session: SessionLike): boolean {
  return session != null && session[DEMO_SESSION_MARK] !== undefined;
}

/**
 * True when a marked session has reached the end of its absolute lifetime,
 * or its mark cannot be read. Used by the session store, which then neither
 * returns nor writes the session.
 */
export function demoSessionMarkExpired(session: SessionLike, now: number = Date.now()): boolean {
  if (!hasDemoSessionMark(session)) return false;
  const mark = readDemoSessionMark(session);
  if (!mark) return true;
  return now - mark.issuedAt >= DEMO_SESSION_ABSOLUTE_MS || mark.issuedAt > now + 60_000;
}

/**
 * Write the mark. Called from one place: the demo sign-in route, while it
 * holds the reset gate, with the epoch it read under the gate.
 */
export function mintDemoSessionMark(
  req: { sessionID?: string; session?: any },
  identity: { userId: string; practiceId: number; epoch: number },
  now: number = Date.now(),
): void {
  if (!req.session || !req.sessionID) throw new Error('no session to mark');
  const mark = { userId: identity.userId, practiceId: identity.practiceId, epoch: identity.epoch, issuedAt: now };
  req.session[DEMO_SESSION_MARK] = { ...mark, sig: signDemoSessionMark(req.sessionID, mark) };
}

