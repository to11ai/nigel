---
title: Automate a stage
description: Check every draft for an empty file and stop the task before it reaches an editor.
---

An empty file shouldn’t take up an editor’s time. Add an [action](../learn/processes.md#people-agents-and-actions) that checks the size of every draft, including replacements. Leave the quality of the writing to the editor.

Start with the [working editorial copy](./design-a-process.md#start-with-a-working-case). Make all edits in the folder printed by `echo "$project"`.

## Check the file before review

In [`project.yaml`](../reference/definitions.md#project-file), replace the `review` stage with these two stages. Line up `check` and `review` with `write` inside the `editing` loop.

```yaml
check:
  needs: write
  environment: paper
  files: [article.md]
  run: test -s "$NIGEL_FILES/article.md"
  repeatable: true
  stops: "!result.ok"
review:
  needs: check
  approval: { who: approver, files: [article.md] }
```

The shell command `test -s` checks for at least one byte in the [file the action receives](../reference/configuration.md#what-a-run-receives). Even a space counts. It only reads the file, so it’s safe to repeat. Don’t mark a command [`repeatable`](../reference/definitions.md#actions-and-agent-stages) if a second run could repeat a payment or send a message twice.

On a nonzero exit, the [stop condition](../learn/processes.md#conditions-and-exceptions) asks for a decision immediately. Without it, the loop could spend another round writing a draft.

## Test both results

The offline test doesn’t run the shell command. Supply its [result](../learn/processes.md#results-and-artifacts) for each draft. In `tests/article.yaml`, add `check: [{ exit_code: 0 }, { exit_code: 0 }]` under `stages`, alongside `write`. Insert `check` after **each** `write` in `expect.path`.

Create `tests/empty.yaml` in the same copy to simulate a zero-byte draft:

```yaml
task: { title: Check an empty draft }
stages:
  write: [{}]
  check: [{ exit_code: 1 }]
outputs:
  write:
    - { article.md: "", notes.txt: "Draft missing" }
expect:
  path: [editing, write, check]
  state: needs_decision
  stage: check
  reason: stopped
```

```sh
nigel test "$project" --json
```

Expect `"passed":2`. Compare `actual.path` in the two cases. Only `article` reaches `review`. The `empty` case passes because the task stops at `check` as expected.

Next, [add a second approval](./add-an-approval.md) for factual accuracy.
