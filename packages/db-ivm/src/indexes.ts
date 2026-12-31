/**
 * # Optimized Index Data Structure
 *
 * Multi-level index that adapts storage strategy based on data patterns to minimize memory
 * usage, eliminate wasteful lookups, and avoid hashing whenever possible.
 *
 * ## Storage Strategy
 *
 * **Single value**: `IndexMap['key'] → [value, multiplicity]` (no hashing needed)
 *
 * **Several unprefixed values**: Direct ValueMap (no prefix level)
 * ```
 * IndexMap['key'] → ValueMap
 * ```
 *
 * **Values with prefixes**: a PrefixMap keyed by each value's prefix (no
 * hashing). Unprefixed values beside them share the `undefined` key.
 * ```
 * IndexMap['key'] → PrefixMap { 'prefix1' → [value1, mult1], undefined → ValueMap{...} }
 * ```
 *
 * **Several values per prefix**: ValueMap within PrefixMap
 * ```
 * PrefixMap['prefix'] → ValueMap (equalHashValues list of ≤ 2 entries; a third promotes it to a collision-safe Map<Hash, ...>; one entry demotes it)
 * ```
 *
 * Prefixes extracted from array values: `['prefix', 'suffix']` → prefix='prefix'
 */

import { MultiSet } from './multiset.js'
import { hash } from './hashing/index.js'
import { equalHashValues } from './hashing/hash.js'
import type { Hash } from './hashing/index.js'

const VALUE_MAP_HASH_THRESHOLD = 2

// The key of the unprefixed bucket. `getPrefix` yields a prefix only for a
// string, number, or bigint first element, so `undefined` never collides
// with a real prefix.
type NO_PREFIX = undefined

// A single value is a tuple of the value and the multiplicity. A stored tuple
// is never changed in place: a new multiplicity gets a new tuple.
type SingleValue<TValue> = [TValue, number]

// Base map type for the index. Stores single values, prefix maps, or value maps against a key.
type IndexMap<TKey, TValue, TPrefix> = Map<
  TKey,
  SingleValue<TValue> | PrefixMap<TValue, TPrefix> | ValueMap<TValue>
>

/** The key identity of a Map: SameValueZero, so NaN equals NaN. */
export function sameKey(left: unknown, right: unknown): boolean {
  return left === right || (left !== left && right !== right)
}

// Add `entry` to the equal value that `map` holds alone under `key`.
function mergeSingleValue<K, V>(
  map: {
    delete: (key: K) => boolean
    set: (key: K, value: SingleValue<V>) => unknown
  },
  key: K,
  current: SingleValue<V>,
  entry: SingleValue<V>,
): void {
  const next = current[1] + entry[1]
  if (next === 0) map.delete(key)
  else map.set(key, [entry[0], next])
}

// Add `entry` to the equal value in `bucket`. Returns false if the bucket
// holds no equal value.
function updateBucket<TValue>(
  bucket: Array<SingleValue<TValue>>,
  entry: SingleValue<TValue>,
): boolean {
  let i = 0
  while (i < bucket.length && !equalHashValues(bucket[i]![0], entry[0])) i++
  const found = i < bucket.length
  if (found) {
    const next = bucket[i]![1] + entry[1]
    if (next === 0) bucket.splice(i, 1)
    else bucket[i] = [entry[0], next]
  }
  return found
}

// Second level map type for the index, stores single values or value maps against a prefix.
class PrefixMap<TValue, TPrefix> extends Map<
  TPrefix | NO_PREFIX,
  SingleValue<TValue> | ValueMap<TValue>
> {
  /**
   * Add a value to the PrefixMap.
   * With `prefixIdentity`, values that share a prefix are the same value.
   */
  addValue(entry: SingleValue<TValue>, prefixIdentity: boolean): void {
    const prefix = getPrefix<TValue, TPrefix>(entry[0])
    const existing = this.get(prefix)
    if (existing === undefined) {
      this.set(prefix, entry)
    } else if (!isSingleValue(existing)) {
      if (existing.addValue(entry)) this.delete(prefix)
    } else if (
      (prefixIdentity && prefix !== undefined) ||
      equalHashValues(existing[0], entry[0])
    ) {
      mergeSingleValue(this, prefix, existing, entry)
    } else {
      this.set(prefix, new ValueMap(existing, entry))
    }
  }

  /** Returns a new array of every entry. */
  list(): Array<SingleValue<TValue>> {
    const result: Array<SingleValue<TValue>> = []
    for (const singleValueOrValueMap of this.values()) {
      if (isSingleValue(singleValueOrValueMap))
        result.push(singleValueOrValueMap)
      else
        for (const stored of singleValueOrValueMap.list()) result.push(stored)
    }
    return result
  }
}

