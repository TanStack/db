/**
 * This oracle owns the order and equality domains that queries and indexes use,
 * checked on the value that each comparison or normalization function returns
 * and on the rows that each sorting path returns. It owns
 * `src/utils/comparison.ts`, and for order across kinds the ordered reads of
 * `BTreeIndex`, `BasicIndex` and `ReverseIndex`, `currentStateAsChanges`,
 * `processOrderBy`, the pooled view's `rowComparator` and
 * `requestLimitedSnapshot`.
 *
 * ```ts
 * defaultComparator(a, b)                         // → 0 for equal values, the opposite sign for (b, a), and a transitive order
 * defaultComparator(NaN, 1)                       // → positive: NaN and invalid Dates share one position after finite values; null stays first
 * ascComparator([1], [1, 0], opts)                // → negative: a shorter equal prefix comes first; otherwise the first unequal element decides
 * makeComparator(opts)(new Date(5), 10)           // → negative: different kinds order by class, numeric kinds by value, on every sorting path
 * makeComparator(opts, 'index')(symbolA, symbolB) // → 0 only for the same symbol; a stable sign that reverses when direction reverses
 * normalizeValue(new Uint8Array([1, 2]))          // → one Map key for equal bytes, a distinct one for different bytes, never a user string's key
 * ```
 *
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
 * A separate symbol property receives the architecture's physical index
 * comparator law through `makeComparator(..., 'index')`. It accepts either
 * strict orientation for distinct symbols and fixes no creation-order IDs.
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
import { beforeAll, beforeEach, describe, expect, vi } from 'vitest'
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
import { createCollection } from '../src/collection/index.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { ReverseIndex } from '../src/indexes/reverse-index.js'
import { Query } from '../src/query/index.js'
import { createLiveQueryCollection } from '../src/query/live-query-collection.js'
import { createPooledLiveQuery } from '../src/query/pooled-live-query.js'
import { mockSyncCollectionOptions, withOracleCleanup } from './utils.js'
import {
  differs,
  oracleProperty,
  oracleReplayRequested,
  pass,
} from './oracle-config.js'
import { defaultOpts, lexicalOpts } from './comparison-options.js'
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
  rethrowOracleFailure,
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
  taggedOrderSign,
  taggedOrderValues,
} from './comparison-laws-oracle'
import type { CompareOptions } from '../src/query/builder/types'
import type { ComparisonFailure } from './comparison-failure-support'
import type { NonFiniteInput } from './comparison-laws-oracle'
import type { Observation } from './oracle-config.js'

const nullsLastOpts: CompareOptions = {
  direction: `asc`,
  nulls: `last`,
  stringSort: `locale`,
}

// These properties judge immediate comparator and normalization results; there
// is no mutable history or cleanup. Each function return is its observation cut.
// The fixed campaign preserves one sample set, while the random campaign explores
// new values. To replay a failure, run the printed Replay: line as it is: it
// sets every coordinate, including TANSTACK_DB_ORACLE_UNIT, and runs
// `pnpm exec oracle-replay` on this file.
const fixedSeed = 20260911
const campaignRuns = 100
// Each property registers as `comparison.<number>`, in file order. A path
// replay selects one with TANSTACK_DB_ORACLE_PROPERTY=comparison.<number>.
let nextPropertyId = 0

function comparisonProperty<Ts extends [unknown, ...Array<unknown>]>(
  arbitraries: { [K in keyof Ts]: fc.Arbitrary<Ts[K]> },
  work?: { ratio: number },
): (name: string, check: (...values: Ts) => void) => void {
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
        work,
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

describe(`symbol index comparison`, () => {
  // Warm only the runtime reference namespace, before work is measured.
  // Every history creates its own symbols; their relative order remains free.
  beforeAll(() => {
    makeComparator(lexicalOpts, `index`)(Symbol(`warm`), Symbol(`warm`))
  })

  type SymbolObservation = { results: Array<unknown>; error: string | null }
  oracleProperty({
    id: `comparison.symbol-index-order`,
    law: {
      statement: `An index comparator returns zero exactly for the same symbol, orders distinct symbols with stable opposite numeric signs, and reverses that sign when direction reverses.`,
      authority: `packages/db/src/query/live/ARCHITECTURE.md Identity: tree indexes give symbols a stable runtime-local order, and comparator equality holds only for the same symbol; existing comparison sign laws.`,
      limits: `Two local symbols sharing a generated description, ascending/descending index mode, and a warm runtime reference namespace. No prescribed strict orientation, registered-symbol lifetime, object/mixed-kind order, array order, WHERE ranges, or Collection delivery.`,
    },
    owns: [
      `src/utils/comparison.ts#ascComparator`,
      `src/utils/comparison.ts#makeComparator`,
    ],
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.record({
        description: fc.string({ maxLength: 8 }),
        same: fc.boolean(),
        direction: fc.constantFrom(`asc` as const, `desc` as const),
      }),
      runs: 100,
      fixedSeeds: [20261215],
      states: [
        `same local symbol`,
        `distinct local symbols with equal descriptions`,
      ],
      constructed: [
        {
          name: `same symbol`,
          enters: [`same local symbol`],
          build: (base) => ({ ...base, same: true }),
        },
        {
          name: `distinct symbols with equal descriptions`,
          enters: [`distinct local symbols with equal descriptions`],
          build: (base) => ({ ...base, same: false }),
        },
      ],
    },
    // Symbol identity, not description text or production's allocated IDs,
    // predicts equality. Either nonzero orientation is an allowed answer.
    model: ({ same }) => ({
      valid: true,
      self: [0, 0],
      equal: same,
      opposite: true,
      repeated: true,
      directionOpposite: true,
      error: null,
    }),
    driver: ({ description, same, direction }, observe) => {
      const left = Symbol(description)
      const right = same ? left : Symbol(description)
      const compare = makeComparator({ ...lexicalOpts, direction }, `index`)
      const reverse = makeComparator(
        { ...lexicalOpts, direction: direction === `asc` ? `desc` : `asc` },
        `index`,
      )
      const observed: SymbolObservation = { results: [], error: null }
      try {
        observed.results = [
          compare(left, left),
          compare(right, right),
          compare(left, right),
          compare(right, left),
          compare(left, right),
          reverse(left, right),
        ]
      } catch (failure) {
        rethrowOracleFailure(failure)
        observed.error =
          failure instanceof Error ? failure.message : String(failure)
      }
      // A wrong Symbol, function or cyclic object cannot enter the data
      // trace directly. Its type is sufficient to violate a numeric result;
      // preserve numeric values verbatim, including NaN and signed infinity.
      observe(`symbol comparisons`, {
        ...observed,
        results: observed.results.map((value) =>
          typeof value === `number` ? value : { invalidType: typeof value },
        ),
      })
      if (left.description === right.description)
        observe(
          `reach`,
          left === right
            ? `same local symbol`
            : `distinct local symbols with equal descriptions`,
        )
    },
    check: (_plan, trace, expected) => {
      const observed = trace.find(
        ({ checkpoint }) => checkpoint === `symbol comparisons`,
      )?.value as SymbolObservation | undefined
      const signs = (observed?.results ?? []).map((value) =>
        typeof value === `number` && !Number.isNaN(value)
          ? value < 0
            ? -1
            : value > 0
              ? 1
              : 0
          : null,
      )
      return (
        differs(
          `symbol comparisons`,
          `symbol index order`,
          {
            valid: signs.length === 6 && signs.every((value) => value !== null),
            self: signs.slice(0, 2),
            equal: signs[2] === 0,
            opposite: signs[2] === -(signs[3] ?? Number.NaN),
            repeated: signs[2] === signs[4],
            directionOpposite: signs[2] === -(signs[5] ?? Number.NaN),
            error: observed?.error,
          },
          expected,
        ) ?? pass
      )
    },
    calibrations: [
      {
        name: `a symbol self-comparison returns a non-number`,
        history: { constructed: `same symbol` },
        law: `symbol index order`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `symbol comparisons`
              ? {
                  ...entry,
                  value: {
                    results: [{ invalidType: `symbol` }, 0, 0, 0, 0, 0],
                    error: null,
                  },
                }
              : entry,
          ),
      },
      {
        name: `equal descriptions collapse distinct symbols`,
        history: { constructed: `distinct symbols with equal descriptions` },
        law: `symbol index order`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `symbol comparisons`
              ? {
                  ...entry,
                  value: { results: [0, 0, 0, 0, 0, 0], error: null },
                }
              : entry,
          ),
      },
      {
        name: `reversing direction keeps the same strict sign`,
        history: { constructed: `distinct symbols with equal descriptions` },
        law: `symbol index order`,
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `symbol comparisons`) return entry
            const value = entry.value as SymbolObservation
            return {
              ...entry,
              value: {
                ...value,
                results: [...value.results.slice(0, 5), value.results[2]],
              },
            }
          }),
      },
    ],
  })
})

// Maintainer decision ARRAY-ORDER-2026-12-15 adopts PostgreSQL native-array
// first-difference order. The input supplies a smaller value and a positive
// gap, so the model needs no array comparator: the shorter left operand has
// the larger first differing number, despite its length and opposing suffix.
// Reverse numeric string collation checks that options reach each element.
// Both empty and nonempty equal prefixes preserve every generated prefix and
// suffix. We compare at return, and count custom-collation calls separately:
// no call after the decisive pair is necessary. This is a direct comparator
// witness, not proof of query/index delivery or PostgreSQL dimension metadata.
type ArrayOrderInput = {
  prefix: Array<number>
  suffix: Array<number>
  lower: number
  gap: number
  mode: `number` | `custom string`
  direction: `asc` | `desc`
}
const arrayOrderCells = ([`number`, `custom string`] as const).flatMap((mode) =>
  ([`asc`, `desc`] as const).map((direction) => ({
    mode,
    direction,
    name: `${mode} ${direction}`,
  })),
)
oracleProperty({
  id: `comparison.array-first-difference`,
  law: {
    statement: `The first unequal element decides array order under the resolved element comparison. Length decides only an equal prefix. Custom collation stops at the decisive pair.`,
    authority: `ARRAY-ORDER-2026-12-15 in docs/contributing/oracle-reviews/2026-12-15-array-order.md; PostgreSQL native-array comparison, with existing CompareOptions.`,
    limits: `Dense finite integer arrays and reverse-numeric custom string arrays, both directions, generated prefixes and suffixes of length 0..4. Direct makeComparator returns and callback counts only; no nested/nullish elements, PostgreSQL dimensions, query/index receiving or provider claim.`,
  },
  owns: [
    `src/utils/comparison.ts#ascComparator`,
    `src/utils/comparison.ts#descComparator`,
    `src/utils/comparison.ts#makeComparator`,
  ],
  histories: {
    arbitrary: fc.record({
      prefix: fc.array(fc.integer({ min: -100, max: 100 }), { maxLength: 4 }),
      suffix: fc.array(fc.integer({ min: -100, max: 100 }), { maxLength: 4 }),
      lower: fc.integer({ min: -100, max: 100 }),
      gap: fc.integer({ min: 1, max: 10 }),
      mode: fc.constantFrom(`number` as const, `custom string` as const),
      direction: fc.constantFrom(`asc` as const, `desc` as const),
    }),
    runs: 100,
    fixedSeeds: [20261215],
    states: arrayOrderCells.map(({ name }) => name),
    constructed: arrayOrderCells.map(({ mode, direction, name }) => ({
      name,
      enters: [name],
      build: (base: ArrayOrderInput) => ({ ...base, mode, direction }),
    })),
  },
  // Authored ordinals determine the result, independently of the production
  // loop. Prefix/equal cases have no differing pair and still need a scan.
  model: ({ mode, direction, prefix }: ArrayOrderInput) => {
    const order = (direction === `asc` ? 1 : -1) * (mode === `number` ? 1 : -1)
    return {
      signs: [order, -order, direction === `asc` ? -1 : 1, 0],
      callBounds: [0, prefix.length + 1].map((length) => [
        length + 1,
        length + 1,
        length,
        length,
      ]),
    }
  },
  driver: ({ prefix, suffix, lower, gap, mode, direction }, observe) => {
    const upper = lower + gap
    for (const common of [[], [lower, ...prefix]]) {
      const left = [...common, upper, lower, ...suffix]
      const right = [...common, lower, upper, ...suffix, lower]
      const pairs = [
        [left, right],
        [right, left],
        [common, [...common, lower]],
        [common, [...common]],
      ] as const
      const returns = pairs.map(([a, b]) => {
        let calls = 0
        const options: CompareOptions = {
          direction,
          nulls: `first`,
          stringSort: `custom`,
          compare: (x, y) => {
            calls++
            return Number(y) - Number(x)
          },
        }
        let result: unknown
        let error: string | null = null
        try {
          const compare = makeComparator(options)
          result =
            mode === `number`
              ? compare(a, b)
              : compare(a.map(String), b.map(String))
        } catch (failure) {
          rethrowOracleFailure(failure)
          error = failure instanceof Error ? failure.message : String(failure)
        }
        return {
          sign:
            typeof result === `number` && !Number.isNaN(result)
              ? result < 0
                ? -1
                : result > 0
                  ? 1
                  : 0
              : { invalidType: typeof result },
          calls,
          error,
        }
      })
      observe(`array returns`, returns)
    }
    observe(`reach`, `${mode} ${direction}`)
  },
  check: (history, trace, expected) => {
    const returns = trace.filter(
      ({ checkpoint }) => checkpoint === `array returns`,
    )
    for (const [index, entry] of returns.entries()) {
      const actual = entry.value as Array<{
        sign: unknown
        calls: number
        error: string | null
      }>
      const valueFailure = differs(
        `array returns`,
        `first difference decides order`,
        actual.map(({ sign: resultSign, error }) => ({
          sign: resultSign,
          error,
        })),
        expected.signs.map((resultSign) => ({ sign: resultSign, error: null })),
      )
      if (valueFailure) return valueFailure
      const bound = expected.callBounds[index]
      const workFailure = differs(
        `array returns`,
        `stop at first difference`,
        actual.every(
          ({ calls }, pair) =>
            bound !== undefined &&
            Number.isInteger(calls) &&
            calls >= 0 &&
            calls <= bound[pair]!,
        ),
        true,
      )
      if (workFailure) return workFailure
    }
    return (
      differs(
        `array returns`,
        `all array comparisons ran`,
        returns.length,
        2,
      ) ??
      differs(
        `reach`,
        `array comparison reach`,
        trace.some(
          ({ checkpoint, value }) =>
            checkpoint === `reach` &&
            value === `${history.mode} ${history.direction}`,
        ),
        true,
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: `length-first order reverses a shorter array with a larger first element`,
      history: { constructed: `number asc` },
      law: `first difference decides order`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `array returns`
            ? {
                ...entry,
                value: (entry.value as Array<{ sign: number }>).map(
                  (value, index) =>
                    index < 2 ? { ...value, sign: -value.sign } : value,
                ),
              }
            : entry,
        ),
    },
    {
      name: `a correct result still compares the suffix after the first difference`,
      history: { constructed: `custom string asc` },
      law: `stop at first difference`,
      corrupt: (trace, history) =>
        trace.map((entry, cut) =>
          entry.checkpoint === `array returns`
            ? {
                ...entry,
                value: (entry.value as Array<{ calls: number }>).map(
                  (value, index) =>
                    index < 2
                      ? {
                          ...value,
                          calls: cut === 0 ? 2 : history.prefix.length + 3,
                        }
                      : value,
                ),
              }
            : entry,
        ),
    },
    ...arrayOrderCells.map(({ name }) => ({
      name: `missing ${name} receiving state`,
      history: { constructed: name },
      law: `array comparison reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
  ],
})

// The existing shorter-equal-prefix law does not choose which differing
// element wins. Null placement is an independent option axis: an absent
// element past the prefix is not an authored undefined value to compare.
oracleProperty({
  id: `comparison.array-prefix-order`,
  law: {
    statement: `An ascending integer-array comparison puts a shorter equal prefix before its extension, with either null placement option.`,
    authority: `The existing shorter-prefix array contract in this owner's array comparison section and the independent null-placement axis of CompareOptions.`,
    limits: `Dense integer prefixes of length 0..4 followed by one integer, ascending direction and default string mode. No first-differing-element policy, recursive array order, nullish array elements or query/index receiving claim.`,
  },
  owns: [`src/utils/comparison.ts#ascComparator`],
  histories: {
    arbitrary: fc.record({
      prefix: fc.array(fc.integer(), { maxLength: 4 }),
      last: fc.integer(),
      nulls: fc.constantFrom(`first` as const, `last` as const),
    }),
    runs: 100,
    fixedSeeds: [20261215],
    states: [
      `first empty prefix`,
      `first nonempty prefix`,
      `last empty prefix`,
      `last nonempty prefix`,
    ],
    constructed: ([`first`, `last`] as const).flatMap((nulls) =>
      [true, false].map((empty) => ({
        name: `${nulls} ${empty ? `empty` : `nonempty`} prefix`,
        enters: [`${nulls} ${empty ? `empty` : `nonempty`} prefix`],
        build: (base: {
          prefix: Array<number>
          last: number
          nulls: `first` | `last`
        }) => ({
          ...base,
          nulls,
          prefix: empty
            ? []
            : base.prefix.length
              ? [...base.prefix]
              : [base.last],
        }),
      })),
    ),
    fixed: [
      {
        name: `nonempty equal prefix with nulls last`,
        history: { prefix: [1], last: 2, nulls: `last` },
      },
    ],
  },
  model: () => ({ signs: [-1, 1], error: null }),
  driver: ({ prefix, last, nulls }, observe) => {
    const extension = [...prefix, last]
    const options = { ...defaultOpts, nulls }
    let results: Array<unknown> = []
    let error: string | null = null
    try {
      results = [
        ascComparator(prefix, extension, options),
        ascComparator(extension, prefix, options),
      ]
    } catch (failure) {
      rethrowOracleFailure(failure)
      error = failure instanceof Error ? failure.message : String(failure)
    }
    observe(`prefix return`, {
      signs: results.map((value) =>
        typeof value === `number` && !Number.isNaN(value)
          ? sign(value)
          : { invalidType: typeof value },
      ),
      error,
    })
    if (extension.length === prefix.length + 1)
      observe(
        `reach`,
        `${nulls} ${prefix.length === 0 ? `empty` : `nonempty`} prefix`,
      )
  },
  check: (_plan, trace, expected) =>
    differs(
      `prefix return`,
      `shorter equal prefix`,
      trace.find((entry) => entry.checkpoint === `prefix return`)?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: `an out-of-range read reverses prefix order`,
      history: { constructed: `last nonempty prefix` },
      law: `shorter equal prefix`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `prefix return`
            ? { ...entry, value: { signs: [1, -1], error: null } }
            : entry,
        ),
    },
  ],
})

// Reflexivity does not choose an order between different arrays. Every array
// below is supported by the existing primitive-array grammar. The pure model
// predicts only numeric zero at self-return, while deterministic work protects
// the loop boundary without adopting a first-difference comparison policy.
oracleProperty({
  id: `comparison.array-reflexive-work`,
  law: {
    statement: `Self-comparison of a supported primitive array returns numeric zero without throwing under the default comparison options.`,
    authority: `The existing comparator reflexivity law and bounded primitive-array domain stated at the start of this owner; deterministic speed-shortcut work law, maintainer decision 2026-11-12.`,
    limits: `One self-comparison of an array of at most five existing comparable primitives under default options. No order between different arrays, array first-difference rule, mixed-kind precedence or query delivery.`,
  },
  owns: [`src/utils/comparison.ts#ascComparator`],
  work: { ratio: 1 },
  histories: {
    arbitrary: arbitraryComparableArray,
    runs: 100,
    fixedSeeds: [20261215],
    states: [`empty array self-comparison`, `nonempty array self-comparison`],
    constructed: [
      {
        name: `empty array`,
        enters: [`empty array self-comparison`],
        build: () => [],
      },
      {
        name: `nonempty array`,
        enters: [`nonempty array self-comparison`],
        build: (base) => [0, ...base.slice(0, 4)],
      },
    ],
  },
  model: () => ({ result: 0, error: null }),
  driver: (values, observe) => {
    let result: unknown
    let error: string | null = null
    try {
      result = ascComparator(values, values, defaultOpts)
    } catch (failure) {
      rethrowOracleFailure(failure)
      error = failure instanceof Error ? failure.message : String(failure)
    }
    observe(`array self-return`, {
      result:
        typeof result === `number` ? result : { invalidType: typeof result },
      error,
    })
    const state =
      values.length === 0
        ? `empty array self-comparison`
        : `nonempty array self-comparison`
    observe(`reach`, state)
  },
  check: (_plan, trace, expected) =>
    differs(
      `array self-return`,
      `array reflexivity`,
      trace.find(({ checkpoint }) => checkpoint === `array self-return`)?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: `self-comparison returns nonzero`,
      history: { constructed: `empty array` },
      law: `array reflexivity`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `array self-return`
            ? { ...entry, value: { result: 1, error: null } }
            : entry,
        ),
    },
    {
      name: `self-comparison returns a non-number`,
      history: { constructed: `nonempty array` },
      law: `array reflexivity`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `array self-return`
            ? {
                ...entry,
                value: { result: { invalidType: `symbol` }, error: null },
              }
            : entry,
        ),
    },
  ],
})

describe(`ascComparator property-based tests`, () => {
  describe(`comparator laws`, () => {
    // The numeric fast path owes a cost law as well as its value law. Site
    // counts distinguish its removal without depending on elapsed time.
    comparisonProperty([arbitraryComparablePrimitive], { ratio: 1 })(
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
      `lexical sort: antisymmetry and UTF-16 code-unit order hold for strings`,
      (a, b) => {
        const ab = ascComparator(a, b, lexicalOpts)
        const ba = ascComparator(b, a, lexicalOpts)
        expect(checkAntisymmetry(ab, ba)).toBe(true)
        const len = Math.min(a.length, b.length)
        let expected: -1 | 0 | 1 = 0
        for (let i = 0; i < len; i++) {
          const diff = a.charCodeAt(i) - b.charCodeAt(i)
          if (diff !== 0) {
            expected = diff < 0 ? -1 : 1
            break
          }
        }
        if (expected === 0 && a.length !== b.length) {
          expected = a.length < b.length ? -1 : 1
        }
        expect(sign(ab)).toBe(expected)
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

/**
 * The NaN and invalid-Date law below and the signed-infinity and Temporal
 * laws after it share one observation: the raw number that a comparison
 * returned, or a description of what it did instead. A NaN, a value that is
 * not a number, and a throw are recorded as text, so the check can reject
 * them; `-0` stays distinct from `0` in the recorded data.
 */
