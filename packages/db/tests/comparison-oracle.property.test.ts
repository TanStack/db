import { beforeEach, describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { Temporal } from 'temporal-polyfill'
import {
  areValuesEqual,
  ascComparator,
  defaultComparator,
  descComparator,
  makeComparator,
  normalizeValue,
} from '../src/utils/comparison'
import { DEFAULT_COMPARE_OPTIONS } from '../src/utils'
import { compileExpression } from '../src/query/compiler/evaluators.js'
import { eq, gt, gte, lt, lte } from '../src/query/builder/functions.js'
import { PropRef } from '../src/query/ir.js'
import {
  differs,
  oracleProperty,
  oracleReplayRequested,
  pass,
} from './oracle-config.js'
import { defaultOpts, lexicalOpts } from './comparison-options.js'
import { rejection } from './calibration-rejection.js'
import { nativeCampaignReceipt } from './native-campaign-receipt'
import {
  checkWithOriginalFailure,
  failureCheckpoint,
} from './comparison-failure-support'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from './oracle-assertion-adapter'
import {
  arbitraryChangedBytes,
  arbitraryComparableArray,
  arbitraryComparablePrimitive,
  arbitraryDate,
  arbitraryNonFiniteInput,
  arbitrarySameTypeArray,
  arbitrarySameTypePair,
  arbitrarySameTypeTriple,
  assertChangedBytes,
  assertNonFiniteOrder,
  assertTransitive,
  assertValidComparison,
  checkAntisymmetry,
  sign,
} from './comparison-laws-oracle'
import type { CompareOptions } from '../src/query/builder/types'
import type { ComparisonFailure } from './comparison-failure-support'
/**
 * Comparison defines the order and equality domains used by queries and
 * indexes. The laws are reflexivity, deterministic sign, antisymmetry, and
 * transitivity under one resolved option set. Null placement, direction, and
 * lexical/locale string modes are independent axes. In the bounded default
 * ascending domain below, NaN and invalid Dates share one non-finite order
 * position and follow finite values; null remains first. The published NaN
 * ordering change in `packages/db/CHANGELOG.md` (#1582) establishes that law
 * for ordinary numbers and Dates in the transferred unit-test domain.
 *
 * Authority: `OrderByOptions` and `CompareOptions` in the query builder's
 * option types declare these modes. The index comparator contract accepts
 * numeric signs, including signed infinity, and rejects NaN or non-numbers.
 *
 * The model uses direct primitive, Date, array, and byte comparisons from the
 * declared domain. It excludes unrelated object identities because production
 * intentionally assigns those a creation-order ID. The non-finite model uses
 * input tags and finite epoch-day values, rather than the production
 * unorderable classifier. It covers number-only and Date-only sorts with
 * optional null. The last section of this file states the order of two values
 * of different kinds and how the index scope relates to the values scope;
 * query and index receiving paths are not claimed.
 * The order axioms hold for any consistent order, so the last section states
 * which order is owed: the configured collation for two strings, the first
 * differing element for two arrays, and identity for symbols, which follow
 * numbers. Its models read only the generated history.
 * Equality laws separately cover normalized value classes and changed-byte
 * controls. Comparator signs reject NaN and non-number results before
 * reduction. Signed infinity is a valid comparator result, including for
 * custom string collation.
 *
 * Binary normalization has a narrower, established contract: equal byte
 * contents produce one Map key, different contents remain distinct, and a
 * user string cannot alias that key. This follows the binary-ID equality fix
 * recorded in `packages/db/CHANGELOG.md` (#779). The bounded key-size and
 * indexed-byte checks retain the regression contract introduced with #1797;
 * they constrain this internal utility, not a public serialized format or a
 * universal performance bound. The 32-character margin is the existing
 * constant-overhead budget for the sampled 0..200-byte keys.
 */

const nullsLastOpts: CompareOptions = {
  direction: `asc`,
  nulls: `last`,
  stringSort: `locale`,
}

// These properties judge immediate comparator and normalization results; there
// is no mutable history or cleanup. Each function return is its observation cut.
// The fixed campaign preserves one sample set, while the random campaign explores
// new values. Copy complete printed Replay: coordinates, including
// TANSTACK_DB_ORACLE_UNIT, for a current generated replay. The original pre-unit
// example below has no construction prefix; its path needs no shift when adding
// UNIT='random seed: generated' to replay that source revision:
// TANSTACK_DB_ORACLE_PROPERTY=comparison.1 TANSTACK_DB_ORACLE_SEED=123
// TANSTACK_DB_ORACLE_PATH='0:0' pnpm --filter @tanstack/db exec vitest run
// --configLoader runner tests/comparison-oracle.property.test.ts.
const fixedSeed = 20260911
const campaignRuns = 100
// Each property registers as `comparison.<number>`, in file order. A path
// replay selects one with TANSTACK_DB_ORACLE_PROPERTY=comparison.<number>.
let nextPropertyId = 0

function comparisonProperty<
  Ts extends [unknown, ...Array<unknown>],
>(arbitraries: { [K in keyof Ts]: fc.Arbitrary<Ts[K]> }): (
  name: string,
  check: (...values: Ts) => void,
) => void {
  return (name: string, check: (...values: Ts) => void): void => {
    const id = ++nextPropertyId
    const property = `comparison.${id}`
    const label = `${id}: ${name}`
    const arbitrary = fc.tuple<Ts>(...arbitraries)
    const checkValues = (values: Ts) => {
      check(...values)
    }

    describe(label, () => {
      let originalFailure: ComparisonFailure | undefined
      let reducedFailure: ComparisonFailure | undefined
      let replayCalls = 0
      beforeEach(() => {
        originalFailure = undefined
        reducedFailure = undefined
        replayCalls = 0
      })
      nativeCampaignReceipt<Ts>((result) => {
        if (!result.failed) return
        if (
          !originalFailure ||
          !reducedFailure ||
          result.counterexamplePath === null
        )
          throw new Error(
            `${label}: failing run lost its primary comparison failure`,
          )
        const replay = checkWithOriginalFailure(arbitrary, checkValues, {
          seed: result.seed,
          path: result.counterexamplePath,
          numRuns: 1,
          endOnFailure: true,
          examples: result.runConfiguration.examples,
        })
        const reproduced =
          replay.result.failed &&
          replay.original?.checkpoint === originalFailure.checkpoint &&
          replay.reduced?.checkpoint === originalFailure.checkpoint
        throw new Error(
          `${label}: ${originalFailure.checkpoint} failed at the function-return checkpoint; ` +
            `reduction ${reducedFailure.checkpoint === originalFailure.checkpoint ? 'kept' : 'changed'} the original violation; ` +
            `seed ${result.seed}, path ${result.counterexamplePath}; ` +
            `direct replay ${reproduced ? 'reproduced' : 'did not reproduce'} that violation.\n${String(result.errorInstance)}`,
          { cause: originalFailure.error },
        )
      })
      oracleProperty({
        id: property,
        law: {
          statement: name,
          authority:
            'OrderByOptions, CompareOptions and the comparison, binary normalization and non-finite ordering contracts stated by the named comparison-laws-oracle companion',
          limits:
            'The unchanged bounded same-type and normalization grammars; unrelated object identity order and query/index receiving paths remain outside these properties, and the order across kinds section owns mixed-type order.',
        },
        // What this oracle owns: the comparison and normalization functions in
        // utils/comparison.ts, which the comparison-laws-oracle companion's
        // checks and models judge through this file's properties.
        owns: [`src/utils/comparison.ts`],
        // Two numbers compare without the general rules, with the same sign.
        // No law can see that shortcut, so the gap check judges it by work:
        // a mutant that drops it evaluates 1.714 times the production sites
        // in the reflexivity campaign.
        work: { ratio: 1.71 },
        histories: { arbitrary, runs: campaignRuns, fixedSeeds: [fixedSeed] },
        resolve: (history) => ({ history }),
        model: recordedAssertionJudgment,
        driver: (plan, observe) =>
          recordAssertionJudgment(property, plan, observe, () => {
            if (oracleReplayRequested() && replayCalls++ > 0) return
            try {
              checkValues(plan.history)
            } catch (error) {
              const failure = { checkpoint: failureCheckpoint(error), error }
              originalFailure ??= failure
              if (failure.checkpoint !== originalFailure.checkpoint) return
              reducedFailure = failure
              rejectAt(
                failure.checkpoint,
                error instanceof Error
                  ? error
                  : new Error(String(error), { cause: error }),
              )
            }
          }),
        check: forwardAssertionJudgment,
      })
    })
  }
}

describe(`ascComparator property-based tests`, () => {
  describe(`comparator laws`, () => {
    comparisonProperty([arbitraryComparablePrimitive])(
      `reflexivity: compare(a, a) === 0`,
      (a) => {
        expect(ascComparator(a, a, defaultOpts)).toBe(0)
      },
    )

    comparisonProperty([arbitrarySameTypePair])(
      `antisymmetry: sign(compare(a, b)) === -sign(compare(b, a)) for same types`,
      ([a, b]) => {
        const ab = ascComparator(a, b, defaultOpts)
        const ba = ascComparator(b, a, defaultOpts)
        expect(checkAntisymmetry(ab, ba)).toBe(true)
      },
    )

    comparisonProperty([arbitrarySameTypeTriple])(
      `transitivity: if a <= b and b <= c then a <= c (same types)`,
      ([a, b, c]) => {
        const ab = ascComparator(a, b, defaultOpts)
        const bc = ascComparator(b, c, defaultOpts)
        const ac = ascComparator(a, c, defaultOpts)
        assertTransitive(ab, bc, ac)
      },
    )

    comparisonProperty([arbitrarySameTypePair])(
      `consistency: compare(a, b) always returns the same value`,
      ([a, b]) => {
        const result1 = ascComparator(a, b, defaultOpts)
        const result2 = ascComparator(a, b, defaultOpts)
        assertValidComparison(result1)
        assertValidComparison(result2)
        expect(result1).toBe(result2)
      },
    )
  })

  describe(`null handling`, () => {
    comparisonProperty([arbitraryComparablePrimitive])(
      `nulls first: null comes before any non-null value`,
      (a) => {
        expect(ascComparator(null, a, defaultOpts)).toBeLessThan(0)
        expect(ascComparator(a, null, defaultOpts)).toBeGreaterThan(0)
      },
    )

    comparisonProperty([arbitraryComparablePrimitive])(
      `nulls last: null comes after any non-null value`,
      (a) => {
        expect(ascComparator(null, a, nullsLastOpts)).toBeGreaterThan(0)
        expect(ascComparator(a, null, nullsLastOpts)).toBeLessThan(0)
      },
    )

    comparisonProperty([fc.constant(null), fc.constant(null)])(
      `null equals null`,
      (a, b) => {
        expect(ascComparator(a, b, defaultOpts)).toBe(0)
      },
    )

    comparisonProperty([fc.constant(undefined), fc.constant(undefined)])(
      `undefined equals undefined`,
      (a, b) => {
        expect(ascComparator(a, b, defaultOpts)).toBe(0)
      },
    )

    comparisonProperty([
      fc.constantFrom(null, undefined),
      fc.constantFrom(null, undefined),
    ])(`null and undefined are treated the same for comparison`, (a, b) => {
      // Both null and undefined are treated as "null-ish" values
      expect(ascComparator(a, b, defaultOpts)).toBe(0)
    })
  })

  describe(`string comparison`, () => {
    comparisonProperty([fc.string()])(
      `locale sort: reflexivity holds for strings`,
      (a) => {
        expect(ascComparator(a, a, defaultOpts)).toBe(0)
      },
    )

    comparisonProperty([fc.string(), fc.string()])(
      `lexical sort: antisymmetry holds for strings`,
      (a, b) => {
        const ab = ascComparator(a, b, lexicalOpts)
        const ba = ascComparator(b, a, lexicalOpts)
        expect(checkAntisymmetry(ab, ba)).toBe(true)
      },
    )
  })

  describe(`array comparison`, () => {
    comparisonProperty([arbitraryComparableArray])(
      `reflexivity: compare(arr, arr) === 0`,
      (arr) => {
        expect(ascComparator(arr, arr, defaultOpts)).toBe(0)
      },
    )

    comparisonProperty([arbitrarySameTypeArray])(
      `antisymmetry for arrays of same element type`,
      ([a, b]) => {
        const ab = ascComparator(a, b, defaultOpts)
        const ba = ascComparator(b, a, defaultOpts)
        expect(checkAntisymmetry(ab, ba)).toBe(true)
      },
    )

    comparisonProperty([fc.array(fc.integer(), { maxLength: 5 })])(
      `arrays with same elements compare equal`,
      (arr) => {
        const copy = [...arr]
        expect(ascComparator(arr, copy, defaultOpts)).toBe(0)
      },
    )

    comparisonProperty([
      fc.array(fc.integer(), { minLength: 1, maxLength: 5 }),
    ])(`shorter prefix array comes before longer array`, (arr) => {
      const prefix = arr.slice(0, -1)
      if (prefix.length < arr.length) {
        expect(ascComparator(prefix, arr, defaultOpts)).toBeLessThan(0)
        expect(ascComparator(arr, prefix, defaultOpts)).toBeGreaterThan(0)
      }
    })
  })

  describe(`date comparison`, () => {
    comparisonProperty([arbitraryDate])(
      `reflexivity: compare(date, date) === 0`,
      (date) => {
        expect(ascComparator(date, date, defaultOpts)).toBe(0)
      },
    )

    comparisonProperty([arbitraryDate, arbitraryDate])(
      `antisymmetry for dates`,
      (a, b) => {
        const ab = ascComparator(a, b, defaultOpts)
        const ba = ascComparator(b, a, defaultOpts)
        expect(checkAntisymmetry(ab, ba)).toBe(true)
      },
    )

    comparisonProperty([arbitraryDate])(
      `dates with same time compare equal`,
      (date) => {
        const copy = new Date(date.getTime())
        expect(ascComparator(date, copy, defaultOpts)).toBe(0)
      },
    )

    comparisonProperty([
      // Bounded valid dates keep every later date valid after the offset, so
      // each generated pair checks the order. fast-check 4 draws Invalid Dates
      // unless noInvalidDate is set, and such a draw would check nothing.
      fc.date({
        noInvalidDate: true,
        min: new Date(0),
        max: new Date(`2100-01-01`),
      }),
      fc.integer({ min: 1, max: 1000000 }),
    ])(`earlier date comes before later date`, (date, offset) => {
      const later = new Date(date.getTime() + offset)
      expect(ascComparator(date, later, defaultOpts)).toBeLessThan(0)
      expect(ascComparator(later, date, defaultOpts)).toBeGreaterThan(0)
    })
  })

  describe(`number comparison`, () => {
    comparisonProperty([fc.integer()])(`reflexivity for integers`, (n) => {
      expect(ascComparator(n, n, defaultOpts)).toBe(0)
    })

    comparisonProperty([fc.double({ noNaN: true, noDefaultInfinity: true })])(
      `reflexivity for doubles`,
      (n) => {
        expect(ascComparator(n, n, defaultOpts)).toBe(0)
      },
    )

    comparisonProperty([fc.integer(), fc.integer()])(
      `integer ordering is correct`,
      (a, b) => {
        const result = ascComparator(a, b, defaultOpts)
        if (a < b) {
          expect(result).toBeLessThan(0)
        } else if (a > b) {
          expect(result).toBeGreaterThan(0)
        } else {
          expect(result).toBe(0)
        }
      },
    )
  })
})

const comparisonAuthority =
  'OrderByOptions, CompareOptions and the comparison, binary normalization and non-finite ordering contracts stated by the named comparison-laws-oracle companion'

describe(`NaN and invalid Date default-order refinement`, () => {
  oracleProperty({
    id: `comparison.non-finite-witnesses`,
    law: {
      statement: `The default comparator refines the tagged finite and non-finite order: NaN and invalid Dates share one position after finite values, and null stays first.`,
      authority: comparisonAuthority,
      limits: `The three fixed legacy witnesses: duplicate NaN among finite numbers, NaN with null, and one invalid Date beside a valid one.`,
    },
    owns: [`src/utils/comparison.ts`],
    histories: [
      `reconstructs the finite, duplicate NaN, null, and invalid Date witnesses`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `comparison.non-finite-witnesses`,
        plan,
        observe,
        () => {
          assertNonFiniteOrder({
            family: `number`,
            finiteDays: [3, 1, 5],
            unorderedCount: 2,
            includeNull: false,
          })
          assertNonFiniteOrder({
            family: `number`,
            finiteDays: [5, 1],
            unorderedCount: 1,
            includeNull: true,
          })
          assertNonFiniteOrder({
            family: `date`,
            finiteDays: [19_358], // 2023-01-01, the legacy valid-Date operand.
            unorderedCount: 1,
            includeNull: false,
          })
        },
      ),
    check: forwardAssertionJudgment,
    // Each calibration replays its old body: a wrong comparison or default
    // sort must make the shared non-finite order check throw, and the wrong
    // answer must have been reached.
    calibrations: [
      {
        name: `rejects a wrong comparison that ties non-finite and finite values`,
        law: `comparison.non-finite-witnesses`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `comparison.non-finite-witnesses`,
            plan,
            observe,
            () => {
              const rejections: Array<Error> = []
              for (const family of [`number`, `date`] as const) {
                let reachedFault = false
                const faultyComparator = (
                  a: number | Date | null,
                  b: number | Date | null,
                ) => {
                  const faultApplies =
                    family === `number`
                      ? typeof a === `number` &&
                        Number.isNaN(a) &&
                        typeof b === `number` &&
                        Number.isFinite(b)
                      : a instanceof Date &&
                        Number.isNaN(a.getTime()) &&
                        b instanceof Date &&
                        Number.isFinite(b.getTime())
                  if (faultApplies) {
                    reachedFault = true
                    return 0
                  }
                  return ascComparator(a, b, DEFAULT_COMPARE_OPTIONS)
                }
                rejections.push(
                  rejection(
                    () => true,
                    () =>
                      assertNonFiniteOrder(
                        {
                          family,
                          finiteDays: [1],
                          unorderedCount: 1,
                          includeNull: false,
                        },
                        faultyComparator,
                      ),
                  ),
                )
                expect(reachedFault).toBe(true)
              }
              rejectAt(
                `calibration: a comparison that ties non-finite and finite values`,
                rejections[0]!,
              )
            },
          ),
      },
      {
        name: `rejects a default sort that ties NaN to finite values`,
        law: `comparison.non-finite-witnesses`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `comparison.non-finite-witnesses`,
            plan,
            observe,
            () => {
              let reachedFault = false
              const faultySort = (
                a: number | Date | null,
                b: number | Date | null,
              ) => {
                if (typeof a === `number` && Number.isNaN(a)) {
                  reachedFault = true
                  return 0
                }
                if (typeof b === `number` && Number.isNaN(b)) {
                  reachedFault = true
                  return 0
                }
                return defaultComparator(a, b)
              }
              const rejected = rejection(
                () => true,
                () =>
                  assertNonFiniteOrder(
                    {
                      family: `number`,
                      finiteDays: [3, 1, 5],
                      unorderedCount: 2,
                      includeNull: false,
                    },
                    (a, b) => ascComparator(a, b, DEFAULT_COMPARE_OPTIONS),
                    faultySort,
                  ),
              )
              expect(reachedFault).toBe(true)
              rejectAt(
                `calibration: a default sort that ties NaN to finite values`,
                rejected,
              )
            },
          ),
      },
    ],
  })

  comparisonProperty([arbitraryNonFiniteInput])(
    `default comparator refines tagged finite and non-finite order`,
    (input) => assertNonFiniteOrder(input),
  )
})

