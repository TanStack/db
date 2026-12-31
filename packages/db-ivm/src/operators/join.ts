/**
 * # Direct Join Algorithms for Incremental View Maintenance
 *
 * High-performance join operations implementing all join types (inner, left, right, full, anti)
 * with minimal state and optimized performance.
 *
 * ## Algorithm
 *
 * For each tick, the algorithm processes incoming changes (deltas) and emits join results:
 *
 * 1. Retract old unmatched rows on a first match.
 * 2. Remove departing left rows against the old right index.
 * 3. Join surviving left rows with the right delta, then update the right index.
 * 4. Add arriving left rows against the new right index.
 * 5. Emit unmatched rows from the updated indexes.
 *
 * **Consolidated multiplicity tracking** enables O(1) presence checks instead of scanning index buckets.
 *
 * ## State
 *
 * **Indexes** store the actual data:
 * - `indexA: Index<K, V1>` - all left-side rows accumulated over time
 * - `indexB: Index<K, V2>` - all right-side rows accumulated over time
 *
 * **Consolidated multiplicity tracking** (built into Index):
 * - Each Index maintains sum of multiplicities per key internally
 * - Provides O(1) presence checks: `index.hasPresence(key)` and `index.getConsolidatedMultiplicity(key)`
 * - Avoids scanning entire index buckets just to check if key has any rows
 *
 * ## Join Types
 *
 * - **Inner**: Standard delta terms only
 * - **Outer**: Inner results + null-extended unmatched rows with transition handling
 * - **Anti**: Unmatched rows only (no inner results)
 *
 * ## Key Optimizations
 *
 * - **No temporary result index**: Stage one changed key at a time
 * - **Early-out checks**: Skip phases when no deltas present
 * - **Zero-entry pruning**: Keep maps compact, O(distinct keys) memory
 * - **Final presence logic**: Avoid emit→retract churn within same tick
 *
 * ## Correctness
 *
 * - **Ordering**: Use the old rows for retractions and the new rows for additions
 * - **Presence**: Key matched iff mass ≠ 0, transitions trigger null handling
 * - **Bag semantics**: Proper multiplicity handling including negatives
 */

import { BinaryOperator, DifferenceStreamWriter } from '../graph.js'
import { StreamBuilder } from '../d2.js'
import { MultiSet } from '../multiset.js'
import { Index } from '../indexes.js'
import type { DifferenceStreamReader } from '../graph.js'
import type { IStreamBuilder, KeyValue, PipedOperator } from '../types.js'

/**
 * Type of join to perform
 */
export type JoinType = `inner` | `left` | `right` | `full` | `anti`

/**
 * Operator that joins two input streams using direct join algorithms
 */
export class JoinOperator<K, V1, V2> extends BinaryOperator<
  [K, V1] | [K, V2] | [K, [V1, V2]] | [K, [V1 | null, V2 | null]]
