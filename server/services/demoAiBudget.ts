/**
 * Demo environment only: one shared daily budget for calls to the model
 * provider.
 *
 * WHAT IS COUNTED. One unit is one request made through the model client
 * (the Anthropic SDK client, which is also the Bedrock client). Every
 * server-side model call is built on that client, so the count is taken
 * underneath every route, helper and background path at once, rather than
 * at a list of routes that could miss one. The library's own retries of a
 * failed HTTP attempt happen below this point and are part of the same unit.
 *
 * WHERE IT IS COUNTED. One row per Eastern calendar day in the demo-only
 * schema (see DEMO_AI_USAGE_TABLE). The admit is a single statement, so
 * tasks competing for the last unit cannot both get it, and the day is read
 * from the database clock in that same statement.
 *
 * FAILURE. If the limit is reached the call is refused. If the count cannot
 * be taken (database unreachable, table missing, no answer in time) the call
 * is refused. A unit is spent when the call is admitted and is not returned
 * if the provider then fails.
 *
 * Nothing here runs unless the demo switch is on: the guard is installed
 * only by the demo startup path.
 */
import { BaseAnthropic } from '@anthropic-ai/sdk/client';
import { Anthropic } from '@anthropic-ai/sdk';
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';
import {
  DEMO_AI_BUDGET_TIME_ZONE,
  DEMO_AI_USAGE_TABLE,
  demoAiDailyLimit,
  isDemoEnvironment,
} from './demoEnvironment';
import logger from './logger';

/** How long an admit may wait for the database before the call is refused. */
export const DEMO_AI_ADMIT_TIMEOUT_MS = 5_000;

export class DemoAiLimitReached extends Error {
  readonly status = 429;
  readonly code = 'demo_ai_daily_limit';
  constructor(readonly limit: number) {
    super('The demo has used its AI requests for today. They are available again after midnight Eastern.');
    this.name = 'DemoAiLimitReached';
  }
}

export class DemoAiBudgetUnavailable extends Error {
  readonly status = 503;
  readonly code = 'demo_ai_budget_unavailable';
  constructor() {
    super('AI is not available in the demo right now.');
    this.name = 'DemoAiBudgetUnavailable';
  }
}

/**
 * The budget refusal behind an error, if there is one. The client's
 * streaming helper wraps what it is given and keeps the original as `cause`.
 */
export function demoAiRefusalOf(error: unknown): DemoAiLimitReached | DemoAiBudgetUnavailable | null {
  for (let e: unknown = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof DemoAiLimitReached || e instanceof DemoAiBudgetUnavailable) return e;
  }
  return null;
}

