import { BTreeIndex } from '../../src/indexes/btree-index.js'
import type { RangeQueryOptions } from '../../src/indexes/btree-index.js'

/**
 * A valid custom index may encode its storage keys while IndexInterface keeps
 * returning the caller's keys. The protected exact-key hook translates the
 * inherited equality/lookup/IN methods; range and ordered reads translate too.
 * No additional mutable storage needs a separate publication draft.
 *
 * This driver fixture uses plain source rows. Its update is an ordinary
 * remove/add, and all generated old rows name the current public membership.
 */
export class TranslatingBTreeIndex extends BTreeIndex<string> {
  override add(key: string, item: unknown): void {
    super.add(`:${key}`, item)
  }

  override remove(key: string, item: unknown): void {
    super.remove(`:${key}`, item)
  }

  override update(key: string, oldItem: unknown, newItem: unknown): void {
    super.remove(`:${key}`, oldItem)
    super.add(`:${key}`, newItem)
  }

  override build(entries: Iterable<[string, unknown]>): void {
    this.clear()
    for (const [key, row] of entries) this.add(key, row)
  }

  protected override exactBucketKeys(
    value: unknown,
  ): Iterable<string> | undefined {
    const keys = super.exactBucketKeys(value)
    return keys && translateKeys(keys)
  }

  override rangeQuery(options: RangeQueryOptions = {}): Set<string> {
    return new Set(translateKeys(super.rangeQuery(options)))
  }

  override take(
    count: number,
    from: unknown,
    filter?: (key: string) => boolean,
  ): Array<string> {
    return [...translateKeys(super.take(count, from, translateFilter(filter)))]
  }

  override takeFromStart(
    count: number,
    filter?: (key: string) => boolean,
  ): Array<string> {
    return [
      ...translateKeys(super.takeFromStart(count, translateFilter(filter))),
    ]
  }

  override takeReversed(
    count: number,
    from: unknown,
    filter?: (key: string) => boolean,
  ): Array<string> {
    return [
      ...translateKeys(
        super.takeReversed(count, from, translateFilter(filter)),
      ),
    ]
  }

  override takeReversedFromEnd(
    count: number,
    filter?: (key: string) => boolean,
  ): Array<string> {
    return [
      ...translateKeys(
        super.takeReversedFromEnd(count, translateFilter(filter)),
      ),
    ]
  }
}

function* translateKeys(keys: Iterable<string>): IterableIterator<string> {
  for (const key of keys) yield key.slice(1)
}

function translateFilter(filter: ((key: string) => boolean) | undefined) {
  return filter && ((key: string) => filter(key.slice(1)))
}
