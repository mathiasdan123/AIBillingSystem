# Demo migration retry hold

**Decision.** Before a demo migration run writes anything else, it records a
*retry hold* in the database, tied to its run ID and to the build it is
migrating for. The hold is not tied to the lock, a database session or a
process, so it survives all three. While a hold is open **no later run
writes anything**, whether or not the lock is free and whether or not any
session shows.

- A run releases its own hold in **one case**: it finished, and its success
  is recorded as complete for that run while it still holds the lock.
- Everything else (a failed push, a lost lock, an uncertain stop, a crash)
  keeps the hold. A stopped process or an empty session list is **not**
  evidence that writes have settled and is never used as such.
- Otherwise only **a signed attestation from a registered release
  authority** ends a hold. The migration login and a typed name are not
  authority. **No authority is registered, so release ships disabled.**

Nothing in this design kills a session, cancels a transaction, or offers a
way round the hold.

## Why the lock and the session check are not enough

| Evidence | Why it cannot be the gate |
|---|---|
| The advisory lock is free | The lock is released by the database the instant its holder's connection ends. "Free" is exactly what a lost lock looks like, while the schema push or the seed may still be running on other sessions. |
| No other session of the login | One read is a moment in time. A client that is partitioned or about to reconnect is not visible, and a backend can be between statements. |
| The old task has stopped | A stopped process does not show its backend sessions ended, and a task that cannot be reached is not a stopped task. |
| The record says "in progress" | Until now a retry simply overwrote it. |

So the run writes down, first, "I may still be running", and only a person
(or the run itself, with proof) writes down that it is not.

## What a run does

1. Refusals that need no database; the lock; **the hold check**
   (`demoMigrationHoldProblems`, read-only) — then the other-session check,
   the demo-database check and the caller's checks. A check-only run
   (`demoMigrationGuard.js` with no `--push`) stops here and **writes
   nothing, records no hold**.
2. **The hold is recorded** (`recordDemoMigrationHold`) — the first write
   (the hold's own schema and table). It is read back as the only open hold,
   and this run's. A partial unique index makes a second open hold
   impossible.
3. Only then: the earlier success is withdrawn, the demo-only tables are
   created, the schema push runs, the seed and grants run, success is
   recorded, and the run releases its own hold.

The hold check **fails closed**. A run does not start if: an open hold
exists; the hold record cannot be read; an existence check answers anything
but a plain yes or no; or the migration record says anything but "complete"
and no **released hold for that very run** covers it. That last rule is what
keeps legacy state blocked: a run from before holds existed, and a hold
table created by hand (empty, or holding only other runs), both still block.

An open hold also closes the demo traffic gate and makes the application
refuse to start (`demoMigrationProofProblems`). A success recorded before
the hold does not count while the hold is open, even for the same build.

## When a run releases its own hold

| End | Hold |
|---|---|
| Success recorded as complete for this run, lock still held | Released by the run. The release statement itself requires both. |
| Check-only run | Never recorded; nothing to release. |
| Push exits non-zero (even with its process gone and no session visible) | **Stays.** A failed push may have committed DDL, and its transactions are not shown to have settled. |
| Cannot record the start, the ledger or the budget table | **Stays.** A statement that errored may still have committed. |
| Lock lost, connection lost, uncertain stop, crash, any failure in the seed or later | **Stays.** |
| `db:push:demo` (push only, no success recorded) | **Stays**, even after a good push, because no success is recorded. Use `db:migrate:demo` for the full path. |

The first-rollout checklist uses `db:migrate:demo`.

## Releasing a hold

### Why the migration login is not authorization

Whoever runs the migration holds its connection string, and a hold exists
because that run's own result cannot be trusted. Typing a name or ticking
three flags proves nothing about who did the checking. Release therefore
needs **a second party's signature**: an Ed25519 key whose public half is
registered in `server/services/demoHoldReleaseAuthority.ts`
(`DEMO_HOLD_RELEASE_AUTHORITIES`) by a reviewed change, and whose private
half the migration runner does not have.

The approver signs an attestation for **one** hold. It binds the hold's run
ID, its build, and the hold's own recorded time, plus a time window (at most
24 h), a nonce, a reconciliation note, and the three statements below. It
cannot be reused for another hold or after release (a replay finds no open
hold), and it expires.

### The three statements, and what the approver must have verified first

