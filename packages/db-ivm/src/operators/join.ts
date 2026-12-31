import { BinaryOperator, DifferenceStreamWriter } from '../graph.js'
import { StreamBuilder } from '../d2.js'
import { MultiSet } from '../multiset.js'
import { Index } from '../indexes.js'
import type { DifferenceStreamReader } from '../graph.js'
import type { IStreamBuilder, KeyValue, PipedOperator } from '../types.js'

export type JoinType = `inner` | `left` | `right` | `full` | `anti`

/**
 * Each index tracks the total weight per key. Outer joins emit unmatched
 * rows when the opposite weight reaches zero, and retract them on a first match.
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
    const deltaA = Index.fromMultiSets<K, V1>(
      this.inputAMessages() as Array<MultiSet<[K, V1]>>,
    )
    const deltaB = Index.fromMultiSets<K, V2>(
      this.inputBMessages() as Array<MultiSet<[K, V2]>>,
    )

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

        // Multiplying two retractions would publish a positive copy of
        // the old pair. Only surviving left rows can join the right delta.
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
      if (mode !== `anti`) indexA.join(deltaB, results)
      if (indexB.size === 0) this.#indexB = deltaB
      else indexB.append(deltaB)
      if (mode !== `anti`) deltaA.join(this.#indexB, results)
      if (indexA.size === 0) this.#indexA = deltaA
      else indexA.append(deltaA)
    }
    emitOuter(this.#indexA, this.#indexB, false)

    if (results.getInner().length > 0) {
      this.output.sendData(results)
    }
  }
}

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
    // A changed key must wait for its updated rows when the last match leaves.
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
    // A newly unmatched group includes siblings absent from the delta.
    for (const key of delta.keys()) {
      if (!otherIndex.hasPresence(key))
        emit(otherDelta.hasPresence(key) ? index : delta, key, 1)
    }
  }
}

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
