import { output, serializeValue } from '@tanstack/db-ivm'
import { getOrCreate } from '../../utils/get-or-create.js'
import { createCollection } from '../../collection/index.js'
import {
  INCLUDES_ROUTING,
  transformPublicContainers,
} from '../compiler/route-metadata.js'
import { codedMessage, devBuild } from '../../error-message.js'
import { BUCKET_FACADE_REF } from './materialized-pipeline.js'
import type { Collection } from '../../collection/index.js'
import type { SyncConfig } from '../../types.js'
import type { PublicationDeferral } from '../../collection/changes.js'
import type {
  BucketFacadeCompilation,
  BucketFacadeRef,
  BucketRow,
  ValueResolver,
} from './materialized-pipeline.js'

const PRIVATE_RESULT_KEYS = new Set<PropertyKey>([INCLUDES_ROUTING])

type FacadeSync = Parameters<SyncConfig<any>[`sync`]>[0]

type PendingRow = {
  deletes: number
  inserts: number
  value: BucketRow
}

type FacadeEntry = {
  collection: Collection<any, any, any>
  /** Cleans up the facade; holders cannot, because its live query owns it. */
  dispose: () => Promise<void>
  sync: FacadeSync | undefined
  order: WeakMap<object, string>
}

type SnapshotRow = {
  key: string | number
  value: object
  order: string | undefined
}

type FacadeSnapshot = {
  addedActive: Array<[edgeId: string, bucketKey: string]>
  removedActive: Array<[edgeId: string, bucketKey: string]>
  createdEntries: Array<[edgeId: string, bucketKey: string, entry: FacadeEntry]>
  retiredEntries: Array<[edgeId: string, bucketKey: string, entry: FacadeEntry]>
  rows: Map<FacadeEntry, Array<SnapshotRow>>
  /** Keys the flush wrote to each facade, including writes a facade holds. */
  written: Map<FacadeEntry, Set<string | number>>
}

const NO_FACADE_CHANGES: FacadePublication = {
  prepare: () => {},
  publish: () => {},
  rollback: () => {},
}

export type FacadePublication = {
  prepare: () => void
  publish: () => void
  rollback: () => void
}

/**
 * The only stateful boundary outside the materialization graph. It turns inert
 * bucket references into stable public Collection facades and applies the
 * graph's canonical bucket-row deltas to those facades.
 */
export class BucketFacadeAdapter {
  private pending = new Map<string, Map<string, Map<string, PendingRow>>>()
  private pendingActivity = new Map<string, Map<string, number>>()
  private readonly activeBuckets = new Map<string, Set<string>>()
  private readonly entries = new Map<string, Map<string, FacadeEntry>>()
  private readonly retiredEntries = new Map<string, Map<string, FacadeEntry>>()
  private resolvedValues = new WeakMap<
    ValueResolver,
    WeakMap<object, unknown>
  >()
  private cleanedUp = false
  private activeSnapshot: FacadeSnapshot | undefined

  constructor(
    private readonly parentId: string,
    private readonly compilations: Array<BucketFacadeCompilation>,
    onMessages: (count: number) => void,
    private readonly resolveRoot: ValueResolver,
  ) {
    for (const compilation of compilations) {
      compilation.rows.pipe(
        output((data) => {
          const messages = data.getInner()
          onMessages(messages.length)
          for (const [[bucketKey, row], multiplicity] of messages) {
            this.accumulate(compilation.edgeId, bucketKey, row, multiplicity)
          }
        }),
      )
      compilation.activeBuckets.pipe(
        output((data) => {
          const messages = data.getInner()
          onMessages(messages.length)
          for (const [[bucketKey], multiplicity] of messages) {
            this.accumulateActivity(compilation.edgeId, bucketKey, multiplicity)
          }
        }),
      )
    }
  }

  hasPendingChanges(): boolean {
    return this.pending.size > 0 || this.pendingActivity.size > 0
  }

