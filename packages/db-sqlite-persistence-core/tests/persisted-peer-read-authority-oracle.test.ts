/**
 * The cases vary what a peer read can claim during a hold, after a reset,
 * and across a sync run's cleanup. They use controlled storage and peer
 * notices, then compare the real Collection's exposed base and source
 * metadata. The models describe which write the consumer receives.
 */
import { fc } from '@fast-check/vitest'
import {
  DbClient,
  IR,
  collectionOptions,
  createCollection,
  whenSyncAccepted,
} from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { resolvePersistedStorageTarget } from '../src/persisted'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  atPersistedOracleCheckpoint,
  createCoordinatorHarness,
  createEventGate,
  createFailStopCoordinatorHarness,
  createRecordingAdapter,
  flushAsyncWork,
} from './persisted-support'
import type { Observation } from '../../db/tests/oracle-property'
import type { Todo, TodoSyncParams } from './persisted-support'

const heldBoundedLaw = `a seed leaves an accepted durable row and its metadata authoritative`
const heldReadPaths = [
  `bounded read after unknown writes`,
  `reset read`,
] as const
type HeldRead = { path: (typeof heldReadPaths)[number]; value: number }
oracleProperty<HeldRead, unknown>({
  id: `persistence.bounded-read-source-authority-during-hold`,
  law: {
    statement: `A bounded cache read or reset can accept an unseen source row and its metadata. A later seed cannot replace either object. A held bounded read establishes authority before publication, and a reset supplies authority for its new rows.`,
    authority: `Sync metadata session decisions D4, D15, and D18.`,
    limits: `On-demand controlled storage with a previously unseen source row and an unrelated pending local insert.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.applyRowsToCollection`,
    `src/persisted.ts#PersistedCollectionRuntime.resolveStoredRow`,
  ],
  histories: {
    arbitrary: fc.record({
      path: fc.constantFrom(...heldReadPaths),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_057],
    runs: 8,
    states: heldReadPaths,
    constructed: heldReadPaths.map((path) => ({
      name: path,
      enters: [path],
      build: (history: HeldRead) => ({ ...history, path }),
    })),
  },
  model: ({ value }) => ({
    row: { id: `peer`, title: `Durable ${value}` },
    metadata: { revision: value },
  }),
  driver: async ({ path, value }, observe) => {
    const reset = path === `reset read`
    const adapter = createRecordingAdapter()
    const coordinator = createCoordinatorHarness()
    const unblock = createEventGate()
    const loadedTarget = createEventGate()
    const load = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = async (...args) => {
      const rows = await load(...args)
      if (rows.some(({ key }) => key === `peer`)) loadedTarget.resolve()
      return rows
    }
    const client = new DbClient()
    const row = { id: `peer`, title: `Durable ${value}` }
    let source!: TodoSyncParams
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Todo, string>({
          id: `bounded-read-authority-during-hold`,
          syncMode: `on-demand`,
          getKey: (item) => item.id,
          sync: {
            sync: (controls) => {
              source = controls
              controls.markReady()
              return { loadSubset: () => true }
            },
          },
          onInsert: () => unblock.promise,
          persistence: { adapter, coordinator },
        }),
      ),
    )
    try {
      collection.startSyncImmediate()
      const empty = { limit: 1 }
      await collection._sync.loadSubset(empty)
      if (!reset) {
        collection._sync.unloadSubset(empty)
        coordinator.emit(
          {
            type: `tx:committed`,
            term: 1,
            seq: 1,
            latestRowVersion: 1,
            txId: `unknown`,
            requiresFullReload: true,
          },
          undefined,
          collection.id,
        )
        source.begin()
        await whenSyncAccepted(source.commit())
      }
      const held = reset
        ? undefined
        : collection.insert({ id: `held`, title: `Unrelated pending write` })
      adapter.rows.set(row.id, row)
      adapter.rowMetadata.set(row.id, { revision: value })
      let reading: Promise<void> | undefined
      if (reset)
        coordinator.emit(
          { type: `collection:reset`, schemaVersion: 2, resetEpoch: 1 },
          undefined,
          collection.id,
        )
      else {
        reading = Promise.resolve(
          collection._sync.loadSubset({ limit: 2 }),
        ).then(() => {})
        void reading.catch(() => {})
      }
      await atPersistedOracleCheckpoint(
        loadedTarget.promise,
        `durable row read`,
      )
      await flushAsyncWork()
      if (
        collection.base.has(row.id) !== reset ||
        source.metadata?.row.get(row.id) === undefined
      )
        throw new Error(`the read did not reach its acceptance checkpoint`)
      observe(`held acceptance`, path)
      client.hydrate({
        collections: [
          {
            collectionId: collection.id,
            rows: [
              {
                key: row.id,
                value: { ...row, title: `Later seed` },
                metadata: { seed: value },
              },
            ],
          },
        ],
      })
      unblock.resolve()
      await held?.when(`settled`)
      await reading
      observe(`base after release`, {
        row: collection.base.get(row.id),
        metadata: source.metadata.row.get(row.id),
      })
    } finally {
      unblock.resolve()
      await client.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `held acceptance` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `base after release`,
      heldBoundedLaw,
      trace.find(({ checkpoint }) => checkpoint === `base after release`)
        ?.value,
      expected,
    ) ?? pass,
})

const gapOverHeldRowLaw = `a gap snapshot judges accepted rows still held from consumers`
oracleProperty<number, unknown>({
  id: `persistence.gap-snapshot-validates-held-row`,
  law: {
    statement: `A gap snapshot supplies its latest durable row even if that row equals the exposed base and a different accepted source row is waiting to publish.`,
    authority: `Sync metadata session decision D15 and the accepted and applied sync receipt contract.`,
    limits: `An on-demand controlled receiver with one held source update and one complete pull response that requires a durable reload.`,
  },
  owns: [`src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`],
  histories: {
    arbitrary: fc.integer({ min: 1, max: 100 }),
    fixedSeeds: [2_220_058],
    runs: 8,
    states: [`durable snapshot matches the older public row`],
    constructed: [
      {
        name: `durable snapshot matches the older public row`,
        enters: [`durable snapshot matches the older public row`],
        build: (rank: number) => rank,
      },
    ],
  },
  model: (rank) => ({ id: `peer`, title: `Durable ${rank}` }),
  driver: async (rank, observe) => {
    const row = { id: `peer`, title: `Durable ${rank}` }
    const adapter = createRecordingAdapter([row])
    const coordinator = createCoordinatorHarness()
    const persist = coordinator.requestApplyCommittedTx
    coordinator.requestApplyCommittedTx = async (id, tx, scoped) => {
      await (scoped ?? adapter).applyCommittedTx(
        { kind: `eager`, collectionId: id },
        tx,
      )
      return persist(id, tx, scoped)
    }
    const unblock = createEventGate()
    const reloaded = createEventGate()
    let readPeer = false
    const load = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = async (...args) => {
      const rows = await load(...args)
      if (readPeer) reloaded.resolve()
      return rows
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `gap-over-held-row-${rank}`,
        syncMode: `on-demand`,
        getKey: (item) => item.id,
        sync: {
          sync: (controls) => {
            source = controls
            controls.markReady()
            return { loadSubset: () => true }
          },
        },
        onInsert: () => unblock.promise,
        persistence: { adapter, coordinator },
      }),
    )
    try {
      collection.startSyncImmediate()
      await collection._sync.loadSubset({ limit: 3 })
      const held = collection.insert({
        id: `held`,
        title: `Unrelated pending write`,
      })
      source.begin()
      source.write({
        type: `update`,
        value: { ...row, title: `Held source edit` },
      })
      await whenSyncAccepted(source.commit())
      if (
        collection.base.get(row.id)?.title !== row.title ||
        adapter.rows.get(row.id)?.title !== `Held source edit`
      )
        throw new Error(
          `the local update was not held after durable acceptance`,
        )
      adapter.rows.set(row.id, row)
      coordinator.setPullSinceResponse({
        type: `rpc:pullSince:res`,
        rpcId: `known-gap`,
        ok: true,
        latestTerm: 2,
        latestSeq: 2,
        latestRowVersion: 3,
        requiresFullReload: true,
      })
      readPeer = true
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 2,
          seq: 2,
          latestRowVersion: 3,
          txId: `end-gap`,
          requiresFullReload: true,
        },
        undefined,
        collection.id,
      )
      await atPersistedOracleCheckpoint(reloaded.promise, `full replay read`)
      await flushAsyncWork()
      observe(`held replay route`, true)
      unblock.resolve()
      await held.when(`settled`)
      source.begin()
      await whenSyncAccepted(source.commit())
      observe(`final exposed row`, collection.base.get(row.id))
    } finally {
      unblock.resolve()
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.some(({ checkpoint }) => checkpoint === `held replay route`)
      ? [`durable snapshot matches the older public row`]
      : [],
  check: (_, trace, expected) =>
    differs(
      `final exposed row`,
      gapOverHeldRowLaw,
      trace.find(({ checkpoint }) => checkpoint === `final exposed row`)?.value,
      expected,
    ) ?? pass,
})

