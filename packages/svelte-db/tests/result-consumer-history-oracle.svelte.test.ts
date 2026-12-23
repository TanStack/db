/**
 * This oracle owns the values Svelte's `useLiveQuery` exposes after each
 * source commit and `flushSync()`, read directly, through `$derived` and
 * through `$effect`, for callback, getter, config, supplied Collection and
 * `DbClient` inputs. It owns `src/useLiveQuery.svelte.ts#useLiveQuery`.
 *
 * ```ts
 * useLiveQuery((q) => q.from({ row: source })).data            // → the current ordered rows
 * useLiveQuery((q) => q.from({ row: source }).findOne()).data  // → the first row, or undefined
 * query.state.get(key)                                         // → the current selected value for that source key
 * $derived(query.data)                                         // → the same values as a direct read, after each commit
 * ```
 *
 * Svelte query consumers expose the current selected values after source
 * commits and flushSync. This oracle checks useLiveQuery through direct reads,
 * derived values and effects, including list/findOne shape and keyed state.
 * It refines the existing framework result contract without choosing wrappers,
 * row identity or structured-clone support as additional API guarantees.
 *
 * Authority: the Svelte overview's automatic-update and reactive-getter
 * promises, public result types and conformance/contract.ts. Source rows and
 * writes independently determine values at each flushed commit. Data-only
 * consumers cannot depend on the state map to hide a missing data signal.
 *
 * The history grammar uses bounded acyclic nested records/string arrays and
 * one eager source. Builder callback, getter, config, supplied Collection and
 * DbClient inputs each receive list and single-result histories. SSR/hydration,
 * arbitrary graphs, optimistic settlement and earlier publication cuts remain
 * with their existing owners. Performance is measured separately in the
 * browser benchmark; it adds no timing or representation law here.
 */
import fc from 'fast-check'
import { flushSync } from 'svelte'
import {
  DbClient,
  Query,
  createCollection,
  createLiveQueryCollection,
} from '@tanstack/db'
import { useLiveQuery } from '../src/useLiveQuery.svelte'
import { mockSyncCollectionOptions } from '../../db/tests/utils'
import { ScenarioLifetime } from '../../db/tests/conformance/scenario-lifetime'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-config'
import type { InitialQueryBuilder } from '@tanstack/db'
import type { Observation } from '../../db/tests/oracle-config'

type Row = { id: string; profile: { value: number }; tags: Array<string> }
type Mode = `list` | `single`
type Input = `callback` | `getter` | `config` | `collection` | `client`
type Write = { key: number; value: number; remove: boolean }
type History = {
  count: number
  value: number
  writes: Array<Write>
  batchSize: number
}

// Upsert admits absent keys; remove is emitted only for present keys. Each
// arbitrary tail is followed by insert, replacement, delete, drain and reinsert.
// This reconstructs the reported witness and guarantees neighboring empty and
// recovery states. Omitting nested payloads loses deep-wrapper sensitivity;
// omitting replacement loses the distinction between raw state and no signal.
const histories = fc.record({
  batchSize: fc.integer({ min: 1, max: 3 }),
  count: fc.integer({ min: 0, max: 3 }),
  value: fc.integer({ min: -20, max: 20 }),
  writes: fc.array(
    fc.record({
      key: fc.integer({ min: 0, max: 3 }),
      value: fc.integer({ min: -20, max: 20 }),
      remove: fc.boolean(),
    }),
    { maxLength: 6 },
  ),
})
const row = (key: number, value: number): Row => ({
  id: String(key),
  profile: { value },
  tags: [String(value), `nested`],
})
function initial(history: History): Array<Row> {
  return Array.from({ length: history.count }, (_, key) =>
    row(key, history.value),
  )
}

