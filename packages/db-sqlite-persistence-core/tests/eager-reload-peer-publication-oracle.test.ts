/**
 * This oracle owns the promise that an eager reload keeps its established
 * public rows until a coherent replacement applies, checked on the public
 * Collection against peer commits that overtake the captured SQLite baseline.
 * It owns `src/persisted.ts#PersistedCollectionRuntime.onCoordinatorMessage`.
 *
 * ```ts
 * collection.utils.reload() while a peer commit overtakes the captured baseline // → the public rows may skip ahead to the later durable result
 *                                                                               // → the older baseline never rewinds them
 * ```
 *
 * Reload keeps its established public rows until a coherent replacement
 * applies. A peer commit that overtakes the captured SQLite baseline can
 * advance the public Collection, but the earlier baseline cannot rewind it.
 * The model allows skipping directly to the later durable result.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '@tanstack/db'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import {
  SQLiteCorePersistenceAdapter,
  persistedCollectionOptions,
} from '../src'
import {
  atPersistedOracleCheckpoint,
  createCoordinatorHarness,
  createEventGate,
} from './persisted-support'
import { createSerializedNodeSqliteDriver } from './helpers/node-sqlite-driver'
import type { Todo } from './persisted-support'

const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)
const law = `eager reload follows peer publication order`
const operations = [`replace`, `delete`] as const
const arbitrary = fc.record({
  operation: fc.constantFrom(...operations),
  label: fc.string({ maxLength: 8 }),
})
type History =
  typeof arbitrary extends fc.Arbitrary<infer Value> ? Value : never
const overtaken = (operation: History[`operation`]) =>
  `a peer ${operation} overtakes a captured eager reload baseline`

async function recordReload(history: History) {
  const database = new DatabaseSync(`:memory:`)
  const collectionId = `eager-reload-peer`
  const target = { kind: `eager` as const, collectionId }
  const adapter = new SQLiteCorePersistenceAdapter({
    driver: createSerializedNodeSqliteDriver(database),
    schemaVersion: 1,
    pullSinceReloadThreshold: 0,
  })
  const coordinator = createCoordinatorHarness()
  coordinator.pullSince = async (_id, version) => ({
    type: `rpc:pullSince:res`,
    rpcId: `eager-reload-gap`,
    ok: true,
    latestTerm: 1,
    latestSeq: 2,
    ...(await adapter.pullSince(target, version)),
  })
  const capture = createEventGate()
  const release = createEventGate()
  let armed = false
  let capturedRow: string | null = null
  const runInScope = adapter.runInHydrationScope.bind(adapter)
  adapter.runInHydrationScope = (run) =>
    runInScope((scoped) =>
      run({
        ...scoped,
        loadResumeSnapshot: async (...args) => {
          const rowsRequested = armed && args[1]?.includeRows !== false
          if (rowsRequested) armed = false
          const snapshot = await scoped.loadResumeSnapshot(...args)
          if (rowsRequested) {
            capturedRow =
              (snapshot.rows[0]?.value as Todo | undefined)?.title ?? null
            capture.resolve()
            await release.promise
          }
          return snapshot
        },
      }),
    )
  const sourceOpened = createEventGate()
  let sourceRuns = 0
  let scan: (() => Promise<ReadonlyArray<{ value: unknown }>>) | undefined
  const collection = createCollection(
    persistedCollectionOptions<Todo, string>({
      id: collectionId,
      getKey: (row) => row.id,
      sync: {
        sync: ({ markReady, metadata }) => {
          scan = metadata?.persistence?.scanPersistedRows
          if (++sourceRuns === 2) sourceOpened.resolve()
          markReady()
        },
      },
      persistence: { adapter, coordinator },
    }),
  )
  const oldRow = { id: `target`, title: `old:${history.label}` }
  const nextRow = { id: `target`, title: `new:${history.label}` }
  const removed = history.operation === `delete`
  let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
  return withOracleCleanup(async () => {
    await adapter.applyCommittedTx(target, {
      txId: `initial`,
      term: 1,
      seq: 1,
      rowVersion: 1,
      mutations: [{ type: `insert`, key: oldRow.id, value: oldRow }],
    })
    await collection.preload()
    const before = collection.get(oldRow.id)?.title ?? null
    let seen = before
    const publications: Array<string | null> = [before]
    subscription = collection.subscribeChanges((changes) => {
      for (const change of changes) {
        if (change.key !== oldRow.id) continue
        seen = change.type === `delete` ? null : change.value.title
      }
      publications.push(seen)
    })
    armed = true
    const reload = collection.reload()
    void reload.catch(() => undefined)
    await atPersistedOracleCheckpoint(
      capture.promise,
      `captured SQLite baseline held`,
    )
    await atPersistedOracleCheckpoint(
      sourceOpened.promise,
      `replacement source opened`,
    )
    if (!scan)
      throw new Error(`The eager source did not receive a persisted scan`)
    await adapter.applyCommittedTx(target, {
      txId: `peer`,
      term: 1,
      seq: 2,
      rowVersion: 2,
      mutations: removed
        ? [{ type: `delete`, key: oldRow.id, value: oldRow }]
        : [{ type: `insert`, key: nextRow.id, value: nextRow }],
    })
    coordinator.emit(
      {
        type: `tx:committed`,
        term: 1,
        seq: 2,
        txId: `peer`,
        latestRowVersion: 2,
        requiresFullReload: false,
        changedRows: removed ? [] : [{ key: nextRow.id, value: nextRow }],
        deletedKeys: removed ? [oldRow.id] : [],
      },
      `remote-node`,
      collectionId,
    )
    // This public adapter operation waits behind any admitted notice apply
    // turn. Its result separately proves the peer already committed in SQLite.
    const durable = await atPersistedOracleCheckpoint(
      scan(),
      `peer durable state observed`,
    )
    const whileHeld = collection.get(oldRow.id)?.title ?? null
    release.resolve()
    await atPersistedOracleCheckpoint(reload, `eager reload settled`)
    await atPersistedOracleCheckpoint(scan(), `peer application settled`)
    return {
      capturedRow,
      durable: (durable[0]?.value as Todo | undefined)?.title ?? null,
      whileHeld,
      final: collection.get(oldRow.id)?.title ?? null,
      publications,
      error: collection.health.error?.message,
    }
  }, [
    release.resolve,
    () => subscription?.unsubscribe(),
    () => collection.cleanup(),
    () => database.close(),
  ])
}

type Result = Awaited<ReturnType<typeof recordReload>>

oracleProperty({
  id: `persistence.eager-reload-peer-publication`,
  owns: [`src/persisted.ts#PersistedCollectionRuntime.onCoordinatorMessage`],
  law: {
    statement: `An older captured baseline cannot undo a newer published peer commit.`,
    authority: `Collection reload and public snapshot laws in the glossary, and RFC #1659 applied persistence ordering.`,
    limits: `One eager SQLite Collection on the unscheduled adapter. A real durable peer commit and a controlled coordinator delivery.`,
  },
  histories: {
    arbitrary,
    runs: 3,
    fixedSeeds: [2139],
    states: operations.map(overtaken),
    constructed: operations.map((operation) => ({
      name: overtaken(operation),
      enters: [overtaken(operation)],
      build: (history: History) => ({ ...history, operation }),
    })),
  },
  model: (history) => ({
    initial: `old:${history.label}`,
    final: history.operation === `delete` ? null : `new:${history.label}`,
  }),
  driver: async (history, observe) =>
    observe(`reload`, await recordReload(history)),
  reached: (history, trace) => {
    const result = trace[0]?.value as Result | undefined
    return result?.capturedRow === `old:${history.label}` &&
      result.durable ===
        (history.operation === `delete` ? null : `new:${history.label}`)
      ? [overtaken(history.operation)]
      : []
  },
  check: (_history, trace, expected) => {
    const result = trace[0]?.value as Result | undefined
    if (!result)
      return violation(`reload`, `missing Collection observations`, law)
    const sequence = [...result.publications, result.final]
    const firstFinal = sequence.indexOf(expected.final)
    if (
      sequence[0] !== expected.initial ||
      firstFinal < 0 ||
      sequence
        .slice(0, firstFinal)
        .some((value) => value !== expected.initial) ||
      sequence.slice(firstFinal).some((value) => value !== expected.final) ||
      ![expected.initial, expected.final].includes(result.whileHeld) ||
      result.error
    )
      return violation(
        `peer publication during eager reload`,
        JSON.stringify(result),
        law,
      )
    return pass
  },
})
