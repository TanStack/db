/**
 * # Does the LIKE evaluator preserve wildcard meaning without regex work?
 *
 * This oracle owns the boolean result of `like` and `ilike` on non-null
 * strings, checked on the value that the compiled expression returns. It owns
 * `compileExpression` and `compileLikePattern`.
 *
 * ```ts
 * compileExpression(like(new Value('ab'), new Value('a%')))({})  // → true: % consumes zero or more UTF-16 code units
 * compileExpression(like(new Value('ab'), new Value('a_')))({})  // → true: _ consumes exactly one
 * compileExpression(like(new Value('xab'), new Value('ab')))({}) // → false: the pattern matches the complete string
 * compileExpression(ilike(new Value('AB'), new Value('ab')))({}) // → true, by the evaluator's lowercase fold
 * compileExpression(like(new Value('100%'), new Value('100\\%')))({}) // → true: \% is a literal percent
 * ```
 *
 * Contract: `like` and `ilike` match the complete string. Unescaped `%`
 * consumes zero or more UTF-16 code units, unescaped `_` consumes exactly one,
 * and a backslash is PostgreSQL's default LIKE escape: `\%`, `\_`, and `\\`
 * are the literals `%`, `_`, and `\`. A backslash before any other code unit
 * is consumed and that code unit is literal. A trailing backslash is a
 * literal backslash. Every remaining code unit is literal. `ilike` applies the
 * evaluator's established lowercase fold after the pattern is read.
 *
 * Model: `referenceLike` tokenizes the pattern, then uses a dynamic program,
 * not production's two-pointer walk. It predicts only the boolean result for
 * non-null strings.
 *
 * History grammar: each case contains a value, a pattern, and a case-fold flag.
 * The small alphabet concentrates on literal/wildcard precedence, `_`,
 * backslash escapes, case, newlines, and non-ASCII code units. Every generated
 * string is legal. Fixed histories reconstruct the reported `%` collision and
 * the escaped-percent search for `100%`; removing `%` or `\` removes those
 * distinctions, while empty and literal-only cases exercise its boundaries.
 *
 * Production driver: compile a public `like` or `ilike` expression and invoke
 * it at the synchronous evaluator boundary.
 *
 * Refinement check: production and the model must return the same boolean for
 * every fixed, random, or replayed case. The shared runner retains seed/path
 * coordinates and the first named mismatch. A deliberate wrong-result control
 * proves that the comparison rejects the literal-before-wildcard regression
 * and a missed escaped percent. Nullish SQL three-valued logic and broader
 * Unicode folding remain in focused unit tests in evaluators.test.ts.
 */
import fc from 'fast-check'
import { compileExpression } from '../../../src/query/compiler/evaluators.js'
import { Func, Value } from '../../../src/query/ir.js'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../oracle-config.js'
import type {
  ConstructedHistory,
  Observation,
  Verdict,
} from '../../oracle-config.js'

type LikeCase = {
  value: unknown
  pattern: unknown
  caseInsensitive: boolean
}
type LikeToken =
  | { kind: `star` }
  | { kind: `any` }
  | { kind: `literal`; unit: string }

const likeCalibrationCases: Array<LikeCase> = [
  { value: ``, pattern: ``, caseInsensitive: false },
  { value: `A`, pattern: `a`, caseInsensitive: true },
  { value: `anything`, pattern: `%`, caseInsensitive: false },
  { value: `a`, pattern: `_`, caseInsensitive: true },
  { value: `100% done`, pattern: `100%done`, caseInsensitive: false },
  { value: `100% done`, pattern: `%100\\%%`, caseInsensitive: false },
  { value: `1000 done`, pattern: `%100\\%%`, caseInsensitive: false },
  { value: `snake_case`, pattern: `snake\\_case`, caseInsensitive: false },
  { value: `a\\b`, pattern: `a\\\\b`, caseInsensitive: false },
  { value: `100% DONE`, pattern: `%100\\%%`, caseInsensitive: true },
]

