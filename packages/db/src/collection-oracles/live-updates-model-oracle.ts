/**
 * The independent model of `liveUpdatesOracle` (live-updates-oracle.ts), its
 * judgment, and the histories it judges. It imports only the predicates and
 * pagination models, so the persisted hosts' WebView witness runs the same
 * model and judgment.
 *
 * A history reads Users eagerly or on demand through a live query with
 * generated filters, subscribes to its changes with the initial state, and
 * then writes test-owned Users through the consumer's `mutations`: inserts,
 * updates of some fields, and deletes. It never writes a fixture row. The
 * model is the backend's Users after each write, selected by the filters:
 *
 * - (a) Applying each callback's events, in order, to the rows of the
 *   previous callback gives the rows at that callback. An event's key is
 *   its row's id; an insert is for an absent key, an update or delete for a
 *   present one, and `previousValue` and a deleted value are the prior row.
 * - (b) Once a write settles, the public rows are the model's rows, and they
 *   are the rows that the callbacks so far rebuild.
 * - (c) After `unsubscribe()`, no callback runs.
 *
 * No public receipt shows that a remote write has reached a collection, so
 * the driver polls each settled checkpoint until it holds the model's rows
 * or a timeout passes; a late or missing delivery is judged at the timeout.
 */
import { expectedPredicateRows } from './predicates-model-oracle.js'
import type { EncodedRow, Predicate } from './predicates-model-oracle.js'

/** The fields an owned User starts with, or an update sets. */
export interface OwnedUserValues {
  age?: number
  isActive?: boolean
  /** An index of the `Live {i}` names; a name changes the row's text. */
  name?: number
  /** True sets an email, false sets null. */
  email?: boolean
}

/**
 * `target` is an index modulo the owned Users that exist at the write.
 * `loadAfter` loads another subset of the same collection as soon as the
 * backend accepts the write, before the write reaches the collection: a
 * load changes no public row, so the model is the same.
 */
export type LiveWrite =
  | { kind: `insert`; values: Required<OwnedUserValues> }
  | {
      kind: `update`
      target: number
      values: OwnedUserValues
      loadAfter?: true
    }
  | { kind: `delete`; target: number; loadAfter?: true }

export interface LiveUpdatesHistory {
  mode: `eager` | `onDemand`
  wheres: Array<Predicate>
  writes: Array<LiveWrite>
}

/** One change event, as the driver records it. */
export interface LiveEvent {
  type: string
  /** The change's key as the subscription reported it, number or string. */
  key: string | number
  value: EncodedRow
  previousValue?: EncodedRow
}

/** One callback: its events and the query's rows when it ran. */
export interface LiveCallback {
  events: Array<LiveEvent>
  rows: Array<EncodedRow>
}

/** The checkpoint after write `step` settles; 0 is after `preload()`. */
export const settledCheckpoint = (step: number) =>
  step === 0 ? `public rows after preload` : `public rows after write ${step}`

/**
 * An owned User row from its values and id, before encoding. Dates are the
 * same for every owned row, so a row's text and numbers carry the history.
 */
export function ownedUser(id: string, values: Required<OwnedUserValues>) {
  return {
    id,
    name: `Live ${values.name}`,
    email: values.email ? `live${values.name}@example.com` : null,
    age: values.age,
    isActive: values.isActive,
    createdAt: new Date(`2024-03-04T05:06:07.123Z`),
    metadata: null,
    deletedAt: null,
  }
}

/** Apply `values` to an owned User, as an update with those fields does. */
export function updatedUser<T extends ReturnType<typeof ownedUser>>(
  row: T,
  values: OwnedUserValues,
): Partial<T> {
  const changes: Partial<ReturnType<typeof ownedUser>> = {}
  if (values.age !== undefined) changes.age = values.age
  if (values.isActive !== undefined) changes.isActive = values.isActive
  if (values.name !== undefined) changes.name = `Live ${values.name}`
  if (values.email !== undefined)
    changes.email = values.email ? `live${values.name ?? 0}@example.com` : null
  return changes as Partial<T>
}

/**
 * The effective writes: each update and delete resolved to the owned
 * insert it targets (its index among the history's inserts), or skipped
 * when no owned User exists at that point.
 */
