/**
 * This oracle owns the promise that a cursor denotes the strict suffix after
 * one ordered boundary, checked on the Boolean that the expression
 * `buildCursor` returns gives for each candidate row, on the ordered prefix
 * that `collection.currentStateAsChanges` returns, and on the cursor that a
 * subscription sends a provider. It owns `src/utils/cursor.ts#buildCursor`,
 * `src/collection/change-events.ts#currentStateAsChanges`,
 * `CollectionStateManager.visitEntriesPassing` and
 * `CollectionSubscription.requestLimitedSnapshot`.
 *
 * ```ts
 * buildCursor(orderBy, [boundary])                                        // → an expression true exactly for rows strictly after boundary, with direction and null placement
 *                                                                         // → the same expression each time it is built from the same input
 * buildCursor(orderBy, [a, b])                                            // → throws: composite cursor values are unsupported
 * buildCursor([term1, term2], [boundary])                                 // → legal: one leading boundary value with several order terms
 * collection.currentStateAsChanges({ orderBy, limit })                    // → the stable ordered prefix, reading each row's leading order field at most once
 * collection.currentStateAsChanges({ where, orderBy, limit })             // → the ordered prefix of the visible rows that pass WHERE, with or without an index; limit is a PostgreSQL window count
 * subscription.requestLimitedSnapshot({ orderBy, limit, minValues: [v] }) // → the cursor sent to the provider carries v as its boundary
 * ```
 *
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
import { fc } from '@fast-check/vitest'
import { describe, expect, vi } from 'vitest'
import { currentStateAsChanges } from '../src/collection/change-events.js'
import { createCollection } from '../src/collection/index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { readExactBucket } from '../src/indexes/index-runtime.js'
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
import type { BasicExpression, OrderBy } from '../src/query/ir.js'
import type {
  CollectionConfig,
  CurrentStateAsChangesOptions,
  LoadSubsetOptions,
} from '../src/types.js'
import type { Term } from './cursor-order-terms.js'
import type {
  ConstructedHistory,
  Observation,
  ReadonlyHistory,
  Verdict,
} from './oracle-config.js'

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
    | `and-selective-first`
    | `and-value-first`
    | `and-literal-eq-first`
    | `null-eq-3vl`
    | `null-in-3vl`
    | `empty-in`
    | `non-selective-eq`
    | `high-match-small-limit`
    | `tied-limit-one`
    | `unindexed-optimistic-tie`
    | `null-tie-selective`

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

  // A read that threw is observed as its error name, so a rejected read fails
  // the same keys law as a wrong sequence.
  type SelectiveRead = Array<number | string> | { threw: string }

  type SelectiveObservation = {
    keys: SelectiveRead
    getReads: number
    bucketKeysCalls: number
    /** Exact-bucket lookups the read made on any index of the collection. */
    bucketLookups: number
    hasOrderByIndex: boolean
  }

  // Either the exact key sequence (an unindexed read keeps Collection
  // iteration order on ties), or the allowed set of sorting.md: the sort
  // terms of the returned rows in order, and the rows they may be drawn from.
  type SelectiveExpectation = {
    exactKeys: Array<number | string> | null
    terms: Array<number | null>
    pool: Array<number>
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
      `and-selective-first`,
      `and-value-first`,
      `and-literal-eq-first`,
      `null-eq-3vl`,
      `null-in-3vl`,
      `empty-in`,
      `non-selective-eq`,
      `high-match-small-limit`,
      `tied-limit-one`,
      `unindexed-optimistic-tie`,
      `null-tie-selective`,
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
    if (plan.predicateKind === `null-tie-selective`) {
      // A small selected bucket (about rowCount / 25 rows, under the bypass cap
      // of size / 8) whose rows include several null createdAt values, so the
      // selected rows tie on null. The other rows keep the generic shape.
      return Array.from({ length: plan.rowCount }, (_, i) => {
        const selected = i % 25 === 0
        return {
          id: i + 1,
          status: (i + 1) % 3 === 0 ? `closed` : `open`,
          authorId: selected
            ? plan.targetAuthors[0]!
            : (i % Math.floor(plan.rowCount / 2)) + 1,
          createdAt:
            selected && i % 2 === 0 ? null : ((i * 37) % plan.rowCount) + 1,
        }
      })
    }
    return Array.from({ length: plan.rowCount }, (_, i) => ({
      id: i + 1,
      status: (i + 1) % 3 === 0 ? `closed` : `open`,
      // Include null authorIds, null createdAt (every seventh row), and
      // multi-row author buckets.
      authorId: i < 2 ? null : (i % Math.floor(plan.rowCount / 2)) + 1,
      createdAt: i % 7 === 2 ? null : ((i * 37) % plan.rowCount) + 1,
    }))
  }

  // Nulls come first in both directions; values compare by the direction.
  // Only the terms matter to the allowed set, so equal terms are one tie group.
  function compareSelectiveTerms(
    a: number | null,
    b: number | null,
    direction: `asc` | `desc`,
  ): number {
    if (a === null || b === null) {
      if (a === b) return 0
      return a === null ? -1 : 1
    }
    return direction === `asc` ? a - b : b - a
  }

  function modelSelectiveOrderedSnapshot(
    plan: SelectiveSnapshotPlan,
  ): SelectiveExpectation {
    if (plan.predicateKind === `unindexed-optimistic-tie`) {
      // Synced rows 'm', 'z' plus optimistic insert 'a', all tied on v=1.
      // Public iteration order is ['m', 'z', 'a']; LIMIT 2 must return ['m', 'z'].
      return {
        exactKeys: [`m`, `z`],
        terms: [],
        pool: [],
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
        case `null-tie-selective`:
          return item.authorId === firstTarget
        case `and-mixed`:
        case `and-selective-first`:
        case `and-value-first`:
        case `and-literal-eq-first`:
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

    const terms = filtered
      .map((r) => r.createdAt)
      .sort((a, b) => compareSelectiveTerms(a, b, plan.direction))
      .slice(0, effectiveLimit)

    const isSelectiveWorkChecked =
      (plan.predicateKind === `selective-in` ||
        plan.predicateKind === `selective-eq` ||
        plan.predicateKind === `reversed-eq` ||
        plan.predicateKind === `null-tie-selective` ||
        plan.predicateKind === `and-mixed` ||
        plan.predicateKind === `and-selective-first` ||
        plan.predicateKind === `and-value-first` ||
        plan.predicateKind === `and-literal-eq-first`) &&
      !plan.autoEager
    const maxGetReads =
      plan.predicateKind === `high-match-small-limit`
        ? 16
        : isSelectiveWorkChecked
          ? Math.floor(rows.length / 2)
          : Number.POSITIVE_INFINITY

    return {
      exactKeys: null,
      terms,
      pool: filtered.map((r) => r.id),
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
          getReads: 0,
          bucketKeysCalls: 0,
          bucketLookups: 0,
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
        // The selective conjunct is the first argument, so a walk that skips
        // the first argument reads every row.
        case `and-selective-first`:
          return new Func(`and`, [
            new Func(`eq`, [new PropRef([`authorId`]), new Value(firstTarget)]),
            new Func(`eq`, [new PropRef([`status`]), new Value(`open`)]),
          ])
        // A literal conjunct precedes the selective one: the walk must step
        // past a non-reference operand to reach the indexed equality.
        case `and-value-first`:
          return new Func(`and`, [
            new Value(true),
            new Func(`eq`, [new PropRef([`authorId`]), new Value(firstTarget)]),
            new Func(`eq`, [new PropRef([`status`]), new Value(`open`)]),
          ])
        // A literal equality conjunct is always true (1 = 1), so the walk must
        // pass a predicate that names no column before the selective one.
        case `and-literal-eq-first`:
          return new Func(`and`, [
            new Func(`eq`, [new Value(1), new Value(1)]),
            new Func(`eq`, [new PropRef([`authorId`]), new Value(firstTarget)]),
            new Func(`eq`, [new PropRef([`status`]), new Value(`open`)]),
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
        case `null-tie-selective`:
          return new Func(`eq`, [
            new PropRef([`authorId`]),
            new Value(firstTarget),
          ])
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

      // Every exact-bucket lookup a read makes goes through an index's
      // readExactBucket. A selective ordered read makes one for its equality
      // conjunct before it decides whether to bypass the order index, so a
      // lookup is the route's entry: the bypass ran.
      let bucketLookups = 0
      for (const idx of col.indexes.values()) {
        const counted = idx as unknown as {
          [readExactBucket]?: (value: unknown) => unknown
        }
        const lookup = counted[readExactBucket]
        if (!lookup) continue
        counted[readExactBucket] = (value: unknown) => {
          bucketLookups++
          return lookup.call(idx, value)
        }
      }

      let getReads = 0
      const origGet = col.get.bind(col)
      col.get = (key) => {
        getReads++
        return origGet(key)
      }

      const read = (): SelectiveRead => {
        try {
          return (
            col
              .currentStateAsChanges({
                where,
                orderBy: orderSpec,
                limit: effectiveLimit,
              })
              ?.map((c) => c.key) ?? []
          )
        } catch (error) {
          return { threw: error instanceof Error ? error.name : String(error) }
        }
      }
      const actual = read()

      const hasOrderByIndex = [...col.indexes.values()].some(
        (idx) =>
          idx.expression.type === `ref` &&
          idx.expression.path[0] === `createdAt`,
      )

      // Reach is route-level: a selective state counts only when the read
      // made the selective lookup, not merely because its plan has that shape.
      const routed = bucketLookups > 0
      if (routed && plan.predicateKind === `selective-in`) {
        observe(`reach`, `selective inArray ordered snapshot`)
      } else if (routed && plan.predicateKind === `and-mixed`) {
        observe(`reach`, `and-conjunct selective snapshot`)
      } else if (routed && plan.predicateKind === `and-selective-first`) {
        observe(`reach`, `and-selective-first snapshot`)
      } else if (routed && plan.predicateKind === `and-value-first`) {
        observe(`reach`, `and-value-first snapshot`)
      } else if (routed && plan.predicateKind === `and-literal-eq-first`) {
        observe(`reach`, `and-literal-eq-first snapshot`)
      } else if (routed && plan.predicateKind === `null-tie-selective`) {
        observe(`reach`, `null tie in selective bucket`)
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
        observe(`reach`, `desc tied LIMIT 1 allowed set`)
      }
      if (plan.autoEager && plan.predicateKind === `selective-eq`) {
        observe(`reach`, `autoIndex eager creates orderBy index`)
      }

      observe(`snapshot`, {
        keys: actual,
        getReads,
        bucketKeysCalls,
        bucketLookups,
        hasOrderByIndex,
      } satisfies SelectiveObservation)
    } finally {
      await col.cleanup()
    }
  }

  function checkSelectiveOrderedSnapshot(
    plan: SelectiveSnapshotPlan,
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
    if (expected.exactKeys !== null) {
      const keyDiff = differs(
        `snapshot.keys`,
        `selective snapshot keys`,
        actual.keys,
        expected.exactKeys,
      )
      if (keyDiff) return keyDiff
    } else {
      // The allowed set of sorting.md: the sort terms come in order, and each
      // returned key is a distinct matching row whose term is the one owed at
      // its position. Tied rows may come in any order, and a limit that cuts
      // through a tie may return any of its rows.
      if (!Array.isArray(actual.keys)) {
        return violation(
          `snapshot.keys`,
          `expected ${expected.terms.length} keys in sort order, read threw ${JSON.stringify(actual.keys)}`,
          `selective snapshot keys`,
        )
      }
      if (actual.keys.length !== expected.terms.length) {
        return violation(
          `snapshot.keys`,
          `expected ${expected.terms.length} keys, observed ${actual.keys.length}`,
          `selective snapshot keys`,
        )
      }
      const pool = new Set(expected.pool)
      const termOf = new Map(
        buildSelectiveRows(plan).map((item) => [item.id, item.createdAt]),
      )
      const seen = new Set<number | string>()
      for (let i = 0; i < actual.keys.length; i++) {
        const key = actual.keys[i]!
        if (typeof key !== `number` || !pool.has(key) || seen.has(key)) {
          return violation(
            `snapshot.keys`,
            `position ${i} returned ${JSON.stringify(key)}, not a distinct matching row`,
            `selective snapshot keys`,
          )
        }
        seen.add(key)
        if (termOf.get(key) !== expected.terms[i]) {
          return violation(
            `snapshot.keys`,
            `position ${i} returned row ${key} with sort term ${JSON.stringify(termOf.get(key))}, expected ${JSON.stringify(expected.terms[i])}`,
            `selective snapshot keys`,
          )
        }
      }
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
      statement: `For every ordered currentStateAsChanges read, adding a non-orderBy equality/inArray index returns the rows that the read would return without it, in sort order: the sort terms of the returned rows are the terms of the first LIMIT matching rows, nulls first and then values in the requested direction, and each tied row may come in any order, a limit that cuts through a tie may return any of its rows. An unindexed read keeps Collection iteration order on ties. The read keeps autoIndex:'eager' orderBy index creation, bounds reads for both selective filters and small-LIMIT high-match predicates, and rejects non-selective BTreeIndex/ReverseIndex buckets in O(1) without copying keys.`,
      authority: `docs/guides/sorting.md, "The sorting law" and "What a tie means" (lines 46-58): a scan and an index serving the same query agree on the order of unequal values; when terms tie, either row may come first, and a limit that cuts through a tie can select either row; an unindexed currentStateAsChanges snapshot keeps Collection iteration order for ties (lines 52-55). Limit and autoIndex work: packages/db/src/query/live/ARCHITECTURE.md Law 12 (Work). Docs-settled, not maintainer-decided: the tie freedom follows the guide, and review may veto it.`,
      limits: `Single-column numeric orderBy with nulls:'first', numeric equality/inArray predicates, collections of 80..400 rows, nulls in the orderBy column in at most about one row in seven, and a null tie in a selective bucket only in the null-tie-selective shape. Indexed reads only: the unindexed snapshot's tie promise is checked exactly by unindexed-optimistic-tie (sorting.md lines 52-55). Not decided here: sorting.md lines 56-57 say the ordered window "breaks ties by row key", which would pin indexed tie order to key order, while this allowed set accepts either order (maintainer question). Route entry is observed at the exact-bucket lookup of the where index, not at the bypass's return, so a bypass that returns wrong keys is caught by the keys check, not by reach. String equality and string orderBy are not generated.`,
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
        `and-selective-first snapshot`,
        `and-value-first snapshot`,
        `and-literal-eq-first snapshot`,
        `null tie in selective bucket`,
        `nullish 3VL ordered snapshot`,
        `reversed BTree non-selective zero-copy`,
        `high-match small-limit order index wins`,
        `desc tied LIMIT 1 allowed set`,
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
          name: `and-conjunct with selective authorId before non-selective status`,
          enters: [`and-selective-first snapshot`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `and-selective-first`,
            limit: 25,
            autoEager: false,
          }),
        },
        {
          name: `and-conjunct with a literal before the selective authorId`,
          enters: [`and-value-first snapshot`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `and-value-first`,
            limit: 25,
            autoEager: false,
          }),
        },
        {
          name: `and-conjunct with a literal equality before the selective authorId`,
          enters: [`and-literal-eq-first snapshot`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `and-literal-eq-first`,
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
          name: `desc tied LIMIT 1 is one of its allowed rows`,
          enters: [`desc tied LIMIT 1 allowed set`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `tied-limit-one`,
            direction: `desc`,
            limit: 1,
            autoEager: false,
          }),
        },
        {
          name: `two null sort terms tie in a selective bucket and LIMIT 1 cuts them`,
          enters: [`null tie in selective bucket`],
          build: (base): SelectiveSnapshotPlan => ({
            ...base,
            predicateKind: `null-tie-selective`,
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
        name: `rejects a key order outside the allowed set`,
        history: { constructed: `selective inArray ordered snapshot` },
        law: `selective snapshot keys`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `snapshot`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SelectiveObservation),
                    keys: [
                      ...((entry.value as SelectiveObservation)
                        .keys as Array<number>),
                    ].reverse(),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a returned key that is not a matching row`,
        history: {
          constructed: `two null sort terms tie in a selective bucket and LIMIT 1 cuts them`,
        },
        law: `selective snapshot keys`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `snapshot`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SelectiveObservation),
                    keys: [1000, 2000],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a thrown selective read`,
        history: {
          constructed: `and-conjunct with a literal before the selective authorId`,
        },
        law: `selective snapshot keys`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `snapshot`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SelectiveObservation),
                    keys: { threw: `TypeError` },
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

  // The keys an indexed read may return: `count` of them, each drawn from
  // `allowed`. A nullish tie allows either tied row (sorting.md, "What a tie
  // means"); the other scenarios have one correct row or none.
  type SelectiveEdgeExpected = { allowed: Array<number>; count: number }

  type SelectiveEdgeObs = {
    baseKeys: Array<number>
    indexedKeys: Array<number>
    baseThrew: boolean
    indexedThrew: boolean
  }

  oracleProperty<SelectiveEdgeHistory, SelectiveEdgeExpected>({
    id: `cursor.selective-edge-parity`,
    law: {
      statement: `For every ordered snapshot with a non-orderBy filter index, explicitly qualified PropRefs strip their source alias consistently with single-row evaluation, throwing equality literals return empty without throwing, and an indexed desc read of a nullish tie returns one of its tied rows under both nulls:'first' and nulls:'last'.`,
      authority: `Single-row evaluator PropRef path rule (evaluators.ts) and predicate error isolation (change-events.ts). Nullish ties: docs/guides/sorting.md, "What a tie means": across plans either row may come first, and both reads here are indexed (the orderBy index serves them), so either tied row is allowed. Docs-settled, not maintainer-decided; review may veto it.`,
      limits: `8..32 row collections comparing orderBy-index-only baseline against orderBy + filter-index snapshots. Only indexed reads are compared, so the unindexed tie promise (Collection iteration order, sorting.md "Some operations make a stronger promise") is not exercised here.`,
    },
    owns: [
      `src/collection/change-events.ts`,
      `src/indexes/reverse-index.ts#ReverseIndex.take`,
      `src/indexes/reverse-index.ts#ReverseIndex.takeFromStart`,
    ],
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
          name: `desc nullish tie with nulls:first returns one of its tied rows`,
          enters: [`nullish-tie-nulls-first`],
          build: (base): SelectiveEdgeHistory => ({
            ...base,
            scenario: `nullish-tie-nulls-first`,
            rowCount: 16,
          }),
        },
        {
          name: `desc nullish tie with nulls:last returns one of its tied rows`,
          enters: [`nullish-tie-nulls-last`],
          build: (base): SelectiveEdgeHistory => ({
            ...base,
            scenario: `nullish-tie-nulls-last`,
            rowCount: 16,
          }),
        },
      ],
    },
    model: (history): SelectiveEdgeExpected => {
      if (history.scenario === `throwing-date-literal`)
        return { allowed: [], count: 0 }
      // Rows 1 (null) and 2 (undefined) tie on the nullish order term.
      if (
        history.scenario === `nullish-tie-nulls-first` ||
        history.scenario === `nullish-tie-nulls-last`
      )
        return { allowed: [1, 2], count: 1 }
      return { allowed: [1], count: 1 }
    },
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
        // The nullish histories index ascending and read descending. A
        // descending index would be read natively, and the reverse reader
        // that orders nullish ties would never run.
        col.createIndex((r) => r.score, {
          options: isNullish
            ? { compareOptions: { direction: `asc`, nulls: nullsOpt } }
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
      const allowed = new Set(expected.allowed)
      for (const [checkpoint, keys] of [
        [`result.baseKeys`, actual.baseKeys],
        [`result.indexedKeys`, actual.indexedKeys],
      ] as const) {
        if (
          keys.length !== expected.count ||
          !keys.every((key) => allowed.has(key))
        ) {
          return violation(
            checkpoint,
            `expected ${expected.count} key from [${expected.allowed.join(`, `)}], observed [${keys.join(`, `)}]`,
            `selective edge parity`,
          )
        }
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects a nullish-tie read that returns a row outside the tie`,
        history: {
          constructed: `desc nullish tie with nulls:first returns one of its tied rows`,
        },
        law: `selective edge parity`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SelectiveEdgeObs),
                    baseKeys: [3],
                    indexedKeys: [3],
                  },
                }
              : entry,
          ),
      },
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

/**
 * # Does a filtered, bounded snapshot scan order only the rows it can return?
 *
 * ```ts
 * collection.currentStateAsChanges({ where, orderBy, limit: k })
 * // → the first k rows that pass `where`, in `orderBy` order
 * // → rows equal on every order term keep the Collection's iteration order
 * // → without `orderBy` and `limit`: every row that passes `where`
 * // → at most m * (1 + 2 * ceil(log2(2k))) order comparisons, for m passing rows and k >= 1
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
  // The returned keys, or the text of what the snapshot threw. A change that
  // is not an insert records its type before its key.
  bounded: Array<number | string> | string
  boundedComparisons: number
  unbounded: Array<number | string> | string
  empty: Array<number | string> | string
  // The snapshot without an order: its membership, sorted, as its order is
  // not part of this law.
  unordered: Array<number | string> | string
  limitWithoutOrder: Array<number | string> | string
  // The ordered snapshot at the history's requested limit.
  requested: Array<number | string> | string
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
 * observation for the check to reject. It is not a driver failure. Each
 * returned change describes a current row, so it is an insert: the record
 * keeps its key, and any other change records its type beside the key, which
 * no owed snapshot holds.
 */
function observeSnapshots(
  history: ReadonlyHistory<ScanCase>,
  iteration: Array<number>,
  read: (
    options: CurrentStateAsChangesOptions,
  ) => Array<{ key: number; type: string }> | void,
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
  ): Array<number | string> | string => {
    try {
      return read({
        where,
        limit,
        orderBy: ordered ? orderBy : undefined,
      })!.map(({ key, type }) => (type === `insert` ? key : `${type} ${key}`))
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
        : unordered.sort((left, right) => Number(left) - Number(right) || 0),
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
    has: (key: number) => rows.has(key),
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
      }) as Array<{ key: number; type: string }> | void,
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
    // The page itself, not only the input, holds both kinds of rows.
    const page = ordered.slice(0, limit)
    if (
      term.nulls === `last` &&
      page.some(({ rank }) => rank == null) &&
      page.some(({ rank }) => rank != null)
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
// A row the read owes is an insert, recorded as its key; any other change is
// recorded with its type, so a delete in place of an insert differs.
type Snapshot = Array<number | string> | string
const changeEntry = (type: string, key: number): number | string =>
  type === `insert` ? key : `${type} ${key}`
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
  asType?: string,
): Snapshot | null {
  const reader =
    history.then === `none` && !history.computed
      ? findIndexForField(collection, [`rank`], rankOptions)
      : undefined
  if (!reader) return null
  const delivered: Array<number | string> = []
  const subscription = collection.subscribeChanges(
    (changes) => {
      for (const change of changes)
        delivered.push(changeEntry(asType ?? change.type, change.key))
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
 * that throws, or returns no array, is an observation for the check. Each
 * change is recorded with its type unless it is an insert; `asType` is a
 * calibration's wrong change type.
 */
async function driveIndexedScan(
  history: ReadonlyHistory<IndexedScanCase>,
  observe: (checkpoint: string, value: unknown) => void,
  asType?: string,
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
              ?.map(({ key, type }) => changeEntry(asType ?? type, key)) ??
            noSnapshot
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
        page: firstPage(
          collection,
          history,
          where,
          orderBy,
          rankOptions,
          asType,
        ),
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
        // A change other than an insert is never an owed row.
        if (typeof key === `string`) return key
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
      // Two ranked rows lead and the nullish rows trail, so a page of three
      // owes both ranked rows and then one nullish row.
      name: `a first subscription page from an index with nulls last`,
      enters: [indexedStates.nullsLastPage],
      build: (history): IndexedScanCase => ({
        ...history,
        index: someIndex(history),
        term: { ...history.term, nulls: `last` },
        then: `none`,
        computed: false,
        changes: [],
        limit: 3,
        rows: [null, 5, undefined, 3].map((rank, key) => passingRow(key, rank)),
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
      // Every row that each snapshot returns arrives as a delete; the first
      // snapshot judged is the optimized first read.
      name: `returns each row as a delete`,
      law: `optimized only`,
      history: { constructed: `the index leads with a row without the tag` },
      driver: (history, observe) =>
        driveIndexedScan(history, observe, `delete`),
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
 * caller is owed: the error object that the driver's index throws, which
 * the driver tells from a copy with the same message, or the text of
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
  // Whether the snapshot threw the very error object that the index threw.
  indexError: boolean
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
 * the inherited behavior, so the Collection builds it without error. Every
 * read throws the one `failure` object, so the driver can tell that error
 * from another with the same message.
 */
function failingIndexType(
  fault: SnapshotFault,
  failure: Error,
  onThrow: () => void,
) {
  const fail = (): never => {
    onThrow()
    throw failure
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
  const failure = new Error(indexFailure)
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
        indexType: failingIndexType(
          history.fault,
          failure,
          () => indexThrows++,
        ),
      })
      const where = failureWhere(history)
      const snapshot = (optimizedOnly: boolean): FailureSnapshot => {
        indexThrows = 0
        warn.mockClear()
        let outcome: FailureSnapshot[`outcome`]
        let indexError = false
        try {
          outcome =
            collection
              .currentStateAsChanges({ where, optimizedOnly })
              ?.map(({ key }) => key)
              .sort((left, right) => left - right) ?? `no result`
        } catch (error) {
          outcome = `threw ${String(error)}`
          indexError = error === failure
        }
        return {
          outcome,
          indexError,
          warnings: warn.mock.calls.length,
          indexThrows,
        }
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
  // An index fault owes the index's own error object, not a copy of it.
  const owed = {
    outcome: owedFailure(history),
    indexError: history.fault !== `predicate compilation`,
    warnings: 0,
  }
  const seen = ({ outcome, indexError, warnings }: FailureSnapshot) => ({
    outcome,
    indexError,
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
    {
      // The same message from a new Error: the caller loses the index's own
      // error object, its stack and any fields it carries.
      name: `throws a copy of the index error`,
      law: `failure propagates`,
      history: {
        constructed: `the generated snapshot with a failing index value read`,
      },
      corrupt: corruptFailure((snapshot) => ({
        ...snapshot,
        indexError: false,
      })),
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
 * `cursor.deleting-order-callback` owns what an ordered snapshot returns when
 * its order callback deletes a row of the Collection while the snapshot reads.
 * The callback is a custom string collation; `StringCollationConfig` requires
 * one to stay deterministic and immutable, so a collation that changes the
 * Collection breaks the contract. The snapshot reads its keys first, from an
 * index or a scan, and then each key's row, so a row deleted between the two
 * reads is gone when its change is built. Decision by Kyle Mathews (GitHub
 * KyleAMathews), 2026-12-15: the snapshot throws then, and returns no change
 * whose row is missing.
 *
 * ```ts
 * currentStateAsChanges({ orderBy: name by a collation that deletes 'a', limit: 2 })
 * // → throws CollectionChangedDuringSnapshotError when the answer held 'a'
 * // → the answer without 'a' when the read had not chosen it
 * // → never { key, value: undefined }
 * ```
 *
 * Why does the read not always throw? Whether the deleted row was among the
 * keys the read had chosen depends on when the collation ran, which the
 * contract leaves to the implementation. The model gives two answers from
 * the plan alone: the ordered prefix before the delete, owed when the
 * collation never deleted, and the one after it, which a read that chose its
 * keys after the delete returns. A read that the delete overtook may also
 * throw the error. Each row has its own name, so no answer depends on the tie
 * order, which no authority chooses.
 *
 * The histories read through an unindexed bounded or unbounded scan, through
 * a BTreeIndex with the collation built before the read, and through the
 * eager index that the first read builds. The collation deletes one row at
 * its first, second or third call, in an open optimistic transaction or by
 * committing a sync delete, alone or in a large batch with deletes of keys
 * that the Collection never held. A sync delete removes the row's key from
 * the synced order under an open iteration, so a scan, or the build of the
 * eager index, that reads on misses the row after it, which the answer may
 * need even when the deleted row was outside it. The driver records the
 * snapshot's keys and names, or the class of its error, and whether the row
 * is gone after the read. Constructed histories delete the first row of the
 * order at the first call, on each route, so every read owes that row; four
 * delete the last row of a one-row answer instead: one optimistically, and
 * three by a sync delete that a bounded scan, alone or batched, and an eager
 * first read pass over.
 *
 * Limits: a collation that inserts or updates a row, a WHERE, optimistic rows
 * other than the delete, a subscription's snapshot request, and the index's
 * own state after the read are outside.
 */
type DeletingCase = {
  direction: `asc` | `desc`
  route: `scan` | `index` | `eager`
  limit: number | undefined
  // Row `key` has the name of letter `ranks[key]`; every name is distinct.
  ranks: Array<number>
  // The key the collation deletes, the call at which it deletes it, and
  // whether it deletes in an open optimistic transaction, commits a sync
  // delete, or commits it in a batch with deletes of keys the Collection never
  // held.
  victim: number
  call: number
  writer: `optimistic` | `sync` | `sync batch`
}
type DeletingSnapshot = Array<[number, string]> | string
type DeletingAnswers = {
  before: Array<[number, string]>
  after: Array<[number, string]>
}

const deletingLaw = `deleting order callback`
// A change's row, as the driver records it: its name, or `missing` for a
// change whose row the Collection no longer holds.
const nameOf = (value: { name: string } | undefined) => value?.name ?? `missing`
const deletedDuringRead = `threw CollectionChangedDuringSnapshotError`
const nameOfRank = (rank: number) => String.fromCharCode(97 + rank)
// Deletes of absent keys that make a sync batch large.
const largeSyncBatch = 600

// The ordered prefix of the rows by name, without the deleted row after it.
function deletingAnswers(
  history: ReadonlyHistory<DeletingCase>,
): DeletingAnswers {
  const sign = history.direction === `asc` ? 1 : -1
  const rows = history.ranks
    .map((rank, key): [number, string] => [key, nameOfRank(rank)])
    .sort(([, left], [, right]) => sign * (left < right ? -1 : 1))
  const prefix = (kept: Array<[number, string]>) => kept.slice(0, history.limit)
  return {
    before: prefix(rows),
    after: prefix(rows.filter(([key]) => key !== history.victim)),
  }
}

const deletingStates = {
  scan: `a bounded scan whose collation deletes a row of its answer`,
  unbounded: `an unbounded scan whose collation deletes a row of its answer`,
  index: `an index read whose collation deletes a row of its answer`,
  eager: `the first read of an eager Collection deletes a row of its answer`,
  outside: `a collation deletes a row outside the answer`,
} as const

async function driveDeletingOrder(
  history: ReadonlyHistory<DeletingCase>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  let syncDelete: (key: number) => void = () => {}
  const collection = createCollection<{ key: number; name: string }, number>({
    getKey: (value) => value.key,
    autoIndex: history.route === `eager` ? `eager` : `off`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        history.ranks.forEach((rank, key) =>
          write({ type: `insert`, value: { key, name: nameOfRank(rank) } }),
        )
        commit()
        markReady()
        syncDelete = (key) => {
          begin()
          write({ type: `delete`, key })
          // A large batch applies its writes before it orders the keys again,
          // the path a sync source's bulk load takes.
          if (history.writer === `sync batch`)
            for (let absent = 0; absent < largeSyncBatch; absent++)
              write({ type: `delete`, key: history.ranks.length + absent })
          commit()
        }
      },
    },
  })
  const transaction = createTransaction({
    autoCommit: false,
    mutationFn: async () => {},
  })
  let calls = 0
  let armed = false
  const compareOptions: CompareOptions = {
    direction: history.direction,
    nulls: `first`,
    stringSort: `custom`,
    compare: (left: string, right: string) => {
      if (armed && ++calls === history.call) {
        armed = false
        if (history.writer === `optimistic`)
          transaction.mutate(() => collection.delete(history.victim))
        else syncDelete(history.victim)
      }
      return left < right ? -1 : left > right ? 1 : 0
    },
  }
  await withHistoryCleanup(
    async () => {
      await collection.preload()
      if (history.route === `index`)
        collection.createIndex((stored) => stored.name, {
          indexType: BTreeIndex,
          options: { compareOptions },
        })
      armed = true
      let snapshot: DeletingSnapshot
      try {
        snapshot = collection
          .currentStateAsChanges({
            orderBy: [{ expression: new PropRef([`name`]), compareOptions }],
            limit: history.limit,
          })!
          .map(({ key, value }): [number, string] => [key, nameOf(value)])
      } catch (error) {
        snapshot =
          error instanceof Error
            ? `threw ${error.constructor.name}`
            : `threw ${String(error)}`
      }
      const deleted = !collection.has(history.victim)
      observe(`snapshot returned`, { snapshot, deleted })
      const answered = deletingAnswers(history).before.some(
        ([key]) => key === history.victim,
      )
      if (deleted && !answered) observe(`reach`, deletingStates.outside)
      if (deleted && answered)
        observe(
          `reach`,
          history.route !== `scan`
            ? deletingStates[history.route]
            : history.limit === undefined
              ? deletingStates.unbounded
              : deletingStates.scan,
        )
    },
    () => [() => transaction.rollback(), () => collection.cleanup()],
  )
}

// Without a delete the snapshot owes the answer before it; after one, the
// answer without the row, or the error.
function checkDeletingOrder(
  history: ReadonlyHistory<DeletingCase>,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const entry = trace.find(
    ({ checkpoint }) => checkpoint === `snapshot returned`,
  )
  if (!entry)
    return violation(`snapshot returned`, `no snapshot returned`, deletingLaw)
  const { snapshot, deleted } = entry.value as {
    snapshot: DeletingSnapshot
    deleted: boolean
  }
  const { before, after } = deletingAnswers(history)
  if (!deleted)
    return differs(entry.checkpoint, deletingLaw, snapshot, before) ?? pass
  if (snapshot === deletedDuringRead) return pass
  return (
    differs(
      entry.checkpoint,
      deletingLaw,
      snapshot,
      after,
      `a snapshot whose collation deleted row ${history.victim} owes ${JSON.stringify(after)} or ${deletedDuringRead}`,
    ) ?? pass
  )
}

const deletingCase: fc.Arbitrary<DeletingCase> = fc.record({
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  route: fc.constantFrom(`scan` as const, `index` as const, `eager` as const),
  limit: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
  ranks: fc.uniqueArray(fc.integer({ min: 0, max: 7 }), {
    minLength: 1,
    maxLength: 6,
  }),
  victim: fc.integer({ min: 0, max: 5 }),
  call: fc.integer({ min: 1, max: 3 }),
  writer: fc.constantFrom(
    `optimistic` as const,
    `sync` as const,
    `sync batch` as const,
  ),
})

// The collation deletes a row that exists.
const resolveDeletingOrder = (
  history: ReadonlyHistory<DeletingCase>,
): DeletingCase => ({
  ...history,
  ranks: [...history.ranks],
  victim: history.victim % history.ranks.length,
})

// Three rows or more, and a delete of the row that the order puts at
// `place` (0 first, -1 last) at the collation's first call.
const deleteAt = (
  history: DeletingCase,
  changes: Partial<DeletingCase>,
  place = 0,
): DeletingCase => {
  const next = {
    ...history,
    ranks: history.ranks.length < 3 ? [2, 0, 1] : history.ranks,
    call: 1,
    ...changes,
  }
  const order = deletingAnswers({ ...next, limit: undefined }).before
  return { ...next, victim: order.at(place)![0] }
}

oracleProperty({
  id: `cursor.deleting-order-callback`,
  law: {
    statement: `For every ordered snapshot whose custom collation deletes a row of the Collection during currentStateAsChanges, the snapshot returns the ordered answer of the Collection after the delete or throws CollectionChangedDuringSnapshotError, and never returns a change whose row is missing; a snapshot whose collation deleted no row returns the answer before it.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: a snapshot whose comparator deletes a row mid-read throws, and does not return { key, value: undefined }. StringCollationConfig: custom comparators must remain deterministic and immutable. cursor.filtered-bounded-scan: the snapshot is the ordered prefix of the visible rows.`,
    limits: `One to six rows with distinct one-letter names, ascending or descending, limits 1 to 4 or none; the collation deletes one synced row in an open optimistic transaction or by a sync commit, alone or with 600 deletes of absent keys, at its first, second or third call, on an unindexed scan, a BTreeIndex built before the read with the collation, or the eager index the first read builds. Inserts and updates by the collation, a WHERE, other optimistic rows, a subscription's snapshot request and the index's state after the read are outside. A read through a BTreeIndex built before it runs no collation (its take walks the leaves), so that route is generated but has no required reach (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-22: a collation only sorts; detection is owed where a read can be overtaken).`,
  },
  owns: [`src/collection/change-events.ts#currentStateAsChanges`],
  histories: {
    arbitrary: deletingCase,
    runs: 100,
    fixedSeeds: [24910015],
    // An index read is generated but has no required reach: a BTree take
    // walks its leaves without calling the collation, so no delete can
    // overtake it (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-22).
    states: Object.values(deletingStates).filter(
      (state) => state !== deletingStates.index,
    ),
    constructed: [
      {
        name: `a bounded scan deletes its first row`,
        enters: [deletingStates.scan],
        build: (history): DeletingCase =>
          deleteAt(history, { route: `scan`, limit: 2 }),
      },
      {
        name: `an unbounded scan deletes its first row`,
        enters: [deletingStates.unbounded],
        build: (history): DeletingCase =>
          deleteAt(history, { route: `scan`, limit: undefined }),
      },
      {
        name: `an eager first read deletes its first row`,
        enters: [deletingStates.eager],
        build: (history): DeletingCase =>
          deleteAt(history, { route: `eager`, limit: 2 }),
      },
      {
        name: `a bounded scan's sync delete passes its answer`,
        enters: [deletingStates.outside],
        build: (history): DeletingCase =>
          deleteAt(
            history,
            { route: `scan`, limit: 1, ranks: [2, 1, 0], writer: `sync` },
            -1,
          ),
      },
      {
        name: `a bounded scan's batched sync delete passes its answer`,
        enters: [deletingStates.outside],
        build: (history): DeletingCase =>
          deleteAt(
            history,
            {
              route: `scan`,
              limit: 1,
              ranks: [2, 1, 0],
              writer: `sync batch`,
            },
            -1,
          ),
      },
      {
        name: `an eager first read's sync delete passes its answer`,
        enters: [deletingStates.outside],
        build: (history): DeletingCase =>
          deleteAt(
            history,
            {
              direction: `asc`,
              route: `eager`,
              limit: 1,
              ranks: [3, 1, 0, 2],
              writer: `sync`,
            },
            -1,
          ),
      },
      {
        name: `a one-row scan deletes the last row`,
        enters: [deletingStates.outside],
        build: (history): DeletingCase =>
          deleteAt(history, { route: `scan`, limit: 1 }, -1),
      },
    ],
  },
  resolve: resolveDeletingOrder,
  model: (plan) => plan,
  driver: driveDeletingOrder,
  check: (plan, trace) => checkDeletingOrder(plan, trace),
  calibrations: [
    {
      name: `returns the deleted row without its value`,
      law: deletingLaw,
      history: { constructed: `a bounded scan deletes its first row` },
      corrupt: (trace, history) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshot returned`
            ? {
                ...entry,
                value: {
                  deleted: true,
                  snapshot: deletingAnswers(history).before.map(
                    ([key, name]) => [
                      key,
                      key === history.victim ? `missing` : name,
                    ],
                  ),
                },
              }
            : entry,
        ),
    },
    {
      name: `returns the answer before the delete`,
      law: deletingLaw,
      history: { constructed: `an eager first read deletes its first row` },
      corrupt: (trace, history) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshot returned`
            ? {
                ...entry,
                value: {
                  deleted: true,
                  snapshot: deletingAnswers(history).before,
                },
              }
            : entry,
        ),
    },
    {
      name: `throws where no row was deleted`,
      law: deletingLaw,
      history: { constructed: `a one-row scan deletes the last row` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `snapshot returned`
            ? {
                ...entry,
                value: { deleted: false, snapshot: deletedDuringRead },
              }
            : entry,
        ),
    },
  ],
})

/**
 * `cursor.sent-boundary` owns the cursor that
 * `CollectionSubscription.requestLimitedSnapshot` sends a provider when it
 * continues from a boundary: it carries that boundary, and its predicates
 * denote the boundary's tie and the strict suffix after it.
 *
 * ```ts
 * subscription.requestLimitedSnapshot({ orderBy: [column0 asc], limit: 1, minValues: [1] })
 * // → loadSubset({ cursor: { boundary: 1, whereCurrent: rows equal to 1, whereFrom: rows after 1 } })
 * ```
 *
 * `CursorExpressions.boundary` is the value that `whereFrom` and
 * `whereCurrent` are built from, so an adapter that orders with core's
 * comparator can cut its rows at the boundary itself. A null and an
 * undefined boundary give the same predicates and must stay apart in the
 * boundary. The model compares each candidate with the boundary by direction
 * and null place (`compareValue` above). The subscription's Collection is
 * on demand and empty, so the request is the provider's whole page; the
 * driver records the boundary it carries and each predicate's answer for
 * every candidate, evaluated by the reference evaluator.
 *
 * Limits: one order term over integers -2 to 2, null and undefined; the
 * provider's own reading of the cursor belongs to the provider owners, such
 * as sqlite-persistence.cursor-continuation.
 */
type SentCase = {
  term: Term
  boundary: number | null | undefined
  candidates: Array<number | null | undefined>
}
type SentCursor =
  | `no cursor`
  | { boundary: unknown; from: Array<boolean>; current: Array<boolean> }

const sentLaw = `sent cursor boundary`
// A boundary as the driver records it: `undefined` by name, so it stays
// apart from null.
const sentValue = (value: unknown) =>
  value === undefined ? `undefined` : value

function owedSentCursor({
  term,
  boundary,
  candidates,
}: ReadonlyHistory<SentCase>): SentCursor {
  return {
    boundary: sentValue(boundary),
    from: candidates.map((value) => compareValue(value, boundary, term) > 0),
    current: candidates.map(
      (value) => compareValue(value, boundary, term) === 0,
    ),
  }
}

async function driveSentCursor(
  history: ReadonlyHistory<SentCase>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const requests: Array<LoadSubsetOptions> = []
  const collection = createCollection<Record<string, unknown>, number>({
    getKey: (value) => value.id as number,
    syncMode: `on-demand`,
    sync: {
      sync: ({ markReady }) => {
        markReady()
        return {
          loadSubset: (request) => {
            requests.push(request)
            return true
          },
        }
      },
    },
  })
  const subscription = collection.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  await withHistoryCleanup(
    async () => {
      await collection.preload()
      subscription.setOrderByIndex(
        collection.createIndex((value) => value.column0, {
          indexType: BTreeIndex,
        }),
      )
      subscription.requestLimitedSnapshot({
        orderBy: orderBy([history.term]),
        limit: 1,
        minValues: [history.boundary],
        offset: 0,
      })
      const cursor = requests[0]?.cursor
      const answer = (
        expression: Parameters<typeof evaluateReferenceExpression>[0],
      ) =>
        history.candidates.map((value) =>
          Boolean(evaluateReferenceExpression(expression, row([value]))),
        )
      observe(
        `sent`,
        cursor
          ? {
              boundary:
                `boundary` in cursor ? sentValue(cursor.boundary) : `none`,
              from: answer(cursor.whereFrom),
              current: answer(cursor.whereCurrent),
            }
          : `no cursor`,
      )
    },
    () => [() => subscription.unsubscribe(), () => collection.cleanup()],
  )
}

const sentStates = {
  nullish: `a nullish boundary beside a ranked candidate`,
  ranked: `a ranked boundary beside a candidate that ties it and one after it`,
} as const

const sentCase: fc.Arbitrary<SentCase> = fc.record({
  term: termArbitrary,
  boundary: valueArbitrary,
  candidates: fc.array(valueArbitrary, { minLength: 1, maxLength: 5 }),
})

const corruptSent =
  (wrong: (sent: Exclude<SentCursor, `no cursor`>) => SentCursor) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) =>
      entry.checkpoint === `sent`
        ? {
            ...entry,
            value: wrong(entry.value as Exclude<SentCursor, `no cursor`>),
          }
        : entry,
    )

oracleProperty({
  id: `cursor.sent-boundary`,
  law: {
    statement: `For every ordered continuation that requestLimitedSnapshot starts from a boundary value, the cursor it sends a provider carries that exact value as its boundary, whereCurrent holds exactly the rows that tie it under the order term, and whereFrom exactly the rows that the term puts after it.`,
    authority: `CursorExpressions.boundary: "the value of the leading order term that the cursor continues from, from which whereFrom and whereCurrent are built. Core sets it on every cursor it sends." Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: a SQLite cursor continuation returns the rows that follow the boundary in core's order. CursorExpressions.whereFrom and whereCurrent, as cursor.scalar-continuation states them.`,
    limits: `One order term over integers -2 to 2, null and undefined, in either direction and null place; one continuation from an empty on-demand Collection. Composite boundaries, Dates, strings and other kinds, and how a provider reads the cursor, are outside.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
  ],
  histories: {
    arbitrary: sentCase,
    runs: 100,
    fixedSeeds: [24910016],
    states: Object.values(sentStates),
    constructed: [
      {
        name: `a null boundary before a ranked candidate`,
        enters: [sentStates.nullish],
        build: (history): SentCase => ({
          ...history,
          boundary: null,
          candidates: [undefined, 0, ...history.candidates.slice(0, 3)],
        }),
      },
      {
        name: `an undefined boundary beside a ranked candidate`,
        enters: [sentStates.nullish],
        build: (history): SentCase => ({
          ...history,
          boundary: undefined,
          candidates: [null, 1, ...history.candidates.slice(0, 3)],
        }),
      },
      {
        name: `a ranked boundary between a tie and a later value`,
        enters: [sentStates.ranked],
        build: (history): SentCase => ({
          ...history,
          boundary: 0,
          candidates: [0, history.term.direction === `asc` ? 1 : -1, null],
        }),
      },
    ],
  },
  model: (plan) => plan,
  reached: ({ boundary, candidates, term }) => [
    ...(boundary == null && candidates.some((value) => value != null)
      ? [sentStates.nullish]
      : []),
    ...(boundary != null &&
    candidates.some((value) => compareValue(value, boundary, term) === 0) &&
    candidates.some((value) => compareValue(value, boundary, term) > 0)
      ? [sentStates.ranked]
      : []),
  ],
  driver: driveSentCursor,
  check: (plan, trace) =>
    differs(
      `sent`,
      sentLaw,
      trace.find(({ checkpoint }) => checkpoint === `sent`)?.value,
      owedSentCursor(plan),
    ) ?? pass,
  calibrations: [
    {
      name: `sends no boundary`,
      law: sentLaw,
      history: {
        constructed: `a ranked boundary between a tie and a later value`,
      },
      corrupt: corruptSent((sent) => ({ ...sent, boundary: `none` })),
    },
    {
      name: `sends null for an undefined boundary`,
      law: sentLaw,
      history: {
        constructed: `an undefined boundary beside a ranked candidate`,
      },
      corrupt: corruptSent((sent) => ({ ...sent, boundary: null })),
    },
  ],
})
