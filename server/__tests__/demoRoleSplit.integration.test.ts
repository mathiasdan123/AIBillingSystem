/**
 * The demo database's two logins, against a real PostgreSQL.
 *
 * A migration login owns the schema and runs the demo migration command. A
 * second, limited login is what the application connects with. This file
 * runs the real command and the real application code under those two
 * logins and checks that:
 *
 *   - the packaged command (`npm run db:migrate:demo`, built JavaScript, no
 *     TypeScript runner) prepares an empty database and can be run again;
 *   - the limited login can read and write rows and can change nothing
 *     about the schema;
 *   - the application refuses to start when schema or reference data is
 *     missing, or when it is given a login that could change the schema;
 *   - a failed step of the migration stops the steps after it;
 *   - the demo sign-in, the nightly reset and the AI counter all work under
 *     the limited login.
 *
 * Synthetic data only. Self-skips unless DEMO_STARTUP_DATABASE_URL is set;
 * that login must be able to create roles and databases (a disposable
 * server).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn, execFileSync } from 'child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { Client } from 'pg';
import express from 'express';
import request from 'supertest';

const ADMIN_URL = process.env.DEMO_STARTUP_DATABASE_URL ?? '';
const run = ADMIN_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RUN_ID = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const MIGRATION_ROLE = `split_mig_${RUN_ID}`;
const RUNTIME_ROLE = `split_app_${RUN_ID}`;
const OTHER_ROLE = `split_other_${RUN_ID}`;
const ROLE_PASSWORD = 'synthetic-role-password-for-tests';
const MAIN_DB = `demo_split_${RUN_ID}_main`;

const urlAs = (role: string | null, database: string) => {
  const url = new URL(ADMIN_URL);
  if (role) { url.username = role; url.password = ROLE_PASSWORD; }
  url.pathname = `/${database}`;
  return url.toString();
};

vi.hoisted(() => {
  process.env.NODE_ENV = 'production';
  process.env.SESSION_SECRET = 'synthetic-session-secret-for-tests-only-0123456789';
  if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
});
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../middleware/rate-limiter', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { ...actual, demoLoginLimiter: pass, authLimiter: pass };
});
// The application's own connection, as the LIMITED login. Set in beforeAll,
// before anything that imports the database module is loaded.
vi.mock('../db', async () => {
  const url = process.env.DEMO_SPLIT_RUNTIME_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: async () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url, max: 20 });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: async () => pool };
});

async function withClient<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}
const rowsOf = (url: string, sql: string) => withClient(url, async (client) => (await client.query(sql)).rows);
const scalar = async (url: string, sql: string) => Number((await rowsOf(url, sql))[0].n);
/** The SQLSTATE a statement fails with under this login, or 'ok'. */
const stateOf = (url: string, sql: string) =>
  withClient(url, async (client) => {
    try { await client.query(sql); return 'ok'; } catch (error) { return String((error as { code?: string }).code); }
  });

const runIn = (cwd: string, args: string[], env: Record<string, string>) =>
  new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(args[0], args.slice(1), {
      cwd,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TZ: 'UTC', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout!.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr!.on('data', (chunk) => { output += chunk.toString(); });
    child.on('exit', (code) => resolve({ code, output }));
  });

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as import('net').AddressInfo;
      probe.close(() => resolve(port));
    });
  });

