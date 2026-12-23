/**
 * # Is a hidden property invisible to equality whatever its name?
 *
 * This oracle owns D2 value identity for objects that differ only in a
 * non-enumerable own property, checked on what `equalHashValues` and `hash`
 * return. It owns `hash` and `equalHashValues` in `src/hashing/hash.ts`.
 *
 * ```ts
 * equalHashValues(left, right) // → true, and true with the sides swapped, when only a hidden property differs
 * hash(left)                   // → the same digest as hash(right), when only a hidden property differs
 * ```
 *
 * D2 value identity reads the enumerable own properties of an object and
 * nothing else (rule 9 in hash-identity-oracle.property.test.ts): a
 * non-enumerable own property does not count, whatever its name or value.
 *
 * Law, for each generated pair: two plain objects with the same enumerable
 * fields compare equal and hash equal (`equality`, `hash consequence`), under
 * the native module and the colliding-marker copy, although each side carries
 * a non-enumerable own property named `undefined` with a different value.
 *
 * Why the name `undefined`, and why its own file: a comparison that walks its
 * key list reads `keys[position]`, and one past the end that read is
 * `undefined`. A design that never leaves a finished frame then looks up the
 * property named `undefined` on both bodies. When those two hidden values
 * differ, that design returns false, which this law rejects; when they are
 * equal or absent, it loops forever, and a test file that hangs records no
 * verdict at all. So every history here gives the two sides different hidden
 * values, and no history nests an object, so each comparison under that
 * design ends at its root frame with a wrong answer instead of hanging. The
 * acyclic and cyclic hash identity oracles keep the broader grammar, where the
 * same design hangs.
 *
 * Authority: the value-identity rules of hash-identity-oracle.property.test.ts
 * and the method comments in `src/hashing/hash.ts`.
 *
 * The property also declares a work bound of 1 (law `work bound`): no test
 * may evaluate one site more than the shipped code does. Its histories are
 * comparisons of two flat objects and their hashes, so a comparison that
 * evaluates one more site per such pair, for example one that asks whether
 * the second value is an array after the first was not, fails it.
 *
 * Limits: flat objects of up to four number or string fields; one hidden
 * property per side. Nested objects and hidden symbol keys stay with the main
 * grammar.
 */
import { describe } from 'vitest'
import { fc } from '@fast-check/vitest'
import {
  differs,
  oracleProperty,
  pass,
} from '../../db/tests/oracle-property.js'
import { MODULES } from './hash-identity-values.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'

type Field = { k: `num`; v: number } | { k: `str`; v: string }
type HiddenHistory = {
  fields: Array<Field>
  hidden: number
  // The right side's hidden value is `hidden + gap`, so the two never agree.
  gap: number
}
const KEYS = [`a`, `b`, `c`, `d`]
const hiddenArb: fc.Arbitrary<HiddenHistory> = fc.record({
  fields: fc.array(
    fc.oneof(
      fc.record({
        k: fc.constant(`num` as const),
        v: fc.integer({ min: -3, max: 3 }),
      }),
      fc.record({
        k: fc.constant(`str` as const),
        v: fc.string({ maxLength: 3 }),
      }),
    ),
    { maxLength: 4 },
  ),
  hidden: fc.nat(9),
  gap: fc.integer({ min: 1, max: 9 }),
})

// Production driver: build the two sides, give each its hidden property, and
// read equality both ways and the hash consequence under both modules.
function buildSide(fields: ReadonlyArray<Field>, hidden: number): object {
  const value: Record<string, unknown> = {}
  fields.forEach((field, index) => {
    value[KEYS[index]!] = field.v
  })
  Object.defineProperty(value, `undefined`, { value: hidden })
  return value
}
function driveHidden(
  { fields, hidden, gap }: HiddenHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const left = buildSide(fields, hidden)
  const right = buildSide(fields, hidden + gap)
  for (const module of MODULES) {
    observe(`equality, ${module.name}`, {
      kind: `equality`,
      actual: module.equalHashValues(left, right),
    })
    observe(`symmetry, ${module.name}`, {
      kind: `equality`,
      actual: module.equalHashValues(right, left),
    })
    observe(`hash, ${module.name}`, {
      kind: `hash consequence`,
      actual: Object.is(module.hash(left), module.hash(right)),
    })
  }
}
// The model: the hidden property never counts, so every pair is equal.
const expectedHidden = () => true
function checkHidden(
  _history: HiddenHistory,
  trace: ReadonlyArray<Observation>,
  expected: boolean,
): Verdict {
  for (const { checkpoint, value } of trace) {
    const actual = value as { kind: string; actual: unknown }
    const mismatch = differs(checkpoint, actual.kind, actual.actual, expected)
    if (mismatch) return mismatch
  }
  return pass
}

describe(`hash identity oracle: hidden properties`, () => {
  oracleProperty({
    id: `ivm.hash-identity-hidden`,
    law: {
      statement: `Two plain objects with the same enumerable fields compare equal both ways and hash equal, although each carries a non-enumerable own property named undefined with a different value; no test evaluates more sites than the shipped code's work bound allows.`,
      authority: `D2 value identity rule 9 (hash-identity-oracle.property.test.ts): the prototype and non-enumerable properties do not count.`,
      limits: `Flat objects of up to four number or string fields with one hidden property per side; nested objects and hidden symbol keys stay with the main grammar.`,
    },
    owns: [`src/hashing/hash.ts#hash`, `src/hashing/hash.ts#equalHashValues`],
    histories: { arbitrary: hiddenArb, runs: 300, fixedSeeds: [2026932] },
    // Work bound (law `work bound`, maintainer decision 2026-11-12; work
    // counting is a law, 2026-11-30). A ratio of 1 rejects any extra site
    // evaluation: these histories are flat object comparisons and their
    // hashes, so a comparison that tests one more site per pair of objects,
    // such as asking whether the second value is an array after the first was
    // not, fails it.
    work: { ratio: 1 },
    model: expectedHidden,
    driver: driveHidden,
    check: checkHidden,
    calibrations: [
      {
        name: `rejects an equality that reads the hidden property`,
        law: `equality`,
        corrupt: (trace) =>
          trace.map((entry) =>
            (entry.value as { kind: string }).kind === `equality`
              ? { ...entry, value: { kind: `equality`, actual: false } }
              : entry,
          ),
      },
    ],
  })
})
