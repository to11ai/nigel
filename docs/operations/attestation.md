# Offline attestation examples (0.1)

An attestation says which checks and reviews a person confirmed for one build. To check that the record agrees with [independent expectations](#the-caller-supplies-two-independent-inputs), run the reader from the root of a trusted checkout. The [synthetic example](attestation.example.json) needs only [Node.js](../design/implementation.md#libraries), no publisher, credentials, network or model.

```sh
node scripts/attestation.ts < docs/operations/attestation.example.json
```

Expect exit 0 and `{"structure":"valid","origin":"unverified"}`. Only the content matches. Exit 1 gives `structure: invalid` and a `reason` without quoting input. Origin always stays unverified. No example, digest, aggregate result or exit status grants approval or merge authority. See [Verification and merge authority](../roadmap.md#verification-and-merge-authority).

## Derive a record from execution

Never accept the input bundle from a candidate. Keep it outside the checkout. Run `node scripts/derive-attestation.ts < "$bundle"` in the trusted checkout with `bundle` set to the private file's path. Exit 0 writes the record alone, version 2 for family sessions or version 1 for stage-only reviews. Exit 1 writes `{"status":"incomplete"}`. The command stores nothing. It verifies agreement, not origin. See the [scripted example](../../scripts/derive-attestation.test.ts).

Supply one compact `JSON.stringify` object with four inputs. Read them afresh from the control plane. Set `available` to true only while **all** the underlying payloads remain available. After removal, invalidate earlier results. Never substitute a saved copy or a digest for a missing payload.

- `trusted` gives the independently measured [current build](../design/review-verdict.md#the-caller-selects-the-reviews), as `current`, the `evaluateSkills` selection, expected `evaluation` (status and id or skip reason) and `models` keyed by reviewer id. Use only public ids for requirements, approval, models, rules, decision and actor. Obtain the complete ordered `rules` list and its SHA-256 digests from the trusted base.
- `execution` gives `available`, the request stage's `ready` boolean (including plan conformance or permission to proceed without a plan), `check` classification, `evaluation` and `runs`. Each selected reviewer supplies one available run with `available: true`, `status: complete`, the actual `model` and its original `report`. Run order does not matter.
- `confirmation` gives `available`, `approved` and `confirmed`, the request handoff's SHA-256 of the exact [confirmed file](../design/review-verdict.md#one-confirmation-before-publication-01).
- `file` gives `available`, `stage: review_verdict` and `findings`, the original compact `findings.json` as a string. Keep the reports, skip text and confirmation digest private.

The first three inputs each identify the same `identity` (repository, target, pr, tree and the seven review build fields), `rules`, `plan` visit and `decision` (id, actor, gate and positive visit). Read the current gate independently of the stored approval. Require `deviations` for a plan and `confirm_without_plan` for visit zero.

Emit the integration check as `suite`, then `skills`, then skipped stages in checklist order. Use `not_selected` only after checking the original reasons. Emit reviewers in verdict order. Their final findings must be empty. **Why.** The factory requires a clean final pass even though the reader can represent settled findings. A low finding can still yield a passing verdict. Never copy earlier answers into this round.

## Version 2 keeps each family session separate

Version 2 uses the [version 1 fields](#version-1-describes-a-final-passing-round) with `version: 2` and one additional field, `families`. It lists the required families (`claude`, `astra` or both) in route order without duplicates. Include it in `expected` too. Every reviewer id is `family:role`, for example `astra:standards_review`. Each required family must cover Standards, Requirements and exactly the same selected specialist and Security roles. Each skipped role appears once, without a family prefix. Version 1 still requires the two unqualified mandatory ids and has no `families` field.

Supply `trusted.current.route` from independent builder, reviewer choice and current risk evidence. Include only current risk paths. Set `trusted.current.retainBoth` from the previous verdict: a correction keeps both families if the previous round required both, even after Security clears. Supply `trusted.settings` by role and `trusted.models` by session from the trusted base. The verdict rechecks the route and every selected report. Never infer the required families from submitted reports or fall back to stage-only evidence for a routed build.

For each recorded session, add its original session key as `id` and its `available` flag to the run. Match `report.family` and `report.source` to that key. The confirmed `findings.json` must include both `reports` and `receipts` keyed by session. Compare the full receipt (all run fields except `id`, `available` and `report`) and report separately. Check model, prompt and settings revisions, settings, source trees, confirmed effort and elapsed time against the trusted inputs. Keep receipts, risk paths and report text private.

## Publish and look up a confirmed round offline

Run `node --test scripts/derive-attestation.test.ts` from the trusted checkout. The [service](../../scripts/attestation-service.ts) runs in a disposable worker with its own memory and no builder files as inputs. A trusted host connects the control plane and independent reader directly to that worker. Possession of the private message port authenticates each end. Only the control plane gets a port that can publish. Never accept a port, an address or a result from the candidate. The worker models the protocol, not an isolation boundary for running untrusted code. Live operation requires a separately approved deployment outside the builder workspace and an approved storage choice.

`publish` derives the record locally. Only the public record and its key cross the service boundary. `lookup` takes the independently obtained repository, PR number, build entry and round. **Why.** Changing the tree, rules or confirmation within one round must conflict rather than create a second address. A matching repeat returns `duplicate`.

After a lost reply the publisher sends `reconcile` once with the intended record on its private port. Only the publisher can reconcile. Reconciliation never creates a record. For both publication and reconciliation, the service compares the intended record with any stored record before asking the source. A mismatch permanently blocks that key even during an outage. Only an exact match with both stored and fresh evidence returns `reconciled`. Never infer absence from a timeout or issue a blind second write.

Before accepting or returning a record, the service calls `current(key)` for a fresh public derivation from the trusted control plane. The [fixture](../../scripts/fixtures/attestation.ts) scripts that source separately from both clients. An unavailable source or service gives no record. Supply `removed` when any supporting payload has been removed. Removal or conflicting evidence replaces the stored content with a permanent refusal for that key for the life of the fixture. No saved response substitutes for lookup. The reader still needs to check the whole record against independent expectations.

## Replay the independent CI check

The [offline publication tests](#publish-and-look-up-a-confirmed-round-offline) also replay [recorded PR events](../../scripts/derive-attestation.test.ts) against the disposable service. The root CI tests run these cases too. A replay checks the protocol only. It neither reports a live status nor gives the candidate credentials or merge rights.

In a clean checkout of the trusted base with both commits available, the host calls [checkAttestation](../../scripts/check-attestation.ts) with the private reader port, the event revision and a function that reads the current snapshot. The revision names the repository, PR, target, base, head, integration tree, build entry and round. Never take a record, port, checkout or snapshot from PR code. The check repeats [measurement](measurement.md) and authenticated lookup, then reads the snapshot. **Why.** A new head can replace the event head during either operation.

Supply these facts independently of the publication:

- `revision` from the open PR and current build, `approval`, `requirements`, the full `decision` and ordered `rules` with hashes from the trusted base. If any evidence is unavailable, return no snapshot.
- `returning` specialist roles in previous finding order and `securityRequired` from triage and pending verification. Measurement can add requirements. For stage-only reviews supply `route: null` and `models` by role. Otherwise give `route` with builder, reviewer choice and `retainBoth` from the previous verdict. CI recomputes risk paths, families and models.
- `conclusion` and original `steps` outcomes for this exact revision. Include `suite`, `skills` and each selected reviewer id once. Require `success` throughout except `skipped` for an unselected skills evaluation. Reject duplicate steps before building the map. CI derives skipped roles itself.

Only `pass` means that every outcome and the entire record matched the current expectations. A mismatch gives `fail`. A missing or refused lookup, unavailable snapshot or measurement error gives `unverified`. Neither permits a pass. Discard the result when the revision or supporting evidence changes.

## Replay supplemental reviews

For 0.1 the trusted host creates [independentCI](../../scripts/check-attestation.ts) with a pinned model, a scripted session adapter and optionally a list of exact paths known to be irrelevant under the base policy. Call the returned function with the same inputs as `checkAttestation`, in event order. It checks the entire local round before dispatch and again before accepting results, even on a cache hit. A new call for the same repository and PR aborts the old sessions. A late result still reports charges but cannot pass or populate the cache.

CI repeats selected adversarial, CI security and integrity reviews concurrently, including returning specialists. Give each a fresh session with only its base instructions and the measured patch as untrusted data. No tools, checkout, local reports or shared history. The patch includes full Git object ids. By default it covers the whole change. Never omit a matched or sensitive path, or exclude a directory through a file replacement. The adapter must honor cancellation and return a trusted receipt with the request digest, actual model, completion status and findings. Only `complete` with the requested model, matching digest and empty findings passes. Keep finding text private.

The runner remembers only the last successful digest and original head per role in memory. `reused` names that head and the matching SHA-256 digest of repository, PR, target, base, merge base, rule hashes, approval, requirements, exclusion policy and full session input. **Why.** A new head can leave all reviewer inputs identical. The head and integration tree still bind every required local report. Include all adapter settings in the trusted rules. Discard the runner if supporting evidence is withdrawn.

Each role reports `paidCalls` and `costMicrosUSD` from the adapter, including retries and failed work. Use nonnegative safe integers or `null` for unknown. A skipped or reused role costs zero new calls. Keep local subscription usage in its own receipts. The replay has no paid adapter or live workflow.

## Advisory Actions report

To reproduce the fixture section without contacting GitHub, run `node --test --test-name-pattern='synthetic attestations|fixture failures' scripts/eligibility.test.ts`. Expect both tests to pass, including the missing and altered example controls.

The [observer](../../scripts/observe.ts) reads the example from the trusted checkout and runs the same reader as the offline command. The `fixtures` section compares each structure verdict, rejection reason and unverified origin with fixed expectations. It reports `matched`, `mismatch` for an unexpected verdict or `incomplete` if the examples could not run. A valid structure in the untrusted origin case still proves nothing about its source.

The separate live `attestation` stays `unverified` until live authenticated lookup exists. The observer ignores records supplied by the PR. Fixture results never change the PR observation or eligibility decision.

## The caller supplies two independent inputs

`record` is the producer's claim about a confirmed build. `expected` is the reader's independently specified context, with the same fields except `version` and `result`. Match every value exactly, including array order. Object member order does not matter. Use stable list order on replay. The fixture spells out both sides by hand. Never copy expectations from a candidate record.

The reader needs the current revision, approved requirements, rules and selected work from trusted sources, and the actual results and confirmation references from independent evidence. If these are unavailable, leave verification incomplete. Matching content cannot establish freshness, authorship, the meaning of a skip or the source of a record. Authenticated lookup remains separate.

## Version 1 describes a final passing round

The input is one JSON object. All fields shown in the example are required except the conditional skip reason. No extra fields or duplicate keys. Use JSON.stringify spelling for strings and numbers, with optional formatting whitespace. **Why.** A parser can silently keep only the last of two conflicting fields.

Use public opaque ids of 1 to 128 ASCII characters, starting with a letter or digit and continuing with letters, digits or `_.:-`. Never encode private evidence, removed content, names, prompts, logs or finding text in these fields. The producer must enforce this: syntax alone cannot detect sensitive values.

- `version` is the number 1. `result` must be `pass`. A failure cannot be overridden by the summary.
- `repository` is `owner/name`. `target` is the target branch, with slash-separated components. Components use ASCII letters, digits, `_`, `.` and `-`. `pr`, `entry` and `round` are positive safe integers. `base`, `head` and the integration `tree` are full lowercase Git ids (40 or 64 hex digits).
- `approval` identifies the immutable approval. `requirements` lists all distinct approved ids, including constraints, even without a plan. Use the [review build identity](../design/review-verdict.md#the-caller-selects-the-reviews).
- `rules` names each trusted input by `id` and `sha256` (64 lowercase hex digits). `checks` names each check by `id`. A required check has `status: pass`. Only an independently expected unselected check has `status: skip` with `reason: not_selected`.
- `reviewers` contains `standards_review`, `requirements_review` and every other selected source. Each `id` names the source, `model` identifies the actual version used, and `findings` lists its final findings. Each has an `id`, `severity` of `medium` or `low` and the settled `answer` (`fixed`, `follow_up` or `not_applicable`). A high or critical finding blocks this round. Keep dispute evidence and earlier rounds outside the record.
- `decision.id` references the person's immutable confirmation of this entire build, its reports and any deviations. `actor` is a public actor id. Repeat `head`, `entry` and `round` from this build. `plan` is `confirmed_with_plan` or `confirmed_without_plan`. A changed build needs a fresh confirmation.

Lists must be nonempty except for `findings`. Each list has distinct ids within its scope, so two reviewers may use the same finding id.
