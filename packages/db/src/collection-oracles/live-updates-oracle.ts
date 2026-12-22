/**
 * This oracle owns a collection adapter's promise that a live query over its
 * collection follows backend writes: its public rows become the backend's
 * rows that its filters select, and its change callbacks report exactly how
 * they got there. It owns the adapter entries that its caller names in
 * `owns`.
 *
 * ```ts
 * const adults = createLiveQueryCollection((q) => q.from({ user: users }).where(({ user }) => gte(user.age, 18)))
 * adults.subscribeChanges(record, { includeInitialState: true })
 * await mutations.insertUser(owned)            // → an insert event, then the row
 * await mutations.updateUser(owned.id, { age: 12 })
 *                                              // → a delete event: the row left the filter
 * ```
 *
 * Why can an adapter get this wrong? An adapter turns backend changes into
 * sync messages: it may drop a change for a key it has not loaded, apply an
 * update as an insert of a row it already holds, lose the fields an update
 * did not name, or keep a deleted row after a refetch. Each shows in the
 * public rows or in the events, which a user's UI applies one by one.
 *
 * The law: for every generated write history (test-owned Users inserted,
 * updated and deleted through the consumer's `mutations`, under a live query
 * with generated filters and a `subscribeChanges` subscription with the
 * initial state), (a) applying each callback's events in order to the
 * previous callback's rows gives the rows at that callback, each event's key
 * is its row's key, an insert is for an absent key, an update or delete for
 * a present one, and `previousValue` and a deleted value are the prior row;
 * (b) once each write settles, the public rows are exactly the fixture rows
 * and the owned rows as the history left them, selected by the filters, with
 * no field outside the schema but the live-query virtual properties, and
 * the callbacks so far rebuild them; (c) after `unsubscribe()`, no callback
 * runs. Authority: the persisted hosts' notification law
 * (`expectNotificationHistory`), a maintainer decision recorded in the
 * coverage map, and the live-query guide's filter semantics. A write must
 * reach the collection within ten seconds.
 *
 * The histories are generated: each picks the source mode, up to two
 * filters (most of them age comparisons, the rest of the predicates
 * grammar), and one to six writes. A write
 * inserts an owned User with generated values, or updates or deletes an
 * owned User by index (skipped when none exists). An update or delete may
 * also load another subset of the same collection as soon as the backend
 * accepts it, before the change reaches the collection (a filter on an id
 * no row holds, so the load returns nothing and repairs nothing): the
 * change must still arrive. Constructed histories
 * enter the states the law turns on: a row that enters the filter, a row
 * that leaves it, an update within it, an insert outside it, a delete of a
 * selected row, several writes in a row, a write after `unsubscribe()`
 * that the query would report, and an on-demand load right after a write
 * that takes a selected row out. The persisted hosts'
 * regression is a fixed history of the same grammar. The model
 * (live-updates-model-oracle.ts) computes the rows after each write; the
 * driver (live-updates-driver.ts) writes and observes; the shared judgment
 * compares them at every settled checkpoint.
 *
 * Limits: no public receipt shows that a remote write reached the
 * collection, so (b) is polled until it holds or the ten seconds pass, and
 * a late delivery shows as a timeout; fixture rows are never written; writes
 * run one at a time, each settling before the next, so concurrent writes
 * and the batching of their callbacks are not judged; Posts and Comments
 * are not written. The law promises delivery to the collection a history
 * reads, so the driver waits until every on-demand collection drops a
 * removed owned row before the next history starts. An on-demand preload
 * served from an already-covered subset reflects the collection's current
 * rows; whether it should also reflect backend writes made outside the
 * collection is an open question, not a promise.
 */
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '@tanstack/oracles'
import { encodeUser, observeLiveUpdates } from './live-updates-driver.js'
import {
  judgeLiveUpdates,
  liveObservations,
  liveRowsAt,
  liveUpdateRegressions,
  resolveWrites,
  settledCheckpoint,
  usersAt,
} from './live-updates-model-oracle.js'
import { EXTRA_FIELDS } from './predicates-driver.js'
import { sameValue } from './pagination-model-oracle.js'
import { predicateArbitrary } from './predicates-oracle.js'
import type { Observation } from '@tanstack/oracles'
import type { CollectionOracleOptions } from './options.js'
import type {
  LiveCallback,
  LiveObservations,
  LiveUpdatesHistory,
  LiveWrite,
  OwnedUserValues,
} from './live-updates-model-oracle.js'
import type { EncodedRow } from './predicates-model-oracle.js'
import type { GetCollectionOracleConfig } from './types.js'

