import { existsSync, renameSync, statSync, watch, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const [, , editor, draft, wrapped] = process.argv
if (!editor || !draft) throw new Error('Expected editor and draft paths')
const state = `${editor}.state`
const snapshots = `${editor}.snapshots`
let stopped = false
const finish = () => {
  if (!stopped) return
  // Why: the wrapper must exit while the editor is still in the first snapshot.
  if (wrapped && !statSync(snapshots, { throwIfNoEntry: false })?.size) return
  changes.close()
  if (existsSync(draft))
    writeFileSync(state, wrapped ? 'stopped\n' : 'restored\n')
}
const changes = watch(dirname(editor), finish)
process.once('SIGTERM', () => {
  stopped = true
  finish()
})
writeFileSync(draft, 'draft\n')
writeFileSync(`${state}.tmp`, `${process.pid}\n${draft}\n`)
renameSync(`${state}.tmp`, state)
