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
 * **Multiple values**: PrefixMap partitions by prefix. Unprefixed values
 * share the NO_PREFIX bucket. A bucket holds one tuple directly, or a plain
 * Map from value hashes to tuples when several values share that prefix.
 * ```
 * IndexMap['key'] → PrefixMap { 'prefix1' → [value1, mult1], NO_PREFIX → Map{...} }
 * ```
 *
 * ## Dynamic Evolution
 *
 * A second distinct value promotes the single tuple to a PrefixMap. A second
 * distinct value under one prefix promotes that prefix's tuple to a hash map.
 * The single-value path avoids both maps and hashing.
 *
 * Prefixes extracted from array values: `['prefix', 'suffix']` → prefix='prefix'
 */

import { MultiSet } from './multiset.js'
import { hash } from './hashing/index.js'
import type { Hash } from './hashing/index.js'

// We use a symbol to represent the absence of a prefix, unprefixed values a stored
// against this key.
const NO_PREFIX = Symbol(`NO_PREFIX`)
type NO_PREFIX = typeof NO_PREFIX

// A single value is a tuple of the value and the multiplicity.
type SingleValue<TValue> = [TValue, number]

// Base map type: one row directly, or rows partitioned by prefix.
type IndexMap<TKey, TValue, TPrefix> = Map<
  TKey,
  SingleValue<TValue> | PrefixMap<TValue, TPrefix>
>

// Multiple rows use a plain map partitioned by prefix.
type PrefixMap<TValue, TPrefix> = Map<
  TPrefix | NO_PREFIX,
  SingleValue<TValue> | ValueMap<TValue>
>

