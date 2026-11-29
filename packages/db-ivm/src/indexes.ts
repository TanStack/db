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
 * **Multiple unprefixed values**: Direct ValueMap (avoids NO_PREFIX lookup)
 * ```
 * IndexMap['key'] → ValueMap (linear equalHashValues list ≤ 2 entries, promotes to collision-safe Map<Hash, ...>, demotes at 1)
 * ```
 *
 * **Values with prefixes**: PrefixMap uses prefix keys directly (no hashing)
 * ```
 * IndexMap['key'] → PrefixMap { 'prefix1' → [value1, mult1], NO_PREFIX → ValueMap{...} }
 * ```
 *
 * **Multiple values per prefix**: ValueMap within PrefixMap
 * ```
 * PrefixMap['prefix'] → ValueMap (linear equalHashValues list ≤ 2 entries, promotes to collision-safe Map<Hash, ...>, demotes at 1)
 * ```
 *
 * ## Dynamic Evolution
 *
 * Structure automatically evolves as data is added:
 * - Single → ValueMap (when both values unprefixed)
 * - Single → PrefixMap (when at least one prefixed)
 * - ValueMap → PrefixMap (adding prefixed value to unprefixed)
 *
 * Prefixes extracted from array values: `['prefix', 'suffix']` → prefix='prefix'
 */

import { MultiSet } from './multiset.js'
import { hash } from './hashing/index.js'
import { equalHashValues } from './hashing/hash.js'
import type { Hash } from './hashing/index.js'

const VALUE_MAP_HASH_THRESHOLD = 2

// We use a symbol to represent the absence of a prefix, unprefixed values a stored
// against this key.
const NO_PREFIX = Symbol(`NO_PREFIX`)
type NO_PREFIX = typeof NO_PREFIX

// A single value is a tuple of the value and the multiplicity.
type SingleValue<TValue> = [TValue, number]

// Base map type for the index. Stores single values, prefix maps, or value maps against a key.
type IndexMap<TKey, TValue, TPrefix> = Map<
  TKey,
  SingleValue<TValue> | PrefixMap<TValue, TPrefix> | ValueMap<TValue>
>

function mergeSingleValue<K, V>(
  map: {
    delete: (key: K) => boolean
    set: (key: K, value: SingleValue<V>) => unknown
  },
  key: K,
  currentCount: number,
  value: V,
  multiplicity: number,
): void {
  const next = currentCount + multiplicity
  if (next === 0) map.delete(key)
  else map.set(key, [value, next])
}

function updateBucket<TValue>(
  bucket: Array<SingleValue<TValue>>,
  value: TValue,
  multiplicity: number,
): Array<SingleValue<TValue>> | undefined {
  for (let i = 0; i < bucket.length; i++) {
    const [current, count] = bucket[i]!
    if (equalHashValues(current, value)) {
      const next = count + multiplicity
      if (next === 0) return bucket.filter((_, j) => j !== i)
      bucket[i] = [value, next]
      return bucket
    }
  }
  return undefined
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
  addValue(value: TValue, multiplicity: number, prefixIdentity: boolean): void {
    const prefix = getPrefix<TValue, TPrefix>(value)
    const existing = this.get(prefix)
    if (existing === undefined) {
      this.set(prefix, [value, multiplicity])
    } else if (isSingleValue(existing)) {
      const same =
        (prefixIdentity && prefix !== NO_PREFIX) ||
        equalHashValues(existing[0], value)
      if (same) {
        mergeSingleValue(this, prefix, existing[1], value, multiplicity)
      } else {
        this.set(prefix, new ValueMap(existing, [value, multiplicity]))
      }
    } else {
      existing.addValue(value, multiplicity)
      if (existing.empty) this.delete(prefix)
    }
  }
}

// Third level container for multiple values sharing a (key, prefix). Starts as
// a 2-entry linear list compared via equalHashValues so 2-entry update deltas
// avoid structural hashing; promotes to a collision-safe hash Map at 3 entries
// and demotes back to linear at 1 entry. Removals replace the active array so
// in-flight iterators never skip entries.
class ValueMap<TValue> {
  #store: Array<SingleValue<TValue>> | Map<Hash, Array<SingleValue<TValue>>>
  empty = false

  constructor(first: SingleValue<TValue>, second: SingleValue<TValue>) {
    this.#store = [first, second]
  }

