import { compareKeys } from '@tanstack/db-ivm'
import { areSameValueZeroEqual, normalizeValue } from '../utils/comparison.js'
import { codedMessage, devBuild } from '../error-message.js'
import {
  compareKeysReversed,
  findInsertPositionInArray,
} from '../utils/array-utils.js'
import { MapDraft } from '../utils/map-draft.js'
import {
  BaseIndex,
  builtInIndexResolverNames,
  warnRemovalFailure,
} from './base-index.js'
import type { IndexComparisonOptions, IndexOperation } from './base-index.js'
import type { RangeQueryOptions } from './btree-index.js'
import type { MutableMap } from '../utils/map-draft.js'

export type { RangeQueryOptions } from './btree-index.js'

/**
 * Options for Basic index
 */
export type BasicIndexOptions = IndexComparisonOptions

function orderValue(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value
}

type IndexBucket<TKey> = Set<TKey> | IndexBucketDraft<TKey>

/** Membership edits over a retained bucket, in insertion order. */
class IndexBucketDraft<TKey> {
  private edits = new Map<TKey, boolean>()
  size: number

  constructor(private readonly source: IndexBucket<TKey>) {
    this.size = source.size
  }

  has(key: TKey): boolean {
    return this.edits.get(key) ?? this.source.has(key)
  }

  add(key: TKey): void {
    if (this.has(key)) return
    this.size++
    this.edits.delete(key)
    this.edits.set(key, true)
  }

  delete(key: TKey): boolean {
    if (!this.has(key)) return false
    this.size--
    this.edits.set(key, false)
    return true
  }

  *[Symbol.iterator](): IterableIterator<TKey> {
    for (const key of this.source) {
      if (!this.edits.has(key)) yield key
    }
    for (const [key, included] of this.edits) {
      if (included) yield key
    }
  }

