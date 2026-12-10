import { describe, it, expect, beforeAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { DEMO_SHELL_META, isShellRequestPath, serveStatic } from '../static';

const SHELL = '<!DOCTYPE html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>shell</title>\n  </head>\n  <body><div id="root"></div><script type="module" src="/assets/app-abc123.js"></script></body>\n</html>\n';
const ASSET = 'console.log("bundle");\n';
const OTHER_PAGE = '<!DOCTYPE html><html><head><title>other</title></head><body>standalone</body></html>';
const NO_CACHE = 'no-cache, no-store, must-revalidate, max-age=0';
const IMMUTABLE = 'public, max-age=31536000, immutable';

let dist = '';
const appFor = (demo: boolean | undefined) => {
  const app = express();
  if (demo === undefined) serveStatic(app, dist);
  else serveStatic(app, dist, { demo });
  return app;
};

beforeAll(() => {
  dist = mkdtempSync(path.join(tmpdir(), 'shell-serving-'));
  mkdirSync(path.join(dist, 'assets'));
  writeFileSync(path.join(dist, 'index.html'), SHELL);
  writeFileSync(path.join(dist, 'assets', 'app-abc123.js'), ASSET);
  writeFileSync(path.join(dist, 'assets', 'app-abc123.js.map'), '{}');
  writeFileSync(path.join(dist, 'standalone.html'), OTHER_PAGE);
});

// Every way a browser can be handed the page shell.
const SHELL_PATHS = [
  '/',
  '/index.html',
  '/INDEX.HTML',
  '/Index.Html',
  '/index.html?x=1',
  '//index.html',
  '/./index.html',
  '/assets/../index.html',
  '/assets/..%2Findex.html',
  '/%69ndex.html',
  '/index%2Ehtml',
  '/patients/123',
  '/settings/billing',
  '/nested/index.html',
];

describe('demo environment: the shell is always the marked one', () => {
  it.each(SHELL_PATHS)('GET %s -> marked shell, never cached', async (urlPath) => {
    const res = await request(appFor(true)).get(urlPath);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain(DEMO_SHELL_META);
    expect(res.text.indexOf(DEMO_SHELL_META)).toBeLessThan(res.text.indexOf('<script'));
    expect(res.headers['cache-control']).toBe(NO_CACHE);
  });

  it('no path returns the unmarked shell that is on disk', async () => {
    for (const urlPath of SHELL_PATHS) {
      const res = await request(appFor(true)).get(urlPath);
      expect(res.text, urlPath).not.toBe(SHELL);
    }
  });

  it('HEAD /index.html is answered by the same handler', async () => {
    const res = await request(appFor(true)).head('/index.html');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(NO_CACHE);
    expect(Number(res.headers['content-length'])).toBe(Buffer.byteLength(SHELL) + Buffer.byteLength(`\n    ${DEMO_SHELL_META}`));
  });

  it('assets are served from disk unchanged, with long-lived caching', async () => {
    const res = await request(appFor(true)).get('/assets/app-abc123.js');
    expect(res.status).toBe(200);
    expect(res.text).toBe(ASSET);
    expect(res.headers['cache-control']).toBe(IMMUTABLE);
  });

  it('other files are served from disk unchanged; source maps stay blocked', async () => {
    const other = await request(appFor(true)).get('/standalone.html');
    expect(other.status).toBe(200);
    expect(other.text).toBe(OTHER_PAGE);
    expect(other.headers['cache-control']).toBe(NO_CACHE);
    expect((await request(appFor(true)).get('/assets/app-abc123.js.map')).status).toBe(404);
  });
});

describe.each([
  ['no options (how it was called before)', undefined],
  ['demo: false', false],
])('outside the demo environment (%s): behaviour is unchanged', (_label, demo) => {
  it.each(['/', '/index.html', '/patients/123'])('GET %s -> the shell exactly as built', async (urlPath) => {
    const res = await request(appFor(demo as boolean | undefined)).get(urlPath);
    expect(res.status).toBe(200);
    expect(res.text).toBe(SHELL);
    expect(res.text).not.toContain('app-environment');
    expect(res.headers['cache-control']).toBe(NO_CACHE);
  });

  it('assets keep long-lived caching; source maps stay blocked', async () => {
    const asset = await request(appFor(demo as boolean | undefined)).get('/assets/app-abc123.js');
    expect(asset.text).toBe(ASSET);
    expect(asset.headers['cache-control']).toBe(IMMUTABLE);
    expect((await request(appFor(demo as boolean | undefined)).get('/assets/app-abc123.js.map')).status).toBe(404);
  });
});

describe('isShellRequestPath', () => {
  it.each(['/', '', '//', '/index.html', '/INDEX.HTML', '/a/b/index.html', '/a/../index.html', '/index.html/', '/%69ndex.html', '\\index.html'])(
    'shell: %j',
    (value) => expect(isShellRequestPath(value)).toBe(true),
  );

  it.each(['/assets/app.js', '/standalone.html', '/index.html.bak', '/index.htm', '/myindex.html', '/patients/123', '/%E0%A4%A'])(
    'not the shell: %j',
    (value) => expect(isShellRequestPath(value)).toBe(false),
  );
});
