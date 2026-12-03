# Runs and sandboxes

How a stage is executed, where it runs, what it may reach, and where state is stored.

## Where a run executes

An environment names a sandbox provider, and a runner offers the providers that it has. nigel is meant to work with every kind in this table. A provider reports what it can do, and the engine uses what is there. No kind is required.

| Where | Examples | What it separates | When |
| --- | --- | --- | --- |
| A folder on the runner | The `local` provider | Nothing. The agent runs as the runner's user and reads what that user can read. For development. | 0.1 |
| A git worktree on the runner | A worktree of a repository that the runner keeps | The files and the branch of each task. Not the machine, and not the repository that the worktrees share. | 0.3 |
| A container | Docker, Podman, also with gVisor or Kata as the runtime | The files, the processes and the network of each run. A prepared image works as a snapshot. | 0.3 |
| A microVM or unikernel | Firecracker, Unikraft | A kernel of its own for each run. It starts from a snapshot in milliseconds and can fork a running sandbox. | One of these two kinds in 0.3, the rest later |
| A hosted sandbox service | E2B, Daytona, Vercel Sandbox, Unikraft Cloud | The same, with no machines to operate. | One of these two kinds in 0.3, the rest later |
| A cluster | Kubernetes pods | What the cluster separates. It fits a cluster that exists. | Later |
| A durable machine | One machine per project with one workspace per task, for example a worktree | Little. Nothing has to start. | Later |
| A hosted agent service | Claude Managed Agents | The vendor runs the agent loop and a container for each session. | Later, as the third harness |

0.3 also brings a warm pool, which wraps any provider and keeps prepared sandboxes ready. The one provider with snapshots in 0.3 is chosen by measuring the time from a claim to the first agent turn.

**A worktree separates tasks. It does not isolate them.**

- A worktree gives each task its own files and its own branch. It starts fast, because nothing is cloned.
- It is no boundary. The agent runs as the same user, with the same network and the same credentials. It can change the repository that all worktrees share: its branches, its configuration and its hooks.
- A commit is visible in every worktree, also when it was never pushed. A stage that must prove that the work left the sandbox therefore runs on a fresh copy.
- Use a worktree to run several tasks at once on a machine that you trust. Use a container or a microVM when the agent must not reach the machine.
- In 0.1 and 0.2 an environment can create a worktree with its own commands, and nothing removes it afterwards. From 0.3 a source can be placed as a worktree, and the runner removes it together with the sandbox.

**A hosted agent service is a harness and a sandbox in one.** With Claude Managed Agents, Anthropic runs the agent loop, and the agent's tools run in a container for each session. nigel treats such a service as one plug-in that provides a harness and a sandbox.

- **Two modes.** In the first, Anthropic hosts the container, and the harness and the sandbox only work together. In the second, the tools run on your own machines and connect outwards. The service is then only a harness, and it works with any sandbox provider. The first mode is built first.
- **What stays in nigel.** The whole process: the stages, the typed results, the gates and the thread. nigel's tools, such as `ask` and `submit_result`, are custom tools of the session, and the adapter answers them. A question to a person waits inside the tool call, and the answer is its result. A comment reaches the agent at its next step in the same turn. A redirect uses the interrupt of the service. When the service asks whether a tool call may run, nigel's permission rules answer. The service never has to reach nigel.
- **What does not apply to such a stage.** The service prepares the workspace and holds credentials in its own way. So `setup` and `start`, snapshots, the warm pool and the broker are not used. The model is Claude. An action stage is a plain command, so it runs with another provider.
- **What it brings.** The stage needs no runner with sandboxes. A session that waits for a person stays at the service, so no warm period is needed. When a runner is lost, the agent goes on until it needs an answer, and another runner attaches to the session with nothing but its id.
- **What it costs.** It needs an account with that vendor, and the history of a session is stored there. This is a choice of the project. nigel itself needs none. The service has loops of its own for quality, for several agents, for memory and for schedules. A project leaves them off, so that the process has one owner.

A hosted agent service fits work that has no repository and no toolchain to prepare, such as writing content or answering a call. A deployment for such work is the control plane and its database. For software, a harness in a sandbox of your own stays the better choice.

## Runs, runners and workspaces

**Runs and leases**

- Entering a stage queues a run. The run names an environment.
- A runner announces which sandbox providers it has. It claims the oldest queued run that it can execute.
- A claim is a **lease** that the runner renews with a heartbeat. If the runner dies, the lease expires. The run is then queued again, up to a maximum number of attempts (two by default). After that the run fails and the task needs a decision.
- The runner creates the sandbox, runs the setup and start commands, injects the allowed secrets, starts the harness through its adapter, forwards events, and reports the end state.
- The runner always enforces the time limit of a run.
- A claimed run cannot wait for ever on work that never starts. A setup or start command has a timeout, and a harness that sends nothing after its first message fails the run.

The runner protocol is outbound-only and language-neutral. Appending events is safe to retry.

**A sandbox is disposable.** A run must be able to start in a fresh sandbox on any runner, because a runner can die. Work that a later run needs must leave the sandbox: pushed to an outside system such as a git branch, attached as an artifact, or put in the stage result.

