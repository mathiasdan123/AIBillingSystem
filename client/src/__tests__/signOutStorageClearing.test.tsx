/**
 * Every way a staff session ends leaves the browser tab the same way:
 * lib/clearSensitiveStorage removes the clinical draft and the portal tokens,
 * and keeps a SOAP save whose outcome is still unknown (see
 * soapSaveOperation.test.ts for that rule itself).
 *
 * Two paths did not call it: the Sign Out button on the Settings page and
 * the "session expired" handling that follows a 401. This file covers those
 * two:
 *  - the 401 handler is exercised for real: <App /> is rendered and the
 *    'auth-error' event the query cache raises is dispatched at it;
 *  - the Settings button is checked in the page source (the page is not
 *    rendered here; the click itself is covered by the browser check).
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import * as fs from 'fs';
import * as path from 'path';
import App from '../App';
import {
  beginSoapSaveOperation,
  clearSoapSaveOperations,
  listSoapSaveOperations,
  markSoapNoteSaved,
  markSoapSaveUnconfirmed,
  settleSoapSaveGoalLinks,
} from '@/lib/soapSaveOperation';

vi.mock('@/hooks/useAuth', () => ({
  useAuth: vi.fn(() => ({
    isAuthenticated: false,
    isLoading: true,
    isAdmin: false,
    hasFinancialAccess: false,
    user: undefined,
    currentRole: 'therapist' as const,
    actualRole: 'therapist' as const,
    needsMfaSetup: false,
    needsMfaChallenge: false,
  })),
}));

global.fetch = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response));

const src = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');

/** What a signed-in tab can hold: a draft, both portal tokens, one unresolved and one settled save, and a preference. */
function fillTabStorage() {
  window.sessionStorage.setItem('soap-notes-draft', '{"selectedPatient":7,"mood":"synthetic"}');
  window.localStorage.setItem('portalToken', 'synthetic-portal-token');
  window.sessionStorage.setItem('patientPortalToken', 'synthetic-patient-portal-token');
  window.localStorage.setItem('i18nLanguage', 'en');
  const unresolved = beginSoapSaveOperation({ userId: 'user-1', patientId: 7 });
  markSoapSaveUnconfirmed(unresolved.operationKey);
  const settled = beginSoapSaveOperation({ userId: 'user-1', patientId: 8 });
  markSoapNoteSaved(settled.operationKey, 608);
  settleSoapSaveGoalLinks(settled.operationKey, 'saved');
  return { unresolvedKey: unresolved.operationKey, settledKey: settled.operationKey };
}
const expectUntouched = (keys: { unresolvedKey: string; settledKey: string }) => {
  expect(window.sessionStorage.getItem('soap-notes-draft')).not.toBeNull();
  expect(window.localStorage.getItem('portalToken')).toBe('synthetic-portal-token');
  expect(window.sessionStorage.getItem('patientPortalToken')).toBe('synthetic-patient-portal-token');
  expect(listSoapSaveOperations().map((e) => e.operationKey).sort()).toEqual([keys.unresolvedKey, keys.settledKey].sort());
};
const sessionExpired = (status: string) =>
  window.dispatchEvent(new CustomEvent('auth-error', { detail: { message: 'Session expired, please log in again', status } }));

