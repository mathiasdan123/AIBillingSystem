# CLAUDE.md - AI Billing System

## Workflow
- After completing a round of changes, automatically run `npx tsc --noEmit` and `npm test` to verify everything works.
- If both pass, auto-commit the changes with a descriptive commit message without asking. Do not push unless explicitly asked.
- **ALWAYS send a PushNotification when ending a turn that needs Daniel's input.** This is not optional and not limited to
  `AskUserQuestion` — it covers any turn whose last paragraph asks something, offers a choice, or waits for a go-ahead
  ("want me to continue?", "which should I do next?", "say the word"). He steps away during long runs, so a question
  sitting only in the terminal stalls the work silently and wastes the whole gap; he has asked for this twice.
  **Before ending any turn, re-read your final paragraph: if it asks anything, send the notification first.**
  This is PER TURN, not per topic — re-raising a question you already notified about still needs a fresh
  notification, because the turn he actually reads may be the one without it. "I sent one earlier" is not an
  exception; he raised this a third time on 2026-08-25 for exactly that reason.
  The tool returning "not sent" because he is at the terminal is expected, not a failure.
- **Send a PushNotification the moment you discover a new Critical/High-severity issue mid-task** — a vulnerability,
  data-loss risk, or production-breaking bug found while doing something else (e.g. mid-remediation, mid-refactor) —
  rather than only mentioning it in the final wrap-up. Finding it is itself news he'd want immediately, independent
  of whether the turn ends with a question. Don't wait for a natural stopping point to surface it (raised 2026-10-16
  after a 9-site tenant-isolation bypass was found and fixed but only reported at the end of a long turn).

## Project Overview
Medical billing and practice management platform for behavioral health / therapy practices. HIPAA-compliant with PHI encryption, MFA, audit logging, and breach management.

## Tech Stack
- **Frontend:** React 18, TypeScript, TailwindCSS, Radix UI, Wouter (routing), React Query, React Hook Form + Zod
- **Backend:** Express.js 4, Node.js 22+ (LTS -- 20 went end-of-life 2026-03 and gets no security patches; the Docker image, CI, and `engines` all pin 22), TypeScript
- **Database:** PostgreSQL via Drizzle ORM (AWS RDS in production, pg driver locally)
- **Auth:** Passport.js local strategy, Argon2 hashing, express-session, MFA via TOTP
- **Build:** Vite (client), esbuild (server), tsx (dev)

## Commands
```bash
npm run dev          # Start dev server (tsx + vite, loads .env automatically)
npm run dev:local    # Start with local PostgreSQL
npm run build        # Production build (vite + esbuild)
npm start            # Run production server (dist/index.js)
npm run db:push      # Push schema changes to database
npm test             # Run all tests (vitest)
npm run test:server  # Server tests only
npm run test:client  # Client tests only
npm run check        # TypeScript type checking
```

## Project Structure
```
server/
  index.ts           # Entry point, security setup, middleware
  routes.ts          # Route registry and middleware orchestrator (218 lines)
  storage.ts         # Data access layer (large)
  db.ts              # Database connection (Neon or pg)
  routes/            # Modular route files
    auth.ts          # Auth, users, MFA, invites
    patients.ts      # Patient CRUD, insurance, eligibility
    claims.ts        # Claims CRUD, submission, status
    soap-notes.ts    # Clinical documentation, AI generation
    appointments.ts  # Scheduling, reminders
    analytics.ts     # Dashboard KPIs, revenue
  services/
    stediService.ts      # Stedi clearinghouse (eligibility 270/271, claims 837P, status 276/277)
    stripeService.ts     # Payment processing
    phiEncryptionService.ts  # AES-256-GCM encryption for PHI
    mfaService.ts        # Multi-factor authentication
    logger.ts            # Structured logging
  middleware/
    mfa-required.ts      # MFA enforcement for PHI routes
    auditMiddleware.ts   # PHI access audit logging
    rate-limiter.ts      # Rate limiting
  payer-integrations/
    adapters/payers/StediAdapter.ts  # Stedi payer adapter

client/src/
  App.tsx            # Root component, routing, lazy loading
  pages/             # 38 page components
  components/
    ui/              # 49 Radix UI wrapper components
  hooks/             # useAuth, useIdleTimeout, etc.
  lib/               # queryClient, authUtils, sanitize

shared/
  schema.ts          # Single source of truth: all Drizzle table definitions + Zod schemas (~2500 lines)

migrations/          # Drizzle SQL migrations (18 files)
```

