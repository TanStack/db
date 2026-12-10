/**
 * This oracle owns the input boundary of Angular's `injectLiveQuery`: where it
 * may be called, and which inputs it accepts. It owns
 * `src/index.ts#injectLiveQuery`.
 *
 * ```ts
 * injectLiveQuery(input)                        // → throws NG0203 naming injectLiveQuery(), outside an injection context
 * TestBed.runInInjectionContext(() => injectLiveQuery(input)).data() // → reads, for a Collection, query function or { query } config
 * TestBed.runInInjectionContext(() => injectLiveQuery(5)).data()     // → throws "Invalid options provided to injectLiveQuery"
 * ```
 *
 * Why can a missing guard go unnoticed? Outside an injection context the
 * hook's own `effect()` throws NG0203 as well, so a hook that dropped its
 * `assertInInjectionContext(injectLiveQuery)` still throws a code-203 error.
 * Only the error's subject changes: Angular's guard for an `inject*` function
 * names that function, and the caller learns which call was misplaced.
 *
 * Two parts decide the outcome. The context is whether the call runs inside an
 * Angular injection context. The input is a Collection, a query function, a
 * config whose `query` is a function (with or without `params`), or anything
 * else. The guard runs first, so outside a context every input throws NG0203
 * naming `injectLiveQuery()`. Inside one, a valid input reads without throwing,
 * enabled or disabled, and an invalid input throws "Invalid options provided to
 * injectLiveQuery" at its compile point, the first read of the result.
 *
 * - Injection context: for every input, a call outside an injection context
 *   throws an NG0203 error whose message names `injectLiveQuery()`.
 * - Invalid input: for every input that is neither a Collection, a query
 *   function, nor a config with a function `query`, the first read of the
 *   result inside an injection context throws "Invalid options provided to
 *   injectLiveQuery", and a valid input reads without throwing.
 *
 * Authority: decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09:
 * `injectLiveQuery` follows Angular's rule that an `inject*` function runs only
 * in an injection context (Angular's `assertInInjectionContext`), and it rejects
 * an input outside its typed forms for untyped callers, with that message.
 *
 * The model reads only the history: the context and the input kind. The
 * history grammar draws the context and an input from the valid forms (each
 * also with a query that returns `null`, which disables it) and from invalid
 * values (numbers, strings, booleans, null, undefined, arrays, objects
 * without a function `query`). The driver calls the real hook, outside or
 * inside `TestBed.runInInjectionContext`, reads `data()`, and records the
 * error's code and message or that it returned.
 *
 * Limits: one eager source Collection; no Suspense, DbClient or SSR; the
 * message is compared by the hook's own words, not its full text. The read
 * runs before any effect, so the rows are not compared here: the shared
 * result-shape oracle owns them.
 */
import { TestBed } from '@angular/core/testing'
import { createCollection } from '@tanstack/db'
import fc from 'fast-check'
import { mockSyncCollectionOptions } from '../../db/tests/utils'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import { injectLiveQuery } from '../src/index'
import type { Observation, Verdict } from '../../db/tests/oracle-property'

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------
//
// Valid inputs are the hook's typed forms. Invalid inputs are the values an
// untyped caller can pass instead; each is a plain value or a plain object, so
// the history stays data.

type ValidInput =
  | `collection`
  | `query function`
  | `config`
  | `params config`
  | `disabled query function`
  | `disabled params config`
type InvalidInput =
  | { kind: `number`; value: number }
  | { kind: `string`; value: string }
  | { kind: `boolean`; value: boolean }
  | { kind: `null` }
  | { kind: `undefined` }
  | { kind: `array` }
  | { kind: `object without query` }
  | { kind: `non-function query`; value: number }
type InputHistory = {
  inContext: boolean
  input: { valid: ValidInput } | { invalid: InvalidInput }
}

const invalidInput: fc.Arbitrary<InvalidInput> = fc.oneof(
  fc.record({ kind: fc.constant(`number` as const), value: fc.integer() }),
  fc.record({ kind: fc.constant(`string` as const), value: fc.string() }),
  fc.record({ kind: fc.constant(`boolean` as const), value: fc.boolean() }),
  fc.record({ kind: fc.constant(`null` as const) }),
  fc.record({ kind: fc.constant(`undefined` as const) }),
  fc.record({ kind: fc.constant(`array` as const) }),
  fc.record({ kind: fc.constant(`object without query` as const) }),
  fc.record({
    kind: fc.constant(`non-function query` as const),
    value: fc.integer(),
  }),
)
const inputHistory: fc.Arbitrary<InputHistory> = fc.record({
  inContext: fc.boolean(),
  input: fc.oneof(
    fc.record({
      valid: fc.constantFrom<ValidInput>(
        `collection`,
        `query function`,
        `config`,
        `params config`,
        `disabled query function`,
        `disabled params config`,
      ),
    }),
    fc.record({ invalid: invalidInput }),
  ),
})

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// The guard runs before the input is read, so the context decides first. Inside
// a context, only the input's shape decides; the source rows do not matter.

