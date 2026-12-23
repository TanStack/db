/**
 * # Does flat-row change tracking report what the draft proxy reports?
 *
 * This oracle owns the change set that `collection.update` records for a flat
 * row: the shallow-copy tracker reports exactly what the draft proxy reports,
 * checked on the change set each tracker returns for the same callback. It owns
 * `withFlatChangeTracking`, `withChangeTracking`, and `withArrayChangeTracking`
 * in `src/proxy.ts`.
 *
 * ```ts
 * collection.update(key, (draft) => { draft.a = -0 })               // → changes { a: -0 }, when a was 0
 * collection.update(key, (draft) => { draft.a = NaN })              // → no change, when a was NaN
 * collection.update(key, (draft) => { delete draft.b })             // → changes { b: undefined }
 * collection.update(key, (draft) => { draft.a = 1; draft.a = 0 })   // → no change for a, when a was 0
 * collection.update(key, (draft) => { throw error })                // → throws that error and leaves the rows unchanged
 * ```
 *
 * Law and source: `collection.update` passes each row to the callback as a
 * draft and records the fields whose final value differs from the row, plus
 * deleted fields as `undefined` (`src/proxy.ts`). A row whose own fields are
 * all primitives or functions, with a plain or null prototype and no symbol
 * keys, is tracked with a shallow copy instead of a proxy. Both trackers must
 * report the same change set for every callback, and any other row must fall
 * back to the proxy.
 *
 * Why an example can miss the failure: a single assignment of a new value
 * passes any diff. The trackers can disagree only on equal-but-not-identical
 * values (`0` and `-0`, two `NaN`s), on a field set back to its original
 * value, on a field set to `undefined` versus deleted, on an added field, on
 * an assigned object that later changes outside the callback, and on the
 * shapes a shallow copy treats differently from a proxy: a frozen row, a
 * non-enumerable field, a property defined in the callback, another row's
 * draft stored in a field, and a callback that throws.
 *
 * Model: `expectedChanges` folds every row's operations, in callback order,
 * over plain copies of the rows. It keeps enumerable fields whose final value
 * differs under `Object.is` from the row's own field, or, for the
 * object a non-enumerable field holds, by contents; plus deleted enumerable
 * fields. A copy holds no non-enumerable field, so reading one gives
 * `undefined`, deleting one does nothing, and writing one is a change unless
 * it writes the row's value. Defining a field acts as assigning it: an
 * enumerable accessor reports the value it reads. A stored draft is the model's copy, read
 * when the callback returns. It does not import either tracker. When the
 * callback throws, or a plain object rejects one of its operations, both
 * trackers must throw the same error and leave the rows unchanged.
 *
 * History grammar: one to three rows with fields `a`, `b`, and `c` drawn from
 * `0`, `-0`, `1`, `NaN`, `''`, `'x'`, `true`, `false`, `null`, `undefined`, a
 * function, or missing, with a plain or null prototype, optionally frozen,
 * and optionally with a non-enumerable field `h` holding a domain value or an
 * object. Each
 * row gets up to six operations: assign a field (`a` to `d`, or `h`) a value
 * from that domain or a fresh object, assign `d` `undefined`, set a field
 * back to its original value, delete a field, read it, define it with
 * `Object.defineProperty` as an enumerable or non-enumerable data or accessor
 * property,
 * or store a row's draft in it. A weighted run changes a field, adds `d` as
 * `undefined`, and reverts the field; others write and delete `h`, write an
 * equal object over an object `h`, or define a getter and assign it its own value; and one writes the
 * opposite-signed zero over each zero field. Histories call the tracker with an
 * array or with a single row, and may throw after any operation.
 *
 * Production driver: `withFlatChangeTracking` and the proxy trackers
 * `withArrayChangeTracking` and `withChangeTracking` run the same operations.
 *
 * Refinement check: the flat result, the proxy result, and the model are
 * strictly equal, including present `undefined` fields, zero signs, and the
 * cycles a stored draft creates, except that prototypes are ignored:
 * collection equality does not distinguish them. `-0` and `0` are distinct
 * row values (maintainer decision, 2026-10-29), so writing one over the
 * other is a change, as `NaN` over `NaN` is not. Mutating an assigned object
 * after the callback leaves both results unchanged.
 *
 * Calibration: a flat diff with `!==` reports unchanged `NaN` fields, one
 * that also accepts `===` drops `-0` written over `0` (the behavior before
 * the 2026-10-29 decision, in both trackers), one that skips deletions
 * loses removed fields, one that ignores whether the row owns a field drops
 * added `undefined` fields, and one that edits rows in place breaks the throw
 * and stored-draft histories; each fails a fixed history and the fixed
 * campaign. The proxy used to treat a field added with `undefined` as
 * reverted when another field went back to its original value, and dropped
 * the added field; the fixed history and both campaigns fail without the
 * fix, because the grammar weights that run.
 *
 * Known omissions: nested objects, arrays, Dates, Maps, Sets, class
 * instances, and symbol keys are outside this owner; the proxy oracles and
 * contracts own them, and this file checks only that they fall back.
 */
import { fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'
import {
  withArrayChangeTracking,
  withChangeTracking,
  withFlatChangeTracking,
} from '../src/proxy.js'
import { oracleProperty } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rethrowOracleFailure,
} from './oracle-assertion-adapter.js'
import {
  FRESH_OBJECT,
  MISSING,
  buildRow,
  domainValue,
  fields,
  plainRow,
} from './flat-change-tracking-fixture.js'
import type { Row, RowShape } from './flat-change-tracking-fixture.js'

const property = `flat-change-tracking.equivalence`

const fn = () => 1
const values: ReadonlyArray<unknown> = [
  0,
  -0,
  1,
  Number.NaN,
  ``,
  `x`,
  true,
  false,
  null,
  undefined,
  fn,
]
type Operation =
  | { kind: `set`; field: string; value: unknown }
  | { kind: `revert`; field: string }
  | { kind: `delete`; field: string }
  | { kind: `read`; field: string }
  | { kind: `define`; field: string; value: unknown; enumerable: boolean }
  | {
      kind: `define-getter`
      field: string
      value: unknown
      enumerable: boolean
    }
  | { kind: `store-draft`; field: string; row: number }
  // Writes the opposite-signed zero over every field the row holds as a zero.
  | { kind: `flip-zeros` }
type History = {
  rows: Array<RowShape>
  operations: Array<Array<Operation>>
  single: boolean
  // The callback throws after this many operations, counted across rows.
  throwAfter: number | undefined
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

// The same value: `NaN` is itself, and `-0` is not `0` (maintainer
// decision, 2026-10-29: they are distinct row values).
function sameValue(a: unknown, b: unknown): boolean {
  return Object.is(a, b)
}

// Only a non-enumerable field holds an object, always `{ nested: 1 }`; an
// equal object written over it is not a change.
function sameContents(a: unknown, b: unknown): boolean {
  if (sameValue(a, b)) return true
  if (
    a === null ||
    b === null ||
    typeof a !== `object` ||
    typeof b !== `object`
  )
    return false
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b, key) && sameValue((a as Row)[key], (b as Row)[key]),
    )
  )
}

function expectedChanges(
  originals: Array<Row>,
  operations: Array<Array<Operation>>,
): Array<Row> {
  const drafts: Array<Row> = originals.map((original) => ({ ...original }))
  drafts.forEach((draft, index) => {
    for (const operation of operations[index]!) {
      applyOperation(draft, originals[index]!, operation, drafts)
    }
  })
  return drafts.map((draft, index) => {
    const original = originals[index]!
    const changes: Row = {}
    for (const key of Object.keys(draft)) {
      if (
        !Object.hasOwn(original, key) ||
        !sameContents(draft[key], original[key])
      ) {
        changes[key] = draft[key]
      }
    }
    for (const key of Object.keys(original)) {
      if (!Object.hasOwn(draft, key)) changes[key] = undefined
    }
    return changes
  })
}

