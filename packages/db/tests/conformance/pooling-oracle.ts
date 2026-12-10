/**
 * This oracle owns the pooling promise every framework binding makes for
 * equality-filtered live queries on one source: how many source subscriptions
 * its bindings hold, which rows each binding publishes, what a pooled binding
 * publishes while it moves between pool groups, and which `pool` values it
 * accepts. Each framework's conformance oracle file registers it with that
 * framework's driver and owns that framework's hook.
 *
 * ```ts
 * bind({ query: eq(team, 'a'), pool: pooledLiveQueries })
 * bind({ query: eq(team, 'b'), pool: pooledLiveQueries }) // → one source subscription for both
 * bind({ query: eq(team, 'a') })                          // → a subscription of its own
 * bind({ params: () => team, query: eq(team), pool })     // → after a switch, only the new team's rows
 * bind({ query, pool: true })                             // → throws InvalidPoolOptionError
 * ```
 *
 * Why does a pooled binding need its own law? A pooled view reads its rows
 * from a partition that several bindings share, so a binding can publish
 * correct rows while it holds a subscription of its own (the pool option was
 * dropped), or share a partition and still show the old group's rows for a
 * turn after its parameter changes. Neither is visible in the rows of a
 * binding that keeps its parameter.
 *
 * Three parts decide the observations. The field set is the set of fields a
 * query filters by equality; a partition serves every pooled query with that
 * field set on one source, through one source subscription. The group is the
 * field set's values; a pooled binding belongs to one group at a time. The
 * opt-in is the `pool` option: a binding without it, or with a filter a
 * partition cannot serve, holds a subscription of its own.
 *
 * - Pool sharing: at every settled checkpoint, the source has one subscriber
 *   per field set among pooled bindings plus one per other binding, and none
 *   after every binding unmounts.
 * - Pooled rows: at every settled checkpoint, each binding publishes the
 *   source rows its filter selects, in key order, in its rows and its keyed
 *   state, with status `ready`, as writes move rows into and out of groups.
 * - Group switch: after a pooled or unpooled binding's parameter changes,
 *   every value it publishes holds only rows of the new group, or none while
 *   it loads, and its last value is the new group's rows, in its rows and its
 *   keyed state.
 * - Pool option boundary: every `pool` value other than `pooledLiveQueries`
 *   or `undefined` rejects with `InvalidPoolOptionError` by the first read of
 *   the result, in every config and reactive form.
 *
 * The authority is the conformance contract's public sharing policy
 * (contract.ts, `features.pooledEqFilters`): "queries whose config passes
 * `pooledLiveQueries` and that filter only by `eq` on one source share one
 * source subscription per filtered field set, instead of one each. Every other
 * query has a subscription of its own: pooling is opt-in per query." The
 * switch law is the publication law of packages/db/src/query/live/ARCHITECTURE.md
 * that the removed `pooled-param-change` scenario cited; the boundary law is
 * AGENTS.md's rule that a contract contradiction fails at the boundary, with
 * docs/reference/errors `InvalidPoolOptionError`.
 *
 * The model reads only the history: the source rows, each binding's form,
 * opt-in, field set and parameter values, and the writes and switches. It
 * predicts the subscriber count and each binding's rows at each checkpoint,
 * and the rows a switch may publish. The driver mounts every binding through
 * the framework's driver, flushes, then applies each step and flushes again.
 * It records `subscriberCount`, each binding's `current()` rows and keyed
 * state with their values, its status, and, at a switch, the publication log
 * since the switch began. After unmount it waits up to 500 ms for the source's
 * last subscriber to leave, as the removed scenarios polled.
 *
 * Limits: one source of up to four rows over three teams and three ages, and
 * one to five bindings;
 * filters by `team`, `age` or both, with no other clause and no select; a
 * parameter change keeps its binding's field set, so a partition that loses
 * its last view never lingers at a checkpoint. Pool internals (partition
 * release timing, view materialization) stay with the pooled live query
 * oracle; disabled pooled queries, DbClient and Suspense with their owners.
 */
import fc from 'fast-check'
import { pooledLiveQueries } from '@tanstack/db'
import { oracleRuns } from '../oracle-config'
import { differs, oracleProperty, pass, violation } from '../oracle-property'
import { rethrowOracleFailure } from '../oracle-assertion-adapter'
import { ScenarioLifetime } from './scenario-lifetime'
import type { Calibration, Observation, Verdict } from '../oracle-property'
import type {
  ControllableHandle,
  LiveQueryDriver,
  LiveQueryHandle,
  SourceHandle,
} from './contract'
import type { PooledLiveQueries } from '@tanstack/db'

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------
//
// A binding filters by one field set and starts at its first group. A
// callback binding has no options, so it never opts in. A controllable
// binding walks its groups, one per `switch` step, which names the nth
// reactive binding; every group keeps the binding's field set. A write inserts a row, or updates or deletes the row at
// an index of the current rows; `resolve` drops a write or switch that has no
// target, so every resolved history is legal.

