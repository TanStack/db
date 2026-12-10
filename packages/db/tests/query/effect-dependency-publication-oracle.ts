/**
 * # An Effect sees one coherent source publication through both paths
 *
 * One source commit changes the raw input and the live query derived from it.
 * The Effect joins those two inputs. Every callback must show the commit's
 * complete result, including when the raw subscription queues the Effect
 * before the derived query's builder. A later correct callback cannot erase
 * an earlier raw-new/derived-old callback.
 *
 * ARCHITECTURE.md's transaction-scoped graph ordering and Coherent publication
 * provide that boundary. EffectConfig and DeltaEvent provide complete batch
 * deltas and update previous values. This controlled eager receiver promises
 * no Effect startup call-stack cut, provider timing, arbitrary dependency DAG,
 * or ordering of rows within one callback batch.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../src/collection/index.js'
import { createEffect } from '../../src/query/effect.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { eq } from '../../src/query/builder/functions.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { pass, violation } from '../oracle-property.js'
import { flushPromises } from '../utils.js'
import type { Effect } from '../../src/query/effect.js'
import type { Observation } from '../oracle-property.js'
import type { SyncConfig } from '../../src/types.js'

type SourceRow = { id: number; left: string; right: string }
type PublicRow = { id: number; left: string; right: string }
type History = {
  rawFirst: boolean
  count: 1 | 2 | 3
  firstId: number
  tag: string
  reverseWrites: boolean
}
type Plan = History & { requiredState: string }
type RecordedEvent = {
  type: `enter` | `update` | `exit`
  value: PublicRow
  previousValue: PublicRow | null
}
type Batch = { events: Array<RecordedEvent>; rows: Array<PublicRow> }
type Cut = {
  batches: Array<Batch>
  rows: Array<PublicRow>
  errors: Array<string>
  disposed: boolean
}
type Expected = Record<
  `initial` | `updated`,
  { rows: Array<PublicRow>; events: Array<RecordedEvent> }
>

const statement = `Every Effect callback from one source commit joins the raw source's new rows with its derived query's new rows, with complete deltas and their prior values.`
const reachLaw = `Each construction starts an idle derived query through its Effect, establishes its configured raw-versus-derived subscription order, then commits actual source updates observed through both input paths.`
const cells = [false, true].flatMap((rawFirst) =>
  ([1, 2, 3] as const).map((count) => ({ rawFirst, count })),
)
const state = ({ rawFirst, count }: Pick<History, `rawFirst` | `count`>) =>
  `${rawFirst ? `raw before derived` : `derived before raw`}, ${count} joined rows`
const required = new WeakMap<History, string>()
const constructions = cells.flatMap((cell) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state(cell)}/${index}`,
    enters: [state(cell)],
    build(sample: History): History {
      const history = { ...sample, ...cell }
      required.set(history, state(cell))
      return history
    },
  })),
)
const copyRow = ({ id, left, right }: PublicRow): PublicRow => ({
  id,
  left,
  right,
})
const orderedRows = (rows: Iterable<PublicRow>) =>
  [...rows].map(copyRow).sort((a, b) => a.id - b.id)
const authoredRows = (plan: History, next: boolean): Array<SourceRow> =>
  Array.from({ length: plan.count }, (_, offset) => ({
    id: plan.firstId + offset,
    left: `${next ? `new` : `old`}:left:${offset}:${plan.tag}`,
    right: `${next ? `new` : `old`}:right:${offset}:${plan.tag}`,
  }))

/**
 * The derived Collection remains idle until Effect admission. With raw first,
 * this puts the Effect ahead of the derived builder in the raw source's public
 * subscriber list. Reversing the query's two inputs supplies the neighboring
 * ordering control. Preloading both inputs would erase that distinction.
 *
 * One, two and three keys distinguish complete publication from a partial-row
 * or partial-key callback. Every write changes both selected fields in one
 * public sync transaction; write order and authored scalar values vary. No
 * history updates an absent key or splits the source commit into two commits.
 */
