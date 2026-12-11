/**
 * The one scheduled job of the demo environment: the nightly reset.
 *
 * Registered only when the demo switch is on. It is separate from
 * server/scheduler.ts, whose jobs never run in the demo environment, and it
 * needs no leader: every task registers it, and the reset itself lets only
 * one of them through (a database lock).
 *
 * 03:00 in America/New_York every day. That wall-clock time exists exactly
 * once on every date, including the two daylight-saving changes (the skipped
 * and the repeated hour are both before 03:00), so the job runs once a night
 * all year. The time zone is fixed here and is not read from configuration.
 *
 * The run time is worked out here from the time zone database rather than by
 * the cron library: the library's next-run arithmetic is wrong on the days
 * around a clock change (version 4.2.1 skips a daily job on the day the
 * clocks go forward).
 */
import logger from './logger';
import { isDemoEnvironment } from './demoEnvironment';
import { runNightlyDemoReset, type NightlyResetResult } from './demoReset';

export const DEMO_NIGHTLY_RESET_JOB_NAME = 'demoNightlyReset';
export const DEMO_NIGHTLY_RESET_HOUR = 3;
export const DEMO_NIGHTLY_RESET_TIMEZONE = 'America/New_York';

/** The timer never sleeps longer than this, so a clock correction is picked up. */
const MAX_SLEEP_MS = 15 * 60 * 1000;

