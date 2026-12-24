---
title: Design a process
description: Turn an editorial rule into stages and test whether a replacement draft gets a fresh review.
---

An editor rejects a draft. Can the replacement go straight to publication? Design a [process](../learn/processes.md#projects-and-processes) in which **every draft needs its own approval**, then test that rule before anyone publishes an article.

## Start with a working case

Use a trusted [nigel checkout](https://github.com/to11ai/nigel) with dependencies installed. Run the commands from its root as a non-root user. Copy the [complete editorial example](https://github.com/to11ai/nigel/tree/07572c9a6efff85a5685cc1728d8b8495ec5d187/packages/engine/test/fixtures/editorial) to a new folder so you can change it without touching the original.

```sh
nigel() { node packages/engine/bin/nigel.mjs "$@"; }
project=$(mktemp -d) &&
  cp -R packages/engine/test/fixtures/editorial/. "$project"
echo "$project"
nigel test "$project"
```

Expect `1 of 1 passed`. Keep this shell open for the other guides. Use this example **only with offline tests**. The case in `tests/article.yaml` supplies the drafts, command results and answers. No model runs, no credentials are needed and nothing gets published. The warnings about the image and unchecked commands concern real execution.

## Decide what must repeat

Open [`project.yaml`](../reference/definitions.md#project-file) in your copy. Map each part of the rule to a [stage](../learn/processes.md#tasks-and-stages):

1. **Review the draft, not the notes.** The `write` stage produces two files. The `review` [gate](../learn/processes.md#decisions-and-approvals) needs `write` and asks for approval of `article.md` alone.
2. **Review every replacement.** Keep both stages inside `editing`. This [loop](../learn/processes.md#conditions-and-exceptions) allows two rounds. Rejecting the first draft sends the task back to `write`.
3. **Publish only the approved version.** Keep `revise`, `release` and `publish` outside the loop. Even though `revise` replaces `article.md`, `publish` requests the [version approved by `review`](../reference/definitions.md#files-and-artifacts), not the latest file at that path.

## Check that a missed review would matter

In `tests/article.yaml`, find `review: [reject, approve]`. The first draft doesn’t explain how solar panels work. The second does. To test the wrong assumption that the second draft needs no review, remove only the second `review` from `expect.path`. Keep `state: finished`.

```sh
nigel test "$project"
```

Expect exit code 1 and `path differs at entry 5`. You expected `revise`, but nigel entered `review` again. Checking only the final state would miss that difference. Restore the second `review` and run the test again. It should pass.

Next, [automate a check for empty drafts](./automate-a-stage.md) before the editor sees them.
