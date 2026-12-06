/**
 * Which practice the route files on the shared helper act in, against a real
 * PostgreSQL with real signed-in sessions. This suite grows as more route
 * files move onto utils/practiceScope.ts.
 *
 * Covered so far:
 *   routes/appointments.ts      routes/notifications.ts   routes/treatment-plans.ts (goal bank)
 *   routes/onboarding.ts        routes/billing-tasks.ts   routes/daily-report.ts
 *   routes/payerContracts.ts    routes/locations.ts       routes/data-import.ts
 *   routes/patients.ts          routes/insurance.ts       routes/eligibility.ts
 *   routes/authorizations.ts    routes/pdms2.ts
 *   routes/baaRoutes.ts
 *   routes/auth.ts (staff, invites)   routes/admin.ts          routes/messages.ts
 *   routes/credentialing.ts           routes/webhooks.ts       routes/breachNotificationRoutes.ts
 * and the no-practice check in the real isAuthenticated (replitAuth.ts), which
 * is also exercised against routes/patients.ts (not yet on the helper) and the
 * platform functions (support queue, vendor agreements, billing engine, audit
 * integrity check).
 *
 * The database holds a practice with id 1 next to two others, each with rows
 * carrying its own marker. Every assertion comes down to: a response holds
 * the caller's own marker and nobody else's -- in particular never practice
 * 1's -- whatever practice the request names, and an account that belongs to
 * no practice gets no data at all.
 *
 * What is real here:
 *  - the route files, mounted at the prefixes server/routes.ts uses;
 *  - authentication: express-session + passport with the same pass-through
 *    serializers as setupAuth(), the REAL /api/auth/login and
 *    /api/demo-login routes and the REAL isAuthenticated middleware;
 *  - demo provisioning (ensureDemoPractice) behind /api/demo-login;
 *  - storage, PHI encryption and the database.
 *
 * What is not (by design):
 *  - the logger and outbound email are mocked, and the outbound-URL check
 *    passes this file's own synthetic webhook host without a DNS lookup;
 *  - the login and second-factor rate limiters are pass-throughs (this file
 *    signs in more accounts from one address than they allow);
 *  - the session store is in-memory with a non-secure cookie (supertest
 *    speaks plain HTTP);
 *  - the global /api middleware (audit, MFA, role gates) and the other
 *    routers from registerRoutes() are not mounted.
 *
 * Synthetic data only.
 *
 * Self-skips unless PRACTICE_SCOPE_DATABASE_URL is set (an EMPTY local
 * scratch Postgres). The full schema is generated into it and dropped after.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import session from 'express-session';
import passport from 'passport';
import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Client, Pool } from 'pg';

const DB_URL = process.env.PRACTICE_SCOPE_DATABASE_URL ?? '';
const run = DB_URL ? describe : describe.skip;
const REPO_ROOT = path.resolve(__dirname, '..', '..');

if (!process.env.PHI_ENCRYPTION_KEY) process.env.PHI_ENCRYPTION_KEY = 'a'.repeat(64);
// Deterministic allowlist for this file.
process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@synthetic.test,platform-orphan@synthetic.test';
process.env.DEMO_LOGIN_ENABLED = 'true';

vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../email', () => ({
  sendPasswordResetEmail: vi.fn(),
  sendEmailVerificationEmail: vi.fn(),
  sendSecurityAlertEmail: vi.fn(),
  sendBreachNotificationAlert: vi.fn(),
}));
vi.mock('../utils/ssrf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/ssrf')>();
  return {
    ...actual,
    assertSafeOutboundUrl: async (url: string) =>
      url.startsWith('https://hooks.synthetic.test/') ? new URL(url) : actual.assertSafeOutboundUrl(url),
  };
});
vi.mock('../services/emailService', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined), isSmtpConfigured: () => false }));
// The clearinghouse is never reached from this file. While `stedi.on` is set
// (the eligibility queue cases only) it answers with a canned active plan;
// otherwise the real module decides, as before.
const stedi = vi.hoisted(() => ({ on: false, check: vi.fn() }));
vi.mock('../services/stediService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/stediService')>();
  return {
    ...actual,
    isStediConfigured: () => (stedi.on ? true : actual.isStediConfigured()),
    checkEligibility: (...args: any[]) => (stedi.on ? stedi.check(...args) : (actual.checkEligibility as any)(...args)),
  };
});
vi.mock('../middleware/rate-limiter', async (importOriginal) => {
  const pass = (_req: any, _res: any, next: any) => next();
  return { ...(await importOriginal<typeof import('../middleware/rate-limiter')>()), authLimiter: pass, registrationLimiter: pass, mfaChallengeLimiter: pass };
});
vi.mock('../db', async () => {
  const url = process.env.PRACTICE_SCOPE_DATABASE_URL ?? '';
  if (!url) return { db: {}, pool: null, dbReady: Promise.resolve(), getDb: async () => ({}), getPool: () => null };
  const { Pool: P } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new P({ connectionString: url });
  const db = drizzle(pool);
  return { db, pool, dbReady: Promise.resolve(), getDb: async () => db, getPool: () => pool };
});

async function applySchema(url: string): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), 'practice-scope-schema-'));
  execFileSync(
    'npx',
    ['drizzle-kit', 'generate', '--dialect', 'postgresql', '--schema', 'shared/schema.ts', '--out', out],
    { cwd: REPO_ROOT, stdio: 'pipe', timeout: 180_000 },
  );
  const sqlFile = readdirSync(out).find((f) => f.endsWith('.sql'));
  if (!sqlFile) throw new Error(`drizzle-kit generate produced no SQL in ${out}`);
  const statements = readFileSync(path.join(out, sqlFile), 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'",
    );
    if (existing.rows[0].n > 0) throw new Error('PRACTICE_SCOPE_DATABASE_URL must point at an empty database');
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

type Agent = request.SuperAgentTest;
const NO_PRACTICE = { message: 'Your account is not assigned to a practice.', code: 'NO_PRACTICE' };

/** GET routes that return a practice's own rows. */
const LIST_ROUTES = [
  '/api/locations',
  '/api/payer-contracts',
  '/api/goal-templates',
  '/api/billing-tasks/summary',
  '/api/daily-report',
  '/api/onboarding/status',
  '/api/onboarding/checklist',
  '/api/appointments',
  '/api/reminders/upcoming',
  '/api/data-import/history',
  '/api/notification-preferences/me',
  '/api/baa',
  '/api/patients',
  '/api/insurance-rates',
  '/api/eligibility/expiring',
  '/api/treatment-authorizations',
  // Practice 1's patient: another practice's caller gets an empty list, never practice 1's rows.
  '/api/pdms2-assessments?patientId=1',
];
/** List routes for the financial roles only; a therapist is turned away by role. */
const FINANCIAL_ONLY_ROUTES = ['/api/insurance-rates'];
/**
 * Asserted for the refusal only. The worklist's own-practice answer is
 * covered through its summary route (the denied-claim count differs per
 * practice below).
 */
const REFUSAL_ONLY_ROUTES = ['/api/billing-tasks'];
/** Requests that would write, as [method, url, body]. */
const WRITE_ROUTES: Array<['post' | 'put' | 'patch', string, any]> = [
  ['put', '/api/onboarding/step', { step: 5 }],
  ['post', '/api/onboarding/complete', {}],
  ['post', '/api/locations', { name: 'TAG-NEW location' }],
  ['post', '/api/payer-contracts', { payerName: 'TAG-NEW payer', contractName: 'TAG-NEW contract', effectiveDate: '2026-01-02' }],
  ['patch', '/api/notification-preferences/me', {}],
  ['post', '/api/baa', { vendorName: 'TAG-NEW vendor', vendorType: 'other', signedDate: '2026-01-02', expirationDate: '2027-01-02' }],
  ['post', '/api/data-import/consents/migrate', { patientIds: [1], consentTypes: ['treatment'], signatureName: 'Syn', originalDate: '2026-01-02', attestationSource: 'synthetic' }],
  ['post', '/api/patients', { firstName: 'TAG-NEW', lastName: 'patient' }],
  ['post', '/api/insurance-rates', { insuranceProvider: 'TAG-NEW payer', cptCode: '97110', inNetworkRate: '100.00' }],
  ['post', '/api/eligibility/queue', { patientId: 1, insuranceId: 1 }],
  ['post', '/api/treatment-authorizations', { patientId: 1, authorizedUnits: 8, startDate: '2026-01-02', endDate: '2026-12-31' }],
  ['post', '/api/pdms2-assessments', { patientId: 1, ageInMonths: 24 }],
];

/** GET routes of the account, messaging, credentialing, webhook and incident files. */
const ACCOUNT_LIST_ROUTES = [
  '/api/users',
  '/api/invites',
  '/api/therapists',
  '/api/messages/conversations',
  '/api/messages/unread-count',
  '/api/credentialing',
  '/api/credentialing/at-risk',
  '/api/credentialing/expiring',
  '/api/webhooks',
  '/api/admin/breach-incidents',
];
/** Of those, the ones for admins only; another role is turned away by role. */
const ACCOUNT_ADMIN_ONLY_ROUTES = ['/api/users', '/api/invites', '/api/admin/breach-incidents'];
/** Requests in those files that would write or reach outside, as [method, url, body]. */
const ACCOUNT_WRITE_ROUTES: Array<['post' | 'put' | 'patch', string, any]> = [
  ['post', '/api/therapists', { email: 'tag-new-staff@synthetic.test', firstName: 'Syn', lastName: 'TAG-NEW staff' }],
  ['post', '/api/admin/payer-credentials', { payerName: 'synthetic', apiKey: 'synthetic-key' }],
  ['post', '/api/admin/eligibility-sweep/run', {}],
  ['post', '/api/admin/stedi-enrollment-sync/run', {}],
  ['post', '/api/messages/conversations', { patientId: 1 }],
  ['post', '/api/credentialing', { providerId: 'tag-new-provider', providerName: 'TAG-NEW provider', payerName: 'TAG-NEW payer' }],
  ['post', '/api/credentialing/draft-packet', { payerName: 'TAG-NEW payer', providerName: 'TAG-NEW provider' }],
  ['post', '/api/webhooks', { url: 'https://hooks.synthetic.test/TAG-NEW', secret: 'synthetic-secret', events: ['claim.paid'] }],
  ['post', '/api/admin/breach-incidents', { discoveredAt: '2026-01-02', description: 'TAG-NEW incident', breachType: 'other' }],
];