const heldDeleteMetadataLaw = `a known reload keeps a metadata clear behind a held delete`
oracleProperty<number, unknown>({
  id: `persistence.known-reload-after-held-delete`,
  law: {
    statement: `An ordinary peer reread keeps local metadata authority when a held source delete has removed the accepted row but consumers still see its old value. An unrelated notice does not name metadata for that row.`,
    authority: `Sync metadata session decisions D9, D15, and D18 and accepted source receipts.`,
    limits: `One on-demand controlled receiver with a held delete and a targeted notice for an unrelated public key.`,
  },
  owns: [`src/persisted.ts#PersistedCollectionRuntime.resolveStoredRow`],
  histories: {
    arbitrary: fc.integer({ min: 1, max: 100 }),
    fixedSeeds: [2_220_059],
    runs: 8,
    states: [`accepted delete still held`],
    constructed: [
      {
        name: `accepted delete still held`,
        enters: [`accepted delete still held`],
        build: (rank: number) => rank,
      },
    ],
  },
  model: (rank) => ({
    row: { id: `peer`, title: `Later durable row ${rank}` },
    metadata: undefined,
  }),
  driver: async (rank, observe) => {
    const row = { id: `peer`, title: `Older row ${rank}` }
    const signal = { id: `signal`, title: `Other public row` }
    const adapter = createRecordingAdapter([row, signal])
    adapter.rowMetadata.set(row.id, { previous: rank })
    const coordinator = createCoordinatorHarness()
    const persist = coordinator.requestApplyCommittedTx
    coordinator.requestApplyCommittedTx = async (id, tx, scoped) => {
      await (scoped ?? adapter).applyCommittedTx(
        { kind: `eager`, collectionId: id },
        tx,
      )
      return persist(id, tx, scoped)
    }
    const unblock = createEventGate()
    const reloaded = createEventGate()
    let shouldReload = false
    const load = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = async (...args) => {
      const rows = await load(...args)
      if (shouldReload) reloaded.resolve()
      return rows
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `held-delete-metadata-${rank}`,
        syncMode: `on-demand`,
        getKey: (item) => item.id,
        sync: {
          sync: (controls) => {
            source = controls
            controls.markReady()
            return { loadSubset: () => true }
          },
        },
        onInsert: () => unblock.promise,
        persistence: { adapter, coordinator },
      }),
    )
    try {
      collection.startSyncImmediate()
      await collection._sync.loadSubset({ limit: 5 })
      const hold = collection.insert({
        id: `hold`,
        title: `Unrelated local write`,
      })
      source.begin()
      source.write({ type: `delete`, key: row.id })
      await whenSyncAccepted(source.commit())
      if (!collection.base.has(row.id) || adapter.rows.has(row.id))
        throw new Error(`the durable delete did not remain held from readers`)
      adapter.rows.set(row.id, {
        id: row.id,
        title: `Later durable row ${rank}`,
      })
      adapter.rowMetadata.set(row.id, { cached: rank })
      const changed = { ...signal, title: `New value for the other row` }
      adapter.rows.set(signal.id, changed)
      const txn = adapter.applyCommittedTxCalls.at(-1)!.tx
      shouldReload = true
      coordinator.emit(
        {
          type: `tx:committed`,
          term: txn.term,
          seq: txn.seq + 1,
          latestRowVersion: txn.rowVersion + 1,
          txId: `unrelated`,
          requiresFullReload: false,
          changedRows: [{ key: changed.id, value: changed }],
          deletedKeys: [],
          rowMetadataMutations: [],
        },
        undefined,
        collection.id,
      )
      await atPersistedOracleCheckpoint(
        reloaded.promise,
        `targeted notice reread`,
      )
      await flushAsyncWork()
      observe(`held delete route`, true)
      unblock.resolve()
      await hold.when(`settled`)
      source.begin()
      await whenSyncAccepted(source.commit())
      observe(`source result`, {
        row: collection.base.get(row.id),
        metadata: source.metadata?.row.get(row.id),
      })
    } finally {
      unblock.resolve()
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.some(({ checkpoint }) => checkpoint === `held delete route`)
      ? [`accepted delete still held`]
      : [],
  check: (_, trace, expected) =>
    differs(
      `source result`,
      heldDeleteMetadataLaw,
      trace.find(({ checkpoint }) => checkpoint === `source result`)?.value,
      expected,
    ) ?? pass,
})

/**
 * A full notice requires a durable read. After a sequence gap, a keys-only
 * reply requires that read and a detailed reply supplies named row changes
 * and deletes. Compare the public row after a following empty source commit
 * has crossed the apply queue, even if the expected publication never came.
 */