## Key Integrations
| Service | Env Var | Purpose | Status |
|---------|---------|---------|--------|
| Stedi | `STEDI_API_KEY` | Eligibility, claims submission, claim status | Test key configured, sandbox verified |
| Stripe | `STRIPE_SECRET_KEY` | Patient/practice billing | Configured |
| Anthropic (via AWS Bedrock) | `AI_PROVIDER=bedrock` | AI billing assistant (Claude), claim accuracy review, appeals | Configured |
| OpenAI | `OPENAI_API_KEY` | SOAP notes generation | Optional |
| Twilio | `TWILIO_ACCOUNT_SID` | SMS reminders | Optional |
| ElevenLabs | `ELEVENLABS_API_KEY` | Text-to-speech | Optional |
| SMTP | `SMTP_HOST` | Email notifications | Optional |

## Database
- Schema defined in `shared/schema.ts` using Drizzle ORM
- Config in `drizzle.config.ts` (uses `DIRECT_URL` or `DATABASE_URL`)
- Push changes with `npm run db:push` (no migration generation needed for dev)
- Key tables: users, practices, patients, insurances, claims, appointments, soapNotes, auditLogs

### Migration safety (zero-downtime deploys)
Production runs 2 ECS tasks behind ALB. During a rolling deploy, old and new code run side-by-side for ~30-90 seconds. Migrations that break old code = downtime.

Before merging any migration, run `scripts/lint-migrations.sh` (or `scripts/lint-migrations.sh --staged` as a pre-commit). It flags the patterns that always break rolling deploys: `DROP COLUMN`, `SET NOT NULL`, `RENAME COLUMN`, `RENAME TO`, `DROP TABLE`.

Use **expand → migrate → contract** for breaking changes:

| Want to do | Do this instead |
|---|---|
| Drop a column | (1) Deploy code that no longer reads it. (2) Drop in a follow-up migration. |
| Add NOT NULL constraint | (1) Add nullable. (2) Backfill data. (3) Add NOT NULL after every old task is gone (next deploy). |
| Rename a column | (1) Add new column. (2) Deploy code that writes both, reads either. (3) Backfill. (4) Deploy code reading only new. (5) Drop old column. |
| Rename a table | Create a view at the old name pointing to the new table. Ship for one release, then drop. |
| Drop a table | Deploy code that no longer touches it → drop in follow-up migration. |

Override (rare, only with a planned maintenance window): add `-- migration-lint: ignore (reason: <why>)` to the SQL file.

Migrations run as a one-off ECS Fargate task (Run pending DB migrations step in `.github/workflows/deploy.yml`) **after CodeBuild publishes the new image but before the app rollout**. The task uses the same task definition + image the app uses, with the container command overridden to `npm run db:push -- --force`. If the migration exits non-zero, the workflow halts and the app is never rolled forward — old tasks keep serving traffic against the un-migrated schema until you fix-forward.

History: this step was added 2026-05-28 after a partial outage. Earlier docs claimed a separate `therapybill-migrate` task family handled migrations; that was aspirational, not real. PRs #149 and #150 ALTERed `patients` and `appointments` but Drizzle's schema diverged from the DB until a manual ECS-exec ran the migrations against prod.

## Authentication & Security
- Session-based auth with 30-min rolling idle timeout in production, 1-week in development (`express-session` `maxAge` in `server/replitAuth.ts`). The browser pings `/api/auth/user` at most every 5 min while the user is active (`client/src/lib/sessionKeepAlive.ts`), so an active user is not signed out; the ping does not refresh the MFA window.
- MFA re-verification timeout: 60 min of PHI **inactivity** for PHI/admin routes, sliding — refreshed by activity via `touchMfaSession` (`MFA_SESSION_TIMEOUT` in `server/middleware/mfa-required.ts`, override `MFA_SESSION_TIMEOUT_MS`). No regulation sets this interval; 164.312(a)(2)(iii) is addressable and speaks of inactivity.
- MFA required for PHI access routes (HIPAA 45 CFR 164.312(d))
- PHI encrypted at rest with AES-256-GCM (`PHI_ENCRYPTION_KEY`)
- Rate limiting: general limiter on `/api` only, keyed per browser session when the request carries a valid signed session cookie (4000 / 15 min) and per IP otherwise (1000 / 15 min); 20 auth / 100 AI-API requests per window. Root-mounted MCP surfaces have their own per-IP limits: `POST /authorize/callback` 10 / 15 min, `/mcp` 120 / min (ahead of bearer auth)
- Audit trail with tamper detection

