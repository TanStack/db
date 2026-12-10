import { fc } from '@fast-check/vitest'
import { describe, expect, vi } from 'vitest'
import { currentStateAsChanges } from '../src/collection/change-events.js'
import { createCollection } from '../src/collection/index.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { createTransaction } from '../src/transactions.js'
import { buildCursor } from '../src/utils/cursor.js'
import { findIndexForField } from '../src/utils/index-optimization.js'
import { differs, oracleProperty, pass, violation } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import { withHistoryCleanup } from './optimistic-history-oracle.js'
import { orderBy } from './cursor-order-terms.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import type { Collection } from '../src/collection/index.js'
import type { CompareOptions } from '../src/query/builder/types.js'
import type { OrderBy } from '../src/query/ir.js'
import type {
  CollectionConfig,
  CurrentStateAsChangesOptions,
} from '../src/types.js'
import type { Term } from './cursor-order-terms.js'
import type {
  ConstructedHistory,
  Observation,
  ReadonlyHistory,
  Verdict,
} from './oracle-config.js'

/**
 * A cursor denotes the strict suffix after one ordered boundary. The
 * `CursorExpressions.whereFrom` API contract and the ordered-continuation
 * section of `query/live/ARCHITECTURE.md` authorize the leading-column
 * boundary and rejection of composite cursor values.
 *
 * The reference compares candidate and boundary tuples directly, with explicit
 * direction and null placement. Production builds an expression; the driver
 * evaluates that expression against candidate rows and requires the same
 * Boolean answer. Unsupported composite cursor construction must reject rather
 * than silently approximate it. A read of the public snapshot still checks
 * multi-term nullable ordering without claiming composite cursor support.
 * The grammar covers finite integers, null, undefined, one to four order
 * terms, and four public Collection rows read after collection.preload() fulfills.
 * The comparison cut is the return from collection.currentStateAsChanges(),
 * for zero, partial, full-size and unbounded prefixes. The leading expression
 * reads a stable nested getter; no unused root alias supplies the same value.
 * Constructed histories retain full ties and distinct leading values. The
 * latter distinguish reading the authored path from reading a missing alias.
 * Calibrations use named histories and let unrelated driver errors propagate.
 * It does not establish provider ordering, other value types, or a whole
 * paginated query's acquisition and publication behavior.
 *
 * The last property, `cursor.filtered-bounded-scan`, extends the public
 * snapshot law to a WHERE filter, optimistic state, and larger Collections,
 * and adds the comparison bound of a bounded scan. Its prose is beside it.
 * `cursor.filtered-bounded-scan-host` runs the same law over a plain host,
 * where the gap check can judge the scan's work. `cursor.indexed-snapshot`
 * reads the same plans through an index and with `optimizedOnly`, and
 * `cursor.refused-limit-message` reads the refused limit in each build.
 * `cursor.where-snapshot-failure` owns what a WHERE snapshot does when one
 * of its reads fails, and `cursor.throwing-order-read` what an ordered
 * snapshot does when the read of an order term throws. Their prose is beside
 * them, at the end of the file.
 */

const fixedSeed = 20260930

const termArbitrary = fc.record<Term>({
  direction: fc.constantFrom(`asc`, `desc`),
  nulls: fc.constantFrom(`first`, `last`),
})
const valueArbitrary = fc.oneof(
  fc.integer({ min: -2, max: 2 }),
  fc.constant(null),
  fc.constant(undefined),
)

const scalarTerms: Array<Term> = ([`asc`, `desc`] as const).flatMap(
  (direction) =>
    ([`first`, `last`] as const).map((nulls) => ({ direction, nulls })),
)
const scalarValues = [-2, -1, 0, 1, 2, null, undefined]
const broadScalarValue = fc.oneof(
  fc.integer(),
  fc.constant(null),
  fc.constant(undefined),
)

function compareValue(left: unknown, right: unknown, term: Term): number {
  if (left == null && right == null) return 0
  if (left == null) return term.nulls === `first` ? -1 : 1
  if (right == null) return term.nulls === `first` ? 1 : -1
  const compared = left === right ? 0 : left < right ? -1 : 1
  return term.direction === `asc` ? compared : -compared
}

function compareTuple(
  left: ReadonlyArray<unknown>,
  right: ReadonlyArray<unknown>,
  terms: ReadonlyArray<Term>,
): number {
  for (let index = 0; index < terms.length; index++) {
    const compared = compareValue(left[index], right[index], terms[index]!)
    if (compared !== 0) return compared
  }
  return 0
}

function row(values: ReadonlyArray<unknown>): Record<string, unknown> {
  return Object.fromEntries(
    values.map((value, index) => [`column${index}`, value]),
  )
}

function expectCursorDenotation(
  terms: ReadonlyArray<Term>,
  boundary: ReadonlyArray<unknown>,
  candidate: ReadonlyArray<unknown>,
  build: typeof buildCursor = buildCursor,
): void {
  if (terms.length === 0 || boundary.length !== 1) {
    oracleAssertion('expectCursorDenotation', () =>
      expect(() => build(orderBy(terms), [...boundary])).toThrow(
        `Only leading-column cursors are supported`,
      ),
    )
    return
  }
  const cursor = build(orderBy(terms), [...boundary])
  oracleAssertion('expectCursorDenotation', () => expect(cursor).toBeDefined())
  oracleAssertion('expectCursorDenotation', () =>
    expect(Boolean(evaluateReferenceExpression(cursor!, row(candidate)))).toBe(
      compareValue(candidate[0], boundary[0], terms[0]!) > 0,
    ),
  )
}

// Keep nullable mixed-direction ordering in the public snapshot read after
// preload fulfills, even though direct composite cursor construction is removed.
async function expectLocalTupleOrder(
  terms: ReadonlyArray<Term>,
  boundary: ReadonlyArray<unknown>,
  candidate: ReadonlyArray<unknown>,
  fault?:
    | `reverse-observed-order`
    | `repeat-one-leading-read`
    | `swap-final-tied-pair`
    | `zero-limit-is-unbounded`
    | `wrong-leading-path`,
): Promise<void> {
  const input = [
    { id: `candidate`, values: candidate },
    { id: `boundary`, values: boundary },
    { id: `later`, values: candidate },
    { id: `earlier`, values: boundary },
  ]
  const firstTermReads = new Map<string, number>()
  const collection = createCollection<
    { id: string; [key: string]: unknown },
    string
  >({
    getKey: (value) => value.id,
    autoIndex: `off`,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const { id, values } of input) {
          write({
            type: `insert`,
            value: {
              id,
              ...Object.fromEntries(
                values
                  .slice(1)
                  .map((value, index) => [`column${index + 1}`, value]),
              ),
              observed: {
                get first() {
                  firstTermReads.set(id, (firstTermReads.get(id) ?? 0) + 1)
                  return values[0]
                },
              },
            },
          })
        }
        commit()
        markReady()
      },
    },
  })
  return withHistoryCleanup(
    async () => {
      await collection.preload()
      // Stable ordering retains the public collection's iteration order
      // when every authored term ties.
      const byId = new Map(input.map((entry) => [entry.id, entry]))
      const expected = Array.from(collection.keys(), (id) => byId.get(id)!)
        .sort((left, right) => compareTuple(left.values, right.values, terms))
        .map(({ id }) => id)
      const order = orderBy(terms)
      order[0] = {
        ...order[0]!,
        expression: new PropRef(
          fault === `wrong-leading-path` ? [`column0`] : [`observed`, `first`],
        ),
      }
      // Zero/partial prefixes exercise truncation; full-size and unbounded snapshots also
      // expose the final tie group, whose order those prefixes cannot judge.
      for (const limit of [0, 1, 2, input.length, undefined]) {
        firstTermReads.clear()
        const actual = collection
          .currentStateAsChanges({
            orderBy: order,
            limit:
              fault === `zero-limit-is-unbounded` && limit === 0
                ? undefined
                : limit,
          })
          ?.map(({ key }) => key)
        oracleAssertion(`expectLocalTupleOrder at limit ${limit}`, () =>
          expect(
            fault === `reverse-observed-order` && limit === 2
              ? actual?.slice().reverse()
              : fault === `swap-final-tied-pair` && actual?.length === 4
                ? [actual[0], actual[1], actual[3], actual[2]]
                : actual,
          ).toEqual(expected.slice(0, limit)),
        )
        // The #2491 scan work target permits at most one read of the stable
        // leading value per row during one snapshot.
        const reads =
          fault === `repeat-one-leading-read`
            ? new Map([[input[0]!.id, 2]])
            : firstTermReads
        for (const { id } of input) {
          oracleAssertion(
            `stable leading order field reads for ${id} at limit ${limit}`,
            () => expect(reads.get(id) ?? 0).toBeLessThanOrEqual(1),
          )
        }
      }
    },
    () => [() => collection.cleanup()],
  )
}

// Width alternatives remain shrinkable without generator context, including
// the fixed histories used to bind calibrations.
const exactCursorArbitrary = fc.oneof(
  ...[1, 2, 3, 4].map((width) =>
    fc.tuple(
      fc.array(termArbitrary, { minLength: width, maxLength: width }),
      fc.array(valueArbitrary, { minLength: width, maxLength: width }),
      fc.array(valueArbitrary, { minLength: width, maxLength: width }),
    ),
  ),
)
const exactLocalOrderArbitrary = exactCursorArbitrary

const partialCursorArbitrary = fc
  .tuple(
    fc.array(termArbitrary, { minLength: 1, maxLength: 4 }),
    fc.array(valueArbitrary, { minLength: 1, maxLength: 4 }),
    fc.array(valueArbitrary, { minLength: 4, maxLength: 4 }),
  )
  .filter(([terms, boundary]) => terms.length !== boundary.length)

const scalarCursorArbitrary = fc.tuple(
  termArbitrary,
  broadScalarValue,
  broadScalarValue,
)

type CursorCase = [
  Array<Term>,
  Array<number | null | undefined>,
  Array<number | null | undefined>,
]

const allTermsTie = `all-authored-terms-tie`
const distinctLeadingValues = `distinct-leading-values`
const localOrderHistories = {
  states: [allTermsTie, distinctLeadingValues],
  constructed: [
    {
      name: `copy the generated boundary into the candidate's authored terms`,
      enters: [allTermsTie],
      build: ([terms, boundary, candidate]: CursorCase): CursorCase => [
        terms,
        boundary,
        candidate.map((value, index) =>
          index < terms.length ? boundary[index] : value,
        ),
      ],
    },
    {
      name: `distinct generated leading values use the authored nested path`,
      enters: [distinctLeadingValues],
      build: ([terms, boundary, candidate]: CursorCase): CursorCase => [
        terms,
        boundary,
        candidate.map((value, index) =>
          index === 0 ? (boundary[0] === 0 ? 1 : 0) : value,
        ),
      ],
    },
  ],
}

const assertScalarCursor = ([term, boundary, candidate]: [
  Term,
  number | null | undefined,
  number | null | undefined,
]) => expectCursorDenotation([term], [boundary], [candidate])

const assertCursorWidth = ([terms, boundary, candidate]: CursorCase) => {
  expectCursorDenotation(terms, boundary, candidate)
}

const assertLocalTupleOrder = ([terms, boundary, candidate]: CursorCase) =>
  expectLocalTupleOrder(terms, boundary, candidate)

const assertRepeatedCursor = (
  [terms, boundary]: CursorCase,
  build: typeof buildCursor = buildCursor,
) => {
  if (terms.length !== 1) {
    for (let attempt = 0; attempt < 2; attempt++) {
      oracleAssertion(`unsupported repeated cursor width`, () =>
        expect(() => build(orderBy(terms), [...boundary])).toThrow(
          `Only leading-column cursors are supported`,
        ),
      )
    }
    return
  }
  oracleAssertion(`repeated cursor construction`, () =>
    expect(build(orderBy(terms), [...boundary])).toEqual(
      build(orderBy(terms), [...boundary]),
    ),
  )
}

const cursorAuthority = `CursorExpressions.whereFrom API contract and ordered continuation in query/live/ARCHITECTURE.md`
const localOrderAuthority = `Collection.currentStateAsChanges orderBy and limit, stable Array.prototype.sort tie ordering, and the #2491 ordered-scan work target`

// The two width-two boundary values that a composite-width builder must reject.
const compositeTerm: Term = { direction: `asc`, nulls: `last` }

// The fixed public-snapshot history: a leading tie ordered by a nullable
// trailing term.
const localOrderFixed: CursorCase = [
  [
    { direction: `asc`, nulls: `last` },
    { direction: `desc`, nulls: `first` },
  ],
  [0, 1],
  [0, null],
]

// Boundary width distinguishes one-value continuation from rejected composite
// values; one value remains legal with several order terms. Direction reverses
// numeric order, null placement reverses null-versus-number order, and equal
// values distinguish a strict suffix from an inclusive one. A leading tie lets
// trailing terms determine local order. Null and undefined share a comparator
// position but remain distinct driver inputs. Fixed matrices reconstruct every
// option cell and small scalar pair; random campaigns extend the integer range.
// Empty cursor boundaries are outside these cursor-width grammars.
// A boundary with no order is the nearby invalid state.