// Shared by the model and the driver; `drafts` are the callback's drafts.
function applyOperation(
  draft: Row,
  original: Row,
  operation: Operation,
  drafts: Array<Row>,
  assigned?: Array<object>,
) {
  switch (operation.kind) {
    case `set`: {
      const value = domainValue(operation.value)
      draft[operation.field] = value
      if (value && typeof value === `object`) assigned?.push(value)
      break
    }
    case `define`:
      Object.defineProperty(draft, operation.field, {
        value: domainValue(operation.value),
        enumerable: operation.enumerable,
        writable: true,
        configurable: true,
      })
      break
    case `define-getter`: {
      const value = domainValue(operation.value)
      Object.defineProperty(draft, operation.field, {
        get: () => value,
        enumerable: operation.enumerable,
        configurable: true,
      })
      break
    }
    case `flip-zeros`:
      for (const key of Object.keys(original)) {
        if (original[key] === 0) {
          draft[key] = Object.is(original[key], 0) ? -0 : 0
        }
      }
      break
    case `store-draft`:
      draft[operation.field] = drafts[operation.row % drafts.length]
      break
    case `revert`:
      if (Object.hasOwn(original, operation.field)) {
        draft[operation.field] = original[operation.field]
      }
      break
    case `delete`:
      delete draft[operation.field]
      break
    case `read`:
      void draft[operation.field]
      break
  }
}

// Collection equality does not distinguish prototypes. A stored draft can
// make a change set cyclic, so the copy keeps cycles.
function normalize(value: unknown, copies = new Map<object, Row>()): unknown {
  if (value === null || typeof value !== `object`) return value
  const existing = copies.get(value)
  if (existing) return existing
  const copy: Row = {}
  copies.set(value, copy)
  for (const [key, field] of Object.entries(value)) {
    copy[key] = normalize(field, copies)
  }
  return copy
}

// Captures a row's own properties, including non-enumerable ones.
const rowState = (row: Row) => Object.getOwnPropertyDescriptors(row)

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------

const fieldArbitrary = fc.constantFrom(`a`, `b`, `c`, `d`, `h`)
const valueArbitrary = fc.constantFrom(...values, FRESH_OBJECT)
const operationArbitrary: fc.Arbitrary<Operation> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant(`set` as const),
      field: fieldArbitrary,
      value: valueArbitrary,
    }),
  },
  fc.constant<Operation>({ kind: `set`, field: `d`, value: undefined }),
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant(`revert` as const),
      field: fieldArbitrary,
    }),
  },
  fc.record({ kind: fc.constant(`delete` as const), field: fieldArbitrary }),
  fc.record({ kind: fc.constant(`read` as const), field: fieldArbitrary }),
  fc.record({
    kind: fc.constant(`define` as const),
    field: fieldArbitrary,
    value: valueArbitrary,
    enumerable: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant(`define-getter` as const),
    field: fieldArbitrary,
    value: valueArbitrary,
    enumerable: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant(`store-draft` as const),
    field: fieldArbitrary,
    row: fc.nat({ max: 2 }),
  }),
)
// An added `undefined` while another field changes and reverts is where the
// proxy once dropped the added field, so the grammar also emits that run.
const excursionArbitrary: fc.Arbitrary<Array<Operation>> = fc
  .tuple(fc.constantFrom(...fields), valueArbitrary)
  .map(([field, value]) => [
    { kind: `set`, field, value },
    { kind: `set`, field: `d`, value: undefined },
    { kind: `revert`, field },
  ])
// Runs that reach the descriptor laws, each of which a single operation
// rarely forms: a hidden field written then deleted, an equal object written
// over a hidden object field, and a getter-only field assigned its own value.
const descriptorRunArbitrary: fc.Arbitrary<Array<Operation>> = fc.oneof(
  valueArbitrary.map((value): Array<Operation> => [
    { kind: `set`, field: `h`, value },
    { kind: `delete`, field: `h` },
  ]),
  fc.constant<Array<Operation>>([
    { kind: `set`, field: `h`, value: FRESH_OBJECT },
  ]),
  fc
    .tuple(fc.constantFrom(...fields), valueArbitrary, fc.boolean())
    .map(([field, value, enumerable]): Array<Operation> => [
      { kind: `define-getter`, field, value, enumerable },
      { kind: `set`, field, value },
    ]),
)
const operationsArbitrary: fc.Arbitrary<Array<Operation>> = fc
  .array(
    fc.oneof(
      {
        weight: 4,
        arbitrary: operationArbitrary.map((operation) => [operation]),
      },
      excursionArbitrary,
      descriptorRunArbitrary,
      // A field drawn as a zero rarely gets the other zero by chance.
      fc.constant<Array<Operation>>([{ kind: `flip-zeros` }]),
    ),
    { maxLength: 5 },
  )
  .map((chunks) => chunks.flat().slice(0, maxOperations))
const maxOperations = 6

