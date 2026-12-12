// Throwaway admission experiment. Two clients, one controller, disposable Postgres.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { startProcess } from '../src/sandbox/process-guard.mjs'
import { startServer } from '../test/setup/database.ts'

const pending = `select id from attempts where state in ('lost','held','effect') order by id`
// Open rows model claims with a live holder. On restart the previous holder is gone.
async function recover(db) {
  await db.query(
    `update attempts set state='held' where state in ('open','lost')`,
  )
  return (await db.query(pending)).rows.map((r) => r.id)
}
async function crashAt(point) {
  const [address] = await once(process, 'message')
  const db = new pg.Client({ connectionString: address })
  await db.connect()
  await db.query('begin')
  await db.query(`update attempts set state='held' where id='old'`)
  if (point !== 'before commit') await db.query('commit')
  if (point === 'during recovery') {
    await db.query('begin')
    await db.query(`update attempts set state='stopped' where id='old'`)
  }
  if (point === 'after resolution')
    await db.query(`update attempts set state='stopped' where id='old'`)
  process.kill(process.pid, 'SIGKILL')
}
function gate() {
  let closed = true,
    epoch = 0
  const writers = new Set()
  const active = new Set()
  return {
    close(id = 'hold') {
      epoch++
      closed = true
      writers.add(id)
      return [...active]
    },
    async refresh(db, id = 'hold') {
      writers.delete(id)
      const at = epoch
      const clear = (await db.query(pending)).rowCount === 0
      if (at === epoch && !writers.size) closed = !clear
    },
    async select(db) {
      const ticket = epoch
      return (await db.query(pending)).rowCount === 0 ? ticket : null
    },
    dispatch(ticket, id) {
      if (closed || ticket !== epoch) return false
      active.add(id)
      // Synchronous launch handoff: the child can run after the hold.
      return startProcess(
        [process.execPath, '-e', `console.log('ran')`],
        {},
        { stdio: ['ignore', 'pipe', 'inherit'] },
      )
    },
  }
}
async function run() {
  const directory = resolve('.amp/in/orb-backup')
  mkdirSync(directory, { recursive: true })
  const server = await startServer({ directory })
  const reader = new pg.Client({ connectionString: server.address })
  const writer = new pg.Client({ connectionString: server.address })
  try {
    await reader.connect()
    await writer.connect()
    await reader.query(
      `create table attempts(id text primary key,state text not null);insert into attempts values ('old','open')`,
    )
    const reset = () =>
      writer.query(`update attempts set state='open' where id='old'`)
    const hold = () =>
      writer.query(`update attempts set state='held' where id='old'`)
    const modes = [
      'read then launch',
      'notification after commit',
      'close before commit',
      'close then reopen',
      'dispatch first',
    ]
    for (const mode of modes) {
      let launches = 0,
        tracked = 0
      for (let i = 0; i < 10; i++) {
        await reset()
        const g = gate()
        await g.refresh(reader)
        const ticket = await g.select(reader)
        await writer.query('begin')
        await hold()
        assert.equal(await g.select(reader), ticket)
        let child = mode === 'dispatch first' && g.dispatch(ticket, 'next')
        if (child || mode.startsWith('close')) tracked += g.close().length
        await writer.query('commit')
        if (mode === 'close then reopen') {
          await reset()
          await g.refresh(reader)
        }
        if (!child) child = g.dispatch(ticket, 'next')
        if (mode === 'notification after commit') g.close()
        if (child) {
          let output = ''
          for await (const part of child.stdout) output += part
          assert.equal(output.trim(), 'ran')
          launches++
        }
      }
      console.log(mode, { launches, tracked })
      assert.equal(launches, mode.startsWith('close') ? 0 : 10)
      assert.equal(tracked, mode === 'dispatch first' ? 10 : 0)
    }
    await reset()
    const multi = gate()
    await multi.refresh(reader)
    multi.close('a')
    multi.close('b')
    await multi.refresh(reader, 'a')
    assert.equal(multi.dispatch(await multi.select(reader), 'next'), false)
    const stale = multi.refresh(reader, 'b')
    multi.close('c')
    await stale
    assert.equal(multi.dispatch(await multi.select(reader), 'next'), false)
    console.log('Overlapping writers and a late read did not reopen admission')
    for (const point of [
      'before commit',
      'after commit',
      'during recovery',
      'after resolution',
    ]) {
      await reset()
      const child = startProcess(
        [process.execPath, import.meta.filename, point],
        {},
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
      )
      child.send(server.address)
      assert.equal((await once(child, 'exit'))[1], 'SIGKILL')
      const g = gate()
      assert.equal(g.dispatch(await g.select(reader), 'early'), false)
      const unresolved = await recover(reader)
      assert.deepEqual(await recover(reader), unresolved)
      await g.refresh(reader)
      const replacement = g.dispatch(await g.select(reader), 'next')
      assert.equal(Boolean(replacement), point === 'after resolution')
      if (replacement) assert.equal((await once(replacement, 'exit'))[0], 0)
      console.log(point, { unresolved, replacement: Boolean(replacement) })
    }
    await writer.query(`insert into attempts values('remote','effect')`)
    assert.deepEqual(await recover(reader), ['remote'])
    console.log(
      'Execution cleared, outstanding effect still blocks replacement',
    )
  } finally {
    await reader.end()
    await writer.end()
    await server.stop()
  }
}
if (process.send) await crashAt(process.argv[2])
else await run()
