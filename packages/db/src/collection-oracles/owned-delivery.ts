/**
 * The delivery precondition of the drivers that write owned rows.
 *
 * A history's law promises its rows in the collections the history reads.
 * The eager and the on-demand collection of one table can read separate
 * streams of the backend, so a write that has reached one has not
 * necessarily reached the other. An on-demand preload that a subset loaded
 * earlier already covers shows the collection's current rows and asks the
 * backend nothing. So before a history reads an on-demand collection, its
 * driver waits until that collection holds the history's owned rows; and
 * before the next history starts, until every on-demand collection has
 * dropped them. Whether a covered on-demand preload should also reflect a
 * backend write that the collection has not received is an open question,
 * not a promise, and no law here judges it.
 *
 * The wait reads a live query restricted to the owned ids. Its load fetches
 * the rows when no loaded subset covers them; otherwise it shows them once
 * the collection's own stream delivers them. Like the drivers, this module
 * imports nothing from the oracle framework, so the WebView witness runs it.
 */
import { createLiveQueryCollection, inArray } from '../index.js'
import type { Collection } from '../collection/index.js'

/**
 * A preloaded live query of `collection`'s rows whose id is one of `ids`.
 * It is kept from garbage collection, so its owner must clean it up.
 */
export async function watchOwned(
  collection: Collection<Record<string, unknown>>,
  ids: ReadonlyArray<string>,
): Promise<Collection<Record<string, unknown>>> {
  const watch = createLiveQueryCollection({
    query: (q) =>
      q
        .from({ row: collection })
        .where(({ row }) => inArray(row.id, [...ids])),
    gcTime: Infinity,
  }) as unknown as Collection<Record<string, unknown>>
  try {
    await watch.preload()
  } catch (error) {
    await watch.cleanup()
    throw error
  }
  return watch
}

/**
 * Wait until `collection` holds none of `ids`, with one deadline, and return
 * whether it did. A fresh watch shows a row that the collection still holds
 * from any loaded subset, until the collection's stream delivers its delete.
 */
export async function untilDropped(
  collection: Collection<Record<string, unknown>>,
  ids: ReadonlyArray<string>,
  timeoutMs = 10_000,
): Promise<boolean> {
  const start = Date.now()
  const watch = await watchOwned(collection, ids)
  try {
    while (ids.some((id) => watch.has(id))) {
      if (Date.now() - start > timeoutMs) return false
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return true
  } finally {
    await watch.cleanup()
  }
}
