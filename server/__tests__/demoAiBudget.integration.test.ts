/**
 * The demo AI daily budget against a real disposable Postgres, with a fake
 * provider.
 *
 * Real: the model client exactly as the server builds it (createAiClient,
 * Bedrock and first-party), the guard, the admit statement, the table as
 * the demo pre-migration check creates it. Fake: the provider. fetch is
 * replaced process-wide and counted, so "reached the provider" means "fetch
 * was called". Competing tasks are separate OS processes.
 *
 * Self-skips unless DEMO_STARTUP_DATABASE_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { execFile } from 'child_process';
import path from 'path';
import { Client, Pool } from 'pg';

const ADMIN_URL = process.env.DEMO_STARTUP_DATABASE_URL ?? '';
const run = ADMIN_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WORKER = path.join(REPO_ROOT, 'server', '__tests__', 'fixtures', 'demoAiBudgetWorker.ts');
const DB_NAME = `demo_ai_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const dbUrl = () => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB_NAME}`;
  return url.toString();
};

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// The one real service driven end to end below reads a treatment plan first.
vi.mock('../storage', () => ({
  storage: {
    getPatient: vi.fn(async () => ({ id: 1, practiceId: 1, firstName: 'Synthetic', lastName: 'Fixture' })),
    getActiveTreatmentPlan: vi.fn(async () => null),
    getTreatmentGoals: vi.fn(async () => []),
  },
}));

const FAKE_AWS = {
  AWS_ACCESS_KEY_ID: 'AKIAFAKEFAKEFAKEFAKE',
  AWS_SECRET_ACCESS_KEY: 'fake-secret-for-tests-only',
  AWS_REGION: 'us-east-1',
  AWS_EC2_METADATA_DISABLED: 'true',
};

interface WorkerResult { tally: Record<string, number>; fetches: number; installed: boolean; installError: string | null }

/** Start one task process. `env` is the whole environment it sees, apart from PATH and HOME. */
function task(args: { calls: number; guard: boolean; startAt?: number }, env: Record<string, string>): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', WORKER, JSON.stringify({ ...args, url: dbUrl() })],
      { cwd: REPO_ROOT, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...FAKE_AWS, ...env }, timeout: 90_000 },
      (error, stdout, stderr) => {
        const line = stdout.trim().split('\n').pop() ?? '';
        try {
          resolve(JSON.parse(line) as WorkerResult);
        } catch {
          reject(new Error(`task did not report: ${error?.message ?? ''} ${stderr.slice(0, 400)}`));
        }
      },
    );
  });
}
const DEMO_TASK_ENV = { DEMO_ENVIRONMENT: 'true', AI_PROVIDER: 'bedrock', NODE_ENV: 'production' };