// Third-level buckets need no class: Index admission owns their update path.
type ValueMap<TValue> = Map<Hash, SingleValue<TValue>>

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
   * - only when there are multiple values for a given prefix do we fall back to a
   *   hash to identify identical values, storing them in a third level value map.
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
    // Join and reduce read each selected bucket once per changed key.
    const mapOrSingleValue = this.#inner.get(key)
    if (mapOrSingleValue === undefined) return []
    if (isSingleValue(mapOrSingleValue)) return [mapOrSingleValue]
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

  /** Iterate keys without reading their value buckets. */
  keys(): IterableIterator<TKey> {
    return this.#inner.keys()
  }

  /**
   * This method adds a value to the index.
   * @param key - The key to add the value to.
   * @param valueTuple - The value tuple [value, multiplicity] to add to the index.
   */
  addValue(key: TKey, valueTuple: SingleValue<TValue>) {
    const [value, multiplicity] = valueTuple
    // If the multiplicity is 0, do nothing
    if (multiplicity === 0) return

    // Update consolidated multiplicity tracking
    const presence = this.#consolidatedMultiplicity
    if (presence) {
      const newConsolidatedMultiplicity =
        (presence.get(key) || 0) + multiplicity
      if (newConsolidatedMultiplicity === 0) {
        presence.delete(key)
      } else {
        presence.set(key, newConsolidatedMultiplicity)
      }
    }

    const mapOrSingleValue = this.#inner.get(key)

    if (mapOrSingleValue === undefined) {
      // First value for this key
      this.#inner.set(key, valueTuple)
      return
    }

    if (isSingleValue(mapOrSingleValue)) {
      // Handle transition from single value to map
      this.#handleSingleValueTransition(
        key,
        mapOrSingleValue,
        value,
        multiplicity,
      )
      return
    }

    const prefix = getPrefix<TValue, TPrefix>(value)
    const valueMapOrSingleValue = mapOrSingleValue.get(prefix)

    if (isSingleValue(valueMapOrSingleValue)) {
      const [currentValue, currentMultiplicity] = valueMapOrSingleValue
      const currentPrefix = getPrefix<TValue, TPrefix>(currentValue)

      if (!isSamePrefix(currentPrefix, prefix)) {
        throw new Error(`Mismatching prefixes, this should never happen`)
      }

      if (
        currentValue === value ||
        (this.#prefixIdentity && prefix !== NO_PREFIX) ||
        hash(currentValue) === hash(value)
      ) {
        // Same value, update multiplicity
        writeValue(
          mapOrSingleValue,
          prefix,
          value,
          currentMultiplicity + multiplicity,
        )
      } else {
        // Different suffixes, need to create ValueMap
        const valueMap = new Map<Hash, SingleValue<TValue>>()
        valueMap.set(hash(currentValue), valueMapOrSingleValue)
        valueMap.set(hash(value), [value, multiplicity])
        mapOrSingleValue.set(prefix, valueMap)
      }
    } else if (valueMapOrSingleValue === undefined) {
      // No existing value for this prefix
      mapOrSingleValue.set(prefix, [value, multiplicity])
    } else {
      // The prefix selects this hash bucket. Sum its stored value's weight.
      const hashKey = hash(value)
      const current = valueMapOrSingleValue.get(hashKey)
      const next = (current?.[1] ?? 0) + multiplicity
      writeValue(valueMapOrSingleValue, hashKey, value, next)
      if (valueMapOrSingleValue.size === 0) mapOrSingleValue.delete(prefix)
    }

    if (mapOrSingleValue.size === 0) this.#inner.delete(key)
  }

  /** Promote a single row to a prefix map when a distinct row arrives. */
  #handleSingleValueTransition(
    key: TKey,
    currentSingleValue: SingleValue<TValue>,
    newValue: TValue,
    multiplicity: number,
  ) {
    const [currentValue, currentMultiplicity] = currentSingleValue

    // Check for exact same value (reference equality)
    if (currentValue === newValue) {
      writeValue(this.#inner, key, newValue, currentMultiplicity + multiplicity)
      return
    }

    // Get prefixes for both values
    const newPrefix = getPrefix<TValue, TPrefix>(newValue)
    const currentPrefix = getPrefix<TValue, TPrefix>(currentValue)

    // Check if they're the same value by prefix/suffix comparison
    if (
      isSamePrefix(currentPrefix, newPrefix) &&
      ((this.#prefixIdentity && newPrefix !== NO_PREFIX) ||
        hash(currentValue) === hash(newValue))
    ) {
      writeValue(this.#inner, key, newValue, currentMultiplicity + multiplicity)
      return
    }

    // Distinct values share a prefix map; unprefixed rows use NO_PREFIX.
    const prefixMap = new Map<
      TPrefix | NO_PREFIX,
      SingleValue<TValue> | ValueMap<TValue>
    >()
    if (isSamePrefix(currentPrefix, newPrefix)) {
      const valueMap = new Map<Hash, SingleValue<TValue>>()
      valueMap.set(hash(currentValue), currentSingleValue)
      valueMap.set(hash(newValue), [newValue, multiplicity])
      prefixMap.set(currentPrefix, valueMap)
    } else {
      prefixMap.set(currentPrefix, currentSingleValue)
      prefixMap.set(newPrefix, [newValue, multiplicity])
    }
    this.#inner.set(key, prefixMap)
  }

  /**
   * This method appends another index to the current index.
   * @param other - The index to append to the current index.
   */
  append(other: Index<TKey, TValue>): void {
    for (const key of other.#inner.keys()) {
      for (const value of other.get(key)) this.addValue(key, value)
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
    // Index buckets contain only nonzero weights.
    // We want to iterate over the smaller of the two indexes to reduce the
    // number of operations we need to do.
    if (this.size <= other.size) {
      for (const key of this.keys()) {
        if (!other.has(key)) continue
        const otherValues = other.get(key)
        for (const [val1, mul1] of this.get(key)) {
          for (const [val2, mul2] of otherValues) {
            result.push([[key, [val1, val2]], mul1 * mul2])
          }
        }
      }
    } else {
      for (const key of other.keys()) {
        if (!this.has(key)) continue
        const values = this.get(key)
        for (const [val2, mul2] of other.get(key)) {
          for (const [val1, mul1] of values) {
            result.push([[key, [val1, val2]], mul1 * mul2])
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
const isSingleValue = Array.isArray as <TValue>(
  value: unknown,
) => value is SingleValue<TValue>

// All tuple buckets erase zero support and otherwise retain the latest value.
function writeValue<K, V>(
  map: {
    set: (key: K, value: SingleValue<V>) => unknown
    delete: (key: K) => boolean
  },
  key: K,
  value: V,
  next: number,
): void {
  if (next === 0) map.delete(key)
  else map.set(key, [value, next])
}