/** GET routes of the scheduling, booking, telehealth, waitlist, intake form, survey, referral, document and time tracking files. */
const RANGE = 'start=2027-01-01&end=2027-01-31';
const SCHEDULING_LIST_ROUTES = [
  '/api/booking/appointment-types',
  '/api/booking/availability',
  '/api/booking/settings',
  '/api/booking/bookings',
  '/api/appointment-requests',
  `/api/scheduling/utilization?${RANGE}`,
  `/api/scheduling/insights?${RANGE}`,
  '/api/telehealth/settings',
  '/api/telehealth/sessions',
  '/api/telehealth/sessions/today',
  '/api/waitlist',
  '/api/waitlist/stats',
  '/api/intake-forms/templates',
  '/api/intake-forms/submissions',
  '/api/intake-forms/pending',
  '/api/surveys/templates',
  '/api/surveys/responses',
  '/api/surveys/assignments',
  '/api/referral-sources',
  '/api/referrals',
  '/api/referrals/stats',
  '/api/referrals/pending',
  '/api/referrals/needs-followup',
  '/api/documents/stats',
  '/api/time-tracking',
  '/api/time-tracking/summary?startDate=2027-01-01&endDate=2027-01-31',
];
/** Of those, the ones whose answer carries the practice's marker row. */
const SCHEDULING_MARKED_ROUTES = [
  '/api/booking/appointment-types',
  '/api/booking/settings',
  '/api/telehealth/settings',
  '/api/telehealth/sessions',
  '/api/waitlist',
  '/api/intake-forms/templates',
  '/api/surveys/templates',
  '/api/referral-sources',
];
/** Requests in those files that would write, as [method, url, body]. */
const SCHEDULING_WRITE_ROUTES: Array<['post' | 'put' | 'patch', string, any]> = [
  ['post', '/api/booking/appointment-types', { name: 'TAG-NEW visit type', duration: 30 }],
  ['post', '/api/booking/availability', { therapistId: 'tag-new-therapist', dayOfWeek: 2, startTime: '09:00', endTime: '12:00' }],
  ['post', '/api/booking/time-off', { therapistId: 'tag-new-therapist', startDate: '2027-01-11', endDate: '2027-01-12' }],
  ['post', '/api/booking/settings', { welcomeMessage: 'TAG-NEW welcome' }],
  ['post', '/api/telehealth/settings', { welcomeMessage: 'TAG-NEW welcome' }],
  ['post', '/api/waitlist/auto-fill', { date: '2027-01-11', startTime: '10:00', endTime: '11:00' }],
  ['post', '/api/waitlist/expire', {}],
  ['post', '/api/intake-forms/templates', { name: 'TAG-NEW form', fields: [{ id: 'f1', label: 'Field', type: 'text' }] }],
  ['post', '/api/surveys/templates', { name: 'TAG-NEW survey', questions: [{ id: 'q1', text: 'Question' }] }],
  ['post', '/api/documents/patient/1', { fileName: 'TAG-NEW.pdf', fileType: 'other', fileSize: 10, mimeType: 'application/pdf', storagePath: 'synthetic/TAG-NEW' }],
  ['post', '/api/time-tracking/start', { activityType: 'documentation' }],
  ['post', '/api/time-tracking/manual', { activityType: 'documentation', startTime: '2027-01-11T10:00:00Z', endTime: '2027-01-11T10:30:00Z' }],
];
/** Session, clinical and intervention template lists: every caller gets their own practice's rows. */
const CLINICAL_LIST_ROUTES = [
  '/api/cpt-codes',
  '/api/sessions',
  '/api/sessions/unbilled',
  '/api/treatment-plans',
  '/api/outcome-measures/templates',
  '/api/outcome-measures/templates/category/anxiety',
  '/api/outcome-measures/assessments',
  '/api/outcome-measures/stats',
  '/api/assessment-schedules/due',
  '/api/soap-intervention-templates',
];
/** Of those, the ones whose answer carries the practice's marker row. */
const CLINICAL_MARKED_ROUTES = [
  '/api/sessions',
  '/api/sessions/unbilled',
  '/api/treatment-plans',
  '/api/outcome-measures/templates',
  '/api/outcome-measures/templates/category/anxiety',
  '/api/outcome-measures/assessments',
  '/api/soap-intervention-templates',
];
/** `url` with a practice named in its query string. */
const naming = (url: string, practiceId: number) => `${url}${url.includes('?') ? '&' : '?'}practiceId=${practiceId}`;

