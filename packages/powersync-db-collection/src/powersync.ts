import { DiffTriggerOperation, LogLevels, sanitizeSQL } from '@powersync/common'
import {
  IR,
  or,
  validateSyncPersistenceCapability,
  whenSyncAccepted,
  withCollectionConfigFactory,
} from '@tanstack/db'
import { compileSQLite } from './sqlite-compiler'
import { PendingOperationStore } from './PendingOperationStore'
import { PowerSyncTransactor } from './PowerSyncTransactor'
import { DEFAULT_BATCH_SIZE } from './definitions'
import { mapOperation } from './helpers'
import { convertTableToSchema } from './schema'
import { serializeForSQLite } from './serialization'
import type {
  CleanupFn,
  LoadSubsetOptions,
  OperationType,
  SyncAppliedReceipt,
  SyncConfig,
} from '@tanstack/db'
import type {
  AnyTableColumnType,
  ExtractedTable,
  OptionalExtractedTable,
} from './helpers'
import type {
  BasePowerSyncCollectionConfig,
  ConfigWithArbitraryCollectionTypes,
  ConfigWithSQLiteInputType,
  ConfigWithSQLiteTypes,
  EnhancedPowerSyncCollectionConfig,
  InferPowerSyncKey,
  InferPowerSyncOutputType,
  PowerSyncCollectionConfig,
  PowerSyncCollectionUtils,
} from './definitions'
import type { PendingOperation } from './PendingOperationStore'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { LockContext, Table, TriggerDiffRecord } from '@powersync/common'

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    !!value &&
    (typeof value === `object` || typeof value === `function`) &&
    typeof (value as { then?: unknown }).then === `function`
  )
}

/**
 * Creates PowerSync collection options for use with a standard Collection.
 *
 * @template TTable - The SQLite-based typing
 * @template TSchema - The validation schema type (optionally supports a custom input type)
 * @param config - Configuration options for the PowerSync collection
 * @returns Collection options with utilities
 */

// Overload 1: No schema is provided

/**
 * Creates a PowerSync collection configuration with basic default validation.
 * Input and Output types are the SQLite column types.
 *
 * @example
 * ```typescript
 * const APP_SCHEMA = new Schema({
 *   documents: new Table({
 *     name: column.text,
 *   }),
 * })
 *
 * type Document = (typeof APP_SCHEMA)["types"]["documents"]
 *
 * const db = new PowerSyncDatabase({
 *   database: {
 *     dbFilename: "test.sqlite",
 *   },
 *   schema: APP_SCHEMA,
 * })
 *
 * const collection = createCollection(
 *   powerSyncCollectionOptions({
 *     database: db,
 *     table: APP_SCHEMA.props.documents
 *   })
 * )
 * ```
 */
export function powerSyncCollectionOptions<TTable extends Table = Table>(
  config: BasePowerSyncCollectionConfig<TTable, never> & ConfigWithSQLiteTypes,
): EnhancedPowerSyncCollectionConfig<
  TTable,
  OptionalExtractedTable<TTable>,
  never
>

// Overload 2: Schema is provided and the TInput matches SQLite types.

/**
 * Creates a PowerSync collection configuration with schema validation.
 *
 * The input types satisfy the SQLite column types.
 *
 * The output types are defined by the provided schema. This schema can enforce additional
 * validation or type transforms.
 * Arbitrary output typed mutations are encoded to SQLite for persistence. We provide a basic standard
 * serialization implementation to serialize column values. Custom or advanced types require providing additional
 * serializer specifications. Partial column overrides can be supplied to `serializer`.
 *
 * @example
 * ```typescript
 * import { z } from "zod"
 *
 * // The PowerSync SQLite schema
 * const APP_SCHEMA = new Schema({
 *   documents: new Table({
 *     name: column.text,
 *     // Dates are stored as ISO date strings in SQLite
 *     created_at: column.text
 *   }),
 * })
 *
 * // Advanced Zod validations. The output type of this schema
 * // is constrained to the SQLite schema of APP_SCHEMA
 * const schema = z.object({
 *   id: z.string(),
 *   // Notice that `name` is not nullable (is required) here and it has additional validation
 *   name: z.string().min(3, { message: "Should be at least 3 characters" }).nullable(),
 *   // The input type is still the SQLite string type. While collections will output smart Date instances.
 *   created_at: z.string().transform(val => new Date(val))
 * })
 *
 * const collection = createCollection(
 *   powerSyncCollectionOptions({
 *     database: db,
 *     table: APP_SCHEMA.props.documents,
 *     schema,
 *     serializer: {
 *        // The default is toISOString, this is just to demonstrate custom overrides
 *        created_at: (outputValue) => outputValue.toISOString(),
 *     },
 *   })
 * )
 * ```
 */
export function powerSyncCollectionOptions<
  TTable extends Table,
  TSchema extends StandardSchemaV1<
    // TInput is the SQLite types. We can use the supplied schema to validate sync input
    OptionalExtractedTable<TTable>,
    AnyTableColumnType<TTable>
  >,
>(
  config: BasePowerSyncCollectionConfig<TTable, TSchema> &
    ConfigWithSQLiteInputType<TTable, TSchema>,
): EnhancedPowerSyncCollectionConfig<
  TTable,
  InferPowerSyncOutputType<TTable, TSchema>,
  TSchema
