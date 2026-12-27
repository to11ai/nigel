# Local runner timings

To distinguish slow startup from a slow response in 0.1, read `yield* Metric.snapshot` with the runner's Effect registry in the runner process. Select `id === 'nigel.runner.duration_ms'`. Each [histogram](../../packages/engine/src/runner/timings.ts) gives count, sum, extremes and buckets in milliseconds by `operation` and `outcome` only. Never add caller labels. No collector is needed. A failed update loses the sample without changing the work or thread.

Intervals use a monotonic clock and overlap. **Do not add them or use them to charge active time.** Success means the runner observed an endpoint, not that the run succeeded.

## Startup and readiness

Both start just before adapter start, after the tool server opens. `startup` ends when the adapter returns a session. HTTP `readiness` ends at the first successful authenticated `tools/list` reply. Either can finish first. At the end of the shared wait count each observed endpoint once as `success`, a missing one as `timeout` on deadline or `incomplete` on failure or interruption. Cleanup adds neither time nor success.

## Turns

`first_output` and `turn` start with a prompted send, before receipt. A join does not restart them; `not_delivered` contributes neither. Count the first nonempty agent message the runner sees, including buffering, not the provider's first token. Discard output before an idle report that excludes the send. End the turn on the first idle report counting the message, before waiting for tool replies or background work. Record both together. Missing endpoints count the wait as `timeout` on the silence deadline, otherwise `incomplete`, except for interrupted and forced turns.

Keep separate starts until idle or attempt exit. At the [tracking limit](../design/implementation.md#default-numbers), skip new timing samples rather than delaying the work. If a send could have joined a restart, keep an early idle endpoint pending until a `next_turn` receipt confirms it. For an interrupted or timed-out reminder receipt, repeated idle for a previous turn proves nothing. Idle counting the reminder or forced close may prompt a lookup with the same key. Without idle require `next_turn`. Do not delay the session. Drop an unresolved pair at close; a new send reusing a cancelled reminder number replaces its start.

## Interrupt and cleanup

`interrupt` starts at the first interrupt request, only for supporting harnesses. Idle must include every acknowledged message, including joins and receipts during the wait, not queued sends. Acknowledgement alone is not idle. Count `success` at idle and mark the turn `interrupted`. Losing the endpoint, including to an earlier silence deadline, gives `incomplete`.

At the interrupt deadline count `timeout` and freeze the end **before** cancellation. Only the latest known turn is `forced`; if idle already closed it, use the first subsequent send even before receipt. Other outstanding turns are `incomplete`. Record after the sender stops so late receipts can still rule out joins and refusals. Idle during cancellation cannot move that endpoint.

`session_cleanup` and `sandbox_cleanup` each cover the [two waits](../internals/effect.md#plug-in-lifetimes) once: `timeout` if either expired, otherwise `incomplete` for failure or `success`. A late close adds no time. An earlier spawn timeout can leave `cleanedUp` false without changing these samples. See the [controlled timing cases](../../packages/engine/test/runner/timings.test.ts).
