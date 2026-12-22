/**
 * This oracle owns the on-demand Electric Collection's promise that a subset
 * load never makes its stream skip a change: after each live delivery, every
 * row a load returned shows the provider's latest value. It owns the fetch
 * client that `electricCollectionOptions` gives the installed ShapeStream.
 *
 * ```ts
 * collection._sync.loadSubset({ where: inArray(row.id, [1]) }) // → fulfills; row 1 is present
 * // the provider then changes row 1, and the Collection loads row 2
 * collection._sync.loadSubset({ where: inArray(row.id, [2]) }) // → fulfills
 * // the next live delivery
 * collection.get(1) // → the changed row 1, or absent when it was deleted
 * collection._sync.loadSubset(where) // → rejects with status 400, when the provider fails the snapshot
 * ```
 *
 * Why can loading row 2 lose the change to row 1? The installed client
 * (`ShapeStream.requestSnapshot`, @electric-sql/client through 1.5.28)
 * pauses the stream's live request, fetches the snapshot, and then moves the
 * stream to the snapshot's offset. The snapshot holds the provider's state for
 * row 2 only, so a change to row 1 committed between the stream's position
 * and the snapshot's offset never arrives, and the Collection keeps the old
 * row 1. Moving is right only for a stream that has no position yet: an
 * on-demand stream starts at `now`, and its first load is usually what starts
 * it.
 *
 * Three parts decide the outcome. The stream's position is the provider offset
 * after which it has received every change, or `now` before its first answer.
 * The snapshot offset is the provider's head when it answers a snapshot. The
 * resume is the stream's next live request after a load, which asks for the
 * changes after one of the two. The law: for every on-demand history of subset
 * loads, provider changes, and live deliveries, each load fulfills, or rejects
 * with the HTTP status of the provider's failed snapshot (a request error,
 * glossary); and after each live delivery, every row that a fulfilled load
 * returned shows the provider's latest value, deleted rows are absent, and no
 * other row is present; and the stream's next live request after each subset
 * snapshot asks for the stream's position before the snapshot, or for the
 * snapshot's offset when that position was `now`. The authority is the
 * live-updates law
 * (`collection-oracles.live-updates`, part (b): once each write settles, the
 * public rows are exactly the backend's rows as the history left them), applied
 * at the provider boundary, the decision on the position below, and the
 * overview's on-demand mode, which "loads only what queries request". The edges are a load at `now`, where the resume must
 * start from the snapshot offset and so must not lose a change that the provider
 * commits before the resume is answered; a load from a live position over a
 * change that the stream has not received; a failed snapshot from a live
 * position, whose error must reach the caller unchanged; and `subsetMethod:
 * 'POST'`, whose snapshot response the client checks for every shape-log header.
 *
 * The model replays the history on a provider log: a Map of rows and the set of
 * ids that fulfilled loads returned. It reads no client or adapter state. The
 * grammar draws the subset method and up to eight steps: a live delivery, a
 * change (an update or delete of a row that a load returned), a load of one
 * to four ids, which the provider answers or fails with a 400, or a
 * `must-refetch`: a 409 with a new shape handle, after which the Collection
 * is empty and the stream asks from `-1`, the start of the new shape's log.
 * Every history ends with a delivery. The position rule follows the decision
 * by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: a stream that already
 * has a position keeps it across a subset snapshot, and only a stream at
 * `now` takes the snapshot's offset. `-1` is a position, the start of the
 * shape's log, so after a `must-refetch` the resumed request still asks for
 * `-1`. The model tracks the position from authored offsets alone: `now` at
 * the start, each delivery's head, `-1` after a `must-refetch`, and the
 * snapshot's head for a fulfilled load at `now`. The driver runs a real
 * Collection, the Electric adapter, and the installed ShapeStream over
 * controlled HTTP. It holds each live request until a delivery step, answers
 * it with every change after the requested offset (none for `now`), and
 * records the Collection's rows once the client has sent its next live
 * request, which it sends only after processing the answer. After each load
 * it records the offset that the resumed live request asks for. The check
 * compares each load's outcome, each resumed request's offset, and each
 * delivery's rows with the model.
 *
 * Limits: the provider is a finite fixture. After a `must-refetch` the
 * Collection holds no row that the next snapshot does not cover, so the
 * position at `-1` is judged by the resumed request alone, not by rows.
 * Retried snapshot attempts (409, 5xx) and persisted
 * resume are owned by the SDK delivery oracle; changes to rows that no load
 * returned are not generated; progressive mode's buffered snapshots are not
 * exercised.
 */
