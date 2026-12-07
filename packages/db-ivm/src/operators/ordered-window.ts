import { unaryOperator } from '../unary-operator.js'
import { consolidate } from './consolidate.js'
import type { IStreamBuilder, KeyValue } from '../types.js'
import type { OrderByOptions } from './orderBy.js'
import type {
  SetSizeCallback,
  TopKWithFractionalIndexOperator,
  TopKWithFractionalIndexOptions,
} from './topKWithFractionalIndex.js'

export type OrderingWindowOptions<Ve> = OrderByOptions<Ve> & {
  setSizeCallback?: SetSizeCallback
  setWindowFn?: TopKWithFractionalIndexOptions[`setWindowFn`]
}

/** Bind dispatch to the public entry point; capture its authored options once. */
export function createOrderedWindow(
  Operator: typeof TopKWithFractionalIndexOperator,
) {
  return function orderByWithFractionalIndex<
    T extends KeyValue<unknown, unknown>,
    Ve = unknown,
  >(
    valueExtractor: (
      value: T extends KeyValue<unknown, infer V> ? V : never,
    ) => Ve,
    options?: OrderingWindowOptions<Ve>,
  ) {
    type KeyType = T extends KeyValue<infer K, unknown> ? K : never
    type ValueType = T extends KeyValue<unknown, infer V> ? V : never
    const authored = options as
      | (OrderingWindowOptions<Ve> & {
          groupKeyFn?: (key: KeyType, value: ValueType) => unknown
        })
      | undefined
    const windowOptions = {
      limit: options?.limit,
      offset: options?.offset,
      setSizeCallback: options?.setSizeCallback,
      setWindowFn: options?.setWindowFn,
      groupKeyFn: authored?.groupKeyFn,
      valueExtractor,
    }
    const comparator =
      options?.comparator ??
      ((a: Ve, b: Ve) => {
        // Default to JS-like ordering.
        if (a === b) return 0
        if (a < b) return -1
        return +(a > b)
      })
    const Constructor = Operator as typeof TopKWithFractionalIndexOperator<
      any,
      any,
      Ve
    >
    const operator = unaryOperator(Constructor, comparator, windowOptions)
    return (
      stream: IStreamBuilder<T>,
    ): IStreamBuilder<[KeyType, [ValueType, string]]> =>
      stream.pipe(operator as any, consolidate()) as any
  }
}
