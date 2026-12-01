// A census of the Index refinement oracle's grammar. It samples the fixed
// campaign of index-refinement-oracle.property.test.ts (the same seed and run
// count) and counts histories with a negative NaN-prefixed addition
// beside earlier values. It runs no production code, so it tests the grammar.
import { fc } from '@fast-check/vitest'
import { describe, expect, it } from 'vitest'
import { oracleFixedSeed } from '../../db/tests/oracle-config.js'
import {
  historyArbitrary,
  withCancelledMultiplicityPrefix,
  withZeroSupportPrefix,
} from './index-refinement-grammar-oracle.js'

describe(`Index refinement oracle`, () => {
  // This census counts a negative NaN-prefix addition with a differing
  // earlier value. The production oracle, rather than this census, checks sums.
  it(`generates negative NaN-prefix additions beside earlier values`, () => {
    const sample = fc.sample(
      historyArbitrary,
      oracleFixedSeed(20260930, { numRuns: 300 }),
    )
    const reached = sample.filter((additions) =>
      additions.some(
        (addition, step) =>
          Array.isArray(addition.value) &&
          Number.isNaN(addition.value[0]) &&
          addition.multiplicity < 0 &&
          additions
            .slice(0, step)
            .some((earlier) => earlier.value !== addition.value),
      ),
    )
    expect(reached.length).toBeGreaterThan(10)
  })
})

it(`takes back generated histories and neutral prefixes with either zero sign`, () => {
  for (const history of fc.sample(
    historyArbitrary,
    oracleFixedSeed(20260930, { numRuns: 300 }),
  )) {
    expect(historyArbitrary.canShrinkWithoutContext(history)).toBe(true)
    expect(
      historyArbitrary.canShrinkWithoutContext(withZeroSupportPrefix(history)),
    ).toBe(true)
    expect(
      historyArbitrary.canShrinkWithoutContext(
        withCancelledMultiplicityPrefix(history),
      ),
    ).toBe(true)
  }
})
