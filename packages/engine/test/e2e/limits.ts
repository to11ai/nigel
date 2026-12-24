// Why shared tags: the ordinary, selected and crash suites run overlapping
// journeys. Keep the same safety ceilings without changing unrelated tests.
export const journeyTags = [
  { name: 'journey', timeout: 30_000 },
  { name: 'cli-journey', timeout: 60_000 },
  { name: 'installed-acceptance', timeout: 120_000 },
]
