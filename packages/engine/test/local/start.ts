import { withFolder } from '../../src/local/folder.ts'

const dir = process.argv[2]
if (!dir) throw new Error('Missing data folder')
await withFolder(dir, async (folder) => {
  process.send?.(folder.state)
  await new Promise<void>((resolve) => process.once('message', () => resolve()))
  if (folder.state === 'new') await folder.begin()
  folder.running()
  process.send?.('ready')
  await new Promise<void>((resolve) => process.once('message', () => resolve()))
}).catch((error) => process.send?.(error.message))
