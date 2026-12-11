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

/** Run the reset once and say plainly what happened. Never throws. */
export async function runDemoNightlyResetJob(): Promise<NightlyResetResult | null> {
  if (!isDemoEnvironment()) {
    logger.error('Demo nightly reset invoked outside the demo environment; nothing was done');
    return null;
  }
  let result: NightlyResetResult;
  try {
    result = await runNightlyDemoReset();
  } catch (error) {
    logger.error('Demo nightly reset FAILED: unexpected error', {
      job: DEMO_NIGHTLY_RESET_JOB_NAME,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  const summary = {
    job: DEMO_NIGHTLY_RESET_JOB_NAME,
    outcome: result.outcome,
    reason: result.reason,
    removedTotal: result.removedTotal,
    removed: result.removed,
    accountsKept: result.accountsKept,
    practiceId: result.practiceId,
  };
  if (result.outcome === 'completed') {
    logger.info('Demo nightly reset completed', summary);
  } else if (result.outcome === 'skipped_already_running') {
    logger.info('Demo nightly reset skipped: another task is running it', summary);
  } else {
    // refused, failed_nothing_removed, failed_after_removal
    logger.error('Demo nightly reset FAILED', summary);
  }
  return result;
}

/**
 * Register the job. Does nothing, and registers nothing, unless the demo
 * switch is on. Calling it again does not register a second copy.
 */
export function startDemoNightlyResetJob(): boolean {
  if (!isDemoEnvironment()) return false;
  if (timer) return true;
  nextRunAt = nextDemoResetTime(new Date());

  const tick = () => {
    timer = null;
    if (!isDemoEnvironment() || !nextRunAt) return; // switched off underneath us: stop
    const now = new Date();
    if (now.getTime() >= nextRunAt.getTime()) {
      nextRunAt = nextDemoResetTime(now);
      void runDemoNightlyResetJob();
    }
    arm();
  };
  const arm = () => {
    if (!nextRunAt) return;
    const wait = Math.min(MAX_SLEEP_MS, Math.max(0, nextRunAt.getTime() - Date.now()));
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
}

/** When the job will next run, or null when it is not registered. */
export function demoNightlyResetNextRun(): Date | null {
  return nextRunAt;
}