describe(`descComparator property-based tests`, () => {
  comparisonProperty([arbitrarySameTypePair])(
    `descComparator reverses ascComparator ordering (same types)`,
    ([a, b]) => {
      const asc = ascComparator(a, b, defaultOpts)
      const desc = descComparator(a, b, defaultOpts)
      expect(checkAntisymmetry(asc, desc)).toBe(true)
    },
  )

  comparisonProperty([arbitraryComparablePrimitive])(
    `reflexivity: descComparator(a, a) === 0`,
    (a) => {
      expect(descComparator(a, a, defaultOpts)).toBe(0)
    },
  )

  comparisonProperty([fc.integer({ min: 1 })])(
    `nulls first in desc: null sorts before non-null values`,
    (a) => {
      // With nulls: 'first', null should come before non-null values in sorted output
      // If compare(a, b) < 0, then a comes before b in the result
      const result = descComparator(null, a, defaultOpts)
      expect(result).toBeLessThan(0)
    },
  )
})

describe(`makeComparator property-based tests`, () => {
  comparisonProperty([
    arbitrarySameTypePair,
    fc.constantFrom(`asc`, `desc`),
    fc.constantFrom(`first`, `last`),
  ])(
    `makeComparator produces valid comparator for any options (same types)`,
    ([a, b], direction, nulls) => {
      const opts: CompareOptions = {
        direction: direction,
        nulls: nulls,
        stringSort: `locale`,
      }
      const comparator = makeComparator(opts)

      // Reflexivity
      expect(comparator(a, a)).toBe(0)

      // Antisymmetry
      const ab = comparator(a, b)
      const ba = comparator(b, a)
      expect(checkAntisymmetry(ab, ba)).toBe(true)
    },
  )

  oracleProperty({
    id: `comparison.signed-infinity-custom`,
    law: {
      statement: `A comparator made with a valid custom string comparison preserves that comparison's signed infinity and stays antisymmetric.`,
      authority: comparisonAuthority,
      limits: `One custom comparison over the strings a and b that returns -Infinity, 0 or Infinity.`,
    },
    owns: [`src/utils/comparison.ts`],
    histories: [
      `preserves signed infinity from a valid custom string comparator`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `comparison.signed-infinity-custom`,
        plan,
        observe,
        () => {
          const comparator = makeComparator({
            ...defaultOpts,
            stringSort: `custom`,
            compare: (a, b) => (a === b ? 0 : a < b ? -Infinity : Infinity),
          })
          expect(comparator(`a`, `b`)).toBe(-Infinity)
          expect(comparator(`b`, `a`)).toBe(Infinity)
          expect(comparator(`a`, `a`)).toBe(0)
          expect(
            checkAntisymmetry(comparator(`a`, `b`), comparator(`b`, `a`)),
          ).toBe(true)
        },
      ),
    check: forwardAssertionJudgment,
  })
})

describe(`normalizeValue property-based tests`, () => {
  comparisonProperty([arbitraryDate])(
    `dates normalize to their timestamp`,
    (date) => {
      expect(normalizeValue(date)).toBe(date.getTime())
    },
  )

  comparisonProperty([fc.uint8Array({ minLength: 0, maxLength: 128 })])(
    `small Uint8Arrays normalize to a stable key`,
    (arr) => {
      const normalized = normalizeValue(arr)
      expect(typeof normalized).toBe(`string`)
      expect(normalized).toBe(normalizeValue(new Uint8Array(arr)))
    },
  )

  comparisonProperty([fc.uint8Array({ minLength: 129, maxLength: 200 })])(
    `large Uint8Arrays normalize to a stable linear-size key`,
    (arr) => {
      const normalized = normalizeValue(arr)
      expect(typeof normalized).toBe(`string`)
      expect(normalized).toBe(normalizeValue(new Uint8Array(arr)))
      expect((normalized as string).length - arr.length).toBeLessThan(32)
    },
  )

  comparisonProperty([fc.string()])(
    `strings preserve equality after normalization`,
    (str) => {
      expect(normalizeValue(str)).toBe(normalizeValue(`${str}`))
    },
  )

  comparisonProperty([fc.integer()])(`integers pass through unchanged`, (n) => {
    expect(normalizeValue(n)).toBe(n)
  })

  comparisonProperty([fc.uint8Array({ minLength: 0, maxLength: 128 })])(
    `binary keys cannot collide with user strings`,
    (arr) => {
      const normalized = normalizeValue(arr)
      expect(normalizeValue(normalized)).not.toBe(normalized)
    },
  )
})

describe(`areValuesEqual property-based tests`, () => {
  comparisonProperty([fc.uint8Array({ minLength: 0, maxLength: 50 })])(
    `Uint8Arrays with same content are equal`,
    (arr) => {
      const copy = new Uint8Array(arr)
      expect(areValuesEqual(arr, copy)).toBe(true)
    },
  )

  comparisonProperty([arbitraryChangedBytes])(
    `Uint8Arrays with different content are not equal`,
    (sample) => {
      assertChangedBytes(sample, areValuesEqual)
    },
  )

  comparisonProperty([fc.integer()])(
    `reference equality for primitives`,
    (n) => {
      expect(areValuesEqual(n, n)).toBe(true)
    },
  )

  comparisonProperty([fc.integer(), fc.integer()])(
    `different integers are not equal`,
    (a, b) => {
      if (a !== b) {
        expect(areValuesEqual(a, b)).toBe(false)
      }
    },
  )
})

/**
 * Temporal ordering uses calendar position or instant. The published #1519
 * contract gives PlainDate calendar order
 * and ZonedDateTime instant order even when zones differ. These models use
 * supplied ISO date fields and epoch-nanosecond offsets; neither asks the
 * production comparator or Temporal's static compare for an expected sign.
 *
 * Legal inputs are ISO PlainDates from years 2000..2030 with days 1..28 and
 * ZonedDateTimes within two seconds of a fixed instant in four offset zones.
 * Equal-value branches construct separate objects, and the zoned branch forces
 * different zones at the same instant. The production path is the exported
 * `ascComparator` under default options; each return is the observation
 * checkpoint. This production path makes no indexed or public-query claim.
 */
type IsoDateFields = { year: number; month: number; day: number }
type PlainDateOrderInput = { left: IsoDateFields; right: IsoDateFields }

function modelPlainDateSign(
  left: IsoDateFields,
  right: IsoDateFields,
): -1 | 0 | 1 {
  for (const field of [`year`, `month`, `day`] as const) {
    if (left[field] < right[field]) return -1
    if (left[field] > right[field]) return 1
  }
  return 0
}