const peerReplayRoutes = [
  `full notice`,
  `keys-only reply`,
  `detailed row change`,
  `detailed row deletion`,
] as const
type PeerReplay = {
  route: (typeof peerReplayRoutes)[number]
  value: number
}
const peerReplayLaw = `a receiving Collection publishes the peer's row outcome`
const peerReplayReachLaw = `the expected peer recovery route ran`
const peerReplayCut = `row after the peer notice has drained`
const peerReplayRow = (value: number): Todo => ({
  id: `target`,
  title: `peer ${value}`,
})
oracleProperty<PeerReplay, { row: Todo | undefined; pulls: number }>({
  id: `persistence.peer-replay-publishes-row-outcome`,
  law: {
    statement: `After a full notice or a gap reply drains, the receiving Collection shows the changed peer row or its deletion.`,
    authority: `Sync metadata session decisions D11 and D15, and the public Collection.base view.`,
    limits: `One eager Collection, controlled coordinator and storage, one cached row. A full notice is contiguous; the keys-only and detailed replies recover a two-position gap.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromCommittedTxUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      route: fc.constantFrom(...peerReplayRoutes),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_069],
    runs: 8,
    states: peerReplayRoutes,
    constructed: peerReplayRoutes.map((route) => ({
      name: route,
      enters: [route],
      build: (history) => ({ ...history, route }),
    })),
  },
  // The peer is the only writer. Its change replaces the cached row; its
  // deletion removes it. Source acceptance is only a barrier for observation.
  model: ({ route, value }) => ({
    row: route === `detailed row deletion` ? undefined : peerReplayRow(value),
    pulls: route === `full notice` ? 0 : 1,
  }),
  driver: async ({ route, value }, observe) => {
    const initial = peerReplayRow(0)
    const adapter = createRecordingAdapter([initial])
    const coordinator = createCoordinatorHarness()
    const full = route === `full notice`
    const deletion = route === `detailed row deletion`
    const detailed = route.startsWith(`detailed`)
    let version = 0
    const resume = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => ({
      ...(await resume(...args)),
      latestTerm: 1,
      latestSeq: version,
      latestRowVersion: version,
    })
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `peer-replay-outcome-${value}`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    try {
      await collection.preload()
      if (!collection.base.has(initial.id))
        throw new Error(`the peer recovery fixture has no cached row`)
      const updated = peerReplayRow(value)
      if (deletion) adapter.rows.delete(initial.id)
      else adapter.rows.set(updated.id, updated)
      version = full ? 1 : 2
      const changedRows = deletion ? [] : [{ key: updated.id, value: updated }]
      const deletedKeys = deletion ? [initial.id] : []
      if (!full) {
        adapter.collectionMetadata.set(`cursor`, value)
        coordinator.setPullSinceResponse({
          type: `rpc:pullSince:res`,
          rpcId: `recover-peer`,
          ok: true,
          latestTerm: 1,
          latestSeq: version,
          latestRowVersion: version,
          requiresFullReload: false,
          changedKeys: changedRows.map(({ key }) => key),
          deletedKeys,
          deltas: detailed
            ? [
                {
                  txId: `peer-cursor`,
                  latestRowVersion: 1,
                  changedRows: [],
                  deletedKeys: [],
                  rowMetadataMutations: [],
                  collectionMetadataMutations: [
                    { type: `set`, key: `cursor`, value },
                  ],
                },
                {
                  txId: `peer-edit`,
                  latestRowVersion: version,
                  changedRows,
                  deletedKeys,
                  rowMetadataMutations: [],
                  collectionMetadataMutations: [],
                },
              ]
            : undefined,
        })
      }
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: version,
          latestRowVersion: version,
          txId: `peer-edit`,
          ...(full
            ? { requiresFullReload: true }
            : { requiresFullReload: false, changedRows, deletedKeys }),
        },
        undefined,
        collection.id,
      )
      let receipt = `accepted`
      try {
        source.begin()
        await whenSyncAccepted(source.commit())
      } catch (error) {
        receipt = error instanceof Error ? error.name : String(error)
      }
      observe(peerReplayCut, { row: collection.base.get(initial.id), receipt })
      observe(`peer pull attempts`, coordinator.pullSinceCalls)
    } finally {
      await collection.cleanup()
    }
  },
  check: (_history, trace, expected) =>
    differs(
      peerReplayCut,
      peerReplayLaw,
      trace.find(({ checkpoint }) => checkpoint === peerReplayCut)?.value,
      { row: expected.row, receipt: `accepted` },
    ) ??
    differs(
      `peer pull attempts`,
      peerReplayReachLaw,
      trace.find(({ checkpoint }) => checkpoint === `peer pull attempts`)
        ?.value,
      expected.pulls,
    ) ??
    pass,
  reached: ({ route }, trace) =>
    trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `peer pull attempts` &&
        value === (route === `full notice` ? 0 : 1),
    )
      ? [route]
      : [],
  calibrations: [
    ...peerReplayRoutes.map((route) => ({
      name: `${route} omits its route evidence`,
      history: { constructed: route },
      law: peerReplayReachLaw,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `peer pull attempts`),
    })),
    {
      name: `the receiver keeps the cached row after replay`,
      history: { constructed: `detailed row change` },
      law: peerReplayLaw,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === peerReplayCut
            ? {
                ...entry,
                value: { row: peerReplayRow(0), receipt: `accepted` },
              }
            : entry,
        ),
    },
  ],
})

// An unmounted receiver does not see the database reset. The next run
// starts on the replacement epoch, where row versions start over. Delayed
// replay of the earlier epoch cannot hide a current commit from this run.
const oldReplayStates = [
  `detailed replay admitted after cleanup`,
  `fallback reload admitted after cleanup`,
  `detailed response arrives after cleanup`,
] as const
type OldReplay = {
  timing: (typeof oldReplayStates)[number]
  version: number
}
const oldReplayLaw = `an old replay cannot publish in the replacement sync run`
oracleProperty<OldReplay, Array<string | undefined>>({
  id: `persistence.restarted-receiver-accepts-current-notice`,
  law: {
    statement: `An old replay still waiting to enter storage cannot restore retired metadata or prevent the restarted Collection from accepting a commit from the replacement storage epoch.`,
    authority: `The collection reset contract and sync-run invalidation (project glossary).`,
    limits: `Controlled coordinator and storage with an eager receiving Collection. The old reply is available before scope admission, or the pull rejects and uses the durable fallback.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      timing: fc.constantFrom(...oldReplayStates),
      version: fc.integer({ min: 4, max: 30 }),
    }),
    fixedSeeds: [2_220_054],
    runs: 8,
    states: oldReplayStates,
    constructed: oldReplayStates.map((timing) => ({
      name: timing,
      enters: [timing],
      build: (history: OldReplay) => ({ ...history, timing }),
    })),
  },
  model: ({ timing }) =>
    timing === `detailed response arrives after cleanup`
      ? [`current`, `peer metadata`, undefined]
      : [`current`, undefined],
  driver: async ({ timing, version }, observe) => {
    const adapter = createRecordingAdapter([{ id: `old`, title: `old epoch` }])
    const coordinator = createCoordinatorHarness()
    const admitted = createEventGate()
    const release = createEventGate()
    let waitForOldScope = false
    const lateResponse = timing === `detailed response arrives after cleanup`
    const oldVersion = lateResponse ? 1 : version - 2
    let position = {
      latestTerm: 1,
      latestSeq: oldVersion,
      latestRowVersion: oldVersion,
      resetEpoch: 0,
    }
    const originalRead = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => ({
      ...(await originalRead(...args)),
      ...position,
    })
    adapter.runInHydrationScope = async (task) => {
      if (waitForOldScope) {
        waitForOldScope = false
        admitted.resolve()
        await release.promise
      }
      return task(adapter)
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `restarted-receiving-${version}`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const drain = async () => {
      source.begin()
      await whenSyncAccepted(source.commit())
    }
    const emit = (
      term: number,
      seq: number,
      rowVersion: number,
      row: Todo,
      metadata = false,
    ) =>
      coordinator.emit(
        {
          type: `tx:committed`,
          term,
          seq,
          txId: row.id,
          latestRowVersion: rowVersion,
          requiresFullReload: false,
          changedRows: metadata ? [] : [{ key: row.id, value: row }],
          deletedKeys: [],
          rowMetadataMutations: metadata
            ? [{ type: `set`, key: `undemanded`, value: `peer metadata` }]
            : [],
        },
        undefined,
        collection.id,
      )
    try {
      await collection.preload()
      if (!collection.has(`old`)) throw new Error(`old epoch did not load`)
      const originalPull = coordinator.pullSince!
      const retired = { id: `retired`, title: `retired epoch` }
      if (timing === `fallback reload admitted after cleanup`)
        coordinator.pullSince = () =>
          Promise.reject(new Error(`old leader closed`))
      else
        coordinator.setPullSinceResponse({
          type: `rpc:pullSince:res`,
          rpcId: `old-pull`,
          ok: true,
          latestTerm: 1,
          latestSeq: version,
          latestRowVersion: version,
          requiresFullReload: false,
          changedKeys: [retired.id],
          deletedKeys: [],
          deltas: [
            {
              txId: retired.id,
              latestRowVersion: version,
              changedRows: [{ key: retired.id, value: retired }],
              deletedKeys: [],
              rowMetadataMutations: [
                { type: `set`, key: `retired-only`, value: `old metadata` },
              ],
              collectionMetadataMutations: [],
            },
          ],
        })
      if (lateResponse) {
        coordinator.pullSince = async (...args) => {
          const received = await originalPull(...args)
          admitted.resolve()
          await release.promise
          return received
        }
      } else waitForOldScope = true
      emit(1, version, version, retired)
      await atPersistedOracleCheckpoint(admitted.promise, `old hydration scope`)
      await collection.cleanup()
      adapter.rows.clear()
      position = {
        latestTerm: 2,
        latestSeq: 0,
        latestRowVersion: 0,
        resetEpoch: 1,
      }
      coordinator.pullSince = originalPull
      collection.startSyncImmediate()
      release.resolve()
      await collection.preload()
      await drain()
      const current = { id: `current`, title: `replacement epoch` }
      adapter.rows.set(current.id, current)
      const currentVersion = lateResponse ? 2 : 1
      position = {
        ...position,
        latestSeq: currentVersion,
        latestRowVersion: currentVersion,
      }
      if (lateResponse) {
        adapter.rowMetadata.set(`undemanded`, `peer metadata`)
        coordinator.setPullSinceResponse({
          type: `rpc:pullSince:res`,
          rpcId: `current-pull`,
          ok: false,
          error: `new leader cannot replay the notice`,
        })
      } else
        coordinator.setPullSinceResponse({
          type: `rpc:pullSince:res`,
          rpcId: `current-pull`,
          ok: true,
          latestTerm: 2,
          latestSeq: 1,
          latestRowVersion: 1,
          requiresFullReload: true,
        })
      emit(2, currentVersion, currentVersion, current, lateResponse)
      await drain()
      observe(`live rows after current notice`, [
        ...[...collection.keys()].sort(),
        ...(lateResponse ? [source.metadata?.row.get(`undemanded`)] : []),
        source.metadata?.row.get(`retired-only`),
      ])
      observe(`retired replay timing`, timing)
    } finally {
      release.resolve()
      await collection.cleanup()
    }
  },
  check: (_plan, trace, expected) =>
    differs(
      `live rows after current notice`,
      oldReplayLaw,
      trace.find(
        (entry) => entry.checkpoint === `live rows after current notice`,
      )?.value,
      expected,
    ) ?? pass,
  reached: (_history, trace) =>
    trace.flatMap((entry) =>
      entry.checkpoint === `retired replay timing`
        ? [entry.value as string]
        : [],
    ),
})

