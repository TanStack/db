import { createDeferred } from './deferred'
import { sameRowValue } from './utils'
import { safeRandomUUID } from './utils/uuid'
import { normalizeError } from './utils/error.js'
import './duplicate-instance-check'
import {
  MissingMutationFunctionError,
  TransactionAlreadyCompletedRollbackError,
  TransactionNotPendingCommitError,
  TransactionNotPendingMutateError,
} from './errors'
import { transactionScopedScheduler } from './scheduler.js'
import { takeTransactionCommitWork } from './transaction-commit-work.js'
import { codedMessage, devBuild } from './error-message.js'
import type { Deferred } from './deferred'
import type { Collection } from './collection/index.js'
import type {
  MutationFn,
  PendingMutation,
  TransactionConfig,
  TransactionState,
  TransactionWithMutations,
} from './types'

export class TransactionScope {
  private transactions: Array<Transaction<any>> = []
  private transactionStack: Array<Transaction<any>> = []
  private sequenceNumber = 0

  createTransaction<T extends object = Record<string, unknown>>(
    config: TransactionConfig<T>,
  ): Transaction<T> {
    const transaction = new Transaction<T>(config, this, this.sequenceNumber++)
    this.transactions.push(transaction)
    return transaction
  }

  getActiveTransaction(): Transaction | undefined {
    return this.transactionStack.at(-1)
  }

  getActiveTransactionForCollection(): Transaction | undefined {
    const activeTransaction = this.getActiveTransaction()
    if (activeTransaction) {
      return activeTransaction
    }

    if (this === defaultTransactionScope) {
      return undefined
    }

    return defaultTransactionScope.claimActiveTransaction(this)
  }

  private claimActiveTransaction(
    targetScope: TransactionScope,
  ): Transaction | undefined {
    const transaction = this.getActiveTransaction()
    if (!transaction) {
      return undefined
    }

    const owner = getTransactionScope(transaction)
    if (owner === targetScope) {
      return transaction
    }
    if (owner !== this) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `A transaction created with createTransaction() cannot mutate collections from multiple DbClient instances. Use dbClient.createTransaction() for explicit client scope.`
          : codedMessage(162),
      )
    }

    this.removeTransaction(transaction)
    targetScope.transactions.push(transaction)
    targetScope.transactionStack.push(transaction)
    transaction.sequenceNumber = targetScope.sequenceNumber++
    transactionScopes.set(transaction, targetScope)
    return transaction
  }

  registerTransaction(transaction: Transaction<any>): void {
    // Clear stale work left by an aborted mutate scope before reusing the id.
    transactionScopedScheduler.clear(transaction.id)
    this.transactionStack.push(transaction)
  }

  unregisterTransaction(
    transaction: Transaction<any>,
    contextAlreadyCleared = false,
  ): void {
    try {
      transactionScopedScheduler.flush(transaction.id)
    } finally {
      transactionScopedScheduler.clear(transaction.id)
      if (!contextAlreadyCleared) this.clearTransactionContext(transaction)
    }
  }

  clearTransactionContext(transaction: Transaction<any>): void {
    const index = this.transactionStack.lastIndexOf(transaction)
    if (index !== -1) this.transactionStack.splice(index, 1)
  }

  removeTransaction(transaction: Transaction<any>): void {
    const index = this.transactions.indexOf(transaction)
    if (index !== -1) {
      this.transactions.splice(index, 1)
    }
  }

  /** Rolls back every conflicting candidate, then throws the first error. */
  rollbackConflictingTransactions(
    transaction: Transaction<any>,
    mutationIds: Set<string>,
  ): void {
    const errors: Array<unknown> = []
    for (const candidate of [...this.transactions]) {
      if (
        candidate !== transaction &&
        candidate.state === `pending` &&
        candidate.mutations.some((mutation) =>
          mutationIds.has(mutation.globalKey),
        )
      ) {
        try {
          candidate.rollback({ isSecondaryRollback: true })
        } catch (error) {
          errors.push(error)
        }
      }
    }
    if (errors.length > 0) throw errors[0]
  }

  clear(): void {
    const transactionIds = new Set([
      ...this.transactions.map((transaction) => transaction.id),
      ...this.transactionStack.map((transaction) => transaction.id),
    ])
    for (const transactionId of transactionIds) {
      transactionScopedScheduler.clear(transactionId)
    }
    this.transactions = []
    this.transactionStack = []
  }
}