// The model recomputes ordered rows from authored writes, independently of
// observer snapshots and Svelte state. Its Map represents source rows only.
function steps(history: History) {
  const source = new Map(initial(history).map((value) => [value.id, value]))
  const result: Array<{
    checkpoint: string
    type?: `insert` | `update` | `delete`
    row?: Row
    rows: Array<Row>
  }> = []
  const save = (
    checkpoint: string,
    type?: `insert` | `update` | `delete`,
    value?: Row,
  ) => {
    if (value) {
      if (type === `delete`) source.delete(value.id)
      else source.set(value.id, value)
    }
    result.push({
      checkpoint,
      type,
      row: value,
      rows: [...source.values()].sort((a, b) => a.id.localeCompare(b.id)),
    })
  }
  save(`initial`)
  history.writes.forEach((write, index) => {
    const value = row(write.key, write.value)
    if (!write.remove)
      save(`tail ${index}`, source.has(value.id) ? `update` : `insert`, value)
    else if (source.has(value.id)) save(`tail ${index}`, `delete`, value)
  })
  save(`insert`, `insert`, row(9, history.value))
  save(`update`, `update`, row(9, history.value + 1))
  save(`delete`, `delete`, row(9, history.value + 1))
  for (const value of [...source.values()])
    save(`drain ${value.id}`, `delete`, value)
  save(`empty`)
  save(`reinsert`, `insert`, row(0, history.value + 2))
  save(`replace reinserted`, `update`, row(0, history.value + 3))
  save(`empty again`, `delete`, row(0, history.value + 3))
  return result
}
// Partition authored tail steps into commits. A repeated key begins a new
// commit, so a multi-change observation has distinct source rows. Size one
// preserves every previous history and cut. Values and legal write kinds
// still come from the independent source-row grammar above.
function transactions(history: History) {
  const singles = steps(history)
  const result = []
  for (let index = 0; index < singles.length;) {
    const batch = [singles[index++]!]
    if (batch[0]!.checkpoint.startsWith(`tail `)) {
      while (batch.length < history.batchSize && index < singles.length) {
        const next = singles[index]!
        if (
          !next.checkpoint.startsWith(`tail `) ||
          batch.some((step) => step.row!.id === next.row!.id)
        )
          break
        batch.push(next)
        index++
      }
    }
    result.push({
      checkpoint: batch.at(-1)!.checkpoint,
      rows: batch.at(-1)!.rows,
      writes: batch.flatMap((step) =>
        step.type && step.row ? [{ type: step.type, value: step.row }] : [],
      ),
    })
  }
  return result
}

function model(history: History, mode: Mode) {
  return transactions(history).map(({ checkpoint, rows }) => ({
    checkpoint,
    rows: mode === `single` ? rows.slice(0, 1) : rows,
  }))
}

// Read every generated nested field in the consumer, so an update with the
// same IDs still has to invalidate the derived/effect computation.
function rowsOf(data: Row | Array<Row> | undefined): Array<Row> {
  return Array.isArray(data) ? data : data ? [data] : []
}
function selected(data: Row | Array<Row> | undefined): Array<Row> {
  return rowsOf(data).map((value) => ({
    id: value.id,
    profile: { value: value.profile.value },
    tags: [...value.tags],
  }))
}
type View = { shape: `array` | `row` | `absent`; rows: Array<Row> }
type Seen = {
  direct: View
  derived: View
  effect: View | undefined
  state: Array<[string | number, Row | undefined]>
  directCallbackCalls: number
  transactionWrites: number
  sourceChanges: number
}

// Keep shape before normalizing list/single values. Selecting fields copies
// only the observation, so later writes cannot edit an earlier recorded cut.
// Wrappers and copies are permitted when these public values stay correct.
function capture(data: Row | Array<Row> | undefined): View {
  return {
    shape: Array.isArray(data)
      ? `array`
      : data === undefined
        ? `absent`
        : `row`,
    rows: selected(data),
  }
}

