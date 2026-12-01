/** Drive an ordinary Electric log reset through the SDK and native SQLite. */
import { IR, createCollection } from '@tanstack/db'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { electricCollectionOptions } from '../../electric-db-collection/src/electric'
import { atCheckpoint } from '../../electric-db-collection/tests/electric-oracle-lifecycle'
import {
  controlledHttp,
  deferred,
  headers,
} from '../../electric-db-collection/tests/sdk-http'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { createBrowserWASQLitePersistence } from '../src/browser-persistence'
import { persistedCollectionOptions } from '../src/index'
import type { Item } from '../../electric-db-collection/tests/sdk-http'
import type { BrowserWASQLiteDatabase } from '../src/browser-persistence'

export type ElectricResetDelivery = {
  name: string
  next: `interrupt` | `complete`
}

export async function recordElectricResetDelivery(
  plan: ElectricResetDelivery,
  database: BrowserWASQLiteDatabase,
  databaseId: string,
) {
  const cleanup: Array<() => unknown> = [() => database.close?.()]
  return retainOracleCleanupObservation(async () => {
    const coordinator = new BrowserCollectionCoordinator({ dbName: databaseId })
    cleanup.unshift(() => coordinator.dispose())
    const persistence = createBrowserWASQLitePersistence({
      database,
      coordinator,
    })
    const setAdapter = coordinator.setAdapterForCollection.bind(coordinator)
    let claim: { storageCollectionId: string; claimId: string } | undefined
    coordinator.setAdapterForCollection = (
      storageCollectionId,
      adapter,
      claimId,
    ) => {
      if (claimId) claim = { storageCollectionId, claimId }
      setAdapter(storageCollectionId, adapter, claimId)
    }
    const http = controlledHttp()
    cleanup.unshift(() => http.close())
    const admitted = deferred<void>()
    const releaseSubset = deferred<void>()
    cleanup.unshift(() => releaseSubset.resolve())
    const open = (holdSubset = false) => {
      const source = electricCollectionOptions<Item>({
        id: `items`,
        syncMode: `on-demand`,
        getKey: ({ id }) => id,
        shapeOptions: {
          url: `http://electric.test/v1/shape`,
          params: { table: databaseId },
          fetchClient: http.fetchClient,
          liveSse: false,
        },
      })
      const collection = createCollection(
        persistedCollectionOptions({
          ...source,
          sync: {
            ...source.sync,
            sync: (controls) => {
              const result = source.sync.sync(controls)
              if (!holdSubset) return result
              if (!result || typeof result === `function` || !result.loadSubset)
                throw new Error(
                  `Expected the ordinary on-demand Electric adapter`,
                )
              const loadSubset = result.loadSubset
              return {
                ...result,
                loadSubset: async (options) => {
                  admitted.resolve()
                  await releaseSubset.promise
                  await loadSubset(options)
                },
              }
            },
          },
          persistence,
        }),
      )
      cleanup.unshift(() => collection.cleanup())
      collection.startSyncImmediate()
      return collection
    }
    const read = async () => {
      if (!claim) throw new Error(`The SDK Collection did not claim SQLite`)
      const stored = await persistence.adapter.loadResumeSnapshot(
        { kind: `managed`, ...claim },
        { cacheGenerationClaimId: claim.claimId },
      )
      const resume = stored.collectionMetadata.find(
        ({ key }) => key === `electric:resume`,
      )?.value as { kind: string; handle?: string; offset?: string } | undefined
      return {
        rows: stored.rows.map(({ value }) => value as Item),
        resume: resume && {
          kind: resume.kind,
          handle: resume.handle,
          offset: resume.offset,
        },
      }
    }
    const collection = open(true)
    const start = await atCheckpoint(http.take(), `original shape log`)
    const offset = (request: typeof start) =>
      request.url.searchParams.get(`offset`)
    const handle = (request: typeof start) =>
      request.url.searchParams.get(`handle`)
    const upToDate = (position: number) => ({
      headers: {
        control: `up-to-date`,
        global_last_seen_lsn: String(position),
      },
    })
    start.respond(Response.json([upToDate(10)], { headers: headers(10) }))
    const openLog = await atCheckpoint(http.take(), `original live poll`)
    const ordinary = offset(openLog) === `10_0` && handle(openLog) === `shape`
    // New hydrations wait for the log's open transaction. This demand
    // reaches its adapter before the reset, then waits before it calls the
    // SDK so the old pending poll can deliver a genuine 409.
    const loading = Promise.resolve(
      collection._sync.loadSubset({
        where: new IR.Func(`eq`, [new IR.PropRef([`id`]), new IR.Value(2)]),
      }),
    ).then(
      () => undefined,
      (error: unknown) => String(error),
    )
    await atCheckpoint(admitted.promise, `subset admitted before reset`)
    openLog.respond(
      Response.json([{ headers: { control: `must-refetch` } }], {
        status: 409,
        headers: { 'electric-handle': `replacement` },
      }),
    )
    const resetLog = await atCheckpoint(http.take(), `replacement shape log`)
    const replacement = (position: number) => ({
      ...headers(position),
      'electric-handle': `replacement`,
    })
    const insert = (id: number) => ({
      key: String(id),
      value: { id: String(id), name: plan.name },
      headers: { operation: `insert` },
    })
    const before = await read()
    const partialHeaders = new Headers(replacement(20))
    partialHeaders.delete(`electric-up-to-date`)
    resetLog.respond(Response.json([insert(1)], { headers: partialHeaders }))
    const heldLog = await atCheckpoint(http.take(), `remaining replacement log`)
    releaseSubset.resolve()
    const subset = await atCheckpoint(
      http.take(true),
      `replacement subset request`,
    )
    subset.respond(
      Response.json(
        {
          metadata: {
            xmin: `20`,
            xmax: `25`,
            xip_list: [],
            database_lsn: `20`,
            snapshot_mark: 1,
          },
          data: [insert(2)],
        },
        { headers: replacement(20) },
      ),
    )
    const loadError = await atCheckpoint(loading, `replacement subset applied`)
    const during = await read()
    const publicSubset = collection.base.get(2)
    let completed: Awaited<ReturnType<typeof read>> | undefined
    let restartedAt:
      { offset: string | null; handle: string | null } | undefined
    if (plan.next === `complete`) {
      const live = await atCheckpoint(
        http.take(),
        `live poll resumed after subset`,
      )
      live.respond(Response.json([upToDate(30)], { headers: replacement(30) }))
      await atCheckpoint(http.take(), `completed replacement resumes its log`)
      completed = await read()
    } else {
      await collection.cleanup()
      open()
      const request = await atCheckpoint(
        http.take(),
        `interrupted reset reopens`,
      )
      restartedAt = { offset: offset(request), handle: handle(request) }
    }
    return {
      ordinary,
      replacementRequested:
        offset(heldLog) === `20_0` && handle(heldLog) === `replacement`,
      before: before.resume?.kind,
      during: during.resume?.kind,
      completed: completed?.resume,
      restartedAt,
      loadError,
      publicSubset,
      durableSubset: during.rows.find(({ id }) => id === 2),
      cleanupErrors: [] as ReadonlyArray<string>,
    }
  }, cleanup)
}