const defaultTransactionScope = new TransactionScope()
const transactionScopes = new WeakMap<object, TransactionScope>()
const transactionAmbientScopes = new WeakMap<object, TransactionScope>()

function getTransactionScope(transaction: object): TransactionScope {
  const scope = transactionScopes.get(transaction)
  if (!scope) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Transaction is not associated with a TransactionScope.`
        : codedMessage(163),
    )
  }
  return scope
}

function getTransactionAmbientScope(transaction: object): TransactionScope {
  const scope = transactionAmbientScopes.get(transaction)
  if (!scope) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Transaction is not associated with an ambient scope.`
        : codedMessage(164),
    )
  }
  return scope
}

/**
 * Merges two pending mutations for the same item within a transaction
 *
 * Merge behavior truth table:
 * - (insert, update) → insert (merge changes, keep empty original)
 * - (insert, delete) → null (cancel both mutations)
 * - (update, delete) → delete (delete dominates)
 * - (update, update) → update (replace with latest, union changes)
 * - (delete, delete) → delete (replace with latest)
 * - (insert, insert) → insert (replace with latest)
 * - (delete, insert) → insert without an authoritative row, null if restoring
 *   the authoritative row, otherwise update
 *
 * Note: (delete, update) should never occur as the collection layer prevents
 * update operations on deleted items within the same transaction.
 *
 * @param existing - The existing mutation in the transaction
 * @param incoming - The new mutation being applied
 * @returns The merged mutation, or null if both should be removed
 */
function mergePendingMutations<T extends object>(
  existing: PendingMutation<T>,
  incoming: PendingMutation<T>,
): PendingMutation<T> | null {
  // Dispatch on the arriving operation without constructing a composite key.
  switch (incoming.type) {
    case `update`: {
      if (existing.type === `delete`) break
      // An insert keeps its identity and optimistic policy. An update uses
      // the newest envelope. Both merge fields and keep the first original.
      const inserted = existing.type === `insert`
      return {
        ...(inserted ? existing : incoming),
        original: inserted ? {} : existing.original,
        modified: incoming.modified,
        changes: { ...existing.changes, ...incoming.changes },
        // Merge metadata (last-write-wins)
        metadata: incoming.metadata ?? existing.metadata,
        syncMetadata: { ...existing.syncMetadata, ...incoming.syncMetadata },
        // Update tracking info
        mutationId: incoming.mutationId,
        updatedAt: incoming.updatedAt,
      }
    }

    case `delete`:
      // An insert followed by a delete cancels. Otherwise the delete dominates.
      return existing.type === `insert` ? null : incoming

    case `insert`: {
      if (existing.type === `insert`) return incoming
      if (existing.type !== `delete`) break
      const original = existing.collection._state.syncedData.get(existing.key)
      if (original === undefined) return incoming
      // -0 and 0 are distinct row values, as user writes (FID-1).
      if (sameRowValue(original, incoming.modified)) {
        return null
      }

      const modified = incoming.modified
      const keys = new Set([...Object.keys(original), ...Object.keys(modified)])
      const changes: Partial<T> = {}
      for (const key of keys) {
        if (
          Object.hasOwn(original, key) !== Object.hasOwn(modified, key) ||
          !sameRowValue(original[key as keyof T], modified[key as keyof T])
        ) {
          changes[key as keyof T] = modified[key as keyof T]
        }
      }

      return {
        ...incoming,
        type: `update`,
        original,
        changes,
        metadata: incoming.metadata ?? existing.metadata,
        syncMetadata: { ...existing.syncMetadata, ...incoming.syncMetadata },
      }
    }
  }

  // Reject combinations that mutation admission does not allow.
  const _exhaustive = `${existing.type}-${incoming.type}`
  throw new Error(
    devBuild() && process.env.NODE_ENV !== `production`
      ? `Unhandled mutation combination: ${_exhaustive}`
      : codedMessage(165, { combination: _exhaustive }),
  )
}

