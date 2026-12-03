# Plug-ins

The parts of nigel that can be exchanged, how they are described, and the interface of each.

## One frame for every plug-in

A harness, a sandbox, a connector and a board do different things, so each kind keeps an interface of its own. What they share is how a plug-in is named, described, configured and checked. That shared part is one frame.

**Why.** Projects with plug-ins from outside authors all ended up with such a frame: a name, a version, the kinds provided, a schema for settings, and the host version that fits. None of them merged the behaviour of different kinds into one interface. The parts that were costly to change later were names, an interface once others used it, and trust defaults. A package split, a registry and signing were added later without harm.

**The manifest.** Every plug-in has one manifest. It declares:

- its name and version, and the nigel versions it works with;
- what it provides: one or more of harness, sandbox, connector and board, each with a name and its capabilities;
- a schema for its settings, with the secrets marked;
- upgrade steps for its settings. When the schema changes, each step turns the settings that were stored under an older version into the next one. Steps only go forward;
- for each part, the process that runs it: the control plane or the runner. A connector can have a part in both: the control plane makes the credential for an attempt, and the runner fetches sources and applies the connector's rules in the proxy. A long-lived credential never reaches a runner.

**How a plug-in runs.**

| Kind | Form | Why |
| --- | --- | --- |
| Harness | Data only, when the harness speaks the Agent Client Protocol: a command, its flags and its capabilities. Code is the way out for a harness that needs more. | The protocol is the boundary, and the harness is a process of its own already. |
| Sandbox, connector, board | A TypeScript package in the process that hosts it. | It is the simplest form to write and to type. A plug-in in the process has no isolation, so a deployment installs only what it trusts. |

A form for plug-ins in other languages, as a separate executable that is tested from outside, is not decided (see [Not decided yet](../roadmap.md#not-decided-yet)).

**Rules that hold from the first version.**

- A definition refers to a plug-in by its name: `harness: { type: claude-code }`, `sandbox: local`, `connector: github`. The name of a published plug-in never changes.
- The plug-ins that ship with nigel use the same interface as any other. There is no second, internal way.
- No type of an outside protocol or library appears in an interface.
- A capability is true only when it works, and the conformance kit tries every capability that a plug-in declares.

**When.** Until 0.4 every plug-in is built in, and only the naming rule matters. The conformance kits for harnesses and sandboxes come in 0.2, and the kit for boards comes in 0.3. The manifest, the loading of plug-ins from packages and one command that runs the conformance kit for whatever a plug-in provides come in 0.4. A registry and signing come after that.

## Plug-in interfaces

Each interface ships with a **conformance test kit**, so anyone who writes a plug-in can check it. The sketches below show the shape; exact signatures are not final.

**Harness adapter**

```ts
interface HarnessAdapter {
  capabilities: { resume: boolean; injectMidTurn: boolean; interrupt: boolean;
                  permissionRequests: boolean; usage: boolean;
                  isolatedSettings: boolean; modelRoute: boolean; clientTools: boolean }
  start(spec: SessionSpec): Session            // goal, instructions, model, tools, sandbox handle
  resume(sessionId: string, spec: SessionSpec): Session
}
interface Session {
  events: AsyncIterable<HarnessEvent>          // messages, tool calls, usage, permission requests, turn end
  send(message: string): Promise<void>         // starts the next turn
  inject?(message: string): Promise<"injected" | "not_running">   // delivers into the running turn
  interrupt(): Promise<void>
  decidePermission(requestId: string, decision: "allow" | "deny"): Promise<void>
  close(): Promise<void>
}
```

Implementations in the first version:

- **ACP adapter.** Drives any harness that speaks the Agent Client Protocol. It is tested with Claude Code and Codex through their ACP wrappers. The interface must not expose ACP types, so that a harness without ACP can get its own adapter later.
- **Fake adapter.** Plays back scripted events. It is used in tests and in the conformance kit.

A hosted agent service, for example Claude Managed Agents, runs the agent loop and the agent's tools on its own side. Its plug-in provides a harness and a sandbox that only work together, and the runner starts no sandbox of its own for such a run (see [Where a run executes](runs-and-sandboxes.md#where-a-run-executes)). It is planned as the third harness, after Claude Code and Codex.

The adapter starts the harness in a mode where it asks for permission, so the engine can decide (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)). The adapter also starts the harness with no settings but those of its spec: none of the user that it runs as, and none from the workspace. A run then depends neither on the machine that it runs on nor on what an earlier stage left in the workspace (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)). Each adapter records in its capabilities what its harness reports and supports.

