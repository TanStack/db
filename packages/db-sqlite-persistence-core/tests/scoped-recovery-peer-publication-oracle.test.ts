/**
 * This oracle owns, over real SQLite with one active source demand, the promise
 * that scoped recovery keeps a row the current source supplied, checked on the
 * public rows while a peer writes outside the demand. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`.
 *
 * ```ts
 * a peer write outside the active demand during scoped recovery // → keeps the applied source row
 * a notice gap                                                  // → may prompt another source answer, but the row stays until that answer exists
 * ```
 *
 * Real SQLite and one active source demand during scoped recovery. An
 * off-demand peer write cannot retire a row supplied by the current source.
 * A notice gap is allowed to prompt another source answer. It cannot justify
 * losing the row before that answer exists. */
import { fc } from '@fast-check/vitest'
import { createCollection } from '@tanstack/db'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import {
  SQLiteCorePersistenceAdapter,
  SingleProcessCoordinator,
  persistedCollectionOptions,
} from '../src'
import { createSerializedNodeSqliteDriver } from './helpers/node-sqlite-driver'
import { filterQuery } from './helpers/demand-coverage-driver'
import {
  atPersistedOracleCheckpoint,
  createCoordinatorHarness,
  createEventGate,
} from './persisted-support'
import type { Row } from './helpers/demand-coverage-driver'
import type {
  PersistedCollectionCoordinator,
  PersistedStorageTarget,
} from '../src'
import type { SyncConfig } from '@tanstack/db'

const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)
const law = `scoped recovery holds an applied demand row`
const notices = [`contiguous`, `gap`] as const
const arbitrary = fc.record({
  notice: fc.constantFrom(...notices),
  rank: fc.nat(50),
})
type History = (typeof arbitrary extends fc.Arbitrary<infer Value>
  ? Value
  : never) & {
  holdPull?: true
}
const state = (notice: History[`notice`]) =>
  `a ${notice} peer notice reaches an active recovered demand`