// Mount the real hook in an effect root; read each consumer after flushSync.
// Keep the previous zero-argument getter as its own receiving path. The direct
// callback consumes the builder Svelte supplies; its zero-argument getter
// probe throws before the invocation counter, so that probe cannot fake reach.
function driver(mode: Mode, input: Input) {
  return async (
    history: History,
    observe: (cut: string, value: unknown) => void,
  ) => {
    const lifetime = new ScenarioLifetime()
    await lifetime.run(() => {
      const source = createCollection(
        mockSyncCollectionOptions<Row>({
          id: `raw-result-${mode}-${input}`,
          getKey: (value) => value.id,
          initialData: initial(history),
        }),
      )
      const client = input === `client` ? new DbClient() : undefined
      let dispose = () => {}
      let unsubscribe = () => {}
      let sourceChanges = 0
      let transactionWrites = 0
      lifetime.defer(() => dispose())
      lifetime.defer(() => client?.cleanup())
      lifetime.defer(() => unsubscribe())
      lifetime.defer(() => source.cleanup({ dependents: true }))
      let read!: () => Seen
      let directCallbackCalls = 0
      dispose = $effect.root(() => {
        const build = (q: InitialQueryBuilder) => {
          const query = q
            .from({ row: source })
            .orderBy(({ row: value }) => value.id, `asc`)
          return mode === `single` ? query.findOne() : query
        }
        const supplied =
          input === `collection`
            ? createLiveQueryCollection({ query: build })
            : undefined
        const query = supplied
          ? useLiveQuery(supplied)
          : input === `callback`
            ? useLiveQuery((q: InitialQueryBuilder) => {
                const result = build(q)
                directCallbackCalls++
                return result
              })
            : input === `getter`
              ? useLiveQuery(() => build(new Query()))
              : useLiveQuery({ query: build, client })
        const derived = $derived(capture(query.data))
        let effect: View | undefined
        $effect(() => {
          effect = capture(query.data)
        })
        read = () => {
          // Read keyed values outside reactive consumers. Giving consumers
          // state dependencies would hide missed data notifications.
          return {
            direct: capture(query.data),
            derived,
            effect,
            state: [...query.state.entries()]
              .map(([key, value]): [string | number, Row | undefined] => [
                key,
                selected(value)[0],
              ])
              .sort(([a], [b]) => String(a).localeCompare(String(b))),
            directCallbackCalls,
            sourceChanges,
            transactionWrites,
          }
        }
      })
      for (const step of transactions(history)) {
        sourceChanges = 0
        transactionWrites = step.writes.length
        if (step.writes.length > 0) {
          source.utils.begin()
          for (const write of step.writes) source.utils.write(write)
          source.utils.commit()
        }
        flushSync()
        observe(step.checkpoint, read())
        if (step.checkpoint === `initial`) {
          // Attach only after the original mount cut. This subscriber must not
          // preload the source and change the hook's startup receiving path.
          const subscription = source.subscribeChanges(
            (changes) => {
              sourceChanges = Math.max(sourceChanges, changes.length)
            },
            { includeInitialState: false },
          )
          unsubscribe = () => subscription.unsubscribe()
        }
      }
    })
  }
}

// Authored writes determine every selected value and exact keyed membership.
// Judge public shape before normalization, including absent findOne results.
// Every channel independently checks selected values and public result shape.
function check(
  mode: Mode,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
) {
  if (trace.length !== expected.length)
    return violation(`trace`, `missing or extra checkpoint`, `result consumers`)
  for (const [index, wanted] of expected.entries()) {
    const entry = trace[index]!
    const seen = entry.value as Seen
    const wrongCut =
      differs(
        wanted.checkpoint,
        `checkpoint order`,
        entry.checkpoint,
        wanted.checkpoint,
      ) ??
      differs(
        wanted.checkpoint,
        `keyed rows`,
        seen.state,
        wanted.rows.map((value) => [value.id, value]),
      )
    if (wrongCut) return wrongCut
    for (const channel of [`direct`, `derived`, `effect`] as const) {
      const value = seen[channel]
      if (!value)
        return violation(
          wanted.checkpoint,
          `consumer did not run`,
          `${channel} observed`,
        )
      const shape =
        mode === `list` ? `array` : wanted.rows.length ? `row` : `absent`
      const wrong =
        differs(
          wanted.checkpoint,
          `${channel} result shape`,
          value.shape,
          shape,
        ) ??
        differs(
          wanted.checkpoint,
          `${channel} selected rows`,
          value.rows,
          wanted.rows,
        )
      if (wrong) return wrong
    }
  }
  return pass
}
const cuts = [
  `initial`,
  `insert`,
  `update`,
  `delete`,
  `empty`,
  `reinsert`,
  `replace reinserted`,
  `empty again`,
]
const valueCalibrations = ([`direct`, `derived`, `effect`] as const).flatMap(
  (channel) =>
    ([`shape`, `rows`] as const).map((field) => ({
      name: `incorrect ${channel} ${field} observation`,
      law: `${channel} ${field === `shape` ? `result shape` : `selected rows`}`,
      corrupt: (trace: ReadonlyArray<Observation>) => {
        const at = trace.findIndex(
          (entry) => (entry.value as Seen).direct.rows.length > 0,
        )
        if (at < 0) return undefined
        return trace.map((entry, index) => {
          if (index !== at) return entry
          const seen = entry.value as Seen
          const value = seen[channel]!
          return {
            ...entry,
            value: {
              ...seen,
              [channel]: {
                ...value,
                [field]:
                  field === `shape`
                    ? value.shape === `array`
                      ? `row`
                      : `array`
                    : [],
              },
            },
          }
        })
      },
    })),
)