import fc from 'fast-check'
import { IR, createCollection } from '@tanstack/db'
import { electricCollectionOptions } from '../src/electric'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property'
import { atCheckpoint, withElectricCleanup } from './electric-oracle-lifecycle'
import { headers } from './sdk-http'
import type { Observation } from '../../db/tests/oracle-property'
import type { Item } from './sdk-http'

const offsetLaw = {
  statement: `For every on-demand history of subset loads, provider changes, and live deliveries, each load fulfills, or rejects with the HTTP status of the provider's failed snapshot; after each live delivery, every row a fulfilled load returned shows the provider's latest value, deleted rows are absent, and no other row is present; the next live request after each subset snapshot asks for the stream's position before it, or the snapshot's offset when that position was now.`,
  authority: `The live-updates law (collection-oracles.live-updates, part (b): once each write settles, the public rows are exactly the backend's rows as the history left them), applied at the provider boundary; Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: after a subset snapshot on a stream that already has a position, the stream keeps its own position, and a stream at now takes the snapshot's offset; the overview's on-demand mode ("Loads only what queries request"); the glossary's request error (a failed subset load is a rejection).`,
  limits: `A finite controlled-HTTP provider; a must-refetch empties the Collection, so the position at offset -1 is judged by the resumed request's offset, not by rows; no retried snapshot attempt or persisted resume; changes only to rows a load returned; on-demand mode only.`,
}

// The history grammar. Ids 1 to 4 are the provider's rows. A change's target
// indexes the rows that fulfilled loads returned and that still exist, so a
// change always concerns a row the law speaks about.
type Id = 1 | 2 | 3 | 4
type Step =
  | { kind: `deliver` }
  | { kind: `reset` }
  | { kind: `change`; target: number; op: `update` | `delete` }
  | { kind: `load`; ids: Array<Id>; fail: boolean }
type History = { method: `GET` | `POST`; steps: Array<Step> }

type Action =
  | { kind: `deliver` }
  | { kind: `reset` }
  | { kind: `change`; id: Id; op: `update` | `delete` }
  | { kind: `load`; ids: Array<Id>; fail: boolean }
type Plan = { method: `GET` | `POST`; actions: Array<Action> }

const ids: Array<Id> = [1, 2, 3, 4]
const initialName = (id: Id) => `row-${id}`

const histories: fc.Arbitrary<History> = fc.record({
  method: fc.constantFrom(`GET` as const, `POST` as const),
  steps: fc.array(
    fc.oneof(
      fc.record({ kind: fc.constant(`deliver` as const) }),
      fc.record({ kind: fc.constant(`reset` as const) }),
      fc.record({
        kind: fc.constant(`change` as const),
        target: fc.nat({ max: 3 }),
        op: fc.constantFrom(`update` as const, `delete` as const),
      }),
      fc.record({
        kind: fc.constant(`load` as const),
        ids: fc.subarray(ids, { minLength: 1 }),
        fail: fc.boolean(),
      }),
    ),
    { maxLength: 8 },
  ),
})

// A change with no row to target is dropped; a final delivery lets the
// stream catch up, so every history ends with a judged state.
function resolveHistory(history: History): Plan {
  const existing = new Set<Id>(ids)
  const returned = new Set<Id>()
  const actions: Array<Action> = []
  for (const step of history.steps) {
    if (step.kind === `load`) {
      if (!step.fail)
        for (const id of step.ids) if (existing.has(id)) returned.add(id)
      actions.push(step)
    } else if (step.kind === `change`) {
      const targets = ids.filter((id) => returned.has(id) && existing.has(id))
      if (targets.length === 0) continue
      const id = targets[step.target % targets.length]!
      if (step.op === `delete`) existing.delete(id)
      actions.push({ kind: `change`, id, op: step.op })
    } else {
      // A must-refetch empties the Collection, so no row is loaded after it.
      if (step.kind === `reset`) returned.clear()
      actions.push(step)
    }
  }
  actions.push({ kind: `deliver` })
  return { method: history.method, actions }
}

