/**
 * This oracle owns a binding's promise about the rows it shows: after each
 * settled change, an enabled binding exposes exactly the rows of its own
 * live-query Collection, in the Collection's order, with the same keyed
 * state, and findOne exposes the Collection's one row or `undefined`. It
 * checks every settled cut through each framework's conformance driver, and
 * owns the hook that driver mounts.
 *
 * ```ts
 * const h = useLiveQuery((q) => q.from({ p }).orderBy(age))
 * h.data          // → collection.toArray, in that order, after each settled write
 * h.state         // → the Collection's entries, key for key
 * useLiveQuery((q) => q.from({ p }).where(eq(id, `p0`)).findOne()).data
 *                 // → collection.toArray[0], or undefined once p0 is deleted
 * ```
 *
 * Why does an update that changes only `age` matter when the query selects
 * only `id` and `name`? Under `orderBy(age)` it moves a row without changing
 * any selected value. A binding that republishes only when a row's value
 * changes keeps the old order; the Collection has the new one.
 *
 * Two parts make the promise. The *Collection*: each binding is backed by a
 * live-query Collection, which the query engine maintains; what the engine
 * computes belongs to core's query oracles. The *projection*: the binding
 * turns that Collection into its framework's `data` and keyed `state`, and
 * must keep them in step through inserts, updates, deletes, optimistic writes
 * and their settlement, order-only moves, joins, groups and include children.
 *
 * The law, from contract.ts's shared live-query binding law ("an enabled
 * array query exposes row data from its live-query Collection; findOne
 * exposes one row or undefined"):
 *
 * - **binding rows**: for every enabled query shape and every history of
 *   source writes, at each settled cut the binding's `data` equals its
 *   Collection's rows (in order when the query orders them, as a bag
 *   otherwise), its keyed `state` equals the Collection's entries, an
 *   include row's child Collection holds the same rows as the Collection
 *   row's child, and findOne's `data` is the Collection's first row or
 *   `undefined`. An optimistic write is also judged after the framework's
 *   update scope returns and before the server confirms it.
 *
 * The model is the binding's own live-query Collection, read at the same
 * cut: the check compares two public views of one result. Histories pick a
 * query shape (select, where, orderBy, inner join, groupBy with count, a left
 * join to a grouped subquery with coalesce, an include, findOne) over
 * generated people and issues, then apply up to four writes: person inserts,
 * updates of age, team or name, deletes, issue moves and deletes, and an
 * optimistic person insert whose server confirmation replaces it.
 *
 * Limits: the rows a query computes are not judged here; core's query
 * oracles own them (a left join to a grouped subquery is the join result-key
 * oracle's grouped-subquery property). Status and readiness belong to the
 * status oracle, recompilation to the query identity oracle, and
 * publications between settled cuts to their owners.
 */
import fc from 'fast-check'
import { include } from '@tanstack/db'
import { oracleRuns } from '../oracle-config'
import { differs, oracleProperty, pass, violation } from '../oracle-property'
import { selectedRowKeys } from './result-laws'
import { ScenarioLifetime } from './scenario-lifetime'
import { ScenarioSources } from './scenario-sources'
import type { Observation, Verdict } from '../oracle-property'
import type { LiveQueryDriver, LiveQueryHandle, SourceHandle } from './contract'

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

type Shape =
  | `select`
  | `where`
  | `orderBy`
  | `join`
  | `groupBy`
  | `grouped join`
  | `include`
  | `findOne`
type Person = { id: string; name: string; age: number; team: string }
type Issue = { id: string; title: string; userId: string }
type Write =
  | { kind: `insert person`; age: number; team: `a` | `b` }
  | { kind: `update person`; index: number; age: number; team: `a` | `b` }
  | { kind: `rename person`; index: number }
  | { kind: `delete person`; index: number }
  | { kind: `move issue`; index: number; person: number }
  | { kind: `delete issue`; index: number }
  | { kind: `optimistic insert`; age: number }
type RowsHistory = {
  shape: Shape
  ages: Array<number>
  issueOwners: Array<number>
  writes: Array<Write>
}