const rowArbitrary: fc.Arbitrary<RowShape> = fc.record({
  fields: fc.tuple(...fields.map(() => fc.constantFrom(...values, MISSING))),
  nullPrototype: fc.boolean(),
  frozen: fc.boolean(),
  hidden: fc.oneof(
    { weight: 2, arbitrary: fc.constant(MISSING) },
    fc.constant(FRESH_OBJECT),
    fc.constantFrom(...values),
  ),
})
const historyArbitrary: fc.Arbitrary<History> = fc
  .array(rowArbitrary, { minLength: 1, maxLength: 3 })
  .chain((rows) =>
    fc.record({
      rows: fc.constant(rows),
      operations: fc.tuple(...rows.map(() => operationsArbitrary)),
      single: rows.length === 1 ? fc.boolean() : fc.constant(false),
      throwAfter: fc.oneof(
        { weight: 5, arbitrary: fc.constant(undefined) },
        fc.nat({ max: maxOperations }),
      ),
    }),
  )

// Each witness checks a shape the trackers once disagreed on to the change
// set both must now report: defining a field acts as assigning it, and a
// non-enumerable field is not row data unless the callback writes it.
const pinnedHistories: ReadonlyArray<{ name: string; history: History }> = [
  {
    name: `a changed field defined back to its own value is not a change`,
    history: {
      rows: [plainRow([1, `x`, MISSING])],
      operations: [
        [
          { kind: `set`, field: `a`, value: 0 },
          { kind: `define`, field: `a`, value: 1, enumerable: true },
        ],
      ],
      single: true,
      throwAfter: undefined,
    },
  },
  {
    name: `assigning a getter-only field its own value throws`,
    history: {
      rows: [plainRow([1, MISSING, MISSING])],
      operations: [
        [
          { kind: `define-getter`, field: `a`, value: 2, enumerable: true },
          { kind: `set`, field: `a`, value: 2 },
        ],
      ],
      single: false,
      throwAfter: undefined,
    },
  },
  {
    name: `NaN written over NaN is not a change`,
    history: {
      rows: [plainRow([Number.NaN, 1, MISSING])],
      operations: [[{ kind: `set`, field: `a`, value: Number.NaN }]],
      single: false,
      throwAfter: undefined,
    },
  },
  {
    name: `-0 written over 0 is a change`,
    history: {
      rows: [plainRow([0, 1, MISSING])],
      operations: [[{ kind: `set`, field: `a`, value: -0 }]],
      single: true,
      throwAfter: undefined,
    },
  },
  {
    name: `a field added as undefined survives another field's revert`,
    history: {
      rows: [plainRow([`x`, 1, MISSING])],
      operations: [
        [
          { kind: `set`, field: `a`, value: `y` },
          { kind: `set`, field: `d`, value: undefined },
          { kind: `revert`, field: `a` },
        ],
      ],
      single: false,
      throwAfter: undefined,
    },
  },
  {
    name: `deleted, added, and reverted fields`,
    history: {
      rows: [plainRow([1, `x`, true], true)],
      operations: [
        [
          { kind: `delete`, field: `a` },
          { kind: `set`, field: `d`, value: undefined },
          { kind: `set`, field: `b`, value: `y` },
          { kind: `revert`, field: `b` },
        ],
      ],
      single: false,
      throwAfter: undefined,
    },
  },
  {
    name: `a frozen row with a hidden field is written, defined, and deleted`,
    history: {
      rows: [
        {
          fields: [1, 2, MISSING],
          nullPrototype: false,
          frozen: true,
          hidden: 5,
        },
      ],
      operations: [
        [
          { kind: `set`, field: `a`, value: 3 },
          { kind: `define`, field: `c`, value: `x`, enumerable: true },
          { kind: `define`, field: `d`, value: 1, enumerable: false },
          { kind: `set`, field: `h`, value: 6 },
          { kind: `delete`, field: `b` },
        ],
      ],
      single: true,
      throwAfter: undefined,
    },
  },
  {
    name: `rows store each other's drafts`,
    history: {
      rows: [plainRow([1, 2, MISSING]), plainRow([3, 4, MISSING])],
      operations: [
        [
          { kind: `store-draft`, field: `d`, row: 1 },
          { kind: `store-draft`, field: `c`, row: 0 },
        ],
        [
          { kind: `store-draft`, field: `d`, row: 0 },
          { kind: `delete`, field: `b` },
        ],
      ],
      single: false,
      throwAfter: undefined,
    },
  },
  {
    name: `the callback throws after writing`,
    history: {
      rows: [plainRow([1, 2, MISSING]), plainRow([3, 4, MISSING])],
      operations: [
        [
          { kind: `set`, field: `a`, value: 5 },
          { kind: `delete`, field: `b` },
        ],
        [{ kind: `set`, field: `d`, value: 1 }],
      ],
      single: false,
      throwAfter: 2,
    },
  },
]

