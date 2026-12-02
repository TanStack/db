import { describe, expect, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import { Temporal } from 'temporal-polyfill'
import { createCollection } from '../src/collection/index.js'
import { CollectionInErrorStateError } from '../src/errors.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { eq } from '../src/query/builder/functions.js'
import { PropRef } from '../src/query/ir.js'
import { mockSyncCollectionOptions } from './utils'
import { oracleProperty } from './oracle-config'
import {
  absentUpdateArbitrary,
  absentUpdateConstructions,
  absentUpdateLaw,
  checkAbsentUpdate,
  driveAbsentUpdate,
  modelAbsentUpdate,
  reachedAbsentUpdate,
} from './index-absent-update-oracle.js'
import {
  checkOldMembership,
  driveOldMembership,
  modelOldMembership,
  oldMembershipArbitrary,
  oldMembershipConstructions,
  oldMembershipLaw,
  reachedOldMembership,
} from './index-old-membership-oracle.js'
import {
  checkMapDraft,
  driveMapDraft,
  mapDraftArbitrary,
  mapDraftConstructions,
  mapDraftLaw,
  modelMapDraft,
  reachedMapDraft,
} from './map-draft-oracle.js'
import {
  checkSetDraft,
  driveSetDraft,
  modelSetDraft,
  reachedSetDraft,
  setDraftArbitrary,
  setDraftLaw,
  setDraftStates,
} from './set-draft-oracle.js'
import {
  checkExclusiveReentry,
  checkIndexReadDomain,
  checkPrefixReentry,
  checkRangeReentry,
  driveExclusiveReentry,
  driveIndexDiagnostics,
  driveOrderedReads,
  drivePrefixReentry,
  driveRangeAdmission,
  driveRangeReentry,
  exclusiveReentryArbitrary,
  exclusiveReentryConstructions,
  exclusiveReentryLaw,
  indexDiagnosticArbitrary,
  indexDiagnosticConstructions,
  indexDiagnosticLaw,
  modelExclusiveReentry,
  modelIndexDiagnostics,
  modelOrderedReads,
  modelPrefixReentry,
  modelRangeAdmission,
  modelRangeReentry,
  orderedReadArbitrary,
  orderedReadConstructions,
  orderedReadLaw,
  prefixReentryArbitrary,
  prefixReentryConstructions,
  prefixReentryLaw,
  rangeAdmissionArbitrary,
  rangeAdmissionConstructions,
  rangeAdmissionLaw,
  rangeReentryArbitrary,
  rangeReentryConstructions,
  rangeReentryLaw,
  reachedExclusiveReentry,
  reachedIndexDiagnostics,
  reachedOrderedReads,
  reachedPrefixReentry,
  reachedRangeAdmission,
  reachedRangeReentry,
} from './index-read-domain-oracle'
import { expectExactIdentities } from './index-identity-oracle'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from './oracle-assertion-adapter'
import { clean, rejection } from './calibration-rejection'
import { indexTypes, withCollectionCleanup } from './index-update-support'
import {
  checkQueuedApplication,
  checkQueuedRegistration,
  driveQueuedApplication,
  driveQueuedRegistration,
  modelQueuedApplication,
  modelQueuedRegistration,
  queuedApplicationArbitrary,
  queuedApplicationStates,
  queuedRegistrationArbitrary,
  queuedRegistrationCases,
  queuedRegistrationLaw,
  reachedQueuedApplication,
  reachedQueuedRegistration,
} from './index-queued-application-oracle'
import {
  checkPreparedIndex,
  checkPreparedPointStorage,
  drivePreparedComparator,
  drivePreparedOrder,
  drivePreparedPointStorage,
  driveRegistrationComparison,
  modelPreparedComparator,
  modelPreparedOrder,
  modelPreparedPointRows,
  modelRegistrationComparison,
  preparedPointArbitrary as pointWriteArbitrary,
  preparedPointCases as pointWriteCases,
  preparedPointRows as pointWriteRows,
  preparedComparatorArbitrary,
  preparedComparatorCases,
  preparedComparatorLaw,
  preparedOrderArbitrary,
  preparedOrderCases,
  preparedOrderLaw,
  reachedPreparedIndex,
  readPreparedPoint,
  registrationComparisonArbitrary,
  registrationComparisonCases,
  registrationComparisonLaw,
} from './prepared-index-oracle'
import {
  checkSourceComparatorPublication,
  driveSourceComparatorPublication,
  modelSourceComparatorPublication,
  reachedSourceComparatorPublication,
  sourceBoundaryCalibrations,
  sourceComparatorArbitrary,
  sourceComparatorCases,
  sourceComparatorConstructions,
  sourceComparatorPayloadCalibrations,
  sourceComparatorPublicationLaw,
} from './index-source-comparator-publication-oracle'
import {
  checkIndexReentry,
  driveIndexReentry,
  indexReentryArbitrary,
  indexReentryConstructed,
  indexReentryFixed,
  indexReentryLaw,
  indexReentryStates,
  modelIndexReentry,
  reachedIndexReentry,
} from './index-reentry-oracle'
import {
  checkPreparedWork,
  drivePreparedWork,
  modelPreparedWork,
  preparedWorkArbitrary,
  preparedWorkConstructions,
  preparedWorkLaw,
  reachedPreparedWork,
} from './prepared-index-work-oracle.js'
import type {
  PreparedPointHistory as PointWriteHistory,
  PreparedComparatorHistory,
  PreparedOrderHistory,
  RegistrationComparisonHistory,
} from './prepared-index-oracle'
import type { MapDraftCut } from './map-draft-oracle.js'
import type { BaseIndex } from '../src/indexes/base-index.js'
import type { Observation } from './oracle-config'
import type { SourceComparatorHistory } from './index-source-comparator-publication-oracle'
import type {
  QueuedApplicationHistory,
  QueuedRegistrationHistory,
} from './index-queued-application-oracle'

/**
 * An index is a derived multimap from indexed value to source keys.
 *
 * Authority: docs/reference/interfaces/IndexInterface.md and the Collection
 * ordered-read/createIndex contract in docs/reference/interfaces/Collection.md.
 * This owner checks BasicIndex and BTreeIndex on bounded scalar histories and selected
 * comparator groups. It does not establish comparator transitivity, all
 * JavaScript values, arbitrary collation locales, or long Collection histories.
 *
 * A native Map is the sole ownership model. After put, delete, or full build,
 * the oracle groups that Map by value and freshly sorts the groups. BasicIndex
 * and BTreeIndex must agree on key count, key membership, equality/range lookup,
 * full ordered reads, and rebuild behavior. Small duplicate values and signed zero
 * force collisions in the value groups without copying either index structure.
 * The comparison runs after every direct index action, after fresh build, and
 * after each named Collection read. Collection rows and their order are public;
 * direct index observations are the documented IndexInterface boundary.
 * The Map retains each key's value because a later same-key put or delete can
 * distinguish states with the same value multiplicities but different owners.
 * An absent lower range bound includes the minimum even when its unused
 * `fromInclusive` flag is false. With an explicit exclusive lower bound,
 * the value at that bound is excluded.
 * Exact equality membership also stays distinct from comparator position:
 * replacing a value with one in a different exact-equality bucket at the
 * same comparator position must move its exact lookup membership. This law
 * concerns returned index results, not bucket identity or maintenance work.
 * A build is one of those direct actions even when a source value is
 * `undefined`: default nulls-first order must hold after build just as it
 * does after incremental add. The nullish grammar below exercises both paths.
 * A separate mixed number/string grammar checks key conservation only. A full
 * ordered read and an indexed public snapshot must contain each live source
 * key once, even when unlike values have no declared relative sort order.
 * A separate two-value callback grammar checks legacy scalar input kinds for
 * immutable Date, Temporal.Instant, and byte values across both index types.
 * Under gap instrumentation, the cost law compares production site counts for
 * the same history against the unmodified implementation. Speed-only branches
 * must retain their saving (oracleProperty work contract, 2026-11-12 decision).
 * This comparison sets no elapsed-time bound or fixed cost across refactors.
 */

type IndexValue = number

type IndexAction =
  | { type: `put`; key: string; value: IndexValue }
  | { type: `delete`; key: string }
  | { type: `build`; entries: Array<[string, IndexValue]> }

const arbitraryValue: fc.Arbitrary<IndexValue> = fc.oneof(
  fc.integer({ min: -3, max: 3 }),
  fc.constant(-0),
)

const arbitraryAction: fc.Arbitrary<IndexAction> = fc.oneof(
  fc.record({
    type: fc.constant(`put` as const),
    key: fc.integer({ min: 0, max: 7 }).map(String),
    value: arbitraryValue,
  }),
  fc.record({
    type: fc.constant(`delete` as const),
    key: fc.integer({ min: 0, max: 7 }).map(String),
  }),
  fc.record({
    type: fc.constant(`build` as const),
    entries: fc.array(
      fc.tuple(fc.integer({ min: 0, max: 7 }).map(String), arbitraryValue),
      { maxLength: 8 },
    ),
  }),
)

/**
 * History grammar: 1..100 source actions after a fixed replacement/continuation
 * prefix; keys 0..7, values -3..3 plus -0, and builds of 0..8 entries. Put
 * maps to index add/update depending on Map ownership; delete of an absent
 * source key is a source no-op. Build replaces the whole source Map. These are
 * model actions, not names for additional production index methods.
 *
 * Reconstruction: the fixed prefix reaches nonempty replacement, update,
 * delete, empty replacement, and continuation; the fixed-history tail reaches a new
 * key after replacement. Generated put supplies duplicate values and same-key
 * updates, delete supplies retirement, and build supplies arbitrary replacement
 * sets. Removing any one action loses that transition. Removing the narrow
 * key/value overlap loses collisions; removing -0 loses signed-zero equality.
 * Range probes straddle -2, 0, and 2, including their exact boundaries and
 * upper-only reads with an unused exclusive-lower flag and paired reads with
 * an explicit exclusive lower bound. Both run after every action, including
 * changes to the minimum and an empty build.
 * Duplicate keys passed directly to build are excluded: the source Map first
 * resolves them, since duplicate raw build entries have no contract here.
 */

const probeValues: Array<IndexValue> = [-3, -2, -1, -0, 0, 1, 2, 3, 99]

const rangeBoundaries: Array<IndexValue> = [-2, 0, 2]

function groupKeysByValue<T>(
  rows: ReadonlyMap<string, T>,
): Map<T, Set<string>> {
  const groups = new Map<T, Set<string>>()
  for (const [key, value] of rows) {
    const keys = groups.get(value)
    if (keys) {
      keys.add(key)
    } else {
      groups.set(value, new Set([key]))
    }
  }
  return groups
}

function expectIndexMatchesModel(
  index: BaseIndex<string>,
  rows: Map<string, IndexValue>,
): void {
  const groups = groupKeysByValue(rows)
  const orderedKeys = [...groups]
    .sort(([left], [right]) => left - right)
    .flatMap(([, keys]) => [...keys].sort())

  oracleAssertion('expectIndexMatchesModel', () =>
    expect(index.keyCount).toBe(rows.size),
  )
  // Complete returned arrays preserve key multiplicity and comparator order
  // without requiring a particular bucket or ordered-storage representation.
  oracleAssertion('expectIndexMatchesModel', () =>
    expect(index.takeFromStart(rows.size + 1)).toEqual(orderedKeys),
  )
  oracleAssertion('expectIndexMatchesModel', () =>
    expect(index.takeReversedFromEnd(rows.size + 1)).toEqual(
      [...orderedKeys].reverse(),
    ),
  )

  for (const value of probeValues) {
    const expected = groups.get(value) ?? new Set()
    oracleAssertion('expectIndexMatchesModel', () =>
      expect(index.equalityLookup(value)).toEqual(expected),
    )
    oracleAssertion('expectIndexMatchesModel', () =>
      expect(index.lookup(`eq`, value)).toEqual(expected),
    )
  }

  for (const boundary of rangeBoundaries) {
    const keysAtOrAbove = new Set(
      [...rows].filter(([, value]) => value >= boundary).map(([key]) => key),
    )
    const keysAtOrBelow = new Set(
      [...rows].filter(([, value]) => value <= boundary).map(([key]) => key),
    )

    oracleAssertion('expectIndexMatchesModel', () =>
      expect(index.rangeQuery({ from: boundary })).toEqual(keysAtOrAbove),
    )
    oracleAssertion('expectIndexMatchesModel', () =>
      expect(index.rangeQuery({ to: boundary })).toEqual(keysAtOrBelow),
    )
    // The model has no lower predicate here. An inclusivity flag cannot
    // exclude the minimum when the caller supplied no lower bound.
    oracleAssertion('expectIndexMatchesModel', () =>
      expect(index.rangeQuery({ to: boundary, fromInclusive: false })).toEqual(
        keysAtOrBelow,
      ),
    )
    // Supplying the lower bound changes the model predicate. Keys at that
    // bound are excluded, while later keys through the upper bound remain.
    oracleAssertion('expectIndexMatchesModel', () =>
      expect(
        index.rangeQuery({ from: boundary, to: 2, fromInclusive: false }),
      ).toEqual(
        new Set(
          [...rows]
            .filter(([, value]) => value > boundary && value <= 2)
            .map(([key]) => key),
        ),
      ),
    )
    oracleAssertion('expectIndexMatchesModel', () =>
      expect(index.rangeQueryReversed({ from: boundary })).toEqual(
        keysAtOrBelow,
      ),
    )
    oracleAssertion('expectIndexMatchesModel', () =>
      expect(index.rangeQueryReversed({ to: boundary })).toEqual(keysAtOrAbove),
    )
  }
  oracleAssertion('expectIndexMatchesModel', () =>
    expect(index.rangeQueryReversed({})).toEqual(new Set(rows.keys())),
  )
}

type GroupRow<T> = Readonly<{ key: string; value: T; groupId: number }>

function expectCustomGroups(
  index: BaseIndex<string>,
  rows: ReadonlyArray<GroupRow<{ groupId: number; position: number }>>,
  identities: ReadonlyArray<{ groupId: number; position: number }>,
): void {
  // groupId belongs to an immutable descriptor, never to the driver payload.
  const ordered = [...rows].sort(
    (left, right) =>
      left.groupId - right.groupId ||
      (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
  )
  const forward = ordered.map(({ key }) => key)
  oracleAssertion('expectCustomGroups', () =>
    expect(index.keyCount).toBe(rows.length),
  )
  oracleAssertion('expectCustomGroups', () =>
    expect(index.takeFromStart(rows.length + 1)).toEqual(forward),
  )
  oracleAssertion('expectCustomGroups', () =>
    expect(index.takeReversedFromEnd(rows.length + 1)).toEqual(
      [...forward].reverse(),
    ),
  )
  expectExactIdentities(index, rows, identities)
  for (const row of rows) {
    oracleAssertion('expectCustomGroups', () =>
      expect(index.rangeQuery({ from: row.value, to: row.value })).toEqual(
        new Set(
          rows
            .filter((candidate) => candidate.groupId === row.groupId)
            .map(({ key }) => key),
        ),
      ),
    )
  }
}

describe.each(indexTypes)(`%s update properties`, (_indexName, IndexType) => {
  const runIndexReferenceModel = async (actions: Array<IndexAction>) => {
    const index = new IndexType(1, new PropRef([`value`]))
    const rows = new Map<string, IndexValue>()

    expectIndexMatchesModel(index, rows)
    // Required replacement/continuation cuts precede the shrinkable tail.
    const required: Array<IndexAction> = [
      { type: `put`, key: `old`, value: -3 },
      { type: `build`, entries: [[`new`, 1]] },
      { type: `put`, key: `new`, value: 2 },
      { type: `delete`, key: `new` },
      { type: `put`, key: `old`, value: 3 },
      { type: `build`, entries: [] },
      { type: `put`, key: `old`, value: -2 },
    ]
    for (const action of [...required, ...actions]) {
      if (action.type === `put`) {
        if (rows.has(action.key)) {
          index.update(
            action.key,
            { value: rows.get(action.key) },
            { value: action.value },
          )
        } else {
          index.add(action.key, { value: action.value })
        }
        rows.set(action.key, action.value)
      } else if (action.type === `build`) {
        // Duplicate generated keys are resolved in the input world, not by
        // assuming any policy for invalid duplicate build entries.
        const replacement = new Map(action.entries)
        index.build([...replacement].map(([key, value]) => [key, { value }]))
        rows.clear()
        for (const [key, value] of replacement) rows.set(key, value)
      } else if (rows.has(action.key)) {
        index.remove(action.key, { value: rows.get(action.key) })
        rows.delete(action.key)
      }

      expectIndexMatchesModel(index, rows)
    }

    const rebuilt = new IndexType(2, new PropRef([`value`]))
    rebuilt.build([...rows].map(([key, value]) => [key, { value }] as const))
    expectIndexMatchesModel(rebuilt, rows)
  }

  oracleProperty({
    id: `index-update.reference-model`,
    work: { ratio: 1 },
    law: {
      statement: `Each direct index action refines an independent source Map across lookups, traversal and rebuild.`,
      authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
      limits: `The existing bounded direct-index grammar and named value classes; no comparator transitivity, arbitrary values, locales or long Collection histories.`,
    },
    // What this oracle owns: the gap report judges every function in basic-index.ts and
    // btree-index.ts by this file's tests.
    owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
    histories: {
      arbitrary: fc.array(arbitraryAction, { minLength: 1, maxLength: 100 }),
      runs: 100,
      fixedSeeds: [20260930],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `index-update.reference-model`,
        plan,
        observe,
        () => runIndexReferenceModel(plan.history),
      ),
    check: forwardAssertionJudgment,
    // Each calibration replays its old body as a mutant driver: the shared
    // check must reject every wrong answer with an error that the old matcher
    // accepted, and every clean check in the body must still pass.
    calibrations: [
      ...(
        [
          [`duplicate key`, `takeFromStart`, [`a`, `a`]],
          [`wrong reverse order`, `takeReversedFromEnd`, [`a`, `b`]],
        ] as const
      ).map(([name, method, wrongKeys]) => ({
        name: `full traversal rejects a ${name}`,
        law: `index-update.reference-model`,
        driver: (
          plan: { history: Array<IndexAction> },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(
            `index-update.reference-model`,
            plan,
            observe,
            () => {
              const rejections: Array<Error> = []

              const index = new IndexType(1, new PropRef([`value`]))
              index.add(`a`, { value: 1 })
              index.add(`b`, { value: 2 })
              const wrongOutput = vi
                .spyOn(index, method)
                .mockReturnValue([...wrongKeys])
              try {
                rejections.push(
                  rejection(
                    (error) => /expected/.test(error.message),
                    () =>
                      expectIndexMatchesModel(
                        index,
                        new Map([
                          [`a`, 1],
                          [`b`, 2],
                        ]),
                      ),
                  ),
                )
                expect(wrongOutput).toHaveBeenCalled()
              } finally {
                wrongOutput.mockRestore()
              }

              rejectAt(
                `calibration: full traversal rejects a ${name}`,
                rejections[0]!,
              )
            },
          ),
      })),
      {
        name: `inclusive lower bound rejects an exclusive-boundary result`,
        law: `index-update.reference-model`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `index-update.reference-model`,
            plan,
            observe,
            () => {
              const rejections: Array<Error> = []
              const index = new IndexType(1, new PropRef([`value`]))
              index.add(`boundary`, { value: -2 })
              const rangeQuery = index.rangeQuery.bind(index)
              const wrongOutput = vi
                .spyOn(index, `rangeQuery`)
                .mockImplementation((options) =>
                  options.from === -2 ? new Set() : rangeQuery(options),
                )
              try {
                rejections.push(
                  rejection(
                    (error) => /expected/.test(error.message),
                    () =>
                      expectIndexMatchesModel(
                        index,
                        new Map([[`boundary`, -2]]),
                      ),
                  ),
                )
              } finally {
                wrongOutput.mockRestore()
              }

              rejectAt(
                `calibration: inclusive lower bound rejects an exclusive-boundary result`,
                rejections[0]!,
              )
            },
          ),
      },
      {
        name: `upper-only range rejects a dropped minimum when the lower flag is exclusive`,
        law: `index-update.reference-model`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `index-update.reference-model`,
            plan,
            observe,
            () => {
              const rejections: Array<Error> = []
              const index = new IndexType(1, new PropRef([`value`]))
              index.add(`minimum`, { value: -2 })
              const rangeQuery = index.rangeQuery.bind(index)
              const wrongOutput = vi
                .spyOn(index, `rangeQuery`)
                .mockImplementation((options) => {
                  const result = rangeQuery(options)
                  if (!(`from` in options) && options.fromInclusive === false) {
                    result.delete(`minimum`)
                  }
                  return result
                })
              try {
                rejections.push(
                  rejection(
                    (error) => /expected/.test(error.message),
                    () =>
                      expectIndexMatchesModel(
                        index,
                        new Map([[`minimum`, -2]]),
                      ),
                  ),
                )
              } finally {
                wrongOutput.mockRestore()
              }

              rejectAt(
                `calibration: upper-only range rejects a dropped minimum when the lower flag is exclusive`,
                rejections[0]!,
              )
            },
          ),
      },
      {
        name: `explicit exclusive lower bound rejects an included boundary value`,
        law: `index-update.reference-model`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `index-update.reference-model`,
            plan,
            observe,
            () => {
              const rejections: Array<Error> = []
              const index = new IndexType(1, new PropRef([`value`]))
              index.add(`boundary`, { value: -2 })
              index.add(`later`, { value: 0 })
              const rangeQuery = index.rangeQuery.bind(index)
              const wrongOutput = vi
                .spyOn(index, `rangeQuery`)
                .mockImplementation((options) => {
                  const result = rangeQuery(options)
                  if (
                    options.from === -2 &&
                    options.to === 2 &&
                    options.fromInclusive === false
                  ) {
                    result.add(`boundary`)
                  }
                  return result
                })
              try {
                rejections.push(
                  rejection(
                    (error) => /expected/.test(error.message),
                    () =>
                      expectIndexMatchesModel(
                        index,
                        new Map([
                          [`boundary`, -2],
                          [`later`, 0],
                        ]),
                      ),
                  ),
                )
              } finally {
                wrongOutput.mockRestore()
              }

              rejectAt(
                `calibration: explicit exclusive lower bound rejects an included boundary value`,
                rejections[0]!,
              )
            },
          ),
      },
      {
        name: `rejects append-only replacement state and accepts replacement continuation`,
        law: `index-update.reference-model`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `index-update.reference-model`,
            plan,
            observe,
            () => {
              const rejections: Array<Error> = []
              const index = new IndexType(1, new PropRef([`value`]))
              index.add(`old`, { value: -1 })
              index.add(`new`, { value: 1 })
              const replacement = new Map([[`new`, 1]])
              // This is the raw state an append-only build would expose, not a source mutant.
              rejections.push(
                rejection(
                  (error) => /expected/.test(error.message),
                  () => expectIndexMatchesModel(index, replacement),
                ),
              )
              index.build([[`new`, { value: 1 }]])
              clean(() => expectIndexMatchesModel(index, replacement))
              index.update(`new`, { value: 1 }, { value: 2 })
              clean(() => expectIndexMatchesModel(index, new Map([[`new`, 2]])))

              rejectAt(
                `calibration: rejects append-only replacement state and accepts replacement continuation`,
                rejections[0]!,
              )
            },
          ),
      },
    ],
  })

  // These original examples use mapped string keys. Fast-check cannot
  // reconstruct their map context for native fixed-history admission, so one
  // enumerated property replays them through the same independent helper.
  oracleProperty({
    id: `index-update.reference-model-fixed`,
    law: {
      statement: `Each direct index action refines an independent source Map across lookups, traversal and rebuild.`,
      authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
      limits: `The two fixed reference histories: replacement continuation and signed zero values.`,
    },
    owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
    histories: [
      {
        name: `replacement continuation`,
        history: [
          { type: `put`, key: `0`, value: 1 },
          { type: `build`, entries: [[`1`, -1]] },
          { type: `put`, key: `1`, value: 2 },
        ] satisfies Array<IndexAction>,
      },
      {
        name: `signed zero values`,
        history: [
          { type: `put`, key: `0`, value: 0 },
          { type: `put`, key: `1`, value: -0 },
        ] satisfies Array<IndexAction>,
      },
    ],
    label: ({ name }) => `refines the fixed reference history ${name}`,
    resolve: ({ history }) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `index-update.reference-model-fixed`,
        plan,
        observe,
        () => runIndexReferenceModel(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * Direct index equality keeps `undefined` and `null` in distinct exact-value
 * buckets, even though the default ordering comparator places both at one
 * position. An `IN` lookup returns the union of the requested exact-value
 * memberships, including every owner of a repeated value and no unrequested
 * value. The established direct-index tests exercise these methods. This law
 * does not describe the live-query WHERE evaluator, which uses three-valued
 * nullish equality.
 *
 * A source Map predicts membership without index normalization or comparator
 * classification. Fresh singleton histories preserve the old update cuts;
 * coexisting values expose a wrong union of nullish buckets. Fixed histories
 * also retain two undefined owners beside strings, a nonempty state without
 * undefined, and both mixed and undefined-only `IN` lists. A fixed build
 * history starts with `undefined` and 1 in both source orders, then continues
 * with an add; it distinguishes full rebuild from incremental insertion.
 * The generated tail
 * adds nearby put/delete/build histories over three keys and five values, with both
 * orders of a mixed `IN` list, while a fixed four-key history keeps a third
 * defined distractor. An absent source key is added, while an owned key is
 * updated. A direct update of an absent key is outside this grammar. Each
 * nullish value is needed to distinguish the buckets. Defined values exercise
 * mixed-list selection and moves across the nullish boundary. At least two
 * keys are needed to expose surviving peers.
 * After each direct action returns, exact and `IN` methods, their `lookup`
 * dispatches, unfiltered ordered reads, selected forward ranges, and key count must agree with
 * the Map. The default comparator puts null and undefined at one ordered
 * position before the positive numbers in this bounded domain, although
 * exact lookup keeps them apart. Endpoint reads start at an end; an explicit
 * cursor excludes its entire comparator position. Range bounds constrain
 * positions only when supplied, even when the supplied value is undefined.
 * The source Map is sorted anew for ordered reads and filtered for ranges;
 * neither expectation uses the production comparator or traversal. Fixed
 * histories keep three undefined owners, a remove-one-of-two cut, a mixed
 * four-row range, and explicit versus omitted lower bounds. The generated
 * tail varies owners and values at each returned-action cut. Build replaces
 * source ownership; duplicate generated keys are resolved by the Map before
 * invoking production, so a raw duplicate-entry build is excluded. Removing
 * build loses the native-sort path; removing the
 * nullish values loses the boundary distinction, one owner loses repeated
 * bucket traversal, and one defined value loses cursor continuation. Values
 * outside the positive 1..3 domain, mixed-type numeric/string order, custom options,
 * reverse ranges, all bound combinations, filtered takes, bucket object
 * identity, and instrumentation are outside this ordered and range claim.
 */
type NullishIndexValue = number | null | undefined

type NullishIndexAction =
  | { type: `put`; key: string; value: NullishIndexValue }
  | { type: `delete`; key: string }
  | { type: `build`; entries: Array<[string, NullishIndexValue]> }

const nullishProbeValues: ReadonlyArray<NullishIndexValue> = [
  undefined,
  null,
  1,
  2,
  3,
]

const nullishInProbes: ReadonlyArray<ReadonlyArray<NullishIndexValue>> = [
  [],
  [undefined],
  [null],
  [undefined, 1],
  [1, undefined],
  [undefined, null],
  [3],
  [1, 2],
  [1, 1],
]

const arbitraryNullishAction: fc.Arbitrary<NullishIndexAction> = fc.oneof(
  fc.record({
    type: fc.constant(`put` as const),
    key: fc.constantFrom(`a`, `b`, `c`),
    value: fc.constantFrom(...nullishProbeValues),
  }),
  fc.record({
    type: fc.constant(`delete` as const),
    key: fc.constantFrom(`a`, `b`, `c`),
  }),
  fc.record({
    type: fc.constant(`build` as const),
    entries: fc.array(
      fc.tuple(
        fc.constantFrom(`a`, `b`, `c`),
        fc.constantFrom(...nullishProbeValues),
      ),
      { maxLength: 3 },
    ),
  }),
)

function expectExactMembership<T>(
  index: BaseIndex<string>,
  rows: ReadonlyMap<string, T>,
  exactProbes: ReadonlyArray<T>,
  inProbes: ReadonlyArray<ReadonlyArray<T>>,
): void {
  // Map key identity distinguishes null from undefined without consulting the
  // index's normalized keys or its ordering comparator. IN membership follows
  // from source-value membership in the operand list, including an empty list.
  const groups = groupKeysByValue(rows)
  oracleAssertion('expectExactMembership', () =>
    expect(index.keyCount).toBe(rows.size),
  )
  const traversedKeys = index.takeFromStart(rows.size + 1)
  oracleAssertion('expectExactMembership', () =>
    expect(traversedKeys).toHaveLength(rows.size),
  )
  oracleAssertion('expectExactMembership', () =>
    expect(new Set(traversedKeys)).toEqual(new Set(rows.keys())),
  )
  for (const value of exactProbes) {
    const expected = groups.get(value) ?? new Set<string>()
    oracleAssertion('expectExactMembership', () =>
      expect(index.equalityLookup(value)).toEqual(expected),
    )
    oracleAssertion('expectExactMembership', () =>
      expect(index.lookup(`eq`, value)).toEqual(expected),
    )
  }
  for (const values of inProbes) {
    const expected = new Set(
      [...rows]
        .filter(([, value]) => values.includes(value))
        .map(([key]) => key),
    )
    oracleAssertion('expectExactMembership', () =>
      expect(index.inArrayLookup([...values])).toEqual(expected),
    )
    oracleAssertion('expectExactMembership', () =>
      expect(index.lookup(`in`, [...values])).toEqual(expected),
    )
  }
}

function expectNullishMembership(
  index: BaseIndex<string>,
  rows: ReadonlyMap<string, NullishIndexValue>,
): void {
  expectExactMembership(index, rows, nullishProbeValues, nullishInProbes)
  expectNullishOrderedReads(index, rows)
}

type ModelBound = Readonly<{
  value: NullishIndexValue
  inclusive: boolean
}>

type ModelRange = Readonly<{
  lower?: ModelBound
  upper?: ModelBound
  unusedLowerInclusive?: false
}>

const nullishRangeProbes: ReadonlyArray<ModelRange> = [
  {},
  { upper: { value: 2, inclusive: true } },
  { upper: { value: 2, inclusive: true }, unusedLowerInclusive: false },
  {
    lower: { value: undefined, inclusive: true },
    upper: { value: 2, inclusive: true },
  },
  {
    lower: { value: undefined, inclusive: false },
    upper: { value: 2, inclusive: true },
  },
  {
    lower: { value: undefined, inclusive: true },
    upper: { value: undefined, inclusive: true },
  },
  {
    lower: { value: null, inclusive: true },
    upper: { value: null, inclusive: true },
  },
  { lower: { value: null, inclusive: false } },
  { upper: { value: undefined, inclusive: false } },
  {
    lower: { value: 1, inclusive: true },
    upper: { value: 2, inclusive: false },
  },
]

// "Position" is a model label, not a stored index bucket. In the declared
// domain 1..3, zero names the shared nullish comparator position. Source key
// ownership remains in the Map even when two values share that position.
function nullishPosition(value: NullishIndexValue): number {
  return value === null || value === undefined ? 0 : value
}

function expectNullishOrderedReads(
  index: BaseIndex<string>,
  rows: ReadonlyMap<string, NullishIndexValue>,
): void {
  const ordered = [...rows]
    .sort(
      ([leftKey, leftValue], [rightKey, rightValue]) =>
        nullishPosition(leftValue) - nullishPosition(rightValue) ||
        (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0),
    )
    .map(([key, value]) => ({ key, value }))

  // The public arrays preserve both ordering and multiplicity. A set-only
  // check would miss a repeated undefined owner or a skipped peer.
  for (const n of [1, 3, 10]) {
    oracleAssertion('expectNullishOrderedReads', () =>
      expect(index.takeFromStart(n)).toEqual(
        ordered.slice(0, n).map(({ key }) => key),
      ),
    )
    oracleAssertion('expectNullishOrderedReads', () =>
      expect(index.takeReversedFromEnd(n)).toEqual(
        [...ordered]
          .reverse()
          .slice(0, n)
          .map(({ key }) => key),
      ),
    )
    for (const cursor of nullishProbeValues) {
      const cursorPosition = nullishPosition(cursor)
      oracleAssertion('expectNullishOrderedReads', () =>
        expect(index.take(n, cursor)).toEqual(
          ordered
            .filter(({ value }) => nullishPosition(value) > cursorPosition)
            .slice(0, n)
            .map(({ key }) => key),
        ),
      )
      oracleAssertion('expectNullishOrderedReads', () =>
        expect(index.takeReversed(n, cursor)).toEqual(
          [...ordered]
            .reverse()
            .filter(({ value }) => nullishPosition(value) < cursorPosition)
            .slice(0, n)
            .map(({ key }) => key),
        ),
      )
    }
  }

  // Model bounds are separate objects, so an absent lower bound is not
  // conflated with a present bound whose value is literally undefined.
  for (const probe of nullishRangeProbes) {
    const options = {
      ...(probe.lower && {
        from: probe.lower.value,
        fromInclusive: probe.lower.inclusive,
      }),
      ...(probe.upper && {
        to: probe.upper.value,
        toInclusive: probe.upper.inclusive,
      }),
      ...(probe.unusedLowerInclusive === false && { fromInclusive: false }),
    }
    const expected = new Set(
      ordered
        .filter(({ value }) => {
          const position = nullishPosition(value)
          const lower = probe.lower
          const upper = probe.upper
          return (
            (lower === undefined ||
              (lower.inclusive
                ? position >= nullishPosition(lower.value)
                : position > nullishPosition(lower.value))) &&
            (upper === undefined ||
              (upper.inclusive
                ? position <= nullishPosition(upper.value)
                : position < nullishPosition(upper.value)))
          )
        })
        .map(({ key }) => key),
    )
    oracleAssertion('expectNullishOrderedReads', () =>
      expect(index.rangeQuery(options)).toEqual(expected),
    )
  }
}

function applyNullishAction(
  index: BaseIndex<string>,
  rows: Map<string, NullishIndexValue>,
  action: NullishIndexAction,
): void {
  // The driver maps source ownership to the real add, update, and remove API.
  if (action.type === `put`) {
    if (rows.has(action.key)) {
      index.update(
        action.key,
        { value: rows.get(action.key) },
        { value: action.value },
      )
    } else {
      index.add(action.key, { value: action.value })
    }
    rows.set(action.key, action.value)
  } else if (action.type === `build`) {
    // Resolve duplicate generated source keys before calling build; their raw
    // duplicate-entry policy is outside this law. Build replaces the Map.
    const replacement = new Map(action.entries)
    index.build([...replacement].map(([key, value]) => [key, { value }]))
    rows.clear()
    for (const [key, value] of replacement) rows.set(key, value)
  } else if (rows.has(action.key)) {
    index.remove(action.key, { value: rows.get(action.key) })
    rows.delete(action.key)
  }
  expectNullishMembership(index, rows)
}

describe.each(indexTypes)(
  `%s nullish direct index refinement`,
  (_indexName, IndexType) => {
    const runNullishMembership = async (actions: Array<NullishIndexAction>) => {
      const index = new IndexType(1, new PropRef([`value`]))
      const rows = new Map<string, NullishIndexValue>()
      expectNullishMembership(index, rows)
      for (const action of actions) {
        applyNullishAction(index, rows, action)
      }
    }

    oracleProperty({
      id: `index-update.nullish-membership`,
      work: { ratio: 1 },
      law: {
        statement: `Null and undefined preserve exact membership and ordered-read semantics after each direct index action.`,
        authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
        limits: `The existing bounded direct-index grammar and named value classes; no comparator transitivity, arbitrary values, locales or long Collection histories.`,
      },
      owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
      histories: {
        arbitrary: fc.array(arbitraryNullishAction, {
          minLength: 1,
          maxLength: 40,
        }),
        runs: 100,
        fixedSeeds: [20261012],
      },
      resolve: (history) => ({ history }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `index-update.nullish-membership`,
          plan,
          observe,
          () => runNullishMembership(plan.history),
        ),
      check: forwardAssertionJudgment,
      // Each calibration replays its old body as a mutant driver.
      calibrations: [
        {
          name: `rejects a skipped undefined-to-null update`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>()
                clean(() =>
                  applyNullishAction(index, rows, {
                    type: `put`,
                    key: `a`,
                    value: undefined,
                  }),
                )
                const skipped = vi
                  .spyOn(index, `update`)
                  .mockImplementation(() => {})
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () =>
                        applyNullishAction(index, rows, {
                          type: `put`,
                          key: `a`,
                          value: null,
                        }),
                    ),
                  )
                  expect(skipped).toHaveBeenCalledOnce()
                } finally {
                  skipped.mockRestore()
                }

                rejectAt(
                  `calibration: rejects a skipped undefined-to-null update`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects lookup dispatch that unites nullish buckets`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>()
                clean(() =>
                  applyNullishAction(index, rows, {
                    type: `put`,
                    key: `null1`,
                    value: null,
                  }),
                )
                clean(() =>
                  applyNullishAction(index, rows, {
                    type: `put`,
                    key: `undef1`,
                    value: undefined,
                  }),
                )
                const lookup = index.lookup.bind(index)
                const united = vi
                  .spyOn(index, `lookup`)
                  .mockImplementation((op, value) =>
                    op === `eq` && value === undefined
                      ? new Set([`null1`, `undef1`])
                      : lookup(op, value),
                  )
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () => expectNullishMembership(index, rows),
                    ),
                  )
                  expect(united).toHaveBeenCalledWith(`eq`, undefined)
                } finally {
                  united.mockRestore()
                }

                rejectAt(
                  `calibration: rejects lookup dispatch that unites nullish buckets`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects an exact lookup that loses one undefined owner`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`status`]))
                const rows = new Map<string, string | undefined>([
                  [`a`, `active`],
                  [`b`, undefined],
                  [`c`, `inactive`],
                  [`d`, undefined],
                ])
                for (const [key, status] of rows) index.add(key, { status })
                const lookup = index.equalityLookup.bind(index)
                const truncated = vi
                  .spyOn(index, `equalityLookup`)
                  .mockImplementation((value) =>
                    value === undefined ? new Set([`b`]) : lookup(value),
                  )
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () =>
                        expectExactMembership(
                          index,
                          rows,
                          [undefined],
                          [[undefined]],
                        ),
                    ),
                  )
                  expect(truncated).toHaveBeenCalledWith(undefined)
                } finally {
                  truncated.mockRestore()
                }

                rejectAt(
                  `calibration: rejects an exact lookup that loses one undefined owner`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects an IN lookup that drops an undefined operand`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>()
                clean(() =>
                  applyNullishAction(index, rows, {
                    type: `put`,
                    key: `undef`,
                    value: undefined,
                  }),
                )
                clean(() =>
                  applyNullishAction(index, rows, {
                    type: `put`,
                    key: `one`,
                    value: 1,
                  }),
                )
                const lookup = index.inArrayLookup.bind(index)
                const dropped = vi
                  .spyOn(index, `inArrayLookup`)
                  .mockImplementation((values) =>
                    values.length === 2 &&
                    values[0] === 1 &&
                    values[1] === undefined
                      ? new Set([`one`])
                      : lookup(values),
                  )
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () => expectNullishMembership(index, rows),
                    ),
                  )
                  expect(dropped).toHaveBeenCalledWith([1, undefined])
                } finally {
                  dropped.mockRestore()
                }

                rejectAt(
                  `calibration: rejects an IN lookup that drops an undefined operand`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects an IN lookup that loses a same-value owner`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>()
                clean(() =>
                  applyNullishAction(index, rows, {
                    type: `put`,
                    key: `undef1`,
                    value: undefined,
                  }),
                )
                clean(() =>
                  applyNullishAction(index, rows, {
                    type: `put`,
                    key: `undef2`,
                    value: undefined,
                  }),
                )
                const lookup = index.inArrayLookup.bind(index)
                const truncated = vi
                  .spyOn(index, `inArrayLookup`)
                  .mockImplementation((values) =>
                    values.length === 1 && values[0] === undefined
                      ? new Set([`undef1`])
                      : lookup(values),
                  )
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () => expectNullishMembership(index, rows),
                    ),
                  )
                  expect(truncated).toHaveBeenCalledWith([undefined])
                } finally {
                  truncated.mockRestore()
                }

                rejectAt(
                  `calibration: rejects an IN lookup that loses a same-value owner`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects IN dispatch that returns only its first value group`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>()
                clean(() =>
                  applyNullishAction(index, rows, {
                    type: `put`,
                    key: `undef`,
                    value: undefined,
                  }),
                )
                clean(() =>
                  applyNullishAction(index, rows, {
                    type: `put`,
                    key: `one`,
                    value: 1,
                  }),
                )
                const lookup = index.lookup.bind(index)
                const firstOnly = vi
                  .spyOn(index, `lookup`)
                  .mockImplementation((op, value) =>
                    op === `in` &&
                    Array.isArray(value) &&
                    value.length === 2 &&
                    value[0] === undefined &&
                    value[1] === 1
                      ? new Set([`undef`])
                      : lookup(op, value),
                  )
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () => expectNullishMembership(index, rows),
                    ),
                  )
                  expect(firstOnly).toHaveBeenCalledWith(`in`, [undefined, 1])
                } finally {
                  firstOnly.mockRestore()
                }

                rejectAt(
                  `calibration: rejects IN dispatch that returns only its first value group`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects an endpoint read that drops the undefined owner`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>([
                  [`a`, undefined],
                  [`b`, 1],
                  [`c`, 2],
                ])
                for (const [key, value] of rows) index.add(key, { value })
                const dropped = vi
                  .spyOn(index, `takeFromStart`)
                  .mockImplementation(() => [`b`, `c`])
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () => expectNullishOrderedReads(index, rows),
                    ),
                  )
                  expect(dropped).toHaveBeenCalled()
                } finally {
                  dropped.mockRestore()
                }

                rejectAt(
                  `calibration: rejects an endpoint read that drops the undefined owner`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects a cursor that repeats the last undefined owner`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>([
                  [`undef1`, undefined],
                  [`undef2`, undefined],
                  [`undef3`, undefined],
                  [`one`, 1],
                  [`two`, 2],
                ])
                for (const [key, value] of rows) index.add(key, { value })
                const take = index.take.bind(index)
                const repeated = vi
                  .spyOn(index, `take`)
                  .mockImplementation((n, from, filter) =>
                    n === 10 && from === undefined
                      ? [`undef3`, `one`, `two`]
                      : take(n, from, filter),
                  )
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () => expectNullishOrderedReads(index, rows),
                    ),
                  )
                  expect(repeated).toHaveBeenCalledWith(10, undefined)
                } finally {
                  repeated.mockRestore()
                }

                rejectAt(
                  `calibration: rejects a cursor that repeats the last undefined owner`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects a forward range that drops an explicit undefined lower bound`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>([
                  [`undef`, undefined],
                  [`one`, 1],
                  [`two`, 2],
                  [`three`, 3],
                ])
                for (const [key, value] of rows) index.add(key, { value })
                const rangeQuery = index.rangeQuery.bind(index)
                const dropped = vi
                  .spyOn(index, `rangeQuery`)
                  .mockImplementation((options) =>
                    `from` in options &&
                    options.from === undefined &&
                    options.to === 2 &&
                    options.fromInclusive === true
                      ? new Set([`one`, `two`])
                      : rangeQuery(options),
                  )
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () => expectNullishOrderedReads(index, rows),
                    ),
                  )
                  expect(dropped).toHaveBeenCalledWith({
                    from: undefined,
                    fromInclusive: true,
                    to: 2,
                    toInclusive: true,
                  })
                } finally {
                  dropped.mockRestore()
                }

                rejectAt(
                  `calibration: rejects a forward range that drops an explicit undefined lower bound`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects a double undefined range that loses one owner`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>([
                  [`a`, undefined],
                  [`b`, undefined],
                  [`c`, 1],
                ])
                for (const [key, value] of rows) index.add(key, { value })
                const rangeQuery = index.rangeQuery.bind(index)
                const truncated = vi
                  .spyOn(index, `rangeQuery`)
                  .mockImplementation((options) =>
                    `from` in options &&
                    options.from === undefined &&
                    `to` in options &&
                    options.to === undefined
                      ? new Set([`a`])
                      : rangeQuery(options),
                  )
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () => expectNullishOrderedReads(index, rows),
                    ),
                  )
                  expect(truncated).toHaveBeenCalledWith({
                    from: undefined,
                    fromInclusive: true,
                    to: undefined,
                    toInclusive: true,
                  })
                } finally {
                  truncated.mockRestore()
                }

                rejectAt(
                  `calibration: rejects a double undefined range that loses one owner`,
                  rejections[0]!,
                )
              },
            ),
        },
        {
          name: `rejects a null bound that drops its undefined peer`,
          law: `index-update.nullish-membership`,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `index-update.nullish-membership`,
              plan,
              observe,
              () => {
                const rejections: Array<Error> = []
                const index = new IndexType(1, new PropRef([`value`]))
                const rows = new Map<string, NullishIndexValue>([
                  [`a`, undefined],
                  [`b`, null],
                  [`c`, 1],
                ])
                for (const [key, value] of rows) index.add(key, { value })
                const rangeQuery = index.rangeQuery.bind(index)
                const exactOnly = vi
                  .spyOn(index, `rangeQuery`)
                  .mockImplementation((options) =>
                    `from` in options &&
                    options.from === null &&
                    `to` in options &&
                    options.to === null
                      ? new Set([`b`])
                      : rangeQuery(options),
                  )
                try {
                  rejections.push(
                    rejection(
                      (error) => /expected/.test(error.message),
                      () => expectNullishOrderedReads(index, rows),
                    ),
                  )
                  expect(exactOnly).toHaveBeenCalledWith({
                    from: null,
                    fromInclusive: true,
                    to: null,
                    toInclusive: true,
                  })
                } finally {
                  exactOnly.mockRestore()
                }

                rejectAt(
                  `calibration: rejects a null bound that drops its undefined peer`,
                  rejections[0]!,
                )
              },
            ),
        },
      ],
    })

    // The fixed nullish histories. Each starts from an empty index and applies
    // its direct actions through the shared nullish helper, which compares the
    // index with the source Map after every action.
    const runNullishFixed = (actions: ReadonlyArray<NullishIndexAction>) => {
      const index = new IndexType(1, new PropRef([`value`]))
      const rows = new Map<string, NullishIndexValue>()
      for (const action of actions) applyNullishAction(index, rows, action)
    }
    oracleProperty({
      id: `index-update.nullish-fixed`,
      law: {
        statement: `Null and undefined preserve exact membership and ordered-read semantics after each direct index action.`,
        authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
        limits: `The named fixed nullish histories: single-key transitions, coexisting buckets, IN lists, endpoint and cursor reads, removal, lower bounds and builds.`,
      },
      owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
      histories: [
        {
          label: `keeps membership after undefined to null`,
          actions: [
            { type: `put`, key: `a`, value: undefined },
            { type: `put`, key: `a`, value: null },
          ],
        },
        {
          label: `keeps membership after null to undefined`,
          actions: [
            { type: `put`, key: `a`, value: null },
            { type: `put`, key: `a`, value: undefined },
          ],
        },
        {
          label: `keeps membership after defined to undefined`,
          actions: [
            { type: `put`, key: `a`, value: 1 },
            { type: `put`, key: `a`, value: undefined },
          ],
        },
        {
          label: `keeps membership after undefined to defined`,
          actions: [
            { type: `put`, key: `a`, value: undefined },
            { type: `put`, key: `a`, value: 1 },
          ],
        },
        {
          label: `keeps membership after undefined to undefined`,
          actions: [
            { type: `put`, key: `a`, value: undefined },
            { type: `put`, key: `a`, value: undefined },
          ],
        },
        {
          label: `keeps coexisting null and undefined buckets distinct`,
          actions: [
            { type: `put`, key: `null1`, value: null },
            { type: `put`, key: `undef1`, value: undefined },
            { type: `put`, key: `num1`, value: 1 },
          ],
        },
        {
          label: `returns no undefined key from a nonempty all-defined index`,
          actions: [
            { type: `put`, key: `a`, value: 1 },
            { type: `put`, key: `b`, value: 2 },
          ],
        },
        {
          label: `unites undefined and defined IN members without distractors`,
          actions: [
            { type: `put`, key: `undef`, value: undefined },
            { type: `put`, key: `one`, value: 1 },
            { type: `put`, key: `two`, value: 2 },
            { type: `put`, key: `three`, value: 3 },
          ],
        },
        {
          label: `returns every undefined owner from a singleton IN list`,
          actions: [
            { type: `put`, key: `undef1`, value: undefined },
            { type: `put`, key: `undef2`, value: undefined },
            { type: `put`, key: `one`, value: 1 },
          ],
        },
        {
          label: `distinguishes endpoint reads from explicit undefined cursors`,
          actions: [
            { type: `put`, key: `a`, value: undefined },
            { type: `put`, key: `b`, value: 1 },
            { type: `put`, key: `c`, value: 2 },
          ],
        },
        {
          label: `traverses every undefined owner before continuing to numbers`,
          actions: [
            { type: `put`, key: `undef1`, value: undefined },
            { type: `put`, key: `undef2`, value: undefined },
            { type: `put`, key: `undef3`, value: undefined },
            { type: `put`, key: `one`, value: 1 },
            { type: `put`, key: `two`, value: 2 },
          ],
        },
        {
          label: `retains the second undefined owner after removing the first`,
          actions: [
            { type: `put`, key: `a`, value: undefined },
            { type: `put`, key: `b`, value: undefined },
            { type: `delete`, key: `a` },
          ],
        },
        {
          label: `distinguishes explicit and omitted undefined lower bounds`,
          actions: [
            { type: `put`, key: `undef`, value: undefined },
            { type: `put`, key: `one`, value: 1 },
            { type: `put`, key: `two`, value: 2 },
            { type: `put`, key: `three`, value: 3 },
          ],
        },
        {
          label: `includes both undefined owners within double undefined bounds`,
          actions: [
            { type: `put`, key: `a`, value: undefined },
            { type: `put`, key: `b`, value: undefined },
            { type: `put`, key: `c`, value: 1 },
          ],
        },
        {
          label: `build preserves nulls-first ordered reads and ranges`,
          // A second build changes insertion order; the model still predicts the
          // same returned key order and complete upper-bound results.
          actions: [
            {
              type: `build`,
              entries: [
                [`undefined`, undefined],
                [`one`, 1],
              ],
            },
            {
              type: `build`,
              entries: [
                [`one`, 1],
                [`undefined`, undefined],
              ],
            },
            { type: `put`, key: `two`, value: 2 },
            {
              type: `build`,
              entries: [
                [`undef2`, undefined],
                [`null`, null],
                [`undef1`, undefined],
                [`one`, 1],
              ],
            },
          ],
        },
      ] satisfies Array<{ label: string; actions: Array<NullishIndexAction> }>,
      label: ({ label }) => label,
      resolve: ({ actions }) => ({ actions }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `index-update.nullish-fixed`,
          plan,
          observe,
          () => runNullishFixed(plan.actions),
        ),
      check: forwardAssertionJudgment,
    })

    const runUndefinedStringOwners = () => {
      const index = new IndexType(1, new PropRef([`status`]))
      const rows = new Map<string, string | undefined>()
      const exactProbes = [undefined, `active`, `inactive`]
      const inProbes = [[undefined], [undefined, `active`]]
      for (const [key, value] of [
        [`a`, `active`],
        [`b`, undefined],
        [`c`, `inactive`],
        [`d`, undefined],
      ] as const) {
        index.add(key, { status: value })
        rows.set(key, value)
        expectExactMembership(index, rows, exactProbes, inProbes)
      }
    }
    oracleProperty({
      id: `index-update.nullish-string-owners`,
      law: {
        statement: `Exact and IN lookups find every undefined owner beside distinct string values after each add.`,
        authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
        limits: `One fixed history of four string-or-undefined status rows with exact and IN probes.`,
      },
      owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
      histories: [`finds every undefined owner beside distinct string values`],
      label: (name) => name,
      resolve: (name) => ({ name }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `index-update.nullish-string-owners`,
          plan,
          observe,
          runUndefinedStringOwners,
        ),
      check: forwardAssertionJudgment,
    })
  },
)

/**
 * Refinement check for one operation under the invalid-comparator law. The
 * recorder counts invalid comparator results made while `run` executes. The
 * operation must throw a comparator TypeError exactly when that count is
 * nonzero. Returns whether the operation crashed.
 */
function expectComparatorStepRefines(
  recorder: { invalidResults: number },
  run: () => unknown,
): boolean {
  recorder.invalidResults = 0
  let error: unknown
  try {
    run()
  } catch (caught) {
    error = caught
  }
  if (recorder.invalidResults === 0) {
    expect(error).toBeUndefined()
    return false
  }
  expect(error).toBeInstanceOf(TypeError)
  expect((error as Error).message).toMatch(/comparator/)
  return true
}

describe.each(indexTypes)(
  `%s invalid comparator results`,
  (_name, IndexType) => {
    const comparators: Array<{
      name: string
      compare: (left: any, right: any) => unknown
      // Whether the comparator orders numbers, so the numeric model can
      // observe the index after a rejected write.
      ordersNumbers: boolean
    }> = [
      {
        name: `subtraction`,
        compare: (left, right) => left - right,
        ordersNumbers: true,
      },
      {
        name: `boolean`,
        compare: (left, right) => left > right,
        ordersNumbers: false,
      },
      {
        name: `signed infinity`,
        compare: (left, right) =>
          left === right ? 0 : left < right ? -Infinity : Infinity,
        ordersNumbers: true,
      },
    ]
    const probes: Array<{
      name: string
      run: (index: BaseIndex<string>, size: number) => unknown
      atomic?: true
    }> = [
      {
        name: `add`,
        run: (index) => index.add(`ann`, { value: `ann` }),
        atomic: true,
      },
      {
        name: `update`,
        run: (index) => index.update(`0`, { value: 0 }, { value: `ann` }),
      },
      { name: `gt`, run: (index) => index.lookup(`gt`, `ann`) },
      { name: `lte`, run: (index) => index.lookup(`lte`, `ann`) },
      { name: `take`, run: (index) => index.take(3, `ann`) },
      { name: `takeReversed`, run: (index) => index.takeReversed(3, `ann`) },
      {
        name: `build`,
        run: (index, size) =>
          index.build([
            ...Array.from({ length: size }, (_, value): [string, object] => [
              String(value),
              { value },
            ]),
            [`ann`, { value: `ann` }],
          ]),
      },
    ]
    function createRecordedIndex(compare: (left: any, right: any) => unknown) {
      const recorder = { invalidResults: 0 }
      const index = new IndexType(1, new PropRef([`value`]), undefined, {
        compareFn: (left, right) => {
          const result = compare(left, right)
          if (typeof result !== `number` || Number.isNaN(result))
            recorder.invalidResults++
          return result as number
        },
      })
      const step = (run: () => unknown): boolean =>
        expectComparatorStepRefines(recorder, run)
      return { index, step }
    }
    describe.each(comparators)(
      `$name comparator`,
      ({ compare, ordersNumbers }) => {
        describe.each(probes)(`$name`, ({ run, atomic }) => {
          const runInvalidComparator = (size: number) => {
            const { index, step } = createRecordedIndex(compare)
            const rows = new Map<string, IndexValue>()
            for (let value = 0; value < size; value++) {
              if (step(() => index.add(String(value), { value }))) return
              rows.set(String(value), value)
            }
            if (step(() => run(index, size)) && atomic && ordersNumbers)
              expectIndexMatchesModel(index, rows)
          }
          oracleProperty({
            id: `index-update.invalid-comparator`,
            work: { ratio: 1 },
            law: {
              statement: `An index operation throws a comparator TypeError exactly when its comparator returned an invalid result, and an atomic rejected write leaves the numeric model intact.`,
              authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
              limits: `Three comparators by seven probes, after 0, 1, 4, 5, 32, 33 and 65 accepted rows.`,
            },
            owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
            histories: [0, 1, 4, 5, 32, 33, 65],
            label: (size) =>
              `throws exactly when it receives an invalid result after ${size} rows`,
            resolve: (size) => ({ size }),
            model: recordedAssertionJudgment,
            driver: (plan, observe) =>
              recordAssertionJudgment(
                `index-update.invalid-comparator`,
                plan,
                observe,
                () => runInvalidComparator(plan.size),
              ),
            check: forwardAssertionJudgment,
          })
        })
      },
    )
    const runRejectedComparatorWrite = (name: string) => {
      if (name === `crashes at the second write of the reported string rows`) {
        const { index, step } = createRecordedIndex(
          (left, right) => left - right,
        )
        expect(step(() => index.add(`1`, { value: `ann` }))).toBe(false)
        expect(step(() => index.add(`2`, { value: `bob` }))).toBe(true)
      } else if (name === `a rejected remove leaves its row indexed`) {
        const { index, step } = createRecordedIndex(
          (left, right) => left - right,
        )
        expect(step(() => index.add(`x`, { value: `x` }))).toBe(false)
        expect(step(() => index.remove(`x`, { value: `x` }))).toBe(true)
        expect(index.keyCount).toBe(1)
        expect(index.lookup(`eq`, `x`)).toEqual(new Set([`x`]))
      } else if (name === `a rejected remove preserves other exact values`) {
        const { index, step } = createRecordedIndex((left, right) =>
          left === `x` && right === `x`
            ? NaN
            : String(left).localeCompare(String(right)),
        )
        for (const value of [`a`, `x`, `z`]) {
          expect(step(() => index.add(value, { value }))).toBe(false)
        }
        expect(step(() => index.remove(`x`, { value: `x` }))).toBe(true)
        expect(index.keyCount).toBe(3)
        for (const value of [`a`, `x`, `z`]) {
          expect(index.lookup(`eq`, value)).toEqual(new Set([value]))
        }
      } else throw new Error(`unknown rejected comparator history: ${name}`)
    }
    oracleProperty({
      id: `index-update.rejected-comparator-writes`,
      law: {
        statement: `A write that receives an invalid comparator result throws, and a rejected remove leaves its row and the other exact values indexed.`,
        authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
        limits: `Three fixed string-row histories: the second write of the reported rows, and a rejected remove with and without peers.`,
      },
      owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
      histories: [
        `crashes at the second write of the reported string rows`,
        `a rejected remove leaves its row indexed`,
        `a rejected remove preserves other exact values`,
      ],
      label: (name) => name,
      resolve: (name) => ({ name }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `index-update.rejected-comparator-writes`,
          plan,
          observe,
          () => runRejectedComparatorWrite(plan.name),
        ),
      check: forwardAssertionJudgment,
    })
  },
)

/**
 * Collection boundary for the invalid-comparator law.
 *
 * The Collection writes its rows before it updates indexes and publishes
 * change events. An index throw in between would leave rows that subscribers
 * were never told about while the collection stays usable. That is partial
 * success, which `AGENTS.md` forbids. The collection crashes instead: after
 * the throwing write, its status is `error` and the next mutation throws
 * `CollectionInErrorStateError`.
 *
 * Model: until a write throws, the subscriber's accumulated keys equal the
 * collection's keys and the collection is ready.
 *
 * Grammar: index type x write path (optimistic insert, sync commit). Rows use
 * string names with a subtracting comparator. The first row compares nothing;
 * the second is the first invalid comparison.
 */
/**
 * Subscriber law at the Collection boundary: until a write throws, the keys
 * accumulated from published change events equal the Collection's live keys.
 */
function expectPublishedKeysMatchCollection(
  published: ReadonlySet<number>,
  collection: { keys: () => IterableIterator<number> },
): void {
  expect(published).toEqual(new Set(collection.keys()))
}

describe.each([
  [`BasicIndex`, BasicIndex],
  [`BTreeIndex`, BTreeIndex],
] as const)(
  `%s invalid comparator at the Collection boundary`,
  (_name, IndexType) => {
    type Row = { id: number; name: string }
    const writePaths: Array<{
      name: string
      write: (
        collection: ReturnType<typeof createNamedCollection>[`collection`],
        sync: () => SyncApi,
        row: Row,
      ) => void
    }> = [
      {
        name: `optimistic insert`,
        write: (collection, _sync, row) => collection.insert(row),
      },
      {
        name: `sync commit`,
        write: (_collection, sync, row) => {
          const api = sync()
          api.begin()
          api.write({ type: `insert`, value: row })
          api.commit()
        },
      },
    ]
    type SyncApi = {
      begin: () => void
      write: (message: { type: `insert`; value: Row }) => void
      commit: () => void
    }

    function createNamedCollection() {
      let syncApi: SyncApi | undefined
      const collection = createCollection<Row, number>({
        id: `invalid-comparator-boundary-${IndexType.name}`,
        getKey: (row) => row.id,
        startSync: true,
        sync: {
          sync: (api) => {
            syncApi = api as unknown as SyncApi
            api.markReady()
          },
        },
        onInsert: async () => {},
      })
      collection.createIndex((row) => row.name, {
        indexType: IndexType,
        options: { compareFn: (left: any, right: any) => left - right },
      })
      return { collection, sync: () => syncApi! }
    }

    const runCollectionBoundary = async ({
      write,
    }: (typeof writePaths)[number]) => {
      const { collection, sync } = createNamedCollection()
      await withCollectionCleanup(collection, () => {
        const published = new Set<number>()
        collection.subscribeChanges((changes) => {
          for (const change of changes)
            if (change.type === `delete`) published.delete(change.key)
            else published.add(change.key)
        })

        write(collection, sync, { id: 1, name: `ann` })
        expect(collection.status).toBe(`ready`)
        expectPublishedKeysMatchCollection(published, collection)

        expect(() => write(collection, sync, { id: 2, name: `bob` })).toThrow(
          TypeError,
        )
        expect(collection.status).toBe(`crashed`)
        expect(() => collection.insert({ id: 3, name: `cy` })).toThrow(
          CollectionInErrorStateError,
        )
      })
    }
    oracleProperty({
      id: `index-update.collection-boundary`,
      law: {
        statement: `An index throw during a Collection write crashes the Collection instead of publishing partial success: published keys equal live keys until the throw, then the status is crashed and the next mutation throws.`,
        authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
        limits: `BasicIndex and BTreeIndex with a subtracting comparator over string names, through an optimistic insert and a sync commit.`,
      },
      owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
      histories: writePaths.map(({ name }) => name),
      label: (name) =>
        `${name} crashes the collection instead of publishing partial success`,
      resolve: (name) => ({
        path: writePaths.find((candidate) => candidate.name === name)!,
      }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `index-update.collection-boundary`,
          plan,
          observe,
          () => runCollectionBoundary(plan.path),
        ),
      check: forwardAssertionJudgment,
    })
  },
)

/**
 * The exposed authoritative base contains applied rows (Collection.base and
 * glossary). A queued source write that cannot install its index never applies.
 * The Collection crashes with the index failure, retains the prior base at both
 * failure callbacks, and rejects the applied receipt with the same cause. The
 * acceptance receipt had already fulfilled while the write was held.
 */

oracleProperty({
  id: 'index-update.prepared-order-branch',
  work: { ratio: 1 },
  law: {
    statement: preparedOrderLaw,
    authority:
      'IndexInterface ordered reads and ARCHITECTURE.md, Coherent publication and private index preparation.',
    limits:
      'BasicIndex direct preparation of one numeric insert or replacement. A comparator can remove a suffix from the retained index once. A stale plan is discarded and retried.',
  },
  owns: ['src/indexes/basic-index.ts'],
  histories: {
    arbitrary: preparedOrderArbitrary,
    fixedSeeds: [20261130],
    runs: 12,
    states: preparedOrderCases,
    constructed: preparedOrderCases.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: (history: PreparedOrderHistory) => ({ ...history, scenario }),
    })),
  },
  model: modelPreparedOrder,
  driver: drivePreparedOrder,
  reached: ({ scenario }, trace) =>
    reachedPreparedIndex(scenario, 'prepared order comparison', trace),
  check: (_history, trace, expected) =>
    checkPreparedIndex(
      preparedOrderLaw,
      'prepared index plan and installed index',
      trace,
      expected,
    ),
})

oracleProperty({
  id: 'index-update.prepared-comparator',
  law: {
    statement: preparedComparatorLaw,
    authority:
      'Collection.createIndex, IndexInterface ordered reads and comparison compatibility, and CompareOptions as final resolved options.',
    limits:
      'Both built-ins register on an ordinary source Collection. Histories replace authored options, retire their accessor, or mutate direction or a locale option. Custom string order crosses both directions, both null positions and comparison function identity. Both registered indexes are compared through a two-row sync write.',
  },
  owns: ['src/indexes/base-index.ts'],
  histories: {
    arbitrary: preparedComparatorArbitrary,
    fixedSeeds: [20261130],
    runs: 12,
    states: preparedComparatorCases.map(({ name }) => name),
    constructed: preparedComparatorCases.map((scenario) => ({
      name: scenario.name,
      enters: [scenario.name],
      build: (history: PreparedComparatorHistory) => ({ ...history, scenario }),
    })),
  },
  calibrations: [
    {
      name: 'rejects a distinct custom comparator advertised as compatible',
      law: preparedComparatorLaw,
      history: {
        constructed: 'BasicIndex: custom string order asc, nulls first',
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'ordered index reads after prepared application'
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  differentComparatorMatches: true,
                },
              }
            : entry,
        ),
    },
  ],
  model: modelPreparedComparator,
  driver: drivePreparedComparator,
  reached: ({ scenario }, trace) =>
    reachedPreparedIndex(
      scenario.name,
      'registered index options changed',
      trace,
    ),
  check: (_history, trace, expected) =>
    checkPreparedIndex(
      preparedComparatorLaw,
      'ordered index reads after prepared application',
      trace,
      expected,
    ),
})

// Cold registration has no retention clock or subscriber. The existing
// relative site-work law judges a mutant against the same unmodified history.
oracleProperty({
  id: 'index-update.cold-comparison-registration',
  law: {
    statement: registrationComparisonLaw,
    authority:
      'Collection.createIndex and the lexical and locale modes in StringCollationConfig. Relative site work follows the maintainer decision on 2026-11-12.',
    limits:
      'Cold registration on both built-ins, native lexical and numeric locale string order, and one null. The history compares deterministic site work, rather than elapsed time.',
  },
  owns: ['src/indexes/base-index.ts#snapshotCompareOptions'],
  work: { ratio: 1 },
  histories: {
    arbitrary: registrationComparisonArbitrary,
    fixedSeeds: [20261130],
    runs: 12,
    states: registrationComparisonCases.map(({ name }) => name),
    constructed: registrationComparisonCases.map((scenario) => ({
      name: scenario.name,
      enters: [scenario.name],
      build: (history: RegistrationComparisonHistory) => ({
        ...history,
        scenario,
      }),
    })),
  },
  model: modelRegistrationComparison,
  driver: driveRegistrationComparison,
  reached: ({ scenario }, trace) =>
    reachedPreparedIndex(
      scenario.name,
      'cold comparison registration reached',
      trace,
    ),
  check: (_history, trace, expected) =>
    checkPreparedIndex(
      registrationComparisonLaw,
      'cold registered comparison',
      trace,
      expected,
    ),
})

// Independent comparator writes share one row-table law across add, update,
// remove and build. First and last cuts preserve the earlier update controls
// and force the later search cut that an insertion-only first cut misses.
oracleProperty({
  id: `index-update.reentrant-comparator`,
  work: { ratio: 1 },
  law: {
    statement: indexReentryLaw,
    authority: `IndexInterface derived-multimap and ordered-read contracts, and coherent publication's independent-write rule.`,
    limits: `Both built-ins, 2 to 8 authored rows, stable authored numeric comparison, disjoint finite nested add/remove/update, repeated same-domain equivalent Date/signed-zero/Binary/Temporal.Instant updates and Date-to-number controls. Every cut precedes a comparison actually made by a nonreentrant run. Complete forward/reverse reads, exact membership and count are compared after the outer operation and a continuation write.`,
  },
  owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
  histories: {
    arbitrary: indexReentryArbitrary,
    fixedSeeds: [20261125],
    runs: 16,
    states: indexReentryStates,
    constructed: indexReentryConstructed,
    fixed: indexReentryFixed,
  },
  model: modelIndexReentry,
  driver: driveIndexReentry,
  reached: reachedIndexReentry,
  check: checkIndexReentry,
  calibrations: [
    {
      name: `rejects a generated construction missing its named comparison cut`,
      law: indexReentryLaw,
      history: { constructed: indexReentryConstructed[0]!.name },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== 'nested index write'),
    },
  ],
})

