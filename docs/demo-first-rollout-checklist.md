# Demo first-rollout checklist

For the first time a build with the retry hold, the traffic gate and the
split database logins reaches the demo environment. Done **by a person**,
in order. Nothing in the repository checks the routing: these are facts to
establish and write down, not commands that assume how the load balancer is
wired. Production is not touched at any step. There is no secret-header
route and none should be created.

**Rule of the whole list: if a step cannot be verified, the public demo
route stays closed.** "Closed" is the default and the way back from any
doubt.

## 0. After ANY interruption, before continuing

A cancelled job, a lost runner, a laptop that slept, a timeout, a retry.
Do not rely on what you saw before.

- [ ] Re-read the live routing for the demo host: the listener rule's action,
      and which target group, if any, it forwards to. Is it still closed?
- [ ] Re-read the targets of that group, and every task of the demo service:
      what is registered, what is `draining`, which revision each runs.
- [ ] Re-read `--hold-status` (docs/demo-migration-hold.md).
- [ ] If routing is not exactly what you expect, **close it first**, then
      work out what happened.

## 1. The public demo route is closed — before the migration

- [ ] The rule for the demo host answers with a fixed refusal (or forwards
      to a group with nothing registered). Read it from the load balancer's
      configuration; do not infer it from one request.
- [ ] From outside, the public demo address does not return the
      application: no health body, no login page. (A closed route that
      answers from the application, with its own 503 body, is not closed:
      it means a task is behind it.)
- [ ] Production's rule and targets are unchanged: record them, do not edit.
- [ ] Write down the time and what you read. A pipeline job that assumes the
      public address works (the current smoke test) is expected to fail
      while the route is closed.

## 2. Old demo tasks and background writers are stopped

An *old* task is any task of the demo application service from before this
build (including the revision now running; do not redeploy it to "refresh"
it). The application runs its schedulers (nightly reset, polling jobs)
inside the task, so every running demo application task is a background
writer.

- [ ] The demo service has no running, pending or stopping task, in ECS.
      Targets are out of the group, **and** none are `draining`.
- [ ] No other demo task is running: a previous migration task, a manual
      one-off, a scheduled rule that starts demo tasks.
- [ ] No session of the application login or the migration login in
      `pg_stat_activity`, on at least two reads about 10 s apart; none open
      in a transaction; `pg_prepared_xacts` empty.
- [ ] `--hold-status` shows no open hold. If one is open, stop: it was left
      by an earlier run. Release needs a signed attestation from a registered
      release authority, and none is registered today, so an open hold means
      the demo database stays closed until that is set up
      (docs/demo-migration-hold.md, "Enabling release"). A database whose
      migration record is "in progress" with no hold is also blocked: adopt
      it first (`--adopt-legacy-run`), then the same applies.

## 3. Migration, for the exact build

- [ ] The build is identified by digest and commit SHA, and both are written
      down. The migration and the application tasks are pinned to that digest.
- [ ] The migration ran **once** and exited 0. Exit 75 (UNCERTAIN) or 76
      (HELD) is not a reason to run it again: go to the hold document.
- [ ] `--hold-status`: the run's hold is `released`, by `migration run`,
      with the note "the migration finished and was recorded as complete".
      A hold that is still `held` means the run did not finish: it is not
      cleared by re-running, and not by anyone typing a name.

## 4. The exact build is verified on an approved private path

An *approved private path* reaches the new tasks without going through the
public route, was approved before this rollout by someone with authority
over the demo environment, and is not a secret-header or any other hidden
rule on the public listener.

**No such path has been verified.** Candidates, each needing its own
approval and its own check that it reaches only the new tasks: a shell
inside the VPC with a route to a new task's private address; a listener on
an internal-only load balancer. Until one is approved and shown to work,
**do not proceed to step 5: leave the public route closed.**

Through the private path:

- [ ] `/api/health` returns the commit SHA written down in step 3 (not
      "unknown", not another SHA), `environment: demo`, and
      `demoTraffic: "open"`. `demoTraffic` is open only if the database
      records a finished migration for exactly this build, the tables and
      columns still match it, and no hold is open.
- [ ] Every task you reached runs the pinned revision. Count them against
      the service's task list.
- [ ] Still no old task, no draining target (repeat the step 2 reads).

## 5. Open the public route

Only if every box above is checked, **in one sitting**, with nothing
interrupted since step 0.

- [ ] Point the demo host's rule at the group holding only the new tasks.
- [ ] Immediately re-read: the rule, the targets, the public health answer
      (the SHA again).
- [ ] If anything is off, close the route first.

## Closing again

Closing the route is always allowed and needs no check. Reopening starts
again from step 0.
