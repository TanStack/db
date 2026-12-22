import { NegativeActiveSubscribersError } from '../errors'
import { recordPublicationError, withPublicationContext } from '../scheduler.js'
import { runAllCallbacks } from '../utils/callbacks.js'
import {
  createSingleRowRefProxy,
  toExpression,
} from '../query/builder/ref-proxy.js'
import { codedMessage, devBuild } from '../error-message.js'
import { getBuilderFromConfig } from '../query/live/collection-registry.js'
import { equalityConjunct, equalityValue } from '../query/equality-conjunct.js'
import { getPropRefPropertyPath } from '../query/ir.js'
import { CollectionSubscription } from './subscription.js'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { ChangeMessage, SubscribeChangesOptions } from '../types'
import type { BasicExpression } from '../query/ir.js'
import type { EqualityValue } from '../query/equality-conjunct.js'
import type { CollectionLifecycleManager } from './lifecycle.js'
import type { CollectionSyncManager } from './sync.js'
import type { CollectionEventsManager } from './events.js'
import type { CollectionImpl } from './index.js'
import type { CollectionStateManager } from './state.js'
import type { WithVirtualProps } from '../virtual-props.js'

export type PublicationDeferral = {
  publish: () => void
  discard: () => void
}

type EqualityRouteGroup = {
  path: Array<string>
  buckets: Map<EqualityValue, Set<CollectionSubscription>>
}

type SubscriptionRouteEntry = {
  pathKey?: string
  value?: EqualityValue
}

function extractLeadingEqualityConjunct(
  expr: BasicExpression<boolean> | undefined,
): ReturnType<typeof equalityConjunct> {
  if (!expr || expr.type !== `func`) return undefined
  if (expr.name === `eq`) {
    const literal =
      expr.args[0]?.type === `val`
        ? expr.args[0].value
        : expr.args[1]?.type === `val`
          ? expr.args[1].value
          : undefined
    const type = typeof literal
    if (type !== `string` && type !== `number` && type !== `boolean`)
      return undefined
    // Strip any explicit source alias using the same property-path rule as
    // single-row predicate compilation (`compileSingleRowRef`).
    return equalityConjunct(expr, (ref) => getPropRefPropertyPath(ref))
  }
  if (expr.name === `and`) {
    for (const arg of expr.args) {
      const found = extractLeadingEqualityConjunct(
        arg as BasicExpression<boolean>,
      )
      if (found) return found
    }
  }
  return undefined
}

// Bucket keys compare as the bucket Map does (SameValueZero), so an update
// whose routed field stays NaN, or moves between -0 and 0, reaches its bucket
// once.
function sameBucketKey(
  a: EqualityValue,
  b: EqualityValue | undefined,
): boolean {
  return a === b || (a !== a && b !== b)
}

function readPlainEqualityKey(
  row: Record<string, unknown>,
  path: Array<string>,
): { safe: true; key: EqualityValue | undefined } | { safe: false } {
  let current: unknown = row
  for (const segment of path) {
    if (current === null || typeof current !== `object`) {
      return { safe: true, key: undefined }
    }
    const desc = Object.getOwnPropertyDescriptor(current, segment)
    if (desc !== undefined) {
      if (`get` in desc || `set` in desc) {
        return { safe: false }
      }
      current = desc.value
    } else if (segment in current) {
      // Inherited property (possibly an accessor on prototype): fall back to
      // broadcast so single-row predicate evaluation runs once at delivery.
      return { safe: false }
    } else {
      return { safe: true, key: undefined }
    }
  }
  try {
    return { safe: true, key: equalityValue(current) }
  } catch {
    return { safe: true, key: undefined }
  }
}

export class CollectionChangesManager<
  TOutput extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
  TSchema extends StandardSchemaV1 = StandardSchemaV1,
  TInput extends object = TOutput,
