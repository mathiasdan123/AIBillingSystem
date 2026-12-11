/**
 * Demo environment only: makes "everyone is signed out at the nightly reset"
 * hold even for work that was already under way when the reset happened.
 *
 * The reset deletes every stored session. On its own that is not enough: a
 * request that began before the reset can write a session afterwards. So
 * every session is stamped with a reset epoch (a number that changes each
 * time a nightly reset removes the data), and:
 *
 *   - the stamp is the epoch of the moment the WORK began, never of the
 *     moment the session happens to be written. For an ordinary request
 *     that is the epoch read when the request arrived. For a demo sign-in
 *     it is the epoch read while the sign-in holds the reset gate;
 *   - a session whose stamp is not the current epoch is never written, and
 *   - a session whose stamp is not the current epoch is never returned: it
 *     is destroyed and the request is treated as signed out.
 *
 * A session issued by the demo sign-in also has an absolute lifetime, counted
 * from that sign-in. Past it the session is treated exactly like one from
 * before a reset: never returned, never written.
 *
 * A demo sign-in is additionally fenced to the reset gate (DemoSignInFence):
 * once it no longer holds the gate, because it ran too long, its gate
 * connection was lost, or its caller went away, nothing it does can store a
 * session, and anything it already stored is removed.
 *
 * How a write is tied to its request: express-session hands the store the
 * session object, which carries its request (`session.req`). That link is
 * used rather than any ambient context, so it holds for writes made late,
 * from callbacks, long after the route handler returned.
 *
 * The store underneath is the real one and is otherwise untouched. If the
 * epoch cannot be read the request fails rather than being let through.
 */
import type { RequestHandler } from 'express';
import type { SessionData, Store } from 'express-session';
import { demoSessionMarkExpired } from './demoSessionMark';

// Loaded on first use: this file is imported wherever the session
// middleware is, and must not pull the database in with it.
const readDemoResetEpoch = async (): Promise<number> => (await import('./demoReset')).readDemoResetEpoch();

const STAMP = 'demoResetEpoch';
const REQUEST_EPOCH = Symbol('demoRequestEpoch');
const SIGN_IN_FENCE = Symbol('demoSignInFence');

type Carrier = Record<symbol, unknown>;

/** The reset gate, as far as a sign-in needs it. */
interface GateView {
  readonly held: boolean;
  verify: () => Promise<void>;
}

export class DemoSignInFenced extends Error {
  constructor() {
    super('this demo sign-in no longer holds the reset gate; no session is stored for it');
    this.name = 'DemoSignInFenced';
  }
}

/**
 * Ties one demo sign-in's session to the reset gate it holds.
 */
export class DemoSignInFence {
  private revokedFlag = false;
  /** Sessions this sign-in stored, and how to remove each. */
  private readonly stored = new Map<string, () => Promise<void>>();
  private readonly writes = new Set<Promise<void>>();

  constructor(
    /** The reset epoch read while holding the gate. */
    public readonly epoch: number,
    private readonly gate: GateView,
  ) {}

  /** True once this sign-in may no longer store or keep a session. */
  get revoked(): boolean {
    return this.revokedFlag || !this.gate.held;
  }

  /** Attach to the request whose session writes are to be fenced. */
  attach(req: unknown): void {
    (req as Carrier)[SIGN_IN_FENCE] = this;
  }

  /** For the store guard: a write by this sign-in has started. */
  track(sid: string, write: Promise<void>, remove: () => Promise<void>): void {
    this.stored.set(sid, remove);
    this.writes.add(write);
    void write.finally(() => this.writes.delete(write));
  }

  /**
   * Store the session for good, as the last step before the sign-in is
   * answered: confirm with the database that the gate is still held, write
   * the session through the store, and confirm again. False = no session
   * was issued (and none is left behind).
   */
  async commit(req: { session?: any }): Promise<boolean> {
    if (this.revoked || !req.session) return false;
    try {
      await this.gate.verify();
      req.session[STAMP] = this.epoch;
      await new Promise<void>((resolve, reject) => {
        req.session.save((error: unknown) => (error ? reject(error) : resolve()));
      });
      await this.gate.verify();
    } catch {
      await this.revoke();
      return false;
    }
    if (this.revoked) {
      await this.revoke();
      return false;
    }
    return true;
  }

