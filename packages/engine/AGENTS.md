# Engine rules

Apply the [repository rules](../../AGENTS.md) too. Paths here start at `packages/engine/`. Before changing or reviewing the engine, read the sections linked for every part you touch.

## Definitions and processes

- For validation, stage order, loops and gates read [From definition to decision](../../docs/internals/process.md) and the [graph decision](../../docs/adr/0002-the-process-is-a-graph-of-stages.md). For approvals also read [what an approval binds](../../docs/design/tasks-and-process.md#what-an-approval-binds).
- Check [supported syntax](../../docs/user/reference/definitions.md) for language changes. Read the affected contracts in [Definitions and skills](../../docs/design/definitions.md) and [The process](../../docs/design/tasks-and-process.md#the-process), including later requirements. Flag any change that would reject a valid definition and propose a new version. Only a person can approve changing the version. Keep `v1` during early development.
- Report each fault once and name every participant. Stages meeting at one stage are one problem there, not one per pair.
- Keep time, memory and problem count linear in definition size up to its limits. Cover the worst case of every stage walk in `test/definition/scale.test.ts`. If a check cannot meet this bound, set a limit in its issue before writing code.

## Tasks, writes and time

- Read [Tasks and the thread](../../docs/design/tasks-and-process.md#tasks-and-the-thread) and [Task transactions](../../docs/internals/transactions.md). Saving a task without an event is a defect. Bookkeeping that leaves the task unchanged appends nothing. Examples include an `unblock` claim when the task is no longer blocked or another need is unfinished, counting a failure before the last attempt, marking a raw transcript object deleted, a repeat refusal by the same person at a gate or a timer finding its gate closed.
- Only finishing or cancelling a task may write another task's row: add one `unblock` row for each blocked task that needs it, without locking that task. Claim each row and unblock under that task's lock alone. Take multiple task locks in id order. Record each explicit row lock and what it locks in `test/guards/named-locks.test.ts`. Never retry a deadlock; it is an engine fault.
- For runs, leases and recovery, read [who may write](../../docs/internals/run-lifecycle.md#who-may-write) and [when a replacement is safe](../../docs/internals/run-lifecycle.md#when-a-replacement-is-safe). Name the attempt on every run write. In the writing transaction lock the task first, then the run, and check the attempt is current.
- In `src/store`, `src/engine` and `src/runs`, read time only from `TransactionClock` inside the transaction after locking. Only the lease check reads time at the start and saves that time in its own transaction after its changes. Use `clock_timestamp()` in production, `testTransactionClock` and `TestClock` in tests. Never read Effect's `Clock`, argumentless `Date`, `now()` or `current_timestamp` there. Follow [Time](../../docs/internals/transactions.md#time).

## Inputs, events and storage

- Read [States and events](../../docs/design/implementation.md#states-and-events). Reject a zero character as an input fault; a name containing one identifies no task, project, run or content. Declare input schemas with the caller's [input function](../../docs/internals/effect.md#inputs) and `Text`, `Name`, `StoredJson` or `TextMap`. Justify missing declarations in `test/guards/ways-in.test.ts` and self-checked texts in `test/guards/typed-inputs.test.ts`. Add a case to `test/engine/zero-character.test.ts` for every new way in.
- Generate project, task and run ids in the control plane per [Identifiers](../../docs/internals/transactions.md#identifiers), never from database counters.
- Ship an event's class, version and payload schema with its first writer: register it in `src/store/event-types.ts` and generate the file under `schemas/events/`. Payload changes require a new version; until 0.1 ships keep every version at 1. Read [Upgrades](../../docs/operations/upgrades.md) for schema and migration changes.
- Add tables, columns and grants only through new files in `src/store/migrations/`. Never edit a merged migration. No sequences, `serial`, identity columns, `nextval` or defaults that read a clock.
- In `removePayload`, clear every column or table holding text or values from a payload or anything derived from them. Name each in the no-retained-text test in `test/store/removal.test.ts`. This is removal, never erasure. Follow [What the thread proves](../../docs/design/tasks-and-process.md#what-the-thread-proves) for allowed digests and salts. List each digest statement, its inputs and what removal does to it in `test/guards/digests.test.ts`.

## Execution and access

- For execution read [harness startup](../../docs/internals/run-lifecycle.md#starting-a-harness) and [interruption](../../docs/internals/run-lifecycle.md#interruption-and-confirmation). Read [Runs and sandboxes](../../docs/design/runs-and-sandboxes.md) for the detailed execution, permissions and storage contracts. Only `src/sandbox/process-guard.mjs` imports `node:child_process`. Pass `startProcess` an explicit environment, never the runner's.
- For tools, permissions or secrets, read [Agent access on a trusted machine](../../docs/internals/agent-access.md). For transcript or task file cleanup, read [when a transcript can go](../../docs/internals/agent-access.md#when-a-transcript-can-go).
- Follow [Plug-ins](../../docs/design/plug-ins.md) and [the plug-in decision](../../docs/adr/0003-plug-ins-live-in-the-repository.md). Keep plug-ins in this repository. Write `src/harness/types.ts` and `src/sandbox/types.ts` with Effect. Expose no outside protocol types or library types except Effect's.
- For identity, roles and steering read [People and boards](../../docs/design/people-and-boards.md). For writes outside nigel read [External effects](../../docs/design/external-effects.md) before deciding whether a repeat is safe.
