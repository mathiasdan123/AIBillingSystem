/**
 * Demo-environment startup against a REAL PostgreSQL, through the REAL
 * entry point.
 *
 * The unit tests in demoEnvironmentGuard.test.ts cover the checks as
 * functions. This suite covers the wiring: it starts server/index.ts as its
 * own process, the way it runs when deployed, against scratch databases, and
 * looks at what the process did -- its exit code, what it printed, whether
 * it ever listened, and what is in the database afterwards.
 *
 * Self-skips unless DEMO_STARTUP_DATABASE_URL is set. That URL is a
 * maintenance connection (for example .../postgres) for a role that may
 * create databases; the suite creates its own uniquely named scratch
 * databases and drops them again. CI provides a postgres service.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execFileSync, type ChildProcess } from 'child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import http from 'http';
import net from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { Client } from 'pg';

const ADMIN_URL = process.env.DEMO_STARTUP_DATABASE_URL ?? '';
const run = ADMIN_URL ? describe : describe.skip;

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RUN_ID = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SENTRY_HOST = 'ingest.sentry.io';

// ---------------------------------------------------------------------------
// Scratch databases
// ---------------------------------------------------------------------------
const created: string[] = [];
let schemaStatements: string[] = [];

function urlFor(database: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  return url.toString();
}

async function withClient<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function createDatabase(label: string, options: { schema: boolean }): Promise<string> {
  const name = `demo_startup_${RUN_ID}_${label}`;
  await withClient(ADMIN_URL, (admin) => admin.query(`CREATE DATABASE ${name}`));
  created.push(name);
  const url = urlFor(name);
  if (options.schema) {
    await withClient(url, async (client) => {
      for (const statement of schemaStatements) await client.query(statement);
    });
  }
  return url;
}

// ---------------------------------------------------------------------------
// The demo database as the migration task leaves it: owned by a migration
// login, with the application connecting as a second, limited login. The
// demo application refuses to start with any login that could change the
// schema, so every demo start below uses the limited one.
// ---------------------------------------------------------------------------
const MIGRATION_ROLE = `demo_mig_${RUN_ID}`;
const RUNTIME_ROLE = `demo_app_${RUN_ID}`;
const ROLE_PASSWORD = 'synthetic-role-password-for-tests';
let rolesCreated = false;

function urlAs(role: string, database: string): string {
  const url = new URL(ADMIN_URL);
  url.username = role;
  url.password = ROLE_PASSWORD;
  url.pathname = `/${database}`;
  return url.toString();
}

function runTsx(file: string, env: Record<string, string>): { code: number | null; output: string } {
  try {
    const output = execFileSync(process.execPath, ['--import=tsx', file], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TZ: 'UTC', ...env },
      stdio: 'pipe',
      timeout: 120_000,
    }).toString();
    return { code: 0, output };
  } catch (error) {
    const failed = error as { status?: number | null; stdout?: Buffer; stderr?: Buffer };
    return { code: failed.status ?? null, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
  }
}

/**
 * A database prepared by the real migration code under the migration login.
 * Returns the connection string of the limited application login.
 */
