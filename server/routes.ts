import * as Sentry from "@sentry/node";
import express from "express";
import type { Express } from "express";
import { createServer, type Server } from "http";
import { setupAuth } from "./replitAuth";
import { storage } from "./storage";
import insuranceAuthorizationRoutes from "./routes/insuranceAuthorizationRoutes";
import insuranceDataRoutes from "./routes/insuranceDataRoutes";
import {
  authRouter, analyticsRouter, soapNotesRouter, soapDraftsRouter, patientsRouter, claimsRouter, claimTriageRouter, claimContractualBillRouter,
  appointmentsRouter, payerContractsRouter, remittanceRouter, ssoRouter,
  treatmentPlansRouter, evaluationsRouter, locationsRouter, aiInsightsRouter, customReportsRouter, cannedReportsRouter,
  exportRouter, expensesRouter, onboardingRouter, practicesRouter, billingRouter, telehealthRouter,
  messagesRouter, surveysRouter, waitlistRouter, appealsRouter, adminRouter, claimStatusReaperRouter, costDashboardRouter,
  reviewsRouter, publicPortalRouter, patientIntakeRouter,
  aiAssistantRouter, aiAppealDebugRouter,
  aiRouter, insuranceRouter, bookingRouter, clinicalRouter, pdms2Router, progressNotesRouter, referralsRouter,
  paymentsRouter, notificationsRouter, sessionsRouter, webhooksRouter, sesNotificationsRouter,
  reconciliationRouter, plaidWebhookRouter, supportRouter,
  documentsRouter, followUpsRouter, revenueAtRiskRouter, schedulingRouter, eligibilityRouter, payerIntelRouter,
  practiceAnalyticsRouter, auditReportsRouter, timeTrackingRouter,
  superbillsRouter,
  intakeFormsRouter,
  paymentPostingsRouter,
  feeSchedulesRouter,
  treatmentAuthorizationsRouter,
  patientStatementsRouter,
  benchmarkingRouter,
  dataImportRouter,
  dailyReportRouter,
  billingTasksRouter,
  billingDocumentsRouter,
  claimCorrectionsRouter,
  mcpApiKeysRouter,
  investorMetricsRouter,
  billingEngineRouter,
  mcpTransportRouter,
  getMcpAuthRouter,
  mcpOAuthProvider,
  contactRouter,
  credentialingRouter,
  payerCrosswalkRouter,
  payerEnrollmentsRouter,
  soapInterventionTemplatesRouter,
  maintenanceWindowsRouter,
  notificationTemplatesRouter,
  stediReadinessRouter,
  providerProfileRouter,
  payerMappingRouter,
  enrollmentOpsRouter,
} from "./routes/index";
import { auditMiddleware } from "./middleware/auditMiddleware";
import { conditionalMfaRequired, conditionalRequireMfaSetup } from "./middleware/mfa-required";
import { mfaSetupRequired } from "./middleware/mfa-setup-required";
import { demoKeptAccountBoundary } from "./services/demoKeptSession";
import { requireFinancialRole } from "./middleware/financial-access";
import { authLimiter } from "./middleware/rate-limiter";
import { mcpOAuthCallbackLimiter } from "./middleware/mcpRateLimits";
import { errorLogData } from "./services/demoSafeLogging";
import logger from "./services/logger";
import { cache } from "./services/cacheService";
import { getRedisClient, isRedisReady } from "./services/redisClient";
import { environmentLabel, isDemoEnvironment } from "./services/demoEnvironment";
import { createRuntimeDemoTrafficGate, demoTrafficGateMiddleware } from "./services/demoTrafficGate";
import { registerPatientRightsRoutes } from "./routes/patientRightsRoutes";
import { registerBaaRoutes } from "./routes/baaRoutes";
import { registerBreachNotificationRoutes } from "./routes/breachNotificationRoutes";
import { registerComplianceRoutes } from "./routes/compliance";
import { registerBreachManagementRoutes } from "./routes/breach-management";

/**
 * Register all API routes for the application.
 */
