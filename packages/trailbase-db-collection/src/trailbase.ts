/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import {
  LoadSubsetOperationAbortedError,
  validateSyncPersistenceCapability,
  withCollectionConfigFactory,
} from '@tanstack/db'
import { isNotNull } from 'trailbase'
import {
  ExpectedDeleteTypeError,
  ExpectedInsertTypeError,
  ExpectedUpdateTypeError,
  TimeoutWaitingForIdsError,
} from './errors'
import type { OrderByClause } from '../../db/dist/esm/query/ir'
import type { CompareOp, Event, FilterOrComposite, RecordApi } from 'trailbase'

import type {
  BaseCollectionConfig,
  CollectionConfig,
  DeleteMutationFnParams,
  InsertMutationFnParams,
  LoadSubsetOptions,
  SyncConfig,
  SyncMode,
  UpdateMutationFnParams,
  UtilsRecord,
} from '@tanstack/db'

type ShapeOf<T> = Record<keyof T, unknown>
type Conversion<I, O> = (value: I) => O

type OptionalConversions<
  InputType extends ShapeOf<OutputType>,
  OutputType extends ShapeOf<InputType>,
> = {
  // Excludes all keys that require a conversation.
  [
    K in keyof InputType as InputType[K] extends OutputType[K] ? K : never
  ]?: Conversion<InputType[K], OutputType[K]>
}

type RequiredConversions<
  InputType extends ShapeOf<OutputType>,
  OutputType extends ShapeOf<InputType>,
> = {
  // Excludes all keys that do not strictly require a conversation.
  [
    K in keyof InputType as InputType[K] extends OutputType[K] ? never : K
  ]: Conversion<InputType[K], OutputType[K]>
}

type Conversions<
  InputType extends ShapeOf<OutputType>,
  OutputType extends ShapeOf<InputType>,
> = OptionalConversions<InputType, OutputType> &
  RequiredConversions<InputType, OutputType>

function convert<
  InputType extends ShapeOf<OutputType> & Record<string, unknown>,
  OutputType extends ShapeOf<InputType>,
>(
  conversions: Conversions<InputType, OutputType>,
  input: InputType,
): OutputType {
  const c = conversions as Record<string, Conversion<InputType, OutputType>>

  return Object.fromEntries(
    Object.keys(input).map((k: string) => {
      const value = input[k]
      return [k, c[k]?.(value as any) ?? value]
    }),
  ) as OutputType
}

function convertPartial<
  InputType extends ShapeOf<OutputType> & Record<string, unknown>,
  OutputType extends ShapeOf<InputType>,
>(
  conversions: Conversions<InputType, OutputType>,
  input: Partial<InputType>,
): Partial<OutputType> {
  const c = conversions as Record<string, Conversion<InputType, OutputType>>

  return Object.fromEntries(
    Object.keys(input).map((k: string) => {
      const value = input[k]
      return [k, c[k]?.(value as any) ?? value]
    }),
  ) as OutputType
}

export type TrailBaseSyncMode = SyncMode

/**
 * Configuration interface for Trailbase Collection
 */
export interface TrailBaseCollectionConfig<
  TItem extends ShapeOf<TRecord>,
  TRecord extends ShapeOf<TItem> = TItem,
  TKey extends string | number = string | number,
> extends Omit<
  BaseCollectionConfig<TItem, TKey>,
  `onInsert` | `onUpdate` | `onDelete` | `syncMode`
> {
  /**
   * Record API name
   */
  recordApi: RecordApi<TRecord>

  /**
   * The mode of sync to use for the collection.
   * @default `eager`
   */
  syncMode?: TrailBaseSyncMode

  parse: Conversions<TRecord, TItem>
  serialize: Conversions<TItem, TRecord>
}

export type AwaitTxIdFn = (txId: string, timeout?: number) => Promise<boolean>

export interface TrailBaseCollectionUtils extends UtilsRecord {
  cancel: () => void
}

export function trailBaseCollectionOptions<
  TItem extends ShapeOf<TRecord>,
  TRecord extends ShapeOf<TItem> = TItem,
  TKey extends string | number = string | number,
