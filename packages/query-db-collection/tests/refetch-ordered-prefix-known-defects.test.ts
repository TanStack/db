// Supplemental ordered-prefix traces through the shared production driver.
// The offset regression is fixed. The capped-transport trace now uses a
// query function that drains physical provider pages before fulfilling demand,
// as query-collection.md's server-pagination guide requires (maintainer
// decision, 2026-11-24). Its old incomplete logical answers remain frozen
// evidence of an adapter-contract violation, not a supported core history.
import { expect, it } from 'vitest'
import { checkCase, startRun } from './refetch-ordered-prefix-driver-oracle'

it(`an offset-only provider fills a joined window at preload`, async () => {
  const run = await startRun({
    scenario: {
      encoding: `offset`,
      functionKey: false,
      orderKey: `rank`,
      pageCap: undefined,
      terms: 1,
      limit: 1,
      offset: 0,
    },
    initial: [
      { id: 0, rank: 0, marked: true },
      { id: 1, rank: 0, marked: false },
      { id: 2, rank: 0, marked: false },
    ],
    history: [],
  })
  try {
    expect(run.windowIds()).toEqual([0])
  } finally {
    await run.cleanup()
  }
})

it(`draining capped provider pages keeps a moved row in the window after refetch`, async () => {
  await checkCase({
    scenario: {
      encoding: `cursor`,
      functionKey: false,
      orderKey: `rank`,
      pageCap: 2,
      terms: 1,
      limit: 2,
      offset: 1,
    },
    initial: [
      { id: 0, rank: 1, marked: true },
      { id: 1, rank: 0, marked: false },
    ],
    history: [
      { type: `flip`, id: 7 },
      { type: `upsert`, id: 2, rank: 1 },
      { type: `upsert`, id: 7, rank: 0 },
      { type: `refetch` },
      { type: `delete`, id: 3 },
      { type: `invalidate` },
      { type: `upsert`, id: 3, rank: 1 },
      { type: `upsert`, id: 0, rank: 0 },
    ],
  })
})