export async function registerRoutes(app: Express): Promise<Server> {
  // Demo environment only (a pass-through everywhere else): traffic is open
  // only while the database records a finished migration for this very build.
  const demoTraffic = createRuntimeDemoTrafficGate();
  app.use('/api', demoTrafficGateMiddleware(demoTraffic));

  // Health check endpoint (no auth required for monitoring)
  // Ultra-light release probe for the client's new-version nudge. Unlike
  // /api/health it touches nothing (no DB/redis pings), so every open tab can
  // poll it cheaply. The SHA is already public via /api/health.
  app.get('/api/release', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
    // `demo` drives the demo banner in the browser. It is read from this
    // process's own switch at request time, so one image serves both environments.
    res.json({ release: process.env.RELEASE_SHA || 'unknown', demo: isDemoEnvironment() });
  });

  // Data-presence health: catches "the route works but the table is empty".
  //
  // 2026-08-26: the ICD-10 catalog was empty in production (full seeding only
  // ever ran against a virgin database), so the diagnosis picker rendered
  // empty during a live billing session — and every prior smoke check passed,
  // because a 200 with [] looks healthy. This endpoint asserts the DATA the
  // UI cannot function without. Unauthenticated by design so the deploy
  // pipeline can call it: it exposes catalog COUNTS and config booleans only —
  // never practice or patient data.
  app.get('/api/health/data', async (_req, res) => {
    const checks: Record<string, { ok: boolean; count?: number; error?: string }> = {};

    const countCheck = async (name: string, fn: () => Promise<number>, min: number) => {
      try {
        const count = await fn();
        checks[name] = { ok: count >= min, count };
      } catch (err: any) {
        checks[name] = { ok: false, error: 'query_failed' };
      }
    };

    await countCheck('icd10Catalog', async () => (await storage.getIcd10Codes()).length, 1);
    await countCheck('cptCatalog', async () => (await storage.getCptCodes()).length, 1);

    // Claim submission needs a clearinghouse key; a booted app without one
    // submits nothing and says so nowhere else.
    const { isStediConfigured } = await import('./services/stediService');
    checks.stediConfigured = { ok: isStediConfigured() };

    const ok = Object.values(checks).every((c) => c.ok);
    res.status(ok ? 200 : 503).json({ ok, checks });
  });

  app.get('/api/health', async (req, res) => {
    const startTime = Date.now();
    const checks: Record<string, { status: string; latency?: number }> = {};

    try {
      const dbStart = Date.now();
      await storage.getAllPracticeIds();
      checks.database = { status: 'healthy', latency: Date.now() - dbStart };
    } catch (error) {
      checks.database = { status: 'unhealthy' };
    }

    // Check Redis connectivity
    const redisClient = getRedisClient();
    if (redisClient === null) {
      // Redis not configured - this is acceptable (falls back to in-memory)
      checks.redis = { status: 'not_configured' };
      checks.rateLimiting = { status: 'per_instance' };
    } else if (isRedisReady()) {
      // Redis is connected and ready - measure latency with PING
      try {
        const redisStart = Date.now();
        await redisClient.ping();
        checks.redis = { status: 'healthy', latency: Date.now() - redisStart };
        checks.rateLimiting = { status: 'distributed' };
      } catch (error) {
        // PING failed even though isRedisReady was true
        checks.redis = { status: 'unhealthy' };
        checks.rateLimiting = { status: 'per_instance' };
      }
    } else {
      // Redis is configured but not ready (connection failed or lost)
      checks.redis = { status: 'unhealthy' };
      checks.rateLimiting = { status: 'per_instance' };
    }

    checks.server = { status: 'healthy' };

    // Health check is degraded if any critical service (database, redis when configured) is unhealthy
    const allHealthy = Object.values(checks).every(c =>
      c.status === 'healthy' || c.status === 'not_configured' || c.status === 'distributed' || c.status === 'per_instance'
    );

    // Demo environment only: a task whose build has no finished migration on
    // record is not healthy, whatever else it can reach.
    const demoTrafficState = isDemoEnvironment() ? await demoTraffic.state() : undefined;
    const trafficOpen = demoTrafficState !== 'closed';

    res.status(allHealthy && trafficOpen ? 200 : 503).json({
      status: allHealthy && trafficOpen ? 'healthy' : 'degraded',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      release: process.env.RELEASE_SHA || 'unknown',
      environment: environmentLabel(),
      demo: isDemoEnvironment(),
      ...(demoTrafficState ? { demoTraffic: demoTrafficState } : {}),
      checks,
      responseTime: Date.now() - startTime
    });
  });

  // Auth middleware
  await setupAuth(app);

  // Set Sentry user context after authentication (ID only — no PHI)
  app.use((req, _res, next) => {
    const user = (req as any).user;
    if (user?.id) {
      Sentry.setUser({ id: String(user.id) });
    }
    next();
  });

  // HIPAA audit middleware
  app.use('/api', auditMiddleware);

  // Dedicated demo environment only (a pass-through everywhere else): a demo
  // sign-in account goes no further unless its session came from the gated
  // demo sign-in and is still usable. Ahead of the second-factor gates, so
  // their demo-practice exemption is never the only thing standing there.
  app.use('/api', demoKeptAccountBoundary);

  // HIPAA MFA enforcement: setup check (production only) -> existing setup check -> session verification
  app.use('/api', mfaSetupRequired);
  app.use('/api', conditionalRequireMfaSetup);
  app.use('/api', conditionalMfaRequired);

  // Register HIPAA compliance routes
  registerPatientRightsRoutes(app);
  registerBaaRoutes(app);
  registerBreachNotificationRoutes(app);
  registerBreachManagementRoutes(app);
  registerComplianceRoutes(app);

  // ==================== MODULAR ROUTERS ====================

  // ---- Role gate: practice financials are admin/billing only ----
  // Therapist-role users must not see what the practice bills per CPT code /
  // session: fee schedules, contracted rates, claim charges, ERAs, revenue.
  // Gating happens here at the prefix so every route under these paths is
  // covered no matter which router serves it. The matching client-side change
  // hides the same surfaces from the nav for therapist users; this is the
  // enforcement layer. MCP + Blanche tools use the storage layer directly and
  // bypass these HTTP routes, so they are unaffected.
  app.use('/api/claims', requireFinancialRole);
  app.use('/api/fee-schedules', requireFinancialRole);
  app.use('/api/payer-contracts', requireFinancialRole);
  app.use('/api/remittance', requireFinancialRole);
  app.use('/api/reconciliation', requireFinancialRole);
  app.use('/api/revenue-at-risk', requireFinancialRole);
  app.use('/api/payment-postings', requireFinancialRole);
  app.use('/api/payer-intel', requireFinancialRole);
  app.use('/api/superbills', requireFinancialRole);
  app.use('/api/appeals', requireFinancialRole);
  app.use('/api/billing', requireFinancialRole);
  app.use('/api/payment-transactions', requireFinancialRole);
  // Enrollment identity (NPI/TIN) + payer enrollments are billing-ops
  // surfaces: admin/billing manage them, therapists never see them.
  app.use('/api/provider-profile', requireFinancialRole);
  app.use('/api/payer-enrollments', requireFinancialRole);
  // Gaps found by the GTM audit: these return cash collected, net collection
  // rate, and revenue by payer/CPT/provider — the exact data the therapist
  // gate exists to hide — but were never added to this block.
  app.use('/api/daily-report', requireFinancialRole);
  app.use('/api/practice-analytics', requireFinancialRole);
  // Gaps found by the 2026-10 role-gating audit (F1, F6-F9, F11 + expenses):
  // contracted rates, statements, billing worklists, payment plans and
  // reimbursement analysis are all practice financials, but none of these
  // prefixes were in this block.
  app.use('/api/insurance-rates', requireFinancialRole);     // F1 — fee schedule CRUD
  app.use('/api/reimbursement', requireFinancialRole);       // F11 — payer rate summaries
  app.use('/api/benchmarking', requireFinancialRole);        // F6 — revenue/collection benchmarks
  app.use('/api/patient-statements', requireFinancialRole);  // F7 — balances + dunning
  app.use('/api/billing-tasks', requireFinancialRole);       // F8 — denial/underpayment worklist
  app.use('/api/billing-documents', requireFinancialRole);   // F8 — appeal letters / fax covers
  app.use('/api/claim-corrections', requireFinancialRole);   // F8 — claim fix analysis
  app.use('/api/follow-ups', requireFinancialRole);          // F8 — claim follow-up queue
  app.use('/api/payment-plans', requireFinancialRole);       // F9 — patient payment plans
  app.use('/api/installments', requireFinancialRole);        // F9 — installment schedule/pay
  app.use('/api/payment-settings', requireFinancialRole);    // F9 — Stripe/payment config
  app.use('/api/expenses', requireFinancialRole);            // practice expenses (new route)

  // Auth routes: /api/auth/*, /api/users/*, /api/mfa/*, /api/invites/*, /api/therapists/*
  app.use('/api', authRouter);
  // Analytics routes: /api/analytics/*
  app.use('/api/analytics', analyticsRouter);
  // Practice Analytics routes: /api/practice-analytics/*
  app.use('/api/practice-analytics', practiceAnalyticsRouter);
  // Benchmarking routes: /api/benchmarking/*
  app.use('/api/benchmarking', benchmarkingRouter);
  // SOAP Notes routes: /api/soap-notes/*
  app.use('/api/soap-notes', soapNotesRouter);
  // Backward compatibility for therapy-bank
  app.use('/api', soapNotesRouter);
  // SOAP Note Drafts (autosave): /api/soap-drafts/*
  app.use('/api/soap-drafts', soapDraftsRouter);
  // Patient routes: /api/patients/*
  app.use('/api/patients', patientsRouter);
  // Denial triage on a claim: /api/claims/:id/triage. Ahead of the claims router.
  app.use('/api/claims', claimTriageRouter);
  // Opt-in: bill the patient part of a contractual adjustment (CO-45).
  app.use('/api/claims', claimContractualBillRouter);
  // Claims routes: /api/claims/*
  app.use('/api/claims', claimsRouter);
  // Appointment routes: /api/appointments/*
  app.use('/api/appointments', appointmentsRouter);
  // Payer Contracts routes: /api/payer-contracts/*
  app.use('/api/payer-contracts', payerContractsRouter);
  // Remittance (ERA/835) routes: /api/remittance/*
  app.use('/api/remittance', remittanceRouter);
  // Deposit reconciliation (Plaid three-way match): /api/reconciliation/*
  app.use('/api/reconciliation', reconciliationRouter);
  // Plaid webhook (public path, signature-verified in the handler): /api/plaid/webhook
  app.use('/api/plaid', plaidWebhookRouter);
  // Support ticket intake: /api/support/*
  app.use('/api/support', supportRouter);
  // SSO (SAML/OIDC) routes: /api/sso/*
  app.use('/api/sso', ssoRouter);
  // Treatment Plans routes (patient-scoped): /api/patients/:id/treatment-plans
  app.use('/api', treatmentPlansRouter);
  // Initial Evaluation routes: /api/patients/:id/evaluations, /api/evaluations/*
  app.use('/api', evaluationsRouter);
  // Locations routes: /api/locations/*
  app.use('/api/locations', locationsRouter);
  // AI Insights routes: /api/ai-insights/*
  app.use('/api/ai-insights', aiInsightsRouter);
  // Custom Reports routes: /api/reports/custom/*
  app.use('/api/reports/custom', customReportsRouter);
  // Canned named reports: /api/reports/days-to-note-completion, /cancellations, etc.
  // Mounted AFTER /api/reports/custom so the more specific prefix wins.
  app.use('/api/reports', cannedReportsRouter);
  // Onboarding routes: /api/onboarding/*
  app.use('/api/onboarding', onboardingRouter);
  // Data Export routes: /api/export/*
  app.use('/api/export', exportRouter);
  // Expense routes: /api/expenses/* (financial-gated above)
  app.use('/api/expenses', expensesRouter);
  // Practice management routes: /api/practices/*
  app.use('/api/practices', practicesRouter);
  // Billing routes: /api/billing/*, /api/webhooks/stripe
  app.use('/api', billingRouter);
  // Telehealth routes: /api/telehealth/*, /api/public/telehealth/*
  app.use('/api', telehealthRouter);
  // Messages routes: /api/messages/*, /api/public/messages/*
  app.use('/api', messagesRouter);
  // Survey routes: /api/surveys/*, /api/patient-portal/surveys/*
  app.use('/api/surveys', surveysRouter);
  app.use('/api', surveysRouter);
  // Waitlist routes: /api/waitlist/*
  app.use('/api', waitlistRouter);
  // Appeals routes: /api/appeals/*
  app.use('/api', appealsRouter);
  // Admin routes: /api/admin/*
  app.use('/api', adminRouter);
  // Claim status reaper admin route: /api/admin/claim-status-reaper/run
  app.use('/api', claimStatusReaperRouter);
  app.use('/api', costDashboardRouter);
  // Reviews & feedback routes: /api/reviews/*, /api/feedback/*, /api/public/feedback/*
  app.use('/api', reviewsRouter);
  // Public portal routes: /api/public/book/*, /api/public/portal/*, /api/patient-portal/*
  app.use('/api', publicPortalRouter);
  // Patient intake routes: /api/patient-portal/intake/*
  app.use('/api', patientIntakeRouter);

  // ==================== NEWLY EXTRACTED ROUTERS ====================

  // AI routes: /api/estimate-reimbursement, /api/oon-predict/*, /api/ai/*, /api/voice/*, /api/tts/*, /api/session-recorder/*
  app.use('/api', aiRouter);
  // AI Assistant chat routes: /api/ai/assistant, /api/ai/assistant/status
  app.use('/api/ai', aiAssistantRouter);
  // AI debug routes (admin only): /api/ai/appeal-prompt-preview/:claimId
  app.use('/api/ai', aiAppealDebugRouter);
  // Insurance routes: /api/insurances, /api/insurance-rates/*, /api/insurance/*, /api/eligibility-alerts/*,
  //   /api/patients/:id/plan-documents/*, /api/patients/:id/plan-benefits/*, /api/reimbursement/*,
  //   /api/cost-estimate/*, /api/patient-consents/*
  app.use('/api', insuranceRouter);
  // Booking routes: /api/booking/*, /api/appointment-requests/*
  app.use('/api', bookingRouter);
  // Clinical routes: /api/treatment-plans/*, /api/goals/*, /api/objectives/*, /api/interventions/*,
  //   /api/outcome-measures/*, /api/assessment-schedules/*, /api/patients/:id/progress-notes/*
  app.use('/api', clinicalRouter);
  // PDMS-2 structured scoring routes: /api/pdms2-assessments/*
  app.use('/api', pdms2Router);
  // Progress Notes routes: /api/progress-notes/*
  app.use('/api', progressNotesRouter);
  // Referral routes: /api/referral-sources/*, /api/referrals/*
  app.use('/api', referralsRouter);
  // Payment routes: /api/payment-settings, /api/payment-methods/*, /api/payment-transactions/*,
  //   /api/payment-plans/*, /api/installments/*
  app.use('/api', paymentsRouter);
  // Notification routes: /api/reminders/*, /api/reports/denied-claims*, /api/reports/email-settings,
  //   /api/reports/send-*, /api/reports/weekly-cancellation
  app.use('/api', notificationsRouter);
  // Session routes: /api/cpt-codes, /api/exercise-bank/*, /api/sessions/*, /api/superbills,
  //   /api/users/:id/supervisees, /api/users/:id/supervision
  app.use('/api', sessionsRouter);
  // Webhook routes: /api/webhooks
  app.use('/api', webhooksRouter);
  // SES bounce/complaint notifications (via SNS): /api/webhooks/ses-notifications
  app.use('/api/webhooks', sesNotificationsRouter);
  // Document management routes: /api/documents
  app.use('/api/documents', documentsRouter);
  // Claim Follow-Up routes: /api/follow-ups/*
  app.use('/api/follow-ups', followUpsRouter);
  // Revenue at Risk dashboard routes: /api/revenue-at-risk/*
  app.use('/api/revenue-at-risk', revenueAtRiskRouter);
  // Scheduling insights routes: /api/scheduling/*
  app.use('/api/scheduling', schedulingRouter);
  // Time Tracking routes: /api/time-tracking/*
  app.use('/api/time-tracking', timeTrackingRouter);
  // Eligibility batch verification routes: /api/eligibility/*
  app.use('/api/eligibility', eligibilityRouter);
  // Payer-intel (COB, Insurance Discovery): /api/payer-intel/*
  app.use('/api/payer-intel', payerIntelRouter);
  // Audit report routes: /api/audit-reports/*
  app.use('/api/audit-reports', auditReportsRouter);
  // Superbill routes: /api/superbills/*
  app.use('/api/superbills', superbillsRouter);
  // Intake Forms routes: /api/intake-forms/*
  app.use('/api/intake-forms', intakeFormsRouter);
  // Payment Postings (ERA) routes: /api/payment-postings/*
  app.use('/api/payment-postings', paymentPostingsRouter);
  // Fee Schedule routes: /api/fee-schedules/*
  app.use('/api/fee-schedules', feeSchedulesRouter);
  // Treatment Authorization routes: /api/treatment-authorizations/*
  app.use('/api/treatment-authorizations', treatmentAuthorizationsRouter);

  // Maintenance window banner routes: /api/maintenance-windows/*
  app.use('/api/maintenance-windows', maintenanceWindowsRouter);
  app.use('/api/notification-templates', notificationTemplatesRouter);
  app.use('/api/admin/stedi-readiness', stediReadinessRouter);

  // Slice C — Payer Enrollments: /api/payer-enrollments/*
  app.use('/api/payer-enrollments', payerEnrollmentsRouter);

  // Multi-practice enrollment (Phases 1-4): provider identity + ops overview
  app.use('/api/provider-profile', providerProfileRouter);
  app.use('/api/payer-mapping', payerMappingRouter);
  app.use('/api/admin/enrollment-overview', enrollmentOpsRouter);

  // SOAP intervention templates (activity picker library) — /api/soap-intervention-templates/*
  app.use('/api/soap-intervention-templates', soapInterventionTemplatesRouter);
  // Patient Statement routes: /api/patient-statements/*
  app.use('/api/patient-statements', patientStatementsRouter);
  // Data Import routes: /api/data-import/*
  app.use('/api/data-import', dataImportRouter);
  // Daily Report routes: /api/daily-report/*
  app.use('/api/daily-report', dailyReportRouter);
  // Billing Tasks (Option C): /api/billing-tasks/*, /api/billing-documents/*, /api/claim-corrections/*
  //
  // These routers are written for subpath mounts — their internal paths are
  // '/', '/summary', '/appeal-letter/:id/pdf' — but were mounted at bare
  // /api, so every URL the comment above promises 404'd (the Billing Tasks
  // page has rendered empty since the mount was written) while their '/' and
  // '/:id' routes sat shadowing unrelated /api traffic. Found by the
  // client-route-existence test the day it was written.
  app.use('/api/billing-tasks', billingTasksRouter);
  app.use('/api/billing-documents', billingDocumentsRouter);
  app.use('/api/claim-corrections', claimCorrectionsRouter);

  // Credentialing routes: /api/credentialing/*
  app.use('/api/credentialing', credentialingRouter);

  // Payer crosswalk routes: /api/admin/payer-crosswalk/*
  app.use('/api/admin/payer-crosswalk', payerCrosswalkRouter);

  // Public contact form route (no auth required — exempt from MFA)
  app.use('/api', contactRouter);

  // MCP API key management routes (admin only)
  app.use('/api/mcp-api-keys', mcpApiKeysRouter);

  // Investor metrics (admin-only): daily KPI time series
  app.use('/api/investor-metrics', investorMetricsRouter);
  // Billing engine (TherapyBill's own % -of-collections revenue): platform admin only
  app.use('/api/billing-engine', billingEngineRouter);

  // MCP OAuth 2.1 auth endpoints (mounted at root for well-known discovery + authorize/token/register)
  // These are required for Claude Desktop's "Add custom connector" flow.
  app.use(getMcpAuthRouter());

  // POST /authorize/callback — custom endpoint for the OAuth authorize page form submission.
  // Rate limited per IP (mcpOAuthCallbackLimiter): this form accepts an MCP API
  // key and sits outside the /api general limiter, so without its own limit it
  // was an unthrottled brute-force surface for API keys (CodeQL #134).
  app.post('/authorize/callback', mcpOAuthCallbackLimiter, express.json(), async (req, res) => {
    try {
      const { session_id, api_key } = req.body;
      if (!session_id || !api_key) {
        return res.status(400).json({ error: 'session_id and api_key are required' });
      }
      const result = await mcpOAuthProvider.completeAuthorization(session_id, api_key);
      if ('error' in result) {
        return res.status(400).json({ error: result.error });
      }
      return res.json({ redirect_url: result.redirectUrl });
    } catch (error) {
      logger.error('MCP OAuth callback error', errorLogData(error, { error: error instanceof Error ? error.message : String(error) }));
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // MCP streamable HTTP transport (no /api prefix — MCP clients connect directly)
  // Note: uses OAuth Bearer token auth (or direct API key Bearer token)
  app.use('/mcp', mcpTransportRouter);

  // Insurance Authorization and Data routes
  app.use('/api/insurance-authorizations', insuranceAuthorizationRoutes);
  app.use('/api', insuranceDataRoutes);

  const httpServer = createServer(app);
  return httpServer;
}