## Deployment
- **AWS ECS Fargate:** Production app hosting (us-east-1, 0.25 vCPU, 512MB)
- **AWS RDS PostgreSQL:** Production database (db.t4g.micro, encrypted, private subnet)
- **AWS ALB:** Load balancer with SSL (app.therapybillai.com)
- **AWS ECR:** Docker image registry (773320320189.dkr.ecr.us-east-1.amazonaws.com/therapybill-app)
- **AWS CodeBuild:** Builds Docker images from S3 source zip
- **HIPAA BAA:** Signed with AWS
- **Docker:** Multi-stage build, non-root user, health check at `/api/health`
- Production build outputs: `dist/index.js` (server) + `dist/public/` (client)
- **Domain:** app.therapybillai.com (SSL via ACM, DNS via Squarespace)
- **Deploy process:** zip source → upload to S3 → CodeBuild → ECR → ECS force-new-deployment

### How changes reach main (default path)

Pushing straight to main is a break-glass action, not the normal route. Work goes:

```bash
git switch -c <type>/<short-name>   # feat/, fix/, chore/, infra/, docs/
# commit as usual
gh pr create --fill
gh pr merge --auto --squash          # merges itself the moment checks pass
```

`main` requires a PR with **0 approvals** (solo repo — you cannot approve your
own PR, so requiring one would deadlock) and these checks green before merge:

| Check | Workflow | Typical |
|---|---|---|
| `build` | CI — tsc, tests, schema-diff lint | ~1.6 min |
| `npm-audit` | Security — blocks on critical runtime vulns | ~3.4 min |
| `codeql` | Security — static analysis | ~3.4 min |

Merging main fires **Deploy to Production**. Auto-merge means green checks →
merge → deploy with no further clicks, so the PR is the last point at which
something can be stopped cheaply.

`enforce_admins` is deliberately **off**, so a direct push to main still
succeeds and prints a "Bypassed rule violations" warning. That escape hatch
exists for one case: GitHub Actions is degraded and required checks cannot run
while production is broken. (This is not hypothetical — Actions failed at the
`Set up job` step for ~45 min on 2026-08-06.) Using it for ordinary work is
what made the rule decorative in the first place. If you bypass, say so and say
why, and run `npx tsc --noEmit && npm test` locally first — nothing else will.

## Environment Variables (Required)
```
DATABASE_URL=        # PostgreSQL connection string (RDS in production)
SESSION_SECRET=      # Min 32 chars
PHI_ENCRYPTION_KEY=  # 64-char hex (32 bytes)
NODE_ENV=            # development or production
AI_PROVIDER=         # bedrock (Claude via AWS Bedrock, AWS credential chain)
STEDI_API_KEY=       # Stedi clearinghouse API key
STRIPE_SECRET_KEY=   # Stripe payment processing
STRIPE_PUBLISHABLE_KEY= # Stripe client-side key
```

## Testing
- Vitest for server and client tests
- Server: node environment, client: jsdom
- Testing libraries: @testing-library/react, supertest

## Conventions
- Route files go in `server/routes/` (modular pattern)
- Service files go in `server/services/`
- UI components use Radix UI primitives from `client/src/components/ui/`
- All database types derived from `shared/schema.ts`
- Zod schemas generated from Drizzle schemas via `drizzle-zod`
- Passwords hashed with Argon2 (never bcrypt)
- Use structured logger (`server/services/logger.ts`), not console.log in production code

## Current Status / Notes
- **Live at:** https://app.therapybillai.com (AWS ECS, HIPAA BAA signed)
- **Stedi:** Test key configured. Eligibility + claims work without enrollment for Aetna, UHC, Horizon BCBS, Anthem BCBS. ERA enrollment pending.
- **Stripe:** Test keys configured. Swap to live keys for real payments.
- **AI Assistant:** Claude-powered (Anthropic), available on every page
- **Patient Portal:** Fully integrated, access via Send Portal Link button in patient details
- **Data Import:** Supports SimplePractice, TherapyNotes, Jane App, WebPT, Fusion/Ensura, Prompt Health
- Routes fully refactored: `routes.ts` is now a 218-line router registry; 63 modular route files in `routes/`
- Storage layer: `storage.ts` delegates to modular files under `storage/`
- **Rate Limiting:** Redis-backed distributed rate limiting supported (set `REDIS_URL`); falls back to per-instance in-memory
- **PCI Compliance:** Payment card handling uses Stripe Elements + SetupIntent tokenization (PCI DSS compliant)

## Compliance
- All billing-related language must use "accuracy" framing, not "optimization" or "maximization"
- AI suggests codes — therapist must always make final coding decision
- Disclaimer required on customer-facing pages: "TherapyBill AI assists with billing accuracy by suggesting codes based on clinical documentation. All coding decisions must be reviewed and approved by the treating provider."