function comparisonResult(compare: () => unknown): number | string {
  try {
    const result = compare()
    return typeof result === `number` && !Number.isNaN(result)
      ? result
      : `not a sign: ${String(result)}`
  } catch (error) {
    return `threw ${error instanceof Error ? error.name : typeof error}`
  }
}

const valueAt = (
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  checkpoint: string,
): unknown => trace.find((entry) => entry.checkpoint === checkpoint)?.value

/**
 * NaN and invalid Dates under the default order. The published NaN ordering
 * change (#1582) gives them one shared position after every finite number or
 * valid Date, with null first. The model is the companion's tagged order:
 * `taggedOrderValues` builds the rows from the history's tags and finite
 * epoch days, and `taggedOrderSign` ranks null, finite and non-finite tags and
 * orders finite rows by their day. It never asks production which values are
 * unorderable. Two non-finite rows owe an exact zero, which the transferred
 * legacy check required; every other tie owes only a zero sign.
 *
 * Each history compares every ordered pair of its rows with `ascComparator`
 * under the default options and records the raw results at `compared`. It
 * then sorts the rows with the exported `defaultComparator` and records their
 * ids at `sorted`, so a lost, duplicated or misplaced non-finite row shows.
 * Three declared states keep the legacy witnesses: duplicate NaNs among
 * several finite numbers, NaN beside null, and an invalid Date beside a valid
 * one. Each has a constructed history that keeps the generated days.
 */
type NonFiniteCell = OrderSign | `tie`
type NonFiniteOrder = {
  results: Array<Array<NonFiniteCell>>
  sorted: Array<string>
}
const nonFiniteStates = {
  duplicateNaN: `duplicate NaN among finite numbers`,
  nanBesideNull: `NaN beside null`,
  invalidDate: `an invalid Date beside a valid Date`,
} as const
const nonFiniteLaw = `comparison.non-finite-witnesses`

function owedNonFiniteOrder(input: NonFiniteInput): NonFiniteOrder {
  const rows = taggedOrderValues(input)
  return {
    results: rows.map((a) =>
      rows.map((b) => {
        const order = taggedOrderSign(a, b)
        const bothNonFinite =
          a.category === `unordered` && b.category === `unordered`
        return order === 0 && !bothNonFinite ? `tie` : order
      }),
    ),
    sorted: [...rows].sort(taggedOrderSign).map((row) => row.id),
  }
}

function reachedNonFiniteStates(input: NonFiniteInput): Array<string> {
  const numbers = input.family === `number`
  return [
    ...(numbers && input.unorderedCount === 2 && input.finiteDays.length >= 2
      ? [nonFiniteStates.duplicateNaN]
      : []),
    ...(numbers && input.includeNull ? [nonFiniteStates.nanBesideNull] : []),
    ...(input.family === `date` ? [nonFiniteStates.invalidDate] : []),
  ]
}

type NonFiniteOperand = number | Date | null
function driveNonFiniteOrder(
  plan: NonFiniteInput,
  observe: (checkpoint: string, value: unknown) => void,
  compare: (a: NonFiniteOperand, b: NonFiniteOperand) => number = (a, b) =>
    ascComparator(a, b, DEFAULT_COMPARE_OPTIONS),
  sortCompare: (
    a: NonFiniteOperand,
    b: NonFiniteOperand,
  ) => number = defaultComparator,
): void {
  const rows = taggedOrderValues(plan)
  observe(
    `compared`,
    rows.map((a) =>
      rows.map((b) => comparisonResult(() => compare(a.value, b.value))),
    ),
  )
  let sorted: Array<string> | string
  try {
    sorted = [...rows]
      .sort((a, b) => sortCompare(a.value, b.value))
      .map((row) => row.id)
  } catch (error) {
    sorted = `threw ${error instanceof Error ? error.name : typeof error}`
  }
  observe(`sorted`, sorted)
}

// A raw result becomes the model's vocabulary: its sign, `tie` for any zero
// where the model owes only a zero sign, and the exact number where it owes
// an exact zero, so `-0` there differs.
function checkNonFiniteOrder(
  _plan: NonFiniteInput,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: NonFiniteOrder,
) {
  const results = valueAt(trace, `compared`) as
    Array<Array<number | string>> | undefined
  const cells = results?.map((row, i) =>
    row.map((result, j) =>
      typeof result !== `number`
        ? result
        : owed.results[i]?.[j] === `tie` && result === 0
          ? `tie`
          : result < 0
            ? -1
            : result > 0
              ? 1
              : result,
    ),
  )
  return (
    differs(`compared`, nonFiniteLaw, cells, owed.results) ??
    differs(`sorted`, nonFiniteLaw, valueAt(trace, `sorted`), owed.sorted) ??
    pass
  )
}

// Test-side tags for the wrong designs: a NaN or invalid Date, and a finite
// number or valid Date.
const isNonFiniteOperand = (value: NonFiniteOperand): boolean =>
  typeof value === `number`
    ? Number.isNaN(value)
    : value instanceof Date && Number.isNaN(value.getTime())
const isFiniteOperand = (value: NonFiniteOperand): boolean =>
  value !== null && !isNonFiniteOperand(value)

