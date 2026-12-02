/**
 * Platform (superadmin) allowlist.
 *
 * Regular practice admins are tenant-scoped: they administer their OWN
 * practice and nothing else. A *platform* admin — the operator of
 * TherapyBill itself — has the platform functions on top (the support queue
 * across practices, platform-wide BAA records, the billing engine, the audit
 * integrity check).
 *
 * Source: PLATFORM_ADMIN_EMAILS (comma-separated, case-insensitive). There is
 * no built-in default: when the variable is unset or blank, nobody is a
 * platform admin. Set it wherever a platform admin is needed.
 */
import logger from './logger';

let warnedUnset = false;

function loadAllowlist(): Set<string> {
  const raw = process.env.PLATFORM_ADMIN_EMAILS;
  const emails = raw && raw.trim()
    ? raw.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
    : [];
  if (emails.length === 0 && !warnedUnset && process.env.NODE_ENV === 'production') {
    warnedUnset = true;
    logger.warn('PLATFORM_ADMIN_EMAILS is not set: no account has platform admin functions');
  }
  return new Set(emails);
}

export function isPlatformAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return loadAllowlist().has(email.toLowerCase());
}
