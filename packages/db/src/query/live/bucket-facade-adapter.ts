import { output, serializeValue } from '@tanstack/db-ivm'
import { getOrCreate } from '../../utils/get-or-create.js'
import { createCollection } from '../../collection/index.js'
import {
  INCLUDES_ROUTING,
  transformPublicContainers,
} from '../compiler/route-metadata.js'
import { codedMessage, devBuild } from '../../error-message.js'
import { runAllCallbacks } from '../../utils/callbacks.js'
import { withPublicationContext } from '../../scheduler.js'
import { BUCKET_FACADE_REF } from './materialized-pipeline.js'
import { FACADE_INDEX_PREPARATION } from './internal.js'
import type { Collection } from '../../collection/index.js'
import type { SyncConfig } from '../../types.js'
import type { PublicationDeferral } from '../../collection/changes.js'
import type { SyncApplicationPublication } from '../../collection/state.js'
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

type PendingRows = Map<string, Map<string, Map<string, PendingRow>>>
type PendingActivity = Map<string, Map<string, number>>
type FacadeChanges = { rows: PendingRows; activity: PendingActivity }
type FacadeHold = {
  changes: FacadeChanges
  kind: `child-only` | `root`
  resume: () => void
}

function emptyFacadeChanges(): FacadeChanges {
  return { rows: new Map(), activity: new Map() }
}

type FacadeEntry = {
  collection: Collection<any, any, any>
  /** Cleans up the facade; holders cannot, because its live query owns it. */
  dispose: () => Promise<void>
  sync: FacadeSync | undefined
  order: WeakMap<object, string>
}

type QueuedFacadeWrite = {
  entry: FacadeEntry
  edgeId: string
  bucketKey: string
  failure?: { error: unknown }
  retirementPending?: boolean
}

type FacadeSnapshot = {
  activeBuckets: Map<string, Set<string>>
  entries: Map<string, Map<string, FacadeEntry>>
  /** Prior projected rows for the keys the flush writes. */
  rows: Map<FacadeEntry, Map<string | number, object | undefined>>
}

const NO_FACADE_CHANGES: PreparedFacadePublication = {
  prepare: () => {},
  refresh: () => true,
  install: () => {},
  ready: () => {},
  publish: () => {},
  rollback: () => {},
}

export type FacadePublication = Pick<
  SyncApplicationPublication,
  `publish` | `rollback`
> & {
  prepare: () => void
}

type PreparedFacadePublication = FacadePublication & SyncApplicationPublication

/**
 * The only stateful boundary outside the materialization graph. It turns inert
 * bucket references into stable public Collection facades and applies the
 * graph's canonical bucket-row deltas to those facades.
 */