// PostgreSQL's default LIKE escape: backslash quotes %, _, and itself. Any
// other following code unit is literal after the backslash is consumed. A
// trailing backslash is a literal backslash.
function tokenizeLike(pattern: string): Array<LikeToken> {
  const tokens: Array<LikeToken> = []
  for (let index = 0; index < pattern.length; index++) {
    const unit = pattern[index]!
    if (unit === `\\`) {
      const next = pattern[index + 1]
      tokens.push({ kind: `literal`, unit: next ?? `\\` })
      if (next !== undefined) index++
    } else if (unit === `%`) {
      tokens.push({ kind: `star` })
    } else if (unit === `_`) {
      tokens.push({ kind: `any` })
    } else {
      tokens.push({ kind: `literal`, unit })
    }
  }
  return tokens
}

function referenceLike(
  value: string,
  pattern: string,
  caseInsensitive: boolean,
): boolean {
  const searchValue = caseInsensitive ? value.toLowerCase() : value
  const searchPattern = caseInsensitive ? pattern.toLowerCase() : pattern
  const tokens = tokenizeLike(searchPattern)

  let previous = new Array<boolean>(tokens.length + 1).fill(false)
  previous[0] = true

  for (let patternIndex = 1; patternIndex <= tokens.length; patternIndex++) {
    previous[patternIndex] =
      tokens[patternIndex - 1]!.kind === `star` && previous[patternIndex - 1]!
  }

  for (let valueIndex = 1; valueIndex <= searchValue.length; valueIndex++) {
    const current = new Array<boolean>(tokens.length + 1).fill(false)
    for (let patternIndex = 1; patternIndex <= tokens.length; patternIndex++) {
      const token = tokens[patternIndex - 1]!
      current[patternIndex] =
        token.kind === `star`
          ? current[patternIndex - 1]! || previous[patternIndex]!
          : (token.kind === `any` ||
              token.unit === searchValue[valueIndex - 1]) &&
            previous[patternIndex - 1]!
    }
    previous = current
  }

  return previous[tokens.length]!
}

// The original random language has strings of zero to seven code units.
// The five pre-existing fixed histories supply the additional literal strings.
// Separate string choices let those histories share this grammar without
// turning a whole fixed history into generated reach.
const alphabet = [
  `a`,
  `b`,
  `A`,
  `B`,
  `%`,
  `%`,
  `%`,
  `_`,
  `_`,
  `\\`,
  `\\`,
  `.`,
  `\n`,
  `é`,
]
const boundedString = fc.string({
  unit: fc.constantFrom(...alphabet),
  maxLength: 7,
})
const operand = fc.oneof(
  boundedString,
  fc.constantFrom(
    ...likeCalibrationCases.map(({ value }) => value),
    ...likeCalibrationCases.map(({ pattern }) => pattern),
    42,
    null,
    undefined,
  ),
)
const likeCase: fc.Arbitrary<LikeCase> = fc.record({
  value: operand,
  pattern: operand,
  caseInsensitive: fc.boolean(),
})

// These obligations belong only to the test construction. Every fresh build,
// including a shrunk build, must enter its states during the real evaluation.
const constructionRequirements = new WeakMap<LikeCase, ReadonlyArray<string>>()
function constructed(
  builders: ReadonlyArray<ConstructedHistory<LikeCase>>,
): ReadonlyArray<ConstructedHistory<LikeCase>> {
  return builders.map((builder) => ({
    ...builder,
    build: (history) => {
      const result = { ...builder.build(history) }
      constructionRequirements.set(result, [...builder.enters])
      return result
    },
  }))
}

function bounded(history: LikeCase): LikeCase {
  const retain = (text: string) =>
    [...text]
      .filter((unit) => alphabet.includes(unit))
      .slice(0, 7)
      .join(``)
  return {
    ...history,
    value:
      typeof history.value === `string`
        ? retain(history.value)
        : history.value,
    pattern:
      typeof history.pattern === `string`
        ? retain(history.pattern)
        : history.pattern,
  }
}

function isPercentCollision({ value, pattern }: LikeCase): boolean {
  return (
    typeof value === `string` &&
    typeof pattern === `string` &&
    value.startsWith(`%%`) &&
    pattern.startsWith(`%`) &&
    pattern.length > 1 &&
    value.slice(2) === pattern.slice(1)
  )
}

