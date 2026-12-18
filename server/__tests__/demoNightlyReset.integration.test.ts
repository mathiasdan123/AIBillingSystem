/**
 * The nightly demo reset against a real, disposable Postgres.
 *
 * Real here: the full schema, the real seeding routine (ensureDemoPractice),
 * storage, PHI encryption, the reset service and its locks and transaction.
 * Replaced: only the logger and the database handle (pointed at the scratch
 * database this file creates and drops). Synthetic rows only.
 *
 * Self-skips unless DEMO_STARTUP_DATABASE_URL is set (an administrative
 * connection to a local Postgres; the same variable the start-up suite uses).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Client, Pool } from 'pg';

const ADMIN_URL = process.env.DEMO_STARTUP_DATABASE_URL ?? '';
const run = ADMIN_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DB_NAME = `demo_reset_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const dbUrl = () => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB_NAME}`;
  return url.toString();
};

if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../db', async () => {
  const url = process.env.DEMO_RESET_TEST_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: async () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url, max: 12 });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: async () => pool };
});

type Reset = typeof import('../services/demoReset');
type Guard = typeof import('../services/demoEnvironment');

run('nightly demo reset (real Postgres)', () => {
  let pool: Pool;
  let reset: Reset;
  let guard: Guard;
  let ensureDemoPractice: () => Promise<{ id: number }>;
  let host = '';
  let baseline: Record<string, number> = {};
  let baselineFingerprint = '';

  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const one = async (text: string, params: unknown[] = []) => (await q(text, params))[0];

  /** A complete, valid demo configuration for this scratch database. */
  const demoEnv = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    NODE_ENV: 'production',
    DEMO_ENVIRONMENT: 'true',
    DEMO_DATABASE_HOST: host,
    DATABASE_URL: dbUrl(),
    APP_URL: 'https://demo.therapybillai.com',
    ALLOWED_ORIGINS: 'https://demo.therapybillai.com',
    AI_PROVIDER: 'bedrock',
    ...overrides,
  });
  // Each call without an explicit time is a new night: 03:05 Eastern (EST) on
  // the next date, starting 11 January 2027. Explicit dates in the tests are
  // in March or later, so the two never meet.
  let nights = 0;
  const nextNight = () => new Date(Date.UTC(2027, 0, 11 + nights++, 8, 5, 0));
  const runReset = (options: Parameters<Reset['runNightlyDemoReset']>[0] = {}) =>
    reset.runNightlyDemoReset({ env: demoEnv(), now: options.now ?? nextNight(), ...options });
  /** Row counts without the two tables that only ever grow. */
  const norm = (c: Record<string, number>) => ({ ...c, audit_log: 0 });

  const allTables = async () =>
    (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1")).map((r) => r.t as string);
  /** Row count of every table. */
  const counts = async () => {
    const out: Record<string, number> = {};
    for (const table of await allTables()) out[table] = (await one(`SELECT count(*)::int AS n FROM "${table}"`)).n;
    return out;
  };
  /** What the seeded practice looks like, without ids or dates. */
  const fingerprint = async () => {
    const practice = await q('SELECT name, is_demo, sandbox_mode, npi FROM practices ORDER BY id');
    const patients = await q('SELECT first_name, last_name FROM patients ORDER BY last_name, first_name');
    const claims = await q('SELECT status, total_amount::text AS total FROM claims ORDER BY total_amount, status');
    const users = await q('SELECT lower(email) AS email, first_name, last_name, role, mfa_enabled, (practice_id IS NOT NULL) AS bound FROM users ORDER BY 1');
    return JSON.stringify({ practice, patients: patients.length, claims, users });
  };
  /** Copy one row of a table, changing some columns. Returns the new id. */
  const cloneRow = async (table: string, sourceId: number | string, changes: Record<string, unknown> = {}) => {
    const columns = (
      await q(
        "SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name <> 'id' AND is_generated = 'NEVER' ORDER BY ordinal_position",
        [table],
      )
    ).map((r) => r.c as string);
    const params: unknown[] = [sourceId];
    const select = columns.map((column) => {
      if (!(column in changes)) return `"${column}"`;
      params.push(changes[column]);
      return `$${params.length}`;
    });
    const row = await one(
      `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) SELECT ${select.join(', ')} FROM "${table}" WHERE id = $1 RETURNING id`,
      params,
    );
    return row.id;
  };
  const demoPracticeId = async () => (await one('SELECT id FROM practices WHERE is_demo IS TRUE ORDER BY id LIMIT 1')).id as number;

  /** What a demo sign-in leaves: the three sign-in accounts, bound to the practice. */
  const createSignInAccounts = async (practiceId: number) => {
    for (const [index, account] of reset.DEMO_SIGN_IN_ACCOUNTS.entries()) {
      await pool.query(
        `INSERT INTO users (id, email, first_name, last_name, role, practice_id, password_hash)
         VALUES ($1, $2, $3, $4, $5, $6, 'synthetic-hash') ON CONFLICT (id) DO NOTHING`,
        [`demo-sign-in-${index}`, account.email, account.firstName, account.lastName, account.role, practiceId],
      );
    }
  };

  /** Everything a night's worth of visitors might leave behind. */
  const addVisitorData = async () => {
    const practiceId = await demoPracticeId();
    const patient = await one('SELECT id FROM patients WHERE practice_id = $1 ORDER BY id LIMIT 1', [practiceId]);
    const visitorPatient = await cloneRow('patients', patient.id, { first_name: 'Visitor', last_name: 'Entered' });
    const appointment = await one('SELECT id FROM appointments WHERE practice_id = $1 ORDER BY id LIMIT 1', [practiceId]);
    await cloneRow('appointments', appointment.id, { patient_id: visitorPatient });
    await cloneRow('appointments', appointment.id, { practice_id: null }); // a working record with no practice
    // an invited colleague and their browser session
    await pool.query(
      "INSERT INTO users (id, email, first_name, last_name, role, practice_id, password_hash) VALUES ('visitor-invited', 'colleague@synthetic.test', 'Invited', 'Colleague', 'therapist', $1, 'synthetic-hash') ON CONFLICT (id) DO NOTHING",
      [practiceId],
    );
    await pool.query("INSERT INTO users (id, email, role) VALUES ('visitor-no-practice', 'stray@synthetic.test', 'therapist') ON CONFLICT (id) DO NOTHING");
    await pool.query(
      `INSERT INTO sessions (sid, sess, expire) VALUES
         ('live-session', '{"passport":{"user":{"claims":{"sub":"demo-sign-in-0"}}}}', NOW() + interval '1 day'),
         ('visitor-session', '{"passport":{"user":{"claims":{"sub":"visitor-invited"}}}}', NOW() + interval '1 day'),
         ('expired-session', '{}', NOW() - interval '1 day')
       ON CONFLICT (sid) DO NOTHING`,
    );
    // changes made to the kept rows themselves
    await pool.query("UPDATE practices SET name = 'Renamed By A Visitor' WHERE id = $1", [practiceId]);
    await pool.query(
      "UPDATE users SET first_name = 'Changed', last_name = 'ByVisitor', mfa_enabled = true, mfa_secret = '{\"secret\":\"visitor\"}', failed_login_attempts = 9, lockout_until = NOW() + interval '1 day', role = 'therapist' WHERE id = 'demo-sign-in-0'",
    );
    return { practiceId, visitorPatient };
  };

  beforeAll(async () => {
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    await admin.end();
    host = new URL(ADMIN_URL).hostname.toLowerCase();

    const out = mkdtempSync(path.join(tmpdir(), 'demo-reset-schema-'));
    execFileSync('npx', ['drizzle-kit', 'generate', '--dialect', 'postgresql', '--schema', 'shared/schema.ts', '--out', out], {
      cwd: REPO_ROOT, stdio: 'pipe', timeout: 180_000,
    });
    const sqlFile = readdirSync(out).find((file) => file.endsWith('.sql'));
    if (!sqlFile) throw new Error('no schema SQL generated');
    const setup = new Client({ connectionString: dbUrl() });
    await setup.connect();
    for (const statement of readFileSync(path.join(out, sqlFile), 'utf8').split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean)) {
      await setup.query(statement);
    }
    // Reference data that must survive every reset.
    await setup.query("INSERT INTO cpt_codes (code, description, category) VALUES ('97530', 'Synthetic reference row', 'synthetic') ON CONFLICT DO NOTHING");
    // The ledger, created the way the demo pre-migration check creates it.
    await (await import('../services/demoEnvironment')).provisionDemoResetLedger((text) => setup.query(text));
    await (await import('../services/demoEnvironment')).provisionDemoAiUsage((text) => setup.query(text));
    await setup.end();

    process.env.DEMO_RESET_TEST_DATABASE_URL = dbUrl();
    pool = (await import('../db') as any).pool;
    reset = await import('../services/demoReset');
    guard = await import('../services/demoEnvironment');
    ensureDemoPractice = (await import('../services/demoPractice')).ensureDemoPractice as any;

    // The seeded state every later test is compared with.
    const practice = await ensureDemoPractice();
    await createSignInAccounts(practice.id);
    baseline = await counts();
    baselineFingerprint = await fingerprint();
  }, 300_000);

  afterAll(async () => {
    await reset?.closeDemoGatePool().catch(() => {});
    await pool?.end().catch(() => {});
    delete process.env.DEMO_RESET_TEST_DATABASE_URL;
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  describe('inventory', () => {
    it('every table is either removed from, in order, or on the kept list: none is missing and none is in both', async () => {
      const tables = await allTables();
      const stepTables = reset.NIGHTLY_RESET_STEPS.map((step) => step.table);
      expect(new Set(stepTables).size).toBe(stepTables.length);
      expect([...stepTables, ...reset.NIGHTLY_RESET_KEPT_TABLES].sort()).toEqual(tables);
      expect(stepTables.slice(-2)).toEqual(['users', 'practices']);
    });

    it('order is safe for every foreign key in the schema: a referencing table is emptied before the table it points at', async () => {
      const fks = await q(
        `SELECT cl.relname AS child, pr.relname AS parent, con.confdeltype AS rule
           FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class pr ON pr.oid = con.confrelid
          WHERE con.contype = 'f' AND cl.relnamespace = 'public'::regnamespace`,
      );
      expect(fks.length).toBeGreaterThan(250);
      const position = new Map(reset.NIGHTLY_RESET_STEPS.map((step, index) => [step.table, index]));
      const kept = new Set(reset.NIGHTLY_RESET_KEPT_TABLES);
      for (const fk of fks) {
        if (fk.child === fk.parent) continue;
        if (kept.has(fk.parent)) continue; // points at reference data, which stays
        // A kept table must not point at a table that is emptied.
        expect(kept.has(fk.child), `${fk.child} is kept but references ${fk.parent}`).toBe(false);
        expect(position.get(fk.child)!, `${fk.child} -> ${fk.parent}`).toBeLessThan(position.get(fk.parent)!);
      }
    });

    it('every step reaches rows only through the demo practices, except four tables that hold no practice data', () => {
      const unscoped = reset.NIGHTLY_RESET_STEPS.filter((step) => !/is_demo IS TRUE/.test(step.where)).map((step) => `${step.table}: ${step.where}`);
      expect(unscoped.sort()).toEqual(['mcp_oauth_state: TRUE', 'payer_search_cache: TRUE', 'sessions: TRUE', 'webhook_events: TRUE']);
      expect(reset.NIGHTLY_RESET_STEPS.find((step) => step.table === 'practices')!.where).toBe('is_demo IS TRUE');
    });

    it('the scoped admin reset is the same 59 statements, in the same order, as before it was moved', () => {
      let before = '';
      try {
        before = execFileSync('git', ['show', 'origin/main:server/routes/admin.ts'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        // no such ref in this checkout: only the count is checked
      }
      const original = [...before.matchAll(/await run\('([a-z_]+)', sql`(.*?)`\);/g)].map((m) => ({ table: m[1], text: m[2].replace(/\$\{practiceId\}/g, '?') }));
      const now = reset.SCOPED_RESET_STEPS.map((step) => {
        const chunks = (step.build(4242) as any).queryChunks as any[];
        return { table: step.table, text: chunks.map((chunk) => (typeof chunk === 'number' ? '?' : (chunk.value ?? []).join(''))).join('') };
      });
      if (original.length > 0) expect(now).toEqual(original); // origin/main no longer has them once this is merged
      expect(now).toHaveLength(59);
    });
  });

  describe('a completed reset', () => {
    it('removes what visitors left, keeps reference data and the sign-in accounts, and returns the seeded state', async () => {
      const { practiceId: oldPracticeId, visitorPatient } = await addVisitorData();
      await pool.query("INSERT INTO audit_log (event_type, event_category, resource_type, practice_id, details) VALUES ('view', 'synthetic', 'synthetic', $1, '{}')", [oldPracticeId]).catch(() => {});
      const auditBefore = (await one('SELECT count(*)::int AS n FROM audit_log')).n;
      expect(await fingerprint()).not.toBe(baselineFingerprint);

      const result = await runReset();

      expect(result).toMatchObject({ outcome: 'completed', reason: null, accountsKept: 3, removedByThisCall: true });
      expect(result.removedTotal).toBeGreaterThan(20);
      expect(result.removed).toMatchObject({ practices: 1, sessions: 3 });
      expect(result.removed.users).toBe(3); // the invited colleague, the stray account, the seeded therapist
      expect(result.removed.patients).toBeGreaterThan(1);

      // Visitor rows are gone.
      expect(await q('SELECT 1 FROM patients WHERE id = $1 OR last_name = $2', [visitorPatient, 'Entered'])).toEqual([]);
      expect(await q("SELECT 1 FROM users WHERE id IN ('visitor-invited', 'visitor-no-practice')")).toEqual([]);
      expect(await q('SELECT 1 FROM sessions')).toEqual([]);
      expect(await q('SELECT 1 FROM appointments WHERE practice_id IS NULL')).toEqual([]);
      expect(await q('SELECT 1 FROM practices WHERE id = $1', [oldPracticeId])).toEqual([]);

      // One practice, the seeded one, new.
      const practices = await q('SELECT id, name, is_demo FROM practices');
      expect(practices).toHaveLength(1);
      expect(practices[0]).toMatchObject({ id: result.practiceId, is_demo: true });
      expect(practices[0].id).not.toBe(oldPracticeId);

      // Sign-in accounts: same rows, baseline back, visitor changes cleared, bound to the new practice.
      const account = await one("SELECT * FROM users WHERE id = 'demo-sign-in-0'");
      expect(account).toMatchObject({
        email: 'demo@therapybill.com', first_name: 'Demo', last_name: 'Admin', role: 'admin',
        mfa_enabled: false, mfa_secret: null, mfa_backup_codes: null, failed_login_attempts: 0, lockout_until: null,
        password_reset_token: null, sso_provider: null, last_login_at: null, practice_id: result.practiceId,
      });
      // The password is the one demo sign-in creates the account with, not whatever was there.
      const { verifyPassword } = await import('../services/passwordService');
      const { DEMO_ACCOUNTS } = await import('../services/demoAccounts');
      for (const row of await q('SELECT email, password_hash FROM users WHERE email = ANY($1::text[])', [reset.DEMO_SIGN_IN_ACCOUNTS.map((a) => a.email)])) {
        expect(row.password_hash).not.toBe('synthetic-hash');
        expect(await verifyPassword(DEMO_ACCOUNTS[row.email].password, row.password_hash)).toBe(true);
      }

      // Kept tables untouched.
      expect((await one("SELECT count(*)::int AS n FROM cpt_codes WHERE description = 'Synthetic reference row'")).n).toBe(1);
      expect((await one('SELECT count(*)::int AS n FROM audit_log')).n).toBe(auditBefore);

      // The ledger has this date, completed, written with the removal.
      expect(await one('SELECT status, removed_rows, seeded_practice_ref, completed_at IS NOT NULL AS done FROM demo_ops.reset_runs WHERE reset_date = $1::date', [result.resetDate]))
        .toEqual({ status: 'completed', removed_rows: result.removedTotal, seeded_practice_ref: result.practiceId, done: true });

      // Same data as a first seed: every table's row count and the practice's contents.
      expect(norm(await counts())).toEqual(norm(baseline));
      expect(await fingerprint()).toBe(baselineFingerprint);

      // The start-up guard is satisfied by what is left.
      await expect(guard.assertDemoDatabase((text) => pool.query(text))).resolves.toBeUndefined();
    }, 240_000);

    it('is repeatable night after night: each new date completes and ends in the same seeded state', async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt === 1) await addVisitorData();
        const result = await runReset();
        expect(result.outcome, result.reason ?? '').toBe('completed');
        expect(norm(await counts())).toEqual(norm(baseline));
        expect(await fingerprint()).toBe(baselineFingerprint);
      }
    }, 240_000);

    it('a second demo practice is removed with the first; exactly one is left', async () => {
      const extra = await cloneRow('practices', await demoPracticeId(), { name: 'Second Demo Practice', npi: '0000000077' });
      const patient = await one('SELECT id FROM patients ORDER BY id LIMIT 1');
      await cloneRow('patients', patient.id, { practice_id: extra, last_name: 'InSecondPractice' });

      const result = await runReset();

      expect(result.outcome, result.reason ?? '').toBe('completed');
      expect(result.removed.practices).toBe(2);
      expect((await one('SELECT count(*)::int AS n FROM practices')).n).toBe(1);
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);
  });

  describe('at most once per Eastern calendar date', () => {
    it('a second call on the same date removes nothing, even with new visitor data and even inside the window', async () => {
      const night = nextNight();
      expect((await runReset({ now: night })).outcome).toBe('completed');
      const { visitorPatient } = await addVisitorData();
      const before = await counts();

      for (const minutes of [1, 30, 84]) {
        const again = await runReset({ now: new Date(night.getTime() + minutes * 60_000) });
        expect(again).toMatchObject({ outcome: 'already_completed', removedByThisCall: false, removedTotal: 0, removed: {} });
      }
      expect(await counts()).toEqual(before);
      expect((await one('SELECT count(*)::int AS n FROM patients WHERE id = $1', [visitorPatient])).n).toBe(1);
      expect((await one('SELECT count(*)::int AS n FROM demo_ops.reset_runs WHERE reset_date = $1::date', [night.toISOString().slice(0, 10)])).n).toBe(1);

      // The next date is a new reset.
      expect((await runReset()).outcome).toBe('completed');
    }, 240_000);

    it('five tasks at once: exactly one removes the data; the others find it recorded; one clean seeded state', async () => {
      await addVisitorData();
      const night = nextNight();
      const results = await Promise.all(Array.from({ length: 5 }, () => runReset({ now: night })));
      expect(results.map((r) => r.outcome).sort()).toEqual(['already_completed', 'already_completed', 'already_completed', 'already_completed', 'completed']);
      expect(results.filter((r) => r.removedByThisCall)).toHaveLength(1);
      for (const other of results.filter((r) => r.outcome !== 'completed')) {
        expect(other).toMatchObject({ removedTotal: 0, removed: {}, practiceId: null });
      }
      expect(norm(await counts())).toEqual(norm(baseline));
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    it('a task restarted after the reset, the same morning, does not reset again', async () => {
      const night = nextNight();
      expect((await runReset({ now: night })).outcome).toBe('completed');
      await addVisitorData();
      const before = await counts();
      // A "restart" has no memory: only the ledger says it was done.
      const afterRestart = await runReset({ now: new Date(night.getTime() + 10 * 60_000) });
      expect(afterRestart.outcome).toBe('already_completed');
      expect(await counts()).toEqual(before);
      expect((await runReset()).outcome).toBe('completed');
    }, 240_000);

    it('the date is the Eastern date, on both clock-change days and in summer', async () => {
      // [instant, Eastern date, expected]
      const cases: Array<[string, string, string]> = [
        ['2027-03-14T07:10:00Z', '2027-03-14', 'completed'], // 03:10 EDT on the day clocks go forward
        ['2027-03-14T08:10:00Z', '2027-03-14', 'already_completed'], // 04:10 EDT, same date
        ['2027-07-01T07:05:00Z', '2027-07-01', 'completed'], // 03:05 EDT
        ['2027-07-02T03:30:00Z', '2027-07-01', 'already_completed'], // 23:30 EDT is still 1 July in the east, 2 July in UTC
        ['2027-11-07T05:30:00Z', '2027-11-07', 'missed_window'], // 01:30 EDT, the first pass of the repeated hour: 6 Nov has no record
        ['2027-11-07T06:30:00Z', '2027-11-07', 'missed_window'], // 01:30 EST, the second pass
        ['2027-11-07T08:10:00Z', '2027-11-07', 'completed'], // 03:10 EST on the day clocks go back
      ];
      for (const [instant, date, expected] of cases) {
        const result = await runReset({ now: new Date(instant) });
        expect(result.outcome, `${instant}: ${result.reason}`).toBe(expected);
        if (expected !== 'missed_window') expect(result.resetDate).toBe(date);
      }
      expect((await q("SELECT to_char(reset_date, 'YYYY-MM-DD') AS d FROM demo_ops.reset_runs WHERE reset_date >= '2027-03-01' ORDER BY 1")).map((r) => r.d))
        .toEqual(['2027-03-14', '2027-07-01', '2027-11-07']);
    }, 240_000);
  });

  describe('the catch-up window: 03:00:00 to 03:14:59 Eastern, by the database clock', () => {
    const emptyLedger = async () => {
      const saved = await q('SELECT * FROM demo_ops.reset_runs ORDER BY id');
      await pool.query('TRUNCATE demo_ops.reset_runs');
      return async () => {
        await pool.query('TRUNCATE demo_ops.reset_runs');
        for (const row of saved) {
          await pool.query(
            'INSERT INTO demo_ops.reset_runs (id, reset_date, status, removed_at, removed_rows, completed_at, seeded_practice_ref, recovery_attempts, last_failure) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
            [row.id, row.reset_date, row.status, row.removed_at, row.removed_rows, row.completed_at, row.seeded_practice_ref, row.recovery_attempts, row.last_failure],
          );
        }
      };
    };

    // August 2027 is EDT: 03:00 Eastern is 07:00 UTC.
    it('inside the window a delayed timer or a restarted task still does the reset', async () => {
      for (const [instant, label] of [['2027-08-02T07:00:00Z', '03:00:00'], ['2027-08-03T07:07:30Z', '03:07:30'], ['2027-08-04T07:14:59Z', '03:14:59']]) {
        const result = await runReset({ now: new Date(instant) });
        expect(result.outcome, label).toBe('completed');
      }
    }, 240_000);

    it('one second before 03:00 nothing happens; at 03:00:00 the reset runs', async () => {
      await addVisitorData();
      const before = await counts();
      const early = await runReset({ now: new Date('2027-08-06T06:59:59Z') }); // 02:59:59 on the 6th
      expect(early.removedByThisCall).toBe(false);
      expect(early.removedTotal).toBe(0);
      expect(await counts()).toEqual(before);
      const onTime = await runReset({ now: new Date('2027-08-06T07:00:00Z') });
      expect(onTime).toMatchObject({ outcome: 'completed', resetDate: '2027-08-06', removedByThisCall: true });
    }, 120_000);

    it('from 03:15:00 nothing is removed and the reset is reported as missed', async () => {
      await addVisitorData();
      const before = await counts();
      for (const [instant, date] of [
        ['2027-08-10T07:15:00Z', '2027-08-10'], // 03:15:00 exactly: the window has closed
        ['2027-08-10T07:45:00Z', '2027-08-10'], // a task delayed by 45 minutes
        ['2027-08-10T16:00:00Z', '2027-08-10'], // a midday restart
        ['2027-08-11T02:59:59Z', '2027-08-10'], // 22:59 the same evening
        ['2027-08-11T06:59:59Z', '2027-08-10'], // 02:59:59 the next morning: yesterday's never ran
      ]) {
        const result = await runReset({ now: new Date(instant) });
        expect(result, instant).toMatchObject({ outcome: 'missed_window', resetDate: date, removedByThisCall: false, removedTotal: 0 });
        expect(result.reason).toMatch(/nothing was removed/);
      }
      expect(await counts()).toEqual(before);
      expect(await q("SELECT 1 FROM demo_ops.reset_runs WHERE reset_date = '2027-08-10'")).toEqual([]);
    }, 120_000);

    it('the same boundary in winter (EST) and on both 2027 clock-change dates', async () => {
      await addVisitorData();
      for (const [inside, outside, date] of [
        ['2027-12-07T08:14:59Z', '2027-12-08T08:15:00Z', '2027-12-07'], // EST: 03:00 Eastern is 08:00 UTC
        ['2027-03-14T07:14:59Z', '2027-03-15T07:15:00Z', '2027-03-14'], // clocks go forward on 14 March; 03:00 EDT is 07:00 UTC
        ['2027-11-07T08:14:59Z', '2027-11-08T08:15:00Z', '2027-11-07'], // clocks go back on 7 November; 03:00 EST is 08:00 UTC
      ]) {
        const exists = await q('SELECT 1 FROM demo_ops.reset_runs WHERE reset_date = $1::date', [date]);
        if (exists.length === 0) {
          expect(await runReset({ now: new Date(inside) }), inside).toMatchObject({ outcome: 'completed', resetDate: date });
        }
        const before = await counts();
        const late = await runReset({ now: new Date(outside) });
        expect(late, outside).toMatchObject({ outcome: 'missed_window', removedByThisCall: false, removedTotal: 0 });
        expect(await counts()).toEqual(before);
      }
      // On the day the clocks go back, 01:30 happens twice; neither is 03:00.
      const before = await counts();
      for (const instant of ['2027-11-07T05:30:00Z', '2027-11-07T06:30:00Z']) {
        const result = await runReset({ now: new Date(instant) });
        expect(result.removedByThisCall, instant).toBe(false);
      }
      expect(await counts()).toEqual(before);
    }, 300_000);

    it('delayed tasks on one date: the first inside the window resets, the rest remove nothing, whenever they arrive', async () => {
      const first = await runReset({ now: new Date('2027-08-14T07:03:00Z') });
      expect(first.outcome).toBe('completed');
      await addVisitorData();
      const before = await counts();
      for (const instant of ['2027-08-14T07:09:00Z', '2027-08-14T07:14:59Z', '2027-08-14T07:15:00Z', '2027-08-14T19:00:00Z']) {
        const result = await runReset({ now: new Date(instant) });
        expect(result, instant).toMatchObject({ outcome: 'already_completed', removedByThisCall: false, removedTotal: 0 });
      }
      expect(await counts()).toEqual(before);
    }, 120_000);

    it('before 03:00 with the previous date recorded, nothing is due', async () => {
      expect((await runReset({ now: new Date('2027-08-20T07:05:00Z') })).outcome).toBe('completed');
      const before = await counts();
      const result = await runReset({ now: new Date('2027-08-21T06:00:00Z') }); // 02:00 on the 21st
      expect(result).toMatchObject({ outcome: 'not_due', removedTotal: 0 });
      expect(await counts()).toEqual(before);
    }, 120_000);

    it('an empty ledger after that morning\'s window: reported as missed, nothing removed, even on a first start', async () => {
      await addVisitorData();
      const restore = await emptyLedger();
      try {
        const before = await counts();
        for (const instant of ['2027-09-01T07:15:00Z', '2027-09-01T16:00:00Z', '2027-09-02T03:30:00Z']) {
          const result = await runReset({ now: new Date(instant) });
          expect(result, instant).toMatchObject({ outcome: 'missed_window', resetDate: '2027-09-01', removedByThisCall: false, removedTotal: 0 });
        }
        expect(await counts()).toEqual(before);
        expect(await q('SELECT 1 FROM demo_ops.reset_runs')).toEqual([]);
      } finally {
        await restore();
      }
    }, 120_000);

    it('an empty ledger before that morning\'s 03:00: nothing is due yet, and the reset then runs in its window', async () => {
      const restore = await emptyLedger();
      try {
        const before = await counts();
        const early = await runReset({ now: new Date('2027-09-03T05:00:00Z') }); // 01:00 on the 3rd
        expect(early).toMatchObject({ outcome: 'not_due', removedTotal: 0 });
        expect(await counts()).toEqual(before);
        expect((await runReset({ now: new Date('2027-09-03T07:01:00Z') })).outcome).toBe('completed');
      } finally {
        await restore();
      }
    }, 120_000);

    it('data already removed is seeded again at any hour, with no second removal', async () => {
      await addVisitorData();
      const failed = await runReset({ now: new Date('2027-09-10T07:02:00Z'), reseed: async () => { throw new Error('seed stopped'); } });
      expect(failed).toMatchObject({ outcome: 'failed_after_removal', removedByThisCall: true });
      const afterRemoval = await one("SELECT removed_rows FROM demo_ops.reset_runs WHERE reset_date = '2027-09-10'");
      // 14:00 Eastern the same day, far outside the window.
      const recovered = await runReset({ now: new Date('2027-09-10T18:00:00Z') });
      expect(recovered).toMatchObject({ outcome: 'recovered', removedByThisCall: false, removedTotal: 0 });
      expect(await one("SELECT status, removed_rows FROM demo_ops.reset_runs WHERE reset_date = '2027-09-10'")).toEqual({ status: 'completed', removed_rows: afterRemoval.removed_rows });
      expect(norm(await counts())).toEqual(norm(baseline));
    }, 120_000);

    describe('the clock is read again at the claim, after every lock wait', () => {
      /** Holds the demo practice row locked, so the reset has to wait before it can claim anything. */
      const holdPracticeRow = async () => {
        const blocker = new Client({ connectionString: dbUrl() });
        await blocker.connect();
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM practices WHERE is_demo IS TRUE FOR UPDATE');
        return {
          release: async () => {
            await blocker.query('COMMIT').catch(() => {});
            await blocker.end().catch(() => {});
          },
        };
      };
      const resetIsWaiting = async () => {
        for (let i = 0; i < 400; i++) {
          const waiting = await q(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock' AND query LIKE '%FROM practices WHERE is_demo IS TRUE ORDER BY id FOR UPDATE%' AND pid <> pg_backend_pid()",
          );
          if (waiting.length > 0) return true;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return false;
      };

      it('started at 03:14:50, held behind a lock until 03:15:00, then released: missed, no claim, nothing removed', async () => {
        await addVisitorData();
        const before = await counts();
        const ledgerBefore = await q('SELECT id FROM demo_ops.reset_runs ORDER BY id');
        let instant = new Date('2027-10-05T07:14:50Z'); // 03:14:50 EDT: inside the window
        const blocker = await holdPracticeRow();
        let result: Awaited<ReturnType<typeof runReset>>;
        try {
          const running = runReset({ now: () => instant });
          expect(await resetIsWaiting()).toBe(true); // it passed the first clock check and is inside its transaction, waiting
          instant = new Date('2027-10-05T07:15:00Z'); // the window closes while it waits
          await blocker.release();
          result = await running;
        } finally {
          await blocker.release();
        }
        expect(result).toMatchObject({ outcome: 'missed_window', resetDate: '2027-10-05', removedByThisCall: false, removedTotal: 0 });
        expect(result.reason).toMatch(/nothing was removed/);
        expect(await q("SELECT 1 FROM demo_ops.reset_runs WHERE reset_date = '2027-10-05'")).toEqual([]);
        expect(await q('SELECT id FROM demo_ops.reset_runs ORDER BY id')).toEqual(ledgerBefore);
        expect(await counts()).toEqual(before);

        // Later that day: still missed, still nothing removed.
        const later = await runReset({ now: new Date('2027-10-05T15:00:00Z') });
        expect(later).toMatchObject({ outcome: 'missed_window', removedTotal: 0 });
        expect(await counts()).toEqual(before);
        // The next night's reset is unaffected.
        expect((await runReset({ now: new Date('2027-10-06T07:01:00Z') })).outcome).toBe('completed');
      }, 120_000);

      it('the date changing while it waits is treated the same way', async () => {
        await addVisitorData();
        const before = await counts();
        let instant = new Date('2027-10-08T07:14:59Z');
        const blocker = await holdPracticeRow();
        let result: Awaited<ReturnType<typeof runReset>>;
        try {
          const running = runReset({ now: () => instant });
          expect(await resetIsWaiting()).toBe(true);
          instant = new Date('2027-10-09T07:05:00Z'); // inside the NEXT date's window
          await blocker.release();
          result = await running;
        } finally {
          await blocker.release();
        }
        expect(result).toMatchObject({ outcome: 'missed_window', resetDate: '2027-10-08', removedByThisCall: false, removedTotal: 0 });
        expect(await q("SELECT 1 FROM demo_ops.reset_runs WHERE reset_date IN ('2027-10-08', '2027-10-09')")).toEqual([]);
        expect(await counts()).toEqual(before);
      }, 120_000);

      it('control: the same wait, released at 03:14:59, does the reset once', async () => {
        await addVisitorData();
        let instant = new Date('2027-10-12T07:14:50Z');
        const blocker = await holdPracticeRow();
        let result: Awaited<ReturnType<typeof runReset>>;
        try {
          const running = runReset({ now: () => instant });
          expect(await resetIsWaiting()).toBe(true);
          instant = new Date('2027-10-12T07:14:59Z');
          await blocker.release();
          result = await running;
        } finally {
          await blocker.release();
        }
        expect(result).toMatchObject({ outcome: 'completed', resetDate: '2027-10-12', removedByThisCall: true });
        expect(await one("SELECT status FROM demo_ops.reset_runs WHERE reset_date = '2027-10-12'")).toEqual({ status: 'completed' });
      }, 120_000);

      it('without a test clock the claim uses the database\'s current time, not the time its transaction began', () => {
        const source = readFileSync(path.join(REPO_ROOT, 'server', 'services', 'demoReset.ts'), 'utf8');
        const body = source.slice(source.indexOf('export async function runNightlyDemoReset'));
        expect(body).toMatch(/COALESCE\(\$1::timestamptz, clock_timestamp\(\)\)/);
        expect(body).not.toMatch(/COALESCE\(\$1::timestamptz, now\(\)\)/);
        // The second reading sits after the locks and before the claim.
        const locks = body.indexOf('ORDER BY id FOR UPDATE`');
        const second = body.indexOf('const atClaim = await readClock();');
        const claim = body.indexOf('INSERT INTO ${DEMO_RESET_LEDGER_TABLE}');
        expect(locks).toBeGreaterThan(0);
        expect(second).toBeGreaterThan(locks);
        expect(claim).toBeGreaterThan(second);
      });
    });

    it('the AI budget row is not touched by a nightly reset, a recovery, or a manual reset', async () => {
      const { admitDemoAiCall } = await import('../services/demoAiBudget');
      const query = (text: string, values: unknown[]) => pool.query(text, values);
      const now = new Date('2027-11-03T07:01:00Z'); // 03:01 EDT, inside the reset window
      await pool.query('TRUNCATE demo_ops.ai_daily_usage');
      for (let n = 0; n < 50; n++) await admitDemoAiCall({ query, now });
      const row = () => q("SELECT usage_date::text AS day, admitted FROM demo_ops.ai_daily_usage");
      expect(await row()).toEqual([{ day: '2027-11-03', admitted: 50 }]);

      await addVisitorData();
      const practiceBefore = await one('SELECT id FROM practices WHERE is_demo IS TRUE');
      expect((await runReset({ now })).outcome).toBe('completed');
      const practiceAfter = await one('SELECT id FROM practices WHERE is_demo IS TRUE');
      expect(practiceAfter.id).not.toBe(practiceBefore.id); // the practice really was replaced
      expect(await q('SELECT 1 FROM sessions')).toEqual([]); // and everyone was signed out

      expect(await row()).toEqual([{ day: '2027-11-03', admitted: 50 }]);
      await expect(admitDemoAiCall({ query, now })).rejects.toMatchObject({ code: 'demo_ai_daily_limit' });

      const { runGatedDemoPracticeReset } = await import('../services/demoReset');
      expect((await runGatedDemoPracticeReset(practiceAfter.id as number)).kind).toBe('reset');
      expect(await row()).toEqual([{ day: '2027-11-03', admitted: 50 }]);
      await expect(admitDemoAiCall({ query, now })).rejects.toMatchObject({ code: 'demo_ai_daily_limit' });
      await pool.query('TRUNCATE demo_ops.ai_daily_usage');
    }, 120_000);

    it('without the ledger table nothing is removed', async () => {
      await addVisitorData();
      await pool.query('ALTER TABLE demo_ops.reset_runs RENAME TO reset_runs_hidden');
      try {
        const before = await counts();
        const result = await runReset();
        expect(result).toMatchObject({ outcome: 'refused', removedTotal: 0 });
        expect(result.reason).toMatch(/ledger table is missing/);
        expect(await counts()).toEqual(before);
      } finally {
        await pool.query('ALTER TABLE demo_ops.reset_runs_hidden RENAME TO reset_runs');
      }
    }, 120_000);
  });

  describe('the gate', () => {
    it('another task holds it for the whole wait: this call does nothing; when that task goes away (its connection closes) the next call runs', async () => {
      await addVisitorData();
      const before = await counts();
      const night = nextNight();
      const otherTask = new Client({ connectionString: dbUrl() });
      await otherTask.connect();
      await otherTask.query('SELECT pg_advisory_lock($1)', [reset.DEMO_RESET_LOCK_KEY]);

      const blocked = await runReset({ now: night, lockTimeoutMs: 300 });
      expect(blocked).toMatchObject({ outcome: 'skipped_busy', removedTotal: 0 });
      expect(await counts()).toEqual(before);

      await otherTask.end(); // the task stops or is replaced; no unlock is ever sent
      const next = await runReset({ now: night });
      expect(next.outcome, next.reason ?? '').toBe('completed');
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    it('a sign-in under way keeps the reset out, sign-ins share the gate, and a reset keeps sign-ins out', async () => {
      await addVisitorData();
      const before = await counts();
      const night = nextNight();
      let releaseSignIn!: () => void;
      const signInRunning = new Promise<void>((resolve) => { releaseSignIn = resolve; });
      let entered!: () => void;
      const inside = new Promise<void>((resolve) => { entered = resolve; });
      const signIn = reset.withDemoResetGate('shared', async () => { entered(); await signInRunning; return 'signed in'; });
      await inside;

      // A second sign-in is not held up by the first.
      expect(await reset.withDemoResetGate('shared', async () => 'second', { waitMs: 300 })).toEqual({ ran: true, value: 'second' });
      // The reset and the manual reset are.
      expect((await runReset({ now: night, lockTimeoutMs: 300 })).outcome).toBe('skipped_busy');
      expect(await reset.withDemoResetGate('exclusive', async () => 'manual', { waitMs: 300 })).toEqual({ ran: false });
      expect(await counts()).toEqual(before);

      releaseSignIn();
      expect(await signIn).toEqual({ ran: true, value: 'signed in' });

      // While a reset (or manual reset) holds it, a sign-in waits and then gives up.
      let releaseReset!: () => void;
      const resetRunning = new Promise<void>((resolve) => { releaseReset = resolve; });
      let resetEntered!: () => void;
      const resetInside = new Promise<void>((resolve) => { resetEntered = resolve; });
      const manual = reset.withDemoResetGate('exclusive', async () => { resetEntered(); await resetRunning; });
      await resetInside;
      expect(await reset.withDemoResetGate('shared', async () => 'never', { waitMs: 300 })).toEqual({ ran: false });
      expect((await runReset({ now: night, lockTimeoutMs: 300 })).outcome).toBe('skipped_busy');
      releaseReset();
      await manual;
      expect((await runReset({ now: night })).outcome).toBe('completed');
    }, 240_000);

    it('a demo sign-in is seeding right now: the reset waits, and if it cannot get in it removes nothing and says so', async () => {
      await addVisitorData();
      const before = await counts();
      const night = nextNight();
      const signIn = new Client({ connectionString: dbUrl() });
      await signIn.connect();
      await signIn.query('SELECT pg_advisory_lock($1)', [reset.DEMO_PRACTICE_LOCK_KEY]);

      const result = await runReset({ now: night, lockTimeoutMs: 400 });
      expect(result.outcome).toBe('failed_nothing_removed');
      expect(result.reason).toBe('removal failed and was rolled back (code 55P03)');
      expect(result).toMatchObject({ removedTotal: 0, removed: {}, removedByThisCall: false });
      expect(await counts()).toEqual(before);

      await signIn.end();
      // Nothing was recorded for the date, so the retry does the reset.
      expect((await runReset({ now: night })).outcome).toBe('completed');
    }, 240_000);

    it('a request writing under the practice when the reset starts is waited for, and its row goes with the rest', async () => {
      const practiceId = await demoPracticeId();
      const patient = await one('SELECT id FROM patients WHERE practice_id = $1 ORDER BY id LIMIT 1', [practiceId]);
      const columns = (await q("SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'patients' AND column_name <> 'id' ORDER BY ordinal_position")).map((r) => `"${r.c}"`).join(', ');

      // Everything below is bounded, and nothing it reports carries SQL text, error text
      // or other sessions: only counts and short codes.
      const TIMED_OUT = Symbol('timed out');
      const within = async <T>(ms: number, work: Promise<T>): Promise<T | typeof TIMED_OUT> => {
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([work, new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); })]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const safeCode = (value: unknown) => (typeof value === 'string' && /^[a-z][a-z_]{0,39}$/.test(value) ? value : 'unrecognised');

      // The write is held open on its own client; the lock probe uses a second one, so a
      // probe can never be queued behind (or counted as) the transaction under test.
      const bounds = { connectionString: dbUrl(), connectionTimeoutMillis: 5_000, statement_timeout: 5_000, query_timeout: 8_000 };
      const inFlight = new Client(bounds);
      const probe = new Client({ ...bounds, statement_timeout: 2_000, query_timeout: 3_000 });
      let inFlightConnected = false;
      let probeConnected = false;
      let began = false;
      let committed = false;
      let running: ReturnType<typeof runReset> | undefined;
      // Set if the reset settles before the write is released: a safe outcome code only.
      let early: { kind: 'finished' | 'failed'; outcome?: string } | undefined;
      let failed = false;
      let failure: unknown;

      try {
        await inFlight.connect();
        inFlightConnected = true;
        await probe.connect();
        probeConnected = true;
        await inFlight.query('BEGIN');
        began = true;
        const inFlightPid = Number((await inFlight.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
        await inFlight.query(`INSERT INTO patients (${columns}) SELECT ${columns} FROM patients WHERE id = $1`, [patient.id]);

        running = runReset(); // has to wait for that transaction
        running.then(
          (r) => { early = { kind: 'finished', outcome: safeCode(r.outcome) }; },
          () => { early = { kind: 'failed' }; },
        );

        // The wait that counts: a backend that is waiting on a lock held by THIS test's
        // transaction (pg_blocking_pids) while running one of the reset's own row-lock
        // statements. Both conditions are evaluated in the database. Up to 8 s overall,
        // each probe up to 2 s, and three failed probes in a row end it.
        let blockedByThisTransaction = 0;
        let resetStatementBlocked = 0;
        let probeFailures = 0;
        let code: string | undefined;
        const deadline = Date.now() + 8_000;
        for (;;) {
          if (early) { code = early.kind === 'failed' ? 'reset_failed_early' : 'reset_finished_early'; break; }
          if (Date.now() >= deadline) { code = 'not_waiting_in_time'; break; }
          try {
            const res = await within(2_500, probe.query(
              `SELECT
                 count(*) FILTER (WHERE $1::int = ANY (pg_blocking_pids(pid)))::int AS by_this_transaction,
                 count(*) FILTER (WHERE $1::int = ANY (pg_blocking_pids(pid)) AND (query LIKE $2 OR query LIKE $3))::int AS reset_statement
               FROM pg_stat_activity
               WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
              [inFlightPid, '%FROM practices WHERE is_demo IS TRUE ORDER BY id FOR UPDATE%', '%FROM users WHERE practice_id IS NULL OR practice_id IN%FOR UPDATE%'],
            ));
            if (res === TIMED_OUT) throw new Error('probe timed out');
            probeFailures = 0;
            blockedByThisTransaction = res.rows[0].by_this_transaction;
            resetStatementBlocked = res.rows[0].reset_statement;
            if (resetStatementBlocked > 0) break; // the reset is waiting for this transaction
          } catch {
            if (++probeFailures >= 3) { code = 'probe_failed'; break; }
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (code) {
          throw new Error(
            `The reset was not confirmed waiting for the open write [${code}]: reset_outcome=${early?.outcome ?? 'none'} `
            + `lock_state=${JSON.stringify({ blockedByThisTransaction, resetStatementBlocked })}`,
          );
        }

        if ((await within(5_000, inFlight.query('COMMIT'))) === TIMED_OUT) throw new Error('The write could not be committed in time [commit_timeout]');
        committed = true;

        const result = await within(120_000, running);
        if (result === TIMED_OUT) throw new Error('The reset did not complete after the write committed [reset_not_completed_in_time]');
        expect(result.outcome, `outcome=${safeCode(result.outcome)}`).toBe('completed');
        expect(norm(await counts())).toEqual(norm(baseline));
      } catch (error) {
        failed = true;
        failure = error;
      }

      // Cleanup is bounded step by step and reported apart from the test result, as codes
      // only. It cannot cancel a reset that is already running (there is no abort handle),
      // so a reset that has not settled is reported as such.
      const issues: string[] = [];
      const step = async (name: string, ms: number, work: () => Promise<unknown>) => {
        try {
          if ((await within(ms, work())) === TIMED_OUT) issues.push(`${name}_timeout`);
        } catch {
          issues.push(`${name}_failed`);
        }
      };
      if (began && !committed) await step('rollback', 5_000, () => inFlight.query('ROLLBACK'));
      if (inFlightConnected) await step('close_write_client', 5_000, () => inFlight.end());
      if (probeConnected) await step('close_probe_client', 5_000, () => probe.end());
      if (running) {
        const settled = await within(90_000, running.then(() => 'settled', () => 'settled_with_error'));
        if (settled === TIMED_OUT) issues.push('reset_not_settled_may_still_be_running');
        else if (settled === 'settled_with_error') issues.push('reset_ended_with_error');
      }
      if (issues.length > 0) {
        const note = `Cleanup problems, separate from the test result: ${issues.join(', ')}`;
        if (failed) console.error(note);
        else throw new Error(note);
      }
      if (failed) throw failure;
    }, 240_000);

    it('the gate is given back after every outcome', async () => {
      const probe = new Client({ connectionString: dbUrl() });
      await probe.connect();
      const free = async () => {
        const locked = (await probe.query('SELECT pg_try_advisory_lock($1) AS locked', [reset.DEMO_RESET_LOCK_KEY])).rows[0].locked;
        if (locked) await probe.query('SELECT pg_advisory_unlock($1)', [reset.DEMO_RESET_LOCK_KEY]);
        return locked;
      };
      const night = nextNight();
      await runReset({ now: night, env: demoEnv({ DEMO_DATABASE_HOST: 'other-host.invalid' }) }); // refused
      expect(await free()).toBe(true);
      await runReset({ now: new Date(night.getTime() + 6 * 3_600_000) }); // missed
      expect(await free()).toBe(true);
      const second = nextNight();
      await runReset({ now: second, reseed: async () => { throw new Error('synthetic'); } }); // failed after removal
      expect(await free()).toBe(true);
      expect((await runReset({ now: second })).outcome).toBe('recovered');
      expect(await free()).toBe(true);
      expect((await runReset({ now: second })).outcome).toBe('already_completed');
      expect(await free()).toBe(true);
      await probe.end();
    }, 240_000);
  });

  describe('refusals: nothing is changed', () => {
    const expectUntouched = async (before: Record<string, number>, result: Awaited<ReturnType<typeof runReset>>) => {
      expect(result).toMatchObject({ outcome: 'refused', removedTotal: 0, removed: {}, practiceId: null, removedByThisCall: false });
      expect(await counts()).toEqual(before);
    };

    it('the demo switch is off', async () => {
      const before = await counts();
      for (const value of [undefined, 'false', '']) {
        const env = demoEnv();
        if (value === undefined) delete env.DEMO_ENVIRONMENT;
        else env.DEMO_ENVIRONMENT = value;
        const result = await reset.runNightlyDemoReset({ env, now: nextNight() });
        await expectUntouched(before, result);
        expect(result.reason).toBe('the demo environment switch is off');
      }
    });

    it('the configuration no longer names this database as the demo database', async () => {
      const before = await counts();
      const result = await runReset({ env: demoEnv({ DEMO_DATABASE_HOST: 'some-other-host.invalid' }) });
      await expectUntouched(before, result);
      expect(result.reason).toMatch(/configuration is not valid/);
    });

    it('the configuration is consistent but this connection is to a different server than it names', async () => {
      const before = await counts();
      const elsewhere = host === 'localhost' ? '127.0.0.1' : 'localhost';
      const otherUrl = new URL(dbUrl());
      otherUrl.hostname = elsewhere;
      const result = await runReset({ env: demoEnv({ DEMO_DATABASE_HOST: elsewhere, DATABASE_URL: otherUrl.toString() }) });
      await expectUntouched(before, result);
      expect(result.reason).toBe('this connection is not to the demo database host');
    });

    it('the configuration names the production database instance', async () => {
      const before = await counts();
      const result = await runReset({
        env: demoEnv({ DEMO_DATABASE_HOST: 'therapybill-db.example.invalid', DATABASE_URL: 'postgresql://u@therapybill-db.example.invalid/x' }),
      });
      await expectUntouched(before, result);
    });

    it('a practice that is not a demo practice exists: refused, that practice and its data are left exactly as they are, nothing is recorded, and the start-up guard still refuses too', async () => {
      await addVisitorData();
      const real = await cloneRow('practices', await demoPracticeId(), { name: 'Not A Demo Practice', is_demo: false, npi: '0000000088' });
      const patient = await one('SELECT id FROM patients ORDER BY id LIMIT 1');
      const realPatient = await cloneRow('patients', patient.id, { practice_id: real, last_name: 'RealPractice' });
      await pool.query("INSERT INTO users (id, email, role, practice_id) VALUES ('real-practice-user', 'owner@synthetic.test', 'admin', $1)", [real]);
      const before = await counts();
      const night = nextNight();

      const result = await runReset({ now: night });

      await expectUntouched(before, result);
      expect(result.reason).toMatch(/holds a practice that is not a demo practice/);
      expect(await one('SELECT name, is_demo FROM practices WHERE id = $1', [real])).toEqual({ name: 'Not A Demo Practice', is_demo: false });
      expect((await one('SELECT count(*)::int AS n FROM patients WHERE id = $1', [realPatient])).n).toBe(1);
      expect((await one("SELECT count(*)::int AS n FROM users WHERE id = 'real-practice-user'")).n).toBe(1);
      await expect(guard.assertDemoDatabase((text) => pool.query(text))).rejects.toThrow(/not a demo practice/);

      // Calling again does not wear it down.
      await expectUntouched(before, await runReset({ now: night }));
      await expect(guard.assertDemoDatabase((text) => pool.query(text))).rejects.toThrow(/not a demo practice/);

      // (Remove the fixture by hand, as an operator would have to.)
      await pool.query("DELETE FROM users WHERE id = 'real-practice-user'");
      await pool.query('DELETE FROM patients WHERE id = $1', [realPatient]);
      await pool.query('DELETE FROM practices WHERE id = $1', [real]);
      expect((await runReset({ now: night })).outcome).toBe('completed');
    }, 240_000);

    it('a demo practice whose marker was cleared is treated the same way: nothing is removed', async () => {
      const id = await demoPracticeId();
      await pool.query('UPDATE practices SET is_demo = false WHERE id = $1', [id]);
      const before = await counts();
      await expectUntouched(before, await runReset());
      await expect(guard.assertDemoDatabase((text) => pool.query(text))).rejects.toThrow(/not a demo practice/);
      await pool.query('UPDATE practices SET is_demo = true WHERE id = $1', [id]);
    }, 120_000);
  });

  describe('failures, and what the next call does about them', () => {
    it('a delete fails part-way: everything is rolled back, the ledger has no record, and the result names only codes and tables', async () => {
      await addVisitorData();
      const patient = await one('SELECT id FROM patients ORDER BY id LIMIT 1');
      // Something the delete list does not know about, pointing at a patient.
      await pool.query('CREATE TABLE zz_unlisted_blocker (id serial PRIMARY KEY, patient_id integer NOT NULL REFERENCES patients(id))');
      await pool.query('INSERT INTO zz_unlisted_blocker (patient_id) VALUES ($1)', [patient.id]);
      const before = await counts();
      const fingerprintBefore = await fingerprint();
      const night = nextNight();

      const result = await runReset({ now: night });

      expect(result.outcome).toBe('failed_nothing_removed');
      expect(result.reason).toBe('removal failed and was rolled back (code 23503, table zz_unlisted_blocker, constraint zz_unlisted_blocker_patient_id_fkey)');
      expect(result).toMatchObject({ removedTotal: 0, removed: {}, practiceId: null, accountsKept: 0, removedByThisCall: false });
      // Dozens of earlier deletes had already run inside the transaction; none of them stuck.
      expect(await counts()).toEqual(before);
      expect(await fingerprint()).toBe(fingerprintBefore);
      expect((await one('SELECT count(*)::int AS n FROM sessions')).n).toBe(3);
      expect(await q('SELECT 1 FROM demo_ops.reset_runs WHERE reset_date = $1::date', [result.resetDate])).toEqual([]);

      await pool.query('DROP TABLE zz_unlisted_blocker');
      // Still inside the window: the retry does the reset.
      expect((await runReset({ now: new Date(night.getTime() + 5 * 60_000) })).outcome).toBe('completed');
    }, 240_000);

    it('seeding fails after the removal committed: reported as a failure; the retry seeds and removes nothing, at any time of day', async () => {
      await addVisitorData();
      const night = nextNight();
      const result = await runReset({ now: night, reseed: async () => { throw new Error('synthetic seed failure with a name in it: Jane Example'); } });

      expect(result.outcome).toBe('failed_after_removal');
      expect(result.reason).toBe('data was removed but seeding failed (Error)'); // nothing from the error's text
      expect(result.removedTotal).toBeGreaterThan(20);
      expect(result).toMatchObject({ removedByThisCall: true, practiceId: null });
      expect(await one('SELECT status, recovery_attempts, last_failure FROM demo_ops.reset_runs WHERE reset_date = $1::date', [result.resetDate]))
        .toEqual({ status: 'removed', recovery_attempts: 1, last_failure: 'seed_failed' });

      expect((await one('SELECT count(*)::int AS n FROM practices')).n).toBe(0);
      // Sign-in accounts are still there, bound to nothing, so a demo sign-in can seed and re-bind them.
      expect(await q('SELECT practice_id FROM users ORDER BY id')).toEqual([{ practice_id: null }, { practice_id: null }, { practice_id: null }]);
      await expect(guard.assertDemoDatabase((text) => pool.query(text))).resolves.toBeUndefined();

      // Meanwhile a visitor signs in (which seeds) and enters something.
      const practice = await ensureDemoPractice();
      await pool.query('UPDATE users SET practice_id = $1', [practice.id]);
      const kept = await cloneRow('patients', (await one('SELECT id FROM patients ORDER BY id LIMIT 1')).id, { last_name: 'EnteredAfterRemoval' });
      await pool.query("INSERT INTO sessions (sid, sess, expire) VALUES ('after-removal', '{}', NOW() + interval '1 day')");

      // The next run, hours outside the window: finishes the job, removes nothing.
      const recovered = await runReset({ now: new Date(night.getTime() + 9 * 3_600_000) });
      expect(recovered).toMatchObject({ outcome: 'recovered', removedByThisCall: false, removedTotal: 0, removed: {}, practiceId: practice.id });
      expect((await one('SELECT count(*)::int AS n FROM patients WHERE id = $1', [kept])).n).toBe(1);
      expect((await one("SELECT count(*)::int AS n FROM sessions WHERE sid = 'after-removal'")).n).toBe(1);
      expect(await one('SELECT status, last_failure FROM demo_ops.reset_runs WHERE reset_date = $1::date', [result.resetDate])).toEqual({ status: 'completed', last_failure: null });

      // And once more: nothing left to do, nothing removed.
      expect((await runReset({ now: new Date(night.getTime() + 10 * 3_600_000) })).outcome).toBe('already_completed');
      expect((await one('SELECT count(*)::int AS n FROM patients WHERE id = $1', [kept])).n).toBe(1);
      expect((await runReset()).outcome).toBe('completed'); // the next night
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    it('the process dies between the commit and the seeding: a new process resumes from the ledger without removing again', async () => {
      await addVisitorData();
      const night = nextNight();
      // The seeding step kills the reset's own database connection, as a dying task would.
      const result = await runReset({
        now: night,
        reseed: async () => {
          await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND query LIKE '%reset_runs SET removed_rows%'");
          throw new Error('task stopped');
        },
      });
      expect(result.outcome).toBe('failed_after_removal');
      expect(await one('SELECT status FROM demo_ops.reset_runs WHERE reset_date = $1::date', [result.resetDate])).toEqual({ status: 'removed' });
      expect((await one('SELECT count(*)::int AS n FROM practices')).n).toBe(0);

      const resumed = await runReset({ now: new Date(night.getTime() + 60_000) });
      expect(resumed).toMatchObject({ outcome: 'recovered', removedByThisCall: false, removedTotal: 0 });
      expect(norm(await counts())).toEqual(norm(baseline));
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    it('seeding returns but leaves an incomplete practice: the check fails the reset; the next call finishes it', async () => {
      const night = nextNight();
      const result = await runReset({
        now: night,
        reseed: async () => {
          const row = await one("INSERT INTO practices (name, is_demo) VALUES ('Half Seeded', true) RETURNING id");
          return { id: row.id };
        },
      });
      expect(result.outcome).toBe('failed_after_removal');
      expect(result.reason).toBe('data was removed but the seeded practice did not pass its check (practices=1, seeded=1, patients=0, claims=0)');
      expect(result.practiceId).toBeNull();
      expect(await one('SELECT status, last_failure FROM demo_ops.reset_runs WHERE reset_date = $1::date', [result.resetDate])).toEqual({ status: 'removed', last_failure: 'check_failed' });

      const recovered = await runReset({ now: night });
      expect(recovered.outcome, recovered.reason ?? '').toBe('recovered');
      // The real seeding routine filled the practice the fake one left; it now passes the check.
      expect(await one('SELECT status FROM demo_ops.reset_runs WHERE reset_date = $1::date', [result.resetDate])).toEqual({ status: 'completed' });
      expect((await one('SELECT count(*)::int AS n FROM patients')).n).toBe(baseline.patients);
      // The next night returns the seeded practice itself.
      expect((await runReset()).outcome).toBe('completed');
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    it('an unfinished reset from an earlier date is finished first; then today, inside the window, is reset as usual', async () => {
      const first = nextNight();
      expect((await runReset({ now: first, reseed: async () => { throw new Error('synthetic'); } })).outcome).toBe('failed_after_removal');
      const second = nextNight();
      const result = await runReset({ now: second });
      expect(result.outcome, result.reason ?? '').toBe('completed');
      expect((await q("SELECT status FROM demo_ops.reset_runs WHERE reset_date IN ($1::date, $2::date) ORDER BY reset_date", [first.toISOString().slice(0, 10), second.toISOString().slice(0, 10)])).map((r) => r.status))
        .toEqual(['completed', 'completed']);
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    describe('a commit whose outcome is not known', () => {
      it('the commit took effect but reported an error: the ledger says removed, so nothing is removed again and seeding is resumed', async () => {
        await addVisitorData();
        const night = nextNight();
        const result = await runReset({
          now: night,
          commit: async (client) => {
            await client.query('COMMIT');
            throw new Error('connection lost after commit');
          },
        });
        expect(result.outcome).toBe('failed_after_removal');
        expect(result.reason).toMatch(/the ledger shows the removal committed/);
        expect(await one('SELECT status FROM demo_ops.reset_runs WHERE reset_date = $1::date', [result.resetDate])).toEqual({ status: 'removed' });
        expect((await one('SELECT count(*)::int AS n FROM practices')).n).toBe(0);

        const next = await runReset({ now: new Date(night.getTime() + 5 * 60_000) });
        expect(next).toMatchObject({ outcome: 'recovered', removedByThisCall: false, removedTotal: 0 });
        expect(await fingerprint()).toBe(baselineFingerprint);
      }, 240_000);

      it('the commit never took effect (the connection died first): the ledger has no record, nothing was removed, and the retry does the reset once', async () => {
        await addVisitorData();
        const before = await counts();
        const night = nextNight();
        const result = await runReset({
          now: night,
          commit: async (client) => {
            await pool.query('SELECT pg_terminate_backend($1)', [(client as any).processID]);
            await client.query('COMMIT');
          },
        });
        expect(result.outcome).toBe('failed_nothing_removed');
        expect(result.reason).toMatch(/the removal did not commit .*nothing was removed/);
        expect(await counts()).toEqual(before);
        expect(await q('SELECT 1 FROM demo_ops.reset_runs WHERE reset_date = $1::date', [result.resetDate])).toEqual([]);

        expect((await runReset({ now: night })).outcome).toBe('completed');
        expect((await runReset({ now: night })).outcome).toBe('already_completed');
      }, 240_000);

      it('the ledger cannot be read either: reported as unknown, nothing more is attempted, and the next call settles it from the ledger', async () => {
        await addVisitorData();
        const night = nextNight();
        const result = await runReset({
          now: night,
          commit: async (client) => {
            await client.query('COMMIT');
            await pool.query('ALTER TABLE demo_ops.reset_runs RENAME TO reset_runs_hidden');
            throw new Error('connection lost after commit');
          },
        });
        expect(result.outcome).toBe('failed_unknown');
        expect(result.reason).toMatch(/outcome is unknown .*code 42P01/);
        await pool.query('ALTER TABLE demo_ops.reset_runs_hidden RENAME TO reset_runs');

        const next = await runReset({ now: night });
        expect(next).toMatchObject({ outcome: 'recovered', removedByThisCall: false });
        expect(await fingerprint()).toBe(baselineFingerprint);
      }, 240_000);
    });

    it('a demo sign-in arriving after a failed seed repairs the database on its own', async () => {
      const night = nextNight();
      await runReset({ now: night, reseed: async () => { throw new Error('synthetic seed failure'); } });
      expect((await one('SELECT count(*)::int AS n FROM practices')).n).toBe(0);

      const practice = await ensureDemoPractice(); // what POST /api/demo-login calls first
      await pool.query('UPDATE users SET practice_id = $1 WHERE practice_id IS NULL', [practice.id]); // and then re-binds its account
      expect(norm(await counts())).toEqual(norm(baseline));
      expect(await fingerprint()).toBe(baselineFingerprint);
      expect((await runReset({ now: night })).outcome).toBe('recovered'); // the ledger is brought up to date
    }, 240_000);
  });
});