const anyAge = fc.integer({ min: 18, max: 60 })
const anyTeam = fc.constantFrom<`a` | `b`>(`a`, `b`)
const anyIndex = fc.nat({ max: 3 })
const anyWrite: fc.Arbitrary<Write> = fc.oneof(
  fc.record({
    kind: fc.constant(`insert person` as const),
    age: anyAge,
    team: anyTeam,
  }),
  fc.record({
    kind: fc.constant(`update person` as const),
    index: anyIndex,
    age: anyAge,
    team: anyTeam,
  }),
  fc.record({ kind: fc.constant(`rename person` as const), index: anyIndex }),
  fc.record({ kind: fc.constant(`delete person` as const), index: anyIndex }),
  fc.record({
    kind: fc.constant(`move issue` as const),
    index: anyIndex,
    person: anyIndex,
  }),
  fc.record({ kind: fc.constant(`delete issue` as const), index: anyIndex }),
  fc.record({ kind: fc.constant(`optimistic insert` as const), age: anyAge }),
)
const rowsHistory: fc.Arbitrary<RowsHistory> = fc.record({
  shape: fc.constantFrom<Shape>(
    `select`,
    `where`,
    `orderBy`,
    `join`,
    `groupBy`,
    `grouped join`,
    `include`,
    `findOne`,
  ),
  ages: fc.array(anyAge, { minLength: 1, maxLength: 4 }),
  issueOwners: fc.array(fc.nat({ max: 3 }), { maxLength: 4 }),
  writes: fc.array(anyWrite, { maxLength: 4 }),
})

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------
//
// The plan replays the writes over the generated rows, so each write names a
// row that exists: an index picks among the current people or issues, and a
// write on an empty side is dropped. It also names the states a history
// enters.

type Applied =
  | { kind: `insert`; person: Person }
  | { kind: `update`; person: Person; previous: Person }
  | { kind: `delete`; person: Person }
  | { kind: `issue update`; issue: Issue }
  | { kind: `issue delete`; issue: Issue }
  | { kind: `optimistic`; temp: Person; permanent: Person }

