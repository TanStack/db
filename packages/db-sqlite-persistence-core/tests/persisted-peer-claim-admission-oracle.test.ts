/**
 * This oracle owns a persisted Collection's promise that a peer reload
 * publishes only under a live cache claim, checked on the Collection's status,
 * rows and next source receipt after the reload settles. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`.
 *
 * ```ts
 * peer full-reload notice whose claim expires during its read             // → publishes no rows, and its failure does not fail the Collection
 * metadata.persistence.startScopedRecovery() during that reload's renewal // → publishes no rows, as after an expiry
 * begin(); write({ type: 'insert', value }); whenSyncAccepted(commit())   // → accepted under the new claim, and the Collection is ready with its row
 * peer full-reload notice whose adapter read rejects under a live claim   // → the Collection crashes, managed or unmanaged
 * ```
 *
 * The same failed database read has two meanings. Under a retired claim it
 * belongs to the old generation. Under a live claim it is a durability fault.
 */
import { fc } from '@fast-check/vitest'
import { createCollection, whenSyncAccepted } from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  atPersistedOracleCheckpoint,
  createEventGate,
  createFailStopCoordinatorHarness,
  createRecordingAdapter,
  flushAsyncWork,
} from './persisted-support'
import type { Todo, TodoSyncParams } from './persisted-support'

const peerClaimCuts = [
  `expired read returns rows`,
  `expired read rejects`,
  `rotation starts during renewal`,
  `live managed read rejects`,
  `unmanaged read rejects`,
] as const
type PeerClaim = { cut: (typeof peerClaimCuts)[number]; rank: number }
const peerClaimLaw = `a reload can publish only under a live claim`
oracleProperty<PeerClaim, unknown>({
  id: `persistence.peer-reload-claim-admission`,
  law: {
    statement: `If a claim expires during a peer reload, that read publishes no rows and its failure cannot fail the Collection. A rotation that starts during renewal also withdraws the read’s authority. A new claim restores source usability. A genuine peer read failure while the claim is live, including an unmanaged read, fails the Collection.`,
    authority: `SQLite cache claim lifetime and scoped cache rotation in the persistence coverage map. The project glossary defines crash for terminal persistence failure.`,
    limits: `One on-demand page, one held reread or renewal, a controlled expiry clock and provider. The replacement claim has no cached rows. The check sees Collection status and rows before cleanup.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...peerClaimCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_076],
    runs: 8,
    states: peerClaimCuts,
    constructed: peerClaimCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ cut, rank }) => {
    const replaced =
      cut.startsWith(`expired`) || cut === `rotation starts during renewal`
    return {
      status: replaced ? `ready` : `crashed`,
      receipt: replaced ? `accepted` : undefined,
      rows: replaced ? [`live-${rank}`] : [],
      publishedRetired: false,
      claim: replaced ? `replacement` : `initial`,
    }
  },
  driver: async ({ cut, rank }, observe) => {
    const managed = cut !== `unmanaged read rejects`
    const expires = cut.startsWith(`expired`)
    const rotates = cut === `rotation starts during renewal`
    const oldStorage = `old-peer-claim-${rank}`
    const newStorage = `new-peer-claim-${rank}`
    const collectionId = managed ? `managed-peer-${rank}` : oldStorage
    const adapter = createRecordingAdapter()
    const coordinator = createFailStopCoordinatorHarness(oldStorage)
    const entered = createEventGate()
    const releaseRead = createEventGate()
    const renewal = createEventGate()
    const releaseRenewal = createEventGate()
    let now = Date.now()
    let expired = false
    let storage = oldStorage
    let holdNext = false
    let holdRenewal = false
    const claim = () => ({
      storageCollectionId: storage,
      claimId: storage,
      expiresAtMs: now + 60_000,
    })
    if (managed) {
      adapter.getCacheGenerationNow = () => now
      adapter.claimCacheGeneration = () => Promise.resolve(claim())
      adapter.renewCacheGenerationClaim = async () => {
        if (holdRenewal) {
          holdRenewal = false
          renewal.resolve()
          await releaseRenewal.promise
        }
        return expired && storage === oldStorage
          ? undefined
          : claim().expiresAtMs
      }
      adapter.rotateCacheGeneration = () => {
        storage = newStorage
        adapter.rows.clear()
        return Promise.resolve(claim())
      }
      adapter.releaseCacheGenerationClaim = () => Promise.resolve()
    }
    const read = adapter.loadSubset
    adapter.loadSubset = async (...args) => {
      const rows = await read(...args)
      if (!holdNext) return rows
      holdNext = false
      entered.resolve()
      await releaseRead.promise
      if (cut !== `expired read returns rows` && !rotates)
        throw new Error(`read rejected`)
      return rows
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: collectionId,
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
    let publishedRetired = false
    const stale = { id: `old-${rank}`, title: `Retired row` }
    const subscription = collection.subscribeChanges(
      () => {
        if (collection.has(stale.id)) publishedRetired = true
      },
      { includeInitialState: false },
    )
    try {
      await collection.stateWhenReady()
      await collection._sync.loadSubset({})
      adapter.rows.set(stale.id, stale)
      holdNext = true
      coordinator.emit({
        type: `tx:committed`,
        term: 1,
        seq: 1,
        latestRowVersion: 1,
        txId: `old-claim-notice`,
        requiresFullReload: true,
      })
      await atPersistedOracleCheckpoint(
        entered.promise,
        `peer reload read starts`,
      )
      if (expires) {
        expired = true
        now += 60_001
      }
      if (rotates) {
        now++
        holdRenewal = true
      }
      releaseRead.resolve()
      if (rotates) {
        await atPersistedOracleCheckpoint(
          renewal.promise,
          `claim renewal starts`,
        )
        const start = source.metadata?.persistence?.startScopedRecovery
        if (!start) throw new Error(`source has no scoped recovery control`)
        const recovery = start()
        releaseRenewal.resolve()
        await recovery
      }
      await flushAsyncWork()
      await flushAsyncWork()
      let receipt: string | undefined
      if (expires || rotates) {
        source.begin()
        source.write({
          type: `insert`,
          value: { id: `live-${rank}`, title: `Live row` },
        })
        receipt = await Promise.resolve()
          .then(async () => {
            await whenSyncAccepted(source.commit())
          })
          .then(
            () => `accepted`,
            () => `rejected`,
          )
      }
      observe(`claim admission route`, cut)
      observe(`receiver after reload`, {
        status: collection.status,
        receipt,
        rows: [...collection.base.keys()],
        publishedRetired,
        claim: storage === newStorage ? `replacement` : `initial`,
      })
    } finally {
      releaseRenewal.resolve()
      releaseRead.resolve()
      subscription.unsubscribe()
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `claim admission route` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `receiver after reload`,
      peerClaimLaw,
      trace.find(({ checkpoint }) => checkpoint === `receiver after reload`)
        ?.value,
      expected,
    ) ?? pass,
})