type Outcome =
  | { at: `call`; code: -203; names: `injectLiveQuery()` }
  | { at: `read`; message: `Invalid options provided to injectLiveQuery` }
  | { at: `none` }

function inputModel(history: InputHistory): Outcome {
  if (!history.inContext)
    return { at: `call`, code: -203, names: `injectLiveQuery()` }
  if (`invalid` in history.input)
    return {
      at: `read`,
      message: `Invalid options provided to injectLiveQuery`,
    }
  return { at: `none` }
}

const states = [
  `outside an injection context`,
  `valid input in context`,
  `invalid primitive in context`,
  `invalid object in context`,
] as const

function inputStates(history: InputHistory): Array<(typeof states)[number]> {
  if (!history.inContext) return [`outside an injection context`]
  if (`valid` in history.input) return [`valid input in context`]
  const { kind } = history.input.invalid
  return kind === `array` ||
    kind === `object without query` ||
    kind === `non-function query`
    ? [`invalid object in context`]
    : [`invalid primitive in context`]
}

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------
//
// The driver builds the input from the history, calls the real hook, reads
// `data()` when the call returns, and records where it threw and what. It
// records the error's `code` (Angular's RuntimeError) and whether its message
// names `injectLiveQuery()`, and an invalid-input message in full.

let sourceSequence = 0
// A valid input brings a source Collection, which the driver releases after
// the history; an invalid input brings none.
function inputOf(history: InputHistory): {
  input: unknown
  source?: { cleanup: (options: { dependents: boolean }) => Promise<void> }
} {
  if (`invalid` in history.input) {
    const invalid = history.input.invalid
    switch (invalid.kind) {
      case `number`:
      case `string`:
      case `boolean`:
        return { input: invalid.value }
      case `null`:
        return { input: null }
      case `undefined`:
        return { input: undefined }
      case `array`:
        return { input: [] }
      case `object without query`:
        return { input: { gcTime: 1 } }
      case `non-function query`:
        return { input: { query: invalid.value } }
    }
  }
  const source = createCollection(
    mockSyncCollectionOptions<{ id: string }>({
      id: `inject-input-oracle-${sourceSequence++}`,
      getKey: (row) => row.id,
      initialData: [{ id: `a` }],
    }),
  )
  const query = (q: any) => q.from({ row: source })
  const inputs = {
    collection: source,
    'query function': query,
    config: { query },
    'params config': { params: () => ({}), query: ({ q }: any) => query(q) },
    'disabled query function': () => null,
    'disabled params config': { params: () => ({}), query: () => null },
  }
  return { input: inputs[history.input.valid], source }
}

function describeError(at: `call` | `read`, error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return {
    at,
    code: (error as { code?: unknown } | null)?.code ?? null,
    namesHook: message.includes(`injectLiveQuery()`),
    message: message.split(`\n`)[0]!,
  }
}

// The outcome is recorded before cleanup, so a cleanup failure cannot replace
// it: resetting the module destroys the hook's injector, and the source is
// then released with any live query that still reads it.
async function inputDriver(
  history: InputHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  TestBed.resetTestingModule()
  const { input, source } = inputOf(history)
  try {
    observe(`outcome`, outcomeOf(history, input))
  } finally {
    TestBed.resetTestingModule()
    await source?.cleanup({ dependents: true })
  }
}