/**
 * Creates a new transaction for grouping multiple collection operations
 * @param config - Transaction configuration with mutation function
 * @returns A new Transaction instance
 * @example
 * // Basic transaction usage
 * const tx = createTransaction({
 *   mutationFn: async ({ transaction }) => {
 *     // Send all mutations to API
 *     await api.saveChanges(transaction.mutations)
 *   }
 * })
 *
 * tx.mutate(() => {
 *   collection.insert({ id: "1", text: "Buy milk" })
 *   collection.update("2", draft => { draft.completed = true })
 * })
 *
 * await tx.when('settled')
 *
 * @example
 * // Handle transaction errors
 * try {
 *   const tx = createTransaction({
 *     mutationFn: async () => { throw new Error("API failed") }
 *   })
 *
 *   tx.mutate(() => {
 *     collection.insert({ id: "1", text: "New item" })
 *   })
 *
 *   await tx.when('settled')
 * } catch (error) {
 *   console.log('Transaction failed:', error)
 * }
 *
 * @example
 * // Manual commit control
 * const tx = createTransaction({
 *   autoCommit: false,
 *   mutationFn: async () => {
 *     // API call
 *   }
 * })
 *
 * tx.mutate(() => {
 *   collection.insert({ id: "1", text: "Item" })
 * })
 *
 * // Commit later
 * await tx.commit()
 */
export function createTransaction<T extends object = Record<string, unknown>>(
  config: TransactionConfig<T>,
): Transaction<T> {
  return defaultTransactionScope.createTransaction(config)
}

/**
 * Gets the currently active ambient transaction, if any
 * Used internally by collection operations to join existing transactions
 * @returns The active transaction or undefined if none is active
 * @example
 * // Check if operations will join an ambient transaction
 * const ambientTx = getActiveTransaction()
 * if (ambientTx) {
 *   console.log('Operations will join transaction:', ambientTx.id)
 * }
 */
export function getActiveTransaction(): Transaction | undefined {
  return defaultTransactionScope.getActiveTransaction()
}

// TransactionWithMutations is an Omit-based structural view of Transaction,
// so the settlement and mutation key index cannot be private class fields.
const transactionSettlements = new WeakMap<object, unknown>()
const transactionMutationIndices = new WeakMap<object, Map<string, number>>()
const transactionCaptureCallbacks = new WeakMap<object, () => void>()
const transactionExternalEdits = new WeakSet<object>()

/**
 * @internal Consumes whether `transaction.applyMutations()` mutated
 * `transaction.mutations` directly outside `CollectionMutationsManager`.
 */
export function consumeExternalTransactionEdits(transaction: object): boolean {
  if (!transactionExternalEdits.has(transaction)) return false
  transactionExternalEdits.delete(transaction)
  return true
}

function getMutationIndices(transaction: object): Map<string, number> {
  let indices = transactionMutationIndices.get(transaction)
  if (!indices) {
    indices = new Map()
    transactionMutationIndices.set(transaction, indices)
  }
  return indices
}

function rebuildMutationIndicesFor(
  transaction: Transaction<any>,
): Map<string, number> {
  const indices = getMutationIndices(transaction)
  indices.clear()
  for (let index = 0; index < transaction.mutations.length; index++) {
    indices.set(transaction.mutations[index]!.globalKey, index)
  }
  return indices
}

/**
 * @internal Merge `mutations` into `transaction.mutations` in O(|mutations|)
 * via a WeakMap-backed globalKey-to-index map. Returns the merged entries when
 * every touched key stays active without downgrading its optimistic flag, or
 * `null` when the caller must perform a full optimistic recomputation.
 */
