import { fc } from '@fast-check/vitest'
import { createCollection, whenSyncAccepted } from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  createCoordinatorHarness,
  createEventGate,
  createRecordingAdapter,
  flushAsyncWork,
} from './persisted-support'
import type { Todo, TodoSyncParams } from './persisted-support'

// Retired demand still validates accepted rows. A peer notice can identify
// one that a core hold keeps from readers. A differing hint owes a durable
// read. An equal hint needs no row read. For a row that the receiver has
// never accepted, only active demand can cause it to read the durable value.
const targetNoticeStates = [
  `different held hint`,
  `equal held hint`,
  `unseen row with demand`,
  `unseen row after retirement`,
  `complete eager insert`,
] as const
type TargetNotice = {
  state: (typeof targetNoticeStates)[number]
  value: number
}
const heldTargetLaw = `a targeted peer notice validates the accepted row behind a hold`

oracleProperty<TargetNotice, unknown>({
  id: `persistence.targeted-notice-for-held-row`,
  law: {
    statement: `A targeted notice whose row differs from a held accepted row must publish the complete durable row after the hold ends. An equal hint needs no new row read. An unseen row can enter active demand with every durable field even if its notice names only a patch. Retired demand leaves unseen rows unobserved and starts no read. An eager receiver with a complete baseline can apply a contiguous, complete insert without another read.`,
    authority: `Sync metadata session decisions D11, D15, and D18. The persisted row is the authority for the complete effect of a targeted hint.`,
    limits: `One eager or on-demand receiver with an unbounded request and one contiguous peer notice. The held cases queue one source insert behind a local edit. The unseen row cases exercise active or retired demand and a sparse update hint.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromTargetedTxUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...targetNoticeStates),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 8,
    fixedSeeds: [2_220_075],
    states: targetNoticeStates,
    constructed: targetNoticeStates.map((state) => ({
      name: state,
      enters: [state],
      build: (history) => ({ ...history, state }),
    })),
  },
  model: ({ state, value }) => {
    const admitted = state === `unseen row with demand`
    const row =
      state === `unseen row after retirement`
        ? undefined
        : {
            id: `target`,
            title:
              state === `equal held hint` ? `Source ${value}` : `Peer ${value}`,
            detail: `Detail ${value}`,
          }
    return {
      beforeRelease:
        admitted || state === `complete eager insert` ? row : undefined,
      afterRelease: row,
      reads: {
        snapshots: state === `different held hint` ? 1 : 0,
        pages: admitted ? 1 : 0,
        metadata: admitted ? 1 : 0,
      },
    }
  },
  driver: async ({ state, value }, observe) => {
    const eager = state === `complete eager insert`
    const id = `held-target-${value}`
    const row = {
      id: `target`,
      title: `Source ${value}`,
      detail: `Detail ${value}`,
    }
    const held = state === `equal held hint` || state === `different held hint`
    const adapter = createRecordingAdapter()
    const coordinator = createCoordinatorHarness()
    const persist = coordinator.requestApplyCommittedTx
    coordinator.requestApplyCommittedTx = async (id, tx, scoped) => {
      await (scoped ?? adapter).applyCommittedTx(
        { kind: `eager`, collectionId: id },
        tx,
      )
      return persist(id, tx, scoped)
    }
    const release = createEventGate()
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        getKey: (row) => row.id,
        syncMode: eager ? `eager` : `on-demand`,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
          },
        },
        onInsert: () => release.promise,
        persistence: { adapter, coordinator },
      }),
    )
    try {
      const demand = {}
      collection.startSyncImmediate()
      if (eager) {
        await collection.stateWhenReady()
      } else {
        await collection._sync.loadSubset(demand)
        if (state !== `unseen row with demand`)
          collection._sync.unloadSubset(demand)
      }

      const hold = held
        ? collection.insert({ id: `hold`, title: `Unrelated edit` })
        : undefined
      if (hold) {
        source.begin()
        source.write({ type: `insert`, value: row })
        await whenSyncAccepted(source.commit())
      }
      const wasUnpublished =
        adapter.rows.has(row.id) === held && !collection.base.has(row.id)
      const counts = () => ({
        snapshots: adapter.loadResumeSnapshotCalls.length,
        pages: adapter.loadSubsetCalls.length,
        metadata: adapter.loadCollectionMetadataCalls.length,
      })
      const before = counts()
      const durable =
        state === `equal held hint` ? row : { ...row, title: `Peer ${value}` }
      const hinted =
        held || eager ? durable : { id: durable.id, title: durable.title }
      adapter.rows.set(row.id, durable)
      const last = adapter.applyCommittedTxCalls.at(-1)?.tx
      coordinator.emit(
        {
          type: `tx:committed`,
          term: last?.term ?? 1,
          seq: (last?.seq ?? 0) + 1,
          latestRowVersion: (last?.rowVersion ?? 0) + 1,
          txId: `peer-held-target`,
          requiresFullReload: false,
          changedRows: [{ key: row.id, value: hinted }],
          deletedKeys: [],
          rowMetadataMutations: [],
        },
        undefined,
        id,
      )
      await flushAsyncWork()
      const beforeRelease = collection.base.get(row.id)
      const after = counts()
      release.resolve()
      await hold?.when(`settled`)
      observe(`held target result`, {
        beforeRelease,
        afterRelease: collection.base.get(row.id),
        reads: {
          snapshots: after.snapshots - before.snapshots,
          pages: after.pages - before.pages,
          metadata: after.metadata - before.metadata,
        },
      })
      if (wasUnpublished) observe(`held target route`, state)
    } finally {
      release.resolve()
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `held target route` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `held target result`,
      heldTargetLaw,
      trace.find(({ checkpoint }) => checkpoint === `held target result`)
        ?.value,
      expected,
    ) ?? pass,
})
