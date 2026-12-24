/**
 * This oracle owns `persistedRowShape`'s promise: the row it returns is the
 * row that native SQLite storage gives back after the same row is written and
 * read. It owns `src/sqlite-core-adapter.ts#persistedRowShape`, checked
 * against `loadResumeSnapshot` after `applyCommittedTx`.
 *
 * ```ts
 * persistedRowShape({ id, list: [undefined, 1] }) // → { id, list: [null, 1] }, as storage returns it
 * persistedRowShape({ id, z: -0 }) // → { id, z: 0 }
 * persistedRowShape({ id, nested: { a: undefined, b: 1 } }) // → { id, nested: { b: 1 } }
 * ```
 *
 * Why is the codec alone not the shape? A write stores the encoded row as
 * JSON text, and JSON text has no `undefined` array slot and no negative
 * zero. A reconciliation reload shows a row through this function instead of
 * rereading it (reload law (e)), so a shape that skips the text step shows a
 * value no reread would give.
 *
 * Two parts decide the shape: the persisted codec (tagged dates, bigints,
 * temporal values, non-finite numbers, the escaped marker field, dropped
 * undefined fields) and the JSON text that SQLite stores between encode and
 * decode.
 *
 * For every generated row, `persistedRowShape(row)` equals the row that
 * `loadResumeSnapshot` returns after `applyCommittedTx` wrote it. Authority:
 * the function's documentation, "the shape storage gives a row: the codec
 * round trip that a write and a later read apply", which the persisted
 * wrapper's reconciliation reload uses to show "its rows as storage holds
 * them without rereading them" (reload law (e)).
 *
 * The comparison is a relation between two production paths, so its model
 * predicts nothing; a calibration shows the check rejects a wrong shape. Rows
 * are JSON-like values plus `undefined`, negative zero, non-finite numbers,
 * dates, bigints and the codec's marker field, nested up to depth three. The
 * driver encodes both sides into plain data, so a Date, a bigint, `undefined`
 * and negative zero stay distinguishable in the observation, and it records
 * an error that `persistedRowShape` throws in place of its shape.
 *
 * Limits: native node:sqlite; Temporal values and invalid dates are not
 * generated; one row per key in one transaction.
 */
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-config'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import {
  PERSISTED_TYPE_TAG,
  SQLiteCorePersistenceAdapter,
  persistedRowShape,
} from '../src'
import { createDriver } from './sqlite-resume-snapshot-support'
import type { Observation } from '../../db/tests/oracle-config'

// Node 22 omits node:sqlite from builtinModules, which Vitest uses to
// externalize imports in jsdom. Load the real built-in directly.
const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)

const law = `persisted row shape`
const checkpoint = `row shape`

type ShapeHistory = { rows: Array<{ id: string; value: unknown }> }
type ShapeResult = {
  cleanupErrors?: ReadonlyArray<string>
  stored: Record<string, unknown>
  shaped: Record<string, unknown>
}

/** Plain data that keeps every value the codec distinguishes. */
function describe(value: unknown): unknown {
  if (value === undefined) return { undefined: true }
  if (typeof value === `number`) {
    if (Object.is(value, -0)) return { number: `-0` }
    if (!Number.isFinite(value)) return { number: String(value) }
    return value
  }
  if (typeof value === `bigint`) return { bigint: String(value) }
  if (value instanceof Date) return { date: value.toISOString() }
  if (Array.isArray(value))
    // A hole reads as undefined; `map` would skip it.
    return { array: Array.from(value, (entry) => describe(entry)) }
  if (value !== null && typeof value === `object`)
    return {
      object: Object.entries(value as Record<string, unknown>).map(
        ([key, entry]) => [key, describe(entry)],
      ),
    }
  return value
}

/**
 * The shape production gives, or the error it throws: a shape function that
 * throws is judged against storage's row like any other wrong shape.
 */
function shapeOf(row: unknown): unknown {
  try {
    return describe(persistedRowShape(row))
  } catch (error) {
    return { threw: error instanceof Error ? error.name : String(error) }
  }
}

// Leaves the codec treats differently from plain JSON.
const leaf = fc.oneof(
  fc.integer(),
  fc.double(),
  fc.constantFrom(-0, Number.NaN, Infinity, -Infinity),
  fc.string({ maxLength: 4 }),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
  fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }),
  fc.date({ noInvalidDate: true }),
)
const { value } = fc.letrec<{ value: unknown }>((tie) => ({
  value: fc.oneof(
    { depthSize: `small`, maxDepth: 3 },
    leaf,
    fc.array(tie(`value`), { maxLength: 3 }),
    fc.dictionary(
      fc.oneof(fc.string({ maxLength: 3 }), fc.constant(PERSISTED_TYPE_TAG)),
      tie(`value`),
      { maxKeys: 3 },
    ),
  ),
}))
const history: fc.Arbitrary<ShapeHistory> = fc.record({
  rows: fc.uniqueArray(
    fc.record({ id: fc.string({ minLength: 1, maxLength: 4 }), value }),
    { minLength: 1, maxLength: 3, selector: (row) => row.id },
  ),
})