// Third level container for multiple values sharing a (key, prefix). Up to two
// values sit in a list compared via equalHashValues, so a 2-entry update delta
// avoids structural hashing. A third distinct value promotes the container:
// its values move to a Map keyed by hash, and the list then holds only a value
// whose hash another value already took. One remaining entry demotes it again.
class ValueMap<TValue> {
  #list: Array<SingleValue<TValue>>
  #hashed: Map<Hash, SingleValue<TValue>> | undefined

  constructor(first: SingleValue<TValue>, second: SingleValue<TValue>) {
    this.#list = [first, second]
  }

  /**
   * Add a value to the ValueMap. Returns true if the map becomes empty after
   * the operation.
   */
  addValue(entry: SingleValue<TValue>): boolean {
    const hashed = this.#hashed
    if (hashed) {
      addToHashed(hashed, this.#list, entry)
      if (hashed.size + this.#list.length === 1) {
        this.#list.push(...hashed.values())
        this.#hashed = undefined
      }
    } else if (!updateBucket(this.#list, entry)) {
      if (this.#list.length < VALUE_MAP_HASH_THRESHOLD) {
        this.#list.push(entry)
      } else {
        // Build the promoted state apart from the list, so that a value that
        // `hash` rejects leaves the list as it was.
        const promoted = new Map<Hash, SingleValue<TValue>>()
        const collided: Array<SingleValue<TValue>> = []
        for (const stored of this.#list) addToHashed(promoted, collided, stored)
        addToHashed(promoted, collided, entry)
        this.#hashed = promoted
        this.#list = collided
      }
    }
    return !this.#hashed && this.#list.length === 0
  }

  /** Returns a new array of every entry. */
  list(): Array<SingleValue<TValue>> {
    return [...(this.#hashed?.values() ?? []), ...this.#list]
  }
}

// Add `entry` to a promoted ValueMap. A hash finds at most one value in
// `hashed`; `collided` holds every other value with a taken hash, so an equal
// hash never merges two distinct values.
function addToHashed<TValue>(
  hashed: Map<Hash, SingleValue<TValue>>,
  collided: Array<SingleValue<TValue>>,
  entry: SingleValue<TValue>,
): void {
  const key = hash(entry[0])
  const stored = hashed.get(key)
  if (
    stored &&
    (stored[0] === entry[0] || equalHashValues(stored[0], entry[0]))
  ) {
    mergeSingleValue(hashed, key, stored, entry)
  } else if (!updateBucket(collided, entry)) {
    if (stored) collided.push(entry)
    else hashed.set(key, entry)
  }
}

/**
 * A map from a difference collection trace's keys -> (value, multiplicities) that changed.
 * Used in operations like join and reduce where the operation needs to
 * exploit the key-value structure of the data to run efficiently.
 */
export class Index<TKey, TValue, TPrefix = any> {
  /*
   * This index maintains a nested map of keys -> (value, multiplicities), where:
   * - initially the values are stored against the key as a single value tuple
   * - when a key gets additional values, the values are stored against the key in a
   *   prefix map
   * - the prefix is extract where possible from values that are structured as
   *   [rowPrimaryKey, rowValue], as they are in the Tanstack DB query pipeline.
   * - when there are multiple values for a given prefix, they are stored in a
   *   third-level ValueMap (linear equalHashValues scan up to 2 entries, then
   *   promoted to a collision-safe hash Map and demoted back to linear at 1).
   */
  #inner: IndexMap<TKey, TValue, TPrefix>
  // Sum of multiplicities per key, for presence. Only joins read presence; a
  // reduce index is built without it.
  #consolidatedMultiplicity: Map<TKey, number> | undefined
  /**
   * When true, the producer guarantees that a value's string or number
   * prefix determines the value: two values under one key with an equal
   * prefix are equal, so they merge without a structural hash.
   */
  #prefixIdentity: boolean

  constructor(options?: { prefixIdentity?: boolean; trackPresence?: boolean }) {
    this.#inner = new Map()
    if (options?.trackPresence ?? true)
      this.#consolidatedMultiplicity = new Map()
    this.#prefixIdentity = options?.prefixIdentity ?? false
  }

  /**
   * Create an Index from multiple MultiSet messages.
   * @param messages - Array of MultiSet messages to build the index from.
   * @returns A new Index containing all the data from the messages.
   */
  static fromMultiSets<K, V>(messages: Array<MultiSet<[K, V]>>): Index<K, V> {
    const index = new Index<K, V>()

    for (const message of messages) {
      for (const [item, multiplicity] of message.getInner()) {
        const [key, value] = item
        index.addValue(key, [value, multiplicity])
      }
    }

    return index
  }

  /**
   * The size of the index.
   */
  get size(): number {
    return this.#inner.size
  }

  #presence(): Map<TKey, number> {
    if (this.#consolidatedMultiplicity === undefined)
      throw new Error(`This Index does not track presence`)
    return this.#consolidatedMultiplicity
  }

  /**
   * This method checks if the index has a given key.
   * @param key - The key to check.
   * @returns True if the index has the key, false otherwise.
   */
  has(key: TKey): boolean {
    return this.#inner.has(key)
  }

  /**
   * Check if a key has presence (non-zero consolidated multiplicity).
   * @param key - The key to check.
   * @returns True if the key has non-zero consolidated multiplicity, false otherwise.
   */
  hasPresence(key: TKey): boolean {
    return (this.#presence().get(key) || 0) !== 0
  }

  /**
   * Get the consolidated multiplicity (sum of multiplicities) for a key.
   * @param key - The key to get the consolidated multiplicity for.
   * @returns The consolidated multiplicity for the key.
   */
  getConsolidatedMultiplicity(key: TKey): number {
    return this.#presence().get(key) || 0
  }

  /**
   * Get all keys that have presence (non-zero consolidated multiplicity).
   * @returns An iterator of keys with non-zero consolidated multiplicity.
   */
  getPresenceKeys(): Iterable<TKey> {
    return this.#presence().keys()
  }

  /**
   * This method returns all values for a given key.
   * @param key - The key to get the values for.
   * @returns An array of value tuples [value, multiplicity].
   */
  get(key: TKey): Array<[TValue, number]> {
    const entry = this.#inner.get(key)
    return entry === undefined ? [] : entriesOf(entry)
  }

  /**
   * This method returns the keys of the index.
   * @returns An iterator of all keys in the index.
   */
  keys(): Iterable<TKey> {
    return this.#inner.keys()
  }

  /**
   * This method adds a value to the index.
   * @param key - The key to add the value to.
   * @param valueTuple - The value tuple [value, multiplicity] to add to the index.
   */
  addValue(key: TKey, valueTuple: SingleValue<TValue>) {
    const [value, multiplicity] = valueTuple
    if (multiplicity === 0) return

    const mapOrSingleValue = this.#inner.get(key)
    if (mapOrSingleValue === undefined) {
      this.#inner.set(key, valueTuple)
    } else if (mapOrSingleValue instanceof ValueMap) {
      // The key holds unprefixed values only.
      const prefix = getPrefix<TValue, TPrefix>(value)
      if (prefix !== undefined) {
        const prefixMap = new PrefixMap<TValue, TPrefix>()
        prefixMap.set(undefined, mapOrSingleValue)
        prefixMap.set(prefix, valueTuple)
        this.#inner.set(key, prefixMap)
      } else if (mapOrSingleValue.addValue(valueTuple)) {
        this.#inner.delete(key)
      }
    } else if (!isSingleValue(mapOrSingleValue)) {
      mapOrSingleValue.addValue(valueTuple, this.#prefixIdentity)
      if (mapOrSingleValue.size === 0) this.#inner.delete(key)
    } else {
      // The key holds one value. The two values merge when they are the same
      // value; otherwise the key moves to a ValueMap or a PrefixMap.
      const prefix = getPrefix<TValue, TPrefix>(value)
      const currentPrefix = getPrefix<TValue, TPrefix>(mapOrSingleValue[0])
      const samePrefix = sameKey(currentPrefix, prefix)
      if (
        samePrefix &&
        ((this.#prefixIdentity && prefix !== undefined) ||
          equalHashValues(mapOrSingleValue[0], value))
      ) {
        mergeSingleValue(this.#inner, key, mapOrSingleValue, valueTuple)
      } else if (samePrefix && prefix === undefined) {
        this.#inner.set(key, new ValueMap(mapOrSingleValue, valueTuple))
      } else {
        const prefixMap = new PrefixMap<TValue, TPrefix>()
        if (samePrefix) {
          prefixMap.set(prefix, new ValueMap(mapOrSingleValue, valueTuple))
        } else {
          prefixMap.set(currentPrefix, mapOrSingleValue)
          prefixMap.set(prefix, valueTuple)
        }
        this.#inner.set(key, prefixMap)
      }
    }

    const presence = this.#consolidatedMultiplicity
    if (presence) {
      const next = (presence.get(key) || 0) + multiplicity
      if (next === 0) presence.delete(key)
      else presence.set(key, next)
    }
  }

  /**
   * This method appends another index to the current index.
   * @param other - The index to append to the current index.
   */
  append(other: Index<TKey, TValue>): void {
    for (const key of other.keys()) {
      for (const valueTuple of other.get(key)) {
        this.addValue(key, valueTuple)
      }
    }
  }

  /**
   * Apply a join delta for one key and return the rows that survived its
   * retractions. Only those rows join the other input's changes.
   *
   * Use the existing bucket in a one-key index. Replacing the last row
   * must not delete and reinsert a hot key in both long-lived maps.
   * get() snapshots the survivors before the arrivals change the bucket.
   */
  applyJoinDelta(
    key: TKey,
    changes: Array<SingleValue<TValue>>,
  ): Array<SingleValue<TValue>> {
    const bucket = new Index<TKey, TValue, TPrefix>({
      prefixIdentity: this.#prefixIdentity,
      trackPresence: false,
    })
    const old = this.#inner.get(key)
    if (old !== undefined) bucket.#inner.set(key, old)
    let mass = this.getConsolidatedMultiplicity(key)
    for (const row of changes) {
      mass += row[1]
      if (Math.sign(row[1]) === -1) bucket.addValue(key, row)
    }
    const retained = bucket.get(key)
    for (const row of changes)
      if (Math.sign(row[1]) === 1) bucket.addValue(key, row)
    const next = bucket.#inner.get(key)
    if (next === undefined) this.#inner.delete(key)
    else this.#inner.set(key, next)
    if (mass === 0) this.#presence().delete(key)
    else this.#presence().set(key, mass)
    return retained
  }

  /** Append the pairs to one output shared by all terms of a join. */
  join<V>(other: Index<TKey, V>): MultiSet<[TKey, [TValue, V]]>
  join<V>(
    other: Index<TKey, V>,
    output: MultiSet<[TKey, [TValue | null, V | null]]>,
  ): MultiSet<[TKey, [TValue | null, V | null]]>
  join<TValue2>(
    other: Index<TKey, TValue2>,
    output = new MultiSet<[TKey, [TValue | null, TValue2 | null]]>(),
  ) {
    if (!this.size || !other.size) return output
    const result = output.getInner()
    // Probe from the smaller side, preserving the original pair order.
    const swap = this.size > other.size
    const outer: Index<TKey, unknown> = swap ? other : this
    const inner: Index<TKey, unknown> = swap ? this : other
    const addPair = (
      key: TKey,
      outerEntry: SingleValue<unknown>,
      innerEntry: SingleValue<unknown>,
    ) => {
      const pair = swap
        ? [innerEntry[0], outerEntry[0]]
        : [outerEntry[0], innerEntry[0]]
      result.push([
        [key, pair as [TValue, TValue2]],
        outerEntry[1] * innerEntry[1],
      ])
    }
    for (const [key, outerEntry] of outer.#inner) {
      const innerEntry = inner.#inner.get(key)
      if (innerEntry === undefined) continue
      if (isSingleValue(outerEntry) && isSingleValue(innerEntry)) {
        addPair(key, outerEntry, innerEntry)
        continue
      }
      const innerValues = entriesOf(innerEntry)
      for (const outerValue of entriesOf(outerEntry)) {
        for (const innerValue of innerValues) {
          addPair(key, outerValue, innerValue)
        }
      }
    }

    return output
  }
}

/** Only string, number and bigint prefixes get their own bucket. */
function getPrefix<TValue, TPrefix>(value: TValue): TPrefix | NO_PREFIX {
  const prefix: unknown = Array.isArray(value) ? value[0] : undefined
  const type = typeof prefix
  return type === `string` || type === `number` || type === `bigint`
    ? (prefix as TPrefix)
    : undefined
}

/**
 * This function checks if a value is a single value.
 * @param value - The value to check.
 * @returns True if the value is a single value, false otherwise.
 */
function isSingleValue<TValue>(
  value: SingleValue<TValue> | unknown,
): value is SingleValue<TValue> {
  return Array.isArray(value)
}

function entriesOf<TValue, TPrefix>(
  entry: SingleValue<TValue> | PrefixMap<TValue, TPrefix> | ValueMap<TValue>,
): Array<SingleValue<TValue>> {
  return isSingleValue(entry) ? [entry] : entry.list()
}
