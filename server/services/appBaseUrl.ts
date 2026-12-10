/**
 * The application's own public address, for building absolute links.
 *
 * One rule for every link the server writes into an email, a redirect or a
 * response: the address comes from configuration (APP_URL), never from a
 * hostname written into the code and never from what a request claims in
 * its Host, Origin or Referer header.
 *
 * BASE_URL is accepted as a second name for the same setting for one
 * release, because some call sites read it before this module existed.
 * APP_URL wins when both are set.
 *
 * Transition: production does not set APP_URL yet. Until it does, each call
 * site keeps the fallback it had before (appBaseUrlOr), so nothing changes
 * there. The demo environment has no fallback at all: its address is
 * configured and checked at startup, and a link is never built from
 * anything else.
 */
import {
  APPROVED_DEMO_APP_ORIGIN,
  SCRATCH_DEMO_HOST_SUFFIX,
  canonicalHost,
  isDemoEnvironment,
  isLocalHost,
  isLoopbackHost,
  isProductionAppHost,
} from './demoEnvironment';

export { isLoopbackHost };

export const APP_URL_ENV_VAR = 'APP_URL';
export const BASE_URL_ALIAS_ENV_VAR = 'BASE_URL';

export type ParsedBaseUrl = { ok: true; origin: string; host: string } | { ok: false; reason: string };

/**
 * Reads a configured address. Accepts an origin only: scheme and host, an
 * optional port, nothing else. https is required except for a loopback host
 * (local development). The result has no trailing slash.
 */
export function parseBaseUrl(raw: unknown): ParsedBaseUrl {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { ok: false, reason: 'is not set' };
  if (/[\s\\<>"'`]/.test(text) || /[\u0000-\u001f\u007f]/.test(text)) {
    return { ok: false, reason: 'contains characters that are not allowed in an address' };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: 'is not a readable URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, reason: 'must start with https://' };
  }
  if (!url.hostname) return { ok: false, reason: 'has no host' };
  if (url.username || url.password) return { ok: false, reason: 'must not contain a user name or password' };
  if (url.search || url.hash || text.includes('?') || text.includes('#')) {
    return { ok: false, reason: 'must not contain a query string or fragment' };
  }
  if (url.pathname !== '/' && url.pathname !== '') return { ok: false, reason: 'must not contain a path' };
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    return { ok: false, reason: 'must use https' };
  }
  return { ok: true, origin: url.origin, host: url.hostname.toLowerCase() };
}

export interface ConfiguredBaseUrl {
  /** The usable address, or null when nothing usable is configured. */
  origin: string | null;
  /** Which variable it came from. */
  source: typeof APP_URL_ENV_VAR | typeof BASE_URL_ALIAS_ENV_VAR | null;
  /** Variables that are set but cannot be used, with the reason. */
  rejected: Array<{ name: string; reason: string }>;
}

export function readConfiguredBaseUrl(env: NodeJS.ProcessEnv = process.env): ConfiguredBaseUrl {
  const rejected: ConfiguredBaseUrl['rejected'] = [];
  for (const name of [APP_URL_ENV_VAR, BASE_URL_ALIAS_ENV_VAR] as const) {
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === '') continue;
    const parsed = parseBaseUrl(raw);
    if (parsed.ok) return { origin: parsed.origin, source: name, rejected };
    rejected.push({ name, reason: parsed.reason });
  }
  return { origin: null, source: null, rejected };
}

export class AppBaseUrlNotConfiguredError extends Error {
  readonly code = 'APP_BASE_URL_NOT_CONFIGURED';
  constructor() {
    super('The application address is not configured; a link cannot be built');
    this.name = 'AppBaseUrlNotConfiguredError';
  }
}

/**
 * The configured address, or null when none is configured.
 *
 * Demo environment: never null. If the address is somehow missing there,
 * this throws, so no link is built at all.
 */
export function getAppBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const { origin } = readConfiguredBaseUrl(env);
  if (origin) return origin;
  if (isDemoEnvironment(env)) throw new AppBaseUrlNotConfiguredError();
  return null;
}

/**
 * The configured address; when none is configured, the fallback this call
 * site used before this module existed.
 *
 * The fallback is for the production transition only and is evaluated only
 * when needed, so a request header is not even read once the address is
 * configured. In the demo environment the fallback is never used.
 */
