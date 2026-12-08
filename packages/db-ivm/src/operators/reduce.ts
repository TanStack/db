import { UnaryOperator } from '../graph.js'
import { unaryOperator } from '../unary-operator.js'
import { MultiSet } from '../multiset.js'
import { Index } from '../indexes.js'
import { compareHashValues } from '../hashing/hash.js'
import type {
  DifferenceStreamReader,
  DifferenceStreamWriter,
} from '../graph.js'
import type { IStreamBuilder, KeyValue } from '../types.js'

/**
 * Exact structural equality: `Object.is` for primitives (preserving `-0` vs
 * `0`), `compareHashValues(..., true)` for structural bodies, prototype
 * identity, and own symbols (including non-enumerable symbols) across nested
 * objects and arrays. Stack-safe and cycle-safe.
 */
function sameExactValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  // Fast-reject tuples whose leading primitive (e.g. groupBy's prefix identity) differs.
  if (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length > 0 &&
    b.length > 0 &&
    (typeof a[0] !== `object` || a[0] === null) &&
    !Object.is(a[0], b[0])
  ) {
    return false
  }
  if (!compareHashValues(a, b, true)) return false

  // Object.is(a, b) was false and compareHashValues(a, b, true) returned true,
  // so both a and b are non-null objects.
  let visited: Map<object, Set<object>> | undefined
  const stack: Array<[object, object]> = [[a as object, b as object]]
  while (stack.length > 0) {
    const [left, right] = stack.pop()!
    // Distinct Date instances are never exact-equal (Date is mutable and
    // min/max promises the surviving member's Date instance).
    if (
      left instanceof Date ||
      Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)
    ) {
      return false
    }
    const peers = visited?.get(left)
    if (peers?.has(right)) continue
    if (peers) peers.add(right)
    else (visited ??= new Map()).set(left, new Set([right]))

    const leftSymbols = Object.getOwnPropertySymbols(left)
    const rightSymbols = Object.getOwnPropertySymbols(right)
    if (leftSymbols.length !== rightSymbols.length) return false
    for (const sym of leftSymbols) {
      if (!Object.prototype.hasOwnProperty.call(right, sym)) return false
      const lv = (left as Record<symbol, unknown>)[sym]
      const rv = (right as Record<symbol, unknown>)[sym]
      if (!Object.is(lv, rv)) {
        if (!compareHashValues(lv, rv, true)) return false
        stack.push([lv as object, rv as object])
      }
    }

    for (const key of Object.keys(left)) {
      const lv = (left as Record<string, unknown>)[key]
      const rv = (right as Record<string, unknown>)[key]
      if (lv !== rv && lv !== null && typeof lv === `object`) {
        stack.push([lv, rv as object])
      }
    }
  }
  return true
}

/** The key identity of a Map: SameValueZero, so NaN equals NaN; exact structural when enabled. */
function sameOutput(
  left: unknown,
  right: unknown,
  structural: boolean,
): boolean {
  if (left === right || (left !== left && right !== right)) return true
  if (!structural) return false
  return sameExactValue(left, right)
}

/**
 * Cancel exact net-zero batch deltas for a single key before mutating the
 * input index or re-running the reducer. When `prefixIdentity` is set, bucket
 * by prefix only to partition comparisons; entries still merge only under
 * `sameExactValue`.
 */
