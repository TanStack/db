import { UnaryOperator } from '../graph.js'
import { unaryOperator } from '../unary-operator.js'
import { MultiSet } from '../multiset.js'
import { Index, sameKey } from '../indexes.js'
import { equalHashValues } from '../hashing/hash.js'
import type {
  DifferenceStreamReader,
  DifferenceStreamWriter,
} from '../graph.js'
import type { IStreamBuilder, KeyValue } from '../types.js'

// Sum by output identity. Map stores either sign of zero as +0.
function outputWeights<T>(entries: Array<[T, number]>): Map<T, number> {
  const weights = new Map<T, number>()
  for (const [value, weight] of entries)
    weights.set(value, (weights.get(value) ?? 0) + weight)
  return weights
}

/**
 * Base operator for reduction operations (version-free)
 */
export class ReduceOperator<K, V1, V2> extends UnaryOperator<[K, V1], [K, V2]> {
  // Reduce never reads presence, so its indexes skip that bookkeeping.
  #index: Index<K, V1>
  #indexOut = new Index<K, V2>({ trackPresence: false })
  #f: (values: Array<[V1, number]>) => Array<[V2, number]>

  constructor(
    inputA: DifferenceStreamReader<[K, V1]>,
    output: DifferenceStreamWriter<[K, V2]>,
    f: (values: Array<[V1, number]>) => Array<[V2, number]>,
    options?: ReduceOptions,
  ) {
    super(inputA, output)
    this.#index = new Index<K, V1>({ ...options, trackPresence: false })
    this.#f = f
  }

  run(): void {
    // Collect all input messages and update the index
    const keysTodo = new Set<K>()
    for (const message of this.inputMessages()) {
      for (const [item, multiplicity] of message.getInner()) {
        const [key, value] = item
        this.#index.addValue(key, [value, multiplicity])
        keysTodo.add(key)
      }
    }

    // For each key, compute the reduction and delta
    const result: Array<[[K, V2], number]> = []
    const emit = (key: K, value: V2, delta: number) => {
      if (delta === 0) return
      result.push([[key, value], delta])
      this.#indexOut.addValue(key, [value, delta])
    }
    for (const key of keysTodo) {
      const curr = this.#index.get(key)
      const currOut = this.#indexOut.get(key)
      const out = this.#f(curr)

      // Most keys have at most one output before and after. Compare the two
      // directly, by the SameValueZero identity the maps below use.
      if (out.length <= 1 && currOut.length <= 1) {
        const before = currOut[0]
        const after = out[0]
        // Earlier outputs already have Map's +0 representation.
        const value = after?.[0]
        if (before && after && sameKey(before[0], value)) {
          emit(key, before[0], after[1] - before[1])
        } else {
          if (before) emit(key, before[0], -before[1])
          if (after) emit(key, (value === 0 ? 0 : value) as V2, after[1])
        }
        continue
      }

      // Keep removals, additions and weight changes in their original order.
      const next = outputWeights(out)
      const previous = outputWeights(currOut)
      for (const [value, weight] of previous)
        if (!next.has(value)) emit(key, value, -weight)
      for (const [value, weight] of next)
        if (!previous.has(value)) emit(key, value, weight)
      for (const [value, weight] of next) {
        const old = previous.get(value)
        if (old !== undefined) emit(key, value, weight - old)
      }
    }

    if (result.length > 0) {
      this.output.sendData(new MultiSet(result))
    }
  }
}

/** @internal groupBy's option; its producer must keep the identity exact. */
export type ReduceOptions = {
  /**
   * Input values are `[identity, value]` with a string or number identity
   * that determines the value: two inputs under one key with an equal
   * identity are equal. They merge without a structural hash.
   */
  prefixIdentity?: boolean
}

/**
 * Reduces the elements in the stream by key (version-free)
 */
export function reduce<
  KType extends (T extends KeyValue<infer K, infer _V> ? K : never),
  V1Type extends (T extends KeyValue<KType, infer V> ? V : never),
  R,
  T,
