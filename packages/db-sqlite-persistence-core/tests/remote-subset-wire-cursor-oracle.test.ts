// @vitest-environment node
/**
 * This oracle owns the coordinator wire's admission of a cursor: which own
 * properties of `options.cursor` let `toTransportedLoadSubsetOptions` and
 * `validateRemoteSubsetOptions` return, checked on each call's return or
 * throw. It owns `src/remote-subset-wire.ts#projectCursor`.
 *
 * ```ts
 * toTransportedLoadSubsetOptions({ cursor: { whereFrom, whereCurrent, lastKey: 2, boundary: new Date(5) } }) // → a request
 * toTransportedLoadSubsetOptions({ cursor: { whereFrom, whereCurrent, Boundary: 5 } }) // → throws RemoteSubsetWireValueError at options.cursor.Boundary
 * validateRemoteSubsetOptions({ cursor: { whereFrom, whereCurrent, limit: undefined } }) // → throws RemoteSubsetWireValueError at options.cursor.limit
 * validateRemoteSubsetOptions(Object.freeze({ cursor: Object.freeze({ whereFrom, whereCurrent, boundary: 2 }) })) // → returns
 * ```
 *
 * Why must a cursor whose stray property holds `undefined` throw, when the
 * projection could copy the four properties it knows and drop the rest? The
 * persisted wrapper validates a request and then reads it in this tab, as
 * the caller built it, or projects it for the tab that owns the demand. A
 * property that validation let through would reach this tab's adapter and be
 * dropped on the way to the other, so the two tabs would answer different
 * requests. The wire's domain is the cursor's own keys, not their values.
 *
 * Two parts decide the answer. The cursor domain is `whereFrom`,
 * `whereCurrent`, `lastKey` and `boundary`, the fields of
 * `RemoteSubsetWireCursor`. The stray is one own property outside it; its
 * name can be another request field, a near miss of a cursor field, or
 * neither, and its value can be undefined.
 *
 * The law: for every request whose cursor holds `whereFrom` and
 * `whereCurrent`, any of `lastKey` and `boundary`, and at most one stray,
 * frozen or not, both calls return when there is no stray and throw
 * `RemoteSubsetWireValueError` at `options.cursor.<stray>` when there is one.
 * `toTransportedLoadSubsetOptions` "projects one live subset request into the
 * exact coordinator wire domain", and validation keeps "the existing accepted
 * domain, exact rejection paths, and read-only input behavior". A wire that
 * drops a stray sends another request than the caller's; a validation that
 * writes to the caller's cursor throws on a frozen one.
 *
 * The model reads only the stray's name. The driver builds the request from
 * the history, freezes its plain containers when the history says so, and
 * records each call's outcome: returned, or the error's name and path. The
 * check compares both outcomes with the owed one.
 *
 * Limits: stray names are identifiers, so the path is `.name`, not the
 * bracketed form for other names; a symbol key, an accessor, a non-plain
 * cursor and invalid `lastKey` or `boundary` values are not generated. The
 * meaning that an admitted cursor keeps is the continuation and cursor-page
 * laws' in `sqlite-mixed-kind-order-oracle.test.ts`, which read the
 * projected and validated requests in the adapter.
 */
import { fc } from '@fast-check/vitest'
import { IR } from '@tanstack/db'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-config'
import {
  toTransportedLoadSubsetOptions,
  validateRemoteSubsetOptions,
} from '../src'
import type { LoadSubsetOptions } from '@tanstack/db'

// A stray's name: request fields, near misses of the cursor fields, and
// names that are neither.
const strayNames = [
  `where`,
  `limit`,
  `orderBy`,
  `offset`,
  `cursor`,
  `Boundary`,
  `lastkey`,
  `whereTo`,
  `extra`,
] as const
// A boundary's value: none, or a value of a kind that core sends.
const boundaries = [
  `none`,
  `undefined`,
  `null`,
  `number`,
  `string`,
  `bigint`,
  `Date`,
] as const

type History = {
  boundary: (typeof boundaries)[number]
  lastKey: `none` | `string` | `number`
  stray: (typeof strayNames)[number] | undefined
  strayValue: `undefined` | `number`
  // Whether the stray is the cursor's first own key, before `whereFrom`.
  strayFirst: boolean
  frozen: boolean
}

// The outcome each call owes.
type Outcome =
  { returned: true } | { rejected: `RemoteSubsetWireValueError`; path: string }

