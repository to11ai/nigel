# Dependency and dead-code checks

**Run the two import guards and Biome after changing imports.** Neither reports a lost caller. The optional Knip trial catches that case in the engine. It adds no workspace dependency, fix step or CI gate. Keep `pnpm check` before committing.

## Read the result while editing

From the root of a provisioned checkout, run these independently before editing, after saving and after repair. Read both outputs even if one fails. The guards name the import site and forbidden package. Biome needs the whole project: inspect `diagnostics` even on exit 0.

```sh
packages/engine/node_modules/.bin/vitest run --root packages/engine test/guards/one-module-per-library test/guards/no-undeclared-import
node_modules/.bin/biome lint --only=suspicious/noImportCycles --only=correctness/noPrivateImports --reporter=json --max-diagnostics=none .
```

For the isolated trial, use a trusted checkout. From its root, provision once in a fresh temporary directory outside the checkout. Keep the printed path for later shells. Only the tool version is pinned here. Keep the temporary lockfile to repeat the same resolution.

```sh
trial=$(mktemp -d) &&
  printf '%s\n' '{"private":true,"packageManager":"pnpm@11.29.0"}' > "$trial/package.json" &&
  pnpm --dir "$trial" add --ignore-workspace --ignore-scripts --save-exact knip@6.40.0 &&
  printf '%s\n' '{"ignoreExportsUsedInFile":true}' > "$trial/knip.json" &&
  printf '%s\n' "$trial"
```

After setup succeeds, run this **in the foreground** at each of the same three points. Set `trial` to the printed path if the shell changed. No model or further install is needed. Compare `issues` by file, category and name, not line number. Read the declaration and callers before acting. A missing report, failed command or malformed JSON leaves the result unknown.

```sh
"$trial/node_modules/.bin/knip" -c "$trial/knip.json" -W packages/engine --include files,exports,dependencies,cycles --reporter json --no-exit-code
```

In a visible interactive terminal, replace `--reporter json --no-exit-code` with `--watch` for updates on save. Stop with Ctrl-C. Restart after changing configuration or roots. **Piped watch output was silent**, even with the JSON reporter. An agent should read the foreground response before its next edit. Neither silence nor exit 0 means no findings. Discard only the disposable tool directory when finished.

## The trial caught the lost caller but missed the editor target