// Prepare one point write in a retained comparator group with at least two
// exact buckets. Both built-in indexes owe the same retained reads and bounded
// membership work when the write leaves the ordered groups in place.
// Count yielded keys only during the write. These native iterator hooks see
// copies of either a group map or an exact-membership set. Input construction
// and the deliberately exhaustive order and membership reads stay outside.
function observePointWrite<T>(
  target: number,
  width: number,
  write: () => T,
): { result: T; unrelatedReads: number } {
  let unrelatedReads = 0
  const observeIterator = <TIterator extends Iterator<unknown>>(
    iterator: TIterator,
  ) => {
    const next = iterator.next.bind(iterator)
    iterator.next = () => {
      const result = next()
      if (!result.done) {
        const key = Array.isArray(result.value) ? result.value[0] : result.value
        if (
          typeof key === `number` &&
          key >= 1000 &&
          key < 1000 + width &&
          key !== target
        )
          unrelatedReads++
      }
      return result
    }
    return iterator
  }
  const mapIterator = Map.prototype[Symbol.iterator]
  const mapEntries = Map.prototype.entries
  const mapKeys = Map.prototype.keys
  const setIterator = Set.prototype[Symbol.iterator]
  const setValues = Set.prototype.values
  const watches = [
    vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (
      this: Map<unknown, unknown>,
    ) {
      return observeIterator(mapIterator.call(this))
    }),
    vi.spyOn(Map.prototype, `entries`).mockImplementation(function (
      this: Map<unknown, unknown>,
    ) {
      return observeIterator(mapEntries.call(this))
    }),
    vi.spyOn(Map.prototype, `keys`).mockImplementation(function (
      this: Map<unknown, unknown>,
    ) {
      return observeIterator(mapKeys.call(this))
    }),
    vi.spyOn(Set.prototype, Symbol.iterator).mockImplementation(function (
      this: Set<unknown>,
    ) {
      return observeIterator(setIterator.call(this))
    }),
    vi.spyOn(Set.prototype, `values`).mockImplementation(function (
      this: Set<unknown>,
    ) {
      return observeIterator(setValues.call(this))
    }),
  ]
  try {
    return { result: write(), unrelatedReads }
  } finally {
    for (const watch of watches) watch.mockRestore()
  }
}