describe(`buildCursor properties`, () => {
  oracleProperty({
    id: `cursor.scalar-matrix`,
    law: {
      statement: `A leading-column cursor denotes exactly the strict ordered suffix, including direction and null placement.`,
      authority: cursorAuthority,
      limits: `Every small scalar/null boundary and candidate pair under each of the four direction and null-placement cells.`,
    },
    owns: [`src/utils/cursor.ts#buildCursor`],
    histories: scalarTerms,
    label: ({ direction, nulls }) =>
      `checks every small scalar/null boundary for ${direction} / nulls ${nulls}`,
    resolve: (term) => ({ term }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`cursor.scalar-matrix`, plan, observe, () => {
        // All 49 pairs run under every option cell. Null and undefined remain
        // distinct driver inputs even though their ordering positions coincide.
        for (const boundary of scalarValues) {
          for (const candidate of scalarValues) {
            expectCursorDenotation([plan.term], [boundary], [candidate])
          }
        }
      }),
    check: forwardAssertionJudgment,
    // A constant predicate is a wrong builder: true admits the equal boundary
    // value, false drops the following one. The check must reject each.
    calibrations: scalarTerms.flatMap((term, index) => {
      const following = term.direction === `asc` ? 1 : -1
      const name = `rejects constant cursor predicates for ${term.direction} / nulls ${term.nulls}`
      return [
        {
          name: `${name}: constant true`,
          law: `cursor.scalar-matrix`,
          history: { enumerated: index },
          driver: (
            plan: { term: Term },
            observe: (checkpoint: string, value: unknown) => void,
          ) =>
            recordAssertionJudgment(
              `cursor.scalar-matrix`,
              plan,
              observe,
              () => {
                expectCursorDenotation([term], [0], [0], () => new Value(true))
              },
            ),
        },
        {
          name: `${name}: constant false`,
          law: `cursor.scalar-matrix`,
          history: { enumerated: index },
          driver: (
            plan: { term: Term },
            observe: (checkpoint: string, value: unknown) => void,
          ) =>
            recordAssertionJudgment(
              `cursor.scalar-matrix`,
              plan,
              observe,
              () => {
                expectCursorDenotation(
                  [term],
                  [0],
                  [following],
                  () => new Value(false),
                )
              },
            ),
        },
      ]
    }),
  })

  oracleProperty({
    id: `cursor.scalar-continuation`,
    law: {
      statement: `A leading-column cursor denotes exactly the strict ordered suffix, including direction and null placement.`,
      authority: `CursorExpressions.whereFrom API contract and ordered continuation in query/live/ARCHITECTURE.md`,
      limits: `The existing bounded nullable integer and order-term grammar; no provider ordering or paginated acquisition claim.`,
    },
    // What this oracle owns: the gap report judges buildCursor and its static
    // reference tree by this file's tests.
    owns: [`src/utils/cursor.ts#buildCursor`],
    histories: {
      arbitrary: scalarCursorArbitrary,
      runs: 400,
      fixedSeeds: [fixedSeed],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`cursor.scalar-continuation`, plan, observe, () =>
        assertScalarCursor(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `cursor.composite-width-matrix`,
    law: {
      statement: `One boundary value is supported; composite cursor values reject.`,
      authority: cursorAuthority,
      limits: `Composite widths 2, 3 and 4 with every term equal, under each of the four option cells.`,
    },
    owns: [`src/utils/cursor.ts#buildCursor`],
    histories: [2, 3, 4],
    label: (width) => `rejects composite width ${width} in every option cell`,
    resolve: (width) => ({ width }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `cursor.composite-width-matrix`,
        plan,
        observe,
        () => {
          for (const term of scalarTerms) {
            expectCursorDenotation(
              Array.from({ length: plan.width }, () => term),
              Array(plan.width).fill(0),
              Array(plan.width).fill(1),
            )
          }
        },
      ),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `rejects a builder that accepts two boundary values`,
        law: `cursor.composite-width-matrix`,
        history: { enumerated: 0 },
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `cursor.composite-width-matrix`,
            plan,
            observe,
            () => {
              expectCursorDenotation(
                [compositeTerm, compositeTerm],
                [0, 0],
                [1, 1],
                () => new Value(true),
              )
            },
          ),
      },
    ],
  })

  oracleProperty({
    id: `cursor.leading-boundary-matrix`,
    law: {
      statement: `One leading boundary value remains legal with several order terms.`,
      authority: cursorAuthority,
      limits: `Two, three and four ascending nulls-last terms with one boundary value and candidates above and below it.`,
    },
    owns: [`src/utils/cursor.ts#buildCursor`],
    histories: [2, 3, 4],
    label: (width) =>
      `accepts one leading boundary value for ${width} ordered terms`,
    resolve: (width) => ({ width }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `cursor.leading-boundary-matrix`,
        plan,
        observe,
        () => {
          const terms = Array.from({ length: plan.width }, () => ({
            direction: `asc` as const,
            nulls: `last` as const,
          }))
          expectCursorDenotation(terms, [0], Array(plan.width).fill(1))
          expectCursorDenotation(terms, [0], Array(plan.width).fill(-1))
        },
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `cursor.local-order-fixed`,
    law: {
      statement: `The public snapshot returns the stable ordered prefix and reads each row's stable leading order field at most once.`,
      authority: localOrderAuthority,
      limits: `One fixed leading-tie history with a nullable descending trailing term, which the generated width grammars cannot take back.`,
    },
    owns: [`src/collection/change-events.ts#currentStateAsChanges`],
    histories: [localOrderFixed],
    label: () =>
      `orders a leading tie by a nullable trailing term in the public snapshot after preload fulfills`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`cursor.local-order-fixed`, plan, observe, () =>
        assertLocalTupleOrder(plan.history),
      ),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `rejects two reads of one row even below the aggregate bound`,
        law: `cursor.local-order-fixed`,
        history: { enumerated: 0 },
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `cursor.local-order-fixed`,
            plan,
            observe,
            () =>
              expectLocalTupleOrder(
                ...localOrderFixed,
                `repeat-one-leading-read`,
              ),
          ),
      },
      {
        name: `rejects a reversed observed order`,
        law: `cursor.local-order-fixed`,
        history: { enumerated: 0 },
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `cursor.local-order-fixed`,
            plan,
            observe,
            async () => {
              const [terms, boundary, candidate] = localOrderFixed
              await expectLocalTupleOrder(
                terms,
                boundary,
                candidate,
                `reverse-observed-order`,
              )
            },
          ),
      },
    ],
  })

  oracleProperty({
    id: `cursor.exact-width`,
    law: {
      statement: `One boundary value is supported; composite cursor values reject.`,
      authority: `CursorExpressions.whereFrom API contract and ordered continuation in query/live/ARCHITECTURE.md`,
      limits: `The existing bounded nullable integer and order-term grammar; no provider ordering or paginated acquisition claim.`,
    },
    owns: [`src/utils/cursor.ts#buildCursor`],
    histories: {
      arbitrary: exactCursorArbitrary,
      runs: 300,
      fixedSeeds: [fixedSeed],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`cursor.exact-width`, plan, observe, () =>
        assertCursorWidth(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `cursor.exact-local-order`,
    law: {
      statement: `The public snapshot returns the stable ordered prefix and reads each row's stable leading order field at most once.`,
      authority: localOrderAuthority,
      limits: `The existing bounded nullable integer and order-term grammar; no provider ordering or paginated acquisition claim.`,
    },
    owns: [`src/collection/change-events.ts#currentStateAsChanges`],
    histories: {
      ...localOrderHistories,
      arbitrary: exactLocalOrderArbitrary,
      runs: 300,
      fixedSeeds: [fixedSeed],
      fixed: [
        {
          name: `nested leading values differ from an absent root alias`,
          history: [
            [
              { direction: `asc`, nulls: `first` },
              { direction: `asc`, nulls: `first` },
            ],
            [0, null],
            [undefined, undefined],
          ],
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: async (plan, observe) => {
      await recordAssertionJudgment(
        `cursor.exact-local-order`,
        plan,
        observe,
        () => assertLocalTupleOrder(plan.history),
      )
      const [terms, boundary, candidate] = plan.history
      if (compareTuple(candidate, boundary, terms) === 0) {
        observe(`reach`, allTermsTie)
      }
      if (compareValue(candidate[0], boundary[0], terms[0]!) !== 0) {
        observe(`reach`, distinctLeadingValues)
      }
    },
    check: forwardAssertionJudgment,
    calibrations: [
      ...([`zero-limit-is-unbounded`, `wrong-leading-path`] as const).map(
        (fault) => ({
          name: `rejects ${fault}`,
          law: `cursor.exact-local-order`,
          history: {
            constructed: `distinct generated leading values use the authored nested path`,
          },
          driver: (
            plan: { history: CursorCase },
            observe: (checkpoint: string, value: unknown) => void,
          ) =>
            recordAssertionJudgment(
              `cursor.exact-local-order`,
              plan,
              observe,
              () => expectLocalTupleOrder(...plan.history, fault),
            ),
        }),
      ),
      {
        name: `rejects swapping the final tied pair after a correct prefix`,
        law: `cursor.exact-local-order`,
        history: {
          constructed: `copy the generated boundary into the candidate's authored terms`,
        },
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `cursor.exact-local-order`,
            plan,
            observe,
            () =>
              expectLocalTupleOrder(...plan.history, `swap-final-tied-pair`),
          ),
      },
    ],
  })

  oracleProperty({
    id: `cursor.partial-width`,
    law: {
      statement: `One leading boundary value remains legal with several order terms; other mismatched widths reject.`,
      authority: `CursorExpressions.whereFrom API contract and ordered continuation in query/live/ARCHITECTURE.md`,
      limits: `The existing bounded nullable integer and order-term grammar; no provider ordering or paginated acquisition claim.`,
    },
    owns: [`src/utils/cursor.ts#buildCursor`],
    histories: {
      arbitrary: partialCursorArbitrary,
      runs: 200,
      fixedSeeds: [fixedSeed],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`cursor.partial-width`, plan, observe, () =>
        assertCursorWidth(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `cursor.partial-local-order`,
    law: {
      statement: `The public snapshot returns the stable ordered prefix and reads each row's stable leading order field at most once.`,
      authority: localOrderAuthority,
      limits: `The existing bounded nullable integer and order-term grammar; no provider ordering or paginated acquisition claim.`,
    },
    owns: [`src/collection/change-events.ts#currentStateAsChanges`],
    histories: {
      ...localOrderHistories,
      arbitrary: partialCursorArbitrary,
      runs: 200,
      fixedSeeds: [fixedSeed],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: async (plan, observe) => {
      await recordAssertionJudgment(
        `cursor.partial-local-order`,
        plan,
        observe,
        () => assertLocalTupleOrder(plan.history),
      )
      const [terms, boundary, candidate] = plan.history
      if (compareTuple(candidate, boundary, terms) === 0) {
        observe(`reach`, allTermsTie)
      }
      if (compareValue(candidate[0], boundary[0], terms[0]!) !== 0) {
        observe(`reach`, distinctLeadingValues)
      }
    },
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `cursor.repeat-construction`,
    law: {
      statement: `Repeated cursor construction returns the same expression or the same unsupported-width rejection.`,
      authority: `CursorExpressions.whereFrom API contract and ordered continuation in query/live/ARCHITECTURE.md`,
      limits: `The existing bounded nullable integer and order-term grammar; no provider ordering or paginated acquisition claim.`,
    },
    owns: [`src/utils/cursor.ts#buildCursor`],
    histories: {
      arbitrary: exactCursorArbitrary,
      runs: 100,
      fixedSeeds: [fixedSeed],
      fixed: [
        {
          name: `a scalar cursor built twice`,
          history: [[{ direction: `asc`, nulls: `first` }], [0], [0]],
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`cursor.repeat-construction`, plan, observe, () =>
        assertRepeatedCursor(plan.history),
      ),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `rejects an unstable cursor expression on repeated construction`,
        law: `cursor.repeat-construction`,
        history: { fixed: `a scalar cursor built twice` },
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `cursor.repeat-construction`,
            plan,
            observe,
            () => {
              let calls = 0
              assertRepeatedCursor(
                [[{ direction: `asc`, nulls: `first` }], [0], [0]],
                () => new Value(++calls === 1),
              )
            },
          ),
      },
    ],
  })
})

/**
 * # Does a filtered, bounded snapshot scan order only the rows it can return?
 *
 * ```ts
 * collection.currentStateAsChanges({ where, orderBy, limit: k })
 * // → the first k rows that pass `where`, in `orderBy` order
 * // → rows equal on every order term keep the Collection's iteration order
 * // → without `orderBy` and `limit`: every row that passes `where`
 * // → at most m * (1 + 2 * ceil(log2(2k))) order comparisons, for m passing rows
 * collection.currentStateAsChanges({ orderBy, limit: 2.5 })
 * // → the first 3 rows: a count rounds to the nearest integer, halves away from zero
 * collection.currentStateAsChanges({ orderBy, limit: -0.25 })
 * // → no row: a negative fraction above -0.5 rounds to zero
 * collection.currentStateAsChanges({ orderBy, limit: -0.5 }) // or NaN, ±Infinity, 2 ** 63
 * // → throws RangeError "Invalid window count", before any row is read
 * collection.currentStateAsChanges({ limit: k })
 * // → throws "limit cannot be used without orderBy"
 * ```
 *
 * A Collection without an index on the order field scans its visible rows.
 * The scan may take three shortcuts, and each one can lose a row:
 *
 * - **The stored-row prefilter.** A row that fails one `eq(field, literal)`
 *   conjunct of `where` is skipped before its public copy exists. A row that
 *   passes it still owes the whole predicate, and a row whose optimistic
 *   state differs from its synced row is judged by its visible value.
 * - **The retained prefix.** A bounded scan keeps only rows that can still be
 *   in the first `k`. A later row that sorts before the last retained row
 *   must enter; a later row that only ties it must stay behind it.
 * - **The comparison bound.** Selecting `k` of `m` rows needs `O(m log k)`
 *   comparisons, not the `O(m log m)` of a full sort. The #2491 work target
 *   states it for index mode `none`.
 *
 * The model is a filter and a stable sort over plain rows. It builds the
 * visible rows from the plan: the synced rows, then each optimistic change in
 * order. It evaluates `where` with `===` on the row's own fields, so a row
 * without the field fails. It does not know the Collection's iteration order;
 * the driver observes `collection.keys()`, and the check sorts that sequence
 * with the model's comparison. The check also requires that sequence to hold
 * exactly the model's visible keys, so the premise cannot hide a row.
 *
 * The order term is a string field under a custom collation that the driver
 * supplies. The collation counts its calls. Production calls it only for two
 * non-null strings, so the count is a lower bound of the rows compared and
 * the law's bound stays an upper bound. The bound admits a heap, a sorted
 * buffer, or periodic truncation; it rejects a full sort once `m` is large
 * against `k`. The constructed 64-row history arranges distinct ranks in
 * bit-reversed order, which has no ordered run longer than two.
 *
 * A limit names a prefix, and only an order defines one, so a limit without
 * an order is refused. The driver records what each snapshot throws, so a
 * snapshot that throws where rows are owed fails the order law.
 *
 * **The window count.** A limit is a count under PostgreSQL's rule, the rule
 * that `query.limit()` documents: LIMIT takes its argument as a bigint, so a
 * fraction rounds to the nearest integer with halves away from zero, a count
 * that rounds below zero is refused, and NaN, the infinities and a count of
 * 2^63 or more have no bigint and are refused. Why does `limit: -0.5` throw
 * while `limit: -0.25` returns no row? -0.5 rounds away from zero to -1, and
 * -0.25 rounds to zero. A refusal is a contract breach, so the snapshot
 * throws it instead of returning a guess, as the scan once returned every row
 * but the last for `limit: -1`. The model states the rule on its own terms:
 * the truncated integer, plus one step away from zero when the exact
 * fraction that truncation drops is at least one half. Each history also
 * reads a snapshot at a generated requested limit, drawn from whole counts
 * from -3 to 6, quarter steps, any double in that range, NaN, the
 * infinities and doubles from 2^53 up, and the check compares it with the
 * model's prefix at the rounded count or with the refusal.
 *
 * Limits: one order term, the rank field or `coalesce` of it, string ranks,
 * `null` and `undefined`; `where` is
 * absent, one equality, or a conjunction of two equalities with non-null
 * literals; at most 72 synced rows and three optimistic changes in one open
 * transaction; no index, so indexed traversal and its tie order stay with
 * the reverse-index and ordered-work owners. The unbounded snapshot has no
 * comparison bound, and neither has the snapshot at the requested limit. An
 * invalid limit without an order meets the refusal of a limit without an
 * order first; `cursor.refused-limit-message` owns that.
 */
type ScanRow = {
  key: number
  rank: number | null | undefined
  tag: `x` | `y` | undefined
  extra: 0 | 1
}
type OptimisticChange =
  | { kind: `insert`; row: ScanRow }
  | { kind: `update`; target: number; rank: ScanRow[`rank`] }
  | { kind: `delete`; target: number }
type ScanFilter = `none` | `tag` | `tag and extra`
type ScanCase = {
  term: Term
  // Order by `coalesce(rank)` instead of the `rank` field: the same order,
  // through a computed expression.
  computed: boolean
  filter: ScanFilter
  limit: number
  // A raw limit for one more snapshot: any number, valid or not.
  requestedLimit: number
  rows: Array<ScanRow>
  changes: Array<OptimisticChange>
}

// Ranks are integers in the plan and fixed-width text in the Collection, so
// text order under the driver's collation is integer order.
const rankText = (rank: ScanRow[`rank`]) =>
  rank == null ? rank : String(rank).padStart(2, `0`)

/** The visible rows: synced rows, then each optimistic change in order. */
function visibleRows(history: ReadonlyHistory<ScanCase>): Map<number, ScanRow> {
  const rows = new Map(history.rows.map((entry) => [entry.key, entry]))
  for (const change of history.changes) {
    // `resolve` already limited each target to a key that is visible here.
    if (change.kind === `insert`) rows.set(change.row.key, change.row)
    else if (change.kind === `delete`) rows.delete(change.target)
    else
      rows.set(change.target, {
        ...rows.get(change.target)!,
        rank: change.rank,
      })
  }
  return rows
}

// SQL equality: only an own, equal, non-null field makes the conjunct true.
const passesFilter = (entry: ScanRow, filter: ScanFilter) =>
  filter === `none` ||
  (entry.tag === `x` && (filter === `tag` || entry.extra === 1))

const compareRank = (left: ScanRow, right: ScanRow, term: Term) =>
  compareValue(left.rank, right.rank, term)

// One comparison per passing row against the retained prefix, plus ordering
// 2k candidates for every k rows retained.
const comparisonBound = (passing: number, limit: number) =>
  passing * (1 + 2 * Math.ceil(Math.log2(2 * limit)))

/**
 * PostgreSQL's LIMIT count: the bigint that the requested number casts to,
 * or `undefined` when the cast fails or the count is negative. The integer
 * part comes from truncation, and the fraction that truncation drops is
 * exact in floating point, so a fraction of one half or more steps one away
 * from zero. A bigint is below 2^63, and no double lies between 2^63 - 1
 * and 2^63.
 */
function windowCount(requested: number): number | undefined {
  if (!Number.isFinite(requested)) return undefined
  const whole = Math.trunc(requested)
  const count =
    Math.abs(requested - whole) >= 0.5 ? whole + Math.sign(requested) : whole
  return count < 0 || count >= 2 ** 63 ? undefined : count
}
const invalidWindowCount = `threw RangeError: Invalid window count`

// The states of the window count, over the requested limit and the number of
// rows that pass WHERE. A rounding state needs a row beyond the truncated
// count, so that rounding up and down return different rows.
const windowStates = {
  negativeWhole: `a limit of minus one or less is refused`,
  negativeHalf: `a limit from minus one half to above minus one is refused`,
  roundsToZero: `a nonzero or negative-zero limit rounds to zero`,
  halfUp: `a positive half rounds up`,
  fractionDown: `a fraction below one half above one rounds down`,
  fractionUp: `a fraction above one half rounds up`,
  notANumber: `a NaN limit is refused`,
  positiveInfinity: `an infinite limit is refused`,
  negativeInfinity: `a negative infinite limit is refused`,
  overflow: `a limit of 2^63 or more is refused`,
  largeValid: `a limit from 2^53 to below 2^63 returns every row`,
} as const

function windowReach(requested: number, passing: number): Array<string> {
  const whole = Math.trunc(requested)
  const fraction = Math.abs(requested - whole)
  const beyond = Number.isFinite(requested) && passing > whole
  const reached: Array<string> = []
  if (Number.isNaN(requested)) reached.push(windowStates.notANumber)
  if (requested === Infinity) reached.push(windowStates.positiveInfinity)
  if (requested === -Infinity) reached.push(windowStates.negativeInfinity)
  if (Number.isFinite(requested) && requested <= -1)
    reached.push(windowStates.negativeWhole)
  if (requested > -1 && requested <= -0.5)
    reached.push(windowStates.negativeHalf)
  if (
    requested > -0.5 &&
    requested < 0.5 &&
    !Object.is(requested, 0) &&
    passing > 0
  )
    reached.push(windowStates.roundsToZero)
  if (requested > 0 && beyond) {
    if (fraction === 0.5) reached.push(windowStates.halfUp)
    if (fraction > 0 && fraction < 0.5 && whole >= 1)
      reached.push(windowStates.fractionDown)
    if (fraction > 0.5) reached.push(windowStates.fractionUp)
  }
  if (Number.isFinite(requested) && requested >= 2 ** 63)
    reached.push(windowStates.overflow)
  if (requested >= 2 ** 53 && requested < 2 ** 63 && passing > 0)
    reached.push(windowStates.largeValid)
  return reached
}

/** The snapshot owed at a requested limit, over the ordered passing keys. */
function requestedPrefix(
  requested: number,
  ordered: ReadonlyArray<number>,
): Array<number> | string {
  const count = windowCount(requested)
  return count === undefined ? invalidWindowCount : ordered.slice(0, count)
}

const scanStates = {
  discards: `a bounded scan of 64 distinct ranks keeps one row`,
  enters: `a later row enters the retained prefix`,
  inside: `a later row lands inside the retained prefix`,
  ties: `a later row ties the last retained row`,
  rejectedLeader: `where rejects the row that would lead`,
  secondConjunct: `the second conjunct rejects the row that would lead`,
  optimisticLeader: `an optimistic row leads`,
  hiddenLeader: `an optimistic delete hides the synced leader`,
  computed: `a computed order expression with a nullish rank`,
} as const

/**
 * The model's answer for one iteration order: the passing rows in stable
 * order, and the states that this history enters. Every state is a predicate
 * over the plan and the iteration order alone.
 */
function expectedScan(
  history: ReadonlyHistory<ScanCase>,
  iteration: ReadonlyArray<number>,
) {
  const visible = visibleRows(history)
  const { term, filter, limit } = history
  const inOrder = iteration.flatMap((key) => visible.get(key) ?? [])
  const passing = inOrder.filter((entry) => passesFilter(entry, filter))
  const ordered = passing
    .slice()
    .sort((left, right) => compareRank(left, right, term))
  const prefix = ordered.slice(0, limit)
  const last = prefix.at(-1)
  const late = new Set(passing.slice(2 * limit))
  const leaderOf = (rows: ReadonlyArray<ScanRow>) =>
    rows.slice().sort((left, right) => compareRank(left, right, term))[0]
  const before = (entry: ScanRow | undefined) =>
    entry !== undefined &&
    (ordered[0] === undefined || compareRank(entry, ordered[0], term) < 0)
  const optimistic = new Set(
    history.changes.flatMap((change) =>
      change.kind === `insert`
        ? [change.row.key]
        : change.kind === `update`
          ? [change.target]
          : [],
    ),
  )
  const syncedLeader = leaderOf(
    history.rows.filter((entry) => passesFilter(entry, filter)),
  )
  const reached: Array<string> = []
  if (
    limit === 1 &&
    new Set(passing.map(({ rank }) => rank).filter((rank) => rank != null))
      .size >= 64
  )
    reached.push(scanStates.discards)
  if (prefix.some((entry) => late.has(entry))) reached.push(scanStates.enters)
  if (prefix.slice(0, -1).some((entry) => late.has(entry)))
    reached.push(scanStates.inside)
  if (
    last &&
    ordered
      .slice(limit)
      .some((entry) => late.has(entry) && compareRank(entry, last, term) === 0)
  )
    reached.push(scanStates.ties)
  if (
    filter !== `none` &&
    before(leaderOf(inOrder.filter((entry) => !passesFilter(entry, filter))))
  )
    reached.push(scanStates.rejectedLeader)
  if (
    filter === `tag and extra` &&
    before(
      leaderOf(inOrder.filter((entry) => entry.tag === `x` && !entry.extra)),
    )
  )
    reached.push(scanStates.secondConjunct)
  if (ordered[0] && optimistic.has(ordered[0].key))
    reached.push(scanStates.optimisticLeader)
  if (history.computed && passing.some(({ rank }) => rank == null))
    reached.push(scanStates.computed)
  if (
    syncedLeader &&
    !visible.has(syncedLeader.key) &&
    history.changes.some(
      (change) =>
        change.kind === `delete` && change.target === syncedLeader.key,
    )
  )
    reached.push(scanStates.hiddenLeader)
  reached.push(...windowReach(history.requestedLimit, passing.length))
  const all = ordered.map(({ key }) => key)
  return {
    visibleKeys: [...visible.keys()].sort((left, right) => left - right),
    all,
    prefix: prefix.map(({ key }) => key),
    requested: requestedPrefix(history.requestedLimit, all),
    bound: comparisonBound(passing.length, limit),
    reached,
  }
}

// Construction requirements are test-only provenance, as in the
// reverse-index oracle: the framework checks only seeded constructions, so
// each generated construction carries its own entry claim to the check. The
// scan and the indexed-snapshot properties share the map.
const scanRequirements = new WeakMap<object, ReadonlyArray<string>>()
function requireReach<TCase extends object>(
  constructions: ReadonlyArray<ConstructedHistory<TCase>>,
): ReadonlyArray<ConstructedHistory<TCase>> {
  return constructions.map((construction) => ({
    ...construction,
    build: (history: TCase) => {
      const built = { ...construction.build(history) }
      scanRequirements.set(built, [...construction.enters])
      return built
    },
  }))
}

/** A constructed history's entry claim follows it into the resolved plan. */
function carryRequirements<TPlan extends object>(
  history: object,
  plan: TPlan,
): TPlan {
  const required = scanRequirements.get(history)
  if (required) scanRequirements.set(plan, required)
  return plan
}

/**
 * The verdict of `constructed reach`: a constructed history must enter every
 * state that its construction names, as its `reach` observations show.
 */
function constructedReachVerdict(
  history: object,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  const missing = (scanRequirements.get(history) ?? []).filter(
    (state) => !reached.has(state),
  )
  return missing.length === 0
    ? pass
    : violation(
        `constructed states`,
        `constructed history did not enter ${missing.join(`, `)}`,
        `constructed reach`,
      )
}

type ScanObservation = {
  iteration: Array<number>
  // Keys, or the text of what the snapshot threw.
  bounded: Array<number> | string
  boundedComparisons: number
  unbounded: Array<number> | string
  empty: Array<number> | string
  // The snapshot without an order: its membership, sorted, as its order is
  // not part of this law.
  unordered: Array<number> | string
  limitWithoutOrder: Array<number> | string
  // The ordered snapshot at the history's requested limit.
  requested: Array<number> | string
}

type StoredScanRow = {
  key: number
  rank?: string | null
  tag?: string
  extra: number
}
const storedScanRow = ({ key, rank, tag, extra }: ScanRow): StoredScanRow => ({
  key,
  extra,
  // An absent tag stays absent, so the stored row has no such own field.
  ...(tag === undefined ? {} : { tag }),
  ...(rank === undefined ? {} : { rank: rankText(rank) }),
})

/** The plan's WHERE: absent, `tag = 'x'`, or `tag = 'x' and extra = 1`. */
function scanWhere(filter: ScanFilter): Func | undefined {
  if (filter === `none`) return undefined
  const tag = new Func(`eq`, [new PropRef([`tag`]), new Value(`x`)])
  return filter === `tag`
    ? tag
    : new Func(`and`, [
        tag,
        new Func(`eq`, [new PropRef([`extra`]), new Value(1)]),
      ])
}

/** The plan's rank order term: the `rank` field, or `coalesce` of it. */
const scanOrderBy = <TCompare extends Term>(
  { computed }: ReadonlyHistory<ScanCase>,
  compareOptions: TCompare,
) => [
  {
    expression: computed
      ? new Func(`coalesce`, [new PropRef([`rank`])])
      : new PropRef([`rank`]),
    compareOptions,
  },
]

/**
 * Runs `read` over the public Collection of one plan. A sync transaction
 * supplies the synced rows, `prepare` runs after preload fulfills, and one
 * open optimistic transaction then applies the plan's changes. The
 * transaction never commits; rollback in cleanup drops its state.
 */
async function openScanCollection(
  history: ReadonlyHistory<ScanCase>,
  config: Pick<
    CollectionConfig<StoredScanRow, number>,
    `autoIndex` | `defaultIndexType`
  >,
  read: (collection: Collection<StoredScanRow, number>) => void,
  prepare: (collection: Collection<StoredScanRow, number>) => void = () => {},
): Promise<void> {
  const collection = createCollection<StoredScanRow, number>({
    ...config,
    getKey: (value) => value.key,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const entry of history.rows)
          write({ type: `insert`, value: storedScanRow(entry) })
        commit()
        markReady()
      },
    },
  })
  const transaction = createTransaction({
    autoCommit: false,
    mutationFn: async () => {},
  })
  await withHistoryCleanup(
    async () => {
      await collection.preload()
      prepare(collection)
      transaction.mutate(() => {
        for (const change of history.changes) {
          if (change.kind === `insert`)
            collection.insert(storedScanRow(change.row))
          else if (change.kind === `delete`) collection.delete(change.target)
          else
            collection.update(change.target, (draft) => {
              const rank = rankText(change.rank)
              if (rank === undefined) delete draft.rank
              else draft.rank = rank
            })
        }
      })
      read(collection)
    },
    () => [() => transaction.rollback(), () => collection.cleanup()],
  )
}

/**
 * Reads the snapshots of one history through `read`, the host's snapshot
 * function, and records them at one cut. The comparison count covers the
 * bounded snapshot alone. A snapshot that throws, or returns no array, is an
 * observation for the check to reject. It is not a driver failure.
 */
function observeSnapshots(
  history: ReadonlyHistory<ScanCase>,
  iteration: Array<number>,
  read: (
    options: CurrentStateAsChangesOptions,
  ) => Array<{ key: number }> | void,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  let comparisons = 0
  const where = scanWhere(history.filter)
  const orderBy = scanOrderBy(history, {
    ...history.term,
    stringSort: `custom` as const,
    compare: (left: string, right: string) => {
      comparisons++
      return left < right ? -1 : left > right ? 1 : 0
    },
  })
  const snapshot = (
    limit: number | undefined,
    ordered = true,
  ): Array<number> | string => {
    try {
      return read({
        where,
        limit,
        orderBy: ordered ? orderBy : undefined,
      })!.map(({ key }) => key)
    } catch (error) {
      return `threw ${String(error)}`
    }
  }
  const bounded = snapshot(history.limit)
  const boundedComparisons = comparisons
  const unordered = snapshot(undefined, false)
  observe(`snapshots returned`, {
    iteration,
    bounded,
    boundedComparisons,
    unbounded: snapshot(undefined),
    empty: snapshot(0),
    unordered:
      typeof unordered === `string`
        ? unordered
        : unordered.sort((left, right) => left - right),
    limitWithoutOrder: snapshot(history.limit, false),
    requested: snapshot(history.requestedLimit),
  } satisfies ScanObservation)
  for (const state of expectedScan(history, iteration).reached)
    observe(`reach`, state)
}

/**
 * The production path is the public Collection: a sync transaction supplies
 * the synced rows, one open optimistic transaction supplies the optimistic
 * state, and `currentStateAsChanges` reads after preload fulfills. No index
 * exists. The cut is each snapshot's return.
 */
async function driveScan(
  history: ReadonlyHistory<ScanCase>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  await openScanCollection(history, { autoIndex: `off` }, (collection) =>
    observeSnapshots(
      history,
      Array.from(collection.keys()),
      (options) => collection.currentStateAsChanges(options),
      observe,
    ),
  )
}

/**
 * The same snapshot function over a plain host. `currentStateAsChanges` reads
 * any Collection-like host through `entries()` and a stored-row scan. A
 * Collection reads the clock when its sync starts, and the gap check does not
 * judge the work of a test that reads the clock. A Map of the plan's synced
 * rows reads none, so here the work bound judges the scan's shortcuts: the
 * stored-row prefilter and the retained prefix change no result, only work.
 * The order term is `coalesce(rank)`, because a field term would ask the host
 * for its indexes. The Collection property above is the receiving witness
 * for the public path, the optimistic state, and the field term.
 */
function driveHostScan(
  history: ReadonlyHistory<ScanCase>,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const rows = new Map(
    history.rows.map((entry) => [entry.key, storedScanRow(entry)]),
  )
  const host = {
    entries: () => rows.entries(),
    get: (key: number) => rows.get(key),
    // No index: a WHERE without an order asks the host for them.
    indexes: new Map(),
  } as unknown as Parameters<typeof currentStateAsChanges>[0]
  observeSnapshots(
    history,
    [...rows.keys()],
    (options) =>
      currentStateAsChanges(host, options, (prefilter, visit) => {
        for (const [key, value] of rows)
          if (prefilter(value)) visit(key, value as never)
      }) as Array<{ key: number }> | void,
    observe,
  )
}

function checkScan(
  history: ReadonlyHistory<ScanCase>,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const entry = trace.find(
    ({ checkpoint }) => checkpoint === `snapshots returned`,
  )
  if (!entry)
    return violation(`snapshots returned`, `no snapshot returned`, `order`)
  const actual = entry.value as ScanObservation
  const expected = expectedScan(history, actual.iteration)
  const result =
    differs(
      entry.checkpoint,
      `order`,
      actual.iteration.slice().sort((left, right) => left - right),
      expected.visibleKeys,
      `the Collection iterates other keys than the visible rows`,
    ) ??
    differs(entry.checkpoint, `order`, actual.bounded, expected.prefix) ??
    differs(entry.checkpoint, `order`, actual.unbounded, expected.all) ??
    differs(entry.checkpoint, `order`, actual.empty, []) ??
    differs(
      entry.checkpoint,
      `order`,
      actual.unordered,
      expected.all.slice().sort((left, right) => left - right),
      `the snapshot without an order holds other rows than those that pass WHERE`,
    ) ??
    differs(
      entry.checkpoint,
      `limit needs order`,
      actual.limitWithoutOrder,
      `threw Error: limit cannot be used without orderBy`,
    ) ??
    differs(
      entry.checkpoint,
      `window count`,
      actual.requested,
      expected.requested,
    ) ??
    differs(
      entry.checkpoint,
      `comparison bound`,
      actual.boundedComparisons <= expected.bound,
      true,
      `${actual.boundedComparisons} order comparisons exceed ${expected.bound}`,
    ) ??
    pass
  return result.kind === `violation`
    ? result
    : constructedReachVerdict(history, trace)
}

const scanRank = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 63 }) },
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.constant(undefined) },
)
const scanRowFields = {
  rank: scanRank,
  tag: fc.constantFrom(`x` as const, `y` as const, undefined),
  extra: fc.constantFrom(0 as const, 1 as const),
}
// Synced keys are 0..79 and optimistic inserts use 100..102, so an insert
// never collides with a synced row. An update or delete names a position
// among the rows visible before it; `resolveScan` turns it into a key.
const scanCase: fc.Arbitrary<ScanCase> = fc.record({
  term: termArbitrary,
  computed: fc.boolean(),
  filter: fc.constantFrom(
    `none` as const,
    `tag` as const,
    `tag and extra` as const,
  ),
  limit: fc.integer({ min: 1, max: 3 }),
  requestedLimit: fc.oneof(
    { weight: 3, arbitrary: fc.integer({ min: -3, max: 6 }) },
    {
      weight: 3,
      arbitrary: fc.integer({ min: -12, max: 24 }).map(
        (quarters) => quarters / 4,
        (value) => {
          if (typeof value !== `number` || !Number.isInteger(value * 4))
            throw new Error(`not a quarter step`)
          return value * 4
        },
      ),
    },
    { weight: 2, arbitrary: fc.double({ min: -3, max: 6, noNaN: true }) },
    { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Infinity, -Infinity) },
    {
      weight: 1,
      arbitrary: fc.double({
        min: 2 ** 53,
        max: Number.MAX_VALUE,
        noNaN: true,
      }),
    },
  ),
  rows: fc.uniqueArray(
    fc.record({ key: fc.integer({ min: 0, max: 79 }), ...scanRowFields }),
    { maxLength: 72, selector: ({ key }) => key },
  ),
  changes: fc.uniqueArray(
    fc.oneof(
      fc.record({
        kind: fc.constant(`insert` as const),
        row: fc.record({
          key: fc.integer({ min: 100, max: 102 }),
          ...scanRowFields,
        }),
      }),
      fc.record({
        kind: fc.constant(`update` as const),
        target: fc.integer({ min: 0, max: 102 }),
        rank: scanRank,
      }),
      fc.record({
        kind: fc.constant(`delete` as const),
        target: fc.integer({ min: 0, max: 102 }),
      }),
    ),
    {
      maxLength: 3,
      // One change per key keeps every optimistic row's meaning plain.
      selector: (change) =>
        change.kind === `insert` ? change.row.key : change.target,
    },
  ),
})

