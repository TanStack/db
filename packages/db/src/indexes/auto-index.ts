import { DEFAULT_COMPARE_OPTIONS } from '../utils'
import { indexableOperations } from '../query/builder/functions.js'
import { hasVirtualPropPath } from '../virtual-props'
import { findIndexForField } from '../utils/index-optimization.js'
import { codedWarning, devBuild } from '../error-message.js'
import { checkCollectionSizeForIndex } from './index-registry'
import type { CompareOptions } from '../query/builder/types'
import type { BasicExpression } from '../query/ir'
import type { CollectionImpl } from '../collection/index.js'
import type { IndexReader } from './base-index.js'

export function ensureIndexForField<
  T extends Record<string, any>,
  TKey extends string | number,
>(
  fieldPath: Array<string>,
  collection: CollectionImpl<T, TKey, any, any, any>,
  compareOptions?: CompareOptions,
  canUse?: (index: IndexReader<TKey>) => boolean,
) {
  // Indexes retain stored rows, whereas predicates read exposed row roots.
  // Their root identities differ; only field paths can serve these reads.
  if (fieldPath.length === 0 || hasVirtualPropPath(fieldPath)) {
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

  if (collection.config.autoIndex !== `eager`) {
    checkCollectionSizeForIndex(
      collection.id || `unknown`,
      collection.size,
      fieldPath,
    )
    return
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

/** Check indexable WHERE fields for eager indexes or development advice. */
export function ensureIndexForExpression<
  T extends Record<string, any>,
  TKey extends string | number,
>(
  expression: BasicExpression,
  collection: CollectionImpl<T, TKey, any, any, any>,
): void {
  if (expression.type !== `func`) return
  const { name, args } = expression
  if (name === `and`) {
    for (const arg of args) ensureIndexForExpression(arg, collection)
    return
  }
  const field = args[0]!
  if (
    (indexableOperations as ReadonlyArray<string>).includes(name) &&
    field.type === `ref`
  ) {
    ensureIndexForField(field.path, collection)
  }
}
