/**
 * The application's own address: where it comes from, what is accepted,
 * and what each environment does when it is missing or wrong.
 * Synthetic hosts only.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import {
  AppBaseUrlNotConfiguredError,
  appBaseUrlOr,
  baseUrlStartupWarnings,
  demoBaseUrlProblems,
  getAppBaseUrl,
  isAllowedDemoOrigin,
  parseBaseUrl,
  readConfiguredBaseUrl,
  requestClaimedOrigin,
} from '../services/appBaseUrl';

const DEMO = 'https://demo.therapybillai.com';
const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;
const demoEnv = (values: Record<string, string> = {}) =>
  env({ DEMO_ENVIRONMENT: 'true', APP_URL: DEMO, ALLOWED_ORIGINS: DEMO, ...values });
const hostileRequest = () => {
  const get = vi.fn((name: string) => (name.toLowerCase() === 'host' ? 'attacker.example.test' : undefined));
  return { protocol: 'https', get };
};

describe('parseBaseUrl', () => {
  it.each([
    ['https://demo.therapybillai.com', 'https://demo.therapybillai.com'],
    ['https://demo.therapybillai.com/', 'https://demo.therapybillai.com'],
    ['  https://demo.therapybillai.com  ', 'https://demo.therapybillai.com'],
    ['HTTPS://Demo.TherapyBillAI.com', 'https://demo.therapybillai.com'],
    ['https://demo.therapybillai.com:8443', 'https://demo.therapybillai.com:8443'],
    ['http://localhost:5000', 'http://localhost:5000'],
    ['http://127.0.0.1:5000/', 'http://127.0.0.1:5000'],
  ])('accepts %j as %j', (raw, origin) => {
    expect(parseBaseUrl(raw)).toMatchObject({ ok: true, origin });
  });

  it.each([
    [undefined, 'is not set'],
    ['', 'is not set'],
    ['   ', 'is not set'],
    ['demo.therapybillai.com', 'is not a readable URL'],
    ['//demo.therapybillai.com', 'is not a readable URL'],
    ['ftp://demo.therapybillai.com', 'must start with https://'],
    ['javascript:alert(1)', 'must start with https://'],
    ['http://demo.therapybillai.com', 'must use https'],
    ['https://user:pass@demo.therapybillai.com', 'must not contain a user name or password'],
    ['https://demo.therapybillai.com/app', 'must not contain a path'],
    ['https://demo.therapybillai.com/?next=x', 'must not contain a query string or fragment'],
    ['https://demo.therapybillai.com?', 'must not contain a query string or fragment'],
    ['https://demo.therapybillai.com/#frag', 'must not contain a query string or fragment'],
    ['https://demo.therapybillai.com\r\nX-Injected: 1', 'contains characters that are not allowed in an address'],
    ['https://demo.therapybillai.com <script>', 'contains characters that are not allowed in an address'],
    ['https://demo.therapybillai.com"', 'contains characters that are not allowed in an address'],
    ['https://demo.therapybillai.com\\@attacker.example.test', 'contains characters that are not allowed in an address'],
  ])('rejects %j (%s)', (raw, reason) => {
    expect(parseBaseUrl(raw)).toEqual({ ok: false, reason });
  });
});

describe('which variable is used', () => {
  it('APP_URL', () => {
    expect(readConfiguredBaseUrl(env({ APP_URL: 'https://a.example.test/' }))).toMatchObject({ origin: 'https://a.example.test', source: 'APP_URL' });
  });
  it('BASE_URL alone is accepted as the same setting', () => {
    expect(readConfiguredBaseUrl(env({ BASE_URL: 'https://b.example.test' }))).toMatchObject({ origin: 'https://b.example.test', source: 'BASE_URL' });
    expect(getAppBaseUrl(env({ BASE_URL: 'https://b.example.test' }))).toBe('https://b.example.test');
  });
  it('APP_URL wins when both are set', () => {
    expect(getAppBaseUrl(env({ APP_URL: 'https://a.example.test', BASE_URL: 'https://b.example.test' }))).toBe('https://a.example.test');
  });
  it('an unusable APP_URL is reported and BASE_URL is used if it is usable', () => {
    const read = readConfiguredBaseUrl(env({ APP_URL: 'not a url', BASE_URL: 'https://b.example.test' }));
    expect(read.origin).toBe('https://b.example.test');
    expect(read.rejected).toEqual([{ name: 'APP_URL', reason: 'contains characters that are not allowed in an address' }]);
  });
  it('nothing set', () => {
    expect(readConfiguredBaseUrl(env({}))).toEqual({ origin: null, source: null, rejected: [] });
  });
});

describe('outside the demo environment (the production transition)', () => {
  it('nothing configured: null, and each call site gets the fallback it had before', () => {
    expect(getAppBaseUrl(env({}))).toBeNull();
    expect(appBaseUrlOr('https://previous.example.test', env({}))).toBe('https://previous.example.test');
    expect(appBaseUrlOr('http://localhost:5000', env({}))).toBe('http://localhost:5000');
    const req = hostileRequest();
    expect(appBaseUrlOr(() => requestClaimedOrigin(req), env({}))).toBe('https://attacker.example.test');
  });

  it('once configured, the fallback is never evaluated: the request header is not even read', () => {
    const req = hostileRequest();
    const fallback = vi.fn(() => requestClaimedOrigin(req));
    expect(appBaseUrlOr(fallback, env({ APP_URL: 'https://app.example.test' }))).toBe('https://app.example.test');
    expect(fallback).not.toHaveBeenCalled();
    expect(req.get).not.toHaveBeenCalled();
  });

  it('a malformed value is ignored, not used: the previous fallback applies', () => {
    expect(getAppBaseUrl(env({ APP_URL: 'https://app.example.test/path?x=1' }))).toBeNull();
    expect(appBaseUrlOr('https://previous.example.test', env({ APP_URL: 'javascript:alert(1)' }))).toBe('https://previous.example.test');
  });

  it('startup warnings: unset, alias in use, malformed; none when APP_URL is good', () => {
    expect(baseUrlStartupWarnings(env({}))).toEqual([
      "APP_URL is not set: links are built with each feature's previous fallback until it is configured",
    ]);
    expect(baseUrlStartupWarnings(env({ BASE_URL: 'https://b.example.test' }))).toEqual([
      'BASE_URL is being used as the application address; set APP_URL instead',
    ]);
    expect(baseUrlStartupWarnings(env({ APP_URL: 'http://app.example.test' }))).toEqual([
      'APP_URL must use https; it is being ignored',
      "APP_URL is not set: links are built with each feature's previous fallback until it is configured",
    ]);
    expect(baseUrlStartupWarnings(env({ APP_URL: 'https://app.example.test' }))).toEqual([]);
  });

  it('warnings never contain the configured value', () => {
    const secretish = 'https://user:hunter2@app.example.test';
    expect(JSON.stringify(baseUrlStartupWarnings(env({ APP_URL: secretish })))).not.toContain('hunter2');
  });
});

describe('demo environment', () => {
  it('uses the configured address and never a fallback', () => {
    const req = hostileRequest();
    const fallback = vi.fn(() => requestClaimedOrigin(req));
    expect(getAppBaseUrl(demoEnv())).toBe(DEMO);
    expect(appBaseUrlOr(fallback, demoEnv())).toBe(DEMO);
    expect(appBaseUrlOr('https://app.therapybillai.com', demoEnv())).toBe(DEMO);
    expect(appBaseUrlOr('http://localhost:5000', demoEnv())).toBe(DEMO);
    expect(fallback).not.toHaveBeenCalled();
    expect(req.get).not.toHaveBeenCalled();
  });

  it.each([
    ['unset', {}],
    ['blank', { APP_URL: '  ' }],
    ['malformed', { APP_URL: 'demo.therapybillai.com' }],
    ['with a path', { APP_URL: 'https://demo.therapybillai.com/x' }],
  ])('address %s: no link is built at all (throws), whatever fallback is offered', (_label, values) => {
    const e = env({ DEMO_ENVIRONMENT: 'true', ...values });
    const fallback = vi.fn(() => 'https://attacker.example.test');
    expect(() => getAppBaseUrl(e)).toThrow(AppBaseUrlNotConfiguredError);
    expect(() => appBaseUrlOr(fallback, e)).toThrow(AppBaseUrlNotConfiguredError);
    expect(() => appBaseUrlOr('https://app.therapybillai.com', e)).toThrow(AppBaseUrlNotConfiguredError);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('good settings: no problems; BASE_URL may repeat the same address', () => {
    expect(demoBaseUrlProblems(demoEnv())).toEqual([]);
    expect(demoBaseUrlProblems(demoEnv({ BASE_URL: `${DEMO}/` }))).toEqual([]);
    expect(demoBaseUrlProblems(demoEnv({ APP_URL: `${DEMO}/` }))).toEqual([]);
  });

  it.each([
    [{ APP_URL: '' }, 'APP_URL must be set in the demo environment'],
    [{ APP_URL: 'demo.therapybillai.com' }, 'APP_URL is not a readable URL'],
    [{ APP_URL: 'http://demo.therapybillai.com' }, 'APP_URL must use https'],
    [{ APP_URL: 'https://demo.therapybillai.com/app' }, 'APP_URL must not contain a path'],
    [{ APP_URL: 'https://u:p@demo.therapybillai.com' }, 'APP_URL must not contain a user name or password'],
    [{ APP_URL: 'http://localhost:5000', ALLOWED_ORIGINS: 'http://localhost:5000' }, 'APP_URL must use https in the demo environment'],
    [{ APP_URL: 'https://localhost', ALLOWED_ORIGINS: 'https://localhost' }, 'APP_URL must not be a local address in the demo environment'],
    [{ APP_URL: 'https://app.therapybillai.com', ALLOWED_ORIGINS: 'https://app.therapybillai.com' }, 'APP_URL points at the production application'],
    [{ BASE_URL: 'https://app.therapybillai.com' }, 'BASE_URL does not match APP_URL'],
    [{ BASE_URL: 'https://other.example.test' }, 'BASE_URL does not match APP_URL'],
    [{ BASE_URL: 'nonsense' }, 'BASE_URL is not a readable URL'],
    [{ ALLOWED_ORIGINS: '' }, 'ALLOWED_ORIGINS must be set to the demo address'],
    [{ ALLOWED_ORIGINS: `${DEMO},https://app.therapybillai.com` }, 'ALLOWED_ORIGINS must contain only the address in APP_URL'],
    [{ ALLOWED_ORIGINS: 'https://other.example.test' }, 'ALLOWED_ORIGINS must contain only the address in APP_URL'],
    [{ ALLOWED_ORIGINS: '*' }, 'ALLOWED_ORIGINS must contain only the address in APP_URL'],
  ])('%j is refused: %s', (values, problem) => {
    expect(demoBaseUrlProblems(demoEnv(values))).toContain(problem);
  });

  it('values computed while a module loads: the configured address, else a placeholder that cannot resolve', async () => {
    const { appBaseUrlAtModuleLoad, UNCONFIGURED_PLACEHOLDER_ORIGIN } = await import('../services/appBaseUrl');
    expect(appBaseUrlAtModuleLoad('https://app.therapybillai.com', demoEnv())).toBe(DEMO);
    expect(appBaseUrlAtModuleLoad('https://app.therapybillai.com', env({ DEMO_ENVIRONMENT: 'true' }))).toBe(UNCONFIGURED_PLACEHOLDER_ORIGIN);
    expect(new URL(UNCONFIGURED_PLACEHOLDER_ORIGIN).hostname.endsWith('.invalid')).toBe(true);
    // Outside the demo environment: unchanged.
    expect(appBaseUrlAtModuleLoad('https://app.therapybillai.com', env({}))).toBe('https://app.therapybillai.com');
    expect(appBaseUrlAtModuleLoad('https://app.therapybillai.com', env({ APP_URL: 'https://app.example.test' }))).toBe('https://app.example.test');
  });

  it('the approved demo address passes, and it is the only one', async () => {
    const { APPROVED_DEMO_APP_ORIGIN } = await import('../services/demoEnvironment');
    expect(APPROVED_DEMO_APP_ORIGIN).toBe('https://demo.therapybillai.com');
    expect(DEMO).toBe(APPROVED_DEMO_APP_ORIGIN);
    expect(demoBaseUrlProblems(demoEnv())).toEqual([]);
  });

  // Each of these sets ALLOWED_ORIGINS to the very same text as APP_URL, so
  // only the address itself can be the reason for the refusal.
  it.each([
    ['https://app.therapybillai.com.', 'APP_URL points at the production application'],
    ['https://app.therapybillai.com..', 'APP_URL points at the production application'],
    ['https://APP.TherapyBillAI.com.', 'APP_URL points at the production application'],
    ['https://app.therapybillai.com%2e', 'APP_URL points at the production application'],
    ['https://app.therapybillai.com:443', 'APP_URL points at the production application'],
    ['https://app.therapybillai.com:8443', 'APP_URL points at the production application'],
    ['https://localhost.', 'APP_URL must not be a local address in the demo environment'],
    ['https://demo.localhost', 'APP_URL must not be a local address in the demo environment'],
    ['https://demo.localhost.', 'APP_URL must not be a local address in the demo environment'],
    ['https://127.0.0.1', 'APP_URL must not be a local address in the demo environment'],
    ['https://127.0.0.2', 'APP_URL must not be a local address in the demo environment'],
    ['https://127.255.255.254:8443', 'APP_URL must not be a local address in the demo environment'],
    ['https://127.1', 'APP_URL must not be a local address in the demo environment'],
    ['https://0x7f.1', 'APP_URL must not be a local address in the demo environment'],
    ['https://2130706433', 'APP_URL must not be a local address in the demo environment'],
    ['https://[::1]', 'APP_URL must not be a local address in the demo environment'],
    ['https://[0:0:0:0:0:0:0:1]', 'APP_URL must not be a local address in the demo environment'],
    ['https://[::ffff:127.0.0.1]', 'APP_URL must not be a local address in the demo environment'],
    ['https://[::ffff:127.9.9.9]', 'APP_URL must not be a local address in the demo environment'],
    ['https://0.0.0.0', 'APP_URL must not be a local address in the demo environment'],
    ['https://[::]', 'APP_URL must not be a local address in the demo environment'],
  ])('equivalent spelling %j, matched by ALLOWED_ORIGINS, is refused: %s', (address, problem) => {
    const problems = demoBaseUrlProblems(demoEnv({ APP_URL: address, ALLOWED_ORIGINS: address }));
    expect(problems).toContain(problem);
    expect(problems).toContain('APP_URL must be https://demo.therapybillai.com in the demo environment');
  });

  it.each([
    'https://demo.therapybillai.com.',
    'https://demo.therapybillai.com:8443',
    'https://demo.therapybillai.com.attacker.example',
    'https://other.therapybillai.com',
    'https://therapybillai.com',
    'https://10.0.0.5',
    'https://192.168.1.10',
    'https://demo.example.com',
    'https://demo.test',
    'https://scratch.test',
    'https://demo.example.test',
    'https://demo.test.',
    'https://test',
    'https://demo.test:8443',
  ])('any other address %j, matched by ALLOWED_ORIGINS, is refused', (address) => {
    expect(demoBaseUrlProblems(demoEnv({ APP_URL: address, ALLOWED_ORIGINS: address }))).toContain(
      'APP_URL must be https://demo.therapybillai.com in the demo environment',
    );
  });

  it('host comparison helpers', async () => {
    const { canonicalHost, isLoopbackHost, isLocalHost, isProductionAppHost } = await import('../services/demoEnvironment');
    expect(canonicalHost(' Example.COM.. ')).toBe('example.com');
    expect(canonicalHost('[::1]')).toBe('::1');
    expect(isProductionAppHost('APP.therapybillai.com.')).toBe(true);
    expect(isProductionAppHost('app.therapybillai.com.attacker.example')).toBe(false);
    for (const host of ['localhost', 'LOCALHOST.', 'a.localhost', '127.0.0.1', '127.200.3.4', '[::1]', '::1', '[::ffff:7f00:1]', '[::ffff:7fff:ffff]']) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ['128.0.0.1', '126.255.255.255', '1127.0.0.1', 'localhost.example.test', 'notlocalhost', '[::2]', '[::ffff:8000:1]', '0.0.0.0']) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
    expect(isLocalHost('0.0.0.0')).toBe(true);
    expect(isLocalHost('[::]')).toBe(true);
    expect(isLocalHost('demo.therapybillai.com')).toBe(false);
  });

  it('outside the demo environment nothing is pinned: any clean https origin is still accepted', () => {
    expect(getAppBaseUrl(env({ APP_URL: 'https://app.therapybillai.com' }))).toBe('https://app.therapybillai.com');
    expect(getAppBaseUrl(env({ APP_URL: 'https://anything.example.com' }))).toBe('https://anything.example.com');
    expect(baseUrlStartupWarnings(env({ APP_URL: 'https://app.therapybillai.com' }))).toEqual([]);
  });

  it('browser origins: the configured address only', () => {
    expect(isAllowedDemoOrigin(DEMO, demoEnv())).toBe(true);
    for (const origin of [
      'https://app.therapybillai.com', 'https://demo.therapybillai.com.attacker.example.test', 'http://demo.therapybillai.com',
      'https://demo.therapybillai.com:444', 'https://DEMO.example.test', 'http://localhost:5000', 'null', '',
    ]) {
      expect(isAllowedDemoOrigin(origin, demoEnv()), origin).toBe(false);
    }
    expect(isAllowedDemoOrigin(DEMO, env({ DEMO_ENVIRONMENT: 'true' }))).toBe(false);
  });
});

describe('source rules', () => {
  const SERVER_DIR = path.resolve(__dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry !== '__tests__' && entry !== 'node_modules') walk(full);
      } else if (full.endsWith('.ts')) files.push(full);
    }
  };
  walk(SERVER_DIR);
  const rel = (file: string) => path.relative(SERVER_DIR, file);
  const code = (file: string) => readFileSync(file, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
  const matching = (pattern: RegExp) => files.filter((file) => pattern.test(code(file))).map(rel).sort();

  it('only the helper reads APP_URL or BASE_URL', () => {
    // The helper itself reads them through its named constants. The one other
    // reader is the earlier demo start-up check on APP_URL.
    expect(matching(/process\.env\.(APP_URL|BASE_URL)\b|env\.(APP_URL|BASE_URL)\b|env\[['"](APP_URL|BASE_URL)['"]\]/)).toEqual([
      'services/demoEnvironment.ts',
    ]);
  });

  it("a request's Host header is read for a link only as a named transition fallback", () => {
    // index.ts: the http-to-https redirect outside the demo environment.
    expect(matching(/req\.get\(['"]host['"]\)|req\.headers\.host|req\.hostname|x-forwarded-host/i)).toEqual([
      'index.ts',
      'services/appBaseUrl.ts',
    ]);
  });

  it('the production address appears in server code only as a transition fallback, a demo refusal, or the desktop proxy default', () => {
    const lines = files.flatMap((file) =>
      code(file).split('\n').filter((line) => line.includes('app.therapybillai.com')).map((line) => `${rel(file)}: ${line.trim()}`),
    );
    for (const line of lines) {
      expect(
        /appBaseUrl(Or|AtModuleLoad)\('https:\/\/app\.therapybillai\.com'\)|PRODUCTION_APP_HOST = |THERAPYBILL_MCP_URL|origin === 'https:\/\/app\.therapybillai\.com'/.test(line),
        line,
      ).toBe(true);
    }
    expect(lines.length).toBeGreaterThan(4);
  });

  it('localhost appears as a link base only as a transition fallback', () => {
    const lines = files.flatMap((file) =>
      code(file).split('\n').filter((line) => /http:\/\/localhost/.test(line)).map((line) => `${rel(file)}: ${line.trim()}`),
    );
    for (const line of lines) {
      expect(/appBaseUrlOr\(/.test(line) || line.startsWith('swagger.ts:'), line).toBe(true);
    }
  });
});
