import { describe, it, expect } from 'vitest';
import {
  DEMO_FORBIDDEN_ENV_VARS,
  assertDemoDatabase,
  databaseHostOf,
  demoEnvironmentConfigProblems,
  environmentLabel,
  isDemoEnvironment,
} from '../services/demoEnvironment';

const DEMO_HOST = 'therapybill-demo-db.abc123.us-east-1.rds.amazonaws.com';
const PROD_HOST = 'therapybill-db.abc123.us-east-1.rds.amazonaws.com';
const MARKER = 'value-that-must-not-be-printed';

/** A configuration the guard accepts. Each test breaks one thing. */
function validDemoEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    DEMO_ENVIRONMENT: 'true',
    DEMO_DATABASE_HOST: DEMO_HOST,
    DATABASE_URL: `postgresql://demo_user:${MARKER}@${DEMO_HOST}:5432/therapybill?sslmode=require`,
    AI_PROVIDER: 'bedrock',
    APP_URL: 'https://demo.therapybillai.com',
    ALLOWED_ORIGINS: 'https://demo.therapybillai.com',
    STRIPE_SECRET_KEY: 'sk_test_example',
    STRIPE_PUBLISHABLE_KEY: 'pk_test_example',
    ...overrides,
  } as NodeJS.ProcessEnv;
}