const pointWriteLaw = `A prepared index refines its authored rows and preserves the installed rows until installation. Point-write membership work stays bounded by the native write control.`

oracleProperty({
  id: `index-update.prepared-point-write`,
  work: { ratio: 1 },
  law: {
    statement: pointWriteLaw,
    authority: `ARCHITECTURE.md, Coherent publication, governs retained reads. The BasicIndex and BTreeIndex point-write paths for existing groups establish the control for membership work.`,
    limits: `One measured BasicIndex or BTreeIndex point write with 16 to 96 members in one comparator-equal group and two other groups, plus unmeasured private group retirement/reuse histories. Private and retained handles are read after each private action, retained snapshots are read in preparation comparators, and installation may occur after the first point action, representative retirement (including reuse before peer retirement), complete group drain or the complete sequence. Continuation is direct or separately prepared. Counts yielded unrelated keys from observed native iterators during measured preparation and installation. This structural check does not bound elapsed time or arbitrary custom-index work.`,
  },
  owns: [
    `src/indexes/basic-index.ts`,
    `src/indexes/btree-index.ts`,
    `src/utils/set-draft.ts`,
    `src/utils/map-draft.ts`,
  ],
  histories: {
    arbitrary: pointWriteArbitrary,
    fixedSeeds: [20261125],
    runs: 12,
    states: [
      ...pointWriteCases.map(({ name }) => name),
      ...['BasicIndex', 'BTreeIndex'].flatMap((index) =>
        ['single', 'mixed'].map(
          (shape) => `${index}: private ${shape} exact group`,
        ),
      ),
      ...['BasicIndex', 'BTreeIndex'].flatMap((index) =>
        ['point', 'representative', 'drained'].map(
          (cut) => `${index}: publish after ${cut} with prepared continuation`,
        ),
      ),
      ...['BasicIndex', 'BTreeIndex'].map(
        (index) =>
          `${index}: installed representative reuse before peer retirement`,
      ),
      ...['BasicIndex', 'BTreeIndex'].map(
        (index) => `${index}: retained snapshot in preparation comparator`,
      ),
      ...['BasicIndex', 'BTreeIndex'].map(
        (index) => `${index}: NaN representative key`,
      ),
    ],
    constructed: [
      ...pointWriteCases.flatMap((scenario) =>
        [false, true].map((singleExact) => ({
          name: `${scenario.name}: ${singleExact ? 'single' : 'mixed'} exact group`,
          enters: [
            scenario.name,
            `${scenario.index}: private ${singleExact ? 'single' : 'mixed'} exact group`,
          ],
          build: (history: PointWriteHistory) => ({
            ...history,
            scenario,
            singleExact,
          }),
        })),
      ),
      ...(['BasicIndex', 'BTreeIndex'] as const).flatMap((index) =>
        (['point', 'representative', 'drained'] as const).map(
          (installation) => ({
            name: `${index}: publish after ${installation} with prepared continuation`,
            enters: [
              `${index}: publish after ${installation} with prepared continuation`,
            ],
            build: (history: PointWriteHistory): PointWriteHistory => ({
              ...history,
              scenario: pointWriteCases.find(
                (candidate) =>
                  candidate.index === index &&
                  candidate.position === 'representative' &&
                  candidate.change === 'same group',
              )!,
              installation,
              prepareContinuation: true,
            }),
          }),
        ),
      ),
      ...(['BasicIndex', 'BTreeIndex'] as const).map((index) => ({
        name: `${index}: installed representative reuse before peer retirement`,
        enters: [
          `${index}: installed representative reuse before peer retirement`,
        ],
        build: (history: PointWriteHistory): PointWriteHistory => ({
          ...history,
          scenario: pointWriteCases.find(
            (candidate) =>
              candidate.index === index &&
              candidate.position === 'representative' &&
              candidate.change === 'same exact value',
          )!,
          installation: 'representative reuse',
          prepareContinuation: false,
        }),
      })),
      ...(['BasicIndex', 'BTreeIndex'] as const).map((index) => ({
        name: `${index}: retained snapshot in preparation comparator`,
        enters: [`${index}: retained snapshot in preparation comparator`],
        build: (history: PointWriteHistory): PointWriteHistory => ({
          ...history,
          scenario: pointWriteCases.find(
            (candidate) =>
              candidate.index === index &&
              candidate.position === 'representative' &&
              candidate.change === 'same group',
          )!,
          installation: 'complete',
          prepareContinuation: false,
        }),
      })),
      ...(['BasicIndex', 'BTreeIndex'] as const).map((index) => ({
        name: `${index}: NaN representative key`,
        enters: [`${index}: NaN representative key`],
        build: (history: PointWriteHistory): PointWriteHistory => ({
          ...history,
          scenario: pointWriteCases.find(
            (candidate) =>
              candidate.index === index &&
              candidate.position === 'representative' &&
              candidate.change === 'same exact value',
          )!,
          width: history.width - (history.width % 2),
          laterOffset: 0,
          singleExact: false,
          keyKind: 'NaN',
          installation: 'representative',
          prepareContinuation: true,
        }),
      })),
    ],
  },
  model: (history) => {
    const { rows, target, nextValue } = pointWriteRows(history)
    // A flat row table computes the exact buckets and sorts by the declared
    // comparator position then key, independent of either index's storage.
    const snapshot = modelPreparedPointRows
    return {
      before: snapshot(rows),
      after: snapshot(
        rows.map((row) =>
          row.key === target.key ? { ...row, value: nextValue } : row,
        ),
      ),
    }
  },
  driver: (history, observe) => {
    try {
      const { rows, target, nextValue } = pointWriteRows(history)
      const createIndex = () => {
        const Index =
          history.scenario.index === `BasicIndex` ? BasicIndex : BTreeIndex
        const index = new Index<number>(1, new PropRef([`value`]), undefined, {
          compareFn: (left: number, right: number) =>
            Math.floor(left / 10) - Math.floor(right / 10),
        })
        index.build(rows.map((row) => [row.key, row]))
        return index
      }
      const retained = createIndex()
      const native = createIndex()
      const snapshot = (index: BaseIndex<number>) =>
        readPreparedPoint(index, history.width)
      const update = (index: BaseIndex<number>) =>
        index.update(target.key, target, { value: nextValue, revised: true })
      const count = <T>(write: () => T) =>
        observePointWrite(target.key, history.width, write)
      const direct = count(() => update(native))
      let privateIndex: BaseIndex<number> | undefined
      const prepared = count(() =>
        retained.preparePublication((draft) => {
          update(draft)
          privateIndex = draft
        }),
      )
      observe(
        `private point write before installation`,
        snapshot(privateIndex!),
      )
      observe(`published index before installation`, snapshot(retained))
      const installed = count(prepared.result.install)
      observe(`published index after installation`, snapshot(retained))
      observe(`native point write`, snapshot(native))
      observe(`retained membership work`, {
        scenario: history.scenario.name,
        width: history.width,
        preparing: prepared.unrelatedReads,
        installing: installed.unrelatedReads,
        native: direct.unrelatedReads,
      })
      drivePreparedPointStorage(history, observe)
      observe(`prepared point outcome`, { outcome: 'returned' })
    } catch (error) {
      observe(`prepared point outcome`, {
        outcome: 'threw',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },
  reached: (
    {
      scenario,
      width,
      singleExact,
      installation,
      prepareContinuation,
      keyKind,
    },
    trace,
  ) => {
    const work = trace.some(({ checkpoint, value }) => {
      const measured = value as { scenario?: string; width?: number }
      return (
        checkpoint === `retained membership work` &&
        measured.scenario === scenario.name &&
        measured.width === width
      )
    })
    const storage = trace.find(
      ({ checkpoint }) =>
        checkpoint === 'private group ownership and installation',
    )?.value as
      | {
          outcome?: string
          retained?: {
            byExact: Array<Array<number>>
            order?: Array<number | 'NaN'>
          }
          callbackReads?: Array<unknown>
          installed?: { order: Array<number | 'NaN'> }
          continued?: Array<{ order: Array<number | 'NaN'> }>
        }
      | undefined
    return work &&
      storage?.outcome === 'returned' &&
      Boolean(storage.retained?.byExact[2]?.length) === !singleExact
      ? [
          scenario.name,
          `${scenario.index}: private ${singleExact ? 'single' : 'mixed'} exact group`,
          ...(prepareContinuation &&
          installation &&
          installation !== 'complete' &&
          installation !== 'representative reuse'
            ? [
                `${scenario.index}: publish after ${installation} with prepared continuation`,
              ]
            : []),
          ...(installation === 'representative reuse' &&
          !prepareContinuation &&
          !storage.installed?.order.includes(
            keyKind === 'NaN' ? 'NaN' : 1000,
          ) &&
          storage.continued
            ?.at(0)
            ?.order.includes(keyKind === 'NaN' ? 'NaN' : 1000) &&
          storage.continued
            .at(width - 1)
            ?.order.includes(keyKind === 'NaN' ? 'NaN' : 1000)
            ? [
                `${scenario.index}: installed representative reuse before peer retirement`,
              ]
            : []),
          ...(storage.callbackReads?.length
            ? [`${scenario.index}: retained snapshot in preparation comparator`]
            : []),
          ...(keyKind === 'NaN' && storage.retained?.order?.includes('NaN')
            ? [`${scenario.index}: NaN representative key`]
            : []),
        ]
      : []
  },
  check: (history, trace, expected) => {
    const outcome = trace.find(
      ({ checkpoint }) => checkpoint === `prepared point outcome`,
    )?.value as { outcome?: string } | undefined
    if (outcome?.outcome !== 'returned')
      return {
        kind: 'violation',
        law: pointWriteLaw,
        checkpoint: `prepared point outcome`,
        difference: `a valid private preparation or its public reads threw`,
        values: { actual: outcome, expected: 'returned' },
      }
    const storage = checkPreparedPointStorage(history, trace)
    if (storage.kind === 'violation') return storage
    const observe = (checkpoint: string) =>
      trace.find((entry) => entry.checkpoint === checkpoint)?.value
    for (const [checkpoint, snapshot] of [
      [`published index before installation`, expected.before],
      [`private point write before installation`, expected.after],
      [`published index after installation`, expected.after],
      [`native point write`, expected.after],
    ] as const) {
      const actual = observe(checkpoint)
      if (JSON.stringify(actual) !== JSON.stringify(snapshot)) {
        return {
          kind: `violation`,
          law: pointWriteLaw,
          checkpoint,
          difference: `exact membership or order differs from the authored rows`,
          values: { actual, expected: snapshot },
        }
      }
    }
    const checkpoint = `retained membership work`
    const work = observe(checkpoint) as {
      preparing: number
      installing: number
      native: number
    }
    // A representative retirement may visit its successor. Allow two extra
    // visits for preparing and installing together, independent of group size.
    return work.preparing + work.installing <= work.native + 2
      ? { kind: `pass` }
      : {
          kind: `violation`,
          law: pointWriteLaw,
          checkpoint,
          difference: `the prepared point write enumerated unrelated group memberships`,
          values: {
            actual: work,
            expected: { maxPreparedReads: work.native + 2 },
          },
        }
  },
  calibrations: [
    {
      name: `rejects a missing installed-key continuation snapshot`,
      law: `Private prepared index rows refine their authored row Map while retained rows stay installed`,
      difference: `private group ownership, retained isolation or installed continuation differs from the row table`,
      history: {
        constructed: `BTreeIndex: installed representative reuse before peer retirement`,
      },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (
            observation.checkpoint !==
            'private group ownership and installation'
          )
            return observation
          const value = observation.value as { continued: Array<unknown> }
          return {
            ...observation,
            value: { ...value, continued: value.continued.slice(1) },
          }
        }),
    },
  ],
})

oracleProperty({
  id: `index-update.queued-application`,
  law: {
    statement: `An accepted sync write fulfills its applied receipt after its indexes install and its rows publish. An index failure keeps the prior base and every retained index visible to crash callbacks and rejects that applied receipt with the original cause. An independent ordinary source write follows its own acceptance.`,
    authority: `Collection.base, the glossary's exposed authoritative base, applied receipt and crash, and the index-update Collection boundary law.`,
    limits: `One ordinary sync update to a two-row Collection, held behind one nonoptimistic local mutation. BasicIndex and BTreeIndex run alone and in both registration orders, with stable numeric order or a throw at the first comparison with the queued value. A throwing comparison can also commit one disjoint ordinary source insert. Custom source indexes are outside these histories.`,
  },
  owns: [`src/collection/state.ts`, `src/collection/indexes.ts`],
  histories: {
    arbitrary: queuedApplicationArbitrary,
    fixedSeeds: [20261124],
    runs: 12,
    states: queuedApplicationStates,
    constructed: queuedApplicationStates.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: (history: QueuedApplicationHistory) => ({
        ...history,
        scenario,
      }),
    })),
  },
  model: modelQueuedApplication,
  driver: driveQueuedApplication,
  reached: reachedQueuedApplication,
  check: checkQueuedApplication,
  calibrations: [
    {
      name: `rejects a missing index key inside the independent row callback`,
      law: `Only applied rows enter the exposed authoritative base`,
      difference: `The base, receipt, or callback observed a different application`,
      history: {
        constructed: `BasicIndex fails after accepting an independent write`,
      },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== `queued source application finishes`)
            return observation
          const outcome = observation.value as ReturnType<
            typeof modelQueuedApplication
          >[`finished`]
          return {
            ...observation,
            value: {
              ...outcome,
              callbackReads: outcome.callbackReads.map((read) =>
                read[0] === `rows`
                  ? [
                      read[0],
                      read[1],
                      read[2],
                      { ...(read[3] as { base: number }), indexKeys: [] },
                      ...read.slice(4),
                    ]
                  : read,
              ),
            },
          }
        }),
    },
    {
      name: `rejects a receipt that settles before row delivery`,
      law: `Only applied rows enter the exposed authoritative base`,
      difference: `The base, receipt, or callback observed a different application`,
      history: {
        constructed: `BasicIndex applies with an earlier registered index`,
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === `queued source application finishes`
            ? {
                ...observation,
                value: {
                  ...(observation.value as object),
                  delivery: [`applied receipt`, `row callback`],
                },
              }
            : observation,
        ),
    },
  ],
})