export function applyTransactionMutationsAndCollect<T extends object>(
  transaction: Transaction<T>,
  mutations: Array<PendingMutation<any>>,
  rebuildIndices: boolean = false,
): Array<PendingMutation<T>> | null {
  transactionCaptureCallbacks.get(transaction)?.()
  let indices = getMutationIndices(transaction)
  if (rebuildIndices || indices.size !== transaction.mutations.length) {
    indices = rebuildMutationIndicesFor(transaction)
  }

  // Stage every merge before mutating `transaction.mutations` or `indices` so
  // a thrown invalid combination (e.g. delete + update) leaves state atomic,
  // cancel+revive appends in sequential handler order, and bulk cancellations
  // compact once in O(N) instead of splicing per key.
  const stagedByKey = new Map<
    string,
    { mutation: PendingMutation<T> | null; replaceExisting: boolean }
  >()
  let requiresFullRecompute = false

  for (const newMutation of mutations) {
    const globalKey = newMutation.globalKey
    const staged = stagedByKey.get(globalKey)
    let existingMutation: PendingMutation<T> | undefined
    let replaceExisting: boolean
    if (staged !== undefined) {
      existingMutation = staged.mutation ?? undefined
      replaceExisting = staged.replaceExisting
    } else {
      let existingIndex = indices.get(globalKey)
      if (
        existingIndex !== undefined &&
        transaction.mutations[existingIndex]?.globalKey !== globalKey
      ) {
        // Public `tx.mutations` was reordered externally; resync once.
        indices = rebuildMutationIndicesFor(transaction)
        existingIndex = indices.get(globalKey)
      }
      existingMutation =
        existingIndex !== undefined
          ? transaction.mutations[existingIndex]
          : undefined
      replaceExisting = existingIndex !== undefined
    }

    const mergeResult = existingMutation
      ? mergePendingMutations(existingMutation, newMutation)
      : newMutation

    if (mergeResult === null) {
      requiresFullRecompute = true
      stagedByKey.delete(globalKey)
      stagedByKey.set(globalKey, { mutation: null, replaceExisting: false })
    } else {
      if (existingMutation?.optimistic && !mergeResult.optimistic) {
        requiresFullRecompute = true
      }
      if (staged !== undefined && staged.mutation === null) {
        // Key was canceled earlier in this batch and is now revived: append
        // after intermediate keys to preserve sequential handler order.
        stagedByKey.delete(globalKey)
        stagedByKey.set(globalKey, {
          mutation: mergeResult,
          replaceExisting: false,
        })
      } else {
        stagedByKey.set(globalKey, {
          mutation: mergeResult,
          replaceExisting,
        })
      }
    }
  }

  const mergedResults: Array<PendingMutation<T>> = []
  let canceledIndices: Set<number> | undefined

  for (const [globalKey, entry] of stagedByKey) {
    const existingIndex = indices.get(globalKey)
    if (entry.mutation === null) {
      if (existingIndex !== undefined) {
        ;(canceledIndices ??= new Set()).add(existingIndex)
        indices.delete(globalKey)
      }
    } else if (entry.replaceExisting && existingIndex !== undefined) {
      transaction.mutations[existingIndex] = entry.mutation
      mergedResults.push(entry.mutation)
    } else {
      if (existingIndex !== undefined) {
        ;(canceledIndices ??= new Set()).add(existingIndex)
      }
      indices.set(globalKey, transaction.mutations.length)
      transaction.mutations.push(entry.mutation)
      mergedResults.push(entry.mutation)
    }
  }

  if (canceledIndices) {
    // Compact surviving entries in one linear O(N) pass and refresh indices.
    let write = 0
    for (let read = 0; read < transaction.mutations.length; read++) {
      if (canceledIndices.has(read)) continue
      const mutation = transaction.mutations[read]!
      transaction.mutations[write] = mutation
      indices.set(mutation.globalKey, write)
      write++
    }
    transaction.mutations.length = write
  }

  return requiresFullRecompute ? null : mergedResults
}

function settlementFor<T extends object>(
  transaction: Transaction<T>,
): Deferred<Transaction<T>> {
  return transactionSettlements.get(transaction) as Deferred<Transaction<T>>
}

class Transaction<T extends object = Record<string, unknown>> {
  public id: string
  public state: TransactionState
  public mutationFn: MutationFn<T>
  public mutations: Array<PendingMutation<T>>
  /**
   * Every Collection that has tracked this transaction. Settlement recomputes
   * each of them, including one whose mutations merged away.
   */
  public readonly collections: Set<Collection<any, any, any, any, any>> =
    new Set()
  public autoCommit: boolean
  public createdAt: Date
  public sequenceNumber: number
  public metadata: Record<string, unknown>
  public error?: {
    message: string
    error: Error
  }

  constructor(
    config: TransactionConfig<T>,
    scope: TransactionScope,
    sequenceNumber: number,
  ) {
    if (typeof config.mutationFn === `undefined`) {
      throw new MissingMutationFunctionError()
    }
    this.id = config.id ?? safeRandomUUID()
    this.mutationFn = config.mutationFn
    this.state = `pending`
    this.mutations = []
    const settlement = createDeferred<Transaction<T>>()
    transactionSettlements.set(this, settlement)
    // A rejection nobody reads is not an unhandled rejection; a caller reads
    // the outcome from `when('settled')`.
    settlement.promise.catch(() => undefined)
    this.autoCommit = config.autoCommit ?? true
    this.createdAt = new Date()
    this.sequenceNumber = sequenceNumber
    this.metadata = config.metadata ?? {}
    transactionScopes.set(this, scope)
    transactionAmbientScopes.set(this, scope)
  }

