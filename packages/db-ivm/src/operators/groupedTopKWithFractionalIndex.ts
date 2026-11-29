import { UnaryOperator } from '../graph.js'
import { unaryOperator } from '../unary-operator.js'
import {
  TopKState,
  createExtractedKeyCompare,
  topKBatch,
} from './topKState.js'
import { createKeyedComparator } from './topKArray.js'
import type { IndexedValue, TopKKeyCompare } from './topKArray.js'
import type {
  DifferenceStreamReader,
  DifferenceStreamWriter,
} from '../graph.js'
import type { PipedOperator } from '../types.js'

export interface GroupedTopKWithFractionalIndexOptions<K, T> {
  limit?: number
  offset?: number
  setSizeCallback?: (getSize: () => number) => void
  setWindowFn?: (
    windowFn: (options: { offset?: number; limit?: number }) => void,
  ) => void
  /**
   * Function to extract a group key from the element's key and value.
   * Elements with the same group key will be sorted and limited together.
   */
  groupKeyFn: (key: K, value: T) => unknown
  /** @internal Pre-extract sort keys once per element when ordering by an expression. */
  valueExtractor?: (value: any) => unknown
  /** @internal Comparator for pre-extracted sort keys. */
  valueComparator?: (a: any, b: any) => number
}

/**
 * Operator for grouped fractional indexed topK operations.
 * This operator maintains separate topK windows for each group,
 * allowing per-group limits and ordering.
 *
 * The input is a keyed stream [K, T] and outputs [K, IndexedValue<T>].
 * Elements are grouped by the groupKeyFn, and each group maintains
 * its own sorted collection with independent limit/offset.
 */
export class GroupedTopKWithFractionalIndexOperator<
  K extends string | number,
  T,
> extends UnaryOperator<[K, T], [K, IndexedValue<T>]> {
  #groupStates: Map<unknown, TopKState<K, T>> = new Map()
  #groupKeyFn: (key: K, value: T) => unknown
  #comparator: (a: [K, T], b: [K, T]) => number
  #keyCompare: TopKKeyCompare<[K, T]> | undefined
  #window: { offset: number; limit: number }

  constructor(
    id: number,
    inputA: DifferenceStreamReader<[K, T]>,
    output: DifferenceStreamWriter<[K, IndexedValue<T>]>,
    comparator: (a: T, b: T) => number,
    options: GroupedTopKWithFractionalIndexOptions<K, T>,
  ) {
    super(id, inputA, output)
    this.#groupKeyFn = options.groupKeyFn
    this.#window = {
      limit: options.limit ?? Infinity,
      offset: options.offset ?? 0,
    }
    this.#comparator = createKeyedComparator(comparator)
    if (options.valueExtractor && options.valueComparator) {
      this.#keyCompare = createExtractedKeyCompare(
        options.valueExtractor,
        options.valueComparator,
      )
    }
    options.setSizeCallback?.(() => {
      let size = 0
      for (const state of this.#groupStates.values()) {
        size += state.size
      }
      return size
    })

    // Move every group's window and publish their combined signed changes.
    options.setWindowFn?.(
      ({ offset = this.#window.offset, limit = this.#window.limit }) => {
        this.#window = { offset, limit }

        const result: Array<[[K, IndexedValue<T>], number]> = []
        let hasChanges = false

        for (const state of this.#groupStates.values()) {
          if (state.moveWindow(this.#window, result)) {
            hasChanges = true
          }
        }

        if (hasChanges) {
          this.output.sendData(result)
        }
      },
    )
  }

  run(): void {
    const result: Array<[[K, IndexedValue<T>], number]> = []
    for (const [[key, value], multiplicity] of topKBatch(
      this.inputMessages(),
    )) {
      const groupKey = this.#groupKeyFn(key, value)
      let state = this.#groupStates.get(groupKey)
      if (!state) {
        state = new TopKState(
          this.#window.offset,
          this.#window.limit,
          this.#comparator,
          this.#keyCompare,
        )
        this.#groupStates.set(groupKey, state)
      }

      state.processElement(key, value, multiplicity, result)

      // Cleanup empty groups to prevent memory leaks
      if (state.isEmpty) this.#groupStates.delete(groupKey)
    }

    if (result.length > 0) {
      this.output.sendData(result)
    }
  }
}

/**
 * Limits the number of results per group based on a comparator, with optional offset.
 * Uses fractional indexing to minimize the number of changes when elements move positions.
 * Each element is assigned a fractional index that is lexicographically sortable.
 * When elements move, only the indices of the moved elements are updated, not all elements.
 *
 * This operator groups elements by the provided groupKeyFn and applies the limit/offset
 * independently to each group.
 *
 * @param comparator - A function that compares two elements for ordering
 * @param options - Configuration including groupKeyFn, limit, and offset
 * @returns A piped operator that orders elements per group and limits results per group
 */
export function groupedTopKWithFractionalIndex<K extends string | number, T>(
  comparator: (a: T, b: T) => number,
  options: GroupedTopKWithFractionalIndexOptions<K, T>,
): PipedOperator<[K, T], [K, IndexedValue<T>]> {
  return unaryOperator(
    GroupedTopKWithFractionalIndexOperator<K, T>,
    comparator,
    options,
  )
}
