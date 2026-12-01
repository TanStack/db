import { orderByWithFractionalIndex } from './orderBy.js'
import type { IStreamBuilder, KeyValue } from '../types.js'

export interface GroupedOrderByOptions<Ve> {
  comparator?: (a: Ve, b: Ve) => number
  limit?: number
  offset?: number
}

export interface GroupedOrderByWithFractionalIndexOptions<
  Ve,
  KeyType = unknown,
  ValueType = unknown,
> extends GroupedOrderByOptions<Ve> {
  setSizeCallback?: (getSize: () => number) => void
  setWindowFn?: (
    windowFn: (options: { offset?: number; limit?: number }) => void,
  ) => void
  groupKeyFn: (key: KeyType, value: ValueType) => unknown
}

/** A grouped order-by is the same pipeline with a group key. */
export const groupedOrderByWithFractionalIndex = orderByWithFractionalIndex as <
  T extends KeyValue<unknown, unknown>,
  Ve = unknown,
>(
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