- Every run gets these environment variables: `NIGEL_PROJECT`, `NIGEL_TASK_ID`, `NIGEL_STAGE`, `NIGEL_RUN_ID`.
- A stage or an environment can declare more with `env`. Each value is an expression over the task, for example `PR_URL: task.results.implement.pr_url`.
- Values are passed as environment variables. They are never pasted into command text.
- The core has no repository feature. An environment prepares its workspace with commands. In the example of [Definition files](definitions.md#definition-files), every run works on a clone of the repository with the branch `task/<task id>` checked out. That is how `check` tests what `implement` pushed.
- An environment has two lists of commands. `setup` prepares what does not depend on the task, for example cloning and installing dependencies, and the engine may reuse its result. `start` runs at the start of every run, for example to fetch and check out the task's branch.

**Access without the credential.** An agent needs the outside systems it works on. It reads discussions and check results, pushes its work so that the work survives the sandbox, and opens the pull request. It does not need a credential that reaches further than its task or lives longer than its run. nigel keeps the two apart.

- **Content in.** An environment can list `sources`. Each names a connector and what to fetch, for example a repository. The runner fetches it outside the sandbox, keeps a copy for later runs, and places it in the sandbox before `setup`. The first copy needs no token inside the sandbox, and the clone step drops out of every run.
- **Access during the run.** When a command in the sandbox needs a credential, for example `git push`, it asks a broker on the runner. The broker hands out a short-lived credential that covers only what the task needs, for example one repository. Where the provider allows it, the request goes through a proxy that adds the credential outside the sandbox instead. The long-lived secret never enters the sandbox.
- **Limits.** The connector applies the limits that the outside system offers, for example a credential for one repository and branch rules that keep the agent's identity off protected branches. These hold even when an agent ignores its instructions.
- **Publishing by the engine.** A stage that must run without any outside access can `publish` a source instead. After a valid result, the runner hands the changed content to the connector, which publishes it under the task's name and returns a link. This also serves content that has no push of its own.
- **Secrets** that an environment names are given to its `setup` and `start` commands only. The harness process gets a secret only when the agent file names it.

These parts are the same for every product. Which one a project leans on differs. A software project lets the agent push through the broker. An advertising project would give the agent read access to campaign results through a tool and let the engine publish an approved ad through the connector, because that credential can spend money.

Commands that clone with a token still work, and that example uses one for brevity. It is the weakest choice: a long-lived token is inside the sandbox. The broker, sources and publishing arrive with 0.3.

**Waiting and continuing.** A kept sandbox saves time and tokens, so the engine reuses one when it can.

1. When an agent asks a question, its turn ends and the run waits. The runner keeps the session and the sandbox alive for a **warm period**. An answer inside that period starts the next turn in the same session.
2. After the warm period, the runner closes the session and stops the sandbox. It keeps the stopped sandbox for a **retention period** and then destroys it. The run ends as paused.
3. When the answer arrives later, the engine queues a **continuation** that points at the paused run. The runner that holds the stopped sandbox has the first claim for a short time. It starts the sandbox and resumes the harness session, if the adapter can resume.
4. If that runner does not claim in time, or the sandbox is gone, or the adapter cannot resume, any runner takes the continuation. It starts a fresh sandbox and a new session. The new session gets the stage prompt, the task's inputs, earlier results, the questions, answers and comments from the thread, and the new answer. The engine builds this text without a model.

The same steps apply when a stage is entered again, for example after a failed check. They also apply after a budget is raised. A run that is lost in a crash always continues on the fresh path.

**Starting fast.** A fresh sandbox that runs every command is the slowest way to start a run. It is also the one that always works, so it stays the reference: a run that starts any other way must reach the same result. The engine uses a faster way when the provider offers one, in this order:

1. **The kept sandbox** of the same task, as described above.
2. **A warm spare.** A sandbox that was prepared before any run needed it, with `setup` done and, when the adapter allows it, the harness already started.
3. **A snapshot.** `setup` ran once, the provider saved the result, and each run starts from the saved state. Some providers can also **fork** a running sandbox, memory included.
4. **A fresh sandbox**, then `setup`.

`start` runs in every case. A warm spare or a snapshot belongs to one environment of one definition snapshot, and it is rebuilt when it is older than the environment's `refresh` period. The thread records which way a run started and how long the start took.

## Control at the edges

- **Secrets.** Named secrets are stored encrypted in the control plane. An environment and an agent each have an allow-list, and a run gets the secrets on both lists as environment variables in the sandbox. Harness credentials are secrets too. A local runner may use the machine's own harness login instead; this is for development.
- **Budget.** Budgets are in **active time** and **tokens**.
  - An agent's `budget` limits one run. The `budget` in `project.yaml` limits the sum of all runs of one task. Time counts only while a run is active, not while a task waits.
  - The runner always enforces time. Tokens are enforced when the adapter reports usage. If a harness reports no usage, only the time limit applies, and `nigel validate` warns when a token budget is set for it.
  - There are no money amounts in the first version, because the engine keeps no price table. Usage events record tokens per model, so cost can be worked out later.
  - When a limit is hit, the engine interrupts the run and the task needs a decision. An approver raises the task's limit or cancels. After a raise, the engine queues a continuation.
- **Permissions.** When a harness asks "may I do this?", the engine answers from the agent's ordered `permissions` rules. A rule matches on the kind of tool call and a pattern, and decides allow, deny or ask. "Ask" becomes an approval request to a person; if nobody answers within the rule's timeout, the answer is deny. When the runner is lost while a request is open, the request closes as expired, and the person is told. The default is allow, because the sandbox is the boundary. A harness that never asks is controlled by the sandbox only.
- **Gates.** See [The process](tasks-and-process.md#the-process).
- **Sandbox.** Isolation is the provider's job.

## Storage

- One Postgres database holds signals, tasks, threads, runs, leases, timers, definitions, connector instances, users and secrets. Other databases are not supported.
- Raw transcripts and uploaded files go to a blob store behind a small interface. A local directory is the first implementation.
- nigel must start locally with one command and no manual database setup. An embedded Postgres is acceptable if it passes the same tests.
