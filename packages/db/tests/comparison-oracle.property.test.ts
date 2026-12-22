/**
 * This oracle owns the order and equality domains that queries and indexes use,
 * checked on the value that each comparison or normalization function returns.
 * It owns `src/utils/comparison.ts`, including `ascComparator`.
 *
 * ```ts
 * defaultComparator(a, b)                         // → 0 for equal values, the opposite sign for (b, a), and a transitive order
 * defaultComparator(NaN, 1)                       // → positive: NaN and invalid Dates share one position after finite values; null stays first
 * ascComparator([1], [1, 0], opts)                // → negative: a shorter equal prefix comes first; otherwise the first unequal element decides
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
 * optional null; it does not claim mixed-type order or query/index paths.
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
import { beforeAll, beforeEach, describe, expect } from 'vitest'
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
} from './comparison-laws-oracle'
import type { CompareOptions } from '../src/query/builder/types'
import type { ComparisonFailure } from './comparison-failure-support'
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
            'The unchanged bounded same-type and normalization grammars; unrelated object identity order, mixed-type order and query/index receiving paths remain outside this owner.',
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