function assertPlainDateOrder(input: PlainDateOrderInput): void {
  const left = new Temporal.PlainDate(
    input.left.year,
    input.left.month,
    input.left.day,
  )
  const right = new Temporal.PlainDate(
    input.right.year,
    input.right.month,
    input.right.day,
  )
  const expected = modelPlainDateSign(input.left, input.right)
  const actual = ascComparator(left, right, DEFAULT_COMPARE_OPTIONS)
  const reverse = ascComparator(right, left, DEFAULT_COMPARE_OPTIONS)
  expect(sign(actual)).toBe(expected)
  expect(sign(reverse)).toBe(expected === 0 ? 0 : -expected)
  if (expected === 0) {
    // The old unit block asserted an exact zero for two distinct instances.
    expect(left).not.toBe(right)
    expect(actual).toBe(0)
    expect(reverse).toBe(0)
  }
}

const arbitraryIsoDateFields: fc.Arbitrary<IsoDateFields> = fc.record({
  year: fc.integer({ min: 2000, max: 2030 }),
  month: fc.integer({ min: 1, max: 12 }),
  day: fc.integer({ min: 1, max: 28 }),
})
const arbitraryPlainDateOrderInput: fc.Arbitrary<PlainDateOrderInput> =
  fc.oneof(
    fc.record({
      left: arbitraryIsoDateFields,
      right: arbitraryIsoDateFields,
    }),
    arbitraryIsoDateFields.map((fields) => ({ left: fields, right: fields })),
  )

type OffsetZone = `+00:00` | `+05:30` | `-05:00` | `+14:00`
type ZonedDateTimeOrderInput = {
  leftNanoOffset: number
  rightNanoOffset: number
  leftZone: OffsetZone
  rightZone: OffsetZone
}

// The base instant reconstructs the old 06:30 UTC / 12:00 +05:30 witness.
// Offsets are safe integers, so their ordinary numeric order is the reference
// for the generated epoch nanoseconds.
const zonedBaseEpochNanoseconds =
  BigInt(Date.UTC(2024, 0, 15, 6, 30)) * 1_000_000n

function modelNanosecondSign(left: number, right: number): -1 | 0 | 1 {
  return left < right ? -1 : left > right ? 1 : 0
}

function zonedValue(nanoOffset: number, zone: OffsetZone) {
  return Temporal.Instant.fromEpochNanoseconds(
    zonedBaseEpochNanoseconds + BigInt(nanoOffset),
  ).toZonedDateTimeISO(zone)
}

function assertZonedDateTimeOrder(
  input: ZonedDateTimeOrderInput,
  compare: (left: unknown, right: unknown) => number = (left, right) =>
    ascComparator(left, right, DEFAULT_COMPARE_OPTIONS),
): void {
  const left = zonedValue(input.leftNanoOffset, input.leftZone)
  const right = zonedValue(input.rightNanoOffset, input.rightZone)
  const expected = modelNanosecondSign(
    input.leftNanoOffset,
    input.rightNanoOffset,
  )
  const actual = compare(left, right)
  const reverse = compare(right, left)
  expect(sign(actual)).toBe(expected)
  expect(sign(reverse)).toBe(expected === 0 ? 0 : -expected)
  if (expected === 0) {
    expect(actual).toBe(0)
    expect(reverse).toBe(0)
    if (input.leftZone !== input.rightZone) {
      // A text-order mutant sees different strings for one model instant.
      expect(left.toString()).not.toBe(right.toString())
    }
  }
}

const arbitraryNanoOffset = fc.integer({
  min: -1_999_999_999,
  max: 1_999_999_999,
})
const arbitraryOffsetZone: fc.Arbitrary<OffsetZone> = fc.constantFrom(
  `+00:00`,
  `+05:30`,
  `-05:00`,
  `+14:00`,
)
const arbitraryZonedDateTimeOrderInput: fc.Arbitrary<ZonedDateTimeOrderInput> =
  fc.oneof(
    fc.record({
      leftNanoOffset: arbitraryNanoOffset,
      rightNanoOffset: arbitraryNanoOffset,
      leftZone: arbitraryOffsetZone,
      rightZone: arbitraryOffsetZone,
    }),
    fc
      .tuple(arbitraryNanoOffset, arbitraryOffsetZone, arbitraryOffsetZone)
      .filter(([, leftZone, rightZone]) => leftZone !== rightZone)
      .map(([nanoOffset, leftZone, rightZone]) => ({
        leftNanoOffset: nanoOffset,
        rightNanoOffset: nanoOffset,
        leftZone,
        rightZone,
      })),
    fc
      .tuple(
        arbitraryNanoOffset,
        fc.boolean(),
        arbitraryOffsetZone,
        arbitraryOffsetZone,
      )
      .map(([nanoOffset, forward, leftZone, rightZone]) => ({
        leftNanoOffset: nanoOffset,
        rightNanoOffset: nanoOffset + (forward ? 1 : -1),
        leftZone,
        rightZone,
      })),
  )

describe(`Temporal default-order refinement`, () => {
  oracleProperty({
    id: `comparison.temporal-witnesses`,
    law: {
      statement: `The default comparator orders ISO PlainDate values by their calendar fields and ZonedDateTime values by their instants across offset zones.`,
      authority: comparisonAuthority,
      limits: `The fixed legacy PlainDate pairs and two ZonedDateTime pairs: one instant in two zones, and adjacent nanosecond instants.`,
    },
    owns: [`src/utils/comparison.ts`],
    histories: [
      `reconstructs the three PlainDate and one ZonedDateTime assertions`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `comparison.temporal-witnesses`,
        plan,
        observe,
        () => {
          const jan = { year: 2024, month: 1, day: 1 }
          const june = { year: 2024, month: 6, day: 1 }
          assertPlainDateOrder({
            left: { year: 2023, month: 12, day: 28 },
            right: jan,
          })
          assertPlainDateOrder({ left: jan, right: june })
          assertPlainDateOrder({
            left: jan,
            right: { year: 2024, month: 1, day: 2 },
          })
          assertPlainDateOrder({ left: jan, right: jan })
          assertZonedDateTimeOrder({
            leftNanoOffset: 0,
            rightNanoOffset: 0,
            leftZone: `+00:00`,
            rightZone: `+05:30`,
          })
          assertZonedDateTimeOrder({
            leftNanoOffset: 0,
            rightNanoOffset: 1,
            leftZone: `+05:30`,
            rightZone: `+00:00`,
          })
        },
      ),
    check: forwardAssertionJudgment,
    // A wrong comparator must make the shared ZonedDateTime check throw.
    calibrations: [
      {
        name: `rejects text order for one instant shown in two zones`,
        law: `comparison.temporal-witnesses`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `comparison.temporal-witnesses`,
            plan,
            observe,
            () => {
              const sample: ZonedDateTimeOrderInput = {
                leftNanoOffset: 0,
                rightNanoOffset: 0,
                leftZone: `+00:00`,
                rightZone: `+05:30`,
              }
              const lexical = (left: unknown, right: unknown) =>
                String(left).localeCompare(String(right))
              rejectAt(
                `calibration: text order for one instant shown in two zones`,
                rejection(
                  () => true,
                  () => assertZonedDateTimeOrder(sample, lexical),
                ),
              )
            },
          ),
      },
      {
        name: `rejects millisecond truncation across adjacent instants`,
        law: `comparison.temporal-witnesses`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `comparison.temporal-witnesses`,
            plan,
            observe,
            () => {
              const sample: ZonedDateTimeOrderInput = {
                leftNanoOffset: 0,
                rightNanoOffset: 1,
                leftZone: `+05:30`,
                rightZone: `+00:00`,
              }
              const truncated = (left: unknown, right: unknown) => {
                const leftEpoch = (left as { epochNanoseconds: bigint })
                  .epochNanoseconds
                const rightEpoch = (right as { epochNanoseconds: bigint })
                  .epochNanoseconds
                return Number(leftEpoch / 1_000_000n - rightEpoch / 1_000_000n)
              }
              rejectAt(
                `calibration: millisecond truncation across adjacent instants`,
                rejection(
                  () => true,
                  () => assertZonedDateTimeOrder(sample, truncated),
                ),
              )
            },
          ),
      },
    ],
  })

  comparisonProperty([arbitraryPlainDateOrderInput])(
    `ISO PlainDate order refines supplied calendar fields`,
    assertPlainDateOrder,
  )

  comparisonProperty([arbitraryZonedDateTimeOrderInput])(
    `ZonedDateTime order refines supplied instants across offset zones`,
    assertZonedDateTimeOrder,
  )
})

/**
 * Collation, array and symbol order. The laws above hold for any consistent
 * order: a comparator that ranks arrays by length alone, or strings by code
 * unit under every mode, is reflexive, antisymmetric and transitive. These
 * three properties state which order is owed.
 *
 * For two strings the configured collation decides. `StringCollationConfig`
 * names the three: lexical is "simple character-by-character comparison",
 * locale is "locale-aware sorting" with its `locale` and `localeOptions`,
 * which are the arguments of `Intl.Collator`, and custom is the supplied
 * `compare(a: string, b: string)`. That signature also bounds the custom
 * function's calls: it receives two strings, so a pair with a number never
 * reaches it. For two arrays the first position where the elements differ
 * decides, and an array that is a proper prefix of the other comes first,
 * under either null placement. The prefix and equal-copy rules are this
 * owner's earlier array laws; "the first difference decides" follows
 * PostgreSQL's array comparison, as the query engine's value order does
 * elsewhere, and is the sentence this section adds. For symbols the retained
 * unit example in `comparison.test.ts` is the authority: a symbol ties only
 * with itself, two symbols order one way and the reverse the other way on
 * every call, and a symbol follows a number.
 *
 * The model reads only the history. Code-unit order is computed from
 * `charCodeAt`, locale order from an `Intl.Collator` built from the history's
 * locale and options, and the custom order from the history's own function,
 * which orders by length so that it agrees with neither. Array order is the
 * first non-zero element sign, else the sign of the length difference.
 * Symbols are indexes into three symbols that the driver creates for each run,
 * so the model knows identity without holding a symbol. Which of two symbols
 * comes first is the runtime's choice: the check accepts either order and
 * holds the reverse and the repeated call to it.
 *
 * The driver calls `ascComparator` forward, reversed and forward again, and
 * records each sign, or the thrown error's name, with every pair the custom
 * function received. A throw is an observation, so a comparator that throws
 * on a symbol beside a number breaks the symbol law instead of the run.
 *
 * Limits: strings over seven characters of the Basic Multilingual Plane, the
 * locales `en` and `sv`, and the `numeric` option; arrays of at most four
 * integers or nulls, not nested; unregistered symbols. The sign of a string
 * beside a number is not claimed, only that the custom function is not
 * called. The order of two values of different kinds belongs to the order
 * across kinds section below.
 */
type OrderPair =
  | { kind: `strings`; left: string; right: string }
  | { kind: `string and number`; text: string; number: number; first: boolean }
  | {
      kind: `arrays`
      left: Array<number | null>
      right: Array<number | null>
    }
  | { kind: `symbols`; left: number; right: number }
  | {
      kind: `symbol and number`
      symbol: number
      number: number
      first: boolean
    }
type OrderHistory = {
  nulls: `first` | `last`
  mode: `lexical` | `locale` | `custom`
  locale: `en` | `sv`
  numeric: boolean
  pair: OrderPair
}
type OrderSign = -1 | 0 | 1
type OwedOrder = {
  law: string
  sign: OrderSign | `either order` | `unclaimed`
  customCalls: Array<[string, string]>
}

// Lexical order: the first differing UTF-16 code unit, else the shorter string.
function codeUnitOrder(left: string, right: string): number {
  for (let index = 0; index < left.length && index < right.length; index++) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index)
    if (difference !== 0) return difference
  }
  return left.length - right.length
}

// The custom collation of every history. Length order agrees with neither
// code units nor a locale, so a result from another mode shows.
const byLength = (left: string, right: string): number =>
  left.length - right.length

function collationSign(
  left: string,
  right: string,
  { mode, locale, numeric }: Pick<OrderHistory, `mode` | `locale` | `numeric`>,
): OrderSign {
  const collations = {
    lexical: codeUnitOrder,
    locale: new Intl.Collator(locale, { numeric }).compare,
    custom: byLength,
  }
  return sign(collations[mode](left, right))
}

// Null placement and integer order for one array position.
function elementSign(
  left: number | null,
  right: number | null,
  nulls: OrderHistory[`nulls`],
): OrderSign {
  if (left === null || right === null)
    return left === right ? 0 : (left === null) === (nulls === `first`) ? -1 : 1
  return sign(left - right)
}

// `at` is the first position where the elements differ, or -1 when one array
// is a prefix of the other; the lengths decide only then.
function arrayOrder(
  left: ReadonlyArray<number | null>,
  right: ReadonlyArray<number | null>,
  nulls: OrderHistory[`nulls`],
): { at: number; sign: OrderSign } {
  const shared = Math.min(left.length, right.length)
  const signs = left
    .slice(0, shared)
    .map((element, index) => elementSign(element, right[index]!, nulls))
  const at = signs.findIndex((elementOrder) => elementOrder !== 0)
  return { at, sign: at < 0 ? sign(left.length - right.length) : signs[at]! }
}

