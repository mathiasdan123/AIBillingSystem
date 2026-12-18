// Sentry must be initialized before all other imports
import * as Sentry from "@sentry/node";
import { redactSensitiveUrl, redactTransactionName } from "@shared/redactSensitiveUrl";
import { isErrorReportingEnabled } from "./services/errorReporting";

const SENTRY_RELEASE = process.env.SENTRY_RELEASE || "development";

// One answer for every use below: initialization, the rejection hook, the
// request error handler and the startup failure path. It is false in the
// demo environment even when a DSN is configured, so nothing is initialized
// and nothing is sent from there.
const errorReportingEnabled = isErrorReportingEnabled();
if (process.env.SENTRY_DSN && !errorReportingEnabled) {
  console.log("Error reporting is off in the demo environment; the configured DSN is ignored");
}

if (errorReportingEnabled) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || "development",
    release: SENTRY_RELEASE,
    tracesSampleRate: process.env.NODE_ENV === "production" ? 0.2 : 1.0,
    // HIPAA: Strip all PHI and sensitive data before sending to Sentry
    beforeSend(event: any) {
      // Strip request body, cookies, and query strings
      if (event.request) {
        delete event.request.cookies;
        delete event.request.data;
        delete event.request.query_string;
        // The URL was NOT scrubbed. Portal magic links carry the token as a
        // path segment, so a live credential to a patient's chart was being
        // shipped to a vendor outside the BAA.
        if (event.request.url) {
          event.request.url = redactSensitiveUrl(event.request.url);
        }
        if (event.request.headers) {
          delete event.request.headers.cookie;
          delete event.request.headers.authorization;
        }
      }
      if (event.transaction) {
        event.transaction = redactTransactionName(event.transaction);
      }
      // Scrub breadcrumb data (may contain PHI from fetch/XHR)
      if (event.breadcrumbs) {
        event.breadcrumbs = event.breadcrumbs.map((b: any) => ({
          ...b,
          data: undefined,
        }));
      }
      return event;
    },
    /**
     * beforeSend runs on ERROR events only. Performance traces are sampled
     * separately (tracesSampleRate above), so without this hook a fifth of
     * all portal requests carried their token straight past the scrubber.
     */
    beforeSendTransaction(event: any) {
      if (event.request?.url) {
        event.request.url = redactSensitiveUrl(event.request.url);
      }
      if (event.transaction) {
        event.transaction = redactTransactionName(event.transaction);
      }
      return event;
    },
    // Do not send default PII (IP addresses, user agent strings, etc.)
    sendDefaultPii: false,
  });
  console.log(`✓ Sentry error tracking initialized (release: ${SENTRY_RELEASE})`);
}

// Prevent unhandled promise rejections from crashing the process
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
  if (errorReportingEnabled) {
    Sentry.captureException(reason);
  }
});

import express, { type Request, Response, NextFunction } from "express";
import crypto from "crypto";
import path from "path";
import cors from "cors";
import rateLimit, { type Store } from "express-rate-limit";
import { registerRoutes } from "./routes";
import { serveStatic, log } from "./static";
import { isRenderHostedOrigin } from "./utils/renderOrigin";
import { generalRateLimitKey, generalRateLimitMax } from "./middleware/generalRateLimitKey";
import { requestTimeout } from "./middleware/requestTimeout";
import { accessLogLine, safeResponseCode } from "./utils/accessLog";
import { requestSanitizer } from "./middleware/sanitize";
import { globalErrorHandler } from "./middleware/errorHandler";
import { apiVersionMiddleware, apiVersionRewrite } from "./middleware/apiVersion";
import { seedDatabase } from "./seeds";
import { startScheduler, stopScheduler } from "./scheduler";
import { startDemoNightlyResetJob, stopDemoNightlyResetJob } from "./services/demoNightlyResetJob";
import { assertDemoDatabase, demoEnvironmentConfigProblems, isDemoEnvironment } from "./services/demoEnvironment";
import { assertDemoRuntimeDatabase } from "./services/demoRuntimeGrants";
import { baseUrlStartupWarnings, demoBaseUrlProblems, getAppBaseUrl, isAllowedDemoOrigin } from "./services/appBaseUrl";
import { initRedisClient, shutdownRedis } from "./services/redisClient";
import { RedisStore } from "rate-limit-redis";
import { bruteForceProtection } from "./middleware/rate-limiter";
import { assertProductionAiProvider } from './services/aiProvider';
import { swaggerSpec } from "./swagger";