const liveUpdatesLaw = {
  statement: `For every generated write history under a filtered live query with a subscribeChanges subscription that includes the initial state: (a) applying each callback's events in order to the previous callback's rows gives the rows at that callback, each event's key is its row's key, an insert is for an absent key, an update or delete for a present one, and previousValue and a deleted value are the prior row; (b) once each write settles, the public rows are exactly the fixture rows and the owned rows as the history left them, selected by the filters, with no field outside the schema but the live-query virtual properties, and the callbacks so far rebuild them; (c) after unsubscribe(), no callback runs.`,
  authority: `The persisted hosts' notification law (expectNotificationHistory), a maintainer decision recorded in the coverage map under "Shared e2e suites"; the TanStack DB live-query guide, "Where Clauses" and "Comparison semantics"; live-query guide, "Virtual properties"; Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: a public row carries no field outside its schema but the live-query virtual properties; Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: a write reaches the collection within ten seconds.`,
  limits: `No public receipt shows that a remote write reached the collection, so (b) is polled until it holds or the ten seconds pass; fixture rows are never written; writes run one at a time, so concurrent writes and callback batching are not judged; Posts and Comments are not written; the law promises delivery to the collection a history reads, so the driver waits until every on-demand collection drops a removed owned row before the next history; an on-demand preload served from an already-covered subset reflects the collection's current rows, and whether it should also reflect backend writes made outside the collection is an open question, not a promise.`,
}

// The history grammar. Writes and filters draw ages mostly from one small
// set that straddles the fixture's range, so a write often moves a row into
// or out of a filter.
const ages = fc.oneof(
  {
    arbitrary: fc.constantFrom(17, 18, 40, 41, 65, 150),
    weight: 3,
  },
  { arbitrary: fc.integer({ min: -5, max: 160 }), weight: 1 },
)
const insertValues: fc.Arbitrary<Required<OwnedUserValues>> = fc.record({
  age: ages,
  isActive: fc.boolean(),
  name: fc.integer({ min: 0, max: 9 }),
  email: fc.boolean(),
})
// Most updates change the age, the field that the age filters below read.
const updateValues: fc.Arbitrary<OwnedUserValues> = fc.oneof(
  {
    arbitrary: fc.record(
      {
        age: ages,
        isActive: fc.boolean(),
        name: fc.integer({ min: 0, max: 9 }),
        email: fc.boolean(),
      },
      { requiredKeys: [`age`] },
    ),
    weight: 3,
  },
  {
    arbitrary: fc.record(
      {
        age: ages,
        isActive: fc.boolean(),
        name: fc.integer({ min: 0, max: 9 }),
        email: fc.boolean(),
      },
      { requiredKeys: [] },
    ),
    weight: 1,
  },
)
// Most filters compare the age, so a write can cross them.
const ageFilters = fc.record({
  kind: fc.constant(`compare` as const),
  op: fc.constantFrom(
    `eq` as const,
    `gt` as const,
    `gte` as const,
    `lt` as const,
    `lte` as const,
  ),
  field: fc.constant(`age`),
  value: ages,
})
const userFilters = fc.oneof(
  { arbitrary: ageFilters, weight: 3 },
  { arbitrary: predicateArbitrary(`users`), weight: 1 },
)
const writeArbitrary: fc.Arbitrary<LiveWrite> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant(`insert` as const),
      values: insertValues,
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record(
      {
        kind: fc.constant(`update` as const),
        target: fc.integer({ min: 0, max: 3 }),
        values: updateValues,
        loadAfter: fc.constant(true as const),
      },
      { requiredKeys: [`kind`, `target`, `values`] },
    ),
    weight: 4,
  },
  {
    arbitrary: fc.record(
      {
        kind: fc.constant(`delete` as const),
        target: fc.integer({ min: 0, max: 3 }),
        loadAfter: fc.constant(true as const),
      },
      { requiredKeys: [`kind`, `target`] },
    ),
    weight: 1,
  },
)

