---
title: Draft a notice with Claude Code
description: Switch the starter’s worker to Claude Code and test the review rule offline. Decide separately whether to pay for a live draft.
---

Your reviewer needs a fresh draft instead of the starter’s fixed reply. Keep the approval rule and switch to Claude Code as the harness, the program that runs the [agent](./learn/processes.md#people-agents-and-actions). The project has no delivery stage.

## Check the installation offline

Finish [your first task](./first-task.md) and stop nigel. Use the same two interactive terminals with `CI` unset in both. Start with no `claude` or `claude-data` folder in `~/notices`. The offline checks need no login or key.

In the first terminal, select a fresh data folder. Unset the key so the runner can’t fall back to a value from this shell.

```sh
cd "$HOME/notices"
export PATH="$PWD/node_modules/.bin:$PATH"
export NIGEL_DATA="$PWD/claude-data"
unset ANTHROPIC_API_KEY
nigel doctor
```

Look for `ok: the harness claude-code`. nigel uses its pinned optional Claude Code package, not a global `claude` command. If it’s missing, repeat only the `pnpm --dir nigel install` step of [installation](./first-task.md#install-the-cli) with optional dependencies enabled. Run `nigel doctor` again. It checks the installation, not credentials or model access.

## Test the worker offline

Create a separate starter in `claude`. Its project name is still `notices`, from the enclosing folder. Ignore the suggested next commands for now.

```sh
nigel init claude
```

In `claude/agents/worker.md`, replace only `harness: { type: fake }` with this line. `auth` names a secret. Never put its value in the definition.

```yaml
harness: { type: claude-code, auth: ANTHROPIC_API_KEY }
```

```sh
nigel validate claude --strict
nigel test claude
```

Expect `secret_not_stored` and exit 1 from strict validation. That’s the expected warning before you supply a key. All three review cases should pass because `test` simulates the worker and your answers. If you see other problems, check the edited line and the data folder before continuing.

**Stop here for offline use.** These checks don’t prove that a model can start, return a draft or obey tool restrictions.

## Decide whether to go live

Everything below is **optional and live only**. Proceed only if all installation checks passed. You need network access to Anthropic and a dedicated, billable Anthropic API key. Check your provider’s spending controls first. nigel doesn’t enforce token budgets. A retry or a rejection can incur more charges.

**The local runner provides no isolation.** Every project using this data folder runs as your user. The harness receives the key. The agent can run commands, read and change files, access credentials and use the network. Task text and instructions can go to Anthropic. Use only trusted files and synthetic inputs on a dedicated account. Approval happens **after** the model call, not before it.

Expect a draft at the [approval gate](./learn/processes.md#decisions-and-approvals). If the run stalls or fails, inspect `nigel task show notices#1` and `nigel task tail notices#1 --verbose` in the second terminal. Don’t create another task to check progress. **Cancellation is permanent** and can’t undo work or charges. To abandon an unfinished task, use `nigel task cancel notices#1` and confirm only if you’re sure.

## Grant access and request one live draft

Proceed only if you accept that access and cost. In the first terminal, use a private file `~/notice-key` containing only the key, with no final newline. nigel preserves whitespace and stores a **plaintext** copy in the data folder. Keep both private.

```sh
nigel secret set ANTHROPIC_API_KEY < "$HOME/notice-key"
nigel validate claude --strict
```

Stop unless storage succeeds and validation now passes. That proves only that the secret name is present. If either step fails, check the folder and file permissions and [remove the key](#remove-the-key) before starting over.

```sh
nigel up
```

Read the prompt. Enter `yes` only if you consent to local execution. Wait for `Ready`. In the second terminal, select the same data folder and apply the definition:

```sh
cd "$HOME/notices"
export PATH="$PWD/node_modules/.bin:$PATH"
export NIGEL_DATA="$PWD/claude-data"
nigel apply claude
```

**The next command can spend money immediately.** It doesn’t prompt for confirmation. Run it once, only if `nigel apply` succeeded.

```sh
nigel task create --project notices --title "Draft a one-sentence notice that we open at nine. Put it in summary."
```

Use the returned task number if it differs from `notices#1`.

```sh
nigel task wait notices#1 --timeout 1m
```

On timeout (exit 5), repeat only `wait`. If you see `needs_decision` or a question instead of the `approval` gate, [inspect the task](#decide-whether-to-go-live). For `waiting` at `approval` (exit 4), read the proposed draft:

```sh
nigel task approval show notices#1 approval
```

Review `summary` as untrusted text. Only if the task and draft match what you want, approve and confirm with `yes`:

```sh
nigel task approve notices#1 approval
```

```sh
nigel task wait notices#1
nigel task result show notices#1 work
nigel task tail notices#1 --from-start
```

Expect `finished`. Check that `result show` returns the draft you approved and that the task’s [history](./learn/processes.md#history-and-accountability) records your approval. Before reporting a live success, confirm the request independently in your provider’s usage records.

## Remove the key

After finishing or cancelling, press Ctrl+C once in the first terminal and wait for shutdown. Revoke the dedicated key at Anthropic. Removing the local copy alone doesn’t revoke it or remove the original file. In the first terminal, still using `claude-data`, run:

```sh
nigel secret remove ANTHROPIC_API_KEY
```

Securely dispose of your original key file. The [simulated starter](./first-task.md) still uses its own data folder and fake harness.
