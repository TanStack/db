import { fc } from '@fast-check/vitest'
import { describe, expect, vi } from 'vitest'
import { currentStateAsChanges } from '../src/collection/change-events.js'
import { createCollection } from '../src/collection/index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { createTransaction } from '../src/transactions.js'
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
import type { CurrentStateAsChangesOptions } from '../src/types.js'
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
 * of its reads fails. Its prose is beside it, at the end of the file.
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
 * Limits: one order term, the rank field or `coalesce` of it, string ranks,
 * `null` and `undefined`; `where` is
 * absent, one equality, or a conjunction of two equalities with non-null
 * literals; at most 72 synced rows and three optimistic changes in one open
 * transaction; no index, so indexed traversal and its tie order stay with
 * the reverse-index and ordered-work owners. The unbounded snapshot has no
 * comparison bound.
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
  return {
    visibleKeys: [...visible.keys()].sort((left, right) => left - right),
    all: ordered.map(({ key }) => key),
    prefix: prefix.map(({ key }) => key),
    bound: comparisonBound(passing.length, limit),
    reached,
  }
}

// Construction requirements are test-only provenance, as in the
// reverse-index oracle: the framework checks only seeded constructions, so
// each generated construction carries its own entry claim to the check.
const scanRequirements = new WeakMap<
  ReadonlyHistory<ScanCase>,
  ReadonlyArray<string>