describe('isDemoEnvironment', () => {
  it.each(['true', 'TRUE', ' true '])('on for %j', (value) => {
    expect(isDemoEnvironment({ DEMO_ENVIRONMENT: value } as NodeJS.ProcessEnv)).toBe(true);
  });

  it.each([undefined, '', 'false', '1', 'yes', 'demo'])('off for %j', (value) => {
    expect(isDemoEnvironment({ DEMO_ENVIRONMENT: value } as NodeJS.ProcessEnv)).toBe(false);
  });

  it('labels the environment for the health endpoint', () => {
    expect(environmentLabel(validDemoEnv())).toBe('demo');
    expect(environmentLabel({ NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toBe('production');
    expect(environmentLabel({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toBe('development');
    expect(environmentLabel({} as NodeJS.ProcessEnv)).toBe('development');
  });
});

describe('databaseHostOf', () => {
  it('reads the host and nothing else', () => {
    expect(databaseHostOf(`postgres://u:p@${DEMO_HOST}:5432/db`)).toBe(DEMO_HOST);
    expect(databaseHostOf('postgres://u:p@LOCALHOST/db')).toBe('localhost');
  });

  it.each([undefined, '', 'not a url'])('null for %j', (value) => {
    expect(databaseHostOf(value)).toBeNull();
  });
});

describe('demoEnvironmentConfigProblems', () => {
  it('accepts a correct demo configuration', () => {
    expect(demoEnvironmentConfigProblems(validDemoEnv())).toEqual([]);
  });

  it('accepts a demo configuration with no payment keys at all', () => {
    expect(
      demoEnvironmentConfigProblems(validDemoEnv({ STRIPE_SECRET_KEY: undefined, STRIPE_PUBLISHABLE_KEY: undefined })),
    ).toEqual([]);
  });

  it('checks nothing outside the demo environment', () => {
    const production = {
      NODE_ENV: 'production',
      DATABASE_URL: `postgresql://u:p@${PROD_HOST}:5432/therapybill`,
      STEDI_API_KEY: 'x',
      SMTP_USER: 'x',
      STRIPE_SECRET_KEY: 'sk_live_x',
    } as NodeJS.ProcessEnv;
    expect(demoEnvironmentConfigProblems(production)).toEqual([]);
  });

  describe('database', () => {
    it('refuses the production database', () => {
      const problems = demoEnvironmentConfigProblems(
        validDemoEnv({ DATABASE_URL: `postgresql://u:${MARKER}@${PROD_HOST}:5432/therapybill` }),
      );
      expect(problems).toContain('DATABASE_URL points at the production database');
    });

    it('refuses the production database even when the expected host is set to match it', () => {
      const problems = demoEnvironmentConfigProblems(
        validDemoEnv({
          DATABASE_URL: `postgresql://u:${MARKER}@${PROD_HOST}:5432/therapybill`,
          DEMO_DATABASE_HOST: PROD_HOST,
        }),
      );
      expect(problems).toContain('DATABASE_URL points at the production database');
      expect(problems).toContain('DEMO_DATABASE_HOST names the production database');
    });

    it('refuses any host other than the one named for the demo', () => {
      const problems = demoEnvironmentConfigProblems(
        validDemoEnv({ DATABASE_URL: `postgresql://u:${MARKER}@some-other-db.example.com:5432/x` }),
      );
      expect(problems).toEqual(['DATABASE_URL does not point at the host named by DEMO_DATABASE_HOST']);
    });

    it('compares hosts without regard to case', () => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ DEMO_DATABASE_HOST: DEMO_HOST.toUpperCase() }))).toEqual([]);
    });

    it('refuses when the expected host is not stated', () => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ DEMO_DATABASE_HOST: undefined }))).toEqual([
        'DEMO_DATABASE_HOST must name the demo database host',
      ]);
    });

    it.each([undefined, '', 'not a url'])('refuses an unreadable DATABASE_URL (%j)', (value) => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ DATABASE_URL: value }))).toContain(
        'DATABASE_URL is missing or is not a readable connection string',
      );
    });
  });

  describe('DIRECT_URL (the connection a schema push uses)', () => {
    it('accepts the demo host', () => {
      expect(
        demoEnvironmentConfigProblems(validDemoEnv({ DIRECT_URL: `postgresql://u:${MARKER}@${DEMO_HOST}:5432/therapybill` })),
      ).toEqual([]);
    });

    it('refuses the production database', () => {
      expect(
        demoEnvironmentConfigProblems(validDemoEnv({ DIRECT_URL: `postgresql://u:${MARKER}@${PROD_HOST}:5432/therapybill` })),
      ).toEqual(['DIRECT_URL points at the production database']);
    });

    it('refuses any other host, and an unreadable value', () => {
      expect(
        demoEnvironmentConfigProblems(validDemoEnv({ DIRECT_URL: `postgresql://u:${MARKER}@elsewhere.example.com/x` })),
      ).toEqual(['DIRECT_URL does not point at the host named by DEMO_DATABASE_HOST']);
      expect(demoEnvironmentConfigProblems(validDemoEnv({ DIRECT_URL: 'nonsense' }))).toEqual([
        'DIRECT_URL is not a readable connection string',
      ]);
    });
  });

  describe('outbound credentials', () => {
    it.each([...DEMO_FORBIDDEN_ENV_VARS])('refuses %s', (name) => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ [name]: MARKER }))).toEqual([
        `${name} must not be set in the demo environment`,
      ]);
    });

    it('treats a blank value as not set', () => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ STEDI_API_KEY: '  ' }))).toEqual([]);
    });

    it('covers mail, text messages, payers, bank links, other AI providers and the shared cache', () => {
      expect([...DEMO_FORBIDDEN_ENV_VARS]).toEqual(
        expect.arrayContaining([
          'STEDI_API_KEY',
          'SMTP_USER',
          'SMTP_PASS',
          'EMAIL_PROVIDER',
          'SMS_PROVIDER',
          'TWILIO_ACCOUNT_SID',
          'PLAID_SECRET',
          'OPENAI_API_KEY',
          'ANTHROPIC_API_KEY',
          'REDIS_URL',
        ]),
      );
    });

    it.each(['sk_live_abc', 'rk_live_abc', 'anything-else'])('refuses a payment secret key that is not a test key (%s)', (key) => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ STRIPE_SECRET_KEY: key }))).toEqual([
        'STRIPE_SECRET_KEY must be a test key in the demo environment',
      ]);
    });

    it('refuses a publishable key that is not a test key', () => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ STRIPE_PUBLISHABLE_KEY: 'pk_live_abc' }))).toEqual([
        'STRIPE_PUBLISHABLE_KEY must be a test key in the demo environment',
      ]);
    });

    it.each([undefined, 'anthropic', 'Bedrock'])('refuses AI_PROVIDER=%j', (value) => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ AI_PROVIDER: value }))).toEqual([
        'AI_PROVIDER must be "bedrock" in the demo environment',
      ]);
    });
  });

  describe('addresses', () => {
    it('requires APP_URL', () => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ APP_URL: undefined }))).toEqual([
        'APP_URL must be set in the demo environment',
      ]);
    });

    it('refuses the production address as APP_URL', () => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ APP_URL: 'https://app.therapybillai.com' }))).toEqual([
        'APP_URL points at the production application',
      ]);
    });

    it('recognises the production address written with a trailing dot, in APP_URL and in ALLOWED_ORIGINS', () => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ APP_URL: 'https://app.therapybillai.com.' }))).toContain(
        'APP_URL points at the production application',
      );
      expect(
        demoEnvironmentConfigProblems(validDemoEnv({ ALLOWED_ORIGINS: 'https://demo.therapybillai.com,https://APP.therapybillai.com.' })),
      ).toContain('ALLOWED_ORIGINS includes the production application');
    });

    it('refuses an unreadable APP_URL', () => {
      expect(demoEnvironmentConfigProblems(validDemoEnv({ APP_URL: 'demo' }))).toEqual(['APP_URL is not a readable URL']);
    });

    it('refuses the production address among the allowed origins', () => {
      expect(
        demoEnvironmentConfigProblems(
          validDemoEnv({ ALLOWED_ORIGINS: 'https://demo.therapybillai.com, https://app.therapybillai.com' }),
        ),
      ).toEqual(['ALLOWED_ORIGINS includes the production application']);
    });
  });

  it('reports every problem at once and never prints a value', () => {
    const problems = demoEnvironmentConfigProblems(
      validDemoEnv({
        DATABASE_URL: `postgresql://u:${MARKER}@${PROD_HOST}:5432/therapybill`,
        STEDI_API_KEY: MARKER,
        SMTP_PASS: MARKER,
        STRIPE_SECRET_KEY: `sk_live_${MARKER}`,
        APP_URL: `https://app.therapybillai.com/?t=${MARKER}`,
      }),
    );
    expect(problems.length).toBeGreaterThanOrEqual(5);
    const text = problems.join('\n');
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(PROD_HOST);
    expect(text).not.toContain(DEMO_HOST);
  });
});

