import { UnaryOperator } from '../graph.js'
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
  limit?: number
  offset?: number
  setSizeCallback?: SetSizeCallback
  setWindowFn?: (
    windowFn: (options: { offset?: number; limit?: number }) => void,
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

  constructor(
    id: number,
    inputA: DifferenceStreamReader<[K, T]>,
    output: DifferenceStreamWriter<[K, IndexedValue<T>]>,
    comparator: (a: Sort, b: Sort) => number,
    options: TopKConstructorOptions<K, T, Sort>,
    /** @internal The grouped constructor captures its authored key function. */
    groupKeyFn?: (key: K, value: T) => unknown,
    /** @internal Grouped options read their limit before their offset. */
    limit?: number,
  ) {
    super(id, inputA, output)
    this.#groupKeyFn = groupKeyFn
    this.#shared = {
      offset: options.offset ?? 0,
      limit: limit ?? options.limit ?? Infinity,
      extract: options.valueExtractor ?? ((value) => value),
      // Equal sort keys fall back to the row key, a stable total order.
      compare: (a, b) => {
        const order = comparator(a[3] as Sort, b[3] as Sort)
        return order === 0 ? compareKeys(a[0], b[0]) : order
      },
    }
    options.setSizeCallback?.((counts) => {
      if (groupKeyFn) counts = undefined
      let size = 0
      for (const state of this.#groups.values()) size += state.size(counts)
      return size
    })
    options.setWindowFn?.(this.moveTopK.bind(this))
  }

  /** Move every group's window and publish their combined signed changes. */
  moveTopK(window: { offset?: number; limit?: number }) {
    const shared = this.#shared
    const { offset, limit } = shared
    shared.offset = window.offset ?? offset
    shared.limit = window.limit ?? limit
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
    const processElement = this.#groupKeyFn ? undefined : this.processElement
    const customProcessElement =
      processElement !==
      TopKWithFractionalIndexOperator.prototype.processElement
        ? processElement
        : undefined
    const touched = new Set<TopKState<K, T>>()
    for (const [[key, value], weight] of topKBatch(this.inputMessages())) {
      if (customProcessElement)
        customProcessElement.call(this, key, value, weight, result)
      else
        TopKWithFractionalIndexOperator.prototype.processElement.call(
          this,
          key,
          value,
          weight,
          result,
          touched,
        )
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
    const group = this.#groupKeyFn?.(key, value)
    let state = this.#groups.get(group)
    if (!state) this.#groups.set(group, (state = new TopKState(this.#shared)))
    if (state.apply(key, value, weight, result) === 0)
      this.#groups.delete(group)
    else if (touched) touched.add(state)
    else state.flush(result)
  }
}

export class GroupedTopKWithFractionalIndexOperator<
  K extends string | number,
  T,
  Sort = T,
> extends TopKWithFractionalIndexOperator<K, T, Sort> {
  constructor(
    id: number,
    input: DifferenceStreamReader<[K, T]>,
    output: DifferenceStreamWriter<[K, IndexedValue<T>]>,
    comparator: (a: Sort, b: Sort) => number,
    options: TopKConstructorOptions<K, T, Sort> & {
      groupKeyFn: (key: K, value: T) => unknown
    },
  ) {
    super(
      id,
      input,
      output,
      comparator,
      options,
      options.groupKeyFn,
      options.limit ?? Infinity,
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
