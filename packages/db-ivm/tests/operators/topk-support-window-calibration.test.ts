// Calibrations of the top-K support window oracle's signed-output checker.
// Each test feeds TopKRelation a planted wrong relation and requires it to
// reject the answer; no production operator runs. The production campaigns
// are in topk-support-window-oracle.test.ts.
import { expect, it } from 'vitest'
import { TopKRelation } from './topk-relation-oracle.js'
import {
  checkTopKComparisons,
  topKRecorder,
  topKReferences,
} from './topk-property-oracle.js'
import {
  keys,
  orderedKeys,
  selectedWindowKeys,
} from './topk-window-model-oracle.js'
import type { Key } from './topk-window-model-oracle.js'
import type { Observation } from '../../../db/tests/oracle-property.js'

// The oracle accepts different implementation measurements while retaining
// its semantic comparisons. Diagnostics cannot shift their reference positions.
it(`accepts diagnostic variation and still rejects wrong selected rows`, () => {
  for (const reads of [[], [`limit`], [`comparator`, `limit`, `limit`]]) {
    const trace: Array<Observation> = []
    const recorder = topKRecorder((checkpoint, value) =>
      trace.push({ checkpoint, value }),
    )
    recorder.at(`accessor receiver`)
    recorder.diagnostic(`option reads before pipe`, reads)
    recorder.record(`selected rows`, [1, 2], [1, 2], true)
    recorder.diagnostic(`initial load comparisons`, { comparisons: 1000 })
    recorder.record(`reported window size`, 2, 2)
    const references = topKReferences(undefined, trace)
    expect(references).toEqual([[1, 2], 2])
    expect(checkTopKComparisons(undefined, trace, references).kind).toBe(`pass`)
    const corrupted = trace.map((entry) =>
      entry.checkpoint === `accessor receiver` &&
      (entry.value as { law: string }).law.startsWith(`selected rows`)
        ? { ...entry, value: { ...(entry.value as object), actual: [2, 1] } }
        : entry,
    )
    expect(checkTopKComparisons(undefined, corrupted, references).kind).toBe(
      `violation`,
    )
  }
})

it(`accepts balanced redundant deltas while preserving indices and weight`, () => {
  const relation = new TopKRelation<number>()
  const entry: [number, [{ id: number; value: string }, string]] = [
    1,
    [{ id: 1, value: `row` }, `a0`],
  ]
  relation.add([[entry, 1]])
  relation.expectRows([[1, 1, `row`]])
  relation.add([
    [entry, 1],
    [entry, -1],
  ])
  relation.expectRows([[1, 1, `row`]])
  expect(relation.indicesByKey().get(1)).toBe(`a0`)
  relation.add([[entry, 1]])
  expect(() => relation.expectRows([[1, 1, `row`]])).toThrow()
})

// Rival interpretations must disagree with the rank predicate. Feed their
// wrong rows to the same signed-output checker; no production helper supplies
// the expected answer, and no output normalization removes the distinction.
it(`rejects reversed and shifted rank windows`, () => {
  const present = orderedKeys.slice(0, 3)
  for (const window of [
    { offset: 1, limit: 1 },
    { offset: 1, limit: 2 },
  ]) {
    const expected = selectedWindowKeys(present, window).map(
      (key): [Key, number, string] => [key, 10 - keys.indexOf(key), `tie`],
    )
    const wrong =
      window.limit === 1
        ? present.slice(0, window.limit)
        : present.slice(window.offset).reverse()
    const relation = new TopKRelation<Key>()
    relation.add(
      wrong.map((key, index) => [
        [key, [{ id: 10 - keys.indexOf(key), value: `tie` }, `a${index}`]],
        1,
      ]),
    )
    expect(() => relation.expectRows(expected)).toThrow()
  }
})

it.each([-2, 2])(
  `rejects excess signed weight %s across a moved window`,
  (weight) => {
    const check = (corrupt: boolean) => {
      const relation = new TopKRelation<Key>()
      relation.add([[[1, [{ id: 9, value: `tie` }, `a0`]], 1]])
      relation.expectRows([[1, 9, `tie`]])
      relation.add([
        [
          [1, [{ id: 9, value: `tie` }, `a0`]],
          corrupt && weight < 0 ? weight : -1,
        ],
        [
          [`1`, [{ id: 8, value: `tie` }, `a1`]],
          corrupt && weight > 0 ? weight : 1,
        ],
      ])
      relation.expectRows([[`1`, 8, `tie`]])
    }
    check(false)
    expect(() => check(true)).toThrowError(
      expect.objectContaining({ name: `AssertionError` }),
    )
  },
)
