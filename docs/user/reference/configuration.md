---
title: Configuration, limits and defaults
description: Choose a local data folder, connect the CLI to the right server and check which settings and secrets a run receives.
---

The server is running, but a second terminal can’t find your [tasks](../learn/processes.md#tasks-and-stages). Check two things: which server the terminal contacts and which data folder holds its token. Changing one doesn’t change the other.

## Connect to the same deployment

Use one private data folder per deployment. Keep it separate from the [project definition](../guides/design-a-process.md#start-with-a-working-case). In your home directory the two default paths both point to `~/.nigel`.

| Variable | What nigel uses |
| --- | --- |
| `NIGEL_DATA` | Data folder for the server, local secrets and client token. Defaults to `~/.nigel`. Use the same absolute path in every terminal. Relative paths depend on the working directory. A blank value fails the startup check. |
| `HOME` | Home directory for the default path. A run gets its own home, not this directory. |
| `NIGEL_URL` | Client address. Defaults to `http://127.0.0.1:4646`. Only HTTP on `127.0.0.1` works. A trailing slash is optional. Use port 1 to 65535. An explicit URL without a port uses 80. Don’t include credentials, paths or queries. |
| `NIGEL_TOKEN` | Client token. Leave it unset to use the private `token` file in the data folder. Setting it overrides the file, not the server’s token. Empty text, spaces and characters outside printable ASCII cause `invalid_config`, without fallback. |
| `NIGEL_DATABASE_URL` | Unset it. Local startup uses embedded PostgreSQL and refuses even an empty value. |
| `NIGEL_DATABASE_OWNER_URL` | Unset it too. The same restriction applies to the owner connection. |

The server creates the token during initialisation. Keep it private: whoever has it can act as the [local account](../learn/processes.md#history-and-accountability). Never print it or put it in a URL. A well-formed but wrong token gives `unauthorized`, not `invalid_config`.

## Choose startup settings

**Local execution gives every project access to your files and credentials as your operating system user.** Use a non-root account and only trusted projects and inputs. Even after a crash, detached work can keep running.

These settings apply to one [local start](https://github.com/to11ai/nigel/blob/main/docs/video-converter.md). Use `nigel up --help` for the command syntax. No project file, `.env` or `settings.json` supplies startup options.

| Option | Default | Effect |
| --- | --- | --- |
| `--data` | `unset` | Overrides `NIGEL_DATA` for this start only. Use an empty folder you own, a new path or an existing nigel data folder, not a link. |
| `--port` | `4646` | API port on `127.0.0.1`, from 1 to 65535. A busy port stops startup. |
| `--runs` | `4` | Concurrent runs shared by all [projects](../learn/processes.md#projects-and-processes), from 1 to 9,007,199,254,740,991. Choose a value the machine can sustain. Extra work queues. |
| `--trusted-local` | `false` | Grants consent for all projects in the folder. Without remembered consent, confirm interactively or pass this option. CI, JSON and redirected input or output prevent a prompt. |

For example, if the server reports port 4700 and data folder `/home/alice/video-data`, set `NIGEL_URL` to `http://127.0.0.1:4700` and `NIGEL_DATA` to `/home/alice/video-data` in the client terminal. Leave `NIGEL_TOKEN` unset. Check the folder with `nigel doctor --json`: the `data` check should name that path. It doesn’t test the connection.

## Protect credentials

Keep secret values out of definitions, command arguments and shell history. For [local secret storage](https://github.com/to11ai/nigel/blob/main/docs/design/implementation.md#the-api-and-the-data-folder-in-01), redirect private input to `nigel secret set`. Values are **not encrypted**. Use nonempty UTF-8 without zero bytes. A final newline becomes part of the value.

An [agent or action](../learn/processes.md#people-agents-and-actions) can request a secret by name. Names are case-sensitive, match `[A-Za-z_][A-Za-z0-9_]*` and apply across the deployment. For each attempt, nigel checks `secrets/<name>` in the data folder first. **Only an absent file** permits fallback to the same name in the server’s startup environment. An unreadable file or a missing value stops the attempt with `secret_missing`.

Use a minimal startup environment. Removing a stored secret can expose a fallback. Restart to pick up shell changes. A replacement reaches the next attempt, but an existing attempt may keep the old value. Revoke leaked credentials at their source.

| Protection | Threshold | Effect |
| --- | --- | --- |
| Masking minimum | `8 Unicode code points` | Shorter values aren’t masked. Masking helps prevent accidental disclosure, not deliberate leaks. |

Check `nigel secret list` for stored names and masking status, not values or environment-only secrets. New input may no longer mask a replaced or removed value.

## What a run receives

The runner starts with `PATH`, `LANG` and `TERM` from the server. It applies [project settings](https://github.com/to11ai/nigel/blob/main/docs/design/definitions.md#definition-files) in order: the environment’s `env`, the stage’s `env`, then the stage’s `with`. A later value replaces an earlier one with the same name. Next, nigel adds the run identity. Don’t use `NIGEL_` for your own names.

| Variable | Value supplied by nigel |
| --- | --- |
| `NIGEL_PROJECT` | Project ID, not its name. |
| `NIGEL_TASK_ID` | Task ID, not the short reference. |
| `NIGEL_STAGE` | Stage name. |
| `NIGEL_RUN_ID` | Run ID. |
| `NIGEL_ATTEMPT` | Attempt number, starting at 1. |
| `NIGEL_IDEMPOTENCY_KEY` | Key shared by attempts of the same stage entry. Use it to avoid repeating an outside change. |

Next come the secrets for that command: environment secrets during setup, none during start, then the action’s or agent’s own secrets for its work. The runner sets `HOME` and `TMPDIR` for each attempt and adds file locations when available. These paths take precedence over supplied values.

| Variable | Location |
| --- | --- |
| `TMPDIR` | Temporary directory for the attempt. |
| `NIGEL_FILES` | Directory of [selected files](../guides/automate-a-stage.md#check-the-file-before-review), available from start onwards, not during setup. |
| `NIGEL_FILE_CATALOGUE` | JSON file describing visible files, including ones not selected. Available alongside `NIGEL_FILES`. |
| `NIGEL_RESULT_FILE` | Only for an action’s main command. Write the JSON [result](../learn/processes.md#results-and-artifacts) here, not to standard output. |

## Time and file limits

| Work | Default | What counts |
| --- | --- | --- |
| Setup or start command | `30 min` | Each command has its own timeout. |
| Action | `30 min` | Active time unless the stage sets a timeout. |
| Agent | `2 h` | Active time unless the agent sets a time budget. Waiting for answers doesn’t count. |
| Idle session waiting for answers | `2 h` | Local default. The runner can pause the run sooner to make room for other work. |

Restoring files counts against active time. The remaining task budget can shorten either run limit. Write durations as a positive whole number and one unit: `ms`, `s`, `m`, `h` or `d`. For example, `45m` is 45 minutes.

These [file](../learn/processes.md#results-and-artifacts) limits are fixed. One MiB is 1,048,576 bytes and one GiB is 1,024 MiB.

| Scope | Limit | What counts |
| --- | --- | --- |
| One file | `100 MiB` | File contents. |
| All files of a task | `1 GiB` | Replaced versions still count. Identical content counts once. |
| Paths per task | `200` | Different paths, not versions of the same path. |
| One path | `500 UTF-8 bytes` | The entire relative path. |

## Choose a terminal and editor

These settings affect how you work with [tasks](../learn/processes.md#tasks-and-stages). Set them in the terminal that runs the command. A nonempty value includes `0` and `false`.

| Variable | Effect |
| --- | --- |
| `CI` | Any nonempty value disables prompts and colour. |
| `NO_COLOR` | Any nonempty value disables colour. Redirected output already has no colour. |
| `TERM` | `dumb` disables colour and selects ASCII marks. The local runner also uses this terminal type, defaulting to `dumb` if unset. |
| `LC_ALL` | First choice for the CLI locale. `C` or `POSIX` selects ASCII marks. |
| `LC_CTYPE` | Locale if `LC_ALL` is empty or unset. |
| `LANG` | Locale if neither override has a value. The runner uses `LANG` directly, defaulting to `C` if unset. |
| `PATH` | The runner’s executable search path. Defaults to `/usr/bin:/bin` only when unset. Include an absolute directory containing `sh`. |
| `VISUAL` | First choice for editing a draft. Name a trusted executable, not a shell command with arguments. |
| `EDITOR` | Used if `VISUAL` is empty or unset. Without either, opening an editor fails. |

The editor receives the draft path and a limited set of variables. Alongside `PATH`, `HOME`, `TERM` and the locale variables, nigel passes these through only if set:

| Variable | Editor use |
| --- | --- |
| `USER` | Account name. |
| `DISPLAY` | X display. |
| `WAYLAND_DISPLAY` | Wayland display. |
| `XDG_RUNTIME_DIR` | Runtime files and sockets. |
| `XDG_CONFIG_HOME` | User configuration files. |