oracleProperty({
  id: `index-update.reentrant-registration`,
  law: {
    statement: queuedRegistrationLaw,
    authority: `Collection.createIndex, the glossary's public snapshot and exposed authoritative base, and the Collection index membership law.`,
    limits: `Numeric stable comparators over two-row source Collections. Registrations happen inside built-in index comparisons during immediate, held, or ordinary truncate application. Both built-in registration orders and a legacy mutable index are covered. The legacy comparator succeeds.`,
  },
  owns: [`src/collection/indexes.ts`, `src/collection/state.ts`],
  histories: {
    arbitrary: queuedRegistrationArbitrary,
    fixedSeeds: [20261130],
    runs: 20,
    states: queuedRegistrationCases.map(({ name }) => name),
    constructed: queuedRegistrationCases.map((scenario) => ({
      name: scenario.name,
      enters: [scenario.name],
      build: (history: QueuedRegistrationHistory) => ({ ...history, scenario }),
    })),
  },
  model: modelQueuedRegistration,
  driver: driveQueuedRegistration,
  reached: reachedQueuedRegistration,
  check: checkQueuedRegistration,
})

oracleProperty({
  id: `index-update.source-comparator-publication`,
  law: {
    statement: sourceComparatorPublicationLaw,
    authority: `Collection.base, the glossary's exposed authoritative base, public snapshot and applied receipt, the ordinary truncate law, and the 2026-11-30 maintainer decision on built-in index registration in the raw truncate callback.`,
    limits: `Numeric indexes on an ordinary source Collection. Immediate, already-held and truncate writes, both built-in index types before the write or first registered in the raw truncate callback, disjoint update and delete or same-key update, and returning or throwing comparisons. Metadata writes set strings or null and delete entries; raw, source publication, crash and post-verdict cuts distinguish null from absence. First-registration replacements can omit a prior row. The raw callback can first register indexes with an optimistic edit, deletion and insertion still visible while their transaction persists. The comparator starts persistence through the direct Collection mutation handler. Raw listeners can also run cleanup or reload before the first index registers. Multi-key rollback histories commit source work before or after an ordinary index storage update or after rollback returns; native comparator histories can create a fresh hold and publish a sibling rollback before the later source application. Both have retained-index, change-message and downstream-query observations. No persistence-provider timing claim.`,
  },
  owns: [
    `src/collection/state.ts`,
    `src/collection/indexes.ts`,
    `src/collection/sync.ts#CollectionSyncManager.cleanup`,
    `src/collection/sync.ts#CollectionSyncManager.invalidateSyncCallbacks`,
    `src/collection/sync.ts#CollectionSyncManager.reload`,
  ],
  histories: {
    arbitrary: sourceComparatorArbitrary,
    fixedSeeds: [20261130],
    runs: 36,
    states: sourceComparatorConstructions.map(({ name }) => name),
    constructed: sourceComparatorConstructions.map(
      ({ name, scenario, metadataMode }) => ({
        name,
        enters: [name],
        build: (history: SourceComparatorHistory) => ({
          ...history,
          scenario,
          metadataMode,
        }),
      }),
    ),
  },
  model: modelSourceComparatorPublication,
  driver: driveSourceComparatorPublication,
  reached: reachedSourceComparatorPublication,
  check: checkSourceComparatorPublication,
  calibrations: [
    ...sourceBoundaryCalibrations,
    ...sourceComparatorPayloadCalibrations,
    ...(
      [
        [
          `source publication retains null metadata and deleted entries stay absent`,
          `metadata and rows in the source publication callback`,
        ],
        [
          `source crash retains prior row and Collection metadata`,
          `metadata and rows in the source crash callback`,
        ],
        [
          `raw truncate clears row metadata before proposed metadata applies`,
          `raw truncate callback`,
        ],
      ] as const
    ).map(([constructed, checkpoint]) => ({
      name: `rejects a missing ${checkpoint}`,
      law: sourceComparatorPublicationLaw,
      history: { constructed },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter((observation) => observation.checkpoint !== checkpoint),
    })),
    {
      name: `rejects a registered index retaining a row omitted from replacement`,
      law: sourceComparatorPublicationLaw,
      history: {
        constructed: `BasicIndex omits a prior row after raw registration when comparison returns`,
      },
      corrupt: (trace, { key, width }) =>
        trace.map((observation) => {
          if (
            observation.checkpoint !==
            `metadata and rows in the source publication callback`
          )
            return observation
          const value = observation.value as { byId: Array<number> }
          return {
            ...observation,
            value: {
              ...value,
              byId: [...value.byId, key + width - 1].sort((a, b) => a - b),
            },
          }
        }),
    },
    {
      name: `rejects an optimistic callback carrying its new row as previousValue`,
      law: sourceComparatorPublicationLaw,
      history: {
        constructed: `BasicIndex can update a peer during held application when comparison returns`,
      },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (
            observation.checkpoint !==
            `optimistic mutation publishes from comparator`
          )
            return observation
          const value = observation.value as {
            messages: Array<{ value: unknown }>
          }
          return {
            ...observation,
            value: {
              ...value,
              messages: value.messages.map((message) => ({
                ...message,
                previousValue: message.value,
              })),
            },
          }
        }),
    },
    ...([`row`, `collection`] as const).map((table) => ({
      name: `rejects ${table} metadata from a failed raw replacement`,
      law: sourceComparatorPublicationLaw,
      history: {
        constructed: `source crash retains prior row and Collection metadata`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((observation) => {
          if (
            observation.checkpoint !==
            `metadata and rows in the source crash callback`
          )
            return observation
          const value = observation.value as { metadata: object }
          return {
            ...observation,
            value: { ...value, metadata: { ...value.metadata, [table]: [] } },
          }
        }),
    })),
    {
      name: `rejects a null metadata value reported as absent`,
      law: sourceComparatorPublicationLaw,
      history: {
        constructed: `source publication retains null metadata and deleted entries stay absent`,
      },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (
            observation.checkpoint !==
            `metadata and rows in the source publication callback`
          )
            return observation
          const value = observation.value as {
            metadata: {
              collection: Array<[string, { present: boolean; value?: unknown }]>
            }
          }
          return {
            ...observation,
            value: {
              ...value,
              metadata: {
                ...value.metadata,
                collection: value.metadata.collection.map(([key, entry]) => [
                  key,
                  entry.present && entry.value === null
                    ? { present: false }
                    : entry,
                ]),
              },
            },
          }
        }),
    },
    {
      name: `rejects a newly registered companion index missing the prior rows`,
      law: sourceComparatorPublicationLaw,
      history: {
        constructed: sourceComparatorCases.find(
          (scenario) =>
            scenario.index === `BasicIndex` &&
            scenario.schedule === `truncate with first registration` &&
            scenario.mutation === `update a peer` &&
            scenario.outcome === `returns`,
        )!.name,
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint ===
          `indexes return from raw truncate registration`
            ? {
                ...observation,
                value: { ...(observation.value as object), byId: [] },
              }
            : observation,
        ),
    },
  ],
})

