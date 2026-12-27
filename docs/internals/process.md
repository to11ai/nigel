# From definition to decision

A buyer rejects a quote and gets a lower one. What keeps the first answer from deciding the second quote? Follow the [checked example](../user/reference/definitions.md#complete-example) from the definition to the task's thread. The rules here apply to local tasks from 0.1-alpha.

## Check what can still be read

Give `approve` both `signal` and `approval` in the [invalid definition](../user/reference/definitions.md#validation-errors). The [CLI case](../../packages/engine/test/cli/definition-reference.test.ts) expects `nigel validate` to exit 1 with `schema` at `/process/stages/review/loop/stages/approve`. Neither key alone is wrong. Guessing the kind could silently replace a required approval with a request for a payload.

Keep the smallest unread part separate from the rest. The [decoder](../../packages/engine/src/definition/decode.ts) can still read the stage name and common keys such as `needs`. An agent stage missing `prompt` still has its agent, dependencies and conditions. Keep checking the other stages and files. See [how much each fault costs](../design/definitions.md#definition-files) and the [partial reads](../../packages/engine/test/definition/past-faults.test.ts).

[Validate the whole definition](../../packages/engine/src/definition/validate.ts) in one pass. Give every cross-check the same data and the unread locations by file and path. Skip those parts. Never reread a file or wait for another class of problem to clear. A missing environment key merits `missing_key`, not also `unknown_environment`. An unread agent file is not a missing agent. Report the same file, path, code and message once. Only errors invalidate the definition. The [strict CLI check](../design/implementation.md#offline-validation-in-01-alpha) can fail on warnings and unchecked parts without changing their levels.

Only apply a valid definition, as a unit. A failed validation leaves the active definition alone. Keep each task on its [original snapshot](../operations/upgrades.md#compatibility), including its skills. Use the [same graph](../../packages/engine/src/engine/graph.ts) for validation and execution. Otherwise the engine could take a route the author never tested.

## Which stage can run

The [graph](../adr/0002-the-process-is-a-graph-of-stages.md) orders work, not the order of keys in a file. Through 0.1 each task starts at one top-level stage with no dependencies. Use `process.start` unless the caller chooses another start. A stage is ready only when every stage it needs has passed or was skipped. The task finishes when that holds for its whole [course](../../GLOSSARY.md#tasks-and-the-thread). The [shape check](../../packages/engine/src/definition/checks/shape.ts) rejects a join across starts or two stages that could run together.

Each loop forms a level. Inside, depend only on stages of that loop. Outside, depend on the loop. A loop can hold another loop. Names are unique across levels so expressions can read the latest result of an inner stage. A dependency orders work, not access: [`reads`](../design/tasks-and-process.md#the-process) limits which producers supply an agent's context. It does not isolate a [local agent](agent-access.md).

A loop has no result of its own and cannot declare `passes` or `stops`. Its `when` can still read an earlier agent's result and skip every approval inside the loop. The [`own_report` warning](../design/tasks-and-process.md#the-process) does not cover that condition.

The [walk](../../packages/engine/src/engine/walk.ts) checks `when` before the [entry limit](../design/implementation.md#default-numbers). False skips the stage without an entry, run or new result. The thread records the condition and [what it read](../../packages/engine/src/engine/conditions.ts). An evaluation error needs a decision, never a skip.

Count entries across all rounds and enclosing loops, including entries of loops themselves. An automatic entry beyond the limit needs a decision at that stage (`max_visits`). An [owner's move](../design/tasks-and-process.md#the-process) bypasses both checks for the target and its enclosing loops, not for the next automatic entry.

## What rejection changes

At the first `approve`, the [gate](../../packages/engine/src/engine/gates.ts) binds the quote payload, not a description of it. The [digest](../design/tasks-and-process.md#what-an-approval-binds) binds the subject to one task, gate and entry. Even identical content at a new opening needs a new decision. Check the submitted digest against the stored one under the task lock. The local user holds both roles. Recording a role does not prove independent review, and a digest does not prove anyone read the subject.

**A rejection is an accepted answer.** In one [task transaction](transactions.md), keep the [answer](../../packages/engine/src/engine/answer.ts) and any note, remove the timer, record `gate.answered` and advance the task, including all events and intentions. The result has `rejected: true` and `approved: false`. Check `stops` before the verdict: true needs a decision immediately, even in a loop. Check `passes` only if the stage passed by kind: a valid agent result, a successful command with exit zero, an approval or a received signal payload. No expression can turn a rejection into a pass.

In the example nothing stops the task. `stage.not_passed` ends the nearest loop's round. `loop.round_started` starts round two of the **same entry** of `review`. Reopen all its stages, including nested ones. Start with the stage that needs nothing and check each `when` again as the stage becomes ready. Keep earlier results and entry counts. `quote` gets its second entry, then `approve` opens on the revised quote. Compare the [decision tests](../../packages/engine/test/engine/decisions.test.ts): when the first stage is an agent, the same change queues its new run.

The loop passes when every stage passes or is skipped in one round. Each new loop entry starts at round one. If the [last allowed round](../user/reference/definitions.md#stages) ends without passing, the task needs a decision at the loop (`not_passed`). Never restart an outer loop on exhaustion of an inner one. That would repeat the same work before a person heard about it. Outside a loop, a stage that does not pass needs a decision at that stage.

**A refusal is not a rejection.** Sending the first digest to the second opening gives `digest_mismatch`, not a result. Record the [refusal](../design/tasks-and-process.md#the-process) and leave that opening alone. If removal emptied the subject, the answer instead records `subject_removed` and expires the opening. The deadline alone refuses nothing: a valid answer can win until the expiry worker changes the row.

**Expiry gives no verdict.** Nobody judged the work. Keep any earlier result and record `gate.expired` then `task.needs_decision` (`gate_expired`), without `stage.not_passed` or ending a round at any depth. Asking the same person again would only repeat the work. A run that fails for good likewise gives no verdict and needs a decision. A normal nonzero command exit, by contrast, can give a result without passing. See the [expiry cases](../../packages/engine/test/engine/expiry.test.ts) and [action exceptions](../user/reference/definitions.md#actions-and-agent-stages).

Check the whole [case path](../user/reference/definitions.md#test-cases), not just the final state. Skipping an approval can still finish a task. [Two rejected drafts](../user/guides/handle-rejection.md#stop-when-neither-draft-passes) show why the last entry and the stage needing a decision can differ. For files, also [check the delivered bytes](../../packages/engine/test/cases/editorial.test.ts): a replacement at the same path is not the version that passed the gate.

## Where composition changes the rules

Keep [later keys](../../packages/engine/src/definition/later.ts) out of the published schemas. Recognising a key to explain why validation rejects it does not make it [supported syntax](../user/reference/definitions.md#stages).

- A separate action can check an agent's work today. The [0.2 check inside a stage](../design/tasks-and-process.md#checks-parallel-stages-and-sub-processes) would save a new run but use the agent's own workspace. It cannot supply independent proof.
- The same design covers 0.4 parallel stages, multiple starting stages, one run per item and sub-processes. A join has to distinguish a skipped stage from unfinished work. The [reference model issue](https://github.com/to11ai/nigel/issues/104) leaves questions open, including what happens to other work when one stage stops and how a sub-process that does not pass affects an enclosing loop. Do not infer those answers from today's single path.
- A [shared session](../design/tasks-and-process.md#stages-that-share-a-session) in the 0.4 design carries earlier turns, not just recorded results. A reviewer in the author's session would inherit the author's assumptions. [Which retained inputs a later stage may see](https://github.com/to11ai/nigel/issues/915) is a separate question from keeping its workspace alive.
