import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing'
import { binarySearch, compareKeys } from '../utils.js'

// Abstraction for fractionally indexed values
export type FractionalIndex = string
export type IndexedValue<V> = [V, FractionalIndex]

/**
 * Creates a comparator for [key, value] tuples that first compares values,
 * then uses the row key as a stable tie-breaker.
 */
export function createKeyedComparator<K extends string | number, T>(
  comparator: (a: T, b: T) => number,
): (a: [K, T], b: [K, T]) => number {
  return ([aKey, aVal], [bKey, bVal]) => {
    // First compare on the value
    const valueComparison = comparator(aVal, bVal)
    if (valueComparison !== 0) {
      return valueComparison
    }
    // If the values are equal, use the row key as tie-breaker
    // This provides stable, deterministic ordering since keys are string | number
    return compareKeys(aKey, bKey)
  }
}

export type TopKChanges<V> = {
  /** Indicates which element moves into the topK (if any) */
  moveIn: IndexedValue<V> | null
  /** Indicates which element moves out of the topK (if any) */
  moveOut: IndexedValue<V> | null
}

export type TopKMoveChanges<V> = {
  /** Flag that marks whether there were any changes to the topK */
  changes: boolean
  /** Indicates which elements move into the topK (if any) */
  moveIns: Array<IndexedValue<V>>
  /** Indicates which elements move out of the topK (if any) */
  moveOuts: Array<IndexedValue<V>>
}

/**
 * A topK data structure that supports insertions and deletions
 * and returns changes to the topK.
 */
export interface TopK<V> {
  size: number
  /**
   * The number of leading window values that satisfy a predicate that holds
   * for a prefix of the window order. Optional; a caller falls back to size.
   */
  countLeadingInWindow?: (predicate: (value: V) => boolean) => number
  insert: (value: V) => TopKChanges<V>
  delete: (value: V) => TopKChanges<V>
}

/**
 * Implementation of a topK data structure.
 * Uses a sorted array internally to store the values and keeps a topK window over that array.
 * Inserts and deletes are O(n) operations because worst case an element is inserted/deleted
 * at the start of the array which causes all the elements to shift to the right/left.
 */
export type TopKKeyCompare<V> = {
  extract: (value: V) => unknown
  compare: (aKey: unknown, bKey: unknown, aVal: V, bVal: V) => number
}

export class TopKArray<V> implements TopK<V> {
  #sortedValues: Array<IndexedValue<V>> = []
  #sortKeys: Array<unknown> | undefined
  #comparator: (a: IndexedValue<V>, b: V) => number
  #valueComparator: (a: V, b: V) => number
  #keyCompare: TopKKeyCompare<V> | undefined
  #topKStart: number
  #topKLimit: number