// The ids in order of age, ties by id: a move changes this order.
const ageOrder = (people: ReadonlyArray<Person>) =>
  [...people]
    .sort((a, b) => a.age - b.age || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(({ id }) => id)

function rowsPlan(history: RowsHistory) {
  const people: Array<Person> = history.ages.map((age, at) => ({
    id: `p${at}`,
    name: `Person ${at}`,
    age,
    team: at % 2 === 0 ? `a` : `b`,
  }))
  const issues: Array<Issue> = history.issueOwners.map((owner, at) => ({
    id: `i${at}`,
    title: `Issue ${at}`,
    userId: `p${owner % history.ages.length}`,
  }))
  const initial = { people: [...people], issues: [...issues] }
  let serial = people.length
  const applied: Array<Applied> = []
  const reached = new Set<string>([`shape ${history.shape}`])
  for (const write of history.writes) {
    if (write.kind === `insert person`) {
      const person = {
        id: `p${serial}`,
        name: `Person ${serial++}`,
        age: write.age,
        team: write.team,
      }
      people.push(person)
      applied.push({ kind: `insert`, person })
    } else if (write.kind === `optimistic insert`) {
      const temp = {
        id: `temp${serial}`,
        name: `New ${serial}`,
        age: write.age,
        team: `c`,
      }
      const permanent = { ...temp, id: `p${serial++}` }
      people.push(permanent)
      applied.push({ kind: `optimistic`, temp, permanent })
      reached.add(`optimistic write`)
    } else if (write.kind === `move issue` || write.kind === `delete issue`) {
      if (issues.length === 0 || people.length === 0) continue
      const at = write.index % issues.length
      if (write.kind === `delete issue`) {
        const issue = issues[at]!
        applied.push({ kind: `issue delete`, issue })
        issues.splice(at, 1)
        // An issue whose owner is gone shows in no child or joined row.
        if (people.every((person) => person.id !== issue.userId)) continue
      } else {
        const issue = {
          ...issues[at]!,
          userId: people[write.person % people.length]!.id,
        }
        const moved = issue.userId !== issues[at]!.userId
        issues[at] = issue
        applied.push({ kind: `issue update`, issue })
        // A move to the issue's own owner changes no child or joined row.
        if (!moved) continue
      }
      if (history.shape === `include`) reached.add(`include child change`)
      if (history.shape === `join` || history.shape === `grouped join`)
        reached.add(`joined side change`)
    } else {
      if (people.length === 0) continue
      const at = write.index % people.length
      const previous = people[at]!
      if (write.kind === `delete person`) {
        people.splice(at, 1)
        applied.push({ kind: `delete`, person: previous })
        if (history.shape === `findOne` && at === 0)
          reached.add(`findOne row deleted`)
        continue
      }
      const person =
        write.kind === `rename person`
          ? { ...previous, name: `${previous.name}+` }
          : { ...previous, age: write.age, team: write.team }
      const orderBefore = ageOrder(people)
      people[at] = person
      applied.push({ kind: `update`, person, previous })
      // An order-only move changes the rows' order by age, not only an age.
      if (
        history.shape === `orderBy` &&
        write.kind === `update person` &&
        ageOrder(people).join() !== orderBefore.join()
      )
        reached.add(`order-only move`)
      if (history.shape === `groupBy` && person.team !== previous.team)
        reached.add(`group change`)
    }
  }
  if (applied.length > 0) reached.add(`settled write`)
  return { history, initial, applied, reached }
}
type RowsPlan = ReturnType<typeof rowsPlan>

const SHAPE_STATES = [
  `select`,
  `where`,
  `orderBy`,
  `join`,
  `groupBy`,
  `grouped join`,
  `include`,
  `findOne`,
].map((shape) => `shape ${shape}`)
const STATES = [
  ...SHAPE_STATES,
  `settled write`,
  `optimistic write`,
  `order-only move`,
  `group change`,
  `joined side change`,
  `include child change`,
  `findOne row deleted`,
] as const

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------
//
// The driver mounts the shape through the framework's binding, flushes, and
// at each cut records two public views: the binding's `data` and keyed
// `state`, and its own live-query Collection's `toArray` and entries. Rows
// are plain selected values, enumerable symbol keys included; an include's
// child Collection is recorded as its sorted rows. An optimistic insert also
// records a cut after the framework's update scope returns and before the
// server confirms; the confirmation removes the temporary row and inserts the
// permanent one through sync.

type Plain = Record<string, unknown>
const plain = (row: unknown): Plain | unknown => {
  if (row === null || typeof row !== `object`) return row
  const value = row as Record<PropertyKey, unknown>
  return Object.fromEntries(
    selectedRowKeys(value).map((key) => {
      const field = value[key]
      const name = typeof key === `symbol` ? `@@${String(key)}` : key
      // An include field is a child Collection: record its rows.
      if (
        field !== null &&
        typeof field === `object` &&
        typeof (field as { values?: unknown }).values === `function` &&
        !Array.isArray(field)
      )
        return [
          name,
          {
            child: [...(field as { values: () => Iterable<unknown> }).values()]
              .map(plain)
              .sort(byContent),
          },
        ]
      return [name, plain(field)]
    }),
  )
}
const byContent = (a: unknown, b: unknown) => {
  const left = JSON.stringify(a)
  const right = JSON.stringify(b)
  return left < right ? -1 : left > right ? 1 : 0
}

type View = {
  data: Array<unknown> | { row: unknown } | `undefined`
  state: Array<{ key: unknown; row: unknown }> | `absent`
}
type Cut = {
  binding: View
  collection: View
  /** Whether the binding had a live-query Collection to read at this cut. */
  backed: boolean
  readError?: string
}

const viewOf = (data: unknown, state: unknown): View => ({
  data: Array.isArray(data)
    ? data.map(plain)
    : data === undefined
      ? `undefined`
      : { row: plain(data) },
  state:
    state instanceof Map
      ? [...state.entries()]
          .map(([key, row]) => ({ key, row: plain(row) }))
          .sort(byContent)
      : `absent`,
})

function query(
  driver: LiveQueryDriver,
  shape: Shape,
  people: SourceHandle<Person>,
  issues: SourceHandle<Issue>,
) {
  const { ops } = driver
  return (q: any): any => {
    const from = q.from({ p: people.collection })
    switch (shape) {
      case `select`:
        return from.select(({ p }: any) => ({ id: p.id, name: p.name }))
      case `where`:
        return from
          .where(({ p }: any) => ops.gt(p.age, 30))
          .select(({ p }: any) => ({ id: p.id, name: p.name }))
      case `orderBy`:
        return from
          .orderBy(({ p }: any) => p.age)
          .select(({ p }: any) => ({ id: p.id, name: p.name }))
      case `join`:
        return q
          .from({ i: issues.collection })
          .join({ p: people.collection }, ({ i, p }: any) =>
            ops.eq(i.userId, p.id),
          )
          .select(({ i, p }: any) => ({
            id: i.id,
            title: i.title,
            name: p.name,
          }))
      case `groupBy`:
        return from
          .groupBy(({ p }: any) => p.team)
          .select(({ p }: any) => ({ team: p.team, count: ops.count(p.id) }))
      case `grouped join`: {
        const counts = q
          .from({ i: issues.collection })
          .groupBy(({ i }: any) => i.userId)
          .select(({ i }: any) => ({
            userId: i.userId,
            issueCount: ops.coalesce(ops.count(i.id), 0),
          }))
        return from
          .leftJoin({ c: counts }, ({ p, c }: any) => ops.eq(p.id, c.userId))
          .select(({ p, c }: any) => ({
            name: p.name,
            issueCount: c.issueCount,
          }))
      }
      case `include`:
        return from.select(({ p }: any) => ({
          id: p.id,
          name: p.name,
          issues: include(
            q
              .from({ i: issues.collection })
              .where(({ i }: any) => ops.eq(i.userId, p.id))
              .select(({ i }: any) => ({ id: i.id, title: i.title })),
          ),
        }))
      case `findOne`:
        return from.where(({ p }: any) => ops.eq(p.id, `p0`)).findOne()
    }
  }
}

function rowsDriver(driver: LiveQueryDriver) {
  return async (
    plan: RowsPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    const lifetime = new ScenarioLifetime()
    const owned = new ScenarioSources()
    await lifetime.run(async () => {
      try {
        const people = owned.track(
          driver.makeSource<Person>(plan.initial.people.map((p) => ({ ...p }))),
        )
        const issues = owned.track(
          driver.makeSource<Issue>(plan.initial.issues.map((i) => ({ ...i }))),
        )
        const handle: LiveQueryHandle = driver.mount(
          query(driver, plan.history.shape, people, issues),
        )
        lifetime.defer(() => handle.unmount())
        const cut = (checkpoint: string) => {
          try {
            const { data, state } = handle.current()
            const collection = handle.collection()
            observe(checkpoint, {
              binding: viewOf(data, state),
              collection: viewOf(
                plan.history.shape === `findOne`
                  ? collection?.toArray[0]
                  : collection?.toArray,
                collection ? new Map(collection.entries()) : undefined,
              ),
              backed: Boolean(collection),
            } satisfies Cut)
          } catch (error) {
            observe(checkpoint, {
              binding: { data: `undefined`, state: `absent` },
              collection: { data: `undefined`, state: `absent` },
              backed: false,
              readError: String(error),
            } satisfies Cut)
          }
        }
        await handle.flush()
        cut(`mount`)
        for (const [at, step] of plan.applied.entries()) {
          const checkpoint = `write ${at}`
          if (step.kind === `optimistic`) {
            let confirm!: () => void
            const confirmed = new Promise<void>((resolve) => {
              confirm = resolve
            })
            const add = driver.ops.createOptimisticAction({
              onMutate: () => people.collection.insert({ ...step.temp }),
              mutationFn: async () => {
                await confirmed
                people.remove({ ...step.temp })
                people.insert({ ...step.permanent })
              },
            })
            let tx!: { when: (state: 'settled') => Promise<any> }
            await handle.apply(() => {
              tx = add()
              void tx.when(`settled`).catch(() => undefined)
              // Teardown releases the server and waits for settlement before
              // the sources clean up, even when apply rejects.
              lifetime.defer(async () => {
                confirm()
                await tx.when(`settled`).catch(() => undefined)
              })
            })
            cut(`${checkpoint} optimistic`)
            confirm()
            await tx.when(`settled`)
          } else if (step.kind === `insert`) people.insert({ ...step.person })
          else if (step.kind === `update`) people.update({ ...step.person })
          else if (step.kind === `delete`) people.remove({ ...step.person })
          else if (step.kind === `issue update`)
            issues.update({ ...step.issue })
          else issues.remove({ ...step.issue })
          await handle.flush()
          cut(checkpoint)
        }
      } finally {
        owned.defer(lifetime)
      }
    })
  }
}

// ---------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------
//
// At each cut the binding's view equals the Collection's: `data` in order
// for an ordered shape and as a sorted bag otherwise, the keyed state as
// sorted key-row pairs, and findOne's row or `undefined`.

const LAW = `binding rows`
const ORDERED: ReadonlyArray<Shape> = [`orderBy`, `findOne`]

function checkpoints(plan: RowsPlan): Array<string> {
  return [
    `mount`,
    ...plan.applied.flatMap((step, at) =>
      step.kind === `optimistic`
        ? [`write ${at} optimistic`, `write ${at}`]
        : [`write ${at}`],
    ),
  ]
}

function checkRows(plan: RowsPlan, trace: ReadonlyArray<Observation>): Verdict {
  const owed = checkpoints(plan)
  const cuts = trace.filter(({ checkpoint }) => owed.includes(checkpoint))
  if (cuts.length !== owed.length || trace.length !== owed.length)
    return violation(
      owed.find((name) => cuts.every((cut) => cut.checkpoint !== name)) ??
        `trace`,
      `the driver recorded ${trace.length} cuts for ${owed.length}`,
      LAW,
    )
  const ordered = ORDERED.includes(plan.history.shape)
  const asBag = (data: View[`data`]) =>
    Array.isArray(data) && !ordered ? [...data].sort(byContent) : data
  for (const { checkpoint, value } of cuts) {
    const { binding, collection, backed, readError } = value as Cut
    if (readError)
      return violation(
        checkpoint,
        `the binding's read threw: ${readError}`,
        LAW,
      )
    // Every history's query is enabled, so it has a Collection to read.
    if (!backed)
      return violation(
        checkpoint,
        `the binding has no live-query Collection`,
        LAW,
      )
    const wrong =
      differs(
        checkpoint,
        LAW,
        asBag(binding.data),
        asBag(collection.data),
        ordered
          ? `the binding's data differs from its Collection's rows in order`
          : `the binding's data differs from its Collection's rows`,
      ) ??
      differs(
        checkpoint,
        LAW,
        binding.state,
        collection.state,
        `the binding's keyed state differs from its Collection's entries`,
      )
    if (wrong) return wrong
  }
  return pass
}

// ---------------------------------------------------------------------------
// Definition and registration
// ---------------------------------------------------------------------------

// Each builder keeps the generated base's people, issues and ages, and
// changes only what its state needs. The team a person starts in is set by
// its index, as the plan sets it.
const teamOf = (index: number): `a` | `b` => (index % 2 === 0 ? `a` : `b`)
const atLeast = (ages: Array<number>, count: number) =>
  ages.length >= count
    ? ages
    : [
        ...ages,
        ...Array.from({ length: count - ages.length }, (_, at) => 20 + at * 7),
      ]

// An age update that changes the order by age, found from the base's ages:
// the first person and age, of the extremes, that reorders the people.
// Some bases allow none: ages 18 and 60 with ties broken by id.
function orderMove(ages: Array<number>): Write | undefined {
  const people = ages.map((age, at) => ({
    id: `p${at}`,
    name: ``,
    age,
    team: teamOf(at),
  }))
  const before = ageOrder(people).join()
  for (const [index, person] of people.entries())
    for (const age of [18, 60, person.age + 1, person.age - 1]) {
      if (age < 18 || age > 60) continue
      const moved = people.map((other) =>
        other === person ? { ...other, age } : other,
      )
      if (ageOrder(moved).join() !== before)
        return { kind: `update person`, index, age, team: person.team }
    }
  return undefined
}

const CONSTRUCTED: ReadonlyArray<{
  name: string
  enters: Array<(typeof STATES)[number]>
  build: (base: RowsHistory) => RowsHistory
}> = [
  {
    name: `an order-only move`,
    enters: [`shape orderBy`, `settled write`, `order-only move`],
    build: (base) => {
      const generated = atLeast(base.ages, 2)
      const move = orderMove(generated)
      if (move)
        return { ...base, shape: `orderBy`, ages: generated, writes: [move] }
      // No age reorders this base: keep its other people, and give the first
      // two room to move.
      const ages = [30, 40, ...generated.slice(2)]
      return { ...base, shape: `orderBy`, ages, writes: [orderMove(ages)!] }
    },
  },
  {
    name: `an optimistic insert under select`,
    enters: [`shape select`, `settled write`, `optimistic write`],
    build: (base) => ({
      ...base,
      shape: `select`,
      writes: [
        ...base.writes.slice(0, 3),
        { kind: `optimistic insert`, age: base.ages[0]! },
      ],
    }),
  },
  {
    name: `a findOne whose row is deleted`,
    enters: [`shape findOne`, `settled write`, `findOne row deleted`],
    build: (base) => ({
      ...base,
      shape: `findOne`,
      // p0 is still the first person when these writes run.
      writes: [
        { kind: `rename person`, index: 0 },
        { kind: `delete person`, index: 0 },
        ...base.writes.slice(0, 2),
      ],
    }),
  },
  {
    name: `a team change under groupBy`,
    enters: [`shape groupBy`, `settled write`, `group change`],
    build: (base) => ({
      ...base,
      shape: `groupBy`,
      writes: [
        {
          kind: `update person`,
          index: 0,
          age: base.ages[0]!,
          team: teamOf(1),
        },
        ...base.writes.slice(0, 3),
      ],
    }),
  },
  ...([`join`, `grouped join`, `include`] as const).map((shape) => ({
    name: `an issue move under ${shape}`,
    enters: [
      `shape ${shape}`,
      `settled write` as const,
      shape === `include`
        ? (`include child change` as const)
        : (`joined side change` as const),
    ],
    build: (base: RowsHistory): RowsHistory => {
      const ages = atLeast(base.ages, 2)
      const issueOwners = base.issueOwners.length > 0 ? base.issueOwners : [0]
      // Move the first issue to the person after its owner, who differs.
      const owner = issueOwners[0]! % ages.length
      return {
        ...base,
        shape,
        ages,
        issueOwners,
        writes: [
          { kind: `move issue`, index: 0, person: (owner + 1) % ages.length },
          ...base.writes.slice(0, 3),
        ],
      }
    },
  })),
  {
    name: `inserts under where`,
    enters: [`shape where`, `settled write`],
    build: (base) => ({
      ...base,
      shape: `where`,
      writes: [
        { kind: `insert person`, age: 41, team: `a` },
        ...base.writes.slice(0, 3),
      ],
    }),
  },
]

export function registerBindingRowsOracle(
  driver: LiveQueryDriver,
  // The framework hook this driver mounts.
  { owns }: { owns: ReadonlyArray<string> },
): void {
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  oracleProperty({
    id: `framework.${id}.binding-rows`,
    owns,
    law: {
      statement: `For every enabled query shape and every history of source writes, at each settled cut, and after an optimistic write's update scope returns and before the server confirms it, a binding's data equals its own live-query Collection's rows (in order for an ordered query), its keyed state equals the Collection's entries, include children hold the same rows, and findOne exposes the Collection's first row or undefined.`,
      authority: `packages/db/tests/conformance/contract.ts: the shared live-query binding law ("an enabled array query exposes row data from its live-query Collection; findOne exposes one row or undefined")`,
      limits: `Query results themselves are judged by core's query oracles. One binding per history over people and issues with up to four writes; status, recompilation and publications between settled cuts belong to their own owners.`,
    },
    histories: {
      arbitrary: rowsHistory,
      states: STATES,
      runs: 20,
      fixedSeeds: [2611],
      constructed: CONSTRUCTED,
    },
    resolve: rowsPlan,
    model: (plan: RowsPlan) => plan,
    reached: (plan: RowsPlan) => plan.reached,
    driver: rowsDriver(driver),
    check: (plan: RowsPlan, trace: ReadonlyArray<Observation>) =>
      checkRows(plan, trace),
    calibrations: [
      {
        name: `an order-only move keeps the old order`,
        law: LAW,
        history: { constructed: `an order-only move` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `write 0`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Cut),
                    binding: {
                      ...(entry.value as Cut).binding,
                      data: [
                        ...((entry.value as Cut).binding
                          .data as Array<unknown>),
                      ].reverse(),
                    },
                  },
                }
              : entry,
          ),
      },
      {
        name: `a findOne keeps its deleted row`,
        law: LAW,
        history: { constructed: `a findOne whose row is deleted` },
        corrupt: (trace: ReadonlyArray<Observation>) => {
          const renamed = trace.find((entry) => entry.checkpoint === `write 0`)
          return trace.map((entry) =>
            entry.checkpoint === `write 1` && renamed
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Cut),
                    binding: (renamed.value as Cut).binding,
                  },
                }
              : entry,
          )
        },
      },
      {
        name: `the keyed state misses the optimistic row`,
        law: LAW,
        history: { constructed: `an optimistic insert under select` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint.endsWith(` optimistic`)
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Cut),
                    binding: {
                      ...(entry.value as Cut).binding,
                      state: (
                        (entry.value as Cut).binding.state as Array<{
                          key: unknown
                        }>
                      ).filter(({ key }) => !String(key).startsWith(`temp`)),
                    },
                  },
                }
              : entry,
          ),
      },
    ],
    timeout: oracleRuns(120_000),
  })
}

// Owns no production entry in packages/db: this module checks the public
// observations that each framework driver passes it, so each framework's
// conformance oracle file passes the hook it judges as `owns`.
