/**
 * This oracle owns the Collection and rows that `useLiveQuery` returns after a
 * rerender whose query or `queryKey` captures a fresh instance of a class with
 * `toJSON()`.
 *
 * ```ts
 * useLiveQuery((q) => q.from({ row }).where(({ row }) => eq(row.ref, new RecordId(`a`)))) // → the same Collection on each rerender
 * // The next render captures new RecordId(`b`):
 * useLiveQuery((q) => q.from({ row }).where(({ row }) => eq(row.ref, new RecordId(`b`)))) // → a new Collection with the rows of `b`
 * ```
 *
 * Law and source: a class instance that defines `toJSON()` and is not a
 * built-in value is a value. Query identity, `eq` and range predicates read
 * its serialized value, never the instance or `valueOf()`. So a component
 * that builds a fresh, equal instance on every render keeps one live query,
 * and a capture whose serialization changes gives a new live query with its
 * own rows. A `queryKey` that holds a record reference is keyed the same way. An
 * array capture whose later element is a plain object ties from that element
 * on, so a shared object and a distinct one of the same shape are one query
 * with one result. Authority: issue #2459, the "Value classes" section of
 * `docs/guides/live-queries.md`, and the core owner
 * `serialized-value.query-equality` in
 * `packages/db/tests/query/serialized-value-equality-oracle.property.test.ts`,
 * whose query identity and range observations this receiver carries across
 * React rerenders.
 *
 * Model: each render names its capture by a table-free spelling `v` (one of
 * `a`, `b`, `c`), an unrelated `valueOf()` rank and, for an array capture,
 * whether its object element is the row's own object. The model never builds
 * a query. A render keeps the previous render's Collection exactly when its
 * `v` equals the previous render's; rank and object element never matter. Its
 * rows are those whose stored spelling is equal to `v` (`eq`), after it
 * (`gt`), or not before it (array `gte`), compared as text.
 *
 * History grammar: one query form (`eq` over a record reference, `gt` over a
 * ranked bound, or `gte` over a `[bound, object]` array), derived or explicit
 * `queryKey` identity, and two to five renders. Every render builds fresh
 * instances, so no match or kept identity can come from reference equality.
 * Each stored row's rank disagrees with its spelling's order, so a range that
 * read `valueOf()` would answer differently.
 *
 * Production driver: `renderHook(useLiveQuery)` over a local-only Collection,
 * rerendered with each render's props. The Collection identity is read
 * straight after the rerender, before anything yields; the rows are read after
 * an `act` flush.
 *
 * Refinement check: each render's kept identity and sorted row IDs equal the
 * model's. Limits: one ordinary hook, eager local-only sources and finite
 * synchronous rerenders; no Suspense, provider, on-demand source or SSR claim.
 * The hook compares an explicit `queryKey` structurally, so a key holds a
 * record reference, whose enumerable fields spell its serialized value; a
 * keyed value class with other enumerable state is outside the claim.
 */
import { act, renderHook } from '@testing-library/react'
import { fc } from '@fast-check/vitest'
import {
  createCollection,
  eq,
  gt,
  gte,
  localOnlyCollectionOptions,
} from '@tanstack/db'
import { useLiveQuery } from '../src/useLiveQuery'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-config'
import { flushPromises } from '../../db/tests/utils'
import type { Observation, Verdict } from '../../db/tests/oracle-config'

type Spelling = `a` | `b` | `c`
type Form = `eq` | `gt` | `array-gte`
type Render = { v: Spelling; rank: number; shared: boolean }
type History = { form: Form; keyed: boolean; renders: Array<Render> }
type Seen = { kept: boolean; rows: Array<string> }

const states = [
  // A rerender built a distinct instance with an equal serialization.
  `equal-capture-kept`,
  // A rerender changed the serialization.
  `changed-capture-followed`,
  // A render's rank put a stored row on the other side of the bound.
  `rank-disagrees`,
  // An explicit queryKey held a record reference.
  `keyed-value-class`,
  // An array capture swapped its shared object for an equal distinct one.
  `object-element-swapped`,
] as const

