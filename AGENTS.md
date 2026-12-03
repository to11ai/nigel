# Rules for working on nigel

These rules apply to people and to agents.

## Read first

- [README.md](README.md) says what nigel is, why it exists, what it must be best at and what it must never become.
- The design is in [docs/design](docs/design/). Read [Overview](docs/design/overview.md) and the document for the part you change before you change code. [Implementation](docs/design/implementation.md) has the layout, the libraries, the states and events, and the default numbers.
- [docs/roadmap.md](docs/roadmap.md) says what each milestone builds.
- Work is tracked in GitHub issues. One issue is one pull request.

## Documents

- The repository holds design documents. They describe what exists, or what the current milestone builds.
- `README.md` is for a reader who decides whether nigel fits. It lets that reader understand the project without opening another document. It holds what nigel is, its status, what can be built with it, why it exists, what it must be best at and must never become, how it works in short with one example of a process, the milestones in one table, and where to read more. Do not shorten it and do not move these parts out.
- `docs/design/` is for a reader who is about to read or change the design. Definition syntax, interfaces, states and numbers go there, one document per topic, and not into `README.md`. Milestones go into `docs/roadmap.md`.
- A piece of text has one home. "Why", "What nigel must be best at" and "What nigel must never become" are in `README.md` only, and `docs/design/overview.md` links to them. Do not copy text from one document into another; link to it.
- The repository holds no plans, proposals or decision logs. A plan belongs to its issue. The reason for a choice goes into a short "Why" next to what it explains.
- A change that alters behaviour described in the design updates the design in the same pull request.

## Code

- ESM only (`"type": "module"`). Relative imports carry the `.ts` extension.
- Only erasable TypeScript syntax: no `enum`, no `namespace`, no parameter properties.
- `src/` uses `node:` built-ins that Bun also implements. No `Bun.*` API in `src/`.
- The core is `src/definition`, `src/store`, `src/engine` and `src/runs`. It must not mention git, GitHub, repositories or pull requests. A guard test enforces this.
- The engine never writes a request to a model. The relay forwards requests that a harness wrote. No code in `src/` builds the body of a model request, and `package.json` depends on no model SDK. Guard tests enforce both.
- Every change to a task happens inside `withTask` and appends at least one event.
- An event's `actor` is set by the control plane. It is never taken from agent input.
- A write for a run names its attempt. It checks, in the transaction that writes and under the lock of the task, that the attempt is the current one. The task is locked first, then the run.
- A process that a run starts gets a written-out environment. Nothing passes on the environment of the runner.
- `src/engine` and `src/runs` take time from an injected `Clock`. In production that clock reads the database's time inside the transaction, after the lock is taken. They never call `Date.now()` or `new Date()` without arguments. Tests inject a clock that they move.
- No type of an outside protocol or library appears in a plug-in interface (`src/harness/types.ts`, `src/sandbox/types.ts`).
- A default number changes in the table of `docs/design/implementation.md` and in the code together.

## Tests

- Write the failing test first, see it fail, then write the code.
- `bun run check` runs the type check, the lint and the tests. It passes before every commit.
- Tests use the fake harness and the fake sandbox. Only tests under `test/live` may need a model or a login, and they do not run in `bun run check`.
- Fixtures and examples use neutral names such as `acme/api` and `alice`.

## Commits and pull requests

- Commit message: `<type>(<scope>): <summary in imperative mood, max 60 chars>`, a blank line, then why the change was needed. `type` is one of feat, fix, docs, refactor, test, chore. `scope` is the top-level folder or package.
- A pull request names the issue it closes.
- An agent does not merge a pull request and does not force-push.
- Never commit a secret, a token or a private name.