  flush(): FacadePublication {
    if (!this.hasPendingChanges()) return NO_FACADE_CHANGES
    const snapshot = this.snapshot()
    this.activeSnapshot = snapshot
    const publications: Array<PublicationDeferral> = []
    const newBaselines: Array<FacadeEntry> = []

    // Compilations are child-first, so nested facade references resolve before
    // their containing rows are written to the next facade.
    try {
      for (const compilation of this.compilations) {
        const activity = this.pendingActivity.get(compilation.edgeId)
        const active = this.getActiveBuckets(compilation.edgeId)
        for (const [bucketKey, multiplicity] of activity ?? []) {
          if (multiplicity > 0 && !active.has(bucketKey)) {
            active.add(bucketKey)
            snapshot.addedActive.push([compilation.edgeId, bucketKey])
            newBaselines.push(this.getEntry(compilation.edgeId, bucketKey))
          }
        }

        const buckets = this.pending.get(compilation.edgeId)
        for (const [bucketKey, changes] of buckets ?? []) {
          const existing = this.entries.get(compilation.edgeId)?.get(bucketKey)
          if (!active.has(bucketKey) && !existing) continue
          const entry = this.getEntry(compilation.edgeId, bucketKey)
          const sync = entry.sync
          if (!sync || changes.size === 0) continue

          for (const change of changes.values()) {
            this.prepareChange(entry, change, compilation.resolve)
          }
          // Snapshot only a written facade and defer its events before its
          // first write. Projected rows include held and still-open writes.
          if (!snapshot.rows.has(entry)) {
            snapshot.rows.set(
              entry,
              [...entry.collection._state.acceptedSyncedEntries()].map(
                ([key, value]) => ({
                  key,
                  value,
                  order: entry.order.get(value),
                }),
              ),
            )
            snapshot.written.set(entry, new Set())
            publications.push(entry.collection._deferPublication())
          }
          for (const {
            value: [key],
          } of changes.values())
            snapshot.written.get(entry)!.add(key as string | number)
          sync.begin()
          for (const change of changes.values()) {
            this.applyChange(
              entry,
              sync,
              change,
              compilation.hasOrderBy,
              compilation.resolve,
            )
          }
          sync.commit()
        }
        for (const [bucketKey, multiplicity] of activity ?? []) {
          if (multiplicity >= 0) continue
          if (active.delete(bucketKey)) {
            snapshot.removedActive.push([compilation.edgeId, bucketKey])
          }
          this.retireEntry(compilation.edgeId, bucketKey)
        }
      }
    } catch (error) {
      this.activeSnapshot = undefined
      this.abort(snapshot, publications)
      throw error
    }
    // A failed root commit keeps the builder's pending root rows, so keep the
    // facade rows they refer to: a rollback puts them back for the next flush.
    const pending = this.pending
    const pendingActivity = this.pendingActivity
    this.pending = new Map()
    this.pendingActivity = new Map()

    let closed = false
    let prepared = false
    const prepare = () => {
      if (closed || prepared) return
      prepared = true
      for (const entry of newBaselines) entry.sync?.markReady()
    }
    return {
      prepare,
      publish: () => {
        if (closed) return
        prepare()
        closed = true
        this.activeSnapshot = undefined
        // A throwing subscriber of one facade must not hold back the others.
        let publicationError: { error: unknown } | undefined
        for (const publication of publications) {
          try {
            publication.publish()
          } catch (error) {
            publicationError ??= { error }
          }
        }
        // Drop only the adapter's strong reference. External holders keep an
        // empty, ready facade; a later active interval receives a new one.
        this.retiredEntries.clear()
        if (publicationError) throw publicationError.error
      },
      rollback: () => {
        if (closed || this.cleanedUp) return
        closed = true
        this.activeSnapshot = undefined
        this.abort(snapshot, publications)
        // The flush runs inside the graph run, so no graph output can reach
        // the adapter before its rollback. Restoring the consumed deltas over
        // new ones would lose them, so keep the new ones and fail instead.
        if (this.hasPendingChanges()) {
          throw new Error(
            devBuild() && process.env.NODE_ENV !== `production`
              ? `Bucket facade received graph output between a flush and its rollback`
              : codedMessage(235),
          )
        }
        this.pending = pending
        this.pendingActivity = pendingActivity
      },
    }
  }

  resolve<T>(value: T): T {
    return this.resolveValue(value, this.resolveRoot) as T
  }

  cleanup(): void {
    this.cleanedUp = true
    for (const entries of [this.entries, this.retiredEntries]) {
      for (const byBucket of entries.values())
        for (const entry of byBucket.values()) void entry.dispose()
      entries.clear()
    }
    this.pending.clear()
    this.pendingActivity.clear()
    this.activeBuckets.clear()
  }

  private accumulate(
    edgeId: string,
    bucketKey: string,
    row: BucketRow,
    multiplicity: number,
  ): void {
    const buckets = getOrCreate(this.pending, edgeId, () => new Map())
    const rows = getOrCreate(buckets, bucketKey, () => new Map())

    const [publicKey] = row
    const key = serializeValue(publicKey)
    const change = rows.get(key) ?? {
      deletes: 0,
      inserts: 0,
      value: row,
    }
    if (multiplicity < 0) {
      change.deletes += -multiplicity
    } else if (multiplicity > 0) {
      change.inserts += multiplicity
      change.value = row
    }
    rows.set(key, change)
  }

