import { UnaryOperator } from '../graph.js'
import { normalizeWindowCount } from '../normalize-window-count.js'
import { unaryOperator } from '../unary-operator.js'
import { binarySearch, compareKeys } from '../utils.js'
import { difference, emit, indexRows, topKBatch } from './topKState.js'
import type { Entry, IndexedValue, TopKGroup, TopKOutput } from './topKState.js'
import type {
  DifferenceStreamReader,
  DifferenceStreamWriter,
} from '../graph.js'
import type { PipedOperator } from '../types.js'

export interface TopKWithFractionalIndexOptions<_K = any, T = any, Sort = T> {
  limit?: number | null
  offset?: number | null
  setSizeCallback?: SetSizeCallback
  setWindowFn?: (
    windowFn: (options: {
      offset?: number | null
      limit?: number | null
    }) => void,
  ) => void
  /** @internal The comparator then orders these sort keys, extracted once per row. */
  valueExtractor?: (value: T) => Sort
}

// A row comparator needs no extractor. An unlike sort-key type does.
type TopKConstructorOptions<K, T, Sort> = TopKWithFractionalIndexOptions<
  K,
  T,
  Sort
> &
  ([T] extends [Sort] ? unknown : { valueExtractor: (value: T) => Sort })

/**
 * Receives the window size. Given a predicate that holds for a prefix of the
 * window order, the getter counts only the leading values that satisfy it.
 */
export type SetSizeCallback = (
  getSize: (counts?: (value: unknown) => boolean) => number,
) => void

export class TopKWithFractionalIndexOperator<
  K extends string | number,
  T,
  Sort = T,
