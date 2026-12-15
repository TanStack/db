import { DEFAULT_COMPARE_OPTIONS } from '../utils.js'
import { hasVirtualPropPath } from '../virtual-props.js'
import { devBuild } from '../error-message.js'
import {
  checkCollectionSizeForIndex,
  isDevModeEnabled,
} from './index-registry.js'
import type {
  BaseIndex,
  IndexConstructor,
  IndexInterface,
  IndexReader,
} from './base-index.js'
import type { CompareOptions } from '../query/builder/types.js'
import type { BasicExpression } from '../query/ir.js'
import type { CollectionImpl } from '../collection/index.js'
import type { CollectionLike } from '../types.js'
import type { CollectionIndexMetadata } from '../collection/events.js'
import type {
  OptimizationResult,
  countOrderedPrefixRows,
  findIndexForField,
  optimizeExpressionWithIndexes,
} from '../utils/index-optimization.js'
import type {
  ensureIndexForExpression,
  ensureIndexForField,
} from './auto-index.js'
import type { buildCursor, buildCursorCurrent } from '../utils/cursor.js'
import type { OrderedSourceLoader } from '../query/live/ordered-source-loader.js'
import type * as OrderedSnapshots from '../collection/ordered-snapshots.js'

export const INDEX_RUNTIME = Symbol(`tanstack_db_index_runtime`)

/** Internal access to an exact bucket for synchronous index intersections. */
export const readExactBucket = Symbol()

/** Internal marker: true when an ordered index uses the built-in BTree tie order. */
export const usesBuiltInOrder = Symbol()

export const reversedRangeOperation = {
  gt: `lt`,
  gte: `lte`,
  lt: `gt`,
  lte: `gte`,
} as const
export type RangeOperation = keyof typeof reversedRangeOperation

export const builtInIndexResolverNames = new WeakMap<object, string>()

export interface IndexRuntime {
  findIndexForField: typeof findIndexForField
  countOrderedPrefixRows: typeof countOrderedPrefixRows
  optimizeExpressionWithIndexes: typeof optimizeExpressionWithIndexes
  ensureIndexForField: typeof ensureIndexForField
  ensureIndexForExpression: typeof ensureIndexForExpression
  createCollectionIndexMetadata: <TKey extends string | number>(
    indexId: number,
    expression: BasicExpression,
    name: string | undefined,
    resolver: IndexConstructor<TKey>,
    options: unknown,
  ) => CollectionIndexMetadata
  cloneCollectionIndexMetadata: (
    metadata: CollectionIndexMetadata,
  ) => CollectionIndexMetadata
  buildCursor: typeof buildCursor
  buildCursorCurrent: typeof buildCursorCurrent
  OrderedSourceLoader: typeof OrderedSourceLoader
  orderedSnapshots: typeof OrderedSnapshots
}

export type IndexConstructorWithRuntime<
  TKey extends string | number = string | number,
> = IndexConstructor<TKey> & {
  readonly [INDEX_RUNTIME]?: IndexRuntime
}

type IndexWithRuntime<TKey extends string | number = string | number> =
  IndexInterface<TKey> & {
    readonly [INDEX_RUNTIME]?: IndexRuntime
  }

/** Static capability; a mixed current value domain can still disable ordering. */
export function supportsOrderedIndexStructure<TKey extends string | number>(
  index: IndexReader<TKey>,
): boolean {
  return index.supports(`gt`) && index.supportsRangeOptimization
}

/** Whether an index can serve a bounded ordered source read now. */
export function supportsOrderedRange<TKey extends string | number>(
  index: IndexReader<TKey>,
): boolean {
  return (
    supportsOrderedIndexStructure(index) && !!index.supportsOrderOptimization
  )
}

export function getIndexRuntimeFromReader<
  TKey extends string | number = string | number,
>(reader: IndexReader<TKey> | undefined): IndexRuntime | undefined {
  return (reader as { readonly [INDEX_RUNTIME]?: IndexRuntime } | undefined)?.[
    INDEX_RUNTIME
  ]
}

export function getIndexRuntimeFromConstructor<
  TKey extends string | number = string | number,
>(IndexType: IndexConstructor<TKey> | undefined): IndexRuntime | undefined {
  return (IndexType as IndexConstructorWithRuntime<TKey> | undefined)?.[
    INDEX_RUNTIME
  ]
}

export function getCollectionIndexRuntime<
  TKey extends string | number = string | number,
