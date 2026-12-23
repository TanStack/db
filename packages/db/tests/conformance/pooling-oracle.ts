/**
 * This oracle owns the pooling promise every framework binding makes for
 * equality-filtered live queries on one source Collection: how many source
 * subscriptions its bindings hold, which rows each binding publishes, what a
 * reactive binding publishes from mount and while its parameter moves it to
 * other equality values, and which `pool` values it accepts. Each framework's
 * conformance oracle file registers it with that framework's driver and owns
 * that framework's hook.
 *
 * ```ts
 * bind({ query: eq(team, 'a'), pool: pooledLiveQueries })
 * bind({ query: eq(team, 'b'), pool: pooledLiveQueries, gcTime: 1 }) // → one source subscription for both
 * bind({ query: eq(team, 'a'), pool: pooledLiveQueries, autoIndex }) // → a subscription of its own
 * bind({ query: eq(team, 'a') })                                     // → a subscription of its own
 * bind({ params: () => team, query: eq(team), pool })                // → after a switch, only the new team's rows
 * bind({ query, pool: true })                                        // → rejects with InvalidPoolOptionError
 * ```
 *
 * Why does a pooled binding need its own law? A pooled view reads its rows
 * from a partition group that several bindings share, so a binding can publish
 * correct rows while it holds a subscription of its own (the pool option was
 * dropped, or kept beside an option that needs its own Collection), or share
 * a partition and still show the old group's rows for a turn after its
 * parameter changes. Neither is visible in the rows of a binding that keeps
 * its parameter.
 *
 * Three parts decide the observations. The equality fields are the fields a
 * query filters by `eq`; one equality partition serves every sharing query
 * with those fields on one source, through one source subscription. The
 * equality values are a binding's literals for those fields; for a sharing
 * binding they name its partition group. The opt-in is the config: a binding
 * shares only when its config passes `pooledLiveQueries` and holds no option
 * other than `query`, `pool`, `gcTime` and the hook's `queryKey`.
 *
 * - Pool sharing: at every settled checkpoint, counted once a Collection a
 *   parameter change replaced has retired, or at the 500 ms bound if it has
 *   not (when it retires is the binding retention law's), and at once for a
 *   sharing binding or a switch that replaced no Collection, the source has
 *   one subscriber per set of equality fields among sharing bindings, plus
 *   one per other binding, and none after every binding unmounts.
 * - Pooled rows: at every settled checkpoint, each binding publishes the
 *   source rows its filter selects, with their values, in key order, in
 *   `data` and as a keyed `state` Map from each row's key to the row, with
 *   status `ready`, as one or two writes in a turn move rows between groups.
 * - Group switch: from mount, and after each parameter change, every value a
 *   reactive binding publishes until it settles holds only rows its current
 *   equality values select, each once, or none while it loads, and its last
 *   value holds exactly those rows, in `data` and in its keyed `state`.
 * - Pool option boundary: every `pool` value other than `pooledLiveQueries`
 *   or `undefined`, a look-alike object included, rejects with
 *   `InvalidPoolOptionError` by the first read of the result, in every config
 *   and reactive form.
 *
 * The authority is the conformance contract's sharing policy (contract.ts,
 * `features.pooledEqFilters`) and the live-queries guide's pooling section,
 * which says results are the same with or without pooling and that a pooled
 * config can contain only `query`, `pool`, `gcTime` and the hook's
 * `queryKey`; "any other option, including ... an explicitly supplied
 * `undefined` field, compiles its own Collection." The switch law is a maintainer decision over contract.ts's
 * reactive swap rule; the boundary law is AGENTS.md's rule that a contract
 * contradiction fails at the boundary, with docs/errors.md Error 251.
 *
 * The model reads only the history: the source rows, each binding's form,
 * config, equality fields and values, and the writes and switches. It
 * predicts the subscriber count and each binding's rows and keyed entries at
 * each settled checkpoint, and the rows a publication log may hold. The
 * driver mounts every binding through the framework's driver, flushes, then
 * applies each step, flushing after each one that ends its turn. A switch of
 * a binding that does not share also waits for the replaced, unobserved
 * Collection's garbage collection, bounded by 500 ms; flushing a framework
 * does not flush its GC timer. It records
 * `subscriberCount`, each binding's `current()` rows and keyed entries as the
 * binding gave them, its status, and each reactive binding's publication log
 * from mount and from each switch. After unmount it waits up to 500 ms for
 * the source's last subscriber to leave.
 *
 * Limits: one source of up to five rows over three teams and three ages, and
 * one to six bindings; filters by `team`, `age` or both, with no other clause
 * and no select; a parameter change keeps its binding's equality fields, so a
 * partition that loses its last view never lingers at a checkpoint. The
 * publication log records no status, so an absent or empty turn before the
 * last is accepted whether or not the binding is loading. Pool
 * internals (partition release timing, view materialization) stay with the
 * pooled live query oracle; disabled pooled queries, DbClient and Suspense
 * with their owners.
 */
import fc from 'fast-check'
import { pooledLiveQueries } from '@tanstack/db'
import { oracleRuns } from '../oracle-config'
import { differs, oracleProperty, pass, violation } from '../oracle-property'
import { rethrowOracleFailure } from '../oracle-assertion-adapter'
import { ScenarioLifetime } from './scenario-lifetime'
import { corruptAt } from './trace-edits'
import { selectedRowKeys } from './result-laws'
import type { Calibration, Observation, Verdict } from '../oracle-property'
import type {
  ControllableHandle,
  LiveQueryDriver,
  LiveQueryHandle,
  QueryBuild,
  SourceHandle,
} from './contract'
import type { PooledLiveQueries } from '@tanstack/db'

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------
//
// A binding filters by one set of equality fields and starts at its first
// equality values. A callback binding has no options, so it never opts in. A
// config or controllable binding passes `pooledLiveQueries`, omits `pool`, or
// passes `pool: undefined`, beside nothing, `gcTime`, an explicit `gcTime:
// undefined`, or (config only) a `queryKey` or an explicit `autoIndex:
// undefined`. A controllable binding walks its
// equality values, one step per `switch`, which names the nth reactive
// binding; every value keeps the binding's equality fields. A write inserts a
// row, or updates or deletes the row at an index of the current rows, and may
// share its turn with the next write. `resolve` drops a write or switch that
// has no target, so every resolved history is legal.
//
// Vocabulary: `EqualityValues` is a binding's literals; for a sharing binding
// they name its partition group (glossary). The model also calls the rows an
// unpooled binding selects its group; that group is model-only.

const TEAMS = [`a`, `b`, `c`] as const
const AGES = [1, 2, 3] as const
type Team = (typeof TEAMS)[number]
type Age = (typeof AGES)[number]
type EqualityFields = `team` | `age` | `team and age`
type EqualityValues = { team: Team; age: Age }
type PoolRow = { id: string; team: Team; age: Age }
type PoolOption = `pooledLiveQueries` | `omitted` | `undefined`
type Beside =
  `nothing` | `gcTime` | `undefined gcTime` | `queryKey` | `undefined autoIndex`

type PoolBinding = {
  form: `callback` | `config` | `controllable`
  pool: PoolOption
  beside: Beside
  fields: EqualityFields
  /** The first equality values, then one more per switch (controllable only). */
  groups: Array<EqualityValues>
}
type PoolStep =
  | { kind: `insert`; team: Team; age: Age; shareTurn: boolean }
  | { kind: `update`; at: number; team: Team; age: Age; shareTurn: boolean }
  | { kind: `delete`; at: number; shareTurn: boolean }
  | { kind: `switch`; binding: number }
