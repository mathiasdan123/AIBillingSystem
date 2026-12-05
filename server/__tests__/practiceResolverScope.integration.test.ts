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

  describe('the dispute queue', () => {
    const claimOf: Record<number, number[]> = {};
    const appealOf: Record<number, number> = {};
    const taskOf: Record<number, number> = {};
    let strayTask: number;
    const verdict = (name: string, codes: string[]) =>
      JSON.stringify({ triage: { verdict: name, codes, draftAppeal: name === 'appeal_candidate', basis: 'reason_code', mixed: false, rulesVersion: 1 } });

    beforeAll(async () => {
      const { default: disputesRouter } = await import('../routes/disputes');
      const { requireFinancialRole } = await import('../middleware/financial-access');
      // Gate, then router: the order server/routes.ts mounts them in.
      app.use('/api/disputes', requireFinancialRole);
      app.use('/api/disputes', disputesRouter);

      for (const id of [PRACTICE_A, PRACTICE_B]) {
        claimOf[id] = (await q('SELECT id FROM claims WHERE practice_id = $1 ORDER BY id', [id])).map((r: any) => r.id);
        const first = claimOf[id][0];
        taskOf[id] = (await q(
          "INSERT INTO claim_follow_ups (claim_id, practice_id, follow_up_type, priority, due_date) VALUES ($1, $2, 'denial_appeal', 'high', '2026-12-01') RETURNING id",
          [first, id],
        ))[0].id;
        appealOf[id] = (await q(
          `INSERT INTO appeals (claim_id, practice_id, status, deadline_date, denial_date, deadline_source, deadline_policy_days, readiness_issues, appealed_amount)
           VALUES ($1, $2, 'draft', '2027-01-15', '2026-11-16', 'payer_policy', 60, '[{"code":"x"},{"code":"y"}]'::jsonb, 87.50) RETURNING id`,
          [first, id],
        ))[0].id;
        await q("INSERT INTO claim_events (claim_id, practice_id, event_type, summary, metadata) VALUES ($1, $2, 'note_added', 'verdict', $3::jsonb)",
          [first, id, verdict('appeal_candidate', ['CO-50'])]);
      }
      // Practice A's second denied claim: a task and a duplicate verdict, no appeal.
      await q("INSERT INTO claim_follow_ups (claim_id, practice_id, follow_up_type, priority) VALUES ($1, $2, 'denial_review', 'medium')", [claimOf[PRACTICE_A][1], PRACTICE_A]);
      await q("INSERT INTO claim_events (claim_id, practice_id, event_type, summary, metadata) VALUES ($1, $2, 'note_added', 'verdict', $3::jsonb)",
        [claimOf[PRACTICE_A][1], PRACTICE_A, verdict('duplicate', ['CO-18'])]);
      // An underpaid claim in practice A, and one whose task is already done.
      const underpaid = (await q(
        "INSERT INTO claims (practice_id, patient_id, claim_number, total_amount, paid_amount, expected_amount, status) VALUES ($1, $1, 'TAG-AAA-underpaid', 150.00, 95.50, 120.00, 'paid') RETURNING id",
        [PRACTICE_A],
      ))[0].id;
      await q("INSERT INTO claim_follow_ups (claim_id, practice_id, follow_up_type, priority) VALUES ($1, $2, 'underpayment', 'medium')", [underpaid, PRACTICE_A]);
      await q("INSERT INTO claim_follow_ups (claim_id, practice_id, follow_up_type, priority, status) VALUES ($1, $2, 'underpayment', 'medium', 'completed')", [underpaid, PRACTICE_A]);
      // Rows that should never exist, to show each query checks the practice
      // for itself: a practice A task, appeal and verdict on practice B's claim.
      strayTask = (await q("INSERT INTO claim_follow_ups (claim_id, practice_id, follow_up_type, priority) VALUES ($1, $2, 'denial_appeal', 'urgent') RETURNING id", [claimOf[PRACTICE_B][0], PRACTICE_A]))[0].id;
      await q("INSERT INTO appeals (claim_id, practice_id, status, deadline_date, deadline_source) VALUES ($1, $2, 'ready', '2026-12-06', 'manual')", [claimOf[PRACTICE_B][0], PRACTICE_A]);
      await q("INSERT INTO claim_events (claim_id, practice_id, event_type, summary, metadata) VALUES ($1, $2, 'note_added', 'verdict', $3::jsonb)",
        [claimOf[PRACTICE_B][0], PRACTICE_A, verdict('takeback', [])]);
    }, 60_000);

    afterAll(async () => {
      const claimIds = [...claimOf[PRACTICE_A], ...claimOf[PRACTICE_B]];
      await q('DELETE FROM claim_events WHERE claim_id = ANY($1)', [claimIds]);
      await q('DELETE FROM appeals WHERE claim_id = ANY($1)', [claimIds]);
      await q("DELETE FROM claim_follow_ups WHERE practice_id = ANY($1)", [[PRACTICE_A, PRACTICE_B]]);
      await q("DELETE FROM claims WHERE claim_number = 'TAG-AAA-underpaid'");
    });

    it("lists the caller's own disputes with verdict, amount, deadline and next step", async () => {
      const res = await asAdminA.get('/api/disputes/queue');
      expect(res.status).toBe(200);
      expectOnlyOwn(res, PRACTICE_A, 'queue');
      const items = res.body.items as any[];
      expect(items.map((i) => i.claimId)).toEqual([claimOf[PRACTICE_A][0], expect.any(Number), claimOf[PRACTICE_A][1]]);

      const [appealed, underpaid, duplicate] = items;
      expect(appealed).toMatchObject({
        kind: 'denial',
        followUpId: taskOf[PRACTICE_A],
        patientName: 'Fake TAG-AAA patient',
        amount: 87.5,
        amountBasis: 'appealed',
        verdict: { verdict: 'appeal_candidate', label: 'Appeal candidate', codes: ['CO-50'], setByBiller: false },
        appeal: { id: appealOf[PRACTICE_A], status: 'draft', readinessIssueCount: 2 },
        deadline: '2027-01-15',
        deadlineBasis: 'Denial date + 60 days (payer plan appeal rights)',
        deadlineEstimated: false,
        taskDueDate: '2026-12-01',
        likelyNotDispute: false,
      });
      expect(appealed.nextStep).toBe(`Complete 2 items on appeal #${appealOf[PRACTICE_A]}, then send it by 2027-01-15.`);
      expect(underpaid).toMatchObject({ kind: 'underpayment', amount: 24.5, amountBasis: 'underpaid', claimNumber: 'TAG-AAA-underpaid', deadline: null });
      expect(duplicate).toMatchObject({ kind: 'denial', likelyNotDispute: true, verdict: { verdict: 'duplicate', codes: ['CO-18'] }, amount: 100, amountBasis: 'billed' });

      expect(res.body.summary).toMatchObject({
        total: 2,
        totalAmount: 112,
        byKind: { denial: { count: 1, amount: 87.5 }, underpayment: { count: 1, amount: 24.5 }, takeback: { count: 0, amount: 0 } },
        likelyNotDispute: { count: 1, amount: 100 },
        draftsNotReady: 1,
      });
    });

    it("leaves out a task that points at another practice's claim, and that claim's appeal and verdict", async () => {
      const a = await asAdminA.get('/api/disputes/queue');
      expect((a.body.items as any[]).map((i) => i.followUpId)).not.toContain(strayTask);
      expect((a.body.items as any[]).map((i) => i.claimId)).not.toContain(claimOf[PRACTICE_B][0]);

      const b = await asAdminB.get('/api/disputes/queue');
      expect(b.status).toBe(200);
      expectOnlyOwn(b, PRACTICE_B, 'queue');
      expect(b.body.items).toHaveLength(1);
      // Practice B sees its own appeal and verdict, not the ones practice A wrote on its claim.
      expect(b.body.items[0]).toMatchObject({
        claimId: claimOf[PRACTICE_B][0],
        followUpId: taskOf[PRACTICE_B],
        kind: 'denial',
        appeal: { id: appealOf[PRACTICE_B], status: 'draft' },
        verdict: { verdict: 'appeal_candidate' },
        deadline: '2027-01-15',
      });
    });

    it('answers for the caller whatever practice the request names', async () => {
      const own = await asAdminB.get('/api/disputes/queue');
      for (const named of [PRACTICE_A, ONE]) {
        const res = await asAdminB.get(`/api/disputes/queue?practiceId=${named}`);
        expect(res.status).toBe(200);
        expect(res.body.items).toEqual(own.body.items);
        expectOnlyOwn(res, PRACTICE_B, `named ${named}`);
      }
    });

    it('refuses a therapist, an account with no practice, and a request with no session', async () => {
      expect((await asTherapistB.get('/api/disputes/queue')).status).toBe(403);
      for (const role of ['admin', 'billing']) {
        const res = await orphans[role].get('/api/disputes/queue');
        expect(res.status, role).toBe(403);
        expect(res.text).not.toContain('TAG-');
      }
      expect((await request(app).get('/api/disputes/queue')).status).toBe(401);
    });

    it("reports outcomes from the caller's own appeals on its own claims only", async () => {
      for (const period of ['12m', 'all', '90d']) {
        const a = await asAdminA.get(`/api/disputes/outcomes?period=${period}`);
        expect(a.status, period).toBe(200);
        // One appealed claim, a draft for $87.50. The appeal row practice A
        // holds against practice B's claim is not counted, here or there.
        expect(a.body.totals, period).toMatchObject({
          disputed: { count: 1, amount: 87.5 },
          notSent: { count: 1, amount: 87.5 },
          withPayer: { count: 0, amount: 0 },
          resolved: { count: 0, amount: 0 },
          recovered: 0,
          winRate: null,
        });
        expect(a.body.appealsFiled, period).toBe(1);
        expect(a.body.byPayer, period).toHaveLength(1);
        expect(a.text, period).not.toContain('TAG-BBB');

        const b = await asAdminB.get(`/api/disputes/outcomes?period=${period}&practiceId=${PRACTICE_A}`);
        expect(b.status, period).toBe(200);
        expect(b.body.totals.disputed, period).toEqual({ count: 1, amount: 87.5 });
        expect(b.body.appealsFiled, period).toBe(1);
        expect(b.text, period).not.toContain('TAG-AAA');
      }

      // A recorded outcome shows up for its own practice and nowhere else.
      await q("UPDATE appeals SET status = 'partial', recovered_amount = 50.00, submitted_date = now() - interval '12 days', resolved_date = now() - interval '2 days', denial_category = 'authorization' WHERE id = $1", [appealOf[PRACTICE_A]]);
      try {
        const a = await asAdminA.get('/api/disputes/outcomes');
        expect(a.body.totals).toMatchObject({
          partial: { count: 1, amount: 87.5 },
          resolved: { count: 1, amount: 87.5 },
          recovered: 50,
          notRecovered: 37.5,
          winRate: 100,
          recoveryRate: 57.1,
          avgDaysToAnswer: 10,
        });
        expect(a.body.byReason.map((r: any) => [r.key, r.recovered])).toEqual([['authorization', 50]]);
        const b = await asAdminB.get('/api/disputes/outcomes');
        expect(b.body.totals).toMatchObject({ resolved: { count: 0, amount: 0 }, recovered: 0 });
      } finally {
        await q("UPDATE appeals SET status = 'draft', recovered_amount = NULL, submitted_date = NULL, resolved_date = NULL, denial_category = NULL WHERE id = $1", [appealOf[PRACTICE_A]]);
      }

      expect((await asTherapistB.get('/api/disputes/outcomes')).status).toBe(403);
      for (const role of ['admin', 'billing']) expect((await orphans[role].get('/api/disputes/outcomes')).status, role).toBe(403);
      expect((await request(app).get('/api/disputes/outcomes')).status).toBe(401);
    });

    describe('sending an appeal', () => {
      let strayAppeal: number;
      let remitA: number;
      let remitB: number;
      const binary = (res: any, cb: any) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      };

      beforeAll(async () => {
        const { default: appealsRouter } = await import('../routes/appeals');
        const { requireFinancialRole } = await import('../middleware/financial-access');
        app.use('/api/appeals', requireFinancialRole);
        app.use('/api', appealsRouter);

        strayAppeal = (await q('SELECT id FROM appeals WHERE practice_id = $1 AND claim_id = $2', [PRACTICE_A, claimOf[PRACTICE_B][0]]))[0].id;
        await q("UPDATE appeals SET appeal_letter = 'Letter TAG-' || practice_id WHERE claim_id = ANY($1)", [[claimOf[PRACTICE_A][0], claimOf[PRACTICE_B][0]]]);
        const remit = async (practiceId: number, payer: string) =>
          (await q(
            "INSERT INTO remittance_advice (practice_id, received_date, payer_name, check_number, total_payment_amount) VALUES ($1, '2026-11-16', $2, $3, 0) RETURNING id",
            [practiceId, payer, `EFT-${payer}`],
          ))[0].id as number;
        remitA = await remit(PRACTICE_A, 'PAYER-OWN');
        remitB = await remit(PRACTICE_B, 'PAYER-OTHER');
        // Practice A's claim on its own remittance, and (a row that should
        // never exist) the same claim on practice B's remittance.
        for (const [remittanceId, cpt] of [[remitA, 'OWN01'], [remitB, 'OTH01']] as const) {
          await q(
            `INSERT INTO remittance_line_items (remittance_id, claim_id, patient_name, cpt_code, charged_amount, paid_amount, claim_status_code, status, adjustment_reason_codes)
             VALUES ($1, $2, 'Fake patient', $3, 100, 0, '4', 'matched', '[{"code":"CO-50","description":"Not medically necessary"}]'::jsonb)`,
            [remittanceId, claimOf[PRACTICE_A][0], cpt],
          );
        }
      }, 60_000);

      afterAll(async () => {
        await q('DELETE FROM remittance_line_items WHERE remittance_id = ANY($1)', [[remitA, remitB]]);
        await q('DELETE FROM remittance_advice WHERE id = ANY($1)', [[remitA, remitB]]);
        await q("DELETE FROM claim_follow_ups WHERE follow_up_type = 'appeal_response' AND practice_id = ANY($1)", [[PRACTICE_A, PRACTICE_B]]);
        await q("DELETE FROM claim_events WHERE event_type = 'appeal_submitted' AND practice_id = ANY($1)", [[PRACTICE_A, PRACTICE_B]]);
        await q("UPDATE appeals SET status = 'draft', submitted_date = NULL WHERE id = ANY($1)", [[appealOf[PRACTICE_A], appealOf[PRACTICE_B]]]);
      });

      it("the packet carries the practice's own remittance lines and no other practice's", async () => {
        const { loadAppealPacket } = await import('../services/appealPacketService');
        const own = (await q('SELECT * FROM appeals WHERE id = $1', [appealOf[PRACTICE_A]]))[0];
        const appeal = { id: own.id, claimId: own.claim_id, practiceId: own.practice_id, appealLevel: own.appeal_level, appealLetter: own.appeal_letter, readinessIssues: own.readiness_issues, deadlineDate: own.deadline_date };
        const content = await loadAppealPacket(PRACTICE_A, appeal, '2026-12-05');
        expect(content).not.toBeNull();
        expect(content!.remittanceLines.map((l) => [l.payerName, l.cptCode])).toEqual([['PAYER-OWN', 'OWN01']]);
        expect(content!.remittanceLines[0]).toMatchObject({ claimStatus: '4 (Denied)', reasonCodes: ['CO-50: Not medically necessary'], checkNumber: 'EFT-PAYER-OWN' });
        expect(content!.claim.patientName).toBe('Fake TAG-AAA patient');

        // The same appeal read as another practice, and an appeal row that
        // points at another practice's claim: nothing.
        expect(await loadAppealPacket(PRACTICE_B, appeal, '2026-12-05')).toBeNull();
        expect(await loadAppealPacket(PRACTICE_A, { ...appeal, id: strayAppeal, claimId: claimOf[PRACTICE_B][0] }, '2026-12-05')).toBeNull();
      });

      it("downloads the caller's own packet and refuses anyone else's", async () => {
        const own = await asAdminA.get(`/api/appeals/${appealOf[PRACTICE_A]}/packet.pdf`).buffer(true).parse(binary);
        expect(own.status).toBe(200);
        expect(own.headers['content-type']).toBe('application/pdf');
        expect(own.headers['cache-control']).toBe('no-store');
        expect((own.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

        for (const [agent, id, who] of [
          [asAdminA, appealOf[PRACTICE_B], "another practice's appeal"],
          [asAdminA, strayAppeal, "an appeal on another practice's claim"],
          [asAdminB, appealOf[PRACTICE_A], 'the other way round'],
        ] as const) {
          const res = await agent.get(`/api/appeals/${id}/packet.pdf`);
          expect(res.status, who).toBe(404);
          expect(res.headers['content-type'], who).toMatch(/json/);
          expect(res.text, who).not.toContain('TAG-');
        }
        expect((await asTherapistB.get(`/api/appeals/${appealOf[PRACTICE_B]}/packet.pdf`)).status).toBe(403);
        expect((await request(app).get(`/api/appeals/${appealOf[PRACTICE_A]}/packet.pdf`)).status).toBe(401);
      });

      it('records how it was sent for the caller only, opens one follow-up task, and shows it in the queue', async () => {
        const sent = { method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-TAG-AAA', sentTo: '800-555-0100' };
        const state = async () => ({
          events: (await q("SELECT practice_id, claim_id FROM claim_events WHERE event_type = 'appeal_submitted' ORDER BY id")).map((r: any) => [r.practice_id, r.claim_id]),
          tasks: (await q("SELECT practice_id, claim_id, status FROM claim_follow_ups WHERE follow_up_type = 'appeal_response' ORDER BY id")).map((r: any) => [r.practice_id, r.claim_id, r.status]),
          statuses: (await q('SELECT id, status FROM appeals WHERE id = ANY($1) ORDER BY id', [[appealOf[PRACTICE_A], appealOf[PRACTICE_B]]])).map((r: any) => r.status),
        });
        const before = await state();
        expect(before).toEqual({ events: [], tasks: [], statuses: ['draft', 'draft'] });

        // Another practice cannot record a sending on this appeal.
        const wrong = await asAdminB.post(`/api/appeals/${appealOf[PRACTICE_A]}/submit`).send(sent);
        expect(wrong.status).toBe(404);
        expect(await state()).toEqual(before);

        const res = await asAdminA.post(`/api/appeals/${appealOf[PRACTICE_A]}/submit`).send(sent);
        expect(res.status).toBe(200);
        expect(res.body.followUp).toMatchObject({ dueDate: '2027-01-02', created: true, error: null });
        expect(await state()).toEqual({
          events: [[PRACTICE_A, claimOf[PRACTICE_A][0]]],
          tasks: [[PRACTICE_A, claimOf[PRACTICE_A][0], 'pending']],
          statuses: ['submitted', 'draft'],
        });
        const stored = (await q("SELECT metadata, summary FROM claim_events WHERE event_type = 'appeal_submitted'"))[0];
        expect(stored.metadata.submission).toEqual({ method: 'fax', sentDate: '2026-12-03', confirmationNumber: 'FX-TAG-AAA', sentTo: '800-555-0100', note: null });
        const task = (await q("SELECT due_date FROM claim_follow_ups WHERE follow_up_type = 'appeal_response'"))[0];
        expect(new Date(task.due_date).toISOString().slice(0, 10)).toBe('2027-01-02');

        // Sending again moves the same task; it does not open a second.
        const again = await asAdminA.post(`/api/appeals/${appealOf[PRACTICE_A]}/submit`).send({ ...sent, sentDate: '2026-12-04' });
        expect(again.body.followUp).toMatchObject({ dueDate: '2027-01-03', created: false, updated: true });
        expect((await state()).tasks).toHaveLength(1);

        // The appeal list and the dispute queue show it to its own practice only.
        const listA = await asAdminA.get('/api/appeals');
        expect((listA.body as any[]).find((a) => a.id === appealOf[PRACTICE_A]).submission).toMatchObject({ method: 'fax', sentDate: '2026-12-04', confirmationNumber: 'FX-TAG-AAA' });
        const listB = await asAdminB.get('/api/appeals');
        expect(listB.text).not.toContain('FX-TAG-AAA');
        expect((listB.body as any[]).every((a) => a.submission == null)).toBe(true);

        const queueA = await asAdminA.get('/api/disputes/queue');
        const row = (queueA.body.items as any[]).find((i) => i.appeal?.id === appealOf[PRACTICE_A]);
        expect(row.appeal.sent).toMatchObject({ method: 'fax', sentDate: '2026-12-04', confirmationNumber: 'FX-TAG-AAA', followUpBy: '2027-01-03' });
        expect(row.nextStep).toMatch(/^Appeal #\d+ was sent by fax on 2026-12-04, confirmation FX-TAG-AAA\./);
        const queueB = await asAdminB.get('/api/disputes/queue');
        expect(queueB.text).not.toContain('FX-TAG-AAA');

        // Closing the task is scoped the same way.
        const { closeAppealResponseReminders } = await import('../services/appealSubmissionService');
        expect(await closeAppealResponseReminders(PRACTICE_B, claimOf[PRACTICE_A][0])).toBe(0);
        expect((await state()).tasks).toEqual([[PRACTICE_A, claimOf[PRACTICE_A][0], 'pending']]);
        expect(await closeAppealResponseReminders(PRACTICE_A, claimOf[PRACTICE_A][0])).toBe(1);
        expect((await state()).tasks).toEqual([[PRACTICE_A, claimOf[PRACTICE_A][0], 'completed']]);
      });
    });

    it('a takeback is noted on its own claim, opens one task, and shows in that practice only', async () => {
      const { applyRemittanceTakeback } = await import('../services/eraTakebackService');
      const paidClaim = (await q("SELECT id FROM claims WHERE claim_number = 'TAG-AAA-underpaid'"))[0].id as number;
      const line = {
        id: 9001, claimStatusCode: '22', paidAmount: '-95.50', chargedAmount: '150.00', cptCode: '97530',
        adjustmentReasonCodes: [{ code: 'CO-45', description: 'Charge exceeds fee schedule' }], remarkCodes: [],
      } as any;
      const opts = { remittanceId: 7001, payerName: 'Fake payer', checkNumber: 'EFT-1', remittanceDate: '2026-12-01' };
      const countsFor = async (claimId: number) => ({
        notes: Number((await q("SELECT count(*)::int AS n FROM claim_events WHERE claim_id = $1 AND metadata ? 'takeback'", [claimId]))[0].n),
        tasks: Number((await q("SELECT count(*)::int AS n FROM claim_follow_ups WHERE claim_id = $1 AND follow_up_type = 'takeback_review'", [claimId]))[0].n),
      });

      try {
        // Another practice's id with this claim writes nothing.
        const wrong = await applyRemittanceTakeback(PRACTICE_B, paidClaim, line, opts);
        expect(wrong).toMatchObject({ skippedReason: 'claim_not_found', noteRecorded: false, followUpCreated: false });
        expect(await countsFor(paidClaim)).toEqual({ notes: 0, tasks: 0 });

        const first = await applyRemittanceTakeback(PRACTICE_A, paidClaim, line, opts);
        expect(first).toMatchObject({ amount: 95.5, noteRecorded: true, alreadyRecorded: false, followUpCreated: true });
        expect(first.error).toBeUndefined();
        // Running the same line again adds nothing.
        const again = await applyRemittanceTakeback(PRACTICE_A, paidClaim, line, opts);
        expect(again).toMatchObject({ noteRecorded: false, alreadyRecorded: true, followUpCreated: false });
        expect(await countsFor(paidClaim)).toEqual({ notes: 1, tasks: 1 });

        const stored = (await q("SELECT practice_id, event_type, summary, metadata FROM claim_events WHERE claim_id = $1 AND metadata ? 'takeback'", [paidClaim]))[0];
        expect(stored).toMatchObject({ practice_id: PRACTICE_A, event_type: 'note_added' });
        expect(stored.summary).toBe('Takeback: Fake payer on 2026-12-01 (check/EFT EFT-1) reversed $95.50 on line 97530. Reason: CO-45: Charge exceeds fee schedule');
        expect(stored.metadata.takeback).toEqual({ amount: 95.5, remittanceId: 7001, remittanceLineItemId: 9001, date: '2026-12-01', codes: ['CO-45'] });
        const task = (await q("SELECT practice_id, status, priority FROM claim_follow_ups WHERE claim_id = $1 AND follow_up_type = 'takeback_review'", [paidClaim]))[0];
        expect(task).toEqual({ practice_id: PRACTICE_A, status: 'pending', priority: 'high' });
        // The claim itself is left as it was: no status change, no money moved.
        expect((await q('SELECT status, paid_amount FROM claims WHERE id = $1', [paidClaim]))[0]).toMatchObject({ status: 'paid', paid_amount: '95.50' });

        const a = await asAdminA.get('/api/disputes/queue');
        expectOnlyOwn(a, PRACTICE_A, 'queue with a takeback');
        const row = (a.body.items as any[]).find((i) => i.kind === 'takeback');
        expect(row).toMatchObject({
          claimId: paidClaim,
          claimNumber: 'TAG-AAA-underpaid',
          amount: 95.5,
          amountBasis: 'taken_back',
          verdict: { verdict: 'takeback', label: 'Takeback', codes: ['CO-45'] },
          deadline: null,
          likelyNotDispute: false,
        });
        expect(row.nextStep).toMatch(/^The payer reversed \$95\.50 on 2026-12-01\./);
        expect(a.body.summary.byKind.takeback).toEqual({ count: 1, amount: 95.5 });
        // The underpayment row on the same claim is still there, with its own figure.
        expect((a.body.items as any[]).find((i) => i.kind === 'underpayment')).toMatchObject({ claimId: paidClaim, amount: 24.5 });

        const b = await asAdminB.get('/api/disputes/queue');
        expect((b.body.items as any[]).some((i) => i.kind === 'takeback')).toBe(false);
        expect(b.body.summary.byKind.takeback).toEqual({ count: 0, amount: 0 });
      } finally {
        await q('DELETE FROM claim_events WHERE claim_id = $1', [paidClaim]);
        await q("DELETE FROM claim_follow_ups WHERE claim_id = $1 AND follow_up_type = 'takeback_review'", [paidClaim]);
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
});