function hasUnescapedWildcard(pattern: string): boolean {
  for (let index = 0; index < pattern.length; index++) {
    if (pattern[index] === `\\`) {
      if (index + 1 < pattern.length) index++
      continue
    }
    if (pattern[index] === `%` || pattern[index] === `_`) return true
  }
  return false
}

function escapeKinds(pattern: string): Set<string> {
  const kinds = new Set<string>()
  for (let index = 0; index < pattern.length; index++) {
    if (pattern[index] !== `\\`) continue
    const next = pattern[index + 1]
    if (next === undefined) {
      kinds.add(`trailing escape`)
      break
    }
    if (next === `%`) kinds.add(`escaped percent`)
    else if (next === `_`) kinds.add(`escaped underscore`)
    else if (next === `\\`) kinds.add(`escaped backslash`)
    else kinds.add(`escaped ordinary`)
    index++
  }
  return kinds
}

function modelLike(history: LikeCase) {
  const { value, pattern, caseInsensitive } = history
  const result =
    value === null ||
    value === undefined ||
    pattern === null ||
    pattern === undefined
      ? null
      : typeof value !== `string` || typeof pattern !== `string`
        ? false
        : referenceLike(value, pattern, caseInsensitive)
  return {
    result,
    requiredStates: constructionRequirements.get(history) ?? [],
  }
}

// Record the uncoerced result. A malformed mutant result reaches the same
// boolean judgment rather than throwing during observation or becoming false.
function driveLike(
  history: LikeCase,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const expr = new Func(history.caseInsensitive ? `ilike` : `like`, [
    new Value(history.value),
    new Value(history.pattern),
  ])
  // A thrown value is not a return. Letting it propagate keeps throw null
  // distinct from return null.
  const actual = compileExpression(expr)({})
  observe(`evaluation returned`, actual)
  observe(
    `reach`,
    history.caseInsensitive ? `case insensitive` : `case sensitive`,
  )
  if (typeof history.pattern === `string` && history.pattern.includes(`%`))
    observe(`reach`, `percent pattern`)
  if (typeof history.pattern === `string` && history.pattern.includes(`_`))
    observe(`reach`, `underscore pattern`)
  if (typeof history.pattern === `string` && /[^%_]/u.test(history.pattern))
    observe(`reach`, `literal pattern`)
  if (isPercentCollision(history)) observe(`reach`, `percent literal collision`)
  if (typeof history.pattern === `string`)
    for (const kind of escapeKinds(history.pattern)) observe(`reach`, kind)
  if (
    typeof history.pattern === `string` &&
    escapeKinds(history.pattern).size > 0 &&
    hasUnescapedWildcard(history.pattern)
  )
    observe(`reach`, `mixed wildcard and escape`)
  if (typeof history.value !== `string` || typeof history.pattern !== `string`)
    observe(`reach`, `non-string operand`)
  if (
    history.value === null ||
    history.value === undefined ||
    history.pattern === null ||
    history.pattern === undefined
  )
    observe(`reach`, `nullish operand`)
}

// Product judgment precedes construction completeness. The virtual checkpoint
// cannot replace a driver error after an observed evaluation return.
function checkLike(
  _history: LikeCase,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelLike>,
): Verdict {
  const returned = trace.find(
    ({ checkpoint }) => checkpoint === `evaluation returned`,
  )
  if (returned === undefined)
    return violation(
      `evaluation returned`,
      `the evaluator did not return`,
      `LIKE result`,
    )
  const mismatch = differs(
    `evaluation returned`,
    `LIKE result`,
    returned.value,
    expected.result,
  )
  if (mismatch !== undefined) return mismatch
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  const missing = expected.requiredStates.filter((state) => !reached.has(state))
  return missing.length === 0
    ? pass
    : violation(
        `constructed states`,
        `constructed history did not enter ${missing.join(`, `)}`,
        `constructed reach`,
      )
}