type PoolHistory = {
  rows: Array<EqualityValues>
  bindings: Array<PoolBinding>
  steps: Array<PoolStep>
}

const MAX_ROWS = 5
const MAX_BINDINGS = 6
const MAX_STEPS = 6
const team = fc.constantFrom(...TEAMS)
const age = fc.constantFrom(...AGES)
const equalityValues = fc.record({ team, age })
const oneGroup = fc.array(equalityValues, { minLength: 1, maxLength: 1 })
const fields = fc.constantFrom<EqualityFields>(`team`, `age`, `team and age`)
const poolOption = fc.constantFrom<PoolOption>(
  `pooledLiveQueries`,
  `omitted`,
  `undefined`,
)
const poolBinding: fc.Arbitrary<PoolBinding> = fc.oneof(
  fc.record({
    form: fc.constant(`callback` as const),
    pool: fc.constant(`omitted` as const),
    beside: fc.constant(`nothing` as const),
    fields,
    groups: oneGroup,
  }),
  fc.record({
    form: fc.constant(`config` as const),
    pool: poolOption,
    beside: fc.constantFrom<Beside>(
      `nothing`,
      `gcTime`,
      `undefined gcTime`,
      `queryKey`,
      `undefined autoIndex`,
    ),
    fields,
    groups: oneGroup,
  }),
  fc.record({
    form: fc.constant(`controllable` as const),
    pool: poolOption,
    beside: fc.constantFrom<Beside>(`nothing`, `gcTime`, `undefined gcTime`),
    fields,
    groups: fc.array(equalityValues, { minLength: 1, maxLength: 3 }),
  }),
)
const shareTurn = fc.boolean()
const poolStep: fc.Arbitrary<PoolStep> = fc.oneof(
  fc.record({ kind: fc.constant(`insert` as const), team, age, shareTurn }),
  fc.record({
    kind: fc.constant(`update` as const),
    at: fc.nat({ max: MAX_ROWS - 1 }),
    team,
    age,
    shareTurn,
  }),
  fc.record({
    kind: fc.constant(`delete` as const),
    at: fc.nat({ max: MAX_ROWS - 1 }),
    shareTurn,
  }),
  fc.record({
    kind: fc.constant(`switch` as const),
    binding: fc.nat({ max: MAX_BINDINGS - 1 }),
  }),
)
const poolHistory: fc.Arbitrary<PoolHistory> = fc.record({
  rows: fc.array(equalityValues, { maxLength: MAX_ROWS }),
  bindings: fc.array(poolBinding, { minLength: 1, maxLength: MAX_BINDINGS }),
  steps: fc.array(poolStep, { maxLength: MAX_STEPS }),
})

/** A step with its target resolved against the rows and groups before it. */
type PlanStep =
  | { kind: `insert` | `update` | `delete`; row: PoolRow; settle: boolean }
  | { kind: `switch`; binding: number; to: EqualityValues }
type PoolPlan = {
  history: PoolHistory
  initial: Array<PoolRow>
  steps: Array<PlanStep>
}

const rowId = (index: number) => `k${String(index).padStart(2, `0`)}`

// Legality: a write or switch with no target is dropped here, never filtered
// after generation. Row ids are fixed-width, so string order is key order. A
// write that shares its turn settles anyway when no write follows it, and a
// turn never holds more than two writes.
function resolvePool(history: PoolHistory): PoolPlan {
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
  const shares: Array<boolean> = []
  for (const step of history.steps) {
    if (step.kind === `switch`) {
      // A switch names the nth reactive binding, so most switches land.
      if (reactive.length === 0) continue
      const target = reactive[step.binding % reactive.length]!
      const to = history.bindings[target]!.groups[position[target]! + 1]
      if (!to) continue
      position[target]!++
      steps.push({ kind: `switch`, binding: target, to })
      shares.push(false)
      continue
    }
    if (step.kind === `insert`) {
      const row = { id: rowId(next++), team: step.team, age: step.age }
      rows = [...rows, row]
      steps.push({ kind: `insert`, row, settle: true })
    } else {
      const target = rows[step.at]
      if (!target) continue
      if (step.kind === `delete`) {
        rows = rows.filter((row) => row.id !== target.id)
        steps.push({ kind: `delete`, row: target, settle: true })
      } else {
        const row = { id: target.id, team: step.team, age: step.age }
        rows = rows.map((existing) => (existing.id === row.id ? row : existing))
        steps.push({ kind: `update`, row, settle: true })
      }
    }
    shares.push(step.shareTurn)
  }
  // A turn holds at most two writes: a write that joins the one before it
  // ends the turn.
  for (const [index, step] of steps.entries()) {
    if (step.kind === `switch` || !shares[index]) continue
    const previous = steps[index - 1]
    const following = steps[index + 1]
    step.settle =
      (previous !== undefined &&
        previous.kind !== `switch` &&
        !previous.settle) ||
      following === undefined ||
      following.kind === `switch`
  }
  return { history, initial, steps }
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// The model replays the plan over a plain array of rows and each binding's
// current equality values. A row matches a binding when it equals the values
// in every equality field. Subscriptions are counted from the contract's and
// the guide's sentences: a binding shares when its config passes
// pooledLiveQueries and names no key but `query`, `pool`, `gcTime` and the
// hook's own `queryKey` (an explicit `gcTime: undefined` is still `gcTime`;
// an explicit `autoIndex: undefined` is another option); sharing bindings
// hold one subscription per set of equality fields, and every other binding
// holds one.

type Owed = { rows: Array<string>; entries: Array<string> }
type Checkpoint = {
  checkpoint: string
  subscribers: number
  results: Array<Owed>
  /** Each reactive binding whose publication log this checkpoint judges. */
  logs?: Array<{ binding: number } & Owed>
}
type PoolExpected = { checkpoints: Array<Checkpoint>; reached: Set<PoolState> }

const states = [
  `callback binding`,
  `unpooled config binding`,
  `pool given as undefined`,
  `pool beside gcTime`,
  `pool beside queryKey`,
  `pool beside another option`,
  `pooled peers in one partition group`,
  `partition groups of one equality partition`,
  `pooled equality partitions`,
  `unpooled beside pooled`,
  `pooled switch drops a row`,
  `unpooled switch drops a row`,
  `row enters a partition group`,
  `row leaves a partition group`,
  `insert into a partition group`,
  `delete from a partition group`,
  `lower key joins above a higher key`,
  `two writes in one turn`,
] as const
type PoolState = (typeof states)[number]

const matches = (
  fieldSet: EqualityFields,
  at: EqualityValues,
  row: EqualityValues,
) =>
  (fieldSet === `age` || row.team === at.team) &&
  (fieldSet === `team` || row.age === at.age)
// A row is compared by its selected fields with their types, keyed in sorted
// order, so a wrong type or an extra public field differs.
const canonical = (values: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(values).sort(([left], [right]) => (left < right ? -1 : 1)),
    ),
  )
const rowValue = (row: PoolRow) => canonical({ ...row })
const groupKey = (fieldSet: EqualityFields, at: EqualityValues) =>
  `${fieldSet}=${fieldSet === `age` ? `` : at.team}/${fieldSet === `team` ? `` : at.age}`
const sharing = (binding: PoolBinding) =>
  binding.pool === `pooledLiveQueries` &&
  binding.beside !== `undefined autoIndex`
