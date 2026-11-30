/**
 * Cleanup retires the old sync run. A restarted Collection can preload its
 * durable rows while a provider gate still holds a read the retired run
 * would have started. This checks a controlled provider, with no claim
 * about how a particular SQLite host schedules its own work.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { fc } from '@fast-check/vitest'
import { createCollection } from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  atPersistedOracleCheckpoint,
  createCoordinatorHarness,
  createEventGate,
  createRecordingAdapter,
} from './persisted-support'
import type { Todo, TodoSyncParams } from './persisted-support'

const cuts = [`targeted scope admission`, `rejected replay reply`] as const
type History = { cut: (typeof cuts)[number]; value: number }
const law = `retired peer work cannot hold the next run's preload`

oracleProperty({
  id: `persistence.retired-peer-work-leaves-fresh-preload-unblocked`,
  law: {
    statement: `Restart can preload the new durable rows without storage work newly started by a retired peer notice.`,
    authority: `Project glossary, cleanup and sync run. Persisted read admission retires with its sync run.`,
    limits: `Eager receiving Collection, controlled scheduler, a delayed targeted notice or a failed replay reply, no outstanding local writes.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...cuts),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_061],
    runs: 8,
    states: cuts,
    constructed: cuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history: History) => ({ ...history, cut }),
    })),
  },
  // The old notice belongs to the previous run. Only the new durable
  // state governs the restarted Collection's first preload.
  model: ({ value }: History) => ({
    readyBeforeRelease: true,
    rows: [{ id: `fresh`, title: `Fresh ${value}` }],
  }),
  driver: async ({ cut, value }: History, observe) => {
    const old = { id: `old`, title: `Before cleanup` }
    const adapter = createRecordingAdapter([old])
    const coordinator = createCoordinatorHarness()
    const noticeContext = new AsyncLocalStorage<boolean>()
    const oldCheckpoint = createEventGate()
    const returnOldWork = createEventGate()
    const retiredIoStarted = createEventGate()
    const releaseRetiredIo = createEventGate()
    const targetReload = cut === `targeted scope admission`

    // Tag the provider call chain of the old notice. The fresh preload
    // takes the ordinary provider path. Holding only newly requested old
    // I/O distinguishes a blocked public preload from a call-count change.
    adapter.runInHydrationScope = async (task) => {
      if (!noticeContext.getStore()) return task(adapter)
      if (!targetReload) {
        retiredIoStarted.resolve()
        await releaseRetiredIo.promise
        return task(adapter)
      }
      oldCheckpoint.resolve()
      await returnOldWork.promise
      return task({
        ...adapter,
        loadCollectionMetadata: async (...args) => {
          retiredIoStarted.resolve()
          await releaseRetiredIo.promise
          return (await adapter.loadCollectionMetadata?.(...args)) ?? []
        },
      })
    }
    if (!targetReload) {
      coordinator.pullSince = async () => {
        oldCheckpoint.resolve()
        await returnOldWork.promise
        throw new Error(`Old leader closed before replying`)
      }
    }

    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `retired-peer-work-${value}`,
        getKey: (row) => row.id,
        sync: { sync: ({ markReady }) => markReady() },
        persistence: { adapter, coordinator },
      }),
    )

    try {
      await collection.preload()
      if (!collection.has(old.id)) throw new Error(`Old row was not preloaded`)
      const version = targetReload ? 1 : 2
      noticeContext.run(true, () =>
        coordinator.emit(
          {
            type: `tx:committed`,
            term: 1,
            seq: version,
            latestRowVersion: version,
            txId: `old-notice`,
            requiresFullReload: false,
            changedRows: [
              { key: old.id, value: { ...old, title: `Retired write` } },
            ],
            deletedKeys: [],
          },
          undefined,
          collection.id,
        ),
      )
      await atPersistedOracleCheckpoint(oldCheckpoint.promise, cut)
      if (targetReload && coordinator.pullSinceCalls !== 0)
        throw new Error(`Expected the targeted notice to arrive without a gap`)
      observe(`reached`, cut)

      await collection.cleanup()
      adapter.rows.clear()
      adapter.rows.set(`fresh`, { id: `fresh`, title: `Fresh ${value}` })
      collection.startSyncImmediate()
      const preload = collection.preload()
      returnOldWork.resolve()
      const readyBeforeRelease = await atPersistedOracleCheckpoint(
        Promise.race([
          preload.then(() => true),
          retiredIoStarted.promise.then(() => false),
        ]),
        `fresh preload or retired I/O`,
      )
      releaseRetiredIo.resolve()
      await atPersistedOracleCheckpoint(preload, `fresh preload settles`)
      observe(`fresh preload`, {
        readyBeforeRelease,
        rows: [...collection.base.values()],
      })
    } finally {
      returnOldWork.resolve()
      releaseRetiredIo.resolve()
      await collection.cleanup()
    }
  },
  check: (_plan, trace, expected) =>
    differs(
      `fresh preload`,
      law,
      trace.find((entry) => entry.checkpoint === `fresh preload`)?.value,
      expected,
    ) ?? pass,
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reached` ? [value as string] : [],
    ),
})

const baselineCuts = [
  `cleanup during resume position read`,
  `ordinary resume`,
] as const
type BaselineHistory = { cut: (typeof baselineCuts)[number]; value: number }
const baselineLaw = `reading the resume position may retire the baseline without a persistence error`

oracleProperty({
  id: `persistence.resume-baseline-cleanup-settlement`,
  law: {
    statement: `A resume baseline whose sync run retires after the provider returns its snapshot cannot surface a persistence failure caused by that retirement. A fresh run can read its own baseline.`,
    authority: `Project glossary, cleanup and sync run. The persistence capability reads the baseline on behalf of one sync run.`,
    limits: `An on-demand source and controlled adapter. The adapter supplies the snapshot position through an accessor that synchronously requests cleanup on its first read.`,
  },
  owns: [`src/persisted.ts#PersistedCollectionRuntime.applyRowsToCollection`],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...baselineCuts),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_062],
    runs: 8,
    states: baselineCuts,
    constructed: baselineCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history: BaselineHistory) => ({ ...history, cut }),
    })),
  },
  model: ({ cut, value }: BaselineHistory) => ({
    settlement: `accepted or retired`,
    rows: [
      cut === `ordinary resume`
        ? { id: `old`, title: `Old ${value}` }
        : { id: `fresh`, title: `Fresh ${value}` },
    ],
  }),
  driver: async ({ cut, value }: BaselineHistory, observe) => {
    const adapter = createRecordingAdapter([
      { id: `old`, title: `Old ${value}` },
    ])
    let started = createEventGate()
    let source!: TodoSyncParams
    let retireOnRead = false
    let cleanup: Promise<void> | undefined
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `resume-baseline-settlement-${value}`,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
            started.resolve()
          },
        },
        persistence: { adapter },
      }),
    )
    const loadSnapshot = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => {
      const snapshot = await loadSnapshot(...args)
      return {
        ...snapshot,
        get latestSeq() {
          if (retireOnRead && args[1]?.includeRows)
            cleanup ??= collection.cleanup()
          return snapshot.latestSeq
        },
      }
    }

    try {
      collection.startSyncImmediate()
      await atPersistedOracleCheckpoint(started.promise, `source ready`)
      retireOnRead = cut === `cleanup during resume position read`
      const settlement = await source
        .metadata!.persistence!.hydrateBaseline()
        .then(
          () => `accepted or retired`,
          (error: unknown) =>
            error instanceof Error && error.name === `AbortError`
              ? `accepted or retired`
              : String(error),
        )
      if (retireOnRead) {
        if (!cleanup)
          throw new Error(`Resume position reader did not request cleanup`)
        await cleanup
        retireOnRead = false
        adapter.rows.clear()
        adapter.rows.set(`fresh`, { id: `fresh`, title: `Fresh ${value}` })
        started = createEventGate()
        collection.startSyncImmediate()
        await atPersistedOracleCheckpoint(started.promise, `fresh source ready`)
        await source.metadata!.persistence!.hydrateBaseline()
      }
      observe(`baseline settlement`, {
        settlement,
        rows: [...collection.base.values()],
      })
      observe(`reached`, cut)
    } finally {
      await collection.cleanup()
    }
  },
  check: (_plan, trace, expected) =>
    differs(
      `baseline settlement`,
      baselineLaw,
      trace.find((entry) => entry.checkpoint === `baseline settlement`)?.value,
      expected,
    ) ?? pass,
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reached` ? [value as string] : [],
    ),
})

const reconciliationCuts = [
  `cleanup during row comparison`,
  `ordinary comparison`,
] as const
type ReconciliationHistory = {
  cut: (typeof reconciliationCuts)[number]
  value: number
}
const reconciliationLaw = `retirement during a reconciliation read does not fail the provider's hydration scope`

oracleProperty({
  id: `persistence.reconciliation-scope-cleanup-settlement`,
  law: {
    statement: `A reconciliation scope awaiting a row comparison can retire without surfacing an error to the provider. After restart the Collection can preload its current rows.`,
    authority: `Project glossary, cleanup and sync run. PersistenceAdapter.runInHydrationScope exposes the supplied hydration callback's settlement to the provider.`,
    limits: `A controlled eager receiving Collection and a coordinator reconciliation notice. The provider has a row with a readable field whose first comparison can request cleanup.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.replaceCollectionSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...reconciliationCuts),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_063],
    runs: 8,
    states: reconciliationCuts,
    constructed: reconciliationCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history: ReconciliationHistory) => ({ ...history, cut }),
    })),
  },
  model: ({ cut, value }: ReconciliationHistory) => ({
    settlement: `fulfilled`,
    rows: [
      cut === `ordinary comparison`
        ? { id: `old`, title: `Peer ${value}` }
        : { id: `fresh`, title: `Fresh ${value}` },
    ],
  }),
  driver: async ({ cut, value }: ReconciliationHistory, observe) => {
    const adapter = createRecordingAdapter([
      { id: `old`, title: `Old ${value}` },
    ])
    const coordinator = createCoordinatorHarness()
    const settled = createEventGate()
    let watching = false
    let settlement: string | undefined
    let cleanup: Promise<void> | undefined
    adapter.runInHydrationScope = async (task) => {
      if (!watching) return task(adapter)
      try {
        const result = await task(adapter)
        settlement = `fulfilled`
        return result
      } catch (error) {
        settlement = String(error)
        throw error
      } finally {
        settled.resolve()
      }
    }
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `reconciliation-scope-settlement-${value}`,
        getKey: (row) => row.id,
        sync: { sync: ({ markReady }) => markReady() },
        persistence: { adapter, coordinator },
      }),
    )
    try {
      await collection.preload()
      if (!collection.has(`old`)) throw new Error(`Old row was not preloaded`)
      adapter.rows.set(`old`, {
        id: `old`,
        get title() {
          if (cut === `cleanup during row comparison`)
            cleanup ??= collection.cleanup()
          return `Peer ${value}`
        },
      })
      watching = true
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: 1,
          latestRowVersion: 1,
          txId: `reconciliation`,
          requiresFullReload: true,
          reconciliationReload: true,
        },
        undefined,
        collection.id,
      )
      await atPersistedOracleCheckpoint(
        settled.promise,
        `provider scope settled`,
      )
      watching = false
      if (cut === `cleanup during row comparison`) {
        if (!cleanup) throw new Error(`Row comparison did not request cleanup`)
        await cleanup
        adapter.rows.clear()
        adapter.rows.set(`fresh`, { id: `fresh`, title: `Fresh ${value}` })
        await atPersistedOracleCheckpoint(collection.preload(), `fresh preload`)
      }
      observe(`scope settlement`, {
        settlement,
        rows: [...collection.base.values()].map(({ id, title }) => ({
          id,
          title,
        })),
      })
      observe(`reached`, cut)
    } finally {
      await collection.cleanup()
    }
  },
  check: (_plan, trace, expected) =>
    differs(
      `scope settlement`,
      reconciliationLaw,
      trace.find((entry) => entry.checkpoint === `scope settlement`)?.value,
      expected,
    ) ?? pass,
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reached` ? [value as string] : [],
    ),
})