function owedOrder({ pair, ...options }: OrderHistory): OwedOrder {
  switch (pair.kind) {
    case `strings`:
      return {
        law: `string collation`,
        sign: collationSign(pair.left, pair.right, options),
        // One call for each of the driver's three comparisons.
        customCalls:
          options.mode === `custom`
            ? [
                [pair.left, pair.right],
                [pair.right, pair.left],
                [pair.left, pair.right],
              ]
            : [],
      }
    case `string and number`:
      return { law: `string collation`, sign: `unclaimed`, customCalls: [] }
    case `arrays`:
      return {
        law: `array order`,
        sign: arrayOrder(pair.left, pair.right, options.nulls).sign,
        customCalls: [],
      }
    case `symbols`:
      return {
        law: `symbol order`,
        sign: pair.left === pair.right ? 0 : `either order`,
        customCalls: [],
      }
    case `symbol and number`:
      return {
        law: `symbol order`,
        sign: pair.first ? 1 : -1,
        customCalls: [],
      }
  }
}

// Each state is a predicate of the history alone. The string states compare
// the model's own orders: a mode, a locale or an option matters only for a
// pair that the alternatives order differently.
const orderStates = {
  localeDisagrees: `locale mode where collation and code units disagree`,
  lexicalDisagrees: `lexical mode where collation and code units disagree`,
  localeDecides: `the locale decides`,
  optionsDecide: `the locale options decide`,
  customDecides: `custom mode where length and code units disagree`,
  customMeetsNumber: `custom mode with a string and a number`,
  elementAgainstLengths: `an element decides against the lengths`,
  elementAtEqualLengths: `an element decides at equal lengths`,
  nullElement: `a null element decides`,
  prefixNullsLast: `a proper prefix under nulls last`,
  sameSymbol: `one symbol`,
  twoSymbols: `two symbols`,
  symbolAndNumber: `a symbol and a number`,
} as const

function reachedOrderStates(history: OrderHistory): Array<string> {
  const { pair, mode, nulls } = history
  const reached: Array<string> = []
  const enter = (entered: boolean, state: string) => {
    if (entered) reached.push(state)
  }
  if (pair.kind === `strings`) {
    const { left, right } = pair
    const units = sign(codeUnitOrder(left, right))
    const collated = (changes: Partial<OrderHistory>) =>
      collationSign(left, right, { ...history, mode: `locale`, ...changes })
    const disagrees = collated({}) !== units
    enter(mode === `locale` && disagrees, orderStates.localeDisagrees)
    enter(mode === `lexical` && disagrees, orderStates.lexicalDisagrees)
    enter(
      mode === `locale` &&
        collated({ locale: `en` }) !== collated({ locale: `sv` }),
      orderStates.localeDecides,
    )
    enter(
      mode === `locale` &&
        collated({ numeric: true }) !== collated({ numeric: false }),
      orderStates.optionsDecide,
    )
    enter(
      mode === `custom` && sign(byLength(left, right)) !== units,
      orderStates.customDecides,
    )
  }
  enter(
    pair.kind === `string and number` && mode === `custom`,
    orderStates.customMeetsNumber,
  )
  if (pair.kind === `arrays`) {
    const { left, right } = pair
    const { at } = arrayOrder(left, right, nulls)
    const lengths = sign(left.length - right.length)
    const longer = lengths < 0 ? right : left
    enter(
      at >= 0 && elementSign(left[at]!, right[at]!, nulls) === -lengths,
      orderStates.elementAgainstLengths,
    )
    enter(at >= 0 && lengths === 0, orderStates.elementAtEqualLengths)
    enter(
      at >= 0 && (left[at] === null || right[at] === null),
      orderStates.nullElement,
    )
    // The longer array's next element is not null, so an undefined read past
    // the shorter array's end would follow it under nulls last.
    enter(
      at < 0 &&
        lengths !== 0 &&
        nulls === `last` &&
        longer[Math.min(left.length, right.length)] !== null,
      orderStates.prefixNullsLast,
    )
  }
  if (pair.kind === `symbols`)
    reached.push(
      pair.left === pair.right
        ? orderStates.sameSymbol
        : orderStates.twoSymbols,
    )
  enter(pair.kind === `symbol and number`, orderStates.symbolAndNumber)
  return reached
}

// The grammar. Seven characters give the strings their boundaries: `a` and
// `B` order by case-insensitive letter under a locale and by code unit
// otherwise, `ä` precedes `z` in English and follows it in Swedish, and the
// digits order `10` after `9` only with the numeric option. Integers from -3
// to 3 make equal array elements common.
const arbitraryOrderText = fc.string({
  unit: fc.constantFrom(`a`, `B`, `ä`, `z`, `0`, `1`, `9`),
  maxLength: 3,
})
const arbitraryOrderNumber = fc.integer({ min: -3, max: 3 })
const arbitraryOrderElements = fc.array(
  fc.oneof(arbitraryOrderNumber, fc.constant(null)),
  { maxLength: 4 },
)
const arbitrarySymbolIndex = fc.integer({ min: 0, max: 2 })

function arbitraryOrderHistory(
  pair: fc.Arbitrary<OrderPair>,
): fc.Arbitrary<OrderHistory> {
  return fc.record({
    nulls: fc.constantFrom(`first` as const, `last` as const),
    mode: fc.constantFrom(
      `lexical` as const,
      `locale` as const,
      `custom` as const,
    ),
    locale: fc.constantFrom(`en` as const, `sv` as const),
    numeric: fc.boolean(),
    pair,
  })
}

const arbitraryStringOrderHistory = arbitraryOrderHistory(
  fc.oneof(
    fc.record({
      kind: fc.constant(`strings` as const),
      left: arbitraryOrderText,
      right: arbitraryOrderText,
    }),
    fc.record({
      kind: fc.constant(`string and number` as const),
      text: arbitraryOrderText,
      number: arbitraryOrderNumber,
      first: fc.boolean(),
    }),
  ),
)
const arbitraryArrayOrderHistory = arbitraryOrderHistory(
  fc.record({
    kind: fc.constant(`arrays` as const),
    left: arbitraryOrderElements,
    right: arbitraryOrderElements,
  }),
)
const arbitrarySymbolOrderHistory = arbitraryOrderHistory(
  fc.oneof(
    fc.record({
      kind: fc.constant(`symbols` as const),
      left: arbitrarySymbolIndex,
      right: arbitrarySymbolIndex,
    }),
    fc.record({
      kind: fc.constant(`symbol and number` as const),
      symbol: arbitrarySymbolIndex,
      number: arbitraryOrderNumber,
      first: fc.boolean(),
    }),
  ),
)

// Constructed histories keep the generated options that their state does not
// fix, and build their operands on a generated stem.
function orderText(base: OrderHistory): string {
  return base.pair.kind === `strings`
    ? base.pair.left
    : base.pair.kind === `string and number`
      ? base.pair.text
      : ``
}
function orderStem(base: OrderHistory): Array<number | null> {
  return base.pair.kind === `arrays` ? base.pair.left.slice(0, 2) : []
}
function orderSymbol(base: OrderHistory): number {
  return base.pair.kind === `symbols`
    ? base.pair.left
    : base.pair.kind === `symbol and number`
      ? base.pair.symbol
      : 0
}
function stringsHistory(
  base: OrderHistory,
  mode: OrderHistory[`mode`],
  left: string,
  right: string,
): OrderHistory {
  return { ...base, mode, pair: { kind: `strings`, left, right } }
}
function arraysHistory(
  base: OrderHistory,
  left: Array<number | null>,
  right: Array<number | null>,
): OrderHistory {
  return { ...base, pair: { kind: `arrays`, left, right } }
}

type OrderObservation = {
  forward: OrderSign | string
  reverse: OrderSign | string
  repeat: OrderSign | string
  customCalls: Array<[unknown, unknown]>
}

function orderOperands(
  pair: OrderPair,
  symbols: ReadonlyArray<symbol>,
): [unknown, unknown] {
  switch (pair.kind) {
    case `strings`:
      return [pair.left, pair.right]
    case `string and number`:
      return pair.first ? [pair.text, pair.number] : [pair.number, pair.text]
    case `arrays`:
      return [[...pair.left], [...pair.right]]
    case `symbols`:
      return [symbols[pair.left], symbols[pair.right]]
    case `symbol and number`:
      return pair.first
        ? [symbols[pair.symbol], pair.number]
        : [pair.number, symbols[pair.symbol]]
  }
}

// Production path: the exported `ascComparator` under the history's options.
// Each return is the checkpoint; the three calls are recorded together.
function driveOrder(
  plan: OrderHistory,
  observe: (checkpoint: string, value: unknown) => void,
  compare: typeof ascComparator = ascComparator,
): void {
  const customCalls: OrderObservation[`customCalls`] = []
  // A custom function can be handed a value that is not a string only by a
  // wrong comparator; the record keeps its type, which is data.
  const received = (value: unknown) =>
    typeof value === `string` || typeof value === `number`
      ? value
      : { received: typeof value }
  const collation =
    plan.mode === `custom`
      ? {
          stringSort: `custom` as const,
          compare: (left: string, right: string) => {
            customCalls.push([received(left), received(right)])
            return byLength(left, right)
          },
        }
      : plan.mode === `locale`
        ? {
            stringSort: `locale` as const,
            locale: plan.locale,
            localeOptions: { numeric: plan.numeric },
          }
        : { stringSort: `lexical` as const }
  const options: CompareOptions = {
    direction: `asc`,
    nulls: plan.nulls,
    ...collation,
  }
  const [left, right] = orderOperands(plan.pair, [
    Symbol(`first`),
    Symbol(`second`),
    Symbol(`third`),
  ])
  const signOf = (a: unknown, b: unknown): OrderSign | string => {
    try {
      const result: unknown = compare(a, b, options)
      return typeof result === `number` && !Number.isNaN(result)
        ? result < 0
          ? -1
          : result > 0
            ? 1
            : 0
        : `not a sign: ${String(result)}`
    } catch (error) {
      return `threw ${error instanceof Error ? error.name : typeof error}`
    }
  }
  observe(`compared`, {
    forward: signOf(left, right),
    reverse: signOf(right, left),
    repeat: signOf(left, right),
    customCalls,
  } satisfies OrderObservation)
}

// The custom function's calls are owed for every history. The signs are owed
// unless the model claims none; for two symbols the owed forward sign is
// whichever non-zero sign production returned first.
function checkOrder(
  _plan: OrderHistory,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: OwedOrder,
) {
  const seen = trace.find(({ checkpoint }) => checkpoint === `compared`)
    ?.value as OrderObservation | undefined
  const calls = differs(
    `compared`,
    `custom collation calls`,
    seen?.customCalls,
    owed.customCalls,
  )
  if (calls || owed.sign === `unclaimed`) return calls ?? pass
  const forward =
    owed.sign === `either order` ? (seen?.forward === 1 ? 1 : -1) : owed.sign
  return (
    differs(
      `compared`,
      owed.law,
      seen && {
        forward: seen.forward,
        reverse: seen.reverse,
        repeat: seen.repeat,
      },
      { forward, reverse: 0 - forward, repeat: forward },
    ) ?? pass
  )
}

