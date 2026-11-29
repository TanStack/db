import { compareHashValues } from '../hashing/hash.js'
import { compareKeys } from '../utils.js'
import { TopKArray } from './topKArray.js'
import type { MultiSet } from '../multiset.js'
import type { IndexedValue, TopKKeyCompare } from './topKArray.js'

type TopKOutput<K, T> = Array<[[K, IndexedValue<T>], number]>

export function createExtractedKeyCompare<K extends string | number, T>(
  valueExtractor: (value: T) => unknown,
  valueComparator: (a: unknown, b: unknown) => number,
): TopKKeyCompare<[K, T]> {
  return {
    extract: ([, value]) => valueExtractor(value),
    compare: (aKey, bKey, [aRowKey], [bRowKey]) => {
      const valueComparison = valueComparator(aKey, bKey)
      if (valueComparison !== 0) return valueComparison
      return compareKeys(aRowKey, bRowKey)
    },
  }
}

/** Apply a keyed batch's retractions before additions. An outer join can emit
 * a replacement in the opposite order; key multiplicity alone would hide it.
 * Consolidate first so a transient value added and removed in this same turn
 * cannot be mistaken for the final replacement. Use structural identity of
 * row values: map can allocate a fresh value for each side of a cancelling
 * pair, and -0 and 0 are distinct row values (maintainer decision
 * 2026-11-02), so a change of only a zero's sign is a replacement.
 * No state survives the run.
 */
export function* topKBatch<K, T>(messages: Array<MultiSet<[K, T]>>) {
  const keyed = new Map<K, [[K, T], number] | Array<[[K, T], number]>>()
  let hasNegative = false
  for (const message of messages) {
    for (const [value, weight] of message.getInner()) {
      const key = value[0]
      const existing = keyed.get(key)
      if (existing === undefined) {
        keyed.set(key, [value, weight])
        if (weight < 0) hasNegative = true
        continue
      }
      if (typeof existing[1] === `number`) {
        const single = existing as [[K, T], number]
        if (compareHashValues(single[0][1], value[1], true)) {
          single[1] += weight
          if (single[1] < 0) hasNegative = true
        } else {
          keyed.set(key, [single, [value, weight]])
          if (weight < 0) hasNegative = true
        }
        continue
      }
      const entries = existing as Array<[[K, T], number]>
      // Compare only versions of the same key. A per-key scan keeps normal
      // replacements cheap and never merges keys on a hash collision.
      const previous = entries.find(([candidate]) =>
        compareHashValues(candidate[1], value[1], true),
      )
      if (previous) {
        previous[1] += weight
        if (previous[1] < 0) hasNegative = true
      } else {
        entries.push([value, weight])
        if (weight < 0) hasNegative = true
      }
    }
  }
  if (hasNegative) {
    for (const item of keyed.values()) {
      if (typeof item[1] === `number`) {
        if (item[1] < 0) yield item as [[K, T], number]
      } else {
        for (const entry of item as Array<[[K, T], number]>) {
          if (entry[1] < 0) yield entry
        }
      }
    }
  }
  for (const item of keyed.values()) {
    if (typeof item[1] === `number`) {
      if (item[1] > 0) yield item as [[K, T], number]
    } else {
      for (const entry of item as Array<[[K, T], number]>) {
        if (entry[1] > 0) yield entry
      }
    }
  }
}

/**
 * An array window with keyed support tracking and signed output projection.
 *
 * This class is used by both TopKWithFractionalIndexOperator (single instance)
 * and GroupedTopKWithFractionalIndexOperator (one instance per group).
 */
export class TopKState<K extends string | number, T> extends TopKArray<[K, T]> {
  #multiplicities: Map<K, number> = new Map()

  get isEmpty(): boolean {
    // Installed rows are exactly the keys with positive support. Negative
    // support remains recorded, so an empty map also means an empty array.
    return this.#multiplicities.size === 0
  }

  /**
   * Process a consolidated batch (retractions before additions). Batches of
   * newly positive rows bulk-load or bulk-merge in O(m log m + n) instead of
   * repeated O(n) array splices.
   */
  processBatch(
    batch: Iterable<[[K, T], number]>,
    result: TopKOutput<K, T>,
  ): void {
    let toInsert: Array<[K, T]> | undefined
    const flushInserts = () => {
      if (!toInsert || toInsert.length === 0) return
      if (super.totalLength === 0) {
        for (const movedIn of super.bulkLoad(toInsert)) {
          appendMove(movedIn, result, 1)
        }
      } else if (toInsert.length >= 16) {
        const { moveIns, moveOuts } = super.bulkMerge(toInsert)
        for (const movedIn of moveIns) appendMove(movedIn, result, 1)
        for (const movedOut of moveOuts) appendMove(movedOut, result, -1)
      } else {
        for (let i = 0; i < toInsert.length; i++) {
          const changes = super.insert(toInsert[i]!)
          appendMove(changes.moveIn, result, 1)
          appendMove(changes.moveOut, result, -1)
        }
      }
      toInsert = undefined
    }

    for (const [[key, value], multiplicity] of batch) {
      if (multiplicity === 0) continue
      if (multiplicity < 0) {
        flushInserts()
        this.processElement(key, value, multiplicity, result)
        continue
      }
      const oldMultiplicity = this.#multiplicities.get(key) ?? 0
      const newMultiplicity = oldMultiplicity + multiplicity
      if (newMultiplicity === 0) this.#multiplicities.delete(key)
      else this.#multiplicities.set(key, newMultiplicity)
      if (oldMultiplicity <= 0 && newMultiplicity > 0) {
        ;(toInsert ??= []).push([key, value])
      }
    }
    flushInserts()
  }

  /**
   * Process an element update (insert or delete based on multiplicity change).
   * Append the signed changes to the topK window to the caller's output.
   */
  processElement(
    key: K,
    value: T,
    multiplicity: number,
    result: TopKOutput<K, T>,
  ): void {
    const oldMultiplicity = this.#multiplicities.get(key) ?? 0
    const newMultiplicity = oldMultiplicity + multiplicity
    if (multiplicity !== 0) {
      if (newMultiplicity === 0) this.#multiplicities.delete(key)
      else this.#multiplicities.set(key, newMultiplicity)
    }

    // Crossing positive support inserts or removes a row. Other changes leave
    // visibility unchanged and produce no window delta.
    if (oldMultiplicity > 0 !== newMultiplicity > 0) {
      const changes =
        newMultiplicity > 0
          ? super.insert([key, value])
          : super.delete([key, value])
      appendMove(changes.moveIn, result, 1)
      appendMove(changes.moveOut, result, -1)
    }
  }

  /**
   * Move the array window and append its signed changes.
   */
  moveWindow(
    options: { offset?: number; limit?: number },
    result: TopKOutput<K, T>,
  ): boolean {
    const changes = super.move(options)
    for (const value of changes.moveIns) appendMove(value, result, 1)
    for (const value of changes.moveOuts) appendMove(value, result, -1)
    return changes.changes
  }
}

/**
 * Both operators expose the same signed, fractionally indexed row shape.
 * Keep its projection beside the shared state transition that produces it.
 */
function appendMove<K extends string | number, T>(
  change: IndexedValue<[K, T]> | null,
  result: TopKOutput<K, T>,
  weight: number,
): void {
  if (change) {
    const [[key, value], index] = change
    result.push([[key, [value, index]], weight])
  }
}