>(
  config: TrailBaseCollectionConfig<TItem, TRecord, TKey>,
): CollectionConfig<TItem, TKey, never, TrailBaseCollectionUtils> & {
  utils: TrailBaseCollectionUtils
} {
  const getKey = config.getKey

  const parse = (record: TRecord) =>
    convert<TRecord, TItem>(config.parse, record)
  const serialUpd = (item: Partial<TItem>) =>
    convertPartial<TItem, TRecord>(config.serialize, item)
  const serialIns = (item: TItem) =>
    convert<TItem, TRecord>(config.serialize, item)

  const internalSyncMode = config.syncMode ?? `eager`
  let fullSyncCompleted = false

  // Each sync run owns its confirmation collectors. A handler captures that
  // run before HTTP, so a replacement run cannot confirm an older request.
  let confirmations!: {
    controller: AbortController
    collectors: Set<(id: string) => void>
  }
  // Handler settlement drops optimism. Wait for HTTP and a fresh run-local
  // event, without awaiting the applied receipt that the handler can hold.
  async function confirmMutation(perform: () => Promise<Array<string>>) {
    const { controller, collectors } = confirmations
    const { signal } = controller
    signal.throwIfAborted()
    // Inserts learn their IDs from HTTP. Collect candidate events until then,
    // retaining established proof even if the run ends while HTTP is pending.
    const seen = new Set<string>()
    let receive = (id: string) => {
      seen.add(id)
    }
    const collect = (id: string) => receive(id)
    collectors.add(collect)
    let releaseWait: (() => void) | undefined
    try {
      const ids = await perform()
      const missing = new Set(ids.filter((id) => !seen.has(id)))
      if (missing.size === 0) return
      signal.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(signal.reason)
        const timer = setTimeout(
          () => reject(new TimeoutWaitingForIdsError(ids.toString())),
          120 * 1000,
        )
        signal.addEventListener(`abort`, onAbort, { once: true })
        releaseWait = () => {
          clearTimeout(timer)
          signal.removeEventListener(`abort`, onAbort)
        }
        // After HTTP, keep only missing IDs rather than unrelated event history.
        seen.clear()
        receive = (id) => {
          missing.delete(id)
          if (missing.size === 0) resolve()
        }
      })
    } finally {
      releaseWait?.()
      collectors.delete(collect)
    }
  }

  let eventReader: ReadableStreamDefaultReader<Event> | undefined
  const cancelEventReader = () => {
    if (eventReader) {
      // An already-errored stream rejects cancellation too. Cleanup still
      // retires its reader; that rejection must not escape as detached work.
      void eventReader.cancel().catch(() => undefined)
      eventReader.releaseLock()
      eventReader = undefined
    }
  }

  type SyncParams = Parameters<SyncConfig<TItem, TKey>[`sync`]>[0]
  const sync = {
    sync: (params: SyncParams) => {
      const { begin, write, commit, markReady, fail, collection } = params
      const persistence =
        params.metadata === undefined
          ? null
          : validateSyncPersistenceCapability(params.metadata.persistence)
      let cancelled = false
      const controller = new AbortController()
      const collectors = new Set<(id: string) => void>()
      confirmations = { controller, collectors }
      const cleanup = () => {
        cancelled = true
        controller.abort()
        settleListener()
        cancelEventReader()
      }

      // TrailBase cursors are opaque. Cache a cursor by its last fetched key
      // for callers that supply an established lastKey on a later request.
      // CollectionSubscription does not derive lastKey from local snapshots,
      // so its ordered requests use the offset fallback.
      const cursors = new Map<string | number, string>()

      let listening = false
      // Orders this run's change events against its list calls. Only loads
      // in flight compare against it, so it is kept only while one runs.
      let eventSequence = 0
      const eventSequenceByKey = new Map<TKey, number>()
      let loadsInFlight = 0
      // Settles when the listener runs, cannot start (with the failure), or
      // the session cleans up, so a waiting load never depends on the order
      // of their continuations.
      let settleListener!: (failure?: { error: unknown }) => void
      const listenerSettled = new Promise<{ error: unknown } | undefined>(
        (resolve) => {
          settleListener = resolve
        },
      )

      // Wait for the listener, but let the caller's abort end the wait even
      // when the subscription never resolves.
      async function waitForListener(signal: AbortSignal | undefined) {
        if (!signal) return listenerSettled
        let onAbort!: () => void
        const aborted = new Promise<undefined>((resolve) => {
          onAbort = () => resolve(undefined)
          signal.addEventListener(`abort`, onAbort, { once: true })
        })
        try {
          return await Promise.race([listenerSettled, aborted])
        } finally {
          // The request signal can outlive this wait; do not keep its listener.
          signal.removeEventListener(`abort`, onAbort)
        }
      }

      // Load (more) data.
      // A caller that aborts sees `AbortError`. Pages a commit accepted still
      // apply, and the load waits until they are visible; cleanup is quiet.
      // `everyRow` marks the eager load, which lists every row.
      async function load(opts: LoadSubsetOptions, everyRow = false) {
        if (cancelled) return
        if (opts.signal?.aborted) throw new LoadSubsetOperationAbortedError()
        if (!listening) {
          const failure = await waitForListener(opts.signal)
          if (cancelled) return
          if (opts.signal?.aborted) throw new LoadSubsetOperationAbortedError()
          if (failure) throw failure.error
        }

        const order = buildOrder(opts, config)
        const filters = buildFilters(opts, config)
        // A page boundary on the backend holds only when the backend filters
        // and orders exactly as the query does. Otherwise it would cut the
        // wrong rows, so read every row the sent filter selects instead.
        const paged = order.exact && filters.exact

        const lastKey = paged ? opts.cursor?.lastKey : undefined
        let cursor: string | undefined =
          lastKey !== undefined ? cursors.get(lastKey) : undefined
        let offset: number | undefined =
          paged && cursor === undefined && (opts.offset ?? 0) > 0
            ? opts.offset
            : undefined

        if (opts.limit !== undefined && opts.limit <= 0) {
          return
        }
        let remaining: number = paged
          ? (opts.limit ?? Number.MAX_VALUE)
          : Number.MAX_VALUE
        const appliedPages: Array<Promise<void>> = []
        const listed = new Set<TKey>()

        loadsInFlight++
        try {
          while (true) {
            const limit = Math.min(remaining, 256)
            let response
            // A change event after this point is newer than the page.
            const listedAfter = eventSequence
            try {
              response = await config.recordApi.list({
                pagination: {
                  limit,
                  offset,
                  cursor,
                },
                order: order.order,
                filters: filters.filters,
              })
            } catch (error) {
              if (cancelled) return
              if (opts.signal?.aborted) break
              throw error
            }
            if (cancelled) return
            // Check the signal before commit to discard a stale page.
            if (opts.signal?.aborted) break

            const length = response.records.length
            if (length === 0) {
              // Drained - read everything.
              break
            }

            begin()

            for (let i = 0; i < Math.min(length, remaining); ++i) {
              const value = parse(response.records[i]!)
              const key = getKey(value)
              listed.add(key)
              // The listener already applied a newer change for this row.
              if ((eventSequenceByKey.get(key) ?? 0) > listedAfter) continue
              // A page row is a full row. An update creates a missing row and
              // replaces a held one, including one an accepted event queued.
              write({ type: `update`, value })
            }

            // An accepted page always applies.
            const applied = commit(opts.signal)
            if (applied !== true) {
              appliedPages.push(applied)
            }
            if (cancelled || opts.signal?.aborted) break

            remaining -= length

            // Drained or read enough.
            if (length < limit || remaining <= 0) {
              // Core subscriptions cannot send lastKey, so retaining their
              // cursors only grows this cache. Direct callers can use the key
              // from a completed page as their next opaque boundary.
              if (
                response.cursor &&
                (opts.subscription === undefined || lastKey !== undefined)
              ) {
                cursors.set(
                  getKey(parse(response.records.at(-1)!)),
                  response.cursor,
                )
              }
              break
            }

            // Update params for next iteration.
            if (offset !== undefined) {
              offset += length
            } else {
              cursor = response.cursor
            }
          }
          // A reload keeps the retired run's rows, and the pages update them.
          // The eager load lists every row, so a held row that it did not
          // list and that no change event touched is gone.
          // Only the gone keys are collected, since a write during the walk
          // would change the entries it reads.
          if (everyRow && persistence) {
            // The complete list must also remove omitted rows whose persisted
            // restore was still pending while its pages arrived.
            await persistence.hydrateBaseline()
            if (cancelled) return
          }
          const gone: Array<TKey> = []
          if (everyRow)
            for (const [key] of collection._state.acceptedSyncedEntries())
              if (!listed.has(key) && !eventSequenceByKey.has(key))
                gone.push(key)
          if (gone.length > 0) {
            begin()
            for (const key of gone) write({ type: `delete`, key })
            const applied = commit()
            if (applied !== true) appliedPages.push(applied)
          }
        } finally {
          if (--loadsInFlight === 0) eventSequenceByKey.clear()
        }

        await Promise.all(appliedPages)
        // An accepted page applies, but a caller that aborted still sees
        // `AbortError`.
        if (opts.signal?.aborted) throw new LoadSubsetOperationAbortedError()
      }

      // Afterwards subscribe.
      async function listen(reader: ReadableStreamDefaultReader<Event>) {
        while (true) {
          const { done, value: event } = await reader.read()

          if (done || !event) {
            return
          }

          // Publication can synchronously start a handler through a public
          // change callback. This older event cannot confirm that new request.
          const eventCollectors = [...collectors]
          begin()
          let value: TItem | undefined
          if (`Insert` in event) {
            value = parse(event.Insert as TRecord)
            // A page may already hold a newer value for this row, so an
            // insert is written as a full-row update; it creates a missing row.
            write({ type: `update`, value })
          } else if (`Delete` in event) {
            value = parse(event.Delete as TRecord)
            write({ type: `delete`, value })
          } else if (`Update` in event) {
            value = parse(event.Update as TRecord)
            write({ type: `update`, value })
          } else {
            console.error(`Error: ${event.Error}`)
          }
          void commit()

          if (value) {
            ++eventSequence
            if (loadsInFlight > 0)
              eventSequenceByKey.set(getKey(value), eventSequence)
            for (const collect of eventCollectors)
              collect(String(getKey(value)))
          }
        }
      }

      // The adapter does not resubscribe, so it stops when its stream ends;
      // the first end reports why, and core ignores a later fail() in the same
      // run. A later stream failure is only logged. These flags belong to this
      // sync run: a reload runs `sync` again while the Collection still shows
      // the previous run's status.
      let streamEnded = false
      function reportStreamEnd(error: unknown, closed = false) {
        if (cancelled) return
        if (streamEnded && !closed)
          console.error(`TrailBase subscription failed`, error)
        streamEnded = true
        controller.abort(error)
        fail(error)
      }

      async function start() {
        try {
          const eventStream = await config.recordApi.subscribe(`*`)
          if (cancelled) {
            await eventStream.cancel()
            return
          }
          const subscribedReader = eventStream.getReader()
          eventReader = subscribedReader
          // listen() owns drain ordering and reports read errors. Observe the
          // separate closed promise without retiring buffered confirmation.
          void subscribedReader.closed.catch(() => undefined)

          // Start listening for subscriptions first. Otherwise, we'd risk a gap
          // between the initial fetch and starting to listen.
          void listen(subscribedReader)
            .finally(() => {
              // A closed stream can still have a final event being processed.
              // Release only after the listener has finished draining it.
              // A processing failure can leave the stream open; cancel it too.
              // Preserve the original failure if the stream already errored.
              // Error settlement must not wait for transport cleanup.
              void subscribedReader.cancel().catch(() => undefined)
              subscribedReader.releaseLock()
              if (eventReader === subscribedReader) eventReader = undefined
            })
            .then(
              () =>
                reportStreamEnd(
                  new Error(`TrailBase change stream closed`),
                  true,
                ),
              (error: unknown) => reportStreamEnd(error),
            )
          listening = true
          settleListener()

          // Eager mode: perform initial fetch to populate everything
          if (internalSyncMode === `eager`) {
            // Load everything on initial load.
            await load({}, true)
            if (cancelled) return
            fullSyncCompleted = true
          }
          // After this run's fail(), markReady() does nothing.
          if (!cancelled) markReady()
        } catch (error) {
          // An abandoned startup must not cancel a replacement provider session's reader.
          if (cancelled) return
          settleListener({ error })
          cancelEventReader()
          reportStreamEnd(error, true)
          return
        }
      }

      void start()

      // Eager mode doesn't need subset loading
      if (internalSyncMode === `eager`) {
        return { cleanup }
      }

      return {
        cleanup,
        loadSubset: load,
        getSyncMetadata: () =>
          ({
            syncMode: internalSyncMode,
          }) as const,
      }
    },
    // Expose the getSyncMetadata function
    getSyncMetadata: () =>
      ({
        syncMode: internalSyncMode,
        fullSyncComplete: fullSyncCompleted,
      }) as const,
  }

  const {
    recordApi: _recordApi,
    parse: _parse,
    serialize: _serialize,
    ...collectionConfig
  } = config

  const options = {
    ...collectionConfig,
    sync,
    getKey,
    onInsert: (params: InsertMutationFnParams<TItem, TKey>) =>
      confirmMutation(async () => {
        const ids = await config.recordApi.createBulk(
          params.transaction.mutations.map((tx) => {
            const { type, modified } = tx
            if (type !== `insert`) throw new ExpectedInsertTypeError(type)
            return serialIns(modified)
          }),
        )
        return ids.map(String)
      }),
    onUpdate: (params: UpdateMutationFnParams<TItem, TKey>) =>
      confirmMutation(() =>
        Promise.all(
          params.transaction.mutations.map(async (tx) => {
            const { type, changes, key } = tx
            if (type !== `update`) throw new ExpectedUpdateTypeError(type)
            await config.recordApi.update(key, serialUpd(changes))
            return String(key)
          }),
        ),
      ),
    onDelete: (params: DeleteMutationFnParams<TItem, TKey>) =>
      confirmMutation(() =>
        Promise.all(
          params.transaction.mutations.map(async (tx) => {
            const { type, key } = tx
            if (type !== `delete`) throw new ExpectedDeleteTypeError(type)
            await config.recordApi.delete(key)
            return String(key)
          }),
        ),
      ),
    utils: {
      cancel: cancelEventReader,
    },
  }

  return withCollectionConfigFactory(
    options,
    () => trailBaseCollectionOptions(config) as typeof options,
  )
}