  /**
   * From now on this sign-in stores nothing, and what it stored is removed.
   * Waits for a write already on its way so that it, too, is removed.
   */
  async revoke(): Promise<void> {
    this.revokedFlag = true;
    await Promise.allSettled(Array.from(this.writes));
    for (const remove of Array.from(this.stored.values())) await remove().catch(() => {});
    this.stored.clear();
  }
}

/**
 * Middleware placed ahead of the session middleware: notes on each request
 * the reset epoch of the moment it arrived. Sessions the request stores are
 * stamped with that, not with whatever the epoch is by the time they are
 * written.
 */
export function noteDemoRequestEpoch(readEpoch: () => Promise<number> = readDemoResetEpoch): RequestHandler {
  return (req, _res, next) => {
    readEpoch().then(
      (epoch) => {
        (req as unknown as Carrier)[REQUEST_EPOCH] = epoch;
        next();
      },
      // Unreadable: note nothing. The store guard reads it for itself and
      // fails the request if a session is involved, as it always has.
      () => next(),
    );
  };
}

export function guardDemoSessionStore<T extends Store>(store: T, readEpoch: () => Promise<number> = readDemoResetEpoch): T {
  const get = store.get.bind(store);
  const set = store.set.bind(store);
  const destroy = store.destroy.bind(store);
  const touch = store.touch ? store.touch.bind(store) : null;
  const stampOf = (session: SessionData | null | undefined) => (session as Record<string, unknown> | null | undefined)?.[STAMP];
  const requestOf = (session: unknown): Carrier | undefined => (session as { req?: Carrier } | null | undefined)?.req;
  const fenceOf = (session: unknown) => requestOf(session)?.[SIGN_IN_FENCE] as DemoSignInFence | undefined;
  const remove = (sid: string) => new Promise<void>((resolve) => destroy(sid, () => resolve()));
  // A session the demo sign-in issued ends a fixed time after it was issued
  // (services/demoKeptSession.ts). Activity does not move that time: it is
  // part of the mark, which is written once and signed.
  const expired = (session: unknown) => demoSessionMarkExpired(session as Record<string, unknown> | null | undefined);

  store.get = (sid, callback) => {
    get(sid, (error, session) => {
      if (error || !session) return callback(error, session);
      readEpoch().then(
        (epoch) => {
          // Current epoch, and (for a session the demo sign-in issued) still
          // inside its absolute lifetime. Otherwise it is gone.
          if (stampOf(session) === epoch && !expired(session)) return callback(null, session);
          destroy(sid, () => callback(null, null));
        },
        (epochError) => callback(epochError),
      );
    });
  };

  store.set = (sid, session, callback) => {
    const fence = fenceOf(session);
    if (fence?.revoked) return callback?.(new DemoSignInFenced());
    // Past its absolute lifetime: never written again, by anything. A
    // request that was already under way cannot bring it back.
    if (expired(session)) return fence ? callback?.(new DemoSignInFenced()) : void remove(sid).then(() => callback?.());
    readEpoch().then(
      (epoch) => {
        // The generation this work belongs to: the gate's for a sign-in,
        // else the one its request arrived in. Never "whatever it is now",
        // unless the write has no request at all.
        const began = fence?.epoch ?? (requestOf(session)?.[REQUEST_EPOCH] as number | undefined) ?? epoch;
        if (stampOf(session) === undefined) (session as unknown as Record<string, unknown>)[STAMP] = began;
        if (fence) {
          if (fence.revoked || stampOf(session) !== fence.epoch || fence.epoch !== epoch) return callback?.(new DemoSignInFenced());
          let done: () => void = () => {};
          fence.track(sid, new Promise<void>((resolve) => { done = resolve; }), () => remove(sid));
          set(sid, session, (error) => {
            // Lost the gate while the write was on its way: take it back.
            if (!error && fence.revoked) {
              void remove(sid).then(() => { done(); callback?.(new DemoSignInFenced()); });
              return;
            }
            done();
            callback?.(error);
          });
          return;
        }
        if (stampOf(session) !== epoch) return callback?.(); // from before the reset: not written
        set(sid, session, callback);
      },
      (epochError) => callback?.(epochError),
    );
  };

  if (touch) {
    store.touch = (sid, session, callback) => {
      if (fenceOf(session)?.revoked) return callback?.();
      if (expired(session)) return void remove(sid).then(() => callback?.());
      readEpoch().then(
        (epoch) => {
          if (stampOf(session) !== epoch) return callback?.();
          touch(sid, session, callback);
        },
        () => callback?.(),
      );
    };
  }
  return store;
}