A capability is true only when it works. The engine decides from the capabilities what it does, and it never calls a method to find out. The conformance kit fails an adapter that declares more than it can do.

Three capabilities say what a harness can be trusted with (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)):

- `isolatedSettings`: the harness starts with nothing but its spec. `nigel validate` names each agent whose harness cannot.
- `modelRoute`: the harness sends its model requests to the address and with the token that the adapter gives it, and it holds no other credential.
- `clientTools`: the harness works with its own tools for files and commands switched off, and with tools that the runner serves. Such a harness can run split.

The kit plants what must not work and fails the adapter when it does. For `isolatedSettings` it puts a settings file that allows everything, a hook, an instruction file and a list of tools into the home folder and into the workspace. It also sends a prompt that names a file of the machine in the way in which the harness reads files, and a prompt that starts like a command of the harness. For `modelRoute` it puts a provider key into the environment and lets a command print everything that it can read. For `clientTools` a scripted model calls every built-in tool of the harness, and nothing may run where the harness runs. After an interrupt no process of the call is left in the work sandbox. The kit runs every check once more with the switches left on, and the planted thing must then work: a check that cannot fail shows nothing.

**What ACP gives today.** Steering during a turn is not part of the protocol. It is an extension that the Claude Code wrapper implements; an agent without it gets a comment at the start of its next turn. A redirect is a cancel followed by a new turn in the same session. A permission request is a call that waits on the live connection, so it ends when the runner is gone. Whether Claude Code and Codex need adapters for their native interfaces is decided in 0.4, from measurement.

**Sandbox provider**

```ts
interface SandboxProvider {
  capabilities: {
    suspend: boolean      // stop a sandbox and start it again with its files
    snapshot: boolean     // save a prepared sandbox and create new ones from it
    fork: boolean         // copy a running sandbox, memory included
    persistent: boolean   // a sandbox can outlive its run and be attached again
    boundary: boolean     // a run cannot reach the runner's machine or another run
    egressHosts: boolean  // the network of a sandbox can be closed to all but listed hosts
    egressProxy: boolean  // the traffic of a sandbox can be sent through the runner's proxy
  }
  create(spec: EnvironmentSpec, from?: SnapshotRef): Promise<Sandbox>
  attach?(id: string): Promise<Sandbox>
}
interface Sandbox {
  spawn(command: string[], opts: { env: Record<string, string>; cwd?: string }): Process  // stdio streams
  writeFile(path: string, data: Uint8Array): Promise<void>
  readFile(path: string): Promise<Uint8Array>
  suspend?(): Promise<void>
  resume?(): Promise<void>
  snapshot?(): Promise<SnapshotRef>
  fork?(): Promise<Sandbox>
  destroy(): Promise<void>
}
```