export const liveUpdateHistories: fc.Arbitrary<LiveUpdatesHistory> = fc.record({
  mode: fc.constantFrom(`onDemand` as const, `eager` as const),
  wheres: fc.oneof(
    { arbitrary: fc.array(userFilters, { maxLength: 0 }), weight: 1 },
    {
      arbitrary: fc.array(userFilters, { minLength: 1, maxLength: 2 }),
      weight: 2,
    },
  ),
  writes: fc.array(writeArbitrary, { minLength: 1, maxLength: 6 }),
})

// The states the law turns on, read from the history and the model.
const states = [
  `row enters the filter`,
  `row leaves the filter`,
  `update within the filter`,
  `insert outside the filter`,
  `delete of a selected row`,
  `several writes`,
  `write after unsubscribe`,
  `load right after a write`,
] as const

interface Expected {
  observed: LiveObservations | undefined
}

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value

const observationsOf = (trace: ReadonlyArray<Observation>) =>
  liveObservations((checkpoint) => valueAt(trace, checkpoint))

function model(
  _history: LiveUpdatesHistory,
  trace: ReadonlyArray<Observation>,
): Expected {
  return { observed: observationsOf(trace) }
}

function reachedStates(
  history: LiveUpdatesHistory,
  trace: ReadonlyArray<Observation>,
  { observed }: Expected,
): Array<string> {
  if (observed === undefined) return []
  // Law (c) can fail only when a write the query would report follows
  // unsubscribe(): the driver's probe, once the query held it.
  const probed = valueAt(trace, `probe after unsubscribe`) != null
  const { fixtureUsers, ownedIds } = observed
  const selectedAt = (step: number) =>
    new Map(
      liveRowsAt(history, fixtureUsers, ownedIds, step, encodeUser).map(
        (row) => [row.id as string, row],
      ),
    )
  const reached = new Set<string>()
  const writes = resolveWrites(history)
  for (const [index, write] of writes.entries()) {
    if (write.kind === `skip`) continue
    const id = ownedIds[write.owned]!
    const before = selectedAt(index).get(id)
    const after = selectedAt(index + 1).get(id)
    if (write.kind === `insert` && after === undefined)
      reached.add(`insert outside the filter`)
    if (write.kind === `update`) {
      const existed = usersAt(
        history,
        fixtureUsers,
        ownedIds,
        index,
        encodeUser,
      )
      if (existed.some((row) => row.id === id)) {
        if (before === undefined && after !== undefined)
          reached.add(`row enters the filter`)
        if (before !== undefined && after === undefined)
          reached.add(`row leaves the filter`)
        if (before && after && !sameValue(before, after))
          reached.add(`update within the filter`)
      }
    }
    if (write.kind === `delete` && before !== undefined)
      reached.add(`delete of a selected row`)
    // An on-demand load issued while the write that changes a selected row
    // is still on its way to the collection: the load must not let the
    // collection skip that change.
    const source = history.writes[index]!
    if (
      history.mode === `onDemand` &&
      history.wheres.length > 0 &&
      (source.kind === `update` || source.kind === `delete`) &&
      source.loadAfter === true &&
      before !== undefined &&
      (after === undefined || !sameValue(before, after))
    )
      reached.add(`load right after a write`)
  }
  if (writes.filter((write) => write.kind !== `skip`).length >= 3)
    reached.add(`several writes`)
  if (probed) reached.add(`write after unsubscribe`)
  return [...reached]
}

