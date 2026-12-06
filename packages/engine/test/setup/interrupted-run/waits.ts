import { it } from 'vitest'

it('waits until the run is interrupted', async () => {
  await new Promise((resolve) => setTimeout(resolve, 10 * 60 * 1000))
})