>(
  f: (values: Array<[V1Type, number]>) => Array<[R, number]>,
  options?: ReduceOptions,
) {
  return unaryOperator(ReduceOperator<KType, V1Type, R>, f, options) as (
    stream: IStreamBuilder<T>,
  ) => IStreamBuilder<KeyValue<KType, R>>
}

type SlotEntry<V> = {
  value: V
  count: number
}

type KeyedSlot<V> = {
  // Primary entry stored inline (the 99.9% single-value-per-slot case);
  // `extra` is allocated only when a slot holds multiple distinct values
  // concurrently (including temporary mid-tick cancelling pairs).
  value: V
  count: number
  extra: Array<SlotEntry<V>> | undefined
}

type KeyedGroup<S, V, R> = {
  // Fast inline slot for the common single-contributor group; promotes to
  // `multi` only when a second distinct slot key joins the same group.
  singleKey: S | undefined
  singleSlot: KeyedSlot<V> | undefined
  multi: Map<S, KeyedSlot<V>> | undefined
  hasEmitted: boolean
  emitted: R | undefined
}

function applySlotDelta<V>(
  slot: KeyedSlot<V>,
  value: V,
  multiplicity: number,
): boolean {
  if (slot.value === value || equalHashValues(slot.value, value)) {
    const next = slot.count + multiplicity
    if (next !== 0) {
      slot.count = next
      if (multiplicity > 0) slot.value = value
      return false
    }
    const extra = slot.extra
    if (extra === undefined || extra.length === 0) {
      return true
    }
    const promoted = extra.pop()!
    slot.value = promoted.value
    slot.count = promoted.count
    if (extra.length === 0) slot.extra = undefined
    return false
  }

  const extra = slot.extra
  if (extra === undefined) {
    slot.extra = [{ value, count: multiplicity }]
    return false
  }

  for (let i = 0; i < extra.length; i++) {
    const entry = extra[i]!
    if (entry.value === value || equalHashValues(entry.value, value)) {
      const next = entry.count + multiplicity
      if (next === 0) {
        const last = extra.pop()!
        if (i < extra.length) extra[i] = last
        if (extra.length === 0) slot.extra = undefined
      } else {
        entry.count = next
        if (multiplicity > 0) entry.value = value
      }
      return false
    }
  }

  extra.push({ value, count: multiplicity })
  return false
}

function pushSlotEntries<V>(slot: KeyedSlot<V>, out: Array<[V, number]>): void {
  out.push([slot.value, slot.count])
  const extra = slot.extra
  if (extra !== undefined) {
    for (const entry of extra) {
      out.push([entry.value, entry.count])
    }
  }
}

/**
 * Single-output keyed reduction partitioned by `(key, slotKey)`.
 *
 * Within each tick, retractions are applied before insertions so single-value
 * updates cancel cleanly without allocating intermediate `ValueMap`/`PrefixMap`
 * wrappers, while preserving exact `equalHashValues` multiset semantics within
 * every slot and eliminating `#indexOut` hashing.
 */
export class KeyedReduceOperator<K, S, V, R> extends UnaryOperator<
  [K, [S, V]],
  [K, R]
