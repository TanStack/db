import { UnaryOperator } from '../graph.js'
import { unaryOperator } from '../unary-operator.js'
import { MultiSet } from '../multiset.js'
import { Index, sameKey } from '../indexes.js'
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
