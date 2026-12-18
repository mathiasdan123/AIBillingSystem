# Demo stage in the deploy pipeline

The deploy workflow can send each release to the demo environment first and
only then to production. The stage ships **off**. While it is off the
workflow deploys production exactly as it did before the stage existed.

## What runs

| `DEMO_DEPLOY_ENABLED` (repository variable) | Jobs |
|---|---|
| unset, empty, or anything other than exactly `true` | `verify` → `deploy` (production, builds and deploys as before) |
| `true` | `verify` → `build` (once) → `deploy-demo` → `deploy` (production) |
| `true`, manual run with `skip_demo` ticked | `verify` → `deploy` (production, as before), bypass recorded |

With the stage on:

1. **`build`** builds the image once into a *candidate* repository and
   records its digest. Production's task definition does not reference that
   repository, so nothing production can pull has changed.
2. **`deploy-demo`**, on the demo environment only:
   - confirms from configuration that production keeps the demo-only
     switches off (nothing is sent to production). It reads the task
     definition the production service is on and refuses unless it can
     prove both switches are off: a missing or ambiguous answer, a
     duplicate declaration, a secret-backed value or an environment file
     all stop the run;
   - checks that the demo service runs the demo task definition, with the
     demo roles, demo-only secrets, its own security group, and an image
     from the candidate repository; if any check fails nothing is started;
   - checks the separate **demo migration** task definition: its own
     execution role, no task role, the same database host, and exactly one
     secret, the migration login's connection string
     (`therapybill-demo/migration-database-url`). It refuses if the
     application task definition names that secret;
   - registers a new revision of the **demo** task definition and of the
     **demo migration** task definition, each naming the image by digest, so
     the tasks that follow cannot pull anything else;
   - runs the guarded migration (`npm run db:migrate:demo`) on the pinned
     migration revision. Its first command is the application's own check
     that the database is the demo's; then the schema push; then reference
     data and the application login's privileges. Each part runs only if the
     one before it succeeded;
   - points the demo service at that revision and confirms what it runs;
   - smoke-tests the demo address with read-only requests: healthy, reports
     the commit being deployed, reports itself as the demo environment, no
     payer connection configured. It makes no AI request and does not sign
     in. (A signed-in part exists behind `DEMO_SIGNED_IN_SMOKE_ENABLED` and
     stays off for now.)
3. **`deploy`** (production, behind the `production` environment) starts
   only if both jobs above succeeded. Its first act is **promotion**: it
   confirms the run is not stale (demo is still on the revision and digest
   this run tested), copies that digest into the production repository
   under a per-commit tag, confirms the copy has the same digest, and only
   then repoints the tag production pulls, naming the digest so the registry
   rejects anything else. The production migration and rollout then run as
   before. Last, under a role that can only read, the job confirms that
   the tag production pulls and production's running tasks are on that
   digest.

Until promotion, a production task that restarts pulls the image production
already had. A failed, cancelled or stale demo stage promotes nothing.

The production task definition is not registered, replaced or selected by
revision at any point.

## Retry hold and first rollout

A migration run records a **retry hold** in the database before it changes
anything else, and later runs refuse to write while one is open. Only
verified success or a signed attestation from a registered release authority
(none registered: release is disabled) ends it:
[demo-migration-hold.md](demo-migration-hold.md). The first time a build
with the traffic gate reaches the demo environment, follow
[demo-first-rollout-checklist.md](demo-first-rollout-checklist.md). The
pipeline does not check routing; that checklist is a person's.

## Two database logins

The demo database is reached with two logins.

| | Migration login | Application login |
|---|---|---|
| Used by | the one-off migration task only | the demo service |
| Task definition | `therapybill-demo-migrate` | `therapybill-demo-app` |
| Connection string | secret `therapybill-demo/migration-database-url` | the application's existing `DATABASE_URL` secret |
| Can | own and change the schema, load reference data, grant | only what `server/services/demoRuntimeGrants.ts` lists for each table |
| Cannot | | write reference data (CPT, ICD-10, insurers, payer crosswalk); create, alter, drop or truncate anything; create temporary tables; own anything |

The application creates no schema and no reference data in the demo
environment. At startup it checks that the required tables and reference
data exist and that its own login cannot change the schema, and stops if
either is not so. A migration that fails exits non-zero, which stops the
demo rollout and everything after it.

The application's access is an explicit list, one line per table, of what
the code does to that table; a test fails when the code and the list
disagree. Reference data (procedure codes, diagnosis codes, the payer list,
the payer crosswalk) is read-only. A demo visitor can reach two actions that
would add to it, a new diagnosis code and a new payer; both, and the payer
directory search, answer with a plain "this is a demo" explanation and
attempt no write and no outside request. The payer crosswalk screens are for
administrators, which the demo's accounts are not.

The migration is one command in one process (`npm run db:migrate:demo`),
and keeps a one-row record in `demo_ops.migration_state`:

- It makes one run ID and uses only that: written to the record before
  anything changes, handed to the schema push, checked again after the
  push, and required by the last step, which records success for its own
  run and no other. A run ID supplied from outside is refused.
- It holds a database lock from before the first change until after the
  last check, so two migrations cannot overlap on one database. A second
  one does not start. If the first loses its connection, it stops and
  records nothing.
- It marks the record "in progress", withdrawing any earlier success,
  before any statement that creates or changes a table, the demo-only
  tables included. A refusal before that point (wrong host, runtime login
  missing or over-privileged, a practice that is not a demo practice)
  changes nothing.
