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

Look for `ok: the harness claude-code`. nigel uses its pinned optional Claude Code package, not a global `claude` command. If it’s missing, run `pnpm --dir nigel install --frozen-lockfile --prod --config.optimistic-repeat-install=false --config.optional=true`, then `nigel doctor` again. It checks the installation, not credentials or model access.

## Test the worker offline

Create a separate starter in `claude`. Its project name is still `notices`, from the enclosing folder. Ignore the suggested next commands for now.

```sh
nigel init claude
```

In the [agent file](./reference/definitions.md#agents) `claude/agents/worker.md`, replace only `harness: { type: fake }` with this line. `auth` names a secret. Never put its value in the definition.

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

Everything below is **optional and live only**. Proceed only if all installation checks passed. You need network access to Anthropic and a billable Anthropic API key that you create only for this guide. Check your spending controls at Anthropic first. nigel doesn’t enforce token budgets. **One task can cost more than one draft.** The first two rejections each pay for another, and so can `nigel task retry`. nigel can also repeat an interrupted attempt without asking.

**Stopping nigel doesn’t cancel the task.** nigel remembers your consent, so the next `nigel up` can resume an unfinished draft without asking and charge you again. To prevent that, cancel the task before you stop nigel.

**Open both terminals without `ANTHROPIC_API_KEY` set.** If your shell profile exports it, take it out first. `unset` stops nigel using the key, but an agent may still be able to read it from the terminal’s process. Run `unset CI` again in each new terminal.

**The local runner provides no isolation.** Every project using this data folder runs as your user. The harness receives the key. The agent can run commands, read and change files, access credentials and use the network. Anything it reads or prints can go to Anthropic, along with the task text, your instructions and your rejection reasons. Use only trusted files and made-up inputs, under a separate user account on your machine if you can. Approval happens **after** the model call, not before it.

Expect a draft at the [approval gate](./learn/processes.md#decisions-and-approvals). If the run stalls or fails, inspect `nigel task show notices#1` and `nigel task tail notices#1 --verbose` in the second terminal. Don’t create another task to check progress. **Cancellation is permanent** and can’t undo work or charges. To abandon an unfinished task, run `nigel task cancel notices#1` and type `yes`. Enter alone keeps the task.

## Grant access and request one live draft

Proceed only if you accept that access and cost. In the first terminal, select the data folder again. Otherwise the key can end up in another project’s folder.

```sh
cd "$HOME/notices"
export PATH="$PWD/node_modules/.bin:$PATH"
export NIGEL_DATA="$PWD/claude-data"
unset ANTHROPIC_API_KEY
```

Use Bash or zsh to store the key. Run this command, wait for `API key:`, then paste the key and press Enter. The key doesn’t appear on screen or in your shell history. nigel keeps a **plaintext** copy in the data folder, so keep that folder private.

```sh
(key=; while [ -z "${key//[[:space:]]}" ]; do printf 'API key: ' >&2; IFS= read -rs key || exit; done; printf %s "$key" | nigel secret set ANTHROPIC_API_KEY)
```

```sh
nigel validate claude --strict
```

Stop unless storage succeeds and validation now passes. That proves only that the secret name is present. **From here on, whenever you stop, [remove the key](#remove-the-key)**, including if a step fails or you decline the next prompt.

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

Review `summary` as untrusted text. For a different draft, run `nigel task reject notices#1 approval`. It asks for a reason and your confirmation, then **starts another paid draft**. Press Enter at the confirmation and you reject. Type `n` to back out. Repeat `wait` and review the new draft. After a third rejection the task needs a decision. Only if the task and draft match what you want, approve. Here too, Enter alone confirms and `n` backs out:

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

Do this whenever you stop after storing the key, even if you never started a draft. If nigel is running, cancel an unfinished task, then press Ctrl+C once in the first terminal and wait for shutdown.

**If nigel has already stopped, don’t restart it to cancel.** That can start another paid draft. Remove the key first, as below. Then run `nigel up` **in that same terminal**. In the second one, select the same data folder and cancel the task. If you start nigel in another terminal, it could pick up an `ANTHROPIC_API_KEY` set there and pay for the draft after all.

Revoke the key at Anthropic, because removing the local copy doesn’t revoke it. In the first terminal, select the data folder, unset the key and remove the stored copy:

```sh
cd "$HOME/notices"
export PATH="$PWD/node_modules/.bin:$PATH"
export NIGEL_DATA="$PWD/claude-data"
unset ANTHROPIC_API_KEY
nigel secret remove ANTHROPIC_API_KEY
nigel secret list
```

Expect no `ANTHROPIC_API_KEY` in the list. If `remove` reports `not_stored` although storing the key succeeded, check that `NIGEL_DATA` names the folder you used to store the key. The [simulated starter](./first-task.md) still uses its own data folder and fake harness.
