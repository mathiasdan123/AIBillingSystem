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
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'fs';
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
  let standInLayout = '';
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
    // One build ID for the migration and every start: the recorded success is
    // for exactly this build, and the traffic gate stays closed for 'unknown'.
    RELEASE_SHA: 'synthetic-build-0001',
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
  /**
   * The whole command, with the schema push replaced by a stand-in that
   * reports what it was given and then does what `mode` says.
   */
  const migrateWithStandIn = (database: string, mode: 'fail' | 'ok' | 'overtake' | 'kill' | 'second') =>
    runIn(standInLayout, ['npm', 'run', 'db:migrate:demo'], { ...migrationEnv(database), STAND_IN_PUSH: mode, STAND_IN_REAL_LAYOUT: layout });
  const standInSaw = (output: string) => JSON.parse(/^STANDIN (.*)$/m.exec(output)![1]);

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

    // The same files, except that `drizzle-kit` is a stand-in (see migrateWithStandIn).
    standInLayout = mkdtempSync(path.join(tmpdir(), 'demo-migrate-standin-'));
    copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(standInLayout, 'package.json'));
    copyFileSync(path.join(REPO_ROOT, 'drizzle.config.ts'), path.join(standInLayout, 'drizzle.config.ts'));
    symlinkSync(path.join(REPO_ROOT, 'shared'), path.join(standInLayout, 'shared'), 'dir');
    mkdirSync(path.join(standInLayout, 'node_modules', '.bin'), { recursive: true });
    for (const entry of readdirSync(path.join(REPO_ROOT, 'node_modules'))) {
      if (entry.startsWith('.')) continue;
      symlinkSync(path.join(REPO_ROOT, 'node_modules', entry), path.join(standInLayout, 'node_modules', entry), 'dir');
    }
    writeFileSync(path.join(standInLayout, 'node_modules', '.bin', 'drizzle-kit'), '#!/bin/sh\nexec node "$(dirname "$0")/../../push-stand-in.cjs" "$@"\n');
    chmodSync(path.join(standInLayout, 'node_modules', '.bin', 'drizzle-kit'), 0o755);
    writeFileSync(path.join(standInLayout, 'push-stand-in.cjs'), `
const { Client } = require('pg');
const { spawnSync } = require('child_process');
const mode = process.env.STAND_IN_PUSH;
const others = "locktype = 'advisory' AND granted AND pid <> pg_backend_pid() AND database = (SELECT oid FROM pg_database WHERE datname = current_database())";
(async () => {
  const client = new Client({ connectionString: process.env.DIRECT_URL || process.env.DATABASE_URL });
  await client.connect();
  const state = (await client.query('SELECT status, run_id::text AS run, completed_at IS NOT NULL AS done, fingerprint IS NOT NULL AS fp FROM demo_ops.migration_state')).rows[0];
  const locks = (await client.query('SELECT count(*)::int AS n FROM pg_locks WHERE ' + others)).rows[0].n;
  console.log('STANDIN ' + JSON.stringify({ mode, args: process.argv.slice(2), guard: process.env.DEMO_MIGRATION_GUARD_PASSED, run: process.env.DEMO_MIGRATION_RUN_ID, state, locks }));
  let code = 0;
  if (mode === 'fail') { console.error('schema push failed (stand-in)'); code = 7; }
  if (mode === 'overtake') await client.query('UPDATE demo_ops.migration_state SET run_id = gen_random_uuid()');
  if (mode === 'kill') await client.query('SELECT pg_terminate_backend(pid) FROM pg_locks WHERE ' + others);
  if (mode === 'second') {
    const env = { ...process.env };
    for (const name of ['DEMO_MIGRATION_RUN_ID', 'DEMO_MIGRATION_GUARD_PASSED', 'STAND_IN_PUSH']) delete env[name];
    const second = spawnSync('node', ['dist/demoMigrate.js'], { cwd: process.env.STAND_IN_REAL_LAYOUT, env, encoding: 'utf8' });
    console.log('SECOND ' + JSON.stringify({ code: second.status, output: String(second.stdout) + String(second.stderr) }));
  }
  await client.end();
  process.exit(code);
})().catch((error) => { console.error('stand-in error: ' + error.message); process.exit(9); });
`);
    build('demoMigrationGuard', standInLayout);
    build('demoMigrate', standInLayout);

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

  it('the pre-migration check refusing stops everything after it: nothing is created, nothing is pushed, nothing is granted', async () => {
    const database = await createDatabase('stop_check');
    await withClient(asMigration(database), async (client) => {
      await client.query('CREATE TABLE practices (id serial PRIMARY KEY, name text, is_demo boolean)');
      await client.query("INSERT INTO practices (name, is_demo) VALUES ('Synthetic Other', false)");
    });
    const result = await migrate(database);
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/demo migration stopped/);
    expect(result.output).not.toMatch(/Demo migration complete|Demo pre-migration check passed|Pulling schema/);
    expect(await scalar(admin(database), "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'")).toBe(1);
    expect(await scalar(admin(database), "SELECT (to_regnamespace('demo_ops') IS NULL)::int AS n")).toBe(1);
    expect(await runtimeHolds(database)).toBe(0);
  }, 180_000);

  it('one run ID goes from the check, through the schema push, to the record; the push is given it and the lock is held meanwhile', async () => {
    const database = await createDatabase('one_run');
    expect((await migrate(database)).code).toBe(0);
    const before = (await rowsOf(admin(database), 'SELECT run_id::text AS run FROM demo_ops.migration_state'))[0];

    const result = await migrateWithStandIn(database, 'ok');
    expect(result.code, result.output).toBe(0);
    const saw = standInSaw(result.output);
    expect(saw.args).toEqual(['push', '--force']);
    expect(saw.guard).toBe('1');
    expect(saw.run).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    // At the moment of the push: the earlier success is already withdrawn, the
    // record carries the same run ID the push was handed, and another
    // connection (the migration's own) holds the lock.
    expect(saw.state).toEqual({ status: 'in_progress', run: saw.run, done: false, fp: false });
    expect(saw.locks).toBe(1);
    // Afterwards: complete, under that same run ID and no other.
    const after = (await rowsOf(admin(database), 'SELECT status, run_id::text AS run FROM demo_ops.migration_state'))[0];
    expect(after).toEqual({ status: 'complete', run: saw.run });
    expect(after.run).not.toBe(before.run);
    // And the lock is gone with the process.
    expect(await scalar(admin(database), "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).toBe(0);
  }, 300_000);

  it('a run ID supplied from outside is refused, and a schema push with no run is refused by the push itself', async () => {
    const database = await createDatabase('outside_run');
    expect((await migrate(database)).code).toBe(0);
    const done = (await rowsOf(admin(database), 'SELECT status, run_id::text AS run FROM demo_ops.migration_state'))[0];
    const supplied = await migrate(database, { DEMO_MIGRATION_RUN_ID: done.run });
    expect(supplied.code).toBe(1);
    expect(supplied.output).toMatch(/DEMO_MIGRATION_RUN_ID is already set/);
    const pushOnly = await runIn(layout, ['npm', 'run', 'db:push:demo', '--', '--force'], { ...migrationEnv(database), DEMO_MIGRATION_RUN_ID: done.run });
    expect(pushOnly.code).toBe(1);
    expect(pushOnly.output).toMatch(/DEMO_MIGRATION_RUN_ID is already set/);
    // The push run directly, with the old marker and no run ID.
    const bare = await runIn(layout, ['npx', 'drizzle-kit', 'push', '--force'], { ...migrationEnv(database), DEMO_MIGRATION_GUARD_PASSED: '1' });
    expect(bare.code).not.toBe(0);
    expect(bare.output).toMatch(/was not started by a migration run/);
    // None of those touched the record.
    expect((await rowsOf(admin(database), 'SELECT status, run_id::text AS run FROM demo_ops.migration_state'))[0]).toEqual(done);
  }, 300_000);

  it('two migrations cannot overlap on one database: the second does not start, changes nothing, and the first still finishes', async () => {
    const database = await createDatabase('overlap');
    expect((await migrate(database)).code).toBe(0);
    const result = await migrateWithStandIn(database, 'second');
    const saw = standInSaw(result.output);
    const second = JSON.parse(/^SECOND (.*)$/m.exec(result.output)![1]);
    expect(second.code).toBe(1);
    expect(second.output).toMatch(/another migration is running against this database/);
    expect(second.output).not.toMatch(/Demo pre-migration check passed|Demo migration complete/);
    // The first run was not disturbed: it finishes, under its own run ID.
    expect(result.code, result.output).toBe(0);
    expect((await rowsOf(admin(database), 'SELECT status, run_id::text AS run FROM demo_ops.migration_state'))[0]).toEqual({ status: 'complete', run: saw.run });

    // The same lock, directly: while one connection holds it, a run in this process does not start.
    const { runGuardedDemoMigration, takeDemoMigrationLock } = await import('../services/demoEnvironment');
    const pushes: string[] = [];
    await withClient(asMigration(database), async (holder) => {
      expect(await takeDemoMigrationLock((text) => holder.query(text) as any)).toBe(true);
      const blocked = await runGuardedDemoMigration(migrationEnv(database) as NodeJS.ProcessEnv, {
        pushArgs: [], push: async () => { pushes.push('ran'); return 0; },
      });
      expect(blocked).toEqual(['Demo environment: another migration is running against this database, so this one did not start']);
    });
    expect(pushes).toEqual([]);
    // Still complete: the blocked run withdrew nothing.
    expect(await scalar(admin(database), "SELECT count(*)::int AS n FROM demo_ops.migration_state WHERE status = 'complete'")).toBe(1);
    // A different database is not blocked by it.
    const other = await createDatabase('overlap_other');
    await withClient(asMigration(database), async (holder) => {
      expect(await takeDemoMigrationLock((text) => holder.query(text) as any)).toBe(true);
      expect(await runGuardedDemoMigration(migrationEnv(other) as NodeJS.ProcessEnv, { pushArgs: null })).toEqual([]);
    });
  }, 400_000);

  it('only the run that is recorded as in progress can record success', async () => {
    const database = await createDatabase('own_run');
    expect((await migrate(database)).code).toBe(0);
    const { runGuardedDemoMigration } = await import('../services/demoEnvironment');
    const { recordDemoMigrationComplete } = await import('../services/demoRuntimeGrants');
    const state = async () => (await rowsOf(admin(database), 'SELECT status, run_id::text AS run FROM demo_ops.migration_state'))[0];
    const env = migrationEnv(database) as NodeJS.ProcessEnv;

    // Inside one run: every other ID is refused; its own is accepted, once.
    const seen: Record<string, unknown> = {};
    const problems = await runGuardedDemoMigration(env, {
      pushArgs: [],
      push: async (pushEnv) => { seen.pushRun = pushEnv.DEMO_MIGRATION_RUN_ID; return 0; },
      finalize: async (query, runId) => {
        seen.finalRun = runId;
        seen.other = await recordDemoMigrationComplete(query, '00000000-0000-4000-8000-000000000000');
        seen.notAnId = await recordDemoMigrationComplete(query, "x' OR true --");
        seen.stillInProgress = (await state()).status;
        seen.own = await recordDemoMigrationComplete(query, runId);
        seen.ownAgain = await recordDemoMigrationComplete(query, runId);
        return [];
      },
    });
    expect(problems).toEqual([]);
    expect(seen).toMatchObject({ other: false, notAnId: false, stillInProgress: 'in_progress', own: true, ownAgain: false });
    expect(seen.pushRun).toBe(seen.finalRun);
    expect(await state()).toEqual({ status: 'complete', run: seen.finalRun });

    // A run that is overtaken during its schema push never reaches its last step.
    let reached = false;
    const overtaken = await runGuardedDemoMigration(env, {
      pushArgs: [],
      push: async () => {
        await withClient(asMigration(database), (client) => client.query('UPDATE demo_ops.migration_state SET run_id = gen_random_uuid()'));
        return 0;
      },
      finalize: async () => { reached = true; return []; },
    });
    // The run's own retry hold stays: it was overtaken, and nothing shows that what it started has stopped.
    expect(overtaken).toHaveLength(2);
    expect(overtaken[0]).toBe('Demo environment: another migration started while this one was running. This one is not complete');
    expect(overtaken[1]).toMatch(/retry hold for this run is still in place/);
    expect(reached).toBe(false);
    expect((await state()).status).toBe('in_progress');
    // A retry on this database is refused by the hold (exit 76) and changes nothing.
    const before = await state();
    const refusedRetry = await migrate(database);
    expect(refusedRetry.code, refusedRetry.output).toBe(76);
    expect(await state()).toEqual(before);

    // The packaged command, overtaken the same way, on a database of its own (a held database is discarded, not retried):
    // non-zero, not complete, and the application refuses.
    const stateOf = async (db: string) => (await rowsOf(admin(db), 'SELECT status, run_id::text AS run FROM demo_ops.migration_state'))[0];
    const overtakeDb = await createDatabase('own_run_overtake');
    expect((await migrate(overtakeDb)).code).toBe(0);
    const packaged = await migrateWithStandIn(overtakeDb, 'overtake');
    expect(packaged.code).toBe(1);
    expect(packaged.output).toMatch(/another migration started while this one was running/);
    expect(packaged.output).not.toMatch(/Demo migration complete/);
    const left = await stateOf(overtakeDb);
    expect(left.status).toBe('in_progress');
    expect(left.run).not.toBe(standInSaw(packaged.output).run);
    const started = await start(demoEnv(asRuntime(overtakeDb)));
    expect(started.healthy).toBe(false);
    expect(started.output).toMatch(/retry hold that has not been released/);

    // Its connection, and so its lock, lost during the push: it stops and records nothing.
    const lostDb = await createDatabase('own_run_lost');
    expect((await migrate(lostDb)).code).toBe(0);
    const lost = await migrateWithStandIn(lostDb, 'kill');
    // Diagnostic only (shown if the exit assertion fails): allowlisted fields from what this fixture already observes.
    // No stdout, stderr, SQL or error text is included. The stand-in does not record whether its termination
    // call ended any backend, so loss of the intended lock cannot be confirmed here and is reported as unknown.
    const diagnostic = await (async () => {
      let sawLocks: number | string = 'not observed';
      let sawStatus = 'not observed';
      try {
        const saw = standInSaw(lost.output);
        if (typeof saw.locks === 'number') sawLocks = saw.locks;
        if (typeof saw.state?.status === 'string') sawStatus = saw.state.status;
      } catch { /* the stand-in line was missing: reported as not observed */ }
      let after = 'not observed';
      try { after = String((await stateOf(lostDb)).status); } catch { /* reported as not observed */ }
      return JSON.stringify({
        exitCode: typeof lost.code === 'number' ? lost.code : 'none',
        lockLossConfirmed: 'unknown',
        otherAdvisoryLocksSeenBeforeKill: sawLocks,
        recordStatusBeforeKill: sawStatus,
        recordStatusAfter: after,
        retryHoldOpen: 'not observed at this point',
      });
    })();
    expect([1, 75], diagnostic).toContain(lost.code);
    expect(lost.output).toMatch(/could not be completed|lost its hold/);
    expect(lost.output).not.toMatch(/Demo migration complete/);
    expect((await stateOf(lostDb)).status).toBe('in_progress');
    // Neither database can be retried; a fresh database migrates cleanly.
    expect((await migrate(lostDb)).code).toBe(76);
    const cleanDb = await createDatabase('own_run_clean');
    expect((await migrate(cleanDb)).code).toBe(0);
    expect((await stateOf(cleanDb)).status).toBe('complete');
  }, 600_000);

  it('the earlier success is withdrawn before any statement that creates or changes anything, the demo-only tables included', async () => {
    const database = await createDatabase('order');
    expect((await migrate(database)).code).toBe(0);
    // Every schema-changing statement in this database now notes, as it starts, what the record says.
    await withClient(admin(database), async (client) => {
      await client.query('CREATE SCHEMA ddl_probe');
      await client.query('CREATE TABLE ddl_probe.seen (n serial, tag text, status text)');
      await client.query('GRANT USAGE ON SCHEMA ddl_probe TO PUBLIC');
      await client.query('GRANT INSERT ON ddl_probe.seen TO PUBLIC');
      await client.query('GRANT USAGE ON SEQUENCE ddl_probe.seen_n_seq TO PUBLIC');
      await client.query(`CREATE FUNCTION ddl_probe.note() RETURNS event_trigger LANGUAGE plpgsql AS $$
        DECLARE recorded text;
        BEGIN
          IF to_regclass('demo_ops.migration_state') IS NOT NULL THEN
            EXECUTE 'SELECT status FROM demo_ops.migration_state' INTO recorded;
          END IF;
          INSERT INTO ddl_probe.seen (tag, status) VALUES (tg_tag, recorded);
        END $$`);
      await client.query('CREATE EVENT TRIGGER ddl_probe_start ON ddl_command_start EXECUTE FUNCTION ddl_probe.note()');
    });
    try {
      expect(await scalar(admin(database), "SELECT count(*)::int AS n FROM demo_ops.migration_state WHERE status = 'complete'")).toBe(1);
      const result = await migrate(database);
      expect(result.code, result.output).toBe(0);
      const seen = await rowsOf(admin(database), 'SELECT tag, status, count(*)::int AS n FROM ddl_probe.seen GROUP BY 1, 2');
      const total = seen.reduce((sum, row) => sum + row.n, 0);
      expect(total).toBeGreaterThan(10);
      // The demo-only tables' own statements were among them.
      expect(seen.some((row) => row.tag === 'CREATE SCHEMA')).toBe(true);
      expect(seen.some((row) => row.tag === 'CREATE TABLE')).toBe(true);
      // The only statements that started while the record still said complete are the retry hold's own
      // (schema, table, index: recorded before anything else is changed). Every other one started after the withdrawal.
      const early = seen.filter((row) => row.status !== 'in_progress').map((row) => `${row.tag}:${row.status}:${row.n}`).sort();
      expect(early).toEqual(['CREATE INDEX:complete:1', 'CREATE SCHEMA:complete:1', 'CREATE TABLE:complete:1']);
      expect(await scalar(admin(database), "SELECT count(*)::int AS n FROM demo_ops.migration_state WHERE status = 'complete'")).toBe(1);
    } finally {
      await withClient(admin(database), (client) => client.query('DROP EVENT TRIGGER IF EXISTS ddl_probe_start'));
    }

    // The same order, statement by statement.
    const { markDemoMigrationStarted } = await import('../services/demoEnvironment');
    const sent: string[] = [];
    await markDemoMigrationStarted(async (text) => {
      sent.push(text.trim().split(/\s+/).slice(0, 2).join(' '));
      return { rows: [{ present: true }] };
    }, '11111111-1111-4111-8111-111111111111');
    expect(sent[0]).toBe('SELECT to_regclass(\'demo_ops.migration_state\')');
    expect(sent[1]).toBe('UPDATE demo_ops.migration_state');
    expect(sent.slice(2).every((statement) => /^(CREATE|INSERT) /.test(statement))).toBe(true);
    await expect(markDemoMigrationStarted(async () => ({ rows: [] }), 'not-a-run-id')).rejects.toThrow(/no valid run ID/);
  }, 400_000);

  it('a failure at each later phase leaves the migration unfinished; the application refuses until a clean retry', async () => {
    let database = await createDatabase('marker');
    const runtimeEnv = () => demoEnv(asRuntime(database));
    const state = async () => (await rowsOf(admin(database), 'SELECT status, fingerprint IS NOT NULL AS fp, catalog_digest IS NOT NULL AS dg, completed_at IS NOT NULL AS done, run_id::text AS run FROM demo_ops.migration_state'))[0];
    const asOwner = (sql: string) => withClient(asMigration(database), (client) => client.query(sql));
    const refused = async (pattern: RegExp, label: string) => {
      const started = await start(runtimeEnv());
      expect(started.healthy, label).toBe(false);
      expect(started.exitCode, `${label}: ${started.output}`).toBe(1);
      expect(started.output, label).toMatch(pattern);
    };
    const unfinished = async (result: { code: number | null; output: string }, label: string) => {
      expect(result.code, `${label}: ${result.output}`).toBe(1);
      expect(result.output, label).not.toMatch(/Demo migration complete/);
      expect(await state(), label).toMatchObject({ status: 'in_progress', fp: false, dg: false, done: false });
      await refused(/retry hold that has not been released/, label);
      // The hold is what stops a retry on this database (exit 76); it is discarded, not retried.
      const retry = await migrate(database);
      expect(retry.code, `${label}: ${retry.output}`).toBe(76);
    };
    const freshDatabase = async (label: string) => {
      database = await createDatabase(label);
      expect((await migrate(database)).code).toBe(0);
      return state();
    };

    // A finished migration: recorded complete, and the application starts.
    expect((await migrate(database)).code).toBe(0);
    const first = await state();
    expect(first).toMatchObject({ status: 'complete', fp: true, dg: true, done: true });
    expect((await start(runtimeEnv())).healthy).toBe(true);

    // A refusal BEFORE anything is changed leaves the record as it was: nothing was touched.
    const early = await migrate(database, { DEMO_RUNTIME_DATABASE_ROLE: `missing_${RUN_ID}` });
    expect(early.code).toBe(1);
    expect(early.output).toMatch(/does not exist/);
    expect(await state()).toEqual(first);

    // 1. The schema push fails.
    const brokenPush = await migrateWithStandIn(database, 'fail');
    expect(brokenPush.output).toMatch(/Demo pre-migration check passed/);
    expect(brokenPush.output).toMatch(/schema push failed \(stand-in\)/);
    expect(brokenPush.output).toMatch(/the schema push failed \(exit 7\)/);
    await unfinished(brokenPush, 'push failed');
    expect((await state()).run).not.toBe(first.run);

    // 2. A required reference-data step fails after the push succeeded (on a fresh database: the last one is held).
    // Outside the migration that error is logged and passed over; here it stops the run.
    await freshDatabase('marker_seed');
    await asOwner("DELETE FROM icd10_codes WHERE id = (SELECT min(id) FROM icd10_codes)");
    await asOwner(`CREATE FUNCTION public.refuse_rows() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic seed failure'; END $$`);
    await asOwner('CREATE TRIGGER refuse_rows BEFORE INSERT ON icd10_codes FOR EACH ROW EXECUTE FUNCTION public.refuse_rows()');
    const brokenSeed = await migrate(database);
    expect(brokenSeed.output).toMatch(/A required schema statement or reference data step failed \(database error P0001\)/);
    expect(brokenSeed.output).not.toMatch(/synthetic seed failure[\s\S]*Demo migration complete/);
    await unfinished(brokenSeed, 'seed failed');
    await asOwner('DROP TRIGGER refuse_rows ON icd10_codes');
    await asOwner('DROP FUNCTION public.refuse_rows()');

    // 3. It stops at the read-back: everything ran, but what was verified is not right
    //    (a table the access list does not know). Nothing is recorded as complete.
    await freshDatabase('marker_verify');
    await asOwner('CREATE TABLE demo_ops.not_in_the_list (id int)');
    const brokenVerify = await migrate(database);
    expect(brokenVerify.output).toMatch(/After the migration: table demo_ops\.not_in_the_list exists but is not in the application's access list/);
    await unfinished(brokenVerify, 'read-back failed');
    await asOwner('DROP TABLE demo_ops.not_in_the_list');

    // 4. A fresh database migrates cleanly: complete, and the application starts.
    const again = await freshDatabase('marker_clean');
    expect(again).toMatchObject({ status: 'complete', fp: true, dg: true, done: true });
    expect(again.run).not.toBe(first.run);
    expect((await start(runtimeEnv())).healthy).toBe(true);

    // 5. The guarded push on its own withdraws the success, never restores it, and leaves its hold.
    const pushOnly = await runIn(layout, ['npm', 'run', 'db:push:demo', '--', '--force'], migrationEnv(database));
    expect(pushOnly.code, pushOnly.output).toBe(1);
    expect(pushOnly.output).toMatch(/retry hold for this run is still in place/);
    expect(await state()).toMatchObject({ status: 'in_progress', fp: false, done: false });
    await refused(/retry hold that has not been released/, 'push only');
    expect((await migrate(database)).code).toBe(76);

    // 6. A record that says complete is still not enough if it is for another build's
    //    expectations, or if tables or columns changed after it was written.
    await freshDatabase('marker_proof');

    await asOwner("UPDATE demo_ops.migration_state SET fingerprint = repeat('0', 64)");
    await refused(/was not the one this build expects/, 'other fingerprint');
    expect((await migrate(database)).code).toBe(0);
    await asOwner('ALTER TABLE patients ADD COLUMN added_after_the_fact text');
    await refused(/tables or columns have changed since the last finished migration/, 'changed after completion');
    await asOwner('ALTER TABLE patients DROP COLUMN added_after_the_fact');
    expect((await start(runtimeEnv())).healthy).toBe(true);
    // No record at all (the table emptied, then dropped).
    await asOwner('DELETE FROM demo_ops.migration_state');
    await refused(/no migration has been recorded/, 'no record');
    await asOwner('DROP TABLE demo_ops.migration_state');
    await refused(/required table demo_ops\.migration_state is missing/, 'no record table');
    expect((await migrate(database)).code).toBe(0);
    expect((await start(runtimeEnv())).healthy).toBe(true);
  }, 1_500_000);

  it('the read-back names expected tables and columns that are not there', async () => {
    const database = await createDatabase('expected_schema');
    expect((await migrate(database)).code).toBe(0);
    const { demoExpectedSchemaProblems } = await import('../services/demoRuntimeGrants');
    const problems = (url: string) => withClient(url, (client) => demoExpectedSchemaProblems((text) => client.query(text) as any));
    expect(await problems(asMigration(database))).toEqual([]);
    await withClient(asMigration(database), async (client) => {
      await client.query('ALTER TABLE patients DROP COLUMN deleted_at');
      await client.query('DROP TABLE payer_crosswalk CASCADE');
    });
    const found = await problems(asMigration(database));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/the expected schema is not all there \(2 missing: column patients\.deleted_at, table payer_crosswalk\)/);
  }, 300_000);

  it('the migration refuses, changing and granting nothing, in each of these cases', async () => {
    const database = await createDatabase('refusals');
    // Schema present, migration never finished: a finished migration whose record is put back to "in progress".
    // The earlier run's own hold is released, so the refusals below are reached; an open hold would refuse first.
    expect((await migrate(database)).code).toBe(0);
    await withClient(admin(database), (client) => client.query(
      "UPDATE demo_ops.migration_state SET status = 'in_progress', fingerprint = NULL, catalog_digest = NULL, completed_at = NULL"));
    const record = async () => (await rowsOf(admin(database), 'SELECT status, run_id::text AS run FROM demo_ops.migration_state'))[0];
    const before = await record();
    expect(before.status).toBe('in_progress');
    await withClient(ADMIN_URL, async (client) => {
      await client.query(`CREATE ROLE split_super_${RUN_ID} LOGIN SUPERUSER`);
      await client.query(`CREATE ROLE split_member_${RUN_ID} LOGIN IN ROLE ${MIGRATION_ROLE}`);
      await client.query(`CREATE ROLE split_nologin_${RUN_ID} NOLOGIN`);
    });
    try {
      const cases: Array<[string, Record<string, string>, RegExp]> = [
        ['a run ID supplied from outside', { DEMO_MIGRATION_RUN_ID: before.run }, /DEMO_MIGRATION_RUN_ID is already set/],
        ['outside the demo environment', { DEMO_ENVIRONMENT: 'false' }, /demo environment only/],
        ['another host named', { DEMO_DATABASE_HOST: 'some-other-host.example.test' }, /does not point at the host named by DEMO_DATABASE_HOST/],
        ['a second connection string', { DIRECT_URL: urlAs(MIGRATION_ROLE, MAIN_DB) }, /DIRECT_URL/],
        ['no runtime login named', { DEMO_RUNTIME_DATABASE_ROLE: '' }, /DEMO_RUNTIME_DATABASE_ROLE must name/],
        ['a name that is not a plain role name', { DEMO_RUNTIME_DATABASE_ROLE: 'app"; DROP TABLE patients; --' }, /DEMO_RUNTIME_DATABASE_ROLE must name/],
        ['the runtime login does not exist', { DEMO_RUNTIME_DATABASE_ROLE: `missing_${RUN_ID}` }, /does not exist/],
        ['the runtime login is the migration login', { DEMO_RUNTIME_DATABASE_ROLE: MIGRATION_ROLE }, /connected as the application login/],
        ['the runtime login is a superuser', { DEMO_RUNTIME_DATABASE_ROLE: `split_super_${RUN_ID}` }, /elevated attribute/],
        ['the runtime login is a member of the migration login', { DEMO_RUNTIME_DATABASE_ROLE: `split_member_${RUN_ID}` }, /member of the migration login/],
        ['the runtime login cannot log in', { DEMO_RUNTIME_DATABASE_ROLE: `split_nologin_${RUN_ID}` }, /cannot log in/],
        ['connected with a login that cannot create', { DATABASE_URL: urlAs(OTHER_ROLE, database) }, /could not be completed|could not be checked|cannot create/],
      ];
      // What a refusal must leave alone, read right before each refused command (setup already seeded data and grants).
      const snapshot = async () => ({
        grants: await runtimeHolds(database),
        insurances: await scalar(admin(database), 'SELECT count(*)::int AS n FROM insurances'),
        holds: await rowsOf(admin(database), 'SELECT run_id::text AS run, state FROM demo_ops.migration_holds ORDER BY run_id'),
        record: await record(),
      });
      for (const [name, env, pattern] of cases) {
        const unchanged = await snapshot();
        const result = await migrate(database, env);
        expect(result.code, `${name}: ${result.output}`).toBe(1);
        expect(result.output, name).toMatch(pattern);
        expect(result.output, name).not.toMatch(/Demo migration complete|Demo pre-migration check passed/);
        // Refused before anything was changed: grants, data, holds and the record are exactly as they were.
        expect(await snapshot(), name).toEqual(unchanged);
        expect(await record(), name).toEqual(before);
        // No connection string, password or statement in what it prints.
        expect(result.output, name).not.toContain(ROLE_PASSWORD);
        expect(result.output, name).not.toMatch(/postgres(ql)?:\/\//);
      }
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
