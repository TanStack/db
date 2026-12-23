/**
 * This oracle owns a persisted follower's promise that an unreplayable
 * sequence gap keeps its active demand when the source owner moves, checked on
 * the row the follower shows and the remote acquisitions it requests. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`.
 *
 * ```ts
 * coordinator notice past an unreplayable seq gap, this tab still the owner // → the follower restores the last durable row
 * the same notice, after the coordinator elected another owner              // → reacquires the loaded page with the elected owner and shows its next row
 * the same notice, after the page's demand retired                          // → starts no remote acquisition
 * ```
 *
 * A follower that loses its source owner retains its demand. A gap with no
 * replay restores the last durable page, then the new owner supplies data
 * for that same acquisition. Retired demand cannot request new data.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  createCoordinatorHarness,
  createRecordingAdapter,
  flushAsyncWork,
} from './persisted-support'
import type { Todo } from './persisted-support'

const gapDemandStates = [
  `owner retained`,
  `owner moved`,
  `demand retired`,
] as const
type GapDemand = {
  demand: (typeof gapDemandStates)[number]
  rank: number
}
const gapDemandLaw = `gap fallback preserves the active demand when its owner moves`

oracleProperty<GapDemand, unknown>({
  id: `persistence.gap-fallback-retains-demand`,
  law: {
    statement: `After an unreplayable gap the follower reacquires a retained demand with the elected owner and receives its next row. Demand that retired before the gap starts no remote acquisition.`,
    authority: `The persisted follower demand lease contract and the fallback restoration law for an unreplayable sequence gap.`,
    limits: `The controlled coordinator does not support replay. One on-demand page starts at the local owner, and the alternate owner answers a forwarded acquisition with one durable row and a contiguous notice.`,
  },
  owns: [`src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`],
  histories: {
    arbitrary: fc.record({
      demand: fc.constantFrom(...gapDemandStates),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 8,
    fixedSeeds: [2_220_074],
    states: gapDemandStates,
    constructed: gapDemandStates.map((demand) => ({
      name: demand,
      enters: [demand],
      build: (history) => ({ ...history, demand }),
    })),
  },
  model: ({ demand, rank }) => ({
    title: demand === `owner moved` ? `New owner ${rank}` : `Durable ${rank}`,
    requestedLimits: demand === `owner moved` ? [rank] : [],
  }),
  driver: async ({ demand, rank }, observe) => {
    const id = `gap-demand-${rank}`
    const initial = { id: `item`, title: `Cached` }
    const adapter = createRecordingAdapter([initial])
    const coordinator = createCoordinatorHarness()
    let localOwner = true
    let version = 0
    coordinator.isLeader = () => localOwner
    delete coordinator.pullSince
    const resume = adapter.loadResumeSnapshot
    adapter.loadResumeSnapshot = async (...args) => ({
      ...(await resume(...args)),
      latestTerm: 1,
      latestSeq: version,
      latestRowVersion: version,
    })
    const emit = (value: Todo) => {
      adapter.rows.set(value.id, value)
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: version,
          latestRowVersion: version,
          txId: `gap-demand-notice-${version}`,
          requiresFullReload: false,
          changedRows: [{ key: value.id, value }],
          deletedKeys: [],
          rowMetadataMutations: [],
        },
        undefined,
        id,
      )
    }
    const requestedLimits: Array<number | undefined> = []
    coordinator.requestEnsureRemoteSubset = (_, request) => {
      requestedLimits.push(request.limit)
      // Work bound: the owner's answer is a notice, so a follower that
      // reacquires on each answer would feed itself without end. The model
      // owes at most one acquisition; past a few, the owner stops answering
      // and the check rejects the recorded acquisitions as a violation.
      if (requestedLimits.length > 3) return Promise.resolve()
      version++
      emit({ ...initial, title: `New owner ${rank}` })
      return Promise.resolve()
    }
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        sync: { sync: ({ markReady }) => markReady() },
        persistence: { adapter, coordinator },
      }),
    )
    const page = { limit: rank }
    try {
      collection.startSyncImmediate()
      await collection._sync.loadSubset(page)
      if (demand === `demand retired`) collection._sync.unloadSubset(page)
      localOwner = demand === `owner retained`
      version = 2
      const wasCached = collection.base.has(initial.id)
      emit({ ...initial, title: `Durable ${rank}` })
      await flushAsyncWork()
      await flushAsyncWork()
      observe(`gap fallback result`, {
        title: collection.base.get(initial.id)?.title,
        requestedLimits,
      })
      if (wasCached) observe(`gap fallback demand route`, demand)
    } finally {
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `gap fallback demand route` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `gap fallback result`,
      gapDemandLaw,
      trace.find(({ checkpoint }) => checkpoint === `gap fallback result`)
        ?.value,
      expected,
    ) ?? pass,
})
