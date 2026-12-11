/**
 * The demo environment's one scheduled job: when it runs, where it is
 * registered, and what it reports. The reset itself is replaced here; it has
 * its own suite against a real database.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const h = vi.hoisted(() => ({
  runNightlyDemoReset: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../services/demoReset', () => ({ runNightlyDemoReset: h.runNightlyDemoReset }));
vi.mock('../services/logger', () => ({ default: h.logger }));

import {
  DEMO_NIGHTLY_RESET_JOB_NAME,
  demoNightlyResetNextRun,
  nextDemoResetTime,
  runDemoNightlyResetJob,
  startDemoNightlyResetJob,
  stopDemoNightlyResetJob,
} from '../services/demoNightlyResetJob';

const newYork = (instant: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).format(instant).replace(',', '');
const HOUR = 3_600_000;
const completed = { outcome: 'completed', removed: { patients: 7 }, removedTotal: 7, accountsKept: 3, practiceId: 5, reason: null };

beforeEach(() => {
  vi.clearAllMocks();
  h.runNightlyDemoReset.mockResolvedValue(completed);
  delete process.env.DEMO_ENVIRONMENT;
});
afterEach(() => {
  stopDemoNightlyResetJob();
  vi.useRealTimers();
  delete process.env.DEMO_ENVIRONMENT;
});

describe('03:00 America/New_York', () => {
  it.each([
    // winter: UTC-5
    ['2027-01-10T12:00:00Z', '2027-01-11T08:00:00.000Z'],
    ['2027-01-11T07:59:59Z', '2027-01-11T08:00:00.000Z'],
    // exactly at the run time: the next one is tomorrow's
    ['2027-01-11T08:00:00Z', '2027-01-12T08:00:00.000Z'],
    // clocks go forward on 2027-03-14 (02:00 becomes 03:00)
    ['2027-03-13T08:00:00Z', '2027-03-14T07:00:00.000Z'],
    ['2027-03-13T12:00:00Z', '2027-03-14T07:00:00.000Z'],
    ['2027-03-14T06:59:59Z', '2027-03-14T07:00:00.000Z'],
    ['2027-03-14T07:00:00Z', '2027-03-15T07:00:00.000Z'],
    // summer: UTC-4
    ['2027-07-01T00:00:00Z', '2027-07-01T07:00:00.000Z'],
    // clocks go back on 2027-11-07 (the hour from 01:00 repeats)
    ['2027-11-06T07:00:00Z', '2027-11-07T08:00:00.000Z'],
    ['2027-11-07T05:30:00Z', '2027-11-07T08:00:00.000Z'],
    ['2027-11-07T06:30:00Z', '2027-11-07T08:00:00.000Z'],
    ['2027-11-07T08:00:00Z', '2027-11-08T08:00:00.000Z'],
    // month and year ends
    ['2027-12-31T12:00:00Z', '2028-01-01T08:00:00.000Z'],
    ['2028-02-28T12:00:00Z', '2028-02-29T08:00:00.000Z'],
  ])('after %s the next run is %s', (after, expected) => {
    expect(nextDemoResetTime(new Date(after)).toISOString()).toBe(expected);
  });

  it('two full years: once every calendar night, always at 03:00:00 local, 23 and 25 hours apart exactly once a year each', () => {
    let at = nextDemoResetTime(new Date('2026-12-31T12:00:00Z'));
    const gaps: Record<number, number> = {};
    const days = new Set<string>();
    for (let night = 0; night < 731; night += 1) {
      const local = newYork(at);
      expect(local.slice(11)).toBe('03:00:00');
      expect(days.has(local.slice(0, 10)), local).toBe(false);
      days.add(local.slice(0, 10));
      const next = nextDemoResetTime(at);
      const gap = (next.getTime() - at.getTime()) / HOUR;
      gaps[gap] = (gaps[gap] ?? 0) + 1;
      at = next;
    }
    expect(gaps).toEqual({ 23: 2, 24: 727, 25: 2 });
  });
});

describe('registration', () => {
  it('switch off: nothing is registered, no timer exists, and the reset never runs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-03-13T12:00:00Z'));
    const timersBefore = vi.getTimerCount();

    expect(startDemoNightlyResetJob()).toBe(false);
    expect(vi.getTimerCount()).toBe(timersBefore);
    expect(demoNightlyResetNextRun()).toBeNull();
    await vi.advanceTimersByTimeAsync(72 * HOUR);

    expect(h.runNightlyDemoReset).not.toHaveBeenCalled();
    expect(h.logger.info).not.toHaveBeenCalled();
  });

  it.each(['false', '0', '', 'no', 'demo'])('DEMO_ENVIRONMENT=%j is off', async (value) => {
    process.env.DEMO_ENVIRONMENT = value;
    expect(startDemoNightlyResetJob()).toBe(false);
  });

  it('switch on, across the spring clock change: runs at 03:00 local on each night and not an hour late', async () => {
    process.env.DEMO_ENVIRONMENT = 'true';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-03-13T12:00:00Z'));

    expect(startDemoNightlyResetJob()).toBe(true);
    expect(demoNightlyResetNextRun()!.toISOString()).toBe('2027-03-14T07:00:00.000Z');

    await vi.advanceTimersByTimeAsync(new Date('2027-03-14T06:59:59Z').getTime() - Date.now());
    expect(h.runNightlyDemoReset).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.runNightlyDemoReset).toHaveBeenCalledTimes(1);
    expect(newYork(new Date()).slice(0, 16)).toBe('2027-03-14 03:00');

    await vi.advanceTimersByTimeAsync(23 * HOUR + 50 * 60_000);
    expect(h.runNightlyDemoReset).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(h.runNightlyDemoReset).toHaveBeenCalledTimes(2);
    expect(newYork(new Date()).slice(0, 13)).toBe('2027-03-15 03');
  });

  it('switch on, across the autumn clock change: exactly one run that night', async () => {
    process.env.DEMO_ENVIRONMENT = 'true';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-11-06T12:00:00Z'));
    startDemoNightlyResetJob();

    await vi.advanceTimersByTimeAsync(new Date('2027-11-07T07:59:00Z').getTime() - Date.now()); // 02:59 EST
    expect(h.runNightlyDemoReset).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(h.runNightlyDemoReset).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20 * HOUR);
    expect(h.runNightlyDemoReset).toHaveBeenCalledTimes(1);
  });

  it('a week of nights is a week of runs; starting twice does not double them; stopping ends them', async () => {
    process.env.DEMO_ENVIRONMENT = 'true';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-06-01T12:00:00Z'));
    startDemoNightlyResetJob();
    startDemoNightlyResetJob();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(7 * 24 * HOUR);
    expect(h.runNightlyDemoReset).toHaveBeenCalledTimes(7);

    stopDemoNightlyResetJob();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * 24 * HOUR);
    expect(h.runNightlyDemoReset).toHaveBeenCalledTimes(7);
  });

  it('if the switch is turned off while registered, the job stops instead of running', async () => {
    process.env.DEMO_ENVIRONMENT = 'true';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-06-01T12:00:00Z'));
    startDemoNightlyResetJob();
    delete process.env.DEMO_ENVIRONMENT;
    await vi.advanceTimersByTimeAsync(3 * 24 * HOUR);
    expect(h.runNightlyDemoReset).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('what the job reports', () => {
  beforeEach(() => {
    process.env.DEMO_ENVIRONMENT = 'true';
  });

  it('completed: one info line with the counts', async () => {
    await runDemoNightlyResetJob();
    expect(h.logger.info).toHaveBeenCalledWith(
      'Demo nightly reset completed',
      expect.objectContaining({ job: DEMO_NIGHTLY_RESET_JOB_NAME, outcome: 'completed', removedTotal: 7, practiceId: 5 }),
    );
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it('another task is already running it: said as a skip, not as a completed reset', async () => {
    h.runNightlyDemoReset.mockResolvedValue({ ...completed, outcome: 'skipped_already_running', removed: {}, removedTotal: 0, reason: 'another reset is in progress' });
    await runDemoNightlyResetJob();
    expect(h.logger.info).toHaveBeenCalledWith('Demo nightly reset skipped: another task is running it', expect.anything());
    expect(h.logger.info).not.toHaveBeenCalledWith('Demo nightly reset completed', expect.anything());
  });

  it.each(['refused', 'failed_nothing_removed', 'failed_after_removal'])('%s is logged as a failure, never as completed', async (outcome) => {
    h.runNightlyDemoReset.mockResolvedValue({ ...completed, outcome, reason: 'synthetic reason', practiceId: null });
    await runDemoNightlyResetJob();
    expect(h.logger.error).toHaveBeenCalledWith('Demo nightly reset FAILED', expect.objectContaining({ outcome, reason: 'synthetic reason' }));
    expect(h.logger.info).not.toHaveBeenCalled();
  });

  it('an unexpected throw is logged as a failure and does not escape', async () => {
    h.runNightlyDemoReset.mockRejectedValue(new Error('synthetic crash'));
    await expect(runDemoNightlyResetJob()).resolves.toBeNull();
    expect(h.logger.error).toHaveBeenCalledWith('Demo nightly reset FAILED: unexpected error', expect.objectContaining({ error: 'synthetic crash' }));
  });

  it('switch off: the job body refuses to call the reset at all', async () => {
    delete process.env.DEMO_ENVIRONMENT;
    await expect(runDemoNightlyResetJob()).resolves.toBeNull();
    expect(h.runNightlyDemoReset).not.toHaveBeenCalled();
    expect(h.logger.error).toHaveBeenCalled();
  });
});

describe('source rules', () => {
  const read = (file: string) => readFileSync(path.resolve(__dirname, '..', file), 'utf8');

  it('the job pulls in none of the production scheduler, mail, text or payer code', () => {
    const imports = [...read('services/demoNightlyResetJob.ts').matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort();
    expect(imports).toEqual(['./demoEnvironment', './demoReset', './logger']);
    const resetImports = [...read('services/demoReset.ts').matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort();
    expect(resetImports).toEqual(['../db', './demoEnvironment', './demoPractice', './logger', 'drizzle-orm', 'pg']);
  });

  it('the production scheduler still registers nothing in the demo environment and knows nothing of this job', () => {
    const scheduler = read('scheduler.ts');
    expect(scheduler).not.toMatch(/demoNightlyReset|demoReset/);
    expect(scheduler).toMatch(/if \(isDemoEnvironment\(\)\) \{\s*logger\.info\('Scheduler not started/);
  });

  it('the entry point starts the job after the server is listening and stops it on shutdown', () => {
    const entry = read('index.ts');
    expect(entry).toMatch(/startScheduler\(\);[\s\S]{0,200}startDemoNightlyResetJob\(\);/);
    expect(entry).toMatch(/stopScheduler\(\);\s*stopDemoNightlyResetJob\(\);/);
  });
});
