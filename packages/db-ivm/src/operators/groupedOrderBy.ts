import { createOrderedWindow } from './ordered-window.js'
import { GroupedTopKWithFractionalIndexOperator } from './topKWithFractionalIndex.js'
import type { TopKWithFractionalIndexOperator } from './topKWithFractionalIndex.js'
import type { IStreamBuilder, KeyValue } from '../types.js'

export interface GroupedOrderByOptions<Ve> {
  comparator?: (a: Ve, b: Ve) => number
  limit?: number | null
  offset?: number | null
}

export interface GroupedOrderByWithFractionalIndexOptions<
  Ve,
  KeyType = unknown,
  ValueType = unknown,
> extends GroupedOrderByOptions<Ve> {
  setSizeCallback?: (getSize: () => number) => void
  setWindowFn?: (
    windowFn: (options: {
      offset?: number | null
      limit?: number | null
    }) => void,
  ) => void
  groupKeyFn: (key: KeyType, value: ValueType) => unknown
  /** Whether `next` is a different row from the structurally equal `previous`. */
  replacesRow?: (previous: ValueType, next: ValueType) => boolean
}

/** A grouped order-by binds the shared pipeline to per-group windows. */
export const groupedOrderByWithFractionalIndex = createOrderedWindow(
  GroupedTopKWithFractionalIndexOperator as typeof TopKWithFractionalIndexOperator,
) as <T extends KeyValue<unknown, unknown>, Ve = unknown>(
  valueExtractor: (
    value: T extends KeyValue<unknown, infer V> ? V : never,
  ) => Ve,
  options: GroupedOrderByWithFractionalIndexOptions<
    Ve,
    T extends KeyValue<infer K, unknown> ? K : never,
    T extends KeyValue<unknown, infer V> ? V : never
  >,
) => (
  stream: IStreamBuilder<T>,
) => IStreamBuilder<
  [
    T extends KeyValue<infer K, unknown> ? K : never,
    [T extends KeyValue<unknown, infer V> ? V : never, string],
  ]
>