describe('the 401 "session expired" path', () => {
  let consoleError: { mockRestore: () => void };
  beforeEach(() => {
    vi.useFakeTimers();
    window.sessionStorage.clear();
    window.localStorage.clear();
    clearSoapSaveOperations();
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {}); // jsdom does not navigate
  });
  afterEach(() => {
    vi.useRealTimers();
    consoleError.mockRestore();
  });

  it('clears the draft and tokens when the session-expired redirect fires, and keeps the unresolved save', () => {
    render(<App />);
    const keys = fillTabStorage();
    sessionExpired('401: {"message":"Unauthorized"}');
    // Nothing is cleared while the "Session expired" toast is still showing.
    vi.advanceTimersByTime(1499);
    expectUntouched(keys);
    // The redirect fires: the tab is left as a sign-out leaves it.
    vi.advanceTimersByTime(2);
    expect(window.sessionStorage.getItem('soap-notes-draft')).toBeNull();
    expect(window.localStorage.getItem('portalToken')).toBeNull();
    expect(window.sessionStorage.getItem('patientPortalToken')).toBeNull();
    expect(listSoapSaveOperations().map((e) => e.operationKey)).toEqual([keys.unresolvedKey]);
    expect(listSoapSaveOperations()[0]).toMatchObject({ userId: 'user-1', patientId: 7, noteStatus: 'unconfirmed' });
    // A non-sensitive preference is left alone, as on the other paths.
    expect(window.localStorage.getItem('i18nLanguage')).toBe('en');
  });

  it.each([
    ['a 500 whose text happens to contain "401"', '500: {"error":"upstream answered 401"}'],
    ['a 404 for a record whose number contains 401', '404: {"message":"Claim 1401 not found"}'],
    ['a rate-limit answer with retryAfter 401', '429: {"message":"Too many requests","retryAfter":401}'],
  ])('does not clear anything for %s', (_label, status) => {
    render(<App />);
    const keys = fillTabStorage();
    sessionExpired(status);
    vi.advanceTimersByTime(5000);
    expectUntouched(keys);
  });

  it('several 401s in a row (one per failing query) end in the same state', () => {
    render(<App />);
    const keys = fillTabStorage();
    for (let i = 0; i < 4; i++) sessionExpired('401: {"message":"Unauthorized"}');
    vi.advanceTimersByTime(2000);
    expect(window.sessionStorage.getItem('soap-notes-draft')).toBeNull();
    expect(listSoapSaveOperations().map((e) => e.operationKey)).toEqual([keys.unresolvedKey]);
  });
});

describe('sign-out paths in the source', () => {
  it('the Settings Sign Out button clears tab storage before leaving, like every other sign-out control', () => {
    const settings = src('pages/settings.tsx');
    expect(settings).toContain('import { clearSensitiveStorage } from "@/lib/clearSensitiveStorage";');
    // The only navigation to the logout route on that page goes through the clearing first.
    expect(settings.match(/\/api\/logout/g)).toHaveLength(1);
    expect(settings).toContain('onClick={() => { clearSensitiveStorage(); window.location.href = "/api/logout"; }}');
  });

  it('the 401 handler calls the same function, inside the redirect and only for a real 401 status', () => {
    const app = src('App.tsx');
    expect(app).toContain('import { clearSensitiveStorage } from "@/lib/clearSensitiveStorage";');
    const handler = app.slice(app.indexOf('function AuthErrorListener()'), app.indexOf("window.addEventListener('auth-error', handler);"));
    const guard = handler.indexOf("if (typeof detail?.status === 'string' && /^401\\b/.test(detail.status)) {");
    const clearing = handler.indexOf('clearSensitiveStorage();');
    const redirect = handler.indexOf("window.location.href = '/api/login';");
    expect(guard).toBeGreaterThan(-1);
    expect(clearing).toBeGreaterThan(guard);
    expect(redirect).toBeGreaterThan(clearing);
    expect(handler.match(/clearSensitiveStorage\(\)/g)).toHaveLength(1);
  });

  it('no sign-out or session-expired path in the client leaves through /api/logout or /api/login without the clearing', () => {
    const files = [
      'components/SimpleNavigation.tsx', 'pages/settings.tsx', 'pages/mfa-challenge.tsx', 'pages/mfa-setup-required.tsx',
      'hooks/useIdleTimeout.ts',
    ];
    for (const rel of files) {
      const text = src(rel);
      const leaving = text.match(/window\.location\.href = ['"]\/api\/logout['"]/g) ?? [];
      const cleared = text.match(/clearSensitiveStorage\(\);\s*window\.location\.href = ['"]\/api\/logout['"]/g) ?? [];
      expect(leaving.length, rel).toBeGreaterThan(0);
      expect(cleared.length, rel).toBe(leaving.length);
    }
    // No new storage logic was added for these paths: the two files only import and call the one function.
    for (const rel of ['App.tsx', 'pages/settings.tsx']) {
      expect(src(rel)).not.toMatch(/sessionStorage\.(removeItem|clear)|localStorage\.(removeItem|clear)|soap-save-operation/);
    }
  });
});
