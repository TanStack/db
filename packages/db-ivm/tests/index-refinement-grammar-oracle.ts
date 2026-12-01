// The history grammar of the Index refinement oracle. The law, model,
// production driver, and check are in index-refinement-oracle.property.test.ts;
// index-refinement-grammar.test.ts checks this grammar's fixed-seed census.
// This module registers no tests and has no side effects.
import { fc } from '@fast-check/vitest'

export type Prefix = number | string | bigint
export type Value = [Prefix, number | string] | number | string
export type Addition = { key: `k1` | `k2`; value: Value; multiplicity: number }

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------

const prefixes: ReadonlyArray<Prefix> = [
  Number.NaN,
  0,
  -0,
  1,
  `1`,
  BigInt(1),
  `a`,
]

const valueArbitrary: fc.Arbitrary<Value> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.tuple(
      fc.constantFrom(...prefixes),
      fc.constantFrom(0, 1, `x`),
    ),
  },
  fc.constantFrom<Value>(5, 6, `u`),
)

// Reusing earlier values lets histories cancel what they added.
export const historyArbitrary: fc.Arbitrary<Array<Addition>> = fc
  .array(
    fc.record({
      key: fc.constantFrom(`k1` as const, `k2` as const),
      value: valueArbitrary,
      // Zero is one weight class with two legal numeric representations.
      multiplicity: fc.oneof(
        { weight: 4, arbitrary: fc.constantFrom(-2, -1, 1, 2) },
        { weight: 1, arbitrary: fc.constantFrom(-0, 0) },
      ),
      repeat: fc.option(fc.nat({ max: 11 }), { nil: undefined }),
    }),
    { maxLength: 17 },
  )
  .map(
    (steps) => {
      const additions: Array<Addition> = []
      for (const { key, value, multiplicity, repeat } of steps) {
        const earlier =
          repeat === undefined
            ? undefined
            : additions[repeat % (additions.length || 1)]
        additions.push(
          earlier === undefined
            ? { key, value, multiplicity }
            : {
                key: earlier.key,
                value: earlier.value,
                multiplicity: -earlier.multiplicity,
              },
        )
      }
      return additions
    },
    (candidate: unknown) => {
      if (!Array.isArray(candidate))
        throw new Error(`Expected addition history`)
      // Encode each addition directly; replay need not rediscover repeat links.
      return (candidate as Array<Addition>).map(
        ({ key, value, multiplicity }) => ({
          key,
          value,
          multiplicity: multiplicity as -2 | -1 | 0 | 1 | 2,
          repeat: undefined,
        }),
      )
    },
  )

// The neutral prefix reaches zero on absent and present keys, then restores
// empty source state before preserving the generated signed history.
export function withZeroSupportPrefix(
  additions: Array<Addition>,
): Array<Addition> {
  const value = additions[0]?.value ?? 5
  return [
    { key: `k1`, value, multiplicity: 0 },
    { key: `k1`, value, multiplicity: 1 },
    { key: `k1`, value, multiplicity: -0 },
    { key: `k1`, value, multiplicity: -1 },
    ...additions.slice(0, 12),
  ]
}

// Distinct values can retain nonzero weights even while their key's total is
// zero. Restore empty source state before the original generated history.
export function withCancelledMultiplicityPrefix(
  additions: Array<Addition>,
): Array<Addition> {
  const value = additions[0]?.value ?? 5
  const peer = value === 5 ? 6 : 5
  return [
    { key: `k1`, value, multiplicity: 1 },
    { key: `k1`, value: peer, multiplicity: -1 },
    { key: `k1`, value: peer, multiplicity: 1 },
    { key: `k1`, value, multiplicity: -1 },
    ...additions.slice(0, 12),
  ]
}