- It stops on an error in any required schema statement or reference-data
  step. (At application startup outside the demo those errors are logged
  and passed over, as before.)
- It marks the record "complete" last, and only after reading back that the
  expected tables and columns exist, the required reference data is
  present, and the application login's privileges are exactly the list.

The application refuses to start unless the record says complete, was
written for the schema and access list this build expects, and the tables
and columns have not changed since. A migration that fails or is
interrupted at any point after it began changing things therefore leaves
the demo unable to start new tasks until a clean retry gets all the way
through. `npm run db:push:demo` (check and schema push only) also
withdraws the record and never restores it.

The two logins themselves are created once, by hand, when the database is
set up; no password passes through the migration or the pipeline. The
migration task is told the application login's **name** in
`DEMO_RUNTIME_DATABASE_ROLE` so it can grant to it.

Production is unchanged: one login, and the application seeds at startup as
before.

## Rollout rule: no demo traffic during a migration

The migration changes the database that running demo tasks are using, and
its first step withdraws the record that the database is ready. So:

1. **Before the migration starts, take demo traffic off** (no task serving
   visitors). Do not assume a task from the previous build is safe to keep
   serving while the migration runs: the schema and the application login's
   privileges are being changed underneath it, and it was checked against
   the old ones, once, when it started.
2. **If the migration fails or is interrupted, traffic stays off.** The
   record says "in progress", new tasks refuse to start, and an older task
   that happens to still be running has not been re-checked. Do not route
   visitors to it.
3. **Traffic comes back only after all three:** a clean retry of the
   migration has finished (exit 0), the intended build has started and
   passed its own startup checks, and it reports healthy on the commit
   being deployed.

This is a rule for whoever operates the rollout. The pipeline in this
repository does not yet hold or restore demo traffic by itself: today it
runs the migration while the demo service's existing tasks keep running,
then rolls the service. Until that is automated, holding traffic is a
manual step, and the demo stage should stay off (`DEMO_DEPLOY_ENABLED`
unset) unless someone is doing it.

Production is not affected by any of this.

## Roles

Each job uses its own role. The build role can only write candidates. The
demo role can only act on the demo environment. Neither can roll, run or
register anything for production or pass production's task roles. The
promotion role can only be assumed from the `production` environment and
can only read the candidate and write the image repository. The final
check uses a fourth role that can only read. The candidate build project
runs under its own service role, separate from the role that starts it: it
can read candidate source and push to the candidate repository, and reads
no secret. The existing production deploy role is unchanged.

## Turning it on

Prerequisites: the candidate repository and build project, the roles above,
the demo service, task definition and database exist, and the demo address
answers. Then set the repository variable `DEMO_DEPLOY_ENABLED` to `true`.
The next deploy uses the stage. No code change is needed.

## Turning it off

Delete the variable or set it to anything other than `true`. The next deploy
is production-only, built and deployed the way it was before. Nothing else
needs to change; the demo service keeps running whatever it last ran.

## Break-glass: `skip_demo`

Actions → Deploy to Production → Run workflow → tick **skip_demo**. Use it
only when the demo environment itself is broken and production needs a fix.
It is off by default, cannot be given by a push, and each use is recorded
three times: a warning annotation on the plan job, a warning annotation on
the production job, and a line in the run summary naming who ran it.

## Rollback

- **Of this stage:** turn the variable off (above). To remove it entirely,
  revert the commits that added it; the production job's own steps are
  unchanged by it.
- **Of a release:** as before. Re-run the workflow with the `sha` input set
  to the last good commit. With the stage on, that commit goes through demo
  first; tick `skip_demo` if demo is the thing that is broken.
- **Of a promotion:** each promotion prints the digest production pulled
  before it and leaves a `release-<commit>` tag behind, so the previous
  image can be identified exactly.
- **If the demo stage fails:** production has not been touched.

## Known limits

- After promotion and before the production migration finishes, a
  production task that restarts on its own starts on the new image. That
  window exists today between build and migration; it is now shorter,
  because the build no longer happens inside it.
- With the stage on, the image is built by the candidate build. The
  separate migration-tooling image the production build also publishes is
  not refreshed in that mode.
- The candidate build uploads nothing besides the image; it does not
  publish source maps. Doing that for promoted releases would be separate,
  later work.
- Before the stage is turned on, the behaviour after a promotion must be
  tested for a failed production migration and for a production task
  restarting in that window.

## Monitoring (staged, nothing repointed)

- `health-check.yml` has a second job, `demo-health-check`, that runs the
  same read-only check against the demo address on the existing schedule.
  It is off until the repository variable `DEMO_HEALTH_CHECK_ENABLED` is
  `true`. A failure shows as a failed run with a generic annotation; it
  opens no issue and prints no address or response. The existing production
  job is unchanged.
- The hourly canary reads its target host from the `CANARY_TARGET_HOST`
  environment variable and accepts only the production and demo hosts.
  Unset, it checks what it always has. See `infra/canaries/README.md`.

## Tests

`server/__tests__/deployPipeline.test.ts` runs the workflow's own steps
locally against fake `aws`, `curl`, `git` and image-copy commands. The fakes
enforce the role statements in
`server/__tests__/fixtures/deployPipeline/policies.json`. Nothing in it
reaches a network or a cloud account.