export class BucketFacadeAdapter {
  private pending = emptyFacadeChanges()
  private held?: FacadeHold
  private stagedHold?: FacadeHold
  private readonly queuedFacadeWrites = new Set<QueuedFacadeWrite>()
  private readonly watchedFacades = new Map<FacadeEntry, () => void>()
  private resumeQueued = false
  private readonly activeBuckets = new Map<string, Set<string>>()
  private readonly entries = new Map<string, Map<string, FacadeEntry>>()
  private readonly retiredEntries = new Map<string, Map<string, FacadeEntry>>()
  private resolvedValues = new WeakMap<
    ValueResolver,
    WeakMap<object, unknown>
  >()
  private facadeRows = new WeakMap<
    PendingRow,
    {
      input: BucketRow
      resolved: object
      row: object & { $key: string | number }
    }
  >()
  private cleanedUp = false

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
    return this.pending.rows.size > 0 || this.pending.activity.size > 0
  }

  hasChildOnlyHold(): boolean {
    return this.held?.kind === `child-only`
  }

  /** Child-only output spanning several facade queues has the same cut as root output. */
  handleChildOnlyHold(resume: () => void): FacadeHold | undefined {
    let hold = this.held
    if (!hold) {
      // A standalone write can use one facade's own queue. Pending writes
      // from earlier turns still precede this result.
      let affectedCount = 0
      for (const buckets of this.pending.rows.values())
        affectedCount += buckets.size
      if (
        affectedCount < 2 &&
        !this.hasPendingFacadeWrites() &&
        !this.unavailableFacade(this.pending)
      )
        return
      hold = this.held = {
        changes: emptyFacadeChanges(),
        kind: `child-only`,
        resume,
      }
    }
    this.mergeChanges(hold.changes, this.takePendingChanges(), true)
    if (hold.kind === `root`) {
      // New output can retract the only pending write to a held facade.
      this.queueResume()
    } else this.publishHeldChildOnlyIfReady()
    return hold
  }

  private hasPendingFacadeWrites(): boolean {
    for (const { failure } of this.queuedFacadeWrites) {
      if (!failure) return true
    }
    return false
  }

  private failFacadeWrite(write: QueuedFacadeWrite, error: unknown): void {
    if (this.cleanedUp) return
    write.failure = { error }
    this.queuedFacadeWrites.add(write)
    this.queueResume()
  }

  /** A terminal failure must not carry the failed bucket into another flush. */
  private discardPendingFacade(write: QueuedFacadeWrite): void {
    const { edgeId, bucketKey } = write
    const activity = this.pending.activity.get(edgeId)?.get(bucketKey)
    if (activity !== undefined) write.retirementPending = activity < 0
    for (const changes of [this.pending.rows, this.pending.activity]) {
      const buckets = changes.get(edgeId)
      if (!buckets) continue
      buckets.delete(bucketKey)
      if (buckets.size === 0) changes.delete(edgeId)
    }
  }

  /** Release only older complete child-only output while a root offer waits. */
  publishHeldChildOnlyIfReady(): void {
    const hold = this.held
    if (hold?.kind !== `child-only` || this.updateEligibility(hold)) return
    const publication = this.prepareHeldChanges()
    if (!publication) return
    try {
      publication.install()
    } catch (error) {
      try {
        publication.rollback()
      } catch {
        // Discarding the incomplete publication cannot replace its cause.
      }
      throw error
    }
    withPublicationContext(() =>
      runAllCallbacks([publication.ready, publication.publish]),
    )
  }

  /** An offered root cannot add to already accepted output until core accepts it. */
  offerPendingChanges() {
    const offered = this.takePendingChanges()
    return {
      stage: (
        deferred: boolean,
        resume: () => void,
        canApply?: () => boolean,
      ) => {
        let first =
          !deferred &&
          !this.held &&
          this.applicationBlockers(offered, `root`).size === 0
            ? this.prepareChanges(offered, `root`, canApply)
            : undefined
        return Object.assign(
          (eligible?: () => boolean) => {
            if (!first) return this.prepareHeldChanges(eligible)
            const publication = first
            first = undefined
            return this.stageHeldPublication(this.held!, publication)
          },
          {
            isBlocked: this.heldApplication.isBlocked,
            accept: () => {
              const changes = first
                ? offered
                : (this.held?.changes ?? emptyFacadeChanges())
              if (!first) this.mergeChanges(changes, offered, true)
              this.held = { changes, kind: `root`, resume }
            },
            discard: () => {
              first?.rollback()
              first = undefined
            },
          },
        )
      },
      restore: () => {
        this.mergeChanges(offered, this.takePendingChanges(), false)
        this.pending = offered
      },
    }
  }

  private dependsOnFacadeFailure(
    { entry, edgeId, bucketKey }: QueuedFacadeWrite,
    changes: FacadeChanges,
    kind: FacadeHold[`kind`],
  ): boolean {
    // Root publication includes earlier child-only output. An independent
    // child-only publication uses only the facades it writes or retires.
    return (
      kind === `root` ||
      (this.entries.get(edgeId)?.get(bucketKey) === entry &&
        (changes.rows.get(edgeId)?.has(bucketKey) === true ||
          (changes.activity.get(edgeId)?.get(bucketKey) ?? 0) < 0))
    )
  }

  /** A row write or first activation needs callbacks from the current sync run. */
  private unavailableFacade(changes: FacadeChanges): FacadeEntry | undefined {
    for (const [edgeId, buckets] of changes.rows) {
      for (const bucketKey of buckets.keys()) {
        const entry = this.entries.get(edgeId)?.get(bucketKey)
        if (entry && !entry.sync) return entry
      }
    }
    for (const [edgeId, buckets] of changes.activity) {
      const active = this.activeBuckets.get(edgeId)
      for (const [bucketKey, multiplicity] of buckets) {
        if (multiplicity <= 0 || active?.has(bucketKey)) continue
        const entry = this.entries.get(edgeId)?.get(bucketKey)
        if (entry && !entry.sync) return entry
      }
    }
    return undefined
  }

  private applicationBlockers(
    changes: FacadeChanges,
    kind: FacadeHold[`kind`],
  ): Set<FacadeEntry> {
    const blockers = new Set<FacadeEntry>()
    // A previous child-only result can be committed to a single facade's
    // queue even when the new graph result has no more writes to that facade.
    for (const write of this.queuedFacadeWrites) {
      // A rejected predecessor is eligible to reject the related application.
      if (write.failure) {
        if (!this.dependsOnFacadeFailure(write, changes, kind)) continue
        blockers.clear()
        return blockers
      }
      blockers.add(write.entry)
    }
    const unavailable = this.unavailableFacade(changes)
    if (unavailable) blockers.add(unavailable)
    for (const [edgeId, buckets] of changes.rows) {
      for (const bucket of buckets.keys()) {
        const entry = this.entries.get(edgeId)?.get(bucket)
        if (entry?.collection._state.willDeferSyncApplication())
          blockers.add(entry)
      }
    }
    return blockers
  }

  private updateEligibility({ changes, kind }: FacadeHold): boolean {
    const blockers = this.applicationBlockers(changes, kind)
    for (const [entry, stop] of this.watchedFacades) {
      if (!blockers.has(entry)) {
        stop()
        this.watchedFacades.delete(entry)
      }
    }
    for (const entry of blockers) {
      if (this.watchedFacades.has(entry)) continue
      const stop = entry.collection._state.onSyncApplicationReady(() => {
        this.watchedFacades.delete(entry)
        this.queueResume()
      })
      this.watchedFacades.set(entry, stop)
    }
    return blockers.size > 0
  }

  private queueResume(): void {
    if (!this.held || this.resumeQueued) return
    this.resumeQueued = true
    queueMicrotask(() => {
      this.resumeQueued = false
      const hold = this.held
      if (hold && !this.updateEligibility(hold)) hold.resume()
    })
  }

  private clearHold(): void {
    this.held = undefined
    this.stagedHold = undefined
    for (const stop of this.watchedFacades.values()) stop()
    this.watchedFacades.clear()
  }

  private takePendingChanges(): FacadeChanges {
    const changes = this.pending
    this.pending = emptyFacadeChanges()
    return changes
  }

  private mergeChanges(
    older: FacadeChanges,
    newer: FacadeChanges,
    compact: boolean,
  ): void {
    for (const [edgeId, buckets] of newer.rows) {
      const mergedBuckets = getOrCreate(older.rows, edgeId, () => new Map())
      for (const [bucketKey, rows] of buckets) {
        const merged = getOrCreate(mergedBuckets, bucketKey, () => new Map())
        const entry = this.entries.get(edgeId)?.get(bucketKey)
        for (const [key, change] of rows) {
          const prior = merged.get(key)
          if (prior) {
            prior.deletes += change.deletes
            prior.inserts += change.inserts
            if (change.inserts > 0) prior.value = change.value
          }
          const total = prior ?? change
          // An absent row with zero net weight has no public value or layout
          // to reconcile. Present rows can still owe an update.
          if (
            compact &&
            total.inserts === total.deletes &&
            entry?.collection._state.getAcceptedSyncedRow(total.value[0]) ===
              undefined
          ) {
            merged.delete(key)
          } else if (!prior) {
            merged.set(key, total)
          }
        }
        if (merged.size === 0) mergedBuckets.delete(bucketKey)
      }
      if (mergedBuckets.size === 0) older.rows.delete(edgeId)
    }
    for (const [edgeId, buckets] of newer.activity) {
      const activity = getOrCreate(older.activity, edgeId, () => new Map())
      for (const [key, change] of buckets) {
        const total = (activity.get(key) ?? 0) + change
        if (!compact || total !== 0) {
          activity.set(key, total)
          continue
        }
        activity.delete(key)
        // A private facade can be resolved by an accepted root that moved
        // through this bucket. It was never published, so there is no
        // subscriber-visible retirement to defer until release.
        if (!this.activeBuckets.get(edgeId)?.has(key))
          this.retireEntry(edgeId, key, false)
      }
      if (activity.size === 0) older.activity.delete(edgeId)
    }
  }

  /** Install only complete graph output when the root batch starts to apply. */
  private prepareHeldChanges = (
    canApply?: () => boolean,
  ): PreparedFacadePublication | undefined => {
    const hold = this.held
    if (!hold || this.stagedHold === hold) return
    const publication = this.prepareChanges(hold.changes, hold.kind, canApply)
    if (!publication) {
      this.updateEligibility(hold)
      return
    }
    return this.stageHeldPublication(hold, publication)
  }

  private stageHeldPublication(
    hold: FacadeHold,
    publication: PreparedFacadePublication,
  ) {
    this.stagedHold = hold
    return {
      ...publication,
      install: () => {
        this.clearHold()
        publication.install()
      },
      rollback: () => {
        this.stagedHold = undefined
        try {
          publication.rollback()
        } finally {
          if (this.held === hold) this.updateEligibility(hold)
        }
      },
    }
  }

  private readonly heldApplication = Object.assign(this.prepareHeldChanges, {
    isBlocked: () => {
      const hold = this.held
      return hold !== undefined && this.updateEligibility(hold)
    },
  })

  private prepareChanges(
    changes: FacadeChanges,
    kind: FacadeHold[`kind`],
    canApply?: () => boolean,
  ): PreparedFacadePublication | undefined {
    const pending = this.pending
    this.pending = changes
    let publication: PreparedFacadePublication | undefined
    try {
      publication = this.flush(true, kind)
      publication?.prepare()
      if (publication && canApply && !canApply()) {
        publication.rollback()
        return
      }
      if (!publication) return
      const staged = publication
      return {
        ...staged,
        rollback: () => {
          const newer = this.pending
          this.pending = emptyFacadeChanges()
          try {
            staged.rollback()
          } finally {
            if (!this.cleanedUp) this.pending = newer
          }
        },
      }
    } catch (error) {
      try {
        publication?.rollback()
      } catch {
        // A rollback fault does not replace the preparation failure.
      }
      throw error
    } finally {
      if (!this.cleanedUp) this.pending = pending
    }
  }

  flush(
    atomic: true,
    kind: FacadeHold[`kind`],
  ): PreparedFacadePublication | undefined
  flush(): FacadePublication
  flush(
    atomic?: true,
    kind: FacadeHold[`kind`] = `child-only`,
  ): PreparedFacadePublication | FacadePublication | undefined {
    const childOnlyHold =
      atomic && kind === `child-only` ? this.held : undefined
    for (const write of this.queuedFacadeWrites) {
      if (
        write.failure &&
        this.dependsOnFacadeFailure(write, this.pending, kind)
      ) {
        if (!atomic) this.discardPendingFacade(write)
        if (childOnlyHold) this.clearHold()
        throw write.failure.error
      }
    }
    if (!this.hasPendingChanges()) return NO_FACADE_CHANGES
    if (this.unavailableFacade(this.pending))
      return atomic ? undefined : NO_FACADE_CHANGES
    const snapshot = this.snapshot()
    const publications: Array<PublicationDeferral> = []
    const staged: Array<{
      entry: FacadeEntry
      edgeId: string
      bucketKey: string
      write: ReturnType<Collection[`_state`][`stageRelatedSyncApplication`]>
    }> = []
    const newBaselines: Array<FacadeEntry> = []
    const crashNotifications: Array<() => void> = []
    const closeCrashDeferrals: Array<() => void> = []
    const notifyCrashes = () => {
      for (const close of closeCrashDeferrals) close()
      runAllCallbacks(crashNotifications)
    }
    const abort = () => {
      runAllCallbacks([
        ...staged.map(
          ({ write }) =>
            () =>
              write.discard(),
        ),
        () => {
          if (!this.cleanedUp) this.abort(snapshot, publications)
        },
        notifyCrashes,
      ])
      return this.cleanedUp
    }
    const refreshWrite = ({
      entry,
      edgeId,
      bucketKey,
      write,
    }: (typeof staged)[number]) => {
      try {
        return write.refresh()
      } catch (error) {
        if (this.cleanedUp) return false
        // Retire only this failed child-only hold. A reentrant root offer
        // may already have accepted a new hold that depends on this facade.
        if (childOnlyHold && this.held === childOnlyHold) this.clearHold()
        this.failFacadeWrite({ entry, edgeId, bucketKey }, error)
        entry.collection._lifecycle.crash(error)
        throw error
      }
    }
    const refresh = () => {
      do {
        if (!staged.every(refreshWrite)) return false
      } while (!staged.every(({ write }) => write.isCurrent()))
      // A later index can commit an already-authored mutation on an earlier
      // facade without changing that facade's prepared rows or indexes.
      return staged.every(
        ({ entry }) => !entry.collection._state.willDeferSyncApplication(),
      )
    }

    // Compilations are child-first, so nested facade references resolve before
    // their containing rows are written to the next facade.
    let blocked = false
    try {
      apply: for (const compilation of this.compilations) {
        const activity = this.pending.activity.get(compilation.edgeId)
        const active = this.getActiveBuckets(compilation.edgeId)
        for (const [bucketKey, multiplicity] of activity ?? []) {
          if (multiplicity > 0 && !active.has(bucketKey)) {
            active.add(bucketKey)
            newBaselines.push(this.getEntry(compilation.edgeId, bucketKey))
          }
        }

        const buckets = this.pending.rows.get(compilation.edgeId)
        for (const [bucketKey, changes] of buckets ?? []) {
          const existing = this.entries.get(compilation.edgeId)?.get(bucketKey)
          if (!active.has(bucketKey) && !existing) continue
          const entry = this.getEntry(compilation.edgeId, bucketKey)
          const sync = entry.sync
          if (changes.size === 0) continue
          if (
            !sync ||
            (atomic && entry.collection._state.willDeferSyncApplication())
          ) {
            blocked = true
            break apply
          }

          for (const change of changes.values()) {
            this.prepareChange(entry, change, compilation.resolve)
          }
          // Keep prior rows only for written keys. Projected rows include
          // held and still-open writes, as rollback must restore both.
          closeCrashDeferrals.push(
            entry.collection._lifecycle.deferCrashNotifications(
              crashNotifications,
            ),
          )
          if (!atomic) {
            const priorRows = new Map<string | number, object | undefined>()
            snapshot.rows.set(entry, priorRows)
            publications.push(entry.collection._deferPublication())
            for (const {
              value: [publicKey],
            } of changes.values()) {
              const key = publicKey as string | number
              priorRows.set(
                key,
                entry.collection._state.getAcceptedSyncedRow(key),
              )
            }
          }
          const publication = atomic
            ? undefined
            : entry.collection._sync.createPublicationIdentity({
                // A standalone facade's comparator reads its internal order
                // keys. Use ordinary sync application for immediate writes
                // that still have no indexes when core applies them.
                stage: (deferred) => () =>
                  deferred || entry.collection.indexes.size > 0
                    ? NO_FACADE_CHANGES
                    : undefined,
              })
          sync.begin(publication ? { publication } : undefined)
          for (const change of changes.values()) {
            this.applyChange(
              entry,
              sync,
              change,
              compilation.hasOrderBy,
              compilation.resolve,
            )
          }
          if (atomic) {
            const write = entry.collection._state.stageRelatedSyncApplication(
              sync.commit,
              changes.values().next().value!,
            )
            const participant = {
              entry,
              edgeId: compilation.edgeId,
              bucketKey,
              write,
            }
            staged.push(participant)
            blocked = !refreshWrite(participant)
            if (blocked) break apply
            continue
          }
          let applied: ReturnType<FacadeSync[`commit`]>
          try {
            applied = sync.commit()
          } catch (error) {
            if (
              !this.cleanedUp &&
              entry.collection.status === `crashed` &&
              Object.is(entry.collection._lifecycle.getSyncError(), error)
            ) {
              // This sync run cannot apply these deltas. Keep the cause for
              // dependent output and leave retryable deltas pending.
              const write = { entry, edgeId: compilation.edgeId, bucketKey }
              this.discardPendingFacade(write)
              this.failFacadeWrite(write, error)
            }
            throw error
          }
          if (this.cleanedUp) return NO_FACADE_CHANGES
          if (applied !== true) {
            const write: QueuedFacadeWrite = {
              entry,
              edgeId: compilation.edgeId,
              bucketKey,
            }
            this.queuedFacadeWrites.add(write)
            void applied.then(
              () => {
                if (this.queuedFacadeWrites.delete(write)) this.queueResume()
              },
              (error: unknown) => this.failFacadeWrite(write, error),
            )
          }
        }
        for (const [bucketKey, multiplicity] of activity ?? []) {
          if (multiplicity > 0 || (multiplicity === 0 && active.has(bucketKey)))
            continue
          active.delete(bucketKey)
          this.retireEntry(compilation.edgeId, bucketKey)
        }
      }
      blocked ||= atomic === true && !refresh()
    } catch (error) {
      try {
        abort()
      } catch {
        // The originating facade and its failure still own the crash cause.
      }
      throw error
    }
    if (blocked) {
      abort()
      return atomic ? undefined : NO_FACADE_CHANGES
    }
    // A failed root commit keeps the builder's pending root rows, so keep the
    // facade rows they refer to: a rollback puts them back for the next flush.
    const pending = this.takePendingChanges()

    // Restoration can throw and enter the outer rollback catch again.
    let rolledBack = false
    let prepared = false
    const prepare = () => {
      if (prepared) return
      prepared = true
      if (newBaselines.length > 0)
        runAllCallbacks(
          newBaselines.map((entry) => () => entry.sync?.markReady()),
        )
    }
    const publication: FacadePublication = {
      prepare: atomic ? () => {} : prepare,
      publish: () => {
        // Failed row writes cannot apply, but their route departure can join
        // the next independent publication. A private return keeps the interval.
        for (const write of this.queuedFacadeWrites) {
          if (!write.retirementPending) continue
          write.retirementPending = false
          const { edgeId, bucketKey, entry } = write
          if (
            (pending.activity.get(edgeId)?.get(bucketKey) ?? 0) > 0 ||
            this.entries.get(edgeId)?.get(bucketKey) !== entry
          )
            continue
          this.activeBuckets.get(edgeId)!.delete(bucketKey)
          this.retireEntry(edgeId, bucketKey)
        }
        // Once installed, finish readiness and delivery even if a peer throws.
        try {
          runAllCallbacks([
            prepare,
            notifyCrashes,
            ...publications.map(({ publish }) => publish),
          ])
        } finally {
          // External holders keep an empty, ready facade. A later active
          // interval receives a new one.
          this.retiredEntries.clear()
        }
      },
      rollback: () => {
        if (rolledBack) return
        rolledBack = true
        if (this.cleanedUp) {
          notifyCrashes()
          return
        }
        if (abort()) return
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
      },
    }
    if (!atomic) return publication
    return {
      ...publication,
      refresh,
      ready: prepare,
      install: () => {
        for (const { entry, write } of staged) {
          publications.push(entry.collection._deferPublication())
          write.install()
        }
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
    this.pending.rows.clear()
    this.pending.activity.clear()
    this.queuedFacadeWrites.clear()
    this.clearHold()
    this.activeBuckets.clear()
  }

  private accumulate(
    edgeId: string,
    bucketKey: string,
    row: BucketRow,
    multiplicity: number,
  ): void {
    const buckets = getOrCreate(this.pending.rows, edgeId, () => new Map())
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
      activeBuckets: new Map(
        [...this.activeBuckets].map(([edgeId, buckets]) => [
          edgeId,
          new Set(buckets),
        ]),
      ),
      entries: new Map(
        [...this.entries].map(([edgeId, byBucket]) => [
          edgeId,
          new Map(byBucket),
        ]),
      ),
      rows: new Map(),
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
    const previousEntries = new Set(
      [...snapshot.entries.values()].flatMap((byBucket) => [
        ...byBucket.values(),
      ]),
    )
    const currentEntries = new Set(
      [...this.entries.values()].flatMap((byBucket) => [...byBucket.values()]),
    )

    try {
      runAllCallbacks(
        [...snapshot.rows].map(([entry, rows]) => () => {
          if (previousEntries.has(entry)) this.restoreRows(entry, rows)
        }),
      )
    } finally {
      // An index can end the sync run during a restoring write. Cleanup
      // already released its facades, so only a live adapter adopts the maps.
      if (!this.cleanedUp) {
        this.entries.clear()
        for (const [edgeId, byBucket] of snapshot.entries)
          this.entries.set(edgeId, byBucket)
        this.activeBuckets.clear()
        for (const [edgeId, buckets] of snapshot.activeBuckets)
          this.activeBuckets.set(edgeId, buckets)
        this.resolvedValues = new WeakMap()

        for (const entry of currentEntries) {
          if (!previousEntries.has(entry)) void entry.dispose()
        }
      }
    }
  }

  private restoreRows(
    entry: FacadeEntry,
    rows: ReadonlyMap<string | number, object | undefined>,
  ): void {
    const sync = entry.sync
    if (!sync) return
    // Order is already keyed by the saved row object in this entry's WeakMap.
    // Restore into any open transaction so its staged writes cannot reappear.
    if (!entry.collection._state.hasOpenSyncTransaction()) sync.begin()
    for (const [key, row] of rows) {
      const current = entry.collection._state.getAcceptedSyncedRow(key)
      if (current === row) continue
      const present = current !== undefined
      if (!row) {
        if (present) sync.write({ type: `delete`, key })
        continue
      }
      sync.write({ type: present ? `update` : `insert`, value: row })
    }
    sync.commit()
  }

  private accumulateActivity(
    edgeId: string,
    bucketKey: string,
    multiplicity: number,
  ): void {
    const activity = getOrCreate(this.pending.activity, edgeId, () => new Map())
    activity.set(bucketKey, (activity.get(bucketKey) ?? 0) + multiplicity)
  }

  private getActiveBuckets(edgeId: string): Set<string> {
    return getOrCreate(this.activeBuckets, edgeId, () => new Set())
  }

  private retireEntry(
    edgeId: string,
    bucketKey: string,
    retainForPublication = true,
  ): void {
    const byBucket = this.entries.get(edgeId)
    const entry = byBucket?.get(bucketKey)
    if (!entry) return
    // The graph retracts every row it sent before it retires a bucket, and
    // the projected synced rows include that retraction even while a
    // persisting transaction holds it. A row left there is a contradictory
    // graph signal.
    // A crashed facade can retain the row whose retraction failed. Its next
    // public interval must still retire rather than reuse that stale Collection.
    if (
      entry.collection.status !== `crashed` &&
      !entry.collection._state.acceptedSyncedEntries().next().done
    ) {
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
    if (retainForPublication) {
      const retired = getOrCreate(this.retiredEntries, edgeId, () => new Map())
      retired.set(bucketKey, entry)
    } else {
      void entry.dispose()
    }
  }

  private getEntry(edgeId: string, bucketKey: string): FacadeEntry {
    const byBucket = getOrCreate(this.entries, edgeId, () => new Map())
    const existing = byBucket.get(bucketKey)
    if (existing) return existing

    const order = new WeakMap<object, string>()
    let sync: FacadeSync | undefined
    let syncCallbackEpoch: number | undefined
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
          const rebound = syncCallbackEpoch !== undefined
          sync = methods
          syncCallbackEpoch = methods.collection._sync.getSyncCallbackEpoch()
          if (rebound) this.queueResume()
          return () => {
            sync = undefined
          }
        },
      },
      startSync: true,
      gcTime: 0,
      utils: { [FACADE_INDEX_PREPARATION]: true },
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
        return syncCallbackEpoch === collection._sync.getSyncCallbackEpoch()
          ? sync
          : undefined
      },
      order,
    }
    byBucket.set(bucketKey, entry)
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
    const resolved = this.resolveValue(value, resolve) as object
    let authored = this.facadeRows.get(change)
    if (authored?.input !== change.value || authored.resolved !== resolved) {
      authored = {
        input: change.value,
        resolved,
        row: { ...resolved, $key: key },
      }
      this.facadeRows.set(change, authored)
    }
    const { row } = authored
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
