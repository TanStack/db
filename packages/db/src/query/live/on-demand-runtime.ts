import type { CollectionSubscription } from '../../collection/subscription.js'
import type { LazyCollectionCallbacks } from '../compiler/joins.js'
import type { OrderedSourceLoader } from './ordered-source-loader.js'

export interface OnDemandRuntime {
  OrderedSourceLoader: typeof OrderedSourceLoader
}

let cached: OnDemandRuntime | undefined
let loading: Promise<OnDemandRuntime> | undefined

export function getLoadedOnDemandRuntime(): OnDemandRuntime | undefined {
  return cached
}

/**
 * Lazily loads the on-demand ordered source loader.
 * Fired eagerly when an `on-demand` collection is constructed so the chunk
 * downloads in parallel with startup and initial network fetches.
 */
export function loadOnDemandRuntime(): Promise<OnDemandRuntime> {
  if (cached) return Promise.resolve(cached)
  return (loading ??= import(`./ordered-source-loader.js`).then((mod) => {
    cached = {
      OrderedSourceLoader: mod.OrderedSourceLoader,
    }
    return cached
  }))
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