// A calibration replaces the recorded observation with a wrong one.
function wrongOrder(change: (seen: OrderObservation) => OrderObservation) {
  return (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
    trace.map((entry) =>
      entry.checkpoint === `compared`
        ? { ...entry, value: change(entry.value as OrderObservation) }
        : entry,
    )
}
const reversedOrder = wrongOrder((seen) => ({
  ...seen,
  forward: seen.reverse,
  reverse: seen.forward,
  repeat: seen.reverse,
}))

describe(`collation, array and symbol order`, () => {
  oracleProperty({
    id: `comparison.string-collation`,
    law: {
      statement: `For every two strings the comparator returns the sign of the configured collation: code-unit order under lexical, the Intl.Collator order of the locale and its options under locale, and the supplied function's result under custom; the custom function is called with each compared pair of strings and with no other value.`,
      authority: `StringCollationConfig in packages/db/src/types.ts: lexical is "simple character-by-character comparison", locale is "locale-aware sorting" with locale and localeOptions, and custom is compare(a: string, b: string).`,
      limits: `Strings of at most three of the characters a, B, ä, z, 0, 1 and 9; the locales en and sv with the numeric option; one custom function that orders by length. The sign of a string beside a number belongs to comparison.mixed-kind-order.`,
    },
    owns: [`src/utils/comparison.ts#ascComparator`],
    histories: {
      arbitrary: arbitraryStringOrderHistory,
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        orderStates.localeDisagrees,
        orderStates.lexicalDisagrees,
        orderStates.localeDecides,
        orderStates.optionsDecide,
        orderStates.customDecides,
        orderStates.customMeetsNumber,
      ],
      constructed: [
        {
          name: `a and B under a locale`,
          enters: [orderStates.localeDisagrees],
          build: (base): OrderHistory => {
            const tail = orderText(base).slice(0, 2)
            return stringsHistory(base, `locale`, `a${tail}`, `B${tail}`)
          },
        },
        {
          name: `a and B under lexical order`,
          enters: [orderStates.lexicalDisagrees],
          build: (base): OrderHistory => {
            const tail = orderText(base).slice(0, 2)
            return stringsHistory(base, `lexical`, `a${tail}`, `B${tail}`)
          },
        },
        {
          name: `ä and z under the generated locale`,
          enters: [orderStates.localeDecides],
          build: (base): OrderHistory => {
            const tail = orderText(base).slice(0, 2)
            return stringsHistory(base, `locale`, `ä${tail}`, `z${tail}`)
          },
        },
        {
          name: `10 and 9 under the generated numeric option`,
          enters: [orderStates.optionsDecide],
          build: (base): OrderHistory => {
            const head = orderText(base).slice(0, 1)
            return stringsHistory(base, `locale`, `${head}10`, `${head}9`)
          },
        },
        {
          name: `z and a longer string under the custom function`,
          enters: [orderStates.customDecides],
          build: (base): OrderHistory =>
            stringsHistory(
              base,
              `custom`,
              `z`,
              `a${orderText(base)}a`.slice(0, 3),
            ),
        },
        {
          name: `a string and a number under the custom function`,
          enters: [orderStates.customMeetsNumber],
          build: (base): OrderHistory => ({
            ...base,
            mode: `custom`,
            pair: {
              kind: `string and number`,
              text: orderText(base),
              number:
                base.pair.kind === `string and number` ? base.pair.number : 1,
              first: base.numeric,
            },
          }),
        },
      ],
    },
    model: owedOrder,
    reached: reachedOrderStates,
    driver: driveOrder,
    check: checkOrder,
    calibrations: [
      {
        name: `orders a and B by code unit under a locale`,
        law: `string collation`,
        history: { constructed: `a and B under a locale` },
        corrupt: reversedOrder,
      },
      {
        name: `orders a and B by locale under lexical order`,
        law: `string collation`,
        history: { constructed: `a and B under lexical order` },
        corrupt: reversedOrder,
      },
      {
        name: `ignores the locale`,
        law: `string collation`,
        history: { constructed: `ä and z under the generated locale` },
        corrupt: reversedOrder,
      },
      {
        name: `ignores the locale options`,
        law: `string collation`,
        history: { constructed: `10 and 9 under the generated numeric option` },
        corrupt: reversedOrder,
      },
      {
        name: `calls the custom function with a number`,
        law: `custom collation calls`,
        history: {
          constructed: `a string and a number under the custom function`,
        },
        corrupt: wrongOrder((seen) => ({ ...seen, customCalls: [[`a`, 1]] })),
      },
      {
        name: `skips the custom function for two strings`,
        law: `custom collation calls`,
        history: {
          constructed: `z and a longer string under the custom function`,
        },
        corrupt: wrongOrder((seen) => ({ ...seen, customCalls: [] })),
      },
    ],
  })

  oracleProperty({
    id: `comparison.array-order`,
    law: {
      statement: `For every two arrays the first position where their elements differ decides the order, by that position's element order; when one array is a prefix of the other, the shorter one comes first and equal arrays tie, under either null placement.`,
      authority: `This owner's array laws (equal copies tie, a proper prefix comes first), CompareOptions nulls for an element, and PostgreSQL array comparison, which the query engine's value order follows, for the first difference.`,
      limits: `Arrays of at most four elements, each an integer from -3 to 3 or null; no nested array, string, Date or object element.`,
    },
    owns: [`src/utils/comparison.ts#ascComparator`],
    histories: {
      arbitrary: arbitraryArrayOrderHistory,
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        orderStates.elementAgainstLengths,
        orderStates.elementAtEqualLengths,
        orderStates.nullElement,
        orderStates.prefixNullsLast,
      ],
      constructed: [
        {
          name: `the shorter array has the greater element`,
          enters: [orderStates.elementAgainstLengths],
          build: (base): OrderHistory => {
            const stem = orderStem(base)
            return arraysHistory(base, [...stem, 2], [...stem, 1, 1])
          },
        },
        {
          name: `arrays of one length differ after a shared stem`,
          enters: [orderStates.elementAtEqualLengths],
          build: (base): OrderHistory => {
            const stem = orderStem(base)
            return arraysHistory(base, [...stem, 1, 0], [...stem, 2, 0])
          },
        },
        {
          name: `a null element meets a number`,
          enters: [orderStates.nullElement],
          build: (base): OrderHistory => {
            const stem = orderStem(base)
            return arraysHistory(base, [...stem, null, 3], [...stem, 1])
          },
        },
        {
          name: `a stem and its extension under nulls last`,
          enters: [orderStates.prefixNullsLast],
          build: (base): OrderHistory => {
            const stem = orderStem(base)
            return { ...arraysHistory(base, stem, [...stem, 1]), nulls: `last` }
          },
        },
      ],
    },
    model: owedOrder,
    reached: reachedOrderStates,
    driver: driveOrder,
    check: checkOrder,
    calibrations: [
      {
        name: `orders arrays by length alone`,
        law: `array order`,
        history: { constructed: `the shorter array has the greater element` },
        corrupt: reversedOrder,
      },
      {
        name: `ties arrays of one length`,
        law: `array order`,
        history: {
          constructed: `arrays of one length differ after a shared stem`,
        },
        corrupt: wrongOrder((seen) => ({
          ...seen,
          forward: 0,
          reverse: 0,
          repeat: 0,
        })),
      },
      {
        name: `places a null element against the option`,
        law: `array order`,
        history: { constructed: `a null element meets a number` },
        corrupt: reversedOrder,
      },
      {
        name: `puts an extension before its stem under nulls last`,
        law: `array order`,
        history: { constructed: `a stem and its extension under nulls last` },
        corrupt: reversedOrder,
      },
    ],
  })

  oracleProperty({
    id: `comparison.symbol-order`,
    law: {
      statement: `A symbol ties only with itself; two symbols order one way, the reverse the other way, and the same way on a repeated call; a symbol follows a number.`,
      authority: `The retained unit example "gives symbols a stable total order" in packages/db/tests/comparison.test.ts, which the round 5 and round 6 retirement ledgers keep as the symbol contract.`,
      limits: `Three unregistered symbols created for each history and integers from -3 to 3. Which of two symbols comes first is not claimed, nor a symbol beside a string, an object or a registered symbol.`,
    },
    owns: [`src/utils/comparison.ts#ascComparator`],
    histories: {
      arbitrary: arbitrarySymbolOrderHistory,
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        orderStates.sameSymbol,
        orderStates.twoSymbols,
        orderStates.symbolAndNumber,
      ],
      constructed: [
        {
          name: `the generated symbol beside itself`,
          enters: [orderStates.sameSymbol],
          build: (base): OrderHistory => {
            const symbol = orderSymbol(base)
            return {
              ...base,
              pair: { kind: `symbols`, left: symbol, right: symbol },
            }
          },
        },
        {
          name: `the generated symbol beside the next one`,
          enters: [orderStates.twoSymbols],
          build: (base): OrderHistory => {
            const symbol = orderSymbol(base)
            return {
              ...base,
              pair: { kind: `symbols`, left: symbol, right: (symbol + 1) % 3 },
            }
          },
        },
        {
          name: `the generated symbol beside a number`,
          enters: [orderStates.symbolAndNumber],
          build: (base): OrderHistory => ({
            ...base,
            pair: {
              kind: `symbol and number`,
              symbol: orderSymbol(base),
              number:
                base.pair.kind === `symbol and number` ? base.pair.number : 0,
              first: base.numeric,
            },
          }),
        },
      ],
    },
    model: owedOrder,
    reached: reachedOrderStates,
    driver: driveOrder,
    check: checkOrder,
    calibrations: [
      {
        name: `orders a symbol against itself`,
        law: `symbol order`,
        history: { constructed: `the generated symbol beside itself` },
        corrupt: wrongOrder((seen) => ({ ...seen, forward: -1, reverse: 1 })),
      },
      {
        name: `ties two symbols`,
        law: `symbol order`,
        history: { constructed: `the generated symbol beside the next one` },
        corrupt: wrongOrder((seen) => ({
          ...seen,
          forward: 0,
          reverse: 0,
          repeat: 0,
        })),
      },
      {
        name: `orders two symbols the same way in both directions`,
        law: `symbol order`,
        history: { constructed: `the generated symbol beside the next one` },
        corrupt: wrongOrder((seen) => ({ ...seen, reverse: seen.forward })),
      },
      {
        name: `puts a symbol before a number`,
        law: `symbol order`,
        history: { constructed: `the generated symbol beside a number` },
        corrupt: reversedOrder,
      },
      {
        name: `throws on a symbol beside a number`,
        law: `symbol order`,
        history: { constructed: `the generated symbol beside a number` },
        corrupt: wrongOrder((seen) => ({
          ...seen,
          forward: `threw TypeError`,
        })),
      },
    ],
  })
})

/**
 * Order across kinds. This section owns the sign that `makeComparator(options)`
 * and `makeComparator(options, 'index')` return for two non-null values of
 * different kinds, and the sign an index returns where a scan has none. It
 * owns `src/utils/comparison.ts#makeComparator` and `#ascComparator`.
 *
 * ```ts
 * makeComparator(asc)(new Date(5), 10) // → negative: a Date orders as its timestamp among numbers
 * makeComparator(asc)(2, 10n) // → negative: number, bigint and boolean order by value
 * makeComparator(asc)('a', { x: 1 }) // → positive: a string follows every object
 * makeComparator(asc)(instant, plainDate) // → throws TypeError
 * makeComparator(asc, 'index')(a, b) // → the sign of makeComparator(asc)(a, b), when the scan orders a and b
 * makeComparator(asc, 'index')(instant, plainDate) // → negative: Temporal types order by name
 * ```
 *
 * A sort of one column must not depend on whether an index serves it. Before
 * this law a scan put `10` before `new Date(5)` and an index put it after,
 * and a scan ordered a Date beside a plain object by which of the two the
 * runtime met first, so the same rows sorted differently in two sessions.
 *
 * Three parts decide a pair. The class is the value's place in one list:
 * numeric, array, binary, plain object, each Temporal type by name, string,
 * symbol. The numeric class holds numbers, bigints, booleans and Dates, in
 * the order of their values: a Date takes the place of its timestamp, a
 * boolean of 0 or 1, and NaN and an invalid Date tie after every other
 * member. The scope is `values` for a scan and a live query, or `index`.
 *
 * Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: when values of
 * different kinds meet in an ordering, TanStack DB follows SQLite and
 * PostgreSQL, the unindexed sort agrees with the indexed one, and
 * `ascComparator` uses the index rule for mixed kinds. The index rule is the
 * list above with the object kinds `Array`, `Binary`, `Object` and the
 * Temporal tags in code-unit order. It replaces "primitives precede
 * objects": a string now follows an object, and NaN follows the numeric
 * class only. SQLite compares INTEGER and REAL values numerically
 * (sqlite.org/datatype3.html, "Sort Order"), and a provider that pages a
 * column of numbers and bigints returns them in that order, so the numeric
 * class stays one class in a scan.
 *
 * - Mixed-kind order: for every two non-null values of different kinds a
 *   scan comparator returns the sign of their classes' places; within the
 *   numeric class it returns the sign of the two values. Two Temporal
 *   values of different types have no scan order: the comparator throws a
 *   TypeError, as `compareTemporalValues` documents.
 * - Scope agreement: for every pair that a scan orders, the index comparator
 *   returns the same sign as the scan comparator, in both argument orders,
 *   except for a bigint or a boolean beside a numeric value of another type.
 * - Index-only order: an index must store every value, so where a scan
 *   throws or orders by identity it returns a sign that depends on content
 *   alone. Two Temporal types order by class. Two binary values order by
 *   their bytes, as SQLite orders BLOBs (`memcmp`). Two `PlainMonthDay`
 *   values, or two Durations with calendar units, tie exactly when their
 *   fields are equal, and otherwise order one way that the reversed call
 *   reverses and fresh copies repeat. A Duration with calendar units is a
 *   class of its own after the other Durations. An index also keeps its
 *   earlier order inside the numeric class: every bigint, then every
 *   boolean, then numbers and Dates by value. An index whose values mix these types
 *   serves no ordered read, so no query result shows that order.
 *
 * Descending direction reverses every sign and no throw.
 *
 * A WHERE comparison shares one rule with this order: `isUnorderable` names
 * NaN and an invalid Date, which equal each other and exceed every other
 * number and Date (PostgreSQL float semantics, the NaN ordering change
 * #1582). The comparator no longer asks it, so the last property judges it
 * where it is still used: the compiled `eq`, `gt`, `gte`, `lt` and `lte`.
 *
 * The model is the list, written out, and the generated integer of each
 * operand; it never sees a value. The driver builds each operand from its
 * kind and integer, calls both public comparators forward and reversed, and
 * calls the index comparator once more on fresh copies. A throw is recorded
 * as the error's name. The check compares at the single checkpoint after
 * those calls. Which of two unequal `PlainMonthDay` values comes first is
 * production's choice; the check holds the reverse and the copies to it.
 *
 * Limits: one value shape for each kind, built from an integer from -3 to 3
 * (a one-element array, a one-byte binary, a one-field object, Temporal
 * values in one month, numeric strings); `en` locale and lexical strings.
 * Functions, arrays whose elements mix kinds, cross-realm values and boxed
 * primitives are not generated. Two binary values, two `PlainMonthDay`
 * values and two calendar Durations are outside scope agreement: a scan
 * orders the first by identity and throws on the others. So is a bigint or
 * a boolean beside a numeric value of another type, which an index orders
 * by type name.
 */
