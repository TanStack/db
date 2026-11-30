import {
  createSingleRowRefProxy,
  toExpression,
} from '../query/builder/ref-proxy'
import { CollectionConfigurationError } from '../errors'
import { isTemporal } from '../utils'
import { builtInIndexResolverNames } from '../indexes/base-index'
import { codedMessage, devBuild } from '../error-message'
import {
  FACADE_INDEX_PREPARATION,
  LIVE_QUERY_INTERNAL,
} from '../query/live/internal.js'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { BaseIndex, IndexConstructor } from '../indexes/base-index'
import type { ChangeMessage } from '../types'
import type { IndexOptions } from '../indexes/index-options'
import type { SingleRowRefProxy } from '../query/builder/ref-proxy'
import type { CollectionLifecycleManager } from './lifecycle'
import type { CollectionStateManager } from './state'
import type { BasicExpression } from '../query/ir'
import type {
  CollectionEventsManager,
  CollectionIndexMetadata,
  CollectionIndexResolverMetadata,
  CollectionIndexSerializableValue,
} from './events'

const INDEX_SIGNATURE_VERSION = 1 as const

function isNativeTemporalIndexValue(value: unknown): boolean {
  if (!isTemporal(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype !== null && prototype !== Object.prototype
}

function compareStringsCodePoint(left: string, right: string): number {
  if (left === right) {
    return 0
  }

  return left < right ? -1 : 1
}

function resolveResolverMetadata<TKey extends string | number>(
  resolver: IndexConstructor<TKey>,
): CollectionIndexResolverMetadata {
  const name = builtInIndexResolverNames.get(resolver) ?? resolver.name
  return {
    kind: `constructor`,
    ...(name ? { name } : {}),
  }
}

function toSerializableIndexValue(
  value: unknown,
): CollectionIndexSerializableValue | undefined {
  if (value == null) {
    return value
  }

  switch (typeof value) {
    case `string`:
    case `boolean`:
      return value
    case `number`:
      return Number.isFinite(value) ? value : null
    case `bigint`:
      return { __type: `bigint`, value: value.toString() }
    case `function`:
    case `symbol`:
      // Function and symbol identity are process-local and not stable across runtimes.
      // Dropping them keeps signatures deterministic; we may skip index reuse, which is acceptable.
      return undefined
    case `undefined`:
      return undefined
  }

  if (Array.isArray(value)) {
    return value.map((entry) => toSerializableIndexValue(entry) ?? null)
  }

  if (isNativeTemporalIndexValue(value)) {
    return {
      __type: (value as { [Symbol.toStringTag]: string })[Symbol.toStringTag],
      value: String(value),
    }
  }

  if (value instanceof Date) {
    return {
      __type: `date`,
      value: value.toISOString(),
    }
  }

  if (value instanceof Set) {
    const serializedValues = Array.from(value)
      .map((entry) => toSerializableIndexValue(entry) ?? null)
      .sort((a, b) =>
        compareStringsCodePoint(
          stableStringifyCollectionIndexValue(a),
          stableStringifyCollectionIndexValue(b),
        ),
      )
    return {
      __type: `set`,
      values: serializedValues,
    }
  }

  if (value instanceof Map) {
    const serializedEntries = Array.from(value.entries())
      .map(([mapKey, mapValue]) => ({
        key: toSerializableIndexValue(mapKey) ?? null,
        value: toSerializableIndexValue(mapValue) ?? null,
      }))
      .sort((a, b) =>
        compareStringsCodePoint(
          stableStringifyCollectionIndexValue(a.key),
          stableStringifyCollectionIndexValue(b.key),
        ),
      )

    return {
      __type: `map`,
      entries: serializedEntries,
    }
  }

  if (value instanceof RegExp) {
    return {
      __type: `regexp`,
      value: value.toString(),
    }
  }

  const serializedObject: Record<string, CollectionIndexSerializableValue> = {}
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([leftKey], [rightKey]) => compareStringsCodePoint(leftKey, rightKey),
  )

  for (const [key, entryValue] of entries) {
    const serializedEntry = toSerializableIndexValue(entryValue)
    if (serializedEntry !== undefined) {
      serializedObject[key] = serializedEntry
    }
  }

  // Escape ordinary tagged records so they cannot impersonate native signatures.
  return Object.hasOwn(serializedObject, `__type`)
    ? { __type: `object`, value: serializedObject }
    : serializedObject
}

function stableStringifyCollectionIndexValue(
  value: CollectionIndexSerializableValue,
): string {
  if (value === null) {
    return `null`
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableStringifyCollectionIndexValue).join(`,`)}]`
  }

  if (typeof value !== `object`) {
    return JSON.stringify(value)
  }

  const sortedKeys = Object.keys(value).sort((left, right) =>
    compareStringsCodePoint(left, right),
  )
  const serializedEntries = sortedKeys.map(
    (key) =>
      `${JSON.stringify(key)}:${stableStringifyCollectionIndexValue(value[key]!)}`,
  )
  return `{${serializedEntries.join(`,`)}}`
}

function createCollectionIndexMetadata<TKey extends string | number>(
  indexId: number,
  expression: BasicExpression,
  name: string | undefined,
  resolver: IndexConstructor<TKey>,
  options: unknown,
): CollectionIndexMetadata {
  const resolverMetadata = resolveResolverMetadata(resolver)
  const serializedExpression = toSerializableIndexValue(expression) ?? null
  const serializedOptions = toSerializableIndexValue(options)
  // Each value is encoded once. Re-encoding would escape our own native tags.
  const signature = stableStringifyCollectionIndexValue({
    signatureVersion: INDEX_SIGNATURE_VERSION,
    expression: serializedExpression,
    options: serializedOptions ?? null,
  })

  return {
    signatureVersion: INDEX_SIGNATURE_VERSION,
    signature,
    indexId,
    name,
    expression,
    resolver: resolverMetadata,
    ...(serializedOptions === undefined ? {} : { options: serializedOptions }),
  }
}

function cloneSerializableIndexValue(
  value: CollectionIndexSerializableValue,
): CollectionIndexSerializableValue {
  if (value === null || typeof value !== `object`) {
    return value
  }

  if (Array.isArray(value)) {
    return value.map((entry) => cloneSerializableIndexValue(entry))
  }

  const cloned: Record<string, CollectionIndexSerializableValue> = {}
  for (const [key, entryValue] of Object.entries(value)) {
    cloned[key] = cloneSerializableIndexValue(entryValue)
  }
  return cloned
}

function cloneIndexExpressionValue(value: unknown): unknown {
  // Immutable native values retain their slots; JSON/structuredClone erase them.
  if (isNativeTemporalIndexValue(value)) return value
  if (value instanceof Date) return new Date(value.getTime())
  if (Array.isArray(value)) return value.map(cloneIndexExpressionValue)
  if (value !== null && typeof value === `object`) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        cloneIndexExpressionValue(entry),
      ]),
    )
  }
  return value
}

function cloneExpression(expression: BasicExpression): BasicExpression {
  return cloneIndexExpressionValue(expression) as BasicExpression
}

export type PreparedIndexUpdates<TKey extends string | number> = {
  plans: Map<BaseIndex<TKey>, ReturnType<BaseIndex<TKey>[`preparePublication`]>>
  isCurrent: () => boolean
  install: () => void
}

export class CollectionIndexesManager<
  TOutput extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
  TSchema extends StandardSchemaV1 = StandardSchemaV1,
  TInput extends object = TOutput,
> {
  private lifecycle!: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
  private state!: CollectionStateManager<TOutput, TKey, TSchema, TInput>
  private defaultIndexType: IndexConstructor<TKey> | undefined
  private events!: CollectionEventsManager
  private syncIndexChanges?: Array<ChangeMessage<TOutput, TKey>>

  public indexes = new Map<number, BaseIndex<TKey>>()
  public indexMetadata = new Map<number, CollectionIndexMetadata>()
  public indexCounter = 0

  constructor() {}

  setDeps(deps: {
    state: CollectionStateManager<TOutput, TKey, TSchema, TInput>
    lifecycle: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
    defaultIndexType?: IndexConstructor<TKey>
    events: CollectionEventsManager
  }) {
    this.state = deps.state
    this.lifecycle = deps.lifecycle
    this.defaultIndexType = deps.defaultIndexType
    this.events = deps.events
  }

  /**
   * Creates an index on a collection for faster queries.
   *
   * @example
   * ```ts
   * // With explicit index type (recommended for tree-shaking)
   * import { BasicIndex } from '@tanstack/db'
   * collection.createIndex((row) => row.userId, { indexType: BasicIndex })
   *
   * // With collection's default index type
   * collection.createIndex((row) => row.userId)
   * ```
   */
  public createIndex<TIndexType extends IndexConstructor<TKey>>(
    indexCallback: (row: SingleRowRefProxy<TOutput, TKey, true>) => any,
    config: IndexOptions<TIndexType> = {},
  ): BaseIndex<TKey> {
    this.lifecycle.validateCollectionUsable(`createIndex`)

    const indexId = ++this.indexCounter
    const singleRowRefProxy = createSingleRowRefProxy<TOutput, TKey>()
    const indexExpression = indexCallback(singleRowRefProxy)
    const expression = toExpression(indexExpression)

    // Use provided index type, or fall back to collection's default
    const IndexType = config.indexType ?? this.defaultIndexType
    if (!IndexType) {
      throw new CollectionConfigurationError(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `No index type specified and no defaultIndexType set on collection. ` +
              `Either pass indexType in config, or set defaultIndexType on the collection:\n` +
              `  import { BasicIndex } from '@tanstack/db'\n` +
              `  createCollection({ defaultIndexType: BasicIndex, ... })`
          : codedMessage(207),
      )
    }

    // Create index synchronously
    const index = new IndexType(
      indexId,
      expression,
      config.name,
      config.options,
    )

    const utils = this.state.config.utils
    if (
      utils &&
      (LIVE_QUERY_INTERNAL in utils || FACADE_INDEX_PREPARATION in utils)
    )
      index.assertCanPreparePublication()

    // An index registered from a comparison joins the pending publication.
    // It starts with the same snapshot as the already registered indexes.
    const changes = this.syncIndexChanges
    index.build(
      changes
        ? this.entriesBeforeSync(changes)
        : this.state.entries(builtInIndexResolverNames.has(IndexType)),
    )

    this.indexes.set(indexId, index)

    // Track metadata and emit event
    const metadata = createCollectionIndexMetadata(
      indexId,
      expression,
      config.name,
      IndexType,
      config.options,
    )
    this.indexMetadata.set(indexId, metadata)
    this.events.emitIndexAdded(metadata)

    return index
  }

  /**
   * Removes an index from this collection.
   * Returns true when an index existed and was removed, false otherwise.
   */
  public removeIndex(indexOrId: BaseIndex<TKey> | number): boolean {
    this.lifecycle.validateCollectionUsable(`removeIndex`)

    const indexId = typeof indexOrId === `number` ? indexOrId : indexOrId.id
    const index = this.indexes.get(indexId)
    if (!index) {
      return false
    }

    if (typeof indexOrId !== `number` && index !== indexOrId) {
      // Passed a different index instance with the same id — do not remove.
      return false
    }

    this.indexes.delete(indexId)

    const metadata = this.indexMetadata.get(indexId)
    this.indexMetadata.delete(indexId)
    if (metadata) {
      this.events.emitIndexRemoved(metadata)
    }

    return true
  }

  /**
   * Returns a sorted snapshot of index metadata.
   * This allows persisted wrappers to bootstrap from indexes that were created
   * before they attached lifecycle listeners.
   */
  public getIndexMetadataSnapshot(): Array<CollectionIndexMetadata> {
    return Array.from(this.indexMetadata.values())
      .sort((left, right) => left.indexId - right.indexId)
      .map((metadata) => ({
        ...metadata,
        expression: cloneExpression(metadata.expression),
        resolver: { ...metadata.resolver },
        ...(metadata.options === undefined
          ? {}
          : { options: cloneSerializableIndexValue(metadata.options) }),
      }))
  }

  /**
   * Updates all indexes when the collection changes
   */
  public updateIndexes(changes: Array<ChangeMessage<TOutput, TKey>>): void {
    for (const index of this.indexes.values()) this.writeIndex(index, changes)
  }

  public hasPrivateSyncIndexes(): boolean {
    for (const index of this.indexes.values())
      if (builtInIndexResolverNames.has(index.constructor)) return true
    return false
  }

  /** Keep successful built-in writes private until the whole sync batch can install. */
  public applySyncIndexes(
    changes: Array<ChangeMessage<TOutput, TKey>>,
    plans: PreparedIndexUpdates<TKey>[`plans`] = new Map(),
  ): void {
    if (this.indexes.size === 0) return
    this.syncIndexChanges = changes
    try {
      const legacy = new Set<BaseIndex<TKey>>()
      const hasDraft = (index: BaseIndex<TKey>) =>
        builtInIndexResolverNames.has(index.constructor)
      do {
        // Visiting the live registration map includes indexes created by
        // these comparisons. The existing handle remains the eventual target.
        for (const index of this.indexes.values()) {
          if (hasDraft(index) && !plans.get(index)?.isCurrent())
            plans.set(index, this.prepareIndexWrite(index, changes))
        }
        // Legacy source indexes keep their live write methods. A reentrant
        // write or registration can make a built-in plan need another pass.
        for (const index of this.indexes.values()) {
          if (hasDraft(index) || legacy.has(index)) continue
          this.writeIndex(index, changes)
          legacy.add(index)
        }
      } while (
        [...this.indexes.values()].some(
          (index) => !legacy.has(index) && !plans.get(index)?.isCurrent(),
        )
      )
      for (const [index, plan] of plans)
        if (this.indexes.get(index.id) === index) plan.install()
    } finally {
      this.syncIndexChanges = undefined
    }
  }

  /** Reverse the first change to each key of this unpublished batch. */
  private *entriesBeforeSync(
    changes: Array<ChangeMessage<TOutput, TKey>>,
  ): IterableIterator<[TKey, TOutput]> {
    const priorRows = new Map<TKey, TOutput | undefined>()
    for (const change of changes) {
      if (priorRows.has(change.key)) continue
      priorRows.set(
        change.key,
        change.type === `delete` ? change.value : change.previousValue,
      )
    }
    for (const [key, row] of this.state.entries()) {
      if (!priorRows.has(key)) yield [key, row]
      else {
        const prior = priorRows.get(key)
        priorRows.delete(key)
        if (prior !== undefined) yield [key, prior]
      }
    }
    for (const [key, row] of priorRows) if (row !== undefined) yield [key, row]
  }

  /** Prepare index changes while reads still use the installed index. */
  public prepareUpdates(
    changes: Array<ChangeMessage<TOutput, TKey>>,
    previous?: PreparedIndexUpdates<TKey>,
    builtInsOnly = false,
  ): PreparedIndexUpdates<TKey> {
    const plans: PreparedIndexUpdates<TKey>[`plans`] = new Map()
    const needsPlan = (index: BaseIndex<TKey>) =>
      !builtInsOnly || builtInIndexResolverNames.has(index.constructor)
    for (const index of [...this.indexes.values()]) {
      if (!needsPlan(index)) continue
      const prior = previous?.plans.get(index)
      plans.set(
        index,
        prior?.isCurrent() ? prior : this.prepareIndexWrite(index, changes),
      )
    }
    return {
      plans,
      isCurrent: () => {
        let count = 0
        for (const index of this.indexes.values()) {
          if (!needsPlan(index)) continue
          if (!plans.get(index)?.isCurrent()) return false
          count++
        }
        return count === plans.size
      },
      install: () => {
        for (const plan of plans.values()) plan.install()
      },
    }
  }

  private prepareIndexWrite(
    index: BaseIndex<TKey>,
    changes: Array<ChangeMessage<TOutput, TKey>>,
  ) {
    return index.preparePublication((draft) => this.writeIndex(draft, changes))
  }

  private writeIndex(
    index: BaseIndex<TKey>,
    changes: Array<ChangeMessage<TOutput, TKey>>,
  ): void {
    for (const change of changes) {
      switch (change.type) {
        case `insert`:
          index.add(change.key, change.value)
          break
        case `update`:
          if (change.previousValue) {
            index.update(change.key, change.previousValue, change.value)
          } else {
            index.add(change.key, change.value)
          }
          break
        case `delete`:
          index.remove(change.key, change.value)
          break
      }
    }
  }

  /**
   * Clean up indexes
   */
  public cleanup(): void {
    this.syncIndexChanges = undefined
    this.indexes.clear()
    this.indexMetadata.clear()
  }
}