// =============================================================================
// SECURITY: Production environment validation
// =============================================================================
const isProduction = process.env.NODE_ENV === 'production';
const isRenderDemo = !!process.env.RENDER;
// Demo mode disables the production secret-validation gate, injects an all-zeros
// PHI key, and opens CORS. Gate it so it can't coexist with real data: require
// the absence of a real PHI_ENCRYPTION_KEY. The genuine Render demo runs
// NODE_ENV=production (it's the prod image) but sets no PHI key, so it still
// boots; a stray RENDER var in an environment that DOES have a real PHI key
// (i.e. real prod) will NOT enable demo mode and keeps full safeguards.
// NOTE: we intentionally do NOT key on NODE_ENV — the demo is a production build.
const isDemoMode = isRenderDemo && !process.env.PHI_ENCRYPTION_KEY;
if (isRenderDemo && !isDemoMode) {
  console.warn('RENDER is set but a real PHI_ENCRYPTION_KEY is configured — demo mode refused, running with full production safeguards.');
}

// For Render demo, provide defaults for non-critical demo environment
if (isDemoMode && !process.env.PHI_ENCRYPTION_KEY) {
  // Demo key - only for demo with fake data, never for real PHI
  process.env.PHI_ENCRYPTION_KEY = '0'.repeat(64);
  console.warn('⚠️  Using demo PHI encryption key - NOT FOR REAL DATA');
}

if (isDemoMode && !process.env.SESSION_SECRET) {
  // Demo session secret - only for demo, generates consistent key per deployment
  process.env.SESSION_SECRET = 'demo-session-secret-' + crypto.randomBytes(32).toString('hex');
  console.warn('⚠️  Using auto-generated session secret - NOT FOR PRODUCTION DATA');
}

// The separate demo environment (DEMO_ENVIRONMENT=true): refuse to start
// unless the configuration points at the demo database and carries nothing
// that reaches outside the environment. The database itself is checked
// below, before anything is seeded or served.
const isDemoEnv = isDemoEnvironment();
if (isDemoEnv) {
  // Address settings are checked with the rest: the demo environment builds
  // every link from APP_URL and accepts browser requests from that origin only.
  const demoProblems = Array.from(new Set([...demoEnvironmentConfigProblems(), ...demoBaseUrlProblems()]));
  if (demoProblems.length > 0) {
    console.error('FATAL: demo environment configuration refused:');
    demoProblems.forEach(problem => console.error(`  - ${problem}`));
    process.exit(1);
  }
  console.log('✓ Demo environment configuration checks passed');
} else if (isProduction) {
  // Outside the demo environment the address settings never stop a start.
  // Until APP_URL is configured, each link keeps its previous fallback.
  baseUrlStartupWarnings().forEach(warning => console.warn(`⚠️  ${warning}`));
}