const TEAMS = [`a`, `b`, `c`] as const
const AGES = [1, 2, 3] as const
type Team = (typeof TEAMS)[number]
type Age = (typeof AGES)[number]
type Fields = `team` | `age` | `team and age`
type Group = { team: Team; age: Age }
type PoolRow = { id: string; team: Team; age: Age }

type PoolBinding = {
  form: `callback` | `config` | `controllable`
  pooled: boolean
  fields: Fields
  /** The first group, then one more per switch (controllable only). */
  groups: Array<Group>
}
type PoolStep =
  | { kind: `insert`; team: Team; age: Age }
  | { kind: `update`; at: number; team: Team; age: Age }
  | { kind: `delete`; at: number }
  | { kind: `switch`; binding: number }
type PoolHistory = {
  rows: Array<Group>
  bindings: Array<PoolBinding>
  steps: Array<PoolStep>
}

const team = fc.constantFrom(...TEAMS)
const age = fc.constantFrom(...AGES)
const group = fc.record({ team, age })
const fields = fc.constantFrom<Fields>(`team`, `age`, `team and age`)
const poolBinding: fc.Arbitrary<PoolBinding> = fc.oneof(
  fc.record({
    form: fc.constant(`callback` as const),
    pooled: fc.constant(false),
    fields,
    groups: fc.array(group, { minLength: 1, maxLength: 1 }),
  }),
  fc.record({
    form: fc.constant(`config` as const),
    pooled: fc.boolean(),
    fields,
    groups: fc.array(group, { minLength: 1, maxLength: 1 }),
  }),
  fc.record({
    form: fc.constant(`controllable` as const),
    pooled: fc.boolean(),
    fields,
    groups: fc.array(group, { minLength: 1, maxLength: 3 }),
  }),
)
const poolStep: fc.Arbitrary<PoolStep> = fc.oneof(
  fc.record({ kind: fc.constant(`insert` as const), team, age }),
  fc.record({
    kind: fc.constant(`update` as const),
    at: fc.nat({ max: 3 }),
    team,
    age,
  }),
  fc.record({ kind: fc.constant(`delete` as const), at: fc.nat({ max: 3 }) }),
  fc.record({
    kind: fc.constant(`switch` as const),
    binding: fc.nat({ max: 4 }),
  }),
)
const poolHistory: fc.Arbitrary<PoolHistory> = fc.record({
  rows: fc.array(group, { maxLength: 4 }),
  bindings: fc.array(poolBinding, { minLength: 1, maxLength: 5 }),
  steps: fc.array(poolStep, { maxLength: 4 }),
})

/** A step with its target resolved against the rows and groups before it. */
type PlanStep =
  | { kind: `insert`; row: PoolRow }
  | { kind: `update`; row: PoolRow }
  | { kind: `delete`; row: PoolRow }
  | { kind: `switch`; binding: number; to: Group }
type PoolLaw = `pool sharing` | `pooled rows` | `group switch`
type PoolPlan = {
  law: PoolLaw
  history: PoolHistory
  /** The driver's declared sharing policy (contract.ts). */
  shares: boolean
  initial: Array<PoolRow>
  steps: Array<PlanStep>
}

const rowId = (index: number) => `k${String(index).padStart(2, `0`)}`