>(collection: CollectionLike<any, TKey>): IndexRuntime | undefined {
  if (collection.indexes.size > 0) {
    const first = collection.indexes.values().next().value as
      IndexWithRuntime<TKey> | undefined
    if (first?.[INDEX_RUNTIME]) return first[INDEX_RUNTIME]
  }
  const defaultType = (
    collection as {
      config?: { defaultIndexType?: IndexConstructorWithRuntime<TKey> }
    }
  ).config?.defaultIndexType
  return defaultType?.[INDEX_RUNTIME]
}

export function findCollectionIndex<TKey extends string | number>(
  collection: CollectionLike<any, TKey>,
  fieldPath: Array<string>,
  compareOptions?: CompareOptions,
  canUse?: (index: IndexReader<TKey>) => boolean,
): IndexReader<TKey> | undefined {
  if (collection.indexes.size === 0) return undefined
  return getCollectionIndexRuntime(collection)?.findIndexForField(
    collection,
    fieldPath,
    compareOptions,
    canUse,
  )
}

export function optimizeCollectionExpression<TKey extends string | number>(
  expression: BasicExpression<boolean>,
  collection: CollectionLike<any, TKey>,
): OptimizationResult<TKey> {
  if (collection.indexes.size === 0) {
    return { canOptimize: false, matchingKeys: new Set(), isExact: false }
  }
  return (
    getCollectionIndexRuntime(collection)?.optimizeExpressionWithIndexes(
      expression,
      collection,
    ) ?? { canOptimize: false, matchingKeys: new Set(), isExact: false }
  )
}

function adviseIndexForField<
  T extends Record<string, any>,
  TKey extends string | number,
>(
  fieldPath: Array<string>,
  collection: CollectionImpl<T, TKey, any, any, any>,
  compareOptions?: CompareOptions,
  canUse?: (index: IndexReader<TKey>) => boolean,
): void {
  if (hasVirtualPropPath(fieldPath) || !isDevModeEnabled()) return
  const compareOpts = compareOptions ?? {
    ...DEFAULT_COMPARE_OPTIONS,
    ...collection.compareOptions,
  }
  if (findCollectionIndex(collection, fieldPath, compareOpts, canUse)) return
  checkCollectionSizeForIndex(
    collection.id || `unknown`,
    collection.size,
    fieldPath,
  )
}

function adviseIndexForExpression<
  T extends Record<string, any>,
  TKey extends string | number,
>(
  expression: BasicExpression,
  collection: CollectionImpl<T, TKey, any, any, any>,
): void {
  if (!isDevModeEnabled()) return
  const visit = (expr: BasicExpression): void => {
    if (expr.type !== `func`) return
    const func = expr as { name: string; args: Array<BasicExpression> }
    if (func.name === `and`) {
      for (const arg of func.args) visit(arg)
      return
    }
    if (
      func.name !== `eq` &&
      func.name !== `gt` &&
      func.name !== `gte` &&
      func.name !== `lt` &&
      func.name !== `lte` &&
      func.name !== `in`
    )
      return
    const first = func.args[0]
    if (first?.type !== `ref` || first.path.length === 0) return
    ensureCollectionIndexForField(first.path.join(`_`), first.path, collection)
  }
  visit(expression)
}

export function ensureCollectionIndexForField<
  T extends Record<string, any>,
  TKey extends string | number,
>(
  fieldName: string,
  fieldPath: Array<string>,
  collection: CollectionImpl<T, TKey, any, any, any>,
  compareOptions?: CompareOptions,
  canUse?: (index: IndexReader<TKey>) => boolean,
): void {
  if (collection.config.autoIndex === `eager`) {
    getCollectionIndexRuntime(collection)?.ensureIndexForField(
      fieldName,
      fieldPath,
      collection,
      compareOptions,
      canUse,
    )
    return
  }
  // Dev-mode index advice drops out completely in production builds.
  if (devBuild() && process.env.NODE_ENV !== `production`) {
    adviseIndexForField(fieldPath, collection, compareOptions, canUse)
  }
}

export function ensureCollectionIndexForExpression<
  T extends Record<string, any>,
  TKey extends string | number,
>(
  expression: BasicExpression,
  collection: CollectionImpl<T, TKey, any, any, any>,
): void {
  if (collection.config.autoIndex === `eager`) {
    getCollectionIndexRuntime(collection)?.ensureIndexForExpression(
      expression,
      collection,
    )
    return
  }
  // Dev-mode index advice drops out completely in production builds.
  if (devBuild() && process.env.NODE_ENV !== `production`) {
    adviseIndexForExpression(expression, collection)
  }
}

export type { BaseIndex }