  install(): IndexBucket<TKey> {
    for (const [key, included] of this.edits) {
      this.source.delete(key)
      if (included) this.source.add(key)
    }
    return this.source
  }
}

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
  private indexedKeys: MutableMap<TKey, true> = new Map()

  protected override forkForPublication(): this {
    const draft = this.copyForPublication()
    draft.valueMap = new MapDraft(this.valueMap)
    draft.sortedValues = this.sortedValues
    draft.sortedExactValues = this.sortedExactValues
    draft.sharesOrder = true
    this.sharesOrder = true
    draft.indexedKeys = new MapDraft(this.indexedKeys)
    return draft
  }

  protected override installPublicationDraft(draft: this): void {
    ;(draft.valueMap as MapDraft<unknown, IndexBucket<TKey>>).install((keys) =>
      keys instanceof IndexBucketDraft ? keys.install() : keys,
    )
    ;(draft.indexedKeys as MapDraft<TKey, true>).install()
    this.sortedValues = draft.sortedValues
    this.sortedExactValues = draft.sortedExactValues
    this.sharesOrder = draft.sharesOrder
    super.installPublicationDraft(draft)
  }

  private editBucket(value: unknown): IndexBucket<TKey> | undefined {
    return this.valueMap instanceof MapDraft
      ? this.valueMap.editable(value, (keys) => new IndexBucketDraft(keys))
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

    this.addToBucket(key, normalizedValue, indexedValue)
    this.addRangeValue(indexedValue)

    this.indexedKeys.set(key, true)
    this.mutationVersion++
  }

  private addToBucket(
    key: TKey,
    normalizedValue: unknown,
    value: unknown,
    position?: number,
  ): void {
    const keySet = this.editBucket(normalizedValue)
    if (keySet) {
      // Value already exists, just add the key to the set
      keySet.add(key)
    } else {
      // New value. Find its sorted position first: a comparator failure must
      // throw before the index changes.
      const orderedValue = position === undefined ? orderValue(value) : value
      const insertIdx =
        position ??
        findInsertPositionInArray(
          this.sortedValues,
          orderedValue,
          this.compareFn,
        )
      this.valueMap.set(normalizedValue, new Set([key]))
      this.editOrder()
      this.sortedValues.splice(insertIdx, 0, orderedValue)
      this.sortedExactValues.splice(insertIdx, 0, normalizedValue)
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
      if (this.indexedKeys.delete(key)) this.mutationVersion++
      return
    }

    const normalizedValue = normalizeValue(indexedValue)

    this.removeFromBucket(
      key,
      normalizedValue,
      this.removalPosition(key, normalizedValue, indexedValue),
    )
    this.removeRangeValue(indexedValue)

    this.indexedKeys.delete(key)
    this.mutationVersion++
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
    let oldIndexedValue: unknown
    let newIndexedValue: unknown
    try {
      oldIndexedValue = this.evaluateIndexExpression(oldItem)
      newIndexedValue = this.evaluateIndexExpression(newItem)
    } catch {
      this.remove(key, oldItem)
      this.add(key, newItem)
      return
    }

    const oldValue = normalizeValue(oldIndexedValue)
    const newValue = normalizeValue(newIndexedValue)
    if (
      areSameValueZeroEqual(oldValue, newValue) &&
      this.valueMap.get(newValue)?.has(key) &&
      this.indexedKeys.has(key)
    ) {
      if (Object.is(oldIndexedValue, newIndexedValue)) return
      this.removeRangeValue(oldIndexedValue)
      this.addRangeValue(newIndexedValue)
      this.mutationVersion++
      return
    }

    // Compare against the prospective order before changing either bucket.
    const orderedValue = orderValue(newIndexedValue)
    for (;;) {
      const version = this.mutationVersion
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
      this.removeRangeValue(oldIndexedValue)
      this.addToBucket(key, newValue, orderedValue, insertion)
      this.addRangeValue(newIndexedValue)
      this.indexedKeys.set(key, true)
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
      this.indexedKeys.set(key, true)
    }

    // Array.sort moves raw undefined values last without comparing them.
    // Wrap values so nulls-first comparison runs during a full build.
    const sortable = this.sortedValues.map((value, index) => ({
      value,
      exact: this.sortedExactValues[index],
    }))
    sortable.sort((left, right) => this.compareFn(left.value, right.value))
    this.sortedValues = sortable.map(({ value }) => value)
    this.sortedExactValues = sortable.map(({ exact }) => exact)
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

    const orderedFrom = orderValue(from)
    const orderedTo = orderValue(to)
    const hasFrom = `from` in options
    const hasTo = `to` in options

    // Find start index
    let startIdx = 0
    if (hasFrom) {
      startIdx = findInsertPositionInArray(
        this.sortedValues,
        orderedFrom,
        this.compareFn,
      )
      // Comparator-equal values form one range boundary even when they are
      // distinct equality keys.
      while (
        !fromInclusive &&
        startIdx < this.sortedValues.length &&
        this.compareFn(this.sortedValues[startIdx], orderedFrom) === 0
      ) {
        startIdx++
      }
    }

    // Find end index
    let endIdx = this.sortedValues.length
    if (hasTo) {
      endIdx = findInsertPositionInArray(
        this.sortedValues,
        orderedTo,
        this.compareFn,
      )
      // Include the whole comparator group at an inclusive upper boundary.
      while (
        toInclusive &&
        endIdx < this.sortedValues.length &&
        this.compareFn(this.sortedValues[endIdx], orderedTo) === 0
      ) {
        endIdx++
      }
    }

    // Collect all keys in range
    for (let i = startIdx; i < endIdx; i++) {
      const keys = this.valueMap.get(this.sortedExactValues[i])
      if (keys) {
        for (const key of keys) result.add(key)
      }
    }

    return result
  }

  /**
   * Returns the next n items in sorted order
   */
  take(n: number, from: any, filterFn?: (key: TKey) => boolean): Array<TKey> {
    const orderedFrom = orderValue(from)
    let startIdx = findInsertPositionInArray(
      this.sortedValues,
      orderedFrom,
      this.compareFn,
    )
    // Skip past the 'from' value (exclusive)
    while (
      startIdx < this.sortedValues.length &&
      this.compareFn(this.sortedValues[startIdx], orderedFrom) <= 0
    ) {
      startIdx++
    }

    return this.takeFromIndex(n, startIdx, 1, filterFn)
  }

  /**
   * Returns the next n items in reverse sorted order
   */
  takeReversed(
    n: number,
    from: any,
    filterFn?: (key: TKey) => boolean,
  ): Array<TKey> {
    const orderedFrom = orderValue(from)
    let startIdx =
      findInsertPositionInArray(
        this.sortedValues,
        orderedFrom,
        this.compareFn,
      ) - 1
    // Skip past the 'from' value (exclusive)
    while (
      startIdx >= 0 &&
      this.compareFn(this.sortedValues[startIdx], orderedFrom) >= 0
    ) {
      startIdx--
    }

    return this.takeFromIndex(n, startIdx, -1, filterFn)
  }

  /**
   * Returns the first n items in sorted order (from the start)
   */
  takeFromStart(n: number, filterFn?: (key: TKey) => boolean): Array<TKey> {
    return this.takeFromIndex(n, 0, 1, filterFn)
  }

  /**
   * Returns the first n items in reverse sorted order (from the end)
   */
  takeReversedFromEnd(
    n: number,
    filterFn?: (key: TKey) => boolean,
  ): Array<TKey> {
    return this.takeFromIndex(n, this.sortedValues.length - 1, -1, filterFn)
  }

  private takeFromIndex(
    n: number,
    startIndex: number,
    step: 1 | -1,
    filterFn?: (key: TKey) => boolean,
  ): Array<TKey> {
    const result: Array<TKey> = []
    let index = startIndex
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
        this.compareFn(this.sortedValues[index], groupValue) === 0
      )
      groupKeys.sort(step === 1 ? compareKeys : compareKeysReversed)
      for (const key of groupKeys) {
        if (filterFn?.(key) ?? true) result.push(key)
        if (result.length >= n) break
      }
    }
    return result
  }
}

builtInIndexResolverNames.set(BasicIndex, `BasicIndex`)
