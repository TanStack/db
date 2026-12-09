import { unaryOperator } from '../unary-operator.js'
import { GroupedTopKWithFractionalIndexOperator } from './topKWithFractionalIndex.js'
import type { TopKWithFractionalIndexOptions } from './topKWithFractionalIndex.js'
import type { IndexedValue } from './topKState.js'
import type { PipedOperator } from '../types.js'

export { GroupedTopKWithFractionalIndexOperator } from './topKWithFractionalIndex.js'

export interface GroupedTopKWithFractionalIndexOptions<
  K,
  T,
  Sort = T,
> extends TopKWithFractionalIndexOptions<K, T, Sort> {
  groupKeyFn: (key: K, value: T) => unknown
  setSizeCallback?: (getSize: () => number) => void
}

/** Give each group its own window and preserve surviving rows' fractional indices. */
export function groupedTopKWithFractionalIndex<K extends string | number, T>(
  comparator: (a: T, b: T) => number,
  options: GroupedTopKWithFractionalIndexOptions<K, T>,
): PipedOperator<[K, T], [K, IndexedValue<T>]>
export function groupedTopKWithFractionalIndex<
  K extends string | number,
  T,
  Sort,
>(
  comparator: (a: Sort, b: Sort) => number,
  options: GroupedTopKWithFractionalIndexOptions<K, T, Sort> & {
    valueExtractor: (value: T) => Sort
  },
): PipedOperator<[K, T], [K, IndexedValue<T>]>
export function groupedTopKWithFractionalIndex<
  K extends string | number,
  T,
  Sort = T,
>(
  comparator: (a: Sort, b: Sort) => number,
  options: GroupedTopKWithFractionalIndexOptions<K, T, Sort>,
): PipedOperator<[K, T], [K, IndexedValue<T>]> {
  return unaryOperator(
    GroupedTopKWithFractionalIndexOperator<K, T, Sort>,
    comparator,
    options as ConstructorParameters<
      typeof GroupedTopKWithFractionalIndexOperator<K, T, Sort>
    >[3],
  )
}
