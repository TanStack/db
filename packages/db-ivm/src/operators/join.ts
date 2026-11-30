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
 * 1. **Build deltas**: Create delta indexes from input messages using `Index.fromMultiSet()`
 * 2. **Inner results**: Emit `ΔA⋈B_old + A_old⋈ΔB + ΔA⋈ΔB` (matched pairs)
 * 3. **Outer results**: For unmatched rows, emit null-extended tuples:
 *    - New unmatched rows from deltas (when opposite side empty)
 *    - Presence transitions: when key goes `0→>0` (retract nulls) or `>0→0` (emit nulls)
 * 4. **Update state**: Append deltas to indexes (consolidated multiplicity tracking automatic)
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
 * - Provides O(1) presence checks through `index.getConsolidatedMultiplicity(key)`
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
 * - **No temp copying**: Uses `(A⊎ΔA)⋈ΔB = A⋈ΔB ⊎ ΔA⋈ΔB` distributive property
 * - **Early-out checks**: Skip phases when no deltas present
 * - **Zero-entry pruning**: Keep maps compact, O(distinct keys) memory
 * - **Final presence logic**: Avoid emit→retract churn within same tick
 *
 * ## Correctness
 *
 * - **Ordering**: Pre-append snapshots for emissions, post-emit state updates
 * - **Presence**: Key matched iff mass ≠ 0, transitions trigger null handling
 * - **Bag semantics**: Proper multiplicity handling including negatives
 */

import { BinaryOperator } from '../graph.js'
import { binaryOperator } from '../unary-operator.js'
import { MultiSet } from '../multiset.js'
import { Index } from '../indexes.js'
import type {
  DifferenceStreamReader,
  DifferenceStreamWriter,
} from '../graph.js'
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
    id: number,
    inputA: DifferenceStreamReader<[K, V1]>,
    inputB: DifferenceStreamReader<[K, V2]>,
    output: DifferenceStreamWriter<any>,
    mode: JoinType = `inner`,
  ) {
    super(id, inputA, inputB, output)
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
    if (deltaA.size + deltaB.size === 0) return

    const results = new MultiSet<any>()

    // Emit inner results (all modes except anti)
    if (this.#mode !== `anti`) {
      // Emit the three standard delta terms: ΔA⋈B_old, A_old⋈ΔB, ΔA⋈ΔB
      if (deltaA.size > 0) results.extend(deltaA.join(this.#indexB))
      if (deltaB.size > 0) results.extend(this.#indexA.join(deltaB))
      if (deltaA.size > 0 && deltaB.size > 0)
        results.extend(deltaA.join(deltaB))
    }

    // Emit left outer/anti results
    if (
      this.#mode === `left` ||
      this.#mode === `full` ||
      this.#mode === `anti`
    ) {
      this.emitOuterResults(
        deltaA,
        deltaB,
        this.#indexA,
        this.#indexB,
        results,
        (value) => [value, null],
      )
    }

    // Emit right outer results
    if (this.#mode === `right` || this.#mode === `full`) {
      this.emitOuterResults(
        deltaB,
        deltaA,
        this.#indexB,
        this.#indexA,
        results,
        (value) => [null, value],
      )
    }

    // Update state and send results
    // IMPORTANT: All emissions use pre-append snapshots of indexA/indexB.
    // Now append ALL deltas to indices - this happens unconditionally for every key,
    // regardless of whether presence flipped. Consolidated multiplicity tracking is automatic.
    this.#indexA.append(deltaA)
    this.#indexB.append(deltaB)

    // Send results
    if (results.getInner().length > 0) {
      this.output.sendData(results)
    }
  }

  private emitOuterResults<V, Other>(
    delta: Index<K, V>,
    otherDelta: Index<K, Other>,
    installed: Index<K, V>,
    otherInstalled: Index<K, Other>,
    results: MultiSet<[K, [V1 | null, V2 | null]]>,
    extend: (value: V) => [V1 | null, V2 | null],
  ): void {
    // A changed row is unmatched when the opposite side's final mass is zero.
    if (delta.size)
      for (const [key, rows] of delta.entriesIterators()) {
        const finalMass =
          otherInstalled.getConsolidatedMultiplicity(key) +
          otherDelta.getConsolidatedMultiplicity(key)
        if (finalMass === 0) {
          for (const [value, weight] of rows) {
            results.add([key, extend(value)], weight)
          }
        }
      }

    // A peer presence transition changes the null extension of installed rows.
    // Both indexes still reflect the state before appending this turn's deltas.
    if (otherDelta.size)
      for (const key of otherDelta.getPresenceKeys()) {
        const before = otherInstalled.getConsolidatedMultiplicity(key)
        const after = before + otherDelta.getConsolidatedMultiplicity(key)
        if ((before === 0) === (after === 0)) continue
        for (const [value, weight] of installed.getIterator(key)) {
          results.add([key, extend(value)], before === 0 ? -weight : weight)
        }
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
  type?: JoinType,
): PipedOperator<T, KeyValue<K, [V1 | null, V2 | null]>> {
  return binaryOperator<
    KeyValue<K, V1>,
    KeyValue<K, V2>,
    KeyValue<K, [V1 | null, V2 | null]>,
    [JoinType | undefined]
  >(JoinOperator<K, V1, V2>, other, `join`, type) as PipedOperator<
    T,
    KeyValue<K, [V1 | null, V2 | null]>
  >
}