function model(history: History): Outcome {
  return history.stray === undefined
    ? { returned: true }
    : {
        rejected: `RemoteSubsetWireValueError`,
        path: `options.cursor.${history.stray}`,
      }
}

const boundaryValue = (boundary: History[`boundary`]): unknown =>
  boundary === `undefined`
    ? undefined
    : boundary === `null`
      ? null
      : boundary === `number`
        ? 2
        : boundary === `string`
          ? `2`
          : boundary === `bigint`
            ? 2n
            : new Date(2)

const heldIs = (held: boolean) =>
  new IR.Func(`eq`, [new IR.PropRef([`held`]), new IR.Value(held)])

// The request that a caller builds, with the cursor's own keys in the
// history's order.
function request(history: History): LoadSubsetOptions {
  const stray =
    history.stray === undefined
      ? {}
      : { [history.stray]: history.strayValue === `number` ? 5 : undefined }
  const cursor = {
    ...(history.strayFirst ? stray : {}),
    whereFrom: heldIs(false),
    whereCurrent: heldIs(true),
    ...(history.lastKey === `none`
      ? {}
      : { lastKey: history.lastKey === `string` ? `k` : 3 }),
    ...(history.boundary === `none`
      ? {}
      : { boundary: boundaryValue(history.boundary) }),
    ...(history.strayFirst ? {} : stray),
  }
  const orderBy: IR.OrderBy = [
    {
      expression: new IR.PropRef([`v`]),
      compareOptions: { direction: `asc`, nulls: `first` },
    },
  ]
  if (history.frozen) {
    Object.freeze(cursor)
    Object.freeze(orderBy[0]!.compareOptions)
    Object.freeze(orderBy[0])
    Object.freeze(orderBy)
  }
  const options = { orderBy, limit: 1, cursor } as LoadSubsetOptions
  return history.frozen ? Object.freeze(options) : options
}

function outcome(call: () => unknown): unknown {
  try {
    call()
    return { returned: true }
  } catch (error) {
    return error instanceof Error && `path` in error
      ? { rejected: error.name, path: error.path }
      : { rejected: error instanceof Error ? error.name : typeof error }
  }
}

// Both public calls, each on a fresh request. `change` is a calibration's
// change to the request before a call reads it.
function driver(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  change: (options: LoadSubsetOptions) => LoadSubsetOptions = (options) =>
    options,
): void {
  observe(
    `projected`,
    outcome(() => toTransportedLoadSubsetOptions(change(request(history)))),
  )
  observe(
    `validated`,
    outcome(() => validateRemoteSubsetOptions(change(request(history)))),
  )
}

const law = `cursor wire admission`

// Each call's outcome must be the owed one: a returned call for a stray, a
// rejection without one, another error, or another path breaks the law.
function check(
  _history: History,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: Outcome,
) {
  const seen = (checkpoint: string) =>
    trace.find((entry) => entry.checkpoint === checkpoint)?.value
  return (
    differs(`projected`, law, seen(`projected`), owed) ??
    differs(`validated`, law, seen(`validated`), owed) ??
    pass
  )
}

const states = {
  strayUndefined: `a stray whose value is undefined`,
  strayRequestField: `a stray named like a request field`,
  strayFirst: `a stray before whereFrom`,
  frozenBoundary: `a frozen request whose cursor carries a boundary and no stray`,
  admittedFull: `a cursor with lastKey and boundary and no stray`,
} as const

function reached(history: History): Array<string> {
  const requestFields: ReadonlyArray<string> = [
    `where`,
    `limit`,
    `orderBy`,
    `offset`,
    `cursor`,
  ]
  const { stray } = history
  const entered: Array<[boolean, string]> = [
    [
      stray !== undefined && history.strayValue === `undefined`,
      states.strayUndefined,
    ],
    [
      stray !== undefined && requestFields.includes(stray),
      states.strayRequestField,
    ],
    [stray !== undefined && history.strayFirst, states.strayFirst],
    [
      stray === undefined && history.frozen && history.boundary !== `none`,
      states.frozenBoundary,
    ],
    [
      stray === undefined &&
        history.lastKey !== `none` &&
        history.boundary !== `none`,
      states.admittedFull,
    ],
  ]
  return entered.flatMap(([condition, state]) => (condition ? [state] : []))
}

