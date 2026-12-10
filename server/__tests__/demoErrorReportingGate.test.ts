import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { isErrorReportingEnabled } from '../services/errorReporting';
import { DEMO_SHELL_META, markShellAsDemo } from '../static';

const DSN = 'https://0123456789abcdef@o0.ingest.sentry.io/1';

describe('isErrorReportingEnabled', () => {
  it('on with a DSN outside the demo environment', () => {
    expect(isErrorReportingEnabled({ SENTRY_DSN: DSN, NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toBe(true);
    expect(isErrorReportingEnabled({ SENTRY_DSN: DSN, DEMO_ENVIRONMENT: 'false' } as NodeJS.ProcessEnv)).toBe(true);
  });

  it.each([undefined, '', '   '])('off without a DSN (%j)', (dsn) => {
    expect(isErrorReportingEnabled({ SENTRY_DSN: dsn } as NodeJS.ProcessEnv)).toBe(false);
  });

  it('off in the demo environment even when a DSN is configured', () => {
    expect(isErrorReportingEnabled({ SENTRY_DSN: DSN, DEMO_ENVIRONMENT: 'true', NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toBe(false);
    expect(isErrorReportingEnabled({ SENTRY_DSN: DSN, DEMO_ENVIRONMENT: ' TRUE ' } as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe('the server entry point asks one question everywhere', () => {
  // The entry point cannot be imported in a unit test (it starts a server),
  // so this reads it: every use of the tracker must sit behind the shared
  // answer, and none may test the DSN on its own again.
  const source = readFileSync(path.resolve(__dirname, '..', 'index.ts'), 'utf8');

  it('decides once, from isErrorReportingEnabled', () => {
    expect(source).toMatch(/const errorReportingEnabled = isErrorReportingEnabled\(\);/);
  });

  it('no tracker call is gated on the DSN alone', () => {
    const dsnGates = source.match(/if \(process\.env\.SENTRY_DSN\)/g) ?? [];
    expect(dsnGates).toEqual([]);
  });

  it.each(['Sentry.init(', 'Sentry.captureException(reason)', 'Sentry.setupExpressErrorHandler(app)', 'Sentry.captureException(err)'])(
    '%s sits directly behind the shared answer',
    (call) => {
      const at = source.indexOf(call);
      expect(at).toBeGreaterThan(-1);
      const before = source.slice(0, at).trimEnd();
      expect(before.endsWith('if (errorReportingEnabled) {')).toBe(true);
    },
  );
});

describe('markShellAsDemo', () => {
  const shell = '<!DOCTYPE html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n  </head>\n  <body></body>\n</html>';

  it('puts the marker first in <head>, ahead of every script', () => {
    const marked = markShellAsDemo(shell);
    expect(marked).toContain(DEMO_SHELL_META);
    expect(marked.indexOf(DEMO_SHELL_META)).toBeLessThan(marked.indexOf('<meta charset'));
    expect(marked.indexOf(DEMO_SHELL_META)).toBeGreaterThan(marked.indexOf('<head>'));
  });

  it('handles a <head> with attributes and does not mark twice', () => {
    const marked = markShellAsDemo('<html><head data-x="1"><title>t</title></head></html>');
    expect(marked).toContain(`<head data-x="1">\n    ${DEMO_SHELL_META}`);
    expect(markShellAsDemo(marked)).toBe(marked);
  });

  it('refuses a shell it cannot mark rather than serving it unmarked', () => {
    expect(() => markShellAsDemo('<html><body></body></html>')).toThrow(/cannot be marked/);
  });
});