  private snapshot(): FacadeSnapshot {
    return {
      addedActive: [],
      removedActive: [],
      createdEntries: [],
      retiredEntries: [],
      rows: new Map(),
      written: new Map(),
    }
  }

  /** Restore the facades, then discard their events even if restore throws. */
  private abort(
    snapshot: FacadeSnapshot,
    publications: Array<PublicationDeferral>,
  ): void {
    try {
      this.restore(snapshot)
    } finally {
      this.retiredEntries.clear()
      for (const publication of publications) publication.discard()
    }
  }

  private restore(snapshot: FacadeSnapshot): void {
    const createdSet = new Set(
      snapshot.createdEntries.map(([, , entry]) => entry),
    )

    for (const [entry, rows] of snapshot.rows) {
      if (createdSet.has(entry)) continue
      const sync = entry.sync
      if (!sync) continue
      const before = new Map(rows.map((row) => [row.key, row]))
      // A failed write or commit can leave the facade's sync transaction
      // open with staged writes. Restore into it and commit it, so its
      // writes cannot reappear in the projected synced rows later.
      if (!entry.collection._state.hasOpenSyncTransaction()) sync.begin()
      // Undo only the keys the flush wrote, held writes included; a row it did
      // not touch is still the one the facade showed before the flush.
      for (const key of snapshot.written.get(entry)!) {
        const row = before.get(key)
        if (!row) {
          // A key that netted to no change has no row to remove.
          if (entry.collection._state.getAcceptedSyncedRow(key) !== undefined)
            sync.write({ type: `delete`, key })
          continue
        }
        if (row.order !== undefined) entry.order.set(row.value, row.order)
        sync.write({
          type:
            entry.collection._state.getAcceptedSyncedRow(key) === undefined
              ? `insert`
              : `update`,
          value: row.value,
        })
      }
      sync.commit()
    }

    // Undo only the active-bucket and entry mutations performed during this flush.
    for (const [edgeId, bucketKey] of snapshot.addedActive) {
      this.activeBuckets.get(edgeId)?.delete(bucketKey)
    }
    for (const [edgeId, bucketKey] of snapshot.removedActive) {
      this.getActiveBuckets(edgeId).add(bucketKey)
    }
    for (const [edgeId, bucketKey, entry] of snapshot.createdEntries) {
      const byBucket = this.entries.get(edgeId)
      if (byBucket?.get(bucketKey) === entry) {
        byBucket.delete(bucketKey)
        if (byBucket.size === 0) this.entries.delete(edgeId)
      }
      void entry.dispose()
    }
    for (const [edgeId, bucketKey, entry] of snapshot.retiredEntries) {
      if (createdSet.has(entry)) continue
      getOrCreate(this.entries, edgeId, () => new Map()).set(bucketKey, entry)
    }
    this.resolvedValues = new WeakMap()
  }

  private accumulateActivity(
    edgeId: string,
    bucketKey: string,
    multiplicity: number,
  ): void {
    const activity = getOrCreate(this.pendingActivity, edgeId, () => new Map())
    activity.set(bucketKey, (activity.get(bucketKey) ?? 0) + multiplicity)
  }

  private getActiveBuckets(edgeId: string): Set<string> {
    return getOrCreate(this.activeBuckets, edgeId, () => new Set())
  }

