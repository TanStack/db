import { compareKeys } from '@tanstack/db-ivm'

/** Key order for descending pages, so no page needs a separate reverse pass. */
export function compareKeysReversed(
  a: string | number,
  b: string | number,
): number {
  return compareKeys(b, a)
}

/**
 * Finds the correct insert position for a value in a sorted array using binary search
 * @param sortedArray The sorted array to search in
 * @param value The value to find the position for
 * @param compareFn Comparison function to use for ordering
 * @param removedIndex A slot to exclude when planning a replacement
 * @returns The index where the value should be inserted to maintain order
 */
export function findInsertPositionInArray<T>(
  sortedArray: Array<T>,
  value: T,
  compareFn: (a: T, b: T) => number,
  removedIndex = sortedArray.length,
): number {
  let left = 0
  let right = sortedArray.length - Number(removedIndex < sortedArray.length)

  while (left < right) {
    const mid = Math.floor((left + right) / 2)
    const comparison = compareFn(
      sortedArray[mid < removedIndex ? mid : mid + 1]!,
      value,
    )

    if (comparison < 0) {
      left = mid + 1
    } else {
      right = mid
    }
  }

  return left
}