if (isProduction && !isDemoMode) {
  const requiredEnvVars = [
    'DATABASE_URL',
    'SESSION_SECRET',
    'PHI_ENCRYPTION_KEY',
    'ALLOWED_ORIGINS',
    // Error reporting is required in production; the demo environment
    // runs without it.
    ...(isDemoEnv ? [] : ['SENTRY_DSN']),
  ];

  const missingVars = requiredEnvVars.filter(v => !process.env[v]);
  if (missingVars.length > 0) {
    console.error('FATAL: Missing required environment variables for production:');
    missingVars.forEach(v => console.error(`  - ${v}`));
    process.exit(1);
  }

  // Validate PHI encryption key format (should be 64 hex chars for 32-byte key)
  const phiKey = process.env.PHI_ENCRYPTION_KEY!;
  if (phiKey.length !== 64 || !/^[0-9a-fA-F]+$/.test(phiKey)) {
    console.error('FATAL: PHI_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)');
    console.error('Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
    process.exit(1);
  }

  // Validate session secret is strong enough
  if (process.env.SESSION_SECRET!.length < 32) {
    console.error('FATAL: SESSION_SECRET must be at least 32 characters');
    process.exit(1);
  }

  // Production requires AI_PROVIDER=bedrock; anything else (unset included)
  // stops the task here. The demo deployment is exempt with the rest of this
  // block (isDemoMode above).
  try {
    assertProductionAiProvider();
  } catch (error) {
    console.error(`FATAL: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  // Warn if Redis is not configured — rate limiting will be per-instance only
  if (!process.env.REDIS_URL) {
    console.warn('⚠️  REDIS_URL not set: rate limiting is per-instance (not distributed across ECS tasks)');
    console.warn('   Each ECS task will have independent rate limit counters.');
    console.warn('   Set REDIS_URL to enable distributed rate limiting.');
  }

  console.log('✓ Production security checks passed');
}

const app = express();
// Do not name the framework in every response.
app.disable('x-powered-by');

// Request ID middleware for distributed tracing
app.use((req: Request, res: Response, next: NextFunction) => {
  // Use existing request ID from header (for distributed systems) or generate new one
  const requestId = (req.headers['x-request-id'] as string) || crypto.randomBytes(16).toString('hex');
  (req as any).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
});

// Security: CORS configuration
const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',') || [];
const isDev = process.env.NODE_ENV === 'development';

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (like mobile apps or curl)
    if (!origin) return callback(null, true);

    // Demo environment: its own configured address and nothing else. None of
    // the rules below apply there, including the production domain.
    if (isDemoEnv) {
      if (isAllowedDemoOrigin(origin)) return callback(null, true);
      console.warn('CORS: denied disallowed origin in the demo environment');
      return callback(null, false);
    }

    // In development, allow localhost
    if (isDev && (origin.includes('localhost') || origin.includes('127.0.0.1'))) {
      return callback(null, true);
    }

    // Allow Render domains (same-origin requests from deployed app)
    if (isRenderDemo && isRenderHostedOrigin(origin)) {
      return callback(null, true);
    }

    // Allow the production domain
    if (origin === 'https://app.therapybillai.com') {
      return callback(null, true);
    }

    // In production, check against allowed origins
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    // If no explicit origins set and we're in demo mode, allow
    if (isDemoMode && allowedOrigins.length === 0) {
      return callback(null, true);
    }

    // Deny gracefully: withhold the CORS headers (so the browser blocks the
    // cross-origin read) but do NOT throw. Throwing turned a routine
    // disallowed-origin — almost always a bot/scanner sending a spoofed Origin
    // to a probe path like /Student/ — into a 500 + a *fatal* Sentry event
    // (was the top project issue). Security is unchanged: protected routes
    // still require auth, and SameSite=Strict session cookies are never sent
    // cross-site. Logged at warn so a genuinely mis-set legit origin stays
    // visible without polluting Sentry.
    console.warn(`CORS: denied disallowed origin: ${origin}`);
    callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
  exposedHeaders: ['X-API-Version', 'X-API-Deprecation', 'X-API-Sunset', 'X-Request-Id'],
}));

// Security: HTTPS enforcement in production
if (isProduction) {
  // HSTS header - tell browsers to only use HTTPS for 1 year
  app.use((req, res, next) => {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    next();
  });

  // Redirect HTTP to HTTPS (when behind a proxy that sets x-forwarded-proto)
  app.use((req, res, next) => {
    if (req.headers['x-forwarded-proto'] === 'http') {
      // Demo environment: redirect to the configured address, not to
      // whatever host the request names.
      if (isDemoEnv) {
        return res.redirect(301, `${getAppBaseUrl()}${req.url}`);
      }
      return res.redirect(301, `https://${req.headers.host}${req.url}`);
    }
    next();
  });
}