// ---------------------------------------------------------------------------
// Production driver and refinement check
// ---------------------------------------------------------------------------

class CallbackError extends Error {}

function runHistory(history: History): void {
  const originals = history.rows.map(buildRow)
  const assigned: Array<object> = []
  // A revert reads the row the tracker was given.
  const run = (rows: Array<Row>) => (drafts: Array<Row> | Row) => {
    const list = Array.isArray(drafts) ? drafts : [drafts]
    let applied = 0
    list.forEach((draft, index) => {
      for (const operation of history.operations[index]!) {
        if (applied++ === history.throwAfter) throw new CallbackError()
        applyOperation(draft, rows[index]!, operation, list, assigned)
      }
    })
    if (applied === history.throwAfter) throw new CallbackError()
  }
  const flatRows = history.rows.map(buildRow)
  const proxyRows = history.rows.map(buildRow)
  const track = {
    flat: () =>
      withFlatChangeTracking(flatRows, run(flatRows), !history.single),
    proxy: () =>
      history.single
        ? [withChangeTracking(proxyRows[0]!, run(proxyRows))]
        : withArrayChangeTracking(proxyRows, run(proxyRows)),
  }
  // A plain object rejects some callbacks itself, such as assigning a field
  // the callback gave only a getter; the trackers must reject them too.
  let model: Array<Row> | undefined
  let modelRejects = false
  try {
    model = expectedChanges(originals, history.operations)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    modelRejects = true
  }
  const throws =
    modelRejects ||
    (history.throwAfter !== undefined &&
      history.throwAfter <= history.operations.flat().length)
  if (throws) {
    const errors = [track.flat, track.proxy].map((tracker) => {
      try {
        tracker()
      } catch (error) {
        return (error as Error).constructor
      }
      return undefined
    })
    oracleAssertion(`flat rethrows`, () =>
      expect(errors[0], `flat rethrows`).toBeOneOf([CallbackError, TypeError]),
    )
    oracleAssertion(`proxy throws the same error`, () =>
      expect(errors[1], `proxy throws the same error`).toBe(errors[0]),
    )
    for (const rows of [flatRows, proxyRows]) {
      oracleAssertion(`rows unchanged`, () =>
        expect(rows.map(rowState), `rows unchanged`).toStrictEqual(
          originals.map(rowState),
        ),
      )
    }
    return
  }
  const flat = track.flat()
  oracleAssertion(`flat rows take the flat path`, () =>
    expect(flat, `flat rows take the flat path`).toBeDefined(),
  )
  // The model completed this callback. A rejected draft has no patch
  // and must fail the comparison at the same checkpoint.
  let proxy: ReturnType<typeof track.proxy>
  try {
    proxy = track.proxy()
  } catch (error) {
    rethrowOracleFailure(error)
    return oracleAssertion(`proxy returns a patch`, () => {
      expect.fail(`Expected a patch, got ${String(error)}`)
    })
  }
  // The model retains the values at return. A later edit through the
  // caller's object must leave both patches at that same value.
  for (const value of assigned) Reflect.set(value, `nested`, 2)
  oracleAssertion(`flat vs model`, () =>
    expect(normalize(flat), `flat vs model`).toStrictEqual(normalize(model)),
  )
  oracleAssertion(`proxy vs model`, () =>
    expect(normalize(proxy), `proxy vs model`).toStrictEqual(normalize(model)),
  )
}

