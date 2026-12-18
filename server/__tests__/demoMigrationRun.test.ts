/**
 * The demo migration's additions, checked where no database is needed, and
 * that nothing changes when the demo flag is off.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// A database on which every statement fails.
vi.mock('../db', () => {
  const failing: any = new Proxy(() => {}, {
    get: (_target, property) => (property === 'then' ? undefined : failing),
    apply: () => { throw Object.assign(new Error('synthetic database failure'), { code: 'XX000' }); },
  });
  return { getDb: async () => failing, db: failing, pool: null, dbReady: Promise.resolve(), getPool: async () => null };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('demo migration run: refusals that need no database', () => {
  it('with the demo flag off it refuses at once: no connection, no push, no last step', async () => {
    const { runGuardedDemoMigration } = await import('../services/demoEnvironment');
    for (const flag of [undefined, '', 'false', '0']) {
      const called: string[] = [];
      const problems = await runGuardedDemoMigration(
        { DEMO_ENVIRONMENT: flag, DATABASE_URL: 'postgres://elsewhere.invalid/db' } as NodeJS.ProcessEnv,
        { pushArgs: ['--force'], push: async () => { called.push('push'); return 0; }, finalize: async () => { called.push('finalize'); return []; }, beforeChanges: async () => { called.push('before'); return []; } },
      );
      expect(problems, String(flag)).toEqual(['This check is for the demo environment only (DEMO_ENVIRONMENT is not "true")']);
      expect(called, String(flag)).toEqual([]);
    }
  });

  it('a run ID is a lower-case UUID and nothing else', async () => {
    const { isDemoMigrationRunId } = await import('../services/demoEnvironment');
    expect(isDemoMigrationRunId('3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b')).toBe(true);
    for (const value of ['', undefined, null, 1, '3F2B8C1E-5A4D-4E6F-9A7B-0C1D2E3F4A5B', "3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b' OR true", '------------------------------------', '3f2b8c1e5a4d4e6f9a7b0c1d2e3f4a5b']) {
      expect(isDemoMigrationRunId(value), String(value)).toBe(false);
    }
  });
});

describe('the seed: strict only for the demo migration', () => {
  it('without strict, errors are logged and passed over exactly as before; with strict, the first one is thrown', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { seedDatabase } = await import('../seeds');
    await expect(seedDatabase()).resolves.toBeUndefined();
    await expect(seedDatabase({ force: true })).resolves.toBeUndefined();
    await expect(seedDatabase({ strict: true })).rejects.toThrow(/synthetic database failure/);
  });

  it('only the demo migration asks for strict; the server starts the seed as it always has', () => {
    const askers = ['server/index.ts', 'server/demoMigrate.ts', 'server/demoMigrationGuard.ts', 'server/services/demoEnvironment.ts', 'server/services/demoRuntimeGrants.ts']
      .filter((file) => /strict:\s*true/.test(read(file)));
    expect(askers).toEqual(['server/demoMigrate.ts']);
    expect(read('server/index.ts')).toMatch(/await seedDatabase\(\);/);
  });
});

describe('drizzle.config.ts: the push interlock', () => {
  const load = async (env: Record<string, string>) => {
    for (const name of ['DEMO_ENVIRONMENT', 'DEMO_MIGRATION_GUARD_PASSED', 'DEMO_MIGRATION_RUN_ID', 'DEMO_DATABASE_HOST', 'DIRECT_URL']) vi.stubEnv(name, '');
    vi.stubEnv('DATABASE_URL', 'postgres://localhost/synthetic');
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.resetModules();
    return import('../../drizzle.config');
  };
  const demo = { DEMO_ENVIRONMENT: 'true', DEMO_DATABASE_HOST: 'localhost', DEMO_MIGRATION_GUARD_PASSED: '1' };

  it('outside the demo environment it asks for nothing new', async () => {
    await expect(load({})).resolves.toHaveProperty('default');
    await expect(load({ DEMO_ENVIRONMENT: 'false' })).resolves.toHaveProperty('default');
  });

  it('in the demo environment a push needs the run ID of the migration that started it', async () => {
    await expect(load(demo)).rejects.toThrow(/was not started by a migration run/);
    await expect(load({ ...demo, DEMO_MIGRATION_RUN_ID: 'yes' })).rejects.toThrow(/was not started by a migration run/);
    await expect(load({ ...demo, DEMO_MIGRATION_RUN_ID: '3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b' })).resolves.toHaveProperty('default');
    // The earlier interlocks still answer first.
    await expect(load({ ...demo, DEMO_MIGRATION_GUARD_PASSED: '', DEMO_MIGRATION_RUN_ID: '3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b' })).rejects.toThrow(/db:push:demo/);
    await expect(load({ ...demo, DEMO_DATABASE_HOST: 'other.example.test', DEMO_MIGRATION_RUN_ID: '3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b' })).rejects.toThrow(/not aimed at the host/);
  });
});
