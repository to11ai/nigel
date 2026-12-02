# Plug-ins

The parts of nigel that can be exchanged, and the interface of each.

## Plug-in interfaces

Each interface ships with a **conformance test kit**, so anyone who writes a plug-in can check it. The sketches below show the shape; exact signatures are not final.

**Harness adapter**

```ts
interface HarnessAdapter {
  capabilities: { resume: boolean; injectMidTurn: boolean; interrupt: boolean;
                  permissionRequests: boolean; usage: boolean }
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

The adapter starts the harness in a mode where it asks for permission, so the engine can decide (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)). Each adapter records in its capabilities what its harness reports and supports.

A capability is true only when it works. The engine decides from the capabilities what it does, and it never calls a method to find out. The conformance kit fails an adapter that declares more than it can do.

**What ACP gives today.** Steering during a turn is not part of the protocol. It is an extension that the Claude Code wrapper implements; an agent without it gets a comment at the start of its next turn. A redirect is a cancel followed by a new turn in the same session. A permission request is a call that waits on the live connection, so it ends when the runner is gone. Whether Claude Code and Codex need adapters for their native interfaces is decided in 0.3, from measurement.

**Sandbox provider**

```ts
interface SandboxProvider {
  capabilities: {
    suspend: boolean      // stop a sandbox and start it again with its files
    snapshot: boolean     // save a prepared sandbox and create new ones from it
    fork: boolean         // copy a running sandbox, memory included
    persistent: boolean   // a sandbox can outlive its run and be attached again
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

nigel is meant to work with every kind of sandbox. A provider reports what it can do, and the engine uses what is there. No kind is required.

| Kind | Examples | What it brings |
| --- | --- | --- |
| A folder on the runner | Local | No isolation. For development. |
| Container | Docker, Podman, also with gVisor or Kata as the runtime | Isolation. A prepared image works as a snapshot. |
| MicroVM or unikernel | Firecracker, Unikraft | Its own kernel per sandbox. Starts from a snapshot in milliseconds. Can fork a running sandbox. |
| Hosted sandbox service | E2B, Daytona, Vercel Sandbox, Unikraft Cloud | No machines to operate. |
| Cluster | Kubernetes pods | Fits an existing cluster. |
| Durable machine | One machine per project with one workspace per task | Nothing to start. Weaker separation between tasks. |

Implementations in the first version:

- **Docker.** One container per run. A continuation can reuse the stopped container, and a prepared image is its snapshot.
- **Local.** A directory on the runner's machine. It gives no isolation and is for development only.
- **Warm pool.** A wrapper around any other provider. It keeps a set number of prepared sandboxes ready and hands one out when a run starts.
- **One provider with snapshots.** Which one is decided by measuring the time from claim to the first agent turn on our own workload.

**Connector**

A connector has two halves, and both are optional:

- **Receive.** Verify a webhook, turn it into signals with their delivery ID and correlation keys, and name the outside actor.
- **Board.** Be a board for tasks (see [Boards](people-and-boards.md#boards)): show milestones, questions and approval requests, and turn what people do there back into signals. Milestones come from one typed stream that the API also serves, so a board stays thin.

A connector also answers one question for the engine: "which correlation key belongs to this URL?" It returns nothing for a URL it does not know.

**Board**

```ts
interface Board {
  capabilities: { buttons: boolean; privateNotes: boolean; verifiedIdentity: boolean; files: boolean }
  open(task: TaskRef): Promise<BoardThread>                  // the place for this task
  post(thread: BoardThread, item: Milestone | Question | ApprovalRequest | Artifact): Promise<BoardMessage>
  update(message: BoardMessage, state: ItemState): Promise<void>   // for example "answered by alice"
  tell?(person: PersonRef, thread: BoardThread, text: string): Promise<void>   // a private note
}
```

What people do on a board comes back as signals: a comment, an answer, a decision, a stop or a redirect. Each carries the person's identity on that board, and the engine maps it to a user and a role.

Implementations in the first version:

- **nigel's own board.** The API and the CLI. It needs no outside account.
- **GitHub.** It is set up with a token and a webhook secret. It receives issue, issue comment, pull request, review and check events. As a board it is small: a comment when work starts and when it ends.
- **Slack.** It is set up with a bot token and a signing secret, from an app manifest that nigel provides. It receives app mentions, thread replies and button clicks. As a board it has one thread per task: started, question, approval request, artifact added, finished. It does not show every tool call.