// Security: Additional headers
app.use((req, res, next) => {
  // Prevent clickjacking
  res.setHeader('X-Frame-Options', 'DENY');
  // Prevent MIME type sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Disable legacy XSS filter — CSP is the modern replacement
  res.setHeader('X-XSS-Protection', '0');
  // Referrer policy for PHI protection
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Permissions-Policy: disable unused APIs; allow camera/mic for telehealth
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
  // Cross-Origin isolation headers
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  // Content Security Policy - prevents XSS and data injection attacks
  // Note: 'unsafe-inline' for styles needed for some UI libraries; review for stricter CSP
  const cspDirectives: string[] = [];
  if (isDemoMode) {
    // Demo mode: permissive CSP for easier testing
    cspDirectives.push(
      "default-src 'self' https: wss:",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:",
      "style-src 'self' 'unsafe-inline' https:",
      "font-src 'self' https: data:",
      "img-src 'self' data: https: blob:",
      "connect-src 'self' https: wss:",
      "frame-src 'self' https:",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "object-src 'none'",
      "base-uri 'self'",
    );
  } else {
    cspDirectives.push(
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://js.stripe.com https://cdn.plaid.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: https: blob:",
      // The demo environment reports no errors, so its pages are not allowed
      // to reach the error tracker at all.
      isDemoEnv
        ? "connect-src 'self' https://api.stripe.com https://api.openai.com wss:"
        : "connect-src 'self' https://api.stripe.com https://api.openai.com https://*.ingest.sentry.io wss:",
      "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://cdn.plaid.com",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    );
  }

  // In development, use report-only CSP so it doesn't block during dev
  const cspHeaderName = isDev
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy';
  res.setHeader(cspHeaderName, cspDirectives.join('; '));

  next();
});

// Security: Rate limiting (configurable via environment variables)
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000'); // 15 minutes default
const RATE_LIMIT_MAX_GENERAL = parseInt(process.env.RATE_LIMIT_MAX_GENERAL || '1000');
// Per-browser-session cap for the general limiter (see middleware/
// generalRateLimitKey.ts). 4,000 per 15 minutes is ~270 requests a minute:
// far above anything a person produces by hand (a dashboard load is ~15
// API calls), while the per-IP cap above still bounds anonymous traffic.
const RATE_LIMIT_MAX_GENERAL_SESSION = parseInt(process.env.RATE_LIMIT_MAX_GENERAL_SESSION || '4000');
const RATE_LIMIT_MAX_AUTH = parseInt(process.env.RATE_LIMIT_MAX_AUTH || '20');
const RATE_LIMIT_MAX_API = parseInt(process.env.RATE_LIMIT_MAX_API || '100');
const API_RATE_LIMIT_WINDOW_MS = parseInt(process.env.API_RATE_LIMIT_WINDOW_MS || '60000'); // 1 minute default

// Initialize Redis-backed rate limit stores if REDIS_URL is configured.
// Each limiter needs its own RedisStore instance (express-rate-limit requirement).
// Falls back to the default in-memory store when Redis is unavailable.
const redisClient = initRedisClient();
let useRedis = false;

function makeRedisStore(prefix: string): Store | undefined {
  if (!redisClient) return undefined;
  try {
    return new RedisStore({
      sendCommand: (...args: string[]) =>
        redisClient.call(args[0], ...args.slice(1)) as any,
      prefix,
    });
  } catch {
    return undefined;
  }
}

if (redisClient) {
  useRedis = true;
  console.log('✓ Redis-backed rate limiting enabled (distributed)');
} else {
  console.log('ℹ  Using in-memory rate limiting (set REDIS_URL for distributed rate limiting)');
}

// passOnStoreError: a Redis store failure must never fail the request.
// During the 2026-10-01 ElastiCache service update, the node briefly went
// read-only and rate-limit-redis's Lua script threw READONLY — which, with
// the default fail-closed behavior, 500'd live requests (Sentry a244cb79).
// Every other Redis consumer here degrades to in-memory; these now match
// (fail-open for the window of an outage, logged by express-rate-limit).
// Auth brute-force still has its own backstop: bruteForceProtection keeps
// an in-memory counter independent of these limiters.
const generalLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  // Keyed per browser session when the request carries a valid signed
  // session cookie, per IP otherwise; the cap follows the key. Before
  // 2026-11-06 this was one 1,000-request bucket per IP for every request
  // on the site, which an office of five behind one router shared, and
  // which a reviewer walking the pages exhausted in minutes.
  keyGenerator: generalRateLimitKey,
  limit: (req) => generalRateLimitMax(req, { perIp: RATE_LIMIT_MAX_GENERAL, perSession: RATE_LIMIT_MAX_GENERAL_SESSION }),
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: true,
  ...(useRedis ? { store: makeRedisStore('rl:gen:') } : {}),
});

const authLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX_AUTH,
  message: { error: 'Too many authentication attempts, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: true,
  ...(useRedis ? { store: makeRedisStore('rl:auth:') } : {}),
});

const apiLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX_API,
  message: { error: 'Too many API requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: true,
  ...(useRedis ? { store: makeRedisStore('rl:api:') } : {}),
});

// Apply rate limiters
// Brute force protection runs first: detects distributed attacks, adds delay in siege mode
app.use('/api/login', bruteForceProtection, authLimiter);
app.use('/api/mfa', bruteForceProtection, authLimiter);
app.use('/api/patient-portal/request-login', bruteForceProtection, authLimiter);
app.use('/api/oon-predict', apiLimiter);
app.use('/api/ai', apiLimiter);
app.use('/api/public/book', apiLimiter);
// API only: page loads and static assets no longer count against the budget.
app.use('/api', generalLimiter);

// Stripe webhook needs raw body for signature verification - must be before JSON parser
app.use('/api/webhooks/stripe', express.raw({ type: 'application/json' }));

// Plaid webhook needs raw body for signature verification - must be before JSON parser
app.use('/api/plaid/webhook', express.raw({ type: 'application/json' }));

// SNS delivers SES bounce/complaint notifications as text/plain (not
// application/json, despite the body being JSON) - raw body needed here
// too so the route can JSON.parse it itself after signature verification.
app.use('/api/webhooks/ses-notifications', express.raw({ type: ['text/plain', 'application/json'] }));

// Body parsing with size limits (for all other routes)
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: false, limit: '10mb' }));

// Request sanitization: strip null bytes, truncate oversized fields
app.use(requestSanitizer());

// Request timeout middleware (skips multipart/file uploads)
app.use(requestTimeout());

// API versioning: extract version from URL prefix or Accept header, set response headers
app.use(apiVersionMiddleware);
// API versioning: rewrite /api/v1/... URLs to /api/... so existing routers handle both
app.use(apiVersionRewrite);

// Never let API responses (likely PHI) be cached — by browsers, proxies, or
// anything in between. Set on every /api/* response before the route handlers
// run, so individual handlers can still override if they really need to (e.g.
// a future public CPT code lookup endpoint).
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  /**
   * Request logging. Method, path, status, duration — and deliberately NOT
   * the response body.
   *
   * Every /api JSON body used to be stringified into this line. On a HIPAA
   * system that writes patient names, emails and diagnoses into the
   * application log, and worse: GET /api/patient-portal/login/:token responds
   * with { portalToken }, so a single line carried the magic link in the path
   * AND the session token in the body. Truncating at 80 characters did not
   * help — the token starts well inside that.
   *
   * The path is redacted with the same helper used for Sentry and the audit
   * trail, since several portal routes carry the token as a path segment.
   */
  // Capture ONLY the constant error `code` from JSON error responses (never
  // the body — see accessLog.ts for the PHI guard and why the code is needed).
  let responseCode: string | undefined;
  const originalJson = res.json.bind(res);
  (res as any).json = (body: unknown) => {
    responseCode = safeResponseCode(body);
    return originalJson(body);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      log(accessLogLine(req.method, redactSensitiveUrl(path), res.statusCode, duration, responseCode));
    }
  });

  next();
});