/**
 * Exact string membership law for comparator groups: each exact value's
 * equality lookup and `eq` dispatch return the source keys holding that value,
 * and a range over its comparator group returns every key whose value shares
 * the group. The source Map and the group labels are the model; the comparator
 * is not consulted for exact membership.
 */
function expectStringMembershipMatches<Value extends string>(
  index: BaseIndex<string>,
  rows: ReadonlyMap<string, Value>,
  group: Readonly<Record<Value, number>>,
): void {
  expect(index.keyCount).toBe(rows.size)
  for (const value of Object.keys(group) as Array<Value>) {
    const exactKeys = new Set(
      [...rows].filter(([, current]) => current === value).map(([key]) => key),
    )
    expect(index.equalityLookup(value)).toEqual(exactKeys)
    expect(index.lookup(`eq`, value)).toEqual(exactKeys)
    expect(index.rangeQuery({ from: value, to: value })).toEqual(
      new Set(
        [...rows]
          .filter(([, current]) => group[current] === group[value])
          .map(([key]) => key),
      ),
    )
  }
}

describe.each(indexTypes)(`%s comparator groups`, (_indexName, IndexType) => {
  const runComparatorEqualUpdate = () => {
    // The input facts put A/a in one order group and B/b in another. The
    // comparator implements that order, but the expected exact memberships
    // come from the source Map's unchanged strings, not from the comparator.
    const group = { A: 0, a: 0, B: 1, b: 1 } as const
    type Value = keyof typeof group
    const rows = new Map<string, Value>()
    const index = new IndexType(1, new PropRef([`value`]), undefined, {
      compareFn: (left, right) =>
        (left as string)
          .toLowerCase()
          .localeCompare((right as string).toLowerCase()),
    })
    const expectMatchesSource = () =>
      expectStringMembershipMatches(index, rows, group)

    // Check after each direct index action. First update a singleton, as in
    // the legacy witness; then add peers in both comparator groups. A shortcut
    // limited to singleton indexes must fail before the peers can mask it.
    index.add(`changed`, { value: `A` })
    rows.set(`changed`, `A`)
    expectMatchesSource()

    const skipEqualUpdate = vi.spyOn(index, `update`).mockImplementation(() => {
      if (index.keyCount === 1) return
    })
    try {
      index.update(`changed`, { value: `A` }, { value: `a` })
      rows.set(`changed`, `a`)
      expect(() => expectMatchesSource()).toThrowError(/expected/)
    } finally {
      skipEqualUpdate.mockRestore()
      rows.set(`changed`, `A`)
    }

    for (const [key, oldValue, newValue] of [
      [`changed`, `A`, `a`],
      [`changed`, `a`, `A`],
    ] as Array<[string, Value, Value]>) {
      index.update(key, { value: oldValue }, { value: newValue })
      rows.set(key, newValue)
      expectMatchesSource()
    }

    index.add(`anchor`, { value: `a` })
    rows.set(`anchor`, `a`)
    expectMatchesSource()
    index.add(`other`, { value: `B` })
    rows.set(`other`, `B`)
    expectMatchesSource()

    // These histories additionally retain another exact value in the same
    // order group and then move a key across groups.
    for (const [key, oldValue, newValue] of [
      [`changed`, `A`, `a`],
      [`other`, `B`, `b`],
      [`other`, `b`, `a`],
    ] as Array<[string, Value, Value]>) {
      index.update(key, { value: oldValue }, { value: newValue })
      rows.set(key, newValue)
      expectMatchesSource()
    }

    // EqualityLookup and the public lookup dispatch are separate methods.
    // A dispatch that substitutes the comparator group for exact equality
    // would pass an equalityLookup-only check after the same-group update.
    const lookup = index.lookup.bind(index)
    const wrongLookup = vi
      .spyOn(index, `lookup`)
      .mockImplementation((operation, value) =>
        operation === `eq`
          ? index.rangeQuery({ from: value, to: value })
          : lookup(operation, value),
      )
    try {
      expect(() => expectMatchesSource()).toThrowError(/expected/)
    } finally {
      wrongLookup.mockRestore()
    }
  }
  oracleProperty({
    id: `index-update.comparator-equal-update`,
    law: {
      statement: `Exact string membership follows the source value across comparator-equal updates, while a range over a comparator group returns every key of that group.`,
      authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
      limits: `One fixed history over A/a and B/b in two comparator groups, with two inline wrong-dispatch spies that the shared check must reject.`,
    },
    owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
    histories: [
      `moves exact string membership across a comparator-equal update`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `index-update.comparator-equal-update`,
        plan,
        observe,
        runComparatorEqualUpdate,
      ),
    check: forwardAssertionJudgment,
  })

  // Group grammar: 2..20 generated IDs in 0..4, with a forced duplicate first
  // group and a distinct group 5. The same bounded input is run in both index
  // types. The exact-identity grammar gives every row a fresh array, then retires
  // and reuses handles. The custom-comparator grammar additionally reverses
  // insertion. Without the duplicate, representative retirement is absent;
  // without the distinct group, group order is unobservable; without reversed
  // insertion, insertion order can masquerade as lexical key order. Replacing
  // one value with a fresh value in the same group checks exact membership
  // independently of comparator position; a later update crosses groups.
  // The fixed [0, 1] history reconstructs these distinctions. Invalid comparator
  // results and inconsistent comparator order are outside these two grammars.
  const runExactIdentityHistory = async (groupIds: Array<number>) => {
    // The first representative must retire while its group survives. Group
    // 5 is distinct from every generated group even after shrinking. Fresh
    // arrays distinguish exact identity from comparator-equal numeric values.
    const rows = [groupIds[0]!, groupIds[0]!, 5, ...groupIds.slice(1)].map(
      (groupId, position) => ({
        key: String(position),
        value: [groupId],
        groupId,
      }),
    )
    const identities = rows.map((row) => row.value)
    const index = new IndexType(1, new PropRef([`value`]))

    const expectMatchesModel = (
      subject: BaseIndex<string>,
      currentRows: typeof rows,
    ) => {
      const groups = new Map<number, typeof rows>()
      for (const row of currentRows) {
        const group = groups.get(row.groupId) ?? []
        group.push(row)
        groups.set(row.groupId, group)
      }
      const orderedGroups = [...groups.values()].sort(
        (left, right) => left[0]!.groupId - right[0]!.groupId,
      )
      const forward = orderedGroups.flatMap((group) =>
        group.map((row) => row.key).sort(),
      )
      const reversed = [...orderedGroups].reverse().flatMap((group) =>
        group
          .map((row) => row.key)
          .sort()
          .reverse(),
      )

      oracleAssertion('expectMatchesModel', () =>
        expect(subject.keyCount).toBe(currentRows.length),
      )
      expectExactIdentities(subject, currentRows, identities)
      oracleAssertion('expectMatchesModel', () =>
        expect(subject.takeFromStart(currentRows.length + 1)).toEqual(forward),
      )
      oracleAssertion('expectMatchesModel', () =>
        expect(subject.takeReversedFromEnd(currentRows.length + 1)).toEqual(
          reversed,
        ),
      )
      for (const row of currentRows) {
        oracleAssertion('expectMatchesModel', () =>
          expect(subject.equalityLookup(row.value)).toEqual(new Set([row.key])),
        )
        oracleAssertion('expectMatchesModel', () =>
          expect(
            subject.rangeQuery({ from: row.value, to: row.value }),
          ).toEqual(
            new Set(
              currentRows
                .filter((candidate) => candidate.groupId === row.groupId)
                .map((candidate) => candidate.key),
            ),
          ),
        )
      }
    }

    expectMatchesModel(index, [])
    for (const row of rows) index.add(row.key, { value: row.value })
    expectMatchesModel(index, rows)

    const removed = rows.shift()!
    oracleAssertion('runExactIdentityHistory', () =>
      expect(rows.some((row) => row.groupId === removed.groupId)).toBe(true),
    )
    index.remove(removed.key, removed)
    expectMatchesModel(index, rows)

    const changed = rows[0]!
    const previous = { ...changed }
    changed.groupId = 99
    changed.value = [99]
    identities.push(changed.value)
    index.update(changed.key, previous, changed)
    expectMatchesModel(index, rows)

    // Reuse both a removed identity and an identity retired by update.
    for (const retired of [removed, previous]) {
      const reused = { ...retired, key: `reused-${retired.key}` }
      index.add(reused.key, { value: reused.value })
      rows.push(reused)
      expectMatchesModel(index, rows)
    }

    const rebuilt = new IndexType(2, new PropRef([`value`]))
    rebuilt.build(rows.map((row) => [row.key, row]))
    expectMatchesModel(rebuilt, rows)

    const replacement = {
      key: `replacement`,
      groupId: 100,
      value: [100],
    }
    identities.push(replacement.value)
    index.build([[replacement.key, { value: replacement.value }]])
    expectMatchesModel(index, [replacement])
    index.update(replacement.key, replacement, removed)
    const resumed = { ...removed, key: replacement.key }
    expectMatchesModel(index, [resumed])
    index.remove(resumed.key, resumed)
    expectMatchesModel(index, [])
    index.add(removed.key, removed)
    expectMatchesModel(index, [removed])
    index.build([])
    expectMatchesModel(index, [])
    index.add(previous.key, previous)
    expectMatchesModel(index, [previous])
  }

  oracleProperty({
    id: `index-update.exact-identity`,
    work: { ratio: 1 },
    law: {
      statement: `Comparator-equal values retain exact identity lookup membership through retirement, update and rebuild.`,
      authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
      limits: `The existing bounded direct-index grammar and named value classes; no comparator transitivity, arbitrary values, locales or long Collection histories.`,
    },
    owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
    histories: {
      arbitrary: fc.array(fc.integer({ min: 0, max: 4 }), {
        minLength: 2,
        maxLength: 20,
      }),
      runs: 100,
      fixedSeeds: [20260930],
      fixed: [{ name: `distinct groups`, history: [0, 1] }],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `index-update.exact-identity`,
        plan,
        observe,
        () => runExactIdentityHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
    // The calibration replays its old body as a mutant driver.
    calibrations: [
      {
        name: `rejects stale retired identity outputs without rejecting live reuse`,
        law: `index-update.exact-identity`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `index-update.exact-identity`,
            plan,
            observe,
            () => {
              const rejections: Array<Error> = []
              const symbol = Symbol(`same group`)
              const retired = { key: `old`, groupId: 0, value: [symbol] }
              const live = { key: `live`, groupId: 0, value: [symbol] }
              const index = new IndexType(1, new PropRef([`value`]))
              index.add(retired.key, retired)
              index.add(live.key, live)
              index.remove(retired.key, retired)
              const identities = [retired.value, live.value]
              clean(() => expectExactIdentities(index, [live], identities))
              const lookup = index.equalityLookup.bind(index)
              const wrongOutput = vi
                .spyOn(index, `equalityLookup`)
                .mockImplementation((value) =>
                  value === retired.value
                    ? new Set([retired.key])
                    : lookup(value),
                )
              try {
                // The former live-only observation accepts this stale retired bucket.
                clean(() => expectExactIdentities(index, [live], [live.value]))
                rejections.push(
                  rejection(
                    (error) => /expected/.test(error.message),
                    () => expectExactIdentities(index, [live], identities),
                  ),
                )
              } finally {
                wrongOutput.mockRestore()
              }
              const reused = { ...retired, key: `reused` }
              index.add(reused.key, reused)
              clean(() =>
                expectExactIdentities(index, [live, reused], identities),
              )

              rejectAt(
                `calibration: rejects stale retired identity outputs without rejecting live reuse`,
                rejections[0]!,
              )
            },
          ),
      },
    ],
  })

  const runCustomComparatorHistory = async (generatedGroups: Array<number>) => {
    for (const reverseInsertion of [false, true]) {
      const groupIds = [
        generatedGroups[0]!,
        generatedGroups[0]!,
        5,
        ...generatedGroups.slice(1),
      ]
      const rows = groupIds.map((groupId, position) =>
        Object.freeze({
          key: String(position).padStart(2, `0`),
          value: { groupId, position },
          groupId,
        }),
      )
      const identities = rows.map((row) => row.value)
      const index = new IndexType(1, new PropRef([`value`]), undefined, {
        compareFn: (left, right) =>
          (left as { groupId: number }).groupId -
          (right as { groupId: number }).groupId,
      })

      expectCustomGroups(index, [], identities)
      // Preserve forward insertion and challenge it with a real permutation:
      // key 01 precedes 00 in the reverse run, but expected order stays lexical.
      for (const row of reverseInsertion ? [...rows].reverse() : rows)
        index.add(row.key, { value: row.value })
      expectCustomGroups(index, rows, identities)

      const removed = rows.shift()!
      oracleAssertion('runCustomComparatorHistory', () =>
        expect(rows.some((row) => row.groupId === removed.groupId)).toBe(true),
      )
      index.remove(removed.key, { value: removed.value })
      expectCustomGroups(index, rows, identities)

      const previous = rows[0]!
      const equalGroup = Object.freeze({
        key: previous.key,
        groupId: previous.groupId,
        value: {
          groupId: previous.groupId,
          position: previous.value.position,
        },
      })
      identities.push(equalGroup.value)
      index.update(
        previous.key,
        { value: previous.value },
        { value: equalGroup.value },
      )
      rows[0] = equalGroup
      expectCustomGroups(index, rows, identities)

      const changed = Object.freeze({
        key: previous.key,
        groupId: 99,
        value: { groupId: 99, position: previous.value.position },
      })
      identities.push(changed.value)
      index.update(
        previous.key,
        { value: equalGroup.value },
        { value: changed.value },
      )
      rows[0] = changed
      expectCustomGroups(index, rows, identities)

      for (const [ordinal, retired] of [
        removed,
        previous,
        equalGroup,
      ].entries()) {
        const reused = Object.freeze({
          ...retired,
          key: `reused-${ordinal}-${retired.key}`,
        })
        index.add(reused.key, { value: reused.value })
        rows.push(reused)
        expectCustomGroups(index, rows, identities)
      }

      index.build([[changed.key, { value: changed.value }]])
      expectCustomGroups(index, [changed], identities)
      index.update(
        changed.key,
        { value: changed.value },
        { value: removed.value },
      )
      const resumed = Object.freeze({ ...removed, key: changed.key })
      expectCustomGroups(index, [resumed], identities)
      index.remove(resumed.key, { value: resumed.value })
      expectCustomGroups(index, [], identities)
      index.add(removed.key, { value: removed.value })
      expectCustomGroups(index, [removed], identities)
      index.build([])
      expectCustomGroups(index, [], identities)
      index.add(previous.key, { value: previous.value })
      expectCustomGroups(index, [previous], identities)
    }
  }

  oracleProperty({
    id: `index-update.custom-comparator`,
    law: {
      statement: `A custom comparator determines group order while live source identities determine exact membership.`,
      authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
      limits: `The existing bounded direct-index grammar and named value classes; no comparator transitivity, arbitrary values, locales or long Collection histories.`,
    },
    owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
    histories: {
      arbitrary: fc.array(fc.integer({ min: 0, max: 4 }), {
        minLength: 2,
        maxLength: 20,
      }),
      runs: 100,
      fixedSeeds: [20260930],
      fixed: [{ name: `distinct groups`, history: [0, 1] }],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `index-update.custom-comparator`,
        plan,
        observe,
        () => runCustomComparatorHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
    // The calibration replays its old body as a mutant driver.
    calibrations: [
      {
        name: `custom facts reject mutated payload groups and insertion-order ties`,
        law: `index-update.custom-comparator`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `index-update.custom-comparator`,
            plan,
            observe,
            () => {
              const rejections: Array<Error> = []
              const rows = [1, 1, 2].map((groupId, position) =>
                Object.freeze({
                  key: String(position),
                  groupId,
                  value: { groupId, position },
                }),
              )
              const identities = rows.map((row) => row.value)
              const index = new IndexType(
                1,
                new PropRef([`value`]),
                undefined,
                {
                  compareFn: (left, right) =>
                    (left as { groupId: number }).groupId -
                    (right as { groupId: number }).groupId,
                },
              )
              for (const row of [...rows].reverse())
                index.add(row.key, { value: row.value })
              clean(() => expectCustomGroups(index, rows, identities))
              const wrongOutput = vi
                .spyOn(index, `takeFromStart`)
                .mockReturnValue([`1`, `0`, `2`])
              try {
                rejections.push(
                  rejection(
                    (error) => /expected/.test(error.message),
                    () => expectCustomGroups(index, rows, identities),
                  ),
                )
              } finally {
                wrongOutput.mockRestore()
              }
              // The driver-visible objects can change without rewriting the authority.
              for (const row of rows) row.value.groupId = 0
              index.build(rows.map((row) => [row.key, { value: row.value }]))
              expect(rows.map((row) => row.groupId)).toEqual([1, 1, 2])
              // Re-reading payload fields as facts reproduces the old false green.
              const driftedAuthority = rows.map((row) => ({
                ...row,
                groupId: row.value.groupId,
              }))
              clean(() =>
                expectCustomGroups(index, driftedAuthority, identities),
              )
              rejections.push(
                rejection(
                  (error) => /expected/.test(error.message),
                  () => expectCustomGroups(index, rows, identities),
                ),
              )
              for (const row of rows) row.value.groupId = row.groupId
              index.build(rows.map((row) => [row.key, { value: row.value }]))
              clean(() => expectCustomGroups(index, rows, identities))

              rejectAt(
                `calibration: custom facts reject mutated payload groups and insertion-order ties`,
                rejections[0]!,
              )
            },
          ),
      },
    ],
  })
})

