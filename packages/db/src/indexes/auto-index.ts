import { DEFAULT_COMPARE_OPTIONS } from '../utils'
import { indexableOperations } from '../query/builder/functions.js'
import { hasVirtualPropPath } from '../virtual-props'
import { findIndexForField } from '../utils/index-optimization.js'
import { codedWarning, devBuild } from '../error-message.js'
import type { CompareOptions } from '../query/builder/types'
import type { BasicExpression } from '../query/ir'
import type { CollectionImpl } from '../collection/index.js'
import type { IndexReader } from './base-index.js'

/**
 * Creates an index for a field that has none. The index runtime calls this
 * only for a collection whose `autoIndex` is `eager`; index advice for other
 * collections lives in `index-runtime.ts`.
 * Note: autoIndex: 'eager' without defaultIndexType is caught at construction time
 * in CollectionImpl, so we don't need to check for it here.
 */
export function ensureIndexForField<
  T extends Record<string, any>,
  TKey extends string | number,
>(
  fieldPath: Array<string>,
  collection: CollectionImpl<T, TKey, any, any, any>,
  compareOptions?: CompareOptions,
  canUse?: (index: IndexReader<TKey>) => boolean,
) {
  if (hasVirtualPropPath(fieldPath)) {
    return
  }
  const compareOpts = compareOptions ?? {
    ...DEFAULT_COMPARE_OPTIONS,
    ...collection.compareOptions,
  }

  // Check if we already have an index for this field
  const existingIndex = findIndexForField(
    collection,
    fieldPath,
    compareOpts,
    canUse,
  )

  if (existingIndex) {
    return // Index already exists
  }

  // Create a new index for this field using the collection's createIndex method
  // The collection will use its defaultIndexType
  try {
    collection.createIndex(
      (row) => {
        // Navigate through the field path
        let current: any = row
        for (const part of fieldPath) {
          current = current[part]
        }
        return current
      },
      {
        name: `auto:${fieldPath.join(`.`)}`,
        options: { compareOptions: compareOpts },
      },
    )
  } catch (error) {
    console.warn(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `${collection.id ? `[${collection.id}] ` : ``}Failed to create auto-index for field path "${fieldPath.join(`.`)}":`
        : codedWarning(215, { id: collection.id, value: fieldPath.join(`.`) }),
      error,
    )
  }
}

/** Creates eager indexes for the indexable WHERE fields. */
export function ensureIndexForExpression<
  T extends Record<string, any>,
  TKey extends string | number,
>(
  expression: BasicExpression,
  collection: CollectionImpl<T, TKey, any, any, any>,
): void {
  for (const fieldPath of extractIndexableFieldPaths(expression)) {
    ensureIndexForField(fieldPath, collection)
  }
}

/**
 * Extracts the field paths of all indexable expressions from a where expression
 */
function extractIndexableFieldPaths(
  expression: BasicExpression,
): Array<Array<string>> {
  const results: Array<Array<string>> = []

  function extractFromExpression(expr: BasicExpression): void {
    if (expr.type !== `func`) {
      return
    }

    const func = expr as any

    // Handle 'and' expressions by recursively processing all arguments
    if (func.name === `and`) {
      for (const arg of func.args) {
        extractFromExpression(arg)
      }
      return
    }

    // Check if this is a supported operation
    if (!indexableOperations.includes(func.name)) {
      return
    }

    // Check if the first argument is a property reference
    if (func.args.length < 1 || func.args[0].type !== `ref`) {
      return
    }

    const fieldRef = func.args[0]
    const fieldPath = fieldRef.path

    // Skip if the path is empty
    if (fieldPath.length === 0) {
      return
    }

    results.push(fieldPath)
  }

  extractFromExpression(expression)
  return results
}