async function createMigratedDemoDatabase(label: string, demoEnvFor: (url: string) => Record<string, string>): Promise<string> {
  const name = `demo_startup_${RUN_ID}_${label}`;
  await withClient(ADMIN_URL, async (admin) => {
    if (!rolesCreated) {
      await admin.query(`CREATE ROLE ${MIGRATION_ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
      await admin.query(`CREATE ROLE ${RUNTIME_ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
      rolesCreated = true;
    }
    await admin.query(`CREATE DATABASE ${name} OWNER ${MIGRATION_ROLE}`);
  });
  created.push(name);
  const migrationUrl = urlAs(MIGRATION_ROLE, name);
  await withClient(migrationUrl, async (client) => {
    for (const statement of schemaStatements) await client.query(statement);
  });
  const env = { ...demoEnvFor(migrationUrl), DEMO_RUNTIME_DATABASE_ROLE: RUNTIME_ROLE };
  // The whole migration, one process: check, schema push, reference data, grants, record.
  const migrate = runTsx('server/demoMigrate.ts', env);
  if (migrate.code !== 0) throw new Error(`demo migration failed: ${migrate.output}`);
  return urlAs(RUNTIME_ROLE, name);
}

const scalar = (url: string, sql: string) =>
  withClient(url, async (client) => Number((await client.query(sql)).rows[0].n));

/** 1 when the nightly reset's ledger exists in this database, else 0. */
const aiUsagePresent = (url: string) =>
  withClient(url, async (client) => Number((await client.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'demo_ops' AND table_name = 'ai_daily_usage'")).rows[0].n));
const ledgerPresent = (url: string) =>
  scalar(url, "SELECT (to_regclass('demo_ops.reset_runs') IS NOT NULL)::int AS n");
const publicTableCount = (url: string) =>
  scalar(url, "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");

// ---------------------------------------------------------------------------
// A stand-in for the error tracker: counts every request it receives.
// ---------------------------------------------------------------------------
function startIngest(): Promise<{ dsn: string; requests: () => number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    let count = 0;
    const server = http.createServer((req, res) => {
      count += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({
        dsn: `http://0123456789abcdef0123456789abcdef@127.0.0.1:${port}/42`,
        requests: () => count,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// The server, started the way it is deployed: its own process, its own
// environment. Nothing from this machine's environment is passed through
// except what a process needs to run at all.
// ---------------------------------------------------------------------------
interface Boot {
  port: number;
  output: () => string;
  exited: Promise<number | null>;
  waitForHealth: (timeoutMs?: number) => Promise<{ status: number; body: any } | null>;
  everListened: () => boolean;
  stop: () => Promise<void>;
}

const running: ChildProcess[] = [];

async function boot(env: Record<string, string>): Promise<Boot> {
  const port = await freePort();
  let output = '';
  const child = spawn(process.execPath, ['--import=tsx', 'server/index.ts'], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TZ: 'UTC',
      PORT: String(port),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.push(child);
  child.stdout!.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr!.on('data', (chunk) => { output += chunk.toString(); });
  let exitCode: number | null | undefined;
  const exited = new Promise<number | null>((resolve) => {
    child.on('exit', (code) => { exitCode = code; resolve(code); });
  });

  const health = (): Promise<{ status: number; body: any } | null> =>
    new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 3000 }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }); } catch { resolve({ status: res.statusCode ?? 0, body: null }); }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    });

  return {
    port,
    output: () => output,
    exited,
    everListened: () => /serving on port/.test(output),
    async waitForHealth(timeoutMs = 90_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && exitCode === undefined) {
        const answer = await health();
        if (answer) return answer;
        await new Promise((r) => setTimeout(r, 250));
      }
      return null;
    },
    async stop() {
      if (exitCode !== undefined) return;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(timer);
    },
  };
}

function fetchText(port: number, urlPath: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: init.method ?? 'GET',
        headers: {
          ...(init.body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(init.body) } : {}),
          ...(init.headers ?? {}),
        },
        timeout: 60_000,
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      },
    );
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

run('demo environment startup (real entry point, real Postgres)', () => {
  let clientDir = '';
  let ingest: Awaited<ReturnType<typeof startIngest>>;
  let adminHost = '';

  /** What every production-mode start needs, whichever environment it is. */
  const baseEnv = (databaseUrl: string): Record<string, string> => ({
    NODE_ENV: 'production',
    DATABASE_URL: databaseUrl,
    SESSION_SECRET: 'startup-integration-session-secret-0123456789',
    PHI_ENCRYPTION_KEY: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
    AI_PROVIDER: 'bedrock',
    AWS_REGION: 'us-east-1',
    CLIENT_BUILD_DIR: clientDir,
    DISABLE_SCHEDULER: '1',
    // Configured in EVERY start below, demo included, so that "nothing was
    // sent" always means "was not sent although it could have been".
    SENTRY_DSN: ingest.dsn,
  });

  const productionEnv = (databaseUrl: string) => ({
    ...baseEnv(databaseUrl),
    ALLOWED_ORIGINS: 'https://app.example.test',
  });

  const demoEnv = (databaseUrl: string) => ({
    ...baseEnv(databaseUrl),
    DEMO_ENVIRONMENT: 'true',
    // One build ID for the migration and every start: the recorded success is
    // for exactly this build, and the traffic gate stays closed for 'unknown'.
    RELEASE_SHA: 'synthetic-build-0001',
    DEMO_DATABASE_HOST: adminHost,
    APP_URL: 'https://demo.therapybillai.com',
    ALLOWED_ORIGINS: 'https://demo.therapybillai.com',
    DEMO_LOGIN_ENABLED: 'true',
    DEMO_ADMIN_PASSWORD: 'startup-integration-demo-password',
    DEMO_REVIEWER_PASSWORD: 'startup-integration-reviewer-password',
  });

  beforeAll(async () => {
    adminHost = new URL(ADMIN_URL).hostname.toLowerCase();

    // Schema from shared/schema.ts, generated once and applied per database.
    const out = mkdtempSync(path.join(tmpdir(), 'demo-startup-schema-'));
    execFileSync('npx', ['drizzle-kit', 'generate', '--dialect', 'postgresql', '--schema', 'shared/schema.ts', '--out', out], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
      timeout: 180_000,
    });
    const sqlFile = readdirSync(out).find((file) => file.endsWith('.sql'));
    if (!sqlFile) throw new Error(`drizzle-kit generate produced no SQL in ${out}`);
    schemaStatements = readFileSync(path.join(out, sqlFile), 'utf8')
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter(Boolean);

    // A minimal built client: the server only needs a page shell to serve.
    clientDir = mkdtempSync(path.join(tmpdir(), 'demo-startup-client-'));
    mkdirSync(path.join(clientDir, 'assets'));
    writeFileSync(
      path.join(clientDir, 'index.html'),
      '<!DOCTYPE html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>shell</title>\n  </head>\n  <body><div id="root"></div></body>\n</html>\n',
    );

    ingest = await startIngest();
  }, 240_000);

  afterAll(async () => {
    for (const child of running) {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await ingest?.close();
    await withClient(ADMIN_URL, async (admin) => {
      for (const name of created) {
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
      }
      if (rolesCreated) {
        await admin.query(`DROP ROLE IF EXISTS ${RUNTIME_ROLE}`).catch(() => {});
        await admin.query(`DROP ROLE IF EXISTS ${MIGRATION_ROLE}`).catch(() => {});
      }
    });
  }, 60_000);

  it('a migrated, empty demo database starts, restarts, and never gains a practice that is not a demo practice', async () => {
    // As the demo migration task leaves it; the application connects with
    // its own limited login.
    const url = await createMigratedDemoDatabase('empty', demoEnv);
    const sentBefore = ingest.requests();
    const nonDemo = () => scalar(url, 'SELECT count(*)::int AS n FROM practices WHERE is_demo IS NOT TRUE');
    const total = () => scalar(url, 'SELECT count(*)::int AS n FROM practices');

    // First start.
    const first = await boot(demoEnv(url));
    const firstHealth = await first.waitForHealth();
    expect(firstHealth, first.output()).not.toBeNull();
    expect(firstHealth!.status).toBe(200);
    expect(firstHealth!.body.environment).toBe('demo');
    expect(first.output()).toMatch(/Demo environment configuration checks passed/);
    expect(first.output()).toMatch(/Demo environment database check passed/);
    expect(first.output()).toMatch(/Demo environment migration record, schema, reference data and database login checks passed/);
    // The demo application seeds nothing and runs no schema statement at startup.
    expect(first.output()).not.toMatch(/Running schema migrations|Schema migrations complete|Reference data seeded|permission denied|must be owner/);
    // This task is opted out of scheduled work (DISABLE_SCHEDULER=1): the
    // demo reset timer is not registered on it either, and it says so.
    const optOut = Date.now() + 10_000;
    while (Date.now() < optOut && !/Demo nightly reset not scheduled/.test(first.output())) await new Promise((r) => setTimeout(r, 200));
    expect(first.output()).toMatch(/Demo nightly reset not scheduled on this task: DISABLE_SCHEDULER=1/);
    expect(first.output()).not.toMatch(/Demo nightly reset scheduled/);
    expect(first.output()).not.toMatch(/Demo nightly reset(:| completed| FAILED| MISSED)/);
    expect(await total()).toBe(0);

    // The page shell is marked as demo on every path that returns it -- the
    // root, the file asked for by name, and an application route -- and
    // pages may not reach the error tracker.
    for (const urlPath of ['/', '/index.html', '/patients/123']) {
      const page = await fetchText(first.port, urlPath);
      expect(page.status, urlPath).toBe(200);
      expect(page.text, urlPath).toContain('<meta name="app-environment" content="demo" />');
      expect(String(page.headers['cache-control']), urlPath).toMatch(/no-store/);
      expect(String(page.headers['content-security-policy']), urlPath).not.toContain(SENTRY_HOST);
    }
    await first.stop();

    // Restart on the same database.
    const second = await boot(demoEnv(url));
    const secondHealth = await second.waitForHealth();
    expect(secondHealth, second.output()).not.toBeNull();
    expect(secondHealth!.status).toBe(200);
    expect(await total()).toBe(0);

    // The demo sign-in creates the one practice this database may hold.
    const login = await fetchText(second.port, '/api/demo-login', { method: 'POST', body: '{}' });
    expect(login.status, login.text).toBe(200);
    expect(await total()).toBe(1);
    expect(await nonDemo()).toBe(0);
    await second.stop();

    // Restart with the demo practice present: still accepted.
    const third = await boot(demoEnv(url));
    const thirdHealth = await third.waitForHealth();
    expect(thirdHealth, third.output()).not.toBeNull();
    expect(thirdHealth!.status).toBe(200);
    expect(thirdHealth!.body.environment).toBe('demo');
    expect(await total()).toBe(1);
    expect(await nonDemo()).toBe(0);
    await third.stop();

    // Three starts with a DSN configured, and nothing went to the tracker.
    expect(ingest.requests() - sentBefore).toBe(0);
  }, 420_000);

  it('a database holding a practice that is not a demo practice is refused before seeding or listening', async () => {
    const url = await createDatabase('nondemo', { schema: true });
    await withClient(url, (client) =>
      client.query("INSERT INTO practices (name, is_demo) VALUES ('Fixture Practice (not demo)', false)"),
    );
    const cptBefore = await scalar(url, 'SELECT count(*)::int AS n FROM cpt_codes');
    const sentBefore = ingest.requests();

    const attempt = await boot(demoEnv(url));
    const code = await attempt.exited;

    expect(code, attempt.output()).toBe(1);
    expect(attempt.output()).toMatch(/holds a practice that is not a demo practice/);
    // Never reached the seeder...
    expect(attempt.output()).not.toMatch(/Schema migrations complete|Using existing practice|sample practice/);
    expect(await scalar(url, 'SELECT count(*)::int AS n FROM cpt_codes')).toBe(cptBefore);
    expect(await scalar(url, 'SELECT count(*)::int AS n FROM practices')).toBe(1);
    // ...and never listened.
    expect(attempt.everListened()).toBe(false);
    expect(ingest.requests() - sentBefore).toBe(0);
  }, 180_000);

  it('a database with no schema is refused: no start, no health answer, nothing created', async () => {
    const url = await createDatabase('noschema', { schema: false });
    expect(await publicTableCount(url)).toBe(0);

    const attempt = await boot(demoEnv(url));
    const health = await attempt.waitForHealth(60_000); // returns null once the process has exited
    const code = await attempt.exited;

    expect(health, attempt.output()).toBeNull();
    expect(code).toBe(1);
    expect(attempt.output()).toMatch(/has no schema yet/);
    expect(attempt.everListened()).toBe(false);
    expect(await publicTableCount(url)).toBe(0);
  }, 180_000);

  it('with the switch off, startup is as before: sample practice seeded, reporting on, no demo marker', async () => {
    const url = await createDatabase('off', { schema: true });

    const server = await boot(productionEnv(url));
    const health = await server.waitForHealth();
    expect(health, server.output()).not.toBeNull();
    expect(health!.status).toBe(200);
    expect(health!.body.environment).toBe('production');
    expect(server.output()).not.toMatch(/Demo environment/);
    expect(server.output()).toMatch(/Sentry error tracking initialized/);

    // The seeder still creates its sample practice, which is not a demo practice.
    expect(await scalar(url, 'SELECT count(*)::int AS n FROM practices')).toBe(1);
    expect(await scalar(url, 'SELECT count(*)::int AS n FROM practices WHERE is_demo IS NOT TRUE')).toBe(1);

    for (const urlPath of ['/', '/index.html', '/patients/123']) {
      const page = await fetchText(server.port, urlPath);
      expect(page.status, urlPath).toBe(200);
      expect(page.text, urlPath).not.toContain('app-environment');
      expect(String(page.headers['content-security-policy']), urlPath).toContain(SENTRY_HOST);
    }

    // Demo sign-in stays off unless it is switched on.
    const login = await fetchText(server.port, '/api/demo-login', { method: 'POST', body: '{}' });
    expect(login.status).toBe(404);
    await server.stop();
  }, 240_000);

  describe('scheduled jobs and outbound mail', () => {
    // The scheduler's leader lock, as PostgreSQL sees it for one database.
    const SCHEDULER_LOCKS =
      "SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database " +
      "WHERE l.locktype = 'advisory' AND l.objid = 728104953 AND d.datname = current_database()";
    // A stand-in mail server: counts connections, accepts nothing.
    let mailPort = 0;
    let mailConnections = 0;
    let mailServer: net.Server;
    const CONTACT = JSON.stringify({ name: 'Fixture Person', email: 'fixture.person@example.test', message: 'Fixture message' });

    beforeAll(async () => {
      mailServer = net.createServer((socket) => {
        mailConnections += 1;
        socket.on('error', () => {});
        socket.end('421 fixture listener\r\n');
      });
      await new Promise<void>((resolve) => mailServer.listen(0, '127.0.0.1', resolve));
      mailPort = (mailServer.address() as net.AddressInfo).port;
    });
    afterAll(async () => {
      await new Promise<void>((resolve) => mailServer.close(() => resolve()));
    });

    it('demo: no job is registered, the leader lock is never taken, and the contact form sends nothing and does not claim to', async () => {
      // As the demo migration task leaves it before the app starts.
      const url = await createMigratedDemoDatabase('nojobs', demoEnv);
      // The suite's other starts opt out of the scheduler; these two leave it on.
      const server = await boot({ ...demoEnv(url), DISABLE_SCHEDULER: '', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mailPort) });
      expect(await server.waitForHealth(), server.output()).not.toBeNull();

      // Give an election (which runs right after listening when the scheduler is on) time to happen.
      await new Promise((r) => setTimeout(r, 4000));
      expect(server.output()).toMatch(/Scheduler not started: the demo environment runs no scheduled jobs/);
      expect(server.output()).not.toMatch(/Scheduler disabled via DISABLE_SCHEDULER/);
      expect(server.output()).not.toMatch(/acquired leadership/);
      expect(server.output()).not.toMatch(/registering jobs/);
      expect(await scalar(url, SCHEDULER_LOCKS)).toBe(0);

      // The one job the demo environment does have: registered once, for 03:00 Eastern.
      const scheduled = server.output().match(/Demo nightly reset scheduled.*/g) ?? [];
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]).toMatch(/demoNightlyReset/);
      expect(scheduled[0]).toMatch(/America\/New_York/);
      const nextRun = /"nextRun":"([^"]+)"/.exec(scheduled[0])?.[1] ?? /nextRun[=: ]+"?([0-9T:.Z-]+)/.exec(scheduled[0])?.[1];
      expect(nextRun, scheduled[0]).toBeTruthy();
      const local = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(new Date(nextRun!));
      expect(local).toBe('03:00');
      expect(new Date(nextRun!).getTime() - Date.now()).toBeLessThanOrEqual(25 * 3_600_000);
      // The one call after start, on a database where no reset has ever run.
      // What it says depends on the hour this test runs at: before 03:00
      // Eastern nothing is due; from 03:00:00 to 03:14:59 the reset runs;
      // after that the morning's reset is reported as missed. In no case
      // is it reported as failed, and outside the window nothing is removed.
      const reconcile = Date.now() + 20_000;
      while (Date.now() < reconcile && !/Demo nightly reset(:| completed| MISSED)/.test(server.output().replace(/Demo nightly reset scheduled/g, ''))) {
        await new Promise((r) => setTimeout(r, 250));
      }
      const said = server.output();
      expect(said).toMatch(/Demo nightly reset: nothing done \(not_due\)|Demo nightly reset completed|Demo nightly reset MISSED: nothing was removed/);
      expect(said).not.toMatch(/Demo nightly reset FAILED/);
      if (/Demo nightly reset MISSED/.test(said) || /nothing done \(not_due\)/.test(said)) {
        expect(await scalar(url, 'SELECT count(*)::int AS n FROM demo_ops.reset_runs')).toBe(0);
      }

      // The run-time flag the banner reads.
      const release = JSON.parse((await fetchText(server.port, '/api/release')).text);
      expect(release.demo).toBe(true);
      expect(JSON.parse((await fetchText(server.port, '/api/health')).text).demo).toBe(true);

      const before = mailConnections;
      const contact = await fetchText(server.port, '/api/contact', { method: 'POST', body: CONTACT });
      expect(contact.status).toBe(503);
      expect(JSON.parse(contact.text).success).toBe(false);
      expect(mailConnections).toBe(before);
      await server.stop();
    }, 240_000);

    it('switch off (control): the scheduler takes the leader lock and registers its jobs; an unconfigured contact form behaves as before and sends nothing', async () => {
      const url = await createDatabase('jobs', { schema: true });
      // The suite's other starts opt out of the scheduler; these two leave it on.
      const server = await boot({ ...productionEnv(url), DISABLE_SCHEDULER: '', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mailPort) });
      expect(await server.waitForHealth(), server.output()).not.toBeNull();

      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && !/acquired leadership, registering jobs/.test(server.output())) {
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(server.output()).toMatch(/acquired leadership, registering jobs/);
      expect(server.output()).not.toMatch(/Scheduler not started/);
      expect(await scalar(url, SCHEDULER_LOCKS)).toBe(1);

      // No nightly reset outside the demo environment, and the banner flag is off.
      expect(server.output()).not.toMatch(/Demo nightly reset/);
      expect(server.output()).not.toMatch(/demoNightlyReset/);
      const release = JSON.parse((await fetchText(server.port, '/api/release')).text);
      expect(release.demo).toBe(false);
      expect(JSON.parse((await fetchText(server.port, '/api/health')).text).demo).toBe(false);
      expect((await fetchText(server.port, '/')).text).not.toMatch(/app-environment/);

      // No mail credentials are configured, so this is the existing
      // "logged, not emailed" answer; nothing is sent.
      const before = mailConnections;
      const contact = await fetchText(server.port, '/api/contact', { method: 'POST', body: CONTACT });
      expect(contact.status).toBe(200);
      expect(JSON.parse(contact.text).success).toBe(true);
      expect(mailConnections).toBe(before);
      await server.stop();
    }, 240_000);
  });

  describe('application address and browser origins', () => {
    const DEMO_ORIGIN = 'https://demo.therapybillai.com';
    const PRODUCTION_ORIGIN = 'https://app.therapybillai.com';
    const allowOrigin = async (port: number, origin: string) =>
      (await fetchText(port, '/api/health', { headers: { Origin: origin } })).headers['access-control-allow-origin'];

    it('demo: only its own configured origin is allowed, and a redirect goes to the configured address, not the request host', async () => {
      const url = await createMigratedDemoDatabase('origin', demoEnv);
      const server = await boot(demoEnv(url));
      expect(await server.waitForHealth(), server.output()).not.toBeNull();

      expect(await allowOrigin(server.port, DEMO_ORIGIN)).toBe(DEMO_ORIGIN);
      for (const origin of [PRODUCTION_ORIGIN, 'https://attacker.example.test', 'https://demo.therapybillai.com.attacker.example.test', 'http://demo.therapybillai.com', 'http://localhost:5000']) {
        expect(await allowOrigin(server.port, origin), origin).toBeUndefined();
      }

      const redirect = await fetchText(server.port, '/patients/123?x=1', {
        headers: { 'X-Forwarded-Proto': 'http', Host: 'attacker.example.test', 'X-Forwarded-Host': 'attacker.example.test' },
      });
      expect(redirect.status).toBe(301);
      expect(redirect.headers.location).toBe(`${DEMO_ORIGIN}/patients/123?x=1`);
      await server.stop();
    }, 240_000);

    let badAddressCase = 0;
    it.each([
      ['APP_URL without https', { APP_URL: 'http://demo.therapybillai.com' }, /APP_URL must use https/],
      ['APP_URL with a path', { APP_URL: 'https://demo.therapybillai.com/app' }, /APP_URL must not contain a path/],
      ['APP_URL that is not a URL', { APP_URL: 'demo.therapybillai.com' }, /APP_URL is not a readable URL/],
      ['APP_URL unset', { APP_URL: '' }, /APP_URL must be set in the demo environment/],
      ['APP_URL naming production', { APP_URL: 'https://app.therapybillai.com', ALLOWED_ORIGINS: 'https://app.therapybillai.com' }, /APP_URL points at the production application/],
      ['BASE_URL naming another address', { BASE_URL: 'https://other.example.test' }, /BASE_URL does not match APP_URL/],
      ['ALLOWED_ORIGINS with a second origin', { ALLOWED_ORIGINS: 'https://demo.therapybillai.com,https://other.example.test' }, /ALLOWED_ORIGINS must contain only the address in APP_URL/],
      ['ALLOWED_ORIGINS unset', { ALLOWED_ORIGINS: '' }, /ALLOWED_ORIGINS must be set to the demo address/],
      // Equivalent spellings, each with ALLOWED_ORIGINS set to the very same text.
      ['production written with a trailing dot', { APP_URL: 'https://app.therapybillai.com.', ALLOWED_ORIGINS: 'https://app.therapybillai.com.' }, /APP_URL points at the production application/],
      ['production on another port', { APP_URL: 'https://app.therapybillai.com:8443', ALLOWED_ORIGINS: 'https://app.therapybillai.com:8443' }, /APP_URL points at the production application/],
      ['localhost with a trailing dot', { APP_URL: 'https://localhost.', ALLOWED_ORIGINS: 'https://localhost.' }, /APP_URL must not be a local address/],
      ['another loopback address', { APP_URL: 'https://127.0.0.2', ALLOWED_ORIGINS: 'https://127.0.0.2' }, /APP_URL must not be a local address/],
      ['a short-form loopback address', { APP_URL: 'https://127.1', ALLOWED_ORIGINS: 'https://127.1' }, /APP_URL must not be a local address/],
      ['the IPv6 loopback address', { APP_URL: 'https://[::1]', ALLOWED_ORIGINS: 'https://[::1]' }, /APP_URL must not be a local address/],
      ['the IPv4-mapped loopback address', { APP_URL: 'https://[::ffff:127.0.0.1]', ALLOWED_ORIGINS: 'https://[::ffff:127.0.0.1]' }, /APP_URL must not be a local address/],
      ['the unspecified address', { APP_URL: 'https://0.0.0.0', ALLOWED_ORIGINS: 'https://0.0.0.0' }, /APP_URL must not be a local address/],
      ['an address that is not the approved one', { APP_URL: 'https://demo.example.com', ALLOWED_ORIGINS: 'https://demo.example.com' }, /APP_URL must be https:\/\/demo\.therapybillai\.com in the demo environment/],
      ['a reserved test name', { APP_URL: 'https://demo.example.test', ALLOWED_ORIGINS: 'https://demo.example.test' }, /APP_URL must be https:\/\/demo\.therapybillai\.com in the demo environment/],
      ['the approved address with a trailing dot', { APP_URL: 'https://demo.therapybillai.com.', ALLOWED_ORIGINS: 'https://demo.therapybillai.com.' }, /APP_URL must be https:\/\/demo\.therapybillai\.com in the demo environment/],
    ])('demo with %s does not start', async (_label, overrides, message) => {
      const url = await createDatabase(`badaddr${(badAddressCase += 1)}`, { schema: true });
      const before = await scalar(url, 'SELECT count(*)::int AS n FROM cpt_codes');
      const server = await boot({ ...demoEnv(url), ...overrides });
      expect(await server.exited).toBe(1);
      expect(server.output()).toMatch(/demo environment configuration refused/);
      expect(server.output()).toMatch(message);
      expect(server.everListened()).toBe(false);
      expect(await scalar(url, 'SELECT count(*)::int AS n FROM cpt_codes')).toBe(before);
    }, 120_000);

    it('switch off, APP_URL unset (production today): starts, warns, and origins and redirects behave as before', async () => {
      const url = await createDatabase('noaddr', { schema: true });
      const server = await boot(productionEnv(url));
      const health = await server.waitForHealth();
      expect(health, server.output()).not.toBeNull();
      expect(health!.status).toBe(200);
      expect(server.output()).toMatch(/APP_URL is not set: links are built with each feature's previous fallback/);
      expect(server.output()).toMatch(/Production security checks passed/);

      expect(await allowOrigin(server.port, PRODUCTION_ORIGIN)).toBe(PRODUCTION_ORIGIN);
      expect(await allowOrigin(server.port, 'https://app.example.test')).toBe('https://app.example.test'); // its ALLOWED_ORIGINS entry
      expect(await allowOrigin(server.port, 'https://attacker.example.test')).toBeUndefined();

      const redirect = await fetchText(server.port, '/patients/123', { headers: { 'X-Forwarded-Proto': 'http', Host: 'app.example.test' } });
      expect(redirect.status).toBe(301);
      expect(redirect.headers.location).toBe('https://app.example.test/patients/123');
      await server.stop();
    }, 240_000);

    it('switch off, APP_URL set (production after the change): starts with no address warning', async () => {
      const url = await createDatabase('addr', { schema: true });
      const server = await boot({ ...productionEnv(url), APP_URL: 'https://app.example.test' });
      expect(await server.waitForHealth(), server.output()).not.toBeNull();
      expect(server.output()).not.toMatch(/APP_URL is not set/);
      expect(server.output()).not.toMatch(/is being ignored/);
      await server.stop();
    }, 240_000);

    it('switch off, malformed APP_URL: still starts, says it is ignored', async () => {
      const url = await createDatabase('malformed', { schema: true });
      const server = await boot({ ...productionEnv(url), APP_URL: 'app.example.test/home' });
      const health = await server.waitForHealth();
      expect(health, server.output()).not.toBeNull();
      expect(health!.status).toBe(200);
      expect(server.output()).toMatch(/APP_URL is not a readable URL; it is being ignored/);
      await server.stop();
    }, 240_000);
  });

  describe('error reporting', () => {
    // The same failure in both environments: the built client is missing, so
    // startup fails after the checks and reaches the path that reports a
    // fatal startup error. With the switch off that report is sent (which
    // proves this test can see a send). In demo, with the same DSN, it is not.
    const missingClient = () => path.join(clientDir, 'does-not-exist');

    it('control: with the switch off, a startup failure is reported', async () => {
      const url = await createDatabase('report_off', { schema: true });
      const sentBefore = ingest.requests();

      const attempt = await boot({ ...productionEnv(url), CLIENT_BUILD_DIR: missingClient() });
      const code = await attempt.exited;

      expect(code, attempt.output()).toBe(1);
      expect(attempt.output()).toMatch(/Fatal startup error/);
      expect(ingest.requests() - sentBefore).toBeGreaterThan(0);
    }, 180_000);

    it('demo: the same failure with the same DSN sends nothing', async () => {
      const url = await createMigratedDemoDatabase('report_demo', demoEnv);
      const sentBefore = ingest.requests();

      const attempt = await boot({ ...demoEnv(url), CLIENT_BUILD_DIR: missingClient() });
      const code = await attempt.exited;

      expect(code, attempt.output()).toBe(1);
      expect(attempt.output()).toMatch(/Fatal startup error/);
      expect(attempt.output()).toMatch(/Error reporting is off in the demo environment/);
      expect(attempt.output()).not.toMatch(/Sentry error tracking initialized/);
      // Give a late send every chance to arrive before counting.
      await new Promise((r) => setTimeout(r, 3000));
      expect(ingest.requests() - sentBefore).toBe(0);
    }, 180_000);
  });

  describe('schema push', () => {
    const runNode = (args: string[], env: Record<string, string>) =>
      new Promise<{ code: number | null; output: string }>((resolve) => {
        const child = spawn(args[0], args.slice(1), {
          cwd: REPO_ROOT,
          env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout!.on('data', (chunk) => { output += chunk.toString(); });
        child.stderr!.on('data', (chunk) => { output += chunk.toString(); });
        child.on('exit', (code) => resolve({ code, output }));
      });
    const guard = (env: Record<string, string>) =>
      runNode([process.execPath, '--import=tsx', 'server/demoMigrationGuard.ts'], env);

    it('the pre-migration check passes on a demo database with no schema yet', async () => {
      const url = await createDatabase('guard_new', { schema: false });
      const result = await guard(demoEnv(url));
      expect(result.code, result.output).toBe(0);
      expect(result.output).toMatch(/Demo pre-migration check passed/);
      // A check on its own writes nothing: no ledger, no hold, no schema.
      expect(await ledgerPresent(url)).toBe(0);
      expect(await aiUsagePresent(url)).toBe(0);
      expect(await publicTableCount(url)).toBe(0);
    }, 120_000);

    it('the pre-migration check refuses a database holding a practice that is not a demo practice', async () => {
      const url = await createDatabase('guard_nondemo', { schema: true });
      await withClient(url, (client) => client.query("INSERT INTO practices (name, is_demo) VALUES ('Fixture', false)"));
      const result = await guard(demoEnv(url));
      expect(result.code, result.output).toBe(1);
      expect(result.output).toMatch(/not a demo practice/);
      expect(await ledgerPresent(url)).toBe(0); // a refused check creates nothing
      expect(await aiUsagePresent(url)).toBe(0);
    }, 120_000);

    it('the pre-migration check refuses a host other than the one named for the demo, and refuses to run outside demo', async () => {
      const url = await createDatabase('guard_host', { schema: false });
      const wrongHost = await guard({ ...demoEnv(url), DEMO_DATABASE_HOST: 'some-other-host.example.test' });
      expect(wrongHost.code, wrongHost.output).toBe(1);
      expect(wrongHost.output).toMatch(/DEMO_DATABASE_HOST/);

      const outsideDemo = await guard(productionEnv(url));
      expect(outsideDemo.code, outsideDemo.output).toBe(1);
      expect(outsideDemo.output).toMatch(/demo environment only/);
      expect(await ledgerPresent(url)).toBe(0);
      expect(await aiUsagePresent(url)).toBe(0);
    }, 120_000);

    describe('the packaged command: npm run db:push:demo -- --force', () => {
      // The files the deployed image holds for a schema push, and nothing
      // else: package.json, drizzle.config.ts, shared/, node_modules, and
      // the check as BUILT JavaScript at dist/demoMigrationGuard.js (same
      // esbuild settings as scripts/build-server.mjs and the Dockerfile).
      // No server/ source and no TypeScript runner are involved.
      let layout = '';
      const command = ['npm', 'run', 'db:push:demo', '--', '--force'];
      const runPackaged = (env: Record<string, string>) => runNodeIn(layout, command, env);
      const runNodeIn = (cwd: string, args: string[], env: Record<string, string>) =>
        new Promise<{ code: number | null; output: string }>((resolve) => {
          const child = spawn(args[0], args.slice(1), {
            cwd,
            env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let output = '';
          child.stdout!.on('data', (chunk) => { output += chunk.toString(); });
          child.stderr!.on('data', (chunk) => { output += chunk.toString(); });
          child.on('exit', (code) => resolve({ code, output }));
        });

      beforeAll(() => {
        layout = mkdtempSync(path.join(tmpdir(), 'demo-push-image-'));
        copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(layout, 'package.json'));
        copyFileSync(path.join(REPO_ROOT, 'drizzle.config.ts'), path.join(layout, 'drizzle.config.ts'));
        symlinkSync(path.join(REPO_ROOT, 'shared'), path.join(layout, 'shared'), 'dir');
        symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(layout, 'node_modules'), 'dir');
        execFileSync(
          path.join(REPO_ROOT, 'node_modules', '.bin', 'esbuild'),
          [
            path.join(REPO_ROOT, 'server', 'demoMigrationGuard.ts'),
            '--bundle', '--platform=node', '--format=esm', '--packages=external',
            `--outfile=${path.join(layout, 'dist', 'demoMigrationGuard.js')}`,
          ],
          { cwd: REPO_ROOT, stdio: 'pipe' },
        );
      }, 120_000);

      it('on an empty demo database: check passes, push runs, the schema exists; and it can be run again', async () => {
        const url = await createDatabase('packaged_ok', { schema: false });
        expect(await publicTableCount(url)).toBe(0);

        // The push applies the schema but records no success: it ends with its retry hold in place (exit 1).
        const first = await runPackaged(demoEnv(url));
        expect(first.code, first.output).toBe(1);
        expect(first.output).toMatch(/Demo pre-migration check passed/);
        expect(first.output).toMatch(/retry hold for this run is still in place/);

        const expectedTables = schemaStatements.filter((statement) => /^CREATE TABLE /i.test(statement)).length;
        expect(expectedTables).toBeGreaterThan(50);
        expect(await publicTableCount(url)).toBe(expectedTables);
        expect(
          await scalar(url, "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'practices' AND column_name = 'is_demo'"),
        ).toBe(1);
        expect(await scalar(url, 'SELECT count(*)::int AS n FROM practices')).toBe(0);

        // The ledger was created by the check, before the push, on a clean
        // database; the push neither created it in public nor removed it.
        expect(await ledgerPresent(url)).toBe(1);
        expect(await aiUsagePresent(url)).toBe(1);
        expect(await scalar(url, "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE '%reset_runs%'")).toBe(0);
        expect(
          await withClient(url, async (client) => (await client.query(
            "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'demo_ops' AND table_name = 'reset_runs'",
          )).rows[0].cols),
        ).toBe('id,reset_date,status,removed_at,removed_rows,completed_at,seeded_practice_ref,recovery_attempts,last_failure');
        await withClient(url, (client) => client.query("INSERT INTO demo_ops.reset_runs (reset_date, status, removed_at) VALUES ('2027-01-05', 'completed', now())"));

        // The same command against the now-held database: refused (exit 76), nothing changed.
        const second = await runPackaged(demoEnv(url));
        expect(second.code, second.output).toBe(76);
        expect(await publicTableCount(url)).toBe(expectedTables);
        // The ledger and what it records survive a later push.
        expect(await scalar(url, 'SELECT count(*)::int AS n FROM demo_ops.reset_runs')).toBe(1);
      }, 300_000);

      it('a DIRECT_URL that is not the demo host is rejected and neither database is changed', async () => {
        const named = await createDatabase('packaged_named', { schema: false });
        const other = await createDatabase('packaged_other', { schema: false });
        // The same server under a different host name: a different host as
        // far as the rule is concerned, and reachable, so a push that got
        // through WOULD create tables there.
        const otherUrl = new URL(other);
        otherUrl.hostname = adminHost === '127.0.0.1' ? 'localhost' : '127.0.0.1';
        expect(await withClient(otherUrl.toString(), async (client) => (await client.query('SELECT 1 AS ok')).rows[0].ok)).toBe(1);

        const result = await runPackaged({ ...demoEnv(named), DIRECT_URL: otherUrl.toString() });
        expect(result.code, result.output).not.toBe(0);
        expect(result.output).toMatch(/DIRECT_URL does not point at the host named by DEMO_DATABASE_HOST/);
        expect(result.output).not.toMatch(/Demo pre-migration check passed/);
        expect(await publicTableCount(named)).toBe(0);
        expect(await publicTableCount(other)).toBe(0);
        expect(await ledgerPresent(named)).toBe(0);
        expect(await aiUsagePresent(named)).toBe(0);
        expect(await ledgerPresent(other)).toBe(0);
        expect(await aiUsagePresent(other)).toBe(0);
      }, 180_000);

      it('a non-demo fixture stops the packaged command before the push', async () => {
        const url = await createDatabase('packaged_nondemo', { schema: true });
        await withClient(url, (client) => client.query("INSERT INTO practices (name, is_demo) VALUES ('Fixture', false)"));
        const result = await runPackaged(demoEnv(url));
        expect(result.code, result.output).not.toBe(0);
        expect(result.output).toMatch(/not a demo practice/);
        expect(await ledgerPresent(url)).toBe(0);
        expect(await aiUsagePresent(url)).toBe(0);
      }, 180_000);

      it('the plain push outside the demo environment (production\'s command) creates no ledger and no extra table', async () => {
        const url = await createDatabase('packaged_prod', { schema: false });
        const result = await runNodeIn(layout, ['npx', 'drizzle-kit', 'push', '--force'], productionEnv(url));
        expect(result.code, result.output).toBe(0);
        const expectedTables = schemaStatements.filter((statement) => /^CREATE TABLE /i.test(statement)).length;
        expect(await publicTableCount(url)).toBe(expectedTables);
        expect(await ledgerPresent(url)).toBe(0);
        expect(await aiUsagePresent(url)).toBe(0);
        expect(await scalar(url, "SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name = 'demo_ops'")).toBe(0);
        expect(await scalar(url, "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name LIKE '%reset_runs%'")).toBe(0);
      }, 300_000);
    });

    it('a schema push in the demo environment that skipped the check is refused and creates nothing', async () => {
      const url = await createDatabase('push_unguarded', { schema: false });
      const result = await runNode(['npx', 'drizzle-kit', 'push', '--force'], demoEnv(url));
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toMatch(/db:push:demo/);
      expect(await publicTableCount(url)).toBe(0);
    }, 180_000);
  });
});
