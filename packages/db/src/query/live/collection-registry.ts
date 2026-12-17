import { LIVE_QUERY_INTERNAL } from './internal.js'
import type { CollectionConfigBuilder } from './collection-config-builder.js'

/**
 * Retrieves the builder attached to a config object via its sync config.
 * A live-query Collection keeps its config, so `collection.config` finds the
 * builder however the Collection was built: `createLiveQueryCollection`,
 * `createCollection(liveQueryCollectionOptions(...))`, the same options
 * spread with other utils, or `DbClient.collection()`. A wrapper that builds
 * a new `sync` object without the options' symbol keys, such as
 * `{ sync: options.sync.sync }`, drops the builder, and the Collection reads
 * as one that is not a live-query Collection; `{ ...options.sync }` keeps it.
 * Used to discover a live query's sources and when a live query depends on
 * another live query.
 *
 * @param config - The collection config object
 * @returns The attached builder, or `undefined` for a Collection that is not
 * a live-query Collection
 */
export function getBuilderFromConfig(
  config: object,
): CollectionConfigBuilder<any, any> | undefined {
  return (config as any).sync?.[LIVE_QUERY_INTERNAL]?.getBuilder?.()
}
