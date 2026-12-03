# Runs and sandboxes

How a stage is executed, where it runs, what it may reach, and where state is stored.

## Where a run executes

An environment names a sandbox provider, and a runner offers the providers that it has. nigel is meant to work with every kind in this table. A provider reports what it can do, and the engine uses what is there. No kind is required.

| Where | Examples | What it separates | When |
| --- | --- | --- | --- |
| A folder on the runner | The `local` provider | Nothing. The agent runs as the runner's user and reads what that user can read. For development. | 0.1 |
| A git worktree on the runner | A worktree of a repository that the runner keeps | The files and the branch of each task. Not the machine, and not the repository that the worktrees share. | 0.4 |
| A container | Docker, Podman, also with gVisor or Kata as the runtime | The files, the processes and the network of each run. A prepared image works as a snapshot. | 0.2 |
| A microVM or unikernel | Firecracker, Unikraft | A kernel of its own for each run. It starts from a snapshot in milliseconds and can fork a running sandbox. | One of these two kinds in 0.4, the rest later |
| A hosted sandbox service | E2B, Daytona, Vercel Sandbox, Unikraft Cloud | The same, with no machines to operate. | One of these two kinds in 0.4, the rest later |
| A cluster | Kubernetes pods | What the cluster separates. It fits a cluster that exists. | Later |
| A durable machine | One machine per project with one workspace per task, for example a worktree | Little. Nothing has to start. | Later |
| A hosted agent service | Claude Managed Agents | The vendor runs the agent loop and a container for each session. | Later, as the third harness |

0.4 also brings a warm pool, which wraps any provider and keeps prepared sandboxes ready. The one provider with snapshots in 0.4 is chosen by measuring the time from a claim to the first agent turn.

**A worktree separates tasks. It does not isolate them.**

- A worktree gives each task its own files and its own branch. It starts fast, because nothing is cloned.
- It is no boundary. The agent runs as the same user, with the same network and the same credentials. It can change the repository that all worktrees share: its branches, its configuration and its hooks.
- A commit is visible in every worktree, also when it was never pushed. A stage that must prove that the work left the sandbox therefore runs on a fresh copy.
- Use a worktree to run several tasks at once on a machine that you trust. Use a container or a microVM when the agent must not reach the machine.
- Until 0.4 an environment can create a worktree with its own commands, and nothing removes it afterwards. From 0.4 a source can be placed as a worktree, and the runner removes it together with the sandbox.

**A hosted agent service is a harness and a sandbox in one.** With Claude Managed Agents, Anthropic runs the agent loop, and the agent's tools run in a container for each session. nigel treats such a service as one plug-in that provides a harness and a sandbox.

