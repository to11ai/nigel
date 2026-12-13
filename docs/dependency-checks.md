# Dependency and dead-code checks

Keep the guards. For a suspected cycle or a private import, the installed Biome can already show the offending edges. For a removed caller, search for the imported name across the checkout and inspect the declaration. **No current check reports the lost caller.** Knip is the first candidate for a separately approved trial of that gap. No tool, rule or exception is adopted here.

## A caller disappeared and the declaration stayed green

On [nigel a813c348](https://github.com/to11ai/nigel/tree/a813c3485a7cc98039ddd28f76f48404b1fa2b97), [run.ts](../packages/engine/src/cli/run.ts) was the only importer of [jsonLine](../packages/engine/src/cli/render.ts). In a disposable checkout I removed that binding and substituted `JSON.stringify` at all four calls. The same caller still imported three other names from the renderer. Only the caller changed in this step. This is a structural probe, not a safe replacement for the escaping function.

The [CI job](../.github/workflows/check.yml) runs [pnpm check](../package.json). Doing nothing adds zero time, output or model calls. Here is what its relevant parts saw, compared with optional checks. These are structural diagnostics, not claims that the modified CLI passes behavior tests.

| Case in `packages/engine` | Current type check, Biome and source guards | Additional local evidence |
| --- | --- | --- |
| Remove the last `jsonLine` caller | Miss | `--noUnusedLocals` also missed it. `rg -nw jsonLine packages/engine scripts` went from six lines to just `src/cli/render.ts:11`. |
| Unimported `src/cli/orphan.ts`, unused `neverRead` export in the live renderer, unused `acme-unused` manifest entry | All three missed | Turbo boundaries reported zero issues in 348 files. A count of incoming references found all three, with limits below. |
| Legal external root [bin/nigel.mjs](../packages/engine/bin/nigel.mjs) | No alarm | Keep it by [manifest](../packages/engine/package.json), even without an importer. Its literal dynamic import reaches `runCli`. The test also calls it. |
| Two side-effect imports forming a loop; separate pair of `import type` edges | Neither reported | Biome `noImportCycles` warned on both runtime edges only. With `ignoreTypes: false`, four seeded and 18 other edges appeared. |
| Import a used `/** @private */` constant from the renderer into a sibling | Miss | Biome `noPrivateImports` identified the binding. Untagged exports are public by default. |
| Import `re2js` outside its adapter and dev-only `vitest` from `src` | Two guard failures out of 341 tests, each naming file, line and package | Turbo accepted both. Neither crosses a workspace package boundary. |

To repeat in a disposable clone, run `git switch --detach a813c3485a7cc98039ddd28f76f48404b1fa2b97` and then `pnpm install --frozen-lockfile`. Measure the clean checkout before making these edits in `packages/engine`:

1. Add `export const orphan = 1` in the orphan, and `export const neverRead = 2` and a tagged `export const hidden = 1` in the renderer.
2. Under `src/cli`, have `a.ts` and `b.ts` import one another for side effects. In `c.ts` and `d.ts` each import `T as Other` with `import type` from the other and export `type T = { next: Other }`.
3. Side-effect import `probe.ts` from `run.ts`. In the probe import `re2js`, `vitest` and `./a.ts` for side effects, `T` from `./c.ts` as a type and `hidden` from `./render.ts`; export `const probe: T | number = hidden`. Use explicit `.ts` paths.
4. Add `acme-unused` at `^1.0.0` to dependencies as data only. Use installed binaries directly: pnpm's pre-script install attempted a lookup and got a 404. That is a provisioning error, not an unused-dependency finding. No specialist was installed.
5. Compare the seeded checkout before and after removing the `jsonLine` caller. Format the caller after editing.

## A whole-project warning takes less than a second here

Linux x64 orb, four available CPUs, Node 26.13.1, pnpm 11.29.0, [locked versions](../pnpm-lock.yaml). Milliseconds, first clean process versus three fresh processes after editing with warm filesystem caches. No cache flush, Turbo task reuse or database. Times include startup, not scheduling or an editor. Use `node_modules/.bin/` in the indicated directory.

| Command | First | Edited range |
| --- | ---: | ---: |
| Root `biome lint --only=suspicious/noImportCycles --only=correctness/noPrivateImports --reporter=json --max-diagnostics=none .` | 629 | 637–720 |
| Root `turbo boundaries` | 119 | 103–114 |
| Root `rg` search above | 11 | 10–12 |
| Engine `effect-tsgo tsc -p tsconfig.json --noUnusedLocals` | 4,663 | 4,785–5,252 |
| Engine `vitest run test/guards` | 8,232 | 6,758–7,055 |

Biome 2.6.9 returned **exit 0 even with three warnings**. Checking `run.ts` alone reported none. An agent must request the full scan and read the diagnostics on return. The experimental JSON plus stderr took 1,064 bytes versus 88 for the final search result. Neither pushes feedback into an idle agent. These deterministic commands use zero model calls; bytes measure reading burden, not billed tokens. The scan met [#390](https://github.com/to11ai/nigel/issues/390)'s one-second objective here, not its 200 ms editor target.

For a true incremental comparison I tried a throwaway count using [filesUnder, isCode and importsOf](../packages/engine/test/guards/source.ts). Index `src`, `bin` and `test` by path, resolve relative specifiers against the importer, count incoming paths for `src`, package names from non-test imports against runtime dependencies, and named imports against exported functions and constants in `render.ts`. Three builds over 347 code files took 107–142 ms inside Node. After each save, rereading only `run.ts` and recounting all edges took 3–7 ms across nine removals and nine restores. `jsonLine` appeared and cleared every time. These exclude startup and delivery.

Reject that shortcut. It also listed `plain`, called by `summary` locally: the export may be redundant but the function is live. A pair of unreachable files importing each other escapes the count. Whole-module imports supply no names. Even type filtering differs: the helper marks all-inline `type` bindings type-only, while [verbatimModuleSyntax](../packages/engine/tsconfig.json) can retain a module load. See `biome explain noImportCycles`. A real erased back edge is [position.ts](../packages/engine/src/definition/position.ts#L12) returning to [parse.ts](../packages/engine/src/definition/parse.ts#L10). Treating every such cycle as runtime would create review work.

## The peer checks answer different questions

These are pinned source and Actions observations. Peer job times do not estimate nigel performance. Specialist accuracy, cold and incremental cost on nigel remain unknown without approval to run them.

- n8n's [global lint](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/.github/workflows/test-linting-reusable.yml#L74-L76) [passed on master](https://github.com/n8n-io/n8n/actions/runs/48921459610/job/150461436497). Its [193-line wrapper](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/scripts/check-boundaries.mjs) parses Turbo text and compares multisets of file, specifier and rule. Moving a line costs nothing and a duplicate still counts. Borrow the identity, not the parser. Its separate [PR check](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/.github/workflows/ci-pr-quality.yml#L269-L294) runs even without manifest edits. [Knip config](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/knip.ts) makes every source an entry and disables file and export findings. [PR head](https://github.com/n8n-io/n8n/actions/runs/48920665448/job/150458841953) passed; [pinned check](https://github.com/n8n-io/n8n/actions/runs/48972854622/job/150627477829) skipped.
- Temporal's [PR-only call](https://github.com/temporalio/sdk-typescript/blob/7e15b0d802d2685930de5d11ff797b271f14a82c/.github/workflows/on-pull-request.yml#L505-L508) [builds before pruning](https://github.com/temporalio/sdk-typescript/blob/7e15b0d802d2685930de5d11ff797b271f14a82c/.github/workflows/conventions.yml#L65-L78). [Knip 6.40.0](https://github.com/temporalio/sdk-typescript/blob/7e15b0d802d2685930de5d11ff797b271f14a82c/package.json#L50-L67) selects exports and types including namespace members, excluding files and dependencies. [Local uses and generated exceptions](https://github.com/temporalio/sdk-typescript/blob/7e15b0d802d2685930de5d11ff797b271f14a82c/knip.json) reduce noise but hide redundant visibility. [PR head](https://github.com/temporalio/sdk-typescript/actions/runs/48882008150/job/150347191687) passed; [pinned push](https://github.com/temporalio/sdk-typescript/actions/runs/48890080217/job/150354018259) skipped.
- Effect's [job](https://github.com/Effect-TS/effect-smol/blob/3a1128c7684e04d34d9f541f77adaac38a513056/.github/workflows/check.yml#L184-L195) [passed](https://github.com/Effect-TS/effect-smol/actions/runs/29354395132/job/87158272360). Its [Madge script](https://github.com/Effect-TS/effect-smol/blob/3a1128c7684e04d34d9f541f77adaac38a513056/scripts/circular.mjs) skips type imports, excludes two paths and fails on cycles. Its TS globs omit nigel's `.mjs` bin. [Madge 8](https://github.com/pahen/madge/blob/456057b85c2d063dad9c10147d7686ded4fc5ce5/lib/api.js) exposes orphans and resolution warnings separately. The JS wrapper prints arrays, with no typed policy, agent instructions or check for skipped imports. No demonstrated gain over Biome here.

## Keep product rules separate from reachability

For an edit today, read the removed binding from the diff and run the search before pushing. Check re-exports, aliases and dynamic callers by hand. A text hit can be a different symbol. This costs one search per suspect name and requires the agent to notice the deletion. Biome's local `explain` and typed configuration cover cycles and visibility without another install, but the author must maintain the tags. Skip Turbo boundaries for this single-package problem. It would add output parsing without catching either forbidden import.

The engine maintainers own [adapter isolation](../packages/engine/test/guards/one-module-per-library.test.ts), [production dependencies](../packages/engine/test/guards/no-undeclared-import.test.ts) and [ways in](../packages/engine/test/guards/ways-in.ts). An uncalled operation can be intentional under the [input contract](design/implementation.md#how-the-code-uses-effect). Simplify import parsing only if a replacement passes the existing form tests and rejects both seeded violations with locations. Keep [test setup](../packages/engine/vitest.config.ts), root scripts and CLI roots explicit. Separate test-only use from production reachability.

If missed callers recur, ask maintainers before a report-only Knip trial. Two peer users, [agent guidance](https://github.com/webpro-nl/knip/blob/dd6d422b129063fe8e16f176addc0744d7579987/packages/docs/src/content/docs/blog/for-editors-and-agents.mdx), [typed JSON](https://github.com/webpro-nl/knip/blob/dd6d422b129063fe8e16f176addc0744d7579987/packages/knip/src/reporters/json.ts), [watch updates](https://github.com/webpro-nl/knip/blob/dd6d422b129063fe8e16f176addc0744d7579987/packages/knip/src/util/watch.ts) and [analysis of files, exports and runtime cycles](https://github.com/webpro-nl/knip/blob/dd6d422b129063fe8e16f176addc0744d7579987/packages/knip/src/graph/analyze.ts) justify testing one tool. Its [Node range](https://github.com/webpro-nl/knip/blob/dd6d422b129063fe8e16f176addc0744d7579987/packages/knip/package.json) fits CI. Verify pnpm workspace discovery and TS 7 resolution offline. Drop it if maintaining roots and reviewing noise outweigh saved searches, or if the unchanged export fails to reach the editing agent. Keep justified roots separate from historical findings keyed by rule, path and symbol. Never delete on a verdict alone.
