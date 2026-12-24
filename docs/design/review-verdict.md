# Review verdict (0.1)

Local contributors and the software factory run `node scripts/review-verdict.ts < evidence.json` from the trusted base. The command prints one JSON result and writes the same result to `NIGEL_RESULT_FILE` when the [action runner](tasks-and-process.md#the-process) sets it. Exit 0 means the command delivered a verdict. Only `verdict: pass` clears review. **Why.** A failed action inside `build` starts another round, even when a person must decide.

The [offline attestation contract](attestation.md) describes how a confirmed round references these reviews without including private reports.

## The caller selects the reviews

The input has two objects, `current` and `reports`. The caller supplies `current` independently of the reviewers:

- `entry` and `round` are the positive build entry and round numbers. `head` and `base` are full lowercase commit ids (40 or 64 hexadecimal digits). `approval` identifies the immutable set of approved requirements, including the original criteria and constraints even when there is no plan.
- `requirements` lists the distinct ids of those requirements and cannot be empty. Optional `deferrals` lists authorized exceptions, each with a requirement `id`, `authority` and `owner`, at most once per requirement.
- `securityRequired` is a boolean. `reports` always needs `standards_review` and `requirements_review`. It needs `security` only when this flag is true. Otherwise the command never reads that report, since a skipped stage can retain an earlier result.
- `specialists` lists the distinct roles from [measurement](implementation.md#measuring-a-pushed-change-01) and, in the factory, [returning specialists](#factory-review-inputs-01-alpha). Use an empty list when none apply. Never infer it from the reports received. Both commands refuse a missing list, duplicates or unknown names. Each selected specialist owes the same report as Standards. A report outside the selection cannot affect the decision.
- For verdicts and answers, include `mergeBase`, `promptVersion` and `changedLines` from the trusted local result for this build. The local command computes these itself. `mergeBase` is the commit the patch starts from. `promptVersion` must equal `base`. `changedLines` lists inclusive runs of additions or deletions as `path`, `side`, first `line` and optional `end` (defaults to `line`). Never take these inputs from a reviewer.

## Verification inputs

From the trusted base checkout run `node scripts/verification-inputs.ts BASE HEAD` with two full local GitHub commit ids. Fetch the head without checking it out. The command checks its own bytes against the base and compares the two trees directly. **Why.** A review needs to see every difference from the trusted rules, even when the branch forked before a rule changed. [Measurement](implementation.md#measuring-a-pushed-change-01) separately selects reviews for the pushed change.

The [inventory](../../scripts/verification-inputs.ts) covers repository automation, scripts including the observer, review instructions and rules, evaluations, engine tests and entry points, and check configuration. It matches paths from both trees and includes files or links occupying a parent of any matched input or explicitly listed location. It does not follow links or discover dependencies by running code. Extend it when adding a new place for verification rules.

Exit 0 gives JSON with `status: complete`, `base`, `head` and `changes` in path order. Each path has `old` and `new` Git modes and object ids (`oid`), with `null` for absence. A move between covered names gives a deletion and an addition. Treat paths as untrusted data. A difference calls for inspection. An empty list grants no approval.

Missing commits or inventoried objects, a different observer, invalid UTF-8 paths, paths longer than 4,096 UTF-16 units, unsupported modes on inventoried paths or a Git read over 4 MiB or 10 seconds give `status: unknown` and exit 1 without partial results. The command reads local object metadata and the base observer only.

## Specialist selection

The trusted base selects the union of reviews for all changed paths, including deletions. A small change never waives a selected check.

| Source | When it applies | What the reviewer checks |
| --- | --- | --- |
| `adversarial_review` | Engine source under `definition`, `engine`, `store`, `runs`, `runner`, `harness` or `sandbox`; Markdown and MDX in `docs/user/`, `docs/operations/` or `examples/`, including the [video converter](../video-converter.md) and [content factory](../content-factory.md) guides still at the root of `docs/` | Concrete failure cases, especially cancellation, retries, consistency, cleanup and unsafe instructions |
| `ux_review` | Engine `bin` or source under `cli`, `api` or `local` | Public behaviour, errors and machine-readable output |
| `comment_review` | TypeScript, TSX or MJS in engine source, tests, bin or repository scripts; any `.md` or `.mdx` file | Whether comments, instructions and examples still describe what the code does |
| `ci_security_review` | GitHub workflows or reusable actions | Permissions and handling of inputs in automation |
| `integrity_review` | Those CI paths, skill evaluation inputs, `.nigel/`, `scripts/`, `docs/agents/` or `.greptile` at any depth | Whether the change weakens verification or its evidence. Judge proposed rules under the approved rules. |

**Why.** Readers follow instructions in guides, runbooks and examples on their own machines. Select Adversarial for these paths without guessing which commands are safe from the patch. [Greptile rules](../../.greptile/config.json) supplement independent review. They cannot clear a finding, lift a human objection or authorise a merge.

`evaluateSkills` selects a separate check for `AGENTS.md`, `CLAUDE.md` and `SKILL.md` at any depth, `.agents/skills/`, `.claude/skills/`, `.nigel/agents/`, `.nigel/skills/`, `scripts/review-prompts/` and `evaluations/`. The verdict command judges review reports only. A passing verdict cannot substitute for this check.

After `no_plan`, the `evaluate` action repeats measurement in a fresh workspace. It checks [routing and behaviour](../evaluation-selection.md#check-the-build) for the whole change when selected. Otherwise it records a reason for skipping. The result must match the measured base, head and selection. A missing, incomplete or failed evaluation stops the build for a decision. **Why.** The builder cannot supply independent observations or authorize another trial.

## Preview the local reviews offline

In the [trusted measurement checkout](implementation.md#measuring-a-pushed-change-01), run `node scripts/local-review.ts --preview BASE HEAD` with full commit ids. It needs no brief or login. The [selectors](../../scripts/measure.ts) measure both sides of moves and group matching paths by the first applicable rule per reviewer. Security uses the [base sensitivity rules](../../scripts/measure.json). The JSON lists the files, mandatory and selected reviewers, skipped reviewers with reasons and whether skill evaluation applies. A match selects a review of the **whole patch**. A binary file or invalid path in `excluded` stops the whole review. Preview describes selection only. Dispatch still checks the full patch for size, zero bytes and invalid UTF-8.

`promptVersion` in the preview and each session is the approved base commit. Resolve each path in `templates` at that commit, even when the merge base differs. The local command checks its scripts against the base and reads the [shared rule](../../scripts/review-prompts/shared.md) and all selected templates from its Git objects before starting any session. Missing or blank rules stop the review. Each reviewer gets the shared rule, one template and a separate JSON record with the build identity, private evidence, applicable coverage inputs and patch. Never publish a populated brief.

The templates are [Standards](../../scripts/review-prompts/standards_review.md), [Requirements](../../scripts/review-prompts/requirements_review.md), [Security](../../scripts/review-prompts/security.md), [Adversarial](../../scripts/review-prompts/adversarial_review.md), [UX](../../scripts/review-prompts/ux_review.md), [Comments](../../scripts/review-prompts/comment_review.md), [CI security](../../scripts/review-prompts/ci_security_review.md) and [Integrity](../../scripts/review-prompts/integrity_review.md). Editing a template selects Integrity and the [shared evaluation cases](../evaluation-selection.md#check-the-build) `handoffs` and `redirect-v1`. The proposed text appears only in the patch.

## A lease change through two rounds

1. Suppose the only edit is in [leases.ts](../../packages/engine/src/runs/leases.ts). The [offline fixture](../../scripts/local-review.test.ts) expects Standards and Requirements, Adversarial for `src/runs/`, Comments for TypeScript and Security for the sensitive runs directory. No path selects UX, CI security, Integrity or skill evaluation. The lease path makes the round high risk. Both families review all five roles, ten sessions in total. The [settings](#local-review-limits) request medium effort for Comments (Sonnet and Astra) and high effort for the other four (Opus and Astra).
2. The approved criterion says a late report from attempt A cannot finish its replacement B. Supply the relevant unchanged [end path](../../packages/engine/src/runs/end.ts) and [attempt check](../../packages/engine/src/runs/fence.ts) as evidence. Adversarial can trace a deadline scan that sees A, a retry that claims B before the scan takes the task lock and a delayed report from A. Check both the scan's locked reread and the report's `withAttempt`. Missing context leaves the question open.
3. Suppose the patch removes the locked check on line 42. Adversarial reports `id: late`, `severity: high`, `route: correct` and `location: {"path":"packages/engine/src/runs/leases.ts","side":"old","line":42}`. Its `failure` says the scan ends B using A's deadline. Its `evidence` traces the ordering in step 2 through the unchanged end path. Its `suggestion` is to recheck the lease under lock. Requirements can separately name its own blocker for the unmet criterion. Without evidence it marks the criterion `unverified`, which stops the round for a decision.
4. For `claude:adversarial_review` and `late`, the builder [answers](#each-finding-keeps-its-own-answer) `fixed` with the restored check and the test where B survives. Only that Claude reviewer receives the pair. If `astra:adversarial_review` also found `late`, answer it separately. Advance the round, measure the new head and review the whole change again. An empty `findings` array is enough for a clean Adversarial report. Both Requirements reviewers still owe evidence for every item. The first round's clean reports cannot clear the new head.

Claude and Astra can independently [search the pinned trees](#local-source-access) for unchanged callers of `withAttempt` beyond the supplied evidence. In the factory, look up `withAttempt` in `references/wi.txt` and compare the caller in both trees. The five sequential stages alone cannot clear this change. The [factory verdict](#family-evidence-in-the-factory-01) needs all ten current session receipts.

## Factory review inputs (0.1-alpha)

After `evaluate`, [the factory](../../.nigel/project.yaml) runs Standards, then Spec, each with the `code-review` skill from the task snapshot. Each fresh clone checks out the recorded base under `base/` and verifies the fetched task tip. [Preparation](../../scripts/factory-review.ts) verifies the merge base and writes `change.patch` outside the checkout. The workspace drops `base/.git` before the session starts. **Why.** The reviewer needs the change, not the builder's commit messages. The candidate never supplies the checkout's instructions.

If measurement could not produce a complete text patch, preparation writes `patch-unavailable.txt` and skips the source indexes. Both reviewers must report `incomplete`. The build stops for a decision after both sessions even if both claim completion. If measurement succeeded but preparation cannot reproduce the patch or read either full tree, setup fails before the session starts.

From 0.1, read `brief.json` for the shared rule, your role's template, settings, versions and measured selection. Apply the report rules to the named output file. The only edit allowed is delivery of that report. `context.json` gives the pinned revisions and optional starting points.

The [pinned tools](plug-ins.md#plug-in-interfaces) offer `Read` without a search tool. Each JSON line of `paths.txt` maps `tree` (`base` or `candidate`) and repository `path` to a numbered `file` under `source/`. Unlike the [local snapshot reader](#local-source-access), the factory preserves non-UTF-8 names as `pathHex` instead of `path` and non-text blobs as hexadecimal bytes marked `encoding: hex`. These blobs contribute no text references. If essential evidence cannot be read, report `incomplete`. Preparation never installs candidate instructions, hooks or links.

For an ASCII identifier such as `withAttempt`, read `references/wi.txt` (the first two characters in lower case, or one for a single character). Each row gives the spelling and a matching workspace path separated by a tab. These are text matches, not proof of a call. Inspect the source, the base rules in `base/AGENTS.md` and the patch. Check every bounded occurrence of a common cause. For a test gap, name the regression that would escape. Record unrelated discoveries with `add_follow_up`.

`identity.json` gives each [version 2 report](#version-2-reports) its source and build identity. The task id identifies its original issue requirements (`approval`), independent of plan approval. Supply stable requirement ids with the issue. The `check` action records the `build` visit as `entry`. Each round reaches `check` once, so the action increments the previous check's round within that entry and starts at one on a new entry. Review startup refuses a check from a different entry. Move to `check` to verify the new entry.

After both mandatory reviews complete, the factory runs the [selected specialists](#specialist-selection) in table order, then `security` under the [three conditions in step 7](../roadmap.md#01-nigel-builds-nigel). Each starts a fresh session with its own [template](../../scripts/review-prompts/) from the recorded base. A specialist with findings also returns for the next review even if the new measurement no longer selects it. **Why.** Removing the path can itself be the proposed correction. The verdict repeats measurement and takes returning sources from the previous validated findings, never from the new reports.

Each reviewer [reads](tasks-and-process.md#the-process) triage, the plan and approval, checks, measurement, permission to proceed without a plan, evaluation and its own preparation stage. None receives builder updates, the answer file or peer reports. Each submits a status and short summary. Its edit rule allows only its own report: drop the `_review` suffix from the stage name and append `.json`. The five specialists accept that exact filename or its absolute path at the root of the current workspace, as sent by `Write`. An incomplete summary stops the build after the mandatory pair or at the incomplete specialist or Security stage. Complete means the reviewer finished, not that the change passed.

When Security runs, [`check_security`](../../scripts/check-security.ts) repeats measurement on the trusted base and checks the Claude report's producer, build identity, changed lines and findings with the local report validator. Missing, stale or invalid evidence needs a decision. A finding from either family keeps verification pending until both return clean reports. When the verdict cannot validate the round, `securityPending` keeps required Security selected on re-entry without claiming a finding or preparing a handoff. Pending verification never starts another build round by itself. When Security skips, the last check belongs to an earlier Standards visit and the verdict ignores the old file.

Supply the issue's requirement ids in the first task label, for example `requirements:owner,expiry`. Use those ids in coverage. **Why.** Actions can read task labels but not the issue body. The reviewer cannot choose the set it must cover. Missing ids or a deferral without independent authority need a decision.

[`review_verdict`](../../scripts/factory-verdict.ts) measures again and checks the producers and version 2 reports. It records them together with the independent inputs in `findings.json`. The task keeps each version. Only `correct` repeats `build`. After checks on the revised head, `answer` gives the builder a fresh session without push access. It writes [version 2 answers](#each-finding-keeps-its-own-answer) to `answers.json`.

For medium and low findings `proposed` lists possible follow-up keys. Record a chosen follow-up with `add_follow_up` under that key. At `confirm_follow_ups` a person checks each referenced record in the thread against the findings and answers and approves both files together. **Why.** An action cannot read the thread. Neither a proposed key nor the builder’s claim proves a save. Unrelated discoveries go directly to `add_follow_up`, never into findings.

`approved_follow_ups` selects the [approved versions](definitions.md#definition-files) and both current paths together. The claim fails if either version differs or the current gate lacks approval. The action records the visits of the gate and both producers. Preparation and the next verdict reject `follow_up` answers unless all three visits still match. The verdict compares against its preceding visit, which wrote the findings. **Why.** A move past an unanswered gate can leave an earlier approval in the results.

When only nonblocking findings remain, `reviews` permits one extra answer and verification pass per task on the same head without repeating `implement` or consuming a build round. A `fixed` answer needs a changed head. Once `review_verdict` has more visits than `reviews`, another request for same-head feedback stops at the verdict for a person. **Why.** The [five entries per stage](implementation.md#default-numbers) must cover a fresh review in each of four build rounds and one extra pass.

Each role with findings has a separate preparation stage, for example `prepare_ci_security`. Each validates the whole answer set and writes only the pairs for `claude:<role>`, empty if only Astra found a problem. Startup selects the handoff for the next visit of that reviewer and checks its producer, family, role, task and answer head. **Why.** Files from skipped stages can remain in the catalogue. Use only `handoff.json` in the workspace for the current review. Verify each correction and its effects, then judge the whole patch again. For each `not_applicable` answer include a [reply](#each-finding-keeps-its-own-answer) in `replies` in your own report. Use the full `family:role` as its source. A missing, mismatched, unresolved or peer reply stops the build for a person.

## Family evidence in the factory (0.1)

The [scripted replay](../../scripts/local-review.test.ts) supplies one private JSON object per task at `/etc/nigel/reviews/<task id>.json` on the trusted verdict host. As with the [controlled destination](implementation.md#one-pull-request-per-task-in-01-alpha), only the trusted fixture supplies it, outside the checkout and task files. Make it available only to the verdict action and replace it for each pass. Keep it out of agent workspaces and remove it with the evidence. Never populate it from a builder's account, a candidate file or a reviewer's claim about its own session.

Supply the independently established `builder` and, for unknown authorship, explicit `reviewer` as in [one local review](#one-local-review). The shipped builder uses Claude. Supply `sessions` in [local round format](#one-local-round), keyed by `family:role`. Each complete receipt binds `sourceAccess` (`base` and `candidate` commit ids), both versions, the exact settings, model, effort observation, duration and report. Keep unknown usage as `null`. The dispatcher stamps the family. For Claude the stamped report must match the file from that role's stage exactly apart from the stamp. For Astra use the separate subscription session's receipt. On correction give that session only its own pairs from `review-answers.ts astra:<role>` and the new whole change. No action launches a harness.

The verdict derives the route again. When triage or pending verification requires Security without a measured risk path, the route records `security required` with an empty `riskPaths` list. Both families must review every selected role. A correction retains both families if the previous round required both, even if it removed the risky path. The verdict derives `retainBoth` from the previous validated route. If Security cleared and no risk path remains, `two-family correction` keeps both families on the remaining roles without scheduling Security again. Security returns for a finding from either family. When only Astra is required, the sequential Claude report cannot substitute and any additional Claude finding needs a decision. The private `findings.json` retains the route, reports and receipts. Stage results name roles for scheduling, never private answers.

**A single-provider host cannot clear a required second family.** The native Claude stage alone also cannot attest to subscription, limits or source access. Missing or stale evidence gives `ask`. This controlled comparison neither adds native Codex nor qualifies live clients. A pass clears review only. It cannot resolve a human objection, approve conformance or authorize a merge.

## Plan comparison (0.1-alpha)

After review, `plan_identity` writes the current plan visit and the next approval visit to `plan-identity.json`. The person approves the whole plan and that file together. `approved_plan` reads only the [approved version](tasks-and-process.md#what-an-approval-binds) and checks both visits. **Why.** A move past an open gate can leave an earlier approval in the results. It cannot supply the file for the unanswered gate. A replacement plan changes the visit even if only its files or tests changed. A new build round leaves both visits alone.

After the reviews, `conformance` runs in a fresh read-only review workspace if the task entered `plan`, even when the measured change is small. It reads only the plan, its approval, the check and the measurement from earlier stages. Its [report](../../.nigel/schemas/conformance.yaml) names the measured base and head, build entry and round. It repeats each step in order with evidence and a status of `matched`, `deviated` or `unverified`. A missing or stale approval, a different revision or round, a different list of steps or an unverified step stops the build for a decision.

From 0.1 each `deviated` step needs a nonblank `justification` explaining why the change still meets the requirements. Evidence of the difference alone is insufficient. The person judges the reasons at `deviations` along with the whole report, even when every step matches.

## One confirmation before publication (0.1)

At `deviations` approve the comparison and checked build together. Without a plan, `confirm_without_plan` shows the integration check instead of a comparison. This includes small changes. Earlier permission at `no_plan` only allows the reviews to proceed. Rejecting either final confirmation starts another round at `implement`, subject to the [shared build limit](../roadmap.md#01-nigel-builds-nigel).

At either gate download the [bound version](implementation.md#api-and-cli) of `findings.json` before deciding. Inspect `checklist` for the tested tree, integration check, evaluation id or reason for skipping, plan visit (zero without a plan), completed reviews, reasons for skips and outstanding count. Completed reviews name each `family:role`; skips name only roles. Compare `current` with the task, approved requirement ids, head, base, merge base, build entry and round. Read `reports` for coverage and findings and match each review to its entry in `receipts`. The person confirms all of this evidence once. The [request action](implementation.md#one-pull-request-per-task-in-01-alpha) refuses a replacement file or any remaining finding, even when the verdict alone says `pass`. The confirmation grants no merge rights.

## One local review

From the [trusted measurement checkout](implementation.md#measuring-a-pushed-change-01), run `node scripts/local-review.ts < request.json`. Supply `current` as above, one selected `source`, and `evidence`: nonblank text with that reviewer's approved criteria and supporting context only. Never include credentials, builder commentary or another review. The command repeats measurement, checks the security flag and ordered specialist list, and sends the patch from the measured merge base to the recorded head. Binary changes, invalid UTF-8 and patches over 16 MiB leave the review incomplete rather than sending a partial change.

Set `builder` to `astra` for Claude Opus 5.5 (Sonnet 5.5 for `comment_review`) or `claude` for GPT-6.3 Astra. For `unknown`, supply an explicit `reviewer` of `astra` or `claude`. A choice cannot override a known builder.

Use a trusted `PATH` and a dedicated login-only `HOME` with paid overages and automatic credit purchases disabled at the provider. Sign in with `claude auth login` (Claude.ai) or `codex login` (ChatGPT). Do not configure tools, instructions or provider overrides. The command starts in a new empty directory without inherited API keys. Claude runs in safe print mode without tools or session persistence. Codex requires an unconfigured profile and an ephemeral read-only app-server thread. **Why.** The app server reports the resolved model and rerouting; `codex exec --json` alone does not establish model identity. The command never retries with a different account or API.

Claude uses the same environment for `auth status` and every turn: only `HOME`, `PATH`, `CLAUDE_CODE_SAFE_MODE=1`, `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1` and `DISABLE_AUTO_COMPACT=1`. **Why.** Setting `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1` hides the subscription from Claude Code 2.1.347. Require a successful status showing a signed-in `claude.ai` account, provider `firstParty` and a `pro`, `max`, `team` or `enterprise` plan. This does not verify remaining capacity or overage settings.

The JSON result gives `durationMs`, the observed `model` and `usage` (`inputTokens` and `outputTokens` as reported by the provider). Unknown model or usage is `null`, not zero. Only `status: complete` includes a validated `report` for `reports[source]`. A completed report can contain blockers. Missing login, exhausted quota, model changes, incomplete output and stale evidence give `status: incomplete` without a report. Keep the result private and use the verdict command to judge the full set.

Claude output is limited to 16 MiB per stream. When Claude lists several models, sum their usage if all counts are known. A call with no identifiable model leaves the review incomplete. The receipt keeps the last model observed on an identifiable call, or `null` if there was none. **Why.** The counts alone cannot distinguish an auxiliary call from a different model writing the answer.

### Local source access

The runner reads regular files at `current.base` and `current.head` into separate maps, once per round. The patch still starts at the measured merge base. A supplied `current.mergeBase` must match. Git reads the object ids without replacements or lazy fetching. Missing objects, submodules, invalid UTF-8 or binary content stop the review. For each tree, the file listing and the Git batch output each have a 64 MiB limit. Links never enter the maps.

Either reviewer can return one `request` instead of a report. It names the `base` or `candidate` tree and either `read` with an exact path or `search` with literal text to find matching paths. The runner answers from the maps only. It never passes reviewer input to Git, a shell or the filesystem. The [import graph](../../scripts/affected-graph.ts) suggests candidate callers and tests. For example, search for the function that finishes a lease, then read an unchanged caller in both trees to check whether a late attempt can still save its result. Suggestions do not limit the search. No minimum number of reads applies.

Each answer goes only to that reviewer in a fresh one-turn call with the original brief, patch and accumulated observations. Allow 16 requests and 32 MiB per input, subject to the [specialist limits](#local-review-limits). Every call requests the same effort and spends the remaining time and bytes of the session. Count the entire input each time, including repeated text and the separate source record. Sum known usage across calls, otherwise report unknown. A refused request, missing file or exceeded limit leaves the review incomplete. For a controlled single-review comparison only, use `--patch-only`. The result goes under `comparison` with status `comparison`, which cannot pass report validation.

**Trusted host only.** The operator trusts Git and the installed client, keeps the temporary directory outside projects and checks that both committed trees and briefs are safe to send. Use a host without managed hooks: safe mode does not disable those. The client needs its login. Candidate guidance is source data only, never installed as instructions.

**Claude Code** uses safe print mode, disabled tools and strict MCP configuration. Require one initialization record with empty tool, MCP server, skill and slash command lists. Reject tool use, hook events and plugin errors. The plugin list must be empty or match the [four bundled entries](../../scripts/local-review.ts) observed offline in Claude Code 2.1.347, including their exact names, paths and sources. That client reported these entries even without tools. A separate offline `get_hooks_listing` showed no hooks on the test host. Neither observation proves isolation on another host.

**Codex** starts a new app server for each call. Check the ChatGPT plan and the ephemeral thread's resolved model, policy and instruction sources before sending evidence. Require 0.177.4 for its experimental empty environment selection on both [thread start](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v2/thread.rs) and [turn start](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v2/turn.rs). Send evidence only when the [resolved thread](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs) reports `environments: []`. A missing or null selection cannot establish that no environment is available. Disable shell and unified execution as well. **Why.** A read-only filesystem still allows commands. Unlike Claude, the thread response does not list enabled tools. Reject unexpected items, hooks and settings changes. Do not fall back to a thread with an execution environment.

The [scripted rounds](../../scripts/local-review.test.ts) exercise the protocol, not the installed client's isolation, subscription or judgment. Verify those separately before live use.

## Local review limits

The preview lists `settings` by reviewer. Each session records its own settings and the approved base commit as `settingsVersion`. The command reads [settings.json](../../scripts/review-prompts/settings.json) at that commit. A proposed change selects Integrity and [skill evaluation](../evaluation-selection.md#check-the-build) and cannot change its own limits.

| Reviewer | Requested `effort` | `maxPromptBytes` | `timeoutMs` |
| --- | --- | ---: | ---: |
| Comments | medium | 262144 | 300000 |
| Standards, Requirements, Security, Adversarial, UX, CI security, Integrity | high | 524288 | 600000 |

These are starting limits. Comments checks wording and accuracy. The others may need to trace behaviour across files. Count the full UTF-8 prompt including rules, evidence and patch, before dispatch. This bounds the context we supply, not the provider's token window. Never trim to fit. One deadline covers login through validation. Missing or unsupported settings, an overrun or a reported compaction by either client leave the review incomplete.

Both clients must accept the requested effort. Claude receives `--effort` and disables automatic compaction. Its result does not attest to effort, so `confirmedEffort` stays `null`. Codex receives `model_reasoning_effort` in thread configuration. Its resolved `reasoningEffort` must match before we send evidence. `confirmedEffort` records the last observed setting, not a measure of reasoning performed. A follow-up that stops before dispatch leaves earlier token counts intact. A dispatched call without counts makes the total unknown. Neither token counts nor a successful [scripted round](../../scripts/local-review.test.ts) establish billing, quota remaining or model quality.

Codex can announce `account/updated` before or after `account/read`. Only `workspaceRoutingReady` with the same ChatGPT plan may continue. The account read must still establish an included subscription. **Why.** The [Codex 0.177.4 protocol](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server/README.md) reserves that reason for an unchanged owner. A workspace switch can keep the same plan and login mode.

## One local round

Run `node scripts/local-review.ts --round < request.json` from the same trusted checkout. Omit `source` and supply `evidence` as an object keyed by role for criteria and context common to both families. For private evidence such as a returning reviewer's prepared answers, key every brief by `family:role` instead. If any key contains `:`, the command requires a nonblank brief for every selected session before starting any of them. It never falls back to a shared brief in that case. Supplied reports do not count.

The [base selector](../../scripts/local-review.ts) lists `riskPaths` in the preview and in the result's `route`. It checks the measured patch, including deletions and both names of moves. It includes every engine source path, every Security match and every [verification input](#verification-inputs) in the patch. **Why.** Even a small change to a helper can affect a transaction, concurrent execution, an execution boundary or sensitive data. The inventory covers tests, checks, approval rules and merge authority, including `CODEOWNERS`.

With no matching path, `route.reason` is `model inversion` for a known builder or `explicit choice` for an unknown builder. Only the [chosen reviewer](#one-local-review) runs. Any match gives `high risk` and requires both `claude` and `astra` for every selected role. `route` records the builder, the single-review choice (`reviewer`) and required `families`. Unknown authorship still requires an explicit choice and never proves inversion. A single review cannot clear a round.

The command measures once and starts all selected sessions concurrently. Each receives the same patch and build identity, its own role and brief, and only for Requirements, the requirement ids and deferrals. It returns private `sessions` keyed by `family:role` and judges reports in selection order. A missing or invalid report gives `verdict: ask` even when every other reviewer passed. SIGINT or SIGTERM stops active reviewer processes and gives `ask`. Never use a partial result or a previous result file if the command did not finish.

To replay a local round, include its trusted `route` in `current` alongside the measured fields. Key `reports` by the same session keys, taking each session's `report` unchanged. Its `source` is the role and the dispatcher supplies `family` from the session. Use the full session key as `source` for answers, follow-ups, replies and preparation. Without `current.route` the stage-only commands still require unqualified sources and cannot accept family-stamped reports.

## Version 2 reports

Each report has `version: 2`, `source` equal to its stage name, `status: complete`, the same `entry`, `round`, `head`, `base`, `mergeBase`, `promptVersion` and `approval` as `current`, and a `findings` array. An empty array means no findings. Votes, recommendations, reads and token counts have no effect.

Each finding has an `id` unique within its source, `severity` (`critical`, `high`, `medium` or `low`) and `route` (`correct`, `replan` or `ask`). Two sources can use the same id for distinct findings. Include:

- `location`: a repository-relative `path`, `side` (`old` for a deletion at `mergeBase`, `new` for an addition at `head`) and positive one-based `line`. Context lines cannot anchor a finding.
- `failure`: a concrete case and what breaks.
- `evidence`: why the change causes it, including references to unchanged code where relevant.
- `suggestion`: how the builder could correct it. The builder records the actual correction separately.

Keep recorded version 1 reports and answers with their original verdicts. Replay them with the commands from their trusted base. Their free-form evidence made no separate claim about a checked line or prompt. Never relabel them or accept them in a version 2 round.

The `requirements_review` report also has a `coverage` array with exactly one entry per approved `id`. Its `status` determines the evidence:

- `met` gives `evidence` of the behaviour.
- `unmet` names a `finding` by id in this report. It must be critical or high.
- `deferred` gives the same `authority` and `owner` as the approved exception.
- `unverified` leaves the review incomplete.

All text fields must be nonblank and contain no zero character. Missing, stale, malformed, incomplete or unavailable required evidence yields `ask` with a `reason` instead of partial counts.

## Only blockers choose the next step

With complete evidence the result gives `counts` for all four severities and a `verdict`. Only critical and high findings block. Among blockers, `ask` takes precedence over `replan`. Both require a person. Only when every blocker calls for `correct` can the builder try again within the approved approach. Without blockers the verdict is `pass`. Medium and low findings still need answers, without forcing a build.

## Each finding keeps its own answer

Run `node scripts/review-answers.ts < evidence.json` from the same trusted base. It uses the same reports, `current` and output channels as the verdict. The caller supplies `answerHead`, the full commit id the builder answers on. It can equal `current.head` when no code changes. A new head still needs checks and fresh reviews. `status: complete` accounts for answers only. It cannot clear a blocker or lift a person's objection.

The builder's `answers` file has `version: 2`, the seven original build fields from the report, the matching `answerHead` and an `items` array. Keep each round's files. Each item names a `source` and `id` from the reports. Keep that pair across rounds and repeat it once per finding even when several answers cite the same correction. The report owns the severity and original evidence. The item's `disposition` determines what else it needs:

- `fixed` gives the `correction` and `verification`. The command checks that both are present. The reviewer checks the fix.
- `follow_up` gives a `reference` for a medium or low finding. The caller supplies `followUps` independently from allowed, recorded follow-ups for this review, each with `source`, `id` and `reference`.
- `not_applicable` gives `evidence`. The result is `status: review` with the distinct `sources` that must judge disputes. The caller supplies `replies` from the originating reviewers separately. Each names `source`, `id`, the seven original build fields, `answerHead`, the exact disputed `evidence` and a `decision` of `accepted` or `unresolved`. An unresolved dispute needs a person (`status: ask`).

The two caller lists default to empty and allow one record per pair each. Missing, duplicate, extra or mismatched answers, unmatched replies and invalid input give `status: ask` without partial evidence.

For [each preparation stage](../roadmap.md#01-nigel-builds-nigel), run the same command separately with one argument: the required source name. The version 2 output names that source, the original build and `answerHead`. It pairs each of that source's `findings` in report order with its `answer`. It includes no other reports, counts, routing summary or extra fields.