- **Two modes.** In the first, Anthropic hosts the container, and the harness and the sandbox only work together. In the second, the tools run on your own machines and connect outwards. The service is then only a harness, and it works with any sandbox provider. The first mode is built first.
- **What stays in nigel.** The whole process: the stages, the typed results, the gates and the thread. nigel's tools, such as `ask` and `submit_result`, are custom tools of the session, and the adapter answers them. A question to a person waits inside the tool call, and the answer is its result. A comment reaches the agent at its next step in the same turn. A redirect uses the interrupt of the service. When the service asks whether a tool call may run, nigel's permission rules answer. The service never has to reach nigel.
- **What does not apply to such a stage.** The service prepares the workspace and holds credentials in its own way. So `setup` and `start`, snapshots, the warm pool and the proxy are not used. The model is Claude. An action stage is a plain command, so it runs with another provider, and a stage of this kind cannot declare a [check](tasks-and-process.md#loops-parallel-stages-and-sub-processes).
- **What it brings.** The stage needs no runner with sandboxes. A session that waits for a person stays at the service, so no warm period is needed. When a runner is lost, the agent goes on until it needs an answer, and another runner attaches to the session with nothing but its id.
- **What it costs.** It needs an account with that vendor, and the history of a session is stored there. This is a choice of the project. nigel itself needs none. The service has loops of its own for quality, for several agents, for memory and for schedules. A project leaves them off, so that the process has one owner.

A hosted agent service fits work that has no repository and no toolchain to prepare, such as writing content or answering a call. A deployment for such work is the control plane and its database. For software, a harness in a sandbox of your own stays the better choice.

## Runs, runners and workspaces

**Runs and leases**

- Entering a stage queues a run. The run names an environment.
- A runner announces which sandbox providers it has. It claims the oldest queued run that it can execute.
- A claim is a **lease** that the runner renews with a heartbeat. Each claim starts a new **attempt** of the run, and the attempt has a number. What happens when a lease is lost follows below.
- The runner creates the sandbox, runs the setup and start commands, injects the allowed secrets, starts the harness through its adapter, forwards events, and reports the end state.
- The runner always enforces the time limit of a run.
- A claimed run cannot wait for ever on work that never starts. A setup or start command has a timeout, and a harness that sends nothing after its first message fails the run.

The runner protocol is outbound-only and language-neutral. Appending events is safe to retry.

**Only the holder of the lease acts.** A runner can stall, lose its network, or come back after another runner took the run. The rules below limit what such a runner can do. They do not close every gap: a runner whose whole machine stops for a time can finish a step that had started. What then still holds is the check at the outside system.

- **Every write names its attempt, and the check is part of the write.** A write for a run is an event, a tool call, a result, a heartbeat, a give-back or the end state. It is made in one transaction, under the lock of the task. It succeeds only when the attempt is the current one of the run, has not ended, and the task still wants the run. The check and the write cannot come apart.
- **Only the engine ends an attempt for time.** A lease has a deadline. One statement of the engine ends an attempt whose deadline has passed. Until that statement has run, the holder can still renew and write, so a late heartbeat from a healthy runner is welcome. No second runner can hold a run before the first attempt has ended. A runner renews the leases of all its attempts with one heartbeat.
- **One clock.** The database sets every deadline and judges it. No runner's clock and no clock of a control-plane process decides whether a lease holds. Several control-plane processes need this. It is not all that they need, and they are not supported yet (see [Overview](overview.md#goals)).
- **A run acts only while its task wants it.** A task wants a run while the task is open and stands at the stage and the entry that the run was queued for. A move, a cancel and a change to needs decision end the current attempt in the same transaction, so every later write of that attempt is refused. The runner learns it with its next heartbeat and destroys the run. The run of the new stage is queued when the old attempt is known to be over: its runner has confirmed, or its lease has run out. A run that its task no longer wants is never queued again.
- **A runner that cannot renew stops by itself** (from 0.2, when runners run on other machines). The runner keeps a deadline of its own: the time at which it sent its last heartbeat that was answered, plus the lease, minus ten seconds. It measures with a clock that also counts the time the machine slept. The engine never ends an attempt before the full lease has passed on the database's clock, so the two clocks only have to run at the same speed. At its deadline the runner freezes the processes of the run, or stops the sandbox when the provider cannot freeze. It lets them go on when the engine confirms the lease, and it destroys them when the engine says that the lease is gone. It looks at its deadline again before each step that acts outside.
- **Credentials end with the attempt** (from 0.2, with the proxy). A credential that the control plane makes for a run belongs to one attempt and lives no longer than it must. When the attempt ends, the control plane withdraws what can be withdrawn. The proxy and the path to the relay carry the deadline of the attempt and refuse every request after it, also when the runner itself has stopped. A stale runner then also fails at the outside system.
- **A runner has a credential of its own** (from 0.2) that an owner issues. The control plane takes the identity of a runner from that credential and never from what the runner says.

**When a lease is lost.** The engine ends no attempt for a deadline that passed while it could not take heartbeats. It keeps the time of its last check in the database. When a check comes more than two intervals late, every deadline that passed in the gap moves to one lease period from now. A lease gets this at most three times in a row without a heartbeat, so a control plane that keeps restarting cannot keep a dead run for ever. The thread records why an attempt ended.

- **A runner that shuts down gives its runs back.** It first stops the work: it interrupts the turn of an agent, and it lets the command of an action end within the time that it has. A run that is given back is queued again and counts as no lost attempt. A run can be given back five times. After that it fails, and the task needs a decision.
- **An agent stage is run again,** after at most two lost attempts by default. The new attempt is told that an earlier one was cut off, and which tool calls the thread shows as started and not ended. The list can miss the last ones. The agent must check what exists before it repeats a step that changes something outside.
- **An action stage is run again only when that is safe.** A command cannot look before it acts. An action is run again when it declares `retry: safe`. It is also run again when its definition gives it nothing to change outside: no secret and no network in `setup`, in `start` and in the command, no source that is placed as a worktree, no folder that it shares with another run, and no `publish`. `nigel validate` works this out and says for each action which of the two holds. With a provider that cannot close the network only the declaration counts. The same rule decides whether an action whose command had started is given back when its runner shuts down.
- **Otherwise the outcome is unknown.** The attempt may have opened the pull request or published the post. The engine does not run the command a second time, and the task needs a decision. An owner looks at what happened and has three ways on. `nigel task retry <id>` runs the stage again in the same entry, with the same idempotency key. `nigel task result <id> <stage> --json <result>` hands in the result that the owner found outside, and the thread records who did. `nigel task cancel <id>` ends the task. A move to the same stage is a new entry with a new key.
- **A `publish` is no part of an attempt.** The connector carries it out with the idempotency key of the entry, after the result is stored. It is tried again without running the stage again.
- The active time and the tokens of an attempt that was lost or given back count against the budget of the run and of the task.
- After the last lost attempt the run fails and the task needs a decision.

**A sandbox is disposable.** A run must be able to start in a fresh sandbox on any runner, because a runner can die. Work that a later run needs must leave the sandbox: pushed to an outside system such as a git branch, attached as an artifact, or put in the stage result.

- Every run gets these environment variables: `NIGEL_PROJECT`, `NIGEL_TASK_ID`, `NIGEL_STAGE`, `NIGEL_RUN_ID`, `NIGEL_ATTEMPT` and `NIGEL_IDEMPOTENCY_KEY`. `NIGEL_PROJECT`, `NIGEL_TASK_ID` and `NIGEL_RUN_ID` hold unique ids, never a name or a short number (see [Tasks and the thread](tasks-and-process.md#tasks-and-the-thread)). The command of an action stage also gets `NIGEL_RESULT_FILE` (see [The process](tasks-and-process.md#the-process)).
- The idempotency key is a random value that the engine makes when a task enters a stage. Every attempt and every continuation of that entry gets the same key. A run for one item of a list, and a member of a group, gets the key of the entry with its own part added. A key cannot be worked out from the names of the task and the stage.
- A command or an agent passes the key on where the outside system accepts one. That system then does the work once, for as long as it keeps the key. Most systems have no such key. There the command first looks for what it would create, by a mark that it left, such as the branch of the task.
- A stage or an environment can declare more with `env`. Each value is an expression over the task, for example `PR_URL: task.results.implement.pr_url`.
- Values are passed as environment variables. They are never pasted into command text.
- The core has no repository feature. An environment prepares its workspace with commands. In the example of [Definition files](definitions.md#definition-files), every run works on a clone of the repository with the branch `task/<task id>` checked out. That is how `check` tests what `implement` pushed.
- An environment has two lists of commands. `setup` prepares what does not depend on the task, for example cloning and installing dependencies, and the engine may reuse its result. `start` runs at the start of every run, for example to fetch and check out the task's branch.

**What leaves the runner.** Output, messages and tool calls pass one step on the runner before they are sent.

- **Safe to store.** The runner reads output as text. A character that is split across two reads is joined first. Bytes that are no valid text are replaced, a zero byte among them, and an event is never cut inside a character. A command that prints binary data can therefore neither fail a run nor stall its events.
- **One masking step.** It covers everything that leaves the runner: output, agent messages, tool calls with their arguments, updates, questions, results, artifacts and the raw transcript. It replaces the values of the secrets that the run was given. It keeps the end of each read until the next one arrives, so a secret that is split across two reads or across a cut is masked too.
- **Masking catches accidents.** It does not stop an agent that wants to leak a value, because a value can be written in another form. What protects a secret is that the process never gets it (see [What an agent can reach](#what-an-agent-can-reach)).
- **The cap keeps both ends.** The output of a run has a cap (see [Default numbers](implementation.md#default-numbers)). Above it the runner keeps the beginning and the end, and one event between them says how much was left out. It sends the beginning as it arrives and the end when the process has ended. **Why.** The end of a failed test log names the failure, and a cap that keeps only the beginning cuts it off.

**A stage that judges work takes no instructions from that work.** A review judges what another stage made. When its run starts inside that work, the work chooses what the reviewer follows: an instruction file, a rules file, a script that the stage calls. The author of the work would then write the rules of its own review.

- The environment of such a stage starts from the **base**: what `setup` prepared, before anything of the task is in the sandbox. Its `start` commands leave the base as it is.
- The work under review comes in as something to read. `start` places it in a folder of its own next to the base, or as the difference to the base. An `env` value names the work by an identifier that cannot change (see [What an approval binds](tasks-and-process.md#what-an-approval-binds)).
- What the stage follows comes from the definition snapshot and from the base: the instructions and the skills of its agent, a rules file, the command of an action and the scripts that the command calls.
- A stage that must run the work, such as a test run, cannot keep the rule in full, because the tests are part of the work. Its command still comes from the definition snapshot, and its result says no more than that this command ended well.
- The engine does not know what the work is. To the core these are an environment, its commands and its variables. For a project that works on a repository, the base is the default branch and the work is the commit of the task.

**Access without the credential.** An agent needs the outside systems it works on. It reads discussions and check results, pushes its work so that the work survives the sandbox, and opens the pull request. It does not need a credential that reaches further than its task or lives longer than its run. nigel keeps the two apart.

- **Content in.** An environment can list `sources`. Each names a connector and what to fetch, for example a repository. The runner fetches it outside the sandbox, keeps a copy for later runs, and places it in the sandbox before `setup`. The first copy needs no token inside the sandbox, and the clone step drops out of every run.
- **A copy is current, or the run does not start on it.** Before each run the runner fetches what changed in a source and then places the source. The connector names the revision that it fetched, and the thread records it. When the fetch fails, the run does not start on the older copy. It counts as a run that could not run: the engine tries it once more, and after a second failure the task needs a decision (see [The process](tasks-and-process.md#the-process)). From 0.4 the runner can leave the fetch out when it fetched the source a short time before and the connector has reported no change since. **Why.** A stage that works on one named commit, such as a review, must get that commit. A run on an older copy would judge other work than the thread says, and nobody would see it.
- **The copy of the runner stays its own.** A sandbox gets a copy of a source and never the copy that the runner keeps. What comes back from a sandbox is data, and the runner and the connector run no tool on it that takes orders from that data. A repository is the example. It holds a configuration and hooks of its own, and git follows them, so a git command of the runner in a folder that an agent wrote would run the agent's code outside the sandbox. To publish a repository, the commits therefore leave the sandbox as one file that a command inside the sandbox wrote. The runner reads the file into its own copy and checks it there. A worktree cannot keep this rule, because all worktrees share one repository (see [Where a run executes](#where-a-run-executes)).
- **Access during the run.** When a command in the sandbox needs a credential, for example `git push`, the proxy adds it outside the sandbox (see [What an agent can reach](#what-an-agent-can-reach)). The sandbox holds a placeholder that is worth nothing anywhere else.
- **A credential for one attempt.** The control plane keeps the long-lived secret and makes a credential for one attempt of one run. With a GitHub App that is a token for one repository. It lives one hour at most, and the control plane withdraws it when the attempt ends. Such a token covers the whole repository. On the code host the proxy therefore allows only these requests: fetching the repository over git, pushing to the branch of the task, and the read calls of the API that the connector lists. It refuses every other request: a push that names another branch or a tag, a push that deletes a branch, and every write call of the API.
- **Writing through a tool of the connector.** An agent opens a pull request with a tool that the connector offers. The tool runs outside the sandbox, holds the credential, and opens the pull request from the branch of the task and from no other. The proxy then has to understand no write call of the API. For anything else the engine publishes.
- **Not covered:** a push that replaces the history of the task's own branch, and what the repository starts when a branch is pushed. The rules of the repository limit both. Large files that git stores outside the repository do not pass.
- **Limits.** The connector applies the limits that the outside system offers, for example a credential for one repository and branch rules that keep the agent's identity off protected branches. These hold even when an agent ignores its instructions.
- **Publishing by the engine.** A stage that must run without any outside access can `publish` a source instead. After a valid result, the runner hands the changed content to the connector, which publishes it under the task's name and returns a link. This also serves content that has no push of its own. It is the safest way to write: the sandbox needs no credential at all, not even through the proxy.
- **Secrets** that an environment names are given to its `setup` commands only. `setup` runs before any content of the task is in the sandbox. `start` runs after it: it gets no secret of the environment, and the network list of the run applies to it. The runner removes the secrets of `setup` before the result is handed to a run or saved as a snapshot. `nigel validate` reports a `setup` that writes a secret into a file, as a clone with a token in the address does.

These parts are the same for every product. Which one a project leans on differs. A software project publishes its branch through the engine, or it lets the agent push through the proxy when the agent must see what the push did. An advertising project would give the agent read access to campaign results through a tool and let the engine publish an approved ad through the connector, because that credential can spend money.

The proxy, sources and publishing arrive with 0.2. Until then an environment clones with a token in a `setup` command. That is the weakest choice: a long-lived token is inside the sandbox.

**Waiting and continuing.** A kept sandbox saves time and tokens, so the engine reuses one when it can.

1. When an agent asks a question, its turn ends and the run waits. The runner keeps the session and the sandbox alive for a **warm period**. An answer inside that period starts the next turn in the same session.
2. After the warm period, the runner closes the session and stops the sandbox. It keeps the stopped sandbox for a **retention period** and then destroys it. The run ends as paused.
3. When the answer arrives later, the engine queues a **continuation** that points at the paused run. The runner that holds the stopped sandbox has the first claim for a short time. It starts the sandbox and resumes the harness session, if the adapter can resume.
4. If that runner does not claim in time, or the sandbox is gone, or the adapter cannot resume, any runner takes the continuation. It starts a fresh sandbox and a new session. The new session gets the stage prompt, the task's inputs, earlier results, the questions, answers and comments from the thread, and the new answer. The engine builds this text without a model.

A stopped sandbox is kept from 0.4. Until then the runner destroys the sandbox after the warm period, and a continuation always takes step 4.

The same steps apply when a stage is entered again, for example after a failed check. They also apply after a budget is raised. A run that is lost in a crash always continues on the fresh path.

**A session that stages share** (from 0.4). Stages can name one session (see [Stages that share a session](tasks-and-process.md#stages-that-share-a-session)). The steps above carry it from one stage to the next.

- When a run of such a stage ends with a result, the runner keeps its session and its sandbox as it does for a run that waits.
- When the task enters the next stage of the session, the engine queues a continuation that points at the latest run of the session. The runner that holds the session has the first claim. It sends the turn in the session when the session is still alive, and it resumes the session when it was closed. Otherwise step 4 applies.
- The runner writes the skills of the new stage into the sandbox before the turn.
- The thread records whether a run went on in an earlier session or started a new one.

**When the model provider cannot answer** (from 0.4). A harness adapter reports why the work stopped. Two reasons are not faults of the run, and the engine keeps them apart from a failure.

- **The provider is unreachable or overloaded.** The runner sends the turn again after a pause that grows, five times at most by default. The session and the sandbox stay as they are.
- **The quota of the account is used up.** The run waits. When the provider names the time at which the quota is free again, the engine waits until that time. Otherwise it tries again after a pause that grows, for six hours at most by default. After that the task needs a decision.
- A wait for the provider uses no attempt of the run and no entry of the stage, and it counts no active time. The thread says what the task waits for and until when.
- The run waits like a run that waits for a person. The session and the sandbox are kept for the warm period, and after it the work goes on as a continuation.
- A quota belongs to a login, not to a run. While one run waits for it, the engine starts no other run that uses the same harness login: the secret that `auth` names, or the login of the machine. Otherwise every queued run would start, fail and wait.
- An adapter that cannot tell these reasons apart reports a failure, and the run fails as before.

**Starting fast.** A fresh sandbox that runs every command is the slowest way to start a run. It is also the one that always works, so it stays the reference: a run that starts any other way must reach the same result. The engine uses a faster way when the provider offers one, in this order:

1. **The kept sandbox** of the same task, as described above.
2. **A warm spare.** A sandbox that was prepared before any run needed it, with `setup` done and, when the adapter allows it, the harness already started.
3. **A snapshot.** `setup` ran once, the provider saved the result, and each run starts from the saved state. Some providers can also **fork** a running sandbox, memory included.
4. **A fresh sandbox**, then `setup`.

`start` runs in every case. A warm spare or a snapshot belongs to one environment of one definition snapshot, and it is rebuilt when it is older than the environment's `refresh` period. The thread records which way a run started and how long the start took.

**The warm pool** (from 0.4). A spare is prepared before any run exists. These rules follow from that.

- **What a spare belongs to.** A spare whose harness has started also belongs to that harness and to its placement. Only a run with the same harness and placement takes it.
- **The values of the run come at the claim.** Neither the sandbox of a spare nor a harness that has started in it holds the variables of the run. `start` and every command that the runner carries out get them in their environment, and that covers the split placement. Inside, the commands of the agent get the environment of the harness, which was fixed when the harness started. The runner therefore writes the variables of the run into a file outside the workspace, and the adapter makes the harness read that file before each command. An adapter that cannot do this does not start its harness in a spare. Whether the wrappers of Claude Code and Codex can is not tried (see [Not decided yet](../roadmap.md#not-decided-yet)).
- **A spare is prepared while no run starts.** The pool prepares a new spare only while no run is starting on the runner, and it waits a short time after the last start. **Why.** Preparing a spare needs the disk and the processor that a starting run needs, and a start that a person waits for comes first.
- **The pool is filled before the first run.** A runner fills the pool when a definition is applied and when the runner starts. The first run of an environment then pays neither for the image nor for `setup`.
- **A spare that fails is not made again at once.** When a spare ends before a run took it, the pool waits before it makes the next spare of that environment, and it waits longer each time. The runner reports the failure. Until a spare stays alive, the runs of that environment start in a fresh sandbox.

## What an agent can reach

An agent reads text that nobody checked: an issue, a web page, the output of a tool. Such text can carry instructions. The design does not count on an agent to refuse them. It keeps what has value out of the agent's reach.

The rules below hold from 0.2, each for the providers that can keep it. A provider says what it can: `boundary`, `egressHosts` (it can close the network of a sandbox to all but listed hosts) and `egressProxy` (it can send the traffic of a sandbox through the runner's proxy). The first rule also holds in 0.1. The `local` provider and a worktree are no boundary (see the last entry under [Control at the edges](#control-at-the-edges)).

**A session takes everything from its spec.** Instructions, skills, tools, the model, the permission mode and the environment come from the definition snapshot and from nowhere else.

- The runner creates an empty configuration folder for each attempt, outside the workspace, and removes it with the sandbox. A kept sandbox keeps it, so that a session can be resumed. The adapter switches the setting sources of the harness off, names the tools and the MCP servers itself, and sets the permission mode after the start and after every resume.
- A mode that is not confirmed stops the run. After the start and after every resume the adapter reads the permission mode back from the session. When the session reports another mode, or none, the adapter sends no prompt. The run counts as one that could not run, as when a source cannot be fetched (see [Runs, runners and workspaces](#runs-runners-and-workspaces)), and the thread names the mode that was asked for and the mode that was found. **Why.** A session in a mode of the harness's own still works. The harness then decides by itself what needs a question, the permission rules are not applied, and nothing else would show it.
- This covers what a harness loads by itself from the user and from the workspace: settings, hooks, permission rules, instruction and memory files, skills, sub-agents, commands, MCP servers and plug-ins. Skills come from the definition snapshot. A skill folder that the workspace already holds does not take their place.
- Not covered: settings that an administrator of the machine manages for the harness. They apply. Not covered: what the commands of the agent load, such as the git configuration and the hooks of the workspace.
- A process of a run gets an environment that is written out: `PATH`, a `HOME` that the runner creates for the attempt, `LANG`, `TERM`, `TMPDIR`, the variables of the run, what the definition declares, and the secrets that the file which starts the process names. It never gets the environment of the runner, and its `HOME` is not the home of the person.
- A file in the workspace is never an instruction by itself. An agent reads `AGENTS.md` when its instructions tell it to, as it reads any other file.
- A prompt is text and nothing else. A harness can treat parts of a prompt as orders to itself: a sign in front of a path makes it read that file, and a line that starts like one of its commands runs that command, both without the model. The adapter switches this off, or it passes the text so that the harness does not act on it. This matters most for outside text inside a prompt. The memory that a harness keeps by itself between sessions is off.
- In 0.1 the model credential is a token that the person creates for nigel and stores as the secret that `auth` names. A run takes nothing else from the person. With the `local` provider this keeps mistakes away and is no boundary: a command can still read the person's files by their full path.

**No sandbox holds the credential of a model provider.** A harness sends its model requests to a **relay**, and the relay holds the credential.

- A harness holds no token for the relay either. It sends its requests to an address inside its sandbox. The runner carries them out of the sandbox and adds a token that the control plane signed for this attempt. The token names the run, the attempt and the policy of the agent, and it ends after one lease period. The runner gets a new one with each heartbeat. The relay checks the signature and the end time, and it reads nothing from the database to do so. When an attempt ends, its last token is good for one lease period at most.
- The relay forwards a request only when it fits the policy of the run. The policy comes from the agent file: the paths of the provider's API that the harness needs, the models, and the tools of the provider that the agent may use. By default an agent may use none of those tools: no web search, no web fetch, no code execution at the provider, no remote MCP server, no file upload and no batch. The relay reads every request, refuses what the policy does not name, and refuses a field that it does not know.
- The relay changes nothing else in a request and adds the credential. It never writes a request of its own, and it never sends one a second time. The rule that the engine calls no model stands.
- A tool of the provider that an agent file allows is a way out of the sandbox that the proxy does not see. `nigel validate` reports an agent that has such a tool and a secret.
- **Budgets.** Before the relay forwards a request, it sets aside the largest cost that the request can have: its input, counted from its size, and the output limit that it names. A request without an output limit is refused. When the answer ends, the relay books what the provider reports and frees the rest. A budget is therefore never passed, and a run can stop a little before its budget is used up. An answer that is cut off is booked at what was set aside.
- The relay takes a part of what is left of a budget for an attempt, in one statement, and serves requests against it. It writes what was used when the part is used up, when the attempt ends, and every thirty seconds. A part that was taken and not reported for two minutes is booked as used. Runs of one task that work at the same time each hold a part. When one of them finds nothing left, the engine first takes back what the others have not used.
- The relay's count is the usage of a run. What a harness reports about tokens or cost is recorded next to it and decides nothing. A budget in tokens or in money holds for a provider whose format reports the usage in the answer. For any other, `nigel validate` refuses such a budget.
- When the relay refuses a request, for the budget or for the policy, it answers with an error that a harness does not try again, and the adapter reports the reason. The relay also sees when a provider is overloaded or a quota is used up, and it tells the engine (see [Runs, runners and workspaces](#runs-runners-and-workspaces)).
- The relay keeps no request and no answer. Its log holds the run, the model, the sizes, the usage and the outcome of a request, and never its content.
- The relay is a process of its own kind. `nigel up` starts one with everything else. A larger deployment runs several next to the control plane, and they share nothing but the database. Runners connect outbound to it, as to the control plane, and hold no model credential. Every run needs the relay: when it restarts, the answers that were open are cut, and each harness sends its request again.
- Inside, every command in the sandbox can use the address of the relay. It can spend the budget of the run on requests of its own. The relay records them, and the policy limits what they can ask. In the split placement no command can reach the address.
- A harness that works only with the login of a person cannot use the relay. Such a login lives in the configuration folder of that person, so the empty folder of an attempt cannot hold it either. That is for development. Whether Codex can use the relay is not known yet.

**Outbound traffic is denied by default.** A sandbox reaches nothing outside unless its environment allows it.

```yaml
# in an environment file
network:
  setup: [registry.npmjs.org]          # while the setup commands run
  run: [github.com, api.github.com]    # while the start commands, the agent or the action work
```

- With `egressProxy`, all traffic of a sandbox passes a **proxy** that the runner controls. A name stands for itself only. With no `network` entry a sandbox reaches nothing, in `setup` and in the run.
- The proxy knows the run from the sandbox that a connection comes from. The runner gives each sandbox a way to the proxy of its own, and nothing that a request carries names a run. A sandbox can therefore not ask as another run. The same holds for the address of the relay.
- An allowed host is of one of two kinds. A host that the proxy **ends** is limited: the proxy reads each request, allows the methods and the paths that the connector or the environment names, removes any credential that the request carries and adds its own. A host that the proxy **passes** is allowed whole and unread: every account and every path on it, and every site that answers behind the same name.
- A host that many accounts share is always ended: a code host, a package registry, a storage service. `nigel validate` refuses such a host as a passed one. A registry is read-only unless the environment says otherwise.
- Inside the sandbox every name resolves to the proxy, and all traffic to any address is sent there. The proxy reads the name that the client asks for and resolves it itself. It refuses an address that is private or local, and the address where a cloud hands credentials to its machines. A client that knows nothing of the proxy therefore works too, and every refusal has a name.
- The proxy has a signing certificate for each environment. It can sign only for the hosts that the environment ends. The runner places it at the start of every run, in the system's list and in the variables that common tools read. Not covered: a client that trusts only a list of its own.
- HTTPS passes, and plain HTTP to a listed host for reading. SSH and everything else is closed.
- A host on a private address is reachable when the operator of the deployment lists it. An environment cannot do that by itself. This is how a code host or a registry inside a company network is reached. A service that a test needs, such as a database, runs inside the sandbox.
- `network: open` allows every public host over HTTPS. It opens no other protocol and no private address.
- A host that is not on the list is refused. The thread records each refused host once for a run, with how often it was tried, and at most fifty hosts for a run. A refused name is outside text: a board shows it so that it cannot become a link, and no prompt holds it. Only a change of the environment file allows a host, through `nigel apply`, and the snapshot records who applied it.
- A provider that has only `egressHosts` applies the list itself, and the proxy is not in the path. No credential is added and no path is limited. Names are resolved by the provider, and a refusal is in the thread only when the provider reports it. `nigel validate` refuses a host that must be ended for such a provider. A run that needs a credential there uses sources and publishing.
- For a provider that has neither, `nigel validate` refuses a `network` entry: a rule that nothing enforces is worse than none.
- Every agent stage reads outside text, and so does every command that runs code from the task. `nigel validate` reports each stage that has a secret together with an open network or with a host that is passed unread.

What the list does not stop: an agent can send data to every place that an allowed request can write to. On a host that is ended, that is the one repository and the branch of the task. On a host that is passed, that is whatever the host takes from anyone. The model provider sees every request, and what a provider does with it is outside nigel.

**Where the harness runs.** A harness can run in two places.

| Placement | What it is | What it gives |
| --- | --- | --- |
| Inside | The harness runs in the sandbox of the run, next to the files and the commands. | The three rules above. The commands of the agent run next to the harness and can change what it does. A permission rule and the record of tool calls are then what the harness reports, and the sandbox is the boundary. |
| Split | The harness runs in a small sandbox of its own, without a workspace. It reaches the relay, the engine tools and the tools that the runner serves, and nothing else. Its own tools for files and commands are switched off. The runner carries each call out in the work sandbox. | The same, and more: the runner sees and carries out every call of a file or command tool. A permission rule is enforced, an approval lets exactly one call through, and the record of these calls is the runner's own. No command of the agent can reach the harness, its record or its way to the model. |

- Every harness can run inside. A harness can run split when its adapter declares `clientTools` and the conformance kit has shown it (see [Plug-in interfaces](plug-ins.md#plug-in-interfaces)). A harness is shown to run split for one version of that harness. The adapter names the version and refuses another.
- `nigel apply` works out the placement of each agent and stores it in the definition snapshot: split when the adapter can and the provider is a boundary, inside otherwise. An agent file can name one of the two with `placement`. `nigel apply` prints each agent whose placement differs from the active definition, and a task keeps the placement that it started with.
- `nigel validate` refuses `placement: split` for a harness that cannot. It reports each agent that runs inside and has a permission rule with `ask` or `deny`: inside, such a rule is advice.
- What the split does not change: the model still reads outside text, and it can still use every tool that the run gives it, the engine tools among them.
- What the split costs: a second sandbox, one more step for every tool call, and a harness that works with the runner's tools and not with its own. What depends on its own tools changes or goes: sub-agents, commands that run in the background, skills that run scripts, the web tools of the harness. How much worse an agent then works is not measured.
- A harness sandbox serves one session and is destroyed with it. One that was never used fits any run, so it can be kept warm.
- An interrupt stops the harness. The runner also ends the command that still runs in the work sandbox, because the harness no longer does.
- The runner decides a permission rule where it carries the call out. A harness reports no kind for a tool that the runner serves, so the runner names the kind of each tool that it serves.
- With the `local` provider both placements are processes on one machine, and neither is a boundary.
- A hosted agent service whose tools run on your own machines is the split. One that also runs the tools is neither placement: the vendor carries out the calls, and nigel's permission rules are answers that the vendor asks for.

## Control at the edges

- **Secrets.** Named secrets are stored encrypted in the control plane. A secret reaches a process only when the file that starts the process names it: an environment for its `setup` commands, an agent for its harness, an action stage for its command. Harness credentials are secrets too. From 0.2 they stay with the relay and never enter a sandbox (see [What an agent can reach](#what-an-agent-can-reach)). A local runner may use the machine's own harness login instead; this is for development.
  - **At rest** (from 0.2, when secrets are stored). Each value is encrypted with AES-256-GCM under a key of the deployment. The operator gives that key to the control plane in a file or in a variable, and `nigel up` creates one in the data folder on the first start. The key is never in the database.
  - The control plane derives a key for each purpose from the key of the deployment, with HKDF. A stored secret and a setting of a plug-in are therefore encrypted under different keys.
  - The encryption binds each value to its place: what the value belongs to, such as a project or a connector instance, and its name. A row that someone copies to another project or to another name in the database cannot be read.
  - Each value names the version of the key that encrypted it, so an operator can add a new key. New values use the new key. An old value is read with its old key until a command of the operator has written every value again.
  - **Why.** This needs Postgres and one key, and no account with a vendor. It protects a copy of the database, such as a backup. It does not protect against someone who has both the database and the key.
- **Budget.** Budgets are in **active time**, and from 0.2 also in **tokens** and in **money**.
  - An agent's `budget` limits one run. The `budget` in `project.yaml` limits the sum of all runs of one task. Time counts only while a run is active, not while a task waits.
  - The runner always enforces time. Tokens are enforced when the adapter reports usage. If a harness reports no usage, only the time limit applies, and `nigel validate` warns when a token budget is set for it. From 0.2 the relay counts the tokens of every model request itself, so a budget holds for every harness that uses the relay.
  - **Money** (from 0.2). A budget can hold an amount in US dollars, for example `usd: 20`. The engine works out the cost of a run from its usage events and a **price table**: a file of the deployment that holds the price of input, output and cached tokens for each model, each with the date from which it holds. nigel ships a table to start with, and the operator keeps it current. The engine never fetches prices, so this needs no account with a vendor.
  - When a harness that does not use the relay reports the cost of its session itself, the engine uses that amount. A usage event records the amount and which of the two ways gave it. The amount is fixed when the event is written, so a later change of the table does not change the history. Usage events record tokens per model from 0.1, so the cost of earlier runs can be worked out as well.
  - Unknown cost is not zero. When a run under a budget in money uses a model that has no price, the engine interrupts the run and the task needs a decision.
  - When a limit is hit, the engine interrupts the run and the task needs a decision. An approver raises the task's limit or cancels. After a raise, the engine queues a continuation.
- **Permissions.** When a tool call needs a decision, the engine answers from the agent's ordered `permissions` rules. A rule matches on the kind of tool call and a pattern, and decides allow, deny or ask. "Ask" becomes an approval request to a person; if nobody answers within the rule's timeout, the answer is deny. When the runner is lost while a request is open, the request closes as expired, and the person is told. The default is allow, because the sandbox is the boundary.
  - **A request is bound to its call** (from 0.2). The request shows the exact call: the tool and its arguments. The answer carries a SHA-256 digest of that call. It lets this one call through, once, and it is recorded with the person and the role, as for a gate (see [What an approval binds](tasks-and-process.md#what-an-approval-binds)). A call with other arguments asks again.
  - **What a rule is worth depends on where the harness runs.** In the split placement the runner carries out every call. It compares the digest before it lets a call through, and a rule is enforced. Inside, the harness asks and obeys, and a harness that never asks is controlled by the sandbox only.
  - A rule that matches the text of a command catches mistakes. It is no boundary, because one command can be written in many ways.
  - **Rules of a stage** (from 0.4). An agent stage can list `permissions` rules of its own. For every call of a run of that stage the engine reads both lists, the one of the stage and the one of the agent, and the stricter answer holds: deny before ask, and ask before allow. A stage can therefore take a right away from its agent. It cannot give a right that the agent lacks. The rules of a stage hold for the runs of that stage only, also when several stages share one session (see [Stages that share a session](tasks-and-process.md#stages-that-share-a-session)). What such a rule is worth depends on where the harness runs, as for a rule of the agent. **Why.** One agent can then do two stages with different rights, for example plan without the right to edit and then build. Without this the stage with fewer rights needs an agent of its own, and two agents cannot share a session.
- **Gates.** See [The process](tasks-and-process.md#the-process).
- **Sandbox.** Isolation is the provider's job. The `local` provider and a worktree give none: the agent runs as the user who runs the runner and reaches what that user reaches, the token of the command line and the database of a local nigel included. Approvals, budgets and permission rules then guard against mistakes. They do not hold against an agent that follows hostile instructions.

## Storage

- One Postgres database holds signals, tasks, threads, runs, leases, timers, definitions, connector instances, users and secrets. Other databases are not supported.
- Raw transcripts and uploaded files go to a blob store behind a small interface. A local directory is the first implementation.
- The control plane works with a database role that can add an event and can neither update nor delete one (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)).
- A project sets how long stream events and raw transcripts are kept. Process events are kept (see [The event contract](tasks-and-process.md#the-event-contract)).
- nigel must start locally with one command and no manual database setup. An embedded Postgres is acceptable if it passes the same tests. `nigel up` creates a random password for it on the first start (see [The database in 0.1](implementation.md#the-database-in-01)).