/** Drop a change whose target is not visible when it would apply. */
function resolveScan(history: ReadonlyHistory<ScanCase>): ScanCase {
  const visible = new Set(history.rows.map(({ key }) => key))
  const changes = history.changes.filter((change) => {
    if (change.kind === `insert`) return !visible.has(change.row.key)
    return visible.has(change.target)
  })
  return carryRequirements(history, {
    ...history,
    rows: [...history.rows],
    changes,
  })
}

// Bit-reversed ranks 0..63: no ordered run is longer than two, so a full
// sort cannot finish in a linear number of comparisons.
const bitReversed = Array.from({ length: 64 }, (_, index) =>
  Number.parseInt(
    index.toString(2).padStart(6, `0`).split(``).reverse().join(``),
    2,
  ),
)
const passingRow = (key: number, rank: ScanRow[`rank`]): ScanRow => ({
  key,
  rank,
  tag: `x`,
  extra: 1,
})
// The rank that sorts strictly first, or strictly last, under a term.
const edgeRanks = (term: Term) =>
  term.direction === `asc` ? { first: 0, last: 63 } : { first: 63, last: 0 }

// Each construction enters the states it names, from any generated base.
const scanConstructions: ReadonlyArray<ConstructedHistory<ScanCase>> = [
  {
    name: `64 bit-reversed ranks under limit one`,
    enters: [scanStates.discards],
    build: (history): ScanCase => ({
      ...history,
      limit: 1,
      changes: [],
      rows: bitReversed.map((rank, key) => passingRow(key, rank)),
    }),
  },
  {
    name: `the last of six rows sorts first under limit two`,
    enters: [scanStates.enters, scanStates.inside],
    build: (history): ScanCase => {
      const { first, last } = edgeRanks(history.term)
      const middle = first === 0 ? 1 : 62
      return {
        ...history,
        limit: 2,
        changes: [],
        // Four retained candidates, then the two rows of the answer in
        // reverse order: the last one lands before the fifth.
        rows: [last, last, last, last, middle, first].map((rank, key) =>
          passingRow(key, rank),
        ),
      }
    },
  },
  {
    name: `a later row repeats the last retained rank`,
    enters: [scanStates.ties],
    build: (history): ScanCase => {
      const { first, last } = edgeRanks(history.term)
      return {
        ...history,
        limit: 1,
        changes: [],
        rows: [first, last, first].map((rank, key) => passingRow(key, rank)),
      }
    },
  },
  {
    name: `a row without the tag would lead`,
    enters: [scanStates.rejectedLeader],
    build: (history): ScanCase => {
      const { first, last } = edgeRanks(history.term)
      return {
        ...history,
        filter: `tag`,
        changes: [],
        rows: [
          { key: 0, rank: first, tag: undefined, extra: 1 },
          passingRow(1, last),
          { key: 2, rank: first, tag: `y`, extra: 1 },
        ],
      }
    },
  },
  {
    name: `a tagged row without the extra value would lead`,
    enters: [scanStates.rejectedLeader, scanStates.secondConjunct],
    build: (history): ScanCase => {
      const { first, last } = edgeRanks(history.term)
      return {
        ...history,
        filter: `tag and extra`,
        changes: [],
        rows: [{ ...passingRow(0, first), extra: 0 }, passingRow(1, last)],
      }
    },
  },
  {
    name: `an optimistic insert and update sort first`,
    enters: [scanStates.optimisticLeader],
    build: (history): ScanCase => {
      const { first, last } = edgeRanks(history.term)
      return {
        ...history,
        changes: [
          { kind: `insert`, row: passingRow(100, first) },
          { kind: `update`, target: 1, rank: first },
        ],
        rows: [0, 1, 2].map((key) => passingRow(key, last)),
      }
    },
  },
  {
    name: `coalesce orders a row without a rank`,
    enters: [scanStates.computed],
    build: (history): ScanCase => ({
      ...history,
      computed: true,
      changes: [],
      rows: [
        passingRow(0, 5),
        passingRow(1, undefined),
        passingRow(2, 3),
        passingRow(3, null),
      ],
    }),
  },
  {
    name: `an optimistic delete removes the synced leader`,
    enters: [scanStates.hiddenLeader],
    build: (history): ScanCase => {
      const { first, last } = edgeRanks(history.term)
      return {
        ...history,
        changes: [{ kind: `delete`, target: 1 }],
        rows: [passingRow(0, last), passingRow(1, first), passingRow(2, last)],
      }
    },
  },
]

/**
 * Six passing rows at keys 74 to 79 join the generated rows below key 66, so
 * a rounded count always has a row beyond it; a change to one of those six
 * rows is dropped, so none hides it. The rest of the history stays generated.
 */
function withRequestedLimit<TCase extends ScanCase>(
  history: TCase,
  requestedLimit: number,
): TCase {
  return {
    ...history,
    requestedLimit,
    rows: [
      ...history.rows.filter(({ key }) => key < 66),
      ...[9, 3, 5, 3, 7, 1].map((rank, at) => passingRow(74 + at, rank)),
    ],
    changes: history.changes.filter(
      (change) => change.kind === `insert` || change.target < 74,
    ),
  }
}

