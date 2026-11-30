import { topKWithFractionalIndex } from './topKWithFractionalIndex.js'
import type { IndexedValue } from './topKState.js'
import type { PipedOperator } from '../types.js'

export { GroupedTopKWithFractionalIndexOperator } from './topKWithFractionalIndex.js'

export interface GroupedTopKWithFractionalIndexOptions<K, T> {
  limit?: number
  offset?: number
  setSizeCallback?: (getSize: () => number) => void
  setWindowFn?: (
    windowFn: (options: { offset?: number; limit?: number }) => void,
  ) => void
  groupKeyFn: (key: K, value: T) => unknown
}

export const groupedTopKWithFractionalIndex = topKWithFractionalIndex as <
  K extends string | number,
  T,
>(
  comparator: (a: T, b: T) => number,
  options: GroupedTopKWithFractionalIndexOptions<K, T>,
) => PipedOperator<[K, T], [K, IndexedValue<T>]>
