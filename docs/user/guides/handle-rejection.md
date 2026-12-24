---
title: Handle a rejected draft
description: Test how a draft returns for correction after a rejection and where the task stops when it runs out of rounds.
---

A fact check catches a disputed claim after editorial approval. Test that the writer gets another chance, but the rejected article never reaches publication.

Use the offline project from [Add an approval](./add-an-approval.md). Keep the limit on `editing` at two [rounds](../learn/processes.md#conditions-and-exceptions). Raising it would allow more work, not resolve the disputed claim.

## Recover with a corrected draft

In `tests/article.yaml`, keep the two drafts and command results. Replace everything from [`gates:`](../reference/definitions.md#test-cases) to the end with:

```yaml
gates:
  review: [approve, approve]
  facts: [reject, approve]
  release: { payload: {} }
expect:
  path: [editing, write, check, review, facts,
         write, check, review, facts, revise, release, publish]
  state: finished
```

```sh
nigel test "$project" --json
```

Read `actual.path` for `article`. After the first `facts`, the next stage is `write`, **not** `revise`. In this project `revise` happens after approval. The replacement goes through `check` and both [approvals](../learn/processes.md#decisions-and-approvals) before `publish` appears once.

## Stop when neither draft passes

Create `tests/rejected.yaml` in the same copy. Don’t supply a payload for `release` or a result for `publish`. The task must never ask for either.

```yaml
task: { title: Check two disputed claims }
stages:
  write: [{}, {}]
  check: [{ exit_code: 0 }, { exit_code: 0 }]
outputs:
  write:
    - { article.md: "Panels work only at night.", notes.txt: "" }
    - { article.md: "Panels work only at noon.", notes.txt: "" }
gates:
  review: [approve, approve]
  facts: [reject, reject]
expect:
  path: [editing, write, check, review, facts,
         write, check, review, facts]
  state: needs_decision
  stage: editing
  reason: not_passed
```

```sh
nigel test "$project" --json
```

All three cases should pass. The `rejected` path ends at `facts`, but the task needs a decision at `editing`: the loop has used both rounds. There’s no open gate to approve. In a live process, the owner would have to decide what to do next. Editing a test case never changes a live task.
