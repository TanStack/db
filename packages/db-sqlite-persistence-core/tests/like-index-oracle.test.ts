// @vitest-environment node
/**
 * # Can a persisted LIKE or ILIKE index be created?
 *
 * This oracle owns persisted expression-index and partial-index creation for
 * `like` and `ilike`, checked on whether `ensureIndex` succeeds and on the SQL
 * SQLite stored for that index. It owns `src/sqlite-core-adapter.ts`.
 *
 * ```ts
 * adapter.ensureIndex(target, signature, { expressionSql: [serializedLike] })
 *   // → the index exists, and its SQL contains no subquery
 * adapter.ensureIndex(target, signature, { expressionSql: [field], whereSql: serializedLike })
 *   // → the partial index exists, and its WHERE SQL contains no subquery
 * ```
 *
 * Law: a persisted LIKE or ILIKE expression index, and a partial index whose
 * predicate is LIKE or ILIKE, is created. SQLite rejects a subquery in an
 * index expression and in a partial-index WHERE clause, so the stored SQL
 * must stay subquery-free. A pattern that ends in an odd backslash run is
 * still a legal pattern: the local evaluator treats that backslash as a
 * literal, and the stored index must accept the same pattern. The same
 * predicate, compiled for a query, returns the stored row exactly when that
 * pattern matches the row.
 *
 * Authority: SQLite's rule that index expressions and partial-index predicates
 * cannot contain subqueries, and the LIKE contract that a trailing backslash
 * is a literal backslash.
 *
 * Model: success is the index row existing in `sqlite_master`. The SQL check
 * rejects a `SELECT` subquery. It does not reimplement pattern normalization.
 *
 * Grammar: LIKE and ILIKE; expression index and partial index; patterns with
 * no trailing backslash, an even trailing run, and an odd trailing run.
 * Constructed histories splice each declared state into a generated pattern.
 *
 * Limits: Node `node:sqlite` only. This oracle does not claim the query
 * planner uses the index, and it does not cover every LIKE pattern.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe } from 'vitest'
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { IR } from '@tanstack/db'
import { SQLiteCorePersistenceAdapter } from '../src'
import { createDriver } from './sqlite-temporal-value-support'
import type { Observation, Verdict } from '../../db/tests/oracle-property'

const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)

type LikeIndexCase = {
  operator: `like` | `ilike`
  partial: boolean
  stem: string
  slashes: number
}

function patternOf(history: LikeIndexCase): string {
  return `${history.stem}${'\\'.repeat(history.slashes)}`
}

const directories: Array<string> = []

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function trailingBackslashCount(pattern: string): number {
  let count = 0
  for (let index = pattern.length - 1; index >= 0; index--) {
    if (pattern[index] !== `\\`) break
    count++
  }
  return count
}

function referenceLike(
  value: string,
  pattern: string,
  caseInsensitive: boolean,
): boolean {
  const searchValue = caseInsensitive ? value.toLowerCase() : value
  const searchPattern = caseInsensitive ? pattern.toLowerCase() : pattern
  const tokens: Array<{ kind: `star` | `any` | `literal`; unit: string }> = []
  for (let index = 0; index < searchPattern.length; index++) {
    const unit = searchPattern[index]!
    if (unit === `\\` && index + 1 < searchPattern.length) {
      tokens.push({ kind: `literal`, unit: searchPattern[index + 1]! })
      index++
    } else if (unit === `\\`) {
      tokens.push({ kind: `literal`, unit: `\\` })
    } else if (unit === `%`) {
      tokens.push({ kind: `star`, unit: `` })
    } else if (unit === `_`) {
      tokens.push({ kind: `any`, unit: `` })
    } else {
      tokens.push({ kind: `literal`, unit })
    }
  }
  const matched = Array.from({ length: tokens.length + 1 }, () =>
    Array<boolean>(searchValue.length + 1).fill(false),
  )
  matched[0]![0] = true
  for (let patternIndex = 1; patternIndex <= tokens.length; patternIndex++) {
    const token = tokens[patternIndex - 1]!
    if (token.kind === `star`) matched[patternIndex]![0] = matched[patternIndex - 1]![0]!
    for (let valueIndex = 1; valueIndex <= searchValue.length; valueIndex++) {
      if (token.kind === `star`) {
        matched[patternIndex]![valueIndex] =
          matched[patternIndex - 1]![valueIndex]! ||
          matched[patternIndex]![valueIndex - 1]!
      } else if (
        token.kind === `any` ||
        token.unit === searchValue[valueIndex - 1]
      ) {
        matched[patternIndex]![valueIndex] = matched[patternIndex - 1]![valueIndex - 1]!
      }
    }
  }
  return matched[tokens.length]![searchValue.length]!
}

function modelLikeIndex(history: LikeIndexCase) {
  const pattern = patternOf(history)
  const trailing = trailingBackslashCount(pattern)
  return {
    created: true,
    subquery: false,
    keys: referenceLike(`ab`, pattern, history.operator === `ilike`)
      ? [`row`]
      : [],
    requiredStates: [
      history.operator,
      history.partial ? `partial index` : `expression index`,
      trailing === 0
        ? `no trailing backslash`
        : trailing % 2 === 0
          ? `even trailing backslash`
          : `odd trailing backslash`,
    ],
  }
}

async function driveLikeIndex(
  history: LikeIndexCase,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), `like-index-`))
  directories.push(directory)
  const database = new DatabaseSync(join(directory, `state.sqlite`))
  const adapter = new SQLiteCorePersistenceAdapter({
    driver: createDriver(database),
  })
  const collectionId = `like-index`
  const target = { kind: `eager` as const, collectionId }
  await adapter.applyCommittedTx(target, {
    txId: `baseline`,
    term: 1,
    seq: 1,
    rowVersion: 1,
    mutations: [
      {
        type: `insert`,
        key: `row`,
        value: { id: `row`, title: `ab` },
      },
    ],
  })

  const predicate = JSON.stringify({
    type: `func`,
    name: history.operator,
    args: [
      { type: `ref`, path: [`title`] },
      { type: `val`, value: patternOf(history) },
    ],
  })
  const signature = `${history.operator}-${history.partial ? `partial` : `expr`}`
  let error: string | null = null
  try {
    await adapter.ensureIndex(target, signature, {
      expressionSql: history.partial
        ? [JSON.stringify({ type: `ref`, path: [`title`] })]
        : [predicate],
      ...(history.partial ? { whereSql: predicate } : {}),
    })
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }

  const indexes = database
    .prepare(
      `SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL`,
    )
    .all() as Array<{ sql: string }>
  const sql = indexes.map((row) => row.sql).find((text) => text.includes(`LIKE`))
  observe(`index created`, error === null && sql !== undefined)
  observe(`index sql`, sql ?? error)
  observe(`subquery`, sql !== undefined && /\bSELECT\b/i.test(sql))
  let keys: Array<string> | string
  try {
    const rows = await adapter.loadSubset(target, {
      where: new IR.Func(history.operator, [
        new IR.PropRef([`title`]),
        new IR.Value(patternOf(history)),
      ]),
    })
    keys = rows.map((row) => String(row.key)).sort()
  } catch (caught) {
    // A thrown query is not a key list. Record it so the check can reject it.
    keys = caught instanceof Error ? caught.message : String(caught)
  }
  observe(`query keys`, keys)
  observe(`reach`, history.operator)
  observe(`reach`, history.partial ? `partial index` : `expression index`)
  const trailing = trailingBackslashCount(patternOf(history))
  observe(
    `reach`,
    trailing === 0
      ? `no trailing backslash`
      : trailing % 2 === 0
        ? `even trailing backslash`
        : `odd trailing backslash`,
  )
  database.close()
}

function checkLikeIndex(
  _history: LikeIndexCase,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelLikeIndex>,
): Verdict {
  const created = trace.find(({ checkpoint }) => checkpoint === `index created`)
  if (created?.value !== expected.created) {
    return violation(
      `index created`,
      `the persisted LIKE index was not created`,
      `LIKE index created`,
    )
  }
  const subquery = trace.find(({ checkpoint }) => checkpoint === `subquery`)
  if (subquery?.value !== expected.subquery) {
    return violation(
      `subquery`,
      `the stored index SQL contains a subquery`,
      `LIKE index SQL`,
    )
  }
  const keys = trace.find(({ checkpoint }) => checkpoint === `query keys`)
  if (
    !Array.isArray(keys?.value) ||
    JSON.stringify(keys.value) !== JSON.stringify(expected.keys)
  ) {
    return violation(
      `query keys`,
      `the LIKE query did not return the rows the pattern matches`,
      `LIKE query keys`,
    )
  }
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  const missing = expected.requiredStates.filter((state) => !reached.has(state))
  return missing.length === 0
    ? pass
    : violation(`constructed states`, missing.join(`, `), `LIKE index reach`)
}

describe(`SQLite persisted LIKE index`, () => {
  oracleProperty({
    id: `sqlite-persistence.like-index`,
    law: {
      statement: `A persisted LIKE or ILIKE expression index, and a partial index whose predicate is LIKE or ILIKE, is created with subquery-free SQL, including when the pattern ends in an odd backslash run. The same predicate returns the stored row exactly when the pattern matches it.`,
      authority: `SQLite prohibits subqueries in index expressions and partial-index WHERE clauses. The LIKE contract treats a trailing backslash as a literal.`,
      limits: `Node node:sqlite; LIKE and ILIKE string-literal patterns; no planner-use claim.`,
    },
    owns: [`src/sqlite-core-adapter.ts`],
    histories: {
      arbitrary: fc.record({
        operator: fc.constantFrom(`like`, `ilike`),
        partial: fc.boolean(),
        stem: fc.constantFrom(`a`, `ab`, `a%`, `a\\%`),
        slashes: fc.integer({ min: 0, max: 3 }),
      }),
      runs: 24,
      fixedSeeds: [2669],
      states: [
        `like`,
        `ilike`,
        `expression index`,
        `partial index`,
        `no trailing backslash`,
        `even trailing backslash`,
        `odd trailing backslash`,
      ],
      constructed: [
        {
          name: `like expression index with an odd trailing backslash`,
          enters: [`like`, `expression index`, `odd trailing backslash`],
          build: (history) => ({
            ...history,
            operator: `like`,
            partial: false,
            stem: `ab`,
            slashes: 1,
          }),
        },
        {
          name: `ilike partial index with an even trailing backslash`,
          enters: [`ilike`, `partial index`, `even trailing backslash`],
          build: (history) => ({
            ...history,
            operator: `ilike`,
            partial: true,
            stem: `ab`,
            slashes: 2,
          }),
        },
        {
          name: `like partial index with no trailing backslash`,
          enters: [`like`, `partial index`, `no trailing backslash`],
          build: (history) => ({
            ...history,
            operator: `like`,
            partial: true,
            stem: `a%`,
            slashes: 0,
          }),
        },
        {
          name: `ilike expression index with no trailing backslash`,
          enters: [`ilike`, `expression index`, `no trailing backslash`],
          build: (history) => ({
            ...history,
            operator: `ilike`,
            partial: false,
            stem: `a%`,
            slashes: 0,
          }),
        },
      ],
    },
    model: modelLikeIndex,
    driver: driveLikeIndex,
    check: checkLikeIndex,
    calibrations: [
      {
        name: `dropped index`,
        law: `LIKE index created`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `index created`
              ? { ...entry, value: false }
              : entry,
          ),
      },
      {
        name: `subquery in stored SQL`,
        law: `LIKE index SQL`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `subquery` ? { ...entry, value: true } : entry,
          ),
      },
      {
        name: `query drops the matching row`,
        law: `LIKE query keys`,
        corrupt: (trace, history) =>
          referenceLike(`ab`, patternOf(history), history.operator === `ilike`)
            ? trace.map((entry) =>
                entry.checkpoint === `query keys`
                  ? { ...entry, value: [] }
                  : entry,
              )
            : undefined,
      },
    ],
  })
})