// Constructed histories: each keeps what the state does not constrain. The
// filter `age >= 40` splits the generated ages.
const ageAtLeast40 = {
  kind: `compare`,
  op: `gte`,
  field: `age`,
  value: 40,
} as const
const baseValues = (base: LiveUpdatesHistory): Required<OwnedUserValues> => {
  const first = base.writes.find((write) => write.kind === `insert`)
  return first?.kind === `insert`
    ? first.values
    : { age: 50, isActive: true, name: 1, email: true }
}
const filtered = (
  base: LiveUpdatesHistory,
  writes: Array<LiveWrite>,
): LiveUpdatesHistory => ({
  mode: base.mode,
  wheres: [ageAtLeast40],
  writes,
})

const constructed = [
  {
    name: `row enters the filter`,
    enters: [`row enters the filter`, `insert outside the filter`],
    build: (base: LiveUpdatesHistory): LiveUpdatesHistory =>
      filtered(base, [
        { kind: `insert`, values: { ...baseValues(base), age: 20 } },
        {
          kind: `update`,
          target: 0,
          values: { age: 60 + (baseValues(base).age % 50) },
        },
      ]),
  },
  {
    name: `row leaves the filter`,
    enters: [`row leaves the filter`],
    build: (base: LiveUpdatesHistory): LiveUpdatesHistory =>
      filtered(base, [
        { kind: `insert`, values: { ...baseValues(base), age: 70 } },
        {
          kind: `update`,
          target: 0,
          values: { age: baseValues(base).age % 30 },
        },
      ]),
  },
  {
    name: `update within the filter`,
    enters: [`update within the filter`],
    build: (base: LiveUpdatesHistory): LiveUpdatesHistory =>
      filtered(base, [
        { kind: `insert`, values: { ...baseValues(base), age: 45 } },
        {
          kind: `update`,
          target: 0,
          values: {
            name: (baseValues(base).name + 1) % 10,
            isActive: !baseValues(base).isActive,
          },
        },
      ]),
  },
  {
    name: `delete of a selected row`,
    enters: [`delete of a selected row`],
    build: (base: LiveUpdatesHistory): LiveUpdatesHistory =>
      filtered(base, [
        { kind: `insert`, values: { ...baseValues(base), age: 80 } },
        { kind: `delete`, target: 0 },
      ]),
  },
  {
    name: `several writes`,
    enters: [`several writes`],
    build: (base: LiveUpdatesHistory): LiveUpdatesHistory => ({
      ...base,
      writes: [
        { kind: `insert`, values: baseValues(base) },
        {
          kind: `insert`,
          values: {
            ...baseValues(base),
            name: (baseValues(base).name + 1) % 10,
          },
        },
        {
          kind: `update`,
          target: 0,
          values: { age: (baseValues(base).age + 7) % 150 },
        },
        ...base.writes.slice(0, 2),
      ],
    }),
  },
  {
    // The selected row leaves, by a delete or an update, and another
    // subset loads before the change reaches the on-demand collection.
    name: `load right after a write`,
    enters: [`load right after a write`],
    build: (base: LiveUpdatesHistory): LiveUpdatesHistory => ({
      mode: `onDemand`,
      wheres: [ageAtLeast40],
      // Three tries: the change races its delivery to the collection.
      writes: [
        { kind: `insert`, values: { ...baseValues(base), age: 80 } },
        { kind: `update`, target: 0, values: { age: 20 }, loadAfter: true },
        { kind: `update`, target: 0, values: { age: 70 } },
        { kind: `update`, target: 0, values: { age: 30 }, loadAfter: true },
        { kind: `update`, target: 0, values: { age: 60 } },
        base.writes.length % 2 === 0
          ? { kind: `delete`, target: 0, loadAfter: true }
          : { kind: `update`, target: 0, values: { age: 10 }, loadAfter: true },
      ],
    }),
  },
  {
    // Fixture Users aged 40 or more exist, so the query holds a row to copy.
    name: `write after unsubscribe`,
    enters: [`write after unsubscribe`],
    build: (base: LiveUpdatesHistory): LiveUpdatesHistory =>
      filtered(base, base.writes.slice(0, 3)),
  },
]

