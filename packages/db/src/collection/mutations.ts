import { withArrayChangeTracking, withFlatChangeTracking } from '../proxy'
import { assertCollectionKey } from '../utils'
import { normalizeError } from '../utils/error.js'
import { safeRandomUUID } from '../utils/uuid'
import {
  applyTransactionMutationsAndCollect,
  consumeExternalTransactionEdits,
  createTransaction,
  getActiveTransaction,
} from '../transactions'
import {
  DeleteKeyNotFoundError,
  DuplicateKeyError,
  InvalidSchemaError,
  KeyUpdateNotAllowedError,
  MissingDeleteHandlerError,
  MissingInsertHandlerError,
  MissingUpdateArgumentError,
  MissingUpdateHandlerError,
  NoKeysPassedToDeleteError,
  NoKeysPassedToUpdateError,
  SchemaMustBeSynchronousError,
  SchemaValidationError,
  UpdateKeyNotFoundError,
} from '../errors'
import type { Collection, CollectionImpl } from './index.js'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type {
  CollectionConfig,
  InsertConfig,
  OperationConfig,
  OperationType,
  PendingMutation,
  StandardSchema,
  TransactionConfig,
  Transaction as TransactionType,
  TransactionWithMutations,
  UtilsRecord,
  WritableDeep,
} from '../types'
import type { TransactionScope } from '../transactions'
import type { CollectionLifecycleManager } from './lifecycle'
import type { CollectionStateManager } from './state'

// One random prefix per runtime keeps mutation ids unique across tabs and
// sessions; the counter avoids generating a random UUID per mutation. The
// prefix waits for the first mutation, because some runtimes reject random
// values at module scope.
let mutationIdPrefix: string | undefined
let mutationCount = 0
function createMutationId(): string {
  mutationIdPrefix ??= safeRandomUUID()
  return `${mutationIdPrefix}-${++mutationCount}`
}

// Keep the caller's keys even when validation adds defaults or transforms.
function authoredFields<T extends object>(
  input: object,
  validated: T,
): Partial<T> {
  return Object.fromEntries(
    Object.keys(input).map((key) => [key, validated[key as keyof T]]),
  ) as Partial<T>
}

export class CollectionMutationsManager<
  TOutput extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
  TUtils extends UtilsRecord = {},
  TSchema extends StandardSchemaV1 = StandardSchemaV1,
  TInput extends object = TOutput,
