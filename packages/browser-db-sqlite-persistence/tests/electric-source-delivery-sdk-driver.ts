/** Send authored wire replies through the actual Electric SDK and persistence. */
import { createCollection } from '@tanstack/db'
import { createDeferred } from '../../db/src/deferred'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { electricCollectionOptions } from '../../electric-db-collection/src/electric'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { createBrowserWASQLitePersistence } from '../src/browser-persistence'
import { persistedCollectionOptions } from '../src/index'
import { recordSourcePublications } from './electric-convergence-oracle'
import type { BrowserWASQLiteDatabase } from '../src/browser-persistence'

export type ElectricDelivery = {
  rows: [{ id: number; label: string }, { id: number; label: string }]
  initial: { id: number; label: string }
  initialOffset: string
  positions: [number, number]
  transport:
    `http` | `sse override` | `sse` | `experimental sse` | `sse fallback`
  withoutAbortAny: boolean
  preAborted: boolean
}
type Row = ElectricDelivery[`rows`][number]
const toRows = (values: Iterable<Row>) =>
  Array.from(values, ({ id, label }) => ({ id, label })).sort(
    (a, b) => a.id - b.id,
  )

export async function recordElectricDelivery(
  {
    initial,
    initialOffset,
    rows,
    positions,
    transport,
    withoutAbortAny,
    preAborted,
  }: ElectricDelivery,
  database: BrowserWASQLiteDatabase,
  handle: string,
) {
  const diagnostics: Array<() => unknown> = [() => database.close?.()]
  const feature = Object.getOwnPropertyDescriptor(AbortSignal, `any`)
  return retainOracleCleanupObservation(async () => {
    if (withoutAbortAny) {
      Reflect.deleteProperty(AbortSignal, `any`)
      diagnostics.push(() => {
        if (feature) Object.defineProperty(AbortSignal, `any`, feature)
      })
    }
    const featureAbsent = !(`any` in AbortSignal)
    const coordinator = new BrowserCollectionCoordinator({ dbName: handle })
    diagnostics.unshift(() => coordinator.dispose())
    const persistence = createBrowserWASQLitePersistence({
      database,
      coordinator,
    })
    const first = createDeferred<void>()
    const second = createDeferred<void>()
    const pending = createDeferred<{
      signal: AbortSignal
      offset: string | null
      currentHandle: boolean
    }>()
    const controller = new AbortController()
    if (preAborted) controller.abort()
    const externalWasAborted = controller.signal.aborted
    diagnostics.unshift(
      () => first.resolve(),
      () => second.resolve(),
    )
    const delivered: Array<string> = []
    let attemptedSse = false
    let requested = false
    const onHTTP = transport !== `sse` && transport !== `experimental sse`
    // The SDK can prefetch an HTTP response while requesting the same offset.
    // Consecutive deliveries of the same response establish one wire position.
    const recordDelivery = (position: string) => {
      if (delivered.at(-1) !== position) delivered.push(position)
    }
    const positionsOnWire = positions.map((lsn) => `${lsn}_0`)
    const baseline = initialOffset
    const headers = (offset: string) => ({
      'electric-schema': JSON.stringify({
        id: { type: `int4` },
        label: { type: `text` },
      }),
      'electric-offset': offset,
      'electric-handle': handle,
      'electric-cursor': `0`,
    })
    const events = (index: 0 | 1) => {
      const row = rows[index]
      return [
        {
          key: String(row.id),
          value: row,
          headers: { operation: `insert`, txids: [row.id] },
        },
        {
          headers: {
            control: `up-to-date`,
            global_last_seen_lsn: String(
              positions[index] + (onHTTP ? 5000 : 0),
            ),
          },
        },
      ]
    }
    const source = electricCollectionOptions<Row>({
      id: `items`,
      getKey: (row) => row.id,
      shapeOptions: {
        url: `http://electric.test/v1/shape`,
        params: { table: handle },
        signal: controller.signal,
        ...(transport === `sse` || transport === `sse fallback`
          ? { liveSse: true }
          : {}),
        ...(transport === `experimental sse`
          ? { experimentalLiveSse: true }
          : {}),
        ...(transport === `sse override`
          ? { liveSse: false, experimentalLiveSse: true }
          : {}),
        fetchClient: async (input, init) => {
          requested = true
          const request = new URL(
            typeof input === `string` || input instanceof URL
              ? input
              : input.url,
          )
          const live = request.searchParams.get(`live_sse`) === `true`
          const offset = request.searchParams.get(`offset`)
          if (!offset || offset === `-1`)
            return Response.json(
              [
                {
                  key: String(initial.id),
                  value: initial,
                  headers: { operation: `insert` },
                },
                { headers: { control: `up-to-date` } },
              ],
              { headers: headers(baseline) },
            )
          attemptedSse ||= live
          if (offset === baseline && live && transport === `sse fallback`) {
            // A proxy can close an SSE response before sending any events.
            // The SDK itself decides when to fall back to long polling.
            return new Response(
              new ReadableStream({
                start: (stream) => stream.close(),
              }),
              {
                headers: {
                  ...headers(baseline),
                  'content-type': `text/event-stream`,
                },
              },
            )
          }
          if (offset === baseline && live && !onHTTP) {
            await first.promise
            const chunk = new TextEncoder().encode(
              [...events(0), ...events(1)]
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(``),
            )
            return new Response(
              new ReadableStream({
                pull(stream) {
                  recordDelivery(`coalesced SSE`)
                  stream.enqueue(chunk)
                  stream.close()
                },
              }),
              {
                headers: {
                  ...headers(baseline),
                  'content-type': `text/event-stream`,
                },
              },
            )
          }
          if (!live && onHTTP) {
            const index =
              offset === baseline
                ? 0
                : offset === positionsOnWire[0]
                  ? 1
                  : undefined
            if (index !== undefined) {
              await (index === 0 ? first.promise : second.promise)
              recordDelivery(positionsOnWire[index]!)
              return Response.json(events(index), {
                headers: headers(positionsOnWire[index]!),
              })
            }
          }
          return new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal
            if (!signal)
              throw new Error(`Electric fetch requires an abort signal`)
            pending.resolve({
              signal,
              offset,
              currentHandle: request.searchParams.get(`handle`) === handle,
            })
            if (signal.aborted) reject(signal.reason)
            else
              signal.addEventListener(`abort`, () => reject(signal.reason), {
                once: true,
              })
          })
        },
      },
    })
    const applied: Array<Promise<unknown>> = []
    const collection = createCollection(
      persistedCollectionOptions({
        ...source,
        sync: {
          ...source.sync,
          sync: (params: Parameters<typeof source.sync.sync>[0]) =>
            source.sync.sync({
              ...params,
              commit: (...args) => {
                const receipt = params.commit(...args)
                const application = Promise.resolve(receipt)
                applied.push(application)
                void application.catch(() => undefined)
                return receipt
              },
            }),
        },
        persistence,
      }),
    )
    diagnostics.unshift(() => collection.cleanup())
    try {
      await collection.preload()
    } catch (error) {
      if (preAborted) {
        // Preload can reject before the SDK's asynchronous startup reaches
        // fetch. Give the SDK its startup turn before sampling the request.
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      return {
        featureAbsent,
        externalWasAborted,
        requested,
        startupError: String(error),
        startupErrorName: error instanceof Error ? error.name : undefined,
        cleanupErrors: [] as ReadonlyArray<string>,
      }
    }

    const publication = recordSourcePublications(
      toRows(collection.base.values()),
    )
    const subscription = collection.subscribeChanges(
      (changes) =>
        publication.record(changes, toRows(collection.base.values())),
      { includeInitialState: false },
    )
    diagnostics.unshift(() => subscription.unsubscribe())
    const waits = rows.map((row) =>
      collection.utils.awaitTxId(row.id, 5_000).then(
        () => true,
        () => false,
      ),
    )
    const read = async () => {
      // The SDK can acknowledge a write ahead of Collection application. Read
      // both stores only after every receipt issued at this delivery has settled.
      await Promise.all(applied)
      const snapshot = await persistence.adapter.loadResumeSnapshot({
        kind: `eager`,
        collectionId: `items`,
      })
      const resume = snapshot.collectionMetadata.find(
        ({ key }) => key === `electric:resume`,
      )?.value as { handle?: string; offset?: string } | undefined
      return {
        publicRows: toRows(collection.base.values()),
        durableRows: toRows(snapshot.rows.map(({ value }) => value as Row)),
        subscriberRows: publication.rows(),
        cursor: {
          offset: resume?.offset,
          currentHandle: resume?.handle === handle,
        },
        compatible: snapshot.sourceProgressCompatible,
        error: collection.health.error?.message,
      }
    }
    const startup = await read()
    first.resolve()
    let intermediate: Awaited<ReturnType<typeof read>> | undefined
    if (onHTTP) {
      await waits[0]
      intermediate = await read()
      second.resolve()
    }
    const acknowledgements = await Promise.all(waits)
    const settled = await read()
    let cancellation:
      | {
          requestAborted: boolean
          waitError: string | undefined
          offset: string | null
          currentHandle: boolean
          status: string
          healthError: string | undefined
        }
      | undefined
    if (onHTTP && acknowledgements.every(Boolean)) {
      let timeout: ReturnType<typeof setTimeout> | number | undefined
      const request = await Promise.race([
        pending.promise,
        new Promise<undefined>((resolve) => {
          timeout = setTimeout(resolve, 5_000)
        }),
      ]).finally(() => clearTimeout(timeout))
      if (request && !request.signal.aborted) {
        const stopped = createDeferred<string>()
        const unsubscribe = collection.on(`health:change`, () => {
          const error = collection.health.error
          if (error) stopped.resolve(error.name)
        })
        const wait = collection.utils.awaitTxId(999, 5_000).then(
          () => undefined,
          (error: unknown) => (error as Error).name,
        )
        controller.abort()
        const healthError = await Promise.race([
          stopped.promise,
          new Promise<undefined>((resolve) => {
            timeout = setTimeout(resolve, 1_000)
          }),
        ]).finally(() => {
          unsubscribe()
          clearTimeout(timeout)
        })
        cancellation = {
          requestAborted: request.signal.aborted,
          waitError: await wait,
          offset: request.offset,
          currentHandle: request.currentHandle,
          status: collection.status,
          healthError,
        }
      }
    }
    return {
      featureAbsent,
      externalWasAborted,
      requested,
      attemptedSse,
      delivered,
      acknowledgements,
      startup,
      intermediate,
      settled,
      publications: publication.take(),
      cancellation,
      cleanupErrors: [] as ReadonlyArray<string>,
    }
  }, diagnostics)
}