nigel is meant to work with every kind of sandbox: a folder or a git worktree on the runner, a container, a microVM, a hosted sandbox service, a cluster, a durable machine and a hosted agent service. [Where a run executes](runs-and-sandboxes.md#where-a-run-executes) lists the kinds, what each separates and when each arrives. A provider reports what it can do, and the engine uses what is there. No kind is required.

Implementations in the first version:

- **Docker** (from 0.2). One container per run. By default a container gets no added privileges, runs as a user that is not root, sees no folder of the runner's machine and cannot reach the container runtime. It has a limit for memory, for processor time and for the number of its processes. From 0.4 a continuation can reuse the stopped container, and a prepared image is its snapshot.
  - The runner keeps a part of the machine for itself and claims no more runs than the rest can hold. **Why.** A run that takes all the memory of the machine would stop the runner, and the leases of every other run on that runner would end with it.
- **Local.** A directory on the runner's machine. It gives no isolation and is for development only. From 0.4 it can place a repository as a git worktree, which keeps the files of tasks apart that run at the same time.

Implementations that 0.4 adds:

- **Warm pool.** A wrapper around any other provider. It keeps a set number of prepared sandboxes ready and hands one out when a run starts. Its rules are in [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces).
- **One provider with snapshots.** Which one is decided by measuring the time from claim to the first agent turn on our own workload.

**What the kit for sandboxes tries.** As for a harness, the kit plants what must not work and fails the provider when it does.

- For `boundary`, a command inside a sandbox tries to read a file of the runner's machine, to reach the container runtime, to see a process outside the sandbox and to reach a second sandbox. It tries to reach a port that is open on the runner's machine, on the loopback address and on the address under which the sandbox sees that machine. It also tries to use up the memory and the processes of the machine, and the runner must still renew its leases.
- For `egressHosts` and `egressProxy`, the command calls a host that is not on the list, an address without a name, a listed name that points to a private address, and the address where a cloud hands credentials to its machines. It also asks a resolver outside for a name. Each must fail.
- For `egressProxy`, two sandboxes run at the same time. A request from the first never gets a credential of the second, whatever the request carries.
- The kit runs every check once more in a sandbox without the boundary, and the planted thing must then work: a check that cannot fail shows nothing.

**Connector**

A connector has three parts, and each is optional:

- **Receive.** Take in what happened outside, by webhook or by polling (see [Signals and triage](tasks-and-process.md#signals-and-triage)). Verify a webhook, turn each change into signals with their delivery ID and correlation keys, and name the outside actor.
- **Board.** Be a board for tasks (see [Boards](people-and-boards.md#boards)): show milestones, questions and approval requests, and turn what people do there back into signals. Milestones come from one typed stream that the API also serves, so a board stays thin.

- **Access** (from 0.2). Make a credential for one attempt and withdraw it, name the requests that the proxy allows on its host, offer tools that write for an agent, such as opening a pull request, fetch a source, and publish content under the name of a task (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)).

A connector also answers one question for the engine: "which correlation key belongs to this URL?" It returns nothing for a URL it does not know. It answers from the URL alone and calls no outside system, because the engine asks while it holds the lock of a task (see [Ground rules](overview.md#ground-rules)).

**Board**

```ts
interface Board {
  capabilities: { buttons: boolean; privateNotes: boolean; verifiedIdentity: boolean; files: boolean;
                  subjectChars: number }                     // how much text of a subject it can show
  open(task: TaskRef): Promise<BoardThread>                  // the place for this task
  post(thread: BoardThread, item: Milestone | Question | ApprovalRequest | Artifact): Promise<BoardMessage>
  update(message: BoardMessage, state: ItemState): Promise<void>   // for example "answered by alice"
  tell?(person: PersonRef, thread: BoardThread, text: string): Promise<void>   // a private note
}
```

What people do on a board comes back as signals: a comment, an answer, a decision, a stop or a redirect. Each carries the person's identity on that board, and the engine maps it to a user and a role.

Implementations in the first version:

- **nigel's own board.** The API and the CLI, and from 0.3 a read-only web page for one thread. It needs no outside account.
- **GitHub.** From 0.2 it is set up as a GitHub App, which the proxy needs for credentials that live an hour and cover one repository. From 0.3 it also receives and is a board. It can then be set up with a token instead, and with a webhook secret when it receives by webhook. It receives issue, issue comment, pull request, review and check events, by webhook or by polling. As a board it is small: a comment when work starts and when it ends.
- **Slack.** It is set up with a bot token and a signing secret, from an app manifest that nigel provides. It receives app mentions, thread replies and button clicks, by webhook or over an outbound connection that it holds to Slack. As a board it has one thread per task: started, question, approval request, artifact added, finished. It does not show every tool call.
- **Schedule.** It is built in and needs no outside system. It creates signals at the times that signal files name.