> & {
  schema: TSchema
}

// Overload 3: Schema is provided with arbitrary TInput and TOutput
/**
 * Creates a PowerSync collection configuration with schema validation.
 *
 * The input types are not linked to the internal SQLite table types. This can
 * give greater flexibility, e.g. by accepting rich types as input for `insert` or `update` operations.
 * An additional `deserializationSchema` is required in order to process incoming SQLite updates to the output type.
 *
 * The output types are defined by the provided schema. This schema can enforce additional
 * validation or type transforms.
 * Arbitrary output typed mutations are encoded to SQLite for persistence. We provide a basic standard
 * serialization implementation to serialize column values. Custom or advanced types require providing additional
 * serializer specifications. Partial column overrides can be supplied to `serializer`.
 *
 * @example
 * ```typescript
 * import { z } from "zod"
 *
 * // The PowerSync SQLite schema
 * const APP_SCHEMA = new Schema({
 *   documents: new Table({
 *     name: column.text,
 *     // Booleans are represented as integers in SQLite
 *     is_active: column.integer
 *   }),
 * })
 *
 * // Advanced Zod validations.
 * // We accept boolean values as input for operations and expose Booleans in query results
 * const schema = z.object({
 *   id: z.string(),
 *   isActive: z.boolean(), // TInput and TOutput are boolean
 * })
 *
 * // The deserializationSchema converts the SQLite synced INTEGER (0/1) values to booleans.
 * const deserializationSchema = z.object({
 *   id: z.string(),
 *   isActive: z.number().nullable().transform((val) => val == null ? true : val > 0),
 * })
 *
 * const collection = createCollection(
 *   powerSyncCollectionOptions({
 *     database: db,
 *     table: APP_SCHEMA.props.documents,
 *     schema,
 *     deserializationSchema,
 *   })
 * )
 * ```
 */
export function powerSyncCollectionOptions<
  TTable extends Table,
  TSchema extends StandardSchemaV1<
    // The input and output must have the same keys, the value types can be arbitrary
    AnyTableColumnType<TTable>,
    AnyTableColumnType<TTable>
  >,
>(
  config: BasePowerSyncCollectionConfig<TTable, TSchema> &
    ConfigWithArbitraryCollectionTypes<TTable, TSchema>,
): EnhancedPowerSyncCollectionConfig<
  TTable,
  InferPowerSyncOutputType<TTable, TSchema>,
  TSchema
> & {
  utils: PowerSyncCollectionUtils<TTable>
  schema: TSchema
}

/**
 * Implementation of powerSyncCollectionOptions that handles both schema and non-schema configurations.
 */

export function powerSyncCollectionOptions<
  TTable extends Table,
  TSchema extends StandardSchemaV1<any> = never,
>(
  config: PowerSyncCollectionConfig<TTable, TSchema>,
): ReturnType<typeof createPowerSyncCollectionConfig<TTable, TSchema>> {
  const outputConfig = createPowerSyncCollectionConfig(config)
  return withCollectionConfigFactory(outputConfig, () =>
    createPowerSyncCollectionConfig(config),
  )
}

function createPowerSyncCollectionConfig<
  TTable extends Table,
  TSchema extends StandardSchemaV1<any> = never,