// The model: the provider's rows and the ids that fulfilled loads returned.
// An update appends `'` to the row's name; a delete removes it.
type Outcome = { ok: true } | { ok: false; status: number }
type Rows = Array<[Id, string | null]>
type Expected = Array<{ checkpoint: string; value: Outcome | Rows | string }>

// The provider's head starts at offset 10, and each change takes the next
// offset. The stream's position is the offset its next request asks for.
const firstHead = 10
const offsetOf = (head: number) => `${head}_0`

function model(plan: Plan): Expected {
  const rows = new Map<Id, string>(ids.map((id) => [id, initialName(id)]))
  const returned = new Set<Id>()
  const expected: Expected = []
  let head = firstHead
  let position = `now`
  for (const [index, action] of plan.actions.entries()) {
    if (action.kind === `load`) {
      if (action.fail)
        expected.push({
          checkpoint: `load ${index}`,
          value: { ok: false, status: 400 },
        })
      else {
        for (const id of action.ids) if (rows.has(id)) returned.add(id)
        expected.push({ checkpoint: `load ${index}`, value: { ok: true } })
        if (position === `now`) position = offsetOf(head)
      }
      expected.push({ checkpoint: `resume ${index}`, value: position })
    } else if (action.kind === `change`) {
      head++
      if (action.op === `delete`) rows.delete(action.id)
      else rows.set(action.id, `${rows.get(action.id)}'`)
    } else if (action.kind === `reset`) {
      returned.clear()
      position = `-1`
    } else {
      position = offsetOf(head)
      expected.push({
        checkpoint: `deliver ${index}`,
        value: ids.map((id) => [
          id,
          returned.has(id) ? (rows.get(id) ?? null) : null,
        ]),
      })
    }
  }
  return expected
}

// Reach, from the plan alone. The stream is at `now` until its first
// delivery or fulfilled load; a change is pending from its commit until the
// next delivery.
const states = [
  `change after a load at now`,
  `load over a pending change to another row`,
  `failed load from a live position`,
  `POST load from a live position`,
  `change after a load following a must-refetch`,
] as const
const measured = [`load at now`, `load following a must-refetch`] as const

function reached(plan: Plan): Array<string> {
  const entered = new Set<string>()
  let positioned = false
  let loadedAtNow = false
  // After a must-refetch the stream is at `-1` until its next answer.
  let atStart = false
  let loadedAtStart = false
  let pending = new Set<Id>()
  for (const action of plan.actions) {
    if (action.kind === `deliver`) {
      positioned = true
      loadedAtNow = false
      atStart = false
      loadedAtStart = false
      pending = new Set()
    } else if (action.kind === `reset`) {
      atStart = true
      loadedAtStart = false
      pending = new Set()
    } else if (action.kind === `change`) {
      pending.add(action.id)
      if (loadedAtNow) entered.add(`change after a load at now`)
      if (loadedAtStart)
        entered.add(`change after a load following a must-refetch`)
    } else if (atStart && !action.fail) {
      entered.add(`load following a must-refetch`)
      loadedAtStart = true
    } else if (!positioned) {
      if (!action.fail) {
        entered.add(`load at now`)
        loadedAtNow = true
        positioned = true
      }
    } else if (action.fail) entered.add(`failed load from a live position`)
    else {
      if ([...pending].some((id) => !action.ids.includes(id)))
        entered.add(`load over a pending change to another row`)
      if (plan.method === `POST`) entered.add(`POST load from a live position`)
    }
  }
  return [...entered]
}