async function recordScopedNotice({ notice, rank, holdPull }: History) {
  const database = new DatabaseSync(`:memory:`)
  const adapter = new SQLiteCorePersistenceAdapter({
    driver: createSerializedNodeSqliteDriver(database),
    schemaVersion: 1,
    pullSinceReloadThreshold: 0,
  })
  const bus = createCoordinatorHarness()
  const local = new SingleProcessCoordinator()
  const registerAdapter = local.setAdapterForCollection.bind(local)
  const coordinator: PersistedCollectionCoordinator = Object.assign(local, {
    subscribe: bus.subscribe,
  })
  let target: Extract<PersistedStorageTarget, { kind: `managed` }> | undefined
  coordinator.setAdapterForCollection = (
    storageCollectionId,
    _adapter,
    claimId,
  ) => {
    registerAdapter(storageCollectionId, _adapter)
    if (claimId) target = { kind: `managed`, storageCollectionId, claimId }
  }
  let pulled = false
  const pullEntered = createEventGate()
  const releasePull = createEventGate()
  let pullReturned = false
  coordinator.pullSince = async (_id, version) => {
    if (!target) throw new Error(`No current SQLite storage claim`)
    pulled = true
    pullEntered.resolve()
    const response = {
      type: `rpc:pullSince:res` as const,
      rpcId: `recovered-demand-gap`,
      ok: true as const,
      ...position,
      ...(await adapter.pullSince(target, version)),
    }
    if (holdPull) await releasePull.promise
    pullReturned = true
    return response
  }
  let position = { latestTerm: 0, latestSeq: 0 }
  let source!: Parameters<SyncConfig<Row, string>[`sync`]>[0]
  const started = createEventGate()
  const loadStarted = createEventGate()
  const releaseLoads = createEventGate()
  const releaseLaterLoad = createEventGate()
  let firstLoad = true
  const fresh = { id: `fresh`, group: `a`, rank, value: `provider` }
  const collection = createCollection(
    persistedCollectionOptions<Row, string>({
      id: `peer-scoped-recovery`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync: (params) => {
          source = params
          started.resolve()
          params.markReady()
          return {
            loadSubset: () => {
              if (!firstLoad) return releaseLaterLoad.promise
              firstLoad = false
              loadStarted.resolve()
              return releaseLoads.promise
            },
          }
        },
      },
      persistence: { adapter, coordinator },
    }),
  )
  const query = filterQuery(collection, `a`)
  const publications: Array<Array<{ id: string; rank: number }>> = []
  let subscription: ReturnType<typeof query.subscribeChanges> | undefined
  return withOracleCleanup(async () => {
    collection.startSyncImmediate()
    await atPersistedOracleCheckpoint(
      started.promise,
      `on-demand source opened`,
    )
    const recovery = source.metadata?.persistence?.startScopedRecovery
    if (!recovery) throw new Error(`The source has no scoped recovery`)
    await atPersistedOracleCheckpoint(recovery(), `scoped recovery opened`)
    const ready = query.preload()
    void ready.catch(() => undefined)
    await atPersistedOracleCheckpoint(
      loadStarted.promise,
      `fresh source was asked for the demand`,
    )
    source.begin()
    source.write({ type: `insert`, value: fresh })
    await atPersistedOracleCheckpoint(
      Promise.resolve(source.commit()),
      `fresh row applied`,
    )
    releaseLoads.resolve()
    await atPersistedOracleCheckpoint(ready, `fresh demand settled`)
    // The source's later answer remains held. Every query publication during
    // this interval must therefore retain the already applied demand row.
    subscription = query.subscribeChanges(
      () => {
        publications.push(
          query.toArray.map(({ id, rank: value }) => ({ id, rank: value })),
        )
      },
      { includeInitialState: false },
    )
    const before = collection.get(fresh.id)?.rank
    if (!target) throw new Error(`No rotated SQLite storage claim`)
    const snapshot = await adapter.loadResumeSnapshot(target, {
      includeRows: false,
    })
    const writes = notice === `gap` ? 2 : 1
    const term = snapshot.latestTerm || 1
    for (let offset = 1; offset <= writes; offset++) {
      const peer = { ...fresh, id: `peer-${offset}`, group: `b` }
      await adapter.applyCommittedTx(target, {
        txId: peer.id,
        term,
        seq: snapshot.latestSeq + offset,
        rowVersion: snapshot.latestRowVersion + offset,
        mutations: [{ type: `insert`, key: peer.id, value: peer }],
      })
    }
    position = { latestTerm: term, latestSeq: snapshot.latestSeq + writes }
    const peer = { ...fresh, id: `peer-${writes}`, group: `b` }
    bus.emit(
      {
        type: `tx:committed`,
        term,
        seq: position.latestSeq,
        txId: peer.id,
        latestRowVersion: snapshot.latestRowVersion + writes,
        requiresFullReload: false,
        changedRows: [{ key: peer.id, value: peer }],
        deletedKeys: [],
      },
      `remote-node`,
      target.storageCollectionId,
    )
    const scan = source.metadata?.persistence?.scanPersistedRows
    if (!scan) throw new Error(`The source has no persisted scan`)
    let scanSettled = false
    let scanSettledWhileHeld = false
    let pullReturnedAtScanCompletion = false
    if (holdPull)
      await atPersistedOracleCheckpoint(pullEntered.promise, `gap pull entered`)
    const scanning = scan().then((rows) => {
      scanSettled = true
      pullReturnedAtScanCompletion = pullReturned
      return rows
    })
    if (holdPull) {
      // This is a bounded diagnostic of the disputed barrier, not a latency
      // promise. The real held pull must enter before the scan is admitted.
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      scanSettledWhileHeld = scanSettled
      releasePull.resolve()
    }
    const durable = await atPersistedOracleCheckpoint(
      scanning,
      `peer notice turn and durable peer row`,
    )
    return {
      before,
      pulled,
      peerDurable: durable.some(({ key }) => key === peer.id),
      after: collection.get(fresh.id)?.rank,
      query: query.toArray.map((row) => row.id),
      error: collection.health.error?.message,
      publications,
      scanSettledWhileHeld,
      pullReturnedBeforeScanCompleted: pullReturnedAtScanCompletion,
    }
  }, [
    releasePull.resolve,
    releaseLoads.resolve,
    releaseLaterLoad.resolve,
    () => subscription?.unsubscribe(),
    () => query.cleanup(),
    () => collection.cleanup(),
    () => database.close(),
  ])
}

