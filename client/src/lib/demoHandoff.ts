/**
 * One-click entry from the public site into the isolated demo.
 *
 * Two sides, owned by two different releases:
 *
 *  - MAIN SITE (production release). The "Try Demo" buttons never call the
 *    production demo login. With the switch off (hard-off) they say
 *    the demo is not open and do nothing else. With it on they navigate the
 *    browser straight to DEMO_START_URL: the exact HTTPS demo origin plus a
 *    non-secret marker. Nothing is sent, no credential or token is created.
 *
 *  - DEMO ORIGIN (demo release). Only on that exact origin, in a page the
 *    server marked as the demo environment, the marker is removed from the
 *    address first (so a reload or a second tab cannot reuse it) and then the
 *    ordinary same-origin demo sign-in runs, with every check the server
 *    already applies to it.
 *
 * The client build is the same image in both places, so the consumer code is
 * inert on production: its origin check fails there, and production's demo
 * login stays off on the server.
 */
import { isDemoPage } from './appEnvironment';

export const DEMO_ORIGIN = 'https://demo.therapybillai.com';
export const DEMO_START_PARAM = 'demo_start';
export const DEMO_START_VALUE = '1';
export const DEMO_START_URL = `${DEMO_ORIGIN}/?${DEMO_START_PARAM}=${DEMO_START_VALUE}`;
export const DEMO_UNAVAILABLE_MESSAGE = 'The live demo is not open yet. Please check back soon.';
export const DEMO_FAILED_MESSAGE = 'The demo could not be started. Please try again in a moment.';
export const DEMO_AUTOSTART_FAILED_MESSAGE = 'The demo did not start on its own. Please use the Try Demo button on this page.';

/**
 * Hard-off switch for the main-site handoff. It is a source constant, not an
 * environment value: no build setting, query string or stored value can turn
 * it on. Enabling it means changing this line, which ships only through a
 * separately approved production release.
 */
export const DEMO_HANDOFF_ENABLED = false;

export function isDemoHandoffEnabled(): boolean {
  return DEMO_HANDOFF_ENABLED;
}

/** True only on the exact demo origin, in a page the server marked as the demo. */
export function isOnDemoOrigin(
  location: Pick<Location, 'origin'> = window.location,
  doc?: Pick<Document, 'querySelector'>,
): boolean {
  return location.origin === DEMO_ORIGIN && (doc ? isDemoPage(doc) : isDemoPage());
}

/** Whether the buttons should offer a demo at all from this page. */
export function isDemoAvailableHere(enabled = isDemoHandoffEnabled(), location: Pick<Location, 'origin'> = window.location, doc?: Pick<Document, 'querySelector'>): boolean {
  return isOnDemoOrigin(location, doc) || enabled;
}

export type DemoEntryResult = 'unavailable' | 'navigated' | 'signed-in' | 'failed';

/** The existing same-origin demo sign-in. Relative URL: it can only reach this origin. */
export async function signInOnDemoOrigin(fetchFn: typeof fetch = fetch): Promise<'signed-in' | 'failed'> {
  try {
    const res = await fetchFn('/api/demo-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
    });
    return res.ok ? 'signed-in' : 'failed';
  } catch {
    return 'failed';
  }
}

export interface DemoEntryDeps {
  enabled?: boolean;
  location?: Pick<Location, 'origin'>;
  doc?: Pick<Document, 'querySelector'>;
  navigate?: (url: string) => void;
  fetchFn?: typeof fetch;
}

/** What a "Try Demo" click does. */
export async function openDemo(deps: DemoEntryDeps = {}): Promise<DemoEntryResult> {
  const location = deps.location ?? window.location;
  if (isOnDemoOrigin(location, deps.doc)) return signInOnDemoOrigin(deps.fetchFn);
  if (!(deps.enabled ?? isDemoHandoffEnabled())) return 'unavailable';
  (deps.navigate ?? ((url: string) => window.location.assign(url)))(DEMO_START_URL);
  return 'navigated';
}

let pendingStart = false;

/**
 * Run once, before the app renders. On the demo origin (exact origin and
 * server-marked demo page) it removes the start marker from the address
 * whether or not the visitor is signed in, and remembers that a start was
 * requested only for the exact marker value. Anywhere else it does nothing.
 */
export function takeDemoStartMarker(
  location: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash'> = window.location,
  history: Pick<History, 'replaceState'> = window.history,
  doc?: Pick<Document, 'querySelector'>,
): boolean {
  if (!isOnDemoOrigin(location, doc)) return false;
  const params = new URLSearchParams(location.search);
  if (!params.has(DEMO_START_PARAM)) return false;
  const exact = params.get(DEMO_START_PARAM) === DEMO_START_VALUE;
  params.delete(DEMO_START_PARAM);
  const rest = params.toString();
  history.replaceState(null, '', `${location.pathname}${rest ? `?${rest}` : ''}${location.hash}`);
  pendingStart = exact;
  return exact;
}

/**
 * Called by the signed-out landing page only. If a start was requested and
 * not yet used, use it now (once) and run the ordinary same-origin demo
 * sign-in. A signed-in visitor never reaches this page, so no second session
 * is started for them. No retry.
 */
export async function consumeDemoStart(
  fetchFn: typeof fetch = fetch,
  location: Pick<Location, 'origin'> = window.location,
  doc?: Pick<Document, 'querySelector'>,
): Promise<'none' | 'signed-in' | 'failed'> {
  if (!pendingStart) return 'none';
  pendingStart = false;
  if (!isOnDemoOrigin(location, doc)) return 'none';
  return signInOnDemoOrigin(fetchFn);
}

/** Test helper: forget any remembered start. */
export function resetDemoStartForTests(): void {
  pendingStart = false;
}
