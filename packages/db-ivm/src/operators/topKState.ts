import { compareHashValues } from '../hashing/hash.js'
import { generateKeyBetween } from './fractional-index.js'
import type { MultiSet } from '../multiset.js'

export type FractionalIndex = string
export type IndexedValue<V> = [V, FractionalIndex]
export type TopKOutput<K, T> = Array<[[K, IndexedValue<T>], number]>
/** One installed row: key, value, fractional index, and its sort key, extracted once. */
export type Entry<K, T> = [K, T, FractionalIndex, unknown]

/** Private group data: installed rows, signed support, and waiting admissions. */
export type TopKGroup<K, T> = [
  Array<Entry<K, T>>,
  Map<K, number>,
  Map<K, Entry<K, T>>,
]

/** Apply a keyed batch's retractions before additions. An outer join can emit
 * a replacement in the opposite order; key multiplicity alone would hide it.
 * Consolidate first so a transient value added and removed in this same turn
 * cannot be mistaken for the final replacement. Use structural identity of
 * row values: map can allocate a fresh value for each side of a cancelling
 * pair, and -0 and 0 are distinct row values (maintainer decision
 * 2026-11-02), so a change of only a zero's sign is a replacement.
 * No state survives the run.
 */
export function topKBatch<K, T>(
  messages: Array<MultiSet<[K, T]>>,
): Array<[[K, T], number]> {
  const keyed = new Map<K, Array<[[K, T], number]>>()
  for (const message of messages) {
    for (const [value, weight] of message.getInner()) {
      const entries = keyed.get(value[0])
      if (!entries) {
        keyed.set(value[0], [[value, weight]])
        continue
      }
      // Compare only versions of the same key. A per-key scan keeps normal
      // replacements cheap and never merges keys on a hash collision.
      const previous = entries.find(([candidate]) =>
        compareHashValues(candidate[1], value[1], true),
      )
      if (previous) previous[1] += weight
      else entries.push([value, weight])
    }
  }
  const batch: Array<[[K, T], number]> = []
  for (const sign of [-1, 1])
    for (const entries of keyed.values())
      for (const entry of entries) if (entry[1] * sign > 0) batch.push(entry)
  return batch
}

// Index the rows in [from, to) between their neighbours' indices.
export function indexRows<K, T>(
  sorted: Array<Entry<K, T>>,
  from: number,
  to: number,
  lower = sorted[from - 1]?.[2] ?? null,
  upper = sorted[to]?.[2] ?? null,
): void {
  // An empty group has no indices to preserve. Base-36 digits already
  // sort in the fractional alphabet. Its integer prefix gives the digit
  // count (a for one, b for two, etc.), so az sorts before b10.
  if (lower === null && upper === null) {
    for (; from < to; from++) {
      const digits = from.toString(36)
      sorted[from]![2] = String.fromCharCode(96 + digits.length) + digits
    }
    return
  }
  // Bisect gaps between retained rows to keep key length logarithmic.
  while (from < to) {
    const at = from + ((to - from) >>> 1)
    const index = (sorted[at]![2] = generateKeyBetween(lower, upper))
    indexRows(sorted, from, at, lower, index)
    from = at + 1
    lower = index
  }
}

/** Publish this interval outside the excluded interval, jumping over overlap.
 * The rank only moves forward: the part before the excluded interval, then
 * the part after it. */
export function difference<K, T>(
  sorted: Array<Entry<K, T>>,
  start: number,
  stop: number,
  skipStart: number,
  skipEnd: number,
  weight: number,
  result: TopKOutput<K, T>,
): void {
  stop = Math.min(stop, sorted.length)
  let rank = Math.max(0, start)
  for (const end of [skipStart, stop]) {
    for (; rank < Math.min(end, stop); rank++)
      emit(sorted[rank], result, weight)
    rank = Math.max(rank, skipEnd)
  }
}

export function emit<K, T>(
  entry: Entry<K, T> | undefined,
  result: TopKOutput<K, T>,
  weight: number,
): void {
  if (entry) result[result.length] = [[entry[0], [entry[1], entry[2]]], weight]
}