/**
 * Mixed primitive values can share a comparator position without sharing an
 * exact value. The source Map owns each key once. This model intentionally
 * predicts membership and multiplicity, not the relative order of a number
 * and a string. Its fixed grammar adds 2, "2", and "10", then removes each
 * possible owner in a fresh history. A second history deletes, updates across
 * value kinds, then re-adds an earlier key. A third history adds two ordered
 * Temporal values beside an ordinary string that resembles an internal key,
 * then deletes one Temporal owner. After each returned action, both full index
 * traversals must contain exactly the live source keys.
 *
 * In the public production path a ready Collection receives the same rows and deletes
 * the number. A manual index serves a bounded `currentStateAsChanges` read
 * with room for one more row than the source contains. The returned change
 * messages must contain each live key once. `optimizedOnly` and the take spy
 * establish that this observation came through the index. No mixed-kind
 * `orderBy` sequence, custom callback, or modified built-in is claimed.
 */
const mixedRows: ReadonlyArray<{ id: string; value: number | string }> = [
  { id: `a`, value: 2 },
  { id: `b`, value: `2` },
  { id: `c`, value: `10` },
]

function expectConservedIndexKeys(
  index: BaseIndex<string>,
  rows: ReadonlyMap<string, unknown>,
): void {
  const expected = new Set(rows.keys())
  expect(index.keyCount).toBe(expected.size)
  for (const keys of [
    index.takeFromStart(rows.size + 1),
    index.takeReversedFromEnd(rows.size + 1),
  ]) {
    expect(keys).toHaveLength(expected.size)
    expect(new Set(keys)).toEqual(expected)
  }
}

