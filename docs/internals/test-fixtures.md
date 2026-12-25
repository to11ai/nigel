# Test fixtures

When a test restarts a runner, distinguish the state that must survive from the state that must be fresh. Follow the [testing guide](../agents/testing.md#make-each-run-independent) across cases. For commands and server settings see [test runs](../operations/test-runs.md).

## PostgreSQL databases

The [embedded server](../../packages/engine/test/setup/database.ts) migrates a template once and closes it to connections. The [fixture](../../packages/engine/test/helpers/database.ts) copies it rather than repeating every migration. Upgrade tests apply migrations only up to the requested version. Watch mode and a contributor's server also migrate each database separately: migration files can change during a watch, and an external server can outlive the run.

Use separate admin connections to create the copy, ask its clients to disconnect and force the drop, even if the disconnect request fails. **Why.** Starting the disconnect before opening the drop connection gives clients time to exit. [Keeping the admin pool open](../postgres-fixture.md) shortened this request without consistently shortening the run. Preserve independent ports, data directories and cleanup after interruption. Check that [two tasks created in fresh databases have different ids](../../packages/engine/test/engine/create.test.ts).

For every end-to-end test, fold the process events back into task state and compare tasks, runs, gates and questions with their tables. Do the same for [stored threads of earlier releases](../operations/upgrades.md#stored-threads). The fixture [checks the fold](../../packages/engine/test/helpers/fold.ts) before dropping a fully migrated database. A partial upgrade can lack columns the fold needs.

## Runner observations

Apply [the wait rules](../agents/testing.md#wait-for-the-work) to the first prompt receipt and compare prompt and delayed delivery. **Why.** Advancing time to look for the prompt can exhaust a five-second budget before PostgreSQL delivers it. Advance time to exercise a heartbeat only after observing setup.

For committed state, check the task, run and attempt in the predicate passed to [`awaitTask`](../../packages/engine/test/helpers/execution.ts). The listener starts before the first fold. A notification for that task prompts another read, even when it arrived during the previous read. Notifications can coalesce and carry only a task id, so the folded state must confirm the change. Losing the listener fails the wait. Only unmigrated cases use `untilTask`.

## Shared issue fixture

[Definition cases](../design/definitions.md#tests-of-a-definition) and integration tests use the same fake harness and sandbox scripts. Supply results, failures and workspace files by stage and entry. Keep one script per task across restarts so an interrupted attempt and its replacement see the same inputs. The [issue path](../roadmap.md#01-nigel-builds-nigel) also supplies the crash and stored-thread scenarios.

In the alpha [acceptance fixture](../../packages/engine/test/helpers/acceptance.ts), `acceptanceFakes()` supplies the start, harness, local fake sandbox, secrets and merge signal. The same stage and idempotency key replay the high finding on the first plan. The second plan gets approval. A blocking Requirements finding sends the first build back for correction. The second passes verification, both reviews and conformance approval. The signal names the request, head, target and landed commit. Only verification against the tested tree and a met outcome on that commit finish the task.

The [publication cases](../../packages/engine/test/e2e/publication.test.ts) interrupt the runner API in process, not the installed controller. Restart from a queued `pull_request` in Postgres, then lose the end report after the fake destination accepts the write. The new controller must hold the replacement until a person accepts the unresolved execution risk. The [pull request command](../../scripts/pull-request.ts) reads the destination again. Complete history identifies the same request without another write. Unknown history stops the task for a decision. Verify the thread on both paths.

## Checks across interfaces

Exercise each generic capability outside software development, without a model, login or live service. For example, run a failing command without a harness, give an editor the article without the writer's notes and publish only the approved revision.

- Test `nigel validate` and `nigel test` on fixtures independent of `.nigel/`. Both commands share CLI routing, path rules and problem reporting. `nigel test` uses the PostgreSQL startup of `nigel up` with a fresh folder. It needs neither a running deployment nor a real harness. Test the actual approval twice too: try the first digest against the revised plan.
- Accept [`reads`](../design/tasks-and-process.md#the-process) only when every context path enforces it. Try to retrieve the same hidden result and file through the prompt, both forms of `get_task`, the file catalogue, workspace and `with` in one integration test. Check that a selected producer still reaches the agent.
- For [questions and results](../../packages/engine/test/runner/questions-results.test.ts) and [artifacts](../../packages/engine/test/runner/artifacts.test.ts), compare what the harness receives with the thread through both the in-process handle and an MCP client over HTTP. Give each run its own database. Compare the local blob store and the next stage's workspace byte for byte.
- For the [HTTP API](../design/http-api.md), `pnpm check` exercises Hono in process and the typed client against a real loopback Node listener. Check headers, chunked request limits, backpressure, disconnects and reconnection. Use PostgreSQL for concurrent writes, consistent snapshots, notifications and listener recovery. Notifying readers of one task must not block writes to another. Check binary fixtures for exact bytes, interruption, removal and integrity. With fakes, create and follow a task, answer a question, inspect and approve a gate, report the merge and verify the final thread against a retained head.

## Media checks

`pnpm check` runs the [converter](../video-converter.md) and [provider-free content project](../content-factory.md) on small binary fixtures with local storage. Check playback and exact downloads of approved versions. Exercise the [file limits](../design/implementation.md#default-numbers), split secrets, interrupted transfers, disk exhaustion and concurrent work.

The converter encodes the first video and optional first audio track to H.264 and AAC. Rename the MP4 to its declared path only after FFmpeg succeeds. **Why.** An action can publish files even after a nonzero exit.

The content project keeps two raw clips and a PCM track before the three-round edit loop. Each round assembles a cut, makes a preview and decodes both. FFprobe must find 40 H.264 frames at 640×480 and 160×120 respectively, AAC and two seconds of media with starts and ends aligned within one frame (50 ms). Check the `isom` brand because FFprobe lists MP4 for QuickTime too. Only then can a person judge the preview against the brief with the catalogue. Rejecting that review or the separate release approval repeats the edit. Delivery selects both files by the current release approval.
