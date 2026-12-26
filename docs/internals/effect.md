# How the code uses Effect

When a new caller reaches the engine, it must get the same input checks, errors and transaction guarantees as existing callers. Follow the [Effect decision](../adr/0001-effect-as-the-programming-model.md) and [import rules](../../AGENTS.md#effect).

## Services

Use [`Database`](../../packages/engine/src/store/database.ts) as the model. Extend `Context.Service<Name, Shape>()` with id `@nigel/engine/<folder>/<Name>`. Expose only nigel and Effect types. Refer to the shape as `Name['Service']`. Use `Effect.fnUntraced` for reusable generators and `Effect.gen` inside functions.

Acquire resources in a static factory with `Effect.acquireRelease` and return `Name.of(...)`. Wrap the factory in a static `Layer.effect` layer. Start it with `Effect.provide(Name.layer(...))` and consume it with `yield* Name`. Keep the factory available separately: one test scope may need two connections with different roles. In a [transaction](transactions.md), pass the connection explicitly rather than looking up the service again.

## Errors

Use `Schema.TaggedError` with the class name as tag. The tag already distinguishes the type; do not add a brand. At an outside boundary translate a rejected promise in `Effect.tryPromise`, keeping the message, cause (`Schema.Defect()`) and any stable code. Branch on tag, code and violated constraint, not localised messages. The [API](../design/implementation.md#api-and-cli) has its own codes.

Distinguish a statement the server refused (`DatabaseError`) from a connection lost before the answer (`NoAnswerError`). Only for driver disconnects without codes may the database wrapper recognise the text. The [database tests](../../packages/engine/test/store/database.test.ts) check those messages against the installed driver. Misclassifying a lost answer can drop work.

## Inputs

Declare each way into the store, engine or runs with the function for its kind of caller, not its folder: `ownerInput` for an owner, `runnerInput` for a runner and `storeInput` for a read or change of the store. This includes exports not yet called. Accept plain values, decode a `Schema.Struct` with the [storage-safe types](../../packages/engine/src/store/input.ts) before running the body and use only decoded text, even for positional arguments. Bound the cost of decoding **before** walking untrusted lists, as in [event batches](../../packages/engine/src/runs/append.ts). Bounds read no state.

Reject U+0000 according to [the input contract](../design/implementation.md#states-and-events). A text fault identifies its member in the caller's tagged error; a bad name identifies nothing. Only `storeInput` answers a bad cursor with `CursorError`. A function with its own response must handle every fault, using the original arguments for that response only. A shape the TypeScript caller guarantees is a defect if wrong. See the [declaration and exception rules](../../packages/engine/AGENTS.md#inputs-events-and-storage). Keep imports explicit so the guards can identify callers. Review nested fields and the choice between a name and text by hand.

Model input has no such shape guarantee. Check the attempt **before** interpreting a tool name or decoding its arguments with [`toolArguments`](../../packages/engine/src/engine/tool-arguments.ts). A shape error takes precedence over a zero character. Make invalid map keys safe to show in the reply. Check submitted results and action result files under the task lock so a refusal can append `result.rejected`.

## Tests

Use `it.effect` from `@effect/vitest` for a [scoped test](../../packages/engine/test/effect.test.ts) and `Effect.flip` to assert error tags and fields. For database work, [`yield* testDatabase`](../../packages/engine/test/helpers/database.ts) supplies fresh migrated contents with both roles. Tests can share only the [server and migrated template](test-fixtures.md#postgresql-databases). Use `testTransactionClock` with `TestClock`; create fakes inside effects and wait with `Effect.sleep` so virtual time controls them. Follow the [testing guide](../agents/testing.md) and [test server settings](../operations/test-runs.md#use-a-test-server).

## Plug-in lifetimes

[Plug-ins](../adr/0003-plug-ins-live-in-the-repository.md) share one copy of Effect. Keep adapters and providers as values. The [registries](../../packages/engine/src/runner/plugins.ts) used for lookup must also supply the names and supported versions at claim. Reject duplicate names and report missing ones as tagged errors. A method requires at most a scope; supply other dependencies when constructing the plug-in. Use the [process guard](../../packages/engine/AGENTS.md#execution-and-access), not Effect's unstable process API, in 0.1.

One scope owns each session or sandbox, including work that outlives a method call. Do not add a second close method. Bound the **wait** for scope close: a finalizer itself can run indefinitely. Even on failure, stop remaining processes together with a separate wait of the [same limit](../design/implementation.md#default-numbers). Stop just the session's processes for an adapter, all the sandbox's for a provider. A spawn scope may stop a process earlier. Any timeout leaves `cleanedUp` false even if close finishes later.

The [runner](../../packages/engine/src/runner/runner.ts) closes the session or action command before the sandbox. Keep the [transcript reader](run-lifecycle.md#interruption-and-confirmation) in the attempt scope so it can outlive both. Close the runner scope like a crash, without a report. Use the explicit [orderly stop](../design/runs-and-sandboxes.md#runs-runners-and-workspaces) to report instead: waiting on an unavailable database in a finalizer could hang shutdown. See [local timings](../operations/runner-timings.md) for what the waits measure.

## Attempt boundaries

- Keep claims independent of heartbeats. An idle session cannot give way while sending an answer. During handover renew both leases but count one place. Only the replacement waits for the pause report. After successful cleanup, a success report may overlap the next claim. Keep the attempt in the heartbeat until that report returns. When the engine ends an attempt, [confirm the end](run-lifecycle.md#interruption-and-confirmation) before freeing its place. Stop must still await both reports and give back a replacement waiting for its place.
- Watch for sandbox loss from creation through execution. Charge [file restoration](../../packages/engine/src/runner/restore.ts) to active time, pause for `start` commands and resume with the remainder. Exhaustion during restoration means `timeout` for an action, `budget_time` for an agent. Actions use no adapter, tool server or steering messages.
- Keep the [engine tool catalogue](../../packages/engine/src/runner/catalogue.ts) in order on both paths. In-process discovery needs no listener. `run.tools` records the canonical digest of each name, description and input schema. The engine counts questions across calls and checks results against the stage schema, not a static tool limit.
- Name a sandbox `<run>-<attempt>`. For delivery use `<run>:<attempt>:<kind>:<number>` with independent `message`, `batch` and `call` counters starting at 1. Follow the [attempt rules](../design/runs-and-sandboxes.md#runs-runners-and-workspaces) for steering, accepted results, refusal and termination. A cancelled run keeps no result on its row or in `run.ended`; an earlier `result.submitted` stays in the thread. Report abandoned cleanup after closing the scope even when startup returned no handle. Keep at most one masked notice per fault.