function cancelExactEntries<V>(
  entries: Array<[V, number]>,
  prefixIdentity: boolean,
): Array<[V, number]> | null {
  if (entries.length === 1) return entries
  if (entries.length === 2 && entries[0]![1] + entries[1]![1] === 0) {
    return sameExactValue(entries[0]![0], entries[1]![0]) ? null : entries
  }
  const buckets = new Map<unknown, Array<[V, number]>>()
  for (const [value, mult] of entries) {
    const bucketKey =
      prefixIdentity &&
      Array.isArray(value) &&
      (typeof value[0] === `string` ||
        typeof value[0] === `number` ||
        typeof value[0] === `bigint`)
        ? value[0]
        : undefined
    let bucket = buckets.get(bucketKey)
    if (!bucket) {
      bucket = [[value, mult]]
      buckets.set(bucketKey, bucket)
      continue
    }
    let merged = false
    for (let j = 0; j < bucket.length; j++) {
      if (sameExactValue(bucket[j]![0], value)) {
        const next = bucket[j]![1] + mult
        if (next === 0) bucket.splice(j, 1)
        else bucket[j] = [value, next]
        merged = true
        break
      }
    }
    if (!merged) bucket.push([value, mult])
  }
  const surviving: Array<[V, number]> = []
  for (const bucket of buckets.values()) {
    for (const entry of bucket) surviving.push(entry)
  }
  return surviving.length > 0 ? surviving : null
}

/** The value a Map stores as a key: -0 becomes 0. */
function asMapKey<T>(value: T): T {
  return (value === 0 ? 0 : value) as T
}

/**
 * Base operator for reduction operations (version-free)
 */
export class ReduceOperator<K, V1, V2> extends UnaryOperator<[K, V1], [K, V2]> {
  // Reduce never reads presence, so its indexes skip that bookkeeping.
  #index: Index<K, V1>
  #prefixIdentity: boolean
  #structuralOutput: boolean
  #indexOut = new Index<K, V2>({ trackPresence: false })
  #f: (values: Array<[V1, number]>) => Array<[V2, number]>

  constructor(
    inputA: DifferenceStreamReader<[K, V1]>,
    output: DifferenceStreamWriter<[K, V2]>,
    f: (values: Array<[V1, number]>) => Array<[V2, number]>,
    options?: ReduceOptions,
  ) {
    super(inputA, output)
    this.#prefixIdentity = options?.prefixIdentity ?? false
    this.#structuralOutput = options?.structuralOutput ?? false
    this.#index = new Index<K, V1>({ ...options, trackPresence: false })
    this.#f = f
  }

