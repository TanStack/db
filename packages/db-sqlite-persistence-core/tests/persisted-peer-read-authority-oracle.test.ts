/**
 * This oracle owns a persisted Collection's promise about which write a peer
 * read may make authoritative, through a bounded read, a peer notice, a gap
 * replay, a reset or a reread, checked on the Collection's rows, row metadata,
 * status and source receipts once each read settles. It owns the read, replay
 * and reload methods of `PersistedCollectionRuntime` in `src/persisted.ts`
 * that each property's `owns` list names, and that module's `begin`, `commit`
 * and `isEqualReinsert`.
 *
 * ```ts
 * collection.get(key) // → the changed peer row, or no row once the peer deleted it, when a notice or gap reply drains
 *                     // → the durable row and metadata a bounded read or reset accepted, when a later seed arrives
 * commit()            // → stays pending while a newer peer baseline reads, when an older peer read completes
 *                     // → publishes its row, and storage then holds that exact row, when a peer replacement runs
 * collection.status   // → usable under the replacement claim with no retired metadata, when a claim expires
 * ```
 *
 * The cases vary what a peer read can claim during a hold, after a reset,
 * and across a sync run's cleanup. They use controlled storage and peer
 * notices, then compare the real Collection's exposed base and source
 * metadata. The models describe which write the consumer receives.
 */
import { fc } from '@fast-check/vitest'
import { vi } from 'vitest'
import {
  BasicIndex,
  DbClient,
  IR,
  collectionOptions,
  createCollection,
  whenSyncAccepted,
} from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { resolvePersistedStorageTarget } from '../src/persisted'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property'
import {
  atPersistedOracleCheckpoint,
  createCoordinatorHarness,
  createEventGate,
  createFailStopCoordinatorHarness,
  createRecordingAdapter,
  flushAsyncWork,
} from './persisted-support'
import type { LoadSubsetOptions } from '@tanstack/db'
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
 * A contiguous targeted notice that needs a row read must also wait for a
 * source that reserves the next commit before that read can start.
 * Gap recovery defers its request to the peer while a source already
 * owns the next commit. When replay cannot cover the live notice, the
 * notice's named metadata is the peer's metadata for the row it changed.
 * Row metadata exists only with its row (decision 23), so the peer stores it
 * with that row, and the receiver shows it once recovery restores the row.
 */
