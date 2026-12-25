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
 * External post-delta index backing for one side of a join.
 * When supplied, JoinOperator probes this backing directly instead of
 * maintaining a duplicate in-memory Index copy for that side.
 */
export type JoinSideBacking<K, V> = {
  /** Return all live `[value, multiplicity]` entries for `key` in post-delta state. */
  lookup: (key: K, sampleValue?: unknown) => Array<[V, number]>
  /** Return total consolidated multiplicity for `key` in post-delta state. */
  count: (key: K, sampleValue?: unknown) => number
}

export type JoinOptions<K, V1, V2> = {
  backingA?: JoinSideBacking<K, V1>
  backingB?: JoinSideBacking<K, V2>
}

/**
 * Operator that joins two input streams using direct join algorithms
 */
export class JoinOperator<K, V1, V2> extends BinaryOperator<
  [K, V1] | [K, V2] | [K, [V1, V2]] | [K, [V1 | null, V2 | null]]
> {
  #indexA = new Index<K, V1>()
  #indexB = new Index<K, V2>()
  #mode: JoinType
  #backingA: JoinSideBacking<K, V1> | undefined
  #backingB: JoinSideBacking<K, V2> | undefined

  constructor(
    inputA: DifferenceStreamReader<[K, V1]>,
    inputB: DifferenceStreamReader<[K, V2]>,
    output: DifferenceStreamWriter<any>,
    mode: JoinType = `inner`,
    options?: JoinOptions<K, V1, V2>,
  ) {
    super(inputA, inputB, output)
    this.#mode = mode
    this.#backingA = options?.backingA
    this.#backingB = options?.backingB
  }

  run(): void {
    const messagesA = this.inputAMessages() as Array<MultiSet<[K, V1]>>
    const messagesB = this.inputBMessages() as Array<MultiSet<[K, V2]>>
    const backingA = this.#backingA
    const backingB = this.#backingB
    const mode = this.#mode

    // Fast path: right side is externally index-backed and only a single
    // left-side MultiSet arrived (no right-side deltas). Probe backingB
    // directly without allocating a deltaA Index or running deep comparisons.
    if (backingB && messagesB.length === 0 && messagesA.length === 1) {
      const inner = messagesA[0]!.getInner()
      if (inner.length === 0) return
      const out: Array<[[K, [V1 | null, V2 | null]], number]> = []
      const indexA = this.#indexA
      const emitLeftNull = mode === `left` || mode === `full`
      for (const [[key, value], multiplicity] of inner) {
        if (multiplicity === 0) continue
        if (mode === `anti`) {
          if (backingB.count(key, value) === 0) {
            out.push([[key, [value, null]], multiplicity])
          }
        } else {
          const matched = backingB.lookup(key, value)
          if (matched.length > 0) {
            for (const [bVal, bMult] of matched) {
              out.push([[key, [value, bVal]], multiplicity * bMult])
            }
          } else if (emitLeftNull) {
            out.push([[key, [value, null]], multiplicity])
          }
        }
        if (!backingA) {
          indexA.addValue(key, [value, multiplicity])
        }
      }
      if (out.length > 0) {
        this.output.sendData(new MultiSet(out))
      }
      return
    }

    // Build deltas from input messages
    const deltaA = Index.fromMultiSets<K, V1>(messagesA)
    const deltaB = Index.fromMultiSets<K, V2>(messagesB)

    // Early-out if nothing changed
    if (deltaA.size === 0 && deltaB.size === 0) return

    const results = new MultiSet<[K, [V1 | null, V2 | null]]>()
    const indexA = this.#indexA
    const indexB = this.#indexB
    let needsConsolidate = false

    // When a side is externally backed, its probe sees post-delta state (S_new).
    // ΔA⋈B_old + A_old⋈ΔB + ΔA⋈ΔB = ΔA⋈B_have + A_have⋈ΔB + coeff*(ΔA⋈ΔB),
    // where coeff = 1 - (+!!backingA) - (+!!backingB).
    if (mode !== `anti`) {
      if (deltaA.size > 0) {
        if (backingB) joinDeltaWithBacking(deltaA, backingB, false, results)
        else deltaA.join(indexB, results)
      }
      if (deltaB.size > 0) {
        if (backingA) joinDeltaWithBacking(deltaB, backingA, true, results)
        else indexA.join(deltaB, results)
      }
      if (deltaA.size > 0 && deltaB.size > 0) {
        const coeff = 1 - (backingA ? 1 : 0) - (backingB ? 1 : 0)
        if (coeff === 1) {
          deltaA.join(deltaB, results)
        } else if (coeff === -1) {
          const neg = deltaA.join(deltaB)
          const target = results.getInner()
          for (const [pair, mult] of neg.getInner()) {
            target.push([pair, -mult])
          }
          needsConsolidate = true
        }
      }
    }
    if (mode === `left` || mode === `full` || mode === `anti`) {
      if (
        emitOuterResults(
          deltaA,
          indexA,
          backingA,
          deltaB,
          indexB,
          backingB,
          results,
          true,
        )
      ) {
        needsConsolidate = true
      }
    }
    if (mode === `right` || mode === `full`) {
      if (
        emitOuterResults(
          deltaB,
          indexB,
          backingB,
          deltaA,
          indexA,
          backingA,
          results,
          false,
        )
      ) {
        needsConsolidate = true
      }
    }

    // Update retained in-memory indexes only for non-backed sides.
    if (!backingA) {
      if (indexA.size === 0) this.#indexA = deltaA
      else indexA.append(deltaA)
    }
    if (!backingB) {
      if (indexB.size === 0) this.#indexB = deltaB
      else indexB.append(deltaB)
    }

    // Send results
    const finalResults = needsConsolidate ? results.consolidate() : results
    if (finalResults.getInner().length > 0) {
      this.output.sendData(finalResults)
    }
  }
}

