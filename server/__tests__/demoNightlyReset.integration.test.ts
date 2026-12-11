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
  const runReset = (options: Parameters<Reset['runNightlyDemoReset']>[0] = {}) =>
    reset.runNightlyDemoReset({ env: demoEnv(), ...options });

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
      "INSERT INTO users (id, email, first_name, last_name, role, practice_id, password_hash) VALUES ('visitor-invited', 'colleague@synthetic.test', 'Invited', 'Colleague', 'therapist', $1, 'synthetic-hash')",
      [practiceId],
    );
    await pool.query("INSERT INTO users (id, email, role) VALUES ('visitor-no-practice', 'stray@synthetic.test', 'therapist')");
    await pool.query(
      `INSERT INTO sessions (sid, sess, expire) VALUES
         ('live-session', '{"passport":{"user":{"claims":{"sub":"demo-sign-in-0"}}}}', NOW() + interval '1 day'),
         ('visitor-session', '{"passport":{"user":{"claims":{"sub":"visitor-invited"}}}}', NOW() + interval '1 day'),
         ('expired-session', '{}', NOW() - interval '1 day')`,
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

      expect(result).toMatchObject({ outcome: 'completed', reason: null, accountsKept: 3 });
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

      // Sign-in accounts: same rows, seeded values back, visitor changes cleared, bound to the new practice.
      const account = await one("SELECT * FROM users WHERE id = 'demo-sign-in-0'");
      expect(account).toMatchObject({
        email: 'demo@therapybill.com', first_name: 'Demo', last_name: 'Admin', role: 'admin',
        mfa_enabled: false, mfa_secret: null, failed_login_attempts: 0, lockout_until: null,
        practice_id: result.practiceId, password_hash: 'synthetic-hash',
      });

      // Kept tables untouched.
      expect((await one("SELECT count(*)::int AS n FROM cpt_codes WHERE description = 'Synthetic reference row'")).n).toBe(1);
      expect((await one('SELECT count(*)::int AS n FROM audit_log')).n).toBe(auditBefore);

      // Same data as a first seed: every table's row count and the practice's contents.
      const after = await counts();
      expect({ ...after, audit_log: 0 }).toEqual({ ...baseline, audit_log: 0 });
      expect(await fingerprint()).toBe(baselineFingerprint);

      // The start-up guard is satisfied by what is left.
      await expect(guard.assertDemoDatabase((text) => pool.query(text))).resolves.toBeUndefined();
    }, 240_000);

    it('is repeatable: three more runs each complete and each end in the same seeded state', async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt === 1) await addVisitorData();
        const result = await runReset();
        expect(result.outcome, result.reason ?? '').toBe('completed');
        expect({ ...(await counts()), audit_log: 0 }).toEqual({ ...baseline, audit_log: 0 });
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

  describe('one at a time', () => {
    it('five calls at once: one does the reset, four report that another is running, and the result is one clean seeded state', async () => {
      await addVisitorData();
      const results = await Promise.all(Array.from({ length: 5 }, () => runReset()));
      expect(results.map((r) => r.outcome).sort()).toEqual([
        'completed', 'skipped_already_running', 'skipped_already_running', 'skipped_already_running', 'skipped_already_running',
      ]);
      for (const skipped of results.filter((r) => r.outcome !== 'completed')) {
        expect(skipped).toMatchObject({ removedTotal: 0, removed: {}, practiceId: null, reason: 'another reset is in progress' });
      }
      expect({ ...(await counts()), audit_log: 0 }).toEqual({ ...baseline, audit_log: 0 });
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    it('another task holds the lock: this call does nothing; when that task goes away (its connection closes) the next call runs', async () => {
      await addVisitorData();
      const before = await counts();
      const otherTask = new Client({ connectionString: dbUrl() });
      await otherTask.connect();
      expect((await otherTask.query('SELECT pg_try_advisory_lock($1) AS locked', [reset.DEMO_RESET_LOCK_KEY])).rows[0].locked).toBe(true);

      const blocked = await runReset();
      expect(blocked).toMatchObject({ outcome: 'skipped_already_running', removedTotal: 0 });
      expect(await counts()).toEqual(before);

      await otherTask.end(); // the task stops or is replaced; no unlock is ever sent
      const next = await runReset();
      expect(next.outcome, next.reason ?? '').toBe('completed');
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    it('a demo sign-in is seeding right now: the reset waits, and if it cannot get in it removes nothing and says so', async () => {
      await addVisitorData();
      const before = await counts();
      const signIn = new Client({ connectionString: dbUrl() });
      await signIn.connect();
      await signIn.query('SELECT pg_advisory_lock($1)', [reset.DEMO_PRACTICE_LOCK_KEY]);

      const result = await runReset({ lockTimeoutMs: 400 });
      expect(result.outcome).toBe('failed_nothing_removed');
      expect(result.reason).toMatch(/rolled back/);
      expect(result.reason).toMatch(/lock timeout/i);
      expect(result).toMatchObject({ removedTotal: 0, removed: {} });
      expect(await counts()).toEqual(before);

      await signIn.end();
      // The lock was given up by the failed call: the next one is not told "already running".
      expect((await runReset()).outcome).toBe('completed');
    }, 240_000);

    it('the lock is released after every outcome', async () => {
      const probe = new Client({ connectionString: dbUrl() });
      await probe.connect();
      const free = async () => {
        const locked = (await probe.query('SELECT pg_try_advisory_lock($1) AS locked', [reset.DEMO_RESET_LOCK_KEY])).rows[0].locked;
        if (locked) await probe.query('SELECT pg_advisory_unlock($1)', [reset.DEMO_RESET_LOCK_KEY]);
        return locked;
      };
      await runReset({ env: demoEnv({ DEMO_DATABASE_HOST: 'other-host.invalid' }) }); // refused
      expect(await free()).toBe(true);
      await runReset({ reseed: async () => { throw new Error('synthetic'); } }); // failed after removal
      expect(await free()).toBe(true);
      expect((await runReset()).outcome).toBe('completed');
      expect(await free()).toBe(true);
      await probe.end();
    }, 240_000);
  });

  describe('refusals: nothing is changed', () => {
    const expectUntouched = async (before: Record<string, number>, result: Awaited<ReturnType<typeof runReset>>) => {
      expect(result).toMatchObject({ outcome: 'refused', removedTotal: 0, removed: {}, practiceId: null });
      expect(await counts()).toEqual(before);
    };

    it('the demo switch is off', async () => {
      const before = await counts();
      for (const value of [undefined, 'false', '']) {
        const env = demoEnv();
        if (value === undefined) delete env.DEMO_ENVIRONMENT;
        else env.DEMO_ENVIRONMENT = value;
        const result = await reset.runNightlyDemoReset({ env });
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

    it('a practice that is not a demo practice exists: refused, that practice and its data are left exactly as they are, and the start-up guard still refuses too', async () => {
      await addVisitorData();
      const real = await cloneRow('practices', await demoPracticeId(), { name: 'Not A Demo Practice', is_demo: false, npi: '0000000088' });
      const patient = await one('SELECT id FROM patients ORDER BY id LIMIT 1');
      const realPatient = await cloneRow('patients', patient.id, { practice_id: real, last_name: 'RealPractice' });
      await pool.query("INSERT INTO users (id, email, role, practice_id) VALUES ('real-practice-user', 'owner@synthetic.test', 'admin', $1)", [real]);
      const before = await counts();

      const result = await runReset();

      await expectUntouched(before, result);
      expect(result.reason).toMatch(/holds a practice that is not a demo practice/);
      expect(await one('SELECT name, is_demo FROM practices WHERE id = $1', [real])).toEqual({ name: 'Not A Demo Practice', is_demo: false });
      expect((await one('SELECT count(*)::int AS n FROM patients WHERE id = $1', [realPatient])).n).toBe(1);
      expect((await one("SELECT count(*)::int AS n FROM users WHERE id = 'real-practice-user'")).n).toBe(1);
      await expect(guard.assertDemoDatabase((text) => pool.query(text))).rejects.toThrow(/not a demo practice/);

      // Calling again does not wear it down.
      await expectUntouched(before, await runReset());
      await expect(guard.assertDemoDatabase((text) => pool.query(text))).rejects.toThrow(/not a demo practice/);

      // (Remove the fixture by hand, as an operator would have to.)
      await pool.query("DELETE FROM users WHERE id = 'real-practice-user'");
      await pool.query('DELETE FROM patients WHERE id = $1', [realPatient]);
      await pool.query('DELETE FROM practices WHERE id = $1', [real]);
      expect((await runReset()).outcome).toBe('completed');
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

  describe('failures are reported as failures', () => {
    it('a delete fails part-way: everything is rolled back, nothing is removed, and the result says so', async () => {
      await addVisitorData();
      const patient = await one('SELECT id FROM patients ORDER BY id LIMIT 1');
      // Something the delete list does not know about, pointing at a patient.
      await pool.query('CREATE TABLE zz_unlisted_blocker (id serial PRIMARY KEY, patient_id integer NOT NULL REFERENCES patients(id))');
      await pool.query('INSERT INTO zz_unlisted_blocker (patient_id) VALUES ($1)', [patient.id]);
      const before = await counts();
      const fingerprintBefore = await fingerprint();

      const result = await runReset();

      expect(result.outcome).toBe('failed_nothing_removed');
      expect(result.reason).toMatch(/removal failed and was rolled back/);
      expect(result.reason).toMatch(/zz_unlisted_blocker/);
      expect(result).toMatchObject({ removedTotal: 0, removed: {}, practiceId: null, accountsKept: 0 });
      // Dozens of earlier deletes had already run inside the transaction; none of them stuck.
      expect(await counts()).toEqual(before);
      expect(await fingerprint()).toBe(fingerprintBefore);
      expect((await one('SELECT count(*)::int AS n FROM sessions')).n).toBe(3);

      await pool.query('DROP TABLE zz_unlisted_blocker');
      expect((await runReset()).outcome).toBe('completed');
    }, 240_000);

    it('seeding fails after the data is gone: reported as a failure with what was removed; the database is empty of practices, which the guard accepts; the next run recovers', async () => {
      await addVisitorData();
      const result = await runReset({ reseed: async () => { throw new Error('synthetic seed failure'); } });

      expect(result.outcome).toBe('failed_after_removal');
      expect(result.reason).toBe('data was removed but seeding failed: synthetic seed failure');
      expect(result.removedTotal).toBeGreaterThan(20);
      expect(result.removed.practices).toBe(1);
      expect(result.practiceId).toBeNull();

      expect((await one('SELECT count(*)::int AS n FROM practices')).n).toBe(0);
      expect((await one('SELECT count(*)::int AS n FROM patients')).n).toBe(0);
      // Sign-in accounts are still there, bound to nothing, so a demo sign-in can seed and re-bind them.
      expect(await q('SELECT practice_id FROM users ORDER BY id')).toEqual([{ practice_id: null }, { practice_id: null }, { practice_id: null }]);
      await expect(guard.assertDemoDatabase((text) => pool.query(text))).resolves.toBeUndefined();

      const recovered = await runReset();
      expect(recovered.outcome, recovered.reason ?? '').toBe('completed');
      expect({ ...(await counts()), audit_log: 0 }).toEqual({ ...baseline, audit_log: 0 });
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    it('seeding returns but leaves an incomplete practice: the final check fails the reset; it is not called complete', async () => {
      const result = await runReset({
        reseed: async () => {
          const row = await one("INSERT INTO practices (name, is_demo) VALUES ('Half Seeded', true) RETURNING id");
          return { id: row.id };
        },
      });
      expect(result.outcome).toBe('failed_after_removal');
      expect(result.reason).toMatch(/did not pass its check \(practices=1, seeded=1, patients=0, claims=0\)/);
      expect(result.practiceId).toBeNull();

      // The real seeding routine sees an empty demo practice and fills it; the next reset is clean.
      const recovered = await runReset();
      expect(recovered.outcome, recovered.reason ?? '').toBe('completed');
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);

    it('a demo sign-in arriving after a failed seed repairs the database on its own', async () => {
      await runReset({ reseed: async () => { throw new Error('synthetic seed failure'); } });
      expect((await one('SELECT count(*)::int AS n FROM practices')).n).toBe(0);

      const practice = await ensureDemoPractice(); // what POST /api/demo-login calls first
      await pool.query('UPDATE users SET practice_id = $1 WHERE practice_id IS NULL', [practice.id]); // and then re-binds its account
      expect({ ...(await counts()), audit_log: 0 }).toEqual({ ...baseline, audit_log: 0 });
      expect(await fingerprint()).toBe(baselineFingerprint);
    }, 240_000);
  });
});
