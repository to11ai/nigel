# Workspace and dependencies

To reproduce a check or change a library, start in the workspace root. Use Node.js 24.12 or later and the exact pnpm 11 in [`packageManager`](../../package.json). Run `pnpm install --frozen-lockfile` to install what the repository reviewed. A changed manifest without its lockfile update must fail in CI.

## Layout

Node runs the TypeScript source directly. The runtime floor is where stripping types became stable, so keep syntax [erasable](../../AGENTS.md#code). The workspace has one engine package, [`@nigel/engine`](../../packages/engine/package.json). Put any further packages beside it under `packages/*`: both pnpm and the manifest guards rely on this boundary.

## Installs

Follow the [selection and approval rules](../../AGENTS.md#dependencies). Update versions by hand, not by bot. Commit the [lockfile](../../pnpm-lock.yaml) change with the dependency and run the audit when a version moves; `pnpm check` does not audit. Apply the [release age](../design/implementation.md#default-numbers) to every dependency, including transitive ones, and to workflow actions. Pin actions to full commit hashes.

The [workspace policy](../../pnpm-workspace.yaml) denies dependency install scripts by name. An unreviewed script must fail installation. Refuse Git and tarball subdependencies and any downgrade of provenance. Keep exceptions separate:

- A person must approve each release-age exception at **one exact version**. The twelve approved entries cover the ACP client, optional Claude Code wrapper, its ACP dependency, Agent SDK and eight platform packages. They do not exempt a newer release.
- The seven owner-approved Blume provenance exceptions apply wherever those exact versions resolve. They waive neither age nor script restrictions.
- The eight owner-approved overrides for vulnerable Blume dependencies each fix an exact parent, dependency and exact replacement. Recheck compatibility and remove unnecessary overrides when updating Blume.

Keep the [install guard](../../packages/engine/test/guards/install-rules.test.ts) and [workflow guard](../../packages/engine/test/guards/workflow.test.ts) in force. Require a person to approve unknown workspace settings before changing the guard. Reject pnpm versions below the tested floor. Do not bypass the pin through `devEngines.packageManager`, an alternate manifest or an action version input for pnpm. No registry override in `.npmrc` or pnpm hook files: they can redirect or change the install.

## Versions

Use `^` ranges except for the [exact pins](../../packages/engine/test/guards/dependency-versions.test.ts). Pin `embedded-postgres` to select PostgreSQL itself, `@effect/tsgo` to match TypeScript and `@effect/vitest` to match Effect's release despite unstable test APIs. Pin CEL, the pattern engine, ACP and its wrappers because changes can alter the meaning of a stored snapshot or thread.

## Library choices

- `pnpm check` uses Turborepo's local cache with telemetry off. Include all inputs when changing a task. Biome handles lint and formatting. TypeScript 7 through `@effect/tsgo` catches discarded effects and unstable or removed APIs without patching the installation. Vitest shares server setup across tests and [`@effect/vitest`](../internals/effect.md#tests) supplies test services and scopes.
- Use [Effect 4](../adr/0001-effect-as-the-programming-model.md) and its `Schema` for nigel's own types rather than adding another schema library. Keep `pg` and its types behind the database service. Match Node types to the oldest supported line. `embedded-postgres` provides PostgreSQL 18 for local use and tests without a separate server or container. Rehydrate symlinks at runtime rather than running the package's install script.
- Use `yaml` for source positions and duplicate-key errors. Keep [expression and schema adapters](#checking-definitions) separate from nigel's own types. Keep Hono and its Node adapter at the two separate HTTP boundaries. The MCP SDK handles Streamable HTTP and standard I/O; the engine still checks arguments. Its client is for tests.
- The [Claude Code installation](../design/plug-ins.md#plug-in-interfaces) is optional. Check ACP v2 on the wire. The [runner and wrapper pins](../../packages/engine/package.json) are independent. Verify the wrapper's Agent SDK and platform versions against the [lockfile](../../pnpm-lock.yaml). Only the wrapper brings its own model libraries. No workspace package depends directly on a model SDK. The CLI needs no additional library ([decision](https://github.com/to11ai/nigel/issues/16)).
- Blume is a development dependency for building searchable static [public docs](../user/index.md) without a hosting account. Run `pnpm docs:dev` to write, `pnpm docs:check` to validate, then `pnpm docs:build` before `pnpm docs:preview` or `pnpm docs:audit`. Serve only `dist/`.

## Checking definitions

Keep each library behind [one adapter](../../packages/engine/test/guards/one-module-per-library.test.ts). Do not patch libraries. The lockfile fixes the reviewed builds; do not assume registry provenance for CEL or Ajv.

- [CEL](../../packages/engine/src/definition/expression.ts) needs optional types for parsing, checking and evaluation. Type-check the original expression. Evaluate whole numbers as integers, reject unlike types even in nested equality and membership, and distinguish wrong receivers from missing optional values. Bound parsing and list work and enforce a synchronous deadline: the library alone does not stop evaluation.
- [Ajv](../../packages/engine/src/definition/declared-schema.ts) checks declared schemas in dialect 2020-12. Register `$anchor` in strict mode, leave formats unchecked and stop at the first error so a failed length check can prevent a pattern match. Bound compiler reuse because the instance retains generated code.
- Use [RE2JS](../../packages/engine/src/definition/pattern.ts) for linear-time patterns in **both** declared schemas and `matches(text, pattern)`. Reject CEL's `text.matches(pattern)` escape to the runtime engine. Propagate unsupported pattern errors at validation. Give compiled patterns distinct string representations: otherwise Ajv can silently reuse the first pattern.