  /**
   * Wait for this transaction to complete successfully or fail.
   *
   * The promise resolves with this transaction on success and rejects with
   * the original error on failure (or `undefined` for a rollback without an
   * error). For non-empty commits, this
   * boundary is the mutation function's completion; it does not inherently
   * prove backend acknowledgement or read-back unless the mutation function
   * or an adapter-registered commit work item waits for it.
   */
  when(_state: 'settled'): Promise<Transaction<T>> {
    return settlementFor(this).promise
  }

  /** Complete a transaction whose work was already applied outside commit(). @internal */
  completeWithoutCommit(): void {
    if (this.state !== `pending`) throw new TransactionNotPendingCommitError()
    this.setState(`completed`)
    settlementFor(this).resolve(this)
  }

  setState(newState: TransactionState) {
    this.state = newState

    if (newState === `completed` || newState === `failed`) {
      getTransactionScope(this).removeTransaction(this)
    }
  }

  /**
   * Execute collection operations within this transaction
   * @param callback - Synchronous function containing collection operations to group together.
   * The transaction context is active only for the synchronous duration of this callback.
   * Async work should happen in `mutationFn`; collection operations after `await` boundaries
   * inside this callback will not be part of this transaction. For manual transactions, call
   * `mutate` multiple times before committing to add more synchronous operations to the same
   * transaction. If this callback throws, its mutations are removed before the
   * error reaches the caller; mutations from earlier successful calls remain.
   * @returns This transaction for chaining
   * @example
   * // Group multiple operations
   * const tx = createTransaction({ mutationFn: async () => {
   *   // Send to API
   * }})
   *
   * tx.mutate(() => {
   *   collection.insert({ id: "1", text: "Buy milk" })
   *   collection.update("2", draft => { draft.completed = true })
   *   collection.delete("3")
   * })
   *
   * await tx.when('settled')
   *
   * @example
   * // Handle mutate errors
   * try {
   *   tx.mutate(() => {
   *     collection.insert({ id: "invalid" }) // This might throw
   *   })
   * } catch (error) {
   *   console.log('Mutation failed:', error)
   * }
   *
   * @example
   * // Manual commit control
   * const tx = createTransaction({ autoCommit: false, mutationFn: async () => {} })
   *
   * tx.mutate(() => {
   *   collection.insert({ id: "1", text: "Item" })
   * })
   *
   * // Add more synchronous mutations to the same transaction
   * tx.mutate(() => {
   *   collection.update("1", draft => { draft.text = "Updated item" })
   * })
   *
   * // Commit later when ready
   * await tx.commit()
   */
  mutate(callback: () => void): Transaction<T> {
    if (this.state !== `pending`) {
      throw new TransactionNotPendingMutateError()
    }

    const initialScope = getTransactionScope(this)
    const registeredScopes = new Set([
      initialScope,
      getTransactionAmbientScope(this),
    ])
    for (const scope of registeredScopes) {
      scope.registerTransaction(this)
    }

    let previousMutations: Array<PendingMutation<T>> | undefined
    const captureOuter = transactionCaptureCallbacks.get(this)
    transactionCaptureCallbacks.set(this, () => {
      captureOuter?.()
      previousMutations ??= [...this.mutations]
    })
    let contextAlreadyCleared = false
    try {
      callback()
    } catch (error) {
      // Keep successful earlier callbacks when this one fails after changing
      // one or more Collections. The original mutation objects are immutable
      // snapshots; later same-key merges replace them rather than editing them.
      const before = previousMutations ?? this.mutations
      const touched = new Set(
        [...before, ...this.mutations].map((mutation) => mutation.collection),
      )
      if (previousMutations) {
        this.mutations.length = 0
        for (const mutation of previousMutations) {
          this.mutations.push(mutation)
        }
        rebuildMutationIndicesFor(this)
      }
      // Restoration publishes outside the failed callback's transaction
      // context. A subscriber's new write must not join this transaction.
      registeredScopes.add(getTransactionScope(this))
      for (const scope of registeredScopes) scope.clearTransactionContext(this)
      contextAlreadyCleared = true
      const restorationErrors: Array<unknown> = []
      for (const collection of touched) {
        try {
          collection._state.onTransactionStateChange()
        } catch (restorationError) {
          restorationErrors.push(restorationError)
        }
      }
      if (restorationErrors.length)
        throw new AggregateError(
          [error, ...restorationErrors],
          devBuild() && process.env.NODE_ENV !== `production`
            ? `Mutation callback and restoration failed`
            : codedMessage(174),
          { cause: error },
        )
      throw error
    } finally {
      if (captureOuter) transactionCaptureCallbacks.set(this, captureOuter)
      else transactionCaptureCallbacks.delete(this)
      registeredScopes.add(getTransactionScope(this))
      for (const scope of registeredScopes) {
        scope.unregisterTransaction(this, contextAlreadyCleared)
      }
    }

    if (this.autoCommit) {
      this.commit().catch(() => {
        // Errors from autoCommit are handled via when('settled')
        // This catch prevents unhandled promise rejections
      })
    }

    return this
  }

