---
title: Run your first task
description: Install the nigel CLI, test a review process and approve a task on your machine without a model account. Check the decision in the task’s history.
---

Suppose your team needs a reviewer to sign off on each customer notice. Try that rule before connecting a model or a mail service. You’ll approve one task and find your decision in its history. Nothing gets sent.

The starter models this rule as a loop called `review`. In each round, the `work` stage hands in a summary. Then `approval` waits for you to accept or reject that exact result. Rejection starts another round. After three rejections the task stops for a decision instead of finishing.

## Install the CLI

Use a non-root account on a trusted Linux or macOS machine. You need Git, Node.js 24.12 or later, pnpm 11.29.0, two interactive terminals and port 4646 free. Start with no `NIGEL_*` variables set and no `~/notices` folder. PostgreSQL comes with the installation.

Run `unset CI` in **both interactive terminals**. Even `CI=false` disables the questions nigel asks you later, before it runs commands and before you approve a result.

In the first terminal, install from the pre-release source. The local `nigel` command links to this checkout, so keep it in place. Stop if any command fails.

```sh
mkdir -m 700 "$HOME/notices"
cd "$HOME/notices"
pnpm init --bare
git clone --depth 1 https://github.com/to11ai/nigel.git
pnpm --dir nigel install --frozen-lockfile --prod
pnpm --offline --ignore-workspace --ignore-scripts add link:./nigel/packages/engine
export PATH="$PWD/node_modules/.bin:$PATH"
export NIGEL_DATA="$PWD/data"
```

## Test the review rule

Stay in `~/notices`, not the checkout. Run these commands without editing any files:

```sh
nigel init
nigel validate
nigel test
```

`init` names the project `notices` after the folder. It writes the complete starter under `.nigel/`: the process in `project.yaml`, the worker in `agents/worker.md`, the local environment in `environments/local.yaml` and three cases in `tests/`.

Validation should find no errors. The cases simulate the work and your answers. All three should pass: approval on the first round, approval on the second and three rejections. In the last case, the expected task state is `needs_decision`, not `finished`.

## Start the local runner

The worker uses the **fake harness**. It returns a fixed summary instead of writing a notice. It makes no model calls and needs no login or API key. A real agent can incur charges.

**Local execution is not isolated.** Your consent covers every project using this data folder and can persist across restarts. Commands in a project run for real as your user, even with a fake harness. They can access your files and credentials, request values from the startup environment and leave work running after a crash. Only proceed with projects and inputs you trust.

```sh
nigel up
```

Read the prompt. If you accept, enter `yes`. Wait for `Ready` and leave this terminal running. Keep `~/notices/data` private: it holds the database and credentials for the local service.

## Create a task and inspect the result

In the second terminal, use the same installation and data folder. Apply the tested definition to make it available to the runner, then create a task:

```sh
cd "$HOME/notices"
export PATH="$PWD/node_modules/.bin:$PATH"
export NIGEL_DATA="$PWD/data"
nigel apply
nigel task create --project notices --title "A first task"
```

The first task is `notices#1`. If you create another task, use its number instead. Wait for the approval gate, the point where the task needs your answer:

```sh
nigel task wait notices#1 --timeout 10s
```

Expect `waiting` and exit code 4. That’s not a failure. If the wait times out, repeat the wait, not the creation. Inspect what the worker handed in:

```sh
nigel task approval show notices#1 approval
```

## Approve and check the history

Look for `The fake harness did no work.` You’re approving that simulated result, not a real notice. You hold every role locally, so this doesn’t require a second person. Confirm with `yes` only if the task and summary match.

```sh
nigel task approve notices#1 approval
```

Check that the task finished and read its **thread**, the ordered history of what happened:

```sh
nigel task wait notices#1
nigel task tail notices#1 --from-start
```

This time `wait` reports `finished` and exits with 0. In the thread, find `gate.opened`, then `gate.answered` with your username and `approved`, then `task.finished`.

Press Ctrl+C once in the first terminal to stop nigel. The data folder keeps the history.

## Choose how to do the work

- [Run a command without an agent](./run-a-command.md) to generate a standard notice without a model.
- [Draft a notice with Claude Code](./use-claude-code.md) to test the switch offline before deciding whether to pay for a live draft.
