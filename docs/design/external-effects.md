# External effects

From 0.2 the same recovery rules govern [mediated MCP tools](runs-and-sandboxes.md#external-mcp-sessions) and connector tools. They also govern [connector stages](tasks-and-process.md#the-process) from 0.3. The integration knows how the destination acts. The engine keeps the intention and the evidence across attempts. Through 0.1 a local action that writes outside nigel owns its own recovery.

Repeating a request, recovering what happened and keeping a business action unique are different problems. A destination can ignore a repeated request and still create two issues when a replacement agent asks again under a new key. Where the process must guarantee an action independently of agent judgement, give it an explicit step with typed inputs and any required gate.

## What identifies a write

A protocol request identifies one exchange. An invocation identifies one accepted call across exchanges. The effect key identifies the intended change across attempts. The control plane makes the invocation id and scopes the effect key to the stage entry, approved operation, destination and account. A connector stage with one operation can use the entry key. Several writes in one entry need distinct keys.

Where the action needs a business identity, the integration requires a stable discriminator. For example, the agent can name which finding needs a follow-up. The same identity and equivalent canonical arguments let the caller recover earlier work. Different arguments under that identity are a conflict. Equal arguments alone never establish identity. Argument comparisons follow the [content and digest rules](tasks-and-process.md#what-the-thread-proves).

## Which writes can overlap

The integration derives the external subject from trusted configuration and validated arguments, including the destination and account. A connector and an MCP server that can establish the same subject use the same identity and conflict rules. Claim no protection across paths whose subjects cannot be matched. An operator can prohibit overlapping write access.

The approved operation says when overlap is safe:

- **Independent:** neither operation can invalidate the other's intended effect.
- **Conditional:** the destination checks the required condition as part of the write. Report a failed precondition separately. Never substitute a newer revision.
- **Exclusive:** the operation requires a guarantee that prevents overlap. Refuse it without one.
- **Unspecified:** assume no protection for consequential writes.

Keep [locks local to a task](../internals/transactions.md#ownership). Across tasks rely on atomic guarantees at the destination, such as a unique name or a conditional update. **Why.** A read can go stale before the write. Even a lock across all tasks could not stop a person from changing the resource directly.

## What an integration must prove

Before approving automatic recovery, record the operation and contract versions, subjects, identity and overlap guarantees, destination contract, evidence for each conclusion, lookup limits and behaviour under cancellation, timeout and expiry. Exercise those claims with injected failures. A tool description, a harness qualification or observed duplicate suppression alone cannot establish a guarantee. An MCP server without that proof can still offer approved reads and explicitly accepted manual recovery where the operation otherwise qualifies.

Qualify recovery of a reference, confirmation of success, failure or absence and detection of duplicates separately. A lookup may prove success without ever proving absence. Where permitted, attach an opaque, independently generated correlation marker. Prefer native metadata, disclose changes to authored content and include no secrets, task text or content-derived identifiers. Check destination evidence such as the posting application and resource history. A copied marker proves no authorship. Report multiple plausible matches as ambiguous.

Check permission, visibility, pagination, retention and availability before interpreting a miss. A `404` alone proves no absence. Track the windows for duplicate protection, authoritative observation, credentials, resource retention and local content separately. Prioritise evidence about to expire within rate and cost limits. Later deletion does not undo a confirmed creation. Recreating the resource requires a new decision unless the contract expressly maintains the desired state.

## Delivery of notifications

Treat external writes as consequential by default. Only trusted configuration can relax delivery for an informational notification. A duplicate-tolerant notice allows bounded repeats with declared duplicate risk. For best-effort delivery, record uncertainty and continue without repeating. Neither policy can determine a process transition. A consequential message still requires recovery or a decision. The [outbox](tasks-and-process.md#tasks-and-the-thread) retries work within these rules.

## Examples of the boundary

- **Merge.** Bind approval to the head, the tested head and base together, or admission to a queue under its rules. An expected head alone cannot protect the base. Require enforcement of the approved condition and a fresh check or approval when it no longer holds. Distinguish request, acceptance, queue entry, merge and identification of the resulting commit. Require the point the process names.
- **Release.** Verify the actual tag target through annotated tags and check the required release attributes, including draft or published state. Refuse conflicts. Never move a tag implicitly or claim atomic protection from a separate check.
- **Deployment.** Name the revision, disable implicit merges and preserve required checks. Report unexpected additional mutations separately. A deployment request and a change to an environment have separate contracts. Only the deployment system or its approved reporting path can establish the latter. One request record proves nothing about the number of downstream executions.

## What the worker records

An approved read has an invocation id, a permission check, limits, cancellation and a record of its use and cost where known. It needs no mutation intention. A write requires an approved recovery contract. Neither a server hint nor a request id supplies one.

1. Under the task lock and then the run lock where applicable, check ownership, permission and intent. Commit the intention and its event together. The write is `pending`.
2. A worker claims the row. The claim alone authorises no dispatch. Recheck the current attempt where applicable and that the write is still wanted. Commit `dispatching` before calling the destination outside the transaction. A crash from this point can leave an unknown outcome even if the worker sent nothing.
3. Record the outcome in another transaction before returning it. `succeeded` and `failed` require evidence of the outcome. `cancelled` requires withdrawal before dispatch or confirmation of no effect. When the write may have happened and the evidence cannot settle it, the outcome is `unknown`.

The connection owns no write. Keep delivery of the answer separate from execution. A later attempt gets the known outcome and any surviving safe reference. Never repeat a write merely to deliver its answer again.

Give each dispatch its own id, deployment incarnation, authority, times and evidence. Attach replies to that dispatch. Keep the applicable destination key on repeats. Spend a replay allowance when committing authorisation, even if the worker dies before sending. A claim spends nothing.

Disable hidden resubmissions in transports nigel controls, including on credential refresh and redirects. Refuse a redirect that changes destination or authority. Qualify and account for permitted repeats. For an opaque server qualify its observable guarantee without claiming to count its internal requests.

For a compound operation require atomic execution, independently recoverable steps, convergence under partial completion or explicit acceptance of manual recovery of partial changes. Prefer separate steps across systems. Record completed, failed and uncertain parts, references and permitted actions in the evidence. Failure of the objective says nothing by itself about which changes took place. Keep the strongest fact proven even if the reply is truncated or the typed result invalid. Recover the reference or repair the result separately.

## When a repeat is safe

The worker first reads the recorded outcome, then tries to recover an existing reply, then checks the destination. Only then may it repeat under a verified contract. These guarantees can overlap:

- **Keyed.** The integration establishes how the destination receives the key, its scope and validity period, what a conflict does and how to retrieve the result. An expired or unknown guarantee cannot justify replay.
- **Convergent.** Repetition establishes the intended state without an additional effect. Check the preconditions again, including changes made in the meantime.
- **Reconcilable.** An implemented check distinguishes confirmed presence or absence from a pending, ambiguous or unavailable observation. An empty search of a delayed index proves no absence.
- **Manual.** An operator explicitly accepts manual recovery with a warning. The worker never repeats an uncertain write on its own. Refuse unsupported and unclassified writes.

Check ownership immediately before dispatch and withdraw old authority where possible. A database lease cannot stop a suspended worker from sending later. Before relying on absence, establish that no earlier dispatcher can still send and no earlier request can still complete, unless overlap is demonstrably safe. Killing a worker cannot withdraw a request already received. Without sufficient evidence require a decision. An exception requires explicit acceptance of the risk.

## Who recovers a write

The control plane owns recovery. Any eligible worker can claim it, including after loss of the original sandbox or session. If indispensable session state is gone, require a decision. Bind the effect to the approved contract and version. A replacement implementation must explicitly support the original argument, destination, key, lookup, precondition and evidence rules.

Obtain fresh, narrowly scoped authority for the original account and destination. Prefer read-only reconciliation. Report revoked access. Never inherit the attempt's authority or expand it to recover. Replay requires current write permission and the original dispatch checks, even after a recovery worker loses its lease. Immediately before dispatch allow for clock uncertainty and delivery delays. If the key's remaining lifetime cannot safely cover arrival, it no longer justifies replay.

## What can continue

The engine checks outstanding writes and accepts a result under the same locks as it uses to accept a write. Include the work of native sub-agents. If a write is outstanding, tell the agent which one and refuse the result without counting a malformed result. Accepting a result closes that attempt to further writes through external tools.

Fix the objective before dispatch. When submission itself is the objective, authoritative acceptance can settle the write only once the engine has durably recorded the operation identity or recovery path, observation owner, authority, retention and remaining obligations. When the objective is the completed change, the same receipt leaves the write outstanding. Neither case waives a separate hold.

Recover each effect separately before advancing the affected stage or starting a replacement attempt. Keep an otherwise valid result while recovery runs. A kept result, a pause, an answer or a retry cannot bypass recovery. The same rule holds on lease loss, give-back, harness failure, a cold pause, redirect, budget exhaustion and cancellation. The reason for stopping determines what may follow recovery. Without mediated writes the usual [replacement checks](../internals/run-lifecycle.md#when-a-replacement-is-safe) and [retry rules](runs-and-sandboxes.md#runs-runners-and-workspaces) apply.

Stop dependent work. Independent branches can continue. Block a conflicting write to the same external subject and refuse a consequential write when independence cannot be established. Keep the confirmed outcomes of sibling operations. A replacement attempt receives the surviving outcomes and references.

A confirmed tool failure goes back to the agent, which can correct its request within the identity, permission and budget rules. A connector stage follows its typed outcome. Once the last effect clears, recheck the task under its lock. Continue automatically only as the current result, answers, redirect, budgets and other decisions permit. Never restart a cancelled task.

A redirect closes the superseded work to new writes and withdraws its pending writes in the redirect transaction. Seek cancellation where supported for writes already authorised for dispatch and establish their outcomes before conflicting work proceeds. Cancelling the task ends process execution immediately. Withdraw pending writes and continue collecting evidence without automatic replay. Compensation, such as closing an issue, is a separate action with its own authority, preconditions, effect key and recovery.

## Asynchronous external operations

An integration can expose ordinary job tools. Where qualified, a call can return a scoped operation handle and current status after a [short observation wait](implementation.md#default-numbers). The declared result must allow this. Stopping a wait neither cancels the job nor submits it again. A synchronous timeout creates no job. Observation by a caller, execution, recovery and result retention have separate deadlines.

The operation belongs to its task and originating stage entry. Keep its original project, run, attempt, delegated execution, invocation and contract revision where applicable. A later entry inherits no outcome. Another stage needs an explicit authorised reference. Keep the operation handle distinct from the external reference, invocation, effect key, individual dispatches, observations and waits.

The control plane follows durable work across attempts without model polling. Use the same observation and evidence for a write as for its recovery. Respect destination delays, quotas and expiry. Check for missed notifications. A replacement worker obtains fresh authority for the original destination and account. Several authorised callers can wait on one operation. Losing a worker or waiter neither cancels nor repeats the work.

Enable `io.modelcontextprotocol/tasks` only on a path qualified for immediate and deferred results, `tasks/get`, expiry, reconnection, attribution, authority, cancellation and input handling or refusal. An unexpected task response without negotiation is incompatible. Preserve effect evidence. Map `input_required` through approved interactions only. Distinguish information, permission, business approval and secure credential handling before `tasks/update`. Request job cancellation with `tasks/cancel`. Neither acknowledgement nor protocol completion proves the business outcome.

### Waiting for operations

Eligible assignments get `operation_get` and `operation_wait` separately from the seven engine tools. Resolve a nigel handle under current authority, never an arbitrary destination id. Report execution, observation freshness, wait outcome and result availability separately. Access to results, notifications, cancellation and input depend on the binding. Cancellation needs separate authority from an operator, the process or an explicitly granted integration operation.

`operation_wait` observes briefly unless the agent requests `yield: true`. In 0.2 an assignment can have one active voluntary yield. Validate the whole set before registering it. A retry of the same request finds the same wait. The reply does not prove that execution stopped. Recheck readiness under the task lock before releasing the runner. Accepting the final contribution retires the voluntary wait but leaves process requirements in force.

An agent can request a wait. A process can require an outcome through its existing stages. Both use the same evidence. Each durable wait has its own occurrence id, absolute deadline and fixed set of operations. `all` waits for all to settle and `any` for at least one. Report individual outcomes. A known failure settles a wait without establishing success. Uncertainty is no terminal failure. Never cancel siblings or add new operations to an existing wait.

Under the task lock register the wait and check existing evidence in one transaction. When recording completion, commit any resulting wake intention with it. Recheck the entry, assignment, occurrence and current process conditions before acting. An early resume checks the same wait without restarting its deadline or prompting for pending work. A wake cannot answer a gate, submit a result or bypass recovery. Independent branches can continue.

Return immediately if satisfied. Otherwise allow a short observation, warm wait, safe release or explicit refusal. Before releasing the runner, preserve context and workspace evidence and establish durable operation identity, an external reference or recovery path, execution terms, observation intention, authority and effect evidence. Account for remaining local dependencies. A released assignment spends no model tokens. Request capacity, runner slots, observation capacity, outstanding jobs and financial reservations end separately.

### When external work can outlive a task

Block successful completion on outstanding obligations by default. Distinguish the required condition (acceptance, terminal outcome, available result or resulting external state) from what proves it. The project can strengthen the integration's requirement. Only an explicit satisfied contract can leave work running after success. It names the remaining owner, observation and cost limits, cancellation rights, result retention and what happens when observation expires. An agent cannot detach work to waive an obligation. [Outstanding writes](#what-can-continue) keep their own restrictions.

## Evidence and decisions

The contract names the completion condition and what proves it. A receipt can prove that a deployment was requested. A successful deployment requires its final status. Observe long operations through durable work without keeping a model session alive. An authoritative operation record or a verifiably linked resource can establish attribution. Observing the desired state suffices only when the operation requires that state alone. Similar text, timing and an agent's assertion never establish success.

An earlier runner may supply a reply tied to an authorised dispatch. Validate the association and record the evidence separately. The runner cannot change the run or authorise another dispatch. Contradictory evidence reopens the concern. Preserve earlier decisions and outcomes, identify affected resources, notify the owner even after the task ends and block dependent consequential work. Never compensate automatically.

Recovery uses no model. It has separate time, request and cost limits. Account for it separately. Use the [background retry schedule](implementation.md#default-numbers) for transient observation failures. A pending operation follows its observation schedule and deadline without counting a failure. Respect destination delays. Request a decision at the limit. A limit says nothing about the outcome.

Show owners outstanding effects across tasks, including ended tasks. For each, show the operation, destination, account, originating work, evidence, recovery attempts and remaining risks. Distinguish confirmed success or absence from a person's attestation, acceptance of a specific risk or abandonment of further work. A decision can permit progress without changing the evidence.

Under the task lock check that the evidence still matches what the owner saw. Refuse a stale decision and show what changed. A risky retry requires explicit acceptance of the duplicate risk for one additional dispatch of this effect, bound to the arguments, destination, account and evidence. Record who decided, when, why and what they authorised. Neither a general approval nor a stage retry suffices.

At dispatch recheck intent, evidence, permissions, destination, account, arguments, preconditions and [expiry](implementation.md#default-numbers). Never renew a risky retry automatically. Investigation deadlines do not close evidence intake. Sufficient late proof resolves the concern and invalidates stale authorisations. Abandonment stops pursuit without proving absence, satisfying required success, freeing conflicting work or discarding late evidence. An owner must separately resolve a process that still requires the result.

Keep the structural history as process events beyond stream retention. Apply [removal](tasks-and-process.md#what-the-thread-proves) to intentions, arguments, replies, derived digests and evidence, including queue views, incident groups, caches, diagnostics, unsent notices, summaries, indexes and derived correlation material. Explain which copies outside nigel the destination can delete. Never reconstruct removed content. If equivalence or safe replay can no longer be established, stop automatic replay and request a decision.

## Operating recovery

Persist the health hold, triggering window, reason, scope and evidence across restarts. An operator releases it explicitly. Record the boundary: even claimed work cannot gain dispatch authority during the hold. Seek withdrawal of already authorised work and report how many dispatches may have escaped.

Measure [deadlines](implementation.md#default-numbers) from the relevant recorded event, including downtime and holds. Recheck expired guarantees before work resumes. A qualified operation can set observation intervals and deadlines within operator limits. Count each dispatch separately against the same effect. Neither a new worker nor a task retry renews the allowance. Charge recovery requests, sandbox time and known costs separately to the originating task even after it ends. Apply operator limits to paid work. Unknown cost differs from zero.

**Execution expenditure (0.2).** Bind business expenditure to the approved arguments, require the destination to enforce the limit and verify the result. Approval of that amount gives no authority to spend it on execution. Keep the [model relay](runs-and-sandboxes.md#what-an-agent-can-reach) on its own allocation rules.

Record known expenditure and uncertainty even without a monetary ceiling. Under a hard ceiling, before dispatch require a qualified upper bound covering automatic downstream charges and mandatory paid recovery, or independent authority for the recovery part. Include possible duplicate charges on a repeat. Refuse incompatible currencies, estimates without a bound and unbounded liabilities. Use exact amounts and round bounds up. Under the task lock count confirmed charges and still committed amounts once against the originating task. Preserve totals that the thread can reconstruct. No automatic top-ups, refund recycling or conversion between currencies.

A provisional report releases nothing. Keep the maximum through cancellation, runner loss and job completion until proof of no charge or a final bill. Book that bill once and release only the unused remainder. Record an overcharge in full, hold affected paid admissions and require requalification and explicit release. Urgent recovery cannot exceed its authority.

Coordinate capacity outside task transactions at the provider's quota boundary, such as an installation, account or method. Use trusted configuration and provider responses. Give priority to preventing harm, then expiring evidence and consequential uncertainty, then normal observations and new work, then optional discovery and notices. Share capacity fairly across projects and tasks without overriding provider limits.

From 0.2 allocate applicable shared places together or defer. A grant gives no spending or dispatch authority. Under the task lock either authorise against that exact grant while valid or permanently withdraw it unused. Expiry calls for examination and releases nothing by itself. A still wanted submission can compete with a fresh grant after withdrawal. Count occupied places from allocations and committed decisions. A task alone can reduce shared exposure or consume a prior allocation, never increase it. Missing evidence cannot free a place. Rate windows and spent allowances follow their own terms.

Keep the outcome separate from the availability of recovery. On repeated uncertainty or loss of verified identity or contract, hold new writes for the affected operation and authority and tell the operator. Never probe health with a consequential write. Unaffected integrations continue. During a hold accept evidence, allow safe observations and withdraw pending work. Do not replay, compensate or resume affected dependent work. A [hold on new work](people-and-boards.md#people-watching-and-steering) applies at its own scope.

The CLI lists effects needing attention across accessible projects and shows an individual effect in machine-readable form. The board and API use the same records at their milestones. Group incidents by cause and authority. Allow bulk observation, resumption of eligible lookups, acknowledgement and sanitised export within limits. Every business decision remains individual. Operators repair access, versions and health holds. Project decision-makers attest outcomes and accept risks. Compensation needs its own authority. A risky retry requires renewed approval at least as strong as the original, explicitly covering duplication. A verified repeat within the original approval needs no new gate.

Measure mutations and outcomes, unknown rate, backlog and oldest age, time to confirmation and time awaiting a decision, reconciliation without replay, automatic and manual repeats, detected duplicates and contradictions, recovery requests, duration and known cost, quota waits, exhausted limits and expired evidence. Use bounded labels. Keep task, effect and resource identities and arguments out of metrics.
