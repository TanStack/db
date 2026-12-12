import { expect } from 'vitest'
import { MessageTracker } from '../test-utils.js'
import type { MultiSet } from '../../src/multiset.js'

/**
 * # What does the signed top-K oracle remember?
 *
 * A top-K operator emits signed changes. A positive weight inserts one entry.
 * A negative weight retracts one matching entry. The oracle adds these weights
 * across all messages and keeps nonzero residue.
 *
 * This checker requires weight one for every live entry. Fractional string
 * indexes are opaque, so the oracle checks only their strict order.
 *
 * This model covers finite scalar keys, string indexes, and rows with numeric
 * IDs and string values. It does not define identity for rich or cyclic values.
 */

type Row = { id: number; value: string }
type Entry<K> = [K, [Row, string]]
type Expected<K> = Array<[K, number, string]>

// Native owners can record the original comparisons before an assertion
// throws. Other consumers retain the same checker and failure behavior.
export type TopKComparisonRecorder = (
  observation: string,
  actual: unknown,
  expected: unknown,
  structural?: boolean,
) => void

// Identity includes every scalar field that can distinguish two modeled
// entries. A zero weight removes an entry. Every other weight stays visible to
// the checker, including negative and duplicate residue.
export class TopKRelation<K extends string | number | null> {
  constructor(private readonly record?: TopKComparisonRecorder) {}
  private entries = new Map<string, { entry: Entry<K>; weight: number }>()

  add(messages: Array<[Entry<K>, number]>) {
    for (const [[key, [row, index]], weight] of messages) {
      this.record?.(`integer weight`, Number.isInteger(weight), true)
      expect(Number.isInteger(weight)).toBe(true)
      // JSON encodes NaN as null, so reject it outside the model's domain.
      if (typeof key === `number`) {
        this.record?.(`finite key`, Number.isFinite(key), true)
        expect(Number.isFinite(key)).toBe(true)
      }
      const identity = JSON.stringify([key, row.id, row.value, index])
      const next = (this.entries.get(identity)?.weight ?? 0) + weight
      if (next === 0) this.entries.delete(identity)
      else
        this.entries.set(identity, {
          entry: [key, [{ id: row.id, value: row.value }, index]],
          weight: next,
        })
    }
  }

  // Full windows owe every supported row even where unlike sort values have
  // no prescribed relative order. IDs are unique in this receiving grammar;
  // sorting by them retains keys, payloads, multiplicity and index uniqueness.
  expectMembers(expected: Expected<K>) {
    const rows = [...this.entries.values()]
    for (const row of rows) {
      this.record?.(`unit live weight`, row.weight, 1)
      expect(row.weight).toBe(1)
    }
    const actual = rows
      .map(({ entry: [key, [row]] }): [K, number, string] => [
        key,
        row.id,
        row.value,
      ])
      .sort((a, b) => a[1] - b[1])
    const members = [...expected].sort((a, b) => a[1] - b[1])
    this.record?.(`supported members`, actual, members, true)
    expect(actual).toEqual(members)
    const indices = rows.map(({ entry }) => entry[1][1])
    this.record?.(`unique live indices`, new Set(indices).size, indices.length)
    expect(new Set(indices).size).toBe(indices.length)
    for (const index of indices) {
      this.record?.(`string index`, typeof index, `string`)
      expect(typeof index).toBe(`string`)
    }
  }

  indicesByKey(): Map<K, string> {
    return new Map(
      Array.from(this.entries.values(), ({ entry: [key, [, index]] }) => [
        key,
        index,
      ]),
    )
  }

  expectRows(expected: Expected<K>) {
    const rows = [...this.entries.values()]
    for (const row of rows) {
      this.record?.(`unit live weight`, row.weight, 1)
      expect(row.weight).toBe(1)
    }
    rows.sort((a, b) =>
      a.entry[1][1] < b.entry[1][1]
        ? -1
        : a.entry[1][1] > b.entry[1][1]
          ? 1
          : 0,
    )
    this.record?.(
      `selected rows`,
      rows.map(({ entry: [key, [row]] }) => [key, row.id, row.value]),
      expected,
      true,
    )
    expect(
      rows.map(({ entry: [key, [row]] }) => [key, row.id, row.value]),
    ).toEqual(expected)
    const indices = rows.map(({ entry }) => entry[1][1])
    for (const index of indices) {
      this.record?.(`string index`, typeof index, `string`)
      expect(typeof index).toBe(`string`)
    }
    for (let i = 1; i < indices.length; i++) {
      this.record?.(`strict index order`, indices[i - 1]! < indices[i]!, true)
      expect(indices[i - 1]! < indices[i]!).toBe(true)
    }
  }
}

// MessageTracker counts transferred weighted deltas and can reset. The semantic
// relation must persist across that reset so later checks include earlier changes.
export class TopKMessageTracker<
  K extends string | number | null,
> extends MessageTracker<Entry<K>> {
  readonly relation = new TopKRelation<K>()

  override addMessage(message: MultiSet<Entry<K>>) {
    this.relation.add(message.getInner())
    super.addMessage(message)
  }
}