/**
 * Whether the collection converts `column`. The backend compares such a
 * column by its stored form, which can differ from the collection's value.
 */
function isConverted(
  config: { parse: object; serialize: object },
  column: string,
): boolean {
  return column in config.parse || column in config.serialize
}

/**
 * The backend order for a load, and whether it is the query's order. SQLite
 * puts nulls first ascending and last descending, compares text by code
 * point, and compares a converted column by its stored form, so only a
 * plain column term with that null placement and lexical strings is exact.
 */
function buildOrder<
  TItem extends ShapeOf<TRecord>,
  TRecord extends ShapeOf<TItem> = TItem,
  TKey extends string | number = string | number,
>(
  opts: LoadSubsetOptions,
  config: TrailBaseCollectionConfig<TItem, TRecord, TKey>,
): { order: undefined | Array<string>; exact: boolean } {
  let exact = true
  const order = opts.orderBy
    ?.map((o: OrderByClause) => {
      switch (o.expression.type) {
        case 'ref': {
          const field = o.expression.path[0]
          const { direction, nulls, stringSort } = o.compareOptions
          if (
            o.expression.path.length !== 1 ||
            field === undefined ||
            isConverted(config, field) ||
            stringSort !== `lexical` ||
            nulls !== (direction === `asc` ? `first` : `last`)
          )
            exact = false
          if (direction == 'asc') {
            return `+${field}`
          }
          return `-${field}`
        }
        default: {
          exact = false
          console.warn(
            'Skipping unsupported order clause:',
            JSON.stringify(o.expression),
          )
          return undefined
        }
      }
    })
    .filter((f: string | undefined) => f !== undefined)
  return { order, exact }
}

