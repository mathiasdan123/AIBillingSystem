/**
 * The demo environment runs none of the scheduled jobs.
 *
 * node-cron and the database pool are replaced, so no job body ever runs
 * and nothing is sent in either mode. With the switch off the scheduler
 * must behave as before: elect, hold the lock, register every job.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const h = vi.hoisted(() => {
  const scheduleMock = vi.fn((..._args: unknown[]) => ({ stop: vi.fn() }));
  const queryMock = vi.fn(async (sql: string) =>
    sql.includes('pg_try_advisory_lock') ? { rows: [{ locked: true }] } : { rows: [] },
  );
  const fakeClient = { query: queryMock, release: vi.fn(), on: vi.fn() };
  const connectMock = vi.fn(async () => fakeClient);
  const getPoolMock = vi.fn(async () => ({ connect: connectMock }));
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { scheduleMock, queryMock, connectMock, getPoolMock, logger };
});

vi.mock('node-cron', () => ({ default: { schedule: h.scheduleMock } }));
vi.mock('../db', () => ({ getPool: h.getPoolMock }));
vi.mock('../storage', () => ({ storage: {} }));
vi.mock('../services/logger', () => ({ default: h.logger }));

import { startScheduler, stopScheduler } from '../scheduler';

const SCHEDULER_SOURCE = readFileSync(path.resolve(__dirname, '..', 'scheduler.ts'), 'utf8');
const JOBS_IN_SOURCE = (SCHEDULER_SOURCE.match(/cron\.schedule\(/g) ?? []).length;

describe('scheduler and the demo switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    delete process.env.DISABLE_SCHEDULER;
    delete process.env.DEMO_ENVIRONMENT;
  });
  afterEach(() => {
    stopScheduler();
    vi.useRealTimers();
    delete process.env.DEMO_ENVIRONMENT;
  });

  it('demo: no job is registered, no lock is asked for, and no timer is left behind', async () => {
    process.env.DEMO_ENVIRONMENT = 'true';
    const timersBefore = vi.getTimerCount();

    startScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.scheduleMock).not.toHaveBeenCalled();
    expect(h.getPoolMock).not.toHaveBeenCalled();
    expect(h.connectMock).not.toHaveBeenCalled();
    expect(h.queryMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(timersBefore);
    expect(h.logger.info).toHaveBeenCalledWith('Scheduler not started: the demo environment runs no scheduled jobs');

    // No election retry and no delayed start-up work appears later either.
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(h.scheduleMock).not.toHaveBeenCalled();
    expect(h.getPoolMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(timersBefore);
  });

  it('demo: starting it repeatedly still registers nothing', async () => {
    process.env.DEMO_ENVIRONMENT = 'true';
    startScheduler();
    startScheduler();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.scheduleMock).not.toHaveBeenCalled();
    expect(h.getPoolMock).not.toHaveBeenCalled();
  });

  it.each(['1', 'yes', 'false', ''])('DEMO_ENVIRONMENT=%j is not the demo switch: the scheduler starts', async (value) => {
    process.env.DEMO_ENVIRONMENT = value;
    startScheduler();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scheduleMock).toHaveBeenCalled();
  });

  it('switch off (control): elects, holds the lock, and registers every job in the file', async () => {
    startScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.getPoolMock).toHaveBeenCalledTimes(1);
    expect(h.queryMock).toHaveBeenCalledWith('SELECT pg_try_advisory_lock($1) AS locked', [728104953]);
    expect(JOBS_IN_SOURCE).toBeGreaterThanOrEqual(29);
    expect(h.scheduleMock).toHaveBeenCalledTimes(JOBS_IN_SOURCE);
    expect(h.logger.info).toHaveBeenCalledWith('Scheduler: acquired leadership, registering jobs');
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });

  it('switch off: DISABLE_SCHEDULER=1 still opts a task out, as before', async () => {
    process.env.DISABLE_SCHEDULER = '1';
    startScheduler();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scheduleMock).not.toHaveBeenCalled();
    expect(h.logger.info).toHaveBeenCalledWith('Scheduler disabled via DISABLE_SCHEDULER=1');
  });

  it('the job list itself refuses to register in demo, whichever way it is reached', () => {
    const body = SCHEDULER_SOURCE.slice(SCHEDULER_SOURCE.indexOf('function registerJobs()'));
    const firstJob = body.indexOf('cron.schedule(');
    const guard = body.indexOf('if (isDemoEnvironment())');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(firstJob);
  });
});