export function appBaseUrlOr(
  legacyFallback: string | (() => string),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = getAppBaseUrl(env);
  if (configured) return configured;
  return typeof legacyFallback === 'function' ? legacyFallback() : legacyFallback;
}

/**
 * A host that can never resolve (the reserved .invalid domain). Used only
 * by appBaseUrlAtModuleLoad below.
 */
export const UNCONFIGURED_PLACEHOLDER_ORIGIN = 'https://address-not-configured.invalid';

/**
 * For the few values computed while a module is being loaded, which is
 * before the start-up checks have run and printed their report.
 *
 * Same as appBaseUrlOr, except that in the demo environment with no usable
 * address it returns a placeholder that cannot resolve instead of throwing,
 * so the start-up check (which runs next and stops the process) is what the
 * operator sees. The placeholder is never the production address, localhost
 * or anything a request supplied.
 */
export function appBaseUrlAtModuleLoad(legacyFallback: string, env: NodeJS.ProcessEnv = process.env): string {
  const { origin } = readConfiguredBaseUrl(env);
  if (origin) return origin;
  return isDemoEnvironment(env) ? UNCONFIGURED_PLACEHOLDER_ORIGIN : legacyFallback;
}

/** The fallback some call sites used: whatever the request says its own address is. */
export function requestClaimedOrigin(req: { protocol: string; get: (name: string) => string | undefined }): string {
  return `${req.protocol}://${req.get('host')}`;
}

/**
 * Demo environment: what is wrong with the address settings. Empty when
 * they are usable. Stricter than parseBaseUrl: APP_URL must be exactly the
 * approved demo origin (or a reserved .test name for local and CI runs),
 * and every related setting must name that same origin.
 *
 * Hosts are compared in one canonical spelling, so an equivalent way of
 * writing production's or a local address (a trailing dot, another loopback
 * address) is recognised for what it is.
 */
export function demoBaseUrlProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const problems: string[] = [];
  const app = parseBaseUrl(env[APP_URL_ENV_VAR]);
  if (!app.ok) {
    problems.push(
      app.reason === 'is not set' ? 'APP_URL must be set in the demo environment' : `APP_URL ${app.reason}`,
    );
    return problems;
  }
  if (!app.origin.startsWith('https://')) problems.push('APP_URL must use https in the demo environment');
  if (isLocalHost(app.host)) problems.push('APP_URL must not be a local address in the demo environment');
  if (isProductionAppHost(app.host)) problems.push('APP_URL points at the production application');
  const isScratch =
    app.host === canonicalHost(app.host) &&
    app.host.endsWith(SCRATCH_DEMO_HOST_SUFFIX) &&
    app.origin === `https://${app.host}`;
  if (app.origin !== APPROVED_DEMO_APP_ORIGIN && !isScratch) {
    problems.push(`APP_URL must be ${APPROVED_DEMO_APP_ORIGIN} in the demo environment`);
  }

  const aliasRaw = env[BASE_URL_ALIAS_ENV_VAR];
  if (aliasRaw !== undefined && String(aliasRaw).trim() !== '') {
    const alias = parseBaseUrl(aliasRaw);
    if (!alias.ok) problems.push(`BASE_URL ${alias.reason}`);
    else if (alias.origin !== app.origin) problems.push('BASE_URL does not match APP_URL');
  }

  const origins = String(env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (origins.length === 0) {
    problems.push('ALLOWED_ORIGINS must be set to the demo address');
  } else if (origins.some((origin) => origin !== app.origin)) {
    problems.push('ALLOWED_ORIGINS must contain only the address in APP_URL');
  }
  return problems;
}

/**
 * Outside the demo environment: lines to print at startup about the address
 * settings. Never stops a start.
 */
export function baseUrlStartupWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const { origin, source, rejected } = readConfiguredBaseUrl(env);
  const warnings = rejected.map(({ name, reason }) => `${name} ${reason}; it is being ignored`);
  if (!origin) {
    warnings.push('APP_URL is not set: links are built with each feature\'s previous fallback until it is configured');
  } else if (source === BASE_URL_ALIAS_ENV_VAR) {
    warnings.push('BASE_URL is being used as the application address; set APP_URL instead');
  }
  return warnings;
}

/**
 * Which browser origins may make cross-origin requests in the demo
 * environment: its own configured address and nothing else.
 */
export function isAllowedDemoOrigin(origin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const { origin: configured } = readConfiguredBaseUrl(env);
  return configured !== null && origin === configured;
}
