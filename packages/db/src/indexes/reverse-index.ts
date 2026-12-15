import { compareKeys } from '@tanstack/db-ivm'
import {
  INDEX_RUNTIME,
  readExactBucket,
  reversedRangeOperation,
  usesBuiltInOrder,
} from './index-runtime.js'
import type { IndexRuntime } from './index-runtime.js'
import type {
  IndexInterface,
  IndexOperation,
  IndexReader,
  KeyBucket,
  RangeOperation,
} from './base-index'
import type { RangeQueryOptions } from './btree-index'

// Capability admission and lookup name operations in the same resolved order.
function originalOperation(operation: IndexOperation): IndexOperation {
  return Object.hasOwn(reversedRangeOperation, operation)
    ? reversedRangeOperation[operation as RangeOperation]
    : operation
}

export class ReverseIndex<
  TKey extends string | number,
> implements IndexReader<TKey> {
  private originalIndex: IndexInterface<TKey>

  get [usesBuiltInOrder](): boolean {
    return (
      (this.originalIndex as { readonly [usesBuiltInOrder]?: boolean })[
        usesBuiltInOrder
      ] === true
    )
  }

  get [INDEX_RUNTIME](): IndexRuntime | undefined {
    return (this.originalIndex as { readonly [INDEX_RUNTIME]?: IndexRuntime })[
      INDEX_RUNTIME
    ]
  }

  /**
   * @param nullsFirst - Whether nullish values come first in the reversed
   * order. The original index keeps them at the opposite end, so reversing
   * it alone would move them; ordered reads put them back. Omit it to read
   * the original index's plain reversed walk, as earlier releases did.
   */
  constructor(
    index: IndexInterface<TKey>,
    private readonly nullsFirst?: boolean,
    /** @internal The index factory already matched physical null placement. */
    private readonly matchingNullPlacement = false,
  ) {
    this.originalIndex = index
  }

  // Define the reversed operations

  lookup(operation: IndexOperation, value: any): Set<TKey> {
    return this.originalIndex.lookup(originalOperation(operation), value)
  }

  [readExactBucket](value: unknown): KeyBucket<TKey> | undefined {
    return this.originalIndex[readExactBucket]?.(value)
  }

  rangeQuery(options: RangeQueryOptions = {}): Set<TKey> {
    return this.originalIndex.rangeQueryReversed(options)
  }

  // Reversing the original index moves its nullish group to the opposite
  // end, so reads put the group back at the end the query asks for. Nullish
  // keys come in ascending key order; equal non-null values come in the
  // reversed walk's order. Known matching nulls-last reads seek below that
  // group and gather it only when they need its tail. Manual readers keep
  // the general path, without scanning to discover physical null placement.

  take(n: number, from: any, filterFn?: (key: TKey) => boolean): Array<TKey> {
    if (this.nullsFirst === undefined) {
      return this.originalIndex.takeReversed(n, from, filterFn)
    }
    return this.read(n, filterFn, from ?? null)
  }

  takeFromStart(n: number, filterFn?: (key: TKey) => boolean): Array<TKey> {
    if (this.nullsFirst === undefined) {
      return this.originalIndex.takeReversedFromEnd(n, filterFn)
    }
    return this.read(n, filterFn)
  }

  /** Reads after `from` (`null` is the nullish group), or from the start. */
  private read(
    n: number,
    filterFn?: (key: TKey) => boolean,
    from?: unknown,
  ): Array<TKey> {
    if (n <= 0 || (from === null && !this.nullsFirst)) return []
    const keep = (key: TKey) => filterFn?.(key) ?? true
    const bounded =
      this.matchingNullPlacement && !this.nullsFirst
        ? this.originalIndex.takeReversed(n, from ?? null, keep)
        : undefined
    if (bounded && bounded.length >= n) return bounded

    // Every index implements `equalityLookup`; an `eq` lookup need not be
    // advertised by an index that ordered reads accept.
    const nullish = new Set([
      ...this.originalIndex.equalityLookup(null),
      ...this.originalIndex.equalityLookup(undefined),
    ])
    const accept = (key: TKey) => !nullish.has(key) && keep(key)
    const values = (count: number) =>
      count <= 0
        ? []
        : from == null
          ? this.originalIndex.takeReversedFromEnd(count, accept)
          : this.originalIndex.takeReversed(count, from, accept)
    const nulls = (count: number) =>
      count <= 0
        ? []
        : [...nullish].sort(compareKeys).filter(keep).slice(0, count)
    if (this.nullsFirst && from === undefined) {
      const head = nulls(n)
      return [...head, ...values(n - head.length)]
    }
    const keys = bounded ?? values(n)
    return this.nullsFirst ? keys : [...keys, ...nulls(n - keys.length)]
  }

  // All operations below delegate to the original index

  supports(operation: IndexOperation): boolean {
    return this.originalIndex.supports(originalOperation(operation))
  }

  get supportsRangeOptimization(): boolean {
    return this.originalIndex.supportsRangeOptimization
  }

  get supportsOrderOptimization(): boolean {
    return this.originalIndex.supportsOrderOptimization === true
  }

  canOptimizeRangeFor(value: unknown): boolean {
    return this.originalIndex.canOptimizeRangeFor?.(value) ?? true
  }

  get keyCount(): number {
    return this.originalIndex.keyCount
  }
}