export const effectDependencyPublication = {
  law: {
    statement,
    authority: `Live-query ARCHITECTURE.md, One relational graph and Coherent publication; EffectConfig.onBatch and DeltaEvent update previousValue in src/query/effect.ts.`,
    limits: `One eager raw source and one initially idle direct live-query projection of that same source, joined by one Effect in either input order. One through three primitive-valued rows, one atomic source commit updating both selected fields, and synchronous handlers observed after a quiet host turn. Checks every callback snapshot and complete event multiplicity/previous values while allowing row order and batch partition whenever each callback still exposes the complete result. No startup call-stack readiness, provider, framework, asynchronous source, arbitrary DAG, or output-key encoding claim.`,
  },
  histories: {
    arbitrary: fc.record({
      rawFirst: fc.boolean(),
      count: fc.constantFrom(1 as const, 2 as const, 3 as const),
      firstId: fc.integer({ min: 1, max: 100 }),
      tag: fc.string({ maxLength: 16 }),
      reverseWrites: fc.boolean(),
    }),
    runs: 30,
    fixedSeeds: [2326],
    states: cells.map(state),
    constructed: constructions,
  },
  resolve(history: History): Plan {
    return {
      ...history,
      requiredState: required.get(history) ?? state(history),
    }
  },
  model(plan: Plan): Expected {
    // Recompute the join from authored source facts. Both inputs denote the
    // same committed row, so the projection contains its left and right fields
    // from the same version. Difference that result against the prior commit.
    const initial = authoredRows(plan, false).map(copyRow)
    const updated = authoredRows(plan, true).map(copyRow)
    return {
      initial: {
        rows: initial,
        events: initial.map((value): RecordedEvent => ({
          type: `enter`,
          value,
          previousValue: null,
        })),
      },
      updated: {
        rows: updated,
        events: updated.map((value, index): RecordedEvent => ({
          type: `update`,
          value,
          previousValue: initial[index]!,
        })),
      },
    }
  },
  async driver(
    plan: Plan,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const initial = authoredRows(plan, false)
    const updated = authoredRows(plan, true)
    let sourceSync:
      Parameters<SyncConfig<SourceRow, number>[`sync`]>[0] | undefined
    const source = createCollection<SourceRow, number>({
      getKey: (row) => row.id,
      gcTime: 0,
      sync: {
        sync(params) {
          sourceSync = params
          params.begin()
          for (const row of initial)
            params.write({ type: `insert`, value: { ...row } })
          params.commit()
          params.markReady()
        },
      },
    })
    const derived = createLiveQueryCollection((q) =>
      q.from({ row: source }).select(({ row }) => ({
        id: row.id,
        right: row.right,
      })),
    )
    const wasIdle = derived.status === `idle`
    const visible = new Map<number, PublicRow>()
    const batches = { initial: [] as Array<Batch>, updated: [] as Array<Batch> }
    const errors: Array<string> = []
    let phase: keyof typeof batches = `initial`
    let effect: Effect | undefined
    const cut = (): Cut => ({
      batches: batches[phase].map((batch) => ({
        events: batch.events.map((event) => ({
          ...event,
          value: copyRow(event.value),
          previousValue: event.previousValue && copyRow(event.previousValue),
        })),
        rows: orderedRows(batch.rows),
      })),
      rows: orderedRows(visible.values()),
      errors: [...errors],
      disposed: effect?.disposed ?? true,
    })
    await withHistoryCleanup(
      async () => {
        try {
          effect = createEffect<PublicRow>({
            query: (q) =>
              plan.rawFirst
                ? q
                    .from({ left: source })
                    .join(
                      { right: derived },
                      ({ left, right }) => eq(left.id, right.id),
                      `inner`,
                    )
                    .select(({ left, right }) => ({
                      id: left.id,
                      left: left.left,
                      right: right.right,
                    }))
                : q
                    .from({ right: derived })
                    .join(
                      { left: source },
                      ({ left, right }) => eq(left.id, right.id),
                      `inner`,
                    )
                    .select(({ left, right }) => ({
                      id: left.id,
                      left: left.left,
                      right: right.right,
                    })),
            onBatch(events) {
              const recorded = events.map((event): RecordedEvent => {
                const value = copyRow(event.value)
                if (event.type === `exit`) visible.delete(value.id)
                else visible.set(value.id, value)
                return {
                  type: event.type,
                  value,
                  previousValue:
                    event.type === `update`
                      ? copyRow(event.previousValue)
                      : null,
                }
              })
              batches[phase].push({
                events: recorded,
                rows: orderedRows(visible.values()),
              })
            },
            onError: (error) => errors.push(error.message),
            onSourceError: (error) => errors.push(error.message),
          })
        } catch (error) {
          observe(`initial`, {
            creationFailure:
              error instanceof Error ? error.message : typeof error,
          })
          return
        }
        await flushPromises()
        observe(`initial`, cut())
        const dependents = source.subscribers
        const effectPosition = dependents.findIndex(
          (dependent) => dependent.kind === `effect`,
        )
        const derivedPosition = dependents.findIndex(
          (dependent) => dependent.collection === derived,
        )
        const orderReached =
          wasIdle &&
          effectPosition >= 0 &&
          derivedPosition >= 0 &&
          (plan.rawFirst
            ? effectPosition < derivedPosition
            : derivedPosition < effectPosition)
        const params = sourceSync
        if (!params)
          throw new Error(
            `The Effect dependency fixture has no source sync run`,
          )
        phase = `updated`
        try {
          params.begin()
          for (const row of plan.reverseWrites
            ? [...updated].reverse()
            : updated)
            params.write({ type: `update`, value: { ...row } })
          await params.commit()
        } catch (error) {
          observe(`updated`, {
            commitFailure:
              error instanceof Error ? error.message : typeof error,
          })
          return
        }
        await flushPromises()
        observe(`updated`, cut())
        // The public dependent list establishes the adversarial receiving
        // order; actual derived rows establish that its update path ran.
        if (
          orderReached &&
          JSON.stringify(
            derived.toArray
              .map(({ id, right }) => ({ id, right }))
              .sort((a, b) => a.id - b.id),
          ) === JSON.stringify(updated.map(({ id, right }) => ({ id, right })))
        )
          observe(`reach`, state(plan))
      },
      () => [
        () => effect?.dispose(),
        () => derived.cleanup(),
        () => source.cleanup(),
      ],
    )
  },
  check(plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected) {
    for (const checkpoint of [`initial`, `updated`] as const) {
      const actual = trace.find((entry) => entry.checkpoint === checkpoint)
        ?.value as Partial<Cut> | undefined
      const predicted = expected[checkpoint]
      const batches = actual?.batches
      const events = batches?.flatMap((batch) => batch.events)
      events?.sort((a, b) => a.value.id - b.value.id)
      if (
        !actual ||
        !batches ||
        actual.errors?.length !== 0 ||
        actual.disposed !== false ||
        JSON.stringify(actual.rows) !== JSON.stringify(predicted.rows) ||
        JSON.stringify(events) !== JSON.stringify(predicted.events) ||
        batches.some(
          (batch) =>
            JSON.stringify(batch.rows) !== JSON.stringify(predicted.rows),
        )
      )
        return violation(
          checkpoint,
          `An Effect callback or its delta exposed an incoherent dependency result.`,
          statement,
          { actual, expected: predicted },
        )
    }
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` && entry.value === plan.requiredState,
      )
    )
      return violation(
        `Effect dependency reach`,
        `The idle-derived startup, public subscription order, or receiving update was not reached.`,
        reachLaw,
      )
    return pass
  },
  calibrations: [
    ...constructions.map(({ name }) => ({
      name: `${name}: missing actual dependency reach`,
      law: reachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...cells.map((cell) => ({
      name: `${state(cell)}: suppress every update callback`,
      law: statement,
      history: { constructed: `${state(cell)}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `updated`
            ? { ...entry, value: { ...(entry.value as Cut), batches: [] } }
            : entry,
        ),
    })),
    ...cells.map((cell) => ({
      name: `${state(cell)}: mixed callback snapshot`,
      law: statement,
      history: { constructed: `${state(cell)}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) => {
        const initial = trace.find((entry) => entry.checkpoint === `initial`)
          ?.value as Cut
        return trace.map((entry) =>
          entry.checkpoint === `updated`
            ? {
                ...entry,
                value: {
                  ...(entry.value as Cut),
                  batches: (entry.value as Cut).batches.map((batch, index) =>
                    index === 0
                      ? {
                          ...batch,
                          // Keep the events and final result correct. Only
                          // the callback-time snapshot contains an old input.
                          rows: batch.rows.map((row, at) =>
                            at === 0
                              ? { ...row, right: initial.rows[0]!.right }
                              : row,
                          ),
                        }
                      : batch,
                  ),
                },
              }
            : entry,
        )
      },
    })),
  ],
}
