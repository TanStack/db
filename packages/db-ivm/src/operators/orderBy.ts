import { unaryOperator } from '../unary-operator.js'
import { consolidate } from './consolidate.js'
import {
  GroupedTopKWithFractionalIndexOperator,
  TopKWithFractionalIndexOperator,
} from './topKWithFractionalIndex.js'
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

/** Capture authored ordering/window options and emit rows with fractional indices. */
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
  const windowOptions = {
    limit: options?.limit,
    offset: options?.offset,
    setSizeCallback: options?.setSizeCallback,
    setWindowFn: options?.setWindowFn,
    groupKeyFn: options?.groupKeyFn,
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
  // The grouped constructor is selected only with its required key function.
  const Operator = (
    windowOptions.groupKeyFn
      ? GroupedTopKWithFractionalIndexOperator<any, any, Ve>
      : TopKWithFractionalIndexOperator<any, any, Ve>
  ) as typeof TopKWithFractionalIndexOperator<any, any, Ve>
  const operator = unaryOperator(Operator, comparator, windowOptions)
  return (
    stream: IStreamBuilder<T>,
  ): IStreamBuilder<[KeyType, [ValueType, string]]> =>
    stream.pipe(operator as any, consolidate()) as any
}
