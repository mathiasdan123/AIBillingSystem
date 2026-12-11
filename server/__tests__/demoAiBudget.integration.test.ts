/**
 * The demo AI daily budget against a real disposable Postgres, with a fake
 * provider.
 *
 * Real: the model client exactly as the server builds it (createAiClient)
 * with its budgeted transport, the admit statement, the table as the demo
 * pre-migration check creates it. Fake: the provider. fetch is replaced
 * process-wide and counted, so "sent to the provider" means "fetch was
 * called", and every count below is of actual outbound attempts. Competing
 * tasks are separate OS processes using the application's own database
 * module.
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
// The application's database handle, pointed at whatever pool the test puts here.
const database = vi.hoisted(() => ({ pool: null as unknown }));
vi.mock('../db', () => ({ getPool: async () => database.pool }));
// The one real service driven end to end below reads a patient and a plan first.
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

interface WorkerResult { tally: Record<string, number>; sends: number; maxRetries: number; fatal?: string }
interface WorkerArgs { calls: number; respond?: 'ok' | '500' | '429'; appRetries?: number; startAt?: number }

/** Start one task process. `env` is the whole environment it sees, apart from PATH and HOME. */
function task(args: WorkerArgs, env: Record<string, string>): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', WORKER, JSON.stringify(args)],
      { cwd: REPO_ROOT, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...FAKE_AWS, ...env }, timeout: 110_000 },
      (error, stdout, stderr) => {
        const line = stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? '';
        try {
          resolve(JSON.parse(line) as WorkerResult);
        } catch {
          reject(new Error(`task did not report: ${error?.message ?? ''} ${stderr.slice(0, 400)}`));
        }
      },
    );
  });
}
const demoTaskEnv = () => ({ DEMO_ENVIRONMENT: 'true', AI_PROVIDER: 'bedrock', NODE_ENV: 'production', DATABASE_URL: dbUrl() });
const sum = (results: WorkerResult[], key: string) => results.reduce((total, result) => total + (result.tally[key] ?? 0), 0);
const sends = (results: WorkerResult[]) => results.reduce((total, result) => total + result.sends, 0);

