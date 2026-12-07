import { compareHashValues } from '../hashing/hash.js'
import { binarySearch, compareKeys } from '../utils.js'
import { generateKeyBetween } from './fractional-index.js'
import type { MultiSet } from '../multiset.js'

export type FractionalIndex = string
export type IndexedValue<V> = [V, FractionalIndex]
export type TopKOutput<K, T> = Array<[[K, IndexedValue<T>], number]>
/** One installed row: key, value, fractional index, and its sort key, extracted once. */
export type Entry<K, T> = [K, T, FractionalIndex, unknown]

/** What every group of one operator shares. A window move replaces the bounds. */
export type TopKShared<K, T> = {
  offset: number
  limit: number
  extract: (value: T) => unknown
  compare: (a: Entry<K, T>, b: Entry<K, T>) => number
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
  for (const sign of [-1, 1])
    for (const entries of keyed.values())
      for (const entry of entries) if (entry[1] * sign > 0) yield entry
}

/** Below this many newly positive rows, binary-search inserts beat a merge. */
const BULK_THRESHOLD = 16

/**
 * One group's sorted rows with keyed support tracking. Both the ungrouped
 * operator (one group) and the grouped operator use it.
 */
export class TopKState<K extends string | number, T> {
  #sorted: Array<Entry<K, T>> = []
  #multiplicities: Map<K, number> = new Map()
  #insertions: Map<K, Entry<K, T>> = new Map()

  #shared: TopKShared<K, T>

  constructor(shared: TopKShared<K, T>) {
    this.#shared = shared
  }

