import type { CollectionSubscription } from '../../collection/subscription.js'
import type { LazyCollectionCallbacks } from '../compiler/joins.js'
import type { OrderedSourceLoader } from './ordered-source-loader.js'
import type * as OrderedSnapshots from '../../collection/ordered-snapshots.js'

export interface OnDemandRuntime {
  OrderedSourceLoader: typeof OrderedSourceLoader
}

let cached: OnDemandRuntime | undefined
let loading: Promise<OnDemandRuntime> | undefined
let loadedOrderedSnapshots: typeof OrderedSnapshots | undefined

export function getLoadedOnDemandRuntime(): OnDemandRuntime | undefined {
  return cached
}

/** The ordered snapshots of the loaded ordered loader, however it loaded. */
export function getLoadedOrderedSnapshots():
  typeof OrderedSnapshots | undefined {
  return loadedOrderedSnapshots
}

/** Called once by the ordered loader module when it loads. */
export function provideOrderedSnapshots(
  snapshots: typeof OrderedSnapshots,
): void {
  loadedOrderedSnapshots = snapshots
}

/**
 * Lazily loads the on-demand ordered source loader.
 * Fired eagerly when an `on-demand` collection is constructed so the chunk
 * downloads in parallel with startup and initial network fetches.
 */
export function loadOnDemandRuntime(): Promise<OnDemandRuntime> {
  if (!loading) {
    loading = import(`./ordered-source-loader.js`).then(
      (runtime) => (cached = runtime),
      (error: unknown) => {
        loading = undefined
        throw error
      },
    )
    // Construction may prefetch without ever creating an ordered consumer.
    void loading.catch(() => {})
  }
  return loading
}

/** An ordered filter waits only for demand on its joined source. */
export function hasPendingJoinedWork(
  joinedSourceId: string,
  lazySourcesCallbacks: Record<string, LazyCollectionCallbacks>,
  subscriptions: Record<string, CollectionSubscription>,
  isPendingPlan: (planId: string) => boolean,
): boolean {
  return (
    (lazySourcesCallbacks[joinedSourceId]?.plans?.some((plan) =>
      isPendingPlan(plan.id),
    ) ??
      false) ||
    subscriptions[joinedSourceId]?.status === `loadingSubset`
  )
}