1. **The old writers cannot reconnect.**
   - In ECS, not in the database: the previous migration task is `STOPPED`
     and no task of the migration family is `RUNNING`, `PENDING` or
     `STOPPING`. If ECS cannot say, you cannot attest this.
   - Nobody is running anything by hand with the migration login.
   - If you cannot show either, rotate the migration login's password first
     (a separate decision; this tooling does not do it).
2. **Their transactions have settled.**
   - `pg_stat_activity` shows no session of the migration login on at least
     two reads about 10 s apart; `pg_prepared_xacts` is empty; the login
     holds no locks.
3. **What actually committed has been reconciled.**
   - `--hold-status` names the run and build. Compare that run's work with
     the database: tables and columns against what the build expects, the
     reference-data row counts, the migration record's run ID. Take an RDS
     snapshot first if DDL may be half-applied. Say what you found in the
     reconciliation note; it is stored in the hold's row.

### Commands

```
node dist/demoMigrationGuard.js --hold-status                  # run, build, held_at (UTC, microseconds)
# on the APPROVER's machine, which has the key; touches no database:
node dist/demoMigrationGuard.js --sign-hold-attestation \
  --key-file <approver private key> --key-id <registered id> \
  --run <run id> --build <build> --held-at <held_at as printed> \
  --reconciliation "<what you found, 20-400 chars, no quotes>" \
  --valid-minutes 60 \
  --confirm-writers-cannot-reconnect --confirm-transactions-settled \
  --confirm-committed-state-reconciled
# on the runner, as a one-off task of the migration task definition:
node dist/demoMigrationGuard.js --release-hold --run <run id> --attestation <token>
```

### How release is made safe against a racing run

Release takes the **same advisory lock a run takes first**. While it holds
it, no run can start; while any run holds it, release is refused. The
`UPDATE` itself names the lock, the run ID, the **build** and the hold's
**held_at**, so it changes nothing if any of them is not as attested, or if
the lock was lost between the checks and the statement. Release also refuses
if another session of the login is connected on any of three reads, or if a
prepared transaction exists. Those reads are extra reasons to refuse and are
never a reason to release. Nothing ends a session or a transaction.

A released hold stays in the table (who, which key, when, the note, and a
digest of the attestation). Holds are never deleted.

### Enabling release (what is needed, and not available here)

Release is **disabled** until all of these exist. None was created, and no
key was generated, in this change:

1. A person who is **not** the one running the migration generates an
   Ed25519 key pair and keeps the private half off the runner (offline, or
   behind a hardware key).
2. That person's public key is added to `DEMO_HOLD_RELEASE_AUTHORITIES`
   (`keyId`, `holder`, `publicKeyPem`) in a reviewed pull request that the
   person running migrations cannot merge alone. Anyone who can change that
   file and build an image can register their own key; the review rule is the
   boundary.
3. Better, and needing infrastructure not touched here: hold the key in
   AWS KMS with `Sign` granted only to an approver role, and verify with its
   public key. That needs IAM changes.
4. A decision on who the approvers are and how a second person is reached out
   of hours.

## Older runs recorded "in progress" with no hold

Runs from before holds existed leave the migration record "in progress" and
no hold table. Every run refuses them (HELD). To bring one under the
ordinary rules, an operator with the migration login **adopts** it:

```
node dist/demoMigrationGuard.js --adopt-legacy-run --run <run id from the migration record>
```

Adoption takes the migration lock, requires the record to be "in progress"
under that exact run ID, and in one transaction creates the hold table and
inserts a held row (build `legacy-unknown`). It **changes and deletes no
state and enables no retry**: it only adds a block, so it needs no
signature. Releasing the adopted hold needs the same signed attestation,
naming build `legacy-unknown`. After that release, a run may start; it
overwrites the "in progress" record as any retry does.

## What this does not do (stated plainly)

- **It does not stop writers that are already running.** It stops *later
  migration runs*. Old application tasks, their in-process schedulers, and
  any orphaned push or seed keep writing until stopped; the approver steps
  above and `docs/demo-first-rollout-checklist.md` cover them.
- **It is enforced where every migration goes through**
  (`runGuardedDemoMigration`, used by `db:migrate:demo` and `db:push:demo`).
  Someone with the migration credentials can still run SQL or
  `drizzle-kit push` directly, or edit the hold table. `drizzle.config.ts`
  stops the plain command by accident; credentials remain the real boundary,
  and the registered-key rule is only as strong as the review of that file.
- **It does not control routing.** An open hold closes the application's own
  traffic gate and startup check, which only a task that contains this code
  has. A task from an earlier revision has neither.
- Not verified against a real database or with a real approver: see the
  report with this change.
