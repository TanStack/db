/** Installed-SDK causal-health receiver; no expected health rule lives here. */
import { createCollection, createTransaction } from '@tanstack/db'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { electricCollectionOptions } from '../../electric-db-collection/src/electric'
import {
  atCheckpoint,
  atSetupCheckpoint,
} from '../../electric-db-collection/tests/electric-oracle-lifecycle'
import {
  controlledHttp,
  deferred,
} from '../../electric-db-collection/tests/sdk-http'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { createBrowserWASQLitePersistence } from '../src/browser-persistence'
import { persistedCollectionOptions } from '../src/index'
import { createCausalOutageObservations } from './electric-causal-outage-observations'
import {
  causalOutageFaultHooks,
  recordCausalOutageBody,
} from './electric-causal-outage-recording'
import type { BrowserWASQLiteDatabase } from '../src/browser-persistence'
import type {
  CausalOutageFault,
  CausalOutageHistory,
  CausalOutageRecording,
  CausalOutageRow,
} from '../../electric-db-collection/tests/electric-causal-outage-oracle'

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

export async function recordElectricCausalOutageSDK(
  history: CausalOutageHistory,
  database: BrowserWASQLiteDatabase,
  databaseId: string,
  fault?: CausalOutageFault,
): Promise<CausalOutageRecording> {
  const cleanup: Array<() => unknown> = [() => database.close?.()]
  return retainOracleCleanupObservation(async () => {
    const coordinator = new BrowserCollectionCoordinator({ dbName: databaseId })
    cleanup.unshift(() => coordinator.dispose())
    const persistence = createBrowserWASQLitePersistence({
      database,
      coordinator,
    })
    const http = controlledHttp()
    cleanup.unshift(() => http.close())
    const observed = createCausalOutageObservations(history)
    const controller = new AbortController()
    const failingSignals = new WeakMap<AbortSignal, `A` | `B`>()
    let failedAttempt = deferred<void>()
    let freshness = 0
    const headers = (position: number, complete = true) => ({
      'electric-schema': JSON.stringify({
        id: { type: `int4` },
        label: { type: `text` },
      }),
      'electric-handle': `causal-shape`,
      'electric-offset': `${position}_0`,
      'electric-cursor': String(++freshness),
      ...(complete ? { 'electric-up-to-date': `true` } : {}),
    })
    const upToDate = (position: number) => ({
      headers: {
        control: `up-to-date`,
        global_last_seen_lsn: String(position),
      },
    })
    const change = (operation: `insert` | `update`, row: CausalOutageRow) => ({
      key: String(row.id),
      value: row,
      headers: { operation },
    })
    let transientHealth: (() => void) | undefined
    const source = electricCollectionOptions<CausalOutageRow>({
      id: `items`,
      syncMode: `eager`,
      getKey: ({ id }) => id,
      shapeOptions: {
        url: `http://electric.test/v1/shape`,
        params: { table: databaseId },
        signal: controller.signal,
        liveSse: false,
        backoffOptions: {
          initialDelay: 1,
          maxDelay: 2,
          multiplier: 1,
          // The real client's public hook runs after its configured fetch
          // rejects. It fences failed-attempt processing, never application.
          onFailedAttempt: () => failedAttempt.resolve(),
        },
        fetchClient: async (...args) => {
          try {
            const response = await http.fetchClient(...args)
            const name = response.headers.get(`x-oracle-response`)
            if (name === `U1`)
              observed.u1Response(
                response.headers.get(`electric-up-to-date`) === `true`,
              )
            if (name === `U2`) observed.received(name)
            return response
          } catch (error) {
            const signal = args[1]?.signal
            const outage = signal && failingSignals.get(signal)
            if (outage && !signal.aborted)
              observed.fetchFailure(outage, error)
            throw error
          }
        },
      },
    })
    const collection = createCollection(
      persistedCollectionOptions({
        ...source,
        sync: {
          ...source.sync,
          sync: (controls) => {
            transientHealth = () => {
              controls.reportHealthy(observed.failure(`A`))
              observed.report(observed.failure(`A`))
              controls.reportError(observed.failure(`A`))
            }
            let written: Array<CausalOutageRow> = []
            return source.sync.sync({
              ...controls,
              write: (...args) => {
                if (args[0].type !== `delete`) {
                  const row = args[0].value
                  written.push({ id: row.id, label: row.label })
                }
                return controls.write(...args)
              },
              commit: (...args) => {
                const committed = written
                written = []
                const receipt = controls.commit(...args)
                observed.receipt(receipt, committed)
                return receipt
              },
              reportError: (...args) => {
                observed.report(args[0])
                return controls.reportError(...args)
              },
            })
          },
        },
        persistence,
      }),
    )
    cleanup.unshift(() => collection.cleanup())
    cleanup.unshift(() => controller.abort())
    const loading = collection.preload()
    void loading.catch(() => undefined)
    let request = await atSetupCheckpoint(
      http.take(),
      `causal outage SDK initial baseline request`,
    )
    request.respond(
      Response.json([change(`insert`, observed.initial), upToDate(10)], {
        headers: headers(10),
      }),
    )
    await atCheckpoint(loading, `causal outage baseline ready`)
    await atCheckpoint(
      observed.registered(`baseline`),
      `causal outage baseline source receipt`,
    )
    await atCheckpoint(
      observed.applied(`baseline`),
      `causal outage baseline source applied`,
    )
    request = await atCheckpoint(
      http.take(),
      `causal outage initial live request`,
    )

    let laterFailuresProcessed = 0
    let holdEntered = false
    let optimistic: ReturnType<typeof createTransaction> | undefined
    const faults = causalOutageFaultHooks(fault, () => {
      if (!transientHealth)
        throw new Error(`The actual source controls were not captured`)
      transientHealth()
    })
    cleanup.unshift(faults.restoreClock)
    return recordCausalOutageBody(
      {
        publicSnapshot: () => ({
          rows: Array.from(collection.base.values(), ({ id, label }) => ({
            id,
            label,
          })).sort((a, b) => a.id - b.id),
          status: collection.status,
          terminalError: collection.health.error != null,
          ...observed.snapshot(collection.health.failureReason),
          laterFailuresProcessed,
          holdEntered,
          optimisticPersisting: optimistic?.state === `persisting`,
        }),
        healthSnapshot: () => observed.healthEvent(collection),
        subscribeHealth: (record) => collection.on(`health:change`, record),
        afterRead: faults.afterRead,
        readDurable: async () => {
          const stored = await persistence.adapter.loadResumeSnapshot({
            kind: `eager`,
            collectionId: `items`,
          })
          return stored.rows
            .map(({ value }) => {
              const row = value as CausalOutageRow
              return { id: row.id, label: row.label }
            })
            .sort((a, b) => a.id - b.id)
        },
      },
      async (sample) => {
        const failedRequests = async (outage: `A` | `B`, count: number) => {
          for (let attempt = 0; attempt < count; attempt++) {
            while (!request.isActive())
              request = await atCheckpoint(
                http.take(),
                `causal outage skips an already retired request`,
              )
            if (!request.signal || request.signal.aborted)
              throw new Error(
                `The authored failure has no active SDK request signal`,
              )
            const failedRequest = request
            failingSignals.set(request.signal, outage)
            failedAttempt = deferred<void>()
            request.reject(observed.failure(outage))
            await atCheckpoint(
              failedAttempt.promise,
              `causal outage ${outage} actual SDK failed-attempt callback`,
            )
            if (failedRequest.signal?.aborted)
              throw new Error(
                `The authored SDK request retired before its failed-attempt checkpoint`,
              )
            // Obtaining the next actual request chooses the next provider input;
            // it is not used as an application or failure-processing witness.
            request = await atCheckpoint(
              http.take(),
              `causal outage ${outage} failed request processed`,
            )
            if (outage === `B`) laterFailuresProcessed++
          }
          await nextTask()
        }
        await failedRequests(`A`, 5)
        await sample(`outage A`)
        faults.afterOutage()

        const release = deferred<void>()
        const entered = deferred<void>()
        cleanup.unshift(() => release.resolve())
        const apply = coordinator.requestApplyCommittedTx.bind(coordinator)
        let armed = history.hold === `acceptance`
        coordinator.requestApplyCommittedTx = async (...args) => {
          const establishesU1 =
            args[1].sourceProgress?.guard &&
            args[1].mutations.some(
              (mutation) =>
                mutation.type !== `delete` &&
                mutation.value.label === observed.older.label,
            )
          if (armed && establishesU1) {
            armed = false
            holdEntered = true
            entered.resolve()
            await release.promise
          }
          return apply(...args)
        }
        if (history.hold === `application`) {
          optimistic = createTransaction({ mutationFn: () => release.promise })
          optimistic.mutate(() =>
            collection.insert({
              id: history.key + 1000,
              label: `optimistic hold`,
            }),
          )
          cleanup.unshift(async () => {
            release.resolve()
            await optimistic?.when(`settled`)
          })
        }

        if (history.paged) {
          request.respond(
            Response.json([change(`update`, observed.initial)], {
              headers: { ...headers(20, false), 'x-oracle-response': `U1` },
            }),
          )
          request = await atCheckpoint(
            http.take(),
            `causal outage U1 partial page consumed`,
          )
        }
        request.respond(
          Response.json([change(`update`, observed.older), upToDate(30)], {
            headers: { ...headers(30), 'x-oracle-response': `U1` },
          }),
        )
        await atCheckpoint(
          observed.registered(`U1`),
          `causal outage U1 positive-write receipt`,
        )
        if (history.hold === `acceptance`)
          await atCheckpoint(
            entered.promise,
            `causal outage real acceptance hold`,
          )
        else {
          await atCheckpoint(
            observed.accepted(`U1`),
            `causal outage U1 actually accepted`,
          )
          holdEntered = true
        }
        await sample(`U1 held`)
        request = await atCheckpoint(
          http.take(),
          `causal outage request while U1 receipt held`,
        )
        await failedRequests(`B`, history.laterFailures)
        await sample(`later failures`)

        release.resolve()
        if (optimistic)
          await atCheckpoint(
            optimistic.when(`settled`),
            `causal outage real optimistic hold settled`,
          )
        await atCheckpoint(
          observed.applied(`U1`),
          `causal outage U1 original receipt applied`,
        )
        await nextTask()
        await sample(`U1 applied`)

        while (!request.isActive())
          request = await atCheckpoint(
            http.take(),
            `causal outage current recovery request`,
          )
        const requested = request.url.searchParams.get(`offset`)
        if (
          request.url.searchParams.get(`handle`) !== `causal-shape` ||
          ![`10_0`, `20_0`, `30_0`].includes(requested ?? ``)
        )
          throw new Error(
            `The finite causal provider cannot serve ${request.url.href}`,
          )
        // A catch-up prefetch can still ask from before U1. Supply its whole
        // authored suffix rather than assuming a particular SDK request queue.
        const recovery = [
          ...(requested === `30_0` ? [] : [change(`update`, observed.older)]),
          change(`update`, observed.recovery),
          upToDate(40),
        ]
        request.respond(
          Response.json(recovery, {
            headers: { ...headers(40), 'x-oracle-response': `U2` },
          }),
        )
        await atCheckpoint(
          observed.registered(`U2`),
          `causal outage U2 positive-write receipt`,
        )
        await atCheckpoint(
          observed.applied(`U2`),
          `causal outage U2 original receipt applied`,
        )
        await nextTask()
        await sample(`U2 applied`)
      },
    )
  }, cleanup)
}