>(config: PowerSyncCollectionConfig<TTable, TSchema>) {
  const {
    database,
    table,
    schema: inputSchema,
    syncBatchSize = DEFAULT_BATCH_SIZE,
    syncMode = 'eager',
    numericIds = false,
    ...restConfig
  } = config

  const deserializationSchema =
    `deserializationSchema` in config ? config.deserializationSchema : null
  const serializer = `serializer` in config ? config.serializer : undefined
  const onDeserializationError =
    `onDeserializationError` in config
      ? config.onDeserializationError
      : undefined

  // The SQLite table type
  type TableType = ExtractedTable<TTable>

  // The collection output type
  type OutputType = InferPowerSyncOutputType<TTable, TSchema>
  type PowerSyncKey = InferPowerSyncKey<OutputType>

  const { viewName, trackMetadata: metadataIsTracked } = table
  let syncSignal: AbortSignal | undefined

  /**
   * Deserializes data from the incoming sync stream
   */
  const deserializeSyncRow = (value: TableType): OutputType => {
    const validationSchema = deserializationSchema || schema
    const validation = validationSchema[`~standard`].validate(value)
    if (`value` in validation) {
      // A numeric key must name exactly one stored id, so eviction and
      // writes can derive one from the other.
      const id = (validation.value as { id?: unknown }).id
      if (
        numericIds &&
        !(Number.isSafeInteger(id) && String(id) === value.id)
      ) {
        const message = `A numeric PowerSync id must round-trip as a canonical safe integer`
        database.logger.log({ level: LogLevels.error, message })
        onDeserializationError?.({ issues: [{ path: [`id`], message }] })
        throw new Error(message)
      }
      return validation.value
    } else if (`issues` in validation) {
      const issueMessage = `Failed to validate incoming data for ${viewName}. Issues: ${validation.issues.map((issue) => `${issue.path} - ${issue.message}`)}`
      database.logger.log({ level: LogLevels.error, message: issueMessage })
      onDeserializationError!(validation)
      throw new Error(issueMessage)
    } else {
      const unknownErrorMessage = `Unknown deserialization error for ${viewName}`
      database.logger.log({
        level: LogLevels.error,
        message: unknownErrorMessage,
      })
      onDeserializationError!({ issues: [{ message: unknownErrorMessage }] })
      throw new Error(unknownErrorMessage)
    }
  }

  // We can do basic runtime validations for columns if not explicit schema has been provided
  const schema = inputSchema ?? (convertTableToSchema(table) as TSchema)
  /**
   * The onInsert, onUpdate, and onDelete handlers should only return
   * after we have written the changes to TanStack DB.
   * We currently only write to TanStack DB from a diff trigger.
   * We wait for the diff trigger to observe the change,
   * and only then return from the on[X] handlers.
   * This ensures that when the transaction is reported as
   * complete to the caller, the in-memory state is already
   * consistent with the database.
   */
  const pendingOperationStore = PendingOperationStore.GLOBAL
  // Keep the tracked table unique in case of multiple tabs.
  const trackedTableName = `__${viewName}_tracking_${Math.floor(
    Math.random() * 0xffffffff,
  )
    .toString(16)
    .padStart(8, `0`)}`

  const transactor = new PowerSyncTransactor({
    database,
  })

  /**
   * "sync"
   * Notice that this describes the Sync between the local SQLite table
   * and the in-memory tanstack-db collection.
   */
  const sync: SyncConfig<OutputType, PowerSyncKey> = {
    sync: (params) => {
      const persistence =
        params.metadata === undefined
          ? null
          : validateSyncPersistenceCapability(params.metadata.persistence)
      const {
        begin,
        write,
        collection,
        commit,
        fail,
        reportError,
        reportHealthy,
      } = params
      // Readiness of this sync run: a reload runs `sync` again while the
      // Collection still shows the previous run's status.
      let ready = false
      const markReady = () => {
        ready = true
        params.markReady()
      }
      const abortController = new AbortController()
      syncSignal = abortController.signal
      let deserializationFailure: { error: unknown } | undefined
      const throwIfDeserializationFailed = (): void => {
        if (deserializationFailure) throw deserializationFailure.error
      }

      // A refused SQLite row makes this run inconsistent with its source.
      // Keep its original cause and stop tracking; only a new run can resume.
      const deserialize = (value: TableType): OutputType => {
        throwIfDeserializationFailed()
        try {
          return deserializeSyncRow(value)
        } catch (error) {
          deserializationFailure = { error }
          abortController.abort(error)
          fail(error)
          void disposeTrackingAfterAbort()
          throw error
        }
      }

      // Persisted first startup keeps ordinary batches even after timeout
      // fallback. A retained reload keeps its atomic replacement.
      const replacesRetainedRows =
        collection.health.reloading &&
        !collection._state.acceptedSyncedEntries().next().done
      let disposeTracking:
        ((options?: { context?: LockContext }) => Promise<void>) | null = null
      let trackingSetup: Promise<void> | null = null
      let activeTrackingDisposal: Promise<void> | null = null
      let abortTrackingDisposal: Promise<void> | null = null

      if (syncMode === `eager`) {
        return runEagerSync()
      } else {
        return runOnDemandSync()
      }

      /**
       * Disposes the current diff trigger, if one is active, and clears the
       * tracking state.
       */
      async function safelyDisposeTracking(
        context?: LockContext,
      ): Promise<void> {
        // Cleanup can race trigger creation. Wait until the disposer has been
        // published so an abort cannot strand a freshly-created trigger.
        const setup = trackingSetup
        if (setup) {
          await setup.catch(() => undefined)
        }

        const dispose = disposeTracking
        if (!dispose) {
          // Reconciliation may have claimed the disposer after this caller
          // observed setup. Join that invocation instead of settling early.
          await activeTrackingDisposal
          return
        }

        disposeTracking = null
        let disposal: Promise<void>
        try {
          disposal = Promise.resolve(dispose(context ? { context } : undefined))
        } catch (error) {
          disposal = Promise.reject(error)
        }
        activeTrackingDisposal = disposal
        try {
          await disposal
        } finally {
          if (activeTrackingDisposal === disposal) {
            activeTrackingDisposal = null
          }
        }
      }

      function disposeTrackingAfterAbort(): Promise<void> {
        const disposal = (abortTrackingDisposal ??= safelyDisposeTracking())
        // Abort event dispatch does not observe a listener's returned promise.
        // The eager cleanup callback awaits this same promise below.
        void disposal.catch(() => undefined)
        return disposal
      }

      async function establishTracking(
        options: Parameters<typeof createDiffTrigger>[0],
        appliedReceipts: Array<SyncAppliedReceipt>,
      ): Promise<void> {
        const setup = (async () => {
          const dispose = await createDiffTrigger(options, appliedReceipts)
          disposeTracking = dispose
        })()
        trackingSetup = setup

        try {
          await setup
        } finally {
          if (trackingSetup === setup) {
            trackingSetup = null
          }
        }
      }

      async function createDiffTrigger(
        options: {
          setupContext?: LockContext
          // The load reads every row and replaces the rows the Collection
          // holds.
          snapshot?: boolean
          afterRead?: () => Promise<void>
          onInitialRow?: (key: PowerSyncKey) => void
          when: Record<DiffTriggerOperation, string>
          writeType: (key: PowerSyncKey) => OperationType
          batchQuery: (
            lockContext: LockContext,
            batchSize: number,
            cursor: number,
          ) => Promise<Array<TableType>>
        },
        appliedReceipts: Array<SyncAppliedReceipt>,
      ) {
        const {
          setupContext,
          snapshot,
          afterRead,
          onInitialRow,
          when,
          writeType,
          batchQuery,
        } = options

        return await database.triggers.createDiffTrigger({
          source: viewName,
          destination: trackedTableName,
          columns: table.columns.map((column) => column.name),
          setupContext,
          when,
          hooks: {
            beforeCreate: async (context) => {
              // A retained reload uses one snapshot across its source reads.
              // Other initial loads and subset loads keep batch commits. A
              // transaction begins only once its rows are read, deserialized,
              // and keyed, so a batch that fails leaves none open.
              const batches: Array<Array<TableType>> = []
              const apply = () => {
                const entries = batches
                  .splice(0)
                  .flat()
                  .map((row) => {
                    const value = deserialize(row)
                    return [getKey(value), value] as const
                  })
                begin({ snapshot })
                for (const [key, value] of entries) {
                  onInitialRow?.(key)
                  write({ type: writeType(key), value })
                }
                const applied = commit()
                if (applied !== true) void applied.catch(() => undefined)
                appliedReceipts.push(applied)
              }
              let currentBatchCount = syncBatchSize
              let cursor = 0
              while (currentBatchCount == syncBatchSize) {
                const batchItems = await batchQuery(
                  context,
                  syncBatchSize,
                  cursor,
                )
                currentBatchCount = batchItems.length
                cursor += currentBatchCount
                batches.push(batchItems)
                if (!snapshot) apply()
              }
              if (snapshot) apply()
              if (afterRead) await afterRead()
              database.logger.log({
                level: LogLevels.info,
                message: `Sync is ready for ${viewName} into ${trackedTableName}`,
              })
            },
          },
        })
      }

      async function flushDiffRecords(): Promise<void> {
        if (deserializationFailure) return
        // PowerSync can notify after creating the tracking table but before its
        // create call returns. Preserve that notification until the disposer,
        // which proves the trigger is usable, has been published.
        const setup = trackingSetup
        if (setup) {
          await setup.catch(() => undefined)
        }
        if (!disposeTracking || abortController.signal.aborted) {
          return
        }

        const ignoredReceipts: Array<SyncAppliedReceipt> = []
        await database
          .writeTransaction(async (context) => {
            await flushDiffRecordsWithContext(context, ignoredReceipts)
          })
          .catch((error) => {
            database.logger.log({
              level: LogLevels.error,
              message: `An error has been detected in the sync handler`,
              error,
            })
          })
      }

      // We can use this directly if we want to pair a flush with dispose+recreate diff trigger.
      async function flushDiffRecordsWithContext(
        context: LockContext,
        appliedReceipts: Array<SyncAppliedReceipt>,
      ): Promise<void> {
        // There is nothing to flush if no tracking table is currently active.
        if (!disposeTracking || deserializationFailure) {
          return
        }

        try {
          const operations = await context.getAll<TriggerDiffRecord>(
            `SELECT * FROM ${trackedTableName} ORDER BY operation_id ASC`,
          )
          const pendingOperations: Array<PendingOperation> = []

          const changes = operations.map((op): Parameters<typeof write>[0] => {
            const { id, operation, timestamp, value } = op
            const parsedValue = deserialize({
              id,
              ...JSON.parse(value),
            })
            // write() derives the key inside the transaction; a key getKey
            // rejects must fail here, before the transaction opens.
            getKey(parsedValue)
            const parsedPreviousValue =
              op.operation == DiffTriggerOperation.UPDATE
                ? deserialize({
                    id,
                    ...JSON.parse(op.previous_value),
                  })
                : undefined
            pendingOperations.push({
              id,
              operation,
              timestamp,
              tableName: viewName,
            })
            return {
              type: mapOperation(operation),
              value: parsedValue,
              previousValue: parsedPreviousValue,
            }
          })
          begin()
          for (const change of changes) write(change)

          // clear the current operations
          await context.execute(`DELETE FROM ${trackedTableName}`)

          const applied = commit()
          appliedReceipts.push(applied)
          // Mutation persistence is what releases the Collection's FIFO gate.
          // Confirm these local operations after the sync transaction is
          // staged; waiting for its applied receipt would deadlock the user
          // transaction that currently parks it.
          pendingOperationStore.resolvePendingFor(
            pendingOperations,
            abortController.signal,
          )
        } catch (error) {
          database.logger.log({
            level: LogLevels.error,
            message: `An error has been detected in the sync handler`,
            error,
          })
        }
      }

      // The sync function needs to be synchronous.
      async function start(afterOnChangeRegistered?: () => Promise<void>) {
        database.logger.log({
          level: LogLevels.info,
          message: `Sync is starting for ${viewName} into ${trackedTableName}`,
        })
        database.onChangeWithCallback(
          {
            onChange: async () => {
              await flushDiffRecords()
            },
          },
          {
            signal: abortController.signal,
            triggerImmediate: false,
            tables: [trackedTableName],
          },
        )

        await afterOnChangeRegistered?.()

        // If the abort controller was aborted while processing the request above
        if (abortController.signal.aborted) {
          await disposeTrackingAfterAbort()
        } else {
          abortController.signal.addEventListener(
            `abort`,
            () => {
              void disposeTrackingAfterAbort()
            },
            { once: true },
          )
        }
      }

      // Eager mode.
      // Registers a diff trigger for the entire table.
      function runEagerSync() {
        let onUnload: CleanupFn | void | null = null
        let onUnloadStarted = false

        const startup = start(async () => {
          const cleanup = await restConfig.onLoad?.()
          onUnload = cleanup
          if (abortController.signal.aborted) {
            return
          }

          const appliedReceipts: Array<SyncAppliedReceipt> = []
          const listed =
            persistence && !replacesRetainedRows
              ? new Set<PowerSyncKey>()
              : undefined
          await establishTracking(
            {
              // Retained reloads replace atomically; fresh persisted startup
              // keeps source batches and reconciles only restored omissions.
              snapshot:
                persistence === null
                  ? !collection._state.acceptedSyncedEntries().next().done
                  : replacesRetainedRows,
              afterRead:
                listed && persistence
                  ? async () => {
                      await persistence.hydrateBaseline()
                      if (abortController.signal.aborted) return
                      // Copy omitted keys before committing: a synchronous
                      // commit can change the accepted-row iterator's backing map.
                      // Source rows remain batched; only omitted keys are retained.
                      const gone: Array<PowerSyncKey> = []
                      for (const [
                        key,
                      ] of collection._state.acceptedSyncedEntries()) {
                        if (!listed.has(key)) gone.push(key)
                      }
                      listed.clear()
                      for (
                        let first = 0;
                        first < gone.length;
                        first += syncBatchSize
                      ) {
                        begin()
                        for (const key of gone.slice(
                          first,
                          first + syncBatchSize,
                        ))
                          write({ type: `delete`, key })
                        const applied = commit()
                        if (applied !== true)
                          void applied.catch(() => undefined)
                        appliedReceipts.push(applied)
                      }
                    }
                  : undefined,
              when: {
                [DiffTriggerOperation.INSERT]: `TRUE`,
                [DiffTriggerOperation.UPDATE]: `TRUE`,
                [DiffTriggerOperation.DELETE]: `TRUE`,
              },
              onInitialRow: listed
                ? (key) => {
                    listed.add(key)
                  }
                : undefined,
              writeType: () => `insert`,
              batchQuery: (
                lockContext: LockContext,
                batchSize: number,
                cursor: number,
              ) =>
                lockContext.getAll<TableType>(
                  sanitizeSQL`SELECT * FROM ${viewName} LIMIT ? OFFSET ?`,
                  [batchSize, cursor],
                ),
            },
            appliedReceipts,
          )
          // Readiness counts accepted rows. A mutation handler waits for it,
          // and its own persisting transaction holds the startup rows.
          await Promise.all(appliedReceipts.map(whenSyncAccepted))
          markReady()
        }).catch((error) => {
          database.logger.log({
            level: LogLevels.error,
            message: `Could not start syncing process for ${viewName} into ${trackedTableName}`,
            error,
          })
          if (!ready) {
            fail(error)
            // A failed first load ends this sync run, so its change watcher
            // and any diff trigger it set up are released now, not at cleanup.
            abortController.abort()
            void disposeTrackingAfterAbort()
          }
        })

        const invokeOnUnload = (): void | Promise<void> => {
          if (onUnloadStarted || !onUnload) return
          onUnloadStarted = true
          const cleanup = onUnload
          onUnload = null
          return cleanup()
        }

        return async () => {
          database.logger.log({
            level: LogLevels.info,
            message: `Sync has been stopped for ${viewName} into ${trackedTableName}`,
          })
          abortController.abort()
          const trackingDisposal = disposeTrackingAfterAbort()

          let onUnloadFailure: { error: unknown } | undefined
          const settleOnUnload = async () => {
            try {
              await invokeOnUnload()
            } catch (error) {
              onUnloadFailure ??= { error }
            }
          }

          // Invoke an already-installed callback in this stack, but also wait
          // for startup to publish a callback acquired concurrently with abort.
          const settlements = await Promise.allSettled([
            startup,
            trackingDisposal,
            settleOnUnload(),
          ])
          const disposalSettlement = settlements[1]
          await settleOnUnload()
          if (disposalSettlement.status === `rejected` && onUnloadFailure) {
            throw new AggregateError(
              [disposalSettlement.reason, onUnloadFailure.error],
              `PowerSync tracking disposal and load-hook cleanup both failed`,
              { cause: disposalSettlement.reason },
            )
          }
          if (disposalSettlement.status === `rejected`) {
            throw disposalSettlement.reason
          }
          if (onUnloadFailure) throw onUnloadFailure.error
        }
      }

      // On-demand mode.
      // Registers a diff trigger for the active WHERE expressions.
      function runOnDemandSync() {
        type DemandRecord = {
          options: LoadSubsetOptions
          active: boolean
          cleanup?: CleanupFn
        }
        type PendingRelease = {
          options: LoadSubsetOptions
          failures: number
        }
        type DemandCleanupTask = {
          order: number
          promise: Promise<unknown>
        }
        type DemandCleanupFailure = {
          order: number
          error: unknown
        }
        type DemandCleanupCollector = {
          tasks: Array<DemandCleanupTask>
          ownedTasks: Set<Promise<unknown>>
          failures: Array<DemandCleanupFailure>
          nextOrder: number
        }

        const demands = new Map<LoadSubsetOptions, DemandRecord>()
        const releasedSubsets = new WeakSet<LoadSubsetOptions>()
        const pendingReleases: Array<PendingRelease> = []
        const pendingDemandLoads = new Set<Promise<void>>()
        const pendingDemandCleanups = new Set<Promise<unknown>>()
        let trackingRevision = 0
        let reconciledTrackingRevision = 0
        let rebuildPromise: Promise<void> | null = null
        let drainingReleases = false
        let releaseRetryTimer: ReturnType<typeof setTimeout> | undefined
        let demandCleanupCollector: DemandCleanupCollector | null = null
        const startup = start()
        void startup.catch((error) =>
          database.logger.log({
            level: LogLevels.error,
            message: `Could not start syncing process for ${viewName} into ${trackedTableName}`,
            error,
          }),
        )

        const activeWhereExpressions = () =>
          Array.from(demands.values())
            .filter((demand) => demand.active)
            // A missing predicate supports every row when demands are unioned.
            .map((demand) => demand.options.where ?? new IR.Value(true))

        // One reconciliation owns every queued revision so callers cannot
        // settle against a stale trigger configuration.
        // Set while a failed rebuild may have left the source untracked.
        let trackingOutage = false
        const reconcileTracking = async (): Promise<void> => {
          while (
            !abortController.signal.aborted &&
            reconciledTrackingRevision !== trackingRevision
          ) {
            const revision = trackingRevision
            const isCurrent = () =>
              !abortController.signal.aborted && trackingRevision === revision
            const appliedReceipts: Array<SyncAppliedReceipt> = []

            await database.writeLock(async (ctx) => {
              if (!isCurrent()) return
              await flushDiffRecordsWithContext(ctx, appliedReceipts)
              if (!isCurrent()) return
              await safelyDisposeTracking(ctx)
              if (!isCurrent()) return

              const active = activeWhereExpressions()
              // Tracking was absent during an outage. Positive baseline rows
              // alone cannot reveal deletes or predicate exits from that gap.
              const missing = trackingOutage
                ? new Set(collection.keys())
                : undefined
              if (active.length > 0) {
                const combinedWhere =
                  active.length === 1
                    ? active[0]
                    : or(active[0], active[1], ...active.slice(2))
                const newDataWhenClause = compileWhere(
                  combinedWhere,
                  'NEW.data',
                )
                const oldDataWhenClause = compileWhere(
                  combinedWhere,
                  'OLD.data',
                )
                const viewWhereClause = compileWhere(combinedWhere)
                await establishTracking(
                  {
                    setupContext: ctx,
                    when: {
                      [DiffTriggerOperation.INSERT]: newDataWhenClause,
                      [DiffTriggerOperation.UPDATE]: `(${newDataWhenClause}) OR (${oldDataWhenClause})`,
                      [DiffTriggerOperation.DELETE]: oldDataWhenClause,
                    },
                    writeType: (key) => {
                      missing?.delete(key)
                      return collection.has(key) ? `update` : `insert`
                    },
                    batchQuery: (
                      lockContext: LockContext,
                      batchSize: number,
                      cursor: number,
                    ) =>
                      lockContext.getAll<TableType>(
                        `SELECT * FROM ${viewName} WHERE ${viewWhereClause} LIMIT ? OFFSET ?`,
                        [batchSize, cursor],
                      ),
                  },
                  appliedReceipts,
                )
              }
              if (!isCurrent()) await safelyDisposeTracking(ctx)
              else if (missing?.size) {
                begin()
                for (const key of missing) write({ type: `delete`, key })
                appliedReceipts.push(commit())
              }
            })
            await Promise.all(appliedReceipts)
            if (isCurrent()) {
              reconciledTrackingRevision = revision
              // Replacing the trigger alone does not restore change tracking:
              // its baseline writes must also apply before sync works again.
              if (trackingOutage) {
                trackingOutage = false
                reportHealthy()
              }
            }
          }
        }

        const rebuildTracking = async (): Promise<void> => {
          // New demand can join after reconciliation exits but before its
          // shared promise clears. Each waiter must check its revision again.
          while (
            !abortController.signal.aborted &&
            reconciledTrackingRevision !== trackingRevision
          ) {
            throwIfDeserializationFailed()
            await (rebuildPromise ??= reconcileTracking()
              .catch((error) => {
                // A rebuild may already have removed every active diff trigger,
                // so rows can grow stale. Later demand rebuilds again, so after
                // Collection readiness this is a failureReason, not fail().
                if (abortController.signal.aborted) {
                  // Cleanup or fatal refusal already ended tracking.
                } else if (ready) {
                  trackingOutage = true
                  reportError(error)
                } else fail(error)
                throw error
              })
              .finally(() => {
                rebuildPromise = null
              }))
          }
          throwIfDeserializationFailed()
        }

        const loadSubset = async (
          options: LoadSubsetOptions,
        ): Promise<void> => {
          throwIfDeserializationFailed()
          if (abortController.signal.aborted) return
          // Never create a trigger that has no observer to drain its diff table.
          await startup
          throwIfDeserializationFailed()
          if (
            // Cleanup can run while startup is pending.
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            abortController.signal.aborted ||
            releasedSubsets.has(options) ||
            options.signal?.aborted
          ) {
            return
          }

          const demand: DemandRecord = { options, active: false }
          demands.set(options, demand)
          try {
            const cleanup = await restConfig.onLoadSubset?.(options)
            if (cleanup) demand.cleanup = cleanup
          } catch (error) {
            demands.delete(options)
            const collector = demandCleanupCollector
            if (collector) {
              collector.failures.push({
                order: collector.nextOrder++,
                error,
              })
            }
            throw error
          }

          if (deserializationFailure) {
            cleanupDemand(demand)
            throw deserializationFailure.error
          }
          if (
            // The user hook can reenter cleanup.
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            abortController.signal.aborted ||
            releasedSubsets.has(options) ||
            options.signal?.aborted ||
            demands.get(options) !== demand
          ) {
            cleanupDemand(demand)
            return
          }

          demand.active = true
          trackingRevision++
          await rebuildTracking()
        }

        const trackLoadSubset = (options: LoadSubsetOptions): Promise<void> => {
          const task = loadSubset(options)
          pendingDemandLoads.add(task)
          const finish = () => pendingDemandLoads.delete(task)
          void task.then(finish, finish)
          return task
        }

        // Loading, tracking, and eviction all compile predicates here, so
        // they compare `id` the same way.
        const compileWhere = (
          where: LoadSubsetOptions[`where`],
          jsonColumn?: string,
        ): string => {
          const compiled = compileSQLite(
            { where },
            { jsonColumn, numericId: numericIds },
          )
          if (!compiled.where) return 'TRUE'
          const sqlParts = compiled.where.split('?')
          return sanitizeSQL(
            sqlParts as unknown as TemplateStringsArray,
            ...compiled.params,
          )
        }

        const reportDemandCleanupFailure = (error: unknown): void => {
          database.logger.log({
            level: LogLevels.error,
            message: `Could not clean up subset hook for ${viewName}`,
            error,
          })
        }

        const cleanupDemand = (demand: DemandRecord): void => {
          demands.delete(demand.options)
          const collector = demandCleanupCollector
          const order = collector ? collector.nextOrder++ : undefined
          try {
            const cleanup = demand.cleanup
            demand.cleanup = undefined
            const result: unknown = cleanup?.()
            if (!isPromiseLike(result)) return

            const task = Promise.resolve(result)
            pendingDemandCleanups.add(task)
            const finish = () => pendingDemandCleanups.delete(task)
            void task.then(finish, finish)
            if (collector) {
              collector.tasks.push({ order: order!, promise: task })
              collector.ownedTasks.add(task)
              void task.catch(() => undefined)
            } else {
              void task.catch((error) => {
                if (!demandCleanupCollector?.ownedTasks.has(task)) {
                  reportDemandCleanupFailure(error)
                }
              })
            }
          } catch (error) {
            if (collector) {
              collector.failures.push({ order: order!, error })
            } else {
              reportDemandCleanupFailure(error)
            }
          }
        }

        const throwDemandCleanupFailures = (
          collector: DemandCleanupCollector,
          primaryFailures: ReadonlyArray<unknown> = [],
        ): void => {
          const errors = [
            ...primaryFailures,
            ...collector.failures
              .slice()
              .sort((left, right) => left.order - right.order)
              .map(({ error }) => error),
          ]
          if (errors.length === 1) throw errors[0]
          if (errors.length > 1) {
            throw new AggregateError(errors, `PowerSync cleanup failed`, {
              cause: errors[0],
            })
          }
        }

        const performPhysicalRelease = async (
          options: LoadSubsetOptions,
        ): Promise<void> => {
          const departingWhereSQL = compileWhere(options.where)
          let rowsToEvict: Array<{ id: string }>
          for (;;) {
            if (abortController.signal.aborted) return
            const revision = trackingRevision
            const active = activeWhereExpressions()
            let evictionSQL: string
            if (active.length === 0) {
              evictionSQL = `SELECT id FROM ${viewName} WHERE ${departingWhereSQL}`
            } else {
              const combinedRemaining =
                active.length === 1
                  ? active[0]!
                  : or(active[0], active[1], ...active.slice(2))
              const remainingWhereSQL = compileWhere(combinedRemaining)
              evictionSQL = `SELECT id FROM ${viewName} WHERE (${departingWhereSQL}) AND NOT (${remainingWhereSQL})`
            }

            rowsToEvict = await database.getAll<{ id: string }>(evictionSQL)
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- cleanup can run during the query
            if (abortController.signal.aborted) return
            if (trackingRevision === revision) break
          }
          // Eviction does not revalidate rows. A loaded row's key is its stored
          // id, or with numericIds the number that round-trips to it; a row
          // with any other id was never loaded.
          const keys = rowsToEvict.flatMap(({ id }) => {
            const key = numericIds ? Number(id) : id
            return String(key) === id ? [key as PowerSyncKey] : []
          })
          if (keys.length > 0) {
            begin()
            for (const key of keys) write({ type: `delete`, key })
            void commit()
          }
          await rebuildTracking()
        }

        function scheduleReleaseDrain(delay = 0): void {
          if (
            abortController.signal.aborted ||
            drainingReleases ||
            releaseRetryTimer
          )
            return
          if (delay > 0) {
            releaseRetryTimer = setTimeout(() => {
              releaseRetryTimer = undefined
              void drainReleases()
            }, delay)
            return
          }
          void drainReleases()
        }

        async function drainReleases(): Promise<void> {
          if (abortController.signal.aborted || drainingReleases) return
          drainingReleases = true
          let retryDelay = 0
          try {
            const attempts = pendingReleases.length
            for (
              let index = 0;
              // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- each release can reenter cleanup
              !abortController.signal.aborted && index < attempts;
              index++
            ) {
              const pending = pendingReleases.shift()!
              try {
                await performPhysicalRelease(pending.options)
              } catch (error) {
                pending.failures++
                pendingReleases.push(pending)
                const delay = Math.min(
                  1000 * 2 ** (pending.failures - 1),
                  30000,
                )
                retryDelay =
                  retryDelay === 0 ? delay : Math.min(retryDelay, delay)
                database.logger.log({
                  level: LogLevels.error,
                  message: `Could not release subset tracking for ${viewName}; retrying`,
                  error,
                })
              }
            }
          } finally {
            drainingReleases = false
          }
          if (pendingReleases.length > 0) scheduleReleaseDrain(retryDelay)
        }

        const unloadSubset = (options: LoadSubsetOptions): void => {
          releasedSubsets.add(options)
          const demand = demands.get(options)
          if (!demand) return

          const wasActive = demand.active
          if (wasActive) trackingRevision++
          cleanupDemand(demand)

          if (wasActive) {
            pendingReleases.push({ options, failures: 0 })
            // New work must not wait for another release's backoff.
            clearTimeout(releaseRetryTimer)
            releaseRetryTimer = undefined
            scheduleReleaseDrain()
          }
        }

        markReady()

        return {
          cleanup: () => {
            abortController.abort()
            clearTimeout(releaseRetryTimer)
            releaseRetryTimer = undefined
            database.logger.log({
              level: LogLevels.info,
              message: `Sync has been stopped for ${viewName} into ${trackedTableName}`,
            })
            const trackingDisposal = disposeTrackingAfterAbort()
            const pendingLoads = [...pendingDemandLoads]
            const pendingTasks = [...pendingDemandCleanups]
            const collector: DemandCleanupCollector = {
              tasks: pendingTasks.map((promise, order) => ({ order, promise })),
              ownedTasks: new Set(pendingTasks),
              failures: [],
              nextOrder: pendingTasks.length,
            }
            demandCleanupCollector = collector
            for (const demand of demands.values()) {
              cleanupDemand(demand)
            }
            pendingReleases.length = 0

            return (async () => {
              const ownershipSettlements = await Promise.allSettled([
                trackingDisposal,
                ...pendingLoads,
              ])
              const disposalSettlement = ownershipSettlements[0]

              let settledTasks = 0
              while (settledTasks < collector.tasks.length) {
                const tasks = collector.tasks.slice(settledTasks)
                settledTasks = collector.tasks.length
                const outcomes = await Promise.allSettled(
                  tasks.map(({ promise }) => promise),
                )
                for (const [index, outcome] of outcomes.entries()) {
                  if (outcome.status === `rejected`) {
                    collector.failures.push({
                      order: tasks[index]!.order,
                      error: outcome.reason,
                    })
                  }
                }
              }
              throwDemandCleanupFailures(
                collector,
                disposalSettlement.status === `rejected`
                  ? [disposalSettlement.reason]
                  : [],
              )
            })().finally(() => {
              if (demandCleanupCollector === collector) {
                demandCleanupCollector = null
              }
            })
          },
          loadSubset: trackLoadSubset,
          unloadSubset,
        }
      }
    },
    // Expose the getSyncMetadata function
    getSyncMetadata: undefined,
  }

  const getKey = (record: OutputType): PowerSyncKey => {
    const { id } = record as { id?: unknown }
    if (numericIds ? !Number.isSafeInteger(id) : typeof id !== `string`) {
      throw new Error(
        numericIds
          ? `With numericIds, a record id must be a safe integer`
          : `Record must have a string id field; set numericIds for number ids`,
      )
    }
    return id as PowerSyncKey
  }

  // Keep adapter hooks and serialization options out of the core config.
  const {
    onLoad: _onLoad,
    onLoadSubset: _onLoadSubset,
    deserializationSchema: _deserializationSchema,
    serializer: _serializer,
    onDeserializationError: _onDeserializationError,
    ...collectionConfig
  } = {
    deserializationSchema,
    serializer,
    onDeserializationError,
    ...restConfig,
  }

  const outputConfig: EnhancedPowerSyncCollectionConfig<
    TTable,
    OutputType,
    TSchema
  > = {
    ...collectionConfig,
    schema,
    getKey,
    // Syncing should start immediately since we need to monitor the changes for mutations
    startSync: true,
    syncMode,
    sync,
    onInsert: async (params) => {
      // The transaction here should only ever contain a single insert mutation
      return await transactor.applyTransaction(params.transaction)
    },
    onUpdate: async (params) => {
      // The transaction here should only ever contain a single update mutation
      return await transactor.applyTransaction(params.transaction)
    },
    onDelete: async (params) => {
      // The transaction here should only ever contain a single delete mutation
      return await transactor.applyTransaction(params.transaction)
    },
    utils: {
      getMeta: () => ({
        tableName: viewName,
        trackedTableName,
        metadataIsTracked,
        syncSignal,
        serializeValue: (value) =>
          serializeForSQLite<TTable>(value, table, serializer),
      }),
    },
  }
  return outputConfig
}