  run(): void {
    const messages: Array<Array<[[K, V1], number]>> = []
    let hasPositive = false
    let hasNegative = false
    for (const message of this.inputMessages()) {
      const inner = message.getInner()
      if (inner.length === 0) continue
      messages.push(inner)
      if (!(hasPositive && hasNegative)) {
        for (const [, m] of inner) {
          if (m > 0) hasPositive = true
          else if (m < 0) hasNegative = true
          if (hasPositive && hasNegative) break
        }
      }
    }
    if (messages.length === 0) return

    // Collect all input messages and update the index
    const keysTodo = new Set<K>()
    if (
      messages.length === 1 &&
      messages[0]!.length === 2 &&
      hasPositive &&
      hasNegative
    ) {
      // Fast path for a single-row update: avoid allocating byKey/buckets.
      const first = messages[0]![0]!
      const second = messages[0]![1]!
      if (
        first[1] + second[1] === 0 &&
        (first[0][0] === second[0][0] ||
          Object.is(first[0][0], second[0][0])) &&
        sameExactValue(first[0][1], second[0][1])
      ) {
        return
      }
      this.#index.addValue(first[0][0], [first[0][1], first[1]])
      keysTodo.add(first[0][0])
      this.#index.addValue(second[0][0], [second[0][1], second[1]])
      keysTodo.add(second[0][0])
    } else if (hasPositive && hasNegative) {
      const byKey = new Map<K, Array<[V1, number]>>()
      for (const inner of messages) {
        for (const [[key, value], multiplicity] of inner) {
          let list = byKey.get(key)
          if (!list) {
            list = []
            byKey.set(key, list)
          }
          list.push([value, multiplicity])
        }
      }
      for (const [key, entries] of byKey) {
        const surviving = cancelExactEntries(entries, this.#prefixIdentity)
        if (!surviving) continue
        for (const entry of surviving) {
          this.#index.addValue(key, entry)
        }
        keysTodo.add(key)
      }
    } else {
      for (const inner of messages) {
        for (const [[key, value], multiplicity] of inner) {
          this.#index.addValue(key, [value, multiplicity])
          keysTodo.add(key)
        }
      }
    }
    if (keysTodo.size === 0) return

    // For each key, compute the reduction and delta
    const result: Array<[[K, V2], number]> = []
    for (const key of keysTodo) {
      const curr = this.#index.get(key)
      const currOut = this.#indexOut.get(key)
      const out = this.#f(curr)

      // Most keys have at most one output before and after. Compare the two
      // directly, by the SameValueZero identity the maps below use.
      if (out.length <= 1 && currOut.length <= 1) {
        // Earlier outputs were stored as Map keys, so only the new one needs it.
        const before = currOut[0]
        const after = out[0]
        const value = after === undefined ? undefined : asMapKey(after[0])
        if (
          before !== undefined &&
          after !== undefined &&
          sameOutput(before[0], value, this.#structuralOutput)
        ) {
          const delta = after[1] - before[1]
          if (delta !== 0) {
            result.push([[key, before[0]], delta])
            this.#indexOut.addValue(key, [before[0], delta])
          }
          continue
        }
        if (before !== undefined) {
          result.push([[key, before[0]], -before[1]])
          this.#indexOut.addValue(key, [before[0], -before[1]])
        }
        if (after !== undefined && after[1] !== 0) {
          result.push([[key, value as V2], after[1]])
          this.#indexOut.addValue(key, [value as V2, after[1]])
        }
        continue
      }

      // Create maps for current and previous outputs using values directly as keys
      const newOutputMap = new Map<V2, number>()
      const oldOutputMap = new Map<V2, number>()

      // Process new output
      for (const [value, multiplicity] of out) {
        const existing = newOutputMap.get(value) ?? 0
        newOutputMap.set(value, existing + multiplicity)
      }

      // Process previous output
      for (const [value, multiplicity] of currOut) {
        const existing = oldOutputMap.get(value) ?? 0
        oldOutputMap.set(value, existing + multiplicity)
      }

      // First, emit removals for old values that are no longer present
      for (const [value, multiplicity] of oldOutputMap) {
        if (!newOutputMap.has(value)) {
          // Remove the old value entirely
          result.push([[key, value], -multiplicity])
          this.#indexOut.addValue(key, [value, -multiplicity])
        }
      }

      // Then, emit additions for new values that are not present in old
      for (const [value, multiplicity] of newOutputMap) {
        if (!oldOutputMap.has(value)) {
          // Add the new value only if it has non-zero multiplicity
          if (multiplicity !== 0) {
            result.push([[key, value], multiplicity])
            this.#indexOut.addValue(key, [value, multiplicity])
          }
        }
      }

      // Finally, emit multiplicity changes for values that were present and are still present
      for (const [value, newMultiplicity] of newOutputMap) {
        const oldMultiplicity = oldOutputMap.get(value)
        if (oldMultiplicity !== undefined) {
          const delta = newMultiplicity - oldMultiplicity
          // Only emit actual changes, i.e. non-zero deltas
          if (delta !== 0) {
            result.push([[key, value], delta])
            this.#indexOut.addValue(key, [value, delta])
          }
        }
      }
    }

    if (result.length > 0) {
      this.output.sendData(new MultiSet(result))
    }
  }
}

/** @internal groupBy's options; its producer must keep the identity exact. */
export type ReduceOptions = {
  /**
   * Input values are `[identity, value]` with a string or number identity
   * that determines the value: two inputs under one key with an equal
   * identity are equal. They merge without a structural hash.
   */
  prefixIdentity?: boolean
  /**
   * Compare single-output values with exact structural equality so a fresh
   * object equal to the previous output suppresses `-1`/`+1` churn.
   */
  structuralOutput?: boolean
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