// Constructed histories keep the generated method or steps where the state
// leaves them free.
const constructed = [
  {
    name: `change after a load at now`,
    enters: [`change after a load at now`],
    build: (base: History): History => ({
      method: base.method,
      steps: [
        { kind: `load`, ids: [1, 2], fail: false },
        { kind: `change`, target: 0, op: `update` },
        { kind: `deliver` },
      ],
    }),
  },
  {
    name: `load over a pending change to another row`,
    enters: [`load over a pending change to another row`],
    build: (base: History): History => ({
      method: base.method,
      steps: [
        { kind: `load`, ids: [1], fail: false },
        { kind: `deliver` },
        {
          kind: `change`,
          target: 0,
          op: base.steps.length % 2 === 0 ? `delete` : `update`,
        },
        { kind: `load`, ids: [2, 3], fail: false },
      ],
    }),
  },
  {
    name: `failed load from a live position`,
    enters: [`failed load from a live position`],
    build: (base: History): History => ({
      method: base.method,
      steps: [{ kind: `deliver` }, { kind: `load`, ids: [4], fail: true }],
    }),
  },
  {
    name: `change after a load following a must-refetch`,
    enters: [`change after a load following a must-refetch`],
    build: (base: History): History => ({
      method: base.method,
      steps: [
        { kind: `load`, ids: [1], fail: false },
        { kind: `deliver` },
        { kind: `reset` },
        { kind: `load`, ids: [1, 2], fail: false },
        { kind: `change`, target: 0, op: `update` },
        { kind: `load`, ids: [3], fail: false },
        { kind: `deliver` },
      ],
    }),
  },
  {
    name: `POST load from a live position`,
    enters: [`POST load from a live position`],
    build: (base: History): History => ({
      method: `POST`,
      steps: [
        { kind: `deliver` },
        { kind: `load`, ids: [1], fail: false },
        ...base.steps.slice(0, 6),
      ],
    }),
  },
]

// The production driver. The provider is a log of changes with offsets and
// transaction ids over the same rows; it answers what each request asks.
type Pending = {
  url: URL
  snapshot: boolean
  aborted: boolean
  respond: (response: Response) => void
}
type Change = { offset: number; txid: number; id: Id; name: string | null }

function controlledProvider() {
  const queued: Array<Pending> = []
  const waiting: Array<{
    snapshot: boolean
    resolve: (request: Pending) => void
  }> = []
  const active = new Set<() => void>()
  const fetchClient: typeof fetch = (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(String(input))
      const request: Pending = {
        url,
        snapshot:
          init?.method === `POST` || url.searchParams.has(`subset__where`),
        aborted: false,
        respond: (response) => {
          release()
          resolve(response)
        },
      }
      const signal = init?.signal
      const abort = () => {
        request.aborted = true
        release()
        reject(
          signal?.reason ?? new DOMException(`Request aborted`, `AbortError`),
        )
      }
      const release = () => {
        signal?.removeEventListener(`abort`, abort)
        active.delete(abort)
        const index = queued.indexOf(request)
        if (index >= 0) queued.splice(index, 1)
      }
      if (signal?.aborted) return abort()
      signal?.addEventListener(`abort`, abort, { once: true })
      active.add(abort)
      const index = waiting.findIndex(
        (waiter) => waiter.snapshot === request.snapshot,
      )
      if (index >= 0) waiting.splice(index, 1)[0]!.resolve(request)
      else queued.push(request)
    })
  return {
    fetchClient,
    take: (snapshot: boolean): Promise<Pending> => {
      const index = queued.findIndex((request) => request.snapshot === snapshot)
      if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]!)
      return new Promise((resolve) => waiting.push({ snapshot, resolve }))
    },
    close: () => {
      for (const abort of [...active]) abort()
    },
  }
}

const value = (id: Id, name: string | null) =>
  name === null ? { id: String(id) } : { id: String(id), name }

let answers = 0

// The provider's shape: its handle and the offset where its log starts. A
// must-refetch replaces both; `-1` asks for the whole log of the shape.
type Shape = { handle: string; start: number }