Fresh [10230443](https://github.com/to11ai/nigel/tree/10230443a0d62d1967c80214f1ddd7676526a321) checkout, Linux x64 orb, Node 26.13.1, pnpm 11.29.0, offline frozen workspace install. First clean process and three fresh processes after the [probe edits](#a-caller-disappeared-and-the-declaration-stayed-green), including startup through output and exit. No cache flush. Bytes include stderr with color off, not billed tokens.

| Foreground check | First (ms) | Edited (ms) | Edited bytes | What appeared and cleared |
| --- | ---: | ---: | ---: | --- |
| Knip 6.40.0 | 1,251 | 1,098–1,158 | 1,194 | `render.ts:11:17` named `jsonLine` only after removing its last caller. Restoring `run.ts` cleared just that finding. `neverRead`, `probe`, `orphan.ts`, `acme-unused` and the runtime cycle remained until repair. |
| Biome 2.6.9 | 557 | 513–541 | 1,064 | Both runtime edges and the private import at `probe.ts:5:10`. Three warnings, then zero. |
| Two Vitest guards | 614 | 571–598 | 1,822 | `src/cli/probe.ts:1` imported `re2js` outside `src/definition/pattern.ts`; line 2 imported `vitest`. Exit 1, then all nine tests passed. |

The agent read `{"issues":[]}` before seeding and after full repair. Knip missed both package rules and the private import. Neither cycle check mislabeled the type-only pair. In a pseudo-terminal the first watch report took 1,171 ms. All six alternating removals and six restores updated correctly in 191–274 ms from write to complete terminal report. Ten of twelve missed the 200 ms objective. All beat one second, but no foreground Knip run did. These times exclude installation, harness scheduling and time until a reader acts.

The legal [CLI bin](../packages/engine/package.json) stayed quiet even with `test/cli/run.test.ts` moved outside the checkout for the probes. Removing the bin mapping alone also stayed quiet, so that case cannot prove manifest discovery. As a separate control, `src/cli/external.mjs` containing `export const external = 1` appeared as unused until adding `"acme": "src/cli/external.mjs"` to `bin`. No clean control raised an alarm with this configuration.

Without the temporary config, the engine scan listed 20 exports across 17 files, including the locally called `plain`. These are visibility candidates, not evidence of dead code. Ignoring local uses hides a lost external caller if a local use remains. Tests can also keep a symbol live. This scope excludes type exports and root scripts. An unscoped default run called manually invoked scripts such as `scripts/check-report.ts` unused. Recheck roots and noise before considering adoption.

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

These are pinned source and Actions observations. Peer job times do not estimate nigel performance.

- n8n's [global lint](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/.github/workflows/test-linting-reusable.yml#L74-L76) [passed on master](https://github.com/n8n-io/n8n/actions/runs/48921459610/job/150461436497). Its [193-line wrapper](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/scripts/check-boundaries.mjs) parses Turbo text and compares multisets of file, specifier and rule. Moving a line costs nothing and a duplicate still counts. Borrow the identity, not the parser. Its separate [PR check](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/.github/workflows/ci-pr-quality.yml#L269-L294) runs even without manifest edits. [Knip config](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/knip.ts) makes every source an entry and disables file and export findings. [PR head](https://github.com/n8n-io/n8n/actions/runs/48920665448/job/150458841953) passed; [pinned check](https://github.com/n8n-io/n8n/actions/runs/48972854622/job/150627477829) skipped.
- Temporal's [PR-only call](https://github.com/temporalio/sdk-typescript/blob/7e15b0d802d2685930de5d11ff797b271f14a82c/.github/workflows/on-pull-request.yml#L505-L508) [builds before pruning](https://github.com/temporalio/sdk-typescript/blob/7e15b0d802d2685930de5d11ff797b271f14a82c/.github/workflows/conventions.yml#L65-L78). [Knip 6.40.0](https://github.com/temporalio/sdk-typescript/blob/7e15b0d802d2685930de5d11ff797b271f14a82c/package.json#L50-L67) selects exports and types including namespace members, excluding files and dependencies. [Local uses and generated exceptions](https://github.com/temporalio/sdk-typescript/blob/7e15b0d802d2685930de5d11ff797b271f14a82c/knip.json) reduce noise but hide redundant visibility. [PR head](https://github.com/temporalio/sdk-typescript/actions/runs/48882008150/job/150347191687) passed; [pinned push](https://github.com/temporalio/sdk-typescript/actions/runs/48890080217/job/150354018259) skipped.
- Effect's [job](https://github.com/Effect-TS/effect-smol/blob/3a1128c7684e04d34d9f541f77adaac38a513056/.github/workflows/check.yml#L184-L195) [passed](https://github.com/Effect-TS/effect-smol/actions/runs/29354395132/job/87158272360). Its [Madge script](https://github.com/Effect-TS/effect-smol/blob/3a1128c7684e04d34d9f541f77adaac38a513056/scripts/circular.mjs) skips type imports, excludes two paths and fails on cycles. Its TS globs omit nigel's `.mjs` bin. [Madge 8](https://github.com/pahen/madge/blob/456057b85c2d063dad9c10147d7686ded4fc5ce5/lib/api.js) exposes orphans and resolution warnings separately. The JS wrapper prints arrays, with no typed policy, agent instructions or check for skipped imports. No demonstrated gain over Biome here.

## Keep product rules separate from reachability

For an edit today, read the removed binding from the diff and run the search before pushing. Check re-exports, aliases and dynamic callers by hand. A text hit can be a different symbol. This costs one search per suspect name and requires the agent to notice the deletion. Biome's local `explain` and typed configuration cover cycles and visibility without another install, but the author must maintain the tags. Skip Turbo boundaries for this single-package problem. It would add output parsing without catching either forbidden import.

The engine maintainers own [adapter isolation](../packages/engine/test/guards/one-module-per-library.test.ts), [production dependencies](../packages/engine/test/guards/no-undeclared-import.test.ts) and [ways in](../packages/engine/test/guards/ways-in.ts). An uncalled operation can be intentional under the [input contract](design/implementation.md#how-the-code-uses-effect). Simplify import parsing only if a replacement passes the existing form tests and rejects both seeded violations with locations. Keep [test setup](../packages/engine/vitest.config.ts), root scripts and CLI roots explicit. Separate test-only use from production reachability.

Two peer users, [agent guidance](https://github.com/webpro-nl/knip/blob/dd6d422b129063fe8e16f176addc0744d7579987/packages/docs/src/content/docs/blog/for-editors-and-agents.mdx), [typed JSON](https://github.com/webpro-nl/knip/blob/dd6d422b129063fe8e16f176addc0744d7579987/packages/knip/src/reporters/json.ts), [watch updates](https://github.com/webpro-nl/knip/blob/dd6d422b129063fe8e16f176addc0744d7579987/packages/knip/src/util/watch.ts) and [analysis of files, exports and runtime cycles](https://github.com/webpro-nl/knip/blob/dd6d422b129063fe8e16f176addc0744d7579987/packages/knip/src/graph/analyze.ts) justified the Knip trial. Defer adoption until a real batch shows whether the saved searches outweigh setup and review costs. Keep justified roots separate from historical findings keyed by rule, path and symbol. Never delete on a verdict alone.
