import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { isBrowserErrorReportingEnabled, isDemoPage } from '../lib/appEnvironment';

const DSN = 'https://0123456789abcdef@o0.ingest.sentry.io/1';

function setMarker(content: string | null) {
  document.head.querySelectorAll('meta[name="app-environment"]').forEach((node) => node.remove());
  if (content !== null) {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'app-environment');
    meta.setAttribute('content', content);
    document.head.prepend(meta);
  }
}

describe('appEnvironment', () => {
  afterEach(() => setMarker(null));

  it('a page without the marker is not a demo page', () => {
    expect(isDemoPage()).toBe(false);
  });

  it.each(['demo', 'DEMO', ' demo '])('a page marked %j is a demo page', (content) => {
    setMarker(content);
    expect(isDemoPage()).toBe(true);
  });

  it.each(['production', '', 'demo-ish'])('a page marked %j is not', (content) => {
    setMarker(content);
    expect(isDemoPage()).toBe(false);
  });

  it('browser error reporting needs a DSN', () => {
    expect(isBrowserErrorReportingEnabled(DSN)).toBe(true);
    expect(isBrowserErrorReportingEnabled(undefined)).toBe(false);
    expect(isBrowserErrorReportingEnabled('')).toBe(false);
  });

  it('browser error reporting is off on a demo page even with a DSN built in', () => {
    setMarker('demo');
    expect(isBrowserErrorReportingEnabled(DSN)).toBe(false);
  });

  it('the client entry point initializes the tracker only through this check', () => {
    const source = readFileSync(path.resolve(__dirname, '..', 'main.tsx'), 'utf8');
    expect(source).toMatch(/if \(isBrowserErrorReportingEnabled\(import\.meta\.env\.VITE_SENTRY_DSN\)\) \{\s*Sentry\.init\(/);
    expect(source).not.toMatch(/if \(import\.meta\.env\.VITE_SENTRY_DSN\)/);
  });
});