// Legality: a write or switch with no target is dropped here, never filtered
// after generation. Row ids are fixed-width, so string order is key order.
function resolvePool(
  history: PoolHistory,
  law: PoolLaw,
  shares: boolean,
): PoolPlan {
  const initial = history.rows.map((row, index) => ({
    id: rowId(index),
    ...row,
  }))
  let rows = [...initial]
  let next = initial.length
  const position = history.bindings.map(() => 0)
  const reactive = history.bindings.flatMap((binding, index) =>
    binding.form === `controllable` ? [index] : [],
  )
  const steps: Array<PlanStep> = []
  for (const step of history.steps) {
    if (step.kind === `insert`) {
      const row = { id: rowId(next++), team: step.team, age: step.age }
      rows = [...rows, row]
      steps.push({ kind: `insert`, row })
    } else if (step.kind === `switch`) {
      // A switch names the nth reactive binding, so most switches land.
      const target = reactive[step.binding % Math.max(reactive.length, 1)]
      const binding =
        target === undefined ? undefined : history.bindings[target]
      const to = binding?.groups[position[target!]! + 1]
      if (!to) continue
      position[target!]!++
      steps.push({ kind: `switch`, binding: target!, to })
    } else {
      const target = rows[step.at]
      if (!target) continue
      if (step.kind === `delete`) {
        rows = rows.filter((row) => row.id !== target.id)
        steps.push({ kind: `delete`, row: target })
      } else {
        const row = { id: target.id, team: step.team, age: step.age }
        rows = rows.map((existing) => (existing.id === row.id ? row : existing))
        steps.push({ kind: `update`, row })
      }
    }
  }
  return { law, history, shares, initial, steps }
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// The model replays the plan over a plain array of rows and each binding's
// current group. A row matches a binding when it equals the group in every
// field of the field set. Subscriptions are counted from the contract's
// sentence: one per field set among pooled bindings, one per other binding;
// a driver that declares no sharing owes one per binding.

type BindingRows = { rows: Array<string>; entries: Array<string> }
type Checkpoint = {
  checkpoint: string
  subscribers: number
  results: Array<BindingRows>
  /** At a switch: the rows the switching binding may publish, by id. */
  switched?: { binding: number; allowed: Array<string> }
}
type PoolExpected = { checkpoints: Array<Checkpoint>; reached: Set<PoolState> }

const states = [
  `callback binding`,
  `pooled peers in one group`,
  `pooled groups of one field set`,
  `pooled field sets`,
  `unpooled beside pooled`,
  `pooled group switch`,
  `unpooled parameter change`,
  `row enters a group`,
  `row leaves a group`,
  `insert into a group`,
  `delete from a group`,
] as const
type PoolState = (typeof states)[number]

const matches = (fieldSet: Fields, at: Group, row: Group) =>
  (fieldSet === `age` || row.team === at.team) &&
  (fieldSet === `team` || row.age === at.age)
const rowValue = (row: PoolRow) => `${row.id}:${row.team}:${row.age}`
const groupKey = (fieldSet: Fields, at: Group) =>
  `${fieldSet}=${fieldSet === `age` ? `` : at.team}/${fieldSet === `team` ? `` : at.age}`

function poolModel(plan: PoolPlan): PoolExpected {
  const { bindings } = plan.history
  const reached = new Set<PoolState>()
  let rows = [...plan.initial]
  const current = bindings.map((binding) => binding.groups[0]!)
  const subscribers = () =>
    plan.shares
      ? new Set(
          bindings
            .filter((binding) => binding.pooled)
            .map((binding) => binding.fields),
        ).size + bindings.filter((binding) => !binding.pooled).length
      : bindings.length
  const selected = (binding: number) =>
    rows
      .filter((row) =>
        matches(bindings[binding]!.fields, current[binding]!, row),
      )
      .sort((left, right) => (left.id < right.id ? -1 : 1))
  const results = () =>
    bindings.map((_, binding) => {
      const mine = selected(binding).map(rowValue)
      return { rows: mine, entries: mine }
    })
  const checkpoints: Array<Checkpoint> = [
    { checkpoint: `mount`, subscribers: subscribers(), results: results() },
  ]

  const pooled = bindings.filter((binding) => binding.pooled)
  if (bindings.some((binding) => binding.form === `callback`))
    reached.add(`callback binding`)
  const keys = pooled.map((binding) =>
    groupKey(binding.fields, binding.groups[0]!),
  )
  if (new Set(keys).size < keys.length) reached.add(`pooled peers in one group`)
  if (
    pooled.some((binding, index) =>
      pooled.some(
        (other, at) =>
          at !== index &&
          other.fields === binding.fields &&
          keys[at] !== keys[index],
      ),
    )
  )
    reached.add(`pooled groups of one field set`)
  if (new Set(pooled.map((binding) => binding.fields)).size > 1)
    reached.add(`pooled field sets`)
  if (pooled.length > 0 && pooled.length < bindings.length)
    reached.add(`unpooled beside pooled`)

  for (const [index, step] of plan.steps.entries()) {
    const checkpoint = `step ${index}`
    if (step.kind === `switch`) {
      current[step.binding] = step.to
      reached.add(
        bindings[step.binding]!.pooled
          ? `pooled group switch`
          : `unpooled parameter change`,
      )
      checkpoints.push({
        checkpoint,
        subscribers: subscribers(),
        results: results(),
        switched: {
          binding: step.binding,
          allowed: selected(step.binding).map((row) => row.id),
        },
      })
      continue
    }
    const before = rows.find((row) => row.id === step.row.id)
    rows =
      step.kind === `insert`
        ? [...rows, step.row]
        : step.kind === `delete`
          ? rows.filter((row) => row.id !== step.row.id)
          : rows.map((row) => (row.id === step.row.id ? step.row : row))
    for (const [binding, input] of bindings.entries()) {
      const was =
        before !== undefined && matches(input.fields, current[binding]!, before)
      const is =
        step.kind !== `delete` &&
        matches(input.fields, current[binding]!, step.row)
      if (step.kind === `insert` && is) reached.add(`insert into a group`)
      if (step.kind === `delete` && was) reached.add(`delete from a group`)
      if (step.kind === `update` && !was && is)
        reached.add(`row enters a group`)
      if (step.kind === `update` && was && !is)
        reached.add(`row leaves a group`)
    }
    checkpoints.push({
      checkpoint,
      subscribers: subscribers(),
      results: results(),
    })
  }
  return { checkpoints, reached }
}

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------
//
// The driver records only public observations: the source's
// `subscriberCount`, each binding's `current()` rows and keyed state (id,
// team and age, so a value change shows), its status, and the publication
// log of a switching binding from just before `setParam`. It flushes every
// binding before it reads a checkpoint, so each one is settled.

type ResultSeen = {
  rows: Array<string>
  entries: Array<string>
  status: string
}
type SwitchSeen = {
  binding: number
  rows: Array<Array<string>>
  entries: Array<Array<string>>
}
type CheckpointSeen = {
  subscribers: number
  results: Array<ResultSeen>
  switched?: SwitchSeen
}

const seenValue = (row: { id: string; team: string; age: number }) =>
  `${row.id}:${row.team}:${row.age}`
const idsOf = (value: unknown): Array<string> =>
  (Array.isArray(value) ? value : value ? [value] : []).map(
    (row: { id: string }) => row.id,
  )
function resultOf(handle: LiveQueryHandle): ResultSeen {
  const { data, state, status } = handle.current()
  return {
    rows: (Array.isArray(data) ? data : []).map(seenValue),
    entries: [...(state?.entries() ?? [])]
      .map(([key, row]) => `${String(key)}=${seenValue(row)}`)
      .sort()
      .map((entry) => entry.slice(entry.indexOf(`=`) + 1)),
    status,
  }
}

const UNMOUNT_BOUND_MS = 500

function poolDriver(driver: LiveQueryDriver) {
  return async (
    plan: PoolPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    const lifetime = new ScenarioLifetime()
    const handles: Array<LiveQueryHandle> = []
    lifetime.defer(() => {
      for (const handle of handles.splice(0)) handle.unmount()
    })
    await lifetime.run(async () => {
      try {
        const source: SourceHandle<PoolRow> = driver.makeSource(plan.initial)
        lifetime.defer(() => source.collection.cleanup({ dependents: true }))
        const query = (fieldSet: Fields, at: Group) => (q: any) => {
          let built = q.from({ items: source.collection })
          if (fieldSet !== `age`)
            built = built.where(({ items }: any) =>
              driver.ops.eq(items.team, at.team),
            )
          if (fieldSet !== `team`)
            built = built.where(({ items }: any) =>
              driver.ops.eq(items.age, at.age),
            )
          return built
        }
        const pool = (binding: { pooled: boolean }) =>
          binding.pooled ? { pool: pooledLiveQueries } : undefined
        for (const binding of plan.history.bindings) {
          const first = binding.groups[0]!
          handles.push(
            binding.form === `callback`
              ? driver.mount(query(binding.fields, first))
              : binding.form === `config`
                ? driver.mountConfig(
                    query(binding.fields, first),
                    pool(binding),
                  )
                : driver.mountControllable<Group>(
                    (q, at) => query(binding.fields, at)(q),
                    first,
                    pool(binding),
                  ),
          )
        }
        const settle = async () => {
          for (const handle of handles) await handle.flush()
        }
        const seen = (switched?: SwitchSeen): CheckpointSeen => ({
          subscribers: source.collection.subscriberCount,
          results: handles.map(resultOf),
          ...(switched && { switched }),
        })
        await settle()
        observe(`mount`, seen())
        for (const [index, step] of plan.steps.entries()) {
          if (step.kind === `switch`) {
            const handle = handles[step.binding] as ControllableHandle<Group>
            const before = handle.publications().length
            await handle.setParam(step.to)
            await settle()
            observe(
              `step ${index}`,
              seen({
                binding: step.binding,
                rows: handle.publications().slice(before).map(idsOf),
                entries: handle
                  .statePublications()
                  .slice(before)
                  .map((rows) => idsOf(rows)),
              }),
            )
            continue
          }
          if (step.kind === `insert`) source.insert(step.row)
          else if (step.kind === `update`) source.update(step.row)
          else source.remove(step.row)
          await settle()
          observe(`step ${index}`, seen())
        }
        for (const handle of handles.splice(0)) handle.unmount()
        // Bounded wait for the event the law names: the last subscriber
        // leaving. A count still above 0 at the bound is the observation.
        const deadline = performance.now() + UNMOUNT_BOUND_MS
        while (
          source.collection.subscriberCount > 0 &&
          performance.now() < deadline
        )
          await new Promise((resolve) => setTimeout(resolve, 5))
        observe(`unmounted`, { subscribers: source.collection.subscriberCount })
      } catch (error) {
        rethrowOracleFailure(error)
        observe(`production error`, {
          name: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    })
  }
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const observed = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value

function walk(
  law: PoolLaw,
  trace: ReadonlyArray<Observation>,
  expected: PoolExpected,
  judge: (seen: CheckpointSeen, owed: Checkpoint) => Verdict | undefined,
): Verdict {
  const thrown = observed(trace, `production error`) as
    { name: string; message: string } | undefined
  if (thrown)
    return violation(
      `production error`,
      `production threw ${thrown.name}: ${thrown.message}`,
      law,
    )
  for (const owed of expected.checkpoints) {
    const seen = observed(trace, owed.checkpoint) as CheckpointSeen | undefined
    if (!seen)
      return violation(
        owed.checkpoint,
        `the driver recorded no "${owed.checkpoint}"`,
        law,
      )
    const wrong = judge(seen, owed)
    if (wrong) return wrong
  }
  return pass
}

function checkSharing(
  _plan: PoolPlan,
  trace: ReadonlyArray<Observation>,
  expected: PoolExpected,
): Verdict {
  const law = `pool sharing`
  const verdict = walk(law, trace, expected, (seen, owed) =>
    differs(
      owed.checkpoint,
      law,
      seen.subscribers,
      owed.subscribers,
      `the source has the wrong number of subscribers`,
    ),
  )
  if (verdict.kind === `violation`) return verdict
  const after = observed(trace, `unmounted`) as
    { subscribers: number } | undefined
  return (
    differs(
      `unmounted`,
      law,
      after?.subscribers,
      0,
      `a source subscriber outlived every binding by ${UNMOUNT_BOUND_MS} ms`,
    ) ?? pass
  )
}

function checkRows(
  _plan: PoolPlan,
  trace: ReadonlyArray<Observation>,
  expected: PoolExpected,
): Verdict {
  const law = `pooled rows`
  return walk(law, trace, expected, (seen, owed) =>
    differs(
      owed.checkpoint,
      law,
      seen.results,
      owed.results.map((rows) => ({ ...rows, status: `ready` })),
      `a binding publishes rows its filter does not select`,
    ),
  )
}

function checkSwitch(
  _plan: PoolPlan,
  trace: ReadonlyArray<Observation>,
  expected: PoolExpected,
): Verdict {
  const law = `group switch`
  return walk(law, trace, expected, (seen, owed) => {
    if (!owed.switched) return undefined
    const switched = seen.switched
    if (!switched || switched.binding !== owed.switched.binding)
      return violation(owed.checkpoint, `the driver recorded no switch`, law)
    const allowed = new Set(owed.switched.allowed)
    for (const [surface, values] of [
      [`rows`, switched.rows],
      [`keyed state`, switched.entries],
    ] as const) {
      if (values.length === 0)
        return violation(
          owed.checkpoint,
          `the switching binding published no ${surface}`,
          law,
        )
      const stale = values.find((ids) => ids.some((id) => !allowed.has(id)))
      if (stale)
        return violation(
          owed.checkpoint,
          `the switching binding published ${surface} outside its new group`,
          law,
          { actual: stale, expected: [...allowed] },
        )
      const last = [...values.at(-1)!].sort()
      const wrong = differs(
        owed.checkpoint,
        law,
        last,
        [...allowed].sort(),
        `the switching binding's last ${surface} are not its new group's rows`,
      )
      if (wrong) return wrong
    }
    return undefined
  })
}

// ---------------------------------------------------------------------------
// Reach, calibrations, and registration
// ---------------------------------------------------------------------------
//
// Three constructed histories enter every declared state in every campaign:
// pooled peers in one group and across groups and field sets beside an
// unpooled callback and an unpooled reactive binding, with writes that move a
// row into and out of groups; a pooled switch away and back beside a peer that
// keeps its group, with an insert between; and an unpooled reactive switch
// beside a pooled peer. Each keeps the generated rows' ages where it can.

const ageOf = (history: PoolHistory): Age => history.rows[0]?.age ?? 2

const poolHistories = {
  arbitrary: poolHistory,
  states,
  runs: 25,
  fixedSeeds: [2541],
  fixed: [
    {
      // The removed eq-filter-peers and eq-filter-rows scenarios' shapes.
      name: `two pooled teams beside a pooled team-and-age query`,
      history: {
        rows: [
          { team: `a`, age: 1 },
          { team: `b`, age: 2 },
          { team: `a`, age: 3 },
        ],
        bindings: [
          {
            form: `config`,
            pooled: true,
            fields: `team`,
            groups: [{ team: `a`, age: 1 }],
          },
          {
            form: `config`,
            pooled: true,
            fields: `team`,
            groups: [{ team: `b`, age: 1 }],
          },
          {
            form: `config`,
            pooled: true,
            fields: `team and age`,
            groups: [{ team: `a`, age: 3 }],
          },
          {
            form: `callback`,
            pooled: false,
            fields: `team`,
            groups: [{ team: `a`, age: 1 }],
          },
        ],
        steps: [
          { kind: `update`, at: 2, team: `b`, age: 3 },
          { kind: `insert`, team: `a`, age: 2 },
          { kind: `delete`, at: 0 },
        ],
      },
    },
  ] satisfies Array<{ name: string; history: PoolHistory }>,
  constructed: [
    {
      name: `pooled peers across groups and field sets beside unpooled bindings`,
      enters: [
        `callback binding`,
        `pooled peers in one group`,
        `pooled groups of one field set`,
        `pooled field sets`,
        `unpooled beside pooled`,
        `row enters a group`,
        `row leaves a group`,
        `insert into a group`,
        `delete from a group`,
      ] satisfies Array<PoolState>,
      build: (generated: PoolHistory): PoolHistory => ({
        rows: [
          { team: `a`, age: ageOf(generated) },
          { team: `b`, age: ageOf(generated) },
        ],
        bindings: [
          {
            form: `config`,
            pooled: true,
            fields: `team`,
            groups: [{ team: `a`, age: 1 }],
          },
          {
            form: `controllable`,
            pooled: true,
            fields: `team`,
            groups: [{ team: `a`, age: 2 }],
          },
          {
            form: `config`,
            pooled: true,
            fields: `team`,
            groups: [{ team: `b`, age: 1 }],
          },
          {
            form: `config`,
            pooled: true,
            fields: `age`,
            groups: [{ team: `c`, age: ageOf(generated) }],
          },
          {
            form: `callback`,
            pooled: false,
            fields: `team`,
            groups: [{ team: `a`, age: 1 }],
          },
        ],
        steps: [
          // Row 1 leaves team b and enters team a.
          { kind: `update`, at: 1, team: `a`, age: ageOf(generated) },
          { kind: `insert`, team: `b`, age: ageOf(generated) },
          { kind: `delete`, at: 0 },
        ],
      }),
    },
    {
      name: `a pooled switch away and back beside a kept peer`,
      enters: [
        `pooled group switch`,
        `pooled peers in one group`,
        `insert into a group`,
      ] satisfies Array<PoolState>,
      build: (generated: PoolHistory): PoolHistory => ({
        rows: generated.rows,
        bindings: [
          {
            form: `controllable`,
            pooled: true,
            fields: `team`,
            groups: [
              { team: `a`, age: 1 },
              { team: `b`, age: 1 },
              { team: `a`, age: 1 },
            ],
          },
          {
            form: `config`,
            pooled: true,
            fields: `team`,
            groups: [{ team: `a`, age: 1 }],
          },
        ],
        steps: [
          { kind: `switch`, binding: 0 },
          { kind: `insert`, team: `b`, age: ageOf(generated) },
          { kind: `switch`, binding: 0 },
        ],
      }),
    },
    {
      name: `an unpooled reactive switch beside a pooled peer`,
      enters: [
        `unpooled parameter change`,
        `unpooled beside pooled`,
      ] satisfies Array<PoolState>,
      build: (generated: PoolHistory): PoolHistory => ({
        rows: generated.rows,
        bindings: [
          {
            form: `controllable`,
            pooled: false,
            fields: `age`,
            groups: [
              { team: `a`, age: ageOf(generated) },
              { team: `a`, age: ageOf(generated) === 3 ? 1 : 3 },
            ],
          },
          {
            form: `config`,
            pooled: true,
            fields: `age`,
            groups: [{ team: `a`, age: 1 }],
          },
        ],
        steps: [{ kind: `switch`, binding: 0 }],
      }),
    },
  ],
}

const corruptAt =
  (checkpoint: string, edit: (value: any) => unknown) =>
  (trace: ReadonlyArray<Observation>): Array<Observation> | undefined =>
    trace.some((entry) => entry.checkpoint === checkpoint)
      ? trace.map((entry) =>
          entry.checkpoint === checkpoint
            ? { ...entry, value: edit(structuredClone(entry.value)) }
            : entry,
        )
      : undefined
const PEERS = `pooled peers across groups and field sets beside unpooled bindings`
const SWITCH = `a pooled switch away and back beside a kept peer`

const calibrationsFor: Record<
  PoolLaw,
  Array<Calibration<PoolHistory, PoolPlan>>
> = {
  'pool sharing': [
    {
      name: `a pooled binding holds a subscription of its own`,
      law: `pool sharing`,
      history: { constructed: PEERS },
      corrupt: corruptAt(`mount`, (seen: CheckpointSeen) => ({
        ...seen,
        subscribers: seen.subscribers + 1,
      })),
    },
    {
      name: `two field sets share one subscription`,
      law: `pool sharing`,
      history: { constructed: PEERS },
      corrupt: corruptAt(`step 0`, (seen: CheckpointSeen) => ({
        ...seen,
        subscribers: seen.subscribers - 1,
      })),
    },
    {
      name: `a subscriber outlives every binding`,
      law: `pool sharing`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(`unmounted`, () => ({ subscribers: 1 })),
    },
  ],
  'pooled rows': [
    {
      name: `a peer sees the row that left its group`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(`step 0`, (seen: CheckpointSeen) => ({
        ...seen,
        results: seen.results.map((result, index) =>
          index === 2
            ? { ...result, rows: [...result.rows, `k01:b:1`] }
            : result,
        ),
      })),
    },
    {
      name: `a binding's keyed state keeps a deleted row`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(`step 2`, (seen: CheckpointSeen) => ({
        ...seen,
        results: seen.results.map((result, index) =>
          index === 0
            ? { ...result, entries: [`k00:a:1`, ...result.entries] }
            : result,
        ),
      })),
    },
    {
      name: `a pooled binding reads as loading`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(`mount`, (seen: CheckpointSeen) => ({
        ...seen,
        results: seen.results.map((result) => ({
          ...result,
          status: `loading`,
        })),
      })),
    },
  ],
  'group switch': [
    {
      name: `the switching binding shows the old group's row for a turn`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(`step 0`, (seen: CheckpointSeen) => ({
        ...seen,
        switched: seen.switched && {
          ...seen.switched,
          rows: [[`stale`], ...seen.switched.rows],
        },
      })),
    },
    {
      name: `the switching binding's keyed state keeps the old group`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(`step 2`, (seen: CheckpointSeen) => ({
        ...seen,
        switched: seen.switched && {
          ...seen.switched,
          entries: [...seen.switched.entries, [`stale`]],
        },
      })),
    },
    {
      name: `the switching binding publishes nothing`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(`step 0`, (seen: CheckpointSeen) => ({
        ...seen,
        switched: seen.switched && { ...seen.switched, rows: [] },
      })),
    },
  ],
}

const laws: Record<
  PoolLaw,
  {
    statement: string
    check: (
      plan: PoolPlan,
      trace: ReadonlyArray<Observation>,
      expected: PoolExpected,
    ) => Verdict
  }
> = {
  'pool sharing': {
    statement: `At every settled checkpoint, a source read by equality-filtered bindings has one subscriber per field set among the bindings that pass pooledLiveQueries, plus one per other binding, whatever their groups; after every binding unmounts it has none within 500 ms.`,
    check: checkSharing,
  },
  'pooled rows': {
    statement: `At every settled checkpoint, each binding, pooled or not, publishes the source rows its equality filter selects, with their values, in key order, in its rows and its keyed state, with status ready, as inserts, updates and deletes move rows into and out of its group.`,
    check: checkRows,
  },
  'group switch': {
    statement: `After a binding's parameter moves it to another group, every value it publishes until it settles holds only rows of the new group, or none, and its last value holds exactly the new group's rows, in its rows and in its keyed state.`,
    check: checkSwitch,
  },
}

const AUTHORITY = `packages/db/tests/conformance/contract.ts features.pooledEqFilters (public sharing policy: one source subscription per filtered field set for queries that pass pooledLiveQueries; pooling is opt-in per query); the removed eq-filter-rows, eq-filter-peers, pool-opt-in and pooled-param-change scenarios of packages/db/tests/conformance/suite.ts; packages/db/src/query/live/ARCHITECTURE.md publication law`
const LIMITS = `One source of up to four rows over three teams and three ages; equality filters by team, age or both, without another clause or a select; a parameter change keeps its binding's field set. Partition release timing and view materialization stay with the pooled live query oracle; disabled pooled queries, DbClient and Suspense stay with their owners.`

export function registerPoolingOracle(
  driver: LiveQueryDriver,
  { owns }: { owns: ReadonlyArray<string> },
): void {
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  const shares = driver.features?.pooledEqFilters === true
  for (const law of Object.keys(laws) as Array<PoolLaw>)
    oracleProperty({
      id: `framework.${id}.pooling.${law.replace(/\W+/g, `-`)}`,
      owns,
      law: {
        statement: laws[law].statement,
        authority: AUTHORITY,
        limits: LIMITS,
      },
      histories: poolHistories,
      resolve: (history: PoolHistory) => resolvePool(history, law, shares),
      model: poolModel,
      reached: (_plan, _trace, expected) => [...expected.reached],
      driver: poolDriver(driver),
      check: laws[law].check,
      calibrations: calibrationsFor[law],
      timeout: oracleRuns(60_000),
    })
  registerPoolOptionBoundary(driver, id, owns)
}

// ---------------------------------------------------------------------------
// Pool option boundary
// ---------------------------------------------------------------------------
//
// Its own grammar: one of the six forms the removed invalid-pool scenario
// mounted (a config, a disabled config, a disabled reactive input, a config
// beside gcTime, a config beside queryKey, a reactive input) crossed with a
// value that is not pooledLiveQueries. The model owes InvalidPoolOptionError
// by the first read of the result; where the adapter throws (mount, flush or
// the read) is its freedom.

const BOUNDARY_FORMS = [
  `config`,
  `disabled config`,
  `disabled reactive input`,
  `config beside gcTime`,
  `config beside queryKey`,
  `reactive input`,
] as const
type BoundaryForm = (typeof BOUNDARY_FORMS)[number]
type InvalidPool =
  | { kind: `boolean`; value: boolean }
  | { kind: `number`; value: number }
  | { kind: `string`; value: string }
  | { kind: `null` }
  | { kind: `object` }
type BoundaryHistory = { form: BoundaryForm; pool: InvalidPool }

const invalidPool: fc.Arbitrary<InvalidPool> = fc.oneof(
  fc.record({ kind: fc.constant(`boolean` as const), value: fc.boolean() }),
  fc.record({ kind: fc.constant(`number` as const), value: fc.integer() }),
  fc.record({ kind: fc.constant(`string` as const), value: fc.string() }),
  fc.record({ kind: fc.constant(`null` as const) }),
  fc.record({ kind: fc.constant(`object` as const) }),
)
const boundaryHistory: fc.Arbitrary<BoundaryHistory> = fc.record({
  form: fc.constantFrom(...BOUNDARY_FORMS),
  pool: invalidPool,
})
const boundaryStates = [
  `boolean pool`,
  `other invalid pool`,
  `disabled query`,
  `reactive query`,
  `pool beside another option`,
] as const
type BoundaryState = (typeof boundaryStates)[number]

function boundaryStatesOf(history: BoundaryHistory): Array<BoundaryState> {
  return [
    history.pool.kind === `boolean` ? `boolean pool` : `other invalid pool`,
    ...(history.form.startsWith(`disabled`) ? [`disabled query` as const] : []),
    ...(history.form.endsWith(`reactive input`)
      ? [`reactive query` as const]
      : []),
    ...(history.form.includes(`beside`)
      ? [`pool beside another option` as const]
      : []),
  ]
}

const poolValue = (pool: InvalidPool): unknown =>
  pool.kind === `null` ? null : pool.kind === `object` ? {} : pool.value

function boundaryDriver(driver: LiveQueryDriver) {
  return async (
    history: BoundaryHistory,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    const source = driver.makeSource<PoolRow>([
      { id: rowId(0), team: `a`, age: 1 },
    ])
    const query = (q: any, at: Team) =>
      q
        .from({ items: source.collection })
        .where(({ items }: any) => driver.ops.eq(items.team, at))
    const pool = poolValue(history.pool) as PooledLiveQueries
    const mounts: Record<BoundaryForm, () => LiveQueryHandle> = {
      config: () => driver.mountConfig((q) => query(q, `a`), { pool }),
      'disabled config': () => driver.mountConfig(() => null as any, { pool }),
      'disabled reactive input': () =>
        driver.mountControllable(() => null, `a`, { pool }),
      'config beside gcTime': () =>
        driver.mountConfig((q) => query(q, `a`), { pool, gcTime: 5 }),
      'config beside queryKey': () =>
        driver.mountConfig((q) => query(q, `a`), {
          pool,
          queryKey: [`teams`, `a`],
        }),
      'reactive input': () =>
        driver.mountControllable((q, at: Team) => query(q, at), `a`, { pool }),
    }
    let handle: LiveQueryHandle | undefined
    try {
      handle = mounts[history.form]()
      await handle.flush()
      handle.current()
      observe(`outcome`, { rejected: null })
    } catch (error) {
      rethrowOracleFailure(error)
      observe(`outcome`, {
        rejected: error instanceof Error ? error.name : typeof error,
      })
    } finally {
      handle?.unmount()
      await source.collection.cleanup({ dependents: true })
    }
  }
}

function registerPoolOptionBoundary(
  driver: LiveQueryDriver,
  id: string,
  owns: ReadonlyArray<string>,
): void {
  const law = `pool option boundary`
  oracleProperty({
    id: `framework.${id}.pooling.pool-option-boundary`,
    owns,
    law: {
      statement: `Every pool value other than pooledLiveQueries or undefined, in a config, a disabled config, a disabled reactive input, a config beside gcTime or queryKey, or a reactive input, rejects with InvalidPoolOptionError by the first read of the result.`,
      authority: `AGENTS.md: a contract contradiction fails at the boundary, not with a fallback; InvalidPoolOptionError (docs/reference/errors); the removed invalid-pool scenario of packages/db/tests/conformance/suite.ts`,
      limits: `Invalid values: booleans, integers, strings, null and a plain object. Where the adapter throws (mount, flush or the read) is its freedom; the message is not compared.`,
    },
    histories: {
      arbitrary: boundaryHistory,
      states: boundaryStates,
      runs: 25,
      fixedSeeds: [2541],
      constructed: [
        ...BOUNDARY_FORMS.map((form) => ({
          name: `a generated invalid pool on a ${form}`,
          enters: boundaryStatesOf({ form, pool: { kind: `null` } }).filter(
            (state) => state !== `other invalid pool`,
          ),
          build: (generated: BoundaryHistory): BoundaryHistory => ({
            ...generated,
            form,
          }),
        })),
        {
          // The removed boolean form, which an adapter also uses internally.
          name: `a boolean pool on a generated form`,
          enters: [`boolean pool`] as Array<BoundaryState>,
          build: (generated: BoundaryHistory): BoundaryHistory => ({
            form: generated.form,
            pool:
              generated.pool.kind === `boolean`
                ? generated.pool
                : { kind: `boolean`, value: false },
          }),
        },
        {
          name: `a value of another kind on a generated form`,
          enters: [`other invalid pool`] as Array<BoundaryState>,
          build: (generated: BoundaryHistory): BoundaryHistory => ({
            form: generated.form,
            pool:
              generated.pool.kind === `boolean`
                ? { kind: `null` }
                : generated.pool,
          }),
        },
      ],
    },
    model: () => ({ rejected: `InvalidPoolOptionError` }),
    reached: (history) => boundaryStatesOf(history),
    driver: boundaryDriver(driver),
    check: (_history, trace, expected) =>
      differs(
        `outcome`,
        law,
        observed(trace, `outcome`),
        expected,
        `the hook accepted a pool value that is not pooledLiveQueries`,
      ) ?? pass,
    calibrations: [
      {
        name: `the hook falls back to an unpooled query`,
        law,
        history: { constructed: `a generated invalid pool on a config` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `outcome`
              ? { ...entry, value: { rejected: null } }
              : entry,
          ),
      },
    ],
    timeout: oracleRuns(30_000),
  })
}