function check(
  history: LiveUpdatesHistory,
  trace: ReadonlyArray<Observation>,
  { observed }: Expected,
) {
  for (const failure of [`error`, `cleanup error`]) {
    const message = valueAt(trace, failure)
    if (message !== undefined)
      return violation(
        settledCheckpoint(0),
        `${failure}: ${String(message)}`,
        liveUpdatesLaw.statement,
      )
  }
  if (observed === undefined)
    return violation(
      settledCheckpoint(0),
      `the driver recorded no fixture`,
      liveUpdatesLaw.statement,
    )
  const failure = judgeLiveUpdates(history, observed, encodeUser, sameValue)
  return failure === undefined
    ? pass
    : violation(failure.checkpoint, failure.message, liveUpdatesLaw.statement)
}

// Wrong answers that the check must reject, each on a history it fits.
const replace =
  (checkpoint: string, change: (value: unknown) => unknown) =>
  (trace: ReadonlyArray<Observation>) => {
    const at = trace.findIndex((o) => o.checkpoint === checkpoint)
    if (at === -1) return undefined
    const value = change(structuredClone(trace[at]!.value))
    if (value === undefined) return undefined
    return trace.map((o, i) => (i === at ? { ...o, value } : o))
  }
type Settled = { rows: Array<EncodedRow>; callbacks: number }