const zoneParts = new Intl.DateTimeFormat('en-US', {
  timeZone: DEMO_NIGHTLY_RESET_TIMEZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function wallClock(instant: Date): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts: Record<string, number> = {};
  for (const part of zoneParts.formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return parts as ReturnType<typeof wallClock>;
}

/** The instant at which the zone's clock reads 03:00:00 on the given calendar date. */
function resetInstantOn(year: number, month: number, day: number): Date {
  // Start from 03:00 as if the zone were UTC, then correct by how far the
  // zone's clock is from that. Two passes settle it on either side of a
  // clock change.
  const target = Date.UTC(year, month - 1, day, DEMO_NIGHTLY_RESET_HOUR, 0, 0);
  let instant = target;
  for (let pass = 0; pass < 3; pass += 1) {
    const shown = wallClock(new Date(instant));
    const shownAsUtc = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute, shown.second);
    if (shownAsUtc === target) break;
    instant += target - shownAsUtc;
  }
  const check = wallClock(new Date(instant));
  if (check.year !== year || check.month !== month || check.day !== day || check.hour !== DEMO_NIGHTLY_RESET_HOUR || check.minute !== 0) {
    throw new Error('Could not work out the reset time for this date');
  }
  return new Date(instant);
}

/** The first 03:00 America/New_York strictly after `after`. */
export function nextDemoResetTime(after: Date): Date {
  const today = wallClock(after);
  for (let offset = 0; offset <= 2; offset += 1) {
    // Calendar arithmetic in UTC, so month and year ends roll over correctly.
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const candidate = resetInstantOn(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
    if (candidate.getTime() > after.getTime()) return candidate;
  }
  throw new Error('Could not work out the next reset time');
}

let timer: ReturnType<typeof setTimeout> | null = null;
let nextRunAt: Date | null = null;
let retryAt: Date | null = null;
let retriesLeft = 0;

/** After a run that should be tried again: how soon, and how many times. */
const RETRY_MS = 5 * 60 * 1000;
const MAX_RETRIES = 36; // three hours; the reset itself decides what a retry may still do

const RETRYABLE: ReadonlySet<NightlyResetResult['outcome']> = new Set<NightlyResetResult['outcome']>([
  'skipped_busy',
  'failed_nothing_removed',
  'failed_after_removal',
  'failed_unknown',
]);
const QUIET: ReadonlySet<NightlyResetResult['outcome']> = new Set<NightlyResetResult['outcome']>(['already_completed', 'not_due', 'skipped_busy']);

/**
 * Run the reset once and say plainly what happened. `trigger` is only for
 * the log line: what the reset may do is decided by the reset from the
 * database's clock and its ledger, not by who called it.
 */
export async function runDemoNightlyResetJob(trigger: 'scheduled' | 'startup' | 'retry' = 'scheduled'): Promise<NightlyResetResult | null> {
  if (!isDemoEnvironment()) {
    logger.error('Demo nightly reset FAILED: called outside the demo environment; nothing was done', {
      job: DEMO_NIGHTLY_RESET_JOB_NAME,
    });
    return null;
  }
  try {
    const result = await runNightlyDemoReset();
    const fields = {
      job: DEMO_NIGHTLY_RESET_JOB_NAME,
      trigger,
      outcome: result.outcome,
      resetDate: result.resetDate,
      removedTotal: result.removedTotal,
      accountsKept: result.accountsKept,
      practiceId: result.practiceId,
      reason: result.reason,
    };
    if (result.outcome === 'completed') {
      logger.info('Demo nightly reset completed', fields);
    } else if (result.outcome === 'recovered') {
      logger.warn('Demo nightly reset recovered: seeding finished for data removed earlier; nothing was removed now', fields);
    } else if (QUIET.has(result.outcome)) {
      logger.info(`Demo nightly reset: nothing done (${result.outcome})`, fields);
    } else if (result.outcome === 'missed_window') {
      logger.error('Demo nightly reset MISSED: nothing was removed', fields);
    } else {
      logger.error('Demo nightly reset FAILED', fields);
    }
    return result;
  } catch (error) {
    // runNightlyDemoReset reports failures in its result; this is for the unexpected.
    logger.error('Demo nightly reset FAILED: unexpected error', {
      job: DEMO_NIGHTLY_RESET_JOB_NAME,
      trigger,
      error: error instanceof Error ? error.name : 'error',
    });
    return null;
  }
}

/**
 * Register the job. Does nothing, and registers nothing, unless the demo
 * switch is on. A task opted out of scheduled work (DISABLE_SCHEDULER=1,
 * the same setting the main scheduler honours) gets no timer either.
 * Calling it again does not register a second copy.
 *
 * Besides the 03:00 run there is one call shortly after start. It removes
 * data only if 03:00 passed less than the catch-up window ago and the ledger
 * has no record for the date; otherwise it finishes an interrupted seeding
 * or reports a missed reset.
 */
export function startDemoNightlyResetJob(options: { startupDelayMs?: number } = {}): boolean {
  if (!isDemoEnvironment()) return false;
  if (process.env.DISABLE_SCHEDULER === '1') {
    logger.info('Demo nightly reset not scheduled on this task: DISABLE_SCHEDULER=1', { job: DEMO_NIGHTLY_RESET_JOB_NAME });
    return false;
  }
  if (timer) return true;
  nextRunAt = nextDemoResetTime(new Date());
  retryAt = new Date(Date.now() + Math.max(0, options.startupDelayMs ?? 5_000));
  retriesLeft = 0;
  let firstCall = true;

  const run = async (trigger: 'scheduled' | 'startup' | 'retry') => {
    const result = await runDemoNightlyResetJob(trigger);
    if (!nextRunAt) return; // stopped meanwhile
    if (trigger === 'scheduled') retriesLeft = MAX_RETRIES;
    if (result && RETRYABLE.has(result.outcome) && retriesLeft > 0) {
      retriesLeft -= 1;
      retryAt = new Date(Date.now() + RETRY_MS);
      arm();
    }
  };
  const tick = () => {
    timer = null;
    if (!isDemoEnvironment() || !nextRunAt) return; // switched off underneath us: stop
    const now = Date.now();
    if (now >= nextRunAt.getTime()) {
      nextRunAt = nextDemoResetTime(new Date(now));
      retryAt = null;
      void run('scheduled');
    } else if (retryAt && now >= retryAt.getTime()) {
      retryAt = null;
      const trigger = firstCall ? 'startup' : 'retry';
      if (firstCall) retriesLeft = MAX_RETRIES;
      void run(trigger);
    }
    firstCall = false;
    arm();
  };
  const arm = () => {
    if (!nextRunAt) return;
    if (timer) clearTimeout(timer);
    const due = Math.min(nextRunAt.getTime(), retryAt ? retryAt.getTime() : Infinity);
    const wait = Math.min(MAX_SLEEP_MS, Math.max(0, due - Date.now()));
    timer = setTimeout(tick, wait);
    timer.unref?.(); // never keeps the process alive on its own
  };
  arm();

  logger.info('Demo nightly reset scheduled', {
    job: DEMO_NIGHTLY_RESET_JOB_NAME,
    at: '03:00',
    timezone: DEMO_NIGHTLY_RESET_TIMEZONE,
    nextRun: nextRunAt.toISOString(),
  });
  return true;
}

export function stopDemoNightlyResetJob(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  nextRunAt = null;
  retryAt = null;
  retriesLeft = 0;
}

/** When the job will next run, or null when it is not registered. */
export function demoNightlyResetNextRun(): Date | null {
  return nextRunAt;
}