run('demo AI daily budget (real Postgres, fake provider)', () => {
  let pool: Pool;
  let budget: typeof import('../services/demoAiBudget');
  let createAiClient: typeof import('../services/aiProvider').createAiClient;
  let fetches = 0;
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
  const errorBody = (status: number) => () =>
    new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'synthetic' } }), {
      status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
    });
  const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const usage = () => q('SELECT usage_date::text AS day, admitted FROM demo_ops.ai_daily_usage ORDER BY usage_date');
  const used = async () => Number((await usage())[0]?.admitted ?? 0);
  const setUsed = (n: number) =>
    q(`INSERT INTO demo_ops.ai_daily_usage (usage_date, admitted) VALUES ((clock_timestamp() AT TIME ZONE 'America/New_York')::date, $1)
       ON CONFLICT (usage_date) DO UPDATE SET admitted = $1`, [n]);
  const admit = (options: Record<string, unknown> = {}) =>
    budget.admitDemoAiCall({ query: (text, values) => pool.query(text, values), ...options });
  const params = { model: 'claude-haiku-4-5', max_tokens: 8, messages: [{ role: 'user' as const, content: 'synthetic' }] };
  const call = (client = createAiClient()) => client.messages.create(params);
  const streamed = (client = createAiClient()) => client.messages.stream(params).finalMessage();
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

    for (const [name, value] of Object.entries({ ...FAKE_AWS, DEMO_ENVIRONMENT: 'true', AI_PROVIDER: 'bedrock', NODE_ENV: 'production' })) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    for (const name of ['DEMO_AI_DAILY_LIMIT', 'ANTHROPIC_API_KEY', 'CLAUDE_API_KEY']) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    globalThis.fetch = (async () => {
      fetches++;
      return respond();
    }) as typeof fetch;
    budget = await import('../services/demoAiBudget');
    ({ createAiClient } = await import('../services/aiProvider'));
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
    database.pool = pool;
    fetches = 0;
    respond = okBody;
    process.env.DEMO_ENVIRONMENT = 'true';
    process.env.AI_PROVIDER = 'bedrock';
    delete process.env.DEMO_AI_DAILY_LIMIT;
  });

  describe('one task', () => {
    it('attempts 1 to 50 are admitted and sent; 51 to 60 are refused and never sent', async () => {
      const client = createAiClient();
      for (let n = 1; n <= 50; n++) {
        expect(await outcome(call(client))).toBe('ok');
        expect(fetches).toBe(n);
        expect(await used()).toBe(n);
      }
      for (let n = 51; n <= 60; n++) expect(await outcome(call(client))).toBe('demo_ai_daily_limit');
      expect(fetches).toBe(50);
      expect(await used()).toBe(50);
    }, 120_000);

    it('the refusal carries a fixed message and no detail', async () => {
      await setUsed(50);
      const error = await call().catch((e: unknown) => e);
      const refusal = budget.demoAiRefusalOf(error);
      expect(refusal).toBeInstanceOf(budget.DemoAiLimitReached);
      expect(refusal?.status).toBe(429);
      expect(refusal?.message).toBe('The demo has used its AI requests for today. They are available again after midnight Eastern.');
      expect(fetches).toBe(0);
    });

    it('the demo client is the Bedrock client with automatic re-sends off; a new client is built the same way every time', () => {
      for (const client of [createAiClient(), createAiClient({ apiKey: 'ignored' })]) {
        expect((client as unknown as { maxRetries: number }).maxRetries).toBe(0);
        expect(client.constructor.name).toBe('AnthropicBedrock');
      }
    });

    it('with any other provider setting the demo environment builds no client at all', () => {
      for (const value of ['anthropic', '', 'Bedrock ']) {
        process.env.AI_PROVIDER = value;
        process.env.ANTHROPIC_API_KEY = 'fake-key-for-tests-only';
        expect(() => createAiClient()).toThrow('The demo environment sends model requests through Bedrock only');
      }
      delete process.env.ANTHROPIC_API_KEY;
      expect(fetches).toBe(0);
    });

    it('DEMO_AI_DAILY_LIMIT can lower the limit, including to zero', async () => {
      process.env.DEMO_AI_DAILY_LIMIT = '3';
      const results = [];
      for (let n = 0; n < 5; n++) results.push(await outcome(call()));
      expect(results).toEqual(['ok', 'ok', 'ok', 'demo_ai_daily_limit', 'demo_ai_daily_limit']);
      expect(fetches).toBe(3);

      process.env.DEMO_AI_DAILY_LIMIT = '0';
      await pool.query('TRUNCATE demo_ops.ai_daily_usage');
      database.pool = { query: async () => { throw new Error('must not be asked'); } };
      expect(await outcome(call())).toBe('demo_ai_daily_limit');
      expect(await outcome(streamed())).toBe('demo_ai_daily_limit');
      expect(fetches).toBe(3);
    });

    it('no setting raises it: above 50 or unreadable refuses every attempt', async () => {
      for (const value of ['51', '500', 'many', '-1', '5.5']) {
        process.env.DEMO_AI_DAILY_LIMIT = value;
        expect(await outcome(call())).toBe('demo_ai_budget_unavailable');
      }
      expect(fetches).toBe(0);
      expect(await usage()).toEqual([]);
    });
  });

  describe('streaming', () => {
    it('a streamed call is one attempt and one unit; at the limit it is refused and never sent', async () => {
      // The fake provider answers with JSON, which is not a Bedrock event
      // stream, so the stream itself fails to parse. What is under test is
      // the send: exactly one, counted once.
      await outcome(streamed());
      expect(fetches).toBe(1);
      expect(await used()).toBe(1);

      await setUsed(50);
      expect(await outcome(streamed())).toBe('demo_ai_daily_limit');
      expect(fetches).toBe(1);
      expect(await used()).toBe(50);
    });

    it('a streamed call that fails with a retryable error is not sent again', async () => {
      respond = errorBody(500);
      expect(await outcome(streamed())).toMatch(/^other:/);
      expect(fetches).toBe(1);
      expect(await used()).toBe(1);
    });
  });

  describe('provider failures (mocked): one attempt per unit, nothing given back', () => {
    it.each([500, 529, 429, 408, 409])('a retryable %i is sent once, not three times, and costs one unit', async (status) => {
      respond = errorBody(status);
      expect(await outcome(call())).toMatch(/^other:/);
      expect(fetches).toBe(1);
      expect(await used()).toBe(1);
    });

    it('a connection failure is sent once and costs one unit', async () => {
      respond = () => { throw new TypeError('fetch failed'); };
      expect(await outcome(call())).toMatch(/^other:/);
      expect(fetches).toBe(1);
      expect(await used()).toBe(1);
    });

    it('a per-call request for retries still cannot send past the budget: each re-send takes its own unit', async () => {
      respond = errorBody(500);
      await setUsed(48);
      const client = createAiClient();
      expect(await outcome(client.messages.create(params, { maxRetries: 5 }))).not.toBe('ok');
      expect(fetches).toBe(2); // units 49 and 50; the third try was refused before sending
      expect(await used()).toBe(50);
    }, 60_000);

    it('an application retry is a new attempt and a new unit; with one unit left the second try is never sent', async () => {
      respond = errorBody(500);
      await setUsed(49);
      const client = createAiClient();
      expect(await outcome(call(client))).toMatch(/^other:/);
      expect(await outcome(call(client))).toBe('demo_ai_daily_limit');
      expect(await outcome(call(client))).toBe('demo_ai_daily_limit');
      expect(fetches).toBe(1);
      expect(await used()).toBe(50);
    });
  });

  describe('a real application service, unchanged', () => {
    const input = { patientId: 1, subjective: 'synthetic', objective: 'synthetic', assessment: 'synthetic', plan: 'synthetic' } as never;

    it('under the limit its model call is sent once; at the limit it is refused before sending', async () => {
      const { runSoapDocCheck } = await import('../services/soapDocCheckService');
      // The fake reply is not the JSON this service wants, so it reports a failed check. The call still went out, once.
      await expect(runSoapDocCheck(input)).rejects.toThrow(/failed to produce a result/);
      expect(fetches).toBe(1);
      expect(await used()).toBe(1);

      await setUsed(50);
      const refused = await runSoapDocCheck(input).catch((e: unknown) => e);
      expect(budget.demoAiRefusalOf(refused)?.code).toBe('demo_ai_daily_limit');
      expect(fetches).toBe(1);
    });
  });

  describe('the limiter cannot be consulted: nothing is sent', () => {
    const expectRefused = async () => {
      expect(await outcome(call())).toBe('demo_ai_budget_unavailable');
      expect(await outcome(streamed())).toBe('demo_ai_budget_unavailable');
      expect(fetches).toBe(0);
    };

    it('database unreachable', async () => {
      const dead = new Pool({ connectionString: 'postgresql://nobody@127.0.0.1:1/none', connectionTimeoutMillis: 500 });
      database.pool = dead;
      await expectRefused();
      await dead.end().catch(() => {});
    });

    it('no database handle at all', async () => {
      database.pool = null;
      await expectRefused();
    });

    it('table missing', async () => {
      await pool.query('ALTER TABLE demo_ops.ai_daily_usage RENAME TO ai_daily_usage_away');
      try {
        await expectRefused();
      } finally {
        await pool.query('ALTER TABLE demo_ops.ai_daily_usage_away RENAME TO ai_daily_usage');
      }
    });

    it('no answer within 5 seconds (the row is locked by something else)', async () => {
      await setUsed(1);
      const blocker = new Client({ connectionString: dbUrl() });
      await blocker.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM demo_ops.ai_daily_usage FOR UPDATE');
      try {
        expect(await outcome(call())).toBe('demo_ai_budget_unavailable');
        expect(fetches).toBe(0);
      } finally {
        await blocker.query('ROLLBACK');
        await blocker.end();
      }
      // The late statement may still land: it can only use a unit up, never add one or send anything.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await used()).toBeLessThanOrEqual(2);
      expect(fetches).toBe(0);
    }, 30_000);

    it('a throwing query, a wrong answer, a count above the limit and no answer are all refusals', async () => {
      for (const query of [
        () => { throw new Error('synthetic'); },
        async () => ({ rows: [{ admitted: 'abc', day: 'x' }] }),
        async () => ({ rows: [{ admitted: 51, day: 'x' }] }),
        async () => ({ rows: [{ admitted: 0, day: 'x' }] }),
        async () => undefined,
      ]) {
        database.pool = { query };
        await expectRefused();
      }
    });

    it('nothing from the database error reaches the caller or the log', async () => {
      const logger = (await import('../services/logger')).default as unknown as { error: ReturnType<typeof vi.fn> };
      logger.error.mockClear();
      database.pool = { query: async () => { throw new Error('secret-detail patient@example.test'); } };
      const error = await call().catch((e: unknown) => e);
      expect(budget.demoAiRefusalOf(error)?.message).toBe('AI is not available in the demo right now.');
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

    it('a full yesterday does not stop today\'s sends, through the real client', async () => {
      await q("INSERT INTO demo_ops.ai_daily_usage (usage_date, admitted) VALUES ((clock_timestamp() AT TIME ZONE 'America/New_York')::date - 1, 50)");
      expect(await outcome(call())).toBe('ok');
      expect(fetches).toBe(1);
      expect((await usage()).map((row) => row.admitted)).toEqual([50, 1]);
    });

    it('without a test clock the day comes from the database clock, in the same statement as the count', async () => {
      const { day } = await admit();
      const [{ today }] = await q("SELECT (clock_timestamp() AT TIME ZONE 'America/New_York')::date::text AS today");
      expect(day).toBe(today);
    });
  });

  describe('competing tasks (separate processes, no shared memory)', () => {
    it('3 tasks x 40 simultaneous calls: exactly 50 are sent in total, 70 are refused', async () => {
      const startAt = Date.now() + 8_000;
      const results = await Promise.all([1, 2, 3].map(() => task({ calls: 40, startAt }, demoTaskEnv())));
      for (const result of results) {
        expect(result.fatal).toBeUndefined();
        expect(result.maxRetries).toBe(0);
        expect(result.sends).toBe(result.tally.ok ?? 0); // a task sends only what it was admitted
      }
      expect(sum(results, 'ok')).toBe(50);
      expect(sends(results)).toBe(50);
      expect(sum(results, 'demo_ai_daily_limit')).toBe(70);
      expect(sum(results, 'demo_ai_budget_unavailable')).toBe(0);
      expect(await usage()).toHaveLength(1);
      expect(await used()).toBe(50);
      expect(results.filter((result) => (result.tally.ok ?? 0) > 0).length).toBeGreaterThan(1); // they really competed
    }, 120_000);

    it.each(['500', '429'] as const)(
      'provider answers every attempt with a retryable %s; 3 tasks x 40 calls, each retried twice by the application: 50 sends in total, never more',
      async (respondWith) => {
        const startAt = Date.now() + 8_000;
        const results = await Promise.all([1, 2, 3].map(() => task({ calls: 40, respond: respondWith, appRetries: 2, startAt }, demoTaskEnv())));
        for (const result of results) {
          expect(result.fatal).toBeUndefined();
          expect(result.maxRetries).toBe(0);
        }
        // 120 calls x up to 3 tries each would be 360 sends, and with the
        // library's own re-sends 1,080. The budget allows 50 attempts.
        expect(sends(results)).toBe(50);
        expect(await used()).toBe(50);
        expect(sum(results, 'ok')).toBe(0);
        expect(sum(results, 'demo_ai_daily_limit') + sum(results, 'provider_error')).toBe(120);

        // Exhausted: a fresh task, retrying, sends nothing at all.
        const after = await task({ calls: 20, respond: respondWith, appRetries: 2 }, demoTaskEnv());
        expect(after.sends).toBe(0);
        expect(after.tally).toEqual({ demo_ai_daily_limit: 20 });
        expect(await used()).toBe(50);
      },
      120_000,
    );

    it('competing tasks while the limiter is down: zero sends', async () => {
      const env = { ...demoTaskEnv(), DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' };
      const results = await Promise.all([1, 2, 3].map(() => task({ calls: 20, respond: '500', appRetries: 2 }, env)));
      expect(sends(results)).toBe(0);
      expect(sum(results, 'demo_ai_budget_unavailable')).toBe(60);
      expect(await usage()).toEqual([]);
    }, 120_000);

    it('in-process: 200 simultaneous admits over separate pools give exactly 50, each number once', async () => {
      const pools = [0, 1, 2, 3].map(() => new Pool({ connectionString: dbUrl(), max: 5 }));
      const results = await Promise.all(
        Array.from({ length: 200 }, (_unused, i) =>
          budget.admitDemoAiCall({ query: (text, values) => pools[i % 4].query(text, values) }).then((r) => r.used, () => 0)),
      );
      await Promise.all(pools.map((p) => p.end()));
      const admitted = results.filter((n) => n > 0);
      expect(admitted).toHaveLength(50);
      expect([...admitted].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_unused, i) => i + 1));
    });

    it('a task restart gives nothing back: 30 sent, new process asks for 30, 20 sent; a third sends none', async () => {
      const first = await task({ calls: 30 }, demoTaskEnv());
      expect(first.tally.ok).toBe(30);
      const second = await task({ calls: 30 }, demoTaskEnv());
      expect(second.tally).toEqual({ ok: 20, demo_ai_daily_limit: 10 });
      expect(second.sends).toBe(20);
      const third = await task({ calls: 5 }, demoTaskEnv());
      expect(third.tally).toEqual({ demo_ai_daily_limit: 5 });
      expect(third.sends).toBe(0);
    }, 120_000);
  });

  describe('the demo switch off: the client and its retries are as they were', () => {
    const offEnv = () => ({ AI_PROVIDER: 'bedrock', NODE_ENV: 'production', DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' });

    it('60 calls all reach the provider, with no database and no row', async () => {
      const result = await task({ calls: 60 }, offEnv());
      expect(result.tally).toEqual({ ok: 60 });
      expect(result.sends).toBe(60);
      expect(result.maxRetries).toBe(2); // the library default, untouched
      expect(await usage()).toEqual([]);
    }, 120_000);

    it('a retryable 500 is still sent three times per call by the library (first try and two re-sends)', async () => {
      const result = await task({ calls: 4, respond: '500' }, offEnv());
      expect(result.tally).toEqual({ provider_error: 4 });
      expect(result.sends).toBe(12);
      expect(await usage()).toEqual([]);
    }, 120_000);

    it('in-process, both providers: the library default of two re-sends, the plain transport, no budget consulted', async () => {
      delete process.env.DEMO_ENVIRONMENT;
      database.pool = { query: async () => { throw new Error('must not be asked'); } };
      try {
        respond = errorBody(500);
        const bedrock = createAiClient();
        expect((bedrock as unknown as { maxRetries: number }).maxRetries).toBe(2);
        expect(await outcome(call(bedrock))).toMatch(/^other:/);
        expect(fetches).toBe(3);

        process.env.AI_PROVIDER = 'anthropic';
        const direct = createAiClient({ apiKey: 'fake-key-for-tests-only' });
        expect(direct.constructor.name).toBe('Anthropic');
        expect((direct as unknown as { maxRetries: number }).maxRetries).toBe(2);
        respond = okBody;
        expect(await outcome(call(direct))).toBe('ok');
        expect(fetches).toBe(4);
      } finally {
        process.env.DEMO_ENVIRONMENT = 'true';
        process.env.AI_PROVIDER = 'bedrock';
      }
      expect(await usage()).toEqual([]);
    }, 60_000);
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