  /**
   * Apply new mutations to this transaction, intelligently merging with existing mutations
   *
   * When mutations operate on the same item (same globalKey), they are merged according to
   * the following rules:
   *
   * - **insert + update** → insert (merge changes, keep empty original)
   * - **insert + delete** → removed (mutations cancel each other out)
   * - **update + delete** → delete (delete dominates)
   * - **update + update** → update (union changes, keep first original)
   * - **delete + insert** → removed if restored, otherwise update
   * - **same type** → replace with latest
   *
   * This merging reduces over-the-wire churn and keeps the optimistic local view
   * aligned with user intent.
   *
   * @param mutations - Array of new mutations to apply
   */
  applyMutations(mutations: Array<PendingMutation<any>>): void {
    applyTransactionMutationsAndCollect(this, mutations, true)
    transactionExternalEdits.add(this)
    for (const collection of this.collections) {
      collection._state.invalidateOptimisticOverlay()
    }
    for (const mutation of mutations) {
      mutation.collection._state.invalidateOptimisticOverlay()
    }
  }

  /**
   * Rollback the transaction and any conflicting transactions
   * @param config - Configuration for rollback behavior
   * @returns This transaction for chaining
   * @example
   * // Manual rollback
   * const tx = createTransaction({ mutationFn: async () => {
   *   // Send to API
   * }})
   *
   * tx.mutate(() => {
   *   collection.insert({ id: "1", text: "Buy milk" })
   * })
   *
   * // Rollback if needed
   * if (shouldCancel) {
   *   tx.rollback()
   * }
   *
   * @example
   * // Handle rollback cascade (automatic)
   * const tx1 = createTransaction({ mutationFn: async () => {} })
   * const tx2 = createTransaction({ mutationFn: async () => {} })
   *
   * tx1.mutate(() => collection.update("1", draft => { draft.value = "A" }))
   * tx2.mutate(() => collection.update("1", draft => { draft.value = "B" })) // Same item
   *
   * tx1.rollback() // This will also rollback tx2 due to conflict
   *
   * @example
   * // Handle rollback in error scenarios
   * try {
   *   await tx.when('settled')
   * } catch (error) {
   *   console.log('Transaction was rolled back:', error)
   *   // Transaction automatically rolled back on mutation function failure
   * }
   */
  rollback(config?: {
    isSecondaryRollback?: boolean
    error?: Error
  }): Transaction<T> {
    const isSecondaryRollback = config?.isSecondaryRollback ?? false
    if (this.state === `completed`) {
      throw new TransactionAlreadyCompletedRollbackError()
    }
    if (this.state === `failed`) return this

    if (config?.error) {
      this.error = { message: config.error.message, error: config.error }
    }

    const wasPersisting = this.state === `persisting`
    this.setState(`failed`)

    // A failing subscriber cannot leave this transaction unsettled.
    try {
      // See if there's any other transactions w/ mutations on the same ids
      // and roll them back as well.
      if (!isSecondaryRollback) {
        const mutationIds = new Set(
          this.mutations.map((mutation) => mutation.globalKey),
        )
        getTransactionScope(this).rollbackConflictingTransactions(
          this,
          mutationIds,
        )
      }
    } finally {
      // Reject the promise
      settlementFor(this).reject(this.error?.error)
      this.touchCollection(wasPersisting)
    }

    return this
  }