> {
  private lifecycle!: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
  private state!: CollectionStateManager<TOutput, TKey, TSchema, TInput>
  private collection!: CollectionImpl<TOutput, TKey, TUtils, TSchema, TInput>
  private config!: CollectionConfig<TOutput, TKey, TSchema, TUtils>
  private transactionScope?: TransactionScope
  private id: string

  constructor(
    config: CollectionConfig<TOutput, TKey, TSchema, TUtils>,
    id: string,
  ) {
    this.id = id
    this.config = config
  }

  setDeps(deps: {
    lifecycle: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
    state: CollectionStateManager<TOutput, TKey, TSchema, TInput>
    collection: CollectionImpl<TOutput, TKey, TUtils, TSchema, TInput>
  }) {
    this.lifecycle = deps.lifecycle
    this.state = deps.state
    this.collection = deps.collection
  }

  setTransactionScope(transactionScope: TransactionScope): void {
    this.transactionScope = transactionScope
  }

  private getActiveTransaction() {
    return this.transactionScope
      ? this.transactionScope.getActiveTransactionForCollection()
      : getActiveTransaction()
  }

  private createTransaction<T extends object>(config: TransactionConfig<T>) {
    return this.transactionScope
      ? this.transactionScope.createTransaction(config)
      : createTransaction(config)
  }

  private ensureStandardSchema(schema: unknown): StandardSchema<TOutput> {
    // If the schema already implements the standard-schema interface, return it
    if (schema && `~standard` in (schema as {})) {
      return schema as StandardSchema<TOutput>
    }

    throw new InvalidSchemaError()
  }

  public validateData(
    data: unknown,
    type: `insert` | `update`,
    key?: TKey,
  ): TOutput | never {
    if (!this.config.schema) return data as TOutput

    const standardSchema = this.ensureStandardSchema(this.config.schema)

    // Updates validate the complete row, but only the authored fields
    // belong in the patch. Inserts keep the schema's defaults.
    const existing = type === `update` && key ? this.state.get(key) : undefined
    const merge = existing && data !== null && typeof data === 'object'
    const result = standardSchema[`~standard`].validate(
      merge ? { ...existing, ...data } : data,
    )

    // Ensure validation is synchronous
    if (result instanceof Promise) {
      throw new SchemaMustBeSynchronousError()
    }

    // If validation fails, throw a SchemaValidationError with the issues
    if (`issues` in result && result.issues) {
      const typedIssues = result.issues.map((issue) => ({
        message: issue.message,
        path: issue.path?.map((p) => String(p)),
      }))
      throw new SchemaValidationError(type, typedIssues)
    }

    const validated = result.value as TOutput
    return merge ? (authoredFields(data, validated) as TOutput) : validated
  }

  public generateGlobalKey(key: any, item: any): string {
    assertCollectionKey(key, item)
    return `KEY::${JSON.stringify([this.id, typeof key, String(key)])}`
  }

  /**
   * A local-only Collection confirms its own writes. Without a user handler
   * for this operation type, and with no other transaction unsettled, write
   * the mutations as synced rows and return a completed transaction instead
   * of publishing an optimistic overlay and confirming it a tick later.
   */
  private commitLocalOnlyDirect(
    mutations: Array<PendingMutation<TOutput>>,
    type: OperationType,
  ): TransactionType<TOutput> | undefined {
    const direct = this.state.localOnlyDirectWrite
    if (!direct?.types.has(type)) return undefined
    for (const transaction of this.state.transactions.values()) {
      // A persisting transaction holds sync commits, and a pending one
      // overlays them.
      if (
        transaction.state === `pending` ||
        transaction.state === `persisting`
      ) {
        return undefined
      }
    }
    const transaction = this.createTransaction<TOutput>({
      autoCommit: false,
      mutationFn: () => Promise.resolve(),
    })
    transaction.applyMutations(mutations)
    // The rows are stored when `write` publishes them, so a throwing
    // subscriber cannot undo the write; the transaction still completes.
    try {
      direct.write(mutations)
    } finally {
      transaction.completeWithoutCommit()
    }
    return transaction
  }

  /** Own a transaction's new mutations and show them optimistically. */
  private applyOwnedMutations(
    transaction: TransactionType<any>,
    mutations: Array<PendingMutation<TOutput>>,
  ): void {
    // The Collection owns the request before its handler can write through
    // sync, so a confirmation written by the handler waits for settlement.
    this.state.trackTransaction(transaction)
    const hadExternalEdits = consumeExternalTransactionEdits(transaction)
    const merged = applyTransactionMutationsAndCollect(transaction, mutations)
    if (merged !== null && !hadExternalEdits) {
      this.state.applyOptimisticMutationsDelta(transaction, merged, true)
    } else {
      this.state.recomputeOptimisticState(true)
    }
  }

  /** Join the caller's transaction or run the Collection's own handler. */
  private commitDirect<TOperation extends OperationType>(
    ambient: TransactionType | undefined,
    type: TOperation,
    handler: (params: {
      transaction: TransactionWithMutations<
        TOutput,
        TOperation,
        Collection<TOutput, TKey, TUtils>
      >
      collection: Collection<TOutput, TKey, TUtils>
    }) => unknown,
    mutations: Array<PendingMutation<TOutput>>,
  ) {
    if (ambient) {
      this.applyOwnedMutations(ambient, mutations)
      return ambient
    }
    const localOnly = this.commitLocalOnlyDirect(mutations, type)
    if (localOnly) return localOnly
    const transaction = this.createTransaction<TOutput>({
      mutationFn: async (params) =>
        await handler({
          transaction:
            params.transaction as unknown as TransactionWithMutations<
              TOutput,
              TOperation,
              Collection<TOutput, TKey, TUtils>
            >,
          collection: this.collection as unknown as Collection<
            TOutput,
            TKey,
            TUtils
          >,
        }),
    })
    try {
      this.applyOwnedMutations(transaction, mutations)
    } catch (error) {
      // A subscriber threw before the handler could run. Roll back only this
      // write, so no Collection keeps a transaction that nothing will settle.
      // The admission error is the reported cause.
      try {
        transaction.rollback({
          isSecondaryRollback: true,
          error: normalizeError(error),
        })
      } catch {
        // Settlement still ran every step.
      }
      throw error
    }
    // Errors still reject `when('settled')`. This catch only prevents an
    // unhandled rejection from the fire-and-forget commit.
    transaction.commit().catch(() => undefined)
    return transaction
  }

  private pendingMutation<Op extends OperationType>(
    type: Op,
    key: TKey,
    globalKey: string,
    original: PendingMutation<TOutput, Op>['original'],
    modified: TOutput,
    changes: PendingMutation<TOutput, Op>['changes'],
    config: OperationConfig | undefined,
    now: Date,
  ): PendingMutation<
    TOutput,
    Op,
    CollectionImpl<TOutput, TKey, TUtils, TSchema, TInput>
  > {
    return {
      mutationId: createMutationId(),
      original,
      modified,
      changes,
      globalKey,
      key,
      metadata: config?.metadata,
      syncMetadata:
        ((type === 'insert'
          ? this.config.sync.getSyncMetadata?.()
          : this.state.syncedMetadata.get(key)) as
          Record<string, unknown> | undefined) || {},
      optimistic: config?.optimistic ?? true,
      type,
      createdAt: now,
      updatedAt: now,
      collection: this.collection,
    }
  }

  /**
   * Inserts one or more items into the collection
   */
  insert = (data: TInput | Array<TInput>, config?: InsertConfig) => {
    this.lifecycle.validateCollectionUsable(`insert`)
    const state = this.state
    const ambientTransaction = this.getActiveTransaction()

    // If no ambient transaction exists, check for an onInsert handler early
    if (!ambientTransaction && !this.config.onInsert) {
      throw new MissingInsertHandlerError()
    }

    const items = Array.isArray(data) ? data : [data]
    // One timestamp per call; mutations replace these rather than mutate them.
    const now = new Date()
    const mutations: Array<PendingMutation<TOutput>> = []
    const keysInCurrentBatch = new Set<TKey>()

    // Create mutations for each item
    items.forEach((item) => {
      // Validate the data against the schema if one exists
      const validatedData = this.validateData(item, `insert`)

      // Reject duplicate keys within this batch before starting sync.
      const key = this.config.getKey(validatedData)
      if (keysInCurrentBatch.has(key)) {
        throw new DuplicateKeyError(key)
      }
      keysInCurrentBatch.add(key)
      const globalKey = this.generateGlobalKey(key, item)

      mutations.push(
        this.pendingMutation(
          'insert',
          key,
          globalKey,
          {},
          validatedData,
          authoredFields(item, validatedData),
          config,
          now,
        ),
      )
    })

    // Reject duplicates already visible before explicitly starting sync; startup may
    // synchronously reveal additional keys, so check again afterward.
    const checkDuplicates = () => {
      for (const key of keysInCurrentBatch) {
        if (state.has(key)) throw new DuplicateKeyError(key)
      }
    }
    checkDuplicates()
    this.collection._sync.startSync()
    checkDuplicates()

    return this.commitDirect(
      ambientTransaction,
      `insert`,
      (params) => this.config.onInsert!(params),
      mutations,
    )
  }

  /**
   * Updates one or more items in the collection using a callback function
   */
  update(
    keys: TKey | Array<TKey>,
    configOrCallback:
      | ((draft: WritableDeep<TInput>) => void)
      | ((drafts: Array<WritableDeep<TInput>>) => void)
      | OperationConfig,
    maybeCallback?:
      | ((draft: WritableDeep<TInput>) => void)
      | ((drafts: Array<WritableDeep<TInput>>) => void),
  ) {
    if (typeof keys === `undefined`) {
      throw new MissingUpdateArgumentError()
    }

    this.lifecycle.validateCollectionUsable(`update`)

    const ambientTransaction = this.getActiveTransaction()

    // If no ambient transaction exists, check for an onUpdate handler early
    if (!ambientTransaction && !this.config.onUpdate) {
      throw new MissingUpdateHandlerError()
    }

    const isArray = Array.isArray(keys)
    const keysArray = isArray ? keys : [keys]

    if (keysArray.length === 0) {
      throw new NoKeysPassedToUpdateError()
    }

    const callback =
      typeof configOrCallback === `function` ? configOrCallback : maybeCallback
    if (typeof callback !== `function`) throw new TypeError()
    const config =
      typeof configOrCallback === `function` ? {} : configOrCallback

    this.collection._sync.startSync()

    // Check all keys before the callback can edit any row.
    const currentObjects = keysArray.map((key) => {
      const item = this.state.get(key)
      if (!item) {
        throw new UpdateKeyNotFoundError(key)
      }

      return item
    }) as unknown as Array<TInput>

    // Flat rows need no proxy; nested rows track changes through drafts.
    const edit = callback as (drafts: Array<TInput> | TInput) => void
    const changesArray =
      withFlatChangeTracking(currentObjects, edit, isArray) ??
      withArrayChangeTracking(currentObjects, (drafts) =>
        edit(isArray ? drafts : drafts[0]!),
      )

    // Create mutations for each object that has changes
    // One timestamp per call; mutations replace these rather than mutate them.
    const now = new Date()
    const mutations: Array<PendingMutation<TOutput>> = []
    keysArray.forEach((key, index) => {
      const itemChanges = changesArray[index] // A fresh object the tracker recorded for this item

      // Skip items with no changes
      if (!itemChanges || Object.keys(itemChanges).length === 0) {
        return
      }

      const originalItem = currentObjects[index] as unknown as TOutput
      // Validate the user-provided changes for this item
      const validatedUpdatePayload = this.validateData(
        itemChanges,
        `update`,
        key,
      )

      // Construct the full modified item by applying the validated update payload to the original item
      const modifiedItem = { ...originalItem, ...validatedUpdatePayload }

      // Check if the ID of the item is being changed
      const originalItemId = this.config.getKey(originalItem)
      const modifiedItemId = this.config.getKey(modifiedItem)

      if (originalItemId !== modifiedItemId) {
        throw new KeyUpdateNotAllowedError(originalItemId, modifiedItemId)
      }

      const globalKey = this.generateGlobalKey(modifiedItemId, modifiedItem)

      // Without a schema the tracker already returned this exact patch.
      const changes =
        validatedUpdatePayload === itemChanges
          ? (itemChanges as Partial<TOutput>)
          : authoredFields(itemChanges, modifiedItem)
      mutations.push(
        this.pendingMutation(
          'update',
          key,
          globalKey,
          originalItem,
          modifiedItem,
          changes,
          config,
          now,
        ),
      )
    })

    // If no changes were made, return an empty transaction early
    if (mutations.length === 0) {
      const emptyTransaction = this.createTransaction({
        mutationFn: async () => {},
      })
      // Errors still propagate through tx.when(`settled`); suppress the background commit from warning
      emptyTransaction.commit().catch(() => undefined)
      return emptyTransaction
    }

    return this.commitDirect(
      ambientTransaction,
      `update`,
      (params) => this.config.onUpdate!(params),
      mutations,
    )
  }

  /**
   * Deletes one or more items from the collection
   */
  delete = (
    keys: Array<TKey> | TKey,
    config?: OperationConfig,
  ): TransactionType<any> => {
    this.lifecycle.validateCollectionUsable(`delete`)

    const ambientTransaction = this.getActiveTransaction()

    // If no ambient transaction exists, check for an onDelete handler early
    if (!ambientTransaction && !this.config.onDelete) {
      throw new MissingDeleteHandlerError()
    }

    const keysArray = Array.isArray(keys) ? keys : [keys]
    if (keysArray.length === 0) {
      throw new NoKeysPassedToDeleteError()
    }

    this.collection._sync.startSync()
    // One timestamp per call; mutations replace these rather than mutate them.
    const now = new Date()
    const mutations: Array<PendingMutation<TOutput>> = []

    for (const key of keysArray) {
      const row = this.state.get(key)
      if (!row) {
        throw new DeleteKeyNotFoundError(key)
      }
      mutations.push(
        this.pendingMutation(
          'delete',
          key,
          this.generateGlobalKey(key, row),
          row,
          row,
          row,
          config,
          now,
        ),
      )
    }

    return this.commitDirect(
      ambientTransaction,
      `delete`,
      (params) => this.config.onDelete!(params),
      mutations,
    )
  }
}