oracleProperty({
  id: `evaluators.like`,
  law: {
    statement: `LIKE and ILIKE match the complete string, with unescaped percent consuming zero or more UTF-16 code units, unescaped underscore consuming one, and backslash escaping percent, underscore, and itself.`,
    authority: `PostgreSQL LIKE default escape, issue #2663, the LIKE/ILIKE contract in evaluators.ts, and the Structural values and ordered primitives coverage owner.`,
    limits: `The existing bounded alphabet and fixed string witnesses. Non-string operands are false; nullish operands are UNKNOWN. No general Unicode collation or work-bound claim. A trailing backslash is a literal backslash rather than a PostgreSQL error.`,
  },
  owns: [
    `src/query/compiler/evaluators.ts#compileExpression`,
    `src/query/compiler/func-evaluators.ts#compileLikePattern`,
    `src/query/compiler/func-evaluators.ts#evaluateLike`,
  ],
  histories: {
    arbitrary: likeCase,
    runs: 10_000,
    fixedSeeds: [0x1745],
    fixed: likeCalibrationCases.map((history, index) => ({
      name: `original wildcard boundary ${index}`,
      history,
    })),
    states: [
      `case sensitive`,
      `case insensitive`,
      `percent pattern`,
      `underscore pattern`,
      `literal pattern`,
      `percent literal collision`,
      `escaped percent`,
      `escaped underscore`,
      `escaped backslash`,
      `escaped ordinary`,
      `trailing escape`,
      `mixed wildcard and escape`,
      `non-string operand`,
      `nullish operand`,
    ],
    constructed: constructed([
      ...([false, true] as const).map((caseInsensitive) => ({
        name: caseInsensitive ? `case insensitive` : `case sensitive`,
        enters: [caseInsensitive ? `case insensitive` : `case sensitive`],
        build: (history: LikeCase) => ({ ...history, caseInsensitive }),
      })),
      ...([`%`, `_`, `a`] as const).map((unit) => ({
        name: `pattern contains ${unit}`,
        enters: [
          unit === `%`
            ? `percent pattern`
            : unit === `_`
              ? `underscore pattern`
              : `literal pattern`,
        ],
        build: (history: LikeCase) => {
          const result = bounded(history)
          const pattern =
            typeof result.pattern === `string` ? result.pattern : ``
          return { ...result, pattern: unit + pattern.slice(0, 6) }
        },
      })),
      {
        name: `percent collision with a generated literal suffix`,
        enters: [
          `percent pattern`,
          `literal pattern`,
          `percent literal collision`,
        ],
        build: (history) => {
          const result = bounded(history)
          const suffix =
            typeof result.pattern === `string`
              ? result.pattern.replace(/[%_\\]/gu, ``).slice(0, 3) + `a`
              : `a`
          return { ...result, value: `%%${suffix}`, pattern: `%${suffix}` }
        },
      },
      {
        name: `escaped percent beside a generated literal`,
        enters: [`escaped percent`, `literal pattern`],
        build: (history) => {
          const result = bounded(history)
          const stem =
            typeof result.value === `string`
              ? result.value.replace(/[%_\\]/gu, ``).slice(0, 3) + `a`
              : `a`
          return {
            ...result,
            caseInsensitive: false,
            value: `${stem}%`,
            pattern: `${stem}\\%`,
          }
        },
      },
      {
        name: `escaped underscore beside a generated literal`,
        enters: [`escaped underscore`, `literal pattern`],
        build: (history) => {
          const result = bounded(history)
          const stem =
            typeof result.value === `string`
              ? result.value.replace(/[%_\\]/gu, ``).slice(0, 3) + `a`
              : `a`
          return {
            ...result,
            caseInsensitive: false,
            value: `${stem}_`,
            pattern: `${stem}\\_`,
          }
        },
      },
      {
        name: `escaped backslash beside a generated literal`,
        enters: [`escaped backslash`, `literal pattern`],
        build: (history) => {
          const result = bounded(history)
          const stem =
            typeof result.value === `string`
              ? result.value.replace(/[%_\\]/gu, ``).slice(0, 3) + `a`
              : `a`
          return {
            ...result,
            caseInsensitive: false,
            value: `${stem}\\`,
            pattern: `${stem}\\\\`,
          }
        },
      },
      {
        name: `backslash before an ordinary generated letter`,
        enters: [`escaped ordinary`, `literal pattern`],
        build: (history) => {
          const result = bounded(history)
          const stem =
            typeof result.value === `string`
              ? result.value.replace(/[%_\\]/gu, ``).slice(0, 3) + `a`
              : `a`
          return {
            ...result,
            caseInsensitive: false,
            value: stem,
            pattern: `\\${stem}`,
          }
        },
      },
      {
        name: `trailing escape after a generated literal`,
        enters: [`trailing escape`, `literal pattern`],
        build: (history) => {
          const result = bounded(history)
          const stem =
            typeof result.value === `string`
              ? result.value.replace(/[%_\\]/gu, ``).slice(0, 3) + `a`
              : `a`
          return {
            ...result,
            caseInsensitive: false,
            value: `${stem}\\`,
            pattern: `${stem}\\`,
          }
        },
      },
      {
        name: `non-string value with a generated pattern`,
        enters: [`non-string operand`],
        build: (history) => ({
          ...bounded(history),
          value: 42,
          pattern: typeof history.pattern === `string` ? history.pattern : `a%`,
        }),
      },
      {
        name: `string value with a non-string pattern`,
        enters: [`non-string operand`],
        build: (history) => ({
          ...bounded(history),
          value: typeof history.value === `string` ? history.value : `a`,
          pattern: 42,
        }),
      },
      {
        name: `null value with a generated pattern`,
        enters: [`nullish operand`, `non-string operand`],
        build: (history) => ({
          ...bounded(history),
          value: null,
        }),
      },
      {
        name: `mixed wildcards around an escaped percent`,
        enters: [
          `escaped percent`,
          `percent pattern`,
          `mixed wildcard and escape`,
        ],
        build: (history) => {
          const result = bounded(history)
          const stem =
            typeof result.value === `string`
              ? result.value.replace(/[%_\\]/gu, ``).slice(0, 2) + `a`
              : `a`
          return {
            ...result,
            value: `${stem}%${stem}`,
            pattern: `%${stem}\\%%`,
          }
        },
      },
      {
        name: `case-insensitive escaped percent`,
        enters: [`escaped percent`, `case insensitive`, `literal pattern`],
        build: (history) => {
          const result = bounded(history)
          return {
            ...result,
            caseInsensitive: true,
            value: `A%`,
            pattern: `a\\%`,
          }
        },
      },
    ]),
  },
  model: modelLike,
  driver: driveLike,
  check: checkLike,
  calibrations: [
    {
      name: `literal-before-wildcard wrong result`,
      law: `LIKE result`,
      corrupt: (trace, history) =>
        history.value === `100% done` &&
        history.pattern === `100%done` &&
        !history.caseInsensitive
          ? trace.map((entry) =>
              entry.checkpoint === `evaluation returned`
                ? { ...entry, value: false }
                : entry,
            )
          : undefined,
    },
    {
      name: `misses a generated percent collision`,
      law: `LIKE result`,
      corrupt: (trace, history) =>
        isPercentCollision(history)
          ? trace.map((entry) =>
              entry.checkpoint === `evaluation returned`
                ? { ...entry, value: false }
                : entry,
            )
          : undefined,
    },
    {
      name: `misses an escaped percent match`,
      law: `LIKE result`,
      corrupt: (trace, history) =>
        history.value === `100% done` &&
        history.pattern === `%100\\%%` &&
        !history.caseInsensitive
          ? trace.map((entry) =>
              entry.checkpoint === `evaluation returned`
                ? { ...entry, value: false }
                : entry,
            )
          : undefined,
    },
    {
      name: `omits a constructed state`,
      law: `constructed reach`,
      corrupt: (trace, history) => {
        const state = modelLike(history).requiredStates[0]
        return state === undefined
          ? undefined
          : trace.filter(
              (entry) => entry.checkpoint !== `reach` || entry.value !== state,
            )
      },
    },
  ],
})