// One construction per window-count state. Each derives its requested limit
// from the generated limit of one to three, where the class allows it.
const windowConstructions: ReadonlyArray<ConstructedHistory<ScanCase>> = (
  [
    [`a whole negative limit`, windowStates.negativeWhole, (k) => -k],
    [
      `a negative limit from minus one half`,
      windowStates.negativeHalf,
      (k) => -0.5 - (k - 1) / 8,
    ],
    [
      `a limit that rounds to zero`,
      windowStates.roundsToZero,
      (k) => (k === 2 ? -0 : (k - 2) * 0.49),
    ],
    [`a limit with a half`, windowStates.halfUp, (k) => k + 0.5],
    [`a limit with a quarter`, windowStates.fractionDown, (k) => k + 0.25],
    [`a limit with three quarters`, windowStates.fractionUp, (k) => k + 0.75],
    [`a NaN limit`, windowStates.notANumber, () => Number.NaN],
    [`an infinite limit`, windowStates.positiveInfinity, () => Infinity],
    [
      `a negative infinite limit`,
      windowStates.negativeInfinity,
      () => -Infinity,
    ],
    [`a limit past bigint`, windowStates.overflow, (k) => 2 ** 63 * k],
    [
      `the largest limits below 2^63`,
      windowStates.largeValid,
      (k) => 2 ** 63 - 1024 * k,
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, string, (limit: number) => number]
  >
).map(([name, state, requested]) => ({
  name,
  enters: [state],
  build: (history: ScanCase): ScanCase =>
    withRequestedLimit(history, requested(history.limit)),
}))

oracleProperty({
  id: `cursor.filtered-bounded-scan`,
  law: {
    statement: `An unindexed snapshot returns the stable ordered prefix of the visible rows that pass WHERE, a bounded one makes at most m * (1 + 2 * ceil(log2(2k))) order comparisons for m passing rows and limit k, a limit is a PostgreSQL window count (rounded to the nearest integer with halves away from zero; a count below zero, NaN, an infinity or 2^63 or more throws RangeError "Invalid window count"), and a limit without an order is refused.`,
    authority: `Collection.currentStateAsChanges where, orderBy, and limit, and its refusal "limit cannot be used without orderBy"; for the window count, PostgreSQL's LIMIT count as normalizeWindowCount in packages/db-ivm/src/normalize-window-count.ts and the query.limit() JSDoc state it, with AGENTS.md "Code Weight and Fail-Fast Design" (an invalid argument is a contract breach and throws); stable Array.prototype.sort tie ordering; SQL equality for WHERE; and the issue #2491 slice 3 work target for an unindexed ordered window (bounded work with index mode none).`,
    limits: `One string order term, as a field or as coalesce of that field, under a counting custom collation, null and undefined ranks, WHERE absent or one or two equality conjuncts, at most 72 synced rows, at most three optimistic changes in one open transaction, limits 1 to 3 plus the zero and unbounded snapshots, and a requested limit from whole counts -3 to 6, quarter steps, doubles in that range, NaN, the infinities and doubles from 2^53; no index and no comparison bound for the unbounded snapshot or the requested limit.`,
  },
  // What this oracle owns: the snapshot function, and the stored-row scan
  // that its unindexed paths read.
  owns: [
    `src/collection/change-events.ts#currentStateAsChanges`,
    `src/collection/state.ts#CollectionStateManager.visitEntriesPassing`,
  ],
  histories: {
    arbitrary: scanCase,
    runs: 100,
    fixedSeeds: [24910003],
    states: [...Object.values(scanStates), ...Object.values(windowStates)],
    constructed: requireReach([...scanConstructions, ...windowConstructions]),
  },
  resolve: resolveScan,
  model: (plan) => plan,
  driver: driveScan,
  check: (plan, trace) => checkScan(plan, trace),
  calibrations: [
    {
      name: `omits a constructed state's observation`,
      law: `constructed reach`,
      history: { constructed: `a later row repeats the last retained rank` },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
    {
      name: `returns the later of two tied rows`,
      law: `order`,
      history: { constructed: `a later row repeats the last retained rank` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshots returned`
            ? {
                ...entry,
                value: { ...(entry.value as ScanObservation), bounded: [2] },
              }
            : entry,
        ),
    },
    {
      name: `returns a row that WHERE rejects`,
      law: `order`,
      history: { constructed: `a row without the tag would lead` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshots returned`
            ? {
                ...entry,
                value: {
                  ...(entry.value as ScanObservation),
                  unbounded: [0, 1],
                },
              }
            : entry,
        ),
    },
    {
      name: `accepts a limit without an order`,
      law: `limit needs order`,
      history: { constructed: `a row without the tag would lead` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshots returned`
            ? {
                ...entry,
                value: {
                  ...(entry.value as ScanObservation),
                  limitWithoutOrder: [1],
                },
              }
            : entry,
        ),
    },
    {
      name: `rounds a half toward zero`,
      law: `window count`,
      history: { constructed: `a limit with a half` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshots returned`
            ? {
                ...entry,
                value: {
                  ...(entry.value as ScanObservation),
                  requested: (
                    (entry.value as ScanObservation).requested as Array<number>
                  ).slice(0, -1),
                },
              }
            : entry,
        ),
    },
    {
      name: `returns no row for a NaN limit`,
      law: `window count`,
      history: { constructed: `a NaN limit` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshots returned`
            ? {
                ...entry,
                value: { ...(entry.value as ScanObservation), requested: [] },
              }
            : entry,
        ),
    },
    {
      name: `makes one comparison more than the bound`,
      law: `comparison bound`,
      history: { constructed: `64 bit-reversed ranks under limit one` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshots returned`
            ? {
                ...entry,
                value: {
                  ...(entry.value as ScanObservation),
                  boundedComparisons: comparisonBound(64, 1) + 1,
                },
              }
            : entry,
        ),
    },
  ],
})

// The plain host holds synced rows only and orders by the computed term.
const hostStates: ReadonlyArray<string> = [
  scanStates.discards,
  scanStates.enters,
  scanStates.inside,
  scanStates.ties,
  scanStates.rejectedLeader,
  scanStates.secondConjunct,
  scanStates.computed,
  ...Object.values(windowStates),
]
function resolveHostScan(history: ReadonlyHistory<ScanCase>): ScanCase {
  return carryRequirements(history, {
    ...history,
    rows: [...history.rows],
    changes: [],
    computed: true,
  })
}

oracleProperty({
  id: `cursor.filtered-bounded-scan-host`,
  law: {
    statement: `Over any Collection-like host, an unindexed snapshot returns the stable ordered prefix of the rows that pass WHERE, a bounded one makes at most m * (1 + 2 * ceil(log2(2k))) order comparisons, a limit is a PostgreSQL window count, and its shortcuts add no work.`,
    authority: `The currentStateAsChanges host contract (entries() and a stored-row scan), the laws of cursor.filtered-bounded-scan, and the framework's work bound for a branch that exists only for speed.`,
    limits: `A Map of synced rows as the host, the coalesce order term, no optimistic state, and no index; the grammar and limits of cursor.filtered-bounded-scan otherwise. The public Collection path is that property's.`,
  },
  owns: [`src/collection/change-events.ts#currentStateAsChanges`],
  // The stored-row prefilter and the retained prefix change no result. A
  // mutant that drops either evaluates more production sites, and fails here.
  work: { ratio: 1 },
  histories: {
    arbitrary: scanCase,
    runs: 100,
    fixedSeeds: [24910003],
    states: hostStates,
    constructed: requireReach(
      [...scanConstructions, ...windowConstructions].filter(({ enters }) =>
        enters.every((state) => hostStates.includes(state)),
      ),
    ),
  },
  resolve: resolveHostScan,
  model: (plan) => plan,
  driver: driveHostScan,
  check: (plan, trace) => checkScan(plan, trace),
  calibrations: [
    {
      name: `returns the later of two tied rows from the host`,
      law: `order`,
      history: { constructed: `a later row repeats the last retained rank` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshots returned`
            ? {
                ...entry,
                value: { ...(entry.value as ScanObservation), bounded: [2] },
              }
            : entry,
        ),
    },
    {
      name: `makes one comparison more than the bound over the host`,
      law: `comparison bound`,
      history: { constructed: `64 bit-reversed ranks under limit one` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshots returned`
            ? {
                ...entry,
                value: {
                  ...(entry.value as ScanObservation),
                  boundedComparisons: comparisonBound(64, 1) + 1,
                },
              }
            : entry,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// Indexed snapshots and `optimizedOnly` (issue #2491, slice 3 gap closure).
// This block shares the plan, the visible-row model and the stored rows of
// `cursor.filtered-bounded-scan` above. Its grammar, driver and check are its
// own, so the unindexed properties keep their laws, states and budgets.
// ---------------------------------------------------------------------------

/**
 * # Does an index change the rows that a snapshot returns?
 *
 * ```ts
 * collection.currentStateAsChanges({ where, orderBy: [rank], limit: k })
 * // → through an index on `rank`: the first k rows that pass `where`, in
 * //   `rank` order; rows of one rank in any order
 * collection.currentStateAsChanges({ where, orderBy: [rank, extra], limit: k })
 * // → ordered by both terms, in the scan's stable order: an index on `rank`
 * //   alone does not answer it
 * collection.currentStateAsChanges({ orderBy: [rank], optimizedOnly: true })
 * // → the same rows when an index answers the order
 * // → undefined when none does
 * collection.currentStateAsChanges({ where, optimizedOnly: true })
 * // → undefined when no index holds a `where` field
 * collection.currentStateAsChanges({ orderBy: [rank], limit: 1.25 })
 * // → through the index: the first row, as on the scan; NaN or -1 throws
 * subscription.requestLimitedSnapshot({ orderBy: [rank], limit: k })
 * // → delivers the rows of the indexed snapshot, nullish ranks at the null
 * //   end that the order names
 * ```
 *
 * A snapshot ordered by one field can read an index on that field instead of
 * scanning. Why may it not read that index for `orderBy: [rank, extra]`? The
 * index holds no `extra`, so it returns three rows of one rank in key order,
 * and `extra` values 0, 1, 0 come back unordered.
 *
 * Three parts decide the result:
 *
 * - **The route.** An index answers an order of exactly one term that is a
 *   field. It exists before the read (`manual`), or the read creates it
 *   (`autoIndex: 'eager'`). A manual index is ascending, so a descending
 *   order walks it in reverse. Any other order scans, and then the laws of
 *   `cursor.filtered-bounded-scan` hold, here with a second order term.
 * - **The filter.** The index holds every visible row. A row that `where`
 *   rejects must not take a place in the first `k`, and an optimistic row
 *   takes its place by its visible value.
 * - **`optimizedOnly`.** The caller forbids the scan. The snapshot is
 *   `undefined` unless an index answers it, and the caller then decides how
 *   to scan (`CollectionSubscription.requestSnapshot`, `onUnoptimized`).
 * - **The first page.** A subscription given that index reads its first
 *   ordered page without a cursor (`requestLimitedSnapshot`), as the
 *   live-query loader does. Under `nulls: 'last'` the nullish rows trail the
 *   index, so a page that starts from the nullish group, as a later page
 *   starts from its cursor's group, holds those rows and nothing after them.
 *
 * For every history, the indexed snapshot holds distinct rows that pass
 * `where`, and its sequence of order values is the sequence of the model's
 * ordered prefix. The order of rows with equal order values is free: the
 * scan keeps the Collection's iteration order, a forward index walk returns
 * ascending keys, and a reverse walk returns descending keys for non-null
 * values. The mixed index order owner calls that order unspecified, and the
 * reverse index owner states the reader's own. A wrong route shows as a row
 * that `where` rejects, a missing row, or order values out of sequence.
 *
 * The model is the filter and the stable sort of the plan's visible rows. It
 * names the route from the plan alone: the index mode, the number of order
 * terms, and whether the first term is the field. The driver reads the
 * `optimizedOnly` ordered snapshot first, so under eager indexing that read
 * must create its index. It then reads the bounded and the unbounded
 * snapshot, and the `optimizedOnly` snapshot with `where` and no order.
 * Where an index on the rank field answers the order, it takes the reader
 * that `findIndexForField` gives, sets it on a new subscription with the
 * plan's `where`, and records the keys that the subscription delivers for
 * its first page.
 *
 * Limits: a BTreeIndex on the `rank` field only, created after preload and
 * before the optimistic changes; no index on a `where` field; a second order
 * term on the numeric `extra` field only; the rest of the grammar of
 * `cursor.filtered-bounded-scan`. The order of rows that tie under an index
 * is not judged. An order read that throws is not in the grammar. The
 * `optimizedOnly` snapshot without `where` and without an order is not read.
 * An index takes rows while it holds fewer than the count, so a fractional
 * count would take one row more than the rounded one: the snapshot at the
 * requested limit owes the rounded count on this route too.
 * The subscription reads one first page; later pages from a cursor, and the
 * provider request that the page starts, belong to the cursor, paging and
 * mixed-kind owners.
 */
type IndexMode = `none` | `eager` | `manual`
type IndexedScanCase = ScanCase & {
  index: IndexMode
  // The direction of a second order term on `extra`, or no second term.
  then: `none` | `asc` | `desc`
}

const indexedStates = {
  rejectedLeader: `where rejects the row that leads the index`,
  tieCut: `the limit cuts a group of equal ranks in the index`,
  leadingIndexOnly: `an index holds only the first of two order terms`,
  eager: `eager indexing must create the index in the first read`,
  reversed: `a descending order reads the ascending index`,
  optimisticLeader: `an optimistic row leads the index`,
  hiddenLeader: `an optimistic delete hides the leader of the index`,
  noWhereIndex: `no index holds a where field`,
  noOrderIndex: `no index answers the order`,
  nullsLastPage: `a first subscription page from an index with nulls last holds nullish and ranked rows`,
  invalidCount: `the index route refuses an invalid limit`,
  roundsDown: `the index route rounds a fraction below one half down`,
} as const

const compareIndexed = (
  left: ScanRow,
  right: ScanRow,
  { term, then }: ReadonlyHistory<IndexedScanCase>,
) =>
  compareRank(left, right, term) ||
  (then === `none`
    ? 0
    : compareValue(left.extra, right.extra, {
        direction: then,
        nulls: `first`,
      }))

// The order values of a row: rows with equal text tie on every order term.
const orderValues = (
  entry: ScanRow,
  { then }: ReadonlyHistory<IndexedScanCase>,
) => `${entry.rank ?? `nullish`}${then === `none` ? `` : `, ${entry.extra}`}`

/**
 * The model's answer for one iteration order. `route` is `index` when an
 * index answers the order: one order term, a field, and an index mode.
 */
function expectedIndexedScan(
  history: ReadonlyHistory<IndexedScanCase>,
  iteration: ReadonlyArray<number>,
) {
  const visible = visibleRows(history)
  const { term, filter, limit, index, then, computed } = history
  const inOrder = iteration.flatMap((key) => visible.get(key) ?? [])
  const passing = inOrder.filter((entry) => passesFilter(entry, filter))
  const sorted = (rows: ReadonlyArray<ScanRow>) =>
    rows.slice().sort((left, right) => compareIndexed(left, right, history))
  const ordered = sorted(passing)
  const fieldOrder = index !== `none` && !computed
  const route = fieldOrder && then === `none` ? `index` : `scan`
  const rejected = sorted(
    inOrder.filter((entry) => !passesFilter(entry, filter)),
  )[0]
  const syncedLeader = sorted(
    history.rows.filter((entry) => passesFilter(entry, filter)),
  )[0]
  const optimistic = new Set(
    history.changes.flatMap((change) =>
      change.kind === `insert`
        ? [change.row.key]
        : change.kind === `update`
          ? [change.target]
          : [],
    ),
  )
  // Rows of one rank whose `extra` values rise and fall in key order: no
  // walk of an index on `rank`, in either key direction, orders them.
  const unorderedByKey = passing.some(({ rank }) => {
    const extras = passing
      .filter((entry) => (entry.rank ?? null) === (rank ?? null))
      .sort((left, right) => left.key - right.key)
      .map(({ extra }) => extra)
    const steps = extras.slice(1).map((extra, at) => extra - extras[at]!)
    return steps.some((step) => step > 0) && steps.some((step) => step < 0)
  })
  const reached: Array<string> = []
  if (route === `index`) {
    if (
      rejected &&
      (!ordered[0] || compareIndexed(rejected, ordered[0], history) < 0)
    )
      reached.push(indexedStates.rejectedLeader)
    if (
      ordered[limit] &&
      compareIndexed(ordered[limit - 1]!, ordered[limit], history) === 0
    )
      reached.push(indexedStates.tieCut)
    if (index === `eager` && ordered.length > 0)
      reached.push(indexedStates.eager)
    if (
      index === `manual` &&
      term.direction === `desc` &&
      new Set(passing.map(({ rank }) => rank ?? null)).size > 1
    )
      reached.push(indexedStates.reversed)
    if (ordered[0] && optimistic.has(ordered[0].key))
      reached.push(indexedStates.optimisticLeader)
    if (
      syncedLeader &&
      history.changes.some(
        (change) =>
          change.kind === `delete` && change.target === syncedLeader.key,
      )
    )
      reached.push(indexedStates.hiddenLeader)
    if (
      term.nulls === `last` &&
      passing.some(({ rank }) => rank == null) &&
      passing.some(({ rank }) => rank != null)
    )
      reached.push(indexedStates.nullsLastPage)
    const requested = history.requestedLimit
    const whole = Math.trunc(requested)
    if (windowCount(requested) === undefined)
      reached.push(indexedStates.invalidCount)
    // A take of a fractional count would return the row past the truncation.
    const fraction = requested - whole
    if (fraction > 0 && fraction < 0.5 && passing.length > whole)
      reached.push(indexedStates.roundsDown)
  } else {
    reached.push(indexedStates.noOrderIndex)
    if (fieldOrder && unorderedByKey)
      reached.push(indexedStates.leadingIndexOnly)
  }
  if (filter !== `none`) reached.push(indexedStates.noWhereIndex)
  return {
    route,
    visibleKeys: [...visible.keys()].sort((left, right) => left - right),
    passing: new Map(passing.map((entry) => [entry.key, entry])),
    all: ordered,
    prefix: ordered.slice(0, limit),
    requestedCount: windowCount(history.requestedLimit),
    reached,
  }
}

const noSnapshot = `no snapshot`
type Snapshot = Array<number> | string
type IndexedObservation = {
  iteration: Array<number>
  optimizedFirst: Snapshot
  bounded: Snapshot
  unbounded: Snapshot
  // Not read without `where`.
  optimizedWhere: Snapshot | null
  // A subscription's first ordered page; not read without an index on the
  // one order field.
  page: Snapshot | null
  // The ordered snapshot at the history's requested limit.
  requested: Snapshot
}

// One collation for the index and for every read: an index answers an order
// only under the same collation function.
const indexCollation = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0

/**
 * A subscription's first ordered page, as the live-query loader reads it:
 * the reader that `findIndexForField` gives for the rank field, natively or
 * through `ReverseIndex`, set with `setOrderByIndex`, then one
 * `requestLimitedSnapshot` without a cursor. The page is the keys that the
 * subscription delivers. Only an order of the one rank field has such a
 * reader, so any other order, or a Collection without an index, reads none.
 */
function firstPage(
  collection: Collection<StoredScanRow, number>,
  history: ReadonlyHistory<IndexedScanCase>,
  where: Func | undefined,
  orderBy: OrderBy,
  rankOptions: CompareOptions,
): Snapshot | null {
  const reader =
    history.then === `none` && !history.computed
      ? findIndexForField(collection, [`rank`], rankOptions)
      : undefined
  if (!reader) return null
  const delivered: Array<number> = []
  const subscription = collection.subscribeChanges(
    (changes) => {
      for (const change of changes) delivered.push(change.key)
    },
    { includeInitialState: false, whereExpression: where },
  )
  try {
    subscription.setOrderByIndex(reader)
    subscription.requestLimitedSnapshot({ orderBy, limit: history.limit })
    return delivered
  } catch (error) {
    return `threw ${String(error)}`
  } finally {
    subscription.unsubscribe()
  }
}

/**
 * The production path is the public Collection of `driveScan`, with the
 * history's index mode. A manual index exists before the optimistic changes,
 * so they reach it as changes. The cut is each snapshot's return. A snapshot
 * that throws, or returns no array, is an observation for the check.
 */
async function driveIndexedScan(
  history: ReadonlyHistory<IndexedScanCase>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const rankOptions = {
    ...history.term,
    stringSort: `custom` as const,
    compare: indexCollation,
  }
  const where = scanWhere(history.filter)
  const orderBy = [
    ...scanOrderBy(history, rankOptions),
    ...(history.then === `none`
      ? []
      : [
          {
            expression: new PropRef([`extra`]),
            compareOptions: {
              direction: history.then,
              nulls: `first` as const,
            },
          },
        ]),
  ]
  await openScanCollection(
    history,
    {
      autoIndex: history.index === `eager` ? `eager` : `off`,
      defaultIndexType: BTreeIndex,
    },
    (collection) => {
      const snapshot = (options: CurrentStateAsChangesOptions): Snapshot => {
        try {
          return (
            collection
              .currentStateAsChanges({ where, ...options })
              ?.map(({ key }) => key) ?? noSnapshot
          )
        } catch (error) {
          return `threw ${String(error)}`
        }
      }
      const iteration = Array.from(collection.keys())
      observe(`snapshots returned`, {
        iteration,
        optimizedFirst: snapshot({
          orderBy,
          limit: history.limit,
          optimizedOnly: true,
        }),
        bounded: snapshot({ orderBy, limit: history.limit }),
        unbounded: snapshot({ orderBy }),
        optimizedWhere: where ? snapshot({ optimizedOnly: true }) : null,
        page: firstPage(collection, history, where, orderBy, rankOptions),
        requested: snapshot({ orderBy, limit: history.requestedLimit }),
      } satisfies IndexedObservation)
      for (const state of expectedIndexedScan(history, iteration).reached)
        observe(`reach`, state)
    },
    // A manual index exists before the optimistic changes.
    (collection) => {
      if (history.index === `manual`)
        collection.createIndex((entry) => entry.rank, {
          options: { compareOptions: { ...rankOptions, direction: `asc` } },
        })
    },
  )
}

function checkIndexedScan(
  history: ReadonlyHistory<IndexedScanCase>,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const entry = trace.find(
    ({ checkpoint }) => checkpoint === `snapshots returned`,
  )
  if (!entry)
    return violation(`snapshots returned`, `no snapshot returned`, `order`)
  const actual = entry.value as IndexedObservation
  const expected = expectedIndexedScan(history, actual.iteration)
  // The scan owes the exact stable order. The index owes distinct passing
  // rows with the same sequence of order values.
  const judge = (
    law: string,
    snapshot: Snapshot | null,
    rows: ReadonlyArray<ScanRow>,
  ) => {
    if (expected.route === `scan` || !Array.isArray(snapshot))
      return differs(
        entry.checkpoint,
        law,
        snapshot,
        rows.map(({ key }) => key),
      )
    return differs(
      entry.checkpoint,
      law,
      snapshot.map((key, at) => {
        const found = expected.passing.get(key)
        return !found
          ? `${key} does not pass where`
          : snapshot.indexOf(key) !== at
            ? `${key} repeats`
            : orderValues(found, history)
      }),
      rows.map((found) => orderValues(found, history)),
      `the snapshot's order values differ from the ordered prefix`,
    )
  }
  const routeLaw = expected.route === `index` ? `index order` : `order`
  const result =
    differs(
      entry.checkpoint,
      `order`,
      actual.iteration.slice().sort((left, right) => left - right),
      expected.visibleKeys,
      `the Collection iterates other keys than the visible rows`,
    ) ??
    (expected.route === `index`
      ? judge(`optimized only`, actual.optimizedFirst, expected.prefix)
      : differs(
          entry.checkpoint,
          `optimized only`,
          actual.optimizedFirst,
          noSnapshot,
          `no index answers this order, so optimizedOnly owes no snapshot`,
        )) ??
    judge(routeLaw, actual.bounded, expected.prefix) ??
    judge(routeLaw, actual.unbounded, expected.all) ??
    differs(
      entry.checkpoint,
      `optimized only`,
      actual.optimizedWhere,
      history.filter === `none` ? null : noSnapshot,
      `no index holds a where field, so optimizedOnly owes no snapshot`,
    ) ??
    (expected.route === `index`
      ? judge(`index order`, actual.page, expected.prefix)
      : differs(
          entry.checkpoint,
          `index order`,
          actual.page,
          null,
          `no index answers this order, so no subscription page is read`,
        )) ??
    (expected.requestedCount === undefined
      ? differs(
          entry.checkpoint,
          `window count`,
          actual.requested,
          invalidWindowCount,
        )
      : judge(
          `window count`,
          actual.requested,
          expected.all.slice(0, expected.requestedCount),
        )) ??
    pass
  return result.kind === `violation`
    ? result
    : constructedReachVerdict(history, trace)
}

// The scan grammar, an index mode, and a second order term. The inverse
// lets a constructed history go back through the arbitrary.
const indexedScanCase: fc.Arbitrary<IndexedScanCase> = fc
  .tuple(
    scanCase,
    // Weighted so that a quarter of the generated histories take the index.
    fc.oneof(
      { weight: 1, arbitrary: fc.constant(`none` as const) },
      { weight: 2, arbitrary: fc.constant(`eager` as const) },
      { weight: 2, arbitrary: fc.constant(`manual` as const) },
    ),
    fc.oneof(
      { weight: 3, arbitrary: fc.constant(`none` as const) },
      { weight: 1, arbitrary: fc.constant(`asc` as const) },
      { weight: 1, arbitrary: fc.constant(`desc` as const) },
    ),
  )
  .map(
    ([base, index, then]): IndexedScanCase => ({ ...base, index, then }),
    (value) => {
      const { index, then, ...base } = value as IndexedScanCase
      return [base, index, then]
    },
  )

function resolveIndexedScan(
  history: ReadonlyHistory<IndexedScanCase>,
): IndexedScanCase {
  return carryRequirements(history, {
    ...resolveScan(history),
    index: history.index,
    then: history.then,
  })
}

// The generated index mode, or a manual index where the generated one is none.
const someIndex = ({ index }: IndexedScanCase) =>
  index === `none` ? `manual` : index

// Each construction enters the states it names, from any generated base.
const indexedConstructions: ReadonlyArray<ConstructedHistory<IndexedScanCase>> =
  [
    {
      name: `the index leads with a row without the tag`,
      enters: [indexedStates.rejectedLeader, indexedStates.noWhereIndex],
      build: (history): IndexedScanCase => {
        const { first, last } = edgeRanks(history.term)
        return {
          ...history,
          index: someIndex(history),
          then: `none`,
          computed: false,
          filter: `tag`,
          changes: [],
          rows: [
            { key: 0, rank: first, tag: undefined, extra: 1 },
            passingRow(1, last),
            { key: 2, rank: first, tag: `y`, extra: 1 },
          ],
        }
      },
    },
    {
      name: `limit one cuts two rows of the leading rank in the index`,
      enters: [indexedStates.tieCut],
      build: (history): IndexedScanCase => {
        const { first, last } = edgeRanks(history.term)
        return {
          ...history,
          index: someIndex(history),
          then: `none`,
          computed: false,
          limit: 1,
          changes: [],
          rows: [first, last, first].map((rank, key) => passingRow(key, rank)),
        }
      },
    },
    {
      name: `three rows of one rank order by extra against their keys`,
      enters: [indexedStates.leadingIndexOnly, indexedStates.noOrderIndex],
      build: (history): IndexedScanCase => {
        const { first, last } = edgeRanks(history.term)
        return {
          ...history,
          index: someIndex(history),
          then: history.then === `none` ? `desc` : history.then,
          computed: false,
          filter: history.filter === `tag and extra` ? `tag` : history.filter,
          changes: [],
          rows: [
            { ...passingRow(0, first), extra: 0 },
            passingRow(1, first),
            { ...passingRow(2, first), extra: 0 },
            passingRow(3, last),
          ],
        }
      },
    },
    {
      name: `the first read of an eager Collection orders by the field`,
      enters: [indexedStates.eager],
      build: (history): IndexedScanCase => ({
        ...history,
        index: `eager`,
        then: `none`,
        computed: false,
        changes: [],
        rows: [5, 3, null, 3, 9].map((rank, key) => passingRow(key, rank)),
      }),
    },
    {
      name: `a descending order over an ascending manual index`,
      enters: [indexedStates.reversed],
      build: (history): IndexedScanCase => ({
        ...history,
        index: `manual`,
        term: { ...history.term, direction: `desc` },
        then: `none`,
        computed: false,
        changes: [],
        rows: [5, 3, undefined, 3, 9, null].map((rank, key) =>
          passingRow(key, rank),
        ),
      }),
    },
    {
      name: `an optimistic insert and update lead the index`,
      enters: [indexedStates.optimisticLeader],
      build: (history): IndexedScanCase => {
        const { first, last } = edgeRanks(history.term)
        return {
          ...history,
          index: someIndex(history),
          then: `none`,
          computed: false,
          changes: [
            { kind: `insert`, row: passingRow(100, first) },
            { kind: `update`, target: 1, rank: first },
          ],
          rows: [0, 1, 2].map((key) => passingRow(key, last)),
        }
      },
    },
    {
      name: `an optimistic delete removes the leader of the index`,
      enters: [indexedStates.hiddenLeader],
      build: (history): IndexedScanCase => {
        const { first, last } = edgeRanks(history.term)
        return {
          ...history,
          index: someIndex(history),
          then: `none`,
          computed: false,
          changes: [{ kind: `delete`, target: 1 }],
          rows: [
            passingRow(0, last),
            passingRow(1, first),
            passingRow(2, last),
          ],
        }
      },
    },
    {
      // Ranked rows lead and the nullish rows trail, so the first page owes
      // ranked rows before any nullish one.
      name: `a first subscription page from an index with nulls last`,
      enters: [indexedStates.nullsLastPage],
      build: (history): IndexedScanCase => ({
        ...history,
        index: someIndex(history),
        term: { ...history.term, nulls: `last` },
        then: `none`,
        computed: false,
        changes: [],
        rows: [null, 5, undefined, 3, 9].map((rank, key) =>
          passingRow(key, rank),
        ),
      }),
    },
    {
      // NaN, -1 or Infinity, by the generated limit.
      name: `an invalid limit over an index`,
      enters: [indexedStates.invalidCount],
      build: (history): IndexedScanCase => ({
        ...withRequestedLimit(
          history,
          [Number.NaN, -1, Infinity][history.limit - 1]!,
        ),
        index: someIndex(history),
        then: `none`,
        computed: false,
      }),
    },
    {
      // 0.25, 1.25 or 2.25, by the generated limit.
      name: `a quarter limit over an index`,
      enters: [indexedStates.roundsDown],
      build: (history): IndexedScanCase => ({
        ...withRequestedLimit(history, history.limit - 0.75),
        index: someIndex(history),
        then: `none`,
        computed: false,
      }),
    },
    {
      name: `a computed order over a Collection with an index`,
      enters: [indexedStates.noOrderIndex],
      build: (history): IndexedScanCase => ({
        ...history,
        index: someIndex(history),
        computed: true,
        changes: [],
        rows: [5, 3, 9].map((rank, key) => passingRow(key, rank)),
      }),
    },
  ]

const corruptIndexed =
  (change: (actual: IndexedObservation) => Partial<IndexedObservation>) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) =>
      entry.checkpoint === `snapshots returned`
        ? {
            ...entry,
            value: {
              ...(entry.value as IndexedObservation),
              ...change(entry.value as IndexedObservation),
            },
          }
        : entry,
    )

oracleProperty({
  id: `cursor.indexed-snapshot`,
  law: {
    statement: `A snapshot that an index on its one order field answers, read from the Collection or as a subscription's first ordered page, returns distinct visible rows that pass WHERE with the order values of the ordered prefix; any other order returns the scan's stable ordered prefix; an optimizedOnly snapshot is that same answer when an index answers it and undefined when none does; and on either route a limit is a PostgreSQL window count, as cursor.filtered-bounded-scan states it.`,
    authority: `The orderBy and limit contract of docs/guides/live-queries.md, as the mixed index order owner states it (an index is a route and cannot choose another public prefix, with tie order unspecified); the reverse index owner's reader order; CollectionSubscription.requestLimitedSnapshot ("It uses that range index to load the items in the order of the index"; only a cursor page may load more than the limit); the laws of cursor.filtered-bounded-scan for the scan; and for optimizedOnly, CollectionSubscription.requestSnapshot ("It can only fail if there is no index to fulfill the request and the optimizedOnly option is set to true"), its onUnoptimized option, and the WHERE publication owner's optimizedOnly snapshot.`,
    limits: `A BTreeIndex on the rank field, manual and ascending or created by eager indexing, no index on a WHERE field, a second order term on the numeric extra field only, and the grammar of cursor.filtered-bounded-scan otherwise. The order of rows that tie under an index is not judged, an order read that throws is not generated, and the optimizedOnly snapshot without WHERE and order is not read. The subscription reads one first page without a cursor; its later pages and its provider request are not judged.`,
  },
  // What this oracle owns: the snapshot function with its ordered-key
  // selection, on the index route and on the scan beside an index, and a
  // subscription's first ordered page from that index.
  owns: [
    `src/collection/change-events.ts#currentStateAsChanges`,
    `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
  ],
  histories: {
    arbitrary: indexedScanCase,
    runs: 100,
    fixedSeeds: [24910003],
    states: Object.values(indexedStates),
    constructed: requireReach(indexedConstructions),
  },
  resolve: resolveIndexedScan,
  model: (plan) => plan,
  driver: driveIndexedScan,
  check: (plan, trace) => checkIndexedScan(plan, trace),
  calibrations: [
    {
      name: `omits the observation of an indexed state`,
      law: `constructed reach`,
      history: { constructed: `the index leads with a row without the tag` },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
    {
      name: `returns the indexed leader that WHERE rejects`,
      law: `index order`,
      history: { constructed: `the index leads with a row without the tag` },
      corrupt: corruptIndexed(() => ({ unbounded: [0, 1] })),
    },
    {
      name: `returns one row of a rank twice`,
      law: `index order`,
      history: {
        constructed: `limit one cuts two rows of the leading rank in the index`,
      },
      corrupt: corruptIndexed(() => ({ unbounded: [0, 0, 1] })),
    },
    {
      name: `returns the rows of one rank in key order under two order terms`,
      law: `order`,
      history: {
        constructed: `three rows of one rank order by extra against their keys`,
      },
      corrupt: corruptIndexed(() => ({ unbounded: [0, 1, 2, 3] })),
    },
    {
      name: `finds no index in the first read of an eager Collection`,
      law: `optimized only`,
      history: {
        constructed: `the first read of an eager Collection orders by the field`,
      },
      corrupt: corruptIndexed(() => ({ optimizedFirst: noSnapshot })),
    },
    {
      // The page that starts from the nullish group: the nullish rows alone.
      name: `a first page returns the nullish rows of a nulls-last index`,
      law: `index order`,
      history: {
        constructed: `a first subscription page from an index with nulls last`,
      },
      corrupt: corruptIndexed(() => ({ page: [0, 2] })),
    },
    {
      name: `scans a computed order that optimizedOnly forbids`,
      law: `optimized only`,
      history: {
        constructed: `a computed order over a Collection with an index`,
      },
      corrupt: corruptIndexed(({ bounded }) => ({ optimizedFirst: bounded })),
    },
    {
      name: `takes the row past a quarter limit from the index`,
      law: `window count`,
      history: { constructed: `a quarter limit over an index` },
      corrupt: corruptIndexed(({ requested, unbounded }) => ({
        requested: (unbounded as Array<number>).slice(
          0,
          (requested as Array<number>).length + 1,
        ),
      })),
    },
    {
      name: `scans a WHERE that optimizedOnly forbids`,
      law: `optimized only`,
      history: { constructed: `the index leads with a row without the tag` },
      corrupt: corruptIndexed(() => ({ optimizedWhere: [1] })),
    },
  ],
})

/**
 * # What does a refused limit say in each build?
 *
 * ```ts
 * collection.currentStateAsChanges({ limit: 2 })
 * // → throws Error "limit cannot be used without orderBy" in a development build
 * // → throws Error "TanStack DB error 94: <docs URL>#error-94" in a production build
 * // → throws one of those two Errors in a runtime without `process`
 * ```
 *
 * A limit names a prefix, and only an order defines one, so every limit
 * without an order is refused, zero included, and so is an invalid window
 * count such as -1 or NaN, or a fraction such as 1.5. The refusal is error site 94.
 * Its development text is frozen in `fixtures/error-site-messages.json`, and
 * its production form is the code line of the error message contract
 * (`production-error-messages-oracle.test.ts`). The switch reads
 * `process.env.NODE_ENV`. An unbundled browser has no `process`: the build
 * probe in `src/error-message.ts` exists so that the switch still yields a
 * library message there, and not the failure of the read itself. Which of
 * the two messages such a runtime shows is not stated, so the model allows
 * both.
 *
 * The histories are every build with limits 0, 2, -1, 1.5 and NaN, with and without
 * `where`. The driver sets the build for the one synchronous snapshot call:
 * `NODE_ENV` for the two builds, and an undefined `process` global for the
 * runtime without one. A browser has no such binding at all; either way the
 * read throws. The check compares the text of what the snapshot threw.
 *
 * Limits: the message of the refusal only; one row; the production path is
 * the public Collection. That a production bundle drops the development text
 * belongs to the bundle check of the error message owner.
 */
type RefusalBuild = `development` | `production` | `no process`
type RefusalCase = { build: RefusalBuild; limit: number; filtered: boolean }

const refusalText = {
  development: `Error: limit cannot be used without orderBy`,
  production: `Error: TanStack DB error 94: https://tanstack.com/db/latest/docs/errors#error-94`,
}
const refusalStates = {
  production: `a production build refuses a limit`,
  noProcess: `a runtime without process refuses a limit`,
}
const refusalLabel = ({ build, limit, filtered }: RefusalCase) =>
  `${build}, limit ${limit}${filtered ? `, where` : ``}`

async function driveRefusal(
  history: ReadonlyHistory<RefusalCase>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const collection = createCollection<StoredScanRow, number>({
    getKey: (value) => value.key,
    autoIndex: `off`,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        write({ type: `insert`, value: storedScanRow(passingRow(0, 1)) })
        commit()
        markReady()
      },
    },
  })
  await withHistoryCleanup(
    async () => {
      await collection.preload()
      const options = {
        limit: history.limit,
        where: history.filtered
          ? new Func(`eq`, [new PropRef([`tag`]), new Value(`x`)])
          : undefined,
      }
      if (history.build === `no process`) vi.stubGlobal(`process`, undefined)
      else vi.stubEnv(`NODE_ENV`, history.build)
      let refusal: string
      try {
        refusal = `returned ${collection.currentStateAsChanges(options)?.length} rows`
      } catch (error) {
        refusal = String(error)
      } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
      observe(`limit refused`, refusal)
      if (history.build === `production`)
        observe(`reach`, refusalStates.production)
      if (history.build === `no process`)
        observe(`reach`, refusalStates.noProcess)
    },
    () => [() => collection.cleanup()],
  )
}

const refusalCases: Array<RefusalCase> = (
  [`development`, `production`, `no process`] as const
).flatMap((build) =>
  [0, 2, -1, 1.5, Number.NaN].flatMap((limit) =>
    [false, true].map((filtered) => ({ build, limit, filtered })),
  ),
)

oracleProperty({
  id: `cursor.refused-limit-message`,
  law: {
    statement: `A limit without an order is refused with the frozen development text in a development build, with the code line of error 94 in a production build, and with one of those two messages in a runtime without process.`,
    authority: `Collection.currentStateAsChanges and its refusal; the error message contract (maintainer decisions of 2026-10-07, production-error-messages-oracle.test.ts) with site 94 of fixtures/error-site-messages.json and docs/errors.md#error-94; and for a runtime without process, the build probe of src/error-message.ts ("The pure probe supports unbundled browsers") with the unbundled-browser check of collection-config-bundle.test.ts.`,
    limits: `The refusal's message for limits 0, 2, -1, 1.5 and NaN, with and without WHERE, over one row; process is an undefined global, where a browser has no binding. Bundle erasure of the development text is the error message owner's.`,
  },
  // What this oracle owns: the refusal at the head of the snapshot function.
  owns: [`src/collection/change-events.ts#currentStateAsChanges`],
  histories: {
    enumerated: refusalCases,
    states: Object.values(refusalStates),
  },
  label: refusalLabel,
  model: ({ build }) =>
    build === `no process` ? Object.values(refusalText) : [refusalText[build]],
  driver: driveRefusal,
  check: (_history, trace, allowed) => {
    const refusal = trace.find(
      ({ checkpoint }) => checkpoint === `limit refused`,
    )?.value
    return allowed.includes(refusal as string)
      ? pass
      : violation(
          `limit refused`,
          `the snapshot ${String(refusal)}; expected ${allowed.join(` or `)}`,
          `refused limit message`,
        )
  },
  calibrations: [
    {
      name: `shows the development text in a production build`,
      law: `refused limit message`,
      history: { enumerated: `production, limit 2` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `limit refused`
            ? { ...entry, value: refusalText.development }
            : entry,
        ),
    },
    {
      name: `fails on the missing process instead of refusing`,
      law: `refused limit message`,
      history: { enumerated: `no process, limit 2` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `limit refused`
            ? {
                ...entry,
                value: `TypeError: Cannot read properties of undefined (reading 'env')`,
              }
            : entry,
        ),
    },
    {
      name: `accepts a limit of zero without an order`,
      law: `refused limit message`,
      history: { enumerated: `development, limit 0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `limit refused`
            ? { ...entry, value: `returned 0 rows` }
            : entry,
        ),
    },
  ],
})

/**
 * # Does a WHERE snapshot report a failed read, or hide it behind a scan?
 *
 * ```ts
 * collection.createIndex((row) => row.rank, { indexType: FailingIndex })
 * collection.currentStateAsChanges({ where: eq(row.rank, 3) })
 * // → throws the error that the index threw; `console.warn` is not called
 * collection.currentStateAsChanges({ where: and(eq(row.rank, 3), nope(row.rank)) })
 * // → throws "Unknown function: nope"; `console.warn` is not called
 * ```
 *
 * A WHERE snapshot without an order has two readers that can fail. **The
 * index read** asks each index whether it covers the compared field, and
 * then asks it for the keys of the compared value. An index type is user
 * code behind `IndexInterface`, so either answer can throw. **The compiled
 * predicate** is built from the WHERE expression, and an expression that
 * names an unknown function cannot compile.
 *
 * The plausible wrong answer is a full scan with a warning. After a failed
 * index read, the scan returns the right rows, so the caller sees a snapshot
 * and a broken index stays in the Collection for the ordered snapshot and
 * for the next write. After a failed compilation, the scan fails the same
 * way: the caller sees the warning "falling back to full scan" and then the
 * error of a scan that never ran.
 *
 * The law: for every WHERE snapshot without an order in which the index read
 * or the compilation of the predicate throws, `currentStateAsChanges` throws
 * that error and writes no console warning, with and without
 * `optimizedOnly`. An index that throws from a read contradicts
 * `IndexInterface`, and AGENTS.md ("Separate Valid Edge Cases from Contract
 * Contradictions") requires a contradictory collaborator signal to throw at
 * the boundary and forbids a silent fallback. A caller that breaks the law
 * sees rows and a warning where the error is owed.
 *
 * The model reads only the fault of the plan and names the error that the
 * caller is owed: the text that the driver's index throws, or the text of
 * `UnknownFunctionError`. The driver builds a public Collection with one
 * index on `rank`. Its index type is a `BTreeIndex` whose value reads or
 * whose field match throw, or a plain `BTreeIndex` under a predicate that
 * cannot compile. It counts the throws of the index and the calls of
 * `console.warn` during each snapshot, and it reports an index state only
 * when the index did throw. The cut is each snapshot's return.
 *
 * Limits: one index on an integer field; a WHERE that compares that field
 * with integer literals by `eq`, `in`, `gt`, a `gt` and `lt` pair, or a
 * disjunction of two `eq`, each of which the snapshot serves from the index;
 * at most 12 synced rows and no optimistic state. A snapshot with an order,
 * a subscription's snapshot request, a failing write to an index, and a
 * `get` or `entries` of the host that throws are outside this property.
 */
type SnapshotFault =
  `index value read` | `index field match` | `predicate compilation`
type FailureCase = {
  fault: SnapshotFault
  comparison: `eq` | `in` | `gt` | `gt and lt` | `eq or eq`
  literal: number
  rows: Array<{ key: number; rank: number }>
}

const failureStates: Record<SnapshotFault, string> = {
  'index value read': `the index throws when the snapshot asks for a value's keys`,
  'index field match': `the index throws when the snapshot asks whether it covers the field`,
  'predicate compilation': `the predicate names an unknown function`,
}
const indexFailure = `the index cannot answer`

// The error that the caller is owed, as the driver prints a thrown error.
const owedFailure = ({ fault }: ReadonlyHistory<FailureCase>) =>
  fault === `predicate compilation`
    ? `threw QueryCompilationError: Unknown function: nope`
    : `threw Error: ${indexFailure}`

type FailureSnapshot = {
  // Sorted keys, the text of what the snapshot threw, or `no result`.
  outcome: Array<number> | string
  warnings: number
  indexThrows: number
}
type FailureObservation = {
  scanning: FailureSnapshot
  optimizedOnly: FailureSnapshot
}

/**
 * A `BTreeIndex` with one failing reader. The value reads are `lookup` and
 * `rangeQuery`; the field match is `matchesField`. Writes to the index keep
 * the inherited behavior, so the Collection builds it without error.
 */
function failingIndexType(fault: SnapshotFault, onThrow: () => void) {
  const fail = (): never => {
    onThrow()
    throw new Error(indexFailure)
  }
  if (fault === `index value read`)
    return class extends BTreeIndex<number> {
      lookup(): Set<number> {
        return fail()
      }
      rangeQuery(): Set<number> {
        return fail()
      }
    }
  if (fault === `index field match`)
    return class extends BTreeIndex<number> {
      matchesField(): boolean {
        return fail()
      }
    }
  return BTreeIndex
}

function failureWhere({
  fault,
  comparison,
  literal,
}: ReadonlyHistory<FailureCase>) {
  const rank = new PropRef([`rank`])
  const compare = (name: string, value: unknown) =>
    new Func(name, [rank, new Value(value)])
  const indexed =
    comparison === `in`
      ? compare(`in`, [literal, literal + 1])
      : comparison === `gt and lt`
        ? new Func(`and`, [compare(`gt`, literal), compare(`lt`, literal + 3)])
        : comparison === `eq or eq`
          ? new Func(`or`, [compare(`eq`, literal), compare(`eq`, literal + 1)])
          : compare(comparison, literal)
  return fault === `predicate compilation`
    ? new Func(`and`, [indexed, new Func(`nope`, [rank])])
    : indexed
}

/**
 * The production path is the public Collection after preload fulfills, with
 * the index created through `createIndex`. Each snapshot is read with a
 * fresh count of index throws and warnings.
 */
async function driveFailure(
  history: ReadonlyHistory<FailureCase>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  let indexThrows = 0
  const collection = createCollection<{ key: number; rank: number }, number>({
    getKey: (value) => value.key,
    autoIndex: `off`,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const entry of history.rows)
          write({ type: `insert`, value: { ...entry } })
        commit()
        markReady()
      },
    },
  })
  const warn = vi.spyOn(console, `warn`).mockImplementation(() => {})
  await withHistoryCleanup(
    async () => {
      await collection.preload()
      collection.createIndex((entry) => entry.rank, {
        indexType: failingIndexType(history.fault, () => indexThrows++),
      })
      const where = failureWhere(history)
      const snapshot = (optimizedOnly: boolean): FailureSnapshot => {
        indexThrows = 0
        warn.mockClear()
        let outcome: FailureSnapshot[`outcome`]
        try {
          outcome =
            collection
              .currentStateAsChanges({ where, optimizedOnly })
              ?.map(({ key }) => key)
              .sort((left, right) => left - right) ?? `no result`
        } catch (error) {
          outcome = `threw ${String(error)}`
        }
        return { outcome, warnings: warn.mock.calls.length, indexThrows }
      }
      const observation: FailureObservation = {
        scanning: snapshot(false),
        optimizedOnly: snapshot(true),
      }
      observe(`snapshots returned`, observation)
      // An index state is entered only when the index threw in both reads.
      if (
        history.fault === `predicate compilation` ||
        (observation.scanning.indexThrows > 0 &&
          observation.optimizedOnly.indexThrows > 0)
      )
        observe(`reach`, failureStates[history.fault])
    },
    () => [() => warn.mockRestore(), () => collection.cleanup()],
  )
}

function checkFailure(
  history: ReadonlyHistory<FailureCase>,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const law = `failure propagates`
  const entry = trace.find(
    ({ checkpoint }) => checkpoint === `snapshots returned`,
  )
  if (!entry)
    return violation(`snapshots returned`, `no snapshot returned`, law)
  const actual = entry.value as FailureObservation
  const owed = { outcome: owedFailure(history), warnings: 0 }
  const seen = ({ outcome, warnings }: FailureSnapshot) => ({
    outcome,
    warnings,
  })
  return (
    differs(entry.checkpoint, law, seen(actual.scanning), owed) ??
    differs(
      entry.checkpoint,
      law,
      seen(actual.optimizedOnly),
      owed,
      `the optimizedOnly snapshot hides the failure`,
    ) ??
    pass
  )
}

const failureCase: fc.Arbitrary<FailureCase> = fc.record({
  fault: fc.constantFrom(
    `index value read` as const,
    `index field match` as const,
    `predicate compilation` as const,
  ),
  comparison: fc.constantFrom(
    `eq` as const,
    `in` as const,
    `gt` as const,
    `gt and lt` as const,
    `eq or eq` as const,
  ),
  literal: fc.integer({ min: 0, max: 5 }),
  rows: fc.uniqueArray(
    fc.record({
      key: fc.integer({ min: 0, max: 15 }),
      rank: fc.integer({ min: 0, max: 7 }),
    }),
    { maxLength: 12, selector: ({ key }) => key },
  ),
})

const corruptFailure =
  (wrong: (history: FailureSnapshot) => FailureSnapshot) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) =>
      entry.checkpoint === `snapshots returned`
        ? {
            ...entry,
            value: {
              ...(entry.value as FailureObservation),
              scanning: wrong((entry.value as FailureObservation).scanning),
            },
          }
        : entry,
    )

oracleProperty({
  id: `cursor.where-snapshot-failure`,
  law: {
    statement: `For every WHERE snapshot without an order in which an index read or the compilation of the predicate throws, currentStateAsChanges throws that error and writes no console warning, with and without optimizedOnly.`,
    authority: `AGENTS.md, "Separate Valid Edge Cases from Contract Contradictions": a contradictory collaborator signal throws at the boundary and is never converted into a silent fallback. IndexInterface: matchesField, lookup and rangeQuery return their answers. UnknownFunctionError for a function that the predicate compiler does not know.`,
    limits: `One custom index on an integer field; a WHERE that compares that field with integer literals by eq, in, gt, a gt and lt pair, or two eq under or; at most 12 synced rows; no optimistic state. A snapshot with an order, a subscription's snapshot request, a failing index write, and a failing get or entries of the host are outside.`,
  },
  owns: [`src/collection/change-events.ts#currentStateAsChanges`],
  histories: {
    arbitrary: failureCase,
    runs: 50,
    fixedSeeds: [24910003],
    states: Object.values(failureStates),
    // Each construction keeps the generated comparison, literal and rows.
    constructed: (Object.keys(failureStates) as Array<SnapshotFault>).map(
      (fault) => ({
        name: `the generated snapshot with a failing ${fault}`,
        enters: [failureStates[fault]],
        build: (history: FailureCase): FailureCase => ({ ...history, fault }),
      }),
    ),
  },
  model: (plan) => plan,
  driver: driveFailure,
  check: (plan, trace) => checkFailure(plan, trace),
  calibrations: [
    {
      name: `returns the scanned rows with a warning after a failed index read`,
      law: `failure propagates`,
      history: {
        constructed: `the generated snapshot with a failing index value read`,
      },
      corrupt: corruptFailure((snapshot) => ({
        ...snapshot,
        outcome: [],
        warnings: 1,
      })),
    },
    {
      name: `warns before it throws the compilation error`,
      law: `failure propagates`,
      history: {
        constructed: `the generated snapshot with a failing predicate compilation`,
      },
      corrupt: corruptFailure((snapshot) => ({ ...snapshot, warnings: 1 })),
    },
  ],
})

/**
 * # Does a snapshot hide an order read that throws?
 *
 * This property owns what an ordered snapshot does when the read of an order
 * term throws, checked at the return of `collection.currentStateAsChanges`.
 * It owns `currentStateAsChanges` and, through it, `getOrderedKeys`.
 *
 * ```ts
 * // row 1 is { key: 1, meta: { get rank() { throw failure } } }
 * collection.currentStateAsChanges({ orderBy: [asc(row.meta.rank)] })
 * // → throws `failure`, when the answer depends on row 1's rank
 * // → throws `failure` or returns the one possible answer, when it does not
 * collection.currentStateAsChanges({ where: gt(row.group, 0), orderBy })
 * // → returns the ordered rows, when row 1 fails `where`
 * ```
 *
 * A stored row can hold a nested object whose getter throws. A root field
 * cannot: the Collection reads every root field when it stores the row, so
 * the write fails first. The plausible wrong answers are quiet ones. A scan
 * that catches the error and orders the row as nullish, or leaves the row
 * out, returns rows, and nothing tells the caller that the order is a guess.
 * A WHERE read is different: a predicate that throws on a row rejects it.
 *
 * Three parts decide what is owed. **The ordered rows** are the visible rows
 * that pass WHERE; only they have order terms. **The needed read**: an order
 * term is read "only when a comparison needs it", so a snapshot may finish
 * without one. **The possible answers** are the answers of the snapshot over
 * every value that the throwing reads could have returned.
 *
 * The law: for every ordered snapshot, if two values of a throwing read give
 * different answers, the snapshot throws the error of a throwing read of an
 * ordered row. No implementation can return the right rows without that
 * read, and Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: when
 * reading an `orderBy` term throws, the snapshot throws that error; it does
 * not sort the row as nullish and it does not skip the row. If every value
 * gives one answer, the snapshot returns that answer or throws such an
 * error: a lone ordered row, a zero limit, a second term of a row that no
 * row ties on the first, and a tie group that the limit cuts need no read,
 * and the decision does not forbid one. The error of a row that is not
 * ordered is never owed. `cursor.filtered-bounded-scan` orders "the visible
 * rows that pass WHERE", and PostgreSQL and SQLite, which the maintainer's
 * tie-order decision of the same day follows, evaluate `ORDER BY` over the
 * rows that WHERE keeps.
 *
 * The model does not sort around a hole. It replaces each throwing rank with
 * each value that can change its place: null, a value below every rank, each
 * rank, and a value above each rank. It filters and stable-sorts the plain
 * rows once per assignment and collects the distinct answers. More than one
 * answer owes an error; one answer is the allowed return. The driver stores
 * each throwing row with a getter that throws that row's own `Error` object
 * and reports a caught error by identity, so a wrapped or replaced error is
 * not "that error". It observes `collection.keys()` as the tie-order premise
 * and counts `console.warn` calls: an eager Collection tries to index a
 * field term, the index reads every row when it is built, the build fails
 * with a warning, and the snapshot scans. So no index ever orders a row
 * whose read throws, and the eager history is the witness of that route.
 * WHERE is an equality, which the stored-row prefilter tests before the scan
 * visits a row, or a comparison, which only the full predicate tests. The
 * second is where a scan that reads order terms before WHERE shows.
 *
 * Limits: integer ranks 0 to 3, `null` and `undefined`; the throwing term is
 * a nested field or `coalesce` of it, alone or after one integer field; WHERE
 * is absent, one equality, or one comparison, on another field; at most eight synced rows, two
 * optimistic inserts and two optimistic deletes; at most two throwing rows;
 * limits 1 to 3 plus the zero and unbounded snapshots. A WHERE that reads
 * the throwing path has no owner for "a throwing predicate rejects the row",
 * so it is outside. So are an `optimizedOnly` snapshot, a manual index (its
 * `createIndex` throws), a write of a throwing row under an existing index
 * (it crashes the Collection), the warning of the failed eager build, and a
 * subscription's snapshot request.
 */
type ThrowRank = number | null | undefined | `throws`
type ThrowRow = {
  key: number
  rank: ThrowRank
  tag: `x` | `y`
  group: number
}
type ThrowCase = {
  term: Term
  groupTerm: Term
  // Order by `coalesce(meta.rank)` instead of the `meta.rank` field.
  computed: boolean
  // Order by the `group` field first, so the rank is the second term.
  afterGroup: boolean
  // WHERE `tag = 'x'`, which the stored-row prefilter also tests, or
  // `group > 0`, which only the full predicate tests.
  filter: `none` | `tag` | `group`
  eager: boolean
  limit: number
  rows: Array<ThrowRow>
  inserts: Array<ThrowRow>
  deletes: Array<number>
}

const throwStates = {
  field: `the answer depends on a field term whose read throws`,
  computed: `the answer depends on a computed term whose read throws`,
  second: `a tie on the first term needs a second term whose read throws`,
  bounded: `a bounded answer depends on a term whose read throws`,
  filtered: `the answer depends on the throwing read of a row that passes WHERE`,
  optimistic: `the answer depends on the throwing read of an optimistic row`,
  two: `two ordered rows throw their own errors`,
  lone: `the only ordered row throws`,
  untied: `no row ties the throwing row on the first term`,
  cut: `the limit cuts the tie group of the throwing row`,
  rejected: `WHERE rejects every row whose order read throws`,
  compared: `only the full predicate rejects the row whose order read throws`,
  hidden: `an optimistic delete hides the row whose order read throws`,
  eager: `eager indexing cannot index the throwing row`,
} as const

const throwLaw = `throwing order read`
const errorOfRow = (key: number) => `threw the error of row ${key}`

// SQL equality and comparison over non-null fields.
const passesThrowFilter = (
  { tag, group }: ThrowRow,
  filter: ThrowCase[`filter`],
) => (filter === `tag` ? tag === `x` : filter === `none` || group > 0)

/** The visible rows: synced rows less the deleted ones, then the inserts. */
function visibleThrowRows(history: ReadonlyHistory<ThrowCase>) {
  const rows = new Map(history.rows.map((entry) => [entry.key, entry]))
  for (const key of history.deletes) rows.delete(key)
  for (const entry of history.inserts) rows.set(entry.key, entry)
  return rows
}

/**
 * What one snapshot owes: the errors of the ordered rows that throw, and the
 * possible answers. Each throwing rank takes every value that can change its
 * place among the ranks of the plan, so two answers mean that no snapshot
 * can be right without a throwing read.
 */
function owedThrowSnapshot(
  history: ReadonlyHistory<ThrowCase>,
  iteration: ReadonlyArray<number>,
  limit: number | undefined,
) {
  const visible = visibleThrowRows(history)
  const ordered = iteration
    .flatMap((key) => visible.get(key) ?? [])
    .filter((entry) => passesThrowFilter(entry, history.filter))
  const throwing = ordered.filter(({ rank }) => rank === `throws`)
  const ranks = [
    ...new Set(
      ordered.flatMap(({ rank }) => (typeof rank === `number` ? [rank] : [])),
    ),
  ].sort((left, right) => left - right)
  // Ranks are integers, so a half step is strictly between two of them.
  const candidates: Array<number | null> = [
    null,
    (ranks[0] ?? 0) - 1,
    ...(ranks.length === 0 ? [0] : ranks.flatMap((rank) => [rank, rank + 0.5])),
  ]
  const terms = history.afterGroup
    ? [history.groupTerm, history.term]
    : [history.term]
  const answers = new Map<string, Array<number>>()
  const assign = (assigned: ReadonlyArray<number | null>) => {
    if (assigned.length < throwing.length) {
      for (const value of candidates) assign([...assigned, value])
      return
    }
    const tuple = (entry: ThrowRow) => {
      const rank =
        entry.rank === `throws` ? assigned[throwing.indexOf(entry)] : entry.rank
      return history.afterGroup ? [entry.group, rank] : [rank]
    }
    const answer = ordered
      .slice()
      .sort((left, right) => compareTuple(tuple(left), tuple(right), terms))
      .slice(0, limit)
      .map(({ key }) => key)
    answers.set(answer.join(), answer)
  }
  assign([])
  return {
    ordered,
    throwing,
    errors: throwing.map(({ key }) => errorOfRow(key)),
    answers: [...answers.values()],
  }
}

/** The states a history enters, from the plan and the iteration order. */
function enteredThrowStates(
  history: ReadonlyHistory<ThrowCase>,
  iteration: ReadonlyArray<number>,
): Array<string> {
  const visible = [...visibleThrowRows(history).values()]
  const all = owedThrowSnapshot(history, iteration, undefined)
  const bounded = owedThrowSnapshot(history, iteration, history.limit)
  const depends = all.answers.length > 1
  const inserted = new Set(history.inserts.map(({ key }) => key))
  const throwsAt = (rows: ReadonlyArray<ThrowRow>) =>
    rows.some(({ rank }) => rank === `throws`)
  const reached: Array<string> = []
  const enter = (state: string, entered: boolean) => {
    if (entered) reached.push(state)
  }
  enter(throwStates.field, depends && !history.computed && !history.afterGroup)
  enter(
    throwStates.computed,
    depends && history.computed && !history.afterGroup,
  )
  enter(throwStates.second, depends && history.afterGroup)
  enter(throwStates.bounded, bounded.answers.length > 1)
  enter(throwStates.filtered, depends && all.ordered.length < visible.length)
  enter(
    throwStates.optimistic,
    depends && all.throwing.some(({ key }) => inserted.has(key)),
  )
  enter(throwStates.two, depends && all.throwing.length === 2)
  enter(throwStates.lone, all.ordered.length === 1 && all.throwing.length === 1)
  enter(
    throwStates.untied,
    !depends &&
      history.afterGroup &&
      all.throwing.length > 0 &&
      all.ordered.length > 1,
  )
  enter(
    throwStates.cut,
    depends && bounded.answers.length === 1 && history.afterGroup,
  )
  enter(
    throwStates.rejected,
    all.throwing.length === 0 && all.ordered.length > 1 && throwsAt(visible),
  )
  enter(
    throwStates.compared,
    history.filter === `group` &&
      all.throwing.length === 0 &&
      all.ordered.length > 1 &&
      throwsAt(visible),
  )
  enter(
    throwStates.hidden,
    !throwsAt(visible) && throwsAt(history.rows) && all.ordered.length > 1,
  )
  return reached
}

type ThrowSnapshot = Array<number> | string
type ThrowObservation = {
  iteration: Array<number>
  bounded: ThrowSnapshot
  unbounded: ThrowSnapshot
  empty: ThrowSnapshot
}

/**
 * The production path is the public Collection after preload fulfills: a
 * sync transaction supplies the synced rows and one open optimistic
 * transaction the inserts and deletes. A throwing row's `meta.rank` is a
 * getter that throws that row's own error. The cut is each snapshot's
 * return, and a caught error is reported as its row's only when it is that
 * same object.
 */
async function driveThrowingOrder(
  history: ReadonlyHistory<ThrowCase>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  type Stored = {
    key: number
    tag: string
    group: number
    meta: { rank?: number | null }
  }
  const failures = new Map<number, Error>()
  const stored = ({ key, rank, tag, group }: ThrowRow): Stored => {
    if (rank !== `throws`)
      return { key, tag, group, meta: rank === undefined ? {} : { rank } }
    const failure = new Error(`the rank of row ${key} cannot be read`)
    failures.set(key, failure)
    return {
      key,
      tag,
      group,
      meta: {
        get rank(): number {
          throw failure
        },
      },
    }
  }
  const collection = createCollection<Stored, number>({
    getKey: (value) => value.key,
    autoIndex: history.eager ? `eager` : `off`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const entry of history.rows)
          write({ type: `insert`, value: stored(entry) })
        commit()
        markReady()
      },
    },
  })
  const transaction = createTransaction({
    autoCommit: false,
    mutationFn: async () => {},
  })
  const warn = vi.spyOn(console, `warn`).mockImplementation(() => {})
  await withHistoryCleanup(
    async () => {
      await collection.preload()
      transaction.mutate(() => {
        for (const key of history.deletes) collection.delete(key)
        for (const entry of history.inserts) collection.insert(stored(entry))
      })
      const rank = new PropRef([`meta`, `rank`])
      const orderBy = [
        ...(history.afterGroup
          ? [
              {
                expression: new PropRef([`group`]),
                compareOptions: history.groupTerm,
              },
            ]
          : []),
        {
          expression: history.computed ? new Func(`coalesce`, [rank]) : rank,
          compareOptions: history.term,
        },
      ]
      const where =
        history.filter === `none`
          ? undefined
          : history.filter === `tag`
            ? new Func(`eq`, [new PropRef([`tag`]), new Value(`x`)])
            : new Func(`gt`, [new PropRef([`group`]), new Value(0)])
      const snapshot = (limit: number | undefined): ThrowSnapshot => {
        try {
          return collection
            .currentStateAsChanges({ where, orderBy, limit })!
            .map(({ key }) => key)
        } catch (error) {
          for (const [key, failure] of failures)
            if (error === failure) return errorOfRow(key)
          return `threw ${String(error)}`
        }
      }
      const iteration = Array.from(collection.keys())
      observe(`snapshots returned`, {
        iteration,
        bounded: snapshot(history.limit),
        unbounded: snapshot(undefined),
        empty: snapshot(0),
      } satisfies ThrowObservation)
      for (const state of enteredThrowStates(history, iteration))
        observe(`reach`, state)
      // Production decides this state: the failed build of an eager index
      // is the only warning of these snapshots.
      if (history.eager && warn.mock.calls.length > 0)
        observe(`reach`, throwStates.eager)
    },
    () => [
      () => warn.mockRestore(),
      () => transaction.rollback(),
      () => collection.cleanup(),
    ],
  )
}

function checkThrowingOrder(
  history: ReadonlyHistory<ThrowCase>,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const entry = trace.find(
    ({ checkpoint }) => checkpoint === `snapshots returned`,
  )
  if (!entry)
    return violation(`snapshots returned`, `no snapshot returned`, throwLaw)
  const actual = entry.value as ThrowObservation
  const judge = (
    name: string,
    seen: ThrowSnapshot,
    limit: number | undefined,
  ): Verdict | undefined => {
    const owed = owedThrowSnapshot(history, actual.iteration, limit)
    if (typeof seen === `string`)
      return owed.errors.includes(seen)
        ? undefined
        : violation(
            entry.checkpoint,
            `the ${name} snapshot ${seen}; the ordered rows that throw owe ${owed.errors.join(`, `) || `no error`}`,
            throwLaw,
          )
    if (owed.answers.length > 1)
      return violation(
        entry.checkpoint,
        `the ${name} snapshot returned ${JSON.stringify(seen)} where its answer depends on a read that throws: ${owed.errors.join(`, `)}`,
        throwLaw,
      )
    return differs(entry.checkpoint, throwLaw, seen, owed.answers[0])
  }
  return (
    differs(
      entry.checkpoint,
      throwLaw,
      actual.iteration.slice().sort((left, right) => left - right),
      [...visibleThrowRows(history).keys()].sort((left, right) => left - right),
      `the Collection iterates other keys than the visible rows`,
    ) ??
    judge(`bounded`, actual.bounded, history.limit) ??
    judge(`unbounded`, actual.unbounded, undefined) ??
    judge(`zero-limit`, actual.empty, 0) ??
    pass
  )
}

const throwRowFields = {
  rank: fc.oneof(
    { weight: 6, arbitrary: fc.integer({ min: 0, max: 3 }) },
    { weight: 1, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.constant(undefined) },
    { weight: 2, arbitrary: fc.constant(`throws` as const) },
  ),
  tag: fc.constantFrom(`x` as const, `y` as const),
  group: fc.integer({ min: 0, max: 2 }),
}
// Synced keys are 0..11 and optimistic inserts use 100..101, so an insert
// never collides with a synced row.
const throwCase: fc.Arbitrary<ThrowCase> = fc.record({
  term: termArbitrary,
  groupTerm: termArbitrary,
  computed: fc.boolean(),
  afterGroup: fc.boolean(),
  filter: fc.constantFrom(`none` as const, `tag` as const, `group` as const),
  eager: fc.boolean(),
  limit: fc.integer({ min: 1, max: 3 }),
  rows: fc.uniqueArray(
    fc.record({ key: fc.integer({ min: 0, max: 11 }), ...throwRowFields }),
    { maxLength: 8, selector: ({ key }) => key },
  ),
  inserts: fc.uniqueArray(
    fc.record({ key: fc.integer({ min: 100, max: 101 }), ...throwRowFields }),
    { maxLength: 2, selector: ({ key }) => key },
  ),
  deletes: fc.uniqueArray(fc.integer({ min: 0, max: 11 }), { maxLength: 2 }),
})

/**
 * Keeps a delete only of a synced row, and at most two visible rows that
 * throw: a later one reads `null`. A Collection without a visible throwing
 * row is not eager, because its eager index would answer the snapshot, and
 * an index owes no tie order.
 */
function resolveThrowingOrder(history: ReadonlyHistory<ThrowCase>): ThrowCase {
  const synced = new Set(history.rows.map(({ key }) => key))
  const deletes = history.deletes.filter((key) => synced.has(key))
  let throwing = 0
  const bound = (entry: ThrowRow): ThrowRow =>
    entry.rank === `throws` && !deletes.includes(entry.key) && ++throwing > 2
      ? { ...entry, rank: null }
      : entry
  const rows = history.rows.map(bound)
  const inserts = history.inserts.map(bound)
  return {
    ...history,
    rows,
    inserts,
    deletes,
    eager: history.eager && throwing > 0,
  }
}

const throwingRow = (key: number, group = 1, tag: `x` | `y` = `x`) =>
  ({ key, rank: `throws`, tag, group }) satisfies ThrowRow
const rankedRow = (key: number, rank: number, group = 1): ThrowRow => ({
  key,
  rank,
  tag: `x`,
  group,
})
// One throwing row between two ranked rows that all pass WHERE and tie on
// the group: every snapshot with a positive limit depends on its rank.
const throwingBase = (history: ThrowCase): ThrowCase => ({
  ...history,
  computed: false,
  afterGroup: false,
  filter: `none`,
  eager: false,
  inserts: [],
  deletes: [],
  rows: [rankedRow(0, 2), throwingRow(1), rankedRow(2, 1)],
})
// The group that sorts strictly before group 1 under a term.
const leadingGroup = (term: Term) => (term.direction === `asc` ? 0 : 2)

const throwConstructions: ReadonlyArray<ConstructedHistory<ThrowCase>> = [
  {
    name: `a field term throws between two ranked rows`,
    enters: [throwStates.field, throwStates.bounded],
    build: (history): ThrowCase => throwingBase(history),
  },
  {
    name: `a computed term throws between two ranked rows`,
    enters: [throwStates.computed, throwStates.bounded],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: true,
    }),
  },
  {
    name: `a second term throws in a group of three`,
    enters: [throwStates.second, throwStates.bounded],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      afterGroup: true,
    }),
  },
  {
    name: `a second term throws behind a row of the leading group`,
    enters: [throwStates.second, throwStates.cut],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      afterGroup: true,
      limit: 1,
      rows: [
        rankedRow(0, 2),
        throwingRow(1),
        rankedRow(2, 1, leadingGroup(history.groupTerm)),
      ],
    }),
  },
  {
    name: `a second term throws in a group of its own`,
    enters: [throwStates.untied],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      afterGroup: true,
      rows: [rankedRow(0, 2, 0), throwingRow(1), rankedRow(2, 1, 2)],
    }),
  },
  {
    name: `the throwing row is alone`,
    enters: [throwStates.lone],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      afterGroup: history.afterGroup,
      rows: [throwingRow(1)],
    }),
  },
  {
    name: `the throwing row fails WHERE`,
    enters: [throwStates.rejected],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      afterGroup: history.afterGroup,
      filter: `tag`,
      rows: [rankedRow(0, 2), throwingRow(1, 1, `y`), rankedRow(2, 1)],
    }),
  },
  {
    name: `the throwing row fails a comparison in WHERE`,
    enters: [throwStates.rejected, throwStates.compared],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      afterGroup: history.afterGroup,
      filter: `group`,
      rows: [rankedRow(0, 2), throwingRow(1, 0), rankedRow(2, 1)],
    }),
  },
  {
    name: `the throwing row passes WHERE beside a row that fails it`,
    enters: [throwStates.filtered, throwStates.bounded],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      filter: history.filter === `group` ? `group` : `tag`,
      rows: [
        rankedRow(0, 2),
        throwingRow(1),
        { ...rankedRow(2, 1, 0), tag: `y` },
        rankedRow(3, 1),
      ],
    }),
  },
  {
    name: `an optimistic insert throws`,
    enters: [throwStates.optimistic, throwStates.bounded],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      rows: [rankedRow(0, 2), rankedRow(2, 1)],
      inserts: [throwingRow(100)],
    }),
  },
  {
    name: `an optimistic delete removes the throwing row`,
    enters: [throwStates.hidden],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      afterGroup: history.afterGroup,
      deletes: [1],
    }),
  },
  {
    name: `an eager Collection orders by the throwing field`,
    enters: [throwStates.eager, throwStates.field, throwStates.bounded],
    build: (history): ThrowCase => ({ ...throwingBase(history), eager: true }),
  },
  {
    name: `two rows throw around a ranked row`,
    enters: [throwStates.two, throwStates.bounded],
    build: (history): ThrowCase => ({
      ...throwingBase(history),
      computed: history.computed,
      rows: [throwingRow(0), rankedRow(1, 1), throwingRow(2)],
    }),
  },
]

