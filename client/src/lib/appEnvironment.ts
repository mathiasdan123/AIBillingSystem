/**
 * Which environment served this page.
 *
 * The server adds <meta name="app-environment" content="demo"> to the page
 * shell in the demo environment only. It is read synchronously, before
 * anything else starts, so the same client build behaves correctly wherever
 * it is served.
 */
export const APP_ENVIRONMENT_META = 'app-environment';

export function isDemoPage(doc: Pick<Document, 'querySelector'> | undefined = typeof document === 'undefined' ? undefined : document): boolean {
  const content = doc?.querySelector(`meta[name="${APP_ENVIRONMENT_META}"]`)?.getAttribute('content');
  return (content ?? '').trim().toLowerCase() === 'demo';
}

/** Browser error reporting: needs a DSN, and never runs on a demo page. */
export function isBrowserErrorReportingEnabled(dsn: unknown, doc?: Pick<Document, 'querySelector'>): boolean {
  if (typeof dsn !== 'string' || dsn.trim() === '') return false;
  return !(doc ? isDemoPage(doc) : isDemoPage());
}