export function resolveWrites(
  history: LiveUpdatesHistory,
): Array<
  | { kind: `insert`; owned: number; values: Required<OwnedUserValues> }
  | { kind: `update`; owned: number; values: OwnedUserValues }
  | { kind: `delete`; owned: number }
  | { kind: `skip` }
> {
  const live: Array<number> = []
  let inserts = 0
  return history.writes.map((write) => {
    if (write.kind === `insert`) {
      live.push(inserts)
      return { kind: `insert`, owned: inserts++, values: write.values }
    }
    if (live.length === 0) return { kind: `skip` }
    const at = write.target % live.length
    const owned = live[at]!
    if (write.kind === `delete`) {
      live.splice(at, 1)
      return { kind: `delete`, owned }
    }
    return { kind: `update`, owned, values: write.values }
  })
}

/** Encode an owned User as the driver encodes rows. */
export type EncodeUser = (row: ReturnType<typeof ownedUser>) => EncodedRow

/** Every backend User after the first `step` writes. */
export function usersAt(
  history: LiveUpdatesHistory,
  fixtureUsers: ReadonlyArray<EncodedRow>,
  ownedIds: ReadonlyArray<string>,
  step: number,
  encode: EncodeUser,
): Array<EncodedRow> {
  const owned = new Map<number, ReturnType<typeof ownedUser>>()
  for (const write of resolveWrites(history).slice(0, step)) {
    if (write.kind === `insert`)
      owned.set(write.owned, ownedUser(ownedIds[write.owned]!, write.values))
    if (write.kind === `update`) {
      const row = owned.get(write.owned)!
      owned.set(write.owned, { ...row, ...updatedUser(row, write.values) })
    }
    if (write.kind === `delete`) owned.delete(write.owned)
  }
  return [...fixtureUsers, ...[...owned.values()].map(encode)]
}

/** The rows the query owes after the first `step` writes. */
export function liveRowsAt(
  history: LiveUpdatesHistory,
  fixtureUsers: ReadonlyArray<EncodedRow>,
  ownedIds: ReadonlyArray<string>,
  step: number,
  encode: EncodeUser,
): Array<EncodedRow> {
  return expectedPredicateRows(
    { table: `users`, wheres: history.wheres, order: null },
    usersAt(history, fixtureUsers, ownedIds, step, encode),
  ).map(([, row]) => row)
}

const byId = (a: EncodedRow, b: EncodedRow) =>
  String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0

/** Rows as a set keyed by id, for comparison. */
export const sortedRows = (rows: ReadonlyArray<EncodedRow>) =>
  [...rows].sort(byId)

/**
 * Rebuild the rows from the callbacks, checking each event against the rows
 * so far. Returns the rows, or a failure message.
 */
export function replayCallbacks(
  callbacks: ReadonlyArray<LiveCallback>,
  sameValue: (left: unknown, right: unknown) => boolean,
): { rows: Array<EncodedRow> } | { failure: string } {
  const state = new Map<string | number, EncodedRow>()
  for (const [index, callback] of callbacks.entries()) {
    for (const event of callback.events) {
      const prior = state.get(event.key)
      if (event.key !== event.value.id)
        return {
          failure: `callback ${index}: event key ${event.key} is not its row's id`,
        }
      if (event.type === `insert`) {
        if (prior !== undefined)
          return {
            failure: `callback ${index}: insert of present key ${event.key}`,
          }
        state.set(event.key, event.value)
      } else if (event.type === `update`) {
        if (prior === undefined)
          return {
            failure: `callback ${index}: update of absent key ${event.key}`,
          }
        if (!sameValue(event.previousValue, prior))
          return {
            failure: `callback ${index}: update of ${event.key} has a previousValue that is not the prior row`,
          }
        state.set(event.key, event.value)
      } else if (event.type === `delete`) {
        if (prior === undefined)
          return {
            failure: `callback ${index}: delete of absent key ${event.key}`,
          }
        if (!sameValue(event.value, prior))
          return {
            failure: `callback ${index}: delete of ${event.key} carries a value that is not the prior row`,
          }
        state.delete(event.key)
      } else
        return {
          failure: `callback ${index}: unknown change type ${event.type}`,
        }
    }
    if (!sameValue(sortedRows([...state.values()]), sortedRows(callback.rows)))
      return {
        failure: `callback ${index}: its events do not rebuild the rows at the callback`,
      }
  }
  return { rows: [...state.values()] }
}

