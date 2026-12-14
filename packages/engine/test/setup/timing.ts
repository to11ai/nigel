import { aroundEach } from 'vitest'
import { currentTiming, type Timing } from '../helpers/timing.ts'

aroundEach((run, { task }) => {
  const timing: Timing = { spans: [], omitted: 0 }
  task.meta.timing = timing
  return currentTiming.run(timing, run)
})
