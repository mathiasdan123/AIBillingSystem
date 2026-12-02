/**
 * A ratchet over server/routes: which route files still decide for
 * themselves which practice a request acts in, instead of importing
 * getAuthorizedPracticeId from utils/practiceScope.
 *
 * Each list below may only SHRINK. When a file is moved onto the shared
 * helper, delete it from the lists it is on. A file that is not listed must
 * not start doing any of these three things; a listed file that has stopped
 * must be removed from the list, so the lists stay an exact record.
 *
 * Entries marked KEEP are deliberate and stay:
 *  - auth.ts compares a practice named in a request body with the caller's
 *    own, in order to refuse it;
 *  - baaRoutes.ts serves a platform function.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

const ROUTES_DIR = path.resolve(__dirname, '..', 'routes');
const sources = new Map(
  readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.ts')).map((f) => [f, readFileSync(path.join(ROUTES_DIR, f), 'utf8')] as const),
);
const filesMatching = (pattern: RegExp) => [...sources].filter(([, source]) => pattern.test(source)).map(([file]) => file).sort();

/** Defines its own practice resolver. */
const LOCAL_RESOLVER = /(const|function)\s+(getAuthorizedPracticeId|getPracticeId)\b/;
const MAY_DEFINE_LOCAL_RESOLVER = [
  'admin.ts', 'ai-insights.ts', 'analytics.ts', 'appeals.ts', 'audit-reports.ts', 'auth.ts', 'authorizations.ts',
  'baaRoutes.ts' /* KEEP */, 'benchmarking.ts', 'billing.ts', 'booking.ts', 'canned-reports.ts', 'claim-corrections.ts',
  'claim-status-reaper.ts', 'claims.ts', 'clinical.ts', 'credentialing.ts', 'documents.ts', 'eligibility.ts',
  'expenses.ts', 'export.ts', 'fee-schedules.ts', 'follow-ups.ts', 'insurance.ts', 'intake-forms.ts', 'messages.ts',
  'patient-statements.ts', 'patients.ts', 'payer-enrollments.ts', 'payer-intel.ts', 'payer-mapping.ts',
  'payment-postings.ts', 'payments.ts', 'pdms2.ts', 'practice-analytics.ts', 'provider-profile.ts',
  'reconciliation.ts', 'referrals.ts', 'remittance.ts', 'reports.ts', 'revenue-at-risk.ts', 'reviews.ts',
  'scheduling.ts', 'sessions.ts', 'soap-intervention-templates.ts', 'stedi-readiness.ts', 'superbills.ts',
  'surveys.ts', 'telehealth.ts', 'time-tracking.ts', 'waitlist.ts', 'webhooks.ts',
];

/** Falls back to a fixed practice id when none is known. */
const DEFAULT_PRACTICE = /(practiceId|PracticeId)\)?\s*(\|\||\?\?)\s*1\b/;
const MAY_DEFAULT_A_PRACTICE = [
  'admin.ts', 'analytics.ts', 'appeals.ts', 'auth.ts', 'authorizations.ts', 'benchmarking.ts', 'billing.ts',
  'booking.ts', 'canned-reports.ts', 'claim-corrections.ts', 'claim-status-reaper.ts', 'claims.ts', 'clinical.ts',
  'credentialing.ts', 'documents.ts', 'eligibility.ts', 'expenses.ts', 'export.ts', 'fee-schedules.ts',
  'follow-ups.ts', 'insurance.ts', 'intake-forms.ts', 'messages.ts', 'patient-statements.ts', 'patients.ts',
  'payment-postings.ts', 'payments.ts', 'practice-analytics.ts', 'referrals.ts', 'remittance.ts', 'reports.ts',
  'revenue-at-risk.ts', 'reviews.ts', 'scheduling.ts', 'sessions.ts', 'soap-intervention-templates.ts',
  'superbills.ts', 'surveys.ts', 'telehealth.ts', 'time-tracking.ts', 'waitlist.ts', 'webhooks.ts',
];

/** Reads a practice id out of the request query or body. */
const PRACTICE_FROM_REQUEST = /req\.(query|body)\??\.practiceId/;
const MAY_READ_PRACTICE_FROM_REQUEST = [
  'admin.ts', 'analytics.ts', 'appeals.ts', 'auth.ts' /* KEEP */, 'authorizations.ts', 'baaRoutes.ts' /* KEEP */,
  'benchmarking.ts', 'billing.ts', 'booking.ts', 'breachNotificationRoutes.ts', 'canned-reports.ts',
  'claim-corrections.ts', 'claim-status-reaper.ts', 'claims.ts', 'clinical.ts', 'credentialing.ts', 'documents.ts',
  'eligibility.ts', 'expenses.ts', 'export.ts', 'fee-schedules.ts', 'follow-ups.ts', 'insurance.ts',
  'intake-forms.ts', 'messages.ts', 'patient-statements.ts', 'patients.ts', 'payment-postings.ts', 'payments.ts',
  'pdms2.ts', 'practice-analytics.ts', 'referrals.ts', 'remittance.ts', 'reports.ts', 'revenue-at-risk.ts',
  'reviews.ts', 'scheduling.ts', 'sessions.ts', 'soap-intervention-templates.ts', 'superbills.ts', 'surveys.ts',
  'telehealth.ts', 'time-tracking.ts', 'waitlist.ts', 'webhooks.ts',
];

describe('practice resolution in server/routes (ratchet)', () => {
  const checks: Array<[string, RegExp, string[]]> = [
    ['defining a local practice resolver', LOCAL_RESOLVER, MAY_DEFINE_LOCAL_RESOLVER],
    ['defaulting to a fixed practice', DEFAULT_PRACTICE, MAY_DEFAULT_A_PRACTICE],
    ['reading a practice from the request', PRACTICE_FROM_REQUEST, MAY_READ_PRACTICE_FROM_REQUEST],
  ];
  for (const [what, pattern, allowed] of checks) {
    it(`no route file outside the list is ${what}`, () => {
      expect(filesMatching(pattern).filter((f) => !allowed.includes(f))).toEqual([]);
    });
    it(`the list for ${what} holds no file that has stopped`, () => {
      const still = filesMatching(pattern);
      expect([...allowed].sort().filter((f) => !still.includes(f))).toEqual([]);
    });
  }

  it('a route file that calls the resolver without defining one imports the shared helper', () => {
    for (const [file, source] of sources) {
      if (!/getAuthorizedPracticeId\(req/.test(source) || LOCAL_RESOLVER.test(source)) continue;
      // patients.ts exports its resolver to nobody today; importing files use the shared one.
      expect(source, file).toMatch(/from ['"]\.\.\/utils\/practiceScope['"]/);
    }
  });

  it('the shared helper itself reads no practice from the request and has no default', () => {
    const helper = readFileSync(path.resolve(__dirname, '..', 'utils', 'practiceScope.ts'), 'utf8');
    expect(helper).not.toMatch(DEFAULT_PRACTICE);
    expect(helper).not.toMatch(/req\??\.body/);
    expect(helper).not.toMatch(/authorizedPracticeId/);
    // The one read of the query is the comparison that feeds the warning log.
    expect(helper.match(/query\??\.practiceId/g) ?? []).toHaveLength(1);
  });
});