> {
  #groups = new Map<K, KeyedGroup<S, V, R>>()
  #f: (values: Array<[V, number]>) => R | undefined

  constructor(
    inputA: DifferenceStreamReader<[K, [S, V]]>,
    output: DifferenceStreamWriter<[K, R]>,
    f: (values: Array<[V, number]>) => R | undefined,
  ) {
    super(inputA, output)
    this.#f = f
  }

  #applyDelta(
    group: KeyedGroup<S, V, R>,
    slotKey: S,
    value: V,
    multiplicity: number,
  ): void {
    const multi = group.multi
    if (multi !== undefined) {
      const existing = multi.get(slotKey)
      if (existing === undefined) {
        multi.set(slotKey, { value, count: multiplicity, extra: undefined })
      } else if (applySlotDelta(existing, value, multiplicity)) {
        multi.delete(slotKey)
      }
      return
    }

    const singleSlot = group.singleSlot
    if (singleSlot === undefined) {
      group.singleKey = slotKey
      group.singleSlot = { value, count: multiplicity, extra: undefined }
      return
    }

    if (sameKey(group.singleKey, slotKey)) {
      if (applySlotDelta(singleSlot, value, multiplicity)) {
        group.singleKey = undefined
        group.singleSlot = undefined
      }
      return
    }

    // Second distinct slot key in this group: promote inline slot to Map.
    const map = new Map<S, KeyedSlot<V>>()
    map.set(group.singleKey as S, singleSlot)
    map.set(slotKey, { value, count: multiplicity, extra: undefined })
    group.multi = map
    group.singleKey = undefined
    group.singleSlot = undefined
  }

  run(): void {
    const messages = this.inputMessages()
    if (messages.length === 0) return

    const keysTodo = new Set<K>()
    let hasPositive = false

    // Pass 1: apply retractions (multiplicity < 0) first so single-slot updates
    // clear their old entry before the new value lands.
    for (const message of messages) {
      for (const [[key, [slotKey, value]], multiplicity] of message.getInner()) {
        if (multiplicity === 0) continue
        if (multiplicity > 0) {
          hasPositive = true
          continue
        }
        let group = this.#groups.get(key)
        if (!group) {
          group = {
            singleKey: undefined,
            singleSlot: undefined,
            multi: undefined,
            hasEmitted: false,
            emitted: undefined,
          }
          this.#groups.set(key, group)
        }
        this.#applyDelta(group, slotKey, value, multiplicity)
        keysTodo.add(key)
      }
    }

    // Pass 2: apply insertions (multiplicity > 0).
    if (hasPositive) {
      for (const message of messages) {
        for (const [
          [key, [slotKey, value]],
          multiplicity,
        ] of message.getInner()) {
          if (multiplicity <= 0) continue
          let group = this.#groups.get(key)
          if (!group) {
            group = {
              singleKey: undefined,
              singleSlot: undefined,
              multi: undefined,
              hasEmitted: false,
              emitted: undefined,
            }
            this.#groups.set(key, group)
          }
          this.#applyDelta(group, slotKey, value, multiplicity)
          keysTodo.add(key)
        }
      }
    }

    const result: Array<[[K, R], number]> = []
    for (const key of keysTodo) {
      const group = this.#groups.get(key)!
      const entries: Array<[V, number]> = []
      if (group.multi !== undefined) {
        for (const slot of group.multi.values()) {
          pushSlotEntries(slot, entries)
        }
      } else if (group.singleSlot !== undefined) {
        pushSlotEntries(group.singleSlot, entries)
      }

      const next = this.#f(entries)
      const hasNext = next !== undefined
      if (group.hasEmitted && hasNext && sameKey(group.emitted, next)) {
        continue
      }
      if (group.hasEmitted) {
        result.push([[key, group.emitted as R], -1])
      }
      if (hasNext) {
        const normalized = (next === 0 ? 0 : next) as R
        result.push([[key, normalized], 1])
        group.hasEmitted = true
        group.emitted = normalized
      } else {
        group.hasEmitted = false
        group.emitted = undefined
        if (
          group.singleSlot === undefined &&
          (group.multi === undefined || group.multi.size === 0)
        ) {
          this.#groups.delete(key)
        }
      }
    }

    if (result.length > 0) {
      this.output.sendData(new MultiSet(result))
    }
  }
}

/**
 * Single-output keyed reduction partitioned by `(key, slotKey)`.
 */
export function keyedReduce<K, S, V, R>(
  f: (values: Array<[V, number]>) => R | undefined,
): (
  stream: IStreamBuilder<KeyValue<K, [S, V]>>,
) => IStreamBuilder<KeyValue<K, R>> {
  return unaryOperator(KeyedReduceOperator<K, S, V, R>, f) as (
    stream: IStreamBuilder<KeyValue<K, [S, V]>>,
  ) => IStreamBuilder<KeyValue<K, R>>
}