run('demo database: a migration login and a limited application login (real Postgres)', () => {
  let adminHost = '';
  let layout = '';
  let brokenPushLayout = '';
  let clientDir = '';
  const databases: string[] = [];

  const demoEnv = (databaseUrl: string): Record<string, string> => ({
    NODE_ENV: 'production',
    DATABASE_URL: databaseUrl,
    SESSION_SECRET: 'synthetic-session-secret-for-tests-only-0123456789',
    PHI_ENCRYPTION_KEY: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
    AI_PROVIDER: 'bedrock',
    AWS_REGION: 'us-east-1',
    DISABLE_SCHEDULER: '1',
    DEMO_ENVIRONMENT: 'true',
    DEMO_DATABASE_HOST: adminHost,
    APP_URL: 'https://demo.therapybillai.com',
    ALLOWED_ORIGINS: 'https://demo.therapybillai.com',
    DEMO_LOGIN_ENABLED: 'true',
    DEMO_ADMIN_PASSWORD: 'synthetic-demo-password',
    DEMO_REVIEWER_PASSWORD: 'synthetic-reviewer-password',
  });
  const migrationEnv = (database: string, role = MIGRATION_ROLE) => ({
    ...demoEnv(urlAs(role, database)),
    DEMO_RUNTIME_DATABASE_ROLE: RUNTIME_ROLE,
  });
  /** The whole command, as the migration task runs it. */
  const migrate = (database: string, env: Record<string, string> = {}, from = layout) =>
    runIn(from, ['npm', 'run', 'db:migrate:demo'], { ...migrationEnv(database), ...env });
  /** Only the second half, with the check and push taken as done. */
  const secondHalf = (database: string, env: Record<string, string> = {}) =>
    runIn(layout, ['node', 'dist/demoMigrate.js'], { ...migrationEnv(database), DEMO_MIGRATION_GUARD_PASSED: '1', ...env });

  const createDatabase = async (label: string, owner = MIGRATION_ROLE) => {
    const name = label === 'main' ? MAIN_DB : `demo_split_${RUN_ID}_${label}`;
    await withClient(ADMIN_URL, (admin) => admin.query(`CREATE DATABASE ${name} OWNER ${owner}`));
    databases.push(name);
    return name;
  };
  const admin = (database: string) => urlAs(null, database);
  const asMigration = (database: string) => urlAs(MIGRATION_ROLE, database);
  const asRuntime = (database: string) => urlAs(RUNTIME_ROLE, database);
  /** What the runtime login holds in a database, read by the administrator. */
  const runtimeHolds = (database: string) =>
    scalar(admin(database), `
      SELECT ((SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname IN ('public', 'demo_ops') AND c.relkind IN ('r', 'p', 'S')
                  AND (has_table_privilege('${RUNTIME_ROLE}', c.oid, 'SELECT') OR has_table_privilege('${RUNTIME_ROLE}', c.oid, 'INSERT')))
            + (SELECT count(*) FROM pg_database d, aclexplode(d.datacl) a
                WHERE d.datname = current_database() AND a.grantee = '${RUNTIME_ROLE}'::regrole)
            + (SELECT count(*) FROM pg_namespace n, aclexplode(n.nspacl) a
                WHERE a.grantee = '${RUNTIME_ROLE}'::regrole))::int AS n`);

  /** Start the real server entry point; resolves with its exit code or a healthy answer. */
  const start = async (env: Record<string, string>) => {
    const port = await freePort();
    let output = '';
    const child = spawn(process.execPath, ['--import=tsx', 'server/index.ts'], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TZ: 'UTC', PORT: String(port), CLIENT_BUILD_DIR: clientDir, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr!.on('data', (chunk) => { output += chunk.toString(); });
    let exitCode: number | null | undefined;
    child.on('exit', (code) => { exitCode = code; });
    const deadline = Date.now() + 90_000;
    let healthy = false;
    while (Date.now() < deadline && exitCode === undefined && !healthy) {
      healthy = await fetch(`http://127.0.0.1:${port}/api/health`).then((res) => res.status === 200).catch(() => false);
      if (!healthy) await new Promise((r) => setTimeout(r, 250));
    }
    if (exitCode === undefined) {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
    }
    return { healthy, exitCode: healthy ? null : exitCode ?? null, output };
  };

  beforeAll(async () => {
    adminHost = new URL(ADMIN_URL).hostname.toLowerCase();
    await withClient(ADMIN_URL, async (client) => {
      await client.query(`CREATE ROLE ${MIGRATION_ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
      await client.query(`CREATE ROLE ${RUNTIME_ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
      await client.query(`CREATE ROLE ${OTHER_ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
    });

    // What the application image holds for this command: package.json,
    // drizzle.config.ts, shared/, node_modules and the two BUILT files.
    const build = (entry: string, outDir: string) =>
      execFileSync(
        path.join(REPO_ROOT, 'node_modules', '.bin', 'esbuild'),
        [path.join(REPO_ROOT, 'server', `${entry}.ts`), '--bundle', '--platform=node', '--format=esm', '--packages=external',
          `--outfile=${path.join(outDir, 'dist', `${entry}.js`)}`],
        { cwd: REPO_ROOT, stdio: 'pipe' },
      );
    layout = mkdtempSync(path.join(tmpdir(), 'demo-migrate-image-'));
    copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(layout, 'package.json'));
    copyFileSync(path.join(REPO_ROOT, 'drizzle.config.ts'), path.join(layout, 'drizzle.config.ts'));
    symlinkSync(path.join(REPO_ROOT, 'shared'), path.join(layout, 'shared'), 'dir');
    symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(layout, 'node_modules'), 'dir');
    build('demoMigrationGuard', layout);
    build('demoMigrate', layout);

    // The same, except that the schema push itself fails.
    brokenPushLayout = mkdtempSync(path.join(tmpdir(), 'demo-migrate-broken-'));
    copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(brokenPushLayout, 'package.json'));
    mkdirSync(path.join(brokenPushLayout, 'node_modules', '.bin'), { recursive: true });
    symlinkSync(path.join(REPO_ROOT, 'node_modules', 'pg'), path.join(brokenPushLayout, 'node_modules', 'pg'), 'dir');
    writeFileSync(path.join(brokenPushLayout, 'node_modules', '.bin', 'drizzle-kit'), '#!/bin/sh\necho "schema push failed (stand-in)" >&2\nexit 7\n');
    chmodSync(path.join(brokenPushLayout, 'node_modules', '.bin', 'drizzle-kit'), 0o755);
    build('demoMigrationGuard', brokenPushLayout);
    mkdirSync(path.join(brokenPushLayout, 'dist'), { recursive: true });
    // If this ever ran, it would say so.
    writeFileSync(path.join(brokenPushLayout, 'dist', 'demoMigrate.js'), 'console.log("SECOND HALF RAN");\n');

    clientDir = mkdtempSync(path.join(tmpdir(), 'demo-split-client-'));
    mkdirSync(path.join(clientDir, 'assets'));
    writeFileSync(path.join(clientDir, 'index.html'), '<!DOCTYPE html>\n<html lang="en"><head><meta charset="UTF-8" /><title>shell</title></head><body><div id="root"></div></body></html>\n');

    await createDatabase('main');
  }, 240_000);

  afterAll(async () => {
    const reset = await import('../services/demoReset').catch(() => null);
    await reset?.closeDemoGatePool().catch(() => {});
    const pool = ((await import('../db')) as any).pool;
    await pool?.end().catch(() => {});
    await withClient(ADMIN_URL, async (client) => {
      for (const name of databases) await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
      for (const role of [RUNTIME_ROLE, OTHER_ROLE, MIGRATION_ROLE]) await client.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    });
  }, 120_000);

  // ------------------------------------------------------------------
  // The migration command
  // ------------------------------------------------------------------

  it('first run on an empty database: schema, demo-only tables, reference data and grants; everything owned by the migration login', async () => {
    expect(await scalar(admin(MAIN_DB), "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'")).toBe(0);
    const result = await migrate(MAIN_DB);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toMatch(/Demo pre-migration check passed/);
    expect(result.output).toMatch(/Demo migration complete/);

    expect(await scalar(admin(MAIN_DB), "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'")).toBeGreaterThan(50);
    for (const table of ['demo_ops.reset_runs', 'demo_ops.ai_daily_usage', 'public.sessions']) {
      expect(await scalar(admin(MAIN_DB), `SELECT (to_regclass('${table}') IS NOT NULL)::int AS n`), table).toBe(1);
    }
    for (const table of ['cpt_codes', 'icd10_codes', 'insurances', 'payer_crosswalk']) {
      expect(await scalar(admin(MAIN_DB), `SELECT count(*)::int AS n FROM ${table}`), table).toBeGreaterThan(0);
    }
    // No practice, user or patient is created by the migration.
    for (const table of ['practices', 'users', 'patients']) {
      expect(await scalar(admin(MAIN_DB), `SELECT count(*)::int AS n FROM ${table}`), table).toBe(0);
    }
    const owners = await rowsOf(admin(MAIN_DB), "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname IN ('public', 'demo_ops')");
    expect(owners).toEqual([{ tableowner: MIGRATION_ROLE }]);
    // No extension was added.
    expect(await rowsOf(admin(MAIN_DB), 'SELECT extname FROM pg_extension ORDER BY 1')).toEqual([{ extname: 'plpgsql' }]);
  }, 300_000);

  it('second run: succeeds, adds no rows to the reference tables, removes nothing', async () => {
    const counts = () => rowsOf(admin(MAIN_DB), `
      SELECT (SELECT count(*) FROM cpt_codes)::int AS cpt, (SELECT count(*) FROM icd10_codes)::int AS icd,
             (SELECT count(*) FROM insurances)::int AS insurers, (SELECT count(*) FROM payer_crosswalk)::int AS crosswalk,
             (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public')::int AS tables`);
    await withClient(asMigration(MAIN_DB), (client) =>
      client.query("INSERT INTO demo_ops.reset_runs (reset_date, status, removed_at, completed_at) VALUES ('2027-01-05', 'completed', now(), now())"));
    const before = await counts();
    const result = await migrate(MAIN_DB);
    expect(result.code, result.output).toBe(0);
    expect(await counts()).toEqual(before);
    expect(await scalar(admin(MAIN_DB), 'SELECT count(*)::int AS n FROM demo_ops.reset_runs')).toBe(1);
    await withClient(asMigration(MAIN_DB), (client) => client.query('DELETE FROM demo_ops.reset_runs'));
  }, 300_000);

  it('a reference table that was emptied is filled again by the next run; one with rows is left alone', async () => {
    await withClient(asMigration(MAIN_DB), async (client) => {
      await client.query('DELETE FROM payer_crosswalk');
      await client.query("DELETE FROM insurances WHERE id <> (SELECT min(id) FROM insurances)");
    });
    const result = await migrate(MAIN_DB);
    expect(result.code, result.output).toBe(0);
    expect(await scalar(admin(MAIN_DB), 'SELECT count(*)::int AS n FROM payer_crosswalk')).toBeGreaterThan(0);
    expect(await scalar(admin(MAIN_DB), 'SELECT count(*)::int AS n FROM insurances')).toBe(1);
  }, 300_000);

  // ------------------------------------------------------------------
  // The limited login
  // ------------------------------------------------------------------

  it('the application login reads and writes rows, and can change nothing about the schema', async () => {
    const runtime = asRuntime(MAIN_DB);
    const DENIED = '42501';
    // Rows: allowed.
    expect(await stateOf(runtime, 'SELECT count(*) FROM patients')).toBe('ok');
    expect(await stateOf(runtime, "INSERT INTO practices (name, is_demo) VALUES ('Synthetic Sample', true)")).toBe('ok');
    expect(await stateOf(runtime, "UPDATE practices SET name = 'Synthetic Sample 2' WHERE is_demo")).toBe('ok');
    expect(await stateOf(runtime, 'DELETE FROM practices WHERE is_demo')).toBe('ok');
    expect(await stateOf(runtime, "INSERT INTO demo_ops.ai_daily_usage (usage_date, admitted) VALUES ('2027-01-01', 1)")).toBe('ok');
    expect(await stateOf(runtime, "UPDATE demo_ops.ai_daily_usage SET admitted = 2 WHERE usage_date = '2027-01-01'")).toBe('ok');
    // The demo-only tables: rows are never removed by the application.
    expect(await stateOf(runtime, 'DELETE FROM demo_ops.ai_daily_usage')).toBe(DENIED);
    expect(await stateOf(runtime, 'DELETE FROM demo_ops.reset_runs')).toBe(DENIED);
    await withClient(asMigration(MAIN_DB), (client) => client.query('DELETE FROM demo_ops.ai_daily_usage'));

    // Reference data: read, never written.
    for (const table of ['cpt_codes', 'icd10_codes', 'insurances', 'payer_crosswalk']) {
      expect(await stateOf(runtime, `SELECT count(*) FROM ${table}`), table).toBe('ok');
      expect(await stateOf(runtime, `INSERT INTO ${table} DEFAULT VALUES`), table).toBe(DENIED);
      expect(await stateOf(runtime, `UPDATE ${table} SET id = id`), table).toBe(DENIED);
      expect(await stateOf(runtime, `DELETE FROM ${table}`), table).toBe(DENIED);
    }
    // The migration record: read, never written.
    expect(await stateOf(runtime, 'SELECT status FROM demo_ops.migration_state')).toBe('ok');
    expect(await stateOf(runtime, "UPDATE demo_ops.migration_state SET status = 'complete'")).toBe(DENIED);
    expect(await stateOf(runtime, 'DELETE FROM demo_ops.migration_state')).toBe(DENIED);
    expect(await stateOf(runtime, "INSERT INTO demo_ops.migration_state (only_row, status, run_id) VALUES (true, 'in_progress', gen_random_uuid())")).toBe(DENIED);
    // What is held is exactly what is listed, table by table: no more, no less.
    const { DEMO_RUNTIME_TABLE_ACCESS, DEMO_RUNTIME_OPS_ACCESS } = await import('../services/demoRuntimeGrants');
    const held = await rowsOf(admin(MAIN_DB), `
      SELECT n.nspname || '.' || c.relname AS tbl,
             (CASE WHEN has_table_privilege('${RUNTIME_ROLE}', c.oid, 'INSERT') THEN 'a' ELSE '' END
           || CASE WHEN has_table_privilege('${RUNTIME_ROLE}', c.oid, 'SELECT') THEN 'r' ELSE '' END
           || CASE WHEN has_table_privilege('${RUNTIME_ROLE}', c.oid, 'UPDATE') THEN 'w' ELSE '' END
           || CASE WHEN has_table_privilege('${RUNTIME_ROLE}', c.oid, 'DELETE') THEN 'd' ELSE '' END) AS letters
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'demo_ops') AND c.relkind = 'r' ORDER BY 1`);
    const listed = { ...Object.fromEntries(Object.entries(DEMO_RUNTIME_TABLE_ACCESS).map(([t, l]) => [`public.${t}`, l])), ...DEMO_RUNTIME_OPS_ACCESS };
    expect(Object.fromEntries(held.map((row) => [row.tbl, row.letters]))).toEqual(listed);
    // A table the application does not use at all cannot even be read.
    const unused = Object.entries(DEMO_RUNTIME_TABLE_ACCESS).filter(([, letters]) => letters === '').map(([table]) => table);
    expect(unused.length).toBeGreaterThan(0);
    for (const table of unused) expect(await stateOf(runtime, `SELECT count(*) FROM ${table}`), table).toBe(DENIED);
    // Sequences: next value only where rows may be added; never reset.
    expect(await stateOf(runtime, "SELECT nextval('patients_id_seq')")).toBe('ok');
    expect(await stateOf(runtime, "SELECT setval('patients_id_seq', 1)")).toBe(DENIED);
    expect(await stateOf(runtime, "SELECT nextval('insurances_id_seq')")).toBe(DENIED);

    const refused: Array<[string, string]> = [
      ['create a table', 'CREATE TABLE public.split_probe (id int)'],
      ['create a table in the demo-only schema', 'CREATE TABLE demo_ops.split_probe (id int)'],
      ['create a table if missing (the old startup statement)', 'CREATE TABLE IF NOT EXISTS public.split_probe (id int)'],
      ['add a column', 'ALTER TABLE patients ADD COLUMN split_probe text'],
      ['add a column that already exists (the old startup statement)', 'ALTER TABLE patients ADD COLUMN IF NOT EXISTS deleted_at timestamp'],
      ['change a column type', 'ALTER TABLE patients ALTER COLUMN first_name TYPE text'],
      ['drop a column', 'ALTER TABLE patients DROP COLUMN first_name'],
      ['drop a constraint', 'ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_pkey'],
      ['drop a table', 'DROP TABLE patients CASCADE'],
      ['drop a demo-only table', 'DROP TABLE demo_ops.reset_runs'],
      ['rename a table', 'ALTER TABLE patients RENAME TO split_probe'],
      ['create an index', 'CREATE INDEX split_probe_idx ON patients (first_name)'],
      ['truncate', 'TRUNCATE patients CASCADE'],
      ['truncate a demo-only table', 'TRUNCATE demo_ops.reset_runs'],
      ['create a schema', 'CREATE SCHEMA split_probe'],
      ['drop the demo-only schema', 'DROP SCHEMA demo_ops CASCADE'],
      ['create a temporary table', 'CREATE TEMP TABLE split_probe (id int)'],
      ['create a view', 'CREATE VIEW public.split_probe AS SELECT 1'],
      ['create a function', "CREATE FUNCTION public.split_probe() RETURNS int LANGUAGE sql AS 'SELECT 1'"],
      ['create a trigger', 'CREATE TRIGGER split_probe BEFORE INSERT ON patients FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()'],
      ['add an extension', 'CREATE EXTENSION IF NOT EXISTS pgcrypto'],
      ['change a sequence', 'ALTER SEQUENCE patients_id_seq RESTART WITH 1'],
      ['take ownership', `ALTER TABLE patients OWNER TO ${RUNTIME_ROLE}`],
      ['become the migration login', `SET ROLE ${MIGRATION_ROLE}`],
      ['create a role', 'CREATE ROLE split_probe_role'],
      ['create a database', 'CREATE DATABASE split_probe_db'],
      ['change its own attributes', `ALTER ROLE ${RUNTIME_ROLE} CREATEDB`],
    ];
    for (const [name, sql] of refused) {
      const state = await stateOf(runtime, sql);
      expect(state, `${name}: ${sql}`).not.toBe('ok');
      // Insufficient privilege, or (SET ROLE) "permission denied to set role".
      expect(['42501', '42704', '0LP01']).toContain(state);
    }
    // A grant by a login with nothing to pass on is answered with a warning,
    // not an error: what matters is that it gives nothing.
    await stateOf(runtime, `GRANT ALL ON patients TO ${RUNTIME_ROLE}`);
    await stateOf(runtime, `GRANT SELECT ON patients TO ${OTHER_ROLE}`);
    await stateOf(runtime, `GRANT SELECT ON patients TO PUBLIC`);
    expect(await scalar(admin(MAIN_DB), `SELECT has_table_privilege('${RUNTIME_ROLE}', 'patients', 'TRUNCATE, REFERENCES, TRIGGER')::int AS n`)).toBe(0);
    expect(await scalar(admin(MAIN_DB), `SELECT has_table_privilege('${OTHER_ROLE}', 'patients', 'SELECT')::int AS n`)).toBe(0);
    // Nothing above left anything behind.
    expect(await scalar(admin(MAIN_DB), "SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'split_probe%'")).toBe(0);
    expect(await scalar(admin(MAIN_DB), "SELECT count(*)::int AS n FROM information_schema.columns WHERE column_name = 'split_probe'")).toBe(0);
    expect(await rowsOf(admin(MAIN_DB), 'SELECT extname FROM pg_extension ORDER BY 1')).toEqual([{ extname: 'plpgsql' }]);
    expect(await scalar(admin(MAIN_DB), `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','demo_ops') AND tableowner <> '${MIGRATION_ROLE}'`)).toBe(0);
    // A login that was given nothing cannot even connect.
    await expect(withClient(urlAs(OTHER_ROLE, MAIN_DB), (client) => client.query('SELECT 1'))).rejects.toMatchObject({ code: '42501' });
  }, 180_000);

  // ------------------------------------------------------------------
  // Application startup
  // ------------------------------------------------------------------

  it('the application starts under the limited login, twice, and runs no schema statement', async () => {
    for (const attempt of [1, 2]) {
      const started = await start(demoEnv(asRuntime(MAIN_DB)));
      expect(started.healthy, `start ${attempt}: ${started.output}`).toBe(true);
      expect(started.output).toMatch(/Demo environment migration record, schema, reference data and database login checks passed/);
      expect(started.output).not.toMatch(/permission denied|must be owner|Running schema migrations|Reference data seeded/);
    }
  }, 300_000);

  it('the application stops at startup when required schema or reference data is missing, or when its login could change the schema', async () => {
    const database = await createDatabase('startup');
    expect((await migrate(database)).code).toBe(0);
    const refusedWith = async (env: Record<string, string>, pattern: RegExp, label: string) => {
      const started = await start(env);
      expect(started.healthy, label).toBe(false);
      expect(started.exitCode, `${label}: ${started.output}`).toBe(1);
      expect(started.output, label).toMatch(/FATAL: Demo environment: the database is not ready for the application/);
      expect(started.output, label).toMatch(pattern);
      expect(started.output, label).not.toMatch(/serving on port/i);
    };
    const runtimeEnv = demoEnv(asRuntime(database));
    const asOwner = (sql: string) => withClient(asMigration(database), (client) => client.query(sql));

    // Reference data missing.
    await asOwner('DELETE FROM payer_crosswalk');
    await refusedWith(runtimeEnv, /required reference data is missing: payer_crosswalk has no rows/, 'crosswalk empty');
    await asOwner('DELETE FROM insurances');
    await refusedWith(runtimeEnv, /insurances has no rows/, 'insurers empty');
    // The application did not put anything back.
    expect(await scalar(admin(database), 'SELECT (SELECT count(*) FROM insurances)::int + (SELECT count(*) FROM payer_crosswalk)::int AS n')).toBe(0);
    expect((await migrate(database)).code).toBe(0);
    expect((await start(runtimeEnv)).healthy).toBe(true);

    // Schema missing: a demo-only table, then the sessions table.
    await asOwner('DROP TABLE demo_ops.ai_daily_usage');
    await refusedWith(runtimeEnv, /required table demo_ops\.ai_daily_usage is missing/, 'AI counter table missing');
    expect(await scalar(admin(database), "SELECT (to_regclass('demo_ops.ai_daily_usage') IS NULL)::int AS n")).toBe(1);
    await asOwner('DROP TABLE demo_ops.reset_runs');
    await refusedWith(runtimeEnv, /required table demo_ops\.reset_runs is missing/, 'reset ledger missing');
    await asOwner('DROP TABLE sessions');
    await refusedWith(runtimeEnv, /required table public\.sessions is missing/, 'sessions table missing');
    expect(await scalar(admin(database), "SELECT (to_regclass('public.sessions') IS NULL)::int AS n")).toBe(1);
    expect((await migrate(database)).code).toBe(0);
    expect((await start(runtimeEnv)).healthy).toBe(true);

    // A table added without the grants (a push with no second half).
    await asOwner('CREATE TABLE public.added_without_grants (id int)');
    await refusedWith(runtimeEnv, /public\.added_without_grants exists but is not in the application's access list/, 'table without grants');
    await asOwner('DROP TABLE public.added_without_grants');

    // Given a login that could change the schema: the migration login, then an administrator.
    await refusedWith(demoEnv(asMigration(database)), /the application login owns/, 'migration login');
    await refusedWith(demoEnv(admin(database)), /the application login is a superuser/, 'administrator login');
    // The limited login made more powerful after the fact.
    await withClient(admin(database), (client) => client.query(`GRANT CREATE ON SCHEMA public TO ${RUNTIME_ROLE}`));
    await refusedWith(runtimeEnv, /can create objects in the public schema/, 'CREATE on public');
    await withClient(admin(database), (client) => client.query(`GRANT TEMP ON DATABASE ${database} TO ${RUNTIME_ROLE}`));
    await refusedWith(runtimeEnv, /can create temporary tables/, 'TEMP');
    await withClient(admin(database), (client) => client.query(`GRANT TRUNCATE ON patients TO ${RUNTIME_ROLE}`));
    await refusedWith(runtimeEnv, /TRUNCATE, REFERENCES or TRIGGER/, 'TRUNCATE');
    // The next migration run puts the login back to exactly what it should hold.
    expect((await migrate(database)).code).toBe(0);
    expect((await start(runtimeEnv)).healthy).toBe(true);
  }, 900_000);

  // ------------------------------------------------------------------
  // A failed step stops the rest
  // ------------------------------------------------------------------

  it('the pre-migration check refusing stops the push and the second half: nothing is created, nothing is granted', async () => {
    const database = await createDatabase('stop_check');
    await withClient(asMigration(database), async (client) => {
      await client.query('CREATE TABLE practices (id serial PRIMARY KEY, name text, is_demo boolean)');
      await client.query("INSERT INTO practices (name, is_demo) VALUES ('Synthetic Other', false)");
    });
    const result = await migrate(database);
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/demo schema push refused/);
    expect(result.output).not.toMatch(/Demo migration complete|demo migration stopped|Pulling schema/);
    expect(await scalar(admin(database), "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'")).toBe(1);
    expect(await scalar(admin(database), "SELECT (to_regnamespace('demo_ops') IS NULL)::int AS n")).toBe(1);
    expect(await runtimeHolds(database)).toBe(0);
  }, 180_000);

  it('the schema push failing stops the second half', async () => {
    const database = await createDatabase('stop_push');
    const result = await migrate(database, {}, brokenPushLayout);
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/Demo pre-migration check passed/);
    expect(result.output).toMatch(/schema push failed \(stand-in\)/);
    expect(result.output).not.toMatch(/SECOND HALF RAN/);
    expect(await runtimeHolds(database)).toBe(0);
  }, 180_000);

  it('the second half failing exits non-zero, and the application then refuses to start', async () => {
    const database = await createDatabase('stop_second');
    // The runtime login it is told to prepare does not exist.
    const result = await migrate(database, { DEMO_RUNTIME_DATABASE_ROLE: `missing_${RUN_ID}` });
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/demo migration stopped/);
    expect(result.output).toMatch(/does not exist/);
    expect(result.output).not.toMatch(/Demo migration complete/);
    expect(await runtimeHolds(database)).toBe(0);
    const started = await start(demoEnv(asRuntime(database)));
    expect(started.healthy).toBe(false);
    expect(started.exitCode).toBe(1);
  }, 300_000);

  it('an interrupted migration withdraws the earlier record of success; the application refuses until a clean retry', async () => {
    const database = await createDatabase('marker');
    const runtimeEnv = demoEnv(asRuntime(database));
    const state = async () => (await rowsOf(admin(database), 'SELECT status, fingerprint IS NOT NULL AS fp, catalog_digest IS NOT NULL AS dg, completed_at IS NOT NULL AS done, run_id::text AS run FROM demo_ops.migration_state'))[0];
    const refused = async (pattern: RegExp, label: string) => {
      const started = await start(runtimeEnv);
      expect(started.healthy, label).toBe(false);
      expect(started.exitCode, `${label}: ${started.output}`).toBe(1);
      expect(started.output, label).toMatch(pattern);
    };

    // A finished migration: recorded complete, and the application starts.
    expect((await migrate(database)).code).toBe(0);
    const first = await state();
    expect(first).toMatchObject({ status: 'complete', fp: true, dg: true, done: true });
    expect((await start(runtimeEnv)).healthy).toBe(true);

    // 1. The next migration stops at the schema push. The earlier success is gone.
    const brokenPush = await migrate(database, {}, brokenPushLayout);
    expect(brokenPush.code).not.toBe(0);
    const afterPush = await state();
    expect(afterPush).toMatchObject({ status: 'in_progress', fp: false, dg: false, done: false });
    expect(afterPush.run).not.toBe(first.run);
    await refused(/the last migration did not finish/, 'push failed');

    // 2. The next one stops in its second half, after the push succeeded.
    const brokenSecond = await migrate(database, { DEMO_RUNTIME_DATABASE_ROLE: `missing_${RUN_ID}` });
    expect(brokenSecond.code).not.toBe(0);
    expect(await state()).toMatchObject({ status: 'in_progress', fp: false, done: false });
    await refused(/the last migration did not finish/, 'second half failed');

    // 3. It stops at the read-back: everything ran, but what was verified is not right
    //    (a table the access list does not know). Nothing is recorded as complete.
    await withClient(asMigration(database), (client) => client.query('CREATE TABLE demo_ops.not_in_the_list (id int)'));
    const brokenVerify = await migrate(database);
    expect(brokenVerify.code).not.toBe(0);
    expect(brokenVerify.output).toMatch(/After the migration: table demo_ops\.not_in_the_list exists but is not in the application's access list/);
    expect(brokenVerify.output).not.toMatch(/Demo migration complete/);
    expect(await state()).toMatchObject({ status: 'in_progress', fp: false, done: false });
    await refused(/the last migration did not finish/, 'read-back failed');
    await withClient(asMigration(database), (client) => client.query('DROP TABLE demo_ops.not_in_the_list'));

    // 4. The second half cannot be run on its own to claim success for a run that is not in progress,
    //    and a run that was overtaken by a newer one is not recorded.
    expect((await migrate(database)).code).toBe(0);
    const done = await state();
    const alone = await secondHalf(database);
    expect(alone.code).toBe(1);
    expect(alone.output).toMatch(/No migration is recorded as in progress/);
    expect(await state()).toEqual(done);
    const { recordDemoMigrationComplete } = await import('../services/demoRuntimeGrants');
    await withClient(asMigration(database), async (client) => {
      await client.query("UPDATE demo_ops.migration_state SET status = 'in_progress', run_id = gen_random_uuid(), fingerprint = NULL, catalog_digest = NULL, completed_at = NULL");
      expect(await recordDemoMigrationComplete((text) => client.query(text) as any, done.run)).toBe(false);
    });
    expect(await state()).toMatchObject({ status: 'in_progress', done: false });
    await refused(/the last migration did not finish/, 'overtaken run');

    // 5. A clean retry: complete again, under a new run, and the application starts.
    const retry = await migrate(database);
    expect(retry.code, retry.output).toBe(0);
    const again = await state();
    expect(again).toMatchObject({ status: 'complete', fp: true, dg: true, done: true });
    expect(again.run).not.toBe(first.run);
    expect((await start(runtimeEnv)).healthy).toBe(true);

    // 6. A record that says complete is still not enough if it is for another build's
    //    expectations, or if tables or columns changed after it was written.
    const asOwner = (sql: string) => withClient(asMigration(database), (client) => client.query(sql));
    await asOwner("UPDATE demo_ops.migration_state SET fingerprint = repeat('0', 64)");
    await refused(/was not the one this build expects/, 'other fingerprint');
    expect((await migrate(database)).code).toBe(0);
    await asOwner('ALTER TABLE patients ADD COLUMN added_after_the_fact text');
    await refused(/tables or columns have changed since the last finished migration/, 'changed after completion');
    await asOwner('ALTER TABLE patients DROP COLUMN added_after_the_fact');
    expect((await start(runtimeEnv)).healthy).toBe(true);
    // No record at all (the table emptied, then dropped).
    await asOwner('DELETE FROM demo_ops.migration_state');
    await refused(/no migration has been recorded/, 'no record');
    await asOwner('DROP TABLE demo_ops.migration_state');
    await refused(/required table demo_ops\.migration_state is missing/, 'no record table');
    expect((await migrate(database)).code).toBe(0);
    expect((await start(runtimeEnv)).healthy).toBe(true);
  }, 1_200_000);

  it('the second half refuses, and grants nothing, in each of these cases', async () => {
    const database = await createDatabase('refusals');
    // Schema present, second half never run.
    expect((await runIn(layout, ['npm', 'run', 'db:push:demo', '--', '--force'], migrationEnv(database))).code).toBe(0);
    await withClient(ADMIN_URL, async (client) => {
      await client.query(`CREATE ROLE split_super_${RUN_ID} LOGIN SUPERUSER`);
      await client.query(`CREATE ROLE split_member_${RUN_ID} LOGIN IN ROLE ${MIGRATION_ROLE}`);
      await client.query(`CREATE ROLE split_nologin_${RUN_ID} NOLOGIN`);
    });
    try {
      const cases: Array<[string, Record<string, string>, RegExp]> = [
        ['not run through the command', { DEMO_MIGRATION_GUARD_PASSED: '' }, /npm run db:migrate:demo/],
        ['outside the demo environment', { DEMO_ENVIRONMENT: 'false' }, /demo environment only/],
        ['another host named', { DEMO_DATABASE_HOST: 'some-other-host.example.test' }, /does not point at the host named by DEMO_DATABASE_HOST/],
        ['a second connection string', { DIRECT_URL: urlAs(MIGRATION_ROLE, MAIN_DB) }, /DIRECT_URL/],
        ['no runtime login named', { DEMO_RUNTIME_DATABASE_ROLE: '' }, /DEMO_RUNTIME_DATABASE_ROLE must name/],
        ['a name that is not a plain role name', { DEMO_RUNTIME_DATABASE_ROLE: 'app"; DROP TABLE patients; --' }, /DEMO_RUNTIME_DATABASE_ROLE must name/],
        ['the runtime login is the migration login', { DEMO_RUNTIME_DATABASE_ROLE: MIGRATION_ROLE }, /connected as the application login/],
        ['the runtime login is a superuser', { DEMO_RUNTIME_DATABASE_ROLE: `split_super_${RUN_ID}` }, /elevated attribute/],
        ['the runtime login is a member of the migration login', { DEMO_RUNTIME_DATABASE_ROLE: `split_member_${RUN_ID}` }, /member of the migration login/],
        ['the runtime login cannot log in', { DEMO_RUNTIME_DATABASE_ROLE: `split_nologin_${RUN_ID}` }, /cannot log in/],
        ['connected with a login that cannot create', { DATABASE_URL: urlAs(OTHER_ROLE, database) }, /could not be completed|could not be checked|cannot create/],
      ];
      for (const [name, env, pattern] of cases) {
        const result = await secondHalf(database, env);
        expect(result.code, `${name}: ${result.output}`).toBe(1);
        expect(result.output, name).toMatch(pattern);
        expect(result.output, name).not.toMatch(/Demo migration complete/);
        expect(await runtimeHolds(database), name).toBe(0);
        // No connection string, password or statement in what it prints.
        expect(result.output, name).not.toContain(ROLE_PASSWORD);
        expect(result.output, name).not.toMatch(/postgres(ql)?:\/\//);
      }
      expect(await scalar(admin(database), 'SELECT count(*)::int AS n FROM insurances')).toBe(0);
    } finally {
      await withClient(ADMIN_URL, async (client) => {
        await client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
        for (const role of ['super', 'member', 'nologin']) await client.query(`DROP ROLE IF EXISTS split_${role}_${RUN_ID}`);
      });
    }
  }, 600_000);

  // ------------------------------------------------------------------
  // The application's own work under the limited login
  // ------------------------------------------------------------------

  describe('under the limited login', () => {
    let app: express.Express;
    let server: import('http').Server;
    let reset: typeof import('../services/demoReset');
    let budget: typeof import('../services/demoAiBudget');
    const saved: Record<string, string | undefined> = {};
    const https = (req: request.Test) => req.set('X-Forwarded-Proto', 'https');
    const signIn = async () => {
      const res = await https(request(server).post('/api/demo-login')).send({});
      return { res, cookie: (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0]?.split(';')[0] ?? '' };
    };

    beforeAll(async () => {
      expect((await migrate(MAIN_DB)).code).toBe(0);
      const env: Record<string, string> = {
        ...demoEnv(asRuntime(MAIN_DB)),
        DEMO_SPLIT_RUNTIME_URL: asRuntime(MAIN_DB),
        DEMO_AI_DAILY_LIMIT: '3',
      };
      delete env.DISABLE_SCHEDULER;
      for (const [key, value] of Object.entries(env)) { saved[key] = process.env[key]; process.env[key] = value; }
      reset = await import('../services/demoReset');
      budget = await import('../services/demoAiBudget');
      const { setupAuth } = await import('../replitAuth');
      app = express();
      app.use(express.json());
      await setupAuth(app);
      app.use('/api/claims', (await import('../middleware/financial-access')).requireFinancialRole);
      app.use('/api', (await import('../routes/auth')).default);
      app.use('/api/patients', (await import('../routes/patients')).default);
      app.use('/api/analytics', (await import('../routes/analytics')).default);
      app.use('/api/soap-notes', (await import('../routes/soap-notes')).default);
      app.use('/api/claims', (await import('../routes/claims')).default);
      app.use('/api/appointments', (await import('../routes/appointments')).default);
      app.use('/api', (await import('../routes/insurance')).default);
      app.use('/api', (await import('../routes/sessions')).default);
      app.use('/api/payer-mapping', (await import('../routes/payer-mapping')).default);
      app.use('/api/admin/payer-crosswalk', (await import('../routes/payer-crosswalk')).default);
      server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    }, 300_000);

    afterAll(async () => {
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    it('the connection really is the limited login', async () => {
      const pool = ((await import('../db')) as any).pool;
      expect((await pool.query('SELECT current_user::text AS me')).rows[0].me).toBe(RUNTIME_ROLE);
      const { demoRuntimeLoginProblems, demoMigrationProofProblems } = await import('../services/demoRuntimeGrants');
      const { demoRequiredDataProblems } = await import('../services/demoEnvironment');
      expect(await demoRuntimeLoginProblems((text) => pool.query(text))).toEqual([]);
      expect(await demoRequiredDataProblems((text) => pool.query(text))).toEqual([]);
      expect(await demoMigrationProofProblems((text) => pool.query(text))).toEqual([]);
    });

    it('the demo sign-in creates the sample practice and its data, and the session reads it', async () => {
      const { res, cookie } = await signIn();
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await scalar(admin(MAIN_DB), 'SELECT count(*)::int AS n FROM practices WHERE is_demo')).toBe(1);
      expect(await scalar(admin(MAIN_DB), 'SELECT count(*)::int AS n FROM practices WHERE is_demo IS NOT TRUE')).toBe(0);
      expect(await scalar(admin(MAIN_DB), 'SELECT count(*)::int AS n FROM sessions')).toBeGreaterThan(0);
      const me = await https(request(server).get('/api/auth/user')).set('Cookie', cookie);
      expect(me.status).toBe(200);
      const patients = await https(request(server).get('/api/patients')).set('Cookie', cookie);
      expect(patients.status, JSON.stringify(patients.body).slice(0, 200)).toBe(200);
      expect(patients.body.length).toBeGreaterThan(0);
    }, 180_000);

    it('the browse-only billing tour as a seeded visitor: every screen and lookup opens; reachable catalog edits are explained, not failed', async () => {
      const { res, cookie } = await signIn();
      expect(res.status).toBe(200);
      expect(res.body.user.role).toBe('billing');
      const get = (url: string) => https(request(server).get(url)).set('Cookie', cookie);
      const post = (url: string, body: unknown) => https(request(server).post(url)).set('Cookie', cookie).send(body as object);
      const catalogs = () => rowsOf(admin(MAIN_DB), `
        SELECT (SELECT count(*) FROM cpt_codes)::int AS cpt, (SELECT count(*) FROM icd10_codes)::int AS icd,
               (SELECT count(*) FROM insurances)::int AS insurers, (SELECT count(*) FROM payer_crosswalk)::int AS crosswalk,
               (SELECT md5(string_agg(c::text, ',' ORDER BY id)) FROM cpt_codes c) AS cpt_rows,
               (SELECT md5(string_agg(i::text, ',' ORDER BY id)) FROM insurances i) AS insurer_rows`);
      const before = await catalogs();
      const outbound = vi.spyOn(globalThis, 'fetch');
      try {
        // The tour's screens.
        const screens: Array<[string, string]> = [
          ['dashboard figures', '/api/analytics/dashboard'],
          ['patients', '/api/patients'],
          ['calendar', '/api/appointments'],
          ['session notes', '/api/soap-notes'],
          ['claims', '/api/claims'],
          ['claims summary', '/api/claims/summary'],
          ['claims by status', '/api/analytics/claims-by-status'],
          ['revenue', '/api/analytics/revenue'],
          ['collection rate', '/api/analytics/collection-rate'],
        ];
        for (const [name, url] of screens) {
          const opened = await get(url);
          expect(opened.status, `${name}: ${JSON.stringify(opened.body).slice(0, 200)}`).toBe(200);
        }
        expect((await get('/api/patients')).body.length).toBeGreaterThan(0);
        expect((await get('/api/claims')).body.length).toBeGreaterThan(0);

        // Lookups: procedure codes, diagnosis codes, payers. Read from the shared catalogs.
        const cpt = await get('/api/cpt-codes');
        expect(cpt.status, JSON.stringify(cpt.body).slice(0, 200)).toBe(200);
        expect(cpt.body.length).toBe(before[0].cpt);
        const icd = await get('/api/icd10-codes');
        expect(icd.status).toBe(200);
        expect(icd.body.length).toBeGreaterThan(0);
        const payers = await get('/api/insurances');
        expect(payers.status).toBe(200);
        expect(payers.body.length).toBe(before[0].insurers);

        const explained = (response: request.Response, label: string) => {
          expect(response.status, `${label}: ${JSON.stringify(response.body)}`).toBe(403);
          expect(response.body.code, label).toBe('demo_catalog_read_only');
          expect(response.body.demo, label).toBe(true);
          expect(response.body.message, label).toMatch(/^This is a demo\./);
          expect(JSON.stringify(response.body), label).not.toMatch(/permission denied|42501|Failed to|error/i);
        };

        // Diagnosis codes: picking one that is on the list works; adding a new one is explained.
        const known = icd.body[0];
        const pick = await post('/api/icd10-codes', { code: known.code });
        expect(pick.status).toBe(200);
        expect(pick.body.id).toBe(known.id);
        explained(await post('/api/icd10-codes', { code: 'Z99.89', description: 'Synthetic write-in' }), 'new diagnosis code');
        // The ordinary validation still answers first.
        expect((await post('/api/icd10-codes', { code: 'not a code' })).status).toBe(400);

        // Payers: one already on the list is returned unchanged; a new one is explained.
        const listed = payers.body.find((payer: any) => payer.payerCode);
        const again = await post('/api/insurances', { name: 'Anything', payerCode: listed.payerCode });
        expect(again.status).toBe(200);
        expect(again.body).toMatchObject({ id: listed.id, name: listed.name, created: false });
        explained(await post('/api/insurances', { name: 'Synthetic Health Plan', payerCode: 'SYNTH01' }), 'new payer');
        expect((await post('/api/insurances', { name: '', payerCode: 'SYNTH01' })).status).toBe(400);

        // The payer directory search: explained, and nothing is sent anywhere.
        explained(await get('/api/payer-mapping/search?q=horizon'), 'payer directory search');

        // The payer crosswalk is an administrator's screen: the billing visitor does not reach it.
        for (const attempt of [
          await get('/api/admin/payer-crosswalk'),
          await post('/api/admin/payer-crosswalk', { parentPayerName: 'Synthetic', subPlanName: 'Plan', tradingPartnerId: 'SYNTH01' }),
          await https(request(server).put('/api/admin/payer-crosswalk/1')).set('Cookie', cookie).send({ subPlanName: 'Changed' }),
          await https(request(server).delete('/api/admin/payer-crosswalk/1')).set('Cookie', cookie),
        ]) {
          expect(attempt.status).toBe(403);
          expect(attempt.body.message).toMatch(/Admin role required/);
        }

        expect(outbound).not.toHaveBeenCalled();
      } finally {
        outbound.mockRestore();
      }
      // Nothing in the shared catalogs changed, by count or by content.
      expect(await catalogs()).toEqual(before);
      // And the database itself still refuses these writes to this login, whatever the application does.
      expect(await stateOf(asRuntime(MAIN_DB), "INSERT INTO icd10_codes (code, description) VALUES ('Z99.89', 'x')")).toBe('42501');
      expect(await stateOf(asRuntime(MAIN_DB), "INSERT INTO insurances (name, payer_code) VALUES ('x', 'SYNTH01')")).toBe('42501');
    }, 300_000);

    it('the nightly reset completes, signs everyone out, records itself, and a new sign-in works', async () => {
      const before = await signIn();
      expect(before.res.status).toBe(200);
      const epoch = await reset.readDemoResetEpoch();
      const result = await reset.runNightlyDemoReset({ now: new Date(Date.UTC(2027, 0, 11, 8, 5, 0)) });
      expect(result.outcome, result.reason ?? '').toBe('completed');
      expect(await reset.readDemoResetEpoch()).toBeGreaterThan(epoch);
      expect(await scalar(admin(MAIN_DB), "SELECT count(*)::int AS n FROM demo_ops.reset_runs WHERE status = 'completed'")).toBe(1);
      expect(await scalar(admin(MAIN_DB), 'SELECT count(*)::int AS n FROM sessions')).toBe(0);
      expect((await https(request(server).get('/api/auth/user')).set('Cookie', before.cookie)).status).toBe(401);
      // Reference data is still there after the reset.
      for (const table of ['cpt_codes', 'icd10_codes', 'insurances', 'payer_crosswalk']) {
        expect(await scalar(admin(MAIN_DB), `SELECT count(*)::int AS n FROM ${table}`), table).toBeGreaterThan(0);
      }
      const after = await signIn();
      expect(after.res.status, JSON.stringify(after.res.body)).toBe(200);
      expect((await https(request(server).get('/api/patients')).set('Cookie', after.cookie)).status).toBe(200);
      // A second run the same night changes nothing.
      const again = await reset.runNightlyDemoReset({ now: new Date(Date.UTC(2027, 0, 11, 8, 20, 0)) });
      expect(again.outcome).not.toBe('completed');
      expect(await scalar(admin(MAIN_DB), 'SELECT count(*)::int AS n FROM demo_ops.reset_runs')).toBe(1);
    }, 300_000);

    it('the AI counter admits up to the limit, refuses after it, and is not touched by a reset', async () => {
      const day = new Date(Date.UTC(2027, 0, 12, 15, 0, 0));
      for (let n = 1; n <= 3; n++) {
        const admitted = await budget.admitDemoAiCall({ now: day } as any);
        expect(admitted.used).toBe(n);
        expect(admitted.limit).toBe(3);
      }
      await expect(budget.admitDemoAiCall({ now: day } as any)).rejects.toBeInstanceOf(budget.DemoAiLimitReached);
      expect(await rowsOf(admin(MAIN_DB), 'SELECT admitted FROM demo_ops.ai_daily_usage')).toEqual([{ admitted: 3 }]);
      const result = await reset.runNightlyDemoReset({ now: new Date(Date.UTC(2027, 0, 12, 8, 5, 0)) });
      expect(result.outcome, result.reason ?? '').toBe('completed');
      expect(await rowsOf(admin(MAIN_DB), 'SELECT admitted FROM demo_ops.ai_daily_usage')).toEqual([{ admitted: 3 }]);
      await expect(budget.admitDemoAiCall({ now: day } as any)).rejects.toBeInstanceOf(budget.DemoAiLimitReached);
    }, 300_000);

    it('with the AI counter table gone, every AI call is refused and the application does not create it', async () => {
      await withClient(asMigration(MAIN_DB), (client) => client.query('DROP TABLE demo_ops.ai_daily_usage'));
      await expect(budget.admitDemoAiCall({ now: new Date(Date.UTC(2027, 0, 13, 15, 0, 0)) } as any)).rejects.toBeInstanceOf(budget.DemoAiBudgetUnavailable);
      expect(await scalar(admin(MAIN_DB), "SELECT (to_regclass('demo_ops.ai_daily_usage') IS NULL)::int AS n")).toBe(1);
      expect((await migrate(MAIN_DB)).code).toBe(0);
      expect((await budget.admitDemoAiCall({ now: new Date(Date.UTC(2027, 0, 13, 15, 0, 0)) } as any)).used).toBe(1);
    }, 300_000);

    it('through all of the above, everything is still owned by the migration login', async () => {
      expect(await scalar(admin(MAIN_DB), `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public','demo_ops') AND c.relowner <> '${MIGRATION_ROLE}'::regrole`)).toBe(0);
    });
  });
});