const calibrationsFor = (getConfig: GetCollectionOracleConfig) => [
  {
    // A subscription that keeps reporting after unsubscribe(): the real
    // driver with its unsubscribe() skipped.
    name: `a subscription that outlives unsubscribe()`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `write after unsubscribe` },
    driver: (
      history: LiveUpdatesHistory,
      observe: (checkpoint: string, value: unknown) => void,
    ) =>
      observeLiveUpdates(getConfig, history, observe, {
        keepSubscription: true,
      }),
  },
  {
    // A refetch that keeps a deleted row.
    name: `a deleted row kept`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `delete of a selected row` },
    corrupt: (trace: ReadonlyArray<Observation>) => {
      const before = valueAt(trace, settledCheckpoint(1)) as Settled
      return replace(settledCheckpoint(2), (value) => ({
        ...(value as Settled),
        rows: before.rows,
      }))(trace)
    },
  },
  {
    // A load that lets the collection skip the change written before it:
    // the row that left stays.
    name: `a change skipped by a load`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `load right after a write` },
    corrupt: (trace: ReadonlyArray<Observation>) => {
      const before = valueAt(trace, settledCheckpoint(1)) as Settled
      return replace(settledCheckpoint(2), (value) => ({
        ...(value as Settled),
        rows: before.rows,
      }))(trace)
    },
  },
  {
    // An adapter that leaves a backend column outside the schema on the row.
    name: `a field outside the schema`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `update within the filter` },
    corrupt: replace(settledCheckpoint(1), (value) => {
      const settled = value as Settled
      if (settled.rows.length === 0) return undefined
      return {
        ...settled,
        rows: settled.rows.map((row, i) =>
          i === 0 ? { ...row, [EXTRA_FIELDS]: [`internalVersion`] } : row,
        ),
      }
    }),
  },
  {
    name: `an event under another key`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `update within the filter` },
    corrupt: replace(`callbacks`, (value) => {
      const callbacks = value as Array<LiveCallback>
      const last = callbacks.at(-1)?.events[0]
      if (last === undefined) return undefined
      last.key = `${String(last.key)}-wrong`
      return callbacks
    }),
  },
  {
    // The initial state reported under another key.
    name: `an initial-state event under another key`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `update within the filter` },
    corrupt: replace(`callbacks`, (value) => {
      const first = (value as Array<LiveCallback>)[0]?.events[0]
      if (first === undefined) return undefined
      first.key = `${String(first.key)}-wrong`
      return value
    }),
  },
  {
    // An insert event whose value is not the row that was written.
    name: `an insert with a changed value`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `row enters the filter` },
    corrupt: replace(`callbacks`, (value) => {
      const callbacks = value as Array<LiveCallback>
      const insert = callbacks
        .slice(1)
        .flatMap((callback) => callback.events)
        .find((event) => event.type === `insert`)
      if (insert === undefined) return undefined
      insert.value = {
        ...insert.value,
        name: `${String(insert.value.name)}-wrong`,
      }
      return callbacks
    }),
  },
  {
    // A numeric key where the row's key is the string id.
    name: `an event key of another type`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `update within the filter` },
    corrupt: replace(`callbacks`, (value) => {
      const callbacks = value as Array<LiveCallback>
      const event = callbacks.at(-1)?.events[0]
      if (event === undefined) return undefined
      event.key = Number.parseInt(String(event.key), 16)
      return callbacks
    }),
  },
  {
    // An update reported as an insert of a row the query already holds.
    name: `an update reported as an insert`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `update within the filter` },
    corrupt: replace(`callbacks`, (value) => {
      const callbacks = value as Array<LiveCallback>
      const update = callbacks
        .flatMap((callback) => callback.events)
        .find((event) => event.type === `update`)
      if (update === undefined) return undefined
      update.type = `insert`
      return callbacks
    }),
  },
  {
    // An update whose previousValue is the new row, as a mutable row would give.
    name: `a previousValue that is the new row`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `update within the filter` },
    corrupt: replace(`callbacks`, (value) => {
      const callbacks = value as Array<LiveCallback>
      const update = callbacks
        .flatMap((callback) => callback.events)
        .find((event) => event.type === `update`)
      if (update === undefined) return undefined
      update.previousValue = structuredClone(update.value)
      return callbacks
    }),
  },
  {
    // The rows change but no callback reports the row leaving.
    name: `a silent removal`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `row leaves the filter` },
    corrupt: replace(`callbacks`, (value) => {
      const callbacks = value as Array<LiveCallback>
      const at = callbacks.findIndex((callback) =>
        callback.events.some((event) => event.type === `delete`),
      )
      return at === -1 ? undefined : callbacks.filter((_, i) => i !== at)
    }),
  },
  {
    name: `a callback after unsubscribe`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `write after unsubscribe` },
    corrupt: replace(`callbacks after unsubscribe`, () => 1),
  },
  {
    // An update that drops the fields it did not name.
    name: `an update that loses unnamed fields`,
    law: liveUpdatesLaw.statement,
    history: { constructed: `update within the filter` },
    corrupt: replace(settledCheckpoint(2), (value) => {
      const settled = value as Settled
      const row = settled.rows.find((candidate) =>
        String(candidate.name).startsWith(`Live `),
      )
      if (row === undefined) return undefined
      row.email = null
      row.age = 0
      return settled
    }),
  },
]

/**
 * Register the live-updates oracle against the collections and mutations
 * that `getConfig` returns. `owns` names the adapter code that the oracle
 * judges, as the gap report reads it: write it inline as a literal list.
 */
export function liveUpdatesOracle(
  getConfig: GetCollectionOracleConfig,
  { owns }: CollectionOracleOptions,
): void {
  oracleProperty({
    id: `collection-oracles.live-updates`,
    owns,
    law: liveUpdatesLaw,
    histories: {
      arbitrary: liveUpdateHistories,
      states,
      runs: 25,
      fixedSeeds: [20261214],
      bases: 2,
      constructed,
      fixed: liveUpdateRegressions.map(({ group, name, history }) => ({
        name: `${group} > ${name}`,
        history,
      })),
    },
    model,
    reached: reachedStates,
    driver: (history, observe) =>
      observeLiveUpdates(getConfig, history, observe),
    check,
    calibrations: calibrationsFor(getConfig),
  })
}
