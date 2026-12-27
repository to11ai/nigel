---
title: Run a command without an agent
description: Generate a standard customer notice with a local shell command, check the task and download the finished file without an agent or model credentials.
---

Your team needs the same opening-hours notice for every branch. One [action](./learn/processes.md#people-agents-and-actions) can write `notice.txt` without an agent, model credentials or token costs. Nothing gets sent.

Finish [your first task](./first-task.md) and stop nigel. Keep the installation and both interactive terminals, with `CI` unset in each. You need `/bin/sh`, `printf` and `cat` on your machine. Start with no `print`, `print-data` or `notice.txt` in `~/notices`. Stop if a command fails.

## Define the command

In the first terminal, give this project its own definition and data folder:

```sh
cd "$HOME/notices"
export PATH="$PWD/node_modules/.bin:$PATH"
export NIGEL_DATA="$PWD/print-data"
mkdir -m 700 print && mkdir print/environments &&
  printf '%s\n' 'sandbox: local' > print/environments/local.yaml
```

Save this [project file](./reference/definitions.md#project-file) as `print/project.yaml`:

```yaml
schema: v1
name: print
process:
  start: draft
  stages:
    draft:
      environment: local
      run: |
        printf '%s\n' 'Our office opens at nine.' > notice.txt
      repeatable: true
      artifacts: [{ file: notice.txt }]
```

nigel runs the command in a folder it creates for each run. The command writes only there, so repeating it is safe. Listing the file as an [artifact](./learn/processes.md#results-and-artifacts) lets you download it after the run.

```sh
nigel validate print
```

Expect one action, no agents and `command_unchecked`. Validation reads the command but doesn’t run it or check what it does.

## Run the task

**Review the command before you consent.** The local runner doesn’t isolate commands. Every project in this data folder gets your account’s access to files, credentials and the network. Expect the task to finish without an approval. If it stops instead, [inspect the task](#read-the-notice) before trying again.

```sh
nigel up
```

Enter `yes` only if you accept that access. Wait for `Ready`. In the second terminal, select the same folder and start the task:

```sh
cd "$HOME/notices"
export PATH="$PWD/node_modules/.bin:$PATH"
export NIGEL_DATA="$PWD/print-data"
nigel apply print
nigel task create --project print --title "Draft a notice"
nigel task wait print#1 --timeout 10s
```

## Read the notice

Use the number from `create` if it differs. On timeout, repeat only `wait`. For `needs_decision`, run `nigel task tail print#1 --verbose`. Check that the runner can execute `/bin/sh` and that the command writes the declared file. If you change the definition, validate and apply it again, then create a new task.

Once `wait` reports `finished` (exit 0), download to a new file:

```sh
nigel task download print#1 notice.txt -o notice.txt
cat notice.txt
```

Expect `Our office opens at nine.` Press Ctrl+C once in the first terminal to stop nigel.