  /**
   * Tell every Collection that tracked this transaction that it changed. A
   * failure in one Collection must not leave the others showing this
   * transaction's settled optimistic state, so each one recomputes before the
   * first error is thrown. A settled transaction then empties its set of
   * tracking Collections. Its mutations still name their Collection.
   */
  touchCollection(releasedHold = false): void {
    const collections = new Set(this.collections)
    for (const mutation of this.mutations) collections.add(mutation.collection)
    const settled = this.state === `completed` || this.state === `failed`
    if (settled) this.collections.clear()
    for (const collection of collections) {
      collection._state.invalidateOptimisticOverlay()
    }
    const errors: Array<unknown> = []
    for (const collection of collections) {
      try {
        collection._state.onTransactionStateChange()
        if (releasedHold) collection._lifecycle.startGCTimer(true)

        // Only call commitPendingTransactions if there are pending sync transactions
        if (collection._state.pendingSyncedTransactions.length > 0) {
          collection._state.commitPendingTransactions()
        }
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) throw errors[0]
  }

  /**
   * Commit the transaction and execute the mutation function
   * @returns Promise that resolves to this transaction when complete
   * @example
   * // Manual commit (when autoCommit is false)
   * const tx = createTransaction({
   *   autoCommit: false,
   *   mutationFn: async ({ transaction }) => {
   *     await api.saveChanges(transaction.mutations)
   *   }
   * })
   *
   * tx.mutate(() => {
   *   collection.insert({ id: "1", text: "Buy milk" })
   * })
   *
   * await tx.commit() // Manually commit
   *
   * @example
   * // Handle commit errors
   * try {
   *   const tx = createTransaction({
   *     mutationFn: async () => { throw new Error("API failed") }
   *   })
   *
   *   tx.mutate(() => {
   *     collection.insert({ id: "1", text: "Item" })
   *   })
   *
   *   await tx.commit()
   * } catch (error) {
   *   console.log('Commit failed, transaction rolled back:', error)
   * }
   *
   * @example
   * // Check transaction state after commit
   * await tx.commit()
   * console.log(tx.state) // "completed" or "failed"
   */
  async commit(): Promise<Transaction<T>> {
    if (this.state !== `pending`) {
      throw new TransactionNotPendingCommitError()
    }

    this.setState(`persisting`)

    // An empty transaction completes in this tick without invoking its handler.
    // Both paths still notify Collections whose mutations merged away.
    if (this.mutations.length > 0) {
      // Run mutationFn
      try {
        // At this point we know there's at least one mutation
        // We've already verified mutations is non-empty, so this cast is safe
        // Use a direct type assertion instead of object spreading to preserve the original type
        await this.mutationFn({
          transaction: this as unknown as TransactionWithMutations<T>,
        })
        const commitWork = takeTransactionCommitWork(this)
        if (commitWork) await commitWork
      } catch (error) {
        if ((this.state as TransactionState) !== `persisting`) return this

        // Preserve the original error for rethrowing
        const originalError = normalizeError(error)

        // A mutationFn can accept local work and then fail. That work remains
        // accepted, so its storage effect must settle before this receipt does.
        try {
          await takeTransactionCommitWork(this)
        } catch {
          // The mutationFn error remains the transaction's reported cause.
        }

        // Update transaction with error information
        this.error = {
          message: originalError.message,
          error: originalError,
        }

        // Roll back. The mutation error stays the reported cause.
        try {
          this.rollback()
        } catch {
          // Settlement still ran every step.
        }

        // Re-throw the original error to preserve identity and stack
        throw originalError
      }

      if ((this.state as TransactionState) !== `persisting`) return this
    }

    this.setState(`completed`)
    // Publication errors cannot undo persistence or leave its receipt pending.
    // Keep normal publication queued before callers resume from the receipt.
    try {
      this.touchCollection(true)
    } finally {
      settlementFor(this).resolve(this)
    }

    return this
  }

  /**
   * Compare two transactions by their createdAt time and sequence number in order
   * to sort them in the order they were created.
   * @param other - The other transaction to compare to
   * @returns -1 if this transaction was created before the other, 1 if it was created after, 0 if they were created at the same time
   */
  compareCreatedAt(other: Transaction<any>): number {
    const createdAtComparison =
      this.createdAt.getTime() - other.createdAt.getTime()
    if (createdAtComparison !== 0) {
      return createdAtComparison
    }
    return this.sequenceNumber - other.sequenceNumber
  }
}

export type { Transaction }