function buildCompareOp(name: string): CompareOp | undefined {
  switch (name) {
    case 'eq':
      return 'equal'
    case 'ne':
      return 'notEqual'
    case 'gt':
      return 'greaterThan'
    case 'gte':
      return 'greaterThanEqual'
    case 'lt':
      return 'lessThan'
    case 'lte':
      return 'lessThanEqual'
    default:
      return undefined
  }
}

function buildFilters<
  TItem extends ShapeOf<TRecord>,
  TRecord extends ShapeOf<TItem> = TItem,
  TKey extends string | number = string | number,
>(
  opts: LoadSubsetOptions,
  config: TrailBaseCollectionConfig<TItem, TRecord, TKey>,
): { filters: undefined | Array<FilterOrComposite>; exact: boolean } {
  const where = opts.where
  if (where === undefined) {
    return { filters: undefined, exact: true }
  }

  function serializeValue<T = any>(column: string, value: T): string {
    const conv = (config.serialize as any)[column]
    if (conv) {
      return `${conv(value)}`
    }

    if (typeof value === 'boolean') {
      return value ? '1' : '0'
    }

    return `${value}`
  }

  switch (where.type) {
    case 'func': {
      const field = where.args[0]
      const val = where.args[1]

      const op = buildCompareOp(where.name)
      if (op === undefined) {
        break
      }

      if (field?.type === 'ref' && val?.type === 'val') {
        const [column, ...members] = field.path
        // A comparison on a JSON member (`metadata.score`) is UNKNOWN where
        // its column is null, so only rows whose column holds a value can
        // match: send that test, which selects more rows than the query.
        if (column !== undefined && members.length > 0)
          return { filters: [isNotNull(column)], exact: false }
        // A converted column compares by its stored form. When the collection
        // serializes it, the value converts too, which keeps equality but
        // not order; a column it only parses has no stored form for the
        // value, so no comparison on it can be sent.
        if (
          column !== undefined &&
          (!isConverted(config, column) ||
            (column in config.serialize &&
              (op === `equal` || op === `notEqual`)))
        ) {
          const f = [
            {
              column,
              op,
              value: serializeValue(column, val.value),
            },
          ]

          return { filters: f, exact: true }
        }
      }
      break
    }
    case 'ref':
    case 'val':
      break
  }

  console.warn('where clause which is not (yet) supported', opts.where)

  return { filters: undefined, exact: false }
}