const corruptThrowingOrder =
  (wrong: Partial<ThrowObservation>) => (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) =>
      entry.checkpoint === `snapshots returned`
        ? {
            ...entry,
            value: { ...(entry.value as ThrowObservation), ...wrong },
          }
        : entry,
    )

oracleProperty({
  id: `cursor.throwing-order-read`,
  law: {
    statement: `For every ordered snapshot, if two values of an order read that throws give different answers, currentStateAsChanges throws the error of a throwing read of a visible row that passes WHERE; if every value gives one answer, it returns that answer or throws such an error.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: when reading an orderBy term throws, the snapshot throws that error; it does not sort the row as nullish and it does not skip the row. Order terms are read "only when a comparison needs it" (getOrderedKeys). cursor.filtered-bounded-scan: the order applies to the visible rows that pass WHERE, as ORDER BY does in PostgreSQL and SQLite.`,
    limits: `Integer ranks 0 to 3, null and undefined; the throwing term is a nested field or coalesce of it, alone or after one integer field; WHERE absent, one equality, or one comparison, on another field; at most eight synced rows, two optimistic inserts, two optimistic deletes and two throwing rows; limits 1 to 3 plus the zero and unbounded snapshots. A WHERE that reads the throwing path, optimizedOnly, a manual index, a write of a throwing row under an index, the warning of a failed eager build, and a subscription's snapshot request are outside.`,
  },
  owns: [`src/collection/change-events.ts#currentStateAsChanges`],
  histories: {
    arbitrary: throwCase,
    runs: 100,
    fixedSeeds: [24910003],
    states: Object.values(throwStates),
    constructed: throwConstructions,
  },
  resolve: resolveThrowingOrder,
  model: (plan) => plan,
  driver: driveThrowingOrder,
  check: (plan, trace) => checkThrowingOrder(plan, trace),
  calibrations: [
    {
      name: `orders the throwing row as nullish and returns rows`,
      law: throwLaw,
      history: { constructed: `a field term throws between two ranked rows` },
      corrupt: corruptThrowingOrder({ unbounded: [1, 2, 0] }),
    },
    {
      name: `skips the throwing row of a computed term`,
      law: throwLaw,
      history: {
        constructed: `a computed term throws between two ranked rows`,
      },
      corrupt: corruptThrowingOrder({ unbounded: [2, 0] }),
    },
    {
      name: `returns a bounded prefix where the error is owed`,
      law: throwLaw,
      history: { constructed: `a field term throws between two ranked rows` },
      corrupt: corruptThrowingOrder({ bounded: [] }),
    },
    {
      name: `throws another error than the read threw`,
      law: throwLaw,
      history: { constructed: `a field term throws between two ranked rows` },
      corrupt: corruptThrowingOrder({
        unbounded: `threw Error: the rank of row 1 cannot be read`,
      }),
    },
    {
      name: `throws the error of a row that WHERE rejects`,
      law: throwLaw,
      history: { constructed: `the throwing row fails WHERE` },
      corrupt: corruptThrowingOrder({ unbounded: errorOfRow(1) }),
    },
    {
      name: `reads the order term of a row before a comparison rejects it`,
      law: throwLaw,
      history: {
        constructed: `the throwing row fails a comparison in WHERE`,
      },
      corrupt: corruptThrowingOrder({ bounded: errorOfRow(1) }),
    },
    {
      name: `throws the error of a row that an optimistic delete hides`,
      law: throwLaw,
      history: {
        constructed: `an optimistic delete removes the throwing row`,
      },
      corrupt: corruptThrowingOrder({ bounded: errorOfRow(1) }),
    },
    {
      name: `returns a wrong order where no read is needed`,
      law: throwLaw,
      history: { constructed: `a second term throws in a group of its own` },
      corrupt: corruptThrowingOrder({ unbounded: [1, 0, 2] }),
    },
  ],
})