describe(`NaN and invalid Date default-order refinement`, () => {
  oracleProperty({
    id: `comparison.non-finite-witnesses`,
    law: {
      statement: `The default comparator refines the tagged finite and non-finite order: NaN and invalid Dates share one position after finite values, and null stays first.`,
      authority: comparisonAuthority,
      limits: `Ascending default options; one to five distinct finite epoch days from -20000 to 20000 as numbers or valid Dates, one or two NaNs or invalid Dates, and optional null, in one family per history. The legacy witnesses (duplicate NaN among finite numbers, NaN with null, an invalid Date beside a valid one) are declared states. Mixed families and Temporal values are not generated.`,
    },
    owns: [`src/utils/comparison.ts`],
    histories: {
      arbitrary: arbitraryNonFiniteInput,
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        nonFiniteStates.duplicateNaN,
        nonFiniteStates.nanBesideNull,
        nonFiniteStates.invalidDate,
      ],
      constructed: [
        {
          name: `two NaNs among the generated numbers`,
          enters: [nonFiniteStates.duplicateNaN],
          build: (base): NonFiniteInput => {
            const first = base.finiteDays[0]!
            return {
              ...base,
              family: `number`,
              unorderedCount: 2,
              finiteDays:
                base.finiteDays.length >= 2
                  ? [...base.finiteDays]
                  : [first, first === 20_000 ? first - 1 : first + 1],
            }
          },
        },
        {
          name: `NaN beside null and the generated numbers`,
          enters: [nonFiniteStates.nanBesideNull],
          build: (base): NonFiniteInput => ({
            ...base,
            finiteDays: [...base.finiteDays],
            family: `number`,
            includeNull: true,
          }),
        },
        {
          name: `an invalid Date beside the generated Dates`,
          enters: [nonFiniteStates.invalidDate],
          build: (base): NonFiniteInput => ({
            ...base,
            finiteDays: [...base.finiteDays],
            family: `date`,
          }),
        },
      ],
    },
    model: owedNonFiniteOrder,
    reached: reachedNonFiniteStates,
    driver: (plan, observe) => driveNonFiniteOrder(plan, observe),
    check: checkNonFiniteOrder,
    // Each calibration is a mutant driver: the wrong comparison or the wrong
    // default sort runs on a constructed history, and the check must reject
    // its observations under this law.
    calibrations: [
      {
        name: `rejects a wrong comparison that ties NaN and finite numbers`,
        law: nonFiniteLaw,
        history: { constructed: `two NaNs among the generated numbers` },
        driver: (plan, observe) =>
          driveNonFiniteOrder(plan, observe, (a, b) =>
            isNonFiniteOperand(a) && isFiniteOperand(b)
              ? 0
              : ascComparator(a, b, DEFAULT_COMPARE_OPTIONS),
          ),
      },
      {
        name: `rejects a wrong comparison that ties invalid and valid Dates`,
        law: nonFiniteLaw,
        history: { constructed: `an invalid Date beside the generated Dates` },
        driver: (plan, observe) =>
          driveNonFiniteOrder(plan, observe, (a, b) =>
            isNonFiniteOperand(a) && isFiniteOperand(b)
              ? 0
              : ascComparator(a, b, DEFAULT_COMPARE_OPTIONS),
          ),
      },
      {
        name: `rejects a default sort that ties NaN to finite values`,
        law: nonFiniteLaw,
        history: { constructed: `two NaNs among the generated numbers` },
        driver: (plan, observe) =>
          driveNonFiniteOrder(
            plan,
            observe,
            (a, b) => ascComparator(a, b, DEFAULT_COMPARE_OPTIONS),
            (a, b) =>
              isNonFiniteOperand(a) || isNonFiniteOperand(b)
                ? 0
                : defaultComparator(a, b),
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

  /**
   * Signed infinity is a valid comparison result, so a custom collation that
   * returns it must reach the caller unchanged: a comparator that reduced
   * every result to -1, 0 or 1 would still be antisymmetric but would lose
   * the value. Every history compares two generated strings with
   * `makeComparator` under ascending, nulls-first options and one custom
   * collation, which returns -Infinity, 0 or Infinity by code-unit order.
   *
   * The model computes that collation's result from `codeUnitOrder`, so it
   * never asks JavaScript's `<` or production. It owes the forward result
   * exactly, the reverse result exactly, and an exact zero for a string
   * compared with itself; the exact reverse is the antisymmetry this law
   * names. The driver records each raw return, or the thrown error's name,
   * at the `compared` checkpoint.
   */
  type CustomInfinityHistory = { left: string; right: string }
  type CustomInfinityResults = {
    forward: number | string
    reverse: number | string
    self: number | string
  }
  const customInfinityStates = {
    before: `the custom collation returns -Infinity`,
    after: `the custom collation returns Infinity`,
    tie: `the custom collation returns 0`,
  } as const
  const infinityCollation = (left: string, right: string): number => {
    const order = codeUnitOrder(left, right)
    return order < 0 ? -Infinity : order > 0 ? Infinity : 0
  }
  const arbitraryCustomInfinityHistory: fc.Arbitrary<CustomInfinityHistory> =
    fc.record({
      left: fc.string({ maxLength: 4 }),
      right: fc.string({ maxLength: 4 }),
    })
  const driveCustomInfinity = (
    plan: CustomInfinityHistory,
    observe: (checkpoint: string, value: unknown) => void,
    options: CompareOptions = {
      ...defaultOpts,
      stringSort: `custom`,
      compare: (a, b) => (a === b ? 0 : a < b ? -Infinity : Infinity),
    },
  ): void => {
    const comparator = makeComparator(options)
    observe(`compared`, {
      forward: comparisonResult(() => comparator(plan.left, plan.right)),
      reverse: comparisonResult(() => comparator(plan.right, plan.left)),
      self: comparisonResult(() => comparator(plan.left, plan.left)),
    } satisfies CustomInfinityResults)
  }
  // A string followed by one more character comes after it in code-unit
  // order; the generated right string supplies that character.
  const extendedText = (base: CustomInfinityHistory): string =>
    base.left.slice(0, 3) + (base.right.slice(0, 1) || `a`)

  oracleProperty({
    id: `comparison.signed-infinity-custom`,
    law: {
      statement: `A comparator made with a valid custom string comparison preserves that comparison's signed infinity and stays antisymmetric.`,
      authority: comparisonAuthority,
      limits: `Two generated strings of at most four characters under ascending, nulls-first options, and one custom comparison that returns -Infinity, 0 or Infinity by code-unit order; descending direction is not claimed.`,
    },
    owns: [`src/utils/comparison.ts`],
    histories: {
      arbitrary: arbitraryCustomInfinityHistory,
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        customInfinityStates.before,
        customInfinityStates.after,
        customInfinityStates.tie,
      ],
      constructed: [
        {
          name: `a string before its extension`,
          enters: [customInfinityStates.before],
          build: (base): CustomInfinityHistory => ({
            left: base.left.slice(0, 3),
            right: extendedText(base),
          }),
        },
        {
          name: `an extension after its string`,
          enters: [customInfinityStates.after],
          build: (base): CustomInfinityHistory => ({
            left: extendedText(base),
            right: base.left.slice(0, 3),
          }),
        },
        {
          name: `one string on both sides`,
          enters: [customInfinityStates.tie],
          build: (base): CustomInfinityHistory => ({
            left: base.left,
            right: base.left,
          }),
        },
      ],
    },
    model: ({ left, right }): CustomInfinityResults => ({
      forward: infinityCollation(left, right),
      reverse: infinityCollation(right, left),
      self: 0,
    }),
    reached: ({ left, right }) => {
      const order = infinityCollation(left, right)
      return [
        order < 0
          ? customInfinityStates.before
          : order > 0
            ? customInfinityStates.after
            : customInfinityStates.tie,
      ]
    },
    driver: (plan, observe) => driveCustomInfinity(plan, observe),
    check: (_plan, trace, owed) =>
      differs(
        `compared`,
        `comparison.signed-infinity-custom`,
        trace.find(({ checkpoint }) => checkpoint === `compared`)?.value,
        owed,
      ) ?? pass,
    calibrations: [
      {
        name: `reduces signed infinity to -1`,
        law: `comparison.signed-infinity-custom`,
        history: { constructed: `a string before its extension` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `compared`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CustomInfinityResults),
                    forward: -1,
                  },
                }
              : entry,
          ),
      },
      {
        name: `ignores the custom comparison`,
        law: `comparison.signed-infinity-custom`,
        history: { constructed: `an extension after its string` },
        driver: (plan, observe) =>
          driveCustomInfinity(plan, observe, lexicalOpts),
      },
    ],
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

// Both orders owe the model's sign, reversed for the reversed pair, and a
// model tie owes an exact zero in both directions.
function expectOrderSigns(
  actual: number,
  reverse: number,
  expected: -1 | 0 | 1,
): void {
  expect(sign(actual)).toBe(expected)
  expect(sign(reverse)).toBe(expected === 0 ? 0 : -expected)
  if (expected === 0) {
    expect(actual).toBe(0)
    expect(reverse).toBe(0)
  }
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
  expectOrderSigns(actual, reverse, expected)
  // The old unit block asserted an exact zero for two distinct instances.
  if (expected === 0) expect(left).not.toBe(right)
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
  expectOrderSigns(actual, reverse, expected)
  if (expected === 0 && input.leftZone !== input.rightZone) {
    // A text-order mutant sees different strings for one model instant.
    expect(left.toString()).not.toBe(right.toString())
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

/**
 * The Temporal law as one property over both value types. The model is the
 * pair of independent signs above: `modelPlainDateSign` orders the supplied
 * ISO fields by year, then month, then day, and `modelNanosecondSign` orders
 * the supplied nanosecond offsets from one fixed instant, whatever the zone.
 * A tie owes an exact zero in both directions, as the transferred legacy
 * check required. The driver builds two separate Temporal objects for every
 * history, compares them forward and reversed with `ascComparator` under the
 * default options, and records both raw results at `compared`.
 *
 * Six declared states keep the legacy pairs: the year decides against the
 * month (2023-12-28 before 2024-01-01), the month decides, the day decides,
 * one calendar date on two objects, one instant shown in two offset zones,
 * and adjacent nanosecond instants inside one millisecond. Each constructed
 * history takes its fields, offsets and zones from the generated base, and
 * derives them from the other value type's fields when the base has that
 * type.
 */
type TemporalHistory =
  | { kind: `plain dates`; left: IsoDateFields; right: IsoDateFields }
  | ({ kind: `zoned` } & ZonedDateTimeOrderInput)
type TemporalOrder = { forward: OrderSign; reverse: OrderSign }
const temporalStates = {
  yearDecides: `the year decides against the month`,
  monthDecides: `the month decides`,
  dayDecides: `the day decides`,
  sameDate: `one calendar date on two objects`,
  oneInstantTwoZones: `one instant shown in two offset zones`,
  adjacentInstants: `adjacent nanosecond instants inside one millisecond`,
} as const
const temporalLaw = `comparison.temporal-witnesses`
const offsetZones: ReadonlyArray<OffsetZone> = [
  `+00:00`,
  `+05:30`,
  `-05:00`,
  `+14:00`,
]
const nanosecondsPerMillisecond = 1_000_000

const arbitraryTemporalHistory: fc.Arbitrary<TemporalHistory> = fc.oneof(
  fc.record({
    kind: fc.constant(`plain dates` as const),
    left: arbitraryIsoDateFields,
    right: arbitraryIsoDateFields,
  }),
  fc.record({
    kind: fc.constant(`zoned` as const),
    leftNanoOffset: arbitraryNanoOffset,
    rightNanoOffset: arbitraryNanoOffset,
    leftZone: arbitraryOffsetZone,
    rightZone: arbitraryOffsetZone,
  }),
)

function owedTemporalOrder(history: TemporalHistory): TemporalOrder {
  const order =
    history.kind === `plain dates`
      ? modelPlainDateSign(history.left, history.right)
      : modelNanosecondSign(history.leftNanoOffset, history.rightNanoOffset)
  return { forward: order, reverse: (0 - order) as OrderSign }
}

const millisecondOf = (nanoOffset: number) =>
  Math.floor(nanoOffset / nanosecondsPerMillisecond)

function reachedTemporalStates(history: TemporalHistory): Array<string> {
  if (history.kind === `plain dates`) {
    const { left, right } = history
    if (left.year !== right.year)
      return Math.sign(left.month - right.month) ===
        -Math.sign(left.year - right.year)
        ? [temporalStates.yearDecides]
        : []
    if (left.month !== right.month) return [temporalStates.monthDecides]
    if (left.day !== right.day) return [temporalStates.dayDecides]
    return [temporalStates.sameDate]
  }
  const { leftNanoOffset: left, rightNanoOffset: right } = history
  return [
    ...(left === right && history.leftZone !== history.rightZone
      ? [temporalStates.oneInstantTwoZones]
      : []),
    ...(Math.abs(left - right) === 1 &&
    millisecondOf(left) === millisecondOf(right)
      ? [temporalStates.adjacentInstants]
      : []),
  ]
}

// The generated base's calendar fields, or fields derived from its offsets.
function plainFieldsOf(base: TemporalHistory): [IsoDateFields, IsoDateFields] {
  if (base.kind === `plain dates`) return [{ ...base.left }, { ...base.right }]
  const fields = (offset: number): IsoDateFields => {
    const n = Math.abs(offset)
    return { year: 2000 + (n % 30), month: 1 + (n % 12), day: 1 + (n % 28) }
  }
  return [fields(base.leftNanoOffset), fields(base.rightNanoOffset)]
}

// The generated base's offsets and zones, or ones derived from its fields.
function zonedOf(base: TemporalHistory): ZonedDateTimeOrderInput {
  if (base.kind === `zoned`) return { ...base }
  const offset = ({ year, month, day }: IsoDateFields) =>
    ((year - 2000) * 12 + month) * 28 + day
  return {
    leftNanoOffset: offset(base.left),
    rightNanoOffset: offset(base.right),
    leftZone: offsetZones[base.left.month % 4]!,
    rightZone: offsetZones[base.right.day % 4]!,
  }
}

function plainDatesHistory(
  left: IsoDateFields,
  right: IsoDateFields,
): TemporalHistory {
  return { kind: `plain dates`, left, right }
}

function plainDateValue({ year, month, day }: IsoDateFields) {
  return new Temporal.PlainDate(year, month, day)
}

// Production path: `ascComparator` under the default options, or a wrong
// comparison in a calibration. Each history builds fresh objects.
function driveTemporalOrder(
  plan: TemporalHistory,
  observe: (checkpoint: string, value: unknown) => void,
  compare: (left: unknown, right: unknown) => number = (left, right) =>
    ascComparator(left, right, DEFAULT_COMPARE_OPTIONS),
): void {
  const [left, right] =
    plan.kind === `plain dates`
      ? [plainDateValue(plan.left), plainDateValue(plan.right)]
      : [
          zonedValue(plan.leftNanoOffset, plan.leftZone),
          zonedValue(plan.rightNanoOffset, plan.rightZone),
        ]
  observe(`compared`, {
    forward: comparisonResult(() => compare(left, right)),
    reverse: comparisonResult(() => compare(right, left)),
  })
}

// A raw result becomes its sign; a zero stays exact, so `-0` differs from the
// owed zero of a tie.
function checkTemporalOrder(
  _plan: TemporalHistory,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: TemporalOrder,
) {
  const seen = valueAt(trace, `compared`) as
    Record<keyof TemporalOrder, number | string> | undefined
  const signOf = (result: number | string) =>
    typeof result !== `number`
      ? result
      : result < 0
        ? -1
        : result > 0
          ? 1
          : result
  return (
    differs(
      `compared`,
      temporalLaw,
      seen && { forward: signOf(seen.forward), reverse: signOf(seen.reverse) },
      owed,
    ) ?? pass
  )
}

describe(`Temporal default-order refinement`, () => {
  oracleProperty({
    id: `comparison.temporal-witnesses`,
    law: {
      statement: `The default comparator orders ISO PlainDate values by their calendar fields and ZonedDateTime values by their instants across offset zones.`,
      authority: comparisonAuthority,
      limits: `ISO PlainDates from years 2000..2030 with days 1..28, and ZonedDateTimes within two seconds of a fixed instant in the offset zones +00:00, +05:30, -05:00 and +14:00, under ascending default options. Named zones, other calendars, other Temporal types and pairs of two Temporal types are not claimed.`,
    },
    owns: [`src/utils/comparison.ts`],
    histories: {
      arbitrary: arbitraryTemporalHistory,
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        temporalStates.yearDecides,
        temporalStates.monthDecides,
        temporalStates.dayDecides,
        temporalStates.sameDate,
        temporalStates.oneInstantTwoZones,
        temporalStates.adjacentInstants,
      ],
      constructed: [
        {
          name: `December of one year and an earlier month of the next`,
          enters: [temporalStates.yearDecides],
          build: (base): TemporalHistory => {
            const [left, right] = plainFieldsOf(base)
            const year = Math.min(left.year, 2029)
            const december = { year, month: 12, day: left.day }
            const next = {
              year: year + 1,
              month: Math.min(right.month, 11),
              day: right.day,
            }
            return left.day > right.day
              ? plainDatesHistory(next, december)
              : plainDatesHistory(december, next)
          },
        },
        {
          name: `two months of one year`,
          enters: [temporalStates.monthDecides],
          build: (base): TemporalHistory => {
            const [left, right] = plainFieldsOf(base)
            const month =
              right.month !== left.month ? right.month : (left.month % 12) + 1
            return plainDatesHistory(left, {
              year: left.year,
              month,
              day: right.day,
            })
          },
        },
        {
          name: `two days of one month`,
          enters: [temporalStates.dayDecides],
          build: (base): TemporalHistory => {
            const [left, right] = plainFieldsOf(base)
            const day = right.day !== left.day ? right.day : (left.day % 28) + 1
            return plainDatesHistory(left, { ...left, day })
          },
        },
        {
          name: `one calendar date on two objects`,
          enters: [temporalStates.sameDate],
          build: (base): TemporalHistory => {
            const [left] = plainFieldsOf(base)
            return plainDatesHistory(left, { ...left })
          },
        },
        {
          name: `one instant in two offset zones`,
          enters: [temporalStates.oneInstantTwoZones],
          build: (base): TemporalHistory => {
            const zoned = zonedOf(base)
            const rightZone =
              zoned.rightZone !== zoned.leftZone
                ? zoned.rightZone
                : offsetZones[(offsetZones.indexOf(zoned.leftZone) + 1) % 4]!
            return {
              kind: `zoned`,
              ...zoned,
              rightNanoOffset: zoned.leftNanoOffset,
              rightZone,
            }
          },
        },
        {
          name: `adjacent nanoseconds inside one millisecond`,
          enters: [temporalStates.adjacentInstants],
          build: (base): TemporalHistory => {
            const zoned = zonedOf(base)
            const offset = zoned.leftNanoOffset
            const withinMillisecond =
              ((offset % nanosecondsPerMillisecond) +
                nanosecondsPerMillisecond) %
              nanosecondsPerMillisecond
            const earlier =
              withinMillisecond === nanosecondsPerMillisecond - 1
                ? offset - 1
                : offset
            const forward = zoned.rightNanoOffset >= offset
            return {
              kind: `zoned`,
              ...zoned,
              leftNanoOffset: forward ? earlier : earlier + 1,
              rightNanoOffset: forward ? earlier + 1 : earlier,
            }
          },
        },
      ],
    },
    model: owedTemporalOrder,
    reached: reachedTemporalStates,
    driver: (plan, observe) => driveTemporalOrder(plan, observe),
    check: checkTemporalOrder,
    // Each calibration is a mutant driver: a wrong comparison runs on the
    // constructed history that distinguishes it.
    calibrations: [
      {
        name: `rejects text order for one instant shown in two zones`,
        law: temporalLaw,
        history: { constructed: `one instant in two offset zones` },
        driver: (plan, observe) =>
          driveTemporalOrder(plan, observe, (left, right) =>
            String(left).localeCompare(String(right)),
          ),
      },
      {
        name: `rejects millisecond truncation across adjacent instants`,
        law: temporalLaw,
        history: { constructed: `adjacent nanoseconds inside one millisecond` },
        driver: (plan, observe) =>
          driveTemporalOrder(plan, observe, (left, right) => {
            const leftEpoch = (left as { epochNanoseconds: bigint })
              .epochNanoseconds
            const rightEpoch = (right as { epochNanoseconds: bigint })
              .epochNanoseconds
            return Number(leftEpoch / 1_000_000n - rightEpoch / 1_000_000n)
          }),
      },
      {
        name: `rejects month order before year order`,
        law: temporalLaw,
        history: {
          constructed: `December of one year and an earlier month of the next`,
        },
        driver: (plan, observe) =>
          driveTemporalOrder(plan, observe, (left, right) => {
            const [a, b] = [left, right] as Array<IsoDateFields>
            return a!.month - b!.month || a!.day - b!.day || a!.year - b!.year
          }),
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
 * Order across kinds. This section owns the order in which every sorting
 * path puts two non-null values of different kinds: the sign that
 * `makeComparator(options)` and `makeComparator(options, 'index')` return,
 * the sign an index returns where a scan has none, and the row order of each
 * production path that sorts with them. It owns
 * `src/utils/comparison.ts#makeComparator` and `#ascComparator`, and through
 * the path drivers below the ordered reads of the indexes, snapshots, live
 * queries and subscriptions.
 *
 * ```ts
 * makeComparator(asc)(new Date(5), 10) // → negative: a Date orders as its timestamp among numbers
 * makeComparator(asc)(2, 10n) // → negative: number, bigint and boolean order by value
 * makeComparator(asc)('a', { x: 1 }) // → positive: a string follows every object
 * makeComparator(asc)(instant, plainDate) // → throws TypeError
 * makeComparator(asc, 'index')(a, b) // → the sign of makeComparator(asc)(a, b), when the scan orders a and b
 * makeComparator(asc, 'index')(instant, plainDate) // → negative: Temporal types order by name
 * index.takeFromStart(n) // → the rows in the order of the comparator, on every sorting path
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
 * `ascComparator` uses the index rule for mixed kinds. Sorting is consistent:
 * every production path that orders values orders them the same way, so an
 * index too orders bigint, boolean, number and Date by value, and the law
 * has a production driver for each sorting path. The index rule is the
 * list above with the object kinds `Array`, `Binary`, `Object` and the
 * Temporal tags in code-unit order. It replaces "primitives precede
 * objects": a string now follows an object, and NaN follows the numeric
 * class only. SQLite compares INTEGER and REAL values numerically
 * (sqlite.org/datatype3.html, "Sort Order"), and a provider that pages a
 * column of numbers and bigints returns them in that order, so the numeric
 * class is one class in a scan and in an index.
 *
 * - Mixed-kind order: for every two non-null values of different kinds a
 *   scan comparator returns the sign of their classes' places; within the
 *   numeric class it returns the sign of the two values. Two Temporal
 *   values of different types have no scan order: the comparator throws a
 *   TypeError, as `compareTemporalValues` documents.
 * - Scope agreement: for every pair that a scan orders, the index comparator
 *   returns the same sign as the scan comparator, in both argument orders.
 * - Index-only order: an index must store every value, so where a scan
 *   throws or orders by identity it returns a sign that depends on content
 *   alone. Two Temporal types order by class. Two binary values order by
 *   their bytes, as SQLite orders BLOBs (`memcmp`). Two `PlainMonthDay`
 *   values, or two Durations with calendar units, tie exactly when their
 *   fields are equal, and otherwise order one way that the reversed call
 *   reverses and fresh copies repeat. A Duration with calendar units is a
 *   class of its own after the other Durations.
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
 * The index-only grammar also wraps each operand in a one-element array: an
 * array orders by its first differing element, so in an index it owes the
 * sign of its elements, and the element comparison keeps the index scope.
 *
 * Limits: one value shape for each kind, built from an integer from -3 to 3
 * (a one-element array, a one-byte binary, a one-field object, Temporal
 * values in one month, numeric strings); `en` locale and lexical strings.
 * Functions, arrays whose elements mix kinds, cross-realm values and boxed
 * primitives are not generated here; the total-order property after these
 * three generates functions beside the other kinds. Two binary values, two `PlainMonthDay`
 * values and two calendar Durations are outside scope agreement: a scan
 * orders the first by identity and throws on the others.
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
  // Each operand is the one-element array of its value. Only the index-only
  // grammar sets it: an array orders by its first differing element, so the
  // pair owes the sign of its elements.
  inArray?: boolean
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
// whose values order against their type names, as an index once ordered them.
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
  durationsAgainstText: `two Durations whose field text orders against their values`,
  twoBinaries: `two binary values of different bytes`,
  equalContent: `two values of equal content`,
  unorderedTemporal: `two unequal values of a Temporal type without a scan order`,
  calendarAndDuration: `a calendar Duration beside another Duration`,
  indexTemporalTypes: `two Temporal types in an index`,
  invalidDateAndFinite: `an invalid Date beside a finite Date or number`,
  twoNonFinite: `NaN beside an invalid Date`,
  unorderedInArrays: `two values without a scan order inside arrays`,
  equalContentInArrays: `two copies of one content inside arrays`,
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
  // The text of `-1` precedes the text of `-3`, so an index that ordered
  // two Durations by their normalized fields would put them against their
  // values.
  enter(
    both(`Temporal.Duration`) &&
      !mixed &&
      left < 0 &&
      right < 0 &&
      left !== right,
    kindStates.durationsAgainstText,
  )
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
  // Inside arrays the element comparison must keep the index scope: a scan
  // throws on these elements, or orders two binary values by identity.
  if (history.inArray === true && !scanOrders) {
    enter(
      mixed || (leftKind !== `Binary` && left !== right),
      kindStates.unorderedInArrays,
    )
    enter(!mixed && left === right, kindStates.equalContentInArrays)
  }
  return reached
}

// The grammar. A pair of kinds is one string, so every history is a record
// of primitives. Each law has its own list of pairs: the pairs of different
// kinds that a scan decides, the pairs on which both scopes owe one sign, and
// the pairs that an index orders in its own way. The two Durations are one
// Temporal type, whose scan order belongs to `Temporal.Duration.compare`, so
// that pair is an index-only pair.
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
    : isTemporalKind(left) && isTemporalKind(right)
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
  inArrays = false,
): fc.Arbitrary<KindHistory> {
  const fields = {
    direction: fc.constantFrom(`asc` as const, `desc` as const),
    mode: fc.constantFrom(`lexical` as const, `locale` as const),
    kinds: fc.constantFrom(...pairs),
    left: arbitraryOrderNumber,
    right: arbitraryOrderNumber,
  }
  return inArrays
    ? fc.record({ ...fields, inArray: fc.boolean() })
    : fc.record(fields)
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
  const operand = (kind: Kind, at: number) => {
    const value = kindOperand(kind, at)
    return plan.inArray === true ? [value] : value
  }
  const operands = (): [unknown, unknown] => [
    operand(leftKind, plan.left),
    operand(rightKind, plan.right),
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

/**
 * The total order. The laws above judge one pair at a time, so a comparator
 * can keep every pair's sign and still sort nothing: if `true` precedes a
 * function, the function precedes `0`, and `0` precedes `true`, no sorted
 * sequence of the three exists. An order by `typeof` name that carves bigint,
 * boolean and number out as one class does exactly that, because `function`
 * sorts between `boolean` and `number`.
 *
 * For every three values, the signs of their nine ordered pairs must be those
 * of one total preorder: a value ties itself, each reversed pair has the
 * opposite sign, and two steps that do not descend end where they did not
 * descend. A result that is not a sign, such as NaN, breaks the law even
 * where a throw is allowed. Functions, null
 * and undefined join the kinds of the mixed-kind law here, because the law
 * of consistency needs no place for them in the list.
 *
 * The model names, for each pair, whether a throw is allowed: only in a scan,
 * and only for two Temporal values that `compareTemporalValues` cannot order
 * (two types, or a type without an order); a throw allowed one way must come
 * the other way too. Two Instants, or an Instant against itself, owe a
 * sign. The driver
 * builds the three operands, calls both public comparators on every ordered
 * pair, and records each sign or the thrown error's name. The check judges
 * the relation at that one checkpoint.
 */
type TripleKind = Kind | `function` | `null` | `undefined`
type TripleHistory = {
  direction: `asc` | `desc`
  mode: `lexical` | `locale`
  nulls: `first` | `last`
  kinds: [TripleKind, TripleKind, TripleKind]
  at: [number, number, number]
}
// The signs of one scope: `signs[i][j]` compares operand i with operand j.
type TripleObservation = Record<`values` | `index`, Array<Array<KindSeen>>>

const tripleKinds: ReadonlyArray<TripleKind> = [
  ...kinds,
  `function`,
  `null`,
  `undefined`,
]
const numericTypes: ReadonlyArray<TripleKind> = [`bigint`, `boolean`, `number`]

// Two functions of different source text, so two functions need not tie.
const tripleOperand = (kind: TripleKind, at: number): unknown =>
  kind === `function`
    ? at > 0
      ? function positive() {
          return at
        }
      : function other() {
          return at
        }
    : kind === `null`
      ? null
      : kind === `undefined`
        ? undefined
        : kindOperand(kind, at)

// Two calendar Durations of equal fields: `Temporal.Duration.compare`
// returns 0 for them before it needs `relativeTo`, so a scan orders them.
const equalCalendarDurations = (
  three: TripleHistory[`kinds`],
  at: TripleHistory[`at`],
  left: number,
  right: number,
) =>
  three[left] === `calendar Temporal.Duration` &&
  three[right] === `calendar Temporal.Duration` &&
  at[left] === at[right]

function owedTriple({ kinds: three, at }: TripleHistory) {
  return {
    // A scan may throw only on two Temporal values that it cannot order:
    // two types (a calendar Duration is a kind apart from a clock one), or a
    // type without an order, other than two calendar Durations of equal
    // fields. Two values of one ordered type, and an operand against itself,
    // owe a sign.
    // Two calendar Durations of equal fields tie in both scopes: a scan
    // through Temporal.Duration.compare, and an index, whose order ties them
    // exactly when their fields are equal (comparison.index-only-order).
    ties: three.map((_, i) =>
      three.map((__, j) => equalCalendarDurations(three, at, i, j)),
    ),
    scanMayThrow: three.map((left, i) =>
      three.map(
        (right, j) =>
          left !== `function` &&
          right !== `function` &&
          isTemporalKind(left as Kind) &&
          isTemporalKind(right as Kind) &&
          (left !== right ||
            (unorderedInScan.includes(left as Kind) &&
              !equalCalendarDurations(three, at, i, j))),
      ),
    ),
  }
}

const tripleStates = {
  functionAmongNumeric: `a function beside two numeric values of different types`,
  nullishAmongKinds: `null or undefined beside two values of other kinds`,
  laterTypeNames: `a symbol, a string and an object`,
  twoTemporalTypes: `two Temporal values of different types`,
  equalCalendarDurations: `two calendar Durations of equal fields`,
} as const

function reachedTripleStates(plan: TripleHistory): Array<string> {
  const three = plan.kinds
  const numeric = new Set(three.filter((kind) => numericTypes.includes(kind)))
  const reached: Array<string> = []
  if (three.includes(`function`) && numeric.size >= 2)
    reached.push(tripleStates.functionAmongNumeric)
  const nullish = three.filter(
    (kind) => kind === `null` || kind === `undefined`,
  )
  if (nullish.length === 1 && new Set(three).size === 3)
    reached.push(tripleStates.nullishAmongKinds)
  if (
    three.includes(`symbol`) &&
    three.includes(`string`) &&
    three.some((kind) => plainObjectKinds.includes(kind as never))
  )
    reached.push(tripleStates.laterTypeNames)
  const temporal = three.filter(
    (kind) => kind !== `function` && isTemporalKind(kind as Kind),
  )
  if (new Set(temporal).size >= 2) reached.push(tripleStates.twoTemporalTypes)
  if (
    [0, 1, 2].some((left) =>
      [0, 1, 2].some(
        (right) =>
          left !== right && equalCalendarDurations(three, plan.at, left, right),
      ),
    )
  )
    reached.push(tripleStates.equalCalendarDurations)
  return reached
}

const arbitraryTripleKind = fc.constantFrom(...tripleKinds)
const arbitraryTripleHistory: fc.Arbitrary<TripleHistory> = fc.record({
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  mode: fc.constantFrom(`lexical` as const, `locale` as const),
  nulls: fc.constantFrom(`first` as const, `last` as const),
  kinds: fc.tuple(
    arbitraryTripleKind,
    arbitraryTripleKind,
    arbitraryTripleKind,
  ),
  at: fc.tuple(
    arbitraryOrderNumber,
    arbitraryOrderNumber,
    arbitraryOrderNumber,
  ),
})

// Production path: both public comparators on every ordered pair of the
// three operands, built once so that a symbol keeps its identity.
function driveTriple(
  plan: TripleHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const options: CompareOptions = {
    direction: plan.direction,
    nulls: plan.nulls,
    ...(plan.mode === `locale`
      ? { stringSort: `locale`, locale: `en` }
      : { stringSort: `lexical` }),
  }
  const operands = plan.kinds.map((kind, at) =>
    tripleOperand(kind, plan.at[at]!),
  )
  const signs = (compare: (a: unknown, b: unknown) => number) =>
    operands.map((left) =>
      operands.map((right): KindSeen => {
        try {
          const result: unknown = compare(left, right)
          return typeof result === `number` && !Number.isNaN(result)
            ? sign(result)
            : `not a sign: ${String(result)}`
        } catch (error) {
          return `threw ${error instanceof Error ? error.name : typeof error}`
        }
      }),
    )
  observe(`compared`, {
    values: signs(makeComparator(options)),
    index: signs(makeComparator(options, `index`)),
  } satisfies TripleObservation)
}

// The first pair, or chain of two pairs, that no total preorder allows. A
// value ties itself, and only a throw that `mayThrow` allows stands in for a
// sign: a result that is not a sign, such as NaN, never does. A pair that
// throws one way and returns a sign the other way has no consistent order,
// so an allowed throw needs a throw in the reverse direction too.
function totalOrderBreak(
  signs: ReadonlyArray<ReadonlyArray<KindSeen>>,
  mayThrow: (left: number, right: number) => boolean,
): string | undefined {
  const order = [0, 1, 2]
  for (const left of order)
    for (const right of order) {
      const forward = signs[left]![right]!
      const reverse = signs[right]![left]!
      if (typeof forward !== `number`) {
        if (
          !forward.startsWith(`threw`) ||
          !mayThrow(left, right) ||
          typeof reverse === `number`
        )
          return `${left} against ${right}: ${forward}, reversed ${reverse}`
        continue
      }
      if (left === right) {
        if (forward !== 0) return `${left} against itself is ${forward}`
        continue
      }
      if (typeof reverse === `number` && forward !== -reverse)
        return `${left} against ${right} is ${forward}, reversed ${reverse}`
    }
  for (const a of order)
    for (const b of order)
      for (const c of order) {
        if (a === b || b === c || a === c) continue
        const [ab, bc, ac] = [signs[a]![b]!, signs[b]![c]!, signs[a]![c]!]
        if (
          typeof ab === `number` &&
          typeof bc === `number` &&
          typeof ac === `number` &&
          ab <= 0 &&
          bc <= 0 &&
          ac > Math.min(ab, bc)
        )
          return `${a} <= ${b} (${ab}) and ${b} <= ${c} (${bc}) but ${a} against ${c} is ${ac}`
      }
  return undefined
}

function checkTotalOrder(
  _plan: TripleHistory,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: ReturnType<typeof owedTriple>,
) {
  const seen = trace.find(({ checkpoint }) => checkpoint === `compared`)
    ?.value as TripleObservation | undefined
  if (!seen)
    return differs(`compared`, `total order`, undefined, `the signs`) ?? pass
  // A pair that owes a tie must return 0, not only a consistent sign.
  const untied = (scope: keyof TripleObservation) =>
    owed.ties.flatMap((row, left) =>
      row.flatMap((tie, right) =>
        tie && seen[scope][left]![right] !== 0
          ? [
              `${scope} ${left} against ${right}: ${seen[scope][left]![right]}, owed 0`,
            ]
          : [],
      ),
    )[0]
  const broken =
    totalOrderBreak(
      seen.values,
      (left, right) => owed.scanMayThrow[left]![right]!,
    ) ??
    totalOrderBreak(seen.index, () => false) ??
    untied(`values`) ??
    untied(`index`)
  return (
    differs(
      `compared`,
      `total order`,
      broken ?? `a total preorder`,
      `a total preorder`,
    ) ?? pass
  )
}

// A calibration overwrites chosen signs of one scope.
function wrongTriple(
  scope: keyof TripleObservation,
  changes: ReadonlyArray<[number, number, KindSeen]>,
) {
  return (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
    trace.map((entry) => {
      if (entry.checkpoint !== `compared`) return entry
      const seen = entry.value as TripleObservation
      const signs = seen[scope].map((row) => [...row])
      for (const [left, right, result] of changes) signs[left]![right] = result
      return { ...entry, value: { ...seen, [scope]: signs } }
    })
}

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
      statement: `For every pair of non-null values that a scan comparator orders, makeComparator(options, 'index') returns the same sign as makeComparator(options) for the pair and for the reversed pair.`,
      authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: the unindexed sort must agree with the indexed one, and sorting is consistent: an index orders bigint, boolean, number and Date by value, as a scan does.`,
      limits: `The value shapes of the mixed-kind law, with pairs of one kind added. Outside the law: two Temporal values of different types, two PlainMonthDay values and two Durations with calendar units, where a scan comparator throws; and two binary values, which a scan orders by identity and an index by bytes.`,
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
        kindStates.numericKindsAgainstValues,
        kindStates.durationsAgainstText,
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
        {
          // An index once ordered these by type name: every bigint, then
          // every boolean, then every number.
          name: `a bigint above a number in both scopes`,
          enters: [kindStates.numericKindsAgainstValues],
          build: (base): KindHistory =>
            kindsHistory(base, `bigint`, `number`, high(base), low(base)),
        },
        {
          // A Duration without calendar units has a scan order, through
          // `Temporal.Duration.compare`, and the index owes the same one.
          name: `two Durations of negative seconds in both scopes`,
          enters: [kindStates.durationsAgainstText],
          build: (base): KindHistory =>
            kindsHistory(
              base,
              `Temporal.Duration`,
              `Temporal.Duration`,
              -3,
              base.left === base.right ? -1 : -2,
            ),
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
        name: `an index puts a bigint before a smaller number`,
        law: `scope agreement`,
        history: { constructed: `a bigint above a number in both scopes` },
        corrupt: reversedIndex,
      },
      {
        name: `an index orders two Durations by their field text`,
        law: `scope agreement`,
        history: {
          constructed: `two Durations of negative seconds in both scopes`,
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
      statement: `For every pair of non-null values that a scan comparator throws on or orders by identity, makeComparator(options, 'index') returns a sign that depends on content alone: two Temporal values of different types order by their classes, with a Duration that has calendar units after the other Durations; two binary values order by their bytes; two PlainMonthDay values, or two Durations with calendar units, tie exactly when their fields are equal and otherwise order one way; the reversed pair has the opposite sign and fresh copies have the same sign.`,
      authority: `An index stores every indexed value, so its comparator is total and cannot depend on identity (the index comparator contract of this owner). The classes are the list of the decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09. Byte order for binary values follows SQLite's BLOB order (memcmp, sqlite.org/datatype3.html, "Sort Order"); equal bytes tie as binary-ID equality requires (#779).`,
      limits: `One-byte binary values, PlainMonthDay values in January, Durations of months only, each bare or as the one element of an array. Which of two unequal PlainMonthDay values or calendar Durations comes first is not claimed.`,
    },
    owns: [`src/utils/comparison.ts#makeComparator`],
    histories: {
      arbitrary: arbitraryKindHistory(indexOnlyKindPairs, true),
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: [
        kindStates.twoBinaries,
        kindStates.equalContent,
        kindStates.unorderedTemporal,
        kindStates.calendarAndDuration,
        kindStates.indexTemporalTypes,
        kindStates.unorderedInArrays,
        kindStates.equalContentInArrays,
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
          // An array compares its elements: in an index it must compare them
          // as an index does, or it throws where the bare values order.
          name: `two values without a scan order inside arrays`,
          enters: [kindStates.unorderedInArrays],
          build: (base): KindHistory => {
            const [first, second] = pick(base, [
              [`Temporal.PlainMonthDay`, `Temporal.PlainMonthDay`],
              [`calendar Temporal.Duration`, `calendar Temporal.Duration`],
              [`Temporal.Instant`, `Temporal.PlainDate`],
            ] as const)
            return {
              ...kindsHistory(base, first, second, low(base), high(base)),
              inArray: true,
            }
          },
        },
        {
          name: `two copies of one content inside arrays`,
          enters: [kindStates.equalContentInArrays],
          build: (base): KindHistory => {
            const kind = pick(base, unorderedInScan)
            return {
              ...base,
              kinds: `${kind} and ${kind}`,
              right: base.left,
              inArray: true,
            }
          },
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
      {
        name: `throws on arrays of values without a scan order`,
        law: `index-only order`,
        history: {
          constructed: `two values without a scan order inside arrays`,
        },
        corrupt: indexResult(`threw TypeError`),
      },
      {
        name: `orders arrays of equal content by identity`,
        law: `index-only order`,
        history: { constructed: `two copies of one content inside arrays` },
        corrupt: wrongKinds((seen) => ({
          ...seen,
          index: { forward: -1, reverse: 1, copies: 1 },
        })),
      },
    ],
  })
  oracleProperty({
    id: `comparison.total-order`,
    law: {
      statement: `For every three values of any kinds, functions, symbols, null and undefined included, the signs that makeComparator(options) and makeComparator(options, 'index') return for their pairs form a total preorder: the reversed pair has the opposite sign, and a <= b with b <= c gives a <= c. Only the scan comparator may throw, only on two Temporal values that it cannot order (two types, or a type without an order, two calendar Durations of equal fields excepted), and then in both directions. Two calendar Durations of equal fields tie in both comparators.`,
      authority: `The comparator laws of this owner: reflexivity, deterministic sign, antisymmetry and transitivity under one resolved option set, here over values of different kinds. Array.prototype.sort orders only by a consistent comparator (ECMA-262, SortCompare), and an index stores every value, so its comparator is total. compareTemporalValues documents that a scan throws on Temporal values it cannot order, and delegates two Durations to Temporal.Duration.compare, which returns 0 for two Durations of equal fields before it needs relativeTo (Temporal proposal, Temporal.Duration.compare).`,
      limits: `Three values of the kinds of the mixed-kind law, a function, null or undefined, each built from an integer from -3 to 3; nulls first or last; both directions; lexical and en-locale strings. Which order the classes take is the mixed-kind law's; this law claims only that the signs are consistent.`,
    },
    owns: [`src/utils/comparison.ts#makeComparator`],
    histories: {
      arbitrary: arbitraryTripleHistory,
      runs: campaignRuns,
      fixedSeeds: [fixedSeed],
      states: Object.values(tripleStates),
      constructed: [
        {
          name: `a function beside a boolean and a number`,
          enters: [tripleStates.functionAmongNumeric],
          build: (base): TripleHistory => ({
            ...base,
            kinds: [`boolean`, `function`, `number`],
          }),
        },
        {
          name: `a function beside a bigint and a boolean`,
          enters: [tripleStates.functionAmongNumeric],
          build: (base): TripleHistory => ({
            ...base,
            kinds: [`function`, `bigint`, `boolean`],
          }),
        },
        {
          name: `undefined beside a function and a symbol`,
          enters: [tripleStates.nullishAmongKinds],
          build: (base): TripleHistory => ({
            ...base,
            kinds: [`symbol`, `undefined`, `function`],
          }),
        },
        {
          name: `a symbol, a string and a plain object`,
          enters: [tripleStates.laterTypeNames],
          build: (base): TripleHistory => ({
            ...base,
            kinds: [`Object`, `symbol`, `string`],
          }),
        },
        {
          name: `an Instant and a PlainDate beside a number`,
          enters: [tripleStates.twoTemporalTypes],
          build: (base): TripleHistory => ({
            ...base,
            kinds: [`Temporal.Instant`, `Temporal.PlainDate`, `number`],
          }),
        },
        {
          // Two values of one ordered Temporal type owe a sign in a scan.
          name: `two Instants beside a PlainDate`,
          enters: [tripleStates.twoTemporalTypes],
          build: (base): TripleHistory => ({
            ...base,
            kinds: [
              `Temporal.Instant`,
              `Temporal.Instant`,
              `Temporal.PlainDate`,
            ],
          }),
        },
        {
          // Duration.compare returns 0 for equal fields without relativeTo,
          // so a scan owes the pair a sign.
          name: `two equal calendar Durations beside a number`,
          enters: [tripleStates.equalCalendarDurations],
          build: (base): TripleHistory => ({
            ...base,
            kinds: [
              `calendar Temporal.Duration`,
              `calendar Temporal.Duration`,
              `number`,
            ],
            at: [base.at[0], base.at[0], base.at[2]],
          }),
        },
        {
          // A scan throws on this pair without relativeTo, so only a throw
          // stands in for its sign.
          name: `a calendar Duration and a clock Duration beside a number`,
          enters: [tripleStates.twoTemporalTypes],
          build: (base): TripleHistory => ({
            ...base,
            kinds: [
              `calendar Temporal.Duration`,
              `Temporal.Duration`,
              `number`,
            ],
          }),
        },
      ],
    },
    model: owedTriple,
    reached: reachedTripleStates,
    driver: driveTriple,
    check: checkTotalOrder,
    calibrations: [
      {
        name: `puts a function between a boolean and a number`,
        law: `total order`,
        history: { constructed: `a function beside a boolean and a number` },
        // true < f, f < 0, and 0 < true: the cycle of a type-name order that
        // carves the numeric class out of it.
        corrupt: wrongTriple(`values`, [
          [0, 1, -1],
          [1, 0, 1],
          [1, 2, -1],
          [2, 1, 1],
          [0, 2, 1],
          [2, 0, -1],
        ]),
      },
      {
        name: `orders a function and a bigint one way in both directions`,
        law: `total order`,
        history: { constructed: `a function beside a bigint and a boolean` },
        corrupt: wrongTriple(`index`, [
          [0, 1, 1],
          [1, 0, 1],
        ]),
      },
      {
        name: `throws in an index`,
        law: `total order`,
        history: { constructed: `undefined beside a function and a symbol` },
        corrupt: wrongTriple(`index`, [[0, 2, `threw TypeError`]]),
      },
      {
        // A scan may throw on two Temporal types, but NaN is no sign.
        name: `returns NaN for two Temporal types in a scan`,
        law: `total order`,
        history: { constructed: `an Instant and a PlainDate beside a number` },
        corrupt: wrongTriple(`values`, [[0, 1, `not a sign: NaN`]]),
      },
      {
        // compareTemporalValues orders two Instants, and a value ties itself.
        name: `throws on an Instant against itself in a scan`,
        law: `total order`,
        history: { constructed: `an Instant and a PlainDate beside a number` },
        corrupt: wrongTriple(`values`, [[0, 0, `threw TypeError`]]),
      },
      {
        name: `throws on two Instants in a scan`,
        law: `total order`,
        history: { constructed: `two Instants beside a PlainDate` },
        corrupt: wrongTriple(`values`, [
          [0, 1, `threw TypeError`],
          [1, 0, `threw TypeError`],
        ]),
      },
      {
        // The scan throws both ways on an Instant and a PlainDate.
        name: `throws on two Temporal types in one direction only`,
        law: `total order`,
        history: { constructed: `an Instant and a PlainDate beside a number` },
        corrupt: wrongTriple(`values`, [[1, 0, 1]]),
      },
      {
        // Both directions throw, so only the equal fields reject it.
        name: `throws on two equal calendar Durations in a scan`,
        law: `total order`,
        history: {
          constructed: `two equal calendar Durations beside a number`,
        },
        corrupt: wrongTriple(`values`, [
          [0, 1, `threw RangeError`],
          [1, 0, `threw RangeError`],
        ]),
      },
      {
        // Identity order: consistent, and a total preorder, but no tie.
        name: `orders two equal calendar Durations by identity in a scan`,
        law: `total order`,
        history: {
          constructed: `two equal calendar Durations beside a number`,
        },
        corrupt: wrongTriple(`values`, [
          [0, 1, -1],
          [1, 0, 1],
        ]),
      },
      {
        name: `orders two equal calendar Durations by identity in an index`,
        law: `total order`,
        history: {
          constructed: `two equal calendar Durations beside a number`,
        },
        corrupt: wrongTriple(`index`, [
          [0, 1, 1],
          [1, 0, -1],
        ]),
      },
      {
        name: `orders a function after itself in a scan`,
        law: `total order`,
        history: { constructed: `a function beside a boolean and a number` },
        corrupt: wrongTriple(`values`, [[1, 1, 1]]),
      },
      {
        name: `orders a symbol before itself in an index`,
        law: `total order`,
        history: { constructed: `undefined beside a function and a symbol` },
        corrupt: wrongTriple(`index`, [[0, 0, -1]]),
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

/**
 * The same law on every sorting path. The properties above judge the
 * comparator. The ones below judge each production path that orders rows
 * with it, against the same model: an index's ordered reads, natively and
 * through `ReverseIndex`; `currentStateAsChanges` with `orderBy`, on a scan
 * and on an index; a live-query Collection's `orderBy`, with and without
 * `limit`; a pooled live query's group order; and the ordered snapshot of a
 * subscription. A path that sorts its own way breaks the law even when the
 * comparator keeps it: before the decision an index put `10n` before `2`.
 *
 * A history is a set of rows whose values have different kinds, one row of
 * each kind and at most one Temporal value, so every two rows have a scan
 * order and both scopes owe one sign. The model sorts the rows with the pair
 * rule above and groups the rows it ties: `2` and `2n`, `1` and `true`, NaN
 * and an invalid Date. A path may put the rows of one group in any order;
 * the check holds it to the order of the groups, and a bounded read to a
 * prefix of that order. Each driver records the row ids that its path
 * returns, or the name of the error it throws, at the checkpoint after the
 * read. A path that holds rows before more rows arrive is read twice: after
 * it is ready, and after the rest arrive in one sync transaction. One
 * grammar serves every driver, and each driver reads only the fields of its
 * path: the index reads the `from` row, a snapshot the route and the limit,
 * a live query the held count, the route and the limit.
 *
 * Limits: no null values, which their own owners judge; one row of each
 * kind, so the order within a kind belongs to the same-type properties. The
 * cursor that `requestLimitedSnapshot` builds for a provider is a predicate
 * that the provider evaluates and encodes no local order; the cursor owners
 * judge it. The ordered snapshot reads one page from an index that the
 * driver gives it; the planner gives it only an index whose values have one
 * type domain, so the planner's admission is not judged here.
 */
type KindRow = { kind: Kind; at: number }
type RowsHistory = {
  direction: `asc` | `desc`
  mode: `lexical` | `locale`
  rows: Array<KindRow>
  // How many rows a path holds before the rest arrive.
  held: number
  // A bound on the read; 0 reads every row.
  limit: number
  // The position of the row whose value bounds a read after a value.
  from: number
  route: `scan` | `index`
  index: `BTreeIndex` | `BasicIndex`
}

// One row of each kind; all Temporal types share one key, so a history holds
// at most one Temporal value.
const rowKindKey = ({ kind }: KindRow) =>
  isTemporalKind(kind) ? `Temporal` : kind
const arbitraryRowsHistory: fc.Arbitrary<RowsHistory> = fc.record({
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  mode: fc.constantFrom(`lexical` as const, `locale` as const),
  rows: fc.uniqueArray(
    fc.record({ kind: fc.constantFrom(...kinds), at: arbitraryOrderNumber }),
    { minLength: 2, maxLength: 6, selector: rowKindKey },
  ),
  held: fc.integer({ min: 1, max: 6 }),
  limit: fc.integer({ min: 0, max: 6 }),
  from: fc.integer({ min: 0, max: 5 }),
  route: fc.constantFrom(`scan` as const, `index` as const),
  index: fc.constantFrom(`BTreeIndex` as const, `BasicIndex` as const),
})

const rowId = (position: number) => `r${position}`
const heldCount = ({ rows, held }: RowsHistory) => Math.min(held, rows.length)
const fromRow = ({ rows, from }: RowsHistory) => from % rows.length

// The model: the pair rule of the mixed-kind law, applied to two rows. Every
// two rows of this grammar have different kinds and at most one Temporal
// value, so the rule owes a sign.
function rowSign(history: RowsHistory, left: KindRow, right: KindRow): number {
  const owed = owedKindOrder(
    {
      direction: history.direction,
      mode: history.mode,
      kinds: `${left.kind} and ${right.kind}`,
      left: left.at,
      right: right.at,
    },
    `values`,
  )
  if (typeof owed !== `number`)
    throw new Error(`the row grammar admitted ${left.kind} and ${right.kind}`)
  return owed
}

// The rows at `positions` in the owed order, as groups of tied rows.
function orderGroups(
  history: RowsHistory,
  positions: ReadonlyArray<number>,
): Array<Array<string>> {
  const sorted = [...positions].sort((a, b) =>
    rowSign(history, history.rows[a]!, history.rows[b]!),
  )
  const groups: Array<Array<number>> = []
  for (const position of sorted) {
    const group = groups[groups.length - 1]
    if (
      group &&
      rowSign(history, history.rows[group[0]!]!, history.rows[position]!) === 0
    )
      group.push(position)
    else groups.push([position])
  }
  return groups.map((group) => group.map(rowId))
}

type OwedRows = {
  all: Array<Array<string>>
  held: Array<Array<string>>
  // The rows strictly after the `from` row, and the rows not before it.
  after: Array<Array<string>>
  notBefore: Array<string>
}

function owedRows(history: RowsHistory): OwedRows {
  const positions = history.rows.map((_, position) => position)
  const from = history.rows[fromRow(history)]!
  const sideOfFrom = (position: number) =>
    rowSign(history, history.rows[position]!, from)
  return {
    all: orderGroups(history, positions),
    held: orderGroups(history, positions.slice(0, heldCount(history))),
    after: orderGroups(
      history,
      positions.filter((position) => sideOfFrom(position) > 0),
    ),
    notBefore: positions
      .filter((position) => sideOfFrom(position) >= 0)
      .map(rowId)
      .sort(),
  }
}

// The owed ids in the order that the observation chose inside each group,
// cut to `count`. An observation that keeps the law equals it.
function owedSequence(
  groups: Array<Array<string>>,
  seen: unknown,
  count = Infinity,
): Array<string> {
  const order = Array.isArray(seen) ? (seen as Array<unknown>) : []
  const rank = (id: string) => {
    const at = order.indexOf(id)
    return at === -1 ? Infinity : at
  }
  return groups
    .flatMap((group) => [...group].sort((a, b) => rank(a) - rank(b)))
    .slice(0, count)
}

const boundOf = ({ limit, rows }: RowsHistory) =>
  limit > 0 ? limit : rows.length

// The value a row holds, built once per path so a symbol keeps its identity.
const rowValues = (history: RowsHistory) =>
  history.rows.map(({ kind, at }, position) => ({
    id: rowId(position),
    value: kindOperand(kind, at),
  }))
type ValueRow = ReturnType<typeof rowValues>[number]

const rowOptions = (history: RowsHistory): CompareOptions => ({
  direction: history.direction,
  nulls: `first`,
  ...(history.mode === `locale`
    ? { stringSort: `locale`, locale: `en` }
    : { stringSort: `lexical` }),
})
const valueOrderBy = (history: RowsHistory) => [
  { expression: new PropRef([`value`]), compareOptions: rowOptions(history) },
]

const thrown = (error: unknown) =>
  `threw ${error instanceof Error ? error.name : typeof error}`

function readIds(read: () => Iterable<string | number>): unknown {
  try {
    return [...read()].map(String)
  } catch (error) {
    return thrown(error)
  }
}

// A production error while a path is built or fed is the path's answer at
// `checkpoint`, so a check rejects it as a wrong read.
async function recordFailure(
  observe: (checkpoint: string, value: unknown) => void,
  checkpoint: string,
  run: () => Promise<void> | void,
): Promise<void> {
  try {
    await run()
  } catch (error) {
    observe(checkpoint, thrown(error))
  }
}

// The row states. Each is a predicate of the history, apart from the index
// route of a snapshot, which the snapshot driver records.
const rowStates = {
  numericAgainstTypeNames: `rows of bigint, boolean and number whose values order against their type names`,
  numericTie: `two numeric rows of different kinds and one value`,
  stringAndObject: `a string row beside an array, a binary or a plain object`,
  descending: `rows in descending order`,
  afterInside: `a read after a value with rows on both sides of it`,
  servedByIndex: `an ordered snapshot that an index serves`,
  boundedScan: `a bounded scan that drops rows from its prefix`,
  arrived: `rows that arrive after the path is ready`,
  bounded: `a bounded read of fewer rows than the source holds`,
  tieAcrossPages: `a bounded read that ends inside a group of tied rows`,
} as const

function reachedRowStates(
  history: RowsHistory,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
): Array<string> {
  const { rows } = history
  const value = (row: KindRow) => numericValue(row.kind, row.at)
  const of = (kind: Kind) => rows.find((row) => row.kind === kind)
  const numericKinds = [`bigint`, `boolean`, `number`] as const
  const typeOrderBroken = numericKinds.some((first, place) =>
    numericKinds.slice(place + 1).some((second) => {
      const a = of(first)
      const b = of(second)
      return a !== undefined && b !== undefined && value(a) > value(b)
    }),
  )
  const numeric = rows.filter((row) => classOf(row.kind) === 0)
  const tie = numeric.some((row, place) =>
    numeric.slice(place + 1).some((other) => value(other) === value(row)),
  )
  const from = rows[fromRow(history)]!
  const sides = rows.map((row) => rowSign(history, row, from))
  const reached: Array<string> = []
  const enter = (entered: boolean, state: string) => {
    if (entered) reached.push(state)
  }
  enter(typeOrderBroken, rowStates.numericAgainstTypeNames)
  enter(tie, rowStates.numericTie)
  enter(
    of(`string`) !== undefined &&
      plainObjectKinds.some((kind) => of(kind) !== undefined),
    rowStates.stringAndObject,
  )
  enter(history.direction === `desc`, rowStates.descending)
  enter(sides.includes(-1) && sides.includes(1), rowStates.afterInside)
  enter(
    trace.some(
      ({ checkpoint, value: route }) =>
        checkpoint === `route` && route === `index`,
    ),
    rowStates.servedByIndex,
  )
  enter(
    history.route === `scan` &&
      history.limit > 0 &&
      rows.length >= 2 * history.limit,
    rowStates.boundedScan,
  )
  enter(heldCount(history) < rows.length, rowStates.arrived)
  enter(history.limit > 0 && history.limit < rows.length, rowStates.bounded)
  // The bound falls between two rows that the law ties, so a later page
  // from the last row read must load the rest of its group.
  let through = 0
  enter(
    history.limit > 0 &&
      orderGroups(
        history,
        rows.map((_, position) => position),
      ).some((group) => {
        const start = through
        through += group.length
        return start < history.limit && through > history.limit
      }),
    rowStates.tieAcrossPages,
  )
  return reached
}

// Constructed histories put chosen rows first and keep the generated rows
// whose kinds they leave free, up to six rows.
function withRows(
  base: RowsHistory,
  chosen: Array<KindRow>,
  changes: Partial<RowsHistory> = {},
): RowsHistory {
  const keys = new Set(chosen.map(rowKindKey))
  return {
    ...base,
    rows: [
      ...chosen,
      ...base.rows.filter((row) => !keys.has(rowKindKey(row))),
    ].slice(0, 6),
    ...changes,
  }
}
const rowLow = (base: RowsHistory) => Math.min(base.rows[0]!.at, 2)
const rowHigh = (base: RowsHistory) =>
  Math.max(base.rows[1]!.at, rowLow(base) + 1)
const bigintAboveNumber = (base: RowsHistory): Array<KindRow> => [
  { kind: `bigint`, at: rowHigh(base) },
  { kind: `number`, at: rowLow(base) },
]
// A number and a bigint, or a number and a boolean, of one value.
const numericTieRows = (base: RowsHistory): Array<KindRow> => {
  const at = base.rows[0]!.at
  return base.rows[1]!.at % 2 === 0
    ? [
        { kind: `number`, at },
        { kind: `bigint`, at },
      ]
    : [
        { kind: `boolean`, at },
        { kind: `number`, at: Number(at > 0) },
      ]
}
const stringAndObjectRows = (base: RowsHistory): Array<KindRow> => [
  { kind: `string`, at: base.rows[0]!.at },
  {
    kind: plainObjectKinds[(base.rows[1]!.at + 3) % 3]!,
    at: base.rows[1]!.at,
  },
]

function checkRows(
  checkpoint: string,
  seen: unknown,
  owed: unknown,
): ReturnType<typeof differs> {
  return differs(checkpoint, `mixed-kind order`, seen, owed)
}
const seenAt = (
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  checkpoint: string,
) => trace.find((entry) => entry.checkpoint === checkpoint)?.value

// A calibration replaces one recorded read with its reverse, or the
// recorded reads of a checkpoint with a wrong value.
function reverseRead(checkpoint: string, field?: string) {
  return (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
    trace.map((entry) => {
      if (entry.checkpoint !== checkpoint) return entry
      if (field === undefined)
        return {
          ...entry,
          value: [...(entry.value as Array<string>)].reverse(),
        }
      const value = entry.value as Record<string, Array<string>>
      return {
        ...entry,
        value: { ...value, [field]: [...value[field]!].reverse() },
      }
    })
}

// A property measures every row state that it does not require.
const otherRowStates = (required: ReadonlyArray<string>) =>
  Object.values(rowStates).filter((state) => !required.includes(state))

const rowCampaignRuns = 25
// The row properties are new campaigns with their own seed and budget.
const rowFixedSeed = 20261209
const rowsAuthority = `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: ordering of values of different kinds follows SQLite and PostgreSQL, and sorting is consistent: every production path that orders values orders them the same way. An index joins the numeric class: bigint, boolean, number and Date (as its timestamp) order by value, with NaN and an invalid Date last in the class. The law has a production driver for each sorting path.`
const rowsStatement = `For every set of rows whose non-null values have different kinds, every production path that orders the rows returns them in the order of the mixed-kind law: by their classes' places, and inside the numeric class by value, a Date as its timestamp and a boolean as 0 or 1, with NaN and an invalid Date tied last; rows that the law ties come in either order, descending direction reverses the order, and a bounded read returns a prefix of it.`

describe(`order across kinds on every sorting path`, () => {
  // The index path: the comparator in index scope, as BTreeIndex and
  // BasicIndex store and read with it, and ReverseIndex over an index of the
  // other direction, as the planner reads an index for the opposite order.
  oracleProperty({
    id: `comparison.mixed-kind-order.index`,
    law: {
      statement: rowsStatement,
      authority: rowsAuthority,
      limits: `takeFromStart, take after a stored value and rangeQuery from it, on BTreeIndex and BasicIndex built from the rows in one pass, natively and through ReverseIndex with nulls first; no update or removal, which the index-update owner judges.`,
    },
    owns: [
      `src/utils/comparison.ts#makeComparator`,
      `src/indexes/btree-index.ts#BTreeIndex.takeFromStart`,
      `src/indexes/btree-index.ts#BTreeIndex.take`,
      `src/indexes/btree-index.ts#BTreeIndex.rangeQuery`,
      `src/indexes/basic-index.ts#BasicIndex.takeFromStart`,
      `src/indexes/basic-index.ts#BasicIndex.take`,
      `src/indexes/basic-index.ts#BasicIndex.rangeQuery`,
      `src/indexes/reverse-index.ts#ReverseIndex.takeFromStart`,
      `src/indexes/reverse-index.ts#ReverseIndex.take`,
    ],
    histories: {
      arbitrary: arbitraryRowsHistory,
      runs: campaignRuns,
      fixedSeeds: [rowFixedSeed],
      states: [
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.descending,
        rowStates.afterInside,
      ],
      measured: otherRowStates([
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.descending,
        rowStates.afterInside,
      ]),
      constructed: [
        {
          name: `a bigint above a number in an index`,
          enters: [rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory => withRows(base, bigintAboveNumber(base)),
        },
        {
          name: `two numeric rows of one value in an index`,
          enters: [rowStates.numericTie],
          build: (base): RowsHistory => withRows(base, numericTieRows(base)),
        },
        {
          name: `a string beside an object in an index`,
          enters: [rowStates.stringAndObject],
          build: (base): RowsHistory =>
            withRows(base, stringAndObjectRows(base)),
        },
        {
          name: `a bigint above a number in a descending index`,
          enters: [rowStates.numericAgainstTypeNames, rowStates.descending],
          build: (base): RowsHistory =>
            withRows(base, bigintAboveNumber(base), { direction: `desc` }),
        },
        {
          // The number lies between the boolean and the bigint.
          name: `a read after a number between two numeric rows`,
          enters: [rowStates.afterInside],
          build: (base): RowsHistory =>
            withRows(
              base,
              [
                { kind: `boolean`, at: -1 },
                { kind: `number`, at: 1 },
                { kind: `bigint`, at: base.rows[0]!.at > 0 ? 3 : 2 },
              ],
              { from: 1, direction: `asc` },
            ),
        },
      ],
    },
    model: owedRows,
    reached: reachedRowStates,
    driver: (plan, observe) => {
      const IndexType = plan.index === `BTreeIndex` ? BTreeIndex : BasicIndex
      const options = rowOptions(plan)
      const build = (compareOptions: CompareOptions) => {
        const index = new IndexType<string>(
          1,
          new PropRef([`value`]),
          undefined,
          { compareOptions },
        )
        index.build(values.map((row) => [row.id, row] as const))
        return index
      }
      const values = rowValues(plan)
      const n = values.length
      const from = values[fromRow(plan)]!.value
      let native: InstanceType<typeof IndexType>
      let reverse: ReverseIndex<string>
      try {
        native = build(options)
        reverse = new ReverseIndex(
          build({
            ...options,
            direction: plan.direction === `asc` ? `desc` : `asc`,
          }),
          true,
        )
      } catch (error) {
        observe(`index read`, thrown(error))
        return
      }
      observe(`index read`, {
        native: readIds(() => native.takeFromStart(n)),
        reversed: readIds(() => reverse.takeFromStart(n)),
        after: readIds(() => native.take(n, from)),
        reversedAfter: readIds(() => reverse.take(n, from)),
        range: readIds(() =>
          [...native.rangeQuery({ from, fromInclusive: true })].sort(),
        ),
      })
    },
    check: (_plan, trace, owed) => {
      const seen = seenAt(trace, `index read`) as
        Record<string, unknown> | undefined
      return (
        checkRows(`index read`, seen, {
          native: owedSequence(owed.all, seen?.native),
          reversed: owedSequence(owed.all, seen?.reversed),
          after: owedSequence(owed.after, seen?.after),
          reversedAfter: owedSequence(owed.after, seen?.reversedAfter),
          range: owed.notBefore,
        }) ?? pass
      )
    },
    calibrations: [
      {
        name: `an index puts a bigint before a smaller number`,
        law: `mixed-kind order`,
        history: { constructed: `a bigint above a number in an index` },
        corrupt: reverseRead(`index read`, `native`),
      },
      {
        name: `a reversed index reads in the stored order`,
        law: `mixed-kind order`,
        history: {
          constructed: `a bigint above a number in a descending index`,
        },
        corrupt: reverseRead(`index read`, `reversed`),
      },
      {
        name: `a read after a value starts at the wrong end`,
        law: `mixed-kind order`,
        history: {
          constructed: `a read after a number between two numeric rows`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `index read`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as object),
                    after: [`r0`],
                  },
                }
              : entry,
          ),
      },
      {
        name: `a range from a value leaves out its tied row`,
        law: `mixed-kind order`,
        history: { constructed: `two numeric rows of one value in an index` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `index read`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Record<string, Array<string>>),
                    range: (
                      entry.value as Record<string, Array<string>>
                    ).range!.filter((id) => id !== `r1`),
                  },
                }
              : entry,
          ),
      },
    ],
  })

  // The snapshot path: currentStateAsChanges with orderBy and an optional
  // limit, on a Collection that scans its rows or that indexes the ordered
  // field eagerly. The planner serves the read from the index only when its
  // values have one type domain; the driver records which route ran.
  oracleProperty({
    id: `comparison.mixed-kind-order.snapshot`,
    law: {
      statement: rowsStatement,
      authority: rowsAuthority,
      limits: `currentStateAsChanges over a ready eager Collection with one orderBy term on a field; the index route only where the planner admits it, for values of one type domain.`,
    },
    owns: [
      `src/utils/comparison.ts#makeComparator`,
      `src/collection/change-events.ts#currentStateAsChanges`,
    ],
    histories: {
      arbitrary: arbitraryRowsHistory,
      runs: rowCampaignRuns,
      fixedSeeds: [rowFixedSeed],
      states: [
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.servedByIndex,
        rowStates.boundedScan,
      ],
      measured: otherRowStates([
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.servedByIndex,
        rowStates.boundedScan,
      ]),
      constructed: [
        {
          name: `a bigint above a number in a snapshot`,
          enters: [rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory => withRows(base, bigintAboveNumber(base)),
        },
        {
          name: `two numeric rows of one value in a snapshot`,
          enters: [rowStates.numericTie],
          build: (base): RowsHistory => withRows(base, numericTieRows(base)),
        },
        {
          name: `a string beside an object in a snapshot`,
          enters: [rowStates.stringAndObject],
          build: (base): RowsHistory =>
            withRows(base, stringAndObjectRows(base)),
        },
        {
          // A number and NaN share the number domain, so the index serves.
          name: `a number beside NaN through an index`,
          enters: [rowStates.servedByIndex],
          build: (base): RowsHistory => ({
            ...base,
            rows: [
              { kind: `NaN`, at: base.rows[0]!.at },
              { kind: `number`, at: base.rows[1]!.at },
            ],
            limit: 0,
            route: `index`,
          }),
        },
        {
          name: `a bounded scan of a bigint above a number`,
          enters: [rowStates.boundedScan, rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory =>
            withRows(base, bigintAboveNumber(base), {
              direction: `asc`,
              limit: 1,
              route: `scan`,
            }),
        },
      ],
    },
    model: owedRows,
    reached: reachedRowStates,
    driver: async (plan, observe) => {
      const options = mockSyncCollectionOptions<ValueRow>({
        id: `mixed-kind-snapshot`,
        getKey: (row) => row.id,
        initialData: rowValues(plan),
        autoIndex: plan.route === `index` ? `eager` : `off`,
        defaultIndexType: plan.index === `BTreeIndex` ? BTreeIndex : BasicIndex,
      })
      const source = createCollection(options)
      const reads = [
        vi.spyOn(BTreeIndex.prototype, `takeFromStart`),
        vi.spyOn(BTreeIndex.prototype, `takeReversedFromEnd`),
        vi.spyOn(BasicIndex.prototype, `takeFromStart`),
        vi.spyOn(BasicIndex.prototype, `takeReversedFromEnd`),
      ]
      await withOracleCleanup(
        () =>
          recordFailure(observe, `snapshot`, async () => {
            await source.stateWhenReady()
            observe(
              `snapshot`,
              readIds(() =>
                source
                  .currentStateAsChanges({
                    orderBy: valueOrderBy(plan),
                    ...(plan.limit > 0 ? { limit: plan.limit } : {}),
                  })!
                  .map((change) => change.key),
              ),
            )
            observe(
              `route`,
              reads.some((read) => read.mock.calls.length > 0)
                ? `index`
                : `scan`,
            )
          }),
        [
          ...reads.map((read) => () => read.mockRestore()),
          () => source.cleanup(),
        ],
      )
    },
    check: (plan, trace, owed) =>
      checkRows(
        `snapshot`,
        seenAt(trace, `snapshot`),
        owedSequence(owed.all, seenAt(trace, `snapshot`), boundOf(plan)),
      ) ?? pass,
    calibrations: [
      {
        name: `a snapshot puts a bigint before a smaller number`,
        law: `mixed-kind order`,
        history: { constructed: `a bigint above a number in a snapshot` },
        corrupt: reverseRead(`snapshot`),
      },
      {
        name: `an indexed snapshot reads in the other direction`,
        law: `mixed-kind order`,
        history: { constructed: `a number beside NaN through an index` },
        corrupt: reverseRead(`snapshot`),
      },
      {
        name: `a bounded scan keeps a later row`,
        law: `mixed-kind order`,
        history: { constructed: `a bounded scan of a bigint above a number` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `snapshot`
              ? { ...entry, value: [`r0`] }
              : entry,
          ),
      },
    ],
  })

  // The live-query path: a live-query Collection's orderBy, compiled to the
  // D2 order-by operator, or with a limit to its top-k operator. On an
  // indexed source with a limit the query loads its rows from the index
  // through the subscription's ordered snapshot where the planner admits the
  // index. The rest of the rows arrive in one sync transaction after preload.
  oracleProperty({
    id: `comparison.mixed-kind-order.live-query`,
    law: {
      statement: rowsStatement,
      authority: rowsAuthority,
      limits: `One orderBy term on a field of one source Collection, with or without a limit, on an eager source that scans or indexes eagerly; rows only arrive, in one later sync transaction.`,
    },
    owns: [
      `src/utils/comparison.ts#makeComparator`,
      `src/query/compiler/order-by.ts#processOrderBy`,
    ],
    histories: {
      arbitrary: arbitraryRowsHistory,
      runs: rowCampaignRuns,
      fixedSeeds: [rowFixedSeed],
      states: [
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.arrived,
        rowStates.bounded,
      ],
      measured: otherRowStates([
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.arrived,
        rowStates.bounded,
      ]),
      constructed: [
        {
          name: `a bigint above a number in a live query`,
          enters: [rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory => withRows(base, bigintAboveNumber(base)),
        },
        {
          name: `two numeric rows of one value in a live query`,
          enters: [rowStates.numericTie],
          build: (base): RowsHistory => withRows(base, numericTieRows(base)),
        },
        {
          name: `a string beside an object in a live query`,
          enters: [rowStates.stringAndObject],
          build: (base): RowsHistory =>
            withRows(base, stringAndObjectRows(base)),
        },
        {
          // The number is ready first; the bigint arrives after preload.
          name: `a bigint arrives above a ready number`,
          enters: [rowStates.arrived, rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory => ({
            ...withRows(base, bigintAboveNumber(base).reverse()),
            held: 1,
          }),
        },
        {
          name: `a live query bounded to one row`,
          enters: [rowStates.bounded, rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory =>
            withRows(base, bigintAboveNumber(base), {
              direction: `asc`,
              limit: 1,
            }),
        },
      ],
    },
    model: owedRows,
    reached: reachedRowStates,
    driver: async (plan, observe) => {
      const rows = rowValues(plan)
      const held = heldCount(plan)
      const options = mockSyncCollectionOptions<ValueRow>({
        id: `mixed-kind-live-source`,
        getKey: (row) => row.id,
        initialData: rows.slice(0, held),
        autoIndex: plan.route === `index` ? `eager` : `off`,
        defaultIndexType: plan.index === `BTreeIndex` ? BTreeIndex : BasicIndex,
      })
      const source = createCollection(options)
      const live = createLiveQueryCollection((q) => {
        const ordered = q
          .from({ row: source })
          .orderBy(({ row }) => row.value, rowOptions(plan))
        return plan.limit > 0 ? ordered.limit(plan.limit) : ordered
      })
      const read = () => readIds(() => [...live.values()].map((row) => row.id))
      await withOracleCleanup(
        () =>
          recordFailure(observe, `arrived`, async () => {
            await live.preload()
            observe(`preloaded`, read())
            options.utils.begin()
            for (const row of rows.slice(held))
              options.utils.write({ type: `insert`, value: row })
            options.utils.commit()
            observe(`arrived`, read())
          }),
        [() => live.cleanup(), () => source.cleanup()],
      )
    },
    check: (plan, trace, owed) => {
      const preloaded = seenAt(trace, `preloaded`)
      const arrived = seenAt(trace, `arrived`)
      return (
        checkRows(
          `live query`,
          { preloaded, arrived },
          {
            preloaded: owedSequence(owed.held, preloaded, boundOf(plan)),
            arrived: owedSequence(owed.all, arrived, boundOf(plan)),
          },
        ) ?? pass
      )
    },
    calibrations: [
      {
        name: `a live query puts a bigint before a smaller number`,
        law: `mixed-kind order`,
        history: { constructed: `a bigint above a number in a live query` },
        corrupt: reverseRead(`arrived`),
      },
      {
        name: `an arriving bigint goes before a ready number`,
        law: `mixed-kind order`,
        history: { constructed: `a bigint arrives above a ready number` },
        corrupt: reverseRead(`arrived`),
      },
      {
        name: `a bounded live query keeps the later row`,
        law: `mixed-kind order`,
        history: { constructed: `a live query bounded to one row` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `arrived`
              ? { ...entry, value: [`r0`] }
              : entry,
          ),
      },
    ],
  })

  // The pooled path: a pooled live query of one equality group orders the
  // group's rows with its own row comparator. Every row is in the group.
  oracleProperty({
    id: `comparison.mixed-kind-order.pooled-live-query`,
    law: {
      statement: rowsStatement,
      authority: rowsAuthority,
      limits: `One orderBy term on a row field of a pooled view whose equality group holds every row; a pooled view takes no limit, so the limit is not read; rows only arrive, in one later sync transaction.`,
    },
    owns: [
      `src/utils/comparison.ts#makeComparator`,
      `src/query/pooled-live-query.ts#rowComparator`,
    ],
    histories: {
      arbitrary: arbitraryRowsHistory,
      runs: rowCampaignRuns,
      fixedSeeds: [rowFixedSeed],
      states: [
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.arrived,
      ],
      measured: otherRowStates([
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.arrived,
      ]),
      constructed: [
        {
          name: `a bigint above a number in a pooled view`,
          enters: [rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory => withRows(base, bigintAboveNumber(base)),
        },
        {
          name: `two numeric rows of one value in a pooled view`,
          enters: [rowStates.numericTie],
          build: (base): RowsHistory => withRows(base, numericTieRows(base)),
        },
        {
          name: `a string beside an object in a pooled view`,
          enters: [rowStates.stringAndObject],
          build: (base): RowsHistory =>
            withRows(base, stringAndObjectRows(base)),
        },
        {
          name: `a bigint arrives above a pooled number`,
          enters: [rowStates.arrived, rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory => ({
            ...withRows(base, bigintAboveNumber(base).reverse()),
            held: 1,
          }),
        },
      ],
    },
    model: owedRows,
    reached: reachedRowStates,
    driver: async (plan, observe) => {
      const rows = rowValues(plan).map((row) => ({ ...row, group: 1 }))
      const held = heldCount(plan)
      const options = mockSyncCollectionOptions<(typeof rows)[number]>({
        id: `mixed-kind-pooled-source`,
        getKey: (row) => row.id,
        initialData: rows.slice(0, held),
        autoIndex: `off`,
      })
      const source = createCollection(options)
      const query = new Query()
        .from({ row: source })
        .where(({ row }) => eq(row.group, 1))
        .orderBy(({ row }) => row.value, rowOptions(plan))
      const view = createPooledLiveQuery(
        query as unknown as Parameters<typeof createPooledLiveQuery>[0],
      )!
      const read = () => readIds(() => [...view.entries()].map(([key]) => key))
      let subscription: { unsubscribe: () => void } | undefined
      await withOracleCleanup(
        () =>
          recordFailure(observe, `arrived`, async () => {
            await source.stateWhenReady()
            subscription = view.subscribeChanges(() => {})
            observe(`preloaded`, read())
            options.utils.begin()
            for (const row of rows.slice(held))
              options.utils.write({ type: `insert`, value: row })
            options.utils.commit()
            observe(`arrived`, read())
          }),
        [
          () => subscription?.unsubscribe(),
          () => view.cleanup(),
          () => source.cleanup(),
        ],
      )
    },
    check: (_plan, trace, owed) => {
      const preloaded = seenAt(trace, `preloaded`)
      const arrived = seenAt(trace, `arrived`)
      return (
        checkRows(
          `pooled view`,
          { preloaded, arrived },
          {
            preloaded: owedSequence(owed.held, preloaded),
            arrived: owedSequence(owed.all, arrived),
          },
        ) ?? pass
      )
    },
    calibrations: [
      {
        name: `a pooled view puts a bigint before a smaller number`,
        law: `mixed-kind order`,
        history: { constructed: `a bigint above a number in a pooled view` },
        corrupt: reverseRead(`arrived`),
      },
      {
        name: `a pooled view keeps the arriving bigint first`,
        law: `mixed-kind order`,
        history: { constructed: `a bigint arrives above a pooled number` },
        corrupt: reverseRead(`arrived`),
      },
    ],
  })

  // The subscription path: requestLimitedSnapshot reads one page from the
  // index it was given, natively for the index's direction or through
  // ReverseIndex for the other, as the live-query loader gives it.
  oracleProperty({
    id: `comparison.mixed-kind-order.limited-snapshot`,
    law: {
      statement: rowsStatement,
      authority: rowsAuthority,
      limits: `A requestLimitedSnapshot page without a cursor from an ascending BTreeIndex or BasicIndex of the ordered field, read through ReverseIndex for descending order, then one later page from the value of the last row read for the rest of the rows; the index holds every row before the first page.`,
    },
    owns: [
      `src/utils/comparison.ts#makeComparator`,
      `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
    ],
    histories: {
      arbitrary: arbitraryRowsHistory,
      runs: rowCampaignRuns,
      fixedSeeds: [rowFixedSeed],
      states: [
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.bounded,
        rowStates.descending,
        rowStates.tieAcrossPages,
      ],
      measured: otherRowStates([
        rowStates.numericAgainstTypeNames,
        rowStates.numericTie,
        rowStates.stringAndObject,
        rowStates.bounded,
        rowStates.descending,
        rowStates.tieAcrossPages,
      ]),
      constructed: [
        {
          name: `a bigint above a number in an ordered snapshot`,
          enters: [rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory => withRows(base, bigintAboveNumber(base)),
        },
        {
          name: `two numeric rows of one value in an ordered snapshot`,
          enters: [rowStates.numericTie],
          build: (base): RowsHistory => withRows(base, numericTieRows(base)),
        },
        {
          name: `a string beside an object in an ordered snapshot`,
          enters: [rowStates.stringAndObject],
          build: (base): RowsHistory =>
            withRows(base, stringAndObjectRows(base)),
        },
        {
          name: `an ordered snapshot of one row`,
          enters: [rowStates.bounded, rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory =>
            withRows(base, bigintAboveNumber(base), {
              direction: `asc`,
              limit: 1,
            }),
        },
        {
          name: `a descending ordered snapshot`,
          enters: [rowStates.descending, rowStates.numericAgainstTypeNames],
          build: (base): RowsHistory =>
            withRows(base, bigintAboveNumber(base), { direction: `desc` }),
        },
        {
          // A number and a bigint of one value, or a boolean and the number
          // it equals, and nothing else: the first page reads one of them,
          // and the later page from its value owes the other.
          name: `a page of one row of a numeric tie`,
          enters: [rowStates.tieAcrossPages, rowStates.numericTie],
          build: (base): RowsHistory => ({
            ...base,
            rows: numericTieRows(base),
            limit: 1,
          }),
        },
      ],
    },
    model: owedRows,
    reached: reachedRowStates,
    driver: async (plan, observe) => {
      const rows = rowValues(plan)
      const options = mockSyncCollectionOptions<ValueRow>({
        id: `mixed-kind-limited-source`,
        getKey: (row) => row.id,
        initialData: rows,
        autoIndex: `off`,
      })
      const source = createCollection(options)
      const delivered: Array<string> = []
      let subscription: ReturnType<typeof source.subscribeChanges> | undefined
      await withOracleCleanup(
        () =>
          recordFailure(observe, `snapshot`, async () => {
            await source.stateWhenReady()
            const index = source.createIndex((row) => row.value, {
              indexType: plan.index === `BTreeIndex` ? BTreeIndex : BasicIndex,
              options: {
                compareOptions: { ...rowOptions(plan), direction: `asc` },
              },
            })
            subscription = source.subscribeChanges(
              (changes) => {
                for (const change of changes) delivered.push(String(change.key))
              },
              { includeInitialState: false },
            )
            subscription.setOrderByIndex(
              plan.direction === `asc` ? index : new ReverseIndex(index, true),
            )
            let error: unknown
            try {
              subscription.requestLimitedSnapshot({
                orderBy: valueOrderBy(plan),
                limit: boundOf(plan),
              })
            } catch (failure) {
              error = failure
            }
            observe(`snapshot`, error === undefined ? delivered : thrown(error))
            // The later page starts at the value of the last row read, as
            // the live-query loader continues, and asks for every other row.
            const last = rows.find(({ id }) => id === delivered.at(-1))
            if (error === undefined && last && delivered.length < rows.length)
              try {
                subscription.requestLimitedSnapshot({
                  orderBy: valueOrderBy(plan),
                  limit: rows.length,
                  minValues: [last.value],
                })
              } catch (failure) {
                error = failure
              }
            observe(`paged`, error === undefined ? delivered : thrown(error))
          }),
        [() => subscription?.unsubscribe(), () => source.cleanup()],
      )
    },
    check: (plan, trace, owed) =>
      checkRows(
        `snapshot`,
        seenAt(trace, `snapshot`),
        owedSequence(owed.all, seenAt(trace, `snapshot`), boundOf(plan)),
      ) ??
      checkRows(
        `paged`,
        seenAt(trace, `paged`),
        owedSequence(owed.all, seenAt(trace, `paged`)),
      ) ??
      pass,
    calibrations: [
      {
        name: `an ordered snapshot puts a bigint before a smaller number`,
        law: `mixed-kind order`,
        history: {
          constructed: `a bigint above a number in an ordered snapshot`,
        },
        corrupt: reverseRead(`snapshot`),
      },
      {
        name: `a one-row snapshot takes the later row`,
        law: `mixed-kind order`,
        history: { constructed: `an ordered snapshot of one row` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `snapshot`
              ? { ...entry, value: [`r0`] }
              : entry,
          ),
      },
      {
        name: `a later page skips the rest of the boundary's tie`,
        law: `mixed-kind order`,
        history: { constructed: `a page of one row of a numeric tie` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `paged`
              ? { ...entry, value: (entry.value as Array<string>).slice(0, 1) }
              : entry,
          ),
      },
    ],
  })
})
