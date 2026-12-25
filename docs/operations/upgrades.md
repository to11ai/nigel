# Upgrades

A gate is open when the engine restarts on new code. The task must still run on its original snapshot, and its thread must still explain the same decision. Check a proposed change against both before shipping. Follow the [release restrictions](../roadmap.md#not-decided-yet); a passing check grants no release authority.

## Restarting locally

Stop the old control plane before starting another. No rolling update: [startup](../../packages/engine/src/local/postgres.ts) needs exclusive [folder ownership](../design/implementation.md#the-api-and-the-data-folder-in-01) and a dedicated application connection holding a session advisory lock. Never route that connection through a transaction pooler. Refuse startup without the lock and stop on connection loss. The 0.1 runner ships inside `nigel up`.

After [database initialization](#private-postgres), acquire the session lock, migrate as `nigel_owner`, close that connection and check compatibility as `nigel_app`. A compatibility failure does not undo completed migrations. Do not recreate missing data to make startup pass. 0.1 has no backup or restore procedure. [Storage](../design/runs-and-sandboxes.md#storage) lists the planned requirements.

## Migrations

Add one or more new [`<number>_<description>.sql` files](../../packages/engine/src/store/migrations/) per schema change, including grants. Follow the [schema restrictions](../../packages/engine/AGENTS.md#inputs-events-and-storage) and [task ownership rules](../internals/transactions.md#ownership). Never edit a merged migration: two databases could otherwise report the same version with different contents.

The [migrator](../../packages/engine/src/store/migrate.ts) compares recorded SHA-256 values before applying anything. `MigrationChangedError` identifies the changed file. Resolve the discrepancy rather than changing the record. Apply in filename order, one owner transaction per file. Recheck the applied record under a transaction advisory lock so concurrent migrators cannot apply a file twice. This is separate from the session lock.

If the [transcript ownership constraint](../../packages/engine/src/store/migrations/0053_transcript_owner.sql) fails, join `transcripts.run` to `runs.id` and investigate rows where the task ids differ before retrying. The migration leaves those rows untouched: it cannot tell which id is wrong.

## Compatibility

An [applied snapshot](../../packages/engine/src/store/snapshots.ts) records engine and definition schema versions and the defaults at apply time. In 0.1, decisions still read [code defaults](../../packages/engine/src/store/defaults.ts), not the snapshot numbers. Never move a running task to another snapshot. The [startup check](../../packages/engine/src/store/unreadable-tasks.ts) refuses and names unfinished tasks with an unsupported snapshot schema or an unreadable event version. Ended tasks do not block startup. Keep every released event readable regardless.

Keep payloads at version 1 until 0.1 ships. Afterwards, ship a changed payload with a new schema version and a [reader](../../packages/engine/src/store/readers.ts) for the previous one. Keep each released schema and name its reader after the schema without `.json`. Each step converts one version to the next. A gap prevents startup for an affected unfinished task and breaks [folding](../../packages/engine/src/engine/fold.ts), which reconstructs state from the thread. Restore the structure of removed events before conversion. Verify the stored versions, salts and hashes, never converted values.

Check [future upgrade requirements](../design/implementation.md#upgrades) before changing defaults, the definition language or the runner protocol. Check the [packaging requirement](../design/implementation.md#libraries) before proposing a release.

## Stored threads

**Check the [test server settings](test-runs.md#use-a-test-server) before either Vitest command.** Never point `NIGEL_TEST_DATABASE_URL` at a deployment: setup can reset the application password. In a private PID namespace, isolate the temporary directory so cleanup cannot delete a running host server's data.

From an [installed workspace](dependencies.md), run `pnpm --filter @nigel/engine exec vitest run test/upgrade/stored-threads.test.ts`. These [checks](../../packages/engine/test/upgrade/stored-threads.test.ts) also run in `pnpm check`. For every release fixture, verify both chains and the payloads and [compare the folded state with the stored rows](../internals/test-fixtures.md#postgresql-databases). The startup case needs its own private data folder.

The [fake journey](../../packages/engine/test/e2e/nigel-builds-nigel.test.ts) substitutes `acme/api` before apply. It captures the open `plan_approval` gate and the finished task after verified merge. Each [capture](../../packages/engine/test/helpers/stored.ts) reads ordered migration names and all other public tables in one repeatable read, preserving ids, salts and hashes. The current loader requires a fresh test database with the same migrations and table inventory; it does not test migration from a different release yet.

**Until 0.1 ships only**, regenerate both [0.1 fixtures](../../packages/engine/test/fixtures/threads/0.1) after a migration or payload schema change. Removing them loses local edits. Check the diff first and remove only those two unreleased files. Capture writes missing files only. Never regenerate released fixtures.

```sh
NIGEL_STORE_THREADS=1 pnpm --filter @nigel/engine exec vitest run test/e2e/nigel-builds-nigel.test.ts
pnpm exec biome check --write packages/engine/test/fixtures/threads/0.1
```

## Private Postgres

`nigel up` and `nigel test` start separate embedded Postgres servers. The [control plane](../../packages/engine/src/local/postgres.ts) keeps its data folder after shutdown. The [test suite](../../packages/engine/src/cases/suite.ts) creates a temporary folder and removes it after stopping its server. Passing the suite tells you nothing about the state of a deployment's database.

Each server listens only on IPv4 loopback, without a socket file, and uses SCRAM-SHA-256. The library's default password is public. Generate separate random logins and restrict new files during initialization, including the library's temporary password file. This keeps out other local users, **not** a run under the same account (see [Agent access](../internals/agent-access.md)).

- Initialize only in an empty private test directory or after `begin` in an unfinished deployment. Sync `.db-new` (mode `0600`) and rename it to `db.json` before `initdb`. Retry this write only during unfinished setup without `db.json`.
- Run `initdb` in a fresh `.pg-init-` directory with 16 random hexadecimal digits. Rename it to `pg/` only on success. Sync the parent after each rename. A failure cleans up its own staging directory. After a kill, check leftover trees like database files but never adopt or delete them: `PG_VERSION` can appear early and `initdb` may still be writing.
- Probe for a port immediately before server launch, after initialization and sync. If the probe gets the requested API port, hold it while requesting one other port. Close both probes before launch. A collision in the remaining window fails startup without retry.
- Check both logins on restart. On failure stop the server and identify the credentials file without printing its contents. Only setup can create the application role. Never replace a missing role, credential file or cluster in an established deployment.
