/**
 * # Does a PostgREST LIKE filter keep a trailing literal backslash?
 *
 * This oracle owns the PostgREST encoding of `like` and `ilike` patterns,
 * checked on the filter value `subsetParamsToSearch` puts on the request. It
 * owns `src/postgrest-filters/common.ts`.
 *
 * ```ts
 * subsetParamsToSearch({ where: like(ref('name'), 'abc\\') })
 *   // → the decoded filter value is 'abc\\\\', so PostgreSQL can read the trailing backslash as a literal
 * subsetParamsToSearch({ where: like(ref('name'), 'abc\\\\') })
 *   // → the decoded filter value stays 'abc\\\\'
 * ```
 *
 * Law: a pushable LIKE or ILIKE pattern is sent to PostgREST as that pattern,
 * except that a pattern ending in an odd backslash run gains one more
 * backslash. An even trailing run stays unchanged. The local evaluator treats
 * a trailing backslash as a literal; PostgreSQL rejects a pattern that ends
 * in an unescaped escape character.
 *
 * Authority: the LIKE contract that a trailing backslash is a literal, and
 * PostgreSQL's default LIKE escape, which errors on a dangling escape.
 *
 * Model: count the trailing backslashes of the input pattern. The expected
 * decoded value is the pattern, plus one backslash when that count is odd.
 * Decoding reverses PostgREST quoting and does not call the production
 * renderer.
 *
 * Grammar: LIKE, ILIKE, and equality; patterns with letters, `%`, `_`, an
 * empty stem, and trailing backslash runs of length 0 through 3. Equality
 * keeps the pattern unchanged, so closing a trailing escape stays limited to
 * LIKE. Constructed histories splice each declared state into a generated
 * pattern.
 *
 * Limits: the request encoding only. This oracle does not execute PostgreSQL.
 * A LIKE pattern containing `*` is observed as unpushable and is not closed.
 */
import { IR, eq, ilike, like } from '@tanstack/db'
import { describe } from 'vitest'
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { isPushable, subsetParamsToSearch } from '../src/postgrest-filters'
import type { Observation, Verdict } from '../../db/tests/oracle-property'

type LikeFilterCase = {
  operator: `like` | `ilike` | `eq`
  stem: string
  slashes: number
}

function patternOf(history: LikeFilterCase): string {
  return `${history.stem}${'\\'.repeat(history.slashes)}`
}

function trailingBackslashCount(pattern: string): number {
  let count = 0
  for (let index = pattern.length - 1; index >= 0; index--) {
    if (pattern[index] !== `\\`) break
    count++
  }
  return count
}

function closedPattern(pattern: string): string {
  return trailingBackslashCount(pattern) % 2 === 1 ? `${pattern}\\` : pattern
}

function decodeFilterValue(raw: string): string {
  if (!(raw.startsWith(`"`) && raw.endsWith(`"`) && raw.length >= 2)) return raw
  let decoded = ``
  for (let index = 1; index < raw.length - 1; index++) {
    if (raw[index] === `\\` && index + 1 < raw.length - 1) {
      decoded += raw[index + 1]
      index++
    } else {
      decoded += raw[index]
    }
  }
  return decoded
}

function modelLikeFilter(history: LikeFilterCase) {
  const pattern = patternOf(history)
  const trailing = trailingBackslashCount(pattern)
  const requiredStates = [
    history.operator,
    trailing === 0
      ? `no trailing backslash`
      : trailing % 2 === 0
        ? `even trailing backslash`
        : `odd trailing backslash`,
  ]
  if (history.stem === `` && pattern.length > 0)
    requiredStates.push(`all backslash pattern`)
  if (pattern.includes(`*`)) requiredStates.push(`star pattern`)
  const pushable =
    history.operator === `eq` || !pattern.includes(`*`)
  return {
    pushable,
    value: !pushable
      ? null
      : history.operator === `eq`
        ? pattern
        : closedPattern(pattern),
    requiredStates,
  }
}

function driveLikeFilter(
  history: LikeFilterCase,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const ref = new IR.PropRef([`name`])
  const pattern = patternOf(history)
  const where =
    history.operator === `ilike`
      ? ilike(ref, pattern)
      : history.operator === `eq`
        ? eq(ref, pattern)
        : like(ref, pattern)
  const search = subsetParamsToSearch({ where })
  const raw = search.get(`name`)
  const prefix = `${history.operator}.`
  observe(`pushable`, isPushable(where))
  observe(
    `filter value`,
    raw !== null && raw.startsWith(prefix)
      ? decodeFilterValue(raw.slice(prefix.length))
      : null,
  )
  observe(`reach`, history.operator)
  if (history.stem === `` && patternOf(history).length > 0)
    observe(`reach`, `all backslash pattern`)
  if (patternOf(history).includes(`*`)) observe(`reach`, `star pattern`)
  const trailing = trailingBackslashCount(patternOf(history))
  observe(
    `reach`,
    trailing === 0
      ? `no trailing backslash`
      : trailing % 2 === 0
        ? `even trailing backslash`
        : `odd trailing backslash`,
  )
}

