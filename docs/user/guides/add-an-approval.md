---
title: Add an approval
description: Require a fact check after editorial review and give the publisher the exact draft that passed both decisions.
---

An editor can approve the writing while a claim still needs checking. Require a second [approval](../learn/processes.md#decisions-and-approvals) before the draft can leave editing.

Use the copy from [Automate a stage](./automate-a-stage.md) with both cases passing. These offline cases simulate the answers. Two decisions do **not** prove that two different people reviewed the draft.

## Ask about the same draft

In [`project.yaml`](../reference/definitions.md#project-file), add `facts` alongside `review` inside the `editing` loop:

```yaml
facts:
  needs: review
  approval: { who: approver, files: [article.md] }
```

With [`needs: review`](../reference/definitions.md#stages), the fact check opens only after editorial approval. Nothing writes a new `article.md` between the two gates. Keeping both inside the loop means a replacement draft must pass both again.

## Give the publisher the approved version

In `publish`, replace [`files: [{ approved_by: review }]`](../reference/definitions.md#files-and-artifacts) with:

```yaml
files: [{ approved_by: facts }]
```

Don’t select `article.md` by name here. Look at `outputs.revise` in `tests/article.yaml`: the latest [file](../learn/processes.md#results-and-artifacts) would say `Unreviewed copy.`

## Test the new requirement

In `tests/article.yaml`, add `facts: approve` under [`gates`](../reference/definitions.md#test-cases). Insert `facts` just before `revise` in [`expect.path`](../reference/definitions.md#test-cases). Leave `review: [reject, approve]` in place. Only the second draft should reach the fact check.

```sh
nigel validate "$project"
nigel test "$project" --json
```

Validation should report three gates: `review`, `facts` and the `release` signal gate. The test supplies an empty payload (`{}`) to answer `release`.

In the `article` case, check that `actual.path` visits `review` twice but `facts` only once, and ends at `publish`. The case tests the order of work, not the bytes a real publisher sends.

Next, [handle a rejection at the new gate](./handle-rejection.md).