const states = [
  `undefined array slot`,
  `negative zero`,
  `undefined field`,
  `marker field`,
  `bigint`,
] as const
const reaches: Record<(typeof states)[number], (value: unknown) => boolean> = {
  'undefined array slot': (entry) =>
    Array.isArray(entry) &&
    Array.from(entry).some((slot) => slot === undefined),
  'negative zero': (entry) => Object.is(entry, -0),
  'undefined field': (entry) =>
    entry !== null &&
    typeof entry === `object` &&
    !Array.isArray(entry) &&
    Object.values(entry).some((field) => field === undefined),
  'marker field': (entry) =>
    entry !== null &&
    typeof entry === `object` &&
    typeof (entry as Record<string, unknown>)[PERSISTED_TYPE_TAG] === `string`,
  bigint: (entry) => typeof entry === `bigint`,
}
function walk(entry: unknown, visit: (entry: unknown) => void): void {
  visit(entry)
  if (Array.isArray(entry))
    for (const slot of Array.from(entry)) walk(slot, visit)
  else if (
    entry !== null &&
    typeof entry === `object` &&
    !(entry instanceof Date)
  )
    for (const field of Object.values(entry)) walk(field, visit)
}
const reachedStates = (plan: ShapeHistory) =>
  states.filter((state) =>
    plan.rows.some(({ value: row }) => {
      let found = false
      walk(row, (entry) => {
        found ||= reaches[state](entry)
      })
      return found
    }),
  )

/** Within the id arbitrary's length bound. */
const constructedId = `k0`
const constructed: Record<(typeof states)[number], unknown> = {
  'undefined array slot': [undefined, 1],
  'negative zero': -0,
  'undefined field': { a: undefined, b: 1 },
  'marker field': { [PERSISTED_TYPE_TAG]: `date`, b: 1 },
  bigint: 2n ** 62n,
}

oracleProperty({
  id: `sqlite-resume.persisted-row-shape`,
  law: {
    statement: `For every generated row, persistedRowShape(row) equals the row that native SQLite storage returns after the same row is written and read.`,
    authority: `persistedRowShape's documentation ("the shape storage gives a row: the codec round trip that a write and a later read apply") and its use by the persisted wrapper's reconciliation reload to show "its rows as storage holds them without rereading them" (reload law (e)).`,
    limits: `Native node:sqlite; no Temporal values or invalid dates; JSON-like rows to depth three with undefined, negative zero, non-finite numbers, dates, bigints and the codec's marker field.`,
  },
  owns: [`src/sqlite-core-adapter.ts#persistedRowShape`],
  histories: {
    arbitrary: history,
    fixedSeeds: [50082],
    runs: 100,
    states: [...states],
    constructed: states.map((state) => ({
      name: state,
      enters: [state],
      // A constant the arbitrary generates: one row holding the state's value.
      build: (): ShapeHistory => ({
        rows: [{ id: constructedId, value: constructed[state] }],
      }),
    })),
  },
  model: () => undefined,
  driver: async (plan, observe) => {
    const database = new DatabaseSync(`:memory:`)
    const result =
      await retainOracleCleanupObservation<ShapeResult>(async () => {
        const adapter = new SQLiteCorePersistenceAdapter({
          driver: createDriver(database),
        })
        const target = { kind: `eager` as const, collectionId: `row-shape` }
        await adapter.applyCommittedTx(target, {
          txId: `shape`,
          term: 1,
          seq: 1,
          rowVersion: 1,
          truncate: true,
          mutations: plan.rows.map((row) => ({
            type: `insert` as const,
            key: row.id,
            value: row as Record<string, unknown>,
          })),
        })
        const snapshot = await adapter.loadResumeSnapshot(target)
        return {
          stored: Object.fromEntries(
            snapshot.rows.map(({ key, value: stored }) => [
              String(key),
              describe(stored),
            ]),
          ),
          shaped: Object.fromEntries(
            plan.rows.map((row) => [row.id, shapeOf(row)]),
          ),
        }
      }, [() => database.close()])
    observe(checkpoint, result)
  },
  check: (plan, trace) => {
    const result = trace.find((point) => point.checkpoint === checkpoint)
      ?.value as ShapeResult | undefined
    if (!result) return violation(checkpoint, `missing observation`, law)
    for (const { id } of plan.rows) {
      const stored = JSON.stringify(result.stored[id])
      const shaped = JSON.stringify(result.shaped[id])
      if (stored !== shaped)
        return withReceivingDiagnostics(
          violation(
            checkpoint,
            `row ${JSON.stringify(id)}: storage gives ${stored}, persistedRowShape gives ${shaped}`,
            law,
          ),
          result.cleanupErrors ?? [],
        )
    }
    return withReceivingDiagnostics(pass, result.cleanupErrors ?? [])
  },
  reached: (plan) => reachedStates(plan),
  calibrations: [
    {
      name: `a shape that keeps a dropped undefined field is rejected`,
      history: { constructed: `undefined field` },
      law,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) => {
          const result = point.value as ShapeResult
          return {
            ...point,
            value: {
              ...result,
              shaped: {
                ...result.shaped,
                [constructedId]: describe({
                  id: constructedId,
                  value: { a: undefined, b: 1 },
                }),
              },
            },
          }
        }),
    },
  ],
})
