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
 * callback, config, supplied Collection and DbClient inputs. SSR, hydration,
 * disabled queries, arbitrary user proxies and performance ratios are outside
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
import type { Observation } from '../../db/tests/oracle-config'

type Row = { id: string; profile: { value: number }; tags: Array<string> }
type Mode = `list` | `single`
type Input = `callback` | `config` | `collection` | `client`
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
type Seen = {
  rows: Array<Row>
  derived: Array<Row>
  effect: Array<Row> | undefined
  raw: boolean
  identity: boolean
  clone: Array<Row> | string
}

// A real Svelte effect root owns the public hook and both reactive consumers.
// Read data itself before copying selected fields: normalization cannot hide a
// proxy, detached row or structuredClone failure. Cleanup preserves failures.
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
      dispose = $effect.root(() => {
        const build = () => {
          const query = new Query()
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
            ? useLiveQuery(build)
            : useLiveQuery({ query: build, client })
        const derived = $derived(selected(query.data))
        let effect: Array<Row> | undefined
        $effect(() => {
          effect = selected(query.data)
        })
        read = () => {
          const data = query.data
          const rows = rowsOf(data)
          let clone: Seen[`clone`]
          try {
            clone = selected(structuredClone(data))
          } catch (error) {
            clone = String(error)
          }
          return {
            rows: selected(data),
            derived,
            effect,
            raw: raw(data),
            identity: rows.every(
              (value) => value === query.state.get(value.id),
            ),
            clone,
          } satisfies Seen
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

// Compare all channels at every modeled cut, including empty results. No
// expected value comes from query.state: state supplies only the identity
// relation, while authored writes determine every selected field independently.
function check(
  _history: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
) {
  if (trace.length !== expected.length)
    return violation(`trace`, `missing or extra checkpoint`, `raw results`)
  for (const [index, wanted] of expected.entries()) {
    const entry = trace[index]!
    const seen = entry.value as Seen
    const wrong =
      differs(
        wanted.checkpoint,
        `checkpoint order`,
        entry.checkpoint,
        wanted.checkpoint,
      ) ??
      differs(wanted.checkpoint, `raw results`, seen.raw, true) ??
      differs(wanted.checkpoint, `row identity`, seen.identity, true) ??
      differs(wanted.checkpoint, `selected rows`, seen.rows, wanted.rows) ??
      differs(wanted.checkpoint, `derived rows`, seen.derived, wanted.rows) ??
      differs(wanted.checkpoint, `effect rows`, seen.effect, wanted.rows) ??
      differs(wanted.checkpoint, `cloneable rows`, seen.clone, wanted.rows)
    if (wrong) return wrong
  }
  return pass
}

for (const mode of [`list`, `single`] as const)
  for (const input of [`callback`, `config`, `collection`, `client`] as const)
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
          `initial`,
          `insert`,
          `update`,
          `delete`,
          `empty`,
          `reinsert`,
          `replace reinserted`,
          `empty again`,
        ],
        constructed: [
          {
            name: `full source-write lifecycle`,
            enters: [
              `initial`,
              `insert`,
              `update`,
              `delete`,
              `empty`,
              `reinsert`,
              `replace reinserted`,
              `empty again`,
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
      check,
      reached: (_history, trace) =>
        trace
          .map((entry) => entry.checkpoint)
          .filter(
            (cut) => !cut.startsWith(`tail `) && !cut.startsWith(`drain `),
          ),
      calibrations: (
        [
          [`raw`, `raw results`],
          [`identity`, `row identity`],
          [`derived`, `derived rows`],
          [`effect`, `effect rows`],
          [`clone`, `cloneable rows`],
        ] as const
      ).map(([field, law]) => ({
        name: `incorrect ${field} observation`,
        law,
        corrupt: (trace: ReadonlyArray<Observation>) => {
          const at = trace.findIndex(
            (entry) => (entry.value as Seen).rows.length > 0,
          )
          if (at < 0) return undefined
          return trace.map((entry, index) =>
            index === at
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Seen),
                    [field]:
                      field === `raw` || field === `identity` ? false : [],
                  },
                }
              : entry,
          )
        },
      })),
    })