/** A record reference shaped like the `surrealdb` SDK's `RecordId`. */
class RecordRef {
  constructor(
    readonly table: string,
    readonly id: string,
  ) {}
  toJSON(): string {
    return `${this.table}:${this.id}`
  }
}

/** A value class whose `valueOf()` disagrees with its serialization. */
class Bound {
  constructor(
    readonly json: string,
    readonly rank: number,
  ) {}
  toJSON(): string {
    return this.json
  }
  valueOf(): number {
    return this.rank
  }
}

// Stored rows: their ranks run against their spellings.
const stored = [
  { id: `ra`, v: `a`, rank: 7 },
  { id: `rc`, v: `c`, rank: 2 },
] as const

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

function model(history: History): Array<Seen> {
  return history.renders.map((render, index) => ({
    kept: index > 0 && history.renders[index - 1]!.v === render.v,
    rows: stored
      .filter(({ v }) =>
        history.form === `eq`
          ? v === render.v
          : history.form === `gt`
            ? v > render.v
            : v >= render.v,
      )
      .map(({ id }) => id),
  }))
}

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------

const render = fc.record({
  v: fc.constantFrom<Spelling>(`a`, `b`, `c`),
  rank: fc.integer({ min: 0, max: 9 }),
  shared: fc.boolean(),
})
const historyArbitrary: fc.Arbitrary<History> = fc.record({
  form: fc.constantFrom<Form>(`eq`, `gt`, `array-gte`),
  keyed: fc.boolean(),
  renders: fc.array(render, { minLength: 2, maxLength: 5 }),
})

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------

type Row = {
  id: string
  ref: RecordRef
  bound: Bound
  pair: [Bound, { shape: number }]
}
let collections = 0

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const shape = { shape: 1 }
  const rows = createCollection(
    localOnlyCollectionOptions({
      id: `value-class-query-identity-${collections++}`,
      getKey: (row: Row) => row.id,
      initialData: stored.map(({ id, v, rank }) => ({
        id,
        ref: new RecordRef(`user`, v),
        bound: new Bound(v, rank),
        pair: [new Bound(v, rank), shape] as [Bound, { shape: number }],
      })),
    }),
  )
  // Each render builds its captures afresh.
  const capture = (props: Render) =>
    history.form === `eq`
      ? new RecordRef(`user`, props.v)
      : history.form === `gt`
        ? new Bound(props.v, props.rank)
        : [new Bound(props.v, props.rank), props.shared ? shape : { shape: 1 }]
  const hook = renderHook(
    (props: Render) =>
      useLiveQuery({
        // The key holds a record reference, whose enumerable fields spell
        // its serialized value; the hook compares keys structurally.
        ...(history.keyed && {
          queryKey: [
            `value-class-rows`,
            history.form,
            new RecordRef(`user`, props.v),
          ],
        }),
        query: (q) =>
          q.from({ row: rows }).where(({ row }) => {
            const value = capture(props) as never
            return history.form === `eq`
              ? eq(row.ref, value)
              : history.form === `gt`
                ? gt(row.bound, value)
                : gte(row.pair as never, value)
          }),
      }),
    { initialProps: history.renders[0]! },
  )
  try {
    let previous = hook.result.current.collection
    for (const [index, props] of history.renders.entries()) {
      if (index > 0) hook.rerender(props)
      const current = hook.result.current.collection
      const kept = index > 0 && current === previous
      previous = current
      await act(async () => {
        await flushPromises()
      })
      observe(`render ${index}`, {
        kept,
        rows: hook.result.current.data.map((row) => row.id).sort(),
      } satisfies Seen)
      reachOf(history, index).forEach((state) => observe(`reach`, state))
    }
  } finally {
    // Earlier renders' live queries still read the source until garbage
    // collection, so only the hook is released.
    hook.unmount()
  }
}

