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
   - registers a new revision of the **demo** task definition that names the
     image by digest, so the tasks that follow cannot pull anything else;
   - runs the guarded schema push (`npm run db:push:demo`) on that revision;
     its first command is the application's own check that the database is
     the demo's;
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