  addValue(value: TValue, multiplicity: number): void {
    const store = this.#store
    if (Array.isArray(store)) {
      const next = updateBucket(store, value, multiplicity)
      if (next) {
        if (next.length === 0) this.empty = true
        else this.#store = next
        return
      }
      if (store.length < VALUE_MAP_HASH_THRESHOLD) {
        store.push([value, multiplicity])
        return
      }
      const hashed = new Map<Hash, Array<SingleValue<TValue>>>()
      for (const [v, m] of store) this.#addToHashed(hashed, v, m)
      this.#addToHashed(hashed, value, multiplicity)
      this.#store = hashed
      return
    }
    this.#addToHashed(store, value, multiplicity)
  }

  #addToHashed(
    hashed: Map<Hash, Array<SingleValue<TValue>>>,
    value: TValue,
    multiplicity: number,
  ): void {
    const key = hash(value)
    const bucket = hashed.get(key)
    if (!bucket) {
      hashed.set(key, [[value, multiplicity]])
      return
    }
    const next = updateBucket(bucket, value, multiplicity)
    if (!next) {
      bucket.push([value, multiplicity])
      return
    }
    if (next.length === 0) hashed.delete(key)
    else hashed.set(key, next)
    if (hashed.size === 1) {
      const only = hashed.values().next().value!
      if (only.length === 1) this.#store = only
    }
  }

  *values(): Iterable<SingleValue<TValue>> {
    const store = this.#store
    if (Array.isArray(store)) yield* store
    else for (const bucket of store.values()) yield* bucket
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
   * This method returns a string representation of the index.
   * @param indent - Whether to indent the string representation.
   * @returns A string representation of the index.
   */
  toString(indent = false): string {
    return `Index(${JSON.stringify(
      [...this.entries()],
      undefined,
      indent ? 2 : undefined,
    )})`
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
    // Built directly, in getIterator's order: join and reduce call this for
    // every changed key.
    const mapOrSingleValue = this.#inner.get(key)
    if (mapOrSingleValue === undefined) return []
    if (isSingleValue(mapOrSingleValue)) return [mapOrSingleValue]
    if (mapOrSingleValue instanceof ValueMap)
      return [...mapOrSingleValue.values()]
    const result: Array<[TValue, number]> = []
    for (const singleValueOrValueMap of mapOrSingleValue.values()) {
      if (isSingleValue(singleValueOrValueMap))
        result.push(singleValueOrValueMap)
      else
        for (const valueTuple of singleValueOrValueMap.values())
          result.push(valueTuple)
    }
    return result
  }

  /**
   * This method returns an iterator over all values for a given key.
   * @param key - The key to get the values for.
   * @returns An iterator of value tuples [value, multiplicity].
   */
  *getIterator(key: TKey): Iterable<[TValue, number]> {
    const mapOrSingleValue = this.#inner.get(key)
    if (isSingleValue(mapOrSingleValue)) {
      yield mapOrSingleValue
    } else if (mapOrSingleValue === undefined) {
      return
    } else if (mapOrSingleValue instanceof ValueMap) {
      // Direct ValueMap - all values have NO_PREFIX
      for (const valueTuple of mapOrSingleValue.values()) {
        yield valueTuple
      }
    } else {
      // PrefixMap - iterate through all prefixes
      for (const singleValueOrValueMap of mapOrSingleValue.values()) {
        if (isSingleValue(singleValueOrValueMap)) {
          yield singleValueOrValueMap
        } else {
          for (const valueTuple of singleValueOrValueMap.values()) {
            yield valueTuple
          }
        }
      }
    }
  }

  /**
   * This returns an iterator that iterates over all key-value pairs.
   * @returns An iterable of all key-value pairs (and their multiplicities) in the index.
   */
  *entries(): Iterable<[TKey, [TValue, number]]> {
    for (const key of this.#inner.keys()) {
      for (const valueTuple of this.getIterator(key)) {
        yield [key, valueTuple]
      }
    }
  }

  /**
   * This method only iterates over the keys and not over the values.
   * Hence, it is more efficient than the `#entries` method.
   * It returns an iterator that you can use if you need to iterate over the values for a given key.
   * @returns An iterator of all *keys* in the index and their corresponding value iterator.
   */
  *entriesIterators(): Iterable<[TKey, Iterable<[TValue, number]>]> {
    for (const key of this.#inner.keys()) {
      yield [key, this.getIterator(key)]
    }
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
    } else if (isSingleValue(mapOrSingleValue)) {
      this.#handleSingleValueTransition(key, mapOrSingleValue, valueTuple)
    } else if (mapOrSingleValue instanceof ValueMap) {
      const prefix = getPrefix<TValue, TPrefix>(value)
      if (prefix !== NO_PREFIX) {
        const prefixMap = new PrefixMap<TValue, TPrefix>()
        prefixMap.set(NO_PREFIX, mapOrSingleValue)
        prefixMap.set(prefix, valueTuple)
        this.#inner.set(key, prefixMap)
      } else {
        mapOrSingleValue.addValue(value, multiplicity)
        if (mapOrSingleValue.empty) this.#inner.delete(key)
      }
    } else {
      mapOrSingleValue.addValue(value, multiplicity, this.#prefixIdentity)
      if (mapOrSingleValue.size === 0) this.#inner.delete(key)
    }

    const presence = this.#consolidatedMultiplicity
    if (presence) {
      const next = (presence.get(key) || 0) + multiplicity
      if (next === 0) presence.delete(key)
      else presence.set(key, next)
    }
  }

  /**
   * Handle the transition from a single value to either a ValueMap or PrefixMap
   */
  #handleSingleValueTransition(
    key: TKey,
    currentSingleValue: SingleValue<TValue>,
    newEntry: SingleValue<TValue>,
  ) {
    const currentValue = currentSingleValue[0]
    const [newValue, multiplicity] = newEntry
    const newPrefix = getPrefix<TValue, TPrefix>(newValue)
    const currentPrefix = getPrefix<TValue, TPrefix>(currentValue)
    const samePrefix = isSamePrefix(currentPrefix, newPrefix)
    if (
      samePrefix &&
      ((this.#prefixIdentity && newPrefix !== NO_PREFIX) ||
        equalHashValues(currentValue, newValue))
    ) {
      mergeSingleValue(
        this.#inner,
        key,
        currentSingleValue[1],
        newValue,
        multiplicity,
      )
      return
    }

    if (currentPrefix === NO_PREFIX && newPrefix === NO_PREFIX) {
      this.#inner.set(key, new ValueMap(currentSingleValue, newEntry))
      return
    }

    const prefixMap = new PrefixMap<TValue, TPrefix>()
    if (samePrefix) {
      prefixMap.set(currentPrefix, new ValueMap(currentSingleValue, newEntry))
    } else {
      prefixMap.set(currentPrefix, currentSingleValue)
      prefixMap.set(newPrefix, newEntry)
    }
    this.#inner.set(key, prefixMap)
  }

  /**
   * This method appends another index to the current index.
   * @param other - The index to append to the current index.
   */
  append(other: Index<TKey, TValue>): void {
    for (const [key, value] of other.entries()) {
      this.addValue(key, value)
    }
  }

  /**
   * This method joins two indexes.
   * @param other - The index to join with the current index.
   * @returns A multiset of the joined values.
   */
  join<TValue2>(
    other: Index<TKey, TValue2>,
  ): MultiSet<[TKey, [TValue, TValue2]]> {
    const result: Array<[[TKey, [TValue, TValue2]], number]> = []
    // We want to iterate over the smaller of the two indexes to reduce the
    // number of operations we need to do.
    if (this.size <= other.size) {
      for (const [key, valueIt] of this.entriesIterators()) {
        if (!other.has(key)) continue
        const otherValues = other.get(key)
        for (const [val1, mul1] of valueIt) {
          for (const [val2, mul2] of otherValues) {
            if (mul1 !== 0 && mul2 !== 0) {
              result.push([[key, [val1, val2]], mul1 * mul2])
            }
          }
        }
      }
    } else {
      for (const [key, otherValueIt] of other.entriesIterators()) {
        if (!this.has(key)) continue
        const values = this.get(key)
        for (const [val2, mul2] of otherValueIt) {
          for (const [val1, mul1] of values) {
            if (mul1 !== 0 && mul2 !== 0) {
              result.push([[key, [val1, val2]], mul1 * mul2])
            }
          }
        }
      }
    }

    return new MultiSet(result)
  }
}

/**
 * This function extracts the prefix from a value.
 * @param value - The value to extract the prefix from.
 * @returns The prefix and the suffix.
 */
// Prefixes are Map keys, so they compare as a Map does: NaN equals NaN.
function isSamePrefix(a: unknown, b: unknown): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b))
}

function getPrefix<TValue, TPrefix>(value: TValue): TPrefix | NO_PREFIX {
  // If the value is an array and the first element is a string or number, then the
  // first element is the prefix. This is used to distinguish between values without
  // the need for hashing unless there are multiple values for the same prefix.
  if (
    Array.isArray(value) &&
    (typeof value[0] === `string` ||
      typeof value[0] === `number` ||
      typeof value[0] === `bigint`)
  ) {
    return value[0] as TPrefix
  }
  return NO_PREFIX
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