const kindClasses = [
  [`bigint`, `boolean`, `number`, `NaN`, `Date`, `invalid Date`],
  [`Array`],
  [`Binary`],
  [`Object`],
  [`Temporal.Duration`],
  [`calendar Temporal.Duration`],
  [`Temporal.Instant`],
  [`Temporal.PlainDate`],
  [`Temporal.PlainDateTime`],
  [`Temporal.PlainMonthDay`],
  [`Temporal.PlainTime`],
  [`Temporal.PlainYearMonth`],
  [`Temporal.ZonedDateTime`],
  [`string`],
  [`symbol`],
] as const
type Kind = (typeof kindClasses)[number][number]
type KindPair = `${Kind} and ${Kind}`
type KindHistory = {
  direction: `asc` | `desc`
  mode: `lexical` | `locale`
  kinds: KindPair
  left: number
  right: number
}
type OwedKindOrder = OrderSign | `either order` | `threw TypeError`

const kinds: ReadonlyArray<Kind> = kindClasses.flat()
const classOf = (kind: Kind): number =>
  kindClasses.findIndex((members) =>
    (members as ReadonlyArray<Kind>).includes(kind),
  )
const isTemporalKind = (kind: Kind): boolean => kind.includes(`Temporal`)
// The kinds whose values a scan orders by identity or cannot order.
const unorderedInScan: ReadonlyArray<Kind> = [
  `Binary`,
  `calendar Temporal.Duration`,
  `Temporal.PlainMonthDay`,
]
// A member's value in the numeric class: the integer, 0 or 1 for a boolean,
// and for NaN and an invalid Date the place after every generated integer.
const numericValue = (kind: Kind, at: number): number =>
  kind === `NaN` || kind === `invalid Date`
    ? 4
    : kind === `boolean`
      ? Number(at > 0)
      : at
// An index's places inside the numeric class.
const indexNumericPlace = (kind: Kind): number =>
  kind === `bigint` ? 0 : kind === `boolean` ? 1 : 2
const kindsOf = ({ kinds: pair }: KindHistory) =>
  pair.split(` and `) as [Kind, Kind]

// One rule for each sentence of the laws. Equal kinds reach it only in the
// index-only grammar: bytes order a binary pair, and equal integers build
// equal fields.
function owedKindOrder(
  history: KindHistory,
  scope: `values` | `index`,
): OwedKindOrder {
  const [leftKind, rightKind] = kindsOf(history)
  const classes = classOf(leftKind) - classOf(rightKind)
  const ascending: OwedKindOrder =
    leftKind === rightKind
      ? leftKind === `Binary` || history.left === history.right
        ? sign(history.left - history.right)
        : `either order`
      : scope === `values` &&
          isTemporalKind(leftKind) &&
          isTemporalKind(rightKind)
        ? `threw TypeError`
        : classes !== 0
          ? sign(classes)
          : scope === `index` &&
              indexNumericPlace(leftKind) !== indexNumericPlace(rightKind)
            ? sign(indexNumericPlace(leftKind) - indexNumericPlace(rightKind))
            : sign(
                numericValue(leftKind, history.left) -
                  numericValue(rightKind, history.right),
              )
  return typeof ascending === `number` && history.direction === `desc`
    ? sign(0 - ascending)
    : ascending
}

// Each state is a predicate of the history. The mixed-kind states name the
// pairs that an earlier rule ordered differently: numbers before every Date,
// primitives before objects, NaN after every value, and JavaScript's
// relational operators on a numeric string. The numeric state names the pairs
// that a scan orders by value and an index by type name.
const kindStates = {
  dateAmongNumbers: `a Date before a greater number`,
  nonFiniteAmongNumbers: `NaN or an invalid Date beside another numeric value`,
  dateAndObject: `a Date beside another object`,
  temporalAndObject: `a Temporal value beside an array, a binary or a plain object`,
  twoTemporalTypes: `two Temporal types`,
  stringAndObject: `a string beside an object`,
  nonFiniteAndLaterClass: `NaN or an invalid Date beside a later class`,
  numericKindsAgainstValues: `two of bigint, boolean and number whose values order against their type names`,
  numericStringAgainstNumber: `a numeric string below a number`,
  descending: `two classes in descending order`,
  scopesOnOneKind: `both scopes on one kind`,
  scopesOnPlainObjects: `both scopes on two plain objects`,
  scopesOnNumberClass: `both scopes on a Date and a number`,
  scopesDescending: `both scopes in descending order`,
  twoBinaries: `two binary values of different bytes`,
  equalContent: `two values of equal content`,
  unorderedTemporal: `two unequal values of a Temporal type without a scan order`,
  calendarAndDuration: `a calendar Duration beside another Duration`,
  indexTemporalTypes: `two Temporal types in an index`,
  invalidDateAndFinite: `an invalid Date beside a finite Date or number`,
  twoNonFinite: `NaN beside an invalid Date`,
} as const

function reachedKindStates(history: KindHistory): Array<string> {
  const [leftKind, rightKind] = kindsOf(history)
  const { left, right, direction } = history
  const has = (...members: Array<Kind>) =>
    members.includes(leftKind) || members.includes(rightKind)
  const both = (...members: Array<Kind>) =>
    members.includes(leftKind) && members.includes(rightKind)
  const of = (kind: Kind) => (leftKind === kind ? left : right)
  const classes = [classOf(leftKind), classOf(rightKind)]
  const objects = classes.filter(
    (place) => place >= classOf(`Array`) && place < classOf(`string`),
  ).length
  const temporals = [leftKind, rightKind].filter(isTemporalKind).length
  const numberClass = classOf(`number`)
  const nonFinite = [leftKind, rightKind].filter(
    (kind) => kind === `NaN` || kind === `invalid Date`,
  ).length
  const mixed = leftKind !== rightKind
  const scanOrders = mixed ? temporals < 2 : !unorderedInScan.includes(leftKind)
  const reached: Array<string> = []
  const enter = (entered: boolean, state: string) => {
    if (entered) reached.push(state)
  }
  if (mixed && scanOrders) {
    enter(
      both(`Date`, `number`) && of(`Date`) < of(`number`),
      kindStates.dateAmongNumbers,
    )
    enter(
      nonFinite === 1 && classes[0] === classes[1],
      kindStates.nonFiniteAmongNumbers,
    )
    enter(
      has(`Date`, `invalid Date`) && objects === 1,
      kindStates.dateAndObject,
    )
    enter(
      temporals === 1 && has(`Array`, `Binary`, `Object`),
      kindStates.temporalAndObject,
    )
    enter(has(`string`) && objects === 1, kindStates.stringAndObject)
    enter(
      nonFinite === 1 && Math.max(...classes) > numberClass,
      kindStates.nonFiniteAndLaterClass,
    )
    enter(
      (both(`bigint`, `number`) && of(`bigint`) > of(`number`)) ||
        (both(`boolean`, `number`) &&
          of(`number`) < numericValue(`boolean`, of(`boolean`))) ||
        (both(`bigint`, `boolean`) &&
          of(`bigint`) > numericValue(`boolean`, of(`boolean`))),
      kindStates.numericKindsAgainstValues,
    )
    enter(
      both(`string`, `number`) && of(`string`) < of(`number`),
      kindStates.numericStringAgainstNumber,
    )
    enter(
      direction === `desc` && classes[0] !== classes[1],
      kindStates.descending,
    )
    enter(both(`Date`, `number`), kindStates.scopesOnNumberClass)
    enter(direction === `desc`, kindStates.scopesDescending)
  }
  enter(!mixed && scanOrders, kindStates.scopesOnOneKind)
  enter(both(`Object`) && !mixed, kindStates.scopesOnPlainObjects)
  enter(
    has(`invalid Date`) && has(`Date`, `number`),
    kindStates.invalidDateAndFinite,
  )
  enter(both(`NaN`, `invalid Date`) && mixed, kindStates.twoNonFinite)
  enter(mixed && temporals === 2, kindStates.twoTemporalTypes)
  enter(
    mixed && temporals === 2 && !has(`calendar Temporal.Duration`),
    kindStates.indexTemporalTypes,
  )
  enter(
    both(`calendar Temporal.Duration`, `Temporal.Duration`) && mixed,
    kindStates.calendarAndDuration,
  )
  if (!mixed && unorderedInScan.includes(leftKind)) {
    enter(left === right, kindStates.equalContent)
    enter(leftKind === `Binary` && left !== right, kindStates.twoBinaries)
    enter(leftKind !== `Binary` && left !== right, kindStates.unorderedTemporal)
  }
  return reached
}

// The grammar. A pair of kinds is one string, so every history is a record
// of primitives. Each law has its own list of pairs: the pairs of different
// kinds that a scan decides, the pairs on which both scopes owe one sign, and
// the pairs that an index orders in its own way. The two Durations are one
// Temporal type, whose scan order belongs to `Temporal.Duration.compare`, so
// that pair is an index-only pair. So is a pair of two of bigint, boolean and
// number.
const allKindPairs = kinds.flatMap((left) =>
  kinds.map((right) => ({
    left,
    right,
    pair: `${left} and ${right}` as const,
  })),
)
const durationPair = ({ left, right }: { left: Kind; right: Kind }) =>
  left !== right && left.endsWith(`Duration`) && right.endsWith(`Duration`)
const mixedKindPairs = allKindPairs
  .filter((pair) => pair.left !== pair.right && !durationPair(pair))
  .map(({ pair }) => pair)
const indexOrdersAlone = ({ left, right }: { left: Kind; right: Kind }) =>
  left === right
    ? unorderedInScan.includes(left)
    : (isTemporalKind(left) && isTemporalKind(right)) ||
      (classOf(left) === classOf(right) &&
        indexNumericPlace(left) !== indexNumericPlace(right))
const agreeingKindPairs = allKindPairs
  .filter((pair) => !indexOrdersAlone(pair))
  .map(({ pair }) => pair)
const indexOnlyKindPairs = allKindPairs
  .filter(indexOrdersAlone)
  .map(({ pair }) => pair)
// The WHERE grammar: NaN or an invalid Date beside a number, a Date, NaN or
// an invalid Date.
const whereKinds: ReadonlyArray<Kind> = [
  `number`,
  `Date`,
  `NaN`,
  `invalid Date`,
]
const nonFiniteKinds: ReadonlyArray<Kind> = [`NaN`, `invalid Date`]
const nonFiniteKindPairs = allKindPairs
  .filter(
    ({ left, right }) =>
      whereKinds.includes(left) &&
      whereKinds.includes(right) &&
      (nonFiniteKinds.includes(left) || nonFiniteKinds.includes(right)),
  )
  .map(({ pair }) => pair)

function arbitraryKindHistory(
  pairs: ReadonlyArray<KindPair>,
): fc.Arbitrary<KindHistory> {
  return fc.record({
    direction: fc.constantFrom(`asc` as const, `desc` as const),
    mode: fc.constantFrom(`lexical` as const, `locale` as const),
    kinds: fc.constantFrom(...pairs),
    left: arbitraryOrderNumber,
    right: arbitraryOrderNumber,
  })
}

// Constructed histories keep the generated direction and string mode. `low`
// and `high` are two generated integers in order, apart by at least one; the
// generated order of the base's integers picks which kind is the left one.
function kindsHistory(
  base: KindHistory,
  first: Kind,
  second: Kind,
  firstAt: number,
  secondAt: number,
): KindHistory {
  return base.left <= base.right
    ? {
        ...base,
        kinds: `${first} and ${second}`,
        left: firstAt,
        right: secondAt,
      }
    : {
        ...base,
        kinds: `${second} and ${first}`,
        left: secondAt,
        right: firstAt,
      }
}
const low = (base: KindHistory) => Math.min(base.left, base.right, 2)
const high = (base: KindHistory) =>
  Math.max(base.left, base.right, low(base) + 1)
// A generated choice among kinds that enter one state.
const pick = <T>(base: KindHistory, choices: ReadonlyArray<T>): T =>
  choices[(base.left + base.right + 6) % choices.length]!
const plainObjectKinds = [`Array`, `Binary`, `Object`] as const
const scanTemporalKinds = kinds.filter(isTemporalKind)

type KindSeen = OrderSign | string
type KindObservation = {
  values: { forward: KindSeen; reverse: KindSeen }
  index: { forward: KindSeen; reverse: KindSeen; copies: KindSeen }
}

