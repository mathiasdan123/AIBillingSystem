/**
 * Demo environment only: one shared daily budget for outbound attempts to
 * the model provider.
 *
 * WHAT IS COUNTED. One unit is one outbound request to Bedrock. The demo's
 * model client is built in aiProvider.ts with a transport that calls
 * admitDemoAiCall() before each send, and with the library's automatic
 * re-sends off, so one model call is one attempt and one unit. Anything that
 * sends again (a retry in application code, or any layer that re-sends)
 * goes through the same transport and takes another unit.
 *
 * WHERE IT IS COUNTED. One row per Eastern calendar day in the demo-only
 * schema (see DEMO_AI_USAGE_TABLE). The admit is a single statement, so
 * tasks competing for the last unit cannot both get it, and the day is read
 * from the database clock in that same statement.
 *
 * FAILURE. If the limit is reached the attempt is refused. If the count
 * cannot be taken (database unreachable, table missing, no answer in time)
 * the attempt is refused. A unit is spent when the attempt is admitted and
 * is never returned, whatever happens to the attempt afterwards.
 *
 * This is a count of attempts. It is not a cost or token limit.
 */
import {
  DEMO_AI_BUDGET_TIME_ZONE,
  DEMO_AI_USAGE_TABLE,
  demoAiDailyLimit,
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
