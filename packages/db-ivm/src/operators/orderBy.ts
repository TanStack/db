import { createOrderedWindow } from './ordered-window.js'
import { TopKWithFractionalIndexOperator } from './topKWithFractionalIndex.js'

export interface OrderByOptions<Ve> {
  comparator?: (a: Ve, b: Ve) => number
  limit?: number | null
  offset?: number | null
}

/** Capture one global ordering window and emit rows with fractional indices. */
export const orderByWithFractionalIndex = createOrderedWindow(
  TopKWithFractionalIndexOperator,
)