> extends UnaryOperator<[K, T], [K, IndexedValue<T>]> {
  #groups: Map<unknown, TopKGroup<K, T>> = new Map()
  #groupKeyFn: ((key: K, value: T) => unknown) | undefined
  #offset: number
  #limit: number
  #extract: (value: T) => unknown
  #compare: (a: Entry<K, T>, b: Entry<K, T>) => number
  #comparing = false

  constructor(
    inputA: DifferenceStreamReader<[K, T]>,
    output: DifferenceStreamWriter<[K, IndexedValue<T>]>,
    comparator: (a: Sort, b: Sort) => number,
    options: TopKConstructorOptions<K, T, Sort>,
    /** @internal The grouped constructor captures its authored key function. */
    groupKeyFn?: (key: K, value: T) => unknown,
    /** @internal Ordered pipelines supply their extractor separately. */
    valueExtractor?: (value: T) => Sort,
  ) {
    super(inputA, output)
    this.#groupKeyFn = groupKeyFn
    this.#offset = normalizeWindowCount(options.offset) ?? 0
    this.#limit = normalizeWindowCount(options.limit) ?? Infinity
    this.#extract =
      valueExtractor ?? options.valueExtractor ?? ((value) => value)
    // Equal sort keys fall back to the row key, a stable total order.
    this.#compare = (a, b) => {
      const order = comparator(a[3] as Sort, b[3] as Sort)
      return order === 0 ? compareKeys(a[0], b[0]) : order
    }
    options.setSizeCallback?.((counts) => {
      let size = 0
      for (const state of this.#groups.values()) {
        const start = Math.max(0, this.#offset)
        const end = Math.min(this.#offset + this.#limit, state[0].length)
        if (!groupKeyFn && counts) {
          let rank = start
          // Predicate callbacks may replace this group's array. Read it live,
          // but never exceed the captured window capacity or follow a new group.
          while (
            rank < Math.min(end, state[0].length) &&
            counts(state[0][rank]![1])
          )
            rank++
          return rank - start
        }
        size += Math.max(0, end - start)
      }
      return size
    })
    options.setWindowFn?.(this.moveTopK.bind(this))
  }

  /** Move every group's window and publish their combined signed changes. */
  moveTopK(window: { offset?: number | null; limit?: number | null }) {
    const offset = this.#offset
    const limit = this.#limit
    const requestedOffset = window.offset
    const requestedLimit = window.limit
    const nextOffset =
      requestedOffset === undefined
        ? offset
        : (normalizeWindowCount(requestedOffset) ?? 0)
    const nextLimit =
      requestedLimit === undefined
        ? limit
        : (normalizeWindowCount(requestedLimit) ?? Infinity)
    this.#offset = nextOffset
    this.#limit = nextLimit
    // A changed window can have no rows to publish yet when the source is
    // lazy. The empty message tells the caller to run the graph and load them.
    if (
      (limit > 0 || this.#limit > 0) &&
      (offset !== this.#offset || limit !== this.#limit) &&
      (!this.#groupKeyFn || this.#groups.size > 0)
    ) {
      const result: TopKOutput<K, T> = []
      for (const [sorted] of this.#groups.values()) {
        difference(
          sorted,
          nextOffset,
          nextOffset + nextLimit,
          offset,
          offset + limit,
          1,
          result,
        )
        difference(
          sorted,
          offset,
          offset + limit,
          nextOffset,
          nextOffset + nextLimit,
          -1,
          result,
        )
      }
      this.output.sendData(result)
    }
  }

  run(): void {
    // Default admission keeps this result private until every group is flushed.
    const result: TopKOutput<K, T> = []
    let processElement = this.#groupKeyFn ? defaultProcessElement : undefined
    const batch = topKBatch(this.inputMessages())
    // Small batches already use single-row installation; admit them directly.
    const touched = batch.length < 16 ? undefined : new Set<TopKGroup<K, T>>()
    for (const [[key, value], weight] of batch) {
      processElement ??= this.processElement
      if (processElement !== defaultProcessElement)
        processElement.call(this, key, value, weight, result)
      else this.#processElement(key, value, weight, result, touched)
    }
    if (touched) for (const state of touched) this.#flush(state, result)
    if (result.length > 0) this.output.sendData(result)
  }

  /** Apply one native change and return selected-row changes immediately. */
  processElement(
    key: K,
    value: T,
    weight: number,
    result: TopKOutput<K, T>,
  ): void {
    this.#processElement(key, value, weight, result)
  }

  /** Only the default graph path batches admissions and retains touched groups. */
  #processElement(
    key: K,
    value: T,
    weight: number,
    result: TopKOutput<K, T>,
    touched?: Set<TopKGroup<K, T>>,
  ): void {
    if (this.#comparing)
      throw new Error(`Cannot change rows from a TopK comparator`)
    const group = this.#groupKeyFn?.(key, value)
    let state = this.#groups.get(group)
    let previous = state?.[1].get(key) ?? 0
    let sortKey: unknown
    if (previous > 0 !== previous + weight > 0) {
      const extract = this.#extract
      sortKey = extract(value)
      // Extraction can retire or replace the group and can change support.
      state = this.#groups.get(group)
      previous = state?.[1].get(key) ?? 0
    }
    if (!state) this.#groups.set(group, (state = [[], new Map(), new Map()]))
    const support = state[1]
    const next = previous + weight
    if (next === 0) support.delete(key)
    else support.set(key, next)
    if (previous > 0 !== next > 0) {
      const entry: Entry<K, T> = [key, value, ``, sortKey]
      if (next > 0 && touched) state[2].set(key, entry)
      else if (next > 0 || !state[2].delete(key))
        this.#change(state, entry, next > 0, result)
    }
    // Negative support remains recorded; native result callbacks may replace
    // a retired group, so only this exact empty group may be removed.
    if (support.size === 0 && this.#groups.get(group) === state)
      this.#groups.delete(group)
    else if (touched) touched.add(state)
  }

  /** Install waiting rows singly, or in O(m log(m + n) + n) for a batch. */
  #flush(state: TopKGroup<K, T>, result: TopKOutput<K, T>): void {
    const insertions = Array.from(state[2].values())
    state[2].clear()
    if (insertions.length === 0) return
    // Comparator callbacks may move bounds, but same-operator row writes
    // refuse before mutation; the pending snapshot cannot change in this pass.
    if (insertions.length < 16) {
      for (const entry of insertions) this.#change(state, entry, true, result)
      return
    }
    const compare = this.#compare
    // Sort only new rows. Retained mixed rows may compare nontransitively;
    // their order and already assigned index bounds must remain unchanged.
    let sorted = state[0]
    let start = sorted.length
    this.#comparing = true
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
      for (; old < sorted.length; old++) merged.push(sorted[old]!)
      sorted = merged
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
        ).__oracleProbe?.(`db-ivm#topk-occupied-merge`, state[0].length > 0)
    }
    this.#comparing = false
    state[0] = sorted
    // All comparisons have returned. Read the possibly moved window after
    // them, then fill indices and append to the still-private graph result.
    const offset = this.#offset
    const end = offset + this.#limit
    const within = (rank: number) => rank >= offset && rank < end
    for (
      let rank = start, added = 0, runEnd = 0;
      rank < sorted.length;
      rank++
    ) {
      if (!sorted[rank]![2]) {
        runEnd = rank
        while (sorted[runEnd]?.[2] === ``) runEnd++
        indexRows(sorted, rank, runEnd)
      }
      const was = rank >= runEnd && within(rank - added)
      if (rank < runEnd) added++
      if (was !== within(rank)) emit(sorted[rank], result, was ? -1 : 1)
    }
  }

  // Insert/remove one row and publish only rows that cross a window bound.
  #change(
    state: TopKGroup<K, T>,
    entry: Entry<K, T>,
    inserting: boolean,
    result: TopKOutput<K, T>,
  ): void {
    const sorted = state[0]
    this.#comparing = true
    let index = binarySearch(sorted, entry, this.#compare)
    this.#comparing = false
    // Ordering can become incoherent; keyed support still identifies one row.
    if (
      !inserting &&
      (index === sorted.length ||
        compareKeys(sorted[index]![0], entry[0]) !== 0)
    )
      index = sorted.findIndex(([key]) => compareKeys(key, entry[0]) === 0)
    const start = this.#offset
    const end = start + this.#limit
    let removed: Entry<K, T> | undefined
    if (inserting) {
      sorted.splice(index, 0, entry)
      indexRows(sorted, index, index + 1)
    } else {
      removed = sorted.splice(index, 1)[0]
    }
    if (start === end || index >= end) return
    // Capture the outgoing row before the first caller-result notification.
    const outgoing = inserting
      ? sorted[end]
      : index < start
        ? sorted[start - 1]
        : removed
    emit(sorted[inserting ? Math.max(index, start) : end - 1], result, 1)
    emit(outgoing, result, -1)
  }
}

const defaultProcessElement =
  TopKWithFractionalIndexOperator.prototype.processElement

export class GroupedTopKWithFractionalIndexOperator<
  K extends string | number,
  T,
  Sort = T,
> extends TopKWithFractionalIndexOperator<K, T, Sort> {
  constructor(
    input: DifferenceStreamReader<[K, T]>,
    output: DifferenceStreamWriter<[K, IndexedValue<T>]>,
    comparator: (a: Sort, b: Sort) => number,
    options: TopKConstructorOptions<K, T, Sort> & {
      groupKeyFn: (key: K, value: T) => unknown
    },
    /** @internal Ordered pipelines use the base constructor's argument slots. */
    _groupKeyFn?: (key: K, value: T) => unknown,
    valueExtractor?: (value: T) => Sort,
  ) {
    super(
      input,
      output,
      comparator,
      options,
      options.groupKeyFn,
      valueExtractor,
    )
  }
}

/** Order supported rows in an offset/limit window and attach stable fractional indices. */

export function topKWithFractionalIndex<KType extends string | number, T>(
  comparator: (a: T, b: T) => number,
  options?: TopKWithFractionalIndexOptions<KType, T>,
): PipedOperator<[KType, T], [KType, IndexedValue<T>]>
export function topKWithFractionalIndex<KType extends string | number, T, Sort>(
  comparator: (a: Sort, b: Sort) => number,
  options: TopKWithFractionalIndexOptions<KType, T, Sort> & {
    valueExtractor: (value: T) => Sort
  },
): PipedOperator<[KType, T], [KType, IndexedValue<T>]>
export function topKWithFractionalIndex<
  KType extends string | number,
  T,
  Sort = T,
>(
  comparator: (a: Sort, b: Sort) => number,
  options?: TopKWithFractionalIndexOptions<KType, T, Sort>,
): PipedOperator<[KType, T], [KType, IndexedValue<T>]> {
  return unaryOperator(
    TopKWithFractionalIndexOperator<KType, T, Sort>,
    comparator,
    // The overload for unlike sort keys requires the extractor.
    (options || {}) as TopKConstructorOptions<KType, T, Sort>,
  )
}
