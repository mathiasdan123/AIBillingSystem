/**
 * Pins how the in-progress SOAP draft kept in the browser (sessionStorage,
 * key "soap-notes-draft") is cleared. The draft is clinical text held in clear
 * text in the tab, which is accepted only because every exit removes it.
 * If one of these assertions fails, a clearing path was removed or renamed:
 * restore it, or make the change on purpose and update this test.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { clearSensitiveStorage } from '@/lib/clearSensitiveStorage';

const src = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf8');
const KEY = 'soap-notes-draft';

describe('SOAP draft in browser storage', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  it('the page stores the draft under the key the clearing function removes', () => {
    const page = src('pages/soap-notes.tsx');
    expect(page).toContain(`const STORAGE_KEY = "${KEY}";`);
    expect(src('lib/clearSensitiveStorage.ts')).toContain(`'${KEY}'`);
  });

  it('the page writes the draft to sessionStorage only, never localStorage', () => {
    const page = src('pages/soap-notes.tsx');
    expect(page).toContain('sessionStorage.setItem(STORAGE_KEY,');
    expect(page).not.toMatch(/localStorage\.setItem\(STORAGE_KEY/);
  });

  it('sign-out and session-expiry clearing removes the draft from both storages', () => {
    window.sessionStorage.setItem(KEY, '{"assessment":"fake"}');
    window.localStorage.setItem(KEY, '{"assessment":"fake"}');
    window.localStorage.setItem('i18nLanguage', 'en');
    clearSensitiveStorage();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(window.localStorage.getItem(KEY)).toBeNull();
    expect(window.localStorage.getItem('i18nLanguage')).toBe('en');
  });

  it('idle timeout clears storage before it leaves for /api/logout', () => {
    expect(src('hooks/useIdleTimeout.ts')).toMatch(
      /clearSensitiveStorage\(\);\s*window\.location\.href = '\/api\/logout'/,
    );
  });

  it('the Sign Out button and the 401 redirect clear storage before leaving', () => {
    expect(src('pages/settings.tsx')).toContain(
      'onClick={() => { clearSensitiveStorage(); window.location.href = "/api/logout"; }}',
    );
    const app = src('App.tsx');
    const handler = app.slice(app.indexOf('function AuthErrorListener()'));
    expect(handler.indexOf('clearSensitiveStorage();')).toBeGreaterThan(-1);
    expect(handler.indexOf('clearSensitiveStorage();')).toBeLessThan(handler.indexOf("window.location.href = '/api/login';"));
  });

  it('a successful submit removes the draft', () => {
    const page = src('pages/soap-notes.tsx');
    expect(page).toMatch(/sessionStorage\.removeItem\(STORAGE_KEY\);/);
    const removal = page.indexOf('sessionStorage.removeItem(STORAGE_KEY);');
    const marker = page.lastIndexOf('Clear saved draft', removal);
    expect(marker).toBeGreaterThan(-1);
    expect(removal - marker).toBeLessThan(200);
  });
});