describe(`flat change tracking oracle`, () => {
  // The pinned histories are outside what the generated grammar can take
  // back, so one enumerated property replays them through the same helper.
  oracleProperty({
    id: `flat-change-tracking.pinned`,
    // Primitive writes cannot change a sibling through a nested alias.
    work: { ratio: 1 },
    law: {
      statement: `Flat and proxy trackers agree with the independent authored field-difference model, including signed zero, deletion, reversion, descriptor effects, stored drafts and callback rejection.`,
      authority: `src/proxy.ts draft/change-set contract and the 2026-10-29 signed-zero maintainer decision`,
      limits: `Named regressions that the generated flat-row grammar cannot take back; each is replayed through the same driver and comparison.`,
    },
    owns: [
      `src/proxy.ts#withFlatChangeTracking`,
      `src/proxy.ts#withChangeTracking`,
      `src/proxy.ts#withArrayChangeTracking`,
    ],
    histories: pinnedHistories.map(({ name }) => name),
    label: (name) => `matches the draft proxy when ${name}`,
    resolve: (name) => ({
      history: pinnedHistories.find((entry) => entry.name === name)!.history,
    }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `flat change tracking equivalence`,
        plan,
        observe,
        () => runHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: property,
    work: { ratio: 1 },
    law: {
      statement: `Flat and proxy trackers agree with the independent authored field-difference model, including signed zero, deletion, reversion, descriptor effects, stored drafts and callback rejection.`,
      authority: `src/proxy.ts draft/change-set contract and the 2026-10-29 signed-zero maintainer decision`,
      limits: `The existing bounded flat-row grammar; nested rich containers, class instances and symbol keys belong to the other proxy owners.`,
    },
    // What this oracle owns: the gap report judges the flat and proxy change trackers
    // (withFlatChangeTracking, withChangeTracking, withArrayChangeTracking) by this file's tests.
    owns: [
      `src/proxy.ts#withFlatChangeTracking`,
      `src/proxy.ts#withChangeTracking`,
      `src/proxy.ts#withArrayChangeTracking`,
    ],
    histories: {
      arbitrary: historyArbitrary,
      runs: 200,
      fixedSeeds: [44502101],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `flat change tracking equivalence`,
        plan,
        observe,
        () => runHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  // Store a self-linked draft before or after defining a field on the
  // receiving row. Neither order can add a copy between the two links.
  const cycle = fc.record({
    source: rowArbitrary,
    receiver: rowArbitrary,
    link: fieldArbitrary,
    enumerable: fc.boolean(),
    defineFirst: fc.boolean(),
  })
  oracleProperty({
    id: `flat-change-tracking.stored-cycle`,
    work: { ratio: 1 },
    law: {
      statement: `For every stored draft with a self link, both trackers preserve that cycle when another row stores the draft.`,
      authority: `The stored-draft and cycle rules of flat-change-tracking.equivalence above.`,
      limits: `Two flat rows, one link and one accessor on the receiving row. Both trackers return detached patches.`,
    },
    owns: [
      `src/proxy.ts#withFlatChangeTracking`,
      `src/proxy.ts#withArrayChangeTracking`,
    ],
    histories: {
      arbitrary: cycle,
      states: [`define before storing`, `define after storing`],
      constructed: [true, false].map((defineFirst) => {
        const name = defineFirst
          ? `define before storing`
          : `define after storing`
        return {
          name,
          enters: [name],
          build: (
            base: typeof cycle extends fc.Arbitrary<infer T> ? T : never,
          ) => ({
            ...base,
            defineFirst,
          }),
        }
      }),
      fixed: [
        {
          name: `a hidden getter precedes the stored cycle`,
          history: {
            source: plainRow([``, ``, Number.NaN], true),
            receiver: plainRow([-0, MISSING, MISSING]),
            link: `a`,
            enumerable: false,
            defineFirst: true,
          },
        },
      ],
      runs: 200,
      fixedSeeds: [44502101],
    },
    resolve: ({ source, receiver, link, enumerable, defineFirst }): History => {
      const define: Operation = {
        kind: `define-getter`,
        field: `a`,
        value: 0,
        enumerable,
      }
      const store: Operation = { kind: `store-draft`, field: `d`, row: 0 }
      const assign: Operation = { kind: `set`, field: `b`, value: FRESH_OBJECT }
      return {
        rows: [source, receiver],
        operations: [
          [{ kind: `store-draft`, field: link, row: 0 }],
          defineFirst ? [define, store, assign] : [store, define, assign],
        ],
        single: false,
        throwAfter: undefined,
      }
    },
    reached: ({ operations }) => [
      operations[1]![0]!.kind === `define-getter`
        ? `define before storing`
        : `define after storing`,
    ],
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `flat change tracking equivalence`,
        plan,
        observe,
        () => runHistory(plan),
      ),
    check: forwardAssertionJudgment,
  })
})
