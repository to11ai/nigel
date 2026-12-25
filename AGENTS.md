# Rules for working on nigel

These rules apply to people and to agents.

## Read first

Read the [README](README.md) for scope and goals. Work in GitHub issues, one pull request per issue. Read the ticket and its parent spec, if any. A spec links its tickets as sub-issues and records what blocks them.

Before making or reviewing a change, follow **every** applicable route, including pointers to moved sections:

- **Code:** read [Architecture](docs/internals/architecture.md) and the documents for each affected part in [design](docs/design/) and, as topics move, [internals](docs/internals/). For engine code, tests, schemas or constraints, also follow the [engine rules](packages/engine/AGENTS.md). For defaults, read [Default numbers](docs/design/implementation.md#default-numbers) and change the table and code together.
- **Documentation and examples:** follow [Documents](#documents). Read the current page and the contract you describe. Check instructions against what runs today.
- **Interfaces:** for commands read [Commands](docs/design/implementation.md#commands-in-01) and [CLI style](docs/design/cli-style.md); for local startup read [private Postgres](docs/operations/upgrades.md#private-postgres) and [The API and data folder](docs/design/implementation.md#the-api-and-the-data-folder-in-01); for HTTP read [HTTP API](docs/design/http-api.md).
- **Operations:** read the applicable runbook. For setup and packaging read [Workspace and dependencies](docs/operations/dependencies.md). For CI failures and release evidence use [CI checks](docs/operations/ci.md). For verification changes read [measurement](docs/operations/measurement.md), [review verdicts](docs/design/review-verdict.md) and [attestation](docs/operations/attestation.md).
- **Releases:** read the target [milestone](docs/roadmap.md#milestones), [Fence](docs/roadmap.md#01-nigel-builds-nigel), [verification and merge authority](docs/roadmap.md#verification-and-merge-authority), [release restrictions](docs/roadmap.md#not-decided-yet) and [upgrades](docs/operations/upgrades.md). Evidence grants no release authority.
- **Engineering workflows:** follow [Agent skills](#agent-skills) and [Development checks](docs/agents/development.md). For terminology and decisions read [Domain docs](docs/agents/domain.md) and the relevant [ADRs](docs/adr/).

## Documents

- Write for developers in plain, active English. Spell nigel in lowercase. Read and use the [glossary](GLOSSARY.md) for shared terms, not as a feature index. Explain concepts and processes without assuming technical knowledge. Introduce terms before using them.
- Start instructions with a concrete problem. State prerequisites and expected results. Warn **before** a risky command and explain what it can affect.
- Give each fact one home. Link instead of copying. Rewrite or remove stale text rather than appending another account. Update affected user guidance in the same pull request. There is no prose quota or document length target.
- Before adding a paragraph, ask what a maintainer would get wrong without it. Most code changes need no internal prose. Leave discoverable details in source, types and tests. Do not turn internal docs into catalogues of fields, methods, constants, timeouts, migrations or files, narrate control flow or append PR summaries. Put a short **Why** beside the choice it explains.
- Add a page only for a distinct, durable reason. Use `docs/internals/` for decisions, constraints across components and traps the code cannot explain locally. Link to the source. Use `docs/operations/` for maintainer setup, release and debugging runbooks, and `docs/agents/` for engineering workflows.
- Use `docs/user/` for published guidance on verified behaviour, including end-user server setup. Explain how to accomplish a task and what might surprise the reader, not implementation details, contributor tooling or UI layout. Keep presentation and build configuration separate from Markdown. Use MDX only where it helps the reader.
- Keep the README self-contained. Do not shorten it or move out what nigel is, status, uses, how it works with one example process, the milestone table or further reading. Keep “Why”, “What nigel must be best at”, “What nigel must also do well” and “What nigel must never become” there alone. Overview links to them.
- Keep direction and milestones in the [roadmap](docs/roadmap.md). Write a short ADR only for a real trade-off that is hard to reverse and surprising without context. Link to the design rather than repeating it.
- Keep plans with their issues. Keep plans, proposals, research notes and scratch work out of the tree. The merged PR records the implementation.
- For each migration batch update the [documentation inventory](docs/design/implementation.md#testing) and all affected reading routes, callers, references, fixtures, tests, review rules and task cache inputs together. Verify the replacement before switching readers. Keep old pages, links and headings working with temporary pointers. Retain `docs/design/` until independent review reconciles every section and its obligations.
- Keep definition syntax, interfaces, states and numbers in `docs/design/` until moved, one topic per document, not in the README. Distinguish what works now from requirements and name the milestone each applies from.
- Follow the design. Update it in the same PR when a decision or described behaviour changes. If it leaves a case open, choose and document the choice there. Get human approval before implementing a departure. List each choice, departure and who confirmed it in the PR.

## Dependencies

- Before adding a tool or dependency, compare options with data in its issue and have a person choose. Judge documentation for agents, clear machine-readable output and errors, adoption wide enough for models to know it and types that catch mistakes before runtime.
- Follow [Workspace and dependencies](docs/operations/dependencies.md) for versions and installs. Use the pnpm version pinned by `packageManager` in the root `package.json`. Run `pnpm install`, `pnpm check` (see [Tests](#tests)) and `pnpm lint --write` (safe Biome fixes) from the root.

## Code

The engine lies in `packages/engine/`. The paths in these rules (`src/...`, `test/...`, `schemas/...`) are relative to it.

- ESM only (`"type": "module"`). Relative imports carry the `.ts` extension.
- Only erasable TypeScript syntax: no `enum`, no `namespace`, no parameter properties.
- No `Bun.*` API in `src/`.
- Comment beside the code only to explain non-obvious behaviour or a local constraint. Start reasons with `Why` and describe the present constraint, not its history. Keep comments to four lines at most, except for legal notices, tooling directives or an unavoidable longer explanation.
- Name the subject. Never repeat a nearby name, point by position alone, or include issue or PR numbers or links, markers such as `TODO` or plans. Move or remove comments with their code.
- Keep git, GitHub, repositories and pull requests out of `src/definition`, `src/store`, `src/engine` and `src/runs`. The engine never builds model requests; the relay forwards harness requests. No workspace package may depend on a model SDK, including Effect provider packages.
- Change a task only inside `withTask`. Commit the change, at least one event and all intentions (runs, gates, timers and messages) in one transaction before acting. Write only that task's rows and take no lock another task may need. See [task rules](packages/engine/AGENTS.md#tasks-writes-and-time) for the sole cross-task write and for changes that leave a task untouched.
- Under a task lock only compute and access the database. The `withTask` body takes no services. No files, outside calls or plug-ins that can wait.
- Record each background action as a row. Workers claim it and check under the task lock that it is still wanted before acting. Only [unwanted raw transcript deletion](docs/design/tasks-and-process.md#tasks-and-the-thread) skips both claim and lock check. Every action must be safe to repeat. Outside Postgres expect at-least-once delivery. Give every external call an idempotency key.
- Never update or delete events. Only the two dedicated database functions may remove payloads or delete stream events of ended tasks. The control plane sets `actor` and derives trust from authorship (default `external`), never from writer input. All runner output passes through one step that makes text safe to store and masks secrets.

## Effect

- Write nigel with [Effect 4](docs/adr/0001-effect-as-the-programming-model.md). Before writing Effect code read `packages/engine/node_modules/effect/AGENTS.md` and the examples under `packages/engine/node_modules/effect/ai-docs/src/` for the installed version. Never copy Effect source or guidance into the repository.
- Follow [How the code uses Effect](docs/internals/effect.md) for services, errors, [transactions and time](docs/internals/transactions.md), inputs, tests and plug-in lifetimes.
- In 0.1 import only Effect core modules marked `@stability stable` in `src/`. No unstable or experimental modules. Never import `effect/ai`, including its MCP modules. Use `Schema` from `effect`, not modules under `effect/schema`.

## Tests

- Before writing code or reviewing a change, follow the [testing guide](docs/agents/testing.md). It governs failing proof, which cases to keep, how to wait and what evidence to review.
- `pnpm check` runs the type check, the lint and the tests. It passes before every commit.
- Use the fake harness and the fake sandbox. Only `test/live` may need a model or login. Follow [live authorization](docs/operations/test-runs.md#qualify-a-live-harness) before `pnpm test:live`, outside `pnpm check`. For other groups see [test selection](docs/operations/test-runs.md).
- Follow the [fixture constraints](docs/internals/test-fixtures.md) when changing fixtures. Use neutral names such as `acme/api` and `alice` in fixtures and examples.

## Commits and pull requests

- Before selecting implementation work, run [pnpm ready](docs/agents/issue-tracker.md#ticket-readiness). Refresh claims, blockers, base and decisions in the issue and discussion before starting. Get approval for the work or batch separately. Reports are advisory. An unknown result never grants permission.
- Commit message: `<type>(<scope>): <summary in imperative mood, max 60 chars>`, a blank line, then why the change was needed. `type` is one of feat, fix, docs, refactor, test, chore. `scope` is the top-level folder or package.
- A pull request names the issue it closes. A ticket of a spec also names the spec with `Part of #<spec>`.
- Tickets that build on each other are stacked pull requests: each is based on the branch of the ticket before it and names that pull request. When the one below merges, the next is based on `main`. Each merges in the order of the stack.
- An agent commits and pushes each finished fix to the branch of an open pull request, and does not ask again for each push.
- Before landing, run `pnpm eligibility <pr> --json` from a trusted checkout. Follow [Merge eligibility](docs/agents/issue-tracker.md#merge-eligibility) to verify the exact integration, prerequisites, discussions and confirmations independently. Refresh on any change to the PR, head or base. Resolve gaps in the evidence and check authority separately under the rules below.
- A pull request is merged, by a person or by an agent, when `pnpm check` passes on its last commit and every review comment is settled: its finding is fixed, or the answer says why it is not. An objection of a person stands until that person lifts it, and no answer of an agent settles it.
- An agent may merge only while nigel is built as it is today: by agents that work under the login of a maintainer. When nigel builds nigel, its agents use an account of their own that has no right to merge, as the Fence check of the [roadmap](docs/roadmap.md#01-nigel-builds-nigel) says, and a person merges.
- An agent does not force-push.
- Never commit a secret, a token or a private name.

## Agent skills

Before using `/grill-with-docs`, `/to-spec`, `/to-tickets`, `/implement`, `/implement-spec`, `/diagnosing-bugs`, `/code-review` or `/pr`, follow [Development checks](docs/agents/development.md). These repository rules override conflicting steps in both the copied skills and the Claude Code plugin. Pass them to anyone doing a step on your behalf.

### Issue tracker

Issues and specs are GitHub issues of this repository. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the root holds the terms, and decision records lie under `docs/adr/`. See `docs/agents/domain.md`.