describe.each(indexTypes)(
  `%s mixed-value key conservation`,
  (_indexName, IndexType) => {
    const runMixedKeyDeletion = (removed: (typeof mixedRows)[number]) => {
      const index = new IndexType(1, new PropRef([`value`]))
      const rows = new Map<string, number | string>()
      for (const row of mixedRows) {
        index.add(row.id, row)
        rows.set(row.id, row.value)
        expectConservedIndexKeys(index, rows)
      }
      index.remove(removed.id, removed)
      rows.delete(removed.id)
      expectConservedIndexKeys(index, rows)
    }
    oracleProperty({
      id: `index-update.mixed-key-deletion`,
      law: {
        statement: `A full ordered read of a mixed number/string index returns each live source key once after each add and a deletion.`,
        authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
        limits: `The fixed mixed number/string rows, each deleted once after all are added; key conservation only, not relative order.`,
      },
      owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
      histories: mixedRows,
      label: ({ id }) => `keeps every surviving key once after deleting ${id}`,
      resolve: (removed) => ({ removed }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `index-update.mixed-key-deletion`,
          plan,
          observe,
          () => runMixedKeyDeletion(plan.removed),
        ),
      check: forwardAssertionJudgment,
    })

    const runMixedKeyHistory = () => {
      const index = new IndexType(1, new PropRef([`value`]))
      const rows = new Map<string, number | string>()
      const add = (id: string, value: number | string) => {
        index.add(id, { id, value })
        rows.set(id, value)
        expectConservedIndexKeys(index, rows)
      }

      add(`a`, 2)
      add(`b`, `2`)
      add(`d`, `10`)
      index.remove(`a`, { id: `a`, value: 2 })
      rows.delete(`a`)
      expectConservedIndexKeys(index, rows)
      index.update(`b`, { id: `b`, value: `2` }, { id: `b`, value: 2 })
      rows.set(`b`, 2)
      expectConservedIndexKeys(index, rows)
      add(`a`, `2`)
    }
    oracleProperty({
      id: `index-update.mixed-key-history`,
      law: {
        statement: `A full ordered read of a mixed number/string index returns each live source key once after each action.`,
        authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
        limits: `One fixed history of adds, a delete, a cross-type update and a re-add over equal-looking number and string values.`,
      },
      owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
      histories: [
        `keeps one copy of each key after a mixed-value delete, update, and add`,
      ],
      label: (name) => name,
      resolve: (name) => ({ name }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `index-update.mixed-key-history`,
          plan,
          observe,
          runMixedKeyHistory,
        ),
      check: forwardAssertionJudgment,
    })

    const temporalOwnerRows = [
      {
        name: `ZonedDateTime`,
        first:
          Temporal.Instant.fromEpochNanoseconds(9n).toZonedDateTimeISO(`UTC`),
        second:
          Temporal.Instant.fromEpochNanoseconds(10n).toZonedDateTimeISO(`UTC`),
        text: `tanstack-db:temporal:Temporal.ZonedDateTime:5:fake`,
      },
      {
        name: `Duration`,
        first: Temporal.Duration.from({ nanoseconds: 9 }),
        second: Temporal.Duration.from({ nanoseconds: 10 }),
        text: `tanstack-db:temporal:Temporal.Duration:time:5:fake`,
      },
    ]
    const runTemporalOwners = ({
      first,
      second,
      text,
    }: (typeof temporalOwnerRows)[number]) => {
      const index = new IndexType(1, new PropRef([`value`]))
      const rows = new Map<string, unknown>()
      for (const [id, value] of [
        [`a`, first],
        [`b`, second],
        [`c`, text],
      ] as const) {
        index.add(id, { id, value })
        rows.set(id, value)
        expectConservedIndexKeys(index, rows)
      }
      index.remove(`b`, { id: `b`, value: second })
      rows.delete(`b`)
      expectConservedIndexKeys(index, rows)
    }
    oracleProperty({
      id: `index-update.temporal-key-owners`,
      law: {
        statement: `A full ordered read returns each live source key once when Temporal values share an index with an ordinary string that imitates their encoding.`,
        authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
        limits: `ZonedDateTime and Duration values beside one imitating string, after adds and one deletion.`,
      },
      owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
      histories: temporalOwnerRows.map(({ name }) => name),
      label: (name) =>
        `keeps ${name} and ordinary-string owners after deletion`,
      resolve: (name) => ({
        row: temporalOwnerRows.find((candidate) => candidate.name === name)!,
      }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `index-update.temporal-key-owners`,
          plan,
          observe,
          () => runTemporalOwners(plan.row),
        ),
      check: forwardAssertionJudgment,
    })
  },
)