/** What the driver records, read back for the judgment. */
export interface LiveObservations {
  fixtureUsers: ReadonlyArray<EncodedRow>
  ownedIds: ReadonlyArray<string>
  /** Rows at `settledCheckpoint(step)`. */
  settled: (step: number) => ReadonlyArray<EncodedRow> | undefined
  /** The number of callbacks that had run when each step settled. */
  callbacksAt: (step: number) => number | undefined
  callbacks: ReadonlyArray<LiveCallback>
  /** Callbacks that ran after `unsubscribe()`. */
  afterUnsubscribe: number | undefined
}

/** The driver's observations, read through `valueAt(checkpoint)`. */
export function liveObservations(
  valueAt: (checkpoint: string) => unknown,
): LiveObservations | undefined {
  const fixtureUsers = valueAt(`fixture`) as Array<EncodedRow> | undefined
  const ownedIds = valueAt(`owned ids`) as Array<string> | undefined
  if (fixtureUsers === undefined || ownedIds === undefined) return undefined
  const settled = (step: number) =>
    valueAt(settledCheckpoint(step)) as
      { rows: Array<EncodedRow>; callbacks: number } | undefined
  return {
    fixtureUsers,
    ownedIds,
    settled: (step) => settled(step)?.rows,
    callbacksAt: (step) => settled(step)?.callbacks,
    callbacks: (valueAt(`callbacks`) ?? []) as Array<LiveCallback>,
    afterUnsubscribe: valueAt(`callbacks after unsubscribe`) as
      number | undefined,
  }
}

/** The shared judgment of laws (a), (b) and (c). */
export function judgeLiveUpdates(
  history: LiveUpdatesHistory,
  observed: LiveObservations,
  encode: EncodeUser,
  sameValue: (left: unknown, right: unknown) => boolean,
): { checkpoint: string; message: string } | undefined {
  for (let step = 0; step <= history.writes.length; step++) {
    const checkpoint = settledCheckpoint(step)
    const rows = observed.settled(step)
    const count = observed.callbacksAt(step)
    if (rows === undefined || count === undefined)
      return { checkpoint, message: `the driver recorded no public rows` }
    const owed = liveRowsAt(
      history,
      observed.fixtureUsers,
      observed.ownedIds,
      step,
      encode,
    )
    if (!sameValue(sortedRows(rows), sortedRows(owed)))
      return {
        checkpoint,
        message: `the public rows are not the backend Users that the filters select`,
      }
    const replayed = replayCallbacks(
      observed.callbacks.slice(0, count),
      sameValue,
    )
    if (`failure` in replayed) return { checkpoint, message: replayed.failure }
    if (!sameValue(sortedRows(replayed.rows), sortedRows(rows)))
      return {
        checkpoint,
        message: `the public rows changed without a callback that reports it`,
      }
  }
  if (observed.afterUnsubscribe !== 0)
    return {
      checkpoint: `after unsubscribe`,
      message: `${String(observed.afterUnsubscribe)} callbacks ran after unsubscribe()`,
    }
  return undefined
}

/**
 * The persisted hosts' named live-update regression, as a history of the
 * same grammar. Its `group` and `name` are a test name in
 * persisted-conformance-manifest.ts.
 */
export const liveUpdateRegressions: ReadonlyArray<{
  group: string
  name: string
  history: LiveUpdatesHistory
}> = [
  {
    group: `Subscription Lifecycle`,
    name: `should receive updates when subscribed`,
    history: {
      mode: `onDemand`,
      wheres: [],
      // The driver deletes the owned User after unsubscribe(), so (c) sees
      // a write that no callback may report.
      writes: [
        {
          kind: `insert`,
          values: { age: 28, isActive: true, name: 0, email: true },
        },
      ],
    },
  },
]
