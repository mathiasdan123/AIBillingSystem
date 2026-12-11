/**
 * Demo environment only: makes "everyone is signed out at the nightly reset"
 * hold even for a request that was already running when the reset happened.
 *
 * The reset deletes every stored session. On its own that is not enough: a
 * request that loaded its session before the reset can write it back
 * afterwards, and the session would return. So every session is stamped,
 * when first stored, with the reset epoch (a number that changes each time a
 * nightly reset removes the data), and:
 *
 *   - a session whose stamp is not the current epoch is never written, and
 *   - a session whose stamp is not the current epoch is never returned: it
 *     is destroyed and the request is treated as signed out.
 *
 * The store underneath is the real one and is otherwise untouched. If the
 * epoch cannot be read the request fails rather than being let through.
 */
import type { SessionData, Store } from 'express-session';

// Loaded on first use: this file is imported wherever the session
// middleware is, and must not pull the database in with it.
const readDemoResetEpoch = async (): Promise<number> => (await import('./demoReset')).readDemoResetEpoch();

const STAMP = 'demoResetEpoch';

export function guardDemoSessionStore<T extends Store>(store: T, readEpoch: () => Promise<number> = readDemoResetEpoch): T {
  const get = store.get.bind(store);
  const set = store.set.bind(store);
  const destroy = store.destroy.bind(store);
  const touch = store.touch ? store.touch.bind(store) : null;
  const stampOf = (session: SessionData | null | undefined) => (session as Record<string, unknown> | null | undefined)?.[STAMP];

  store.get = (sid, callback) => {
    get(sid, (error, session) => {
      if (error || !session) return callback(error, session);
      readEpoch().then(
        (epoch) => {
          if (stampOf(session) === epoch) return callback(null, session);
          destroy(sid, () => callback(null, null));
        },
        (epochError) => callback(epochError),
      );
    });
  };

  store.set = (sid, session, callback) => {
    readEpoch().then(
      (epoch) => {
        if (stampOf(session) === undefined) (session as unknown as Record<string, unknown>)[STAMP] = epoch;
        if (stampOf(session) !== epoch) return callback?.(); // from before the reset: not written back
        set(sid, session, callback);
      },
      (epochError) => callback?.(epochError),
    );
  };

  if (touch) {
    store.touch = (sid, session, callback) => {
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