const owedOf = (rows: ReadonlyArray<PoolRow>): Owed => ({
  rows: rows.map(rowValue),
  entries: rows.map((row) => `${row.id}=${rowValue(row)}`),
})

function poolModel(plan: PoolPlan): PoolExpected {
  const { bindings } = plan.history
  const reached = new Set<PoolState>()
  let rows = [...plan.initial]
  const current = bindings.map((binding) => binding.groups[0]!)
  const shared = bindings.filter(sharing)
  const subscribers =
    new Set(shared.map((binding) => binding.fields)).size +
    bindings.filter((binding) => !sharing(binding)).length
  const selected = (binding: number) =>
    rows
      .filter((row) =>
        matches(bindings[binding]!.fields, current[binding]!, row),
      )
      .sort((left, right) => (left.id < right.id ? -1 : 1))
  const results = () => bindings.map((_, binding) => owedOf(selected(binding)))
  const reactive = bindings.flatMap((binding, index) =>
    binding.form === `controllable` ? [index] : [],
  )
  const checkpoints: Array<Checkpoint> = [
    {
      checkpoint: `mount`,
      subscribers,
      results: results(),
      logs: reactive.map((binding) => ({
        binding,
        ...owedOf(selected(binding)),
      })),
    },
  ]

  for (const binding of bindings) {
    if (binding.form === `callback`) reached.add(`callback binding`)
    if (binding.form === `config` && binding.pool !== `pooledLiveQueries`)
      reached.add(`unpooled config binding`)
    if (binding.pool === `undefined`) reached.add(`pool given as undefined`)
    if (
      binding.pool === `pooledLiveQueries` &&
      (binding.beside === `gcTime` || binding.beside === `undefined gcTime`)
    )
      reached.add(`pool beside gcTime`)
    if (binding.pool === `pooledLiveQueries` && binding.beside === `queryKey`)
      reached.add(`pool beside queryKey`)
    if (binding.pool === `pooledLiveQueries` && !sharing(binding))
      reached.add(`pool beside another option`)
  }
  const keys = shared.map((binding) =>
    groupKey(binding.fields, binding.groups[0]!),
  )
  if (new Set(keys).size < keys.length)
    reached.add(`pooled peers in one partition group`)
  if (
    shared.some((binding, index) =>
      shared.some(
        (other, at) =>
          at !== index &&
          other.fields === binding.fields &&
          keys[at] !== keys[index],
      ),
    )
  )
    reached.add(`partition groups of one equality partition`)
  if (new Set(shared.map((binding) => binding.fields)).size > 1)
    reached.add(`pooled equality partitions`)
  if (shared.length > 0 && shared.length < bindings.length)
    reached.add(`unpooled beside pooled`)

  for (const [index, step] of plan.steps.entries()) {
    const checkpoint = `step ${index}`
    if (step.kind === `switch`) {
      const before = new Set(selected(step.binding).map((row) => row.id))
      current[step.binding] = step.to
      const after = selected(step.binding)
      // A switch matters to the law when the old selection held a row that
      // the new one does not: only then can a stale value show.
      if ([...before].some((id) => after.every((row) => row.id !== id)))
        reached.add(
          sharing(bindings[step.binding]!)
            ? `pooled switch drops a row`
            : `unpooled switch drops a row`,
        )
      checkpoints.push({
        checkpoint,
        subscribers,
        results: results(),
        logs: [{ binding: step.binding, ...owedOf(after) }],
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
    if (!step.settle) reached.add(`two writes in one turn`)
    for (const [binding, input] of bindings.entries()) {
      if (!sharing(input)) continue
      const was =
        before !== undefined && matches(input.fields, current[binding]!, before)
      const is =
        step.kind !== `delete` &&
        matches(input.fields, current[binding]!, step.row)
      if (step.kind === `insert` && is)
        reached.add(`insert into a partition group`)
      if (step.kind === `delete` && was)
        reached.add(`delete from a partition group`)
      if (step.kind === `update` && !was && is) {
        reached.add(`row enters a partition group`)
        if (selected(binding).some((row) => row.id > step.row.id))
          reached.add(`lower key joins above a higher key`)
      }
      if (step.kind === `update` && was && !is)
        reached.add(`row leaves a partition group`)
    }
    if (step.settle)
      checkpoints.push({ checkpoint, subscribers, results: results() })
  }
  return { checkpoints, reached }
}

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------
//
// The driver records only public observations, as the binding gave them: the
// source's `subscriberCount`; each binding's `current()` rows (or `null` when
// `data` is not an array), its keyed entries as `key=row` (or `null` when it
// has no `state` map) and its status; and each reactive binding's publication
// log, from mount and from just before each `setParam`. It flushes every
// binding before it reads a checkpoint, so each one is settled.

type ResultSeen = {
  rows: Array<string> | null
  entries: Array<string> | null
  status: string
}
/**
 * One turn of a publication log: its rows, `absent` for `undefined` or `null`
 * (a loading turn), or `not an array` for any other value.
 */
type TurnSeen = Array<string> | `absent` | `not an array`
type LogSeen = {
  binding: number
  rows: Array<TurnSeen>
  entries: Array<TurnSeen>
}
type CheckpointSeen = {
  subscribers: number
  results: Array<ResultSeen>
  logs?: Array<LogSeen>
}

const seenValue = (row: unknown) =>
  typeof row === `object` && row !== null
    ? canonical(
        Object.fromEntries(
          selectedRowKeys(row).map((key) => [
            String(key),
            (row as Record<PropertyKey, unknown>)[key],
          ]),
        ),
      )
    : `not a row: ${String(row)}`
const seenEntry = ([key, row]: readonly [unknown, unknown]) =>
  `${String(key)}=${seenValue(row)}`
const byKey = (
  [left]: readonly [unknown, unknown],
  [right]: readonly [unknown, unknown],
) => (String(left) < String(right) ? -1 : 1)
const hasEntries = (
  state: unknown,
): state is { entries: () => Iterable<readonly [unknown, unknown]> } =>
  typeof (state as { entries?: unknown } | null)?.entries === `function`

function resultOf(handle: LiveQueryHandle): ResultSeen {
  const { data, state, status } = handle.current()
  return {
    rows: Array.isArray(data) ? data.map(seenValue) : null,
    entries: hasEntries(state)
      ? [...state.entries()].sort(byKey).map(seenEntry)
      : null,
    status,
  }
}
function logOf(
  handle: ControllableHandle<EqualityValues>,
  binding: number,
  from: number,
): LogSeen {
  return {
    binding,
    rows: handle
      .publications()
      .slice(from)
      .map((value): TurnSeen =>
        Array.isArray(value)
          ? value.map(seenValue)
          : value === undefined || value === null
            ? `absent`
            : `not an array`,
      ),
    entries: handle
      .statePublications()
      .slice(from)
      .map((entries): TurnSeen =>
        Array.isArray(entries)
          ? entries.map(seenEntry)
          : entries === null
            ? `absent`
            : `not an array`,
      ),
  }
}

const UNMOUNT_BOUND_MS = 500
// The gcTime beside a pool only names the key the sharing rule reads. It is
// the adapters' default, 1 ms. A switch observes sharing after the replaced
// live-query Collection retires; when it retires is the binding retention
// oracle's law, whose 500 ms bound also bounds this fixture's wait.
const GC_TIME_MS = 1

// The config a binding mounts with, exactly as its history names it.
function configOf(binding: PoolBinding, index: number) {
  const opts = {
    ...(binding.pool === `pooledLiveQueries` && { pool: pooledLiveQueries }),
    ...(binding.pool === `undefined` && { pool: undefined }),
    ...(binding.beside === `gcTime` && { gcTime: GC_TIME_MS }),
    ...(binding.beside === `undefined gcTime` && { gcTime: undefined }),
    ...(binding.beside === `undefined autoIndex` && { autoIndex: undefined }),
    ...(binding.beside === `queryKey` && { queryKey: [`pooling`, index] }),
  }
  return Object.keys(opts).length === 0 ? undefined : opts
}

function poolDriver(driver: LiveQueryDriver) {
  return async (
    plan: PoolPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    const lifetime = new ScenarioLifetime()
    const handles: Array<LiveQueryHandle> = []
    // Every binding unmounts even when another one's unmount throws; the
    // failures are reported together after all of them ran.
    const unmountAll = () => {
      const failures: Array<unknown> = []
      for (const handle of handles.splice(0))
        try {
          handle.unmount()
        } catch (error) {
          failures.push(error)
        }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1)
        throw new AggregateError(
          failures,
          `${failures.length} bindings failed to unmount`,
        )
    }
    lifetime.defer(unmountAll)
    await lifetime.run(async () => {
      try {
        const source: SourceHandle<PoolRow> = driver.makeSource(plan.initial)
        lifetime.defer(() => source.collection.cleanup({ dependents: true }))
        const query =
          (fieldSet: EqualityFields, at: EqualityValues): QueryBuild =>
          (q) => {
            let built = q.from({ items: source.collection })
            if (fieldSet !== `age`)
              built = built.where(({ items }: { items: PoolRow }) =>
                driver.ops.eq(items.team, at.team),
              )
            if (fieldSet !== `team`)
              built = built.where(({ items }: { items: PoolRow }) =>
                driver.ops.eq(items.age, at.age),
              )
            return built
          }
        const reactive: Array<number> = []
        for (const [index, binding] of plan.history.bindings.entries()) {
          const first = binding.groups[0]!
          if (binding.form === `controllable`) reactive.push(index)
          handles.push(
            binding.form === `callback`
              ? driver.mount(query(binding.fields, first))
              : binding.form === `config`
                ? driver.mountConfig(
                    query(binding.fields, first),
                    configOf(binding, index),
                  )
                : driver.mountControllable<EqualityValues>(
                    (q, at) => query(binding.fields, at)(q),
                    first,
                    configOf(binding, index),
                  ),
          )
        }
        const settle = async () => {
          for (const handle of handles) await handle.flush()
        }
        const controllable = (binding: number) =>
          handles[binding] as ControllableHandle<EqualityValues>
        const seen = (logs?: Array<LogSeen>): CheckpointSeen => ({
          subscribers: source.collection.subscriberCount,
          results: handles.map(resultOf),
          ...(logs && { logs }),
        })
        await settle()
        observe(
          `mount`,
          seen(
            reactive.map((binding) => logOf(controllable(binding), binding, 0)),
          ),
        )
        for (const [index, step] of plan.steps.entries()) {
          if (step.kind === `switch`) {
            const handle = controllable(step.binding)
            const before = handle.publications().length
            const replaced = handle.collection()
            await handle.setParam(step.to)
            await settle()
            // The rows and the publication log are read at the settled cut.
            const settled = seen([logOf(handle, step.binding, before)])
            // The subscriber count counts once the Collection the switch
            // replaced has retired: when it retires is the binding retention
            // law's, so the wait has the bound the unmount checkpoint has, and
            // at that bound the count is the observation, as it is there. A
            // sharing binding replaces a pooled view, not a Collection of its
            // own, and reading a pooled view's `status` would materialize a
            // live-query Collection under it, so only a binding that does not
            // share waits.
            if (
              !sharing(plan.history.bindings[step.binding]!) &&
              replaced &&
              replaced !== handle.collection()
            ) {
              const deadline = performance.now() + UNMOUNT_BOUND_MS
              while (
                replaced.subscriberCount === 0 &&
                replaced.status !== `cleaned-up` &&
                performance.now() < deadline
              )
                await new Promise((resolve) => setTimeout(resolve, 5))
            }
            observe(`step ${index}`, {
              ...settled,
              subscribers: source.collection.subscriberCount,
            })
            continue
          }
          if (step.kind === `insert`) source.insert(step.row)
          else if (step.kind === `update`) source.update(step.row)
          else source.remove(step.row)
          if (!step.settle) continue
          await settle()
          observe(`step ${index}`, seen())
        }
        unmountAll()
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
//
// `walk` visits every checkpoint the model owes, in order, and hands each
// recorded one to the law's judge, so the first wrong observation is the one
// reported. A checkpoint the driver never recorded is a production error when
// production threw, and a missing observation otherwise; a throw after the
// last owed checkpoint fails every law too.

const observed = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value

function walk(
  law: string,
  trace: ReadonlyArray<Observation>,
  expected: PoolExpected,
  judge: (seen: CheckpointSeen, owed: Checkpoint) => Verdict | undefined,
): Verdict {
  const thrown = observed(trace, `production error`) as
    { name: string; message: string } | undefined
  const threw = (checkpoint: string) =>
    violation(
      checkpoint,
      `production threw ${thrown!.name}: ${thrown!.message}`,
      law,
    )
  for (const owed of expected.checkpoints) {
    const seen = observed(trace, owed.checkpoint) as CheckpointSeen | undefined
    if (!seen)
      return thrown
        ? threw(owed.checkpoint)
        : violation(
            owed.checkpoint,
            `the driver recorded no "${owed.checkpoint}"`,
            law,
          )
    const wrong = judge(seen, owed)
    if (wrong) return wrong
  }
  return thrown ? threw(`production error`) : pass
}

// Sharing compares the subscriber count at each settled checkpoint, then the
// count once every binding has unmounted.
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

// Rows compare each binding's whole settled result: rows in key order, keyed
// entries, and status.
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
      `a binding's settled result differs from the rows its filter selects`,
    ),
  )
}

// A publication log is judged turn by turn: an absent value is a loading
// turn, a value that is neither absent nor an array is malformed, any other
// turn holds only owed rows, each once, and the last turn, at the settled
// cut, holds exactly the owed rows.
function judgeLog(
  checkpoint: string,
  law: string,
  surface: `rows` | `keyed state`,
  turns: ReadonlyArray<TurnSeen>,
  owed: ReadonlyArray<string>,
): Verdict | undefined {
  if (turns.length === 0)
    return violation(checkpoint, `the binding published no ${surface}`, law)
  const allowed = new Set(owed)
  for (const turn of turns) {
    if (turn === `absent`) continue
    if (turn === `not an array`)
      return violation(
        checkpoint,
        `the binding published ${surface} that is not an array`,
        law,
      )
    if (new Set(turn).size < turn.length)
      return violation(
        checkpoint,
        `the binding published a row twice in its ${surface}`,
        law,
        { actual: turn, expected: [...allowed] },
      )
    const stale = turn.filter((row) => !allowed.has(row))
    if (stale.length > 0)
      return violation(
        checkpoint,
        `the binding published ${surface} its equality values do not select`,
        law,
        { actual: stale, expected: [...allowed] },
      )
  }
  const last = turns.at(-1)!
  return differs(
    checkpoint,
    law,
    Array.isArray(last) ? [...last].sort() : last,
    [...owed].sort(),
    `the binding's last ${surface} are not its selected rows`,
  )
}

function checkSwitch(
  _plan: PoolPlan,
  trace: ReadonlyArray<Observation>,
  expected: PoolExpected,
): Verdict {
  const law = `group switch`
  return walk(law, trace, expected, (seen, owed) => {
    for (const log of owed.logs ?? []) {
      const recorded = seen.logs?.find(
        (candidate) => candidate.binding === log.binding,
      )
      if (!recorded)
        return violation(
          owed.checkpoint,
          `the driver recorded no publication log for binding ${log.binding}`,
          law,
        )
      const wrong =
        judgeLog(owed.checkpoint, law, `rows`, recorded.rows, log.rows) ??
        judgeLog(
          owed.checkpoint,
          law,
          `keyed state`,
          recorded.entries,
          log.entries,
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
// Four constructed histories enter every declared state in every campaign,
// each built in front of the generated history so its rows, bindings and
// steps still vary the rest: pooled peers in and across partition groups and
// equality partitions beside an unpooled callback, with two writes in one
// turn that move a lower key into a group above a higher key, an insert and
// a delete; a pooled switch away and back beside a kept peer; an unpooled
// reactive switch beside a pooled peer; and each config beside the pool.

const ageOf = (history: PoolHistory): Age => history.rows[0]?.age ?? 2
const otherAge = (history: PoolHistory): Age => (ageOf(history) === 3 ? 1 : 3)
const splice = (
  required: PoolHistory,
  generated: PoolHistory,
): PoolHistory => ({
  rows: [...required.rows, ...generated.rows].slice(0, MAX_ROWS),
  bindings: [...required.bindings, ...generated.bindings].slice(
    0,
    MAX_BINDINGS,
  ),
  steps: [...required.steps, ...generated.steps].slice(0, MAX_STEPS),
})
const bind = (
  form: PoolBinding[`form`],
  fieldSet: EqualityFields,
  groups: Array<EqualityValues>,
  pool: PoolOption = `pooledLiveQueries`,
  beside: Beside = `nothing`,
): PoolBinding => ({ form, pool, beside, fields: fieldSet, groups })

const PEERS = `pooled peers across partition groups and equality partitions beside unpooled bindings`
const SWITCH = `a pooled switch away and back beside a kept peer`
const UNPOOLED_SWITCH = `an unpooled reactive switch beside a pooled peer`
const OPTIONS = `each config beside the pool`

const poolHistories = {
  arbitrary: poolHistory,
  states,
  runs: 25,
  fixedSeeds: [2541],
  fixed: [
    {
      // The removed eq-filter-rows and eq-filter-peers scenarios' shapes: a
      // lower key joins team a above a higher one, then two writes share a
      // turn, then a row moves to team b and leaves.
      name: `two pooled teams beside a pooled team-and-age query and a callback`,
      history: {
        rows: [
          { team: `a`, age: 1 },
          { team: `b`, age: 2 },
          { team: `a`, age: 3 },
        ],
        bindings: [
          bind(`callback`, `team`, [{ team: `a`, age: 1 }], `omitted`),
          bind(`config`, `team`, [{ team: `a`, age: 1 }]),
          bind(`config`, `team`, [{ team: `b`, age: 1 }]),
          bind(`config`, `team and age`, [{ team: `a`, age: 3 }]),
        ],
        steps: [
          { kind: `update`, at: 1, team: `a`, age: 2, shareTurn: false },
          { kind: `update`, at: 0, team: `b`, age: 1, shareTurn: true },
          { kind: `insert`, team: `a`, age: 1, shareTurn: false },
          { kind: `update`, at: 2, team: `b`, age: 3, shareTurn: false },
          { kind: `delete`, at: 2, shareTurn: false },
        ],
      },
    },
    {
      // Seed -321949572, path 7:0:1:1:2:2:3:4:4:4:4: the replaced
      // live-query Collection of an unpooled switch still waited out its
      // gcTime at the settled checkpoint, so the source had two subscribers.
      name: `an unpooled reactive switch while its replaced Collection waits out its gcTime`,
      history: {
        rows: [],
        bindings: [
          bind(
            `controllable`,
            `team`,
            [
              { team: `a`, age: 1 },
              { team: `b`, age: 1 },
            ],
            `undefined`,
          ),
        ],
        steps: [{ kind: `switch`, binding: 0 }],
      },
    },
  ] satisfies Array<{ name: string; history: PoolHistory }>,
  constructed: [
    {
      name: PEERS,
      enters: [
        `callback binding`,
        `pooled peers in one partition group`,
        `partition groups of one equality partition`,
        `pooled equality partitions`,
        `unpooled beside pooled`,
        `row enters a partition group`,
        `row leaves a partition group`,
        `lower key joins above a higher key`,
        `two writes in one turn`,
        `insert into a partition group`,
        `delete from a partition group`,
      ] satisfies Array<PoolState>,
      build: (generated: PoolHistory): PoolHistory =>
        splice(
          {
            rows: [
              { team: `a`, age: ageOf(generated) },
              { team: `b`, age: ageOf(generated) },
              { team: `a`, age: ageOf(generated) },
            ],
            bindings: [
              bind(`config`, `team`, [{ team: `a`, age: 1 }]),
              bind(`controllable`, `team`, [{ team: `a`, age: 2 }]),
              bind(`config`, `team`, [{ team: `b`, age: 1 }]),
              bind(`config`, `age`, [{ team: `c`, age: ageOf(generated) }]),
              bind(`callback`, `team`, [{ team: `a`, age: 1 }], `omitted`),
            ],
            steps: [
              // Row k01 leaves team b and joins team a above k02, in the
              // same turn as an insert into team b.
              {
                kind: `update`,
                at: 1,
                team: `a`,
                age: ageOf(generated),
                shareTurn: true,
              },
              {
                kind: `insert`,
                team: `b`,
                age: ageOf(generated),
                shareTurn: false,
              },
              { kind: `delete`, at: 0, shareTurn: false },
            ],
          },
          generated,
        ),
    },
    {
      name: SWITCH,
      enters: [
        `pooled switch drops a row`,
        `pooled peers in one partition group`,
        `insert into a partition group`,
      ] satisfies Array<PoolState>,
      build: (generated: PoolHistory): PoolHistory =>
        splice(
          {
            rows: [
              { team: `a`, age: ageOf(generated) },
              { team: `b`, age: ageOf(generated) },
            ],
            bindings: [
              bind(`controllable`, `team`, [
                { team: `a`, age: 1 },
                { team: `b`, age: 1 },
                { team: `a`, age: 1 },
              ]),
              bind(`config`, `team`, [{ team: `a`, age: 1 }]),
            ],
            steps: [
              { kind: `switch`, binding: 0 },
              {
                kind: `insert`,
                team: `b`,
                age: otherAge(generated),
                shareTurn: false,
              },
              { kind: `switch`, binding: 0 },
            ],
          },
          generated,
        ),
    },
    {
      name: UNPOOLED_SWITCH,
      enters: [
        `unpooled switch drops a row`,
        `unpooled beside pooled`,
      ] satisfies Array<PoolState>,
      build: (generated: PoolHistory): PoolHistory =>
        splice(
          {
            rows: [{ team: `a`, age: ageOf(generated) }],
            bindings: [
              bind(
                `controllable`,
                `age`,
                [
                  { team: `a`, age: ageOf(generated) },
                  { team: `a`, age: otherAge(generated) },
                ],
                `omitted`,
              ),
              bind(`config`, `age`, [{ team: `a`, age: 1 }]),
            ],
            steps: [{ kind: `switch`, binding: 0 }],
          },
          generated,
        ),
    },
    {
      name: OPTIONS,
      enters: [
        `pool beside gcTime`,
        `pool beside queryKey`,
        `pool beside another option`,
        `pool given as undefined`,
        `unpooled config binding`,
        `pooled peers in one partition group`,
        `unpooled beside pooled`,
      ] satisfies Array<PoolState>,
      build: (generated: PoolHistory): PoolHistory =>
        splice(
          {
            rows: [{ team: `a`, age: ageOf(generated) }],
            bindings: [
              bind(
                `config`,
                `team`,
                [{ team: `a`, age: 1 }],
                `pooledLiveQueries`,
                `gcTime`,
              ),
              bind(
                `controllable`,
                `team`,
                [{ team: `a`, age: 2 }],
                `pooledLiveQueries`,
                `gcTime`,
              ),
              bind(
                `config`,
                `team`,
                [{ team: `a`, age: 1 }],
                `pooledLiveQueries`,
                `queryKey`,
              ),
              bind(
                `controllable`,
                `team`,
                [{ team: `a`, age: 1 }],
                `pooledLiveQueries`,
                `undefined gcTime`,
              ),
              bind(`config`, `team`, [{ team: `a`, age: 1 }], `undefined`),
              bind(
                `config`,
                `team`,
                [{ team: `b`, age: 1 }],
                `pooledLiveQueries`,
                `undefined autoIndex`,
              ),
            ],
            steps: [],
          },
          generated,
        ),
    },
  ],
}

// Calibration edits: one binding's settled result, the logs of a checkpoint,
// and the last turn of one log surface.
const editResult =
  (binding: number, edit: (result: ResultSeen) => ResultSeen) =>
  (seen: CheckpointSeen): CheckpointSeen => ({
    ...seen,
    results: seen.results.map((result, index) =>
      index === binding ? edit(result) : result,
    ),
  })
const editLog =
  (edit: (log: LogSeen) => LogSeen) =>
  (seen: CheckpointSeen): CheckpointSeen => ({
    ...seen,
    ...(seen.logs && { logs: seen.logs.map(edit) }),
  })
const editLastTurn = (
  surface: `rows` | `entries`,
  edit: (turn: Array<string>) => TurnSeen,
) => {
  const lastEdited = (turns: Array<TurnSeen>) =>
    turns.map((turn, index) =>
      index === turns.length - 1 && Array.isArray(turn) ? edit(turn) : turn,
    )
  return (log: LogSeen): LogSeen =>
    surface === `rows`
      ? { ...log, rows: lastEdited(log.rows) }
      : { ...log, entries: lastEdited(log.entries) }
}

// A production throw recorded by the driver must fail every law.
const thrownCalibration = (law: PoolLaw) => ({
  name: `production throws during the history`,
  law,
  history: { constructed: SWITCH },
  corrupt: (trace: ReadonlyArray<Observation>) => [
    ...trace,
    {
      checkpoint: `production error`,
      value: {
        name: `TypeError`,
        message: `pool.createPooledLiveQuery failed`,
      },
    },
  ],
})
// A throw that stopped the driver before an owed checkpoint must fail every
// law, as a production error rather than a missing observation.
const thrownEarlyCalibration = (law: PoolLaw) => ({
  name: `production throws before a checkpoint`,
  law,
  history: { constructed: PEERS },
  difference: `production threw`,
  corrupt: (trace: ReadonlyArray<Observation>) => [
    ...trace.filter(
      (entry) => entry.checkpoint === `mount` || entry.checkpoint === `step 1`,
    ),
    {
      checkpoint: `production error`,
      value: { name: `TypeError`, message: `source.update failed` },
    },
  ],
})
// A checkpoint the driver did not record must fail every law.
const missingCalibration = (law: PoolLaw) => ({
  name: `the driver records no checkpoint after a write`,
  law,
  history: { constructed: PEERS },
  corrupt: (trace: ReadonlyArray<Observation>) =>
    trace.filter((entry) => entry.checkpoint !== `step 1`),
})

type PoolLaw = `pool sharing` | `pooled rows` | `group switch`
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
      name: `two equality partitions share one subscription`,
      law: `pool sharing`,
      history: { constructed: PEERS },
      corrupt: corruptAt(`step 1`, (seen: CheckpointSeen) => ({
        ...seen,
        subscribers: seen.subscribers - 1,
      })),
    },
    {
      name: `a pool beside autoIndex shares its partition`,
      law: `pool sharing`,
      history: { constructed: OPTIONS },
      corrupt: corruptAt(`mount`, (seen: CheckpointSeen) => ({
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
    thrownCalibration(`pool sharing`),
    thrownEarlyCalibration(`pool sharing`),
    missingCalibration(`pool sharing`),
  ],
  'pooled rows': [
    {
      name: `a peer sees the row that left its group`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(
        `step 1`,
        editResult(2, (result) => ({
          ...result,
          rows: [
            ...(result.rows ?? []),
            rowValue({ id: `k01`, team: `b`, age: 1 }),
          ],
        })),
      ),
    },
    {
      name: `a binding's keyed state keeps a deleted row`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(
        `step 2`,
        editResult(0, (result) => ({
          ...result,
          entries: [
            `k00=${rowValue({ id: `k00`, team: `a`, age: 1 })}`,
            ...(result.entries ?? []),
          ],
        })),
      ),
    },
    {
      name: `a binding's keyed state keys a row by its index`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(
        `step 1`,
        editResult(0, (result) => ({
          ...result,
          entries: (result.entries ?? []).map(
            (entry, index) => `${index}${entry.slice(entry.indexOf(`=`))}`,
          ),
        })),
      ),
    },
    {
      name: `a binding publishes rows in arrival order`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(
        `step 1`,
        editResult(0, (result) => ({
          ...result,
          rows: [...(result.rows ?? [])].reverse(),
        })),
      ),
    },
    {
      name: `a binding publishes a row's old value`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(
        `step 1`,
        editResult(0, (result) => ({
          ...result,
          rows: (result.rows ?? []).map((row) => {
            const parsed = JSON.parse(row) as PoolRow
            return parsed.id === `k01`
              ? canonical({ ...parsed, team: `b` })
              : row
          }),
        })),
      ),
    },
    {
      name: `a binding publishes a field with another type`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(
        `step 1`,
        editResult(0, (result) => ({
          ...result,
          rows: (result.rows ?? []).map((row) => {
            const parsed = JSON.parse(row) as PoolRow
            return canonical({ ...parsed, age: String(parsed.age) })
          }),
        })),
      ),
    },
    {
      name: `a binding publishes an extra field`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(
        `step 1`,
        editResult(0, (result) => ({
          ...result,
          rows: (result.rows ?? []).map((row) =>
            canonical({ ...(JSON.parse(row) as PoolRow), extra: true }),
          ),
        })),
      ),
    },
    {
      name: `a binding's data is not an array`,
      law: `pooled rows`,
      history: { constructed: PEERS },
      corrupt: corruptAt(
        `mount`,
        editResult(3, (result) => ({ ...result, rows: null })),
      ),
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
    thrownCalibration(`pooled rows`),
    thrownEarlyCalibration(`pooled rows`),
    missingCalibration(`pooled rows`),
  ],
  'group switch': [
    {
      name: `the switching binding shows the old group's row for a turn`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(
        `step 0`,
        editLog((log) => ({
          ...log,
          rows: [[rowValue({ id: `k00`, team: `a`, age: 1 })], ...log.rows],
        })),
      ),
    },
    {
      name: `the switching binding's keyed state keeps the old group`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(
        `step 2`,
        editLog((log) => ({
          ...log,
          entries: [
            ...log.entries,
            [`k01=${rowValue({ id: `k01`, team: `b`, age: 1 })}`],
          ],
        })),
      ),
    },
    {
      name: `the switching binding publishes a single row object for a turn`,
      law: `group switch`,
      history: { constructed: SWITCH },
      difference: `not an array`,
      corrupt: corruptAt(
        `step 0`,
        editLog((log) => ({ ...log, rows: [`not an array`, ...log.rows] })),
      ),
    },
    {
      name: `the switching binding publishes a row twice`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(
        `step 0`,
        editLog(editLastTurn(`rows`, (turn) => [...turn, ...turn])),
      ),
    },
    {
      name: `the switching binding's last rows miss a row of its new group`,
      law: `group switch`,
      history: { constructed: SWITCH },
      difference: `last rows`,
      corrupt: corruptAt(
        `step 0`,
        editLog(editLastTurn(`rows`, (turn) => turn.slice(1))),
      ),
    },
    {
      name: `the switching binding's last data is not an array`,
      law: `group switch`,
      history: { constructed: SWITCH },
      difference: `last rows`,
      corrupt: corruptAt(
        `step 0`,
        editLog(editLastTurn(`rows`, () => `absent`)),
      ),
    },
    {
      name: `the switching binding's last keyed state misses a row`,
      law: `group switch`,
      history: { constructed: SWITCH },
      difference: `last keyed state`,
      corrupt: corruptAt(
        `step 0`,
        editLog(editLastTurn(`entries`, (turn) => turn.slice(1))),
      ),
    },
    {
      name: `the switching binding publishes nothing`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(
        `step 0`,
        editLog((log) => ({ ...log, rows: [] })),
      ),
    },
    {
      name: `the switching binding publishes no keyed state`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(
        `step 0`,
        editLog((log) => ({ ...log, entries: [] })),
      ),
    },
    {
      name: `the driver records no switch log`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(`step 0`, (seen: CheckpointSeen) => ({
        subscribers: seen.subscribers,
        results: seen.results,
      })),
    },
    {
      name: `a reactive binding paints a row outside its group at mount`,
      law: `group switch`,
      history: { constructed: SWITCH },
      corrupt: corruptAt(
        `mount`,
        editLog((log) => ({
          ...log,
          rows: [[rowValue({ id: `k01`, team: `b`, age: 1 })], ...log.rows],
        })),
      ),
    },
    thrownCalibration(`group switch`),
    thrownEarlyCalibration(`group switch`),
    missingCalibration(`group switch`),
  ],
}

const laws: Record<
  PoolLaw,
  {
    statement: string
    authority: string
    check: (
      plan: PoolPlan,
      trace: ReadonlyArray<Observation>,
      expected: PoolExpected,
    ) => Verdict
  }
> = {
  'pool sharing': {
    statement: `At every settled checkpoint, counted after a Collection that a parameter change replaced has retired (within ${UNMOUNT_BOUND_MS} ms), a source read by equality-filtered bindings has one subscriber per set of equality fields among the bindings whose config passes pooledLiveQueries beside no option other than query, pool, gcTime and the hook's queryKey, plus one per other binding, whatever their equality values; after every binding unmounts it has none within ${UNMOUNT_BOUND_MS} ms.`,
    authority: `packages/db/tests/conformance/contract.ts features.pooledEqFilters (queries that pass pooledLiveQueries and filter only by eq on one source share one source subscription per filtered field set; pooling is opt-in per query); docs/guides/live-queries.md, pooling: "A pooled config can contain only query, pool, and gcTime, plus the hook's queryKey. Any other option, including autoIndex, defaultIndexType, or an explicitly supplied undefined field, compiles its own Collection." Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-11: the sharing law takes the guide's rule, and a queryKey, which the hook consumes, does not stop a config from pooling. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: the checkpoint after a parameter change counts once the Collection it replaced has retired, within the ${UNMOUNT_BOUND_MS} ms bound of the unmount checkpoint.`,
    check: checkSharing,
  },
  'pooled rows': {
    statement: `At every settled checkpoint, each binding, pooled or not, publishes in data an array of the source rows its equality filter selects, with their values, in key order, and in its keyed state a Map from each row's key to that row, with status ready, as inserts, updates and deletes, one or two in a turn, move rows into and out of its group.`,
    authority: `docs/guides/live-queries.md, pooling: "Results are the same with or without pooling."; packages/db/tests/conformance/contract.ts ConformanceResult (data is an array for list queries; state is the keyed result map; result helpers do not repair malformed adapter output); the eq-filter-rows, eq-filter-peers and pool-opt-in scenarios that commit 0b539501b removed from packages/db/tests/conformance/suite.ts, which this oracle replaced (suite.ts itself is deleted).`,
    check: checkRows,
  },
  'group switch': {
    statement: `From mount, and after each parameter change, every value a reactive binding, pooled or not, publishes at the end of a turn until it settles holds only rows its current equality values select, each once, or none while it loads, in data and in its keyed state, and its last value holds exactly those rows with their values.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-11: after a parameter change, every value a reactive binding publishes holds only the new equality values' rows, pooled or not, on every adapter. It extends contract.ts's reactive swap rule (every value published after a source swap holds only the new source's rows, or none while it loads) and publication-log.ts's end-of-turn cut; the removed pooled-param-change scenario checked it for pooled bindings, from mount.`,
    check: checkSwitch,
  },
}

const LIMITS = `One source of up to five rows over three teams and three ages, and one to six bindings; equality filters by team, age or both, without another clause or a select; a parameter change keeps its binding's equality fields; the options beside the pool are gcTime, an explicit undefined gcTime, queryKey and an explicit undefined autoIndex. The publication log records no status, so an absent or empty turn before the last is accepted whether or not the binding is loading. Partition release timing and view materialization stay with the pooled live query oracle; disabled pooled queries, DbClient and Suspense stay with their owners.`

export function registerPoolingOracle(
  driver: LiveQueryDriver,
  { owns }: { owns: ReadonlyArray<string> },
): void {
  // Every hook that registers this oracle declares the contract's sharing
  // policy; a driver that dropped the declaration would otherwise change
  // what the model owes.
  if (driver.features?.pooledEqFilters !== true)
    throw new Error(
      `${driver.name} declares no features.pooledEqFilters, which the pooling oracle judges`,
    )
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  for (const law of Object.keys(laws) as Array<PoolLaw>)
    oracleProperty({
      id: `framework.${id}.pooling.${law.replace(/\W+/g, `-`)}`,
      owns,
      law: {
        statement: laws[law].statement,
        authority: laws[law].authority,
        limits: LIMITS,
      },
      histories: poolHistories,
      resolve: resolvePool,
      model: poolModel,
      reached: (_plan, _trace, expected) => [...expected.reached],
      driver: poolDriver(driver),
      check: laws[law].check,
      calibrations: calibrationsFor[law],
      timeout: oracleRuns(90_000),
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
// value that is not pooledLiveQueries, including a copy spread from it. The model owes InvalidPoolOptionError by the first read of
// the result; where the adapter throws (mount, flush or the read) is its
// freedom. The removed scenario's twelve boolean cases stay as fixed
// histories beside the generated ones.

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
  | { kind: `look-alike` }
type BoundaryHistory = { form: BoundaryForm; pool: InvalidPool }

const invalidPool: fc.Arbitrary<InvalidPool> = fc.oneof(
  fc.record({ kind: fc.constant(`boolean` as const), value: fc.boolean() }),
  fc.record({ kind: fc.constant(`number` as const), value: fc.integer() }),
  fc.record({ kind: fc.constant(`string` as const), value: fc.string() }),
  fc.record({ kind: fc.constant(`null` as const) }),
  fc.record({ kind: fc.constant(`object` as const) }),
  fc.record({ kind: fc.constant(`look-alike` as const) }),
)
const boundaryHistory: fc.Arbitrary<BoundaryHistory> = fc.record({
  form: fc.constantFrom(...BOUNDARY_FORMS),
  pool: invalidPool,
})
const boundaryStates = [
  `boolean pool`,
  `look-alike pool`,
  `other invalid pool`,
  `disabled query`,
  `reactive query`,
  `pool beside another option`,
] as const
type BoundaryState = (typeof boundaryStates)[number]

function formStatesOf(form: BoundaryForm): Array<BoundaryState> {
  return [
    ...(form.startsWith(`disabled`) ? [`disabled query` as const] : []),
    ...(form.endsWith(`reactive input`) ? [`reactive query` as const] : []),
    ...(form.includes(`beside`) ? [`pool beside another option` as const] : []),
  ]
}
const valueStateOf = (pool: InvalidPool): BoundaryState =>
  pool.kind === `boolean`
    ? `boolean pool`
    : pool.kind === `look-alike`
      ? `look-alike pool`
      : `other invalid pool`

// A look-alike is spread from pooledLiveQueries, so it carries every own
// property, its methods included; a reader that checks a property instead of
// the value itself accepts it.
const poolValue = (pool: InvalidPool): unknown =>
  pool.kind === `null`
    ? null
    : pool.kind === `object`
      ? {}
      : pool.kind === `look-alike`
        ? { ...pooledLiveQueries }
        : pool.value

function boundaryDriver(driver: LiveQueryDriver) {
  return async (
    history: BoundaryHistory,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    const source = driver.makeSource<PoolRow>([
      { id: rowId(0), team: `a`, age: 1 },
    ])
    const query = (q: Parameters<QueryBuild>[0], at: Team) =>
      q
        .from({ items: source.collection })
        .where(({ items }: { items: PoolRow }) => driver.ops.eq(items.team, at))
    const pool = poolValue(history.pool) as PooledLiveQueries
    const mounts: Record<BoundaryForm, () => LiveQueryHandle> = {
      config: () => driver.mountConfig((q) => query(q, `a`), { pool }),
      'disabled config': () => driver.mountConfig(() => null, { pool }),
      'disabled reactive input': () =>
        driver.mountControllable(() => null, `a`, { pool }),
      'config beside gcTime': () =>
        driver.mountConfig((q) => query(q, `a`), { pool, gcTime: GC_TIME_MS }),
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
      // The handle and the source release independently, and a teardown
      // failure is its own observation after the outcome.
      try {
        handle?.unmount()
      } catch (error) {
        observe(`teardown error`, String(error))
      }
      try {
        await source.collection.cleanup({ dependents: true })
      } catch (error) {
        observe(`teardown error`, String(error))
      }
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
      statement: `Every pool value other than pooledLiveQueries or undefined, a copy spread from it included, in a config, a disabled config, a disabled reactive input, a config beside gcTime or queryKey, or a reactive input, rejects with InvalidPoolOptionError by the first read of the result.`,
      authority: `AGENTS.md: a contract contradiction fails at the boundary, not with a fallback; docs/errors.md Error 251 (InvalidPoolOptionError: "A live query's pool option takes pooledLiveQueries from @tanstack/db, or nothing."); the invalid-pool scenario that commit 0b539501b removed from packages/db/tests/conformance/suite.ts, which this oracle replaced (suite.ts itself is deleted). Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-11: a copy of pooledLiveQueries, even one spread from it, is not pooledLiveQueries and rejects.`,
      limits: `Invalid values: booleans, integers, strings, null, a plain object, and a copy spread from pooledLiveQueries. Where the adapter throws (mount, flush or the read) is its freedom; the message is not compared.`,
    },
    histories: {
      arbitrary: boundaryHistory,
      states: boundaryStates,
      runs: 25,
      fixedSeeds: [2541],
      fixed: BOUNDARY_FORMS.flatMap((form) =>
        [true, false].map((value) => ({
          name: `pool ${value} on a ${form}`,
          history: { form, pool: { kind: `boolean` as const, value } },
        })),
      ),
      constructed: [
        ...BOUNDARY_FORMS.map((form) => ({
          name: `a generated invalid pool on a ${form}`,
          enters: formStatesOf(form),
          build: (generated: BoundaryHistory): BoundaryHistory => ({
            ...generated,
            form,
          }),
        })),
        {
          // The removed boolean form, which an adapter also uses internally.
          name: `a boolean pool on a generated form`,
          enters: [`boolean pool`] satisfies Array<BoundaryState>,
          build: (generated: BoundaryHistory): BoundaryHistory => ({
            form: generated.form,
            pool:
              generated.pool.kind === `boolean`
                ? generated.pool
                : { kind: `boolean`, value: false },
          }),
        },
        {
          name: `a look-alike pool on a generated form`,
          enters: [`look-alike pool`] satisfies Array<BoundaryState>,
          build: (generated: BoundaryHistory): BoundaryHistory => ({
            form: generated.form,
            pool: { kind: `look-alike` },
          }),
        },
        {
          name: `a value of another kind on a generated form`,
          enters: [`other invalid pool`] satisfies Array<BoundaryState>,
          build: (generated: BoundaryHistory): BoundaryHistory => ({
            form: generated.form,
            pool:
              generated.pool.kind === `boolean` ||
              generated.pool.kind === `look-alike`
                ? { kind: `null` }
                : generated.pool,
          }),
        },
      ],
    },
    model: () => ({ rejected: `InvalidPoolOptionError` }),
    reached: (history) => [
      valueStateOf(history.pool),
      ...formStatesOf(history.form),
    ],
    driver: boundaryDriver(driver),
    check: (_history, trace, expected) =>
      differs(
        `outcome`,
        law,
        observed(trace, `outcome`),
        expected,
        `the hook did not reject a pool value that is not pooledLiveQueries with InvalidPoolOptionError`,
      ) ??
      (observed(trace, `teardown error`) === undefined
        ? pass
        : violation(
            `teardown error`,
            `releasing the binding or its source failed: ${String(observed(trace, `teardown error`))}`,
            law,
          )),
    calibrations: [
      {
        name: `the hook falls back to an unpooled query`,
        law,
        history: { constructed: `a generated invalid pool on a config` },
        corrupt: corruptAt(`outcome`, () => ({ rejected: null })),
      },
      {
        name: `the binding fails to unmount after its outcome`,
        law,
        history: { constructed: `a generated invalid pool on a config` },
        difference: `releasing the binding`,
        corrupt: (trace) => [
          ...trace,
          { checkpoint: `teardown error`, value: `Error: unmount failed` },
        ],
      },
      {
        name: `the hook rejects with another error`,
        law,
        history: { constructed: `a look-alike pool on a generated form` },
        corrupt: corruptAt(`outcome`, () => ({ rejected: `TypeError` })),
      },
    ],
    timeout: oracleRuns(30_000),
  })
}