function liveAnswer(
  log: Array<Change>,
  head: number,
  shape: Shape,
  url: URL,
): Response {
  const requested = url.searchParams.get(`offset`)
  const after =
    requested === `now`
      ? head
      : requested === `-1`
        ? shape.start
        : Number(requested?.split(`_`)[0] ?? head)
  const messages = [
    ...log
      .filter((change) => change.offset > after)
      .map((change) => ({
        key: String(change.id),
        value: value(change.id, change.name),
        headers: {
          operation: change.name === null ? `delete` : `update`,
          txids: [change.txid],
        },
      })),
    { headers: { control: `up-to-date` } },
  ]
  // A cursor the client has seen before marks a cached replay, whose
  // up-to-date it ignores, so each answer gets a new one.
  return new Response(JSON.stringify(messages), {
    headers: {
      ...headers(head),
      'electric-handle': shape.handle,
      'electric-cursor': String(++answers),
    },
  })
}

function snapshotAnswer(
  rows: Map<Id, string>,
  loaded: Array<Id>,
  shape: Shape,
  head: number,
  nextTxid: number,
  mark: number,
): Response {
  const { 'electric-schema': schema } = headers(head)
  return new Response(
    JSON.stringify({
      metadata: {
        xmin: String(nextTxid),
        xmax: String(nextTxid),
        xip_list: [],
        database_lsn: String(head),
        snapshot_mark: mark,
      },
      data: loaded
        .filter((id) => rows.has(id))
        .map((id) => ({
          key: String(id),
          value: value(id, rows.get(id)!),
          headers: { operation: `insert` },
        })),
    }),
    {
      headers: {
        'content-type': `application/json`,
        'electric-handle': shape.handle,
        'electric-offset': `${head}_0`,
        'electric-schema': schema,
        'electric-snapshot': `true`,
      },
    },
  )
}

const errorText = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

let sequence = 0
async function drive(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const http = controlledProvider()
  const collection = createCollection(
    electricCollectionOptions<Item>({
      id: `snapshot-offset-${++sequence}`,
      shapeOptions: {
        url: `http://test-url/snapshot-offset-${sequence}`,
        params: { table: `rows` },
        fetchClient: http.fetchClient,
        subsetMethod: plan.method,
        backoffOptions: { initialDelay: 1, maxDelay: 2, multiplier: 1 },
      },
      syncMode: `on-demand`,
      startSync: true,
      getKey: (row) => row.id,
    }),
  )
  const rows = new Map<Id, string>(ids.map((id) => [id, initialName(id)]))
  const log: Array<Change> = []
  let head = firstHead
  let nextTxid = 100
  let shape: Shape = { handle: `shape`, start: head }
  await withElectricCleanup(async () => {
    try {
      let live = await atCheckpoint(http.take(false), `first live request`)
      for (const [index, action] of plan.actions.entries()) {
        if (action.kind === `change`) {
          const name = action.op === `delete` ? null : `${rows.get(action.id)}'`
          if (name === null) rows.delete(action.id)
          else rows.set(action.id, name)
          log.push({ offset: ++head, txid: nextTxid++, id: action.id, name })
        } else if (action.kind === `deliver`) {
          if (live.aborted)
            live = await atCheckpoint(http.take(false), `live request`)
          live.respond(liveAnswer(log, head, shape, live.url))
          // The client sends its next live request only after it has
          // processed this answer.
          live = await atCheckpoint(http.take(false), `next live request`)
          observe(
            `deliver ${index}`,
            ids.map((id) => [id, collection.get(id)?.name ?? null]),
          )
        } else if (action.kind === `reset`) {
          if (live.aborted)
            live = await atCheckpoint(http.take(false), `live request`)
          shape = { handle: `shape-${index}`, start: head }
          live.respond(
            new Response(
              JSON.stringify([{ headers: { control: `must-refetch` } }]),
              {
                status: 409,
                headers: {
                  'content-type': `application/json`,
                  'electric-handle': shape.handle,
                },
              },
            ),
          )
          live = await atCheckpoint(
            http.take(false),
            `request after must-refetch`,
          )
        } else {
          // An id no row has keeps each load's predicate distinct, so no
          // load is deduplicated into an earlier one.
          const loading = collection._sync.loadSubset({
            where: new IR.Func(`in`, [
              new IR.PropRef([`id`]),
              new IR.Value([...action.ids, 100 + index]),
            ]),
          })
          const outcome = Promise.resolve(loading).then(
            (): Outcome => ({ ok: true }),
            (error: unknown): Outcome | { ok: false; error: string } => {
              const status = (error as { status?: unknown } | null)?.status
              return typeof status === `number`
                ? { ok: false, status }
                : { ok: false, error: errorText(error) }
            },
          )
          const request = await atCheckpoint(
            http.take(true),
            `snapshot request`,
          )
          request.respond(
            action.fail
              ? new Response(JSON.stringify({ message: `Invalid request` }), {
                  status: 400,
                  headers: { 'content-type': `application/json` },
                })
              : snapshotAnswer(
                  rows,
                  action.ids,
                  shape,
                  head,
                  nextTxid,
                  index + 1,
                ),
          )
          observe(
            `load ${index}`,
            await atCheckpoint(outcome, `load completion`),
          )
          // The snapshot paused the held live request; the stream resumes
          // with a new one.
          live = await atCheckpoint(http.take(false), `resumed live request`)
          observe(`resume ${index}`, live.url.searchParams.get(`offset`))
        }
      }
    } catch (error) {
      observe(`error`, errorText(error))
    }
  }, [
    { label: `collection`, release: () => collection.cleanup() },
    { label: `provider`, release: () => http.close() },
  ])
}

