import { compareKeys } from '@tanstack/db-ivm'
import { areSameValueZeroEqual, normalizeValue } from '../utils/comparison.js'
import { codedMessage, devBuild } from '../error-message.js'
import {
  compareKeysReversed,
  findInsertPositionInArray,
} from '../utils/array-utils.js'
import { MapDraft } from '../utils/map-draft.js'
import { SetDraft } from '../utils/set-draft.js'
import {
  BaseIndex,
  builtInIndexResolverNames,
  indexOldValueMismatch,
  warnRemovalFailure,
} from './base-index.js'
import type { IndexComparisonOptions, IndexOperation } from './base-index.js'
import type { RangeQueryOptions } from './btree-index.js'
import type { MutableMap } from '../utils/map-draft.js'
import type { MutableSet } from '../utils/set-draft.js'

export type { RangeQueryOptions } from './btree-index.js'

/**
 * Options for Basic index
 */
export type BasicIndexOptions = IndexComparisonOptions

function orderValue(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value
}

type IndexBucket<TKey> = MutableSet<TKey>

/**
 * Basic index using Map + sorted Array.
 *
 * - Map for O(1) equality lookups
 * - Sorted Array for O(log n) range queries via binary search
 * - O(n) updates to maintain sort order
 *
 * Simpler and smaller than BTreeIndex, good for read-heavy workloads.
 * Use BTreeIndex for write-heavy workloads with large collections.
 */
export class BasicIndex<
  TKey extends string | number = string | number,
