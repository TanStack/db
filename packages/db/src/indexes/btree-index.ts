import { compareKeys } from '@tanstack/db-ivm'
import { compareKeysReversed } from '../utils/array-utils.js'
import { BTree } from '../utils/btree.js'
import { areSameValueZeroEqual, normalizeValue } from '../utils/comparison.js'
import { codedMessage, devBuild } from '../error-message.js'
import { MapDraft } from '../utils/map-draft.js'
import { SetDraft } from '../utils/set-draft.js'
import {
  BaseIndex,
  builtInIndexResolverNames,
  indexOldValueMismatch,
  readExactBucket,
  warnRemovalFailure,
} from './base-index.js'
import type {
  IndexComparisonOptions,
  IndexOperation,
  KeyBucket,
} from './base-index.js'
import type { MutableMap } from '../utils/map-draft.js'
import type { MutableSet } from '../utils/set-draft.js'

export type BTreeIndexOptions = IndexComparisonOptions
export interface RangeQueryOptions {
  from?: any
  to?: any
  fromInclusive?: boolean
  toInclusive?: boolean
}

type SortKey = { value: any }
type Bucket<TKey> = MutableSet<TKey>
type Group<TKey> = SortKey & {
  keys: MutableMap<TKey, any>
  buckets?: MutableMap<unknown, Bucket<TKey>>
  representativeKey: TKey
  nextRepresentative?: IterableIterator<[TKey, any]>
}
export class BTreeIndex<
  TKey extends string | number = string | number,