function joinDeltaWithBacking<K, VOuter, VInner>(
  delta: Index<K, VOuter>,
  backing: JoinSideBacking<K, VInner>,
  swap: boolean,
  results: MultiSet<any>,
): void {
  const out = results.getInner()
  for (const key of delta.keys()) {
    const outerEntries = delta.get(key)
    if (outerEntries.length === 0) continue
    const innerEntries = backing.lookup(key, outerEntries[0]![0])
    if (innerEntries.length === 0) continue
    for (const [outerVal, outerMult] of outerEntries) {
      for (const [innerVal, innerMult] of innerEntries) {
        out.push([
          [key, swap ? [innerVal, outerVal] : [outerVal, innerVal]],
          outerMult * innerMult,
        ])
      }
    }
  }
}

/**
 * Emit the null-extended rows of one side of an outer join. `delta` and
 * `index`/`backing` hold that side's rows, and `otherDelta` and
 * `otherIndex`/`otherBacking` hold the rows that would match them. With `left`,
 * the side is the left input, so its row comes first in the result pair.
 * Returns true when subtracted post-delta entries require consolidation.
 */
function emitOuterResults<K, V>(
  delta: Index<K, V>,
  index: Index<K, V>,
  backing: JoinSideBacking<K, V> | undefined,
  otherDelta: Index<K, unknown>,
  otherIndex: Index<K, unknown>,
  otherBacking: JoinSideBacking<K, unknown> | undefined,
  results: MultiSet<any>,
  left: boolean,
): boolean {
  let needsConsolidate = false
  const add = (key: K, value: V, multiplicity: number) =>
    results.add([key, left ? [value, null] : [null, value]], multiplicity)

  // Emit unmatched rows from this side's delta
  for (const key of delta.keys()) {
    const entries = delta.get(key)
    if (entries.length === 0) continue
    const finalMultiplicity = otherBacking
      ? otherBacking.count(key, entries[0]![0])
      : otherIndex.getConsolidatedMultiplicity(key) +
        otherDelta.getConsolidatedMultiplicity(key)

    if (finalMultiplicity === 0) {
      for (const [value, multiplicity] of entries) {
        add(key, value, multiplicity)
      }
    }
  }

  // Handle presence transitions from the other side's changes
  for (const key of otherDelta.getPresenceKeys()) {
    const otherDeltaMult = otherDelta.getConsolidatedMultiplicity(key)
    let after: number
    let sampleOther: unknown
    if (otherBacking) {
      const otherEntries = otherDelta.get(key)
      if (otherEntries.length === 0) continue
      sampleOther = otherEntries[0]![0]
      after = otherBacking.count(key, sampleOther)
    } else {
      after = otherIndex.getConsolidatedMultiplicity(key) + otherDeltaMult
    }
    const before = after - otherDeltaMult

    // Skip transition handling if presence doesn't flip (both zero or both non-zero)
    if ((before === 0) === (after === 0)) continue

    const sign = before === 0 ? -1 : 1
    if (backing) {
      if (sampleOther === undefined) {
        const otherEntries = otherDelta.get(key)
        sampleOther = otherEntries[0]?.[0]
      }
      for (const [value, multiplicity] of backing.lookup(key, sampleOther)) {
        add(key, value, sign * multiplicity)
      }
      // backing reflects S_new = S_old + delta; subtract delta to recover S_old.
      if (delta.has(key)) {
        for (const [value, multiplicity] of delta.get(key)) {
          add(key, value, -sign * multiplicity)
        }
        needsConsolidate = true
      }
    } else {
      for (const [value, multiplicity] of index.get(key)) {
        add(key, value, sign * multiplicity)
      }
    }
  }

  return needsConsolidate
}

/**
 * Joins two input streams
 * @param other - The other stream to join with
 * @param type - The type of join to perform
 * @param options - Optional external index backings to avoid duplicating state
 */
export function join<
  K,
  V1 extends (T extends KeyValue<infer _KT, infer VT> ? VT : never),
  V2,
  T,
>(
  other: IStreamBuilder<KeyValue<K, V2>>,
  type: JoinType = `inner`,
  options?: JoinOptions<K, V1, V2>,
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
      options,
    )
    stream.graph.addOperator(operator)
    return output
  }
}