type Query = (text: string, values: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

export interface DemoAiAdmitOptions {
  query?: Query;
  env?: NodeJS.ProcessEnv;
  /** Tests only: the instant to count as "now". Otherwise the database clock. */
  now?: Date;
  timeoutMs?: number;
}

async function defaultQuery(text: string, values: unknown[]) {
  const { getPool } = await import('../db');
  const pool = await getPool();
  return pool.query(text, values);
}

// One statement. The first call of a day inserts the row at 1; later calls
// add 1 only while the row is below the limit. A call that would pass the
// limit changes nothing and returns no row. Concurrent callers queue on the
// row, so exactly `limit` of them get a row back.
const ADMIT_SQL = `
  INSERT INTO ${DEMO_AI_USAGE_TABLE} AS u (usage_date, admitted)
  VALUES ((COALESCE($2::timestamptz, clock_timestamp()) AT TIME ZONE '${DEMO_AI_BUDGET_TIME_ZONE}')::date, 1)
  ON CONFLICT (usage_date) DO UPDATE
    SET admitted = u.admitted + 1, last_at = clock_timestamp()
    WHERE u.admitted < $1
  RETURNING admitted, usage_date::text AS day`;

/**
 * Take one unit of today's budget, or throw. Resolves only when the unit
 * has been recorded in the database.
 */
export async function admitDemoAiCall(options: DemoAiAdmitOptions = {}): Promise<{ used: number; limit: number; day: string }> {
  const limit = demoAiDailyLimit(options.env ?? process.env);
  if (limit === null) {
    logger.error('Demo AI budget: the limit setting is unusable; call refused');
    throw new DemoAiBudgetUnavailable();
  }
  if (limit <= 0) throw new DemoAiLimitReached(0);

  const query = options.query ?? defaultQuery;
  const timeoutMs = options.timeoutMs ?? DEMO_AI_ADMIT_TIMEOUT_MS;
  let rows: Array<Record<string, unknown>>;
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      // Started inside the race so a synchronous failure is caught too.
      Promise.resolve().then(() => query(ADMIT_SQL, [limit, options.now ? options.now.toISOString() : null])),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    rows = result.rows;
  } catch {
    // Never the database's own message: fixed text only.
    logger.error('Demo AI budget: the count could not be taken; call refused');
    throw new DemoAiBudgetUnavailable();
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (rows.length === 0) {
    logger.warn('Demo AI budget: daily limit reached; call refused', { limit });
    throw new DemoAiLimitReached(limit);
  }
  const used = Number(rows[0].admitted);
  if (!Number.isInteger(used) || used < 1 || used > limit) {
    logger.error('Demo AI budget: the count came back unusable; call refused');
    throw new DemoAiBudgetUnavailable();
  }
  logger.info('Demo AI budget: call admitted', { used, limit, day: String(rows[0].day) });
  return { used, limit, day: String(rows[0].day) };
}

const GUARDED = Symbol.for('therapybill.demoAiBudgetGuard');
type Admit = () => Promise<unknown>;
let currentAdmit: Admit = () => admitDemoAiCall();

function carriesGuard(prototype: object): boolean {
  for (let p: object | null = prototype; p; p = Object.getPrototypeOf(p)) {
    const own = Object.getOwnPropertyDescriptor(p, 'request');
    if (own) return !!(own.value as { [GUARDED]?: true } | undefined)?.[GUARDED];
  }
  return false;
}

/**
 * Put the budget in front of every request the model client makes, for this
 * process. Demo environment only; throws anywhere else, and throws if it
 * cannot confirm that both client classes go through it (startup then
 * fails rather than serving unguarded).
 *
 * The client's `request` is the one method every API call starts in, and it
 * is looked up on the client at call time, so clients built before or after
 * this runs are covered alike. Retries re-enter below it.
 */
export function installDemoAiBudgetGuard(admit?: Admit): void {
  if (!isDemoEnvironment()) throw new Error('The demo AI budget guard is for the demo environment only');
  if (admit) currentAdmit = admit;

  const prototype = BaseAnthropic.prototype as unknown as { request: (...args: any[]) => unknown };
  if (!(prototype.request as { [GUARDED]?: true })[GUARDED]) {
    const original = prototype.request;
    if (typeof original !== 'function') throw new Error('Demo AI budget: the model client has no request method to guard');
    const guarded = function (this: unknown, options: unknown, ...rest: unknown[]) {
      // The client awaits its options before doing anything else, so a
      // refusal here ends the call before any connection is opened.
      const admitted = Promise.resolve(options).then(async (resolved) => {
        await currentAdmit();
        return resolved;
      });
      return original.call(this, admitted, ...rest);
    };
    Object.defineProperty(guarded, GUARDED, { value: true });
    prototype.request = guarded;
  }

  if (!carriesGuard(Anthropic.prototype) || !carriesGuard(AnthropicBedrock.prototype)) {
    throw new Error('Demo AI budget: the guard is not in front of the model client');
  }
}

/** Whether the guard is installed in this process (health and tests). */
export function demoAiBudgetGuardInstalled(): boolean {
  return carriesGuard(Anthropic.prototype) && carriesGuard(AnthropicBedrock.prototype);
}
