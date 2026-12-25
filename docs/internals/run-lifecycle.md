# Run lifecycle and recovery

An old runner can report a result after another attempt has started. Refusing that write protects the task. It does not stop a command the old runner launched. On one trusted machine, nigel must answer two separate questions: who can write to the thread, and what could still be running?

The rules here govern local execution from 0.1-alpha. The runner lives in `nigel up`. The [other providers](../design/runs-and-sandboxes.md#where-a-run-executes) and [split placement](../design/runs-and-sandboxes.md#what-an-agent-can-reach) are future requirements, not guarantees of this runner.

## Who may write

A runner [claims](../../packages/engine/src/runs/claim.ts) a run from the oldest task it can serve. The claim starts a numbered attempt with a lease. Lock the task first, then the run. Recheck that the run is free and wanted before claiming it. Only a committed claim can reach the runner.

Every runner write names the run and attempt. Apply the [attempt check](../../packages/engine/src/runs/fence.ts) under the same locks in the writing transaction, **before** checking for a repeated call. The attempt must be current and live, and the task must be open or waiting at the same stage and entry. A missing run or an attempt that never started is not found, not a refusal.

For example, attempt 1 loses its lease. After recovery, attempt 2 claims the same run. A [report](../../packages/engine/src/runs/end.ts) from attempt 1 now fails with `superseded`, even if the stage and entry still match. It changes nothing and appends no event. Before replacement the refusal would be `ended`; a live attempt whose task no longer wants the run gets `unwanted`. See the [late report and renewal cases](../../packages/engine/test/runs/leases.test.ts).

### A deadline is not an end

Only the engine ends an attempt for lease expiry. The database sets and judges deadlines. One [heartbeat](../../packages/engine/src/runs/heartbeat.ts) covers all held attempts, one transaction per task. A missing run or unknown attempt invalidates the request before any renewal. Otherwise each live, wanted attempt gets a full lease from the transaction time, even past its old deadline. Keep the largest reported active time because heartbeats can arrive out of order. Renewal alone changes no task and appends no event. A refusal returns the same reason as a write.

The [lease check](../../packages/engine/src/runs/leases.ts) finds candidates without locks. Give each run its own transaction. Under lock, recheck the attempt, state and deadline in the update that ends it and append the event in that transaction. A deadline equal to the check time is due. A heartbeat that wins the race prevents expiry.

The first check after startup, a check without a predecessor and a check after a [long gap](../design/implementation.md#default-numbers) give every live lease a full period, even one not yet due. Limit consecutive extensions until a heartbeat resets the count. **Why.** A controller outage can prevent renewal, but repeated restarts must not keep a dead runner alive. Save the check's start time in a separate transaction after all its changes so a crash cannot hide a gap. A runner known to be gone gets no grace or wait.

## Starting a harness

Before creating the sandbox, the [runner](../../packages/engine/src/runner/runner.ts) looks up each distinct secret once per attempt, in order: environment, agent, then harness `auth`. Report only the [first lookup fault](../design/implementation.md#the-api-and-the-data-folder-in-01), never the value. Follow [Who gets a secret](agent-access.md#who-gets-a-secret) for process access and masking across the whole attempt.

Treat the workspace as disposable. A later attempt may get a fresh folder and session. Keep what must survive in a result, an artifact or an outside system. Follow the [process environment rules](../design/runs-and-sandboxes.md#what-an-agent-can-reach). Each attempt gets a fresh `HOME` and `TMPDIR`. A shared package cache needs explicit configuration and connects runs. A local folder provides no isolation: the harness runs in the workspace as the runner's user.

Run the `setup` commands, restore the [selected files](../design/runs-and-sandboxes.md#runs-runners-and-workspaces) from the claim, then run the `start` commands. Never substitute workspace edits for the retained version. Run each [preparation command](../../packages/engine/src/runner/command.ts) in order with `/bin/sh -c` in the workspace, without input. Drain both output streams while it runs. On exit or timeout close the command scope before waiting for the streams to end. **Why.** A child can hold a pipe open. Start the harness through its adapter only after preparation succeeds. Verify the [session settings and tools](../design/plug-ins.md#plug-in-interfaces) before sending the first prompt.

## Interruption and confirmation

A move, cancellation, change to needs decision or third refused result ends the attempt in the same transaction. Never requeue unwanted work. An **ended** attempt can no longer write, but it is not **over** until the engine clears its holder. The same transaction can then queue the next run. Neither event proves that execution stopped or cleanup finished. An accepted result stands even if either remains uncertain.

After a refused write or negative heartbeat, close the attempt immediately, without waiting for an interrupt. Pass a tool refusal back to the adapter. Log cleanup faults rather than appending notices. Only [confirmation](../../packages/engine/src/runs/confirm.ts) bypasses the attempt check. It clears a still-held ended attempt and records [run.over](../design/tasks-and-process.md#the-event-contract) with the additional active time. Count work up to the first report, not time waiting for its reply. Repeating a successful confirmation still returns `held: true` without another change. Otherwise `held` is false. Unknown attempts are still not found. Without confirmation, expiry or runner loss clears the holder without grace or extra time.

On a normal end, send pending events, close the session before the sandbox and report abandoned cleanup in notices. At the time limit close the session before retrying events. On a failed redirect start sending, close the session without waiting for a receipt, then wait before closing the sandbox. **Why.** A lost reply must not prolong the old turn. Give the run back rather than inventing a new prompt. The next eligible claim includes the redirect in a fresh session. See [steering, shutdown and retry rules](../design/runs-and-sandboxes.md#runs-runners-and-workspaces).

Keep reading the [raw transcript](../design/tasks-and-process.md#tasks-and-the-thread) through session closure. Store it before an end report, give-back, pause or confirmation. Delete the object if confirmation returns `keep: false` (unwanted or already deleted). Otherwise keep it, even when there is no row. **Why.** A write after release could restore content the control plane already removed. See [when the control loop can delete a transcript](agent-access.md#when-a-transcript-can-go).

## When a replacement is safe

Suppose the controller dies during a non-repeatable action. On [local restart](../../packages/engine/src/local/api.ts), `runner_gone` ends the previous runner's claims immediately. The action fails with `outcome_unknown` and needs a decision. Only an explicit `repeatable: true` permits automatic replay of a lost local action. Even a queued retry or a dependent stage after a kept result cannot start until the controller resolves the termination hold. A run still waiting for answers pauses instead of counting a loss.

### Keep the hold across a crash

Read held runs and [unresolved executions](../../packages/engine/src/runs/executions.ts) in one database snapshot. A holder identifies a committed claim even after cancellation. The provider and `<run>-<attempt>` identify its sandbox. Keep `run.started` and `run.spec` as the claim evidence, not a database record per command.

When clearing the holder, record any pending termination or cleanup for that run and attempt **in the same transaction**. The runner reports what remains. Loss of the lease or runner, or a timeout closing either scope, leaves both pending. A clean close needs no row. A crash must leave either the claim or its obligations. A later attempt, repeated confirmation or task end cannot erase them. Cleanup alone preserves the workspace but need not block execution.

The [controller](../../packages/engine/src/runs/admission.ts) starts with dispatch closed across all projects. A different task, provider name or read-only role proves no separation. Each claim takes the current generation before selecting work and checks it under its own task lock. Ending a held attempt without proof of termination closes dispatch and invalidates every selection **before commit**, even on a move, cancellation or decision. Renewal and grace do not. A report of a stop retires only its own attempt.

Check the generation and register each sandbox, harness or process start in one synchronous step before calling the provider outside the task lock. If loss wins, refuse the start and confirm only, even if the plug-in reports a fault. A rollback leaves the claim for the lease check. If dispatch wins, track the launch until it settles: a command can act before its start returns. The attempt owns cleanup.

Wait for every closing transaction and pending start, including overlapping writers, rollback and lost commit replies. Never lock another task. Reopen only on a new, successful snapshot in the same generation with no holder or pending termination. Reopening cannot revive an old selection. See the [dispatch races](../../packages/engine/test/runner/admission.test.ts).

### Verify termination or ask a person

Choose recovery once per controller. Verified recovery refuses to start if any provider lacks [complete coverage](../design/plug-ins.md#plug-in-interfaces). It never downgrades. Local startup explicitly selects `trusted_local` and warns that detached work can escape the process group. `run.started` records the policy and any warning. An older event without a policy proves nothing.

Under either policy [inspect](../../packages/engine/src/runner/recovery.ts) outside the task lock after launches settle. Only absence with complete coverage proves termination. An idle harness or absent local group cannot. A timeout means unknown. `execution.inspected` records machine scope, evidence and remaining risk. The first check dates the [single retry](../design/implementation.md#default-numbers) across restarts. Continued uncertainty gives `needs_person`. A later observation can change the evidence, but neither time nor changing policy clears the hold.

An occupied group needs fresh evidence of absence. Record occupancy even during grace without moving the retry. A failed probe cannot clear it. Otherwise a person may leave the hold or [accept the risk](../design/http-api.md#local-execution-recovery), even after cancellation. Require the latest escalation cursor, a masked note within the gate note limit and a human identity supplied by the control plane through `RecoveryOwner`. Under task and run locks the [first resolution wins](../../packages/engine/test/runs/recovery.test.ts). `execution.risk_accepted` records who, why, the inspection, scope and residual risk. It does not prove a stop.

Either resolution clears only this attempt's termination hold. It neither restores authority nor settles cleanup, other holds or outside writes. After resolving the last hold on a `recovery_required` startup, [restart for a fresh selection](../design/implementation.md#the-api-and-the-data-folder-in-01). Check the destination before repeating an outside write. An idempotency key, fresh session or empty list of open calls alone cannot prove what happened. See the [local restart exercise](../operations/local-restart.md).