// One value of each kind from the history's integer. Days, months and hours
// add four, so they stay inside one month, one year and one day.
function kindOperand(kind: Kind, at: number): unknown {
  const instant = Temporal.Instant.fromEpochMilliseconds(at)
  const builders: Record<Kind, () => unknown> = {
    bigint: () => BigInt(at),
    boolean: () => at > 0,
    number: () => at,
    NaN: () => Number.NaN,
    Date: () => new Date(at),
    'invalid Date': () => new Date(Number.NaN),
    Array: () => [at],
    Binary: () => new Uint8Array([at + 3]),
    Object: () => ({ at }),
    'Temporal.Duration': () => Temporal.Duration.from({ seconds: at }),
    'calendar Temporal.Duration': () =>
      Temporal.Duration.from({ months: at + 4 }),
    'Temporal.Instant': () => instant,
    'Temporal.PlainDate': () => new Temporal.PlainDate(2020, 1, at + 4),
    'Temporal.PlainDateTime': () => new Temporal.PlainDateTime(2020, 1, at + 4),
    'Temporal.PlainMonthDay': () => new Temporal.PlainMonthDay(1, at + 4),
    'Temporal.PlainTime': () => new Temporal.PlainTime(at + 4),
    'Temporal.PlainYearMonth': () => new Temporal.PlainYearMonth(2020, at + 4),
    'Temporal.ZonedDateTime': () => instant.toZonedDateTimeISO(`UTC`),
    string: () => String(at),
    symbol: () => Symbol(String(at)),
  }
  return builders[kind]()
}

// Production path: the public `makeComparator` in both scopes, under the
// history's direction and string mode. The checkpoint follows the five calls.
function driveKinds(
  plan: KindHistory,
  observe: (checkpoint: string, value: unknown) => void,
  make: typeof makeComparator = makeComparator,
): void {
  const options: CompareOptions = {
    direction: plan.direction,
    nulls: `first`,
    ...(plan.mode === `locale`
      ? { stringSort: `locale`, locale: `en` }
      : { stringSort: `lexical` }),
  }
  const [leftKind, rightKind] = kindsOf(plan)
  const operands = (): [unknown, unknown] => [
    kindOperand(leftKind, plan.left),
    kindOperand(rightKind, plan.right),
  ]
  const [left, right] = operands()
  const [leftCopy, rightCopy] = operands()
  const signOf = (
    compare: (a: unknown, b: unknown) => number,
    a: unknown,
    b: unknown,
  ): KindSeen => {
    try {
      const result: unknown = compare(a, b)
      return typeof result === `number` && !Number.isNaN(result)
        ? sign(result)
        : `not a sign: ${String(result)}`
    } catch (error) {
      return `threw ${error instanceof Error ? error.name : typeof error}`
    }
  }
  const values = make(options)
  const index = make(options, `index`)
  observe(`compared`, {
    values: {
      forward: signOf(values, left, right),
      reverse: signOf(values, right, left),
    },
    index: {
      forward: signOf(index, left, right),
      reverse: signOf(index, right, left),
      copies: signOf(index, leftCopy, rightCopy),
    },
  } satisfies KindObservation)
}

function seenKinds(
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
): KindObservation | undefined {
  return trace.find(({ checkpoint }) => checkpoint === `compared`)?.value as
    KindObservation | undefined
}

// A sign is owed forward and its opposite reversed; a throw is owed both
// ways. For `either order` the owed forward sign is the non-zero one that
// production returned.
function owedBothWays(owed: OwedKindOrder, seen: KindSeen | undefined) {
  const forward = owed === `either order` ? (seen === 1 ? 1 : -1) : owed
  return {
    forward,
    reverse: typeof forward === `number` ? sign(0 - forward) : forward,
  }
}

function checkMixedKindOrder(
  _plan: KindHistory,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: OwedKindOrder,
) {
  const seen = seenKinds(trace)?.values
  return (
    differs(
      `compared`,
      `mixed-kind order`,
      seen,
      owedBothWays(owed, seen?.forward),
    ) ?? pass
  )
}

// The relation: whatever sign the scan comparator returned is owed by the
// index comparator. A scan result that is not a sign breaks the law as well,
// because every pair of this grammar has a scan order.
function checkScopeAgreement(
  _plan: KindHistory,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
) {
  const seen = seenKinds(trace)
  const owed = (value: KindSeen | undefined) =>
    typeof value === `number` ? value : `the scan comparator's sign`
  return (
    differs(
      `compared`,
      `scope agreement`,
      seen && { forward: seen.index.forward, reverse: seen.index.reverse },
      {
        forward: owed(seen?.values.forward),
        reverse: owed(seen?.values.reverse),
      },
    ) ?? pass
  )
}

function checkIndexOnlyOrder(
  _plan: KindHistory,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: OwedKindOrder,
) {
  const seen = seenKinds(trace)?.index
  const bothWays = owedBothWays(owed, seen?.forward)
  return (
    differs(`compared`, `index-only order`, seen, {
      ...bothWays,
      copies: bothWays.forward,
    }) ?? pass
  )
}