  get #topKEnd(): number {
    return this.#topKStart + this.#topKLimit
  }

  constructor(
    offset: number,
    limit: number,
    comparator: (a: V, b: V) => number,
    keyCompare?: TopKKeyCompare<V>,
  ) {
    this.#topKStart = offset
    this.#topKLimit = limit
    this.#valueComparator = comparator
    this.#comparator = ([row], target) => comparator(row, target)
    this.#keyCompare = keyCompare
    if (keyCompare) this.#sortKeys = []
  }

  get size(): number {
    return Math.max(
      0,
      Math.min(this.#topKEnd, this.#sortedValues.length) -
        Math.max(0, this.#topKStart),
    )
  }

  get totalLength(): number {
    return this.#sortedValues.length
  }

  countLeadingInWindow(predicate: (value: V) => boolean): number {
    let count = 0
    const start = Math.max(0, this.#topKStart)
    const end = Math.min(this.#topKEnd, this.#sortedValues.length)
    for (let index = start; index < end; index++) {
      if (!predicate(this.#sortedValues[index]![0])) break
      count++
    }
    return count
  }

  /**
   * Moves the topK window
   */
  move({
    offset,
    limit,
  }: {
    offset?: number
    limit?: number
  }): TopKMoveChanges<V> {
    const oldOffset = this.#topKStart
    const oldLimit = this.#topKLimit
    const oldEnd = this.#topKEnd
    this.#topKStart = offset ?? oldOffset
    this.#topKLimit = limit ?? oldLimit

    // A window minus another window has at most two intervals. Slice the rows
    // directly, clamping negative endpoints to rank zero rather than letting
    // slice interpret them relative to the end of the array.
    // Keep authored bounds exact for future inserts and partial moves.
    const slice = (start: number, end: number) =>
      this.#sortedValues.slice(Math.max(0, start), Math.max(0, end))
    const outside = (
      start: number,
      end: number,
      otherStart: number,
      otherEnd: number,
    ) =>
      slice(start, Math.min(end, otherStart)).concat(
        slice(Math.max(start, otherEnd), end),
      )
    const moveIns = outside(this.#topKStart, this.#topKEnd, oldOffset, oldEnd)
    const moveOuts = outside(oldOffset, oldEnd, this.#topKStart, this.#topKEnd)

    // It could be that there are changes (i.e. moveIns or moveOuts)
    // but that the collection is lazy so we don't have the data yet that needs to move in/out
    // so `moveIns` and `moveOuts` will be empty but `changes` will be true
    // this will tell the caller that it needs to run the graph to load more data
    const changes =
      (oldLimit > 0 || this.#topKLimit > 0) &&
      (oldOffset !== this.#topKStart || oldLimit !== this.#topKLimit)
    return { moveIns, moveOuts, changes }
  }

  #findIndex(value: V, extractedKey?: unknown): number {
    const keyCompare = this.#keyCompare
    const sortKeys = this.#sortKeys
    if (!keyCompare || !sortKeys) {
      return binarySearch(this.#sortedValues, value, this.#comparator)
    }
    const sorted = this.#sortedValues
    let low = 0
    let high = sorted.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (
        keyCompare.compare(sortKeys[mid], extractedKey, sorted[mid]![0], value) <
        0
      ) {
        low = mid + 1
      } else {
        high = mid
      }
    }
    return low
  }

  /**
   * Bulk-loads values into an empty TopKArray in O(n log n) time, avoiding
   * repeated O(n) splices and transient window churn. Returns the entries that
   * fall inside the current window.
   */
  bulkLoad(values: Array<V>): Array<IndexedValue<V>> {
    const n = values.length
    if (n === 0) return []
    const keyCompare = this.#keyCompare
    const indices = generateNKeysBetween(null, null, n)
    if (keyCompare && this.#sortKeys) {
      const extracted = new Array<unknown>(n)
      const order = new Array<number>(n)
      for (let i = 0; i < n; i++) {
        extracted[i] = keyCompare.extract(values[i]!)
        order[i] = i
      }
      order.sort((a, b) =>
        keyCompare.compare(extracted[a], extracted[b], values[a]!, values[b]!),
      )
      const sorted = new Array<IndexedValue<V>>(n)
      const keys = new Array<unknown>(n)
      for (let i = 0; i < n; i++) {
        const idx = order[i]!
        sorted[i] = [values[idx]!, indices[i]!]
        keys[i] = extracted[idx]
      }
      this.#sortedValues = sorted
      this.#sortKeys = keys
    } else {
      const copy = values.slice().sort(this.#valueComparator)
      const sorted = new Array<IndexedValue<V>>(n)
      for (let i = 0; i < n; i++) {
        sorted[i] = [copy[i]!, indices[i]!]
      }
      this.#sortedValues = sorted
    }
    const start = this.#topKStart
    const end = this.#topKEnd
    if (start === end) return []
    return this.#sortedValues.slice(Math.max(0, start), Math.max(0, end))
  }

  /**
   * Bulk-merges new values into a non-empty TopKArray in O(m log m + n) time,
   * preserving existing fractional indices and computing exact window deltas.
   */
  bulkMerge(values: Array<V>): {
    moveIns: Array<IndexedValue<V>>
    moveOuts: Array<IndexedValue<V>>
  } {
    const m = values.length
    if (m === 0) return { moveIns: [], moveOuts: [] }
    const oldSorted = this.#sortedValues
    const n = oldSorted.length
    if (n === 0) {
      return { moveIns: this.bulkLoad(values), moveOuts: [] }
    }

    const keyCompare = this.#keyCompare
    const oldKeys = this.#sortKeys
    const newVals = new Array<V>(m)
    let newKeys: Array<unknown> | undefined
    if (keyCompare && oldKeys) {
      const extracted = new Array<unknown>(m)
      const order = new Array<number>(m)
      for (let i = 0; i < m; i++) {
        extracted[i] = keyCompare.extract(values[i]!)
        order[i] = i
      }
      order.sort((a, b) =>
        keyCompare.compare(extracted[a], extracted[b], values[a]!, values[b]!),
      )
      newKeys = new Array<unknown>(m)
      for (let i = 0; i < m; i++) {
        const idx = order[i]!
        newVals[i] = values[idx]!
        newKeys[i] = extracted[idx]
      }
    } else {
      const sorted = values.slice().sort(this.#valueComparator)
      for (let i = 0; i < m; i++) newVals[i] = sorted[i]!
    }

    const total = n + m
    const merged = new Array<IndexedValue<V>>(total)
    const mergedKeys = newKeys ? new Array<unknown>(total) : undefined
    const winStart = Math.max(0, this.#topKStart)
    const winEnd =
      this.#topKStart === this.#topKEnd ? winStart : Math.max(0, this.#topKEnd)
    const moveIns: Array<IndexedValue<V>> = []
    const moveOuts: Array<IndexedValue<V>> = []

    let i = 0
    let j = 0
    let out = 0
    while (i < n || j < m) {
      // Advance existing rows strictly less than the next new row.
      while (
        i < n &&
        (j >= m ||
          (keyCompare && oldKeys && newKeys
            ? keyCompare.compare(
                oldKeys[i],
                newKeys[j],
                oldSorted[i]![0],
                newVals[j]!,
              ) < 0
            : this.#valueComparator(oldSorted[i]![0], newVals[j]!) < 0))
      ) {
        const entry = oldSorted[i]!
        merged[out] = entry
        if (mergedKeys && oldKeys) mergedKeys[out] = oldKeys[i]
        const wasIn = i >= winStart && i < winEnd
        const nowIn = out >= winStart && out < winEnd
        if (!wasIn && nowIn) moveIns.push(entry)
        else if (wasIn && !nowIn) moveOuts.push(entry)
        i++
        out++
      }

      if (j >= m) break

      // Collect the contiguous run of new rows that belong before oldSorted[i].
      const runStart = j
      if (i < n) {
        const nextOldVal = oldSorted[i]![0]
        const nextOldKey = oldKeys?.[i]
        while (
          j < m &&
          (keyCompare && oldKeys && newKeys
            ? keyCompare.compare(
                nextOldKey,
                newKeys[j],
                nextOldVal,
                newVals[j]!,
              ) >= 0
            : this.#valueComparator(nextOldVal, newVals[j]!) >= 0)
        ) {
          j++
        }
      } else {
        j = m
      }

      const runLen = j - runStart
      const leftFrac = i > 0 ? oldSorted[i - 1]![1] : null
      const rightFrac = i < n ? oldSorted[i]![1] : null
      if (runLen === 1) {
        const frac = generateKeyBetween(leftFrac, rightFrac)
        const entry: IndexedValue<V> = [newVals[runStart]!, frac]
        merged[out] = entry
        if (mergedKeys && newKeys) mergedKeys[out] = newKeys[runStart]
        if (out >= winStart && out < winEnd) moveIns.push(entry)
        out++
      } else {
        const fracs = generateNKeysBetween(leftFrac, rightFrac, runLen)
        for (let k = 0; k < runLen; k++) {
          const entry: IndexedValue<V> = [newVals[runStart + k]!, fracs[k]!]
          merged[out] = entry
          if (mergedKeys && newKeys) mergedKeys[out] = newKeys[runStart + k]
          if (out >= winStart && out < winEnd) moveIns.push(entry)
          out++
        }
      }
    }

    this.#sortedValues = merged
    if (mergedKeys) this.#sortKeys = mergedKeys
    return { moveIns, moveOuts }
  }

  insert(value: V): TopKChanges<V> {
    const extractedKey = this.#keyCompare?.extract(value)
    // Lookup insert position
    const index = this.#findIndex(value, extractedKey)
    // Generate fractional index based on the fractional indices of the elements before and after it
    const fractionalIndex = generateKeyBetween(
      this.#sortedValues[index - 1]?.[1] ?? null,
      this.#sortedValues[index]?.[1] ?? null,
    )

    // Insert the value at the correct position
    const val: IndexedValue<V> = [value, fractionalIndex]
    // Splice is O(n) where n = all elements in the collection (i.e. n >= k) !
    this.#sortedValues.splice(index, 0, val)
    this.#sortKeys?.splice(index, 0, extractedKey)

    return this.#windowChanges(index, true)
  }

  /**
   * Deletes a value that may or may not be in the topK.
   * IMPORTANT: this assumes that the value is present in the collection
   *            if it's not the case it will remove the element
   *            that is on the position where the provided `value` would be.
   */
  delete(value: V): TopKChanges<V> {
    const extractedKey = this.#keyCompare?.extract(value)
    // Lookup delete position
    const index = this.#findIndex(value, extractedKey)
    // Remove the value at that position
    const [removedElem] = this.#sortedValues.splice(index, 1)
    this.#sortKeys?.splice(index, 1)

    return this.#windowChanges(index, false, removedElem)
  }

  // Insertion shifts retained rows right; deletion shifts them left. Only a
  // change before the exclusive end can cross either window boundary.
  #windowChanges(
    index: number,
    inserting: boolean,
    removed?: IndexedValue<V>,
  ): TopKChanges<V> {
    const start = this.#topKStart
    const end = this.#topKEnd
    if (start === end || index >= end) return { moveIn: null, moveOut: null }
    const moveIn =
      this.#sortedValues[inserting ? Math.max(index, start) : end - 1] ?? null
    // A deletion before the window ejects its first row, now at start - 1;
    // a deletion inside it ejects the removed row. Insertion ejects the last
    // row, now at end.
    const moveOut = inserting
      ? this.#sortedValues[end]
      : index < start
        ? this.#sortedValues[start - 1]
        : removed
    return { moveIn, moveOut: moveOut ?? null }
  }
}
