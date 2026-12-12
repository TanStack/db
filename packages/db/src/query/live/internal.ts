import type { CollectionConfigBuilder } from './collection-config-builder.js'

/**
 * Symbol for accessing internal utilities that should not be part of the public API
 */
export const LIVE_QUERY_INTERNAL = Symbol(`liveQueryInternal`)

/**
 * Holds `pooledLiveQueries`, the one pool value a hook config accepts, so a
 * copy of it, even one spread from it, is rejected as any other value is.
 */
export const POOLED_LIVE_QUERIES = new WeakSet<object>()

/**
 * Internal utilities for live queries, accessible via Symbol
 */
export type LiveQueryInternalUtils = {
  getBuilder: () => CollectionConfigBuilder<any, any>
  hasCustomGetKey: boolean
  hasJoins: boolean
  hasDistinct: boolean
}