function checkLikeFilter(
  _history: LikeFilterCase,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelLikeFilter>,
): Verdict {
  const pushable = trace.find(({ checkpoint }) => checkpoint === `pushable`)
  if (pushable?.value !== expected.pushable) {
    return violation(
      `pushable`,
      `the PostgREST LIKE filter push decision does not match the pattern`,
      `LIKE filter push`,
    )
  }
  const value = trace.find(({ checkpoint }) => checkpoint === `filter value`)
  if (value?.value !== expected.value) {
    return violation(
      `filter value`,
      `the PostgREST LIKE pattern does not match the closed pattern`,
      `LIKE filter value`,
    )
  }
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value: state }) => state),
  )
  const missing = expected.requiredStates.filter((state) => !reached.has(state))
  return missing.length === 0
    ? pass
    : violation(`constructed states`, missing.join(`, `), `LIKE filter reach`)
}

describe(`PostgREST LIKE filter encoding`, () => {
  oracleProperty({
    id: `supabase.like-filter`,
    law: {
      statement: `A pushable LIKE or ILIKE pattern is encoded for PostgREST as that pattern, with one backslash appended when the pattern ends in an odd backslash run. An equality filter keeps that same string unchanged.`,
      authority: `The LIKE contract treats a trailing backslash as a literal. PostgreSQL's default LIKE escape rejects a pattern that ends in an unescaped escape character.`,
      limits: `Request encoding only; patterns containing * are unpushable and outside this law; PostgreSQL is not executed.`,
    },
    owns: [`src/postgrest-filters/common.ts`],
    histories: {
      arbitrary: fc.record({
        operator: fc.constantFrom(`like`, `ilike`, `eq`),
        stem: fc.constantFrom(``, `a`, `ab`, `abc`, `a%`, `a\\%`, `a_`, `a*`),
        slashes: fc.integer({ min: 0, max: 3 }),
      }),
      runs: 24,
      fixedSeeds: [2669],
      states: [
        `like`,
        `ilike`,
        `eq`,
        `no trailing backslash`,
        `even trailing backslash`,
        `odd trailing backslash`,
        `all backslash pattern`,
        `star pattern`,
      ],
      constructed: [
        {
          name: `like pattern with an odd trailing backslash`,
          enters: [`like`, `odd trailing backslash`],
          build: (history) => ({
            ...history,
            operator: `like`,
            stem: `abc`,
            slashes: 1,
          }),
        },
        {
          name: `ilike pattern with an even trailing backslash`,
          enters: [`ilike`, `even trailing backslash`],
          build: (history) => ({
            ...history,
            operator: `ilike`,
            stem: `abc`,
            slashes: 2,
          }),
        },
        {
          name: `like pattern with no trailing backslash`,
          enters: [`like`, `no trailing backslash`],
          build: (history) => ({
            ...history,
            operator: `like`,
            stem: `a%`,
            slashes: 0,
          }),
        },
        {
          name: `like pattern of one backslash`,
          enters: [`like`, `odd trailing backslash`, `all backslash pattern`],
          build: (history) => ({
            ...history,
            operator: `like`,
            stem: ``,
            slashes: 1,
          }),
        },
        {
          name: `like pattern containing a star`,
          enters: [`like`, `star pattern`, `no trailing backslash`],
          build: (history) => ({
            ...history,
            operator: `like`,
            stem: `a*`,
            slashes: 0,
          }),
        },
        {
          name: `equality keeps an odd trailing backslash`,
          enters: [`eq`, `odd trailing backslash`],
          build: (history) => ({
            ...history,
            operator: `eq`,
            stem: `abc`,
            slashes: 1,
          }),
        },
      ],
    },
    model: modelLikeFilter,
    driver: driveLikeFilter,
    check: checkLikeFilter,
    calibrations: [
      {
        name: `odd trailing backslash left open`,
        law: `LIKE filter value`,
        corrupt: (trace, history) =>
          history.operator !== `eq` &&
          !patternOf(history).includes(`*`) &&
          trailingBackslashCount(patternOf(history)) % 2 === 1
            ? trace.map((entry) =>
                entry.checkpoint === `filter value`
                  ? { ...entry, value: patternOf(history) }
                  : entry,
              )
            : undefined,
      },
    ],
  })
})