  /** The window size, or the length of its leading run that satisfies `counts`. */
  size(counts?: (value: T) => boolean): number {
    const start = Math.max(0, this.#shared.offset)
    const end = Math.min(
      this.#shared.offset + this.#shared.limit,
      this.#sorted.length,
    )
    if (!counts) return Math.max(0, end - start)
    let index = start
    while (
      index < Math.min(end, this.#sorted.length) &&
      counts(this.#sorted[index]![1])
    )
      index++
    return index - start
  }

  /** Current signed support, before the operator invokes an extractor. */
  support(key: K): number {
    return this.#multiplicities.get(key) ?? 0
  }

  /** Commit support after extraction; native calls install immediately. */
  apply(
    key: K,
    value: T,
    weight: number,
    result: TopKOutput<K, T>,
    sortKey: unknown,
    pending: boolean,
  ): number {
    const previous = this.support(key)
    const next = previous + weight
    if (next === 0) this.#multiplicities.delete(key)
    else this.#multiplicities.set(key, next)
    if (previous > 0 !== next > 0) {
      const entry: Entry<K, T> = [key, value, ``, sortKey]
      if (next > 0) {
        if (pending) this.#insertions.set(key, entry)
        else this.#change(entry, true, result)
      } else if (!this.#insertions.delete(key))
        this.#change(entry, false, result)
    }
    // Negative support remains recorded too; only an empty map can retire.
    return this.#multiplicities.size
  }

  /** Install waiting rows singly, or in O(m log(m + n) + n) for a batch. */
  flush(result: TopKOutput<K, T>): void {
    const insertions = Array.from(this.#insertions.values())
    if (insertions.length === 0) return
    if (insertions.length < BULK_THRESHOLD) {
      for (const entry of insertions) {
        if (this.#insertions.get(entry[0]) !== entry) continue
        this.#insertions.delete(entry[0])
        this.#change(entry, true, result)
      }
      return
    }
    this.#insertions.clear()
    const { compare } = this.#shared
    // Only sort new rows: mixed JS-like values can compare nontransitively,
    // so sorting installed rows again could reverse retained index bounds.
    // The advancing cursor keeps their order; concat gives later splices a
    // fresh array without excess capacity.
    let sorted = this.#sorted
    let start = sorted.length
    insertions.sort(compare)
    if (binarySearch(sorted, insertions[0]!, compare) === start) {
      for (const entry of insertions) sorted.push(entry)
    } else {
      const merged: Array<Entry<K, T>> = []
      let old = 0
      for (const entry of insertions) {
        const at = binarySearch(sorted, entry, compare)
        for (; old < at; old++) merged.push(sorted[old]!)
        merged.push(entry)
      }
      sorted = merged.concat(sorted.slice(old))
      start = 0
      const probing =
        typeof process === `undefined`
          ? false
          : process.env.NODE_ENV !== `production`
      probing &&
        (
          globalThis as {
            __oracleProbe?: (name: string, condition: unknown) => void
          }
        ).__oracleProbe?.(`db-ivm#topk-occupied-merge`, this.#sorted.length > 0)
    }
    this.#sorted = sorted
    // Comparators can synchronously move the window. Read the bounds after
    // comparisons, while every move still observes the installed old rows.
    const { offset, limit } = this.#shared
    // One pass indexes each run of new rows and publishes every row whose
    // rank crossed a window bound. A retained row's old rank is its new rank
    // less the new rows before it.
    const within = (rank: number) => rank >= offset && rank < offset + limit
    // Finish indexing and capture every delta before caller-result reentry.
    const changes: TopKOutput<K, T> = []
    for (
      let rank = start, added = 0, runEnd = 0;
      rank < sorted.length;
      rank++
    ) {
      if (!sorted[rank]![2]) {
        runEnd = rank
        while (sorted[runEnd]?.[2] === ``) runEnd++
        this.#index(rank, runEnd)
      }
      const was = rank >= runEnd && within(rank - added)
      if (rank < runEnd) added++
      if (was !== within(rank)) emit(sorted[rank], changes, was ? -1 : 1)
    }
    for (const change of changes) result[result.length] = change
  }

  // Index the rows in [from, to) between their neighbours' indices. Bisecting
  // every run keeps key length logarithmic for both open and bounded gaps.
  #index(
    from: number,
    to: number,
    lower = this.#sorted[from - 1]?.[2] ?? null,
    upper = this.#sorted[to]?.[2] ?? null,
  ): void {
    while (from < to) {
      const at = from + ((to - from) >>> 1)
      const index = (this.#sorted[at]![2] = generateKeyBetween(lower, upper))
      this.#index(from, at, lower, index)
      from = at + 1
      lower = index
    }
  }

  /** Publish the rows that a move from the old bounds to the shared bounds crosses. */
  move(oldOffset: number, oldLimit: number, result: TopKOutput<K, T>): void {
    const { offset, limit } = this.#shared
    this.#difference(
      offset,
      offset + limit,
      oldOffset,
      oldOffset + oldLimit,
      1,
      result,
    )
    this.#difference(
      oldOffset,
      oldOffset + oldLimit,
      offset,
      offset + limit,
      -1,
      result,
    )
  }

  /** Publish the portions before and after the excluded ranks without rewinding. */
  #difference(
    start: number,
    stop: number,
    skipStart: number,
    skipEnd: number,
    weight: number,
    result: TopKOutput<K, T>,
  ): void {
    stop = Math.min(stop, this.#sorted.length)
    let rank = Math.max(0, start)
    // A reversed excluded interval has no gap: the second loop resumes here.
    for (; rank < stop; rank++) {
      if (rank >= Math.min(skipStart, skipEnd)) break
      emit(this.#sorted[rank], result, weight)
    }
    for (rank = Math.max(rank, skipEnd); rank < stop; rank++)
      emit(this.#sorted[rank], result, weight)
  }

  // Insert or remove one row and publish the rows that cross a window bound.
  // Insertion shifts retained rows right; deletion shifts them left. Only a
  // change before the exclusive end can cross either bound.
  #change(
    entry: Entry<K, T>,
    inserting: boolean,
    result: TopKOutput<K, T>,
  ): void {
    const sorted = this.#sorted
    let index = binarySearch(sorted, entry, this.#shared.compare)
    // Ordering can become incoherent; keyed support still identifies one row.
    if (
      !inserting &&
      (index === sorted.length ||
        compareKeys(sorted[index]![0], entry[0]) !== 0)
    )
      index = sorted.findIndex(([key]) => compareKeys(key, entry[0]) === 0)
    const { offset: start, limit } = this.#shared
    const end = start + limit
    let removed: Entry<K, T> | undefined
    if (inserting) {
      sorted.splice(index, 0, entry)
      this.#index(index, index + 1)
    } else {
      removed = sorted.splice(index, 1)[0]
    }
    if (start === end || index >= end) return
    // Capture both notifications before a caller-owned result can reenter.
    const outgoing = inserting
      ? sorted[end]
      : index < start
        ? sorted[start - 1]
        : removed
    emit(sorted[inserting ? Math.max(index, start) : end - 1], result, 1)
    emit(outgoing, result, -1)
  }
}

function emit<K, T>(
  entry: Entry<K, T> | undefined,
  result: TopKOutput<K, T>,
  weight: number,
): void {
  if (entry) result[result.length] = [[entry[0], [entry[1], entry[2]]], weight]
}
