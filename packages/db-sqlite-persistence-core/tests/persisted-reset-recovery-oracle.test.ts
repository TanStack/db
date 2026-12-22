/**
 * This oracle owns a persisted Collection's promise that a completed schema
 * reset cannot strand the source's next commit, checked on that commit's
 * receipt and the row the Collection shows. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe` and
 * `src/persisted.ts#PersistedCollectionRuntime.truncateAndReloadUnsafe`.
 *
 * ```ts
 * begin(); truncate(); write(row); commit() // → applied and shown, when scoped recovery starts in an eager reset's publication
 *                                           // → applied and shown, when scoped recovery starts after the reset read
 * ```
 *
 * The source can switch to private recovery from a reset's eager publication.
 * An earlier peer read has already retired and must not keep a later source
 * commit queued behind the reset's intentionally skipped public reread.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  atPersistedOracleCheckpoint,
  createCoordinatorHarness,
  createEventGate,
  createRecordingAdapter,
  flushAsyncWork,
} from './persisted-support'
import type { Todo, TodoSyncParams } from './persisted-support'

const resetScopeCuts = [
  `recovery from the reset publication`,
  `recovery after the reset read`,
] as const
type ResetScopeHistory = { cut: (typeof resetScopeCuts)[number]; rank: number }
const resetScopeLaw = `a completed reset cannot strand its next source commit`

oracleProperty<ResetScopeHistory, unknown>({
  id: `persistence.reset-recovery-releases-source`,
  law: {
    statement: `If the source starts scoped recovery during an eager reset's publication, the Collection still accepts and publishes the source's authoritative rebuild after recovery settles. The source also completes a rebuild when recovery starts after the reset read.`,
    authority: `Sync metadata decisions D12 and D20, and the glossary on accepted sync transactions and scoped recovery.`,
    limits: `Controlled eager Collection, an earlier peer reload, one schema reset, and one source rebuild after the recovery call returns.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.truncateAndReloadUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...resetScopeCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_080],
    runs: 8,
    states: resetScopeCuts,
    constructed: resetScopeCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ rank }) => ({ receipt: `applied`, row: `Source ${rank}` }),
  driver: async ({ cut, rank }, observe) => {
    const id = `reset-scoped-recovery-${rank}`
    const adapter = createRecordingAdapter([{ id: `row`, title: `Initial` }])
    const coordinator = createCoordinatorHarness()
    const resetRebased = createEventGate()
    const sourceRecovery = createEventGate()
    const loadResumeSnapshot = adapter.loadResumeSnapshot
    let resetSent = false
    adapter.loadResumeSnapshot = async (target, options) => {
      const snapshot = await loadResumeSnapshot(target, options)
      if (resetSent && options?.includeRows === false) resetRebased.resolve()
      return snapshot
    }
    let source!: TodoSyncParams
    let recovery: Promise<void> | undefined
    const startRecovery = () => {
      const persistence = source.metadata?.persistence
      if (!persistence?.startScopedRecovery)
        throw new Error(`Expected scoped recovery capability`)
      recovery = persistence.startScopedRecovery()
      void recovery.catch(() => {})
      sourceRecovery.resolve()
    }
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        getKey: (value) => value.id,
        persistence: { adapter, coordinator },
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
          },
        },
      }),
    )
    const subscription = collection.subscribeChanges((changes) => {
      if (
        resetSent &&
        !recovery &&
        cut === `recovery from the reset publication` &&
        changes.some(({ type, key }) => type === `delete` && key === `row`)
      ) {
        startRecovery()
      }
    })
    try {
      await collection.preload()
      adapter.rows.set(`row`, { id: `row`, title: `Peer ${rank}` })
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: 1,
          latestRowVersion: 1,
          txId: `earlier-peer`,
          requiresFullReload: true,
        },
        undefined,
        id,
      )
      await flushAsyncWork()
      if (collection.base.get(`row`)?.title !== `Peer ${rank}`)
        throw new Error(`Expected the earlier peer reload to publish`)
      adapter.rows.set(`row`, { id: `row`, title: `Reset ${rank}` })
      resetSent = true
      coordinator.emit(
        {
          type: `collection:reset`,
          schemaVersion: 2,
          resetEpoch: 1,
        },
        undefined,
        id,
      )
      const rebased = await atPersistedOracleCheckpoint(
        resetRebased.promise,
        `reset rebase`,
      ).then(
        () => true,
        () => false,
      )
      if (!rebased) {
        observe(`source after reset recovery`, {
          receipt: `reset pending`,
          row: collection.base.get(`row`)?.title,
        })
        return
      }
      if (cut === `recovery after the reset read`) startRecovery()
      await atPersistedOracleCheckpoint(
        sourceRecovery.promise,
        `source starts recovery`,
      )
      await recovery
      source.begin()
      source.truncate()
      source.write({
        type: `insert`,
        value: { id: `row`, title: `Source ${rank}` },
      })
      let receipt = `pending`
      void Promise.resolve(source.commit()).then(
        () => {
          receipt = `applied`
        },
        () => {
          receipt = `rejected`
        },
      )
      await flushAsyncWork()
      observe(`reset recovery reached`, cut)
      observe(`source after reset recovery`, {
        receipt,
        row: collection.base.get(`row`)?.title,
      })
    } finally {
      subscription.unsubscribe()
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reset recovery reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `source after reset recovery`,
      resetScopeLaw,
      trace.find(
        ({ checkpoint }) => checkpoint === `source after reset recovery`,
      )?.value,
      expected,
    ) ?? pass,
})
