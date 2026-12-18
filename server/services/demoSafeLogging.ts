/**
 * Demo environment only: what a failure log line may contain at the call
 * sites that handle visitor-driven requests.
 *
 * A raw error can carry what the visitor typed (a validation message, a
 * database message quoting a value), and a stack or path can carry
 * identifiers. In the demo environment these call sites log a fixed message
 * with an approved error CLASS only. Outside the demo environment the data is
 * exactly what the call site logged before. This is applied per call site, not
 * as a global logger setting.
 */
import { isDemoEnvironment } from './demoEnvironment';
import { DEMO_AUDIT_EVENT_TYPES, DEMO_AUDIT_UNLABELED } from './demoAuditAllowlist';

// Error class names that are safe to record; anything else is just "Error".
const KNOWN_ERROR_CLASSES: ReadonlySet<string> = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ZodError']);

export function errorClassOf(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return KNOWN_ERROR_CLASSES.has(name) ? name : 'Error';
}

/** `raw` is what the call site logged before; the demo gets the class only. */
export function errorLogData<T extends Record<string, unknown>>(
  error: unknown,
  raw: T,
  env: NodeJS.ProcessEnv = process.env,
): T | { errorClass: string } {
  return isDemoEnvironment(env) ? { errorClass: errorClassOf(error) } : raw;
}

/** Direct console call: the demo logs the fixed message and the class only. */
export function consoleErrorSafe(message: string, error: unknown, env: NodeJS.ProcessEnv = process.env): void {
  if (isDemoEnvironment(env)) console.error(message, { errorClass: errorClassOf(error) });
  else console.error(message, error);
}

/** Log data for a site with nothing safe to add in the demo: `raw` elsewhere, `safe` in the demo. */
export function demoOrRaw<R, S>(raw: R, safe: S, env: NodeJS.ProcessEnv = process.env): R | S {
  return isDemoEnvironment(env) ? safe : raw;
}

/** A registered MCP tool name, or the fixed fallback for anything else. */
export function knownToolLabel(name: unknown): string {
  return typeof name === 'string' && DEMO_AUDIT_EVENT_TYPES.has(name) ? name : DEMO_AUDIT_UNLABELED;
}
