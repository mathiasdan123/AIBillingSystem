/**
 * Whether this process reports errors to the external error tracker.
 *
 * On only when a DSN is configured AND this is not the demo environment.
 * The demo environment never reports, whatever its configuration says: a
 * DSN carried over from another environment's settings must not turn
 * reporting on. Every place that initializes or calls the tracker asks
 * this one function, so the answer cannot differ between them.
 */
import { isDemoEnvironment } from './demoEnvironment';

export function isErrorReportingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isDemoEnvironment(env)) return false;
  return String(env.SENTRY_DSN ?? '').trim() !== '';
}
