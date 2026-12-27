# Testing guide

Authors and reviewers must apply these rules to engine and repository tests, including helpers, fixtures and generated cases.

## Prove the change first

Write the failing test first. Run it against the unchanged behavior and see it fail for the intended reason before writing the fix. Keep the [first failure](development.md#select-and-verify-each-ticket) and run the same check after the change. In the PR's Evidence section name the case, command, failure and changed result. Temporary proof counts. Remove it before committing unless it meets both criteria below.

## Keep a test or table row only when both answers are yes

1. Does this case catch a realistic regression that the type checker, schemas, lint and existing tests miss?
2. Would ordinary users hit it and would we stop work to ship a hotfix? Alternatively, does it protect a high-consequence outcome such as permissions or secrets, data loss, stuck or lost runs, protocol correctness, migration or worktree safety, or a documented performance budget?

Apply [T3's rule](https://github.com/pingdotgg/t3code/blob/22e0cb8046b1c3c3a09f8c0354f3e0692f49c1cc/docs/internals/15_testing.md#L7-L15) to each row separately. Preserve mandated guards and acceptance checks. Extend a case before adding one. For a shared helper, exercise one representative caller. A narrow fix can leave no new permanent test.

Use the lowest layer that catches the failure. Test decisions with pure inputs, transactions and recovery with real PostgreSQL, plug-ins with the conformance kit and process or output contracts through the CLI. Keep acceptance journeys separate. Add a second layer only for a distinct failure: a decision test can show who may approve, but only a transaction test can show that two concurrent approvals cannot both advance a task.

## Wait for the work

Observe existing interfaces from test infrastructure. Await the specific receipt, committed event, Effect `Deferred` or `Queue`, or worker completion. Add no production hook for a test. Account for a signal that arrives before the wait starts. Show that unrelated work and a rolled-back write cannot satisfy the wait and that a missing receipt fails it.

Hold virtual time during setup. To test a timer, observe its start, advance `TestClock` explicitly and check just before and at expiry. Never advance time to search for work. No in-process polling, yield loops, fixed sleeps or retries to get a pass. Use the suite safety ceiling. The [engine's Vitest configuration](../../packages/engine/vitest.config.ts) sets it once for the pure and database projects, at 60 seconds for each test and each hook. The tags for [journeys](../../packages/engine/test/e2e/limits.ts) and the [crash matrix](../../packages/engine/test/crash/crash.config.ts) set their own test limits. The ceiling stops a hung test and is no performance budget. Do not extend an individual test's timeout. Assert on events, outcomes and counts. Only dedicated performance tests may measure elapsed time.

Use bounded safety deadlines for real subprocesses and network calls. Only poll a condition at an external boundary with no notification. Give the poll a positive, finite timeout in milliseconds as a numeric literal so the guard can verify the bound. A deadline must fail a hung operation, never signal success. Explain each permitted use in a block comment immediately before the call, for example:

- `/* virtual timer: simulate lease expiry */ Effect.sleep(lease)`
- `/* performance probe: measure the definition size budget */ performance.now()`
- `/* external deadline: abort a stalled HTTP read */ AbortSignal.timeout(limit)`
- `/* external poll: the child publishes a file without a signal */ vi.waitFor(readFileState, { timeout: 500 })`

## Make each run independent

Reuse immutable inputs, compiled schemas, the PostgreSQL server and migrated template. Give each case fresh database contents, mutable state, clock, workspace and credentials. Scope workers, fibers and listeners and release them on success and failure. Follow [Swamp's repeatability rules](https://github.com/swamp-club/swamp/blob/113923f9cf48f42ae8b712de289da8678c24030e/AGENTS.md#L250-L269): reset shared registrations and limits, restore empty environment values distinctly from absent ones, generate unique IDs and set file times explicitly. Run affected cases alone, repeatedly and in shuffled order. Each run must exercise the path again.

## Review the evidence

Reviewers requesting coverage must name the regression, what misses it and the consequence. For a redundant check, name what to fold together, move or remove. For a removal or replacement, authors must name the surviving case and failure it catches. Inject the fault where practical. Reviewers verify that evidence against the diff, including table rows, distinct boundary failures and temporary proof.

The [guard](../../packages/engine/test/guards/testing.test.ts) checks executable JavaScript and TypeScript under `packages/engine/test`, the engine's Vitest configuration and test files and helper directories under `scripts`. Review indirect calls, nonliteral table inputs, embedded scripts, shell, isolation and the reasons for exceptions yourself. A comment alone cannot establish that time is virtual, a budget applies or an external boundary has no notification.

During migration delete the matching [baseline](../../packages/engine/test/guards/testing-baseline.json) entry with each converted use. Each entry identifies the file, line offset and column relative to the case or module, operation, fingerprint and title excerpt. The fingerprint binds the expression to its enclosing suites, title and inline table. `pnpm test:review BASE` flags additions and replacements. Block them without explicit human approval recorded in the PR. The baseline must reach zero and be removed before the migration ends. No use is permanently exempt.