describe.each([
  [`BasicIndex`, BasicIndex],
  [`BTreeIndex`, BTreeIndex],
] as const)(`%s mixed-value public snapshot`, (_indexName, IndexType) => {
  const runMixedPublicSnapshot = async () => {
    const options = mockSyncCollectionOptions<{
      id: string
      value: number | string
    }>({
      id: `mixed-value-public-snapshot-${IndexType.name}`,
      getKey: (row) => row.id,
      initialData: mixedRows.map((row) => ({ ...row })),
      autoIndex: `off`,
    })
    const collection = createCollection(options)
    await withCollectionCleanup(collection, async () => {
      await collection.stateWhenReady()
      const index = collection.createIndex((row) => row.value, {
        indexType: IndexType,
      })
      const take = vi.spyOn(index, `takeFromStart`)
      const rows = new Map(mixedRows.map((row) => [row.id, row.value]))

      options.utils.begin()
      options.utils.write({ type: `delete`, value: mixedRows[0]! })
      options.utils.commit()
      rows.delete(mixedRows[0]!.id)

      take.mockClear()

      const changes = collection.currentStateAsChanges({
        orderBy: [
          {
            expression: new PropRef([`value`]),
            compareOptions: { direction: `asc`, nulls: `first` },
          },
        ],
        limit: rows.size + 1,
        optimizedOnly: true,
      })
      expect(take).toHaveBeenCalled()
      expect(changes).toBeDefined()
      expectSnapshotKeysMatchSource(
        changes!.map((change) => change.key),
        rows,
      )
    })
  }
  oracleProperty({
    id: `index-update.mixed-public-snapshot`,
    law: {
      statement: `A complete bounded indexed public snapshot returns each surviving source key once after a source deletion.`,
      authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
      limits: `One fixed history: the mixed rows, one synced deletion, then an optimized ordered read through the created index.`,
    },
    owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
    histories: [`returns each surviving key once after a source deletion`],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `index-update.mixed-public-snapshot`,
        plan,
        observe,
        runMixedPublicSnapshot,
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * Public snapshot law after a source deletion: a complete bounded read returns
 * each surviving source key exactly once. The source Map is the model.
 */
function expectSnapshotKeysMatchSource(
  keys: ReadonlyArray<unknown>,
  rows: ReadonlyMap<string, unknown>,
): void {
  expect(keys).toHaveLength(rows.size)
  expect(new Set(keys)).toEqual(new Set(rows.keys()))
}

/**
 * Binary ownership law: exact membership and both complete index reads agree
 * with the source Map after each action. Byte order is not part of the law.
 */
function expectBinaryValueMembership(
  index: BaseIndex<string>,
  rows: ReadonlyMap<string, Uint8Array>,
  bytes: (value?: number) => Uint8Array,
): void {
  const expected = new Set(rows.keys())
  expect(index.keyCount).toBe(rows.size)
  expect(index.equalityLookup(bytes())).toEqual(
    new Set(
      [...rows].filter(([, value]) => value[0] === 1).map(([key]) => key),
    ),
  )
  for (const read of [
    index.takeFromStart(rows.size + 1),
    index.takeReversedFromEnd(rows.size + 1),
  ]) {
    expect(read).toHaveLength(rows.size)
    expect(new Set(read)).toEqual(expected)
  }
}

describe.each(indexTypes)(`%s binary-value ownership`, (_name, IndexType) => {
  const runBinaryOwnership = () => {
    const index = new IndexType(1, new PropRef([`value`]))
    const rows = new Map<string, Uint8Array>()
    const bytes = (value = 1) => new Uint8Array([value])
    const check = () => expectBinaryValueMembership(index, rows, bytes)

    index.add(`a`, { value: bytes() })
    rows.set(`a`, bytes())
    check()
    index.remove(`a`, { value: bytes() })
    rows.delete(`a`)
    check()
    index.add(`b`, { value: bytes() })
    rows.set(`b`, bytes())
    check()

    const oldBytes = bytes()
    index.add(`c`, { value: bytes(2) })
    rows.set(`c`, bytes(2))
    index.add(`d`, { value: oldBytes })
    rows.set(`d`, oldBytes)
    check()
    index.remove(`b`, { value: bytes() })
    rows.delete(`b`)
    check()
    index.update(`d`, { value: oldBytes }, { value: bytes() })
    rows.set(`d`, bytes())
    check()
  }
  oracleProperty({
    id: `index-update.binary-ownership`,
    law: {
      statement: `Exact membership and both complete index reads of byte values agree with the source Map after each action.`,
      authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
      limits: `One fixed history of equal-content and distinct byte adds, removes and an update; byte order is not part of the law.`,
    },
    owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
    histories: [`does not retain an ordered entry after equal-content removal`],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `index-update.binary-ownership`,
        plan,
        observe,
        runBinaryOwnership,
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * Model for PlainMonthDay equality: the keys whose source value has the same
 * month code and day as the probe. It reads the source rows, not the index.
 */
function predictMonthDayOwners(
  rows: ReadonlyArray<{ id: string; value: Temporal.PlainMonthDay }>,
  probe: Temporal.PlainMonthDay,
): Set<string> {
  return new Set(
    rows
      .filter(
        (row) =>
          row.value.monthCode === probe.monthCode &&
          row.value.day === probe.day,
      )
      .map((row) => row.id),
  )
}

/**
 * PlainMonthDay has exact equality but no intrinsic order. The two-row source
 * Map predicts one key for a copy of February 1, both before and after index
 * creation. The index may choose any storage order; a public equality read
 * must not fail merely because both values are present.
 */
describe.each(indexTypes)(
  `%s unordered Temporal equality`,
  (_name, IndexType) => {
    const runMonthDayEquality = async () => {
      const rows = [
        { id: `jan`, value: Temporal.PlainMonthDay.from(`--01-01`) },
        { id: `feb`, value: Temporal.PlainMonthDay.from(`--02-01`) },
      ]
      const probe = Temporal.PlainMonthDay.from(`--02-01`)
      const expected = predictMonthDayOwners(rows, probe)
      const index = new IndexType(1, new PropRef([`value`]))
      for (const row of rows) index.add(row.id, row)
      expect(index.lookup(`eq`, probe)).toEqual(expected)

      const collection = createCollection(
        mockSyncCollectionOptions({
          id: `month-day-equality-${IndexType.name}`,
          getKey: (row: (typeof rows)[number]) => row.id,
          initialData: rows,
          autoIndex: `off`,
          defaultIndexType: IndexType,
        }),
      )
      await withCollectionCleanup(collection, async () => {
        await collection.stateWhenReady()
        const where = eq(new PropRef([`value`]), probe)
        const read = () =>
          collection
            .currentStateAsChanges({ where })!
            .map((row) => row.key)
            .sort()
        expect(read()).toEqual([...expected].sort())
        const publicIndex = collection.createIndex((row) => row.value)
        const lookup = vi.spyOn(publicIndex, `lookup`)
        expect(read()).toEqual([...expected].sort())
        expect(lookup).toHaveBeenCalled()
      })
    }
    oracleProperty({
      id: `index-update.month-day-equality`,
      law: {
        statement: `Exact lookup and public eq reads of PlainMonthDay values return the source keys with the same month code and day, before and after index creation.`,
        authority: `IndexInterface and Collection ordered-read/createIndex contracts stated above`,
        limits: `One fixed two-row history probing a copy of February 1.`,
      },
      owns: [`src/indexes/basic-index.ts`, `src/indexes/btree-index.ts`],
      histories: [`accepts distinct PlainMonthDay values for exact lookup`],
      label: (name) => name,
      resolve: (name) => ({ name }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `index-update.month-day-equality`,
          plan,
          observe,
          runMonthDayEquality,
        ),
      check: forwardAssertionJudgment,
    })
  },
)

// These are additional paths of the primary derived-multimap judgment. Domain
// labels are authored inputs; read expectations freshly sort the same row table.
oracleProperty({
  id: 'index-update.range-admission',
  law: {
    statement: rangeAdmissionLaw,
    authority:
      'IndexInterface.canOptimizeRangeFor; existing index-update range-domain witnesses; the keyed derived-multimap law, including identical membership repeats.',
    limits:
      'Both built-in indexes; five native relational domains, an array competing domain, and add/build/clear/repeated identical add-remove histories. Different-value duplicate adds and stale oldItem values are excluded.',
  },
  owns: [
    'src/indexes/basic-index.ts#BasicIndex.add',
    'src/indexes/basic-index.ts#BasicIndex.build',
    'src/indexes/basic-index.ts#BasicIndex.clear',
    'src/indexes/basic-index.ts#BasicIndex.remove',
    'src/indexes/btree-index.ts#BTreeIndex.add',
    'src/indexes/btree-index.ts#BTreeIndex.build',
    'src/indexes/btree-index.ts#BTreeIndex.clear',
    'src/indexes/btree-index.ts#BTreeIndex.remove',
  ],
  histories: {
    arbitrary: rangeAdmissionArbitrary,
    fixedSeeds: [20261130],
    runs: 40,
    states: rangeAdmissionConstructions.map(({ name }) => name),
    constructed: rangeAdmissionConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelRangeAdmission,
  driver: driveRangeAdmission,
  reached: reachedRangeAdmission,
  check: (history, trace, expected) =>
    checkIndexReadDomain(history, trace, expected, rangeAdmissionLaw),
  calibrations: [
    {
      name: 'rejects numeric admission while a competing domain is live',
      law: rangeAdmissionLaw,
      history: { constructed: 'BasicIndex add tracks number membership' },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (!entry.checkpoint.endsWith(':add')) return entry
          const value = entry.value as { domains: Array<[string, unknown]> }
          return {
            ...entry,
            value: {
              ...value,
              domains: value.domains.map(([domain, result]) => [
                domain,
                domain === 'number'
                  ? { kind: 'returned', value: true }
                  : result,
              ]),
            },
          }
        }),
    },
  ],
})

oracleProperty({
  id: 'index-update.ordered-reads',
  law: {
    statement: orderedReadLaw,
    authority:
      'IndexInterface ordered/exact/range reads and the primary index-update derived-multimap and comparator-group order contract.',
    limits:
      'Finite numeric rows, numeric row keys, default order or authored groups of four, absent equality operands, exclusive cursors, and public key filters before nonnegative limits. Comparator side effects and opaque ordering are not modeled.',
  },
  owns: [
    'src/indexes/basic-index.ts#BasicIndex.equalityLookup',
    'src/indexes/basic-index.ts#BasicIndex.rangeQuery',
    'src/indexes/basic-index.ts#BasicIndex.take',
    'src/indexes/basic-index.ts#BasicIndex.takeReversed',
    'src/indexes/basic-index.ts#BasicIndex.takeFromStart',
    'src/indexes/basic-index.ts#BasicIndex.takeReversedFromEnd',
    'src/indexes/btree-index.ts#BTreeIndex.equalityLookup',
    'src/indexes/btree-index.ts#BTreeIndex.rangeQuery',
    'src/indexes/btree-index.ts#BTreeIndex.take',
    'src/indexes/btree-index.ts#BTreeIndex.takeReversed',
    'src/indexes/btree-index.ts#BTreeIndex.takeFromStart',
    'src/indexes/btree-index.ts#BTreeIndex.takeReversedFromEnd',
  ],
  histories: {
    arbitrary: orderedReadArbitrary,
    fixedSeeds: [20261130],
    runs: 60,
    states: orderedReadConstructions.map(({ name }) => name),
    constructed: orderedReadConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelOrderedReads,
  driver: driveOrderedReads,
  reached: reachedOrderedReads,
  check: (history, trace, expected) =>
    checkIndexReadDomain(history, trace, expected, orderedReadLaw),
  calibrations: [
    {
      name: 'rejects a key delivered beyond a zero limit',
      law: orderedReadLaw,
      history: {
        constructed:
          'BasicIndex filters every key before applying a zero limit',
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'forward prefix 0'
            ? { ...entry, value: { kind: 'returned', value: [1] } }
            : entry,
        ),
    },
  ],
})

oracleProperty({
  id: 'index-update.exclusive-read-reentry',
  work: { ratio: 1 },
  law: {
    statement: exclusiveReentryLaw,
    authority:
      'IndexInterface.takeReversed exclusive cursor; stable numeric comparison and existing independent nested-removal law.',
    limits:
      'BasicIndex; one disjoint lower-row removal from a stable numeric comparator. Judges unique admitted keys and limit under both membership cuts, without choosing read snapshot timing or claiming completeness.',
  },
  owns: ['src/indexes/basic-index.ts#BasicIndex.takeReversed'],
  histories: {
    arbitrary: exclusiveReentryArbitrary,
    fixedSeeds: [20261130],
    runs: 40,
    states: exclusiveReentryConstructions.map(({ name }) => name),
    constructed: exclusiveReentryConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelExclusiveReentry,
  driver: driveExclusiveReentry,
  reached: reachedExclusiveReentry,
  check: checkExclusiveReentry,
  calibrations: [
    {
      name: 'rejects the upper row admitted by a stale position',
      law: exclusiveReentryLaw,
      history: {
        constructed:
          'reverse exclusive cursor at upper edge after nested removal',
      },
      corrupt: (trace) =>
        trace.map((entry) => ({
          ...entry,
          value: {
            reentered: true,
            read: { kind: 'returned', value: [Number.MAX_VALUE] },
          },
        })),
    },
  ],
})

oracleProperty({
  id: 'index-update.boundary-diagnostics',
  law: {
    statement: indexDiagnosticLaw,
    authority:
      'Published error sites 99/100/101 and warning site 216; production-error-messages maintainer decisions 2026-10-07/08 and frozen error-site fixtures; BaseIndex.warnRemovalFailure documents warn and skip the row; index-update-short-circuit.test.ts explicit compatibility from8ee783d7ae retires the old target on direct new-expression failure; BaseIndex private preparation isolates failed writes; AGENTS old-value contradiction checks precede established-state release.',
    limits:
      'Typed like/ilike requests and removal-getter faults on present and absent rows; update old/new expression failures and successful controls, direct/private preparation paths,0–4 shared-exact or distinct numeric peers. Complete exact/count/forward/reverse and legal continuation check target retirement and unchanged peers, in development/production/process-free hosts. No generic direct-update failure atomicity, old-expression message or absent-update admission policy is prescribed.',
  },
  owns: [
    'src/indexes/basic-index.ts#BasicIndex.lookup',
    'src/indexes/basic-index.ts#BasicIndex.remove',
    'src/indexes/basic-index.ts#BasicIndex.update',
    'src/indexes/btree-index.ts#BTreeIndex.lookup',
    'src/indexes/btree-index.ts#BTreeIndex.remove',
    'src/indexes/btree-index.ts#BTreeIndex.update',
  ],
  histories: {
    arbitrary: indexDiagnosticArbitrary,
    fixedSeeds: [20261130],
    runs: 40,
    states: indexDiagnosticConstructions.map(({ name }) => name),
    constructed: indexDiagnosticConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelIndexDiagnostics,
  driver: driveIndexDiagnostics,
  reached: reachedIndexDiagnostics,
  check: (history, trace, expected) =>
    checkIndexReadDomain(history, trace, expected, indexDiagnosticLaw),
  calibrations: [
    {
      name: 'rejects an uncounted retained row after skipped removal',
      law: indexDiagnosticLaw,
      history: {
        constructed: 'BasicIndex development removal fault present diagnostic',
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint ===
          'removal fault leaves the row available for valid removal'
            ? {
                ...entry,
                value: {
                  ...(entry.value as Record<string, unknown>),
                  retained: {
                    ...(entry.value as { retained: Record<string, unknown> })
                      .retained,
                    keys: { kind: 'returned', value: 0 },
                  },
                },
              }
            : entry,
        ),
    },
    {
      name: 'rejects failed update bookkeeping that drops a peer',
      law: indexDiagnosticLaw,
      history: {
        constructed:
          'BTreeIndex development update new fault diagnostic with shared peers',
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint ===
          'update expression outcome and legal continuation'
            ? {
                ...entry,
                value: {
                  ...(entry.value as Record<string, unknown>),
                  retained: {
                    ...(entry.value as { retained: Record<string, unknown> })
                      .retained,
                    exact: [],
                  },
                },
              }
            : entry,
        ),
    },
    {
      name: 'rejects a missing removal warning',
      law: indexDiagnosticLaw,
      history: {
        constructed: 'BasicIndex production removal fault diagnostic',
      },
      corrupt: (trace) =>
        trace.map((entry) => ({
          ...entry,
          value: {
            ...(entry.value as Record<string, unknown>),
            warnings: [],
          },
        })),
    },
  ],
})

oracleProperty({
  id: 'index-update.range-read-reentry',
  law: {
    statement: rangeReentryLaw,
    authority:
      'IndexInterface.rangeQuery authored bounds and existing independent nested-write law; stable numeric comparisons.',
    limits:
      'Both built-in indexes; one disjoint lower-row insert/removal during boundary discovery. The read contains their common eligible keys and only keys in their eligible union, preserving range completeness without choosing snapshot timing.',
  },
  owns: [
    'src/indexes/basic-index.ts#BasicIndex.rangeQuery',
    'src/indexes/btree-index.ts#BTreeIndex.rangeQuery',
  ],
  histories: {
    arbitrary: rangeReentryArbitrary,
    fixedSeeds: [20261130],
    runs: 40,
    states: rangeReentryConstructions.map(({ name }) => name),
    constructed: rangeReentryConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelRangeReentry,
  driver: driveRangeReentry,
  reached: reachedRangeReentry,
  check: checkRangeReentry,
  calibrations: [
    ...(['empty result', 'missing common key'] as const).map((fault) => ({
      name: `rejects a range ${fault} after the real callback`,
      law: rangeReentryLaw,
      history: {
        constructed:
          'BasicIndex lower range between edge inclusive after comparison reentry',
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) => {
          const actual = entry.value as {
            reentered: boolean
            read: { value: Array<number> }
          }
          return {
            ...entry,
            value: {
              ...actual,
              read: {
                kind: 'returned',
                value:
                  fault === 'empty result' ? [] : actual.read.value.slice(1),
              },
            },
          }
        }),
    })),
    {
      name: 'rejects a range key beyond every authored bound',
      law: rangeReentryLaw,
      history: {
        constructed:
          'BasicIndex upper range outside edge inclusive after comparison reentry',
      },
      corrupt: (trace) =>
        trace.map((entry) => ({
          ...entry,
          value: {
            reentered: true,
            read: { kind: 'returned', value: [Number.MAX_VALUE] },
          },
        })),
    },
  ],
})

oracleProperty({
  id: 'index-update.prefix-read-reentry',
  law: {
    statement: prefixReentryLaw,
    authority:
      'IndexInterface.take/takeReversed exact first-n exclusive prefixes and existing independent nested-write law.',
    limits:
      'Both built-in indexes; stable numeric order, one disjoint insert/remove strictly outside the eligible side. Those histories leave eligible rows identical under both membership cuts; no snapshot timing policy is selected.',
  },
  owns: [
    'src/indexes/basic-index.ts#BasicIndex.take',
    'src/indexes/basic-index.ts#BasicIndex.takeReversed',
    'src/indexes/btree-index.ts#BTreeIndex.take',
    'src/indexes/btree-index.ts#BTreeIndex.takeReversed',
  ],
  histories: {
    arbitrary: prefixReentryArbitrary,
    fixedSeeds: [20261130],
    runs: 40,
    states: prefixReentryConstructions.map(({ name }) => name),
    constructed: prefixReentryConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelPrefixReentry,
  driver: drivePrefixReentry,
  reached: reachedPrefixReentry,
  check: checkPrefixReentry,
  calibrations: [
    {
      name: 'rejects a prefix that skipped its first eligible row',
      law: prefixReentryLaw,
      history: {
        constructed:
          'BasicIndex forward exact prefix after irrelevant remove during cursor',
      },
      corrupt: (trace) =>
        trace.map((entry) => {
          const value = entry.value as { read: { value: Array<number> } }
          return {
            ...entry,
            value: {
              reentered: true,
              read: { kind: 'returned', value: value.read.value.slice(1) },
            },
          }
        }),
    },
  ],
})

// MutableSet has insertion-order semantics before indexes impose their own key
// order. The native Set reference owns this separate substitution boundary.
oracleProperty({
  id: 'index-update.set-draft',
  law: {
    statement: setDraftLaw,
    authority:
      'MutableSet native Set substitution surface and SetDraft staging/installation contract; ECMAScript Set SameValueZero membership and insertion order.',
    limits:
      'String and numeric values including NaN and signed zero; at most three nested retained drafts, finite add/delete/clear/fork/install histories, snapshots after each action. No private representation or index representative policy is prescribed.',
  },
  owns: ['src/utils/set-draft.ts'],
  histories: {
    arbitrary: setDraftArbitrary,
    fixedSeeds: [20261130],
    runs: 24,
    states: [...setDraftStates],
    constructed: setDraftStates.map((name) => ({
      name,
      enters: [name],
      build: (history) => history,
    })),
  },
  model: modelSetDraft,
  driver: driveSetDraft,
  reached: reachedSetDraft,
  check: checkSetDraft,
  calibrations: [
    {
      name: 'rejects an incorrect staged membership count',
      law: setDraftLaw,
      history: { constructed: setDraftStates[0] },
      corrupt: (trace) =>
        trace.map((entry, at) =>
          at === 0 ? { ...entry, value: { levels: [], result: false } } : entry,
        ),
    },
  ],
})

// The declared MutableMap surface includes returns and insertion order that
// sorted index reads cannot expose. Keep that helper judgment in this owner.
oracleProperty({
  id: 'index-update.map-draft',
  law: {
    statement: mapDraftLaw,
    authority:
      'MutableMap native Map substitution surface and MapDraft insertion-order/staging contract; ECMAScript Map deletion results, values, SameValueZero keys and insertion order.',
    limits:
      'Scalar string/numeric keys and scalar/undefined values, including NaN and signed zero. One open draft, at most40 authored set/delete/clear/install actions and a final installation. Read active drafts and retained sources after each action; end old-draft reads at install and compare the immediate source. No editable/adopt callbacks, work bound, nested drafts, external source writes, mutation during iteration or retained installed-draft handle claim.',
  },
  owns: [
    'src/utils/map-draft.ts#MapDraft.constructor',
    'src/utils/map-draft.ts#MapDraft.get',
    'src/utils/map-draft.ts#MapDraft.has',
    'src/utils/map-draft.ts#MapDraft.set',
    'src/utils/map-draft.ts#MapDraft.delete',
    'src/utils/map-draft.ts#MapDraft.clear',
    'src/utils/map-draft.ts#MapDraft.entries',
    'src/utils/map-draft.ts#MapDraft.keys',
    'src/utils/map-draft.ts#MapDraft.install',
  ],
  histories: {
    arbitrary: mapDraftArbitrary,
    fixedSeeds: [20261201],
    runs: 100,
    states: mapDraftConstructions.map(({ name }) => name),
    constructed: mapDraftConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelMapDraft,
  driver: driveMapDraft,
  reached: reachedMapDraft,
  check: checkMapDraft,
  calibrations: [
    {
      name: 'rejects an undefined absent-deletion result',
      law: mapDraftLaw,
      history: { constructed: 'absent deletion before edits' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'map action 0:delete'
            ? {
                ...entry,
                value: {
                  ...(entry.value as MapDraftCut),
                  result: 'undefined:undefined',
                },
              }
            : entry,
        ),
    },
    {
      name: 'rejects duplicate ordered entries after overwrite',
      law: mapDraftLaw,
      history: { constructed: 'overwrite of an installed key' },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== 'map action 0:set') return entry
          const value = structuredClone(entry.value) as MapDraftCut
          value.draft!.entries.push(value.draft!.entries[0]!)
          value.draft!.keys.push(value.draft!.keys[0]!)
          return { ...entry, value }
        }),
    },
    {
      name: 'rejects lost installed reinsertion order',
      law: mapDraftLaw,
      history: { constructed: 'installation after source key reinsertion' },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== 'map action 2:install') return entry
          const value = structuredClone(entry.value) as MapDraftCut
          value.source.entries.reverse()
          value.source.keys.reverse()
          return { ...entry, value }
        }),
    },
  ],
})

oracleProperty({
  id: 'index-update.old-membership',
  law: {
    statement: oldMembershipLaw,
    authority:
      'AGENTS fail-fast-before-established-state rule; keyed derived-multimap ownership; valid absent and identical membership removal rules; published diagnostic site268.',
    limits:
      'Owned-key remove/update, numeric keys and values, comparator-equal exact-different old values, another existing comparator group and missing exact values, with two to six peers. Update candidates may differ, equal the current value or equal the claimed old value. Development, production and process-free hosts. No absent-update or competing-write outcome policy.',
  },
  owns: [
    'src/indexes/basic-index.ts#BasicIndex.remove',
    'src/indexes/basic-index.ts#BasicIndex.update',
    'src/indexes/btree-index.ts#BTreeIndex.remove',
    'src/indexes/btree-index.ts#BTreeIndex.update',
    'src/indexes/base-index.ts#indexOldValueMismatch',
  ],
  histories: {
    arbitrary: oldMembershipArbitrary,
    fixedSeeds: [20261130],
    runs: 16,
    states: oldMembershipConstructions.map(({ name }) => name),
    constructed: oldMembershipConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelOldMembership,
  driver: driveOldMembership,
  reached: reachedOldMembership,
  check: checkOldMembership,
  calibrations: [
    {
      name: 'rejects releasing old membership before rejection',
      law: oldMembershipLaw,
      history: {
        constructed: 'BTreeIndex development old membership wrong exact',
      },
      corrupt: (trace) =>
        trace.map((entry, at) =>
          at === 0 ? { ...entry, value: { rows: { count: 0 } } } : entry,
        ),
    },
  ],
})

// Absence leaves admission open; the existing keyed-row law still governs each outcome.
oracleProperty({
  id: 'index-update.absent-update-coherence',
  law: {
    statement: absentUpdateLaw,
    authority:
      'IndexInterface keyed-row exact/count/complete traversal and relational-domain admission contracts; AGENTS rejection before established-state release.',
    limits:
      'Both built-ins, absent keys, number/Date rows, same-domain and cross-domain candidates, one to five original rows. Allows coherent no-op, rejection and insertion; no absent-update admission policy or competing-write outcome is selected. All three allowed traces calibrate the shared comparison.',
  },
  owns: [
    'src/indexes/basic-index.ts#BasicIndex.update',
    'src/indexes/btree-index.ts#BTreeIndex.update',
  ],
  histories: {
    arbitrary: absentUpdateArbitrary,
    fixedSeeds: [20261130],
    runs: 24,
    states: absentUpdateConstructions.map(({ name }) => name),
    constructed: absentUpdateConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelAbsentUpdate,
  driver: driveAbsentUpdate,
  reached: reachedAbsentUpdate,
  check: checkAbsentUpdate,
  calibrations: [
    {
      name: 'rejects a returned count inconsistent with exact membership',
      law: absentUpdateLaw,
      history: {
        constructed:
          'BasicIndex absent update coherence number to other domain',
      },
      corrupt: (trace) =>
        trace.map((entry, at) =>
          at === 0
            ? { ...entry, value: { result: 'returned', rows: { count: -1 } } }
            : entry,
        ),
    },
  ],
})

// The row-table check and the gap framework's same-history work comparison
// share generated synchronous repeated writes. Their judgments stay separate.
oracleProperty({
  id: 'index-update.prepared-repeated-work',
  work: { ratio: 1 },
  law: {
    statement: preparedWorkLaw,
    authority:
      'IndexInterface multimap contract; BaseIndex.preparePublication retained-read isolation. The existing 2026-11-12 oracle work decision separately preserves speed-only savings against the unmodified same-history execution.',
    limits:
      'Both built-in indexes, finite numeric rows, 16 to 48 initial rows and one to six private writes, anchored comparator-equal exact-bucket swaps, or exact-bucket retire/reuse pairs before clear. Synchronous same-history work is compared only under gap instrumentation. No comparator call-count, editable identity, elapsed time or absolute complexity bound.',
  },
  owns: [
    'src/indexes/basic-index.ts',
    'src/indexes/btree-index.ts',
    'src/utils/map-draft.ts',
    'src/utils/set-draft.ts',
  ],
  histories: {
    arbitrary: preparedWorkArbitrary,
    fixedSeeds: [20261201],
    runs: 100,
    states: preparedWorkConstructions.map(({ name }) => name),
    constructed: preparedWorkConstructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
  },
  model: modelPreparedWork,
  driver: drivePreparedWork,
  reached: reachedPreparedWork,
  check: checkPreparedWork,
  calibrations: [
    {
      name: 'rejects an omitted comparator-equal swap checkpoint',
      law: preparedWorkLaw,
      history: {
        constructed: 'BTreeIndex: repeated comparator-equal exact-bucket swaps',
      },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== 'private write 0'),
    },
    {
      name: 'rejects a lost installed row after repeated private writes',
      law: preparedWorkLaw,
      history: { constructed: 'BasicIndex: repeated same-bucket adds' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'installed repeated writes'
            ? {
                ...entry,
                value: { count: 0, forward: [], reverse: [], exact: [] },
              }
            : entry,
        ),
    },
  ],
})
