/**
 * Svelte borrows query rows without adding deep reactive wrappers. Issue #2490
 * establishes the raw-read contract: traversing results in a derivation must
 * not install per-field tracking. The public data/state views therefore share
 * row references. Plain cloneable input stays cloneable. Whole-result changes
 * must still invalidate derived values and effects (Svelte's useLiveQuery API).
 *
 * This is a Svelte-specific refinement of the Frameworks coverage owner. Other
 * bindings may use proxies, as the shared row-snapshot oracle explicitly allows.
 * We judge enabled, single-source ordered queries at flushSync cuts, through
 * builder callback, getter, config, supplied Collection and DbClient inputs.
 * SSR, hydration, disabled queries, caller proxies and performance ratios are outside
 * this law. No timing threshold substitutes for observing wrapper identity.
 */
import { types } from 'node:util'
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
type History = { count: number; value: number; writes: Array<Write> }

// Upsert admits absent keys; remove is emitted only for present keys. Each
// arbitrary tail is followed by insert, replacement, delete, drain and reinsert.
// This reconstructs the reported witness and guarantees neighboring empty and
// recovery states. Omitting nested payloads loses deep-wrapper sensitivity;
// omitting replacement loses the distinction between raw state and no signal.
const histories = fc.record({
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
function model(history: History, mode: Mode) {
  return steps(history).map(({ checkpoint, rows }) => ({
    checkpoint,
    rows: mode === `single` ? rows.slice(0, 1) : rows,
  }))
}

function raw(value: unknown): boolean {
  return (
    value === null ||
    typeof value !== `object` ||
    (!types.isProxy(value) && Object.values(value).every(raw))
  )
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
type Captured = {
  shape: `array` | `row` | `absent`
  rows: Array<Row>
  raw: boolean
  clone: Array<Row> | string
  references: Array<Row>
}
type View = Omit<Captured, `references`> & { identity: boolean }
type Seen = {
  direct: View
  derived: View
  effect: View | undefined
  stateKeys: Array<string | number>
  directCallbackCalls: number
}

// Capture the promises where each consumer reads them. A getter that wraps
// tracking callers must not escape through a later untracked read. Consumers
// read data only: subscribing them to state would hide a missing data signal.
function capture(data: Row | Array<Row> | undefined): Captured {
  let clone: Captured[`clone`]
  try {
    clone = selected(structuredClone(data))
  } catch (error) {
    clone = String(error)
  }
  return {
    shape: Array.isArray(data)
      ? `array`
      : data === undefined
        ? `absent`
        : `row`,
    rows: selected(data),
    raw: raw(data),
    clone,
    references: rowsOf(data),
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
      lifetime.defer(() => dispose())
      lifetime.defer(() => client?.cleanup())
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
        let effect: Captured | undefined
        $effect(() => {
          effect = capture(query.data)
        })
        read = () => {
          // Resolve identity outside tracking, using the original consumer
          // references. State reads must not add dependencies to the consumers.
          const view = (seen: Captured): View => {
            const { references, ...snapshot } = seen
            return {
              ...snapshot,
              identity: references.every(
                (value) => value === query.state.get(value.id),
              ),
            }
          }
          return {
            direct: view(capture(query.data)),
            derived: view(derived),
            effect: effect ? view(effect) : undefined,
            stateKeys: [...query.state.keys()].sort(),
            directCallbackCalls,
          }
        }
      })
      for (const step of steps(history)) {
        if (step.type && step.row) {
          source.utils.begin()
          source.utils.write({ type: step.type, value: step.row })
          source.utils.commit()
        }
        flushSync()
        observe(step.checkpoint, read())
      }
    })
  }
}

// Authored writes determine every selected value and exact keyed membership.
// Judge public shape before normalization, including absent findOne results.
// Each channel must independently preserve rawness, identity and cloning.
function check(
  mode: Mode,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
) {
  if (trace.length !== expected.length)
    return violation(`trace`, `missing or extra checkpoint`, `raw results`)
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
        `keyed membership`,
        seen.stateKeys,
        wanted.rows.map((value) => value.id).sort(),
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
        differs(wanted.checkpoint, `${channel} raw results`, value.raw, true) ??
        differs(
          wanted.checkpoint,
          `${channel} result shape`,
          value.shape,
          shape,
        ) ??
        differs(
          wanted.checkpoint,
          `${channel} row identity`,
          value.identity,
          true,
        ) ??
        differs(
          wanted.checkpoint,
          `${channel} selected rows`,
          value.rows,
          wanted.rows,
        ) ??
        differs(
          wanted.checkpoint,
          `${channel} cloneable rows`,
          value.clone,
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
    ([`raw`, `identity`, `shape`, `rows`, `clone`] as const).map((field) => ({
      name: `incorrect ${channel} ${field} observation`,
      law: `${channel} ${field === `raw` ? `raw results` : field === `identity` ? `row identity` : field === `shape` ? `result shape` : field === `rows` ? `selected rows` : `cloneable rows`}`,
      corrupt: (trace: ReadonlyArray<Observation>) => {
        const at = trace.findIndex(
          (entry) => (entry.value as Seen).direct.rows.length > 0,
        )
        if (at < 0) return undefined
        return trace.map((entry, index) => {
          if (index !== at) return entry
          const seen = entry.value as Seen
          const value = seen[channel]!
          const wrong =
            field === `raw` || field === `identity`
              ? false
              : field === `shape`
                ? value.shape === `array`
                  ? `row`
                  : `array`
                : []
          return {
            ...entry,
            value: { ...seen, [channel]: { ...value, [field]: wrong } },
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
      id: `svelte.raw-result.${mode}.${input}`,
      law: {
        statement: `Plain query rows stay raw, share identity with keyed state, remain cloneable and update derived/effect consumers after source writes.`,
        authority: `Issue #2490 expected behavior and Svelte useLiveQuery data/state API; shared conformance/contract.ts result law.`,
        limits: `Plain nested cloneable rows, 0–4 source keys plus a fresh key, at flushSync in an effect root; no SSR, hydration, caller proxies or timing ratio.`,
      },
      owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
      histories: {
        arbitrary: histories,
        runs: 8,
        fixedSeeds: [2490],
        states: [
          ...cuts,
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
        ],
        fixed: [
          {
            name: `nested rows through replacement and deletion`,
            history: { count: 2, value: 0, writes: [] },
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
        ...(input === `callback` &&
        trace.some((entry) => (entry.value as Seen).directCallbackCalls > 0)
          ? [`builder callback invoked`]
          : []),
      ],
      calibrations: [
        ...valueCalibrations,
        {
          name: `a stale key survives deletion`,
          law: `keyed membership`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry, index) =>
              index === 0
                ? {
                    ...entry,
                    value: {
                      ...(entry.value as Seen),
                      stateKeys: [...(entry.value as Seen).stateKeys, `stale`],
                    },
                  }
                : entry,
            ),
        },
      ],
    })
