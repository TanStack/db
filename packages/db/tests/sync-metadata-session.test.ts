import { fc } from '@fast-check/vitest'
import { describe, expect, it } from 'vitest'
import { DbClient, collectionOptions } from '../src/client.js'
import { createCollection } from '../src/collection/index.js'
import {
  createSessionModel,
  flatGrammar,
  historyRegimes,
  nestedGrammar,
  persistedPeerGrammar,
  runSessionHistory,
  seedGrammar,
  sessionHistoryArbitrary,
} from './sync-metadata-session-oracle.js'
import type {
  SessionAction,
  SessionDriver,
  SessionGrammar,
} from './sync-metadata-session-oracle.js'
import type { SyncConfig } from '../src/types.js'

// Fixed boundaries of the sync metadata session. The session law itself is
// owned by sync-metadata-session-oracle.ts and its generated histories.

type Row = { id: number; v: unknown }
type SyncActions = Parameters<SyncConfig<Row, number>[`sync`]>[0]

// This tests runner ordering, rather than introducing another product model.
it(`consumes completed setup inputs before authored actions`, async () => {
  const order: Array<string> = []
  let setup = true
  const observation = createSessionModel(persistedPeerGrammar).observe()
  const driver: SessionDriver = {
    begin: () => {
      order.push(`action`)
    },
    commit: () => {},
    cancel: () => {},
    rowSet: () => {},
    rowDelete: () => {},
    insert: () => {},
    update: () => {},
    delete: () => {},
    truncate: () => {},
    collectionSet: () => {},
    collectionDelete: () => {},
    hold: () => {},
    release: () => Promise.resolve(),
    flush: () => Promise.resolve(),
    settle: () => Promise.resolve([]),
    cleanup: () => Promise.resolve(),
    observe: () => observation,
    takeRecoveryInputs: () => {
      order.push(`recovery`)
      if (!setup) return []
      setup = false
      return [
        {
          type: `unknown-storage-observation`,
          fromRowVersion: 0,
          latestRowVersion: 1,
        },
      ]
    },
  }
  const result = await runSessionHistory(
    persistedPeerGrammar,
    [{ type: `begin` }],
    () => Promise.resolve(driver),
  )
  expect(result.mismatch).toBeUndefined()
  expect(order[0]).toBe(`recovery`)
  expect(order[1]).toBe(`action`)
  expect(result.recoveryInputs).toHaveLength(1)
})

/**
 * Boundary witnesses for P11. A metadata write with no open transaction
 * throws. The stale-run boundary (a sync run that cleanup ended reads nothing
 * and ignores writes) is judged after every core history in
 * sync-metadata-session-oracle.property.test.ts.
 */
describe(`sync metadata session boundaries`, () => {
  // Cleanup abandons a held seed; its receipt is internal, so the abandonment
  // must not surface as an unhandled rejection.
  it(`cleanup with a held seed leaves no unhandled rejection`, async () => {
    const unhandled: Array<unknown> = []
    const listener = (reason: unknown) => unhandled.push(reason)
    process.on(`unhandledRejection`, listener)
    let release!: () => void
    const client = new DbClient()
    const collection = client.collection(
      collectionOptions<Row, number>({
        id: `sync-metadata-session-held-seed-cleanup`,
        getKey: (row) => row.id,
        sync: {
          sync: (actions) => {
            actions.begin()
            actions.commit()
            actions.markReady()
          },
        },
        onInsert: () =>
          new Promise<void>((resolve) => {
            release = resolve
          }),
      }),
    )
    try {
      await collection.preload()
      collection.insert({ id: 1000, v: 0 })
      client.hydrate({
        collections: [
          {
            collectionId: `sync-metadata-session-held-seed-cleanup`,
            rows: [{ key: 1, value: { id: 1, v: 1 }, metadata: { m: 1 } }],
          },
        ],
      })
      await collection.cleanup()
      release()
      await new Promise((resolve) => setTimeout(resolve, 10))
    } finally {
      process.off(`unhandledRejection`, listener)
    }
    expect(unhandled).toEqual([])
  })

  it(`a metadata write with no open transaction throws`, async () => {
    let sync!: SyncActions
    const collection = createCollection<Row, number>({
      id: `sync-metadata-session-no-transaction`,
      getKey: (row) => row.id,
      startSync: true,
      sync: {
        sync: (actions) => {
          sync = actions
          actions.begin()
          actions.commit()
          actions.markReady()
        },
      },
    })
    try {
      await collection.preload()
      expect(() => sync.metadata!.row.set(1, { m: 1 })).toThrow()
      expect(() => sync.metadata!.collection.set(`cursor`, 1)).toThrow()
    } finally {
      await collection.cleanup()
    }
  })
})

// Moved from sync-metadata-session-oracle.property.test.ts: a fixed-seed
// census of the grammar alone, which runs no production.
/**
 * Grammar ablation: each generated axis exists for a regime. Removing the
 * axis must remove its regime from the fixed campaign, or the axis adds
 * nothing the laws need.
 */
describe(`sync metadata session grammar ablation`, () => {
  const ablations: Array<{
    grammar: SessionGrammar
    drop: (action: SessionAction) => boolean
    regime: string
  }> = [
    {
      grammar: flatGrammar,
      drop: (x) => x.type === `hold`,
      regime: `read with two held transactions`,
    },
    {
      grammar: flatGrammar,
      drop: (x) => x.type === `truncate`,
      regime: `truncate during a hold`,
    },
    {
      grammar: flatGrammar,
      drop: (x) => x.type === `reinsert`,
      regime: `equal re-insert`,
    },
    {
      grammar: flatGrammar,
      drop: (x) => x.type === `collectionSet` && x.undefinedValue === true,
      regime: `undefined collection value`,
    },
    {
      grammar: nestedGrammar,
      drop: (x) => x.type === `cancel`,
      regime: `abort keeps an inner commit`,
    },
    {
      grammar: { ...nestedGrammar, maxDepth: 1 },
      drop: () => false,
      regime: `nested commit`,
    },
    { grammar: seedGrammar, drop: (x) => x.type === `seed`, regime: `seed` },
  ]
  it.each(ablations.map((ablation) => [ablation.regime, ablation] as const))(
    `removing the axis for %s removes that regime`,
    (_regime, { grammar, drop, regime }) => {
      const count = (filter: (action: SessionAction) => boolean) =>
        fc
          .sample(sessionHistoryArbitrary(grammar), {
            seed: 2_220_100,
            numRuns: 200,
          })
          .filter((history) =>
            historyRegimes(grammar, history.filter(filter)).has(regime),
          ).length
      const fullGrammar =
        grammar.maxDepth === 1 && regime === `nested commit`
          ? nestedGrammar
          : grammar
      const full = fc
        .sample(sessionHistoryArbitrary(fullGrammar), {
          seed: 2_220_100,
          numRuns: 200,
        })
        .filter((history) =>
          historyRegimes(fullGrammar, history).has(regime),
        ).length
      expect(full).toBeGreaterThan(10)
      expect(count((action) => !drop(action))).toBe(0)
    },
  )
})