run('route files on the shared practice helper, against real Postgres', () => {
  let pool: Pool;
  let app: Express;
  let storage: any;
  let asAdminA: Agent;
  let asAdminB: Agent;
  let asTherapistB: Agent;
  let asPlatform: Agent; // platform admin, member of practice B
  let asPlatformOrphan: Agent; // platform admin who belongs to no practice
  const orphans: Record<string, Agent> = {}; // accounts that belong to no practice, one per role

  const ONE = 1;
  const PRACTICE_A = 94001;
  const PRACTICE_B = 94002;
  const TAG: Record<number, string> = { [ONE]: 'TAG-ONE', [PRACTICE_A]: 'TAG-AAA', [PRACTICE_B]: 'TAG-BBB' };
  const STEP: Record<number, number> = { [ONE]: 4, [PRACTICE_A]: 1, [PRACTICE_B]: 2 };
  const DENIED: Record<number, number> = { [ONE]: 3, [PRACTICE_A]: 2, [PRACTICE_B]: 1 };
  const PASSWORD = 'Synthetic-Fixture-Passw0rd!';
  const staffOf: Record<number, string> = {}; // a therapist account per practice
  const webhookOf: Record<number, number> = {};

  async function q(sql: string, params: any[] = []) {
    return (await pool.query(sql, params)).rows;
  }
  /** Everything a refused or misdirected request could have changed in a practice. */
  async function stateOf(practiceId: number) {
    return {
      practice: (await q('SELECT onboarding_step, onboarding_completed FROM practices WHERE id = $1', [practiceId]))[0],
      locations: await q('SELECT id, name FROM practice_locations WHERE practice_id = $1 ORDER BY id', [practiceId]),
      contracts: await q('SELECT id, payer_name FROM payer_contracts WHERE practice_id = $1 ORDER BY id', [practiceId]),
      baa: await q('SELECT id, vendor_name FROM baa_records WHERE practice_id = $1 ORDER BY id', [practiceId]),
      consents: (await q('SELECT count(*)::int AS n FROM patient_consents WHERE practice_id = $1', [practiceId]))[0].n,
      users: await q('SELECT id, role FROM users WHERE practice_id = $1 ORDER BY id', [practiceId]),
      patients: await q('SELECT id, last_name FROM patients WHERE practice_id = $1 ORDER BY id', [practiceId]),
      rates: await q('SELECT id, insurance_provider FROM insurance_rates WHERE practice_id = $1 ORDER BY id', [practiceId]),
      authorizations: await q('SELECT id, authorization_number FROM treatment_authorizations WHERE practice_id = $1 ORDER BY id', [practiceId]),
      assessments: await q('SELECT id, patient_id FROM pdms2_assessments WHERE practice_id = $1 ORDER BY id', [practiceId]),
      eligibility: await q('SELECT id, patient_id FROM eligibility_checks WHERE practice_id = $1 ORDER BY id', [practiceId]),
      invites: await q('SELECT id, email, status FROM invites WHERE practice_id = $1 ORDER BY id', [practiceId]),
      conversations: await q('SELECT id, patient_id FROM conversations WHERE practice_id = $1 ORDER BY id', [practiceId]),
      credentials: await q('SELECT id, provider_name FROM provider_credentials WHERE practice_id = $1 ORDER BY id', [practiceId]),
      webhooks: await q('SELECT id, url FROM webhook_endpoints WHERE practice_id = $1 ORDER BY id', [practiceId]),
      incidents: await q('SELECT id, status FROM breach_incidents WHERE practice_id = $1 ORDER BY id', [practiceId]),
      payerCredentials: (await q('SELECT count(*)::int AS n FROM payer_credentials WHERE practice_id = $1', [practiceId]))[0].n,
    };
  }
  const telehealthSessionOf: Record<number, number> = {};
  /** Everything a refused or misdirected request to the scheduling-side files could have changed in a practice. */
  async function schedulingStateOf(practiceId: number) {
    const rows = (table: string, column: string) => q(`SELECT id, ${column} FROM ${table} WHERE practice_id = $1 ORDER BY id`, [practiceId]);
    return {
      appointmentTypes: await rows('appointment_types', 'name'),
      availability: await rows('therapist_availability', 'therapist_id'),
      timeOff: await rows('therapist_time_off', 'therapist_id'),
      bookingSettings: await rows('booking_settings', 'welcome_message'),
      telehealthSettings: await rows('telehealth_settings', 'welcome_message'),
      telehealthSessions: await rows('telehealth_sessions', 'status'),
      waitlist: await rows('waitlist', 'status'),
      intakeTemplates: await rows('intake_form_templates', 'name'),
      surveyTemplates: await rows('survey_templates', 'name'),
      referralSources: await rows('referral_sources', 'name'),
      documents: await rows('patient_documents', 'file_name'),
      timeEntries: await rows('time_entries', 'notes'),
    };
  }
  let cptCodeId: number;
  const RATE: Record<number, string> = { [ONE]: '111.11', [PRACTICE_A]: '222.22', [PRACTICE_B]: '333.33' };
  const sessionOf: Record<number, number> = {};
  const interventionOf: Record<number, number> = {};
  /** Everything a refused or misdirected request to the session, clinical and intervention template files could have changed in a practice. */
  async function clinicalStateOf(practiceId: number) {
    const rows = (table: string, column: string) => q(`SELECT id, ${column} FROM ${table} WHERE practice_id = $1 ORDER BY id`, [practiceId]);
    return {
      sessions: await rows('treatment_sessions', 'notes'),
      plans: await rows('treatment_plans', 'title'),
      measures: await rows('outcome_measure_templates', 'name'),
      assessments: await rows('patient_assessments', 'status'),
      schedules: await rows('assessment_schedules', 'frequency'),
      rates: await rows('practice_cpt_rates', 'base_rate'),
      interventions: await rows('soap_intervention_templates', 'name'),
      claims: await rows('claims', 'session_id'),
    };
  }
  const otherTags = (own: number) => Object.entries(TAG).filter(([id]) => Number(id) !== own).map(([, tag]) => tag);
  /** The response carries no other practice's marker. */
  function expectOnlyOwn(res: request.Response, own: number, label: string) {
    for (const tag of otherTags(own)) expect(res.text, `${label}: ${tag}`).not.toContain(tag);
  }

  beforeAll(async () => {
    await applySchema(DB_URL);
    pool = new Pool({ connectionString: DB_URL });

    ({ storage } = await import('../storage'));
    const { hashPassword } = await import('../services/passwordService');
    const passwordHash = await hashPassword(PASSWORD);

    const soon = new Date(Date.now() + 6 * 60 * 60 * 1000);
    for (const [id, tag] of Object.entries(TAG).map(([k, v]) => [Number(k), v] as const)) {
      await q('INSERT INTO practices (id, name, onboarding_step) VALUES ($1, $2, $3)', [id, `${tag} practice`, STEP[id]]);
      await q('INSERT INTO patients (id, practice_id, first_name, last_name) VALUES ($1, $2, $3, $4)', [id, id, 'Fake', `${tag} patient`]);
      await q('INSERT INTO practice_locations (practice_id, name) VALUES ($1, $2)', [id, `${tag} location`]);
      await q("INSERT INTO payer_contracts (practice_id, payer_name, contract_name, effective_date) VALUES ($1, $2, $3, '2026-01-02')", [id, `${tag} payer`, `${tag} contract`]);
      await q("INSERT INTO goal_templates (practice_id, discipline, category, goal_text) VALUES ($1, 'OT', 'fine_motor', $2)", [id, `${tag} goal`]);
      await q("INSERT INTO baa_records (practice_id, vendor_name, vendor_type, signed_date, expiration_date) VALUES ($1, $2, 'other', '2026-01-02', '2027-01-02')", [id, `${tag} vendor`]);
      await q("INSERT INTO insurance_rates (practice_id, insurance_provider, cpt_code, in_network_rate) VALUES ($1, $2, '97110', 100.00)", [id, `${tag} payer`]);
      await q("INSERT INTO treatment_authorizations (practice_id, patient_id, authorization_number, authorized_units, start_date, end_date) VALUES ($1, $2, $3, 8, '2026-01-02', '2026-12-31')", [id, id, `${tag} authorization`]);
      await q("INSERT INTO pdms2_assessments (practice_id, patient_id, age_in_months, narrative) VALUES ($1, $2, 24, $3)", [id, id, `${tag} narrative`]);
      await q("INSERT INTO eligibility_checks (practice_id, patient_id, status, processing_status, checked_at, coverage_type) VALUES ($1, $2, 'active', 'completed', now() - interval '60 days', $3)", [id, id, `${tag} plan`]);
      for (let n = 0; n < DENIED[id]; n++) {
        await q("INSERT INTO claims (practice_id, patient_id, claim_number, total_amount, status, submitted_at) VALUES ($1, $2, $3, 100.00, 'denied', now())", [id, id, `${tag}-claim-${n}`]);
      }
      await storage.createAppointment({
        practiceId: id, patientId: id, title: `${tag} appointment`, startTime: soon, endTime: new Date(soon.getTime() + 3_600_000), status: 'scheduled',
      });
    }

    // Rows above were given explicit ids; move the sequences past them so
    // rows created later (the demo practice and its patients) get fresh ids.
    await q("SELECT setval(pg_get_serial_sequence('practices', 'id'), 200000)");
    await q("SELECT setval(pg_get_serial_sequence('patients', 'id'), 200000)");

    const mkUser = async (key: string, practiceId: number | undefined, role: string) =>
      storage.createUserWithPassword({ email: `${key}@synthetic.test`, passwordHash, firstName: 'Syn', lastName: key, practiceId, role });
    const adminOf: Record<number, string> = {
      [ONE]: (await mkUser('admin-one', ONE, 'admin')).id,
      [PRACTICE_A]: (await mkUser('admin-a', PRACTICE_A, 'admin')).id,
      [PRACTICE_B]: (await mkUser('admin-b', PRACTICE_B, 'admin')).id,
    };
    // Account, messaging, credentialing, webhook and incident rows, each with its practice's marker.
    for (const [id, tag] of Object.entries(TAG).map(([k, v]) => [Number(k), v] as const)) {
      staffOf[id] = (await storage.createUserWithPassword({
        email: `staff-${id}@synthetic.test`, passwordHash, firstName: 'Syn', lastName: `${tag} staff`, practiceId: id, role: 'therapist',
      })).id;
      await q("INSERT INTO invites (practice_id, email, token, invited_by_id, expires_at) VALUES ($1, $2, $3, $4, now() + interval '7 days')",
        [id, `${tag}-invite@synthetic.test`, `tok-fixture-${id}`, adminOf[id]]);
      await storage.createConversation({ practiceId: id, patientId: id, therapistId: adminOf[id], subject: `${tag} conversation`, status: 'active' });
      await q("INSERT INTO provider_credentials (practice_id, provider_id, provider_name, payer_name, expiration_date) VALUES ($1, $2, $3, 'Synthetic Payer', CURRENT_DATE + 30)",
        [id, staffOf[id], `${tag} provider`]);
      webhookOf[id] = (await q("INSERT INTO webhook_endpoints (practice_id, url, secret, events) VALUES ($1, $2, 'synthetic-secret', ARRAY['claim.paid']) RETURNING id",
        [id, `https://hooks.synthetic.test/${tag}`]))[0].id;
      await storage.createBreachIncident({
        practiceId: id, createdBy: adminOf[id], discoveredAt: new Date('2026-01-02T00:00:00Z'), description: `${tag} incident`,
        breachType: 'other', affectedIndividualsCount: 3, status: 'detected', notificationStatus: 'pending',
      });
    }
    // Scheduling, booking, telehealth, waitlist, intake form, survey, referral, document and time rows, each with its practice's marker.
    for (const [id, tag] of Object.entries(TAG).map(([k, v]) => [Number(k), v] as const)) {
      const appointmentId = (await q('SELECT id FROM appointments WHERE practice_id = $1 ORDER BY id LIMIT 1', [id]))[0].id;
      await q('INSERT INTO appointment_types (practice_id, name, duration) VALUES ($1, $2, 45)', [id, `${tag} visit type`]);
      await q('INSERT INTO booking_settings (practice_id, welcome_message) VALUES ($1, $2)', [id, `${tag} booking welcome`]);
      await q('INSERT INTO telehealth_settings (practice_id, welcome_message) VALUES ($1, $2)', [id, `${tag} telehealth welcome`]);
      telehealthSessionOf[id] = (await q(
        "INSERT INTO telehealth_sessions (practice_id, appointment_id, patient_id, room_name, scheduled_start, scheduled_end) VALUES ($1, $2, $3, $4, now() + interval '2 days', now() + interval '2 days 1 hour') RETURNING id",
        [id, appointmentId, id, `${tag}-room`]))[0].id;
      await q("INSERT INTO waitlist (practice_id, patient_id, status, reason) VALUES ($1, $2, 'waiting', $3)", [id, id, `${tag} waitlist reason`]);
      await q("INSERT INTO intake_form_templates (practice_id, name, fields) VALUES ($1, $2, '[]'::jsonb)", [id, `${tag} intake form`]);
      await q("INSERT INTO survey_templates (practice_id, name, type, questions) VALUES ($1, $2, 'custom', '[]'::jsonb)", [id, `${tag} survey`]);
      await q("INSERT INTO referral_sources (practice_id, type, name) VALUES ($1, 'provider', $2)", [id, `${tag} referral source`]);
      await q("INSERT INTO patient_documents (patient_id, practice_id, uploaded_by, file_name, file_type, file_size, mime_type, storage_path) VALUES ($1, $2, $3, $4, 'other', 10, 'application/pdf', $5)",
        [id, id, adminOf[id], `${tag} document.pdf`, `synthetic/${tag}`]);
      await q("INSERT INTO time_entries (user_id, practice_id, activity_type, start_time, end_time, duration_minutes, notes) VALUES ($1, $2, 'documentation', '2027-01-05T10:00:00Z', '2027-01-05T10:30:00Z', 30, $3)",
        [adminOf[id], id, `${tag} time entry`]);
    }
    // Session, clinical and intervention template rows, each with its practice's marker. The code catalog is shared.
    cptCodeId = (await q("INSERT INTO cpt_codes (code, description) VALUES ('97530', 'Synthetic procedure') RETURNING id"))[0].id;
    for (const [id, tag] of Object.entries(TAG).map(([k, v]) => [Number(k), v] as const)) {
      await q('INSERT INTO practice_cpt_rates (practice_id, cpt_code_id, base_rate) VALUES ($1, $2, $3)', [id, cptCodeId, RATE[id]]);
      sessionOf[id] = (await q(
        "INSERT INTO treatment_sessions (practice_id, patient_id, therapist_id, session_date, duration, cpt_code_id, units, notes, status) VALUES ($1, $2, $3, '2027-01-05', 45, $4, 1, $5, 'completed') RETURNING id",
        [id, id, adminOf[id], cptCodeId, `${tag} session`]))[0].id;
      await q("INSERT INTO treatment_plans (patient_id, practice_id, title, status) VALUES ($1, $2, $3, 'active')", [id, id, `${tag} plan`]);
      const measureId = (await q(
        "INSERT INTO outcome_measure_templates (practice_id, name, category, questions) VALUES ($1, $2, 'anxiety', '[]'::jsonb) RETURNING id", [id, `${tag} measure`]))[0].id;
      await q("INSERT INTO patient_assessments (patient_id, practice_id, template_id, responses, clinician_notes, status) VALUES ($1, $2, $3, '[]'::jsonb, $4, 'completed')",
        [id, id, measureId, `${tag} assessment`]);
      await q("INSERT INTO assessment_schedules (patient_id, practice_id, template_id, frequency, next_due_at) VALUES ($1, $2, $3, 'weekly', now() - interval '1 day')", [id, id, measureId]);
      interventionOf[id] = (await q(
        "INSERT INTO soap_intervention_templates (practice_id, category, name, is_custom) VALUES ($1, 'Synthetic', $2, true) RETURNING id", [id, `${tag} activity`]))[0].id;
    }
    await mkUser('therapist-b', PRACTICE_B, 'therapist');
    await mkUser('platform-admin', PRACTICE_B, 'admin');
    await mkUser('platform-orphan', undefined, 'admin');
    for (const role of ['admin', 'billing', 'therapist']) await mkUser(`orphan-${role}`, undefined, role);

    const { default: localAuthRoutes } = await import('../routes/localAuth');
    const { default: authRouter } = await import('../routes/auth');
    const { default: appointmentsRouter } = await import('../routes/appointments');
    const { default: payerContractsRouter } = await import('../routes/payerContracts');
    const { default: treatmentPlansRouter } = await import('../routes/treatment-plans');
    const { default: locationsRouter } = await import('../routes/locations');
    const { default: onboardingRouter } = await import('../routes/onboarding');
    const { default: notificationsRouter } = await import('../routes/notifications');
    const { default: dataImportRouter } = await import('../routes/data-import');
    const { default: dailyReportRouter } = await import('../routes/daily-report');
    const { default: billingTasksRouter } = await import('../routes/billing-tasks');
    const { registerBaaRoutes } = await import('../routes/baaRoutes');
    const { default: patientsRouter } = await import('../routes/patients');
    const { default: supportRouter } = await import('../routes/support');
    const { default: billingEngineRouter } = await import('../routes/billing-engine');
    const { registerPatientRightsRoutes } = await import('../routes/patientRightsRoutes');
    const { default: insuranceRouter } = await import('../routes/insurance');
    const { default: eligibilityRouter } = await import('../routes/eligibility');
    const { default: treatmentAuthorizationsRouter } = await import('../routes/authorizations');
    const { default: pdms2Router } = await import('../routes/pdms2');
    const { default: messagesRouter } = await import('../routes/messages');
    const { default: adminRouter } = await import('../routes/admin');
    const { default: webhooksRouter } = await import('../routes/webhooks');
    const { default: credentialingRouter } = await import('../routes/credentialing');
    const { registerBreachNotificationRoutes } = await import('../routes/breachNotificationRoutes');
    const { default: bookingRouter } = await import('../routes/booking');
    const { default: schedulingRouter } = await import('../routes/scheduling');
    const { default: telehealthRouter } = await import('../routes/telehealth');
    const { default: waitlistRouter } = await import('../routes/waitlist');
    const { default: intakeFormsRouter } = await import('../routes/intake-forms');
    const { default: surveysRouter } = await import('../routes/surveys');
    const { default: referralsRouter } = await import('../routes/referrals');
    const { default: documentsRouter } = await import('../routes/documents');
    const { default: timeTrackingRouter } = await import('../routes/time-tracking');
    const { default: clinicalRouter } = await import('../routes/clinical');
    const { default: sessionsRouter } = await import('../routes/sessions');
    const { default: soapInterventionTemplatesRouter } = await import('../routes/soap-intervention-templates');

    app = express();
    app.use(express.json());
    app.use(session({
      secret: 'synthetic-test-session-secret-at-least-32-characters',
      resave: false,
      saveUninitialized: false,
      rolling: true,
      name: 'therapybill.sid',
      cookie: { httpOnly: true, secure: false, sameSite: 'lax' },
    }));
    app.use(passport.initialize());
    app.use(passport.session());
    passport.serializeUser((user: any, cb) => cb(null, user));
    passport.deserializeUser((user: any, cb) => cb(null, user));
    app.use('/api/auth', localAuthRoutes);
    const registered = express.Router();
    registerPatientRightsRoutes(registered as unknown as Express);
    registerBaaRoutes(registered as unknown as Express);
    registerBreachNotificationRoutes(registered as unknown as Express);
    app.use(registered);
    app.use('/api', authRouter);
    app.use('/api/appointments', appointmentsRouter);
    app.use('/api/payer-contracts', payerContractsRouter);
    app.use('/api', treatmentPlansRouter);
    app.use('/api/locations', locationsRouter);
    app.use('/api/onboarding', onboardingRouter);
    app.use('/api', notificationsRouter);
    app.use('/api/data-import', dataImportRouter);
    app.use('/api/daily-report', dailyReportRouter);
    app.use('/api/billing-tasks', billingTasksRouter);
    app.use('/api/patients', patientsRouter);
    app.use('/api/support', supportRouter);
    app.use('/api/billing-engine', billingEngineRouter);
    app.use('/api', insuranceRouter);
    app.use('/api/eligibility', eligibilityRouter);
    app.use('/api/treatment-authorizations', treatmentAuthorizationsRouter);
    app.use('/api', pdms2Router);
    app.use('/api', messagesRouter);
    app.use('/api', adminRouter);
    app.use('/api', webhooksRouter);
    app.use('/api/credentialing', credentialingRouter);
    app.use('/api', telehealthRouter);
    app.use('/api/surveys', surveysRouter);
    app.use('/api', waitlistRouter);
    app.use('/api', bookingRouter);
    app.use('/api', referralsRouter);
    app.use('/api/documents', documentsRouter);
    app.use('/api/scheduling', schedulingRouter);
    app.use('/api/time-tracking', timeTrackingRouter);
    app.use('/api/intake-forms', intakeFormsRouter);
    app.use('/api', clinicalRouter);
    app.use('/api', sessionsRouter);
    app.use('/api/soap-intervention-templates', soapInterventionTemplatesRouter);

    const login = async (key: string) => {
      const agent = request.agent(app);
      const res = await agent.post('/api/auth/login').send({ email: `${key}@synthetic.test`, password: PASSWORD });
      expect(res.status, `login ${key}`).toBe(200);
      return agent;
    };
    asAdminA = await login('admin-a');
    asAdminB = await login('admin-b');
    asTherapistB = await login('therapist-b');
    asPlatform = await login('platform-admin');
    asPlatformOrphan = await login('platform-orphan');
    for (const role of ['admin', 'billing', 'therapist']) orphans[role] = await login(`orphan-${role}`);
  }, 240_000);

  afterAll(async () => {
    if (pool) {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;').catch(() => {});
      await pool.end();
    }
    const mocked: any = await import('../db');
    if (mocked.pool) await mocked.pool.end().catch(() => {});
  });

  it('the routers are mounted where this file mounts them', () => {
    const routesTs = readFileSync(path.join(REPO_ROOT, 'server', 'routes.ts'), 'utf8');
    const mounts = (name: string) => [...routesTs.matchAll(new RegExp(`app\\.use\\('([^']+)',\\s*${name}\\)`, 'g'))].map((m) => m[1]);
    expect(mounts('appointmentsRouter')).toEqual(['/api/appointments']);
    expect(mounts('payerContractsRouter')).toEqual(['/api/payer-contracts']);
    expect(mounts('treatmentPlansRouter')).toEqual(['/api']);
    expect(mounts('locationsRouter')).toEqual(['/api/locations']);
    expect(mounts('onboardingRouter')).toEqual(['/api/onboarding']);
    expect(mounts('notificationsRouter')).toEqual(['/api']);
    expect(mounts('dataImportRouter')).toEqual(['/api/data-import']);
    expect(mounts('dailyReportRouter')).toEqual(['/api/daily-report']);
    expect(mounts('billingTasksRouter')).toEqual(['/api/billing-tasks']);
    expect(mounts('patientsRouter')).toEqual(['/api/patients']);
    expect(mounts('insuranceRouter')).toEqual(['/api']);
    expect(mounts('eligibilityRouter')).toEqual(['/api/eligibility']);
    expect(mounts('treatmentAuthorizationsRouter')).toEqual(['/api/treatment-authorizations']);
    expect(mounts('pdms2Router')).toEqual(['/api']);
    expect(mounts('authRouter')).toEqual(['/api']);
    expect(mounts('messagesRouter')).toEqual(['/api']);
    expect(mounts('adminRouter')).toEqual(['/api']);
    expect(mounts('webhooksRouter')).toEqual(['/api']);
    expect(mounts('credentialingRouter')).toEqual(['/api/credentialing']);
    expect(routesTs).toMatch(/registerBreachNotificationRoutes\(app\)/);
    expect(mounts('telehealthRouter')).toEqual(['/api']);
    expect(mounts('surveysRouter')).toEqual(['/api/surveys', '/api']);
    expect(mounts('waitlistRouter')).toEqual(['/api']);
    expect(mounts('bookingRouter')).toEqual(['/api']);
    expect(mounts('referralsRouter')).toEqual(['/api']);
    expect(mounts('documentsRouter')).toEqual(['/api/documents']);
    expect(mounts('schedulingRouter')).toEqual(['/api/scheduling']);
    expect(mounts('timeTrackingRouter')).toEqual(['/api/time-tracking']);
    expect(mounts('intakeFormsRouter')).toEqual(['/api/intake-forms']);
    expect(mounts('clinicalRouter')).toEqual(['/api']);
    expect(mounts('sessionsRouter')).toEqual(['/api']);
    expect(mounts('soapInterventionTemplatesRouter')).toEqual(['/api/soap-intervention-templates']);
    // The patient and treatment plan routers come first, as they do here: their by-id routes see these paths before the clinical router does.
    const at = (name: string) => routesTs.indexOf(`, ${name})`);
    expect(at('patientsRouter')).toBeLessThan(at('clinicalRouter'));
    expect(at('treatmentPlansRouter')).toBeLessThan(at('clinicalRouter'));
  });

  it('the fixtures are what the tests below assume', async () => {
    // The markers really are reachable through these routes: practice 1's own admin sees them.
    const agent = request.agent(app);
    expect((await agent.post('/api/auth/login').send({ email: 'admin-one@synthetic.test', password: PASSWORD })).status).toBe(200);
    for (const url of [
      '/api/locations', '/api/payer-contracts', '/api/goal-templates', '/api/daily-report', '/api/appointments', '/api/reminders/upcoming', '/api/baa',
      '/api/patients', '/api/insurance-rates', '/api/eligibility/expiring', '/api/treatment-authorizations', `/api/pdms2-assessments?patientId=${ONE}`,
    ]) {
      const res = await agent.get(url);
      expect(res.status, url).toBe(200);
      expect(res.text, url).toContain(TAG[ONE]);
    }
    expect((await agent.get('/api/onboarding/status')).body.step).toBe(STEP[ONE]);
    expect((await agent.get('/api/billing-tasks/summary')).body.deniedClaims).toBe(DENIED[ONE]);
    for (const url of ACCOUNT_LIST_ROUTES.filter((u) => u !== '/api/messages/unread-count')) {
      const res = await agent.get(url);
      expect(res.status, url).toBe(200);
      expect(res.text, url).toContain(TAG[ONE]);
    }
  });

  describe('an account that belongs to no practice', () => {
    for (const role of ['admin', 'billing', 'therapist']) {
      it(`${role}: is refused on every list route and sees no practice's rows`, async () => {
        for (const url of [...LIST_ROUTES, ...REFUSAL_ONLY_ROUTES, ...ACCOUNT_LIST_ROUTES]) {
          for (const query of ['', '?practiceId=1', `?practiceId=${PRACTICE_A}`]) {
            const res = await orphans[role].get(`${url}${query}`);
            expect(res.status, `${url}${query}`).toBe(403);
            expect(res.body, `${url}${query}`).toEqual(NO_PRACTICE);
            for (const tag of Object.values(TAG)) expect(res.text, `${url}${query}`).not.toContain(tag);
          }
        }
      });

      it(`${role}: can write to no practice`, async () => {
        const before = { one: await stateOf(ONE), a: await stateOf(PRACTICE_A), b: await stateOf(PRACTICE_B) };
        for (const [method, url, body] of [...WRITE_ROUTES, ...ACCOUNT_WRITE_ROUTES]) {
          for (const query of ['', '?practiceId=1']) {
            const res = await (orphans[role] as any)[method](`${url}${query}`).send({ ...body, practiceId: 1 });
            expect(res.status, `${method} ${url}${query}`).toBe(403);
            expect(res.body, `${method} ${url}${query}`).toEqual(NO_PRACTICE);
          }
        }
        expect({ one: await stateOf(ONE), a: await stateOf(PRACTICE_A), b: await stateOf(PRACTICE_B) }).toEqual(before);
      });

      it(`${role}: still reaches its own sign-in state and second-factor routes`, async () => {
        const me = await orphans[role].get('/api/auth/user');
        expect(me.status).toBe(200);
        expect(me.body.email).toBe(`orphan-${role}@synthetic.test`);
        expect((await orphans[role].get('/api/mfa/status')).status).toBe(200);

        // Each of these is answered by its own handler: setup succeeds, and a
        // wrong code is turned down by the handler, not by the practice check.
        const setup = await orphans[role].post('/api/mfa/setup').send({});
        expect(setup.status).toBe(200);
        const verify = await orphans[role].post('/api/mfa/verify').send({ token: '000000' });
        expect(verify.status).toBe(400);
        const challenge = await orphans[role].post('/api/mfa/challenge').send({ token: '000000' });
        expect(challenge.status).toBe(400);
        const disable = await orphans[role].post('/api/mfa/disable').send({ token: '000000' });
        expect([401, 403]).toContain(disable.status);
        expect(String(disable.body.code)).toMatch(/^MFA_/);
        for (const res of [setup, verify, challenge, disable]) expect(res.body.code).not.toBe('NO_PRACTICE');
      });
    }

    it('does not reach the platform functions either', async () => {
      for (const url of ['/api/support/reports', '/api/baa', '/api/billing-engine/periods', '/api/admin/audit-integrity-check', '/api/patients']) {
        const res = await orphans.admin.get(url);
        expect(res.status, url).toBe(403);
        expect(res.body, url).toEqual(NO_PRACTICE);
      }
    });
  });

  describe('a platform admin account that belongs to no practice', () => {
    it("is refused on every practice-scoped route and sees no practice's rows", async () => {
      const scoped = [...LIST_ROUTES.filter((u) => u !== '/api/baa'), ...REFUSAL_ONLY_ROUTES, ...ACCOUNT_LIST_ROUTES];
      for (const url of scoped) {
        for (const query of ['', '?practiceId=1', `?practiceId=${PRACTICE_A}`]) {
          const res = await asPlatformOrphan.get(`${url}${query}`);
          expect(res.status, `${url}${query}`).toBe(403);
          expect(res.body, `${url}${query}`).toEqual(NO_PRACTICE);
          for (const tag of Object.values(TAG)) expect(res.text, `${url}${query}`).not.toContain(tag);
        }
      }
    });

    it('can write to no practice', async () => {
      const before = { one: await stateOf(ONE), a: await stateOf(PRACTICE_A), b: await stateOf(PRACTICE_B) };
      for (const [method, url, body] of [...WRITE_ROUTES.filter(([, u]) => u !== '/api/baa'), ...ACCOUNT_WRITE_ROUTES]) {
        for (const query of ['', '?practiceId=1']) {
          const res = await (asPlatformOrphan as any)[method](`${url}${query}`).send({ ...body, practiceId: 1 });
          expect(res.status, `${method} ${url}${query}`).toBe(403);
          expect(res.body, `${method} ${url}${query}`).toEqual(NO_PRACTICE);
        }
      }
      expect({ one: await stateOf(ONE), a: await stateOf(PRACTICE_A), b: await stateOf(PRACTICE_B) }).toEqual(before);
    });

    it('still reaches the platform functions and its own sign-in state', async () => {
      const me = await asPlatformOrphan.get('/api/auth/user');
      expect(me.status).toBe(200);
      expect(me.body.isPlatformAdmin).toBe(true);

      const tickets = await asPlatformOrphan.get('/api/support/reports');
      expect(tickets.status).toBe(200);
      expect((await asPlatformOrphan.get('/api/billing-engine/periods')).status).toBe(200);
      expect((await asPlatformOrphan.get('/api/admin/audit-integrity-check')).status).toBe(200);

      // Vendor agreements: nothing by default, and the named practice's list as before.
      const own = await asPlatformOrphan.get('/api/baa');
      expect(own.status).toBe(200);
      expect(own.body).toEqual([]);
      const named = await asPlatformOrphan.get(`/api/baa?practiceId=${PRACTICE_A}`);
      expect(named.status).toBe(200);
      expect(named.text).toContain(TAG[PRACTICE_A]);
    });
  });

  describe('a practice named in the request does not change the practice a route acts in', () => {
    // The import routes are for admins only, whatever the practice.
    const ADMIN_ONLY = ['/api/data-import/history'];
    const CALLERS: Array<[string, () => Agent, number, boolean]> = [
      ['an admin', () => asAdminB, PRACTICE_B, true],
      ['a non-admin', () => asTherapistB, PRACTICE_B, false],
      ['an admin of the other practice', () => asAdminA, PRACTICE_A, true],
      ['a platform admin', () => asPlatform, PRACTICE_B, true],
    ];
    for (const [who, agent, own, isAdmin] of CALLERS) {
      it(`${who} naming practice 1 or another practice gets only their own rows`, async () => {
        const named = [ONE, own === PRACTICE_A ? PRACTICE_B : PRACTICE_A];
        for (const url of LIST_ROUTES.filter((u) => u !== '/api/baa')) {
          for (const practiceId of named) {
            const res = await agent().get(`${url}?practiceId=${practiceId}`);
            expect(res.status, `${url}?practiceId=${practiceId}`).toBe(!isAdmin && [...ADMIN_ONLY, ...FINANCIAL_ONLY_ROUTES].includes(url) ? 403 : 200);
            expectOnlyOwn(res, own, `${url}?practiceId=${practiceId}`);
          }
        }
        // And the rows that do come back are the caller's own.
        for (const url of [
          '/api/locations', '/api/payer-contracts', '/api/goal-templates', '/api/daily-report', '/api/appointments', '/api/reminders/upcoming',
          '/api/patients', '/api/eligibility/expiring', '/api/treatment-authorizations', `/api/pdms2-assessments?patientId=${own}`,
          ...(isAdmin ? ['/api/insurance-rates'] : []),
        ]) {
          expect((await agent().get(`${url}?practiceId=${ONE}`)).text, url).toContain(TAG[own]);
        }
        expect((await agent().get(`/api/onboarding/status?practiceId=${ONE}`)).body.step).toBe(STEP[own]);
        expect((await agent().get(`/api/billing-tasks/summary?practiceId=${ONE}`)).body.deniedClaims).toBe(DENIED[own]);
      });

      it(`${who} naming practice 1 or another practice gets only their own staff, invites, conversations, credentialing, webhooks and incidents`, async () => {
        const named = [ONE, own === PRACTICE_A ? PRACTICE_B : PRACTICE_A];
        for (const url of ACCOUNT_LIST_ROUTES) {
          for (const practiceId of named) {
            const res = await agent().get(`${url}?practiceId=${practiceId}`);
            expect(res.status, `${url}?practiceId=${practiceId}`).toBe(!isAdmin && ACCOUNT_ADMIN_ONLY_ROUTES.includes(url) ? 403 : 200);
            expectOnlyOwn(res, own, `${url}?practiceId=${practiceId}`);
          }
        }
        // And the rows that do come back are the caller's own.
        for (const url of [
          '/api/therapists', '/api/credentialing', '/api/credentialing/at-risk', '/api/credentialing/expiring', '/api/webhooks',
          ...(isAdmin ? ACCOUNT_ADMIN_ONLY_ROUTES : []),
        ]) {
          expect((await agent().get(`${url}?practiceId=${ONE}`)).text, url).toContain(TAG[own]);
        }
      });
    }

    it('the conversation list is the caller’s own, in their own practice', async () => {
      for (const [agent, own] of [[asAdminA, PRACTICE_A], [asAdminB, PRACTICE_B]] as const) {
        const res = await agent.get(`/api/messages/conversations?practiceId=${ONE}`);
        expect(res.status).toBe(200);
        expect(res.body.map((c: any) => c.practiceId)).toEqual([own]);
        expect(res.text).toContain(TAG[own]);
      }
    });

    it('account, messaging, credentialing, webhook and incident writes land in the caller’s own practice, and practice 1 and the named practice are untouched', async () => {
      const before = { one: await stateOf(ONE), a: await stateOf(PRACTICE_A) };
      const bBefore = await stateOf(PRACTICE_B);
      const newPatient = (await q("INSERT INTO patients (practice_id, first_name, last_name) VALUES ($1, 'Fake', 'TAG-BBB message patient') RETURNING id", [PRACTICE_B]))[0].id as number;
      let n = 0;
      for (const agent of [asAdminB, asPlatform]) {
        n++;
        const staff = await agent.post(`/api/therapists?practiceId=${ONE}`).send({
          email: `tag-bbb-second-staff-${n}@synthetic.test`, firstName: 'Syn', lastName: 'TAG-BBB second staff', practiceId: ONE, role: 'admin',
        });
        expect(staff.status).toBe(201);
        expect((await q('SELECT practice_id, role FROM users WHERE id = $1', [staff.body.id]))[0]).toEqual({ practice_id: PRACTICE_B, role: 'therapist' });
        const credential = await agent.post(`/api/credentialing?practiceId=${PRACTICE_A}`).send({
          providerId: staffOf[PRACTICE_B], providerName: 'TAG-BBB second provider', payerName: 'Synthetic Payer', practiceId: PRACTICE_A,
        });
        expect(credential.status).toBe(201);
        const webhook = await agent.post(`/api/webhooks?practiceId=${ONE}`).send({
          url: 'https://hooks.synthetic.test/TAG-BBB-second', secret: 'synthetic-secret', events: ['claim.paid'], practiceId: ONE,
        });
        expect(webhook.status).toBe(201);
        const incident = await agent.post(`/api/admin/breach-incidents?practiceId=${ONE}`).send({
          practiceId: ONE, discoveredAt: '2026-01-02', description: 'TAG-BBB second incident', breachType: 'other',
        });
        expect(incident.status).toBe(201);
        expect(incident.body.practiceId).toBe(PRACTICE_B);

        // A conversation starts with the caller's own patient only; a patient of the named practice reads as not found.
        const conversation = await agent.post(`/api/messages/conversations?practiceId=${PRACTICE_A}`).send({ patientId: newPatient, practiceId: PRACTICE_A });
        expect(conversation.status).toBeLessThan(300);
        expect(conversation.body.conversation.practiceId).toBe(PRACTICE_B);
        expect((await agent.post(`/api/messages/conversations?practiceId=${PRACTICE_A}`).send({ patientId: PRACTICE_A, practiceId: PRACTICE_A })).status).toBe(404);
        expect((await agent.post(`/api/messages/conversations?practiceId=${ONE}`).send({ patientId: ONE, practiceId: ONE })).status).toBe(404);

        // Records of the named practice reached by id through these files read as not found.
        expect((await agent.delete(`/api/webhooks/${webhookOf[PRACTICE_A]}?practiceId=${PRACTICE_A}`)).status).toBe(404);
        expect((await agent.delete(`/api/webhooks/${webhookOf[ONE]}?practiceId=${ONE}`)).status).toBe(404);
        expect((await agent.patch(`/api/users/${staffOf[PRACTICE_A]}/role?practiceId=${PRACTICE_A}`).send({ role: 'admin', practiceId: PRACTICE_A })).status).toBe(404);
        expect((await agent.patch(`/api/users/${staffOf[ONE]}/role?practiceId=${ONE}`).send({ role: 'admin', practiceId: ONE })).status).toBe(404);
      }
      // A therapist is turned away by role where the route is for admins.
      for (const [url, body] of [
        ['/api/therapists', { email: 'tag-new-staff@synthetic.test', firstName: 'Syn', lastName: 'TAG-NEW staff' }],
        ['/api/credentialing', { providerId: 'x', providerName: 'TAG-NEW provider', payerName: 'TAG-NEW payer' }],
        ['/api/admin/breach-incidents', { discoveredAt: '2026-01-02', description: 'TAG-NEW incident', breachType: 'other' }],
      ] as const) {
        expect((await asTherapistB.post(`${url}?practiceId=${ONE}`).send({ ...body, practiceId: ONE })).status, url).toBe(403);
      }

      expect({ one: await stateOf(ONE), a: await stateOf(PRACTICE_A) }).toEqual(before);
      const b = await stateOf(PRACTICE_B);
      expect(b.users.length - bBefore.users.length).toBe(2);
      expect(b.credentials.map((c: any) => c.provider_name).filter((name: string) => name === 'TAG-BBB second provider')).toHaveLength(2);
      expect(b.webhooks.map((w: any) => w.url).filter((url: string) => url === 'https://hooks.synthetic.test/TAG-BBB-second')).toHaveLength(2);
      expect(b.incidents.length - bBefore.incidents.length).toBe(2);
      // The second caller is handed the conversation the first one started.
      expect(b.conversations.filter((c: any) => c.patient_id === newPatient)).toHaveLength(1);
      expect(b.invites).toEqual(bBefore.invites);
    });

    it('writes land in the caller’s own practice, and practice 1 and the named practice are untouched', async () => {
      const before = { one: await stateOf(ONE), a: await stateOf(PRACTICE_A) };
      const bBefore = await stateOf(PRACTICE_B);
      for (const agent of [asAdminB, asPlatform]) {
        expect((await agent.put(`/api/onboarding/step?practiceId=${ONE}`).send({ step: 3, practiceId: ONE })).status).toBe(200);
        const location = await agent.post(`/api/locations?practiceId=${PRACTICE_A}`).send({ name: 'TAG-BBB second location', practiceId: PRACTICE_A });
        expect(location.status).toBe(201);
        const contract = await agent.post(`/api/payer-contracts?practiceId=${ONE}`).send({
          payerName: 'TAG-BBB second payer', contractName: 'TAG-BBB second contract', effectiveDate: '2026-01-02', practiceId: ONE,
        });
        expect(contract.status).toBeLessThan(300);
        const patient = await agent.post(`/api/patients?practiceId=${ONE}`).send({ firstName: 'TAG-NEW', lastName: 'TAG-BBB second patient', practiceId: ONE });
        expect(patient.status).toBeLessThan(300);
        const rate = await agent.post(`/api/insurance-rates?practiceId=${PRACTICE_A}`).send({ insuranceProvider: 'TAG-BBB second payer', cptCode: '97530', inNetworkRate: '90.00', practiceId: PRACTICE_A });
        expect(rate.status).toBeLessThan(300);
        const authorization = await agent.post(`/api/treatment-authorizations?practiceId=${ONE}`).send({
          patientId: PRACTICE_B, authorizationNumber: 'TAG-BBB second authorization', authorizedUnits: 4, startDate: '2026-01-02', endDate: '2026-12-31', practiceId: ONE,
        });
        expect(authorization.status).toBe(201);
        const assessment = await agent.post(`/api/pdms2-assessments?practiceId=${ONE}`).send({ patientId: PRACTICE_B, ageInMonths: 30, practiceId: ONE });
        expect(assessment.status).toBe(201);
      }
      expect({ one: await stateOf(ONE), a: await stateOf(PRACTICE_A) }).toEqual(before);
      const b = await stateOf(PRACTICE_B);
      // Patient names are encrypted at rest, so the new rows are counted and read back through the route.
      expect(b.patients.length - bBefore.patients.length).toBe(2);
      expect((await asAdminB.get('/api/patients')).text.split('TAG-BBB second patient')).toHaveLength(3);
      expect((await asAdminA.get('/api/patients')).text).not.toContain('TAG-BBB second patient');
      // A fee-schedule write is an upsert on payer and code, so the two writes share one row, in practice B.
      expect(b.rates.map((r: any) => r.insurance_provider).filter((n: string) => n === 'TAG-BBB second payer')).toHaveLength(1);
      expect(b.authorizations.map((a: any) => a.authorization_number).filter((n: string) => n === 'TAG-BBB second authorization')).toHaveLength(2);
      expect(b.assessments.filter((a: any) => a.patient_id === PRACTICE_B)).toHaveLength(3);
      expect(b.practice.onboarding_step).toBe(3);
      expect(b.locations.map((l: any) => l.name).filter((n: string) => n === 'TAG-BBB second location')).toHaveLength(2);
      expect(b.contracts.map((c: any) => c.payer_name).filter((n: string) => n === 'TAG-BBB second payer')).toHaveLength(2);
    });

    describe('eligibility queue', () => {
      let queuePatient: number; // a second patient of practice B, so practice B's seeded check stays its newest for the seeded patient
      let payer: number;
      const queued = async (agent: Agent) => (await agent.get('/api/eligibility/queue/status')).body.queueLength;
      const checksFor = (practiceId: number, patientId: number) =>
        q('SELECT processing_status, eligible, copay, raw_response, error_message FROM eligibility_checks WHERE practice_id = $1 AND patient_id = $2 ORDER BY id', [practiceId, patientId]);

      beforeAll(async () => {
        queuePatient = (await q("INSERT INTO patients (practice_id, first_name, last_name) VALUES ($1, 'Fake', 'TAG-BBB queue patient') RETURNING id", [PRACTICE_B]))[0].id;
        payer = (await q("INSERT INTO insurances (name, payer_code) VALUES ('TAG-BBB queue payer', 'TAG-QUEUE') RETURNING id"))[0].id;
      });
      beforeEach(async () => {
        stedi.on = true;
        stedi.check.mockReset();
        stedi.check.mockResolvedValue({ status: 'active', raw: { synthetic: true }, copay: { primary: 25 }, deductible: { individual: 500 }, coinsurance: 20 });
        for (const agent of [asAdminA, asAdminB]) await agent.delete('/api/eligibility/queue');
      });
      afterEach(() => { stedi.on = false; });

      it('a check queued for the caller’s own patient is processed and saved in the caller’s own practice', async () => {
        const before = { one: await stateOf(ONE), a: await stateOf(PRACTICE_A) };
        const res = await asAdminB.post(`/api/eligibility/queue?practiceId=${PRACTICE_A}`).send({ patientId: queuePatient, insuranceId: payer, practiceId: PRACTICE_A });
        expect(res.status).toBe(200);
        expect(res.body.queued).toBe(true);
        expect(await queued(asAdminB)).toBe(1);
        expect(await queued(asAdminA)).toBe(0);

        const processed = await asAdminB.post(`/api/eligibility/process?practiceId=${PRACTICE_A}`).send({ practiceId: PRACTICE_A });
        expect(processed.status).toBe(200);
        expect(processed.body).toMatchObject({ processed: 1, succeeded: 1, failed: 0 });
        expect(stedi.check).toHaveBeenCalledTimes(1);

        const rows = await checksFor(PRACTICE_B, queuePatient);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ processing_status: 'completed', eligible: true, copay: '25.00' });
        const history = await asAdminB.get(`/api/eligibility/history/${queuePatient}`);
        expect(history.body).toHaveLength(1);
        expect(history.body[0]).toMatchObject({ practiceId: PRACTICE_B, patientId: queuePatient, processingStatus: 'completed' });
        // The other practice sees nothing of it, and nothing of theirs moved.
        expect((await asAdminA.get(`/api/eligibility/history/${queuePatient}`)).body).toEqual([]);
        expect({ one: await stateOf(ONE), a: await stateOf(PRACTICE_A) }).toEqual(before);
      });

      it('another practice’s patient cannot be queued, by any caller, and is answered like a missing one', async () => {
        const before = { one: await stateOf(ONE), a: await stateOf(PRACTICE_A), b: await stateOf(PRACTICE_B) };
        const missing = await asAdminB.post('/api/eligibility/queue').send({ patientId: 987654, insuranceId: payer });
        expect(missing.status).toBe(404);
        for (const [who, agent] of [['admin', asAdminB], ['therapist', asTherapistB], ['platform admin', asPlatform]] as const) {
          for (const query of ['', `?practiceId=${PRACTICE_A}`]) {
            const res = await agent.post(`/api/eligibility/queue${query}`).send({ patientId: PRACTICE_A, insuranceId: payer, practiceId: PRACTICE_A });
            expect(res.status, `${who} ${query}`).toBe(404);
            expect(res.body, `${who} ${query}`).toEqual(missing.body);
          }
        }
        expect((await asAdminA.post('/api/eligibility/queue').send({ patientId: queuePatient, insuranceId: payer })).status).toBe(404);
        expect(await queued(asAdminB)).toBe(0);
        expect(await queued(asAdminA)).toBe(0);
        for (const agent of [asAdminB, asAdminA]) {
          expect((await agent.post('/api/eligibility/process').send({})).body).toMatchObject({ processed: 0 });
        }
        expect(stedi.check).not.toHaveBeenCalled();
        expect({ one: await stateOf(ONE), a: await stateOf(PRACTICE_A), b: await stateOf(PRACTICE_B) }).toEqual(before);
      });

      it('the processor turns down a queued patient of another practice: nothing is sent and no coverage is saved', async () => {
        const before = { one: await stateOf(ONE), a: await stateOf(PRACTICE_A) };
        // Placed straight into practice B's queue, past the route's own check.
        const { queueEligibilityCheck } = await import('../services/batchEligibilityService');
        queueEligibilityCheck(PRACTICE_A, PRACTICE_B, payer);

        const processed = await asAdminB.post('/api/eligibility/process').send({});
        expect(processed.status).toBe(200);
        expect(processed.body).toMatchObject({ processed: 1, succeeded: 0, failed: 1 });
        expect(stedi.check).not.toHaveBeenCalled();

        // All that remains is an error entry in practice B, with no coverage in it.
        const rows = await checksFor(PRACTICE_B, PRACTICE_A);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ processing_status: 'error', eligible: null, copay: null, raw_response: null });
        expect({ one: await stateOf(ONE), a: await stateOf(PRACTICE_A) }).toEqual(before);
      });
    });

    it('the platform function on the vendor agreement list is unchanged; an ordinary admin stays in their own practice', async () => {
      const ordinary = await asAdminB.get(`/api/baa?practiceId=${PRACTICE_A}`);
      expect(ordinary.status).toBe(200);
      expect(ordinary.text).toContain(TAG[PRACTICE_B]);
      expectOnlyOwn(ordinary, PRACTICE_B, 'ordinary admin');
      const platform = await asPlatform.get(`/api/baa?practiceId=${PRACTICE_A}`);
      expect(platform.status).toBe(200);
      expect(platform.text).toContain(TAG[PRACTICE_A]);
    });
  });

  describe('a record id in the path is accepted in one spelling only', () => {
    const SPELLINGS: Array<(n: number) => string> = [
      (n) => `0x${n.toString(16)}`,
      (n) => `0X${n.toString(16).toUpperCase()}`,
      (n) => `0x0000${n.toString(16)}`,
      (n) => `0${n}`,
      (n) => `${n}.0`,
      (n) => `+${n}`,
    ];
    const watched = async () => ({
      appointments: await q('SELECT id, status, checked_in_at, cancelled_at FROM appointments WHERE practice_id = $1 ORDER BY id', [PRACTICE_B]),
      portal: (await q('SELECT count(*)::int AS n FROM patient_portal_access WHERE patient_id = $1', [PRACTICE_B]))[0].n,
      state: await stateOf(PRACTICE_B),
    });

    it("no spelling of another practice's patient or appointment id reaches the record", async () => {
      const [apptB] = await q('SELECT id FROM appointments WHERE practice_id = $1 ORDER BY id LIMIT 1', [PRACTICE_B]);
      expect(apptB?.id).toBeGreaterThan(0);
      const before = await watched();

      for (const spell of SPELLINGS) {
        const patient = encodeURIComponent(spell(PRACTICE_B)); // the fixture patient's id is its practice's id
        const appointment = encodeURIComponent(spell(apptB.id));
        const calls: Array<['get' | 'post', string]> = [
          ['get', `/api/patients/${patient}/eligibility`],
          ['get', `/api/patients/${patient}/eligibility/history`],
          ['get', `/api/patients/${patient}/treatment-plans`],
          ['get', `/api/patients/${patient}/statements`],
          ['get', `/api/patients/${patient}/payments`],
          ['post', `/api/patients/${patient}/portal-access`],
          ['get', `/api/appointments/${appointment}`],
          ['get', `/api/appointments/${appointment}/eligibility-alerts`],
          ['post', `/api/appointments/${appointment}/check-in`],
          ['post', `/api/appointments/${appointment}/cancel`],
        ];
        for (const [method, url] of calls) {
          const res = method === 'get' ? await asAdminA.get(url) : await asAdminA.post(url).send({});
          expect(res.status, `${method} ${url}`).toBe(404);
          expectOnlyOwn(res, PRACTICE_A, url);
        }
      }
      expect(await watched()).toEqual(before);
    }, 60_000);

    it("the plain id of the caller's own record is served as before", async () => {
      const [apptA] = await q('SELECT id FROM appointments WHERE practice_id = $1 ORDER BY id LIMIT 1', [PRACTICE_A]);
      const eligibility = await asAdminA.get(`/api/patients/${PRACTICE_A}/eligibility`);
      expect(eligibility.status).toBe(200);
      expect(eligibility.body).toMatchObject({ patientId: PRACTICE_A });
      const appointment = await asAdminA.get(`/api/appointments/${apptA.id}`);
      expect(appointment.status).toBe(200);
      expect(appointment.text).toContain(TAG[PRACTICE_A]);
    });
  });

  describe('a demo account', () => {
    it('walks the onboarding routes in its own demo practice, and practice 1 is not touched', async () => {
      const before = { one: await stateOf(ONE), a: await stateOf(PRACTICE_A), b: await stateOf(PRACTICE_B) };
      const demo = request.agent(app);
      const login = await demo.post('/api/demo-login').send({});
      expect(login.status).toBe(200);

      const me = await demo.get('/api/auth/user');
      expect(me.status).toBe(200);
      const [demoPractice] = await q('SELECT id, is_demo FROM practices WHERE is_demo = true');
      expect(demoPractice).toBeTruthy();
      expect(me.body.practiceId).toBe(demoPractice.id);
      expect(demoPractice.id).not.toBe(ONE);

      const status = await demo.get('/api/onboarding/status');
      expect(status.status).toBe(200);
      const stepRow = async () => (await q('SELECT onboarding_step, onboarding_completed FROM practices WHERE id = $1', [demoPractice.id]))[0];
      expect(status.body.step).toBe((await stepRow()).onboarding_step ?? 0);

      expect((await demo.put('/api/onboarding/step').send({ step: 2 })).status).toBe(200);
      expect((await stepRow()).onboarding_step).toBe(2);
      expect((await demo.get('/api/onboarding/checklist')).status).toBe(200);
      expect((await demo.post('/api/onboarding/complete').send({})).status).toBe(200);
      expect((await stepRow()).onboarding_completed).toBe(true);

      // The other routes in this batch answer for the demo practice too.
      for (const url of [...LIST_ROUTES.filter((u) => u !== '/api/baa'), ...ACCOUNT_LIST_ROUTES]) {
        const res = await demo.get(`${url}?practiceId=${ONE}`);
        expect(res.status, url).toBe(200);
        for (const tag of Object.values(TAG)) expect(res.text, url).not.toContain(tag);
      }
      expect({ one: await stateOf(ONE), a: await stateOf(PRACTICE_A), b: await stateOf(PRACTICE_B) }).toEqual(before);
    }, 120_000);
  });
  describe('scheduling, booking, telehealth, waitlist, intake form, survey, referral, document and time tracking files', () => {
    const allStates = async () => ({ one: await schedulingStateOf(ONE), a: await schedulingStateOf(PRACTICE_A), b: await schedulingStateOf(PRACTICE_B) });

    it('the fixtures are reachable: practice 1 sees its own marker rows', async () => {
      const agent = request.agent(app);
      expect((await agent.post('/api/auth/login').send({ email: 'admin-one@synthetic.test', password: PASSWORD })).status).toBe(200);
      for (const url of [...SCHEDULING_MARKED_ROUTES, `/api/documents/patient/${ONE}`, '/api/time-tracking']) {
        const res = await agent.get(url);
        expect(res.status, url).toBe(200);
        expect(res.text, url).toContain(TAG[ONE]);
      }
      for (const url of SCHEDULING_LIST_ROUTES) expect((await agent.get(url)).status, url).toBe(200);
    });

    it('an account that belongs to no practice is refused on every route, reads nothing and writes nothing', async () => {
      const before = await allStates();
      for (const agent of [orphans.admin, orphans.billing, orphans.therapist, asPlatformOrphan]) {
        for (const url of [...SCHEDULING_LIST_ROUTES, `/api/documents/patient/${ONE}`, `/api/telehealth/sessions/${telehealthSessionOf[ONE]}`]) {
          for (const target of [url, naming(url, ONE), naming(url, PRACTICE_A)]) {
            const res = await agent.get(target);
            expect(res.status, target).toBe(403);
            expect(res.body, target).toEqual(NO_PRACTICE);
            for (const tag of Object.values(TAG)) expect(res.text, target).not.toContain(tag);
          }
        }
        for (const [method, url, body] of SCHEDULING_WRITE_ROUTES) {
          for (const target of [url, naming(url, ONE)]) {
            const res = await (agent as any)[method](target).send({ ...body, practiceId: ONE });
            expect(res.status, `${method} ${target}`).toBe(403);
            expect(res.body, `${method} ${target}`).toEqual(NO_PRACTICE);
          }
        }
      }
      // Nothing was written anywhere, the built-in survey templates included.
      expect(await allStates()).toEqual(before);
    });

    it('a practice named in the request gets every caller only their own rows', async () => {
      const callers: Array<[string, Agent, number]> = [
        ['an admin', asAdminB, PRACTICE_B],
        ['a non-admin', asTherapistB, PRACTICE_B],
        ['an admin of the other practice', asAdminA, PRACTICE_A],
        ['a platform admin', asPlatform, PRACTICE_B],
      ];
      for (const [who, agent, own] of callers) {
        const others = [ONE, own === PRACTICE_A ? PRACTICE_B : PRACTICE_A];
        for (const url of SCHEDULING_LIST_ROUTES) {
          for (const practiceId of others) {
            const res = await agent.get(naming(url, practiceId));
            expect(res.status, `${who} ${naming(url, practiceId)}`).toBe(200);
            expectOnlyOwn(res, own, `${who} ${naming(url, practiceId)}`);
          }
        }
        // And the rows that do come back are the caller's own.
        for (const url of SCHEDULING_MARKED_ROUTES) {
          expect((await agent.get(naming(url, ONE))).text, `${who} ${url}`).toContain(TAG[own]);
        }
        // Documents are listed by patient: the caller's own patient, and nothing for a patient of the named practice.
        expect((await agent.get(naming(`/api/documents/patient/${own}`, ONE))).text, who).toContain(TAG[own]);
        for (const practiceId of others) {
          const res = await agent.get(naming(`/api/documents/patient/${practiceId}`, practiceId));
          expect(res.status, who).toBe(200);
          expect(res.body, who).toEqual([]);
        }
        // A telehealth session of the named practice reads as not found; the caller's own is reached.
        for (const practiceId of others) {
          const res = await agent.get(naming(`/api/telehealth/sessions/${telehealthSessionOf[practiceId]}`, practiceId));
          expect(res.status, who).toBe(404);
          expectOnlyOwn(res, own, who);
        }
        expect((await agent.get(naming(`/api/telehealth/sessions/${telehealthSessionOf[own]}`, ONE))).status, who).toBe(200);
      }
      // Time entries are the caller's own, in their own practice.
      expect((await asAdminB.get(naming('/api/time-tracking', ONE))).text).toContain(TAG[PRACTICE_B]);
      expect((await asAdminA.get(naming('/api/time-tracking', ONE))).text).toContain(TAG[PRACTICE_A]);
    });

    it('writes land in the caller\'s own practice, and practice 1 and the named practice are untouched', async () => {
      const before = { one: await schedulingStateOf(ONE), a: await schedulingStateOf(PRACTICE_A) };
      const bBefore = await schedulingStateOf(PRACTICE_B);
      for (const agent of [asAdminB, asPlatform]) {
        const type = await agent.post(naming('/api/booking/appointment-types', ONE)).send({ name: 'TAG-BBB second visit type', duration: 30, practiceId: ONE });
        expect(type.status).toBe(201);
        const settings = await agent.post(naming('/api/telehealth/settings', PRACTICE_A)).send({ welcomeMessage: 'TAG-BBB second welcome', practiceId: PRACTICE_A });
        expect(settings.status).toBeLessThan(300);
        const form = await agent.post(naming('/api/intake-forms/templates', ONE)).send({
          name: 'TAG-BBB second form', fields: [{ id: 'f1', label: 'Field', type: 'text' }], practiceId: ONE,
        });
        expect(form.status).toBe(201);
        const survey = await agent.post(naming('/api/surveys/templates', PRACTICE_A)).send({
          name: 'TAG-BBB second survey', questions: [{ id: 'q1', text: 'Question' }], practiceId: PRACTICE_A,
        });
        expect(survey.status).toBe(201);
        const document = await agent.post(naming(`/api/documents/patient/${PRACTICE_B}`, ONE)).send({
          fileName: 'TAG-BBB second document.pdf', fileType: 'other', fileSize: 10, mimeType: 'application/pdf', storagePath: 'synthetic/second', practiceId: ONE,
        });
        expect(document.status).toBe(201);
        const time = await agent.post(naming('/api/time-tracking/manual', ONE)).send({
          activityType: 'documentation', startTime: '2027-01-11T10:00:00Z', endTime: '2027-01-11T10:30:00Z', notes: 'TAG-BBB second time entry', practiceId: ONE,
        });
        expect(time.status).toBe(201);
      }
      expect({ one: await schedulingStateOf(ONE), a: await schedulingStateOf(PRACTICE_A) }).toEqual(before);
      const b = await schedulingStateOf(PRACTICE_B);
      const added = (rows: any[], column: string, value: string) => rows.filter((r) => r[column] === value).length;
      expect(added(b.appointmentTypes, 'name', 'TAG-BBB second visit type')).toBe(2);
      expect(b.telehealthSettings).toHaveLength(bBefore.telehealthSettings.length);
      expect(b.telehealthSettings[0].welcome_message).toBe('TAG-BBB second welcome');
      expect(added(b.intakeTemplates, 'name', 'TAG-BBB second form')).toBe(2);
      expect(added(b.surveyTemplates, 'name', 'TAG-BBB second survey')).toBe(2);
      expect(added(b.documents, 'file_name', 'TAG-BBB second document.pdf')).toBe(2);
      expect(added(b.timeEntries, 'notes', 'TAG-BBB second time entry')).toBe(2);
    });
  });

  describe('session, clinical and intervention template files', () => {
    const allStates = async () => ({ one: await clinicalStateOf(ONE), a: await clinicalStateOf(PRACTICE_A), b: await clinicalStateOf(PRACTICE_B) });
    const SESSION = { sessionDate: '2027-01-12', duration: 45, units: 1, status: 'completed' };
    const rateIn = (res: request.Response) => (res.body as any[]).find((c) => c.id === cptCodeId)?.baseRate;

    it('the fixtures are reachable: practice 1 sees its own marker rows', async () => {
      const agent = request.agent(app);
      expect((await agent.post('/api/auth/login').send({ email: 'admin-one@synthetic.test', password: PASSWORD })).status).toBe(200);
      for (const url of CLINICAL_MARKED_ROUTES) {
        const res = await agent.get(url);
        expect(res.status, url).toBe(200);
        expect(res.text, url).toContain(TAG[ONE]);
      }
      for (const url of [...CLINICAL_LIST_ROUTES, `/api/patients/${ONE}/progress`]) expect((await agent.get(url)).status, url).toBe(200);
      expect(rateIn(await agent.get('/api/cpt-codes'))).toBe(RATE[ONE]);
      expect((await agent.get('/api/assessment-schedules/due')).body).toHaveLength(1);
    });

    it('an account that belongs to no practice is refused on every route, reads nothing and writes nothing', async () => {
      const before = await allStates();
      const writes: Array<['post' | 'patch' | 'delete', string, any]> = [
        ['post', '/api/sessions', { ...SESSION, patientId: ONE, cptCodeId, notes: 'TAG-NEW session' }],
        ['post', `/api/sessions/${sessionOf[ONE]}/generate-claim`, {}],
        ['post', '/api/cpt-codes/accept-defaults', {}],
        ['patch', `/api/cpt-codes/${cptCodeId}`, { baseRate: '9.99' }],
        ['post', '/api/outcome-measures/templates', { name: 'TAG-NEW measure', category: 'anxiety', questions: [] }],
        ['post', '/api/soap-intervention-templates', { category: 'Synthetic', name: 'TAG-NEW activity' }],
        ['patch', `/api/soap-intervention-templates/${interventionOf[ONE]}`, { name: 'TAG-NEW renamed' }],
        ['delete', `/api/soap-intervention-templates/${interventionOf[ONE]}`, {}],
      ];
      for (const agent of [orphans.admin, orphans.billing, orphans.therapist, asPlatformOrphan]) {
        for (const url of [...CLINICAL_LIST_ROUTES, `/api/patients/${ONE}/progress`]) {
          for (const target of [url, naming(url, ONE), naming(url, PRACTICE_A)]) {
            const res = await agent.get(target);
            expect(res.status, target).toBe(403);
            expect(res.body, target).toEqual(NO_PRACTICE);
            for (const tag of Object.values(TAG)) expect(res.text, target).not.toContain(tag);
          }
        }
        for (const [method, url, body] of writes) {
          for (const target of [url, naming(url, ONE)]) {
            const res = await (agent as any)[method](target).send({ ...body, practiceId: ONE });
            expect(res.status, `${method} ${target}`).toBe(403);
            expect(res.body, `${method} ${target}`).toEqual(NO_PRACTICE);
          }
        }
      }
      expect(await allStates()).toEqual(before);
    });

    it('a practice named in the request gets every caller only their own rows', async () => {
      const callers: Array<[string, Agent, number]> = [
        ['an admin', asAdminB, PRACTICE_B],
        ['a non-admin', asTherapistB, PRACTICE_B],
        ['an admin of the other practice', asAdminA, PRACTICE_A],
        ['a platform admin', asPlatform, PRACTICE_B],
      ];
      for (const [who, agent, own] of callers) {
        const others = [ONE, own === PRACTICE_A ? PRACTICE_B : PRACTICE_A];
        for (const url of CLINICAL_LIST_ROUTES) {
          for (const practiceId of others) {
            const res = await agent.get(naming(url, practiceId));
            expect(res.status, `${who} ${naming(url, practiceId)}`).toBe(200);
            expectOnlyOwn(res, own, `${who} ${naming(url, practiceId)}`);
          }
        }
        // And the rows that do come back are the caller's own.
        for (const url of CLINICAL_MARKED_ROUTES) {
          expect((await agent.get(naming(url, ONE))).text, `${who} ${url}`).toContain(TAG[own]);
        }
        for (const practiceId of others) {
          // The charge shown for the shared code is the caller's own practice's.
          expect(rateIn(await agent.get(naming('/api/cpt-codes', practiceId))), who).toBe(RATE[own]);
          // One schedule is due in each practice; the caller is shown one, not three.
          expect((await agent.get(naming('/api/assessment-schedules/due', practiceId))).body, who).toHaveLength(1);
          // A patient of the named practice reads as not found; the caller's own is reached.
          const progress = await agent.get(naming(`/api/patients/${practiceId}/progress`, practiceId));
          expect(progress.status, who).toBe(404);
          expectOnlyOwn(progress, own, who);
        }
        expect((await agent.get(naming(`/api/patients/${own}/progress`, ONE))).status, who).toBe(200);
      }
    });

    it("writes land in the caller's own practice, and practice 1 and the named practice are untouched", async () => {
      const before = { one: await clinicalStateOf(ONE), a: await clinicalStateOf(PRACTICE_A) };
      const bBefore = await clinicalStateOf(PRACTICE_B);
      let n = 0;
      for (const agent of [asAdminB, asPlatform]) {
        n++;
        // A session for a patient of the named practice is refused; one for the caller's own patient is filed in the caller's practice.
        for (const practiceId of [ONE, PRACTICE_A]) {
          const refused = await agent.post(naming('/api/sessions', practiceId)).send({ ...SESSION, patientId: practiceId, cptCodeId, notes: 'TAG-BBB misfiled', practiceId });
          expect(refused.status).toBe(404);
        }
        const created = await agent.post(naming('/api/sessions', ONE)).send({ ...SESSION, patientId: PRACTICE_B, cptCodeId, notes: 'TAG-BBB second session', practiceId: ONE });
        expect(created.status).toBe(200);
        expect(created.body.practiceId).toBe(PRACTICE_B);

        // A claim cannot be generated from the named practice's session; the caller's own is billed in the caller's practice.
        for (const practiceId of [ONE, PRACTICE_A]) {
          const refused = await agent.post(naming(`/api/sessions/${sessionOf[practiceId]}/generate-claim`, practiceId)).send({ practiceId });
          expect(refused.status).toBe(404);
        }
        const claim = await agent.post(naming(`/api/sessions/${created.body.id}/generate-claim`, PRACTICE_A)).send({ practiceId: PRACTICE_A });
        expect(claim.status).toBe(200);
        expect(claim.body.claim.practiceId).toBe(PRACTICE_B);

        const rate = await agent.patch(naming(`/api/cpt-codes/${cptCodeId}`, PRACTICE_A)).send({ baseRate: `44${n}.00`, practiceId: PRACTICE_A });
        expect(rate.status).toBe(200);
        const measure = await agent.post(naming('/api/outcome-measures/templates', ONE)).send({ name: 'TAG-BBB second measure', category: 'anxiety', questions: [], practiceId: ONE });
        expect(measure.status).toBe(201);
        const activity = await agent.post(naming('/api/soap-intervention-templates', PRACTICE_A)).send({ category: 'Synthetic', name: 'TAG-BBB second activity', practiceId: PRACTICE_A });
        expect(activity.status).toBe(200);

        // The named practice's own library row is neither renamed nor deleted: it reads like one that does not exist.
        for (const practiceId of [ONE, PRACTICE_A]) {
          const url = naming(`/api/soap-intervention-templates/${interventionOf[practiceId]}`, practiceId);
          expect((await agent.patch(url).send({ name: 'TAG-BBB renamed', practiceId })).status).toBe(404);
          expect((await agent.delete(url)).status).toBe(404);
        }
      }
      expect({ one: await clinicalStateOf(ONE), a: await clinicalStateOf(PRACTICE_A) }).toEqual(before);
      const b = await clinicalStateOf(PRACTICE_B);
      const added = (rows: any[], column: string, value: string) => rows.filter((r) => r[column] === value).length;
      // Session notes are stored encrypted, so the two new sessions are counted in the table and read back through the route.
      expect(b.sessions).toHaveLength(bBefore.sessions.length + 2);
      const listed = (await asAdminB.get('/api/sessions')).body as any[];
      expect(listed.filter((s) => s.notes === 'TAG-BBB second session')).toHaveLength(2);
      expect(listed.filter((s) => s.notes === 'TAG-BBB misfiled')).toHaveLength(0);
      expect(b.claims).toHaveLength(bBefore.claims.length + 2);
      expect(b.rates).toHaveLength(bBefore.rates.length);
      expect(b.rates[0].base_rate).toBe('442.00');
      expect(added(b.measures, 'name', 'TAG-BBB second measure')).toBe(2);
      expect(added(b.interventions, 'name', 'TAG-BBB second activity')).toBe(2);
    });
  });
});