describe('assertDemoDatabase', () => {
  const answering = (nonDemo: unknown) => async () => ({ rows: [{ non_demo: nonDemo }] });

  it('passes when every practice is a demo practice, or there are none', async () => {
    await expect(assertDemoDatabase(answering(0))).resolves.toBeUndefined();
    await expect(assertDemoDatabase(answering('0'))).resolves.toBeUndefined();
  });

  it.each([1, 2, '7'])('refuses a database holding %s practice(s) that are not demo practices', async (count) => {
    await expect(assertDemoDatabase(answering(count))).rejects.toThrow(/not a demo practice/);
  });

  it('counts a practice whose demo flag is false or missing', async () => {
    let asked = '';
    await assertDemoDatabase(async (text) => {
      asked = text;
      return { rows: [{ non_demo: 0 }] };
    });
    expect(asked).toMatch(/is_demo IS NOT TRUE/);
    expect(asked).toMatch(/FROM practices/);
  });

  describe('a database with no practices table', () => {
    const missingTable = Object.assign(new Error('relation "practices" does not exist'), { code: '42P01' });
    const noSchema = async () => { throw missingTable; };

    it('is refused at server start: an uninitialized schema is not a healthy demo', async () => {
      await expect(assertDemoDatabase(noSchema)).rejects.toThrow(/no schema yet/);
      await expect(assertDemoDatabase(noSchema, {})).rejects.toThrow(/no schema yet/);
      await expect(assertDemoDatabase(noSchema, { allowMissingSchema: false })).rejects.toThrow(/no schema yet/);
    });

    it('is accepted only by the check that runs before the first schema push', async () => {
      await expect(assertDemoDatabase(noSchema, { allowMissingSchema: true })).resolves.toBeUndefined();
    });

    it('allowing a missing schema does not allow anything else', async () => {
      await expect(assertDemoDatabase(async () => ({ rows: [{ non_demo: 1 }] }), { allowMissingSchema: true })).rejects.toThrow(
        /not a demo practice/,
      );
      const failure = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
      await expect(assertDemoDatabase(async () => { throw failure; }, { allowMissingSchema: true })).rejects.toThrow(
        /could not be checked/,
      );
    });
  });

  it('refuses when the database cannot be read for any other reason', async () => {
    const failure = Object.assign(new Error(`connect failed for ${MARKER}`), { code: 'ECONNREFUSED' });
    const attempt = assertDemoDatabase(async () => { throw failure; });
    await expect(attempt).rejects.toThrow(/could not be checked/);
    await expect(attempt).rejects.not.toThrow(new RegExp(MARKER));
  });

  it.each([[[]], [[{}]], [[{ non_demo: null }]], [[{ non_demo: 'many' }]], [[{ non_demo: 1.5 }]]])(
    'refuses an answer it cannot read (%j)',
    async (rows) => {
      await expect(assertDemoDatabase(async () => ({ rows: rows as any }))).rejects.toThrow(/no usable answer/);
    },
  );
});