type Result = Awaited<ReturnType<typeof recordScopedNotice>>

oracleProperty({
  id: `persistence.scoped-recovery-peer-publication`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  law: {
    statement: `A peer write outside an active demand preserves its applied source row during scoped recovery.`,
    authority: `The scoped recovery contract in Electric collection cleanup and resume safety and applied settlement in the persisted acquisition law.`,
    limits: `One local owner, real SQLite, one predicate, controlled peer notice, and no newer source answer.`,
  },
  histories: {
    arbitrary,
    runs: 3,
    fixedSeeds: [2139],
    states: notices.map(state),
    constructed: notices.map((notice) => ({
      name: state(notice),
      enters: [state(notice)],
      build: (history: History) => ({ ...history, notice }),
    })),
  },
  model: (history) => history.rank,
  driver: async (history, observe) =>
    observe(`peer notice`, await recordScopedNotice(history)),
  reached: (history, trace) => {
    const result = trace[0]?.value as Result | undefined
    return result?.before === history.rank &&
      result.peerDurable &&
      result.pulled === (history.notice === `gap`)
      ? [state(history.notice)]
      : []
  },
  check: (_history, trace, rank) => {
    const result = trace[0]?.value as Result | undefined
    if (
      result?.publications.some(
        (rows) =>
          rows.length !== 1 || rows[0]?.id !== `fresh` || rows[0].rank !== rank,
      )
    )
      return violation(
        `recovered demand publication`,
        JSON.stringify(result.publications),
        `recovered demand stays published`,
      )
    if (
      result?.after !== rank ||
      result.query.length !== 1 ||
      result.query[0] !== `fresh` ||
      result.error
    )
      return violation(
        `recovered demand after unrelated peer write`,
        JSON.stringify(result),
        law,
      )
    return pass
  },
  // v86 showed the endpoint-only check accepting these transient losses.
  // Retain them against the comparison at each publication.
  calibrations: notices.map((notice) => ({
    name: `a transient missing row is rejected after ${notice}`,
    law: `recovered demand stays published`,
    history: { constructed: state(notice) },
    corrupt: (trace) =>
      trace.map((entry) => ({
        ...entry,
        value: {
          ...(entry.value as Result),
          publications: [
            [],
            (entry.value as Result).publications.at(-1) ?? [
              { id: `fresh`, rank: (entry.value as Result).after },
            ],
          ],
        },
      })),
  })),
})

// CodeRabbit's scan-order claim is disputed by the shared apply mutex. This
// probe holds the actual pull response and observes the scan before release.
// It adopts no new recovery policy and adds no wait to the production path.
oracleProperty({
  id: `persistence.scoped-recovery-scan-barrier-probe`,
  owns: [`src/persisted.ts#PersistedCollectionRuntime.scanPersistedRows`],
  law: {
    statement: `The scoped-notice fixture's scan cannot finish while its preceding gap pull response is held.`,
    authority: `ORC-005 requires a demonstrated observation checkpoint; this is a fixture premise probe.`,
    limits: `One actual SQLite scan, a synchronously delivered notice and twenty microtask turns while the actual pull response stays held.`,
  },
  histories: [{ notice: `gap`, rank: 13, holdPull: true } as History],
  model: () => ({ held: false, returned: true }),
  driver: async (history, observe) =>
    observe(`scan barrier`, await recordScopedNotice(history)),
  check: (_history, trace, expected) => {
    const result = trace[0]?.value as Result | undefined
    return result?.pulled &&
      result.scanSettledWhileHeld === expected.held &&
      result.pullReturnedBeforeScanCompleted === expected.returned
      ? pass
      : violation(
          `scan barrier`,
          JSON.stringify(result),
          `preceding held pull fences scan`,
        )
  },
})