const peerReplayRoutes = [
  `full notice`,
  `targeted notice with a reservation`,
  `targeted delete followed by creation`,
  `targeted equal hint before a later durable row`,
  `gap arrives during a reservation`,
  `provider has no replay`,
  `provider rejects replay`,
  `reply certifies an earlier prefix`,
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
const peerReservationCut = `row while the source owns the next commit`
const peerReservedGapCut = `peer requests while the source owns the next commit`
const peerReplayDiagnosticCut = `reported replay failures`
const peerLiveNoticeCut = `named metadata after recovery and the live notice`
const peerReplayRow = (value: number): Todo => ({
  id: `target`,
  title: `peer ${value}`,
})
const peerReadIsContiguous = (route: PeerReplay[`route`]) =>
  route === `full notice` ||
  route === `targeted notice with a reservation` ||
  route === `targeted delete followed by creation` ||
  route === `targeted equal hint before a later durable row`
const peerPullCount = (route: PeerReplay[`route`]) =>
  peerReadIsContiguous(route) || route === `provider has no replay` ? 0 : 1
const peerOwesLiveNotice = (route: PeerReplay[`route`]) =>
  route === `provider has no replay` ||
  route === `provider rejects replay` ||
  route === `reply certifies an earlier prefix`
oracleProperty<
  PeerReplay,
  {
    row: Todo | undefined
    pulls?: number
    rowDuringReservation?: Todo
    pullsDuringReservation?: number
    failures: number
    noticeMetadata?: { value: number }
  }
>({
  id: `persistence.peer-replay-publishes-row-outcome`,
  law: {
    statement: `After a notice or a gap reply drains, the receiving Collection shows the changed peer row or its deletion. A targeted read that enters after a source reservation waits before publishing. If the reservation is already open when a gap arrives, the receiver waits before requesting replay. When replay cannot cover a live notice, the receiver restores durable rows and shows the metadata that the notice names for the changed row. A failed request is reported. An already applied notice does not start another replay, and the next contiguous notice after detailed replay needs no new replay.`,
    authority: `Sync metadata session decisions D11 and D15, and the persisted-read reservation law under RFC #1659. Sync metadata decision D23 (2026-12-08): row metadata exists only with its row; a receiving tab applies a peer's row metadata only to rows it holds, and a row it does not hold gets its metadata from storage when the row is loaded. The notice therefore names metadata for the row the peer changed, and storage holds it with that row.`,
    limits: `One eager Collection, controlled coordinator and storage, at most one cached row. The full and targeted notices are contiguous; the keys-only and detailed replies recover a two-position gap. A targeted notice can list a delete and a creation without their order, or an equal value whose durable row has since changed.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromTargetedTxUnsafe`,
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
    pulls:
      route === `targeted notice with a reservation`
        ? undefined
        : peerPullCount(route),
    rowDuringReservation:
      route === `targeted notice with a reservation`
        ? peerReplayRow(0)
        : undefined,
    pullsDuringReservation:
      route === `gap arrives during a reservation` ? 0 : undefined,
    failures: route === `provider rejects replay` ? 1 : 0,
    noticeMetadata: peerOwesLiveNotice(route) ? { value } : undefined,
  }),
  driver: async ({ route, value }, observe) => {
    const createsAfterDelete = route === `targeted delete followed by creation`
    const equalHint = route === `targeted equal hint before a later durable row`
    const initial = peerReplayRow(0)
    const adapter = createRecordingAdapter(createsAfterDelete ? [] : [initial])
    const coordinator = createCoordinatorHarness()
    const full = route === `full notice`
    const reserved = route === `targeted notice with a reservation`
    const reservedGap = route === `gap arrives during a reservation`
    const deletion = route === `detailed row deletion`
    const detailed = route.startsWith(`detailed`)
    const hasLiveMetadata = peerOwesLiveNotice(route)
    if (route === `provider has no replay`) delete coordinator.pullSince
    if (route === `provider rejects replay`) {
      coordinator.pullSince = () => {
        coordinator.pullSinceCalls++
        return Promise.reject(new Error(`peer replay unavailable`))
      }
    }
    let version = 0
    const resume = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => ({
      ...(await resume(...args)),
      latestTerm: 1,
      latestSeq: version > 0 && equalHint ? version + 1 : version,
      latestRowVersion: version > 0 && equalHint ? version + 1 : version,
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
    const warn = vi.spyOn(console, `warn`).mockImplementation(() => {})
    try {
      await collection.preload()
      if (collection.base.has(initial.id) === createsAfterDelete)
        throw new Error(`the peer recovery fixture has the wrong initial row`)
      const updated = peerReplayRow(value)
      if (deletion) adapter.rows.delete(initial.id)
      else adapter.rows.set(updated.id, updated)
      if (hasLiveMetadata) adapter.rowMetadata.set(updated.id, { value })
      const readEntered = createEventGate()
      const releaseRead = createEventGate()
      const readSettled = createEventGate()
      if (reserved) {
        adapter.runInHydrationScope = async (task) => {
          readEntered.resolve()
          await releaseRead.promise
          try {
            return await task(adapter)
          } finally {
            readSettled.resolve()
          }
        }
      }
      version = peerReadIsContiguous(route) ? 1 : 2
      const changedRows = deletion
        ? []
        : [{ key: updated.id, value: equalHint ? initial : updated }]
      const deletedKeys = deletion || createsAfterDelete ? [initial.id] : []
      if (!peerReadIsContiguous(route)) {
        const certified =
          route === `reply certifies an earlier prefix` ? version - 1 : version
        adapter.collectionMetadata.set(`cursor`, value)
        coordinator.setPullSinceResponse({
          type: `rpc:pullSince:res`,
          rpcId: `recover-peer`,
          ok: true,
          latestTerm: 1,
          latestSeq: certified,
          latestRowVersion: certified,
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
      if (reservedGap) {
        source.begin()
        source.metadata!.persistence!.reserveCommitTurn()
      }
      const emitNotice = () =>
        coordinator.emit(
          {
            type: `tx:committed`,
            term: 1,
            seq: version,
            latestRowVersion: version,
            txId: `peer-edit`,
            ...(full
              ? { requiresFullReload: true }
              : {
                  requiresFullReload: false,
                  changedRows,
                  deletedKeys,
                  rowMetadataMutations: hasLiveMetadata
                    ? [{ type: `set`, key: updated.id, value: { value } }]
                    : undefined,
                }),
          },
          undefined,
          collection.id,
        )
      emitNotice()
      let receipt = `accepted`
      try {
        if (reserved) {
          await atPersistedOracleCheckpoint(
            readEntered.promise,
            `peer read entered storage`,
          )
          source.begin()
          source.metadata!.persistence!.reserveCommitTurn()
          releaseRead.resolve()
          await atPersistedOracleCheckpoint(
            readSettled.promise,
            `first peer read attempt settled`,
          )
          observe(peerReservationCut, collection.base.get(initial.id))
        } else if (reservedGap) {
          await flushAsyncWork()
          observe(peerReservedGapCut, coordinator.pullSinceCalls)
        } else {
          source.begin()
        }
        await whenSyncAccepted(source.commit())
        if (reserved || reservedGap) await flushAsyncWork()
        if (route === `provider rejects replay`) {
          emitNotice()
          await flushAsyncWork()
        }
        if (detailed) {
          version++
          coordinator.emit(
            {
              type: `tx:committed`,
              term: 1,
              seq: version,
              latestRowVersion: version,
              txId: `contiguous after replay`,
              requiresFullReload: false,
              changedRows: [],
              deletedKeys: [],
            },
            undefined,
            collection.id,
          )
          await flushAsyncWork()
        }
      } catch (error) {
        receipt = error instanceof Error ? error.name : String(error)
      } finally {
        releaseRead.resolve()
      }
      observe(peerReplayCut, { row: collection.base.get(initial.id), receipt })
      if (!reserved) observe(`peer pull attempts`, coordinator.pullSinceCalls)
      observe(peerLiveNoticeCut, source.metadata?.row.get(initial.id))
      observe(
        peerReplayDiagnosticCut,
        warn.mock.calls.filter(([, error]) => error instanceof Error).length,
      )
    } finally {
      warn.mockRestore()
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
      peerReservationCut,
      peerReplayLaw,
      trace.find(({ checkpoint }) => checkpoint === peerReservationCut)?.value,
      expected.rowDuringReservation,
    ) ??
    differs(
      `peer pull attempts`,
      peerReplayReachLaw,
      trace.find(({ checkpoint }) => checkpoint === `peer pull attempts`)
        ?.value,
      expected.pulls,
    ) ??
    differs(
      peerReservedGapCut,
      peerReplayLaw,
      trace.find(({ checkpoint }) => checkpoint === peerReservedGapCut)?.value,
      expected.pullsDuringReservation,
    ) ??
    differs(
      peerReplayDiagnosticCut,
      peerReplayLaw,
      trace.find(({ checkpoint }) => checkpoint === peerReplayDiagnosticCut)
        ?.value,
      expected.failures,
    ) ??
    differs(
      peerLiveNoticeCut,
      peerReplayLaw,
      trace.find(({ checkpoint }) => checkpoint === peerLiveNoticeCut)?.value,
      expected.noticeMetadata,
    ) ??
    pass,
  reached: ({ route }, trace) =>
    trace.some(({ checkpoint, value }) =>
      route === `targeted notice with a reservation`
        ? checkpoint === peerReservationCut
        : checkpoint === `peer pull attempts` && value === peerPullCount(route),
    )
      ? [route]
      : [],
  calibrations: [
    ...peerReplayRoutes
      .filter((route) => route !== `targeted notice with a reservation`)
      .map((route) => ({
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

// In scoped recovery, an existing demand still needs source evidence.
// A peer notice can prompt another acquisition but cannot supply that
// evidence itself. The original demand owns its lease throughout.
const scopedNoticeKinds = [
  `named metadata`,
  `full reload`,
  `recovery starts while notice waits for its scope`,
] as const
type ScopedPeer = { kind: (typeof scopedNoticeKinds)[number]; rank: number }
const scopedNoticeLaw = `a notice during scoped recovery requests fresh source evidence`

oracleProperty<ScopedPeer, unknown>({
  id: `persistence.scoped-notice-refreshes-demand`,
  law: {
    statement: `A current peer notice in scoped recovery refreshes the retained demand without applying its payload or reading the cache. This applies if recovery starts while the notice waits to enter its storage scope. The refresh releases its own acquisition.`,
    authority: `The scoped recovery and demand lease contracts in the persistence oracle coverage map.`,
    limits: `An on-demand receiver in scoped recovery, a single retained demand, and one contiguous notice. The coordinator records requests and settles them without another broadcast. When recovery starts during scope admission, observe the notice while the recovery turn still waits to reacquire demand.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromTargetedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      kind: fc.constantFrom(...scopedNoticeKinds),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_070],
    runs: 8,
    states: scopedNoticeKinds,
    constructed: scopedNoticeKinds.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (history) => ({ ...history, kind }),
    })),
  },
  model: ({ kind, rank }) => ({
    ensured: [true],
    released: [true],
    storageScopes:
      kind === `recovery starts while notice waits for its scope` ? 2 : 0,
    cacheReads: 0,
    // The notice's payload is not applied: neither its row nor its metadata
    // reaches the view.
    peer: { row: undefined, metadata: undefined },
    status: `ready`,
    source: { row: { id: `live`, title: `Live ${rank}` }, metadata: { rank } },
  }),
  driver: async ({ kind, rank }, observe) => {
    const id = `scoped-notice-${rank}`
    const adapter = createRecordingAdapter()
    const coordinator = createFailStopCoordinatorHarness(id)
    const crossesScope =
      kind === `recovery starts while notice waits for its scope`
    const noticeScope = createEventGate()
    const admitNotice = createEventGate()
    const recoveryScope = createEventGate()
    const resumeRecovery = createEventGate()
    let recovery: Promise<void> | undefined
    let source!: TodoSyncParams
    let storageScopes = 0
    const cacheReads = () =>
      adapter.loadCollectionMetadataCalls.length +
      adapter.loadResumeSnapshotCalls.length +
      adapter.loadSubsetCalls.length
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        persistence: { adapter, coordinator },
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
            return { loadSubset: () => true }
          },
        },
      }),
    )
    try {
      collection.startSyncImmediate()
      await collection.stateWhenReady()
      await collection._sync.loadSubset({ limit: rank })
      const startRecovery = source.metadata!.persistence!.startScopedRecovery!
      if (!crossesScope) {
        await startRecovery()
        await flushAsyncWork()
      }
      const ensured = coordinator.remoteEnsureCalls.length
      const released = coordinator.remoteReleaseCalls.length
      const beforeRead = cacheReads()
      adapter.runInHydrationScope = async (task) => {
        storageScopes++
        if (crossesScope && storageScopes === 1) {
          noticeScope.resolve()
          await admitNotice.promise
        }
        if (crossesScope && storageScopes === 2) {
          recoveryScope.resolve()
          await resumeRecovery.promise
        }
        return task(adapter)
      }
      coordinator.emit({
        type: `tx:committed`,
        term: 1,
        seq: 1,
        latestRowVersion: 1,
        txId: `scoped-peer`,
        ...(kind !== `named metadata`
          ? { requiresFullReload: true }
          : {
              requiresFullReload: false,
              // The peer names a row with its metadata (decision 23: metadata
              // exists only with its row), so applying the payload would
              // show both.
              changedRows: [
                { key: `peer`, value: { id: `peer`, title: `Peer ${rank}` } },
              ],
              deletedKeys: [],
              rowMetadataMutations: [
                { type: `set`, key: `peer`, value: { rank } },
              ],
            }),
      })
      if (crossesScope) {
        await atPersistedOracleCheckpoint(
          noticeScope.promise,
          `notice awaits storage admission`,
        )
        recovery = startRecovery()
        void recovery.catch(() => {})
        admitNotice.resolve()
        await atPersistedOracleCheckpoint(
          recoveryScope.promise,
          `recovery holds its next storage turn`,
        )
      }
      await flushAsyncWork()
      observe(`scoped notice arrived`, kind)
      const afterNotice = {
        ensured: coordinator.remoteEnsureCalls
          .slice(ensured)
          .map(({ refetch }) => refetch),
        released: coordinator.remoteReleaseCalls
          .slice(released)
          .map(({ refetch }) => refetch),
        storageScopes,
        cacheReads: cacheReads() - beforeRead,
        peer: {
          row: collection.base.get(`peer`),
          metadata: source.metadata?.row.get(`peer`),
        },
        status: collection.status,
      }
      resumeRecovery.resolve()
      await recovery
      const row = { id: `live`, title: `Live ${rank}` }
      source.begin()
      source.write({ type: `insert`, value: row })
      source.metadata?.row.set(row.id, { rank })
      await whenSyncAccepted(source.commit())
      source.begin()
      source.write({ type: `insert`, value: row })
      await whenSyncAccepted(source.commit())
      observe(`after scoped notice`, {
        ...afterNotice,
        source: {
          row: collection.base.get(row.id),
          metadata: source.metadata?.row.get(row.id),
        },
      })
    } finally {
      admitNotice.resolve()
      resumeRecovery.resolve()
      await recovery?.catch(() => {})
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `scoped notice arrived` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `after scoped notice`,
      scopedNoticeLaw,
      trace.find(({ checkpoint }) => checkpoint === `after scoped notice`)
        ?.value,
      expected,
    ) ?? pass,
})

// In a paginated demand a deletion can shift the window without naming
// any row in the replacement window. Its metadata-only neighbor names
// metadata for a row the page holds; it has no row effect and can publish
// without reading the page again. A new acquisition of a still-warm page
// settles synchronously after either notice.
const pageKinds = [`limit`, `offset`, `cursor`] as const
const pageNoticeKinds = [`row delete`, `metadata only`] as const
const pageDemandRoutes = [
  `source owner`,
  `retained locally`,
  `retired during the read`,
  `source commit during the read`,
  `second notice during the read`,
] as const
type PageNotice = {
  page: (typeof pageKinds)[number]
  notice: (typeof pageNoticeKinds)[number]
  demand: (typeof pageDemandRoutes)[number]
  value: number
}
const pageNoticeState = ({
  page,
  notice,
  demand,
}: Omit<PageNotice, `value`>) =>
  demand === `source owner`
    ? `${page} / ${notice}`
    : `${page} / ${notice} / ${demand}`
const pageNeedsHeldRead = (demand: PageNotice[`demand`]) =>
  demand === `retired during the read` ||
  demand === `source commit during the read` ||
  demand === `second notice during the read`
const pageNoticeCases = pageKinds.flatMap((page) =>
  pageNoticeKinds.flatMap((notice) =>
    pageDemandRoutes
      .filter((demand) => notice === `row delete` || !pageNeedsHeldRead(demand))
      .map((demand) => ({ page, notice, demand })),
  ),
)
const pageNoticeLaw = `a paginated demand reflects its durable page after a row changes`
// The metadata-only notice names the first row of the page. Row metadata
// exists only with its row (decision 23), so the peer writes it for a row
// that storage and this page both hold.
const pageNamedKey = (page: (typeof pageKinds)[number]) =>
  page === `offset` ? `2` : `1`

oracleProperty<PageNotice, unknown>({
  id: `persistence.paged-peer-notice-window`,
  law: {
    statement: `A row deletion can shift an active persisted page. Read the requested page again before publishing the result. An unchanged cached sibling can still accept a later seed. A metadata-only notice for a row in the page leaves the page unchanged and publishes its named metadata without another page read. A new local acquisition of the same demand joins a retained page synchronously without reading storage again. If the last acquisition retired before the read finished, the next local acquisition needs a fresh read. A source commit buffered during that read settles when the read finishes, without another notice or load. While a newer peer notice waits to read, a fresh acquisition cannot settle synchronously from the older page.`,
    authority: `LoadSubsetOptions pagination and sync metadata decisions D4, D11 and D15. Sync metadata decision D23 (2026-12-08): row metadata exists only with its row, and a receiving tab applies a peer's row metadata only to rows it holds, so the metadata-only notice names a row of the held page and a deletion leaves no metadata for the row it removes. The persisted follower contract reloads a paginated subset after a row invalidation. The hydrated demand contract permits a synchronous warm acquisition when the upstream load also settles synchronously. Demand coverage ends when its last acquisition retires. Sync metadata decision D12 binds a source commit to the read active at commit.`,
    limits: `One active on-demand page with a controlled provider. The cursor includes rows after a stable boundary. The source either owns demand or pushes rows without a demand callback. Only the latter admits a local synchronous reacquisition through this coordinator. One peer deletion can overlap the source insert of an unrelated key or a second peer deletion.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromTargetedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc
      .record({
        page: fc.constantFrom(...pageKinds),
        notice: fc.constantFrom(...pageNoticeKinds),
        demand: fc.constantFrom(...pageDemandRoutes),
        value: fc.integer({ min: 1, max: 100 }),
      })
      .filter(
        ({ notice, demand }) =>
          notice === `row delete` || !pageNeedsHeldRead(demand),
      ),
    fixedSeeds: [2_220_071],
    runs: 8,
    states: pageNoticeCases.map(pageNoticeState),
    constructed: pageNoticeCases.map((at) => ({
      name: pageNoticeState(at),
      enters: [pageNoticeState(at)],
      build: ({ value }) => ({ ...at, value }),
    })),
  },
  model: ({ page, notice, demand, value }) => {
    const deleted = notice === `row delete`
    const retired = demand === `retired during the read`
    const writes = demand === `source commit during the read`
    const queuedNotice = demand === `second notice during the read`
    return {
      keys:
        page === `limit`
          ? [deleted ? `2` : `1`]
          : page === `offset`
            ? deleted
              ? [`3`]
              : [`2`, `3`]
            : deleted
              ? [`2`, `3`]
              : [`1`, `2`, `3`],
      pageReads: deleted ? 1 : 0,
      reacquire:
        demand === `source owner` || writes || queuedNotice
          ? undefined
          : { synchronous: !retired, pageReads: retired ? 1 : 0 },
      bufferedCommit: writes
        ? { receipt: `fulfilled`, title: `Source ${value}` }
        : undefined,
      secondNoticeAcquisition: queuedNotice
        ? { synchronous: false, keys: page === `offset` ? [] : [`3`] }
        : undefined,
      metadata: deleted ? undefined : { peer: value },
      afterSeed:
        deleted && page !== `limit` && !queuedNotice
          ? `Seed ${value}`
          : undefined,
    }
  },
  driver: async ({ page, notice, demand, value }, observe) => {
    const id = `page-notice-${value}`
    const adapter = createRecordingAdapter(
      [`1`, `2`, `3`].map((key) => ({ id: key, title: `Row ${key}` })),
    )
    const cursorKey = new IR.PropRef([`id`])
    const options: Record<(typeof pageKinds)[number], LoadSubsetOptions> = {
      limit: { limit: 1 },
      offset: { offset: 1 },
      cursor: {
        cursor: {
          whereFrom: new IR.Func(`gt`, [cursorKey, new IR.Value(`0`)]),
          whereCurrent: new IR.Func(`eq`, [cursorKey, new IR.Value(`0`)]),
          lastKey: `0`,
        },
      },
    }
    const reload = {
      release: createEventGate(),
      secondScope: createEventGate(),
      releaseSecondScope: createEventGate(),
      holdNextRead: false,
      entered: false,
    }
    const loadSubset = adapter.loadSubset
    adapter.loadSubset = async (target, request, context) => {
      const rows = await loadSubset(target, request, context)
      if (reload.holdNextRead) {
        reload.holdNextRead = false
        reload.entered = true
        await reload.release.promise
      }
      const window = request.cursor ? rows.filter(({ key }) => key > `0`) : rows
      const offset = request.offset ?? 0
      return window.slice(
        offset,
        request.limit === undefined ? undefined : offset + request.limit,
      )
    }
    const coordinator = createCoordinatorHarness()
    const client = new DbClient()
    let source!: TodoSyncParams
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Todo, string>({
          id,
          getKey: (row) => row.id,
          syncMode: `on-demand`,
          sync: {
            sync: (controls) => {
              source = controls
              source.markReady()
              return demand === `source owner`
                ? { loadSubset: () => true }
                : undefined
            },
          },
          persistence: { adapter, coordinator },
        }),
      ),
    )
    try {
      collection.startSyncImmediate()
      await collection._sync.loadSubset(options[page])
      const before = adapter.loadSubsetCalls.length
      const deleted = notice === `row delete`
      const queuedNotice = demand === `second notice during the read`
      let scopes = 0
      if (queuedNotice) {
        adapter.runInHydrationScope = async (task) => {
          if (++scopes === 2) {
            reload.secondScope.resolve()
            await reload.releaseSecondScope.promise
          }
          return task(adapter)
        }
      }
      const namedKey = pageNamedKey(page)
      if (deleted) adapter.rows.delete(`1`)
      else adapter.rowMetadata.set(namedKey, { peer: value })
      const retiresDuringRead = demand === `retired during the read`
      const holdsRead = pageNeedsHeldRead(demand)
      const sourceCommit =
        demand === `source commit during the read`
          ? { receipt: `pending` }
          : undefined
      const insertedKey = `buffered-source-row`
      reload.holdNextRead = holdsRead
      const emit = (seq: number, deletedKey?: string) =>
        coordinator.emit(
          {
            type: `tx:committed`,
            term: 1,
            seq,
            latestRowVersion: seq,
            txId: `page-notice-${seq}`,
            requiresFullReload: false,
            changedRows: [],
            deletedKeys: deletedKey ? [deletedKey] : [],
            rowMetadataMutations: deletedKey
              ? []
              : [{ type: `set`, key: namedKey, value: { peer: value } }],
          },
          undefined,
          id,
        )
      emit(1, deleted ? `1` : undefined)
      if (holdsRead) {
        await flushAsyncWork()
        if (retiresDuringRead) collection._sync.unloadSubset(options[page])
        if (queuedNotice) {
          adapter.rows.delete(`2`)
          emit(2, `2`)
        }
        if (sourceCommit) {
          source.begin()
          source.write({
            type: `insert`,
            value: { id: insertedKey, title: `Source ${value}` },
          })
          void Promise.resolve(source.commit()).then(
            () => {
              sourceCommit.receipt = `fulfilled`
            },
            () => {
              sourceCommit.receipt = `rejected`
            },
          )
        }
        reload.release.resolve()
      }
      if (queuedNotice)
        await atPersistedOracleCheckpoint(
          reload.secondScope.promise,
          `the next notice waits for storage`,
        )
      else await flushAsyncWork()
      const afterNotice = {
        keys: [...collection.base.keys()]
          .filter((key) => key !== insertedKey)
          .sort(),
        bufferedCommit: sourceCommit && {
          receipt: sourceCommit.receipt,
          title: collection.base.get(insertedKey)?.title,
        },
        pageReads: adapter.loadSubsetCalls.length - before,
        metadata: source.metadata?.row.get(namedKey),
      }
      let secondNoticeAcquisition:
        { synchronous: boolean; keys: Array<string> } | undefined
      let reacquire: { synchronous: boolean; pageReads: number } | undefined
      if (queuedNotice) {
        const reacquired = collection._sync.loadSubset({ ...options[page] })
        const synchronous = reacquired === true
        reload.releaseSecondScope.resolve()
        await reacquired
        secondNoticeAcquisition = {
          synchronous,
          keys: [...collection.base.keys()].sort(),
        }
      } else if (demand !== `source owner` && !sourceCommit) {
        const readsBeforeReacquire = adapter.loadSubsetCalls.length
        const reacquired = collection._sync.loadSubset({ ...options[page] })
        await reacquired
        reacquire = {
          synchronous: reacquired === true,
          pageReads: adapter.loadSubsetCalls.length - readsBeforeReacquire,
        }
      }
      let afterSeed: string | undefined
      if (deleted && page !== `limit` && !queuedNotice) {
        client.hydrate({
          collections: [
            {
              collectionId: id,
              rows: [{ key: `3`, value: { id: `3`, title: `Seed ${value}` } }],
            },
          ],
        })
        await flushAsyncWork()
        afterSeed = collection.base.get(`3`)?.title
      }
      observe(`page after the notice`, {
        ...afterNotice,
        reacquire,
        secondNoticeAcquisition,
        afterSeed,
      })
      if (before > 0 && (!holdsRead || reload.entered))
        observe(`page notice route`, pageNoticeState({ page, notice, demand }))
    } finally {
      reload.release.resolve()
      reload.releaseSecondScope.resolve()
      await client.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `page notice route` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `page after the notice`,
      pageNoticeLaw,
      trace.find(({ checkpoint }) => checkpoint === `page after the notice`)
        ?.value,
      expected,
    ) ?? pass,
})

// An unscheduled adapter can start a baseline before an older peer read
// returns. Check a source receipt on either side of the new read.
const baselineOverlapCuts = [
  `retired peer read returns during replacement baseline`,
  `peer read returns during the same sync run's initial baseline`,
] as const
type BaselineOverlap = {
  cut: (typeof baselineOverlapCuts)[number]
  rank: number
}
const replacementBaselineLaw = `an older peer read cannot release a pending baseline`
oracleProperty<BaselineOverlap, unknown>({
  id: `persistence.peer-reload-overlaps-replacement-baseline`,
  law: {
    statement: `Completing an older peer read cannot release a source commit from a newer baseline that is still reading. This holds within the same sync run and across a reload. After the newer baseline finishes, a fresh source commit applies without another read or notice.`,
    authority: `Project glossary on reload and the sync-run lifetime. Sync metadata decision D12 binds source commits to the current storage read.`,
    limits: `An eager Collection with unscheduled storage. One peer read ends while an initial or replacement baseline is held. The source commits once during and once after its baseline.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...baselineOverlapCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_077],
    runs: 8,
    states: baselineOverlapCuts,
    constructed: baselineOverlapCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ rank }) => ({
    whileHeld: { receipt: `pending`, title: undefined },
    afterBaseline: { receipt: `applied`, title: `During ${rank}` },
    nextCommit: { receipt: `applied`, title: `After ${rank}` },
    baseline: `Replacement ${rank}`,
  }),
  driver: async ({ cut, rank }, observe) => {
    const restarts =
      cut === `retired peer read returns during replacement baseline`
    const id = `replacement-peer-baseline-${rank}`
    const stored = { id: `stored`, title: `Old ${rank}` }
    const adapter = createRecordingAdapter([stored])
    const coordinator = createCoordinatorHarness()
    const oldEntered = createEventGate()
    const releaseOld = createEventGate()
    const newEntered = createEventGate()
    const releaseNew = createEventGate()
    const newSource = createEventGate()
    const startupEntered = createEventGate()
    const releaseStartup = createEventGate()
    let holdStartup = !restarts
    let source!: TodoSyncParams
    let starts = 0
    let holdPeer = false
    let holdBaseline = false

    const holdOlderRead = async () => {
      if (!holdPeer) return
      holdPeer = false
      oldEntered.resolve()
      await releaseOld.promise
    }
    if (restarts) {
      adapter.runInHydrationScope = (task) => task(adapter)
      adapter.isHydrationScopeScheduled = () => false
      const subset = adapter.loadSubset
      adapter.loadSubset = async (...args) => {
        const result = await subset(...args)
        await holdOlderRead()
        return result
      }
    }
    const snapshot = adapter.loadResumeSnapshot
    adapter.loadResumeSnapshot = async (target, context) => {
      const result = await snapshot(target, context)
      // Without restarts, the peer reload's collection metadata arrives in its
      // resume snapshot; that read is the older read the hold keeps open.
      if (!restarts) await holdOlderRead()
      if (holdStartup && context?.includeRows === false) {
        holdStartup = false
        startupEntered.resolve()
        await releaseStartup.promise
      }
      if (holdBaseline && context?.includeRows === true) {
        holdBaseline = false
        newEntered.resolve()
        await releaseNew.promise
      }
      return result
    }
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        getKey: (row) => row.id,
        persistence: { adapter, coordinator },
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
            if (++starts === (restarts ? 2 : 1)) newSource.resolve()
          },
        },
      }),
    )
    const commit = (id: string, title: string) => {
      source.begin()
      source.write({ type: `insert`, value: { id, title } })
      const observed = { receipt: `pending` }
      void Promise.resolve(source.commit()).then(
        () => {
          observed.receipt = `applied`
        },
        () => {
          observed.receipt = `rejected`
        },
      )
      return () => ({
        receipt: observed.receipt,
        title: collection.base.get(id)?.title,
      })
    }
    let replacement: Promise<void> | undefined
    try {
      if (restarts) await collection.preload()
      else {
        replacement = collection.preload()
        void replacement.catch(() => {})
        await atPersistedOracleCheckpoint(
          startupEntered.promise,
          `startup metadata read starts`,
        )
      }
      holdPeer = true
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: 1,
          latestRowVersion: 1,
          txId: `retiring-peer`,
          requiresFullReload: true,
        },
        undefined,
        id,
      )
      await atPersistedOracleCheckpoint(oldEntered.promise, `peer read starts`)
      adapter.rows.set(stored.id, { ...stored, title: `Replacement ${rank}` })
      holdBaseline = true
      if (restarts) {
        replacement = collection.reload()
        void replacement.catch(() => {})
      } else releaseStartup.resolve()
      await atPersistedOracleCheckpoint(
        newEntered.promise,
        `replacement baseline starts`,
      )
      await atPersistedOracleCheckpoint(
        newSource.promise,
        `replacement source starts`,
      )
      releaseOld.resolve()
      await flushAsyncWork()

      const during = commit(`during`, `During ${rank}`)
      await flushAsyncWork()
      const whileHeld = during()
      releaseNew.resolve()
      await atPersistedOracleCheckpoint(
        replacement!,
        `replacement baseline finishes`,
      )
      await flushAsyncWork()
      const afterBaseline = during()
      const next = commit(`next`, `After ${rank}`)
      await flushAsyncWork()
      observe(`replacement baseline and source receipts`, {
        whileHeld,
        afterBaseline,
        nextCommit: next(),
        baseline: collection.base.get(stored.id)?.title,
      })
      observe(`baseline overlap`, cut)
    } finally {
      releaseOld.resolve()
      releaseNew.resolve()
      releaseStartup.resolve()
      await replacement?.catch(() => {})
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `baseline overlap`
        ? [value as BaselineOverlap[`cut`]]
        : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `replacement baseline and source receipts`,
      replacementBaselineLaw,
      trace.find(
        ({ checkpoint }) =>
          checkpoint === `replacement baseline and source receipts`,
      )?.value,
      expected,
    ) ?? pass,
})

// An unmounted receiver does not see the database reset. The next run
// starts on the replacement epoch, where row versions start over. Delayed
// replay of the earlier epoch cannot hide a current commit from this run.
// Row metadata exists only with its row (decision 23): the old replay names
// metadata for the retired row it writes, and the current peer writes
// metadata for the current row that the fallback reload loads.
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
    statement: `An old replay still waiting to enter storage cannot restore the retired row's metadata or prevent the restarted Collection from accepting a commit from the replacement storage epoch. When the current notice cannot be replayed, the durable fallback loads the current row with the metadata the peer stored for it.`,
    authority: `The collection reset contract and sync-run invalidation (project glossary). Sync metadata decision D23 (2026-12-08): row metadata exists only with its row, and a row this tab does not hold gets its metadata from storage when the row is loaded. Decision D11: a peer's write in this run is a source write.`,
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
            ? [{ type: `set`, key: row.id, value: `peer metadata` }]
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
                { type: `set`, key: retired.id, value: `old metadata` },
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
        adapter.rowMetadata.set(current.id, `peer metadata`)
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
        ...(lateResponse ? [source.metadata?.row.get(current.id)] : []),
        source.metadata?.row.get(retired.id),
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
  `claim expires during reply`,
] as const
type RotationReply = {
  kind: (typeof rotationReplyKinds)[number]
  rank: number
}
const rotationReplyLaw = `a retired cache reply cannot fail the live Collection`

oracleProperty<RotationReply, unknown>({
  id: `persistence.gap-reply-during-cache-rotation`,
  law: {
    statement: `After scoped recovery starts or a claim expires, a reply for that claim publishes no retired metadata and leaves the Collection usable under its replacement claim.`,
    authority: `Persisted cache claim and sync run invalidation in the project glossary, and the cache rotation contract in the oracle coverage map.`,
    limits: `One managed on-demand Collection with a controlled coordinator and storage. An explicit rotation can make the old storage scope reject. An expired claim rejects renewal, and its reply names metadata for a row that the previous cache stores. The provider supplies no further remote rows during rotation.`,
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
    retiredMetadata: undefined,
    status: `ready`,
    keys: [`live-${rank}`],
  }),
  driver: async ({ kind, rank }, observe) => {
    const expires = kind === `claim expires during reply`
    const adapter = createRecordingAdapter()
    const oldStorage = `old-cache-${rank}`
    const newStorage = `new-cache-${rank}`
    const coordinator = createFailStopCoordinatorHarness(oldStorage)
    const waiting = createEventGate()
    const releaseReply = createEventGate()
    const retired = { id: `retired-${rank}`, title: `Retired durable row` }
    let storageId = oldStorage
    let rotating = false
    let expired = false
    const claim = () => ({
      storageCollectionId: storageId,
      claimId: storageId,
      expiresAtMs: Date.now() + 60_000,
    })
    adapter.claimCacheGeneration = () => Promise.resolve(claim())
    adapter.renewCacheGenerationClaim = () =>
      Promise.resolve(
        expired && storageId === oldStorage ? undefined : claim().expiresAtMs,
      )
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
            changedRows: expires ? [] : [{ key: retired.id, value: retired }],
            deletedKeys: [],
            // The reply names metadata for the retired row, which it carries
            // or the old cache stores (decision 23: metadata exists only with
            // its row).
            rowMetadataMutations: [
              { type: `set` as const, key: retired.id, value: { rank } },
            ],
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
      // The missed commit stored the retired row in the old cache.
      if (expires) adapter.rows.set(retired.id, retired)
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
      let recovered: string
      if (expires) {
        expired = true
        releaseReply.resolve()
        await flushAsyncWork()
        recovered = storageId === newStorage ? `fulfilled` : `waiting`
      } else {
        rotating = true
        const recovery = start().then(
          () => `fulfilled`,
          () => `rejected`,
        )
        releaseReply.resolve()
        recovered = await atPersistedOracleCheckpoint(
          recovery,
          `cache rotation receipt`,
        )
      }
      const retiredMetadata: unknown = source.metadata?.row.get(retired.id)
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
        retiredMetadata,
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
// While an optimistic write persists, the source can set metadata for the
// stored row before this tab has loaded it. That set is legal because the
// row is durable, but it reaches storage only: this tab reads no metadata for
// a row outside its view, and the set never lands on a row that a later
// hydration seed supplies. It survives the run's retirement in storage, and
// the later seed supplies the view's row and metadata.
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
    statement: `A queued partial source update can recover its missing fields and metadata after a failed subset read. Reload during the handoff aborts the retired source receipt, preserves other accepted writes and publishes none of the aborted data. An accepted metadata set for a stored row outside the view stays in storage across the reload, shows no metadata while the row is outside the view, and does not land on the row a later seed supplies. A prior run's deleted seed leaves no authority over a new cached row.`,
    authority: `Sync metadata session decisions D4, D9, D12 and D21, and project glossary (sync run invalidation and reload). Decision D23 (2026-12-08): row metadata exists only with its row. Maintainer decision 2026-12-10: "its row" means the row in this tab's view, for reads, so a tab reads no metadata for a row it lacks in view. Maintainer decision 2026-12-11: a sync metadata.row.set is legal when the row is in view or, for a persisted collection, in durable storage. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: a persisted set applies to the row its own transaction leaves or to the stored row, never lands on a row that a seed or peer supplies afterward, and such a set goes only to storage.`,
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
      metadata: interrupted ? undefined : { rank },
      lateSeed: held
        ? {
            row: { id: `cached`, title: `Late seed ${rank}` },
            metadata: { seed: rank },
            stored: { source: rank },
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
        if (collection.base.has(row.id) || !adapter.rows.has(row.id))
          throw new Error(`the set must name a stored row outside the view`)
        source.begin()
        source.metadata!.row.set(row.id, { source: rank })
        await whenSyncAccepted(source.commit())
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
      let lateSeed:
        | { row: Todo | undefined; metadata: unknown; stored?: unknown }
        | undefined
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
          ...(held ? { stored: adapter.rowMetadata.get(row.id) } : {}),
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
//
// Row metadata exists only with its row (decision 23). The peer's notice
// therefore names metadata for a durable row, `named`, that matches the
// active filter, so the receiver holds it whenever it holds any row. With
// no retained rows (`retired empty`) the receiver holds none and shows no
// metadata for it. The unrelated row `undelivered` is durable but never
// demanded: the receiver does not hold it, so neither a delivered notice
// nor an undelivered write gives it metadata here.
const positionProviders = [`stream position`, `resume snapshot`] as const
const positionDemands = [
  `active filter`,
  `all accepted rows match the filter`,
  `retired row`,
  `retired empty`,
] as const
const specialPositionDemands = [
  `filtered limit`,
  `filtered offset`,
  `filtered cursor`,
  `only a seed lies outside the filter`,
  `active indexed filter`,
] as const
const positionReplay = [
  `complete deletion`,
  `unrelated set`,
  `unrelated row delete`,
  `beyond the read`,
  `short prefix`,
  `keys only`,
  `full reload`,
] as const
const outsideChanges = [`deleted`, `enters demand`] as const
type PositionHistory = {
  provider: (typeof positionProviders)[number]
  demand: (typeof positionDemands | typeof specialPositionDemands)[number]
  advanced: boolean
  managed: boolean
  replay?: (typeof positionReplay)[number]
  outsideChange?: (typeof outsideChanges)[number]
  value: number
}
const positionState = ({
  provider,
  demand,
  advanced,
  managed,
  replay,
  outsideChange,
}: Omit<PositionHistory, `value`>) =>
  `${provider}, ${demand}, ${advanced ? (replay === `unrelated set` ? `later set` : `later delete`) : `no later write`}, ${managed ? `managed` : `unmanaged`}${replay ? `, replay ${replay}` : ``}${outsideChange ? `, outside row ${outsideChange}` : ``}`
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
  ...specialPositionDemands.map((demand) => ({
    provider: `stream position` as const,
    demand,
    advanced: false,
    managed: false,
  })),
  ...positionReplay.map((replay) => ({
    provider: `stream position` as const,
    demand: `active filter` as const,
    advanced: true,
    managed: false,
    replay,
  })),
  ...positionProviders.flatMap((provider) =>
    outsideChanges.map((outsideChange) => ({
      provider,
      demand: `active filter` as const,
      advanced: outsideChange === `enters demand`,
      managed: false,
      outsideChange,
    })),
  ),
]
const positionLaw = `the receiver resolves the delivered metadata at its durable cut`
const positionWorkLaw = `the provider reads no rows where none are owed, repeats the reload at most once per moved certificate, and asks for available replay through a later cut`
const outsideTitle = `outside active demand`
const enteredTitle = `inside active demand`
const outsideSeedTitle = `outside hydration seed`
type PositionRead =
  | `stream position`
  | `snapshot without rows`
  | `snapshot with rows`
  | `replay suffix`
// The storage read sequence is an implementation choice (maintainer
// decision 2026-12-17). The model owes a bound, not a sequence: whether the
// reload owes a row-bearing read at all, how many read attempts it may take,
// and how many replay requests it owes. One attempt makes at most the reads
// the earlier law owed (a row-bearing read and a position read) plus one
// metadata-only certificate read, and holds at most one row-bearing read. A
// later durable write that lands while the active read runs moves the
// certificate and buys one more attempt.
type PositionReadBound = {
  rowsOwed: boolean
  positionOwed: boolean
  attempts: number
  replays: number
}
const positionReadBoundExcess = (
  reads: ReadonlyArray<PositionRead>,
  { rowsOwed, positionOwed, attempts, replays }: PositionReadBound,
): string | undefined => {
  const owedPerAttempt = Number(rowsOwed) + Number(positionOwed)
  const rowReads = reads.filter((read) => read === `snapshot with rows`).length
  const storageReads = reads.filter((read) => read !== `replay suffix`).length
  const replayReads = reads.length - storageReads
  if (!rowsOwed && rowReads > 0)
    return `the reload read rows where none are owed`
  if (rowsOwed && rowReads === 0) return `the reload did not read its owed rows`
  if (rowReads > attempts || storageReads > attempts * (owedPerAttempt + 1))
    return `the reload repeated more often than its certificate moved`
  if (replayReads !== replays)
    return `the reload did not ask for the available replay exactly once`
  return undefined
}
const readBoundVerdict = (
  reads: ReadonlyArray<PositionRead> | undefined,
  bound: PositionReadBound,
) => {
  const excess = reads
    ? positionReadBoundExcess(reads, bound)
    : `the provider reads were not observed`
  return excess === undefined
    ? undefined
    : violation(`provider reads after the gap`, excess, positionWorkLaw, {
        actual: reads,
        expected: bound,
      })
}
type PositionOutcome = {
  receiver: {
    status: `ready`
    receipt: `applied`
    row: string | undefined
    outside: { title: string; metadata: unknown } | undefined
    metadata: { peer: number } | undefined
    undeliveredMetadata: unknown
  }
  reads: PositionReadBound
  indexRead: true | undefined
}

oracleProperty<PositionHistory, PositionOutcome>({
  id: `persistence.gap-trigger-across-provider-positions`,
  law: {
    statement: `A keys-only gap keeps the metadata that a delivered notice names for a held row until a later durable delete of that row supersedes it. The suffix settles that named key through the position the read observed: an unrelated write in the suffix leaves it, and a write after that position does not reach it. The receiver shows no metadata for a row it does not hold, whether a delivered notice or an undelivered write names that row. A row previously accepted outside active demand stays visible until a durable delete, and the active read wins if that row enters demand after validation. A bounded filtered read and an unconfirmed seed outside a filter do not require full validation. A validation snapshot renews the provider usage of active indexes. The reload reads no rows where none are owed: only a validation of accepted rows outside active demand, or of accepted rows without demand, owes a row-bearing read. Each read attempt makes at most the reads it owes, rows where owed and a position, plus one metadata-only certificate read, and the reload repeats at most once for each later durable write that moves the certificate during its read. Ask the provider for available replay, once, when the read sees a later position. The receiver stays ready and its source can commit.`,
    authority: `PersistenceAdapter capability contract, the Chromium OPFS reload work contract, and the Collection's applied receipt. Sync metadata session decision D11: a peer's write in this run is a source write. Decision D23 (2026-12-08, which retires decision 16): row metadata exists only with its row; metadata.row.get(k) is undefined while row k is missing; a receiving tab applies a peer's row metadata only to rows it holds, and a row it does not hold gets its metadata from storage when it is loaded. Maintainer decision 2026-12-10: a tab reads no metadata for a row it lacks in view. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: the storage read sequence is an implementation choice and read counts are not a public guarantee; the oracle checks only that no rows are read where none are owed and that a reload repeats at most once per moved certificate.`,
    limits: `Controlled on-demand provider, a complete or filtered validation, and one later delete. The managed provider needs an explicit request to materialize rows. An accepted row outside the active predicate can be deleted before validation or enter demand after validation. Replay can supply a complete suffix, provide only partial information, or include another write after the active read. The write after the read sets the held named row's metadata, because a write to a row the read saw deleted has no observable metadata (decision 23); that history deletes the unrelated row in its suffix. The paginated histories compare their demanded row and provider work. Row retention outside that page stays outside their comparison. The read bound does not distinguish the stream position operation from a metadata-only snapshot, and it does not count subset page reads.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadUnknownWritesUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromCommittedTxUnsafe`,
  ],
  histories: {
    arbitrary: fc.oneof(
      ...positionScenarios.map(
        ({ provider, demand, advanced, managed, replay, outsideChange }) =>
          fc.record({
            provider: fc.constant(provider),
            demand: fc.constant(demand),
            advanced: fc.constant(advanced),
            managed: fc.constant(managed),
            replay: fc.constant(replay),
            outsideChange: fc.constant(outsideChange),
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
      build: ({ value }) => ({
        replay: undefined,
        outsideChange: undefined,
        ...scenario,
        value,
      }),
    })),
  },
  model: ({ demand, advanced, replay, outsideChange, value }) => {
    // An active filter still owes validation of the previously accepted
    // outside row, and retired demand validates its accepted rows. No other
    // demand owes a row-bearing read. With active demand the later write
    // lands during the read and moves its certificate; with retired demand
    // it lands before the read starts.
    const comparesOutside = !demand.startsWith(`filtered `)
    const reads: PositionReadBound = {
      rowsOwed:
        demand === `active filter` ||
        demand === `active indexed filter` ||
        demand === `retired row`,
      // A complete retired-demand snapshot supplies its own position.
      positionOwed: demand !== `retired row`,
      attempts:
        advanced &&
        (demand === `active filter` ||
          demand === `all accepted rows match the filter`)
          ? 2
          : 1,
      replays: advanced && replay ? 1 : 0,
    }
    return {
      receiver: {
        status: `ready`,
        receipt: `applied`,
        row: demand === `retired empty` ? undefined : `missed row ${value}`,
        outside:
          !comparesOutside ||
          demand === `retired empty` ||
          demand === `all accepted rows match the filter` ||
          outsideChange === `deleted`
            ? undefined
            : demand === `only a seed lies outside the filter`
              ? { title: outsideSeedTitle, metadata: { seed: value } }
              : {
                  title:
                    outsideChange === `enters demand`
                      ? enteredTitle
                      : outsideTitle,
                  metadata: { cached: value },
                },
        // The receiver holds the named row unless it retained no rows. A
        // later durable delete of that row leaves no metadata (D23); an
        // unrelated suffix write, or a write after the read's position,
        // leaves the delivered set.
        metadata:
          demand === `retired empty` ||
          (advanced &&
            replay !== `unrelated set` &&
            replay !== `unrelated row delete` &&
            replay !== `beyond the read`)
            ? undefined
            : { peer: value },
        // The receiver never holds the undelivered row (D23).
        undeliveredMetadata: undefined,
      },
      reads,
      indexRead: demand === `active indexed filter` ? true : undefined,
    }
  },
  driver: async (history, observe) => {
    const {
      provider,
      demand,
      advanced,
      managed,
      replay,
      outsideChange,
      value,
    } = history
    const bounded = demand.startsWith(`filtered `)
    const seeded = demand === `only a seed lies outside the filter`
    const indexed = demand === `active indexed filter`
    const hasFilter =
      bounded ||
      seeded ||
      indexed ||
      demand === `active filter` ||
      demand === `all accepted rows match the filter`
    const deletingUnrelated =
      replay === `unrelated row delete` || replay === `beyond the read`
    const hadEarlierMetadata =
      replay === `complete deletion` || replay === `unrelated row delete`
    // The unrelated row is stored with the earlier write when that write
    // names it, and otherwise with the missed write.
    const storesUnseenEarly = replay === `unrelated row delete`
    const storesUnseenWithMissedRow =
      replay === `unrelated set` || replay === `beyond the read`
    const triggerVersion = hadEarlierMetadata ? 3 : 2
    const deleteVersion = triggerVersion + 1
    const futureVersion = deleteVersion + 1
    const id = `gap-position-${value}`
    const signal = { id: `signal`, title: `missed row ${value}` }
    const named = { id: `named`, title: `named row` }
    const undeliveredMetadata = {
      type: `set` as const,
      key: `undelivered`,
      value: { other: value },
    }
    const unseen = { id: undeliveredMetadata.key, title: `not demanded` }
    const deletedRow = deletingUnrelated ? unseen : named
    const outside = { id: `outside`, title: outsideTitle }
    const adapter = createRecordingAdapter([
      { ...signal, title: `before the missed notice` },
      outside,
      named,
    ])
    adapter.rowMetadata.set(outside.id, { cached: value })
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
    const reads: Array<PositionRead> = []
    const indexUses: Array<ReadonlyArray<string>> = []
    const validateTarget = (actual: typeof target, claimId?: string) => {
      const resolved = resolvePersistedStorageTarget(actual, claimId)
      if (
        resolved.collectionId !== id ||
        resolved.claimId !== (managed ? id : undefined)
      )
        throw new Error(`The provider cannot read a different storage target`)
    }
    const loadResumeSnapshot = adapter.loadResumeSnapshot
    adapter.loadResumeSnapshot = (actual, context) => {
      validateTarget(actual, context?.cacheGenerationClaimId)
      const includeRows = context?.includeRows ?? !managed
      if (providerReads.gap && indexed && includeRows)
        indexUses.push(context?.requiredIndexSignatures ?? [])
      if (providerReads.gap)
        reads.push(includeRows ? `snapshot with rows` : `snapshot without rows`)
      return loadResumeSnapshot(actual, { ...context, includeRows })
    }
    if (provider === `stream position`) {
      adapter.getStreamPosition = (actual, context) => {
        if (providerReads.gap) reads.push(`stream position`)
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
            if (fromRowVersion !== triggerVersion || version !== deleteVersion)
              throw new Error(
                `Expected replay from the named write through the later durable change`,
              )
            reads.push(`replay suffix`)
            providerReads.replay = true
            if (replay === `full reload`)
              return { requiresFullReload: true, latestRowVersion: version }
            const changes = {
              requiresFullReload: false as const,
              changedKeys: [],
              deletedKeys: [deletedRow.id],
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
            const deletion = {
              txId: `later delete`,
              latestRowVersion: deleteVersion,
              changedRows: [],
              deletedKeys: [deletedRow.id],
              rowMetadataMutations: [],
              collectionMetadataMutations: [],
            }
            if (replay === `unrelated set`)
              return {
                ...changes,
                changedKeys: [undeliveredMetadata.key],
                deletedKeys: [],
                latestRowVersion: version,
                deltas: [
                  {
                    ...deletion,
                    txId: `later set`,
                    deletedKeys: [],
                    rowMetadataMutations: [undeliveredMetadata],
                  },
                ],
              }
            if (hadEarlierMetadata)
              return {
                ...changes,
                latestRowVersion: version,
                deltas: [deletion],
              }
            const rowMetadataMutations = [
              { type: `set` as const, key: named.id, value: { future: value } },
            ]
            version = futureVersion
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
                deletion,
                {
                  txId: `future set`,
                  latestRowVersion: futureVersion,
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
    const commitLaterChange = async () => {
      if (!advanced || version !== triggerVersion) return
      version = deleteVersion
      if (replay === `unrelated set`) {
        await adapter.applyCommittedTx(target, {
          txId: `later set`,
          term: 1,
          seq: version,
          rowVersion: version,
          mutations: [],
          rowMetadataMutations: [undeliveredMetadata],
        })
        return
      }
      await adapter.applyCommittedTx(target, {
        txId: `later delete`,
        term: 1,
        seq: version,
        rowVersion: version,
        mutations: [
          { type: `delete`, key: deletedRow.id, value: deletedRow },
          ...(outsideChange === `enters demand`
            ? [
                {
                  type: `update` as const,
                  key: outside.id,
                  value: { ...outside, title: enteredTitle },
                },
              ]
            : []),
        ],
      })
    }
    const read = adapter.loadSubset
    adapter.loadSubset = async (actual, options, context) => {
      if (providerReads.gap && options.where) await commitLaterChange()
      const rows = await read(actual, options, context)
      const matching = options.where
        ? rows.filter(
            ({ key, value: row }) =>
              key === signal.id ||
              key === named.id ||
              row.title === enteredTitle,
          )
        : rows
      const offset = options.offset ?? 0
      return matching.slice(
        offset,
        options.limit === undefined ? undefined : offset + options.limit,
      )
    }
    const pull = coordinator.pullSince!
    coordinator.pullSince = async (...args) => {
      providerReads.gap = true
      const response = await pull(...args)
      // With retired demand the later write precedes the validation read.
      // With active demand it follows validation and precedes subset rows.
      if (!hasFilter) await commitLaterChange()
      return response
    }
    let source!: TodoSyncParams
    const client = new DbClient()
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Todo, string>({
          id,
          syncMode: `on-demand`,
          getKey: (row) => row.id,
          defaultIndexType: BasicIndex,
          sync: {
            sync: (controls) => {
              source = controls
              controls.markReady()
              return { loadSubset: () => true }
            },
          },
          persistence: { adapter, coordinator },
        }),
      ),
    )
    try {
      if (indexed) {
        collection.createIndex((row) => row.id, { name: `row key` })
        collection.createIndex((row) => row.title, { name: `row title` })
      }
      collection.startSyncImmediate()
      const complete = {}
      const acceptedOutsideFromStorage =
        bounded ||
        indexed ||
        demand === `active filter` ||
        demand === `retired row`
      if (acceptedOutsideFromStorage) {
        await collection._sync.loadSubset(complete)
        collection._sync.unloadSubset(complete)
      } else if (!hasFilter) await collection.preload()
      if (hasFilter) {
        const idField = new IR.PropRef([`id`])
        await collection._sync.loadSubset({
          // The page holds the signal row and the named row (decision 23
          // gives metadata only to a held row); the limit keeps it bounded.
          ...(demand === `filtered limit` ? { limit: 2 } : {}),
          ...(demand === `filtered offset` ? { offset: 0 } : {}),
          ...(demand === `filtered cursor`
            ? {
                cursor: {
                  whereFrom: new IR.Func(`gt`, [idField, new IR.Value(`0`)]),
                  whereCurrent: new IR.Func(`eq`, [idField, new IR.Value(`0`)]),
                  lastKey: `0`,
                },
              }
            : {}),
          where: new IR.Func(`or`, [
            new IR.Func(`eq`, [
              new IR.PropRef([`id`]),
              new IR.Value(signal.id),
            ]),
            new IR.Func(`eq`, [new IR.PropRef([`id`]), new IR.Value(named.id)]),
            new IR.Func(`eq`, [
              new IR.PropRef([`title`]),
              new IR.Value(enteredTitle),
            ]),
          ]),
        })
        if (collection.base.has(outside.id) !== acceptedOutsideFromStorage)
          throw new Error(
            `The early read did not establish the requested outside-row premise`,
          )
      }
      if (seeded) {
        client.hydrate({
          collections: [
            {
              collectionId: id,
              rows: [
                {
                  key: outside.id,
                  value: { ...outside, title: outsideSeedTitle },
                  metadata: { seed: value },
                },
              ],
            },
          ],
        })
        await flushAsyncWork()
        if (!collection.base.has(outside.id))
          throw new Error(
            `The hydration seed must be visible before the notice`,
          )
      }
      if (hadEarlierMetadata) {
        // The earlier peer write names metadata for the row that the later
        // delete removes. For the named row the receiver holds, the notice
        // shows it. The unrelated row arrives with this write, outside every
        // demand, so the receiver holds neither the row nor its metadata.
        version = 1
        const earlier = { earlier: value }
        const rowMetadataMutations = [
          { type: `set` as const, key: deletedRow.id, value: earlier },
        ]
        await adapter.applyCommittedTx(target, {
          txId: `earlier metadata`,
          term: 1,
          seq: version,
          rowVersion: version,
          mutations: storesUnseenEarly
            ? [{ type: `insert` as const, key: unseen.id, value: unseen }]
            : [],
          rowMetadataMutations,
        })
        coordinator.emit(
          {
            type: `tx:committed`,
            txId: `earlier metadata`,
            term: 1,
            seq: version,
            latestRowVersion: version,
            requiresFullReload: false,
            changedRows: storesUnseenEarly
              ? [{ key: unseen.id, value: unseen }]
              : [],
            deletedKeys: [],
            rowMetadataMutations,
          },
          undefined,
          id,
        )
        await flushAsyncWork()
        const accepted = source.metadata?.row.get(deletedRow.id) as
          { earlier?: number } | undefined
        if ((accepted?.earlier === value) === storesUnseenEarly)
          throw new Error(
            `the earlier metadata must be visible exactly when the receiver holds its row`,
          )
      }
      version = triggerVersion - 1
      await adapter.applyCommittedTx(target, {
        txId: `missed row`,
        term: 1,
        seq: version,
        rowVersion: version,
        mutations: [
          { type: `update`, key: signal.id, value: signal },
          ...(storesUnseenWithMissedRow
            ? [{ type: `insert` as const, key: unseen.id, value: unseen }]
            : []),
          ...(outsideChange === `deleted`
            ? [{ type: `delete` as const, key: outside.id, value: outside }]
            : []),
        ],
      })
      // The peer stores the metadata it names with the named row.
      const namedMetadata = [
        { type: `set` as const, key: named.id, value: { peer: value } },
      ]
      version = triggerVersion
      await adapter.applyCommittedTx(target, {
        txId: `named metadata`,
        term: 1,
        seq: version,
        rowVersion: version,
        mutations: [],
        rowMetadataMutations: namedMetadata,
      })
      coordinator.setPullSinceResponse({
        type: `rpc:pullSince:res`,
        rpcId: `gap`,
        ok: true,
        latestTerm: 1,
        latestSeq: triggerVersion,
        latestRowVersion: triggerVersion,
        requiresFullReload: false,
        changedKeys: storesUnseenWithMissedRow
          ? [signal.id, unseen.id]
          : [signal.id],
        deletedKeys: outsideChange === `deleted` ? [outside.id] : [],
      })
      coordinator.emit(
        {
          type: `tx:committed`,
          txId: `named metadata`,
          term: 1,
          seq: triggerVersion,
          latestRowVersion: triggerVersion,
          requiresFullReload: false,
          changedRows: [],
          deletedKeys: [],
          rowMetadataMutations: namedMetadata,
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
        version ===
          (replay === `beyond the read`
            ? futureVersion
            : advanced
              ? deleteVersion
              : triggerVersion)
      )
        observe(`gap read position`, positionState(history))
      const acceptedOutside = collection.base.get(outside.id)
      observe(`receiver after the gap`, {
        status: collection.status,
        receipt,
        row: collection.base.get(signal.id)?.title,
        outside:
          !bounded && acceptedOutside
            ? {
                title: acceptedOutside.title,
                metadata: source.metadata?.row.get(outside.id),
              }
            : undefined,
        metadata: source.metadata?.row.get(named.id),
        undeliveredMetadata: source.metadata?.row.get(undeliveredMetadata.key),
      })
      observe(`provider reads after the gap`, reads)
      if (indexed) {
        const declared = collection.getIndexMetadata()
        observe(
          `validation carries the active indexes`,
          declared.length === 2 &&
            indexUses.length === 1 &&
            declared.every(({ signature }) =>
              indexUses[0]!.includes(signature),
            ),
        )
      }
    } finally {
      await client.cleanup()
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
      expected.receiver,
    ) ??
    readBoundVerdict(
      trace.find(
        ({ checkpoint }) => checkpoint === `provider reads after the gap`,
      )?.value as ReadonlyArray<PositionRead> | undefined,
      expected.reads,
    ) ??
    differs(
      `validation carries the active indexes`,
      positionWorkLaw,
      trace.find(
        ({ checkpoint }) =>
          checkpoint === `validation carries the active indexes`,
      )?.value,
      expected.indexRead,
    ) ??
    pass,
})

// An unrelated hydration chunk can be accepted while a held peer replacement
// is writing its second row. The storage read already judged each whole-row
// write. The new chunk neither invalidates those writes nor fills in fields
// that the durable replacement omitted.
const peerReplacementSeedCuts = [
  `during peer replacement`,
  `after peer replacement`,
] as const
type PeerReplacementSeed = {
  cut: (typeof peerReplacementSeedCuts)[number]
  rank: number
}

// The two actions use the same publication window and provider. A seed has no
// durable write. An upstream commit still owes durable publication.
async function drivePeerReplacement(
  { cut, rank }: PeerReplacementSeed,
  action: `hydrate` | `source write`,
  atCut: () => void,
) {
  const id = `replacement-with-reentry-${rank}`
  const adapter = createRecordingAdapter([
    { id: `a`, title: `Old A`, detail: `Former value` },
    { id: `b`, title: `Old B` },
  ])
  const coordinator = createCoordinatorHarness()
  const acknowledge = coordinator.requestApplyCommittedTx
  coordinator.requestApplyCommittedTx = async (collectionId, tx) => {
    await adapter.applyCommittedTx({ kind: `eager`, collectionId }, tx)
    return acknowledge(collectionId, tx)
  }
  const client = new DbClient()
  const seed = (key: string) =>
    client.hydrate({
      collections: [
        { collectionId: id, rows: [{ key, value: { id: key, title: key } }] },
      ],
    })
  let source!: TodoSyncParams
  const rows = [
    { id: `a`, title: `Peer A ${rank}` },
    { id: `b`, title: `Peer B ${rank}` },
  ]
  const sibling = { id: `source-sibling`, title: `Source sibling ${rank}` }
  let sourceReceipt = `pending`
  const doAction = () => {
    if (action === `hydrate`) {
      seed(`second-seed`)
    } else {
      source.begin()
      source.write({ type: `insert`, value: sibling })
      void Promise.resolve(source.commit()).then(
        () => {
          sourceReceipt = `applied`
        },
        () => {
          sourceReceipt = `rejected`
        },
      )
    }
    atCut()
  }
  let onReplacement = cut === `during peer replacement` ? doAction : undefined
  const collection = client.collection(
    collectionOptions(
      persistedCollectionOptions<Todo, string>({
        id,
        syncMode: `on-demand`,
        getKey: ({ id: key, title }) => {
          if (title === rows[1]!.title) {
            const accept = onReplacement
            onReplacement = undefined
            accept?.()
          }
          return key
        },
        sync: {
          sync: (controls) => {
            source = controls
            controls.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    ),
  )
  try {
    collection.startSyncImmediate()
    await collection.stateWhenReady()
    await collection._sync.loadSubset({})
    source.begin()
    source.write({ type: `update`, value: { id: `a`, title: `Confirmed A` } })
    source.write({ type: `update`, value: { id: `b`, title: `Confirmed B` } })
    await source.commit()
    const prior = adapter.applyCommittedTxCalls.at(-1)!.tx
    seed(`first-seed`)
    for (const row of rows) adapter.rows.set(row.id, row)
    coordinator.emit(
      {
        type: `tx:committed`,
        term: prior.term,
        seq: prior.seq + 1,
        latestRowVersion: prior.rowVersion + 1,
        txId: `peer-write`,
        requiresFullReload: false,
        changedRows: rows.map((value) => ({ key: value.id, value })),
        deletedKeys: [],
        rowMetadataMutations: [],
      },
      undefined,
      id,
    )
    await flushAsyncWork()
    if (cut === `after peer replacement`) {
      doAction()
      await flushAsyncWork()
    }
    return {
      status: collection.status,
      rows: [...collection.base.values()].sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
      durableSibling: adapter.rows.get(sibling.id),
      sourceReceipt,
    }
  } finally {
    await client.cleanup()
  }
}

const peerReplacementSeedLaw = `unrelated hydration preserves accepted peer replacement`

oracleProperty<PeerReplacementSeed, unknown>({
  id: `persistence.peer-replacement-with-reentrant-seed`,
  law: {
    statement: `An unrelated hydration chunk can be accepted during a peer replacement. The already judged whole-row writes still replace their rows and remove any fields they omit. The Collection remains ready and publishes the new rows and both seeds.`,
    authority: `Sync metadata decisions D18 and D20, and the Collection's hydrated row and authoritative replacement contracts.`,
    limits: `Controlled on-demand receiver and one unbounded active request. Two keys already belong to the source. One getter accepts a new unrelated seed while the replacement has staged its first row.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.replaceCollectionSnapshot`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...peerReplacementSeedCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_085],
    runs: 8,
    states: peerReplacementSeedCuts,
    fixed: [
      {
        name: `an unrelated seed commits between two whole-row writes`,
        history: { cut: `during peer replacement`, rank: 1 },
      },
    ],
    constructed: peerReplacementSeedCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ rank }) => ({
    status: `ready`,
    rows: [
      { id: `a`, title: `Peer A ${rank}` },
      { id: `b`, title: `Peer B ${rank}` },
      { id: `first-seed`, title: `first-seed` },
      { id: `second-seed`, title: `second-seed` },
    ],
  }),
  driver: async (history, observe) => {
    const { status, rows } = await drivePeerReplacement(
      history,
      `hydrate`,
      () => observe(`peer replacement seed reached`, history.cut),
    )
    observe(`peer replacement with a seed`, { status, rows })
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `peer replacement seed reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `peer replacement with a seed`,
      peerReplacementSeedLaw,
      trace.find(
        ({ checkpoint }) => checkpoint === `peer replacement with a seed`,
      )?.value,
      expected,
    ) ?? pass,
})

// A source write can originate from an application callback during a peer
// publication. Its receipt and durable row follow the same contract as a
// source write that starts after the publication.
const reentrantSourceLaw = `a reentrant source commit reaches durable storage`

oracleProperty<PeerReplacementSeed, unknown>({
  id: `persistence.peer-replacement-with-reentrant-source`,
  law: {
    statement: `An unrelated upstream commit during or after a peer replacement publishes its row. When its source receipt settles, durable storage contains that exact row.`,
    authority: `Sync metadata decisions D4, D11, and D12 govern how an accepted source commit uses its storage read and becomes durable.`,
    limits: `One unchanged on-demand acquisition on a controlled receiver. The source writes one unrelated key while the peer replaces two existing rows or after it settles.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.flushQueuedHydrationTransactionsUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.persistAndBroadcastExternalSyncTransactionUnsafe`,
    `src/persisted.ts#begin`,
    `src/persisted.ts#commit`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...peerReplacementSeedCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_088],
    runs: 8,
    states: peerReplacementSeedCuts,
    fixed: [
      {
        name: `an unrelated source writes while the peer replaces two rows`,
        history: { cut: `during peer replacement`, rank: 1 },
      },
    ],
    constructed: peerReplacementSeedCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ rank }) => {
    const sibling = { id: `source-sibling`, title: `Source sibling ${rank}` }
    return {
      status: `ready`,
      rows: [
        { id: `a`, title: `Peer A ${rank}` },
        { id: `b`, title: `Peer B ${rank}` },
        { id: `first-seed`, title: `first-seed` },
        sibling,
      ],
      durableSibling: sibling,
      sourceReceipt: `applied`,
    }
  },
  driver: async (history, observe) => {
    const outcome = await drivePeerReplacement(history, `source write`, () =>
      observe(`peer replacement source reached`, history.cut),
    )
    observe(`peer replacement and source commit`, outcome)
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `peer replacement source reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `peer replacement and source commit`,
      reentrantSourceLaw,
      trace.find(
        ({ checkpoint }) => checkpoint === `peer replacement and source commit`,
      )?.value,
      expected,
    ) ?? pass,
})

// A peer read can accept a stored seed while an optimistic transaction holds
// publication. A source re-insert sees that accepted row and still replaces
// its seed metadata. A second peer read starts before the source writes.
const seedReinsertCuts = [`first read visible`, `first read held`] as const
type SeedReinsert = { cut: (typeof seedReinsertCuts)[number]; rank: number }
const seedReinsertLaw = `an equal source insert replaces stored seed metadata`

oracleProperty<SeedReinsert, unknown>({
  id: `persistence.reinsert-over-held-storage-seed`,
  law: {
    statement: `A stored seed keeps its origin after a peer replacement, even if core accepts the replacement before it can publish. An equal source insert replaces that seed's metadata, and its durable write clears the same value.`,
    authority: `Sync metadata decisions D5, D11, and D18, including the distinction between a source row and a stored seed.`,
    limits: `One unbounded on-demand acquisition, two peer reads, an optional optimistic hold, and one equal source insert. The later read is held until the source stages the insert.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.replaceCollectionSnapshot`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/persisted.ts#isEqualReinsert`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...seedReinsertCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_089],
    runs: 8,
    states: seedReinsertCuts,
    constructed: seedReinsertCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ cut, rank }) => ({
    firstRow: {
      id: `b`,
      title: cut === `first read held` ? `Confirmed B` : `Peer B ${rank}`,
    },
    initialMetadata: { revision: rank },
    finalRow: { id: `a`, title: `Stored A ${rank}` },
    finalMetadata: undefined,
    durableMetadata: undefined,
    status: `ready`,
  }),
  driver: async ({ cut, rank }, observe) => {
    const id = `reinsert-held-storage-seed-${rank}`
    const cached = { id: `a`, title: `Stored A ${rank}` }
    const adapter = createRecordingAdapter([
      cached,
      { id: `b`, title: `Old B` },
    ])
    adapter.rowMetadata.set(cached.id, { revision: rank })
    const coordinator = createCoordinatorHarness()
    const acknowledge = coordinator.requestApplyCommittedTx
    coordinator.requestApplyCommittedTx = async (collectionId, tx) => {
      await adapter.applyCommittedTx({ kind: `eager`, collectionId }, tx)
      return acknowledge(collectionId, tx)
    }

    const optimisticHold = createEventGate()
    const readStarted = createEventGate()
    const finishRead = createEventGate()
    let holdNextRead = false
    const load = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = async (...args) => {
      if (holdNextRead) {
        readStarted.resolve()
        await finishRead.promise
      }
      return load(...args)
    }

    const client = new DbClient()
    let source!: TodoSyncParams
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Todo, string>({
          id,
          syncMode: `on-demand`,
          getKey: (row) => row.id,
          onInsert: () => optimisticHold.promise,
          sync: {
            sync: (controls) => {
              source = controls
              controls.markReady()
              return { loadSubset: () => true }
            },
          },
          persistence: { adapter, coordinator },
        }),
      ),
    )

    try {
      collection.startSyncImmediate()
      await collection.stateWhenReady()
      await collection._sync.loadSubset({})
      source.begin()
      source.write({ type: `update`, value: { id: `b`, title: `Confirmed B` } })
      await source.commit()
      const prior = adapter.applyCommittedTxCalls.at(-1)!.tx
      const initialMetadata = source.metadata?.row.get(cached.id)

      // The sibling seed makes replacements retain the underlying rows.
      client.hydrate({
        collections: [
          {
            collectionId: id,
            rows: [{ key: `seed`, value: { id: `seed`, title: `Sibling` } }],
          },
        ],
      })
      const optimistic =
        cut === `first read held`
          ? collection.insert({ id: `optimistic`, title: `Publication hold` })
          : undefined
      await flushAsyncWork()
      const peer = { id: `b`, title: `Peer B ${rank}` }
      adapter.rows.set(peer.id, peer)
      coordinator.emit(
        {
          type: `tx:committed`,
          term: prior.term,
          seq: prior.seq + 1,
          latestRowVersion: prior.rowVersion + 1,
          txId: `named-peer-write`,
          requiresFullReload: false,
          changedRows: [{ key: peer.id, value: peer }],
          deletedKeys: [],
          rowMetadataMutations: [],
        },
        undefined,
        id,
      )
      await flushAsyncWork()
      const firstRow = collection.base.get(peer.id)

      holdNextRead = true
      coordinator.emit(
        {
          type: `tx:committed`,
          term: prior.term,
          seq: prior.seq + 2,
          latestRowVersion: prior.rowVersion + 2,
          txId: `unknown-peer-write`,
          requiresFullReload: true,
        },
        undefined,
        id,
      )
      await atPersistedOracleCheckpoint(
        readStarted.promise,
        `second peer row read started`,
      )
      observe(`held storage seed reached`, cut)
      source.begin()
      source.write({ type: `insert`, value: cached })
      const applied = source.commit()
      finishRead.resolve()
      optimisticHold.resolve()
      await applied
      await optimistic?.when(`settled`)
      await flushAsyncWork()

      observe(`source insert over a held storage seed`, {
        firstRow,
        initialMetadata,
        finalRow: collection.base.get(cached.id),
        finalMetadata: source.metadata?.row.get(cached.id),
        durableMetadata: adapter.rowMetadata.get(cached.id),
        status: collection.status,
      })
    } finally {
      optimisticHold.resolve()
      finishRead.resolve()
      await client.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `held storage seed reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `source insert over a held storage seed`,
      seedReinsertLaw,
      trace.find(
        ({ checkpoint }) =>
          checkpoint === `source insert over a held storage seed`,
      )?.value,
      expected,
    ) ?? pass,
})
