import { UnaryOperator } from '../graph.js'
import { normalizeWindowCount } from '../normalize-window-count.js'
import { unaryOperator } from '../unary-operator.js'
import { compareKeys } from '../utils.js'
import { TopKState, topKBatch } from './topKState.js'
import type { IndexedValue, TopKOutput, TopKShared } from './topKState.js'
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
  #groups: Map<unknown, TopKState<K, T>> = new Map()
  #groupKeyFn: ((key: K, value: T) => unknown) | undefined
  #shared: TopKShared<K, T>
  #comparing = false

  constructor(
    inputA: DifferenceStreamReader<[K, T]>,
    output: DifferenceStreamWriter<[K, IndexedValue<T>]>,
    comparator: (a: Sort, b: Sort) => number,
    options: TopKConstructorOptions<K, T, Sort>,
    /** @internal The grouped constructor captures its authored key function. */
    groupKeyFn?: (key: K, value: T) => unknown,
    /** @internal Grouped options read their limit before their offset. */
    limit?: number | null,
  ) {
    super(inputA, output)
    this.#groupKeyFn = groupKeyFn
    const offset = options.offset
    const width = groupKeyFn ? limit : options.limit
    this.#shared = {
      offset: normalizeWindowCount(offset) ?? 0,
      limit: normalizeWindowCount(width) ?? Infinity,
      extract: options.valueExtractor ?? ((value) => value),
      // Equal sort keys fall back to the row key, a stable total order.
      compare: (a, b) => {
        const comparing = this.#comparing
        this.#comparing = true
        const order = comparator(a[3] as Sort, b[3] as Sort)
        this.#comparing = comparing
        return order === 0 ? compareKeys(a[0], b[0]) : order
      },
    }
    options.setSizeCallback?.((counts) => {
      if (!groupKeyFn) return this.#groups.get(undefined)?.size(counts) ?? 0
      let size = 0
      for (const state of this.#groups.values()) size += state.size()
      return size
    })
    options.setWindowFn?.(this.moveTopK.bind(this))
  }

  /** Move every group's window and publish their combined signed changes. */
  moveTopK(window: { offset?: number | null; limit?: number | null }) {
    const shared = this.#shared
    const { offset, limit } = shared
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
    shared.offset = nextOffset
    shared.limit = nextLimit
    // A changed window can have no rows to publish yet when the source is
    // lazy. The empty message tells the caller to run the graph and load them.
    if (
      (limit > 0 || shared.limit > 0) &&
      (offset !== shared.offset || limit !== shared.limit) &&
      (!this.#groupKeyFn || this.#groups.size > 0)
    ) {
      const result: TopKOutput<K, T> = []
      for (const state of this.#groups.values())
        state.move(offset, limit, result)
      this.output.sendData(result)
    }
  }

  run(): void {
    const result: TopKOutput<K, T> = []
    let processElement = this.#groupKeyFn ? defaultProcessElement : undefined
    const touched = new Set<TopKState<K, T>>()
    for (const [[key, value], weight] of topKBatch(this.inputMessages())) {
      processElement ??= this.processElement
      if (processElement !== defaultProcessElement)
        processElement.call(this, key, value, weight, result)
      else defaultProcessElement.call(this, key, value, weight, result, touched)
    }
    for (const state of touched) state.flush(result)
    if (result.length > 0) this.output.sendData(result)
  }

  processElement(
    key: K,
    value: T,
    weight: number,
    result: TopKOutput<K, T>,
    /** @internal A default graph run flushes touched groups together. */
    touched?: Set<TopKState<K, T>>,
  ): void {
    if (this.#comparing)
      throw new Error(`Cannot change rows from a TopK comparator`)
    const group = this.#groupKeyFn?.(key, value)
    let state = this.#groups.get(group)
    const previous = state?.support(key) ?? 0
    let sortKey: unknown
    if (previous > 0 !== previous + weight > 0) {
      const extract = this.#shared.extract
      sortKey = extract(value)
      state = this.#groups.get(group)
    }
    if (!state) this.#groups.set(group, (state = new TopKState(this.#shared)))
    if (
      state.apply(
        key,
        value,
        weight,
        result,
        sortKey,
        touched !== undefined,
      ) === 0 &&
      this.#groups.get(group) === state
    )
      this.#groups.delete(group)
    else if (touched) touched.add(state)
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
  ) {
    super(input, output, comparator, options, options.groupKeyFn, options.limit)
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