const newerMetadataLaw = `a covered key takes the metadata from its later durable read`
const rereadDemands = [`active demand`, `retired demand`] as const
const rereadNotices = [
  `explicit metadata`,
  `legacy row`,
  `row deletion`,
] as const
type RereadMetadata = {
  demand: (typeof rereadDemands)[number]
  notice: (typeof rereadNotices)[number]
  rank: number
}
const rereadState = ({ demand, notice }: Omit<RereadMetadata, `rank`>) =>
  notice === `explicit metadata` ? demand : `${demand}, ${notice}`
const rereadCases = rereadDemands.flatMap((demand) =>
  rereadNotices.map((notice) => ({ demand, notice })),
)
oracleProperty<RereadMetadata, unknown>({
  id: `persistence.covered-metadata-from-newer-read`,
  law: {
    statement: `When an older named notice forces a row reread, any metadata that reread supplies comes from the newer durable write. The older notice cannot overwrite it.`,
    authority: `Sync metadata session decisions D15 and D18.`,
    limits: `Two durable writes to one row, an older notice, and active or retired on-demand validation over a controlled adapter. A legacy row notice omits the row metadata field. A delete notice rereads because it also changes another row.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.applyStoredRow`,
    `src/persisted.ts#PersistedCollectionRuntime.noteNamedPeerWrites`,
  ],
  histories: {
    arbitrary: fc.record({
      demand: fc.constantFrom(...rereadDemands),
      notice: fc.constantFrom(...rereadNotices),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_060],
    runs: 8,
    states: rereadCases.map(rereadState),
    constructed: rereadCases.map((scenario) => ({
      name: rereadState(scenario),
      enters: [rereadState(scenario)],
      build: (history: RereadMetadata) => ({ ...history, ...scenario }),
    })),
  },
  model: ({ rank }) => ({
    status: `ready`,
    receipt: `accepted`,
    row: { id: `row`, title: `New durable row ${rank}` },
    metadata: { revision: rank + 1 },
  }),
  driver: async ({ demand, notice, rank }, observe) => {
    const id = `row`
    const deleting = notice === `row deletion`
    const signal = { id: `signal`, title: `The other row changed` }
    const adapter = createRecordingAdapter([
      { id, title: `Initial row` },
      ...(deleting ? [{ ...signal, title: `Initial other row` }] : []),
    ])
    const coordinator = createCoordinatorHarness()
    const acknowledge = coordinator.requestApplyCommittedTx
    let localVersion = 0
    coordinator.requestApplyCommittedTx = async (collectionId, tx, scoped) => {
      await (scoped ?? adapter).applyCommittedTx(
        { kind: `eager`, collectionId },
        tx,
      )
      localVersion = tx.rowVersion
      return acknowledge(collectionId, tx, scoped)
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `covered-metadata-${rank}`,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    try {
      collection.startSyncImmediate()
      const subset = { limit: 2 }
      await collection._sync.loadSubset(subset)
      if (demand === `retired demand`) collection._sync.unloadSubset(subset)

      if (notice !== `explicit metadata`) {
        // A previously written value has source authority. A peer deletion or
        // legacy write ends that value's hold on the later durable read.
        source.begin()
        source.metadata!.row.set(id, { local: rank })
        await source.commit()
        if (source.metadata?.row.get(id) === undefined || localVersion === 0)
          throw new Error(`The source metadata write did not settle`)
      }
      const older = { id, title: `Earlier row ${rank}` }
      const newer = { id, title: `New durable row ${rank}` }
      const target = { kind: `eager` as const, collectionId: collection.id }
      for (const [index, row] of [older, newer].entries()) {
        const olderDelete = deleting && index === 0
        await adapter.applyCommittedTx(target, {
          txId: row.title,
          term: 1,
          seq: localVersion + index + 1,
          rowVersion: localVersion + index + 1,
          mutations: olderDelete
            ? [
                {
                  type: `delete`,
                  key: id,
                  value: { id, title: `Initial row` },
                },
                { type: `update`, key: signal.id, value: signal },
              ]
            : [{ type: `insert`, key: id, value: row }],
          rowMetadataMutations: olderDelete
            ? []
            : [{ type: `set`, key: id, value: { revision: rank + index } }],
        })
      }

      const reads =
        adapter.loadSubsetCalls.length + adapter.loadResumeSnapshotCalls.length
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: localVersion + 1,
          latestRowVersion: localVersion + 1,
          txId: older.title,
          requiresFullReload: false,
          changedRows: deleting
            ? [{ key: signal.id, value: signal }]
            : [{ key: id, value: older }],
          deletedKeys: deleting ? [id] : [],
          ...(notice !== `legacy row`
            ? {
                rowMetadataMutations: deleting
                  ? []
                  : [{ type: `set`, key: id, value: { revision: rank } }],
              }
            : {}),
        },
        undefined,
        collection.id,
      )
      let receipt = `accepted`
      try {
        source.begin()
        await whenSyncAccepted(source.commit())
      } catch {
        receipt = `rejected`
      }
      if (
        adapter.loadSubsetCalls.length +
          adapter.loadResumeSnapshotCalls.length >
        reads
      )
        observe(`reread demand`, rereadState({ demand, notice }))
      observe(`exposed row and metadata`, {
        status: collection.status,
        receipt,
        row: collection.base.get(id),
        metadata: source.metadata?.row.get(id),
      })
    } finally {
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reread demand` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `exposed row and metadata`,
      newerMetadataLaw,
      trace.find(({ checkpoint }) => checkpoint === `exposed row and metadata`)
        ?.value,
      expected,
    ) ?? pass,
})

// Starting a cache rotation withdraws authority from a reply that is still
// in flight. The retired provider may reject new work even while the live
// Collection waits for the rotation to acquire its apply turn.
const rotationReplyKinds = [
  `detailed reply`,
  `full reply`,
  `rejected reply`,
] as const
type RotationReply = {
  kind: (typeof rotationReplyKinds)[number]
  rank: number
}
const rotationReplyLaw = `a retired cache reply cannot fail the live Collection`

oracleProperty<RotationReply, unknown>({
  id: `persistence.gap-reply-during-cache-rotation`,
  law: {
    statement: `After scoped recovery starts, a reply for the retired cache claim leaves the Collection usable and lets the new cache claim take effect.`,
    authority: `Persisted cache claim and sync run invalidation in the project glossary, and the cache rotation contract in the oracle coverage map.`,
    limits: `One managed on-demand Collection with a controlled coordinator and storage. Retired storage rejects a new hydration scope. The provider supplies no further remote rows during rotation.`,
  },
  owns: [`src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`],
  histories: {
    arbitrary: fc.record({
      kind: fc.constantFrom(...rotationReplyKinds),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_061],
    runs: 8,
    states: rotationReplyKinds,
    constructed: rotationReplyKinds.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (history: RotationReply) => ({ ...history, kind }),
    })),
  },
  model: ({ rank }) => ({
    recovery: `fulfilled`,
    receipt: `accepted`,
    status: `ready`,
    keys: [`live-${rank}`],
  }),
  driver: async ({ kind, rank }, observe) => {
    const adapter = createRecordingAdapter()
    const oldStorage = `old-cache-${rank}`
    const newStorage = `new-cache-${rank}`
    const coordinator = createFailStopCoordinatorHarness(oldStorage)
    const waiting = createEventGate()
    const releaseReply = createEventGate()
    const retired = { id: `retired-${rank}`, title: `Retired durable row` }
    let storageId = oldStorage
    let rotating = false
    const claim = () => ({
      storageCollectionId: storageId,
      claimId: storageId,
      expiresAtMs: Date.now() + 60_000,
    })
    adapter.claimCacheGeneration = () => Promise.resolve(claim())
    adapter.renewCacheGenerationClaim = () =>
      Promise.resolve(claim().expiresAtMs)
    adapter.releaseCacheGenerationClaim = () => Promise.resolve()
    adapter.rotateCacheGeneration = () => {
      storageId = newStorage
      return Promise.resolve(claim())
    }
    adapter.runInHydrationScope = async (task) => {
      if (rotating && storageId === oldStorage)
        throw new Error(`storage retired the old cache claim`)
      return task(adapter)
    }
    coordinator.pullSince = async () => {
      waiting.resolve()
      await releaseReply.promise
      if (kind === `rejected reply`) throw new Error(`retired leader`)
      const reply = {
        type: `rpc:pullSince:res` as const,
        rpcId: `held-reply`,
        ok: true as const,
        latestTerm: 1,
        latestSeq: 2,
        latestRowVersion: 2,
      }
      if (kind === `full reply`) return { ...reply, requiresFullReload: true }
      return {
        ...reply,
        requiresFullReload: false,
        changedKeys: [retired.id],
        deletedKeys: [],
        deltas: [
          {
            txId: `retired-delta`,
            latestRowVersion: 2,
            changedRows: [{ key: retired.id, value: retired }],
            deletedKeys: [],
            rowMetadataMutations: [],
            collectionMetadataMutations: [],
          },
        ],
      }
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `cache-rotation-gap-${rank}`,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
            return {
              loadSubset: () => true,
              restartAfterScopedRecovery: () => {},
            }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    try {
      await collection.stateWhenReady()
      await collection._sync.loadSubset({})
      coordinator.emit({
        type: `tx:committed`,
        term: 1,
        seq: 2,
        latestRowVersion: 2,
        txId: `gap-trigger`,
        requiresFullReload: false,
        changedRows: [],
        deletedKeys: [],
      })
      await atPersistedOracleCheckpoint(
        waiting.promise,
        `old cache reply is held`,
      )
      const start = source.metadata?.persistence?.startScopedRecovery
      if (!start) throw new Error(`source has no scoped recovery control`)
      rotating = true
      const recovery = Promise.resolve(start()).then(
        () => `fulfilled`,
        () => `rejected`,
      )
      releaseReply.resolve()
      const recovered = await atPersistedOracleCheckpoint(
        recovery,
        `cache rotation receipt`,
      )
      const receipt = await Promise.resolve()
        .then(async () => {
          source.begin()
          source.write({
            type: `insert`,
            value: { id: `live-${rank}`, title: `Live row` },
          })
          await whenSyncAccepted(source.commit())
          return `accepted`
        })
        .catch(() => `rejected`)
      observe(`reply during scoped recovery`, kind)
      observe(`live source after rotation`, {
        recovery: recovered,
        receipt,
        status: collection.status,
        keys: [...collection.base.keys()],
      })
    } finally {
      releaseReply.resolve()
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reply during scoped recovery` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `live source after rotation`,
      rotationReplyLaw,
      trace.find(
        ({ checkpoint }) => checkpoint === `live source after rotation`,
      )?.value,
      expected,
    ) ?? pass,
})

// Reload retires the old sync run while keeping rows and accepted writes. A
// reset in the new sync run must apply over the earlier accepted delete even
// when the consumer still sees the old seed during the hold.
const resetAfterHeldDeleteLaw = `a reset after reload does not revive a deleted seed`
const resetAfterHeldDeleteState = `an accepted seed deletion is held across reload`
oracleProperty<{ rank: number }, unknown>({
  id: `persistence.reset-after-reload-with-held-delete`,
  law: {
    statement: `A reset in a reloaded on-demand Collection publishes its durable rows and leaves an earlier accepted seed deletion effective. The following source commit can still reach acceptance.`,
    authority: `Project glossary (reload and accepted sync transaction) and sync metadata session decisions D19 and D20.`,
    limits: `Controlled storage and reset delivery with bounded demand and one unrelated optimistic hold. The reset notice arrives in the replacement sync run.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.replaceCollectionSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({ rank: fc.integer({ min: 1, max: 100 }) }),
    fixedSeeds: [2_220_064],
    runs: 8,
    states: [resetAfterHeldDeleteState],
    constructed: [
      {
        name: resetAfterHeldDeleteState,
        enters: [resetAfterHeldDeleteState],
        build: ({ rank }: { rank: number }) => ({ rank }),
      },
    ],
  },
  model: ({ rank }) => ({
    seedVisibleBeforeReset: true,
    afterReset: [{ id: `restored`, title: `Durable ${rank}` }],
    status: `ready`,
    followingReceipt: `accepted`,
  }),
  driver: async ({ rank }, observe) => {
    const adapter = createRecordingAdapter()
    const coordinator = createCoordinatorHarness()
    const unblock = createEventGate()
    const demandRead = createEventGate()
    const loadSubset = adapter.loadSubset.bind(adapter)
    let reloaded = false
    adapter.loadSubset = async (...args) => {
      const rows = await loadSubset(...args)
      if (reloaded) demandRead.resolve()
      return rows
    }
    const client = new DbClient()
    let source!: TodoSyncParams
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Todo, string>({
          id: `reset-after-reload-with-held-delete`,
          syncMode: `on-demand`,
          getKey: (row) => row.id,
          sync: {
            sync: (controls) => {
              source = controls
              controls.markReady()
              return { loadSubset: () => true }
            },
          },
          onInsert: () => unblock.promise,
          persistence: { adapter, coordinator },
        }),
      ),
    )

    try {
      collection.startSyncImmediate()
      await collection._sync.loadSubset({ limit: 1 })
      client.hydrate({
        collections: [
          {
            collectionId: collection.id,
            rows: [
              {
                key: `seed`,
                value: { id: `seed`, title: `Seed ${rank}` },
              },
            ],
          },
        ],
      })
      const hold = collection.insert({ id: `held`, title: `Unrelated write` })
      source.begin()
      source.write({ type: `delete`, key: `seed` })
      const deletion = source.commit()
      const accepted = Promise.resolve(whenSyncAccepted(deletion))
      await atPersistedOracleCheckpoint(accepted, `held delete accepted`)
      const retiredSource = source
      await atPersistedOracleCheckpoint(collection.reload(), `reload ready`)
      reloaded = source !== retiredSource

      const loading = Promise.resolve(collection._sync.loadSubset({ limit: 1 }))
      void loading.catch(() => undefined)
      await atPersistedOracleCheckpoint(
        demandRead.promise,
        `replacement demand read`,
      )
      await flushAsyncWork()
      const seedVisibleBeforeReset = collection.base.has(`seed`)
      if (seedVisibleBeforeReset) observe(`held delete across reload`, true)

      adapter.rows.set(`restored`, { id: `restored`, title: `Durable ${rank}` })
      coordinator.emit(
        { type: `collection:reset`, schemaVersion: 2, resetEpoch: 1 },
        undefined,
        collection.id,
      )
      // The source boundary waits for the peer notice ahead of this commit.
      const followingReceipt = await Promise.resolve()
        .then(async () => {
          source.begin()
          await whenSyncAccepted(source.commit())
        })
        .then(
          () => `accepted`,
          () => `rejected`,
        )
      observe(`reset after held delete`, {
        seedVisibleBeforeReset,
        afterReset: [...collection.base.values()],
        status: collection.status,
        followingReceipt,
      })
      unblock.resolve()
      await hold.when(`settled`)
      await loading
    } finally {
      unblock.resolve()
      await client.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.some(({ checkpoint }) => checkpoint === `held delete across reload`)
      ? [resetAfterHeldDeleteState]
      : [],
  check: (_, trace, expected) =>
    differs(
      `reset after held delete`,
      resetAfterHeldDeleteLaw,
      trace.find(({ checkpoint }) => checkpoint === `reset after held delete`)
        ?.value,
      expected,
    ) ?? pass,
})

// A failed subset owns no rows. The source update can recover its unseen
// fields and metadata while the sync run is current. Reload during that
// handoff instead invalidates the pending source receipt. An accepted row
// delete ends the authority of an earlier seed. After reload, recovery can
// supply an object the previous run deleted if it now exists in storage.
// An accepted source write held by optimism survives that run's retirement.
// Its metadata still wins over a later hydration seed.
const baselineHandoffLaw = `a recovery handoff belongs to its original sync run`
const baselineHandoffPaths = [
  `current recovery`,
  `reload during the recovered baseline write`,
  `reload during the partial source write`,
  `reload during recovery with another accepted source write`,
  `fresh seed after reloaded recovery handoff`,
  `recovery after deleting a bare seed in the previous run`,
  `recovery after deleting a metadata seed in the previous run`,
] as const
type BaselineHandoff = {
  path: (typeof baselineHandoffPaths)[number]
  rank: number
}
const interruptsRecoveryHandoff = (path: BaselineHandoff[`path`]) =>
  path === `reload during the recovered baseline write` ||
  path === `reload during the partial source write` ||
  path === `reload during recovery with another accepted source write` ||
  path === `fresh seed after reloaded recovery handoff`
const deletesPriorSeed = (path: BaselineHandoff[`path`]) =>
  path === `recovery after deleting a bare seed in the previous run` ||
  path === `recovery after deleting a metadata seed in the previous run`
oracleProperty<BaselineHandoff, unknown>({
  id: `persistence.failed-read-recovery-during-reload`,
  law: {
    statement: `A queued partial source update can recover its missing fields and metadata after a failed subset read. Reload during the handoff aborts the retired source receipt, preserves other accepted writes and publishes none of the aborted data. A prior run's deleted seed leaves no authority over a new cached row.`,
    authority: `Sync metadata session decisions D4, D9, D12 and D21, and project glossary (sync run invalidation and reload).`,
    limits: `One controlled durable row and a failed bounded subset read. Reload occurs before the failed read or reentrantly in the Collection's getKey callback during the handoff to core.`,
  },
  owns: [`src/persisted.ts#PersistedCollectionRuntime.seedBaselineMetadata`],
  histories: {
    arbitrary: fc.record({
      path: fc.constantFrom(...baselineHandoffPaths),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_065],
    runs: 8,
    states: baselineHandoffPaths,
    constructed: baselineHandoffPaths.map((path) => ({
      name: path,
      enters: [path],
      build: (input: BaselineHandoff) => ({ ...input, path }),
    })),
  },
  model: ({ path, rank }) => {
    const freshSeed = path === `fresh seed after reloaded recovery handoff`
    const interrupted = interruptsRecoveryHandoff(path)
    const held =
      path === `reload during recovery with another accepted source write`
    return {
      receipt: interrupted ? `AbortError` : `accepted`,
      status: `ready`,
      row: interrupted
        ? undefined
        : { id: `cached`, title: `Update ${rank}`, detail: `Durable ${rank}` },
      metadata: held ? { source: rank } : interrupted ? undefined : { rank },
      lateSeed: held
        ? {
            row: { id: `cached`, title: `Late seed ${rank}` },
            metadata: { source: rank },
          }
        : freshSeed
          ? {
              row: { id: `cached`, title: `Late seed ${rank}` },
              metadata: { seed: rank },
            }
          : undefined,
    }
  },
  driver: async ({ path, rank }, observe) => {
    const row = {
      id: `cached`,
      title: `Baseline ${rank}`,
      detail: `Durable ${rank}`,
    }
    const adapter = createRecordingAdapter([row])
    adapter.rowMetadata.set(row.id, { rank })
    const coordinator = createCoordinatorHarness()
    const acknowledge = coordinator.requestApplyCommittedTx
    coordinator.requestApplyCommittedTx = async (id, tx, scoped) => {
      await (scoped ?? adapter).applyCommittedTx(
        { kind: `eager`, collectionId: id },
        tx,
      )
      return acknowledge(id, tx, scoped)
    }
    const entered = createEventGate()
    const release = createEventGate()
    const reload = createEventGate()
    const releaseOptimistic = createEventGate()
    const freshSeed = path === `fresh seed after reloaded recovery handoff`
    const holdsAnotherCommit =
      path === `reload during recovery with another accepted source write`
    let failLoad = true
    const load = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = async (...args) => {
      if (!failLoad) return load(...args)
      entered.resolve()
      await release.promise
      throw new Error(`the subset read failed`)
    }
    let source!: TodoSyncParams
    let armed = false
    const handoff = { reached: false }
    const client = new DbClient()
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Todo, string>({
          id: `recovery-reload`,
          syncMode: `on-demand`,
          getKey: (item) => {
            if (armed) {
              handoff.reached = true
              if (
                (path === `reload during the recovered baseline write` &&
                  item.title === `Baseline ${rank}`) ||
                ((path === `reload during the partial source write` ||
                  holdsAnotherCommit ||
                  freshSeed) &&
                  item.title === `Update ${rank}`)
              ) {
                armed = false
                void collection.reload().then(reload.resolve, reload.reject)
              }
            }
            return item.id
          },
          sync: {
            sync: (controls) => {
              source = controls
              controls.markReady()
              return { loadSubset: () => true }
            },
          },
          onInsert: () => releaseOptimistic.promise,
          persistence: { adapter, coordinator },
        }),
      ),
    )
    try {
      collection.startSyncImmediate()
      if (deletesPriorSeed(path)) {
        await atPersistedOracleCheckpoint(
          collection.stateWhenReady(),
          `initial source ready`,
        )
        client.hydrate({
          collections: [
            {
              collectionId: collection.id,
              rows: [
                {
                  key: row.id,
                  value: { ...row, title: `Seed ${rank}` },
                  ...(path ===
                  `recovery after deleting a metadata seed in the previous run`
                    ? { metadata: { seed: rank } }
                    : {}),
                },
              ],
            },
          ],
        })
        if (collection.base.get(row.id)?.title !== `Seed ${rank}`)
          throw new Error(`the Collection did not accept the first seed`)
        source.begin()
        source.write({ type: `delete`, key: row.id })
        await source.commit()
        if (collection.base.has(row.id) || adapter.rows.has(row.id))
          throw new Error(`the prior source delete did not settle`)
        const previousSource = source
        await atPersistedOracleCheckpoint(
          collection.reload(),
          `reloaded source ready`,
        )
        if (source === previousSource)
          throw new Error(`the Collection did not replace its sync run`)

        // A peer can write the storage row while this receiver sees no notice.
        // The new run learns that row and metadata from the failed-read baseline.
        await adapter.applyCommittedTx(
          { kind: `eager`, collectionId: collection.id },
          {
            txId: `peer after reload`,
            term: 2,
            seq: 1,
            rowVersion: 2,
            mutations: [{ type: `insert`, key: row.id, value: row }],
            rowMetadataMutations: [
              { type: `set`, key: row.id, value: { rank } },
            ],
          },
        )
      }
      const held = holdsAnotherCommit
        ? collection.insert({ id: `optimistic`, title: `Held ${rank}` })
        : undefined
      if (held) {
        await atPersistedOracleCheckpoint(
          collection.stateWhenReady(),
          `initial source ready while optimistic write persists`,
        )
        source.begin()
        source.metadata!.row.set(row.id, { source: rank })
        await whenSyncAccepted(source.commit())
        if (
          source.metadata?.row.get(row.id) === undefined ||
          collection.base.has(row.id)
        )
          throw new Error(`the first source metadata write did not remain held`)
        adapter.rowMetadata.set(row.id, { rank })
      }
      const loading = Promise.resolve(collection._sync.loadSubset({ limit: 1 }))
      void loading.catch(() => undefined)
      await atPersistedOracleCheckpoint(
        entered.promise,
        `failed cache read started`,
      )
      const retiredSource = source
      source.begin()
      source.write({
        type: `update`,
        value: { id: `cached`, title: `Update ${rank}` },
      })
      const receipt = Promise.resolve(source.commit()).then(
        () => `accepted`,
        (error: unknown) =>
          error instanceof Error ? error.name : String(error),
      )
      armed = true
      release.resolve()
      const outcome = await atPersistedOracleCheckpoint(
        receipt,
        `source receipt settled`,
      )
      if (interruptsRecoveryHandoff(path))
        await atPersistedOracleCheckpoint(
          reload.promise,
          `replacement source ready`,
        )
      if (
        handoff.reached &&
        (!interruptsRecoveryHandoff(path) || source !== retiredSource)
      )
        observe(`recovery handoff path`, path)
      const afterRead = {
        receipt: outcome,
        status: collection.status,
        row: collection.base.get(row.id),
        metadata: source.metadata?.row.get(row.id),
      }
      let lateSeed: { row: Todo | undefined; metadata: unknown } | undefined
      if (held || freshSeed) {
        client.hydrate({
          collections: [
            {
              collectionId: collection.id,
              rows: [
                {
                  key: row.id,
                  value: { id: row.id, title: `Late seed ${rank}` },
                  metadata: { seed: rank },
                },
              ],
            },
          ],
        })
        releaseOptimistic.resolve()
        await held?.when(`settled`)
        if (freshSeed) {
          if (collection.base.get(row.id)?.title !== `Late seed ${rank}`)
            throw new Error(`the replacement run did not accept the late seed`)
          failLoad = false
          await collection._sync.loadSubset({ limit: 2 })
        }
        lateSeed = {
          row: collection.base.get(row.id),
          metadata: source.metadata?.row.get(row.id),
        }
      }
      observe(`source after failed read`, { ...afterRead, lateSeed })
    } finally {
      release.resolve()
      releaseOptimistic.resolve()
      await client.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `recovery handoff path` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `source after failed read`,
      baselineHandoffLaw,
      trace.find(({ checkpoint }) => checkpoint === `source after failed read`)
        ?.value,
      expected,
    ) ?? pass,
})

// The pull establishes which writes it can name. The receiving read can
// observe a later durable delete. A provider that omits getStreamPosition
// still supplies that cut through loadResumeSnapshot.
const positionProviders = [`stream position`, `resume snapshot`] as const
const positionDemands = [
  `active filter`,
  `retired row`,
  `retired empty`,
] as const
const positionReplay = [
  `beyond the read`,
  `short prefix`,
  `keys only`,
  `full reload`,
] as const
type PositionHistory = {
  provider: (typeof positionProviders)[number]
  demand: (typeof positionDemands)[number]
  advanced: boolean
  managed: boolean
  replay?: (typeof positionReplay)[number]
  value: number
}
const positionState = ({
  provider,
  demand,
  advanced,
  managed,
  replay,
}: Omit<PositionHistory, `value`>) =>
  `${provider}, ${demand}, ${advanced ? `later delete` : `no later write`}, ${managed ? `managed` : `unmanaged`}${replay ? `, replay ${replay}` : ``}`
const positionScenarios: Array<Omit<PositionHistory, `value`>> = [
  ...positionProviders.flatMap((provider) =>
    positionDemands.flatMap((demand) =>
      [false, true].flatMap((advanced) =>
        [false, true].map((managed) => ({
          provider,
          demand,
          advanced,
          managed,
          replay: undefined,
        })),
      ),
    ),
  ),
  ...positionReplay.map((replay) => ({
    provider: `stream position` as const,
    demand: `active filter` as const,
    advanced: true,
    managed: false,
    replay,
  })),
]
const positionLaw = `the receiver keeps a named set at its durable cut and honors a later delete`

oracleProperty<PositionHistory, unknown>({
  id: `persistence.gap-trigger-across-provider-positions`,
  law: {
    statement: `A keys-only gap keeps a delivered rowless metadata set until a later durable delete supersedes it. A provider can supply the read position with its optional stream position operation or its resume snapshot. The receiver stays ready and its source can commit.`,
    authority: `PersistenceAdapter capability contract, sync metadata session decisions D11 and D16, and the Collection's applied receipt.`,
    limits: `Controlled on-demand provider, a complete or filtered validation, and one later delete. Active filtering keeps an accepted row outside the predicate. The later delete then commits after validation and before reading the active subset. Replay can supply a complete suffix, provide only partial information, or include another write after that read.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadUnknownWritesUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromCommittedTxUnsafe`,
  ],
  histories: {
    arbitrary: fc.oneof(
      ...positionScenarios.map(
        ({ provider, demand, advanced, managed, replay }) =>
          fc.record({
            provider: fc.constant(provider),
            demand: fc.constant(demand),
            advanced: fc.constant(advanced),
            managed: fc.constant(managed),
            replay: fc.constant(replay),
            value: fc.integer({ min: 0, max: 100 }),
          }),
      ),
    ),
    fixedSeeds: [2_220_068],
    runs: 8,
    states: positionScenarios.map(positionState),
    constructed: positionScenarios.map((scenario) => ({
      name: positionState(scenario),
      enters: [positionState(scenario)],
      build: (history) => ({ ...history, ...scenario }),
    })),
  },
  model: ({ demand, advanced, value }) => ({
    status: `ready`,
    receipt: `applied`,
    row: demand === `retired empty` ? undefined : `missed row ${value}`,
    metadata: advanced ? undefined : { peer: value },
  }),
  driver: async (history, observe) => {
    const { provider, demand, advanced, managed, replay, value } = history
    const id = `gap-position-${value}`
    const signal = { id: `signal`, title: `missed row ${value}` }
    const ghost = { id: `ghost`, title: `absent` }
    const adapter = createRecordingAdapter([
      { ...signal, title: `before the missed notice` },
      { id: `outside`, title: `outside the active filter` },
    ])
    const coordinator = createCoordinatorHarness()
    const target = managed
      ? { kind: `managed` as const, storageCollectionId: id, claimId: id }
      : { kind: `eager` as const, collectionId: id }
    if (managed) {
      const expiresAt = () => Date.now() + 120_000
      adapter.claimCacheGeneration = () =>
        Promise.resolve({
          storageCollectionId: id,
          claimId: id,
          expiresAtMs: expiresAt(),
        })
      adapter.renewCacheGenerationClaim = () => Promise.resolve(expiresAt())
      adapter.rotateCacheGeneration = () =>
        Promise.reject(new Error(`The provider claim must stay live`))
      adapter.releaseCacheGenerationClaim = () => Promise.resolve()
    }
    let version = 0
    const providerReads = { gap: false, replay: false }
    const validateTarget = (actual: typeof target, claimId?: string) => {
      const resolved = resolvePersistedStorageTarget(actual, claimId)
      if (
        resolved.collectionId !== id ||
        resolved.claimId !== (managed ? id : undefined)
      )
        throw new Error(`The provider cannot read a different storage target`)
    }
    if (provider === `stream position`) {
      adapter.getStreamPosition = (actual, context) => {
        validateTarget(actual, context?.cacheGenerationClaimId)
        return Promise.resolve({
          latestTerm: 1,
          latestSeq: version,
          latestRowVersion: version,
        })
      }
    }
    if (replay) {
      adapter.runInHydrationScope = (task) =>
        task({
          ...adapter,
          pullSince: async (actual, fromRowVersion, context) => {
            validateTarget(actual, context?.cacheGenerationClaimId)
            if (fromRowVersion !== 2 || version !== 3)
              throw new Error(
                `Expected replay from the named write after reading the delete`,
              )
            providerReads.replay = true
            if (replay === `full reload`)
              return { requiresFullReload: true, latestRowVersion: version }
            const changes = {
              requiresFullReload: false as const,
              changedKeys: [],
              deletedKeys: [ghost.id],
            }
            if (replay === `keys only`)
              return { ...changes, latestRowVersion: version }
            if (replay === `short prefix`)
              return {
                ...changes,
                deletedKeys: [],
                latestRowVersion: fromRowVersion,
                deltas: [],
              }
            const rowMetadataMutations = [
              { type: `set` as const, key: ghost.id, value: { future: value } },
            ]
            version = 4
            await adapter.applyCommittedTx(target, {
              txId: `future set`,
              term: 1,
              seq: version,
              rowVersion: version,
              mutations: [],
              rowMetadataMutations,
            })
            return {
              ...changes,
              latestRowVersion: version,
              deltas: [
                {
                  txId: `later delete`,
                  latestRowVersion: 3,
                  changedRows: [],
                  deletedKeys: [ghost.id],
                  rowMetadataMutations: [],
                  collectionMetadataMutations: [],
                },
                {
                  txId: `future set`,
                  latestRowVersion: 4,
                  changedRows: [],
                  deletedKeys: [],
                  rowMetadataMutations,
                  collectionMetadataMutations: [],
                },
              ],
            }
          },
        })
    }
    const laterDelete = async () => {
      if (!advanced || version !== 2) return
      version = 3
      await adapter.applyCommittedTx(target, {
        txId: `later delete`,
        term: 1,
        seq: version,
        rowVersion: version,
        mutations: [{ type: `delete`, key: ghost.id, value: ghost }],
      })
    }
    const read = adapter.loadSubset
    adapter.loadSubset = async (actual, options, context) => {
      if (providerReads.gap && options.where) await laterDelete()
      const rows = await read(actual, options, context)
      return options.where ? rows.filter(({ key }) => key === signal.id) : rows
    }
    const pull = coordinator.pullSince!
    coordinator.pullSince = async (...args) => {
      providerReads.gap = true
      const response = await pull(...args)
      // With retired demand the later write precedes the validation read.
      // With active demand it follows validation and precedes subset rows.
      if (demand !== `active filter`) await laterDelete()
      return response
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            controls.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    try {
      collection.startSyncImmediate()
      const complete = {}
      if (demand !== `retired empty`) {
        await collection._sync.loadSubset(complete)
        collection._sync.unloadSubset(complete)
      } else await collection.preload()
      if (demand === `active filter`) {
        await collection._sync.loadSubset({
          where: new IR.Func(`eq`, [
            new IR.PropRef([`id`]),
            new IR.Value(signal.id),
          ]),
        })
        if (!collection.base.has(`outside`))
          throw new Error(
            `The prior accepted row must be outside the active filter`,
          )
      }
      version = 1
      await adapter.applyCommittedTx(target, {
        txId: `missed row`,
        term: 1,
        seq: version,
        rowVersion: version,
        mutations: [{ type: `update`, key: signal.id, value: signal }],
      })
      version = 2
      await adapter.applyCommittedTx(target, {
        txId: `named metadata`,
        term: 1,
        seq: version,
        rowVersion: version,
        mutations: [],
      })
      coordinator.setPullSinceResponse({
        type: `rpc:pullSince:res`,
        rpcId: `gap`,
        ok: true,
        latestTerm: 1,
        latestSeq: 2,
        latestRowVersion: 2,
        requiresFullReload: false,
        changedKeys: [signal.id],
        deletedKeys: [],
      })
      coordinator.emit(
        {
          type: `tx:committed`,
          txId: `named metadata`,
          term: 1,
          seq: 2,
          latestRowVersion: 2,
          requiresFullReload: false,
          changedRows: [],
          deletedKeys: [],
          rowMetadataMutations: [
            { type: `set`, key: ghost.id, value: { peer: value } },
          ],
        },
        undefined,
        id,
      )
      await flushAsyncWork()
      let receipt = `applied`
      try {
        source.begin()
        await source.commit()
      } catch {
        receipt = `rejected`
      }
      if (
        providerReads.gap &&
        (!replay || providerReads.replay) &&
        version === (replay === `beyond the read` ? 4 : advanced ? 3 : 2)
      )
        observe(`gap read position`, positionState(history))
      observe(`receiver after the gap`, {
        status: collection.status,
        receipt,
        row: collection.base.get(signal.id)?.title,
        metadata: source.metadata?.row.get(ghost.id),
      })
    } finally {
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `gap read position` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `receiver after the gap`,
      positionLaw,
      trace.find(({ checkpoint }) => checkpoint === `receiver after the gap`)
        ?.value,
      expected,
    ) ?? pass,
})