> extends BaseIndex<TKey> {
  private orderedEntries = new BTree<SortKey, Group<TKey>>((a, b) =>
    this.compareFn(a.value, b.value),
  )
  private valueMap: MutableMap<unknown, Group<TKey>> = new Map()
  private indexedKeys: MutableSet<TKey> = new Set()
  private draftGroups?: Map<Group<TKey>, Group<TKey>>

  protected override forkForPublication(): this {
    const draft = this.copyForPublication()
    draft.valueMap = new MapDraft(this.valueMap)
    draft.indexedKeys = new SetDraft(this.indexedKeys)
    draft.orderedEntries = this.orderedEntries.fork()
    draft.draftGroups = new Map()
    return draft
  }

  private groupState(group: Group<TKey>): Group<TKey> {
    return this.draftGroups?.get(group) ?? group
  }

  private editGroup(group: Group<TKey>): Group<TKey> {
    const groups = this.draftGroups
    if (!groups) return group
    let draft = groups.get(group)
    if (!draft) {
      draft = {
        value: group.value,
        keys: new MapDraft(group.keys),
        representativeKey: group.representativeKey,
        buckets: group.buckets && new MapDraft(group.buckets),
      }
      groups.set(group, draft)
    }
    return draft
  }

  protected override installPublicationDraft(draft: this): void {
    for (const [group, state] of draft.draftGroups!) {
      const keys = (state.keys as MapDraft<TKey, unknown>).install()
      const buckets =
        state.buckets instanceof MapDraft
          ? state.buckets.install((bucket) =>
              bucket instanceof SetDraft ? bucket.install() : bucket,
            )
          : state.buckets
      Object.assign(group, state, {
        keys,
        buckets,
        nextRepresentative: undefined,
      })
    }
    ;(draft.valueMap as MapDraft<unknown, Group<TKey>>).install()
    ;(draft.indexedKeys as SetDraft<TKey>).install()
    this.orderedEntries = draft.orderedEntries
    super.installPublicationDraft(draft)
  }

  private editBucket(
    group: Group<TKey>,
    exact: unknown,
  ): Bucket<TKey> | undefined {
    const buckets = group.buckets
    return buckets instanceof MapDraft
      ? buckets.editable(exact, (keys) => new SetDraft(keys))
      : buckets?.get(exact)
  }

  add(key: TKey, item: any): void {
    const value = this.evaluateAddedValue(key, item)
    const exact = normalizeValue(value)
    const reference = this.valueMap.get(exact)
    const group = reference && this.groupState(reference)
    if (
      group?.buckets ? group.buckets.get(exact)!.has(key) : group?.keys.has(key)
    )
      return
    for (;;) {
      const version = this.mutationVersion
      const tree = this.valueMap.has(exact)
        ? this.orderedEntries
        : this.orderedEntries.fork()
      const install = this.prepareBucketInsert(tree, key, value, exact)
      if (version !== this.mutationVersion) continue
      install()
      this.orderedEntries = tree
      if (!this.indexedKeys.has(key)) this.addRangeValue(value)
      this.indexedKeys.add(key)
      this.mutationVersion++
      return
    }
  }

  private prepareBucketInsert(
    tree: BTree<SortKey, Group<TKey>>,
    key: TKey,
    value: any,
    exact: unknown,
  ): () => void {
    const group = this.valueMap.get(exact)
    if (group)
      return () => {
        const editable = this.editGroup(group)
        editable.keys.set(key, value)
        this.editBucket(editable, exact)?.add(key)
      }
    const ordered = tree.get({ value })
    if (ordered) {
      const state = this.groupState(ordered)
      const firstExact = state.buckets ? undefined : normalizeValue(state.value)
      return () => {
        const editable = this.editGroup(ordered)
        editable.buckets ??= new Map<unknown, Bucket<TKey>>([
          [firstExact, new Set(editable.keys.keys())],
        ])
        editable.buckets.set(exact, new Set([key]))
        editable.keys.set(key, value)
        this.valueMap.set(exact, ordered)
      }
    }
    const created = {
      value,
      keys: new Map([[key, value]]),
      representativeKey: key,
    }
    tree.set(created, created)
    return () => {
      this.valueMap.set(exact, created)
    }
  }

  remove(key: TKey, item: any): void {
    let value: any
    try {
      value = this.evaluateIndexExpression(item)
    } catch (error) {
      warnRemovalFailure(key, error)
      return
    }
    if (!this.indexedKeys.has(key)) return
    const exact = normalizeValue(value)
    for (;;) {
      const version = this.mutationVersion
      const reference = this.valueMap.get(exact)
      const group = reference && this.groupState(reference)
      if (
        this.indexedKeys.has(key) &&
        !(group?.buckets
          ? group.buckets.get(exact)!.has(key)
          : group?.keys.has(key))
      )
        throw indexOldValueMismatch(key)
      const tree =
        group?.keys.size === 1 && group.keys.has(key)
          ? this.orderedEntries.fork()
          : this.orderedEntries
      if (tree !== this.orderedEntries) tree.delete(group!)
      if (version !== this.mutationVersion) continue
      this.removeFromBucket(key, exact)
      this.orderedEntries = tree
      if (this.indexedKeys.delete(key)) this.removeRangeValue(value)
      this.mutationVersion++
      return
    }
  }

  private removeFromBucket(key: TKey, exact: unknown): void {
    const reference = this.valueMap.get(exact)
    const current = reference && this.groupState(reference)
    if (!current?.keys.has(key)) return
    const group = this.editGroup(reference!)
    const bucket = this.editBucket(group, exact)
    bucket?.delete(key)
    group.keys.delete(key)
    if (bucket?.size === 0 || group.keys.size === 0) {
      this.valueMap.delete(exact)
      group.buckets?.delete(exact)
    }
    if (
      group.keys.size &&
      areSameValueZeroEqual(group.representativeKey, key)
    ) {
      // Advancing one iterator skips each removed Map slot at most once.
      const [nextKey, nextValue] = (group.nextRepresentative ??=
        group.keys.entries()).next().value as [TKey, any]
      group.representativeKey = nextKey
      group.value = nextValue
    }
  }

  update(key: TKey, oldItem: any, newItem: any): void {
    const oldValue = this.evaluateIndexExpression(oldItem)
    let newValue: unknown
    try {
      newValue = this.evaluateAddedValue(key, newItem)
    } catch (error) {
      // Direct updates retain their remove-then-add failure behavior. A failed
      // publication preparation discards this change with the private draft.
      this.remove(key, oldItem)
      throw error
    }
    const oldExact = normalizeValue(oldValue)
    const newExact = normalizeValue(newValue)
    // Finish both ordered operations before changing the published buckets.
    for (;;) {
      const version = this.mutationVersion
      const indexed = this.indexedKeys.has(key)
      const oldReference = this.valueMap.get(oldExact)
      const oldGroup = oldReference && this.groupState(oldReference)
      const matchesOldValue = oldGroup?.buckets
        ? oldGroup.buckets.get(oldExact)!.has(key)
        : oldGroup?.keys.has(key)
      if (indexed && !matchesOldValue) throw indexOldValueMismatch(key)
      if (areSameValueZeroEqual(oldExact, newExact) && matchesOldValue) {
        // Representatives compare through exact keys. Only Date/number can
        // change relational domain while preserving this exact class.
        if (typeof oldValue === typeof newValue) return
        this.removeRangeValue(oldValue)
        this.addRangeValue(newValue)
        this.mutationVersion++
        return
      }
      const removesGroup = oldGroup?.keys.size === 1 && matchesOldValue
      const tree =
        removesGroup || !this.valueMap.has(newExact)
          ? this.orderedEntries.fork()
          : this.orderedEntries
      if (removesGroup) tree.delete(oldGroup)
      const install = this.prepareBucketInsert(tree, key, newValue, newExact)
      if (version !== this.mutationVersion) continue
      this.removeFromBucket(key, oldExact)
      if (indexed) this.removeRangeValue(oldValue)
      install()
      this.orderedEntries = tree
      this.addRangeValue(newValue)
      this.indexedKeys.add(key)
      this.mutationVersion++
      return
    }
  }

  build(entries: Iterable<[TKey, any]>): void {
    this.clear()
    for (const [key, item] of entries) this.add(key, item)
  }

  clear(): void {
    this.mutationVersion++
    this.orderedEntries.clear()
    this.valueMap.clear()
    this.indexedKeys.clear()
    this.draftGroups?.clear()
    this.clearRangeValues()
  }

  lookup(operation: IndexOperation, value: any): Set<TKey> {
    const result = this.lookupSupportedOperation(operation, value)
    if (result !== undefined) return result
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Operation ${operation} not supported by BTreeIndex`
        : codedMessage(101, { operation }),
    )
  }

  get keyCount(): number {
    return this.indexedKeys.size
  }

  equalityLookup(value: any): Set<TKey> {
    return new Set(this.exactBucketKeys(value))
  }

  protected exactBucketKeys(value: any): Iterable<TKey> | undefined {
    return this.getExactBucket(value)?.keys()
  }

  [readExactBucket](value: unknown): KeyBucket<TKey> | undefined {
    const constructorIdentity: unknown = this.constructor
    if (
      constructorIdentity === BTreeIndex &&
      this.lookup === builtInLookup &&
      this.equalityLookup === builtInEqualityLookup
    ) {
      return this.getExactBucket(value)
    }
    return undefined
  }

  private getExactBucket(value: unknown): KeyBucket<TKey> | undefined {
    const exact = normalizeValue(value)
    const reference = this.valueMap.get(exact)
    const group = reference && this.groupState(reference)
    return group?.buckets ? group.buckets.get(exact)! : group?.keys
  }

  rangeQuery(options: RangeQueryOptions = {}): Set<TKey> {
    const result = new Set<TKey>()
    if (this.orderedEntries.size === 0) return result
    const { from, to, fromInclusive = true, toInclusive = true } = options
    const low =
      'from' in options ? { value: from } : this.orderedEntries.minKey()!
    const high = 'to' in options ? { value: to } : this.orderedEntries.maxKey()!
    this.orderedEntries.forRange(
      low,
      high,
      !('to' in options) || toInclusive,
      (sortKey, group) => {
        if (
          'from' in options &&
          !fromInclusive &&
          this.compareFn(sortKey.value, from) === 0
        )
          return
        for (const key of this.groupState(group).keys.keys()) result.add(key)
      },
    )
    return result
  }

  private takeInternal(
    n: number,
    from: SortKey | undefined,
    filterFn: ((key: TKey) => boolean) | undefined,
    reversed: boolean,
  ): Array<TKey> {
    const result: Array<TKey> = []
    let pair = reversed
      ? this.orderedEntries.nextLowerPair(from)
      : this.orderedEntries.nextHigherPair(from)
    while (pair && result.length < n) {
      for (const key of [...this.groupState(pair[1]).keys.keys()].sort(
        reversed ? compareKeysReversed : compareKeys,
      )) {
        if (filterFn?.(key) ?? true) result.push(key)
        if (result.length >= n) break
      }
      if (result.length >= n) break
      pair = reversed
        ? this.orderedEntries.nextLowerPair(pair[0])
        : this.orderedEntries.nextHigherPair(pair[0])
    }
    return result
  }

  take(n: number, from: any, filterFn?: (key: TKey) => boolean): Array<TKey> {
    return this.takeInternal(n, { value: from }, filterFn, false)
  }

  takeFromStart(n: number, filterFn?: (key: TKey) => boolean): Array<TKey> {
    return this.takeInternal(n, undefined, filterFn, false)
  }

  takeReversed(
    n: number,
    from: any,
    filterFn?: (key: TKey) => boolean,
  ): Array<TKey> {
    return this.takeInternal(n, { value: from }, filterFn, true)
  }

  takeReversedFromEnd(
    n: number,
    filterFn?: (key: TKey) => boolean,
  ): Array<TKey> {
    return this.takeInternal(n, undefined, filterFn, true)
  }
}

builtInIndexResolverNames.set(BTreeIndex, 'BTreeIndex')

const builtInLookup = BTreeIndex.prototype.lookup
const builtInEqualityLookup = BTreeIndex.prototype.equalityLookup
