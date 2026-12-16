# Offline attestation examples (0.1)

Run `node scripts/attestation.ts < docs/design/attestation.example.json` from the trusted checkout. The [synthetic example](attestation.example.json) needs no publisher, credentials, network or model. Exit 0 and `{"structure":"valid","origin":"unverified"}` mean only that the content matches. Exit 1 gives `structure: invalid` and a `reason` without quoting input. Origin always stays unverified. No example, digest, aggregate result or exit status grants approval or merge authority. See [Verification and merge authority](../roadmap.md#verification-and-merge-authority).

## Derive a record from execution

Run `node scripts/derive-attestation.ts < private.json` in the trusted checkout. Exit 0 writes the version 1 record alone. Exit 1 writes `{"status":"incomplete"}`. The command stores nothing. It verifies agreement, not origin. Never accept the input bundle from a candidate. See the [scripted example](../../scripts/derive-attestation.test.ts).

Supply one compact `JSON.stringify` object with four inputs. Read them afresh from the control plane. Set `available` to true only while **all** the underlying payloads remain available. After removal, invalidate earlier results. Never substitute a saved copy or a digest for a missing payload.

- `trusted` gives the independently measured [current build](review-verdict.md#the-caller-selects-the-reviews), as `current`, the `evaluateSkills` selection, expected `evaluation` (status and id or skip reason) and `models` keyed by selected stage. Use only public ids for requirements, approval, models, rules, decision and actor. Obtain the complete ordered `rules` list and its SHA-256 digests from the trusted base.
- `execution` gives `available`, the request stage's `ready` boolean (including plan conformance or permission to proceed without a plan), `check` classification, `evaluation` and `runs`. Each selected stage supplies one available run with `available: true`, `status: complete`, the actual `model` and its original `report`. Run order does not matter.
- `confirmation` gives `available`, `approved` and `confirmed`, the request handoff's SHA-256 of the exact [confirmed file](review-verdict.md#one-confirmation-before-publication).
- `file` gives `available`, `stage: review_verdict` and `findings`, the original compact `findings.json` as a string. Keep the reports, skip text and confirmation digest private.

The first three inputs each identify the same `identity` (repository, target, pr, tree and the seven review build fields), `rules`, `plan` visit and `decision` (id, actor, gate and positive visit). Read the current gate independently of the stored approval. Require `deviations` for a plan and `confirm_without_plan` for visit zero.

Emit the integration check as `suite`, then `skills`, then skipped stages in checklist order. Use `not_selected` only after checking the original reasons. Emit reviewers in verdict order. Their final findings must be empty. **Why.** The factory requires a clean final pass even though the reader can represent settled findings. A low finding can still yield a passing verdict. Never copy earlier answers into this round. This command covers stage reports only. It cannot collapse family-qualified runs into one reviewer.

## Advisory Actions report

The observer reads the example from the trusted checkout and runs the same reader as the offline command. The `fixtures` section compares each structure verdict, rejection reason and unverified origin with fixed expectations. It reports `matched`, `mismatch` for an unexpected verdict or `incomplete` if the examples could not run. A valid structure in the untrusted origin case still proves nothing about its source.

The separate live `attestation` stays `unverified` until authenticated lookup exists. The observer ignores records supplied by the PR. Fixture results never change the PR observation or eligibility decision.

## The caller supplies two independent inputs

`record` is the producer's version 1 claim about a confirmed build. `expected` is the reader's independently specified context, with the same fields except `version` and `result`. Match every value exactly, including array order. Object member order does not matter. Use stable list order on replay. The fixture spells out both sides by hand. Never copy expectations from a candidate record.

The reader needs the current revision, approved requirements, rules and selected work from trusted sources, and the actual results and confirmation references from independent evidence. If these are unavailable, leave verification incomplete. Matching content cannot establish freshness, authorship, the meaning of a skip or the source of a record. Authenticated lookup remains separate.

## Version 1 describes a final passing round

The input is one JSON object. All fields shown in the example are required except the conditional skip reason. No extra fields or duplicate keys. Use JSON.stringify spelling for strings and numbers, with optional formatting whitespace. **Why.** A parser can silently keep only the last of two conflicting fields.

Use public opaque ids of 1 to 128 ASCII characters, starting with a letter or digit and continuing with letters, digits or `_.:-`. Never encode private evidence, removed content, names, prompts, logs or finding text in these fields. The producer must enforce this: syntax alone cannot detect sensitive values.

- `version` is the number 1. `result` must be `pass`. A failure cannot be overridden by the summary.
- `repository` is `owner/name`. `target` is the target branch, with slash-separated components. Components use ASCII letters, digits, `_`, `.` and `-`. `pr`, `entry` and `round` are positive safe integers. `base`, `head` and the integration `tree` are full lowercase Git ids (40 or 64 hex digits).
- `approval` identifies the immutable approval. `requirements` lists all distinct approved ids, including constraints, even without a plan. Use the [review build identity](review-verdict.md#the-caller-selects-the-reviews).
- `rules` names each trusted input by `id` and `sha256` (64 lowercase hex digits). `checks` names each check by `id`. A required check has `status: pass`. Only an independently expected unselected check has `status: skip` with `reason: not_selected`.
- `reviewers` contains `standards_review`, `requirements_review` and every other selected source. Each `id` names the source, `model` identifies the actual version used, and `findings` lists its final findings. Each has an `id`, `severity` of `medium` or `low` and the settled `answer` (`fixed`, `follow_up` or `not_applicable`). A high or critical finding blocks this round. Keep dispute evidence and earlier rounds outside the record.
- `decision.id` references the person's immutable confirmation of this entire build, its reports and any deviations. `actor` is a public actor id. Repeat `head`, `entry` and `round` from this build. `plan` is `confirmed_with_plan` or `confirmed_without_plan`. A changed build needs a fresh confirmation.

Lists must be nonempty except for `findings`. Each list has distinct ids within its scope, so two reviewers may use the same finding id.