// A calibration replaces the recorded observation with a wrong one.
function wrongKinds(change: (seen: KindObservation) => KindObservation) {
  return (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
    trace.map((entry) =>
      entry.checkpoint === `compared`
        ? { ...entry, value: change(entry.value as KindObservation) }
        : entry,
    )
}
const reversedScan = wrongKinds((seen) => ({
  ...seen,
  values: { forward: seen.values.reverse, reverse: seen.values.forward },
}))
const scanResult = (result: KindSeen) =>
  wrongKinds((seen) => ({
    ...seen,
    values: { forward: result, reverse: result },
  }))
const reversedIndex = wrongKinds((seen) => ({
  ...seen,
  index: {
    forward: seen.index.reverse,
    reverse: seen.index.forward,
    copies: seen.index.reverse,
  },
}))
const indexResult = (result: KindSeen) =>
  wrongKinds((seen) => ({
    ...seen,
    index: { forward: result, reverse: result, copies: result },
  }))

describe(`order across kinds`, () => {
  oracleProperty({
    id: `comparison.mixed-kind-order`,
    law: {
      statement: `For every two non-null values of different kinds a scan comparator returns the sign of their classes' places in the list numeric, array, binary, plain object, each Temporal type by name, string, symbol; numbers, bigints, booleans and Dates are the numeric class and order by value, a Date as its timestamp and a boolean as 0 or 1, and NaN and an invalid Date tie after every other member; two Temporal values of different types throw a TypeError; descending direction reverses each sign.`,
      authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: when values of different kinds meet in an ordering, TanStack DB follows SQLite and PostgreSQL, the unindexed sort agrees with the indexed one, and ascComparator uses the index rule for mixed kinds. SQLite compares INTEGER and REAL values numerically (sqlite.org/datatype3.html, "Sort Order"), which keeps the numeric class one class. compareTemporalValues documents that mixed Temporal types throw.`,
      limits: `One value shape for each kind, built from an integer from -3 to 3; numeric strings; lexical and en-locale string modes. Functions, arrays whose elements mix kinds, cross-realm values and boxed primitives are not generated. A Duration with calendar units beside another Duration is one Temporal type and is not claimed here.`,
    },
    owns: [`src/utils/comparison.ts#makeComparator`],
    histories: {
      arbitrary: arbitraryKindHistory(mixedKindPairs),
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        kindStates.dateAmongNumbers,
        kindStates.nonFiniteAmongNumbers,
        kindStates.dateAndObject,
        kindStates.temporalAndObject,
        kindStates.twoTemporalTypes,
        kindStates.stringAndObject,
        kindStates.nonFiniteAndLaterClass,
        kindStates.numericKindsAgainstValues,
        kindStates.numericStringAgainstNumber,
        kindStates.descending,
      ],
      measured: [
        kindStates.indexTemporalTypes,
        kindStates.scopesOnNumberClass,
        kindStates.scopesDescending,
        kindStates.invalidDateAndFinite,
        kindStates.twoNonFinite,
      ],
      constructed: [
        {
          name: `a Date below a number`,
          enters: [kindStates.dateAmongNumbers],
          build: (base): KindHistory =>
            kindsHistory(base, `Date`, `number`, low(base), high(base)),
        },
        {
          name: `NaN or an invalid Date beside a finite member`,
          enters: [kindStates.nonFiniteAmongNumbers],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              pick(base, [`NaN`, `invalid Date`]),
              pick(base, [`Date`, `number`, `bigint`]),
              base.left,
              base.right,
            ),
        },
        {
          name: `a Date beside an array, a binary or a plain object`,
          enters: [kindStates.dateAndObject],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              `Date`,
              pick(base, plainObjectKinds),
              base.left,
              base.right,
            ),
        },
        {
          name: `a Temporal value beside an array, a binary or a plain object`,
          enters: [kindStates.temporalAndObject],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              pick(base, scanTemporalKinds),
              pick(base, plainObjectKinds),
              base.left,
              base.right,
            ),
        },
        {
          name: `an Instant beside another Temporal type`,
          enters: [kindStates.twoTemporalTypes],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              `Temporal.Instant`,
              pick(base, [
                `Temporal.PlainDate`,
                `Temporal.Duration`,
                `Temporal.ZonedDateTime`,
              ]),
              base.left,
              base.right,
            ),
        },
        {
          name: `a string beside an array, a binary or a plain object`,
          enters: [kindStates.stringAndObject],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              `string`,
              pick(base, plainObjectKinds),
              base.left,
              base.right,
            ),
        },
        {
          name: `NaN beside a string, a symbol or a plain object`,
          enters: [kindStates.nonFiniteAndLaterClass],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              `NaN`,
              pick(base, [`string`, `symbol`, `Object`]),
              base.left,
              base.right,
            ),
        },
        {
          name: `a bigint above a number`,
          enters: [kindStates.numericKindsAgainstValues],
          build: (base): KindHistory =>
            kindsHistory(base, `bigint`, `number`, high(base), low(base)),
        },
        {
          name: `a numeric string below a number`,
          enters: [kindStates.numericStringAgainstNumber],
          build: (base): KindHistory =>
            kindsHistory(base, `string`, `number`, low(base), high(base)),
        },
        {
          name: `a boolean beside a symbol in descending order`,
          enters: [kindStates.descending],
          build: (base): KindHistory => ({
            ...kindsHistory(base, `boolean`, `symbol`, base.left, base.right),
            direction: `desc`,
          }),
        },
      ],
    },
    model: (history) => owedKindOrder(history, `values`),
    reached: reachedKindStates,
    driver: driveKinds,
    check: checkMixedKindOrder,
    calibrations: [
      {
        name: `puts every number before a Date`,
        law: `mixed-kind order`,
        history: { constructed: `a Date below a number` },
        corrupt: reversedScan,
      },
      {
        name: `puts NaN before a finite Date or number`,
        law: `mixed-kind order`,
        history: {
          constructed: `NaN or an invalid Date beside a finite member`,
        },
        corrupt: reversedScan,
      },
      {
        name: `orders a Date beside an object by first use`,
        law: `mixed-kind order`,
        history: {
          constructed: `a Date beside an array, a binary or a plain object`,
        },
        corrupt: reversedScan,
      },
      {
        name: `throws on a Temporal value beside a plain object`,
        law: `mixed-kind order`,
        history: {
          constructed: `a Temporal value beside an array, a binary or a plain object`,
        },
        corrupt: scanResult(`threw TypeError`),
      },
      {
        name: `orders two Temporal types in a scan`,
        law: `mixed-kind order`,
        history: { constructed: `an Instant beside another Temporal type` },
        corrupt: wrongKinds((seen) => ({
          ...seen,
          values: { forward: -1, reverse: 1 },
        })),
      },
      {
        name: `puts a string before an object`,
        law: `mixed-kind order`,
        history: {
          constructed: `a string beside an array, a binary or a plain object`,
        },
        corrupt: reversedScan,
      },
      {
        name: `puts NaN after every value`,
        law: `mixed-kind order`,
        history: {
          constructed: `NaN beside a string, a symbol or a plain object`,
        },
        corrupt: reversedScan,
      },
      {
        name: `puts a bigint before a smaller number`,
        law: `mixed-kind order`,
        history: { constructed: `a bigint above a number` },
        corrupt: reversedScan,
      },
      {
        name: `reads a numeric string as its number`,
        law: `mixed-kind order`,
        history: { constructed: `a numeric string below a number` },
        corrupt: reversedScan,
      },
      {
        name: `ties a string and a number`,
        law: `mixed-kind order`,
        history: { constructed: `a numeric string below a number` },
        corrupt: scanResult(0),
      },
      {
        name: `ignores the descending direction`,
        law: `mixed-kind order`,
        history: {
          constructed: `a boolean beside a symbol in descending order`,
        },
        corrupt: reversedScan,
      },
    ],
  })

  oracleProperty({
    id: `comparison.scope-agreement`,
    law: {
      statement: `For every pair of non-null values that a scan comparator orders, except a bigint or a boolean beside a numeric value of another type, makeComparator(options, 'index') returns the same sign as makeComparator(options) for the pair and for the reversed pair.`,
      authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: the unindexed sort must agree with the indexed one.`,
      limits: `The value shapes of the mixed-kind law, with pairs of one kind added. Outside the law: two Temporal values of different types, two PlainMonthDay values and two Durations with calendar units, where a scan comparator throws; two binary values, which a scan orders by identity and an index by bytes; and a bigint or a boolean beside a number, a Date or the other of the two, which a scan orders by value and an index by type name.`,
    },
    owns: [`src/utils/comparison.ts#makeComparator`],
    histories: {
      arbitrary: arbitraryKindHistory(agreeingKindPairs),
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        kindStates.scopesOnNumberClass,
        kindStates.scopesOnOneKind,
        kindStates.scopesOnPlainObjects,
        kindStates.scopesDescending,
      ],
      measured: [
        kindStates.dateAmongNumbers,
        kindStates.nonFiniteAmongNumbers,
        kindStates.dateAndObject,
        kindStates.temporalAndObject,
        kindStates.stringAndObject,
        kindStates.nonFiniteAndLaterClass,
        kindStates.numericStringAgainstNumber,
        kindStates.descending,
        kindStates.invalidDateAndFinite,
        kindStates.twoNonFinite,
      ],
      constructed: [
        {
          name: `a Date and a number in both scopes`,
          enters: [kindStates.scopesOnNumberClass],
          build: (base): KindHistory =>
            kindsHistory(base, `Date`, `number`, low(base), high(base)),
        },
        {
          name: `two values of one kind in both scopes`,
          enters: [kindStates.scopesOnOneKind],
          build: (base): KindHistory => {
            const kind = pick(base, [
              `string`,
              `Date`,
              `bigint`,
              `Array`,
              `Temporal.PlainDate`,
              `Object`,
            ] as const)
            return { ...base, kinds: `${kind} and ${kind}` }
          },
        },
        {
          // A plain object has no content order: both scopes order two of
          // them by identity, and neither may throw.
          name: `two plain objects in both scopes`,
          enters: [kindStates.scopesOnPlainObjects],
          build: (base): KindHistory => ({
            ...base,
            kinds: `Object and Object`,
          }),
        },
        {
          name: `a string and a plain object in descending order`,
          enters: [kindStates.scopesDescending],
          build: (base): KindHistory => ({
            ...kindsHistory(base, `string`, `Object`, base.left, base.right),
            direction: `desc`,
          }),
        },
      ],
    },
    model: (history) => owedKindOrder(history, `index`),
    reached: reachedKindStates,
    driver: driveKinds,
    check: checkScopeAgreement,
    calibrations: [
      {
        name: `an index puts a Date after a greater number`,
        law: `scope agreement`,
        history: { constructed: `a Date and a number in both scopes` },
        corrupt: reversedIndex,
      },
      {
        name: `a scan throws where an index orders`,
        law: `scope agreement`,
        history: { constructed: `a Date and a number in both scopes` },
        corrupt: scanResult(`threw TypeError`),
      },
      {
        name: `both scopes throw on two plain objects`,
        law: `scope agreement`,
        history: { constructed: `two plain objects in both scopes` },
        corrupt: wrongKinds((seen) => ({
          values: { forward: `threw TypeError`, reverse: `threw TypeError` },
          index: {
            ...seen.index,
            forward: `threw TypeError`,
            reverse: `threw TypeError`,
          },
        })),
      },
      {
        name: `an index ignores the descending direction`,
        law: `scope agreement`,
        history: {
          constructed: `a string and a plain object in descending order`,
        },
        corrupt: reversedIndex,
      },
      {
        name: `an index ties two unequal values of one kind`,
        law: `scope agreement`,
        history: { constructed: `two values of one kind in both scopes` },
        corrupt: wrongKinds((seen) => ({
          ...seen,
          values: { forward: -1, reverse: 1 },
          index: { ...seen.index, forward: 0, reverse: 0 },
        })),
      },
    ],
  })

  oracleProperty({
    id: `comparison.index-only-order`,
    law: {
      statement: `For every pair of non-null values that a scan comparator throws on or orders by identity, makeComparator(options, 'index') returns a sign that depends on content alone: two Temporal values of different types order by their classes, with a Duration that has calendar units after the other Durations; two binary values order by their bytes; two PlainMonthDay values, or two Durations with calendar units, tie exactly when their fields are equal and otherwise order one way; the reversed pair has the opposite sign and fresh copies have the same sign. Inside the numeric class it orders every bigint before every boolean before every number and Date.`,
      authority: `An index stores every indexed value, so its comparator is total and cannot depend on identity (the index comparator contract of this owner). The classes are the list of the decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09, which also leaves the index order unchanged: that is the authority for the type-name order of bigint, boolean and number. Byte order for binary values follows SQLite's BLOB order (memcmp, sqlite.org/datatype3.html, "Sort Order"); equal bytes tie as binary-ID equality requires (#779).`,
      limits: `One-byte binary values, PlainMonthDay values in January, Durations of months only. Which of two unequal PlainMonthDay values or calendar Durations comes first is not claimed.`,
    },
    owns: [`src/utils/comparison.ts#makeComparator`],
    histories: {
      arbitrary: arbitraryKindHistory(indexOnlyKindPairs),
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        kindStates.twoBinaries,
        kindStates.equalContent,
        kindStates.unorderedTemporal,
        kindStates.calendarAndDuration,
        kindStates.indexTemporalTypes,
        kindStates.numericKindsAgainstValues,
      ],
      measured: [
        kindStates.twoTemporalTypes,
        kindStates.nonFiniteAmongNumbers,
        kindStates.descending,
        kindStates.scopesDescending,
      ],
      constructed: [
        {
          name: `two binary values of different bytes`,
          enters: [kindStates.twoBinaries],
          build: (base): KindHistory =>
            kindsHistory(base, `Binary`, `Binary`, low(base), high(base)),
        },
        {
          name: `two copies of one content`,
          enters: [kindStates.equalContent],
          build: (base): KindHistory => {
            const kind = pick(base, unorderedInScan)
            return {
              ...base,
              kinds: `${kind} and ${kind}`,
              right: base.left,
            }
          },
        },
        {
          name: `two unequal PlainMonthDay values or calendar Durations`,
          enters: [kindStates.unorderedTemporal],
          build: (base): KindHistory => {
            const kind = pick(base, [
              `Temporal.PlainMonthDay`,
              `calendar Temporal.Duration`,
            ] as const)
            return kindsHistory(base, kind, kind, low(base), high(base))
          },
        },
        {
          name: `a calendar Duration beside a Duration`,
          enters: [kindStates.calendarAndDuration],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              `calendar Temporal.Duration`,
              `Temporal.Duration`,
              base.left,
              base.right,
            ),
        },
        {
          name: `a bigint above a number in an index`,
          enters: [kindStates.numericKindsAgainstValues],
          build: (base): KindHistory =>
            kindsHistory(base, `bigint`, `number`, high(base), low(base)),
        },
        {
          name: `a PlainDate beside another Temporal type in an index`,
          enters: [kindStates.indexTemporalTypes],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              `Temporal.PlainDate`,
              pick(base, [
                `Temporal.Instant`,
                `Temporal.PlainMonthDay`,
                `Temporal.Duration`,
                `Temporal.ZonedDateTime`,
              ]),
              base.left,
              base.right,
            ),
        },
      ],
    },
    model: (history) => owedKindOrder(history, `index`),
    reached: reachedKindStates,
    driver: driveKinds,
    check: checkIndexOnlyOrder,
    calibrations: [
      {
        name: `orders binary values against their bytes`,
        law: `index-only order`,
        history: { constructed: `two binary values of different bytes` },
        corrupt: reversedIndex,
      },
      {
        name: `orders fresh copies of binary values the other way`,
        law: `index-only order`,
        history: { constructed: `two binary values of different bytes` },
        corrupt: wrongKinds((seen) => ({
          ...seen,
          index: { ...seen.index, copies: seen.index.reverse },
        })),
      },
      {
        name: `orders two copies of one content`,
        law: `index-only order`,
        history: { constructed: `two copies of one content` },
        corrupt: wrongKinds((seen) => ({
          ...seen,
          index: { forward: -1, reverse: 1, copies: -1 },
        })),
      },
      {
        name: `ties two unequal PlainMonthDay values or calendar Durations`,
        law: `index-only order`,
        history: {
          constructed: `two unequal PlainMonthDay values or calendar Durations`,
        },
        corrupt: indexResult(0),
      },
      {
        name: `throws on a PlainMonthDay pair in an index`,
        law: `index-only order`,
        history: {
          constructed: `two unequal PlainMonthDay values or calendar Durations`,
        },
        corrupt: indexResult(`threw TypeError`),
      },
      {
        name: `puts a calendar Duration before a Duration`,
        law: `index-only order`,
        history: { constructed: `a calendar Duration beside a Duration` },
        corrupt: reversedIndex,
      },
      {
        name: `orders a bigint and a number by value in an index`,
        law: `index-only order`,
        history: { constructed: `a bigint above a number in an index` },
        corrupt: reversedIndex,
      },
      {
        name: `throws on two Temporal types in an index`,
        law: `index-only order`,
        history: {
          constructed: `a PlainDate beside another Temporal type in an index`,
        },
        corrupt: indexResult(`threw TypeError`),
      },
      {
        name: `orders two Temporal types against their names`,
        law: `index-only order`,
        history: {
          constructed: `a PlainDate beside another Temporal type in an index`,
        },
        corrupt: reversedIndex,
      },
    ],
  })
  // The WHERE path of the non-finite rule. Each history compares two row
  // fields, so no literal is folded. The model reads the numeric values of
  // the two kinds: a predicate holds when the values order that way.
  oracleProperty({
    id: `comparison.where-non-finite`,
    law: {
      statement: `For every two values of which one is NaN or an invalid Date and the other is a number, a Date, NaN or an invalid Date, the compiled eq, gt, gte, lt and lte return the result of the numeric class: NaN and an invalid Date equal each other and exceed every other number and Date.`,
      authority: `The evaluator contract in src/query/compiler/evaluators.ts (NaN equality) and the published NaN ordering change (#1582) in packages/db/CHANGELOG.md: PostgreSQL float semantics for NaN and invalid Dates in WHERE and in order.`,
      limits: `Integers and timestamps from -3 to 3; two row fields of one row. Pairs without NaN or an invalid Date belong to the evaluator owners.`,
    },
    owns: [`src/utils/comparison.ts#isUnorderable`],
    histories: {
      arbitrary: arbitraryKindHistory(nonFiniteKindPairs),
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [kindStates.invalidDateAndFinite, kindStates.twoNonFinite],
      measured: [
        kindStates.nonFiniteAmongNumbers,
        kindStates.scopesOnOneKind,
        kindStates.scopesDescending,
      ],
      constructed: [
        {
          name: `an invalid Date beside a Date or a number in WHERE`,
          enters: [kindStates.invalidDateAndFinite],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              `invalid Date`,
              pick(base, [`Date`, `number`]),
              base.left,
              base.right,
            ),
        },
        {
          name: `NaN beside an invalid Date in WHERE`,
          enters: [kindStates.twoNonFinite],
          build: (base): KindHistory =>
            kindsHistory(base, `NaN`, `invalid Date`, base.left, base.right),
        },
      ],
    },
    model: (history) => {
      const [leftKind, rightKind] = kindsOf(history)
      const order = sign(
        numericValue(leftKind, history.left) -
          numericValue(rightKind, history.right),
      )
      return {
        eq: order === 0,
        gt: order > 0,
        gte: order >= 0,
        lt: order < 0,
        lte: order <= 0,
      }
    },
    reached: reachedKindStates,
    driver: (plan, observe) => {
      const [leftKind, rightKind] = kindsOf(plan)
      const row = {
        left: kindOperand(leftKind, plan.left),
        right: kindOperand(rightKind, plan.right),
      }
      const left = new PropRef([`row`, `left`])
      const right = new PropRef([`row`, `right`])
      const result = (
        compare: (
          a: PropRef,
          b: PropRef,
        ) => Parameters<typeof compileExpression>[0],
      ): unknown => {
        try {
          return compileExpression(compare(left, right))({ row })
        } catch (error) {
          return `threw ${error instanceof Error ? error.name : typeof error}`
        }
      }
      observe(`evaluated`, {
        eq: result(eq),
        gt: result(gt),
        gte: result(gte),
        lt: result(lt),
        lte: result(lte),
      })
    },
    check: (_plan, trace, owed) =>
      differs(
        `evaluated`,
        `where non-finite order`,
        trace.find(({ checkpoint }) => checkpoint === `evaluated`)?.value,
        owed,
      ) ?? pass,
    calibrations: [
      {
        name: `an invalid Date equals a finite value`,
        law: `where non-finite order`,
        history: {
          constructed: `an invalid Date beside a Date or a number in WHERE`,
        },
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: { eq: true, gt: false, gte: true, lt: false, lte: true },
          })),
      },
      {
        name: `NaN differs from an invalid Date`,
        law: `where non-finite order`,
        history: { constructed: `NaN beside an invalid Date in WHERE` },
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: { eq: false, gt: false, gte: false, lt: false, lte: false },
          })),
      },
    ],
  })
})