> extends BaseIndex<TKey> {
  // Map for O(1) equality lookups: indexedValue -> Set of PKs
  private valueMap: MutableMap<unknown, IndexBucket<TKey>> = new Map()
  // Sorted array of unique indexed values for range queries
  private sortedValues: Array<any> = []
  private sortedExactValues: Array<unknown> = []
  private sharesOrder = false
  // Set of all indexed PKs
  private indexedKeys: MutableSet<TKey> = new Set()

  protected override forkForPublication(): this {
    const draft = this.copyForPublication()
    draft.valueMap = new MapDraft(this.valueMap)
    draft.sortedValues = this.sortedValues
    draft.sortedExactValues = this.sortedExactValues
    draft.sharesOrder = true
    this.sharesOrder = true
    draft.indexedKeys = new SetDraft(this.indexedKeys)
    return draft
  }

  protected override installPublicationDraft(draft: this): void {
    ;(draft.valueMap as MapDraft<unknown, IndexBucket<TKey>>).install((keys) =>
      keys instanceof SetDraft ? keys.install() : keys,
    )
    ;(draft.indexedKeys as SetDraft<TKey>).install()
    this.sortedValues = draft.sortedValues
    this.sortedExactValues = draft.sortedExactValues
    this.sharesOrder = draft.sharesOrder
    super.installPublicationDraft(draft)
  }

  private editBucket(value: unknown): IndexBucket<TKey> | undefined {
    return this.valueMap instanceof MapDraft
      ? this.valueMap.editable(value, (keys) => new SetDraft(keys))
      : this.valueMap.get(value)
  }

  private editOrder(): void {
    if (!this.sharesOrder) return
    this.sortedValues = this.sortedValues.slice()
    this.sortedExactValues = this.sortedExactValues.slice()
    this.sharesOrder = false
  }

  /**
   * Adds a value to the index
   */
  add(key: TKey, item: any): void {
    const indexedValue = this.evaluateAddedValue(key, item)
    const normalizedValue = normalizeValue(indexedValue)
    if (this.valueMap.get(normalizedValue)?.has(key)) return

    const orderedValue = orderValue(indexedValue)
    for (;;) {
      const version = this.mutationVersion
      const position = this.valueMap.has(normalizedValue)
        ? undefined
        : findInsertPositionInArray(
            this.sortedValues,
            orderedValue,
            (left, right) =>
              version === this.mutationVersion
                ? this.compareFn(left, right)
                : 0,
          )
      if (version !== this.mutationVersion) continue
      this.addToBucket(key, normalizedValue, orderedValue, position)
      if (!this.indexedKeys.has(key)) this.addRangeValue(indexedValue)
      this.indexedKeys.add(key)
      this.mutationVersion++
      return
    }
  }

  private addToBucket(
    key: TKey,
    normalizedValue: unknown,
    value: unknown,
    position: number | undefined,
  ): void {
    const keySet = this.editBucket(normalizedValue)
    if (keySet) {
      // Value already exists, just add the key to the set
      keySet.add(key)
    } else {
      // Both callers prepare this position before editing membership. An
      // undefined position means the exact bucket already exists.
      this.valueMap.set(normalizedValue, new Set([key]))
      this.editOrder()
      this.sortedValues.splice(position!, 0, value)
      this.sortedExactValues.splice(position!, 0, normalizedValue)
    }
  }

  /**
   * Removes a value from the index
   */
  remove(key: TKey, item: any): void {
    let indexedValue: any
    try {
      indexedValue = this.evaluateIndexExpression(item)
    } catch (error) {
      warnRemovalFailure(key, error)
      return
    }

    if (!this.indexedKeys.has(key)) return
    const normalizedValue = normalizeValue(indexedValue)

    for (;;) {
      const version = this.mutationVersion
      if (
        this.indexedKeys.has(key) &&
        !this.valueMap.get(normalizedValue)?.has(key)
      )
        throw indexOldValueMismatch(key)
      const position = this.removalPosition(
        key,
        normalizedValue,
        indexedValue,
        (left, right) =>
          version === this.mutationVersion ? this.compareFn(left, right) : 0,
      )
      if (version !== this.mutationVersion) continue
      this.removeFromBucket(key, normalizedValue, position)
      if (this.indexedKeys.delete(key)) this.removeRangeValue(indexedValue)
      this.mutationVersion++
      return
    }
  }

  private removalPosition(
    key: TKey,
    normalizedValue: unknown,
    value: unknown,
    compare = this.compareFn,
  ): number | undefined {
    const keySet = this.valueMap.get(normalizedValue)
    if (keySet?.size !== 1 || !keySet.has(key)) return
    const orderedValue = orderValue(value)
    let sortedIndex = findInsertPositionInArray(
      this.sortedValues,
      orderedValue,
      compare,
    )
    // Distinct equality keys may share one comparator position.
    while (
      sortedIndex < this.sortedValues.length &&
      compare(this.sortedValues[sortedIndex], orderedValue) === 0
    ) {
      if (
        areSameValueZeroEqual(
          this.sortedExactValues[sortedIndex],
          normalizedValue,
        )
      )
        return sortedIndex
      sortedIndex++
    }
    return undefined
  }

  private removeFromBucket(
    key: TKey,
    normalizedValue: unknown,
    position: number | undefined,
  ): void {
    const keySet = this.editBucket(normalizedValue)
    if (!keySet?.delete(key)) return
    if (keySet.size === 0) this.valueMap.delete(normalizedValue)
    if (position !== undefined) {
      this.editOrder()
      this.sortedValues.splice(position, 1)
      this.sortedExactValues.splice(position, 1)
    }
  }

  /**
   * Updates a value in the index
   */
  update(key: TKey, oldItem: any, newItem: any): void {
    const oldIndexedValue = this.evaluateIndexExpression(oldItem)
    let newIndexedValue: unknown
    try {
      newIndexedValue = this.evaluateAddedValue(key, newItem)
    } catch (error) {
      // Direct updates retain their remove-then-add failure behavior. A failed
      // publication preparation discards this change with the private draft.
      this.remove(key, oldItem)
      throw error
    }

    const oldValue = normalizeValue(oldIndexedValue)
    const newValue = normalizeValue(newIndexedValue)
    // Compare against the prospective order before changing either bucket.
    for (;;) {
      const version = this.mutationVersion
      const indexed = this.indexedKeys.has(key)
      const matchesOldValue = this.valueMap.get(oldValue)?.has(key)
      if (indexed && !matchesOldValue) throw indexOldValueMismatch(key)
      if (
        areSameValueZeroEqual(oldValue, newValue) &&
        matchesOldValue &&
        indexed
      ) {
        // Within one exact class, only Date/number changes relational domain.
        if (typeof oldIndexedValue === typeof newIndexedValue) return
        this.removeRangeValue(oldIndexedValue)
        this.addRangeValue(newIndexedValue)
        this.mutationVersion++
        return
      }
      const orderedValue = orderValue(newIndexedValue)
      // A comparator can write another key. Stop comparing stale positions
      // after reentry, then plan against the updated order.
      const compare = (left: unknown, right: unknown) =>
        version === this.mutationVersion ? this.compareFn(left, right) : 0
      const removal = this.removalPosition(
        key,
        oldValue,
        oldIndexedValue,
        compare,
      )
      const insertion = this.valueMap.has(newValue)
        ? undefined
        : findInsertPositionInArray(
            this.sortedValues,
            orderedValue,
            compare,
            removal,
          )
      if (version !== this.mutationVersion) continue
      this.removeFromBucket(key, oldValue, removal)
      if (indexed) this.removeRangeValue(oldIndexedValue)
      this.addToBucket(key, newValue, orderedValue, insertion)
      this.addRangeValue(newIndexedValue)
      this.indexedKeys.add(key)
      this.mutationVersion++
      return
    }
  }

  /**
   * Builds the index from a collection of entries
   */
  build(entries: Iterable<[TKey, any]>): void {
    this.clear()

    for (const [key, item] of entries) {
      const indexedValue = this.evaluateAddedValue(key, item)
      const value = normalizeValue(indexedValue)
      const keys = this.editBucket(value)
      if (keys) keys.add(key)
      else {
        this.valueMap.set(value, new Set([key]))
        this.sortedValues.push(orderValue(indexedValue))
        this.sortedExactValues.push(value)
      }
      this.addRangeValue(indexedValue)
      this.indexedKeys.add(key)
    }

    // Array.sort moves raw undefined values last without comparing them.
    // Wrap values so nulls-first comparison runs during a full build.
    let sortable = this.sortedValues.map((value, index) => ({
      value,
      exact: this.sortedExactValues[index],
    }))
    for (;;) {
      const version = this.mutationVersion
      sortable.sort((left, right) =>
        version === this.mutationVersion
          ? this.compareFn(left.value, right.value)
          : 0,
      )
      if (version === this.mutationVersion) {
        this.sortedValues = sortable.map(({ value }) => value)
        this.sortedExactValues = sortable.map(({ exact }) => exact)
        return
      }
      // A comparator wrote while sorting. Keep the raw values from both the
      // input and the new order, then judge ownership from the live buckets.
      // A nested removal can have searched the not-yet-sorted build order.
      const current = this.sortedValues.map((value, index) => ({
        value,
        exact: this.sortedExactValues[index],
      }))
      sortable = [
        ...new Map(
          [...sortable, ...current].map((entry) => [entry.exact, entry]),
        ).values(),
      ].filter(({ exact }) => this.valueMap.has(exact))
    }
  }

  /**
   * Clears all data from the index
   */
  clear(): void {
    this.mutationVersion++
    this.valueMap.clear()
    this.sortedValues = []
    this.sortedExactValues = []
    this.sharesOrder = false
    this.indexedKeys.clear()
    this.clearRangeValues()
  }

  lookup(operation: IndexOperation, value: any): Set<TKey> {
    const result = this.lookupSupportedOperation(operation, value)
    if (result !== undefined) return result
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Operation ${operation} not supported by BasicIndex`
        : codedMessage(100, { operation }),
    )
  }

  /**
   * Gets the number of indexed keys
   */
  get keyCount(): number {
    return this.indexedKeys.size
  }

  /**
   * Performs an equality lookup - O(1)
   */
  equalityLookup(value: any): Set<TKey> {
    const normalizedValue = normalizeValue(value)
    const keys = this.valueMap.get(normalizedValue)
    return keys instanceof Set ? keys : new Set(keys)
  }

  /**
   * Performs a range query using binary search - O(log n + m)
   */
  rangeQuery(options: RangeQueryOptions = {}): Set<TKey> {
    const { from, to, fromInclusive = true, toInclusive = true } = options
    const result = new Set<TKey>()

    if (this.sortedValues.length === 0) {
      return result
    }

    const hasFrom = `from` in options
    const hasTo = `to` in options

    for (;;) {
      const version = this.mutationVersion
      // A comparison can edit another row. Finish no stale comparison, then
      // discover both boundaries again against the changed membership.
      const compare = (left: unknown, right: unknown) =>
        version === this.mutationVersion ? this.compareFn(left, right) : 0
      const startIdx = hasFrom
        ? this.findBoundary(from, !fromInclusive, compare)
        : 0
      const endIdx = hasTo
        ? this.findBoundary(to, toInclusive, compare)
        : this.sortedValues.length
      if (version !== this.mutationVersion) continue

      // Boundary discovery returned without reentry. No comparator runs while
      // collecting, so every ordered slot still owns its exact bucket.
      for (let i = startIdx; i < endIdx; i++) {
        const keys = this.valueMap.get(this.sortedExactValues[i])!
        for (const key of keys) result.add(key)
      }
      return result
    }
  }

  /**
   * Returns the next n items in sorted order
   */
  take(n: number, from: any, filterFn?: (key: TKey) => boolean): Array<TKey> {
    return this.takeFromIndex(
      n,
      (compare) => this.findBoundary(from, true, compare),
      1,
      filterFn,
    )
  }

  /**
   * Returns the next n items in reverse sorted order
   */
  takeReversed(
    n: number,
    from: any,
    filterFn?: (key: TKey) => boolean,
  ): Array<TKey> {
    return this.takeFromIndex(
      n,
      (compare) => this.findBoundary(from, false, compare) - 1,
      -1,
      filterFn,
    )
  }

  /**
   * Returns the first n items in sorted order (from the start)
   */
  takeFromStart(n: number, filterFn?: (key: TKey) => boolean): Array<TKey> {
    return this.takeFromIndex(n, () => 0, 1, filterFn)
  }

  /**
   * Returns the first n items in reverse sorted order (from the end)
   */
  takeReversedFromEnd(
    n: number,
    filterFn?: (key: TKey) => boolean,
  ): Array<TKey> {
    return this.takeFromIndex(
      n,
      () => this.sortedValues.length - 1,
      -1,
      filterFn,
    )
  }

  /** First slot at the boundary, or after its whole comparator-equal group. */
  private findBoundary(
    value: unknown,
    after: boolean,
    compare: (left: unknown, right: unknown) => number,
  ): number {
    const ordered = orderValue(value)
    let index = findInsertPositionInArray(this.sortedValues, ordered, compare)
    while (
      after &&
      index < this.sortedValues.length &&
      compare(this.sortedValues[index], ordered) === 0
    )
      index++
    return index
  }

  private takeFromIndex(
    n: number,
    startIndex: (compare: (left: unknown, right: unknown) => number) => number,
    step: 1 | -1,
    filterFn?: (key: TKey) => boolean,
  ): Array<TKey> {
    for (;;) {
      const version = this.mutationVersion
      const compare = (left: unknown, right: unknown) =>
        version === this.mutationVersion ? this.compareFn(left, right) : 0
      const result: Array<TKey> = []
      let index = startIndex(compare)
      if (version !== this.mutationVersion) continue
      while (
        index >= 0 &&
        index < this.sortedValues.length &&
        result.length < n
      ) {
        const groupValue = this.sortedValues[index]
        const groupKeys: Array<TKey> = []
        do {
          for (const key of this.valueMap.get(this.sortedExactValues[index]) ??
            []) {
            groupKeys.push(key)
          }
          index += step
        } while (
          index >= 0 &&
          index < this.sortedValues.length &&
          compare(this.sortedValues[index], groupValue) === 0
        )
        groupKeys.sort(step === 1 ? compareKeys : compareKeysReversed)
        for (const key of groupKeys) {
          if (filterFn?.(key) ?? true) result.push(key)
          if (result.length >= n) break
        }
      }
      // Both cursor discovery and comparator-group traversal can reenter.
      // Retry the complete read so a stale slot cannot skip or repeat a key.
      if (version === this.mutationVersion) return result
    }
  }
}

builtInIndexResolverNames.set(BasicIndex, `BasicIndex`)