function outcomeOf(history: InputHistory, input: unknown) {
  const call = () => (injectLiveQuery as (value: unknown) => any)(input)
  let result: any
  try {
    result = history.inContext ? TestBed.runInInjectionContext(call) : call()
  } catch (error) {
    return describeError(`call`, error)
  }
  try {
    TestBed.runInInjectionContext(() => result.data())
  } catch (error) {
    return describeError(`read`, error)
  }
  return { at: `none` }
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------
//
// Each law compares the recorded outcome with the model's, in the fields its
// law owes: the injection-context law the code and subject, the invalid-input
// law the read error's message or its absence.

const recordedOutcome = (trace: ReadonlyArray<Observation>) =>
  trace.find((entry) => entry.checkpoint === `outcome`)?.value as
    | { at: string; code?: unknown; namesHook?: boolean; message?: string }
    | undefined

function checkInjectionContext(
  history: InputHistory,
  trace: ReadonlyArray<Observation>,
  expected: Outcome,
): Verdict {
  const law = `injection context`
  if (history.inContext) return pass
  const seen = recordedOutcome(trace)
  return (
    differs(
      `outcome`,
      law,
      seen && { at: seen.at, code: seen.code, namesHook: seen.namesHook },
      { at: expected.at, code: -203, namesHook: true },
      `outside an injection context the hook did not throw NG0203 naming injectLiveQuery()`,
    ) ?? pass
  )
}

function checkInvalidInput(
  history: InputHistory,
  trace: ReadonlyArray<Observation>,
  expected: Outcome,
): Verdict {
  const law = `invalid input`
  if (!history.inContext) return pass
  const seen = recordedOutcome(trace)
  return (
    differs(
      `outcome`,
      law,
      seen &&
        (seen.at === `read`
          ? { at: seen.at, message: seen.message }
          : { at: seen.at }),
      expected,
      `the hook's answer to this input differs from the model`,
    ) ?? pass
  )
}

// ---------------------------------------------------------------------------
// Reach, calibrations, and registration
// ---------------------------------------------------------------------------
//
// Four constructed histories enter the four states in every campaign, each
// keeping the generated input where the state allows it.

const validIn = (generated: InputHistory): ValidInput =>
  `valid` in generated.input ? generated.input.valid : `params config`
const objectKinds = [`array`, `object without query`, `non-function query`]
const invalidObjectIn = (generated: InputHistory): InvalidInput =>
  `invalid` in generated.input &&
  objectKinds.includes(generated.input.invalid.kind)
    ? generated.input.invalid
    : { kind: `object without query` }

const inputHistories = {
  arbitrary: inputHistory,
  states,
  runs: 40,
  fixedSeeds: [2541],
  constructed: [
    {
      name: `a generated input outside an injection context`,
      enters: [`outside an injection context`] as Array<
        (typeof states)[number]
      >,
      build: (generated: InputHistory): InputHistory => ({
        ...generated,
        inContext: false,
      }),
    },
    {
      name: `a generated valid input in context`,
      enters: [`valid input in context`] as Array<(typeof states)[number]>,
      build: (generated: InputHistory): InputHistory => ({
        inContext: true,
        input: { valid: validIn(generated) },
      }),
    },
    {
      name: `a number in context`,
      enters: [`invalid primitive in context`] as Array<
        (typeof states)[number]
      >,
      build: (generated: InputHistory): InputHistory => ({
        inContext: true,
        input: {
          invalid: {
            kind: `number`,
            value:
              `invalid` in generated.input &&
              generated.input.invalid.kind === `number`
                ? generated.input.invalid.value
                : 5,
          },
        },
      }),
    },
    {
      name: `a generated invalid object in context`,
      enters: [`invalid object in context`] as Array<(typeof states)[number]>,
      build: (generated: InputHistory): InputHistory => ({
        inContext: true,
        input: { invalid: invalidObjectIn(generated) },
      }),
    },
  ],
}

const corruptOutcome =
  (edit: (value: any) => unknown) => (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) =>
      entry.checkpoint === `outcome`
        ? { ...entry, value: edit(structuredClone(entry.value)) }
        : entry,
    )

oracleProperty({
  id: `angular.inject-input.injection-context`,
  owns: [`src/index.ts#injectLiveQuery`],
  law: {
    statement: `For every input, injectLiveQuery called outside an Angular injection context throws an NG0203 error whose message names injectLiveQuery().`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: injectLiveQuery follows Angular's rule that an inject* function runs only in an injection context (assertInInjectionContext).`,
    limits: `One eager source Collection; no Suspense, DbClient or SSR. The message is checked for the hook's name, not its full text.`,
  },
  histories: inputHistories,
  model: inputModel,
  reached: (history) => inputStates(history),
  driver: inputDriver,
  check: checkInjectionContext,
  calibrations: [
    {
      name: `the hook's effect() throws NG0203 instead of its guard`,
      law: `injection context`,
      history: {
        constructed: `a generated input outside an injection context`,
      },
      corrupt: corruptOutcome((seen) => ({ ...seen, namesHook: false })),
    },
  ],
})

oracleProperty({
  id: `angular.inject-input.invalid-input`,
  owns: [`src/index.ts#injectLiveQuery`],
  law: {
    statement: `Inside an injection context, an input that is neither a Collection, a query function, nor a config with a function query throws "Invalid options provided to injectLiveQuery" at the first read of its result, and a valid input reads without throwing.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: injectLiveQuery rejects an input outside its typed forms for untyped callers, with that message.`,
    limits: `One eager source Collection; no Suspense, DbClient or SSR. The invalid values are numbers, strings, booleans, null, undefined, an empty array, and objects without a function query.`,
  },
  histories: inputHistories,
  model: inputModel,
  reached: (history) => inputStates(history),
  driver: inputDriver,
  check: checkInvalidInput,
  calibrations: [
    {
      name: `an invalid object is compiled instead of rejected`,
      law: `invalid input`,
      history: { constructed: `a generated invalid object in context` },
      corrupt: corruptOutcome(() => ({ at: `none` })),
    },
    {
      name: `a valid input is rejected`,
      law: `invalid input`,
      history: { constructed: `a generated valid input in context` },
      corrupt: corruptOutcome(() => ({
        at: `read`,
        message: `Invalid options provided to injectLiveQuery`,
      })),
    },
  ],
})