(async () => {
  try {
    // Demo environment: check the database before anything touches it.
    // seedDatabase() below alters tables, so this has to come first.
    if (isDemoEnv) {
      try {
        const { getPool } = await import("./db");
        const pool = await getPool();
        await assertDemoDatabase((text) => pool.query(text));
        console.log('✓ Demo environment database check passed');
        // The demo application creates no schema and no reference data, and
        // connects with a login that could not if it tried. Both are the
        // demo migration task's work; here they are only checked.
        await assertDemoRuntimeDatabase((text) => pool.query(text));
        console.log('✓ Demo environment migration record, schema, reference data and database login checks passed');
      } catch (error) {
        console.error(`FATAL: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
    } else {
      // Initialize database with seed data
      await seedDatabase();
    }

    const server = await registerRoutes(app);

  // Swagger UI — only in non-production to avoid exposing API surface
  if (process.env.NODE_ENV !== 'production') {
    // Dynamic import to avoid bundling swagger-ui-express in production
    const swaggerUi = await import('swagger-ui-express');
    app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
      customSiteTitle: 'TherapyBill AI API Docs',
      customCss: '.swagger-ui .topbar { display: none }',
    }));
    // Also serve the raw spec as JSON
    app.get('/api-docs.json', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'application/json');
      res.send(swaggerSpec);
    });
    log('Swagger UI available at /api-docs');
  }

  // Sentry error handler — must be AFTER all routes but BEFORE other error handlers
  if (errorReportingEnabled) {
    Sentry.setupExpressErrorHandler(app);
  }

  // Global error handler — must be AFTER all routes (and after Sentry)
  app.use(globalErrorHandler);

  // Setup static file serving or vite dev server
  // In production: always use static file serving
  // In development: dynamically load vite for HMR
  if (process.env.NODE_ENV === "development") {
    // Use Function constructor to completely hide the import from static analysis
    // This prevents esbuild from including vite in the bundle
    const loadVite = new Function('return import("./vite.js")');
    const viteModule = await loadVite();
    await viteModule.setupVite(app, server);
  } else {
    // CLIENT_BUILD_DIR overrides where the built client is read from (used by
    // the startup tests); unset, the build output next to the server is used.
    serveStatic(app, process.env.CLIENT_BUILD_DIR ? path.resolve(process.env.CLIENT_BUILD_DIR) : undefined, {
      demo: isDemoEnv,
    });
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || '5000', 10);
  const isDev = process.env.NODE_ENV === 'development';

  // reusePort causes issues on many platforms - just use standard options
  server.listen(port, "0.0.0.0", () => {
    log(`serving on port ${port}`);

    // Start the scheduler for daily reports
    startScheduler();
    // Demo environment only: its single job, the nightly reset. A no-op otherwise.
    startDemoNightlyResetJob();
  });

  // Graceful shutdown handlers.
  //
  // Grace period must accommodate the longest legitimate in-flight request.
  // The Blanche assistant route holds the request open for up to 60s while
  // it talks to the Anthropic API (server/routes/ai-assistant.ts —
  // ANTHROPIC_TIMEOUT_MS). 75s gives that call its full budget plus
  // ~15s of headroom for response serialization and connection teardown.
  //
  // This MUST stay below the ECS task definition `stopTimeout` (currently
  // 80s) — otherwise ECS sends SIGKILL before Node exits cleanly, which
  // looks like a hard crash in logs.
  const SHUTDOWN_GRACE_MS = 75_000;
  const shutdown = async (signal: string) => {
    log(`${signal} received, starting graceful shutdown...`);
    server.close(() => {
      log('HTTP server closed');
      // Demo environment only. Every in-flight request has finished and the
      // demo runs no scheduled jobs, so nothing else needs the database:
      // stop the two housekeeping timers and close the database connections
      // (session store, reset gate, main pool) that would otherwise keep the
      // process alive until the forced exit below. Production is left as it
      // was: its scheduler jobs may still be using the pool at this point.
      if (!isDemoEnv) return;
      void (async () => {
        const { stopCleanupInterval } = await import('./middleware/rate-limiter');
        const { stopContactRateCleanup } = await import('./routes/contact');
        const { closeSessionStore } = await import('./replitAuth');
        const { closeDemoGatePool } = await import('./services/demoReset');
        const { getPool } = await import('./db');
        stopCleanupInterval();
        stopContactRateCleanup();
        await closeSessionStore();
        await closeDemoGatePool();
        await (await getPool()).end();
        log('Demo shutdown: timers stopped and database connections closed');
      })().catch((err) => {
        log(`Demo shutdown: closing resources failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
    stopScheduler();
    stopDemoNightlyResetJob();
    await shutdownRedis();
    setTimeout(() => {
      log('Forcing shutdown after timeout');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  } catch (err) {
    console.error('Fatal startup error:', err);
    if (errorReportingEnabled) {
      Sentry.captureException(err);
      await Sentry.flush(5000);
    }
    process.exit(1);
  }
})();