function check(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
) {
  const error = trace.find((observation) => observation.checkpoint === `error`)
  if (error)
    return violation(
      `error`,
      `the driver stopped: ${String(error.value)}`,
      offsetLaw.statement,
    )
  for (const { checkpoint, value: owed } of expected) {
    const observed = trace.find(
      (observation) => observation.checkpoint === checkpoint,
    )
    const verdict = differs(
      checkpoint,
      offsetLaw.statement,
      observed?.value,
      owed,
    )
    if (verdict) return verdict
  }
  return pass
}

// Wrong answers the check must reject: a change that a load let the stream
// skip, and a failed snapshot reported as fulfilled.
const replaceAt = (
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  change: (value: unknown) => unknown,
) =>
  trace.map((observation) =>
    observation.checkpoint === checkpoint
      ? { ...observation, value: change(observation.value) }
      : observation,
  )

oracleProperty({
  id: `electric.snapshot-offset`,
  law: offsetLaw,
  owns: [`src/electric.ts#electricCollectionOptions`],
  histories: {
    arbitrary: histories,
    states,
    measured,
    runs: 40,
    fixedSeeds: [20261221],
    bases: 2,
    constructed,
  },
  resolve: resolveHistory,
  model,
  reached,
  driver: drive,
  check,
  calibrations: [
    {
      name: `a resume from the snapshot's offset after a must-refetch`,
      law: offsetLaw.statement,
      history: { constructed: `change after a load following a must-refetch` },
      corrupt: (trace) => replaceAt(trace, `resume 3`, () => `11_0`),
    },
    {
      name: `a change skipped by a load`,
      law: offsetLaw.statement,
      history: { constructed: `load over a pending change to another row` },
      corrupt: (trace) =>
        replaceAt(trace, `deliver 4`, (rows) =>
          (rows as Rows).map(([id, name]) =>
            id === 1 ? [id, initialName(1)] : [id, name],
          ),
        ),
    },
    {
      name: `a change lost after a load at now`,
      law: offsetLaw.statement,
      history: { constructed: `change after a load at now` },
      corrupt: (trace) =>
        replaceAt(trace, `deliver 2`, (rows) =>
          (rows as Rows).map(([id, name]) =>
            id === 1 ? [id, initialName(1)] : [id, name],
          ),
        ),
    },
    {
      name: `a failed snapshot reported as fulfilled`,
      law: offsetLaw.statement,
      history: { constructed: `failed load from a live position` },
      corrupt: (trace) => replaceAt(trace, `load 1`, () => ({ ok: true })),
    },
  ],
})
