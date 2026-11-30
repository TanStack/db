import { consolidate } from './consolidate.js'
import { topKWithFractionalIndex } from './topKWithFractionalIndex.js'
import type { IStreamBuilder, KeyValue } from '../types.js'
import type {
  SetSizeCallback,
  TopKWithFractionalIndexOptions,
} from './topKWithFractionalIndex.js'

export interface OrderByOptions<Ve> {
  comparator?: (a: Ve, b: Ve) => number
  limit?: number
  offset?: number
}

type OrderByWithFractionalIndexOptions<Ve> = OrderByOptions<Ve> & {
  setSizeCallback?: SetSizeCallback
  setWindowFn?: TopKWithFractionalIndexOptions[`setWindowFn`]
  groupKeyFn?: (key: any, value: any) => unknown
}

export function orderByWithFractionalIndex<
  T extends KeyValue<unknown, unknown>,
  Ve = unknown,
>(
  valueExtractor: (
    value: T extends KeyValue<unknown, infer V> ? V : never,
  ) => Ve,
  options?: OrderByWithFractionalIndexOptions<Ve>,
) {
  type KeyType = T extends KeyValue<infer K, unknown> ? K : never
  type ValueType = T extends KeyValue<unknown, infer V> ? V : never
  const comparator =
    options?.comparator ??
    ((a: Ve, b: Ve) => {
      // Default to JS-like ordering.
      if (a === b) return 0
      if (a < b) return -1
      return 1
    })
  const operator = topKWithFractionalIndex<any, any>(comparator, {
    limit: options?.limit,
    offset: options?.offset,
    groupKeyFn: options?.groupKeyFn,
    setSizeCallback: options?.setSizeCallback,
    setWindowFn: options?.setWindowFn,
    valueExtractor,
  })
  return (
    stream: IStreamBuilder<T>,
  ): IStreamBuilder<[KeyType, [ValueType, string]]> =>
    stream.pipe(operator as any, consolidate()) as any
}