/**
 * # Does a row whose index read fails leave a key behind?
 *
 * This property owns what a snapshot returns after a removal or a sync
 * update whose old row throws on a read, checked at the return of
 * `currentStateAsChanges`. It owns that function and the removal and update
 * of `BTreeIndex` and `BasicIndex`.
 *
 * ```ts
 * collection.createIndex((row) => row.meta.rank, { indexType: BTreeIndex })
 * // row 1's `meta.rank` throws once row 1 is deleted, or replaced by a sync update
 * collection.currentStateAsChanges({ where: gt(row.meta.rank, 0) })
 * // → the visible rows that pass WHERE, without row 1 or with its new value
 * collection.currentStateAsChanges({ orderBy: [row.meta.rank], limit: 2 })
 * // → the first two visible rows by rank, each with its visible value
 * ```
 *
 * Why can a deleted row come back? An index finds the entry to remove by
 * evaluating its expression on the removed row. When that read throws, the
 * index warns (warning 216) and the removal goes on, so the Collection drops
 * the row. If the index keeps the entry, a read that trusts the index
 * returns the key with an `undefined` value: an indexed WHERE answers with
 * the index's keys, and an ordered read takes its keys from the index. A
 * sync update removes the old entry the same way, so an index that keeps it
 * answers `eq(rank, 3)` with a row whose visible rank is 4.
 *
 * Two parts decide the result. **The entry** is the value the index stored
 * for a key when it added the row; the removed or replaced row cannot name
 * it again. **The route** is the snapshot's read of that index: the keys of
 * an indexed WHERE, or the ordered walk of an order on the indexed field,
 * with and without WHERE and a limit.
 *
 * For every history of synced rows, some of whose reads throw once a sync
 * or an optimistic delete removes them or a sync update replaces them, every
 * snapshot returns only visible rows, each with its visible value: the
 * WHERE snapshot holds exactly the visible rows that pass WHERE, and an
 * ordered snapshot holds distinct such rows whose ranks are those of the
 * ordered prefix. The `keyCount` of each index is the number of visible
 * rows. Each failed read of an index writes one warning (warning 216 of
 * `docs/errors.md`), and each failed comparison of an update writes one
 * warning (warning 266). The authority is the snapshot contract of
 * `cursor.indexed-snapshot` ("distinct visible rows that pass WHERE") and of
 * the WHERE publication owner, with the removal warning of
 * `warnRemovalFailure` that lets the removal go on, and the decision that
 * `cursor.failed-update-publication` states for the update. A caller that
 * breaks the law sees a deleted key, often with an `undefined` value, a row
 * under its old rank, or a row the limit should have kept out.
 *
 * The model is the plan's rows with their updated ranks, less the removed
 * ones, filtered by the WHERE comparison and sorted by rank. Rows of one
 * rank may come in any order, as the indexed snapshot owner allows. The
 * driver stores each row's rank in a nested `meta` object, which the
 * Collection keeps by reference, and makes a fragile row's getter throw from
 * the moment the driver removes or replaces it. It counts those throws by
 * key, so a state is reached only when each read the model expects to throw
 * did throw. It counts the calls of `console.warn` after the index exists,
 * and reads the public `keyCount` of each index of the Collection: the one
 * that `createIndex` returned, or the one that an eager subscription made.
 *
 * Limits: one ascending index on `meta.rank`, manual or eager, or none;
 * integer ranks 0 to 5; WHERE `eq`, `gt` or `in` on that field; at most 10
 * synced rows, 3 removals and 3 updates of other rows. Sync deletes run
 * first, then the sync updates (in one sync transaction, or one each), then
 * the optimistic deletes in one open transaction. A new value that throws,
 * an update over an optimistic row, and a row whose top-level fields throw
 * are not generated. The writes run in a development build, a production
 * build or a runtime without `process`; the reads run in the test's own.
 * This property counts the warnings, and `cursor.failed-update-publication`
 * judges their text.
 */