for (const mode of [`list`, `single`] as const)
  for (const input of [
    `callback`,
    `getter`,
    `config`,
    `collection`,
    `client`,
  ] as const)
    oracleProperty({
      id: `svelte.result-consumer-history.${mode}.${input}`,
      law: {
        statement: `After source commits and flushSync, direct, derived and effect reads expose the current ordered list or single result, and keyed state agrees by value.`,
        authority: `docs/framework/svelte/overview.md useLiveQuery automatic-update/reactive-getter promises; public result types; packages/db/tests/conformance/contract.ts result law.`,
        limits: `Bounded acyclic nested records/string arrays, 0–4 source keys plus a fresh key and 1–3 distinct-key writes per sync transaction, at flushSync in an effect root; no SSR/hydration, arbitrary graphs, optimistic settlement or timing guarantee.`,
      },
      owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
      histories: {
        arbitrary: histories,
        runs: 8,
        fixedSeeds: [2490],
        states: [
          ...cuts,
          `multi-change sync transaction`,
          ...(input === `callback` ? [`builder callback invoked`] : []),
        ],
        constructed: [
          {
            name: `full source-write lifecycle`,
            enters: [
              ...cuts,
              ...(input === `callback` ? [`builder callback invoked`] : []),
            ],
            build: (history) => history,
          },
          {
            name: `batched distinct source writes`,
            enters: [`multi-change sync transaction`],
            build: (history): History => ({
              ...history,
              batchSize: 2,
              writes: [
                {
                  key: 0,
                  value: history.value === 20 ? -20 : history.value + 1,
                  remove: false,
                },
                {
                  key: 1,
                  value: history.value === 20 ? -20 : history.value + 1,
                  remove: false,
                },
                ...history.writes.slice(0, 4),
              ],
            }),
          },
        ],
        fixed: [
          {
            name: `nested rows through replacement and deletion`,
            history: { count: 2, value: 0, writes: [], batchSize: 1 },
          },
        ],
      },
      model: (history) => model(history, mode),
      driver: driver(mode, input),
      check: (_history, trace, expected) => check(mode, trace, expected),
      reached: (_history, trace) => [
        ...trace
          .map((entry) => entry.checkpoint)
          .filter(
            (cut) => !cut.startsWith(`tail `) && !cut.startsWith(`drain `),
          ),
        ...(trace.some(
          (entry) =>
            (entry.value as Seen).transactionWrites >= 2 &&
            (entry.value as Seen).sourceChanges >= 2,
        )
          ? [`multi-change sync transaction`]
          : []),
        ...(input === `callback` &&
        trace.some((entry) => (entry.value as Seen).directCallbackCalls > 0)
          ? [`builder callback invoked`]
          : []),
      ],
      calibrations: [
        ...valueCalibrations,
        {
          name: `a stale key survives deletion`,
          law: `keyed rows`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry, index) =>
              index === 0
                ? {
                    ...entry,
                    value: {
                      ...(entry.value as Seen),
                      state: [
                        ...(entry.value as Seen).state,
                        [`stale`, undefined],
                      ],
                    },
                  }
                : entry,
            ),
        },
        {
          name: `a key exposes the wrong selected value`,
          law: `keyed rows`,
          corrupt: (trace: ReadonlyArray<Observation>) => {
            const at = trace.findIndex(
              (entry) => (entry.value as Seen).state.length > 0,
            )
            if (at < 0) return undefined
            return trace.map((entry, index) =>
              index === at
                ? {
                    ...entry,
                    value: {
                      ...(entry.value as Seen),
                      state: (entry.value as Seen).state.map(([key]) => [
                        key,
                        undefined,
                      ]),
                    },
                  }
                : entry,
            )
          },
        },
      ],
    })
