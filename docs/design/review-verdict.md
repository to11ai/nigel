# Review verdict (0.1)

Local contributors and the software factory run `node scripts/review-verdict.ts < evidence.json` from the trusted base. The command prints one JSON result and writes the same result to `NIGEL_RESULT_FILE` when the [action runner](tasks-and-process.md#the-process) sets it. Exit 0 means the command delivered a verdict. Only `verdict: pass` clears review. **Why.** A failed action inside `build` starts another round, even when a person must decide.

## The caller selects the reviews

The input has two objects, `current` and `reports`. The caller supplies `current` independently of the reviewers:

- `entry` and `round` are the positive build entry and round numbers. `head` and `base` are full lowercase commit ids (40 or 64 hexadecimal digits). `approval` identifies the immutable set of approved requirements, including the original criteria and constraints even when there is no plan.
- `requirements` lists the distinct ids of those requirements and cannot be empty. Optional `deferrals` lists authorized exceptions, each with a requirement `id`, `authority` and `owner`, at most once per requirement.
- `securityRequired` is a boolean. `reports` always needs `standards_review` and `requirements_review`. It needs `security` only when this flag is true. Otherwise the command never reads that report, since a skipped stage can retain an earlier result.
- `specialists` is the distinct list from [measurement](implementation.md#measuring-a-pushed-change-01), including an empty list when none apply. Never infer it from the reports received. Both commands refuse a missing list, duplicates or unknown names. Each selected specialist owes the same version 1 report as Standards. A report outside the selection cannot affect the decision.

## Specialist selection

The trusted base selects the union of reviews for all changed paths, including deletions. A small change never waives a selected check.

| Source | When it applies | What the reviewer checks |
| --- | --- | --- |
| `adversarial_review` | Engine source under `definition`, `engine`, `store`, `runs`, `runner`, `harness` or `sandbox` | Concrete failure cases, especially cancellation, retries, consistency and cleanup |
| `ux_review` | Engine `bin` or source under `cli`, `api` or `local` | Public behaviour, errors and machine-readable output |
| `comment_review` | TypeScript, TSX or MJS in engine source, tests, bin or repository scripts, or an `AGENTS.md`, `CLAUDE.md` or `SKILL.md` file | Whether guidance still describes what the code does |
| `ci_security_review` | GitHub workflows or reusable actions | Permissions and handling of inputs in automation |
| `integrity_review` | Those CI paths, skill evaluation inputs, `.nigel/`, `scripts/` or `docs/agents/` | Whether the change weakens verification or its evidence. Judge proposed rules under the approved rules. |

`evaluateSkills` selects a separate check for the guidance files above, `.agents/skills/`, `.claude/skills/`, `.nigel/agents/`, `.nigel/skills/` and `evaluations/`. The verdict command judges review reports only. A passing verdict cannot substitute for this check.

After `no_plan`, the `evaluate` action repeats measurement in a fresh workspace. It checks [routing and behaviour](../evaluation-selection.md#check-the-build) for the whole change when selected. Otherwise it records a reason for skipping. The result must match the measured base, head and selection. A missing, incomplete or failed evaluation stops the build for a decision. **Why.** The builder cannot supply independent observations or authorize another trial.

## One local review

From the [trusted measurement checkout](implementation.md#measuring-a-pushed-change-01), run `node scripts/local-review.ts < request.json`. Supply `current` as above, one selected `source`, and `evidence`: nonblank text with that reviewer's instructions, approved criteria and supporting context only. Never include credentials, builder commentary or another review. The command repeats measurement, checks the security flag and ordered specialist list, and sends the patch from the measured merge base to the recorded head. Binary changes, invalid UTF-8 and patches over 16 MiB leave the review incomplete rather than sending a partial change.

Set `builder` to `astra` for Claude Opus 5.5 (Sonnet 5.5 for `comment_review`) or `claude` for GPT-6.3 Astra. For `unknown`, supply an explicit `reviewer` of `astra` or `claude`. A choice cannot override a known builder.

Use a trusted `PATH` and a dedicated login-only `HOME` with paid overages and automatic credit purchases disabled at the provider. Sign in with `claude auth login` (Claude.ai) or `codex login` (ChatGPT). Do not configure tools, instructions or provider overrides. The command starts in a new empty directory without inherited API keys. Claude runs in safe print mode without tools or session persistence. Codex requires an unconfigured profile and an ephemeral read-only app-server thread. **Why.** The app server reports the resolved model and rerouting; `codex exec --json` alone does not establish model identity. Each CLI process has ten minutes. The command never retries with a different account or API.

The JSON result gives `durationMs`, the observed `model` and `usage` (`inputTokens` and `outputTokens` as reported by the provider). Unknown model or usage is `null`, not zero. Only `status: complete` includes a validated `report` for `reports[source]`. A completed report can contain blockers. Missing login, exhausted quota, model changes, incomplete output and stale evidence give `status: incomplete` without a report. Keep the result private and use the verdict command to judge the full set.

Claude output is limited to 16 MiB per stream. When Claude lists several models, sum their usage if all counts are known, leave the model unknown and mark the review incomplete. **Why.** The counts alone cannot distinguish an auxiliary call from a different model writing the answer.

### Claude source access

The runner reads regular files at `current.base` and `current.head` into separate maps, once per round. The patch still starts at the measured merge base. A supplied `current.mergeBase` must match. Git reads the object ids without replacements or lazy fetching. Missing objects, submodules, invalid UTF-8 or binary content stop the review. For each tree, the file listing and the Git batch output each have a 64 MiB limit. Links never enter the maps.

Claude can return one `request` instead of a report. It names the `base` or `candidate` tree and either `read` with an exact path or `search` with literal text to find matching paths. The runner answers from the maps only. It never passes reviewer input to Git, a shell or the filesystem. The [import graph](../../scripts/affected-graph.ts) suggests candidate callers and tests. For example, search for the function that finishes a lease, then read an unchanged caller in both trees to check whether a late attempt can still save its result. Suggestions do not limit the search. No minimum number of reads applies.

Each answer goes only to that reviewer in a fresh one-turn print call with the original brief, patch and accumulated observations. Allow 16 requests and 32 MiB per input. Sum known usage across calls, otherwise report unknown. A refused request, missing file or exceeded limit leaves the review incomplete. For a controlled single-review comparison only, use `--patch-only`. The result goes under `comparison` with status `comparison`, which cannot pass report validation.

**Trusted host only.** The operator trusts Git and the installed client, keeps the temporary directory outside projects and checks that both committed trees and briefs are safe to send. The client needs its login. The reviewer gets no client tools, workspace, history or login files. Candidate guidance is source data only, never installed as instructions. Safe mode, disabled tools and strict MCP configuration enforce the client boundary. Require one initialization record with empty tool, MCP server, skill and plugin lists and reject tool use. These checks cannot contain a client that ignores its flags. The [scripted rounds](../../scripts/local-review.test.ts) exercise the protocol, not the installed client's isolation, subscription or judgment. Verify those separately before live use. The Astra adapter still receives the patch and brief only.

## One local round

Run `node scripts/local-review.ts --round < request.json` from the same trusted checkout. Omit `source` and supply `evidence` as an object keyed by source. The trusted caller supplies a separate brief under the rules for one review. The command checks that every selected source has a nonblank brief before starting any session. Extra briefs and supplied reports do not count.

The command measures once and starts all selected sessions concurrently. Each receives the same patch and build identity, its own source and brief, and only for Requirements, the requirement ids and deferrals. It returns the private results in `sessions` keyed by source and judges their reports in selection order with the verdict command's rules. A missing or invalid report gives `verdict: ask` even when every other reviewer passed. SIGINT or SIGTERM stops active reviewer processes and gives `ask`. Never use a partial result or a previous result file if the command did not finish.

## Version 1 reports

Each report has `version: 1`, `source` equal to its stage name, `status: complete`, the same `entry`, `round`, `head`, `base` and `approval` as `current`, and a `findings` array. Each finding has an `id` unique within its source, `evidence` explaining the failure, `severity` (`critical`, `high`, `medium` or `low`) and `route` (`correct`, `replan` or `ask`). Two sources can use the same id for distinct findings. Votes, recommendations and supplied counts have no effect.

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

The builder's `answers` file has `version: 1`, the original `entry`, `round`, `head`, `base` and `approval`, the matching `answerHead` and an `items` array. Keep each round's files. Each item names a `source` and `id` from the reports. Keep that pair across rounds and repeat it once per finding even when several answers cite the same correction. The report owns the severity and original evidence. The item's `disposition` determines what else it needs:

- `fixed` gives the `correction` and `verification`. The command checks that both are present. The reviewer checks the fix.
- `follow_up` gives a `reference` for a medium or low finding. The caller supplies `followUps` independently from allowed, recorded follow-ups for this review, each with `source`, `id` and `reference`.
- `not_applicable` gives `evidence`. The result is `status: review` with the distinct `sources` that must judge disputes. The caller supplies `replies` from the originating reviewers separately. Each names `source`, `id`, the five original build fields, `answerHead`, the exact disputed `evidence` and a `decision` of `accepted` or `unresolved`. An unresolved dispute needs a person (`status: ask`).

The two caller lists default to empty and allow one record per pair each. Missing, duplicate, extra or mismatched answers, unmatched replies and invalid input give `status: ask` without partial evidence.

For [each preparation stage](../roadmap.md#01-nigel-builds-nigel), run the same command separately with one argument: the required source name. The version 1 output names that source, the original build and `answerHead`. It pairs each of that source's `findings` in report order with its `answer`. It includes no other reports, counts, routing summary or extra fields.
