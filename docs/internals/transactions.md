# Task transactions

Two requests answer the same gate. Only one answer can advance the task, even if both clients read the same open gate. The [answer](../../packages/engine/src/engine/answer.ts) must check the current entry and digest **inside** [`withTask`](../../packages/engine/src/store/with-task.ts), not just when displaying the subject.

1. Lock the task, then read [decision time](#time). Use the transaction connection `tx` for every statement, including reads. The body takes no services: compute and use the database only. A slow file, network or plug-in call would hold up every other writer of this task.
2. Commit the answer, `gate.answered`, the resulting task state and every intention together. An intention is work to do next, such as queuing a run or opening a gate with a timer. A second answer must face the new state. Saving a task without an event is a defect. Bookkeeping that leaves the task untouched needs no event.
3. Only after commit may workers act, under the [repository rules](../../AGENTS.md#code). Each background action has a row. Claim it and recheck under the task lock that it is still wanted. Only [unwanted raw transcript object deletion](../design/tasks-and-process.md#tasks-and-the-thread) skips both. Delivery outside Postgres is at least once: make repeats safe, give each external call an idempotency key and [recover an uncertain effect](../design/external-effects.md) before deciding whether to repeat it.

Use [`database.transaction`](../../packages/engine/src/store/database.ts) with an Effect body. Success commits; failure or interruption rolls back. The body's error survives unchanged. A [lost reply](effect.md#errors) is not evidence of rollback. See the [transaction tests](../../packages/engine/test/store/database.test.ts).

## Time

Read [`TransactionClock`](../../packages/engine/src/store/transaction-clock.ts) once on `tx` after acquiring the lock. `clock_timestamp()` measures the call; transaction start can precede a long lock wait. The [task lock test](../../packages/engine/test/store/with-task.test.ts) samples the database clock before releasing the lock and checks that the waiting task uses no earlier time. A lease check alone reads time at the start and saves that time in a separate transaction **after** its changes. Otherwise a crash halfway through could make the next check look timely. Follow the [clock restrictions](../../packages/engine/AGENTS.md#tasks-writes-and-time) and use the [test clock](effect.md#tests) in tests.

## Ownership

An existing task change writes its own rows and takes no lock another task change can need. Follow the [engine rules](../../packages/engine/AGENTS.md#tasks-writes-and-time) for lock order, the sole cross-task write (`unblock`) and checking the current attempt. Record explicit row locks in the [lock guard](../../packages/engine/test/guards/named-locks.test.ts). Never retry a deadlock. It indicates a defect and holds both tasks up until Postgres detects it.

- Store [large text](../../packages/engine/src/store/content.ts) by task and digest, even when two tasks contain identical text. Write each reference and its content in one statement. Delete unreferenced content in the task change. **Why.** The same lock excludes a concurrent reference. Sharing content across tasks would let two writers lock two texts in opposite orders.
- A transcript must name its run and the run's task together. Removal looks it up by run and retention by task; both must hold the same lock. See [migration failures](../operations/upgrades.md#migrations).
- The application role can insert events but cannot update or delete them. Only two database functions may replace a payload with a removal mark or delete stream events of ended tasks. Each requires the [authorising event](../design/tasks-and-process.md#what-the-thread-proves).

## Identifiers

Use [control-plane ids](../../packages/engine/src/store/ids.ts), never database counters. A restored database must not reuse an identity that still exists outside it. A project (`prj_`), task (`tsk_`) or run (`run_`) gets a random UUIDv7 (RFC 9562) with a time prefix, encoded in 26 lowercase Crockford base-32 characters after the kind. The result fits in a URL, branch or file name. Within one kind the time sorts first; it does not order simultaneous events.

For example, `prj_01m8xj3jm0ebsacsd61g9d528r` stays the same after a rename. [Human references](../design/tasks-and-process.md#tasks-and-the-thread) like `api#42` use the project name and an increasing project-local number. Identify an attempt by run id **and** attempt number, including in run events and sandbox names.