type RemovalRow = { key: number; rank: number; fragile: boolean }
type RemovalCase = {
  index: `none` | `BTreeIndex` | `BasicIndex`
  // An index made by a subscription's WHERE under eager indexing, or by
  // createIndex.
  eager: boolean
  direction: `asc` | `desc`
  comparison: `eq` | `gt` | `in`
  literal: number
  limit: number
  rows: Array<RemovalRow>
  removals: Array<{ target: number; optimistic: boolean }>
  // Sync updates of rows that no removal targets, to a new plain value.
  updates: Array<{ target: number; rank: number }>
  // The updates commit in one sync transaction, or in one each.
  batched: boolean
  // The build that the writes run in, which decides each warning's text.
  build: RefusalBuild
}
// Each entry is a row's key and the rank of the value returned, or `no row`.
type RemovalSnapshot = Array<[number, number | `no row`]> | string
type RemovalObservation = {
  where: RemovalSnapshot
  ordered: RemovalSnapshot
  bounded: RemovalSnapshot
  orderedWhere: RemovalSnapshot
  boundedWhere: RemovalSnapshot
}
type IndexObservation = { keyCounts: Array<number>; warnings: number }
// A change a subscriber receives: a delete names its key; an insert or an
// update also gives the rank of its new value.
type PublishedChange = [string, number] | [string, number, number]
// What one write step returns, and the changes it publishes.
type PublishedStep = { returned: string; changes: Array<PublishedChange> }

const removalStates = {
  bTree: `a removal whose index read throws, in a BTreeIndex`,
  basic: `a removal whose index read throws, in a BasicIndex`,
  optimistic: `an optimistic delete whose index read throws`,
  passesWhere: `a row whose index read failed on removal passes WHERE`,
  leads: `a row whose index read failed on removal sorts inside the limit`,
} as const
const updateStates = {
  unindexed: `a sync update whose old row throws, without an index`,
  bTree: `a sync update whose old row throws, in a BTreeIndex`,
  basic: `a sync update whose old row throws, in a BasicIndex`,
  eager: `a sync update whose old row throws, in an eager index`,
  manual: `a sync update whose old row throws, in a manual index`,
  batched: `a sync update whose old row throws, in one batch with another row's update`,
  sameRank: `a sync update whose old row throws keeps its rank`,
  leavesWhere: `a sync update whose old row throws changes whether the row passes WHERE`,
  readableSame: `a sync update of a readable row keeps its rank`,
  production: `a production build warns of a sync update whose old row throws`,
  noProcess: `a runtime without process warns of a sync update whose old row throws`,
} as const
const removalLaw = `visible rows only`
const publicationLaw = `published as changed`

const passesRemovalWhere = (
  rank: number,
  { comparison, literal }: Pick<RemovalCase, `comparison` | `literal`>,
) =>
  comparison === `eq`
    ? rank === literal
    : comparison === `gt`
      ? rank > literal
      : rank === literal || rank === literal + 1

const byChangeKey = (left: PublishedChange, right: PublishedChange) =>
  left[1] - right[1]

// A warning the model owes: its code and the key it names.
type OwedWarning = { code: 216 | 266; key: number }
// The texts that the error message contract allows for a warning in a
// build: the frozen development text of fixtures/error-site-messages.json,
// or the code line of production-error-messages-oracle.test.ts. A runtime
// without `process` may show either (cursor.refused-limit-message).
function warningTexts(
  build: RefusalBuild,
  { code, key }: OwedWarning,
): Array<string> {
  const development =
    code === 266
      ? `Failed to compare the previous value of key ${key}; publishing it as changed:`
      : `Failed to evaluate index expression for key ${key} during removal:`
  const production = `TanStack DB warning ${code} (key=${key}): https://tanstack.com/db/latest/docs/errors#warning-${code}`
  return build === `development`
    ? [development]
    : build === `production`
      ? [production]
      : [development, production]
}
const warningName = ({ code, key }: OwedWarning) =>
  `warning ${code} for key ${key}`

function owedRemoval(plan: RemovalCase) {
  const removed = new Set(plan.removals.map(({ target }) => target))
  const updated = new Map(
    plan.updates.map(({ target, rank }) => [target, rank]),
  )
  const before = new Map(plan.rows.map((entry) => [entry.key, entry]))
  const indexes = plan.index === `none` ? 0 : 1
  const byRank = (left: RemovalRow, right: RemovalRow) =>
    plan.direction === `asc` ? left.rank - right.rank : right.rank - left.rank
  const visible = plan.rows
    .filter(({ key }) => !removed.has(key))
    .map((entry) => ({ ...entry, rank: updated.get(entry.key) ?? entry.rank }))
    .sort(byRank)
  const passing = visible.filter(({ rank }) => passesRemovalWhere(rank, plan))
  // A failed removal matters where the stale key could be read: a row the
  // WHERE keeps, or one that would sort inside the limit.
  const failed = plan.rows.filter(
    ({ key, fragile }) => fragile && removed.has(key),
  )
  const failedUpdates = plan.rows.filter(
    ({ key, fragile }) => fragile && updated.has(key),
  )
  // An index reads a removed row; the update's comparison reads the old row,
  // and each index reads it again to drop its entry. Each failed read warns:
  // warning 216 for an index's read, and warning 266 for a comparison.
  const warned: Array<OwedWarning> = [
    ...failed.flatMap(({ key }) =>
      Array.from({ length: indexes }, () => ({ code: 216 as const, key })),
    ),
    ...failedUpdates.flatMap(({ key }) => [
      { code: 266 as const, key },
      ...Array.from({ length: indexes }, () => ({ code: 216 as const, key })),
    ]),
  ]
  const index: IndexObservation = {
    keyCounts: Array<number>(indexes).fill(visible.length),
    warnings: warned.length,
  }
  const throwing = [...(indexes ? failed : []), ...failedUpdates].map(
    ({ key }) => key,
  )
  // A row whose old value cannot be read counts as changed; a readable row
  // publishes only a changed value.
  const published = ({ target, rank }: RemovalCase[`updates`][number]) =>
    before.get(target)!.fragile || before.get(target)!.rank !== rank
      ? [[`update`, target, rank] satisfies PublishedChange]
      : []
  const deleted = (
    removals: RemovalCase[`removals`],
    returned: string,
  ): Array<PublishedStep> =>
    removals.map(({ target }) => ({ returned, changes: [[`delete`, target]] }))
  const updateCommits = plan.batched
    ? plan.updates.length > 0
      ? [plan.updates]
      : []
    : plan.updates.map((update) => [update])
  // Each sync commit returns its applied receipt, `true`.
  const steps: Array<PublishedStep> = [
    ...deleted(
      plan.removals.filter(({ optimistic }) => !optimistic),
      `true`,
    ),
    ...updateCommits.map((batch) => ({
      returned: `true`,
      changes: batch.flatMap(published).sort(byChangeKey),
    })),
    ...deleted(
      plan.removals.filter(({ optimistic }) => optimistic),
      `mutated`,
    ),
  ]
  const states: Array<string> = []
  if (failed.length > 0 && indexes)
    states.push(
      plan.index === `BTreeIndex` ? removalStates.bTree : removalStates.basic,
    )
  if (
    indexes &&
    plan.removals.some(
      ({ target, optimistic }) =>
        optimistic && failed.some(({ key }) => key === target),
    )
  )
    states.push(removalStates.optimistic)
  if (indexes && failed.some(({ rank }) => passesRemovalWhere(rank, plan)))
    states.push(removalStates.passesWhere)
  if (
    indexes &&
    failed.some(
      (entry) =>
        visible.filter((other) => byRank(other, entry) < 0).length < plan.limit,
    )
  )
    states.push(removalStates.leads)
  if (failedUpdates.length > 0) {
    states.push(
      plan.index === `none`
        ? updateStates.unindexed
        : plan.index === `BTreeIndex`
          ? updateStates.bTree
          : updateStates.basic,
    )
    if (indexes)
      states.push(plan.eager ? updateStates.eager : updateStates.manual)
    if (plan.batched && plan.updates.length > 1)
      states.push(updateStates.batched)
  }
  if (failedUpdates.some(({ key, rank }) => updated.get(key) === rank))
    states.push(updateStates.sameRank)
  if (
    failedUpdates.some(
      ({ key, rank }) =>
        passesRemovalWhere(rank, plan) !==
        passesRemovalWhere(updated.get(key)!, plan),
    )
  )
    states.push(updateStates.leavesWhere)
  if (
    plan.rows.some(
      ({ key, rank, fragile }) => !fragile && updated.get(key) === rank,
    )
  )
    states.push(updateStates.readableSame)
  if (failedUpdates.length > 0 && plan.build === `production`)
    states.push(updateStates.production)
  if (failedUpdates.length > 0 && plan.build === `no process`)
    states.push(updateStates.noProcess)
  return { visible, passing, index, warned, throwing, steps, states }
}

/**
 * Drop a removal whose target is not a synced row, and an update whose
 * target is not a synced row or is removed. Without an index, the eager
 * flag means nothing.
 */
function resolveRemoval(history: ReadonlyHistory<RemovalCase>): RemovalCase {
  const keys = new Set(history.rows.map(({ key }) => key))
  const removals = history.removals.filter(({ target }) => keys.has(target))
  const removed = new Set(removals.map(({ target }) => target))
  return {
    ...history,
    eager: history.index !== `none` && history.eager,
    rows: [...history.rows],
    removals,
    updates: history.updates.filter(
      ({ target }) => keys.has(target) && !removed.has(target),
    ),
  }
}

/**
 * The production path is the public Collection after preload fulfills. A
 * manual index is created through `createIndex`, and an eager one by a
 * subscription with a WHERE on the field, before the writes. A subscriber of every change subscribes then.
 * Sync deletes run as their own sync transactions, then the sync updates,
 * then the optimistic deletes in one open transaction. The cuts are each
 * write's return with the changes it published, the status and the indexes
 * after the writes, and each snapshot's return.
 */
async function driveRemoval(
  plan: RemovalCase,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const retired = new Set<number>()
  const throws = new Map<number, number>()
  const stored = (source: RemovalRow) => ({
    key: source.key,
    meta: source.fragile
      ? {
          get rank() {
            if (retired.has(source.key)) {
              throws.set(source.key, (throws.get(source.key) ?? 0) + 1)
              throw new Error(`row ${source.key} is gone`)
            }
            return source.rank
          },
        }
      : { rank: source.rank },
  })
  type StoredRow = ReturnType<typeof stored>
  // The sync functions, kept for the writes after preload.
  let sync:
    | {
        begin: () => void
        write: (
          message:
            | { type: `delete`; key: number }
            | { type: `update`; value: StoredRow },
        ) => void
        commit: () => unknown
      }
    | undefined
  const collection = createCollection<StoredRow, number>({
    getKey: (value) => value.key,
    autoIndex: plan.eager ? `eager` : `off`,
    defaultIndexType: plan.index === `BasicIndex` ? BasicIndex : BTreeIndex,
    sync: {
      sync: (params) => {
        sync = params
        params.begin()
        for (const source of plan.rows)
          params.write({ type: `insert`, value: stored(source) })
        params.commit()
        params.markReady()
      },
    },
  })
  const transaction = createTransaction({
    autoCommit: false,
    mutationFn: async () => {},
  })
  const warn = vi.spyOn(console, `warn`).mockImplementation(() => {})
  const published: Array<PublishedChange> = []
  let subscription: { unsubscribe: () => void } | undefined
  await withHistoryCleanup(
    async () => {
      await collection.preload()
      // The Collection's default options: the indexed WHERE reads only an
      // index of those options, and the ordered read only one of its own.
      const rankOptions = {
        direction: plan.direction,
        nulls: `first` as const,
        stringSort: `locale` as const,
      }
      const rank = new PropRef([`meta`, `rank`])
      // A subscription's WHERE makes an eager index; the index stays when
      // the subscription ends.
      if (plan.eager)
        collection
          .subscribeChanges(() => {}, {
            whereExpression: new Func(`eq`, [rank, new Value(plan.literal)]),
          })
          .unsubscribe()
      else if (plan.index !== `none`)
        collection.createIndex((entry) => entry.meta.rank, {
          indexType: plan.index === `BTreeIndex` ? BTreeIndex : BasicIndex,
          options: { compareOptions: { ...rankOptions, direction: `asc` } },
        })
      subscription = collection.subscribeChanges(
        (changes) => {
          for (const change of changes)
            published.push(
              change.type === `delete`
                ? [change.type, change.key]
                : [change.type, change.key, change.value.meta.rank],
            )
        },
        { includeInitialState: true },
      )
      // The subscriber holds every row, so each later change is published as
      // what it does to a row the subscriber has.
      published.length = 0
      warn.mockClear()
      const step = (write: () => unknown): PublishedStep => {
        const from = published.length
        let returned: string
        try {
          returned = String(write())
        } catch (error) {
          returned = `threw ${String(error)}`
        }
        return {
          returned,
          changes: published.slice(from).sort(byChangeKey),
        }
      }
      const commit = (
        messages: Array<Parameters<NonNullable<typeof sync>[`write`]>[0]>,
      ) => {
        sync!.begin()
        for (const message of messages) sync!.write(message)
        return sync!.commit()
      }
      const fragile = new Set(
        plan.rows.filter((entry) => entry.fragile).map(({ key }) => key),
      )
      const retire = (keys: ReadonlyArray<number>) => {
        for (const key of keys) if (fragile.has(key)) retired.add(key)
      }
      const updateCommits = plan.batched
        ? plan.updates.length > 0
          ? [plan.updates]
          : []
        : plan.updates.map((update) => [update])
      // The writes run in the plan's build; the reads after them do not.
      if (plan.build === `no process`) vi.stubGlobal(`process`, undefined)
      else vi.stubEnv(`NODE_ENV`, plan.build)
      const steps: Array<PublishedStep> = []
      try {
        steps.push(
          ...plan.removals
            .filter(({ optimistic }) => !optimistic)
            .map(({ target }) =>
              step(() => {
                retire([target])
                return commit([{ type: `delete`, key: target }])
              }),
            ),
          ...updateCommits.map((batch) =>
            step(() => {
              retire(batch.map(({ target }) => target))
              return commit(
                batch.map(({ target, rank: next }) => ({
                  type: `update` as const,
                  value: { key: target, meta: { rank: next } },
                })),
              )
            }),
          ),
          ...plan.removals
            .filter(({ optimistic }) => optimistic)
            .map(({ target }) =>
              step(() => {
                retire([target])
                transaction.mutate(() => collection.delete(target))
                return `mutated`
              }),
            ),
        )
      } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
      observe(`writes`, steps)
      observe(
        `warned`,
        warn.mock.calls.map(([message]) => String(message)),
      )
      observe(
        `throws`,
        [...throws].sort(([left], [right]) => left - right),
      )
      observe(`status`, collection.status)
      observe(`index`, {
        keyCounts: [...collection.indexes.values()].map(
          ({ keyCount }) => keyCount,
        ),
        warnings: warn.mock.calls.length,
      } satisfies IndexObservation)
      const where =
        plan.comparison === `in`
          ? new Func(`in`, [rank, new Value([plan.literal, plan.literal + 1])])
          : new Func(plan.comparison, [rank, new Value(plan.literal)])
      const order = [{ expression: rank, compareOptions: rankOptions }]
      const snapshot = (
        options: CurrentStateAsChangesOptions,
      ): RemovalSnapshot => {
        try {
          return (
            collection
              .currentStateAsChanges(options)
              ?.map(({ key, value }): [number, number | `no row`] => {
                // A stale index key comes back without a row.
                const found = value as typeof value | undefined
                return [key, found === undefined ? `no row` : found.meta.rank]
              }) ?? noSnapshot
          )
        } catch (error) {
          return `threw ${String(error)}`
        }
      }
      const byKey = (seen: RemovalSnapshot) =>
        typeof seen === `string`
          ? seen
          : seen.slice().sort(([left], [right]) => left - right)
      observe(`snapshots returned`, {
        where: byKey(snapshot({ where })),
        ordered: snapshot({ orderBy: order }),
        bounded: snapshot({ orderBy: order, limit: plan.limit }),
        orderedWhere: snapshot({ orderBy: order, where }),
        boundedWhere: snapshot({ orderBy: order, where, limit: plan.limit }),
      } satisfies RemovalObservation)
      // The rows are readable again before cleanup rolls the optimistic
      // deletes back into the index.
      retired.clear()
    },
    () => [
      () => subscription?.unsubscribe(),
      () => transaction.rollback(),
      () => collection.cleanup(),
      () => warn.mockRestore(),
    ],
  )
}