const arbitraryHistory: fc.Arbitrary<History> = fc.record({
  boundary: fc.constantFrom(...boundaries),
  lastKey: fc.constantFrom(
    `none` as const,
    `string` as const,
    `number` as const,
  ),
  stray: fc.option(fc.constantFrom(...strayNames), { nil: undefined }),
  strayValue: fc.constantFrom(`undefined` as const, `number` as const),
  strayFirst: fc.boolean(),
  frozen: fc.boolean(),
})

oracleProperty({
  id: `sqlite-persistence.cursor-wire-admission`,
  law: {
    statement: `For every request whose cursor is a plain object holding whereFrom and whereCurrent, any of lastKey and boundary (a boundary of any kind that core sends, undefined among them), and at most one other own property (the stray), with an identifier name and any value, before or after the others, frozen or not, toTransportedLoadSubsetOptions and validateRemoteSubsetOptions each return when the cursor has no stray, and each throw RemoteSubsetWireValueError whose path is options.cursor.<stray> when it has one.`,
    authority: `RemoteSubsetWireCursor in src/remote-subset-wire.ts is the cursor's wire domain (whereFrom, whereCurrent, lastKey, boundary), and toTransportedLoadSubsetOptions "projects one live subset request into the exact coordinator wire domain. Validation happens before callers choose a local-leader or transported path." The remote-subset validation law in docs/contributing/oracle-reviews/issue-2034-wire-validation-work.md: validation "retains the existing accepted domain, exact rejection paths, and read-only input behavior". CursorExpressions.boundary: core sets the boundary on every cursor it sends. LoadSubsetOptions: request data is immutable from submission onward, so a caller may freeze it.`,
    limits: `Stray names are identifiers; a symbol key, an accessor, a non-plain cursor, more than one stray and invalid lastKey or boundary values are not generated. The calls run in this process, with no coordinator. What an admitted cursor means after projection is judged by sqlite-persistence.mixed-kind-order and sqlite-persistence.cursor-continuation.`,
  },
  owns: [`src/remote-subset-wire.ts#projectCursor`],
  histories: {
    arbitrary: arbitraryHistory,
    runs: 100,
    fixedSeeds: [25500001],
    states: Object.values(states),
    constructed: [
      {
        name: `a stray Boundary holding undefined`,
        enters: [states.strayUndefined],
        build: (base): History => ({
          ...base,
          stray: `Boundary`,
          strayValue: `undefined`,
        }),
      },
      {
        name: `a stray limit before whereFrom`,
        enters: [states.strayRequestField, states.strayFirst],
        build: (base): History => ({
          ...base,
          stray: `limit`,
          strayFirst: true,
        }),
      },
      {
        name: `a frozen request whose cursor carries a Date boundary`,
        enters: [states.frozenBoundary],
        build: (base): History => ({
          ...base,
          stray: undefined,
          boundary: `Date`,
          frozen: true,
        }),
      },
      {
        name: `a cursor with a number lastKey and an undefined boundary`,
        enters: [states.admittedFull],
        build: (base): History => ({
          ...base,
          stray: undefined,
          lastKey: `number`,
          boundary: `undefined`,
        }),
      },
    ],
  },
  model,
  reached,
  driver: (history, observe) => driver(history, observe),
  check,
  calibrations: [
    {
      // A wire that keeps the fields it knows and drops the rest.
      name: `drops a stray`,
      law,
      history: { constructed: `a stray Boundary holding undefined` },
      driver: (history, observe) =>
        driver(history, observe, (options) => ({
          ...options,
          cursor: options.cursor && {
            whereFrom: options.cursor.whereFrom,
            whereCurrent: options.cursor.whereCurrent,
          },
        })),
    },
    {
      // A validation that writes its result back to the caller's cursor.
      name: `writes the boundary back to a frozen cursor`,
      law,
      history: {
        constructed: `a frozen request whose cursor carries a Date boundary`,
      },
      driver: (history, observe) =>
        driver(history, observe, (options) => {
          Object.assign(options.cursor!, { boundary: options.cursor!.boundary })
          return options
        }),
    },
    {
      name: `names the cursor instead of the stray`,
      law,
      history: { constructed: `a stray limit before whereFrom` },
      corrupt: (trace) =>
        trace.map((entry) => ({
          ...entry,
          value: {
            rejected: `RemoteSubsetWireValueError`,
            path: `options.cursor`,
          },
        })),
    },
  ],
})