>()
function requireScanReach(
  constructions: ReadonlyArray<ConstructedHistory<ScanCase>>,
): ReadonlyArray<ConstructedHistory<ScanCase>> {
  return constructions.map((construction) => ({
    ...construction,
    build: (history: ScanCase) => {
      const built = { ...construction.build(history) }
      scanRequirements.set(built, [...construction.enters])
      return built
    },
  }))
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
  const tag = new Func(`eq`, [new PropRef([`tag`]), new Value(`x`)])
  const where =
    history.filter === `none`
      ? undefined
      : history.filter === `tag`
        ? tag
        : new Func(`and`, [
            tag,
            new Func(`eq`, [new PropRef([`extra`]), new Value(1)]),
          ])
  const orderBy = [
    {
      expression: history.computed
        ? new Func(`coalesce`, [new PropRef([`rank`])])
        : new PropRef([`rank`]),
      compareOptions: {
        ...history.term,
        stringSort: `custom` as const,
        compare: (left: string, right: string) => {
          comparisons++
          return left < right ? -1 : left > right ? 1 : 0
        },
      },
    },
  ]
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
  const collection = createCollection<StoredScanRow, number>({
    getKey: (value) => value.key,
    autoIndex: `off`,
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
  // The transaction never commits; rollback in cleanup drops its state.
  const transaction = createTransaction({
    autoCommit: false,
    mutationFn: async () => {},
  })
  await withHistoryCleanup(
    async () => {
      await collection.preload()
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
      observeSnapshots(
        history,
        Array.from(collection.keys()),
        (options) => collection.currentStateAsChanges(options),
        observe,
      )
    },
    () => [() => transaction.rollback(), () => collection.cleanup()],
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
      `comparison bound`,
      actual.boundedComparisons <= expected.bound,
      true,
      `${actual.boundedComparisons} order comparisons exceed ${expected.bound}`,
    ) ??
    pass
  if (result.kind === `violation`) return result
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
  const plan = { ...history, rows: [...history.rows], changes }
  // A constructed history's entry claim follows it into its plan.
  const required = scanRequirements.get(history)
  if (required) scanRequirements.set(plan, required)
  return plan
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

oracleProperty({
  id: `cursor.filtered-bounded-scan`,
  law: {
    statement: `An unindexed snapshot returns the stable ordered prefix of the visible rows that pass WHERE, a bounded one makes at most m * (1 + 2 * ceil(log2(2k))) order comparisons for m passing rows and limit k, and a limit without an order is refused.`,
    authority: `Collection.currentStateAsChanges where, orderBy, and limit, and its refusal "limit cannot be used without orderBy"; stable Array.prototype.sort tie ordering; SQL equality for WHERE; and the issue #2491 slice 3 work target for an unindexed ordered window (bounded work with index mode none).`,
    limits: `One string order term, as a field or as coalesce of that field, under a counting custom collation, null and undefined ranks, WHERE absent or one or two equality conjuncts, at most 72 synced rows, at most three optimistic changes in one open transaction, limits 1 to 3 plus the zero and unbounded snapshots; no index and no comparison bound for the unbounded snapshot.`,
  },
  // What this oracle owns: the snapshot function, and the stored-row scan
  // that its unindexed paths read.
  owns: [
    `src/collection/change-events.ts#currentStateAsChanges`,
    `src/collection/state.ts#CollectionStateManager.entriesPassing`,
  ],
  histories: {
    arbitrary: scanCase,
    runs: 100,
    fixedSeeds: [24910003],
    states: Object.values(scanStates),
    constructed: requireScanReach(scanConstructions),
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
]
function resolveHostScan(history: ReadonlyHistory<ScanCase>): ScanCase {
  const plan = {
    ...history,
    rows: [...history.rows],
    changes: [],
    computed: true,
  }
  const required = scanRequirements.get(history)
  if (required) scanRequirements.set(plan, required)
  return plan
}

oracleProperty({
  id: `cursor.filtered-bounded-scan-host`,
  law: {
    statement: `Over any Collection-like host, an unindexed snapshot returns the stable ordered prefix of the rows that pass WHERE, a bounded one makes at most m * (1 + 2 * ceil(log2(2k))) order comparisons, and its shortcuts add no work.`,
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
    constructed: requireScanReach(
      scanConstructions.filter(({ enters }) =>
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
 *
 * Limits: a BTreeIndex on the `rank` field only, created after preload and
 * before the optimistic changes; no index on a `where` field; a second order
 * term on the numeric `extra` field only; the rest of the grammar of
 * `cursor.filtered-bounded-scan`. The order of rows that tie under an index
 * is not judged. An order read that throws is not in the grammar. The
 * `optimizedOnly` snapshot without `where` and without an order is not read.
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
} as const

const compareIndexed = (
  left: ScanRow,
  right: ScanRow,
  { term, then }: ReadonlyHistory<IndexedScanCase>,
) =>
  compareRank(left, right, term) ||
  (then === `none`
    ? 0
    : compareValue(left.extra, right.extra, { direction: then, nulls: `first` }))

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
}

// One collation for the index and for every read: an index answers an order
// only under the same collation function.
const indexCollation = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0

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
  const collection = createCollection<StoredScanRow, number>({
    getKey: (value) => value.key,
    autoIndex: history.index === `eager` ? `eager` : `off`,
    defaultIndexType: BTreeIndex,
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
      if (history.index === `manual`)
        collection.createIndex((entry) => entry.rank, {
          options: { compareOptions: { ...rankOptions, direction: `asc` } },
        })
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
      const tag = new Func(`eq`, [new PropRef([`tag`]), new Value(`x`)])
      const where =
        history.filter === `none`
          ? undefined
          : history.filter === `tag`
            ? tag
            : new Func(`and`, [
                tag,
                new Func(`eq`, [new PropRef([`extra`]), new Value(1)]),
              ])
      const orderBy = [
        {
          expression: history.computed
            ? new Func(`coalesce`, [new PropRef([`rank`])])
            : new PropRef([`rank`]),
          compareOptions: rankOptions,
        },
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
      } satisfies IndexedObservation)
      for (const state of expectedIndexedScan(history, iteration).reached)
        observe(`reach`, state)
    },
    () => [() => transaction.rollback(), () => collection.cleanup()],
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
    snapshot: Snapshot,
    rows: ReadonlyArray<ScanRow>,
  ) => {
    if (expected.route === `scan` || typeof snapshot === `string`)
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
    pass
  if (result.kind === `violation`) return result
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
  const plan = {
    ...resolveScan(history),
    index: history.index,
    then: history.then,
  }
  const required = scanRequirements.get(history)
  if (required) scanRequirements.set(plan, required)
  return plan
}

// The generated index mode, or a manual index where the generated one is none.
const someIndex = ({ index }: IndexedScanCase) =>
  index === `none` ? `manual` : index

// As `requireScanReach`: each generated construction carries its own entry
// claim to the check.
function requireIndexedReach(
  constructions: ReadonlyArray<ConstructedHistory<IndexedScanCase>>,
): ReadonlyArray<ConstructedHistory<IndexedScanCase>> {
  return constructions.map((construction) => ({
    ...construction,
    build: (history: IndexedScanCase) => {
      const built = { ...construction.build(history) }
      scanRequirements.set(built, [...construction.enters])
      return built
    },
  }))
}

// Each construction enters the states it names, from any generated base.
const indexedConstructions: ReadonlyArray<
  ConstructedHistory<IndexedScanCase>
> = [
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
        rows: [passingRow(0, last), passingRow(1, first), passingRow(2, last)],
      }
    },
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
    statement: `A snapshot that an index on its one order field answers returns distinct visible rows that pass WHERE with the order values of the ordered prefix; any other order returns the scan's stable ordered prefix; and an optimizedOnly snapshot is that same answer when an index answers it and undefined when none does.`,
    authority: `The orderBy and limit contract of docs/guides/live-queries.md, as the mixed index order owner states it (an index is a route and cannot choose another public prefix, with tie order unspecified); the reverse index owner's reader order; the laws of cursor.filtered-bounded-scan for the scan; and for optimizedOnly, CollectionSubscription.requestSnapshot ("It can only fail if there is no index to fulfill the request and the optimizedOnly option is set to true"), its onUnoptimized option, and the WHERE publication owner's optimizedOnly snapshot.`,
    limits: `A BTreeIndex on the rank field, manual and ascending or created by eager indexing, no index on a WHERE field, a second order term on the numeric extra field only, and the grammar of cursor.filtered-bounded-scan otherwise. The order of rows that tie under an index is not judged, an order read that throws is not generated, and the optimizedOnly snapshot without WHERE and order is not read.`,
  },
  // What this oracle owns: the snapshot function with its ordered-key
  // selection, on the index route and on the scan beside an index.
  owns: [`src/collection/change-events.ts#currentStateAsChanges`],
  histories: {
    arbitrary: indexedScanCase,
    runs: 100,
    fixedSeeds: [24910003],
    states: Object.values(indexedStates),
    constructed: requireIndexedReach(indexedConstructions),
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
      name: `scans a computed order that optimizedOnly forbids`,
      law: `optimized only`,
      history: {
        constructed: `a computed order over a Collection with an index`,
      },
      corrupt: corruptIndexed(({ bounded }) => ({ optimizedFirst: bounded })),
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
 * without an order is refused, zero included. The refusal is error site 94.
 * Its development text is frozen in `fixtures/error-site-messages.json`, and
 * its production form is the code line of the error message contract
 * (`production-error-messages-oracle.test.ts`). The switch reads
 * `process.env.NODE_ENV`. An unbundled browser has no `process`: the build
 * probe in `src/error-message.ts` exists so that the switch still yields a
 * library message there, and not the failure of the read itself. Which of
 * the two messages such a runtime shows is not stated, so the model allows
 * both.
 *
 * The histories are every build with limits 0 and 2, with and without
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
  [0, 2].flatMap((limit) =>
    [false, true].map((filtered) => ({ build, limit, filtered })),
  ),
)

oracleProperty({
  id: `cursor.refused-limit-message`,
  law: {
    statement: `A limit without an order is refused with the frozen development text in a development build, with the code line of error 94 in a production build, and with one of those two messages in a runtime without process.`,
    authority: `Collection.currentStateAsChanges and its refusal; the error message contract (maintainer decisions of 2026-10-07, production-error-messages-oracle.test.ts) with site 94 of fixtures/error-site-messages.json and docs/errors.md#error-94; and for a runtime without process, the build probe of src/error-message.ts ("The pure probe supports unbundled browsers") with the unbundled-browser check of collection-config-bundle.test.ts.`,
    limits: `The refusal's message for limits 0 and 2, with and without WHERE, over one row; process is an undefined global, where a browser has no binding. Bundle erasure of the development text is the error message owner's.`,
  },
  // What this oracle owns: the refusal at the head of the snapshot function.
  owns: [`src/collection/change-events.ts#currentStateAsChanges`],
  histories: {
    enumerated: refusalCases,
    states: Object.values(refusalStates),
  },
  label: refusalLabel,
  model: ({ build }) =>
    build === `no process`
      ? Object.values(refusalText)
      : [refusalText[build]],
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