run('demo AI daily budget (real Postgres, fake provider)', () => {
  let pool: Pool;
  let budget: typeof import('../services/demoAiBudget');
  let createAiClient: typeof import('../services/aiProvider').createAiClient;
  let fetches: Array<{ url: string }> = [];
  let respond: () => Response;
  const realFetch = globalThis.fetch;
  const saved: Record<string, string | undefined> = {};

  const okBody = () =>
    new Response(
      JSON.stringify({
        id: 'msg_fake', type: 'message', role: 'assistant', model: 'fake',
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const usage = () => q('SELECT usage_date::text AS day, admitted FROM demo_ops.ai_daily_usage ORDER BY usage_date');
  const admit = (options: Record<string, unknown> = {}) =>
    budget.admitDemoAiCall({ query: (text, values) => pool.query(text, values), ...options });
  const call = (client: ReturnType<typeof createAiClient>) =>
    client.messages.create({ model: 'claude-haiku-4-5', max_tokens: 8, messages: [{ role: 'user', content: 'synthetic' }] });
  const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (error: unknown) => budget.demoAiRefusalOf(error)?.code ?? `other:${(error as Error)?.name}`);

  beforeAll(async () => {
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    await admin.end();
    const setup = new Client({ connectionString: dbUrl() });
    await setup.connect();
    // The table, created the way the demo pre-migration check creates it.
    await (await import('../services/demoEnvironment')).provisionDemoAiUsage((text) => setup.query(text));
    await setup.end();
    pool = new Pool({ connectionString: dbUrl(), max: 10 });

    for (const [name, value] of Object.entries({ ...FAKE_AWS, ...DEMO_TASK_ENV })) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    saved.DEMO_AI_DAILY_LIMIT = process.env.DEMO_AI_DAILY_LIMIT;
    delete process.env.DEMO_AI_DAILY_LIMIT;
    globalThis.fetch = (async (input: unknown) => {
      fetches.push({ url: String((input as { url?: string })?.url ?? input) });
      return respond();
    }) as typeof fetch;
    budget = await import('../services/demoAiBudget');
    ({ createAiClient } = await import('../services/aiProvider'));
    budget.installDemoAiBudgetGuard(() => admit());
  }, 120_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await pool?.end();
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE demo_ops.ai_daily_usage');
    fetches = [];
    respond = okBody;
    delete process.env.DEMO_AI_DAILY_LIMIT;
    budget.installDemoAiBudgetGuard(() => admit());
  });

  describe('one task', () => {
    it('calls 1 to 50 are admitted and reach the provider; 51 to 60 are refused and never do', async () => {
      const client = createAiClient();
      for (let n = 1; n <= 50; n++) {
        expect(await outcome(call(client))).toBe('ok');
        expect(fetches).toHaveLength(n);
        expect((await usage())[0].admitted).toBe(n);
      }
      for (let n = 51; n <= 60; n++) {
        expect(await outcome(call(client))).toBe('demo_ai_daily_limit');
      }
      expect(fetches).toHaveLength(50);
      expect((await usage())[0].admitted).toBe(50);
    }, 120_000);

    it('the refusal is a 429 with fixed text, and names no visitor data', async () => {
      await q("INSERT INTO demo_ops.ai_daily_usage (usage_date, admitted) VALUES ((clock_timestamp() AT TIME ZONE 'America/New_York')::date, 50)");
      const error = await call(createAiClient()).catch((e: unknown) => e as Error & { status?: number });
      expect(error).toBeInstanceOf(budget.DemoAiLimitReached);
      expect((error as { status?: number }).status).toBe(429);
      expect((error as Error).message).toBe('The demo has used its AI requests for today. They are available again after midnight Eastern.');
      expect(fetches).toHaveLength(0);
    });

    it('a streamed call is one unit, and is refused the same way without reaching the provider', async () => {
      process.env.AI_PROVIDER = 'anthropic';
      process.env.ANTHROPIC_API_KEY = 'fake-key-for-tests-only';
      try {
        const sse = [
          ['message_start', { type: 'message_start', message: { id: 'msg_fake', type: 'message', role: 'assistant', model: 'fake', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
          ['message_stop', { type: 'message_stop' }],
        ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
        respond = () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        const client = createAiClient();
        const stream = () => client.messages.stream({ model: 'claude-haiku-4-5', max_tokens: 8, messages: [{ role: 'user', content: 'synthetic' }] }).finalMessage();
        const message = await stream();
        expect(message.content[0]).toMatchObject({ type: 'text', text: 'ok' });
        expect(fetches).toHaveLength(1);
        expect((await usage())[0].admitted).toBe(1);

        await q('UPDATE demo_ops.ai_daily_usage SET admitted = 50');
        expect(await outcome(stream())).toBe('demo_ai_daily_limit');
        expect(fetches).toHaveLength(1);
      } finally {
        process.env.AI_PROVIDER = 'bedrock';
        delete process.env.ANTHROPIC_API_KEY;
      }
    });

    it('a client built BEFORE the guard was installed is covered too', async () => {
      // The guard sits on the method every client looks up at call time.
      const early = createAiClient();
      await q("INSERT INTO demo_ops.ai_daily_usage (usage_date, admitted) VALUES ((clock_timestamp() AT TIME ZONE 'America/New_York')::date, 50)");
      expect(await outcome(call(early))).toBe('demo_ai_daily_limit');
      expect(fetches).toHaveLength(0);
    });

    it('DEMO_AI_DAILY_LIMIT can lower the limit, including to zero (no database needed to refuse)', async () => {
      process.env.DEMO_AI_DAILY_LIMIT = '3';
      const client = createAiClient();
      const results = [];
      for (let n = 0; n < 5; n++) results.push(await outcome(call(client)));
      expect(results).toEqual(['ok', 'ok', 'ok', 'demo_ai_daily_limit', 'demo_ai_daily_limit']);
      expect(fetches).toHaveLength(3);

      process.env.DEMO_AI_DAILY_LIMIT = '0';
      budget.installDemoAiBudgetGuard(() => budget.admitDemoAiCall({ query: async () => { throw new Error('must not be asked'); } }));
      expect(await outcome(call(client))).toBe('demo_ai_daily_limit');
      expect(fetches).toHaveLength(3);
    });

    it('a limit above 50, or unreadable, refuses every call', async () => {
      for (const value of ['51', '500', 'many', '-1', '5.5']) {
        process.env.DEMO_AI_DAILY_LIMIT = value;
        expect(await outcome(call(createAiClient()))).toBe('demo_ai_budget_unavailable');
      }
      expect(fetches).toHaveLength(0);
      expect(await usage()).toEqual([]);
    });
  });

  describe('a real application service, unchanged', () => {
    const input = { patientId: 1, subjective: 'synthetic', objective: 'synthetic', assessment: 'synthetic', plan: 'synthetic' } as never;

    it('under the limit its model call goes out and costs one unit; at the limit it is refused before the provider', async () => {
      const { runSoapDocCheck } = await import('../services/soapDocCheckService');
      // The fake provider's reply is not the JSON this service wants, so it
      // reports a failed check. The call still went out, once.
      await expect(runSoapDocCheck(input)).rejects.toThrow(/failed to produce a result/);
      expect(fetches).toHaveLength(1);
      expect((await usage())[0].admitted).toBe(1);

      await q('UPDATE demo_ops.ai_daily_usage SET admitted = 50');
      const refused = await runSoapDocCheck(input).catch((e: unknown) => e);
      expect(budget.demoAiRefusalOf(refused)?.code).toBe('demo_ai_daily_limit');
      expect(fetches).toHaveLength(1);
      expect((await usage())[0].admitted).toBe(50);
    });
  });

  describe('provider failures (mocked)', () => {
    it('a provider error still costs its unit: nothing is given back', async () => {
      respond = () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'synthetic' } }), { status: 400, headers: { 'content-type': 'application/json' } });
      expect(await outcome(call(createAiClient()))).toMatch(/^other:/);
      expect(fetches).toHaveLength(1);
      expect((await usage())[0].admitted).toBe(1);
    });

    it("the library's own retries of a failing attempt happen under ONE unit (3 attempts, 1 unit)", async () => {
      respond = () => new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'synthetic' } }), { status: 500, headers: { 'content-type': 'application/json' } });
      expect(await outcome(call(createAiClient()))).toMatch(/^other:/);
      expect(fetches).toHaveLength(3); // the first attempt and the library's two retries
      expect((await usage())[0].admitted).toBe(1);
    }, 60_000);

    it('with one unit left, a failing provider cannot be retried past the limit by calling again', async () => {
      await q("INSERT INTO demo_ops.ai_daily_usage (usage_date, admitted) VALUES ((clock_timestamp() AT TIME ZONE 'America/New_York')::date, 49)");
      respond = () => new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
      const client = createAiClient();
      expect(await outcome(call(client))).toMatch(/^other:/);
      expect(await outcome(call(client))).toBe('demo_ai_daily_limit');
      expect(await outcome(call(client))).toBe('demo_ai_daily_limit');
      expect(fetches).toHaveLength(1);
    });
  });

  describe('the limiter cannot be consulted', () => {
    const expectRefused = async () => {
      expect(await outcome(call(createAiClient()))).toBe('demo_ai_budget_unavailable');
      expect(fetches).toHaveLength(0);
    };

    it('database unreachable', async () => {
      const dead = new Pool({ connectionString: 'postgresql://nobody@127.0.0.1:1/none', connectionTimeoutMillis: 500 });
      budget.installDemoAiBudgetGuard(() => budget.admitDemoAiCall({ query: (text, values) => dead.query(text, values) }));
      await expectRefused();
      await dead.end().catch(() => {});
    });

    it('table missing', async () => {
      await pool.query('ALTER TABLE demo_ops.ai_daily_usage RENAME TO ai_daily_usage_away');
      try {
        await expectRefused();
      } finally {
        await pool.query('ALTER TABLE demo_ops.ai_daily_usage_away RENAME TO ai_daily_usage');
      }
    });

    it('no answer in time (the row is locked by something else)', async () => {
      await q("INSERT INTO demo_ops.ai_daily_usage (usage_date, admitted) VALUES ((clock_timestamp() AT TIME ZONE 'America/New_York')::date, 1)");
      const blocker = new Client({ connectionString: dbUrl() });
      await blocker.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM demo_ops.ai_daily_usage FOR UPDATE');
      budget.installDemoAiBudgetGuard(() => admit({ timeoutMs: 300 }));
      try {
        await expectRefused();
      } finally {
        await blocker.query('ROLLBACK');
        await blocker.end();
      }
      // The late statement may still land: it can only use a unit up, never add one.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await usage())[0].admitted).toBeLessThanOrEqual(2);
    });

    it('a synchronous failure, a wrong answer, and a count above the limit are all refusals', async () => {
      for (const query of [
        () => { throw new Error('synthetic'); },
        async () => ({ rows: [{ admitted: 'abc', day: 'x' }] }),
        async () => ({ rows: [{ admitted: 51, day: 'x' }] }),
        async () => ({ rows: [{ admitted: 0, day: 'x' }] }),
        async () => undefined,
      ]) {
        budget.installDemoAiBudgetGuard(() => budget.admitDemoAiCall({ query: query as never }));
        await expectRefused();
      }
    });

    it('nothing from the database error reaches the caller or the log', async () => {
      const logger = (await import('../services/logger')).default as unknown as { error: ReturnType<typeof vi.fn> };
      logger.error.mockClear();
      budget.installDemoAiBudgetGuard(() => budget.admitDemoAiCall({ query: async () => { throw new Error('secret-detail patient@example.test'); } }));
      const error = await call(createAiClient()).catch((e: unknown) => e as Error);
      expect((error as Error).message).toBe('AI is not available in the demo right now.');
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain('secret-detail');
    });
  });

  describe('the day', () => {
    it('rolls over at midnight Eastern, by the clock the statement is given', async () => {
      const at = (iso: string) => admit({ now: new Date(iso) });
      // 2027-07-10 23:59:59 EDT, then 2027-07-11 00:00:00 EDT.
      for (let n = 0; n < 50; n++) await at('2027-07-11T03:59:59Z');
      await expect(at('2027-07-11T03:59:59Z')).rejects.toBeInstanceOf(budget.DemoAiLimitReached);
      expect((await at('2027-07-11T04:00:00Z')).used).toBe(1);
      expect(await usage()).toEqual([{ day: '2027-07-10', admitted: 50 }, { day: '2027-07-11', admitted: 1 }]);
      // 8 PM Eastern is already the next day in UTC: still the same budget day.
      expect((await at('2027-07-12T00:30:00Z')).day).toBe('2027-07-11');
      // Winter (EST): 04:59:59Z is still the previous Eastern day; 05:00:00Z is the next.
      expect((await at('2027-12-02T04:59:59Z')).day).toBe('2027-12-01');
      expect((await at('2027-12-02T05:00:00Z')).day).toBe('2027-12-02');
      // Yesterday's full row does not limit today, and today's does not reopen yesterday.
      await expect(at('2027-07-11T03:00:00Z')).rejects.toBeInstanceOf(budget.DemoAiLimitReached);
    });

    it('without a test clock the day comes from the database clock, in the same statement as the count', async () => {
      const { day } = await admit();
      const [{ today }] = await q("SELECT (clock_timestamp() AT TIME ZONE 'America/New_York')::date::text AS today");
      expect(day).toBe(today);
    });
  });

  describe('competing tasks (separate processes, no shared memory)', () => {
    it('3 tasks x 40 simultaneous calls: exactly 50 reach the provider in total, 70 are refused', async () => {
      const startAt = Date.now() + 6_000;
      const results = await Promise.all([1, 2, 3].map(() => task({ calls: 40, guard: true, startAt }, DEMO_TASK_ENV)));
      for (const result of results) {
        expect(result.installError).toBeNull();
        expect(result.installed).toBe(true);
        expect(result.fetches).toBe(result.tally.ok ?? 0); // a task reaches the provider only for calls it was admitted
      }
      const total = (key: string) => results.reduce((sum, result) => sum + (result.tally[key] ?? 0), 0);
      expect(total('ok')).toBe(50);
      expect(results.reduce((sum, result) => sum + result.fetches, 0)).toBe(50);
      expect(total('demo_ai_daily_limit')).toBe(70);
      expect(total('demo_ai_budget_unavailable')).toBe(0);
      expect(await usage()).toHaveLength(1);
      expect((await usage())[0].admitted).toBe(50);
      // More than one task got a share: they really competed.
      expect(results.filter((result) => (result.tally.ok ?? 0) > 0).length).toBeGreaterThan(1);
    }, 120_000);

    it('in-process: 200 simultaneous admits over separate pools give exactly 50', async () => {
      const pools = [0, 1, 2, 3].map(() => new Pool({ connectionString: dbUrl(), max: 5 }));
      const results = await Promise.all(
        Array.from({ length: 200 }, (_unused, i) =>
          budget.admitDemoAiCall({ query: (text, values) => pools[i % 4].query(text, values) }).then((r) => r.used, () => 0)),
      );
      await Promise.all(pools.map((p) => p.end()));
      const admitted = results.filter((used) => used > 0);
      expect(admitted).toHaveLength(50);
      expect([...admitted].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_unused, i) => i + 1)); // each number given once
    });

    it('a task restart does not give anything back: 30 used, new process, 30 asked, 20 admitted', async () => {
      const first = await task({ calls: 30, guard: true }, DEMO_TASK_ENV);
      expect(first.tally.ok).toBe(30);
      const second = await task({ calls: 30, guard: true }, DEMO_TASK_ENV);
      expect(second.tally.ok).toBe(20);
      expect(second.tally.demo_ai_daily_limit).toBe(10);
      expect(second.fetches).toBe(20);
      const third = await task({ calls: 5, guard: true }, DEMO_TASK_ENV);
      expect(third.tally).toEqual({ demo_ai_daily_limit: 5 });
      expect(third.fetches).toBe(0);
    }, 120_000);
  });

  describe('the demo switch off', () => {
    it('a task without the switch: the guard refuses to install, and calls go straight to the provider with no database', async () => {
      const result = await task({ calls: 60, guard: true }, { AI_PROVIDER: 'bedrock', NODE_ENV: 'production' });
      expect(result.installError).toBe('The demo AI budget guard is for the demo environment only');
      expect(result.installed).toBe(false);
      expect(result.tally).toEqual({ ok: 60 });
      expect(result.fetches).toBe(60);
      expect(await usage()).toEqual([]);
    }, 120_000);

    it('a task that never asks for the guard has an untouched client', async () => {
      const result = await task({ calls: 60, guard: false }, { AI_PROVIDER: 'bedrock', NODE_ENV: 'production' });
      expect(result.installed).toBe(false);
      expect(result.tally).toEqual({ ok: 60 });
      expect(await usage()).toEqual([]);
    }, 120_000);
  });

  describe('the table', () => {
    it('names no practice, user, session or address: one row per day and nothing else', async () => {
      const columns = await q("SELECT column_name FROM information_schema.columns WHERE table_schema = 'demo_ops' AND table_name = 'ai_daily_usage' ORDER BY column_name");
      expect(columns.map((c) => c.column_name)).toEqual(['admitted', 'first_at', 'last_at', 'usage_date']);
    });

    it('provisioning again changes no rows', async () => {
      await admit();
      const before = await usage();
      await (await import('../services/demoEnvironment')).provisionDemoAiUsage((text) => pool.query(text));
      expect(await usage()).toEqual(before);
    });
  });
});
