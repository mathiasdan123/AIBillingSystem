/**
 * Clear PHI/credential material from browser storage on logout (and idle
 * timeout). Without this, a SOAP-note draft (clinical PHI) and patient-portal
 * access tokens persisted across logout on a shared/kiosk machine and were
 * readable by the next user or any XSS.
 *
 * Preserves non-sensitive UX prefs (e.g. i18nLanguage).
 */
import { pruneSoapSaveOperationsForSignOut } from './soapSaveOperation';

const SENSITIVE_KEYS = [
  'soap-notes-draft',
  'portalToken',
  'patientPortalToken',
];

export function clearSensitiveStorage(): void {
  try {
    for (const key of SENSITIVE_KEYS) {
      localStorage.removeItem(key);
      sessionStorage.removeItem(key);
    }
  } catch {
    // storage may be unavailable (private mode) — nothing to clear
  }
  // The stored SOAP save operations (lib/soapSaveOperation.ts) hold ids, a
  // random key and statuses -- no note or goal text -- and are NOT wiped
  // wholesale. A save whose outcome is still unknown must stay repeatable by
  // the same user after signing in again, so only resolved entries are
  // removed here. Entries are looked up by user and patient, so a different
  // user signing in on this browser never picks one up.
  try {
    pruneSoapSaveOperationsForSignOut();
  } catch {
    // storage may be unavailable — nothing to prune
  }
}
