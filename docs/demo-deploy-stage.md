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

1. `build` builds the image once and records its digest.
2. `deploy-demo`, on the demo environment only:
   - checks that the demo service runs the demo task definition, with the
     demo roles, demo-only secrets, its own security group, and the image
     just built; if any check fails nothing is started;
   - runs the guarded schema push (`npm run db:push:demo`), whose first
     command is the application's own check that the database is the demo's;
   - rolls the demo service and confirms its tasks run the built digest;
   - smoke-tests the demo address: healthy, reports the commit being
     deployed, reports itself as the demo environment, sample sign-in works,
     sample patients present, no payer connection configured, and production
     still answers 404 to the sample sign-in. It makes no AI request.
3. `deploy` (production, still behind the `production` environment) starts
   only if both jobs above succeeded. It does not build again. It confirms
   the image tag still points at the verified digest before it touches
   anything, runs the production migration and rollout as before, and
   confirms production's tasks run that digest.

A failed, cancelled or skipped demo stage never lets production start.

## Turning it on

Prerequisites: the demo service, task definition, database and deploy
permissions exist, and the demo address answers. Then set the repository
variable `DEMO_DEPLOY_ENABLED` to `true`. The next deploy uses the stage.
No code change is needed.

## Turning it off

Delete the variable or set it to anything other than `true`. The next deploy
is production-only. Nothing else needs to change; the demo service keeps
running whatever it last ran.

## Break-glass: `skip_demo`

Actions → Deploy to Production → Run workflow → tick **skip_demo**. Use it
only when the demo environment itself is broken and production needs a fix.
It is off by default, cannot be given by a push, and each use is recorded
three times: a warning annotation on the plan job, a warning annotation on
the production job, and a line in the run summary naming who ran it.

## Rollback

- **Of this stage:** turn the variable off (above). To remove it entirely,
  revert the commit that added it; the production job's steps are unchanged
  by it.
- **Of a release:** as before. Re-run the workflow with the `sha` input set
  to the last good commit. With the stage on, that commit goes through demo
  first; tick `skip_demo` if demo is the thing that is broken.
- **If the demo stage fails:** production has not been touched. Fix forward
  or re-run. The demo service's deployment circuit breaker returns it to its
  previous tasks when a rollout does not become healthy.

## Known limit

The build publishes the image under the tag production already uses, before
the demo stage runs. A production task that is replaced on its own during
that window (for example after a crash) starts on the new image ahead of its
migration. That window existed before this stage; the stage makes it longer
by the time the demo steps take.

## Monitoring cutover (staged, nothing repointed)

- `health-check.yml` has a second job, `demo-health-check`, that runs the
  same smoke test against the demo address on the existing schedule. It is
  off until the repository variable `DEMO_HEALTH_CHECK_ENABLED` is `true`.
  The existing production job is unchanged.
- The hourly canary reads its target host from the `CANARY_TARGET_HOST`
  environment variable and accepts only the production and demo hosts.
  Unset, it checks what it always has. See `infra/canaries/README.md`.

## Tests

`server/__tests__/deployPipeline.test.ts` runs the workflow's own steps
locally against fake `aws`, `curl` and `git` commands. Nothing in it reaches
a network or a cloud account.