  private retireEntry(edgeId: string, bucketKey: string): void {
    const byBucket = this.entries.get(edgeId)
    const entry = byBucket?.get(bucketKey)
    if (!entry) return
    // The graph retracts every row it sent before it retires a bucket, and
    // the projected synced rows include that retraction even while a
    // persisting transaction holds it. A row left there is a contradictory
    // graph signal.
    if (!entry.collection._state.acceptedSyncedEntries().next().done) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Bucket facade retired with rows the graph did not retract`
          : codedMessage(240),
      )
    }

    // The facade can still show rows the graph never sent, such as an
    // optimistic row or a held sync commit. It has no synced row to retract,
    // so those rows leave when their transactions settle.
    byBucket!.delete(bucketKey)
    if (byBucket!.size === 0) this.entries.delete(edgeId)
    this.activeSnapshot?.retiredEntries.push([edgeId, bucketKey, entry])
    const retired = getOrCreate(this.retiredEntries, edgeId, () => new Map())
    retired.set(bucketKey, entry)
  }

  private getEntry(edgeId: string, bucketKey: string): FacadeEntry {
    const byBucket = getOrCreate(this.entries, edgeId, () => new Map())
    const existing = byBucket.get(bucketKey)
    if (existing) return existing

    const order = new WeakMap<object, string>()
    let sync: FacadeSync | undefined
    const collection = createCollection<any, string | number>({
      id: `__bucket-facade:${this.parentId}:${edgeId}:${bucketKey}`,
      getKey: (row) => {
        // Every stored row carries its key, so a copy that core makes for an
        // update keeps it.
        const key = row?.$key
        if (typeof key !== `string` && typeof key !== `number`) {
          throw new Error(
            devBuild() && process.env.NODE_ENV !== `production`
              ? `Bucket facade row has no public key`
              : codedMessage(146),
          )
        }
        return key
      },
      compare: (left, right) => {
        const leftOrder = order.get(left)
        const rightOrder = order.get(right)
        if (leftOrder === rightOrder) return 0
        if (leftOrder === undefined) return 1
        if (rightOrder === undefined) return -1
        return leftOrder < rightOrder ? -1 : 1
      },
      sync: {
        rowUpdateMode: `full`,
        sync: (methods) => {
          sync = methods
          return () => {
            sync = undefined
          }
        },
      },
      startSync: true,
      gcTime: 0,
    })
    // The adapter retires its facades itself, even while readers subscribe.
    const dispose = () => collection._lifecycle.cleanup()
    // Other parent rows can share this facade, so a holder must not end it.
    collection.cleanup = () =>
      Promise.reject(
        new Error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `A live query's child collection cannot be cleaned up directly. Clean up the live query instead.`
            : codedMessage(241),
        ),
      )
    const entry: FacadeEntry = {
      collection,
      dispose,
      get sync() {
        return sync
      },
      order,
    }
    byBucket.set(bucketKey, entry)
    this.activeSnapshot?.createdEntries.push([edgeId, bucketKey, entry])
    return entry
  }

  private applyChange(
    entry: FacadeEntry,
    sync: FacadeSync,
    change: PendingRow,
    hasOrderBy: boolean,
    resolve?: ValueResolver,
  ): void {
    const [publicKey, value, nextOrder] = change.value
    const key = publicKey as string | number
    if (change.deletes > change.inserts) {
      sync.write({ type: `delete`, key })
      return
    }
    const accepted = entry.collection._state.getAcceptedSyncedRow(key)
    const present = accepted !== undefined
    // A key that nets to no change while absent gets no write.
    if (change.inserts === change.deletes && !present) return
    const orderChanged = present && entry.order.get(accepted) !== nextOrder
    const row = { ...(this.resolveValue(value, resolve) as object), $key: key }
    if (nextOrder !== undefined) entry.order.set(row, nextOrder)
    sync.write({ type: present ? `update` : `insert`, value: row })
    if (hasOrderBy && orderChanged) sync.collection._markLayoutChange()
  }

  /** Resolve and validate every public key before opening a sync transaction. */
  private prepareChange(
    entry: FacadeEntry,
    change: PendingRow,
    resolve?: ValueResolver,
  ): void {
    const [publicKey, value] = change.value
    this.resolveValue(value, resolve)
    entry.collection.getKeyFromItem({ $key: publicKey })
  }

  private resolveValue(
    value: unknown,
    resolve: ValueResolver = this.resolveRoot,
  ): unknown {
    if (value === null || typeof value !== `object`)
      return resolve(value, this.resolveFacade)
    // A resolver identifies the include paths; an immutable row identifies
    // the snapshot. Validation, publication and prior-value reads share it.
    const cache = getOrCreate(
      this.resolvedValues,
      resolve,
      () => new WeakMap<object, unknown>(),
    )
    if (cache.has(value)) return cache.get(value)
    const result = resolve(value, this.resolveFacade)
    cache.set(value, result)
    return result
  }

  private readonly resolveFacade = (leaf: unknown): unknown => {
    if (!isBucketFacadeRef(leaf)) return leaf
    const { edgeId, bucketKey } = leaf[BUCKET_FACADE_REF]
    return (
      this.entries.get(edgeId)?.get(bucketKey)?.collection ??
      this.retiredEntries.get(edgeId)?.get(bucketKey)?.collection ??
      this.getEntry(edgeId, bucketKey).collection
    )
  }
}

function isBucketFacadeRef(value: unknown): value is BucketFacadeRef {
  return (
    value !== null && typeof value === `object` && BUCKET_FACADE_REF in value
  )
}

export function resolvePublicValue(
  value: unknown,
  resolveFacade: (value: unknown) => unknown,
): unknown {
  return transformPublicContainers(value, resolveFacade, PRIVATE_RESULT_KEYS)
}