> {
  #indexA = new Index<K, V1>()
  #indexB = new Index<K, V2>()
  #mode: JoinType

  constructor(
    inputA: DifferenceStreamReader<[K, V1]>,
    inputB: DifferenceStreamReader<[K, V2]>,
    output: DifferenceStreamWriter<any>,
    mode: JoinType = `inner`,
  ) {
    super(inputA, inputB, output)
    this.#mode = mode
  }

  run(): void {
    // Build deltas from input messages
    const deltaA = Index.fromMultiSets<K, V1>(
      this.inputAMessages() as Array<MultiSet<[K, V1]>>,
    )
    const deltaB = Index.fromMultiSets<K, V2>(
      this.inputBMessages() as Array<MultiSet<[K, V2]>>,
    )

    // Early-out if nothing changed
    if (deltaA.size === 0 && deltaB.size === 0) return

    const results = new MultiSet<[K, [V1 | null, V2 | null]]>()
    const indexA = this.#indexA
    const indexB = this.#indexB

    const mode = this.#mode
    const emitOuter = (a: Index<K, V1>, b: Index<K, V2>, before: boolean) => {
      if (mode === `left` || mode === `full` || mode === `anti`)
        emitOuterResults(deltaA, a, deltaB, b, results, true, before)
      if (mode === `right` || mode === `full`)
        emitOuterResults(deltaB, b, deltaA, a, results, false, before)
    }
    emitOuter(indexA, indexB, true)

    if (mode !== `anti` && indexA.size && deltaA.size && deltaB.size) {
      const emit = (
        key: K,
        [left, weight]: [V1, number],
        rows: Array<[V2, number]>,
      ) => {
        for (const [right, count] of rows)
          results.add([key, [left, right]], weight * count)
      }
      for (const key of deltaA.keys()) {
        const changes = deltaA.get(key)
        const previous = indexB.get(key)
        const incoming = deltaB.get(key)
        if (!incoming.length) {
          for (const row of changes) {
            emit(key, row, previous)
            indexA.addValue(key, row)
          }
          continue
        }

        // Two retractions must not multiply into a positive old pair.
        // Match departing left rows against the old right bucket, surviving
        // rows against the right delta, and arrivals against the new bucket.
        const remaining = indexA.applyJoinDelta(key, changes)
        for (const row of changes)
          if (Math.sign(row[1]) === -1) emit(key, row, previous)
        for (const row of remaining) emit(key, row, incoming)
        indexB.applyJoinDelta(key, incoming)
        const next = indexB.get(key)
        for (const row of changes)
          if (Math.sign(row[1]) === 1) emit(key, row, next)
      }
      for (const key of deltaB.keys()) {
        if (deltaA.has(key)) continue
        const changes = deltaB.get(key)
        for (const row of indexA.get(key)) emit(key, row, changes)
        for (const row of changes) indexB.addValue(key, row)
      }
    } else {
      // An empty left index or a one-sided delta needs no partition.
      if (mode !== `anti`) indexA.join(deltaB, results)
      if (indexB.size === 0) this.#indexB = deltaB
      else indexB.append(deltaB)
      if (mode !== `anti`) deltaA.join(this.#indexB, results)
      if (indexA.size === 0) this.#indexA = deltaA
      else indexA.append(deltaA)
    }
    emitOuter(this.#indexA, this.#indexB, false)

    // Send results
    if (results.getInner().length > 0) {
      this.output.sendData(results)
    }
  }
}

/**
 * Emit the null-extended rows of one side of an outer join. `delta` and
 * `index` hold that side's rows, and `otherDelta` and `otherIndex` hold the
 * rows that would match them. With `left`, the side is the left input, so its
 * row comes first in the result pair.
 */
function emitOuterResults<K, V>(
  delta: Index<K, V>,
  index: Index<K, V>,
  otherDelta: Index<K, unknown>,
  otherIndex: Index<K, unknown>,
  results: MultiSet<any>,
  left: boolean,
  before: boolean,
): void {
  const emit = (source: Index<K, V>, key: K, sign: number) => {
    for (const [value, weight] of source.get(key))
      results.add([key, left ? [value, null] : [null, value]], sign * weight)
  }

  if (before) {
    // Retract old rows on the first match. When the last match leaves,
    // unchanged keys can emit their rows now. Changed keys must wait.
    for (const key of otherDelta.getPresenceKeys()) {
      const previous = otherIndex.getConsolidatedMultiplicity(key)
      if (previous === 0) emit(index, key, -1)
      else if (
        !delta.has(key) &&
        previous + otherDelta.getConsolidatedMultiplicity(key) === 0
      )
        emit(index, key, 1)
    }
  } else {
    // A newly unmatched key contributes its complete updated bucket.
    // A key that stayed unmatched contributes only its delta.
    for (const key of delta.keys()) {
      if (!otherIndex.hasPresence(key))
        emit(otherDelta.hasPresence(key) ? index : delta, key, 1)
    }
  }
}

/**
 * Joins two input streams
 * @param other - The other stream to join with
 * @param type - The type of join to perform
 */
export function join<
  K,
  V1 extends (T extends KeyValue<infer _KT, infer VT> ? VT : never),
  V2,
  T,
>(
  other: IStreamBuilder<KeyValue<K, V2>>,
  type: JoinType = `inner`,
): PipedOperator<T, KeyValue<K, [V1 | null, V2 | null]>> {
  return (
    stream: IStreamBuilder<T>,
  ): IStreamBuilder<KeyValue<K, [V1 | null, V2 | null]>> => {
    if (stream.graph !== other.graph) {
      throw new Error(`Cannot join streams from different graphs`)
    }
    const output = new StreamBuilder<KeyValue<K, [V1 | null, V2 | null]>>(
      stream.graph,
      new DifferenceStreamWriter<KeyValue<K, [V1 | null, V2 | null]>>(),
    )
    const operator = new JoinOperator<K, V1, V2>(
      stream.connectReader() as DifferenceStreamReader<KeyValue<K, V1>>,
      other.connectReader(),
      output.writer,
      type,
    )
    stream.graph.addOperator(operator)
    return output
  }
}
