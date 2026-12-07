// Keeps the server session alive while the user is active in the browser.
// The server session expires after 30 minutes without a request; mouse and
// keyboard activity alone makes no request, so this sends a light ping.
// GET /api/auth/user is not an MFA-gated route, so it does not extend the MFA
// re-verification window.

export const KEEP_ALIVE_INTERVAL_MS = 5 * 60 * 1000;

let lastPingAt = 0;

export function pingSession(force = false, now: number = Date.now()): void {
  if (!force && now - lastPingAt < KEEP_ALIVE_INTERVAL_MS) return;
  lastPingAt = now;
  // Failures are ignored: the next real request handles an expired session.
  void fetch('/api/auth/user', { credentials: 'include', cache: 'no-store' }).catch(() => {});
}

export function resetKeepAliveForTests(): void {
  lastPingAt = 0;
}
