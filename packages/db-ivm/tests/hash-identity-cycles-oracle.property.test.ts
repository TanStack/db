/**
 * # Do cyclic values keep D2 value identity?
 *
 * This oracle owns D2 value identity for cyclic values, checked on what
 * `equalHashValues` and `hash` return or throw. It owns `hash`,
 * `equalHashValues`, and `registerOpaqueHash` in `src/hashing/hash.ts`.
 *
 * ```ts
 * equalHashValues(cyclic, sameCyclic) // → true, when both are built from one cyclic spec
 * equalHashValues(cyclic, changed)    // → false, when one leaf differs
 * hash(cyclic)                        // → throws TypeError "Cannot hash cyclic structural values"
 * ```
 *
 * `equalHashValues` compares two values without a digest and permits cycles:
 * a pair it has met before closes a cycle. `hash` rejects a cyclic value with
 * `TypeError: Cannot hash cyclic structural values`, because a digest that
 * depends on where a cycle is entered would give one value two hashes.
 *
 * Laws, for each constructed cyclic pair:
 *
 * - Two values built from one cyclic spec compare equal (`equality`).
 * - The value whose one leaf is replaced by a sentinel that no pool value
 *   equals compares unequal (`inequality`).
 * - `hash` of a cyclic value throws that `TypeError` (`cycle rejection`).
 * - Every law runs in the native module and in a copy whose type markers all
 *   share one hash number.
 *
 * Authority: the method comments in `src/hashing/hash.ts` and the value
 * identity rules documented in hash-identity-oracle.property.test.ts.
 *
 * Why its own file: a design that loses the memo of compared pairs in
 * `compareHashValues` loops forever on a cyclic pair. A test file that hangs
 * records no verdict, so while the cyclic property shared a file with the
 * acyclic pair properties, that design escaped the work bound which sees it on
 * the shared-subtree history of `ivm.hash-identity-shared`. Here only this
 * file hangs under such a design, and the acyclic file still judges it.
 *
 * Limits: cycles run through arrays, Map values, Sets, and plain objects.
 * Cycles through other carriers, and pairs that differ only in a back-edge
 * target, would need a bisimulation model.
 */
import { describe } from 'vitest'
import { fc } from '@fast-check/vitest'
import {
  differs,
  oracleProperty,
  pass,
} from '../../db/tests/oracle-property.js'
import {
  SENTINEL,
  nodes,
  num,
  primitiveArb,
} from './hash-identity-grammar-oracle.js'
import { MODULES, realize } from './hash-identity-values.js'
import type { Spec } from './hash-identity-grammar-oracle.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'

// ---------------------------------------------------------------------------
// Cyclic histories. A back edge points at a container ancestor. The unequal
// side replaces one primitive leaf with SENTINEL, which no pool value equals.

type CyclicPair = { spec: Spec; changed: Spec; seeds: [number, number] }

const cyclicArb: fc.Arbitrary<CyclicPair> = fc
  .tuple(
    fc.constantFrom(`array`, `map`, `set`, `obj`),
    fc.array(fc.oneof(primitiveArb, fc.constant(null)), {
      minLength: 1,
      maxLength: 3,
    }),
    fc.nat(2),
    fc.nat(),
    fc.nat(),
  )
  .map(([kind, leaves, depth, left, right]) => {
    // A chain of containers `depth + 1` deep, with a back edge from the
    // innermost container to one of its ancestors.
    const up = (left % (depth + 1)) + 1
    const children = (inner: Array<Spec>): Spec =>
      kind === `array`
        ? { k: `array`, items: inner }
        : kind === `map`
          ? {
              k: `map`,
              entries: inner.map((child, i) => [
                { k: `str`, v: `k${i}` },
                child,
              ]),
            }
          : kind === `set`
            ? { k: `set`, items: inner }
            : {
                k: `obj`,
                entries: inner.map((child, i) => [`k${i}`, child]),
                syms: [],
              }
    const leafSpecs = leaves.map((leaf) => leaf ?? num(1))
    let spec = children([...leafSpecs, { k: `back`, up }])
    for (let level = 0; level < depth; level++) spec = children([spec])
    const [, replace] = nodes(spec).find(
      ([node]) =>
        node.k !== `back` &&
        node.k !== `array` &&
        node.k !== `set` &&
        node.k !== `map` &&
        node.k !== `obj`,
    )!
    return {
      spec,
      changed: replace({ k: `str`, v: SENTINEL }),
      seeds: [left, right] as [number, number],
    }
  })

// ---------------------------------------------------------------------------
// Production driver and refinement check.

type Observe = (checkpoint: string, value: unknown) => void

function driveCyclicPair(
  { spec, changed, seeds }: CyclicPair,
  observe: Observe,
): void {
  const left = realize(spec, seeds[0])
  const same = realize(spec, seeds[1])
  const other = realize(changed, seeds[1])
  for (const module of MODULES) {
    // A throw from equality is observed under `completion`, like the acyclic
    // driver's; only the hash call below is promised to throw.
    try {
      observe(`${module.name} equality`, {
        kind: `equality`,
        actual: module.equalHashValues(left, same),
      })
      observe(`${module.name} inequality`, {
        kind: `inequality`,
        actual: module.equalHashValues(left, other),
      })
    } catch (error) {
      observe(`${module.name} completion`, {
        kind: `completion`,
        actual:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
      })
    }
    // A thrown TypeError is an observation promised by this cyclic-value law.
    // Only this hash call is captured; realization and equality errors escape.
    let rejection = false
    try {
      module.hash(left)
    } catch (error) {
      rejection =
        error instanceof TypeError &&
        error.message === `Cannot hash cyclic structural values`
    }
    observe(`${module.name} cycle rejection`, {
      kind: `cycle rejection`,
      actual: rejection,
    })
  }
}

function expectedCyclicPair() {
  return {
    equality: true,
    inequality: false,
    [`cycle rejection`]: true,
    completion: true,
  }
}
function checkCyclicPair(
  _plan: CyclicPair,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof expectedCyclicPair>,
): Verdict {
  for (const { checkpoint, value } of trace) {
    const actual = value as { kind: keyof typeof expected; actual: unknown }
    const mismatch = differs(
      checkpoint,
      actual.kind,
      actual.actual,
      expected[actual.kind],
    )
    if (mismatch) return mismatch
  }
  return pass
}

describe(`hash identity oracle: cyclic values`, () => {
  oracleProperty({
    id: `ivm.hash-identity-cycles`,
    law: {
      statement: `Constructed equal cyclic values compare equal, the changed cyclic value differs, and hashing rejects with the existing cyclic-structural-value TypeError.`,
      authority: `The existing cyclic value-identity contract documented above.`,
      limits: `The original array/Map/Set/object cyclic spec and leaf-replacement grammar; no arbitrary graph-shape claim is added.`,
    },
    owns: [
      `src/hashing/hash.ts#hash`,
      `src/hashing/hash.ts#equalHashValues`,
      `src/hashing/hash.ts#registerOpaqueHash`,
    ],
    histories: { arbitrary: cyclicArb, runs: 300, fixedSeeds: [2026930] },
    model: expectedCyclicPair,
    driver: driveCyclicPair,
    check: checkCyclicPair,
  })
})