function checkRemoval(
  plan: RemovalCase,
  trace: ReadonlyArray<Observation>,
  owed: ReturnType<typeof owedRemoval>,
): Verdict {
  const entry = trace.find(
    ({ checkpoint }) => checkpoint === `snapshots returned`,
  )
  if (!entry)
    return violation(`snapshots returned`, `no snapshot returned`, removalLaw)
  const actual = entry.value as RemovalObservation
  const passing = new Map(
    owed.passing.map((candidate) => [candidate.key, candidate]),
  )
  const visible = new Map(
    owed.visible.map((candidate) => [candidate.key, candidate]),
  )
  // An ordered snapshot owes distinct visible rows with their visible ranks,
  // in the ranks of the model's prefix.
  const ordered = (
    seen: RemovalSnapshot,
    rows: ReadonlyArray<RemovalRow>,
    owners: ReadonlyMap<number, RemovalRow>,
  ) =>
    differs(
      entry.checkpoint,
      removalLaw,
      typeof seen === `string`
        ? seen
        : seen.map(([key, rank], at) =>
            owners.get(key)?.rank !== rank
              ? `${key} is not a visible row with that rank (${rank})`
              : seen.findIndex(([other]) => other === key) !== at
                ? `${key} repeats`
                : rank,
          ),
      rows.map(({ rank }) => rank),
    )
  return (
    differs(
      `index`,
      removalLaw,
      trace.find(({ checkpoint }) => checkpoint === `index`)?.value,
      owed.index,
      `an index counts other rows than the visible ones, or a failed read warns otherwise`,
    ) ??
    differs(
      entry.checkpoint,
      removalLaw,
      actual.where,
      owed.passing
        .map(({ key, rank }): [number, number] => [key, rank])
        .sort(([left], [right]) => left - right),
      `the WHERE snapshot holds other rows than the visible rows that pass WHERE`,
    ) ??
    ordered(actual.ordered, owed.visible, visible) ??
    ordered(actual.bounded, owed.visible.slice(0, plan.limit), visible) ??
    ordered(actual.orderedWhere, owed.passing, passing) ??
    ordered(actual.boundedWhere, owed.passing.slice(0, plan.limit), passing) ??
    pass
  )
}

const removalCase: fc.Arbitrary<RemovalCase> = fc.record({
  index: fc.constantFrom(
    `BTreeIndex` as const,
    `BasicIndex` as const,
    `none` as const,
  ),
  eager: fc.boolean(),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  comparison: fc.constantFrom(`eq` as const, `gt` as const, `in` as const),
  literal: fc.integer({ min: 0, max: 5 }),
  limit: fc.integer({ min: 1, max: 3 }),
  rows: fc.uniqueArray(
    fc.record({
      key: fc.integer({ min: 0, max: 15 }),
      rank: fc.integer({ min: 0, max: 5 }),
      fragile: fc.boolean(),
    }),
    { maxLength: 10, selector: ({ key }) => key },
  ),
  removals: fc.uniqueArray(
    fc.record({
      target: fc.integer({ min: 0, max: 15 }),
      optimistic: fc.boolean(),
    }),
    { maxLength: 3, selector: ({ target }) => target },
  ),
  updates: fc.uniqueArray(
    fc.record({
      target: fc.integer({ min: 0, max: 15 }),
      rank: fc.integer({ min: 0, max: 5 }),
    }),
    { maxLength: 3, selector: ({ target }) => target },
  ),
  batched: fc.boolean(),
  build: fc.constantFrom(
    `development` as const,
    `production` as const,
    `no process` as const,
  ),
})

// A fragile row of the leading rank, removed, beside generated rows of other
// keys. The generated comparison keeps it inside WHERE through its literal
// (`gt` cannot hold the lowest rank, so that case compares by `eq`), and the
// limit keeps it inside the prefix.
const failedLeader =
  (index: `BTreeIndex` | `BasicIndex`, optimistic: boolean) =>
  (base: RemovalCase): RemovalCase => {
    const rank = base.direction === `asc` ? 0 : 5
    const comparison =
      base.comparison === `gt` && rank === 0 ? `eq` : base.comparison
    return {
      ...base,
      index,
      comparison,
      // `in` holds the literal and the next rank; `gt` holds the ranks above.
      literal: comparison === `eq` || rank === 0 ? rank : 4,
      rows: [
        { key: 15, rank, fragile: true },
        ...base.rows.filter(({ key }) => key !== 15).slice(0, 9),
      ],
      removals: [{ target: 15, optimistic }],
      updates: base.updates.filter(({ target }) => target !== 15),
    }
  }

// A fragile row 14 of the generated literal's rank, and a readable row 13
// two ranks away, both updated, beside generated rows and removals of lower
// keys. Under `eq` row 14 passes WHERE before its update; it leaves WHERE
// unless it keeps its rank, and row 13 enters WHERE unless it keeps its own.
const failedUpdate =
  (
    index: RemovalCase[`index`],
    eager: boolean,
    batched: boolean,
    keepRank: boolean,
    // The generated build, unless the construction names one.
    build?: RefusalBuild,
  ) =>
  (base: RemovalCase): RemovalCase => {
    const rank = base.literal
    const other = (rank + 2) % 6
    return {
      ...base,
      index,
      eager,
      batched,
      build: build ?? base.build,
      comparison: `eq`,
      rows: [
        { key: 14, rank, fragile: true },
        { key: 13, rank: other, fragile: false },
        ...base.rows.filter(({ key }) => key < 13).slice(0, 8),
      ],
      removals: base.removals.filter(({ target }) => target < 13),
      updates: [
        { target: 14, rank: keepRank ? rank : (rank + 1) % 6 },
        { target: 13, rank: keepRank ? other : rank },
      ],
    }
  }

const removalConstructions: ReadonlyArray<ConstructedHistory<RemovalCase>> = [
  {
    name: `a sync delete of the leader fails its BTreeIndex read`,
    enters: [
      removalStates.bTree,
      removalStates.passesWhere,
      removalStates.leads,
    ],
    build: failedLeader(`BTreeIndex`, false),
  },
  {
    name: `a sync delete of the leader fails its BasicIndex read`,
    enters: [
      removalStates.basic,
      removalStates.passesWhere,
      removalStates.leads,
    ],
    build: failedLeader(`BasicIndex`, false),
  },
  {
    name: `an optimistic delete of the leader fails its BTreeIndex read`,
    enters: [removalStates.bTree, removalStates.optimistic],
    build: failedLeader(`BTreeIndex`, true),
  },
  {
    name: `an optimistic delete of the leader fails its BasicIndex read`,
    enters: [removalStates.basic, removalStates.optimistic],
    build: failedLeader(`BasicIndex`, true),
  },
]

const updateConstructions: ReadonlyArray<ConstructedHistory<RemovalCase>> = [
  {
    name: `a batched sync update moves a throwing row out of WHERE in a manual BTreeIndex, in a production build`,
    enters: [
      updateStates.bTree,
      updateStates.manual,
      updateStates.batched,
      updateStates.leavesWhere,
      updateStates.production,
    ],
    build: failedUpdate(`BTreeIndex`, false, true, false, `production`),
  },
  {
    name: `a batched sync update moves a throwing row out of WHERE in an eager BasicIndex`,
    enters: [
      updateStates.basic,
      updateStates.eager,
      updateStates.batched,
      updateStates.leavesWhere,
    ],
    build: failedUpdate(`BasicIndex`, true, true, false),
  },
  {
    name: `a sync update moves a throwing row out of WHERE in an eager BTreeIndex`,
    enters: [updateStates.bTree, updateStates.eager, updateStates.leavesWhere],
    build: failedUpdate(`BTreeIndex`, true, false, false),
  },
  {
    name: `a batched sync update keeps the rank of a throwing row without an index, in a runtime without process`,
    enters: [
      updateStates.unindexed,
      updateStates.batched,
      updateStates.sameRank,
      updateStates.readableSame,
      updateStates.noProcess,
    ],
    build: failedUpdate(`none`, false, true, true, `no process`),
  },
  {
    name: `a sync update keeps the rank of a throwing row in a manual BasicIndex`,
    enters: [
      updateStates.basic,
      updateStates.manual,
      updateStates.sameRank,
      updateStates.readableSame,
    ],
    build: failedUpdate(`BasicIndex`, false, false, true),
  },
]

// A state counts only when each read that the model expects to throw did.
const throwingReadsThrew = (
  _plan: RemovalCase,
  trace: ReadonlyArray<Observation>,
  owed: ReturnType<typeof owedRemoval>,
) => {
  const throws = new Map(
    trace.find(({ checkpoint }) => checkpoint === `throws`)?.value as
      Array<[number, number]> | undefined,
  )
  return owed.throwing.every((key) => (throws.get(key) ?? 0) > 0)
    ? owed.states
    : []
}

const replaceObservation =
  <TValue>(checkpoint: string, change: (value: TValue) => TValue) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) =>
      entry.checkpoint === checkpoint
        ? { ...entry, value: change(entry.value as TValue) }
        : entry,
    )

oracleProperty({
  id: `cursor.failed-index-removal`,
  law: {
    statement: `For every history in which a read of a row that a removal drops or that a sync update replaces throws, every snapshot, a WHERE snapshot and an ordered snapshot with and without WHERE and a limit, returns only visible rows with their visible values: exactly the visible rows that pass WHERE, or distinct such rows in the ranks of the ordered prefix; the keyCount of each index is the number of visible rows, and each failed read of an index or of an update's comparison writes one warning.`,
    authority: `The snapshot contract of cursor.indexed-snapshot ("distinct visible rows that pass WHERE") and of the WHERE publication owner's indexed snapshot; IndexInterface.keyCount; warnRemovalFailure in src/indexes/base-index.ts and warning 216 of docs/errors.md, which let the removal go on after the failed read, so the Collection drops the row; and Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-10: when a read fails on a value that is being thrown away, the code goes on with a warning.`,
    limits: `One ascending BTreeIndex or BasicIndex on meta.rank with the Collection's default compare options, manual or eager, or none; integer ranks 0 to 5, WHERE eq, gt or in on that field, at most 10 synced rows, 3 removals and 3 updates of other rows (sync deletes, then sync updates in one transaction or one each, then optimistic deletes in one open transaction). A new value that throws, an update over an optimistic row and a throwing top-level field are not generated. The writes run in a development build, a production build or a runtime without process; the warnings' text is judged by cursor.failed-update-publication.`,
  },
  owns: [
    `src/collection/change-events.ts#currentStateAsChanges`,
    `src/indexes/btree-index.ts#BTreeIndex.remove`,
    `src/indexes/basic-index.ts#BasicIndex.remove`,
    `src/indexes/btree-index.ts#BTreeIndex.update`,
    `src/indexes/basic-index.ts#BasicIndex.update`,
  ],
  histories: {
    arbitrary: removalCase,
    runs: 50,
    fixedSeeds: [24910003],
    states: [...Object.values(removalStates), ...Object.values(updateStates)],
    constructed: [...removalConstructions, ...updateConstructions],
  },
  resolve: resolveRemoval,
  model: owedRemoval,
  reached: throwingReadsThrew,
  driver: driveRemoval,
  check: checkRemoval,
  calibrations: [
    {
      name: `returns the removed leader with no row`,
      law: removalLaw,
      history: {
        constructed: `a sync delete of the leader fails its BTreeIndex read`,
      },
      corrupt: replaceObservation(
        `snapshots returned`,
        (value: RemovalObservation): RemovalObservation => ({
          ...value,
          bounded: [[15, `no row`]],
        }),
      ),
    },
    {
      name: `counts the removed leader in the index`,
      law: removalLaw,
      history: {
        constructed: `an optimistic delete of the leader fails its BasicIndex read`,
      },
      corrupt: replaceObservation(`index`, (value: IndexObservation) => ({
        ...value,
        keyCounts: value.keyCounts.map((count) => count + 1),
      })),
    },
    {
      name: `drops the removal warning`,
      law: removalLaw,
      history: {
        constructed: `an optimistic delete of the leader fails its BTreeIndex read`,
      },
      corrupt: replaceObservation(`index`, (value: IndexObservation) => ({
        ...value,
        warnings: 0,
      })),
    },
    {
      name: `answers WHERE with the removed leader's key`,
      law: removalLaw,
      history: {
        constructed: `a sync delete of the leader fails its BasicIndex read`,
      },
      corrupt: replaceObservation(
        `snapshots returned`,
        (value: RemovalObservation): RemovalObservation => ({
          ...value,
          where: [
            ...(value.where as Array<[number, number | `no row`]>),
            [15, `no row`],
          ],
        }),
      ),
    },
    {
      name: `answers WHERE with the updated row under its old rank`,
      law: removalLaw,
      history: {
        constructed: `a batched sync update moves a throwing row out of WHERE in a manual BTreeIndex, in a production build`,
      },
      corrupt: replaceObservation(
        `snapshots returned`,
        (value: RemovalObservation): RemovalObservation => ({
          ...value,
          where: [
            ...(value.where as Array<[number, number | `no row`]>),
            [14, 0],
          ],
        }),
      ),
    },
  ],
})

/**
 * # Does a sync update whose old row throws still publish?
 *
 * This property owns what a sync commit returns and publishes when the old
 * value of a row that it updates throws on a read, checked at the commit's
 * return, the changes that a subscriber of every change receives, and the
 * Collection's status. It owns
 * `CollectionStateManager.commitNextPendingTransactionBatch`.
 *
 * ```ts
 * // row 1's `meta.rank` throws once the sync update replaces it
 * sync.begin()
 * sync.write({ type: `update`, value: { key: 1, meta: { rank: 4 } } })
 * sync.commit() // → true, and warning 266 once
 * // → the subscriber receives { type: `update`, key: 1 } with rank 4
 * collection.status // → `ready`
 * ```
 *
 * Why does an update with an equal value publish? The commit compares a
 * row's old and new values to skip an update that changes nothing. A
 * comparison that throws, as on an escaped Immer draft or a disposed
 * getter, cannot tell, so the row counts as changed. Before the fix the
 * throw left the commit half applied: the visible row changed, while the
 * subscribers, the receipt and an index were left behind.
 *
 * For every history of sync deletes and sync updates, some of whose old
 * rows throw on a read, and optimistic deletes, each sync commit returns
 * `true` and each optimistic delete returns; the changes that one write
 * publishes are a delete for each delete, an update with its new value for
 * each updated row whose old value throws or whose rank changes, and none
 * for a readable row whose rank stays; the Collection stays `ready`; and
 * each failed read writes one warning with its build's text: the frozen
 * development text of `fixtures/error-site-messages.json` in a development
 * build, the code line of the error message contract in a production build,
 * and either in a runtime without `process`, as `cursor.refused-limit-message`
 * allows. The authority is Decision by Kyle
 * Mathews (GitHub KyleAMathews), 2026-12-10: when a read fails on a value
 * that is being thrown away, the code goes on with a warning, and when a
 * read fails on a value that must still be read, it throws; and the error
 * message contract of `production-error-messages-oracle.test.ts`.
 *
 * The model reads the plan alone: the rows that are fragile and the ranks
 * before and after, and the build. It shares the grammar and the driver of
 * `cursor.failed-index-removal`. The driver records the first argument of
 * each `console.warn` call while the writes run. A write's changes, and the
 * warnings, are compared in key order: the order of one batch's changes is
 * free. The build switch reads `process.env.NODE_ENV` after the build probe,
 * so only a runtime without `process` tells the two reads apart.
 *
 * Limits: those of `cursor.failed-index-removal`. A new value that throws
 * on a read, a row whose top-level fields throw, a filtered subscriber, a
 * truncate and a persisting optimistic transaction are not generated.
 */
oracleProperty({
  id: `cursor.failed-update-publication`,
  law: {
    statement: `For every history of sync deletes, sync updates and optimistic deletes, some of whose old rows throw on a read, each sync commit returns true and each optimistic delete returns; each write publishes a delete for each deleted row, an update with its new value for each updated row whose old value throws or whose rank changes, and nothing for a readable row whose rank stays; the Collection stays ready; and each failed read writes one warning, with the development text in a development build, the production code line in a production build, and either in a runtime without process.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-10: when a read fails on a value that is being thrown away, the code goes on with a warning; when a read fails on a value that must still be read, it throws. SyncAppliedReceipt in src/types.ts: an accepted transaction's receipt is true once it is visible. The error message contract (production-error-messages-oracle.test.ts) with warnings 216 and 266 of fixtures/error-site-messages.json and docs/errors.md.`,
    limits: `The grammar of cursor.failed-index-removal. A new value that throws on a read, a throwing top-level field, a filtered subscriber, a truncate and a persisting optimistic transaction are not generated.`,
  },
  owns: [
    `src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch`,
  ],
  histories: {
    arbitrary: removalCase,
    runs: 50,
    fixedSeeds: [24910003],
    states: [...Object.values(removalStates), ...Object.values(updateStates)],
    constructed: [...removalConstructions, ...updateConstructions],
  },
  resolve: resolveRemoval,
  model: owedRemoval,
  reached: throwingReadsThrew,
  driver: driveRemoval,
  check: (plan, trace, owed) =>
    differs(
      `writes`,
      publicationLaw,
      trace.find(({ checkpoint }) => checkpoint === `writes`)?.value,
      owed.steps,
      `a write returns otherwise, or publishes other changes than its rows' changes`,
    ) ??
    differs(
      `status`,
      publicationLaw,
      trace.find(({ checkpoint }) => checkpoint === `status`)?.value,
      `ready`,
    ) ??
    differs(
      `warned`,
      publicationLaw,
      (
        (trace.find(({ checkpoint }) => checkpoint === `warned`)?.value ??
          []) as Array<string>
      )
        .map((text) => {
          // Name each text by the owed warning whose allowed texts hold it.
          const owner = owed.warned.find((warning) =>
            warningTexts(plan.build, warning).includes(text),
          )
          return owner ? warningName(owner) : text
        })
        .sort(),
      owed.warned.map(warningName).sort(),
      `a failed read warns otherwise than once, or not with its build's text`,
    ) ??
    pass,
  calibrations: [
    {
      name: `drops the update of a row whose old value throws`,
      law: publicationLaw,
      history: {
        constructed: `a batched sync update keeps the rank of a throwing row without an index, in a runtime without process`,
      },
      corrupt: replaceObservation(`writes`, (steps: Array<PublishedStep>) =>
        steps.map((written) => ({
          ...written,
          changes: written.changes.filter(([, key]) => key !== 14),
        })),
      ),
    },
    {
      name: `publishes the readable row that kept its rank`,
      law: publicationLaw,
      history: {
        constructed: `a sync update keeps the rank of a throwing row in a manual BasicIndex`,
      },
      corrupt: replaceObservation(`writes`, (steps: Array<PublishedStep>) =>
        steps.map((written) => ({
          ...written,
          changes: written.changes.some(([, key]) => key === 14)
            ? [
                ...written.changes,
                [`update`, 13, 0] satisfies PublishedChange,
              ].sort(byChangeKey)
            : written.changes,
        })),
      ),
    },
    {
      name: `the commit throws`,
      law: publicationLaw,
      history: {
        constructed: `a batched sync update moves a throwing row out of WHERE in an eager BasicIndex`,
      },
      corrupt: replaceObservation(`writes`, (steps: Array<PublishedStep>) =>
        steps.map((written) => ({
          ...written,
          returned: written.changes.some(([, key]) => key === 14)
            ? `threw Error: row 14 is gone`
            : written.returned,
        })),
      ),
    },
    {
      name: `the Collection fails`,
      law: publicationLaw,
      history: {
        constructed: `a sync update moves a throwing row out of WHERE in an eager BTreeIndex`,
      },
      corrupt: replaceObservation(`status`, () => `error`),
    },
    {
      name: `drops the comparison warning`,
      law: publicationLaw,
      history: {
        constructed: `a batched sync update keeps the rank of a throwing row without an index, in a runtime without process`,
      },
      corrupt: replaceObservation(`warned`, (texts: Array<string>) =>
        texts.filter((text) => !/\b266\b|Failed to compare/.test(text)),
      ),
    },
    {
      name: `warns with the development text in a production build`,
      law: publicationLaw,
      history: {
        constructed: `a batched sync update moves a throwing row out of WHERE in a manual BTreeIndex, in a production build`,
      },
      corrupt: replaceObservation(`warned`, (texts: Array<string>) =>
        texts.map((text) =>
          text.replace(
            /^TanStack DB warning 266 \(key=(\d+)\).*$/,
            `Failed to compare the previous value of key $1; publishing it as changed:`,
          ),
        ),
      ),
    },
  ],
})