function reachOf(history: History, index: number): Array<string> {
  const now = history.renders[index]!
  const before = history.renders[index - 1]
  const reached: Array<string> = []
  if (history.keyed) reached.push(`keyed-value-class`)
  if (before !== undefined)
    reached.push(
      before.v === now.v ? `equal-capture-kept` : `changed-capture-followed`,
    )
  if (
    history.form !== `eq` &&
    stored.some(({ v, rank }) => v > now.v !== rank > now.rank && v !== now.v)
  )
    reached.push(`rank-disagrees`)
  if (
    history.form === `array-gte` &&
    before !== undefined &&
    before.v === now.v &&
    before.shared !== now.shared
  )
    reached.push(`object-element-swapped`)
  return reached
}

// ---------------------------------------------------------------------------
// Refinement check
// ---------------------------------------------------------------------------

const LAW = `value-class query identity`

function check(
  _history: History,
  trace: ReadonlyArray<Observation>,
  expected: Array<Seen>,
): Verdict {
  for (const [index, seen] of expected.entries()) {
    const checkpoint = `render ${index}`
    const entry = trace.find((observed) => observed.checkpoint === checkpoint)
    if (JSON.stringify(entry?.value) !== JSON.stringify(seen))
      return violation(
        checkpoint,
        `the hook's identity or rows diverged from the model`,
        LAW,
        { actual: entry?.value, expected: seen },
      )
  }
  return pass
}

oracleProperty({
  id: `react.value-class-query-identity`,
  law: {
    statement: `useLiveQuery keeps one live-query Collection across rerenders whose value-class captures serialize alike, derived or keyed, and gives a new one with the model's rows when the serialization changes; eq and range predicates read the serialization, never valueOf, and an array capture ties from a plain object element on.`,
    authority: `Issue #2459; the "Value classes" section of docs/guides/live-queries.md; the core owner serialized-value.query-equality.`,
    limits: `One ordinary hook over an eager local-only source with two rows, three query forms and two to five synchronous rerenders; no Suspense, provider, on-demand, SSR or concurrent-render claim. An explicit queryKey holds a record reference whose enumerable fields spell its serialized value: the hook compares keys structurally, so a keyed value class with other enumerable state is outside the claim.`,
  },
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
  histories: {
    arbitrary: historyArbitrary,
    runs: 30,
    fixedSeeds: [2459],
    states,
    constructed: [
      {
        name: `an equal capture keeps the query and a changed one follows`,
        enters: [`equal-capture-kept`, `changed-capture-followed`],
        build: (generated): History => ({
          ...generated,
          renders: [
            { v: `a`, rank: 5, shared: true },
            { v: `a`, rank: 0, shared: true },
            { v: `c`, rank: 0, shared: true },
            ...generated.renders.slice(0, 2),
          ],
        }),
      },
      {
        name: `a range bound's rank runs against its spelling`,
        enters: [`rank-disagrees`],
        build: (generated): History => ({
          form: `gt`,
          keyed: generated.keyed,
          renders: [
            { v: `b`, rank: 1, shared: true },
            ...generated.renders.slice(0, 4),
          ],
        }),
      },
      {
        name: `a keyed array capture swaps its object element`,
        enters: [`keyed-value-class`, `object-element-swapped`],
        build: (generated): History => ({
          form: `array-gte`,
          keyed: true,
          renders: [
            { v: `a`, rank: 3, shared: true },
            { v: `a`, rank: 3, shared: false },
            ...generated.renders.slice(0, 3),
          ],
        }),
      },
    ],
  },
  model,
  driver: drive,
  check,
  calibrations: [
    {
      name: `a rerender with an equal capture replaced the query`,
      law: LAW,
      history: {
        constructed: `an equal capture keeps the query and a changed one follows`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `render 1`
            ? { ...entry, value: { ...(entry.value as Seen), kept: false } }
            : entry,
        ),
    },
  ],
})