> {
  private lifecycle!: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
  private sync!: CollectionSyncManager<TOutput, TKey, TSchema, TInput>
  private events!: CollectionEventsManager
  private collection!: CollectionImpl<TOutput, TKey, any, TSchema, TInput>
  private state!: CollectionStateManager<TOutput, TKey, TSchema, TInput>

  public activeSubscribersCount = 0
  // Subscribers that ask for data: every one except a subscription that still
  // defers acquisition. `subscriberCount` and `subscribers:change` report it;
  // garbage collection uses `activeSubscribersCount`.
  public acquiringSubscribersCount = 0
  public changeSubscriptions = new Set<CollectionSubscription>()
  private unindexedSubscriptions = new Set<CollectionSubscription>()
  private equalityRoutes = new Map<string, EqualityRouteGroup>()
  private subscriptionRoutes = new Map<
    CollectionSubscription,
    SubscriptionRouteEntry
  >()
  private equalityRoutingBypass = false
  public batchedEvents: Array<ChangeMessage<TOutput, TKey>> = []
  public shouldBatchEvents = false
  private deferral:
    | {
        depth: number
        discard: boolean
        layoutRevision: number
        publications: Array<{
          changes: Array<ChangeMessage<TOutput, TKey>>
          layoutChanged: boolean
        }>
      }
    | undefined
  private layoutChangeListeners = new Set<() => void>()
  // Whether this Collection has had a subscriber or a preload in its current
  // sync run. A live-query Collection defers acquisition on its own source
  // subscriptions until then.
  private subscriberOrPreload = false
  private subscriberOrPreloadListeners = new Set<() => void>()

  /**
   * Monotonic revision of the collection's visible state, advanced once per
   * committed batch of changes, cleanup, and discarded layout epochs — even
   * while nothing is subscribed.
   * Lets consumers (the live-query observer) cheaply detect "did the data
   * change" without subscribing, and stays untouched by subscription
   * bootstrap replays, which do not go through emitEvents.
   */
  public stateRevision = 0

  /**
   * Revision of explicit layout-only publications. A discarded deferral can
   * restore it; stateRevision fences that invalidation for detached observers.
   */
  public layoutRevision = 0

  /**
   * Creates a new CollectionChangesManager instance
   */
  constructor() {}

  public setDeps(deps: {
    lifecycle: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
    sync: CollectionSyncManager<TOutput, TKey, TSchema, TInput>
    events: CollectionEventsManager
    collection: CollectionImpl<TOutput, TKey, any, TSchema, TInput>
    state: CollectionStateManager<TOutput, TKey, TSchema, TInput>
  }) {
    this.lifecycle = deps.lifecycle
    this.sync = deps.sync
    this.events = deps.events
    this.collection = deps.collection
    this.state = deps.state
  }

  /**
   * Emit an empty ready event to notify subscribers that the collection is ready
   * This bypasses the normal empty array check in emitEvents
   */
  public emitEmptyReadyEvent(): void {
    withPublicationContext(() => {
      try {
        runAllCallbacks(
          [...this.changeSubscriptions].map(
            (subscription) => () => subscription.emitEvents([]),
          ),
        )
      } catch (error) {
        recordPublicationError(error)
      }
    })
  }

  /**
   * Enriches a change message with virtual properties ($hasPendingWrites, $origin, $key, $collectionId).
   * Uses the "add-if-missing" pattern to preserve virtual properties from upstream collections.
   */
  private enrichChangeWithVirtualProps(
    change: ChangeMessage<TOutput, TKey>,
  ): ChangeMessage<WithVirtualProps<TOutput, TKey>, TKey> {
    return this.state.enrichChangeMessage(change)
  }

  // Reduce unpublished same-key changes relative to the subscriber's last
  // visible row: keep the earliest previous row and latest value, and cancel
  // an insert followed by a delete.
  private composeBatchedChange(
    pending: ChangeMessage<TOutput, TKey> | undefined,
    change: ChangeMessage<TOutput, TKey>,
  ): ChangeMessage<TOutput, TKey> | undefined {
    if (!pending) return change

    if (pending.type === `insert`) {
      if (change.type === `delete`) return undefined
      return { ...change, type: `insert`, previousValue: undefined }
    }

    const previousValue =
      pending.type === `update`
        ? (pending.previousValue ?? pending.value)
        : pending.value

    if (change.type === `delete`) {
      return { ...change, value: previousValue, previousValue: undefined }
    }

    return { ...change, type: `update`, previousValue }
  }

  /**
   * Emit events either immediately or batch them for later emission
   */
  public emitEvents(
    changes: Array<ChangeMessage<TOutput, TKey>>,
    forceEmit = false,
    layoutChanged = false,
  ): void {
    // The visible state was already committed by the caller, so the revision
    // advances even when the events below end up batched for later emission.
    if (changes.length > 0) this.stateRevision++
    if (layoutChanged) this.layoutRevision++

    // Skip batching for user actions (forceEmit=true) to keep UI responsive
    if (this.shouldBatchEvents && !forceEmit) {
      // Snapshot virtual properties before later state changes can replace them.
      for (const change of changes) {
        this.batchedEvents.push(this.enrichChangeWithVirtualProps(change))
      }
      return
    }

    // Either we're not batching, or we're forcing emission (user action or ending batch cycle)
    let rawEvents = changes

    if (forceEmit) {
      // Force emit is used to end a batch (e.g. after a sync commit). Combine any
      // buffered optimistic events with the final changes so subscribers see the
      // whole picture, even if the sync diff is empty.
      if (this.batchedEvents.length > 0) {
        // Undefined tombstones retain each key's first-seen publication order
        // when an insert/delete pair cancels before a later change revives it.
        const combined = new Map<
          TKey,
          ChangeMessage<TOutput, TKey> | undefined
        >()
        for (const change of [...this.batchedEvents, ...changes]) {
          combined.set(
            change.key,
            this.composeBatchedChange(combined.get(change.key), change),
          )
        }
        rawEvents = [...combined.values()].flatMap((change) => {
          return change ? [change] : []
        })
      }
      this.batchedEvents = []
      this.shouldBatchEvents = false
    }

    if (this.deferral) {
      this.deferral.publications.push({ changes: rawEvents, layoutChanged })
      return
    }

    this.publishEvents(rawEvents, layoutChanged)
  }

  /**
   * Defers subscriber delivery while a coherent multi-Collection publication
   * installs all of its visible state. State and indexes still commit at their
   * normal transaction boundaries.
   */
  public deferPublication(): PublicationDeferral {
    const deferral = (this.deferral ??= {
      depth: 0,
      discard: false,
      layoutRevision: this.layoutRevision,
      publications: [],
    })
    deferral.depth++
    let closed = false

    const close = (discard: boolean) => {
      // Cleanup can retire this handle while a later sync run owns a deferral.
      if (closed || this.deferral !== deferral) return
      closed = true
      deferral.discard ||= discard

      if (--deferral.depth > 0) return

      const publications = deferral.publications
      deferral.publications = []
      this.deferral = undefined
      if (deferral.discard) {
        // State already committed, so its row clock must never rewind. A
        // discarded layout clock also needs a fresh invalidation token: a
        // detached observer may have read while delivery was deferred.
        if (this.layoutRevision !== deferral.layoutRevision)
          this.stateRevision++
        this.layoutRevision = deferral.layoutRevision
        return
      }
      this.publishEvents(
        publications.flatMap(({ changes }) => changes),
        publications.some(({ layoutChanged }) => layoutChanged),
      )
    }

    return {
      publish: () => close(false),
      discard: () => close(true),
    }
  }

  /** @internal Force broadcast delivery until truncate/cleanup stale rows drain. */
  public markEqualityRoutingBypass(): void {
    this.equalityRoutingBypass = true
  }

  private registerSubscriptionRoute(
    subscription: CollectionSubscription,
    whereExpression: BasicExpression<boolean> | undefined,
  ): void {
    const conjunct = extractLeadingEqualityConjunct(whereExpression)
    if (!conjunct) {
      this.unindexedSubscriptions.add(subscription)
      this.subscriptionRoutes.set(subscription, {})
      return
    }
    const pathKey = JSON.stringify(conjunct.path)
    let group = this.equalityRoutes.get(pathKey)
    if (!group) {
      group = { path: conjunct.path, buckets: new Map() }
      this.equalityRoutes.set(pathKey, group)
    }
    let bucket = group.buckets.get(conjunct.value)
    if (!bucket) {
      bucket = new Set()
      group.buckets.set(conjunct.value, bucket)
    }
    bucket.add(subscription)
    this.subscriptionRoutes.set(subscription, {
      pathKey,
      value: conjunct.value,
    })
  }

  private unregisterSubscriptionRoute(
    subscription: CollectionSubscription,
  ): void {
    const entry = this.subscriptionRoutes.get(subscription)
    if (!entry) return
    this.subscriptionRoutes.delete(subscription)
    if (entry.pathKey === undefined) {
      this.unindexedSubscriptions.delete(subscription)
      return
    }
    const group = this.equalityRoutes.get(entry.pathKey)
    const bucket = group?.buckets.get(entry.value!)
    if (bucket) {
      bucket.delete(subscription)
      if (bucket.size === 0) group!.buckets.delete(entry.value!)
      if (group!.buckets.size === 0) this.equalityRoutes.delete(entry.pathKey)
    }
  }

  private publishEvents(
    rawEvents: Array<ChangeMessage<TOutput, TKey>>,
    layoutChanged: boolean,
  ): void {
    if (rawEvents.length === 0 && !layoutChanged) {
      return
    }

    // Enrich all change messages with virtual properties
    // This uses the "add-if-missing" pattern to preserve pass-through semantics
    const enrichedEvents: Array<
      ChangeMessage<WithVirtualProps<TOutput, TKey>, TKey>
    > = rawEvents.map((change) => this.enrichChangeWithVirtualProps(change))

    // Every subscriber sees one committed source batch before dependent query
    // graphs run. This keeps repeated aliases and sibling subqueries coherent.
    // Freeze subscriber membership before reading any row properties.
    const layoutListeners = [...this.layoutChangeListeners]
    const snapshotSubscriptions = [...this.changeSubscriptions]

    let useEqualityRouting =
      this.equalityRoutes.size > 0 &&
      rawEvents.length > 0 &&
      !this.equalityRoutingBypass
    if (useEqualityRouting) {
      for (const change of enrichedEvents) {
        if (change.type === `update` && change.previousValue === undefined) {
          useEqualityRouting = false
          break
        }
      }
    }

    let callbacks: Array<() => void> | undefined
    if (useEqualityRouting) {
      // Detect keys that appear multiple times in a deferred batch so any
      // routed subscriber touched by a key sees that key's complete causal
      // sequence (including intermediate deletes clearing sent-key tracking).
      let repeatedKeys: Set<TKey> | undefined
      if (enrichedEvents.length > 1) {
        const seenKeys = new Set<TKey>()
        for (const change of enrichedEvents) {
          if (seenKeys.has(change.key)) {
            ;(repeatedKeys ??= new Set()).add(change.key)
          } else {
            seenKeys.add(change.key)
          }
        }
      }

      const deliveries = new Map<
        CollectionSubscription,
        Array<ChangeMessage<WithVirtualProps<TOutput, TKey>, TKey>>
      >()
      for (const subscription of this.unindexedSubscriptions) {
        deliveries.set(subscription, enrichedEvents)
      }

      let routedUnsafe = false
      if (!repeatedKeys) {
        for (const group of this.equalityRoutes.values()) {
          const { path, buckets } = group
          for (const change of enrichedEvents) {
            const valRes = readPlainEqualityKey(
              change.value as Record<string, unknown>,
              path,
            )
            if (!valRes.safe) {
              routedUnsafe = true
              break
            }
            const prevRes =
              change.type === `update` && change.previousValue !== undefined
                ? readPlainEqualityKey(
                    change.previousValue as Record<string, unknown>,
                    path,
                  )
                : { safe: true as const, key: undefined }
            if (!prevRes.safe) {
              routedUnsafe = true
              break
            }
            const addBucket = (key: EqualityValue | undefined) => {
              if (key === undefined) return
              const subs = buckets.get(key)
              if (!subs) return
              for (const sub of subs) {
                let list = deliveries.get(sub)
                if (!list) {
                  list = []
                  deliveries.set(sub, list)
                }
                list.push(change)
              }
            }
            addBucket(valRes.key)
            if (
              prevRes.key !== undefined &&
              !sameBucketKey(prevRes.key, valRes.key)
            ) {
              addBucket(prevRes.key)
            }
          }
          if (routedUnsafe) break
        }
      } else {
        const repeatedKeySubs = new Map<TKey, Set<CollectionSubscription>>()
        const singleEventSubs = new Map<
          ChangeMessage<WithVirtualProps<TOutput, TKey>, TKey>,
          Set<CollectionSubscription>
        >()
        for (const group of this.equalityRoutes.values()) {
          const { path, buckets } = group
          for (const change of enrichedEvents) {
            const valRes = readPlainEqualityKey(
              change.value as Record<string, unknown>,
              path,
            )
            if (!valRes.safe) {
              routedUnsafe = true
              break
            }
            const prevRes =
              change.type === `update` && change.previousValue !== undefined
                ? readPlainEqualityKey(
                    change.previousValue as Record<string, unknown>,
                    path,
                  )
                : { safe: true as const, key: undefined }
            if (!prevRes.safe) {
              routedUnsafe = true
              break
            }
            const collect = (key: EqualityValue | undefined) => {
              if (key === undefined) return
              const subs = buckets.get(key)
              if (!subs) return
              if (repeatedKeys.has(change.key)) {
                let set = repeatedKeySubs.get(change.key)
                if (!set) {
                  set = new Set()
                  repeatedKeySubs.set(change.key, set)
                }
                for (const sub of subs) set.add(sub)
              } else {
                let set = singleEventSubs.get(change)
                if (!set) {
                  set = new Set()
                  singleEventSubs.set(change, set)
                }
                for (const sub of subs) set.add(sub)
              }
            }
            // Both keys' subscribers join a Set, so a bucket that both keys
            // name is collected once.
            collect(valRes.key)
            collect(prevRes.key)
          }
          if (routedUnsafe) break
        }
        if (!routedUnsafe) {
          for (const change of enrichedEvents) {
            const subs = repeatedKeys.has(change.key)
              ? repeatedKeySubs.get(change.key)
              : singleEventSubs.get(change)
            if (!subs) continue
            for (const sub of subs) {
              let list = deliveries.get(sub)
              if (!list) {
                list = []
                deliveries.set(sub, list)
              }
              list.push(change)
            }
          }
        }
      }

      if (!routedUnsafe) {
        callbacks = [...deliveries.entries()].map(
          ([subscription, events]) =>
            () =>
              subscription.emitEvents(events),
        )
      }
    }

    if (!callbacks) {
      callbacks = snapshotSubscriptions.map(
        (subscription) => () => subscription.emitEvents(enrichedEvents),
      )
      if (rawEvents.length === 0) {
        callbacks.unshift(...layoutListeners)
      }
    }

    withPublicationContext(() => {
      try {
        runAllCallbacks(callbacks)
      } catch (error) {
        recordPublicationError(error)
      }
    })

    if (this.equalityRoutingBypass) {
      let stillBypassing = false
      for (const subscription of this.changeSubscriptions) {
        if (subscription.requiresBroadcastEvents) {
          stillBypassing = true
          break
        }
      }
      this.equalityRoutingBypass = stillBypassing
    }
  }

  /** Subscribe to layout-only publications. Internal observer channel. */
  public subscribeLayoutChanges(listener: () => void): () => void {
    this.layoutChangeListeners.add(listener)
    return () => this.layoutChangeListeners.delete(listener)
  }

  /**
   * Subscribe to changes in the collection
   */
  public subscribeChanges(
    callback: (
      changes: Array<ChangeMessage<WithVirtualProps<TOutput, TKey>, TKey>>,
    ) => void,
    options: SubscribeChangesOptions<TOutput, TKey> = {},
  ): CollectionSubscription {
    // Compile where callback to whereExpression if provided
    if (options.where && options.whereExpression) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Cannot specify both 'where' and 'whereExpression' options. Use one or the other.`
          : codedMessage(95),
      )
    }

    const { where, ...opts } = options
    let whereExpression = opts.whereExpression
    if (where) {
      const proxy = createSingleRowRefProxy<
        WithVirtualProps<TOutput, TKey>,
        TKey
      >()
      const result = where(proxy)
      whereExpression = toExpression(result)
    }

    // Acquire ownership only after all fallible option validation and
    // user-provided predicate compilation has completed.
    const defersAcquisition = opts.deferAcquisition === true
    this.addSubscriber(defersAcquisition)

    let subscription: CollectionSubscription | undefined
    const setupState = { closed: false }
    try {
      subscription = new CollectionSubscription(this.collection, callback, {
        ...opts,
        whereExpression,
        deferAcquisition: defersAcquisition,
        onResumeAcquisition: () => this.resumeSubscriber(),
        onNeedsBroadcast: () => this.markEqualityRoutingBypass(),
        onUnsubscribe: () => {
          setupState.closed = true
          this.removeSubscriber(subscription?.isDeferringAcquisition() ?? false)
          if (subscription) {
            this.changeSubscriptions.delete(subscription)
            this.unregisterSubscriptionRoute(subscription)
          }
        },
      })

      // Register status listener BEFORE requesting snapshot to avoid race condition.
      // This ensures the listener catches all status transitions, even if the
      // loadSubset promise resolves synchronously or very quickly.
      if (options.onStatusChange) {
        subscription.on(`status:change`, options.onStatusChange)
      }

      if (options.includeInitialState) {
        subscription.requestSnapshot({
          trackLoadSubsetPromise: false,
          orderBy: options.orderBy,
          limit: options.limit,
          onLoadSubsetResult: options.onLoadSubsetResult,
        })
      } else if (options.includeInitialState === false) {
        // When explicitly set to false (not just undefined), mark all state as "seen"
        // so that all future changes (including deletes) pass through unfiltered.
        subscription.markAllStateAsSeen()
      }

      // Add to batched listeners
      if (!setupState.closed) {
        this.changeSubscriptions.add(subscription)
        this.registerSubscriptionRoute(subscription, whereExpression)
      }
    } catch (error) {
      if (subscription) {
        try {
          subscription.unsubscribe()
        } catch {
          // Preserve the setup error. Cleanup still releases subscriber
          // ownership and attempts every subset unload before it throws.
        }
      } else {
        this.removeSubscriber(defersAcquisition)
      }
      throw error
    }

    return subscription
  }

  /** Whether this Collection had a subscriber or a preload in this sync run. */
  public hasSubscriberOrPreload(): boolean {
    return this.subscriberOrPreload || this.acquiringSubscribersCount > 0
  }

  /** Listen for the first subscriber or preload in the current sync run. */
  public onFirstSubscriberOrPreload(listener: () => void): () => void {
    this.subscriberOrPreloadListeners.add(listener)
    return () => this.subscriberOrPreloadListeners.delete(listener)
  }

  /**
   * Record a subscriber or a preload in the current sync run. A live-query
   * Collection listens for the first one to resume deferred acquisition on its
   * own source subscriptions.
   */
  public markSubscriberOrPreload(): void {
    if (this.subscriberOrPreload) return
    this.subscriberOrPreload = true
    // One source's failed start must not keep the others deferred.
    const errors: Array<unknown> = []
    for (const listener of [...this.subscriberOrPreloadListeners]) {
      try {
        listener()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw errors[0]
  }

  /** A deferring subscription resumed: it may now start this sync run. */
  private resumeSubscriber(): () => void {
    this.lifecycle.assertCanStartSync()
    this.startSyncForSubscriber()
    return () => this.changeAcquiringSubscribers(1)
  }

  private startSyncForSubscriber(): void {
    const syncRunGeneration = this.sync.getSyncRunGeneration()
    // Mark first, so a sync run that starts now builds non-deferred demand.
    this.markSubscriberOrPreload()
    // A first-demand callback may itself retire this start.
    if (syncRunGeneration !== this.sync.getSyncRunGeneration()) return
    this.startSyncIfStopped()
    // Independent demand releases even an abandoned render's sync-start gate.
    this.sync.resumeStart()
  }

  private changeAcquiringSubscribers(delta: 1 | -1): void {
    const previous = this.acquiringSubscribersCount
    this.acquiringSubscribersCount += delta
    this.events.emitSubscribersChange(this.acquiringSubscribersCount, previous)
    // Cleanup during startup can clear the earlier demand mark. Commit it for
    // surviving owners, including a replacement started by a cleanup listener.
    if (delta === 1 && this.acquiringSubscribersCount > 0) {
      this.markSubscriberOrPreload()
    }
  }

  private startSyncIfStopped(): void {
    if (
      this.lifecycle.status === `cleaned-up` ||
      this.lifecycle.status === `idle`
    ) {
      this.sync.startSync()
    }
  }

  /**
   * Increment the active subscribers count and start sync if needed. A
   * subscriber that defers acquisition starts no provider work. It still
   * starts a live-query Collection, whose sync run reads local memory and
   * defers its own acquisition, but no other Collection's sync run.
   */
  private addSubscriber(defersAcquisition: boolean): void {
    if (!defersAcquisition) this.lifecycle.assertCanStartSync()
    this.activeSubscribersCount++
    this.lifecycle.cancelGCTimer()
    let acquiring = false

    try {
      if (!defersAcquisition) {
        this.startSyncForSubscriber()
      } else if (
        !this.lifecycle.isCleaningUp() &&
        getBuilderFromConfig(this.collection.config)
      ) {
        this.startSyncIfStopped()
      }
      // A deferring subscriber asks for no data, so adapters do not see it.
      if (!defersAcquisition) {
        acquiring = true
        this.changeAcquiringSubscribers(1)
      }
    } catch (error) {
      this.activeSubscribersCount--
      if (acquiring) {
        try {
          this.changeAcquiringSubscribers(-1)
        } catch {
          // Keep the setup failure primary if a release listener also throws.
        }
      }
      if (this.activeSubscribersCount === 0) {
        this.lifecycle.startGCTimer()
      }
      throw error
    }
  }

  /**
   * Decrement the active subscribers count and start GC timer if needed
   */
  private removeSubscriber(wasDeferring: boolean): void {
    this.activeSubscribersCount--

    if (this.activeSubscribersCount === 0) {
      this.lifecycle.startGCTimer()
    } else if (this.activeSubscribersCount < 0) {
      throw new NegativeActiveSubscribersError()
    }

    if (!wasDeferring) this.changeAcquiringSubscribers(-1)
  }

  /**
   * Clean up the collection by stopping sync and clearing data
   * This can be called manually or automatically by garbage collection
   */
  public cleanup(): void {
    // A preload belongs to one sync run, but subscriptions survive cleanup. A
    // restarted live-query Collection defers acquisition again unless one of
    // its surviving subscribers already asks for data.
    this.subscriberOrPreload = [...this.changeSubscriptions].some(
      (subscription) => !subscription.isDeferringAcquisition(),
    )
    // Cleanup clears visible state without publishing row changes. Detached
    // consumers may miss every status transition before an empty restart.
    this.stateRevision++
    this.equalityRoutingBypass = true
    this.batchedEvents = []
    this.shouldBatchEvents = false
    if (this.deferral) this.deferral.publications.length = 0
    this.deferral = undefined
  }
}
