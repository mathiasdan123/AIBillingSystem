/**
 * Demo environment only: traffic is open only while the database says the
 * migration for THIS build finished, and it is asked again as time passes,
 * not just at startup.
 *
 * Why it exists: the startup check protects a task that is starting. A task
 * that is already running (an older build that was healthy, say) never
 * looks again, so while a migration is half done, failed, or its outcome is
 * unknown, it would go on answering requests against a schema that is
 * changing under it. This gate closes it for as long as the record does not
 * show a finished migration for the build the task itself is, and the
 * health endpoint reports it, so the load balancer stops sending it
 * traffic too.
 *
 * Closed is the default for everything unknown: a record that is missing,
 * in progress, from another build (the fingerprint carries the release), or
 * unreadable; a check that errors; a check that does not answer in time; a
 * build that does not know its own release. Open needs a fresh, positive
 * answer. Nothing outside the demo environment is affected.
 */
import type { NextFunction, Request, Response } from 'express';
import { isDemoEnvironment } from './demoEnvironment';

export type DemoTrafficState = 'open' | 'closed';

export interface DemoTrafficGate {
  state(): Promise<DemoTrafficState>;
}

export interface DemoTrafficGateOptions {
  /** Problems with the recorded migration for this build. Empty: it finished. */
  check: () => Promise<string[]>;
  /** This build's own release. 'unknown' or empty keeps the gate closed. */
  release: () => string | undefined;
  /** How long an answer is reused. Default 5 s. */
  ttlMs?: number;
  /** How long one check may take. Default 3 s. */
  timeoutMs?: number;
  now?: () => number;
}

export function createDemoTrafficGate(options: DemoTrafficGateOptions): DemoTrafficGate {
  const ttl = options.ttlMs ?? 5_000;
  const timeout = options.timeoutMs ?? 3_000;
  const now = options.now ?? Date.now;
  let answer: { state: DemoTrafficState; at: number } | null = null;
  let inFlight: Promise<DemoTrafficState> | null = null;

  const ask = async (): Promise<DemoTrafficState> => {
    const release = (options.release() ?? '').trim();
    if (!release || release === 'unknown') return 'closed';
    let timer: NodeJS.Timeout | undefined;
    try {
      const problems = await Promise.race([
        options.check(),
        new Promise<string[]>((resolve) => { timer = setTimeout(() => resolve(['no answer in time']), timeout); }),
      ]);
      return Array.isArray(problems) && problems.length === 0 ? 'open' : 'closed';
    } catch {
      return 'closed';
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return {
    async state() {
      if (answer && now() - answer.at < ttl) return answer.state;
      if (!inFlight) {
        inFlight = ask().then((state) => {
          answer = { state, at: now() };
          return state;
        }).finally(() => { inFlight = null; });
      }
      return inFlight;
    },
  };
}

/** The gate the running application uses: the same proof the startup check reads, through the application's own pool. */
export function createRuntimeDemoTrafficGate(): DemoTrafficGate {
  return createDemoTrafficGate({
    release: () => process.env.RELEASE_SHA,
    check: async () => {
      const [{ getPool }, { demoMigrationProofProblems }] = await Promise.all([import('../db'), import('./demoRuntimeGrants')]);
      const pool = await getPool();
      if (!pool) return ['no database'];
      return demoMigrationProofProblems((text) => pool.query(text));
    },
  });
}

/** Paths that answer while closed: the health report itself (it says "closed") and the release probe. */
const ALWAYS_ANSWERS = /^\/api\/(health|release)(\/|$)/;

export function demoTrafficGateMiddleware(gate: DemoTrafficGate, isDemo: () => boolean = isDemoEnvironment) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!isDemo() || ALWAYS_ANSWERS.test(req.path.startsWith('/api') ? req.path : `/api${req.path}`)) return next();
    if ((await gate.state()) === 'open') return next();
    res.setHeader('Retry-After', '30');
    res.status(503).json({ error: 'demo_unavailable' });
  };
}
