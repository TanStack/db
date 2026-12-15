import { fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { readExactBucket } from '../src/indexes/index-runtime.js'
import { createTransaction } from '../src/transactions.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { buildCursor } from '../src/utils/cursor.js'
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
import type { BasicExpression } from '../src/query/ir.js'
import type { Term } from './cursor-order-terms.js'
import type { Observation, Verdict } from './oracle-config.js'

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

  // --- Selective non-orderBy equality/inArray ordered snapshot work & parity ---
  // Pure independent SQL-3VL model: predicts exact sorted keys (preserving
  // BTreeIndex/ReverseIndex tie order when indexed and public iteration order
  // when unindexed), autoIndex:'eager' index presence, and deterministic read /
  // zero-copy bucket-rejection bounds across generated predicate shapes.
  type SelectivePredicateKind =
    | `selective-in`
    | `selective-eq`
    | `reversed-eq`
    | `and-mixed`
    | `null-eq-3vl`
    | `null-in-3vl`
    | `empty-in`
    | `non-selective-eq`
    | `high-match-small-limit`
    | `tied-limit-one`
    | `unindexed-optimistic-tie`

  type SelectiveSnapshotPlan = {
    rowCount: number
    targetAuthors: Array<number>
    direction: `asc` | `desc`
    limit: number | undefined
    predicateKind: SelectivePredicateKind
    reversedEqIndex: boolean
    autoEager: boolean
  }

  type SelectiveRow = {
    id: number
    status: `open` | `closed`
    authorId: number | null
    createdAt: number | null
  }

  type SelectiveObservation = {
    keys: Array<number | string>
    baselineKeys: Array<number | string> | null
    getReads: number
    bucketKeysCalls: number
    hasOrderByIndex: boolean
  }

  type SelectiveExpectation = {
    keys: Array<number | string>
    requireBaselineParity: boolean
    maxGetReads: number
    maxBucketKeysCalls: number
    expectOrderByIndex: boolean
  }

  const selectivePlanArb: fc.Arbitrary<SelectiveSnapshotPlan> = fc.record({
    rowCount: fc.integer({ min: 80, max: 160 }),
    targetAuthors: fc.uniqueArray(fc.integer({ min: 3, max: 60 }), {
      minLength: 1,
      maxLength: 4,
    }),
    direction: fc.constantFrom<`asc` | `desc`>(`asc`, `desc`),
    limit: fc.constantFrom<number | undefined>(0, 1, 5, 25, undefined),
    predicateKind: fc.constantFrom<SelectivePredicateKind>(
      `selective-in`,
      `selective-eq`,
      `reversed-eq`,
      `and-mixed`,
      `null-eq-3vl`,
      `null-in-3vl`,
      `empty-in`,
      `non-selective-eq`,
      `high-match-small-limit`,
      `tied-limit-one`,
      `unindexed-optimistic-tie`,
    ),
    reversedEqIndex: fc.boolean(),
    autoEager: fc.boolean(),
  })

  function buildSelectiveRows(
    plan: SelectiveSnapshotPlan,
  ): Array<SelectiveRow> {
    if (plan.predicateKind === `high-match-small-limit`) {
      // 400 rows where the top 40 rows (by createdAt) all match authorId=1.
      const total = 400
      return Array.from({ length: total }, (_, i) => {
        const id = i + 1
        const isTop = plan.direction === `desc` ? id > total - 40 : id <= 40
        return {
          id,
          status: `open` as const,
          authorId: isTop ? 1 : id + 100,
          createdAt: id,
        }
      })
    }
    if (plan.predicateKind === `tied-limit-one`) {
      // Two matching rows tie at the top createdAt; other rows do not match.
      return Array.from({ length: plan.rowCount }, (_, i) => {
        const id = i + 1
        const isTied = id === 1 || id === 2
        return {
          id,
          status: `open` as const,
          authorId: isTied ? 7 : id + 100,
          createdAt: isTied
            ? plan.direction === `desc`
              ? 10_000
              : 0
            : id * 10,
        }
      })
    }
    return Array.from({ length: plan.rowCount }, (_, i) => ({
      id: i + 1,
      status: (i + 1) % 3 === 0 ? `closed` : `open`,
      // Include null authorIds, null createdAt, and multi-row author buckets.
      authorId: i < 2 ? null : (i % Math.floor(plan.rowCount / 2)) + 1,
      createdAt: i === 2 ? null : ((i * 37) % plan.rowCount) + 1,
    }))
  }

  function compareSelectiveRowsIndexed(
    a: SelectiveRow,
    b: SelectiveRow,
    direction: `asc` | `desc`,
    reversedIndex: boolean,
  ): number {
    // nulls: 'first' (DEFAULT_COMPARE_OPTIONS) for both asc and desc
    if (a.createdAt === null && b.createdAt === null) return a.id - b.id
    if (a.createdAt === null) return -1
    if (b.createdAt === null) return 1
    if (a.createdAt !== b.createdAt) {
      return direction === `desc`
        ? b.createdAt - a.createdAt
        : a.createdAt - b.createdAt
    }
    // Native BTreeIndex breaks ties ascending; ReverseIndex breaks non-null ties descending.
    return reversedIndex ? b.id - a.id : a.id - b.id
  }

  function modelSelectiveOrderedSnapshot(
    plan: SelectiveSnapshotPlan,
  ): SelectiveExpectation {
    if (plan.predicateKind === `unindexed-optimistic-tie`) {
      // Synced rows 'm', 'z' plus optimistic insert 'a', all tied on v=1.
      // Public iteration order is ['m', 'z', 'a']; LIMIT 2 must return ['m', 'z'].
      return {
        keys: [`m`, `z`],
        requireBaselineParity: false,
        maxGetReads: Number.POSITIVE_INFINITY,
        maxBucketKeysCalls: Number.POSITIVE_INFINITY,
        expectOrderByIndex: false,
      }
    }

    const rows = buildSelectiveRows(plan)
    const effectiveLimit =
      plan.predicateKind === `high-match-small-limit` ||
      plan.predicateKind === `tied-limit-one`
        ? 1
        : plan.predicateKind === `non-selective-eq`
          ? Math.min(plan.limit ?? 10, 10)
          : plan.limit
    const authorSet = new Set<number>(plan.targetAuthors)
    const firstTarget = plan.targetAuthors[0]!

    const filtered = rows.filter((item) => {
      switch (plan.predicateKind) {
        case `selective-in`:
        case `null-in-3vl`:
          return item.authorId !== null && authorSet.has(item.authorId)
        case `selective-eq`:
        case `reversed-eq`:
          return item.authorId === firstTarget
        case `and-mixed`:
          return item.status === `open` && item.authorId === firstTarget
        case `null-eq-3vl`:
        case `empty-in`:
          return false
        case `non-selective-eq`:
          return item.status === `open`
        case `high-match-small-limit`:
          return item.authorId === 1
        case `tied-limit-one`:
          return item.authorId === 7
        default:
          return false
      }
    })

    const reversedIndex = plan.direction === `desc` && !plan.autoEager
    const sorted = [...filtered]
      .sort((a, b) =>
        compareSelectiveRowsIndexed(a, b, plan.direction, reversedIndex),
      )
      .slice(0, effectiveLimit)
      .map((r) => r.id)

    const isSelectiveWorkChecked =
      (plan.predicateKind === `selective-in` ||
        plan.predicateKind === `selective-eq` ||
        plan.predicateKind === `reversed-eq` ||
        plan.predicateKind === `and-mixed`) &&
      !plan.autoEager
    const maxGetReads =
      plan.predicateKind === `high-match-small-limit`
        ? 16
        : isSelectiveWorkChecked
          ? Math.floor(rows.length / 2)
          : Number.POSITIVE_INFINITY

    return {
      keys: sorted,
      requireBaselineParity: plan.predicateKind === `tied-limit-one`,
      maxGetReads,
      maxBucketKeysCalls:
        plan.predicateKind === `non-selective-eq` && !plan.autoEager
          ? 0
          : Number.POSITIVE_INFINITY,
      expectOrderByIndex: plan.autoEager,
    }
  }

  function makeSelectiveCollection<
    T extends object,
    TKey extends string | number,
  >(id: string, getKey: (row: T) => TKey, autoIndex: `off` | `eager`) {
    let begin!: () => void
    let write!: (msg: {
      type: `insert` | `update` | `delete`
      value: T
    }) => void
    let commit!: () => void
    let markReady!: () => void
    const utils = {
      begin: () => begin(),
      write: (msg: { type: `insert` | `update` | `delete`; value: T }) =>
        write(msg),
      commit: () => commit(),
      markReady: () => markReady(),
    }
    return createCollection<T, TKey, typeof utils>({
      id,
      getKey,
      utils,
      startSync: true,
      autoIndex,
      defaultIndexType: BTreeIndex,
      sync: {
        rowUpdateMode: `full`,
        sync: (methods) => {
          begin = methods.begin
          write = methods.write
          commit = methods.commit
          markReady = methods.markReady
          return () => {}
        },
      },
    })
  }

  async function driveSelectiveOrderedSnapshot(
    plan: SelectiveSnapshotPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    if (plan.predicateKind === `unindexed-optimistic-tie`) {
      const col = makeSelectiveCollection<{ id: string; v: number }, string>(
        `sel-opt-tie`,
        (r) => r.id,
        `off`,
      )
      try {
        col.utils.begin()
        col.utils.write({ type: `insert`, value: { id: `m`, v: 1 } })
        col.utils.write({ type: `insert`, value: { id: `z`, v: 1 } })
        col.utils.commit()
        col.utils.markReady()

        const tx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void tx.when(`settled`).catch(() => undefined)
        tx.mutate(() => {
          col.insert({ id: `a`, v: 1 })
        })

        const actual =
          col
            .currentStateAsChanges({
              orderBy: [
                {
                  expression: new PropRef([`v`]),
                  compareOptions: {
                    direction: plan.direction,
                    nulls: `last`,
                    stringSort: `lexical`,
                  },
                },
              ],
              limit: 2,
            })
            ?.map((c) => c.key) ?? []
        tx.rollback()

        observe(`reach`, `unindexed optimistic tie order`)
        observe(`snapshot`, {
          keys: actual,
          baselineKeys: null,
          getReads: 0,
          bucketKeysCalls: 0,
          hasOrderByIndex: false,
        } satisfies SelectiveObservation)
      } finally {
        await col.cleanup()
      }
      return
    }

    const rows = buildSelectiveRows(plan)
    const effectiveLimit =
      plan.predicateKind === `high-match-small-limit` ||
      plan.predicateKind === `tied-limit-one`
        ? 1
        : plan.predicateKind === `non-selective-eq`
          ? Math.min(plan.limit ?? 10, 10)
          : plan.limit
    const firstTarget = plan.targetAuthors[0]!
    const where: Func<boolean> = (() => {
      switch (plan.predicateKind) {
        case `selective-in`:
          return new Func(`in`, [
            new PropRef([`authorId`]),
            new Value([...plan.targetAuthors]),
          ])
        case `selective-eq`:
          return new Func(`eq`, [
            new PropRef([`authorId`]),
            new Value(firstTarget),
          ])
        case `reversed-eq`:
          return new Func(`eq`, [
            new Value(firstTarget),
            new PropRef([`authorId`]),
          ])
        case `and-mixed`:
          return new Func(`and`, [
            new Func(`eq`, [new PropRef([`status`]), new Value(`open`)]),
            new Func(`eq`, [new PropRef([`authorId`]), new Value(firstTarget)]),
          ])
        case `null-eq-3vl`:
          return new Func(`eq`, [new PropRef([`authorId`]), new Value(null)])
        case `null-in-3vl`:
          return new Func(`in`, [
            new PropRef([`authorId`]),
            new Value([null, ...plan.targetAuthors]),
          ])
        case `empty-in`:
          return new Func(`in`, [new PropRef([`authorId`]), new Value([])])
        case `non-selective-eq`:
          return new Func(`eq`, [new PropRef([`status`]), new Value(`open`)])
        case `high-match-small-limit`:
          return new Func(`eq`, [new PropRef([`authorId`]), new Value(1)])
        case `tied-limit-one`:
          return new Func(`eq`, [new PropRef([`authorId`]), new Value(7)])
      }
    })()

    const orderSpec = [
      {
        expression: new PropRef([`createdAt`]),
        compareOptions: {
          direction: plan.direction,
          nulls: `first` as const,
          stringSort: `locale` as const,
        },
      },
    ]

    const col = makeSelectiveCollection<SelectiveRow, number>(
      `sel-snap-${plan.predicateKind}`,
      (r) => r.id,
      plan.autoEager ? `eager` : `off`,
    )
    const baselineCol =
      plan.predicateKind === `tied-limit-one`
        ? makeSelectiveCollection<SelectiveRow, number>(
            `sel-base-${plan.predicateKind}`,
            (r) => r.id,
            plan.autoEager ? `eager` : `off`,
          )
        : undefined

    try {
      if (!plan.autoEager) {
        col.createIndex((r) => r.createdAt)
        col.createIndex((r) => r.authorId)
        col.createIndex((r) => r.status, {
          options: plan.reversedEqIndex
            ? {
                compareOptions: {
                  direction: `desc`,
                  nulls: `first`,
                },
              }
            : undefined,
        })
      }
      if (baselineCol) {
        if (!plan.autoEager) baselineCol.createIndex((r) => r.createdAt)
        baselineCol.utils.begin()
        for (const r of rows)
          baselineCol.utils.write({ type: `insert`, value: r })
        baselineCol.utils.commit()
        baselineCol.utils.markReady()
      }

      col.utils.begin()
      for (const r of rows) col.utils.write({ type: `insert`, value: r })
      col.utils.commit()
      col.utils.markReady()

      let bucketKeysCalls = 0
      if (plan.predicateKind === `non-selective-eq` && !plan.autoEager) {
        const statusIndex = [...col.indexes.values()].find(
          (idx) =>
            idx.expression.type === `ref` &&
            idx.expression.path[0] === `status`,
        )
        const openBucket =
          statusIndex instanceof BTreeIndex
            ? statusIndex[readExactBucket](`open`)
            : undefined
        if (openBucket) {
          const origKeys = openBucket.keys.bind(openBucket)
          openBucket.keys = (() => {
            bucketKeysCalls++
            return origKeys()
          }) as typeof openBucket.keys
        }
      }

      let getReads = 0
      const origGet = col.get.bind(col)
      col.get = (key) => {
        getReads++
        return origGet(key)
      }

      const actual =
        col
          .currentStateAsChanges({
            where,
            orderBy: orderSpec,
            limit: effectiveLimit,
          })
          ?.map((c) => c.key) ?? []

      const baselineKeys = baselineCol
        ? (baselineCol
            .currentStateAsChanges({
              where,
              orderBy: orderSpec,
              limit: effectiveLimit,
            })
            ?.map((c) => c.key) ?? [])
        : null

      const hasOrderByIndex = [...col.indexes.values()].some(
        (idx) =>
          idx.expression.type === `ref` &&
          idx.expression.path[0] === `createdAt`,
      )

      if (plan.predicateKind === `selective-in`) {
        observe(`reach`, `selective inArray ordered snapshot`)
      } else if (plan.predicateKind === `and-mixed`) {
        observe(`reach`, `and-conjunct selective snapshot`)
      } else if (
        plan.predicateKind === `null-eq-3vl` ||
        plan.predicateKind === `null-in-3vl`
      ) {
        observe(`reach`, `nullish 3VL ordered snapshot`)
      } else if (
        plan.predicateKind === `non-selective-eq` &&
        plan.reversedEqIndex &&
        !plan.autoEager
      ) {
        observe(`reach`, `reversed BTree non-selective zero-copy`)
      } else if (plan.predicateKind === `high-match-small-limit`) {
        observe(`reach`, `high-match small-limit order index wins`)
      } else if (
        plan.predicateKind === `tied-limit-one` &&
        plan.direction === `desc`
      ) {
        observe(`reach`, `desc tied LIMIT 1 filter-index parity`)
      }
      if (plan.autoEager && plan.predicateKind === `selective-eq`) {
        observe(`reach`, `autoIndex eager creates orderBy index`)
      }

      observe(`snapshot`, {
        keys: actual,
        baselineKeys,
        getReads,
        bucketKeysCalls,
        hasOrderByIndex,
      } satisfies SelectiveObservation)
    } finally {
      await Promise.all([col.cleanup(), baselineCol?.cleanup()])
    }
  }

  function checkSelectiveOrderedSnapshot(
    _plan: SelectiveSnapshotPlan,
    trace: ReadonlyArray<Observation>,
    expected: SelectiveExpectation,
  ): Verdict {
    const entry = trace.find((item) => item.checkpoint === `snapshot`)
    if (!entry) {
      return violation(
        `snapshot`,
        `missing snapshot observation`,
        `selective snapshot keys`,
      )
    }
    const actual = entry.value as SelectiveObservation
    const keyDiff = differs(
      `snapshot.keys`,
      `selective snapshot keys`,
      actual.keys,
      expected.keys,
    )
    if (keyDiff) return keyDiff

    if (expected.requireBaselineParity) {
      const parityDiff = differs(
        `snapshot.baselineParity`,
        `filter index tie parity`,
        actual.keys,
        actual.baselineKeys,
      )
      if (parityDiff) return parityDiff
    }

    if (expected.expectOrderByIndex && !actual.hasOrderByIndex) {
      return violation(
        `snapshot.autoIndex`,
        `expected autoIndex:'eager' to create the orderBy index`,
        `autoIndex eager orderBy index`,
      )
    }

    if (actual.getReads > expected.maxGetReads) {
      return violation(
        `snapshot.getReads`,
        `expected at most ${expected.maxGetReads} collection.get reads, observed ${actual.getReads}`,
        `selective snapshot work`,
      )
    }

    if (actual.bucketKeysCalls > expected.maxBucketKeysCalls) {
      return violation(
        `snapshot.bucketKeysCalls`,
        `expected at most ${expected.maxBucketKeysCalls} exact-bucket .keys() calls, observed ${actual.bucketKeysCalls}`,
        `non-selective zero-copy rejection`,
      )
    }
    return pass
  }

  oracleProperty<
    SelectiveSnapshotPlan,
    SelectiveExpectation,
    SelectiveSnapshotPlan
  >({
    id: `cursor.selective-ordered-snapshot`,
    law: {
      statement: `For every ordered currentStateAsChanges read, adding a non-orderBy equality/inArray index preserves SQL-3VL results and exact tie-breaking parity (ReverseIndex desc / BTree asc when indexed; public iteration order when unindexed), keeps autoIndex:'eager' orderBy index creation, bounds reads for both selective filters and small-LIMIT high-match predicates, and rejects non-selective BTreeIndex/ReverseIndex buckets in O(1) without copying keys.`,
      authority: `packages/db/src/query/live/ARCHITECTURE.md Law 12 (Work), cursor.local-order iteration-order tie contract, and SQL 3VL semantics in index-optimization.ts; approved by maintainer (2026-12-14).`,
      limits: `Single-column numeric orderBy with nulls:'first', numeric/string equality/inArray predicates, collections of 80..400 rows.`,
    },
    owns: [
      `src/collection/change-events.ts`,
      `src/indexes/reverse-index.ts`,
      `src/indexes/base-index.ts`,
    ],
    histories: {
      arbitrary: selectivePlanArb,
      runs: 100,
      fixedSeeds: [fixedSeed],
      states: [
        `selective inArray ordered snapshot`,
        `and-conjunct selective snapshot`,
        `nullish 3VL ordered snapshot`,
        `reversed BTree non-selective zero-copy`,
        `high-match small-limit order index wins`,
        `desc tied LIMIT 1 filter-index parity`,
        `unindexed optimistic tie order`,
        `autoIndex eager creates orderBy index`,
      ],
      constructed: [
        {
          name: `selective inArray ordered snapshot`,
          enters: [`selective inArray ordered snapshot`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `selective-in`,
            limit: 25,
            autoEager: false,
          }),
        },
        {
          name: `and-conjunct with non-selective status and selective authorId`,
          enters: [`and-conjunct selective snapshot`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `and-mixed`,
            limit: 25,
            autoEager: false,
          }),
        },
        {
          name: `nullish eq 3VL ordered snapshot`,
          enters: [`nullish 3VL ordered snapshot`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `null-eq-3vl`,
            limit: 25,
            autoEager: false,
          }),
        },
        {
          name: `reversed BTree non-selective eq zero-copy rejection`,
          enters: [`reversed BTree non-selective zero-copy`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `non-selective-eq`,
            reversedEqIndex: true,
            autoEager: false,
            limit: 5,
          }),
        },
        {
          name: `high-match small-limit uses orderBy index`,
          enters: [`high-match small-limit order index wins`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `high-match-small-limit`,
            limit: 1,
            autoEager: false,
          }),
        },
        {
          name: `desc tied LIMIT 1 matches orderBy-index-only baseline`,
          enters: [`desc tied LIMIT 1 filter-index parity`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `tied-limit-one`,
            direction: `desc`,
            limit: 1,
            autoEager: false,
          }),
        },
        {
          name: `unindexed optimistic insert preserves public iteration order on ties`,
          enters: [`unindexed optimistic tie order`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `unindexed-optimistic-tie`,
            autoEager: false,
          }),
        },
        {
          name: `autoIndex eager still creates orderBy index on selective eq`,
          enters: [`autoIndex eager creates orderBy index`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `selective-eq`,
            autoEager: true,
            limit: 5,
          }),
        },
      ],
    },
    resolve: (plan) => plan,
    model: modelSelectiveOrderedSnapshot,
    driver: driveSelectiveOrderedSnapshot,
    check: checkSelectiveOrderedSnapshot,
    calibrations: [
      {
        name: `rejects wrong sorted keys`,
        history: { constructed: `selective inArray ordered snapshot` },
        law: `selective snapshot keys`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `snapshot`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SelectiveObservation),
                    keys: [-999],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects full-index scan on selective inArray`,
        history: { constructed: `selective inArray ordered snapshot` },
        law: `selective snapshot work`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `snapshot`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SelectiveObservation),
                    getReads: 1000,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects copying non-selective bucket keys`,
        history: {
          constructed: `reversed BTree non-selective eq zero-copy rejection`,
        },
        law: `non-selective zero-copy rejection`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `snapshot`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SelectiveObservation),
                    bucketKeysCalls: 1,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty<
    { rowCount: number; tieScore: number },
    { expectedKey: number }
  >({
    id: `cursor.custom-order-filter-parity`,
    law: {
      statement: `Adding a non-orderBy equality filter index must preserve the tie-breaking order of a custom ordered index reader on currentStateAsChanges({ where, orderBy, limit: 1 }).`,
      authority: `packages/db/src/collection/change-events.ts custom index tie-order contract.`,
      limits: `Custom ordered index returning key 2 before key 1 at a tied score across 32..64 rows.`,
    },
    owns: [`src/collection/change-events.ts`],
    histories: {
      arbitrary: fc.record({
        rowCount: fc.integer({ min: 32, max: 64 }),
        tieScore: fc.integer({ min: 1, max: 5 }),
      }),
      runs: 20,
      fixedSeeds: [20261214],
      states: [`custom-order-reader-tie`],
      constructed: [
        {
          name: `custom ordered reader tie order preserved with filter index`,
          enters: [`custom-order-reader-tie`],
          build: (base) => ({ ...base, rowCount: 32, tieScore: 1 }),
        },
      ],
    },
    model: () => ({ expectedKey: 2 }),
    driver: async (history, observe) => {
      observe(`reach`, `custom-order-reader-tie`)
      class CustomTieBTreeIndex extends BTreeIndex<number> {
        override takeFromStart(
          n: number,
          filterFn?: (key: number) => boolean,
        ): Array<number> {
          const base = super.takeFromStart(n + 4, filterFn)
          // Deliberately order key 2 ahead of key 1 on ties.
          const idx1 = base.indexOf(1)
          const idx2 = base.indexOf(2)
          if (idx1 !== -1 && idx2 !== -1 && idx1 < idx2) {
            base[idx1] = 2
            base[idx2] = 1
          }
          return base.slice(0, n)
        }
      }
      const makeCol = (withFilterIndex: boolean, suffix: string) => {
        let b!: () => void
        let w!: (m: any) => void
        let c!: () => void
        let m!: () => void
        const col = createCollection<
          { id: number; score: number; tag: number },
          number
        >({
          id: `custom-tie-${suffix}-${history.rowCount}-${history.tieScore}`,
          getKey: (r) => r.id,
          startSync: true,
          autoIndex: `off`,
          defaultIndexType: BTreeIndex,
          sync: {
            sync: (s) => {
              b = s.begin
              w = s.write
              c = s.commit
              m = s.markReady
              return () => {}
            },
          },
        })
        col.createIndex((r) => r.score, {
          indexType: CustomTieBTreeIndex,
          options: {
            compareOptions: {
              direction: `asc`,
              nulls: `first`,
              stringSort: `lexical`,
            },
          },
        })
        if (withFilterIndex) col.createIndex((r) => r.tag)
        b()
        for (let i = 1; i <= history.rowCount; i++) {
          w({
            type: `insert`,
            value: {
              id: i,
              score: i <= 2 ? history.tieScore : history.tieScore + i,
              tag: i <= 2 ? 1 : i + 100,
            },
          })
        }
        c()
        m()
        return col
      }
      const baseline = makeCol(false, `base`)
      const indexed = makeCol(true, `idx`)
      try {
        const readOpts = {
          where: new Func(`eq`, [new PropRef([`tag`]), new Value(1)]),
          orderBy: [
            {
              expression: new PropRef([`score`]),
              compareOptions: {
                direction: `asc` as const,
                nulls: `first` as const,
                stringSort: `lexical` as const,
              },
            },
          ],
          limit: 1,
        }
        const baseKey = baseline.currentStateAsChanges(readOpts)?.[0]?.key
        const idxKey = indexed.currentStateAsChanges(readOpts)?.[0]?.key
        observe(`result`, { baseKey, idxKey })
      } finally {
        await baseline.cleanup()
        await indexed.cleanup()
      }
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry) {
        return violation(
          `result`,
          `missing result`,
          `custom order reader parity`,
        )
      }
      const actual = entry.value as { baseKey: unknown; idxKey: unknown }
      if (
        actual.baseKey !== expected.expectedKey ||
        actual.idxKey !== expected.expectedKey
      ) {
        return violation(
          `result.key`,
          `expected baseKey=${expected.expectedKey} and idxKey=${expected.expectedKey}, got baseKey=${String(actual.baseKey)}, idxKey=${String(actual.idxKey)}`,
          `custom order reader parity`,
        )
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects filter index overriding custom reader tie order`,
        history: {
          constructed: `custom ordered reader tie order preserved with filter index`,
        },
        law: `custom order reader parity`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as { baseKey: unknown; idxKey: unknown }),
                    idxKey: 1,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  type SelectiveEdgeHistory = {
    scenario:
      | `qualified-shadow-index`
      | `throwing-date-literal`
      | `nullish-tie-nulls-first`
      | `nullish-tie-nulls-last`
    rowCount: number
  }

  type SelectiveEdgeObs = {
    baseKeys: Array<number>
    indexedKeys: Array<number>
    baseThrew: boolean
    indexedThrew: boolean
  }

  oracleProperty<SelectiveEdgeHistory, { expectedKeys: Array<number> }>({
    id: `cursor.selective-edge-parity`,
    law: {
      statement: `For every ordered snapshot with a non-orderBy filter index, explicitly qualified PropRefs strip their source alias consistently with single-row evaluation, throwing equality literals return empty without throwing, and nullish desc ties preserve ascending key tie order under both nulls:'first' and nulls:'last'.`,
      authority: `Single-row evaluator PropRef path rule (evaluators.ts), predicate error isolation (change-events.ts), and ReverseIndex nullish tie contract.`,
      limits: `8..32 row collections comparing orderBy-index-only baseline against orderBy + filter-index snapshots.`,
    },
    owns: [`src/collection/change-events.ts`],
    histories: {
      arbitrary: fc.record({
        scenario: fc.constantFrom<SelectiveEdgeHistory[`scenario`]>(
          `qualified-shadow-index`,
          `throwing-date-literal`,
          `nullish-tie-nulls-first`,
          `nullish-tie-nulls-last`,
        ),
        rowCount: fc.integer({ min: 8, max: 32 }),
      }),
      runs: 25,
      fixedSeeds: [20261215],
      states: [
        `qualified-shadow-index`,
        `throwing-date-literal`,
        `nullish-tie-nulls-first`,
        `nullish-tie-nulls-last`,
      ],
      constructed: [
        {
          name: `qualified PropRef with shadowing nested index matches unindexed baseline`,
          enters: [`qualified-shadow-index`],
          build: (base): SelectiveEdgeHistory => ({
            ...base,
            scenario: `qualified-shadow-index`,
            rowCount: 8,
          }),
        },
        {
          name: `throwing Date literal in indexed ordered snapshot isolates error`,
          enters: [`throwing-date-literal`],
          build: (base): SelectiveEdgeHistory => ({
            ...base,
            scenario: `throwing-date-literal`,
            rowCount: 16,
          }),
        },
        {
          name: `desc nullish tie with nulls:first preserves ascending key order`,
          enters: [`nullish-tie-nulls-first`],
          build: (base): SelectiveEdgeHistory => ({
            ...base,
            scenario: `nullish-tie-nulls-first`,
            rowCount: 16,
          }),
        },
        {
          name: `desc nullish tie with nulls:last preserves ascending key order`,
          enters: [`nullish-tie-nulls-last`],
          build: (base): SelectiveEdgeHistory => ({
            ...base,
            scenario: `nullish-tie-nulls-last`,
            rowCount: 16,
          }),
        },
      ],
    },
    model: (history) => ({
      expectedKeys: history.scenario === `throwing-date-literal` ? [] : [1],
    }),
    driver: async (history, observe) => {
      type EdgeRow = {
        id: number
        score: number | null | undefined
        tag: string
        source?: { tag: string }
      }
      const makeCol = (withFilterIndex: boolean, suffix: string) => {
        let b!: () => void
        let w!: (m: { type: `insert`; value: EdgeRow }) => void
        let c!: () => void
        let m!: () => void
        const col = createCollection<EdgeRow, number>({
          id: `sel-edge-${history.scenario}-${suffix}-${history.rowCount}`,
          getKey: (r) => r.id,
          startSync: true,
          autoIndex: `off`,
          defaultIndexType: BTreeIndex,
          sync: {
            sync: ({ begin, write, commit, markReady }) => {
              b = begin
              w = write
              c = commit
              m = markReady
              return () => {}
            },
          },
        })
        const isNullish =
          history.scenario === `nullish-tie-nulls-first` ||
          history.scenario === `nullish-tie-nulls-last`
        const nullsOpt =
          history.scenario === `nullish-tie-nulls-last` ? `last` : `first`
        col.createIndex((r) => r.score, {
          options: isNullish
            ? { compareOptions: { direction: `desc`, nulls: nullsOpt } }
            : undefined,
        })
        if (withFilterIndex) {
          if (history.scenario === `qualified-shadow-index`) {
            col.createIndex((r) => r.source!.tag)
          } else {
            col.createIndex((r) => r.tag)
          }
        }
        b()
        for (let i = 1; i <= history.rowCount; i++) {
          if (isNullish) {
            w({
              type: `insert`,
              value: {
                id: i,
                score: i === 1 ? null : i === 2 ? undefined : i,
                tag: i <= 2 ? `pick` : `other`,
              },
            })
          } else {
            w({
              type: `insert`,
              value: {
                id: i,
                score: i,
                tag: i === 1 ? `pick` : `other`,
                source: { tag: `other` },
              },
            })
          }
        }
        c()
        m()
        return col
      }

      const baseline = makeCol(false, `base`)
      const indexed = makeCol(true, `idx`)
      try {
        let where: BasicExpression<boolean>
        let direction: `asc` | `desc` = `asc`
        let nulls: `first` | `last` = `first`
        if (history.scenario === `qualified-shadow-index`) {
          where = new Func(`eq`, [
            new PropRef([`source`, `tag`], `source`),
            new Value(`pick`),
          ])
        } else if (history.scenario === `throwing-date-literal`) {
          const badDate = new Date(0)
          badDate.getTime = () => {
            throw new Error(`bad date literal`)
          }
          where = new Func(`eq`, [new PropRef([`tag`]), new Value(badDate)])
        } else {
          where = new Func(`eq`, [new PropRef([`tag`]), new Value(`pick`)])
          direction = `desc`
          nulls =
            history.scenario === `nullish-tie-nulls-last` ? `last` : `first`
        }
        const readOpts = {
          where,
          orderBy: [
            {
              expression: new PropRef([`score`]),
              compareOptions: {
                direction,
                nulls,
                stringSort: `locale` as const,
              },
            },
          ],
          limit: 1,
        }
        const runRead = (col: typeof baseline) => {
          try {
            const changes = col.currentStateAsChanges(readOpts)
            return {
              keys: Array.isArray(changes)
                ? changes.map((change) => change.key)
                : [],
              threw: false,
            }
          } catch {
            return { keys: [] as Array<number>, threw: true }
          }
        }
        const baseRes = runRead(baseline)
        const idxRes = runRead(indexed)
        observe(`reach`, history.scenario)
        observe(`result`, {
          baseKeys: baseRes.keys,
          indexedKeys: idxRes.keys,
          baseThrew: baseRes.threw,
          indexedThrew: idxRes.threw,
        } satisfies SelectiveEdgeObs)
      } finally {
        await baseline.cleanup()
        await indexed.cleanup()
      }
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((e) => e.checkpoint === `result`)
      if (!entry) {
        return violation(`result`, `missing result`, `selective edge parity`)
      }
      const actual = entry.value as SelectiveEdgeObs
      if (actual.baseThrew || actual.indexedThrew) {
        return violation(
          `result.threw`,
          `unexpected throw: base=${actual.baseThrew} indexed=${actual.indexedThrew}`,
          `selective edge parity`,
        )
      }
      return (
        differs(
          `result.baseKeys`,
          `selective edge parity`,
          actual.baseKeys,
          expected.expectedKeys,
        ) ??
        differs(
          `result.indexedKeys`,
          `selective edge parity`,
          actual.indexedKeys,
          expected.expectedKeys,
        ) ??
        pass
      )
    },
    calibrations: [
      {
        name: `rejects shadowing nested index hiding root qualified PropRef match`,
        history: {
          constructed: `qualified PropRef with shadowing nested index matches unindexed baseline`,
        },
        law: `selective edge parity`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SelectiveEdgeObs),
                    indexedKeys: [],
                  },
                }
              : entry,
          ),
      },
    ],
  })
})
