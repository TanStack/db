/**
 * This oracle owns the retention promise that every framework binding makes
 * for the live-query Collections it exposes: which retention policy each one
 * carries, when the binding releases it, and when it then retires. Each
 * framework's conformance oracle file registers it with that framework's
 * conformance driver and owns that framework's hook.
 *
 * ```ts
 * bind((q) => q.from({ items }))       // → a Collection with gcTime 1; it retires once released
 * bind({ query, gcTime: 80 })          // → gcTime 80; live 1 ms before 80 ms pass, retired by 580 ms
 * bind({ query, gcTime: 0 })           // → gcTime 0; not retired 300 ms after release
 * bind(supplied)                       // → `supplied` itself, under its own gcTime
 * unmount(), a changed plan, a disabled input // → the released Collection has no subscriber
 * writes after unmount                 // → the released result does not change
 * an input change after unmount        // → the released result does not change
 * ```
 *
 * Which binding owns the projection? A callback, or a config or reactive input
 * that omits `gcTime` or sets it to `undefined`, asks the adapter to build a
 * live-query Collection that nobody else can name, so the adapter must retire
 * it soon after its last subscriber leaves. An input that sets `gcTime`, or a
 * Collection the caller supplies, keeps the caller's retention policy: a
 * binding that applied its own 1 ms default to `{ gcTime: 0 }` would destroy a
 * Collection the caller asked to keep, and one that destroyed a superseded
 * caller-owned Collection at a plan change would break the caller's delay.
 *
 * Three parts make this observable. The ownership class is fixed by the input:
 * adapter-owned or caller-owned. The release is the moment a binding removes
 * its subscriber from a Collection: at unmount, at a changed plan that
 * compiles a new Collection, or at a disabled input; an unchanged input keeps
 * its Collection. The retirement is core's automatic garbage collection of a
 * released Collection, which ends at status `cleaned-up`.
 *
 * - Retention policy: every exposed Collection carries its class's policy, at
 *   exposure and when it is released: `config.gcTime` 1 for an adapter-owned
 *   one, the caller's `gcTime` for a caller-owned one (a pooled view too),
 *   and a supplied Collection is exposed as itself.
 * - Release: every released Collection has `subscriberCount` 0 at its release
 *   checkpoint and after later source writes; a controllable binding whose
 *   input did not change keeps its Collection with a subscriber.
 * - Retirement: a released Collection with a positive delay below 300 ms is
 *   still live 1 ms before the delay ends and retires after it ends, judged
 *   500 ms later (the removed scenario's poll bound); one whose `gcTime`
 *   disables collection, or is 300 ms or more, has not retired 300 ms after
 *   its release. Each deadline is judged from the step that released that
 *   Collection.
 * - No publication after unmount: a settled binding's last result holds the
 *   rows its input selects, and source inserts, updates and deletes after
 *   unmount, or a change to its input then or in the turn it unmounts, do
 *   not change its rows (their values too), keyed state entries, or status,
 *   nor the Collection it exposes, which stays the one that result belongs
 *   to. The change in the unmount's turn runs inside `setParam`'s
 *   `observeNow`, before the framework flushes (before Angular's tick).
 *
 * The authority is the lifecycle law in contract.ts and PR #2172 (decision by
 * Kyle Mathews, GitHub KyleAMathews, 2026-10-15): "an adapter-created
 * projection uses the 1 ms default; an explicit gcTime remains under caller
 * control; a supplied collection remains under caller control", observed
 * through retention policy, subscriber count, and cleanup status after unmount,
 * replacement, and disabling. Core's public `CollectionConfig.gcTime`
 * documentation says what a caller's policy means: collection "after" the
 * delay, a 5 minute default, and "a non-positive or non-finite value disables
 * automatic garbage collection"; the live-query guide's options table gives
 * createLiveQueryCollection's 5 s default. Decision by Kyle Mathews (GitHub
 * KyleAMathews), 2026-12-09: retirement order between Collections is not
 * promised, so an adapter-owned Collection is judged by the policy it carries
 * when released; a disabling policy is judged at a 300 ms horizon; Angular's
 * reactive `params` form takes a caller `gcTime` like every other adapter's.
 *
 * The model reads only the history: the input of each binding, its parameter
 * sequence, the source rows, and whether the bindings unmount before their
 * first flush. It predicts the label of every Collection a binding exposes
 * (binding index and generation), its policy, the release of each superseded
 * one, the rows before unmount, and which labels must survive, retire, or stay.
 * The driver mounts the bindings through the framework's driver, flushes and
 * applies each parameter (or unmounts at once), unmounts every binding in one
 * synchronous turn, then writes to the source. It brackets each release in
 * time and records, per Collection, whether it retired by its deadline, so the
 * verdict does not depend on timings. It records public observations only: `collection()`, `config.gcTime`, `subscriberCount`, `current()`, and
 * `status:change` events.
 *
 * Limits: one source Collection of up to three rows; caller `gcTime` a whole
 * 1 to 150 ms or 0, -1, `Infinity`, `NaN`, and a supplied Collection may also
 * use createLiveQueryCollection's 5 s default; a controllable binding filters
 * by a parameter, pooled or not, never with a window, and is the only input
 * form re-rendered with an unchanged input (query identity owns the other
 * forms). A disabling policy, or a delay of 300 ms or more, is observed for
 * 300 ms, not forever. The 500 ms after a delay is a test bound for core's
 * idle cleanup, which promises no latency. No history preloads a Collection
 * or holds a transaction on it; `collection-gc-retention-oracle.ts` owns
 * those holds. Every exposed Collection has started its sync: core never
 * collects one that has not. Each result is read once after the writes, so a
 * publish retracted within the write turn is not seen. React and Preact cannot re-render an unmounted hook, so there
 * the no-publication law reads a frozen result and the release law carries
 * the subscription evidence. Before its first flush a binding may or may not
 * have exposed its Collection yet; both are allowed, and such a history
 * counts toward the multi-binding release state only when the release
 * checkpoint saw two Collections. Such a binding owes survival only for a
 * Collection that had a subscriber before its release: `CollectionConfig.gcTime`
 * counts a Collection whose sync started without one from its sync start, with a 50 ms minimum; a
 * preload of the ready Collection restarts that period, and a pending preload
 * holds it. Such a Collection still owes that startup retention, counted from
 * the start of the mount, which no sync start precedes. A release time is known only between the
 * start and end of the step that releases it: the retirement deadline runs
 * from the end, the 300 ms horizon from the start, so a slow step can only
 * loosen the check by that step's duration. Query identity, windows, pool
 * sharing, DbClient, and Suspense stay with their own owners.
 */
import fc from 'fast-check'
import { pooledLiveQueries } from '@tanstack/db'
import { oracleRuns } from '../oracle-config'
import { differs, oracleProperty, pass, violation } from '../oracle-property'
import { rethrowOracleFailure } from '../oracle-assertion-adapter'
import { ScenarioLifetime } from './scenario-lifetime'
import { corruptAt } from './trace-edits'
import type { Calibration, Observation, Verdict } from '../oracle-property'
import type {
  ControllableHandle,
  LiveQueryDriver,
  LiveQueryHandle,
} from './contract'

type LiveQueryCollection = NonNullable<
  ReturnType<LiveQueryHandle[`collection`]>
>

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------
//
// A binding's input form decides its ownership class. `config omitted` and
// `config undefined` are distinct forms because a binding that spreads options
// can let an explicit `undefined` override its default. A controllable binding
// walks a parameter sequence: each value is an age threshold or `null`
// (disabled), so every sequence is legal, and consecutive values decide the
// transition (same value, changed threshold, disable, enable). With `gcTime`
// it uses the adapter's config form and is caller-owned. A `pooled` one passes
// `pooledLiveQueries` and filters by an age equal to the parameter, a shape a
// shared partition serves, so its Collection is a pooled view. Caller `gcTime` is a
// positive delay or a value that disables collection; a supplied Collection
// may also leave it to createLiveQueryCollection's default. A history either flushes, then walks
// its parameters, or unmounts before the first flush. `projected` adds a
// select to every query, as the removed `no-updates-after-unmount` scenario
// did.

type BindingInput =
  | { form: `callback` }
  | { form: `config omitted` }
  | { form: `config undefined` }
  | { form: `config retained`; gcTime: number }
  | { form: `supplied`; gcTime?: number }
  | {
      form: `controllable`
      params: Array<number | null>
      gcTime?: number
      pooled?: boolean
    }

type SourceRow = { id: string; age: number }
type RetentionHistory = {
  ages: Array<number>
  projected: boolean
  /** False: unmount every binding before its first flush. */
  settled: boolean
  /**
   * With `settled` false: nothing reads a binding's result before it
   * unmounts, only the Collection it exposes, so the first read of its
   * status is the one after unmount.
   */
  unread?: boolean
  /**
   * With `settled` true: the first controllable binding's input changes and
   * every binding unmounts in one turn, before the framework flushes, after
   * reading only that binding's Collection or nothing.
   */
  atUnmount?: `collection read` | `nothing read`
  bindings: Array<BindingInput>
}

// The values that disable collection, then delays that retire.
const DISABLING_GC_TIMES = [0, -1, Number.POSITIVE_INFINITY, Number.NaN]
const callerGcTime = fc.oneof(
  fc.constantFrom(...DISABLING_GC_TIMES),
  fc.integer({ min: 1, max: 150 }),
)
const param = fc.option(fc.integer({ min: 0, max: 4 }), { nil: null })
// Controllable bindings carry the release transitions, so they weigh more.
const bindingInput: fc.Arbitrary<BindingInput> = fc.oneof(
  {
    arbitrary: fc.record({ form: fc.constant(`callback` as const) }),
    weight: 1,
  },
  {
    arbitrary: fc.record({ form: fc.constant(`config omitted` as const) }),
    weight: 1,
  },
  {
    arbitrary: fc.record({ form: fc.constant(`config undefined` as const) }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      form: fc.constant(`config retained` as const),
      gcTime: callerGcTime,
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record(
      { form: fc.constant(`supplied` as const), gcTime: callerGcTime },
      { requiredKeys: [`form`] },
    ),
    weight: 2,
  },
  {
    arbitrary: fc.record(
      {
        form: fc.constant(`controllable` as const),
        params: fc.array(param, { minLength: 1, maxLength: 4 }),
        gcTime: callerGcTime,
        pooled: fc.boolean(),
      },
      { requiredKeys: [`form`, `params`] },
    ),
    weight: 4,
  },
)
const retentionHistory: fc.Arbitrary<RetentionHistory> = fc.record(
  {
    ages: fc.array(fc.integer({ min: 0, max: 5 }), { maxLength: 3 }),
    projected: fc.boolean(),
    settled: fc.boolean(),
    unread: fc.boolean(),
    atUnmount: fc.constantFrom(
      `collection read` as const,
      `nothing read` as const,
    ),
    bindings: fc.array(bindingInput, { minLength: 1, maxLength: 4 }),
  },
  { requiredKeys: [`ages`, `projected`, `settled`, `bindings`] },
)

const sourceRows = (history: RetentionHistory): Array<SourceRow> =>
  history.ages.map((age, index) => ({ id: `r${index}`, age }))
// The writes after unmount: an insert, then an update and a delete of existing
// rows. The inserted and updated ages match every threshold the grammar
// produces, so a binding that still publishes would show them.
const LATE_AGE = 9
const ADAPTER_OWNED_GC_TIME_MS = 1
// createLiveQueryCollection's documented default when a supplied live-query
// Collection names no gcTime (docs/guides/live-queries.md, options table).
const LIVE_QUERY_DEFAULT_GC_TIME_MS = 5_000
// Twice the largest generated positive delay: the disabling-policy horizon.
const HORIZON_MS = 300

/** The gcTime the caller's input names, or undefined for adapter-owned input. */
function callerPolicyOf(input: BindingInput): number | undefined {
  if (input.form === `config retained`) return input.gcTime
  if (input.form === `supplied`)
    return input.gcTime ?? LIVE_QUERY_DEFAULT_GC_TIME_MS
  if (input.form === `controllable`) return input.gcTime
  return undefined
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// The model walks each binding's inputs and assigns a label to every
// Collection the binding must expose: `b<binding>.<generation>`, numbering
// exposed Collections from 0 (a disabled start exposes none). A changed
// threshold or an enable compiles a new generation; a repeated value keeps the
// current one; a disable exposes none. Each superseded generation is released
// at that step. At the end every current generation is released in one turn.
// Its policy follows the ownership class: `declared` is what `config.gcTime`
// shows and `effective` is the delay core applies; a supplied live-query
// Collection that names no gcTime shows createLiveQueryCollection's
// documented 5 s default. Rows follow the current threshold. A positive
// effective delay below the horizon retires; any other does not retire within
// it; a caller-owned delay of at least 2 ms is still live 1 ms before it ends.
// A history that unmounts before its first flush walks no parameters, and its
// bindings may or may not have exposed their Collection: the check accepts
// either, and judges only the Collections the driver saw.
//
// Vocabulary: "release" is a binding removing its subscriber from a live-query
// Collection, not an acquisition release; "retire" is core's automatic garbage
// collection, ending at status `cleaned-up`; a "changed plan" is a changed
// query input that compiles a new live-query Collection (a changed query
// identity for a binding that compares it). "Ownership class", "survival",
// and "horizon" are model-only terms.

type Policy = { declared: number | null; effective: number }
type Exposed = { label: string; policy: Policy; supplied: boolean } | null
type StepOwed = {
  checkpoint: string
  binding: number
  current: Exposed
  /** The generation this step released, or null when it kept or had none. */
  released: Exposed
  /** The generation this step kept subscribed, or null. */
  retained: string | null
}
type RetentionExpected = {
  settled: boolean
  exposed: Array<Exposed>
  steps: Array<StepOwed>
  released: Array<Exposed>
  rows: Array<Array<string>>
  retire: Array<string>
  keep: Array<string>
  /** Caller-owned delays of at least 2 ms, live 1 ms before they end. */
  survive: Array<{ label: string; delay: number }>
  reached: Set<RetentionState>
}

const states = [
  `callback binding`,
  `config binding without gcTime`,
  `config binding with undefined gcTime`,
  `caller gcTime 0`,
  `negative caller gcTime`,
  `non-finite caller gcTime`,
  `positive caller gcTime`,
  `pooled binding with caller gcTime`,
  `supplied Collection that disables collection`,
  `supplied Collection with positive gcTime`,
  `supplied Collection with the default gcTime`,
  `changed plan release`,
  `caller-owned changed plan release`,
  `disabled input release`,
  `enable after disabled`,
  `unchanged input retained`,
  `several bindings released in one turn`,
  `unmount before the first flush`,
  `nothing read before unmount`,
  `input change at unmount`,
  `projected rows`,
] as const
type RetentionState = (typeof states)[number]

/** Core's rule: a positive, finite delay collects; any other disables it. */
const retires = (gcTime: number) => Number.isFinite(gcTime) && gcTime > 0
const retiresWithinHorizon = (gcTime: number) =>
  retires(gcTime) && gcTime < HORIZON_MS

function disablingState(gcTime: number): RetentionState {
  return Object.is(gcTime, 0)
    ? `caller gcTime 0`
    : gcTime < 0
      ? `negative caller gcTime`
      : `non-finite caller gcTime`
}

function policyStates(
  input: BindingInput,
  policy: Policy,
): Array<RetentionState> {
  if (input.form === `callback`) return [`callback binding`]
  if (input.form === `config omitted`) return [`config binding without gcTime`]
  if (input.form === `config undefined`)
    return [`config binding with undefined gcTime`]
  if (input.form === `controllable` && input.gcTime === undefined) return []
  if (input.form === `supplied` && input.gcTime === undefined)
    return [`supplied Collection with the default gcTime`]
  const kind = retires(policy.effective)
    ? (`positive caller gcTime` as const)
    : disablingState(policy.effective)
  if (input.form === `controllable`)
    return input.pooled ? [kind, `pooled binding with caller gcTime`] : [kind]
  if (input.form !== `supplied`) return [kind]
  return [
    kind,
    retires(policy.effective)
      ? `supplied Collection with positive gcTime`
      : `supplied Collection that disables collection`,
  ]
}

function retentionModel(plan: RetentionPlan): RetentionExpected {
  const { history } = plan
  const rows = sourceRows(history)
  const reached = new Set<RetentionState>()
  const expected: RetentionExpected = {
    settled: history.settled,
    exposed: [],
    steps: [],
    released: [],
    rows: [],
    retire: [],
    keep: [],
    survive: [],
    reached,
  }
  if (!history.settled) reached.add(`unmount before the first flush`)
  if (!history.settled && history.unread)
    reached.add(`nothing read before unmount`)
  if (
    history.settled &&
    history.atUnmount &&
    history.bindings.some((input) => input.form === `controllable`)
  )
    reached.add(`input change at unmount`)
  if (history.projected) reached.add(`projected rows`)
  for (const [binding, input] of history.bindings.entries()) {
    const callerPolicy = callerPolicyOf(input)
    const policy: Policy =
      callerPolicy === undefined
        ? {
            declared: ADAPTER_OWNED_GC_TIME_MS,
            effective: ADAPTER_OWNED_GC_TIME_MS,
          }
        : {
            declared: callerPolicy,
            effective: callerPolicy,
          }
    // Generations count exposed Collections: a disabled start exposes none.
    let generation = 0
    const exposedNow = (): Exposed => ({
      label: `b${binding}.${generation++}`,
      policy,
      supplied: input.form === `supplied`,
    })
    const settle = (released: string) => {
      if (!retiresWithinHorizon(policy.effective)) expected.keep.push(released)
      else expected.retire.push(released)
      if (
        callerPolicy !== undefined &&
        retiresWithinHorizon(policy.effective) &&
        policy.effective >= 2
      )
        expected.survive.push({ label: released, delay: policy.effective })
    }
    // A controllable binding may start disabled (null); others read every row.
    let threshold: number | null =
      input.form === `controllable` ? (input.params[0] ?? null) : 0
    let current: Exposed = threshold === null ? null : exposedNow()
    expected.exposed.push(current)
    if (current && history.settled)
      for (const state of policyStates(input, policy)) reached.add(state)
    if (input.form === `controllable` && history.settled) {
      for (const [index, next] of input.params.slice(1).entries()) {
        const before = current
        let released: Exposed = null
        let retained: string | null = null
        if (next === threshold) {
          retained = before?.label ?? null
          if (before) reached.add(`unchanged input retained`)
        } else if (next === null) {
          released = before
          current = null
          reached.add(`disabled input release`)
        } else {
          if (before) {
            released = before
            reached.add(
              callerPolicy === undefined
                ? `changed plan release`
                : `caller-owned changed plan release`,
            )
          } else reached.add(`enable after disabled`)
          current = exposedNow()
          for (const state of policyStates(input, policy)) reached.add(state)
        }
        if (released) settle(released.label)
        threshold = next
        expected.steps.push({
          checkpoint: `step ${binding}.${index + 1}`,
          binding,
          current,
          released,
          retained,
        })
      }
    }
    expected.released.push(current)
    expected.rows.push(
      threshold === null
        ? []
        : rows
            .filter((row) =>
              input.form !== `controllable`
                ? true
                : input.pooled
                  ? row.age === threshold
                  : row.age > threshold,
            )
            .map((row) => row.id)
            .sort(),
    )
    if (current) settle(current.label)
  }
  if (expected.released.filter(Boolean).length > 1)
    reached.add(`several bindings released in one turn`)
  return expected
}

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------
//
// The driver gives the same label to the same Collection object and a new
// label to each new object a binding exposes, so a binding that keeps or
// replaces a Collection wrongly shows up as a label the model does not owe.
// It listens for `status:change` on every Collection it sees, from first sight,
// and records the order of `cleaned-up` events. Unmounting every binding in
// one synchronous turn starts their retention timers together. Only the
// retirement law waits for those timers: the plan says whether to wait. Before
// a caller-owned Collection with a positive delay can be released, at a step
// or before the end turn, the driver starts a timer for 1 ms less than that
// delay and records whether the Collection has retired when it fires. The
// timer starts no later than the release, and timers fire in deadline order,
// so no wall-clock margin decides it. The driver then waits until the horizon
// after the end turn and until every Collection with a delay below the horizon
// has retired, or a bound.

type RetentionLaw =
  `retention policy` | `release` | `retirement` | `no publication after unmount`
type RetentionPlan = { history: RetentionHistory; law: RetentionLaw }

type ExposedSeen = { label: string | null; gcTime: unknown; supplied: boolean }
type StepSeen = ExposedSeen & {
  previous: { label: string; gcTime: unknown; subscribers: number } | null
}
type ReleasedSeen = { label: string; gcTime: unknown; subscribers: number }
/**
 * One released Collection's retirement verdict: a Collection owed retirement
 * records whether it retired in time, one that must stay whether it retired
 * within the horizon.
 */
/**
 * A caller-owned positive delay sampled 1 ms before it ends, and whether the
 * Collection had a subscriber when the sample was armed, before its release.
 */
type SurvivalSeen = {
  label: string
  /** Only for a subscriber: survival relative to its release. */
  retired?: boolean
  subscribed: boolean
  /**
   * Only without a subscriber: whether it was still live 1 ms before its
   * startup retention could end, counted from the start of the mount.
   */
  startupKept?: boolean
}

type RetirementSeen =
  | { label: string; retiredInTime: boolean; retiredInHorizon?: never }
  | { label: string; retiredInHorizon: boolean; retiredInTime?: never }

type ResultSeen = {
  ids: Array<string>
  /** Each row's selected values, so a value-only change shows. */
  rows: Array<string>
  /** Each keyed-state entry, key and value. */
  entries: Array<string>
  status: string
}

const RETIREMENT_BOUND_MS = 3_000
// The removed scenarios polled a released Collection's status for 500 ms.
const RETIREMENT_SLACK_MS = 500
// CollectionConfig.gcTime: sync started without subscribers gets at least
// 50 ms before collection.
const STARTUP_GRACE_MS = 50
const sorted = (values: Iterable<unknown>): Array<string> =>
  [...values].map(String).sort()
// A row's values in key order. `$collectionId` names a fresh Collection on
// every run, so it is left out; the other virtual fields stay.
const valueOf = (row: unknown): string =>
  JSON.stringify(
    row !== null && typeof row === `object`
      ? Object.fromEntries(
          Object.keys(row)
            .filter((key) => key !== `$collectionId`)
            .sort()
            .map((key) => [key, (row as Record<string, unknown>)[key]]),
        )
      : row,
  )
const resultOf = (handle: LiveQueryHandle): ResultSeen => {
  const { data, state, status } = handle.current()
  const rows = Array.isArray(data) ? data : data === undefined ? [] : [data]
  return {
    ids: sorted(rows.map((row: { id: string }) => row.id)),
    rows: sorted(rows.map(valueOf)),
    entries: sorted(
      [...(state?.entries() ?? [])].map(
        ([key, value]) => `${String(key)}=${valueOf(value)}`,
      ),
    ),
    status,
  }
}

/** The delay core applies to a binding's Collections, from the plan. */
function effectiveDelayOf(input: BindingInput): number {
  return callerPolicyOf(input) ?? ADAPTER_OWNED_GC_TIME_MS
}

function retentionDriver(driver: LiveQueryDriver) {
  return async (
    plan: RetentionPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    const { history } = plan
    const lifetime = new ScenarioLifetime()
    const handles: Array<LiveQueryHandle> = []
    const unmounted = new Set<LiveQueryHandle>()
    const unmount = (handle: LiveQueryHandle) => {
      if (unmounted.has(handle)) return
      unmounted.add(handle)
      handle.unmount()
    }
    const stopListening: Array<() => void> = []
    lifetime.defer(() => {
      for (const stop of stopListening) stop()
      for (const handle of handles) unmount(handle)
    })
    await lifetime.run(async () => {
      // A production throw is an observation the checks judge, not a crash:
      // the history stops there, and every later checkpoint is missing.
      try {
        const source = driver.makeSource(sourceRows(history))
        lifetime.defer(() => source.collection.cleanup({ dependents: true }))
        const select = (query: any) =>
          history.projected
            ? query.select(({ items }: any) => ({
                id: items.id,
                age: items.age,
              }))
            : query
        const build = (q: any) => select(q.from({ items: source.collection }))
        const labels = new Map<LiveQueryCollection, string>()
        const generations: Array<number> = []
        const retiredOrder: Array<string> = []
        // Each Collection's release window [first possible, last possible]
        // and its retirement time, so each deadline runs from its own release.
        const releasedAt = new Map<string, [number, number]>()
        const retiredAt = new Map<string, number>()
        const label = (
          binding: number,
          collection: LiveQueryCollection | null,
        ) => {
          if (!collection) return null
          let known = labels.get(collection)
          if (known === undefined) {
            known = `b${binding}.${generations[binding]!++}`
            labels.set(collection, known)
            const seen = known
            stopListening.push(
              collection.on(
                `status:change`,
                ({ status }: { status: string }) => {
                  if (status !== `cleaned-up`) return
                  retiredOrder.push(seen)
                  retiredAt.set(seen, performance.now())
                },
              ),
            )
          }
          return known
        }
        // Survival of caller-owned positive delays (retirement law only). Arm
        // before the release can happen; cancel when the Collection was kept.
        const survival: Array<SurvivalSeen> = []
        const survivalTimers: Array<Promise<void>> = []
        const watchSurvival = (
          binding: number,
          collection: LiveQueryCollection | null,
        ): (() => void) => {
          const policy = callerPolicyOf(history.bindings[binding]!)
          if (plan.law !== `retirement` || !collection) return () => {}
          if (policy === undefined || !retiresWithinHorizon(policy))
            return () => {}
          if (policy < 2) return () => {}
          const seen = label(binding, collection)!
          let cancel = () => {}
          survivalTimers.push(
            new Promise<void>((resolve) => {
              // Core counts a caller delay from the last subscriber's leaving;
              // a Collection that never had one counts from its sync start.
              const entry: SurvivalSeen = {
                label: seen,
                retired: false,
                subscribed: collection.subscriberCount > 0,
              }
              const timer = setTimeout(() => {
                entry.retired = retiredOrder.includes(seen)
                survival.push(entry)
                resolve()
              }, policy - 1)
              // A kept Collection was not released: drop its sample, even one
              // a short delay already took during the step.
              cancel = () => {
                clearTimeout(timer)
                const taken = survival.indexOf(entry)
                if (taken >= 0) survival.splice(taken, 1)
                resolve()
              }
            }),
          )
          return cancel
        }
        const exposedSeen = (
          binding: number,
          collection: LiveQueryCollection | null,
          supplied: LiveQueryCollection | undefined,
        ): ExposedSeen => ({
          label: label(binding, collection),
          gcTime: collection?.config.gcTime ?? null,
          supplied: supplied !== undefined && collection === supplied,
        })

        const supplied: Array<LiveQueryCollection | undefined> = []
        // No binding's sync can start before this, so it bounds the startup
        // retention of a Collection that never had a subscriber.
        const mountStart = performance.now()
        for (const [binding, input] of history.bindings.entries()) {
          generations[binding] = 0
          let handle: LiveQueryHandle
          if (input.form === `callback`) handle = driver.mount(build)
          else if (input.form === `config omitted`)
            handle = driver.mountConfig(build)
          else if (input.form === `config undefined`)
            handle = driver.mountConfig(build, { gcTime: undefined })
          else if (input.form === `config retained`)
            handle = driver.mountConfig(build, { gcTime: input.gcTime })
          else if (input.form === `supplied`) {
            const { collection } = driver.makePrecreated(build, {
              startSync: true,
              ...(input.gcTime !== undefined && { gcTime: input.gcTime }),
            })
            supplied[binding] = collection
            handle = driver.mountCollection(collection)
          } else
            handle = driver.mountControllable<number | null>(
              (q, threshold) =>
                threshold === null
                  ? null
                  : select(
                      q
                        .from({ items: source.collection })
                        .where(({ items }: any) =>
                          input.pooled
                            ? driver.ops.eq(items.age, threshold)
                            : driver.ops.gt(items.age, threshold),
                        ),
                    ),
              input.params[0] ?? null,
              input.pooled || input.gcTime !== undefined
                ? {
                    ...(input.pooled && { pool: pooledLiveQueries }),
                    ...(input.gcTime !== undefined && { gcTime: input.gcTime }),
                  }
                : undefined,
            )
          handles.push(handle)
        }
        if (history.settled) for (const handle of handles) await handle.flush()
        observe(
          `exposed`,
          handles.map((handle, binding) =>
            exposedSeen(binding, handle.collection(), supplied[binding]),
          ),
        )

        if (history.settled)
          for (const [binding, input] of history.bindings.entries()) {
            if (input.form !== `controllable`) continue
            const handle = handles[binding] as ControllableHandle<number | null>
            for (const [index, next] of input.params.slice(1).entries()) {
              const before = handle.collection()
              const beforeLabel = label(binding, before)
              const cancelSurvival = watchSurvival(binding, before)
              const stepStart = performance.now()
              await handle.setParam(next)
              if (before === handle.collection()) cancelSurvival()
              else if (beforeLabel)
                releasedAt.set(beforeLabel, [stepStart, performance.now()])
              observe(`step ${binding}.${index + 1}`, {
                ...exposedSeen(binding, handle.collection(), undefined),
                previous:
                  before && beforeLabel
                    ? {
                        label: beforeLabel,
                        gcTime: before.config.gcTime ?? null,
                        subscribers: before.subscriberCount,
                      }
                    : null,
              } satisfies StepSeen)
            }
          }

        const finals = handles.map((handle) => handle.collection())
        // A read after unmount must build and subscribe nothing even where
        // nothing read the binding before (decision 16).
        const before =
          history.unread && !history.settled ? undefined : handles.map(resultOf)
        const exposed = handles.map((handle) => handle.collection())
        finals.forEach((collection, binding) =>
          watchSurvival(binding, collection),
        )
        // One synchronous turn: every retention timer starts together.
        let unmountStart = 0
        let unmountEnd = 0
        const unmountAll = () => {
          unmountStart = performance.now()
          for (const handle of handles) unmount(handle)
          unmountEnd = performance.now()
        }
        // An input change and the unmount in one turn: inside the change's
        // `observeNow`, before the framework flushes it (for Angular, before
        // `setParam`'s tick), the binding's Collection may be read, then every
        // binding unmounts. Its last result is still the one read above, and
        // every field keeps it, the Collection too (decision 20).
        const changing = history.bindings.findIndex(
          (input) => input.form === `controllable`,
        )
        const changingInput = history.bindings[changing]
        if (
          driver.synchronousReads &&
          history.settled &&
          history.atUnmount &&
          changingInput?.form === `controllable`
        ) {
          const handle = handles[changing] as ControllableHandle<number | null>
          await handle.setParam(
            changingInput.params.at(-1) === 0 ? 1 : 0,
            undefined,
            () => {
              if (history.atUnmount === `collection read`) handle.collection()
              unmountAll()
            },
          )
        } else unmountAll()
        finals.forEach((collection, binding) => {
          const seen = label(binding, collection)
          if (seen) releasedAt.set(seen, [unmountStart, unmountEnd])
        })
        const horizon =
          plan.law === `retirement`
            ? new Promise((resolve) => setTimeout(resolve, HORIZON_MS))
            : undefined
        observe(
          `released`,
          finals.map((collection, binding) =>
            collection
              ? ({
                  label: label(binding, collection)!,
                  gcTime: collection.config.gcTime ?? null,
                  subscribers: collection.subscriberCount,
                } satisfies ReleasedSeen)
              : null,
          ),
        )
        // A binding whose fields read synchronously can still see its input
        // change after it unmounts; a read after that returns its last result
        // and builds nothing (decision 16). The later writes match every
        // threshold, so a binding that compiled the new input would show them.
        if (driver.synchronousReads)
          for (const [binding, input] of history.bindings.entries()) {
            if (input.form !== `controllable`) continue
            // An unsettled history unmounts with its first parameter.
            const installed = history.settled
              ? input.params.at(-1)
              : input.params[0]
            const next = installed === 0 ? 1 : 0
            await (
              handles[binding] as ControllableHandle<number | null>
            ).setParam(next)
          }
        source.insert({ id: `late`, age: LATE_AGE })
        const [first, ...rest] = sourceRows(history)
        if (first) source.update({ ...first, age: LATE_AGE })
        if (rest.length) source.remove(rest.at(-1)!)
        for (const handle of handles) await handle.flush()
        observe(
          `after unmount writes`,
          handles.map((handle, binding) => ({
            before: before?.[binding] ?? null,
            after: resultOf(handle),
            // A binding that built a Collection for its later input exposes it.
            sameCollection: handle.collection() === exposed[binding],
          })),
        )
        observe(
          `released after writes`,
          [...labels.entries()]
            .map(([collection, seen]) => ({
              label: seen,
              subscribers: collection.subscriberCount,
            }))
            .sort((a, b) => (a.label < b.label ? -1 : 1)),
        )

        if (plan.law === `retirement`) {
          // A Collection whose delay retires is owed retirement by its delay
          // plus the slack after the end of its release window; one whose
          // policy keeps it must not retire within the horizon after the start
          // of its release window. Each check takes the lenient end, so a slow
          // step cannot fail a correct binding. Wait until every Collection
          // seen has met its deadline or passed it; the bound ends a stuck wait.
          await Promise.all([horizon, ...survivalTimers])
          const delayOfLabel = (seen: string) =>
            effectiveDelayOf(
              history.bindings[Number(seen.slice(1).split(`.`)[0])]!,
            )
          const judged = [...releasedAt.entries()].map(
            ([seen, [start, end]]) => {
              const delay = delayOfLabel(seen)
              return retiresWithinHorizon(delay)
                ? { seen, due: true, until: end + delay + RETIREMENT_SLACK_MS }
                : { seen, due: false, until: start + HORIZON_MS }
            },
          )
          const bound = performance.now() + RETIREMENT_BOUND_MS
          while (
            judged.some(
              ({ seen, due, until }) =>
                performance.now() < until && (!due || !retiredAt.has(seen)),
            ) &&
            performance.now() < bound
          )
            await new Promise((resolve) => setTimeout(resolve, 5))
          observe(
            `survival`,
            [...survival]
              .map((entry) => {
                if (entry.subscribed) return entry
                // An unsubscribed Collection counts from sync start. Its
                // release-relative sample may legally fall before or after
                // retirement, so retain only the startup-retention verdict.
                const at = retiredAt.get(entry.label)
                const startupEnd =
                  mountStart +
                  Math.max(delayOfLabel(entry.label), STARTUP_GRACE_MS) -
                  1
                return {
                  label: entry.label,
                  subscribed: entry.subscribed,
                  startupKept: at === undefined || at >= startupEnd,
                }
              })
              .sort((a, b) => (a.label < b.label ? -1 : 1)),
          )
          observe(
            `retirement`,
            judged
              .map(({ seen, due, until }) => {
                const at = retiredAt.get(seen)
                return due
                  ? {
                      label: seen,
                      retiredInTime: at !== undefined && at <= until,
                    }
                  : {
                      label: seen,
                      retiredInHorizon: at !== undefined && at <= until,
                    }
              })
              .sort((a, b) => (a.label < b.label ? -1 : 1)),
          )
        }
      } catch (error) {
        rethrowOracleFailure(error)
        observe(`production error`, {
          name: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : String(error),
        })
      } finally {
        // Stop listening before source cleanup ends the dependents.
        for (const stop of stopListening.splice(0)) stop()
      }
    })
  }
}

// ---------------------------------------------------------------------------
// Checks, one per law
// ---------------------------------------------------------------------------
//
// Each check reads only the checkpoints its law owes. Labels make identity
// part of the release law: a step that keeps the old object, or exposes a new
// one where the input did not change, records a label the model did not owe.
// Before the first flush a binding may still show none: a null exposure is
// then an allowed answer, and the Collection it would have exposed is not
// judged.

const observed = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value

function missing(checkpoint: string, law: string): Verdict {
  return violation(checkpoint, `the driver recorded no "${checkpoint}"`, law)
}

/** A legal history owes no production error to any law. */
function productionError(
  trace: ReadonlyArray<Observation>,
  law: string,
): Verdict | undefined {
  const thrown = observed(trace, `production error`) as
    { name: string; message: string } | undefined
  return thrown
    ? violation(
        `production error`,
        `production threw ${thrown.name}: ${thrown.message}`,
        law,
      )
    : undefined
}

/** The owed exposures, with the ones an unsettled binding has not made yet. */
function owedExposures(
  expected: RetentionExpected,
  exposed: Array<ExposedSeen>,
): Array<Exposed> {
  return expected.exposed.map((owed, binding) =>
    !expected.settled && exposed[binding]?.label === null ? null : owed,
  )
}

/** The labels the driver saw, so an allowed missing exposure is not judged. */
function seenLabels(trace: ReadonlyArray<Observation>): Set<string> {
  const exposed = (observed(trace, `exposed`) ?? []) as Array<ExposedSeen>
  const labels = new Set<string>()
  for (const entry of trace) {
    if (entry.checkpoint === `exposed`)
      for (const seen of exposed) if (seen.label) labels.add(seen.label)
    if (entry.checkpoint.startsWith(`step `)) {
      const step = entry.value as StepSeen
      if (step.label) labels.add(step.label)
    }
  }
  return labels
}

const policyOf = (owed: Exposed) =>
  owed && { gcTime: owed.policy.declared, supplied: owed.supplied }
const seenPolicy = (seen: ExposedSeen) =>
  seen.label === null ? null : { gcTime: seen.gcTime, supplied: seen.supplied }

function checkRetentionPolicy(
  _plan: RetentionPlan,
  trace: ReadonlyArray<Observation>,
  expected: RetentionExpected,
): Verdict {
  const law = `retention policy`
  const thrown = productionError(trace, law)
  if (thrown) return thrown
  const exposed = observed(trace, `exposed`) as Array<ExposedSeen> | undefined
  if (!exposed) return missing(`exposed`, law)
  const owed = owedExposures(expected, exposed)
  for (const [binding, exposure] of owed.entries()) {
    const wrong = differs(
      `exposed`,
      law,
      seenPolicy(exposed[binding]!),
      policyOf(exposure),
      `binding ${binding} exposes the wrong retention policy`,
    )
    if (wrong) return wrong
  }
  for (const step of expected.steps) {
    const seen = observed(trace, step.checkpoint) as StepSeen | undefined
    if (!seen) return missing(step.checkpoint, law)
    const wrong =
      differs(
        step.checkpoint,
        law,
        seenPolicy(seen),
        policyOf(step.current),
        `the step exposes the wrong retention policy`,
      ) ??
      (step.released
        ? differs(
            step.checkpoint,
            law,
            seen.previous?.gcTime,
            step.released.policy.declared,
            `the superseded Collection carries the wrong policy when released`,
          )
        : undefined)
    if (wrong) return wrong
  }
  const released = observed(trace, `released`) as
    Array<ReleasedSeen | null> | undefined
  if (!released) return missing(`released`, law)
  for (const [binding, exposure] of expected.released.entries()) {
    if (!exposure || !released[binding]) continue
    const wrong = differs(
      `released`,
      law,
      released[binding].gcTime,
      exposure.policy.declared,
      `binding ${binding}'s Collection carries the wrong policy when released`,
    )
    if (wrong) return wrong
  }
  return pass
}

function checkRelease(
  _plan: RetentionPlan,
  trace: ReadonlyArray<Observation>,
  expected: RetentionExpected,
): Verdict {
  const law = `release`
  const thrown = productionError(trace, law)
  if (thrown) return thrown
  const exposed = observed(trace, `exposed`) as Array<ExposedSeen> | undefined
  if (!exposed) return missing(`exposed`, law)
  const owed = owedExposures(expected, exposed)
  const wrongExposure = differs(
    `exposed`,
    law,
    exposed.map((seen) => seen.label),
    owed.map((exposure) => exposure?.label ?? null),
    `a binding exposes a Collection the model does not owe`,
  )
  if (wrongExposure) return wrongExposure
  for (const step of expected.steps) {
    const seen = observed(trace, step.checkpoint) as StepSeen | undefined
    if (!seen) return missing(step.checkpoint, law)
    const wrongLabel = differs(
      step.checkpoint,
      law,
      seen.label,
      step.current?.label ?? null,
      `the step kept or replaced the wrong Collection`,
    )
    if (wrongLabel) return wrongLabel
    if (step.released && seen.previous?.subscribers !== 0)
      return violation(
        step.checkpoint,
        `the superseded Collection ${step.released.label} keeps a subscriber`,
        law,
        { actual: seen.previous, expected: { subscribers: 0 } },
      )
    if (step.retained && (seen.previous?.subscribers ?? 0) < 1)
      return violation(
        step.checkpoint,
        `an unchanged input left its Collection without a subscriber`,
        law,
      )
  }
  const released = observed(trace, `released`) as
    Array<ReleasedSeen | null> | undefined
  if (!released) return missing(`released`, law)
  const wrongRelease = differs(
    `released`,
    law,
    released.map(
      (seen) => seen && { label: seen.label, subscribers: seen.subscribers },
    ),
    expected.released.map((exposure, binding) =>
      exposure && (expected.settled || released[binding])
        ? { label: exposure.label, subscribers: 0 }
        : null,
    ),
    `an unmounted binding left a subscriber on its Collection`,
  )
  if (wrongRelease) return wrongRelease
  const after = observed(trace, `released after writes`) as
    Array<{ label: string; subscribers: number }> | undefined
  if (!after) return missing(`released after writes`, law)
  const resubscribed = after.find((entry) => entry.subscribers !== 0)
  return resubscribed
    ? violation(
        `released after writes`,
        `released Collection ${resubscribed.label} has a subscriber again`,
        law,
        { actual: after, expected: `every subscriberCount 0` },
      )
    : pass
}

type RetentionCheck = (
  plan: RetentionPlan,
  trace: ReadonlyArray<Observation>,
  expected: RetentionExpected,
) => Verdict

function checkRetirement(
  _plan: RetentionPlan,
  trace: ReadonlyArray<Observation>,
  expected: RetentionExpected,
): Verdict {
  const law = `retirement`
  const thrown = productionError(trace, law)
  if (thrown) return thrown
  const seen = seenLabels(trace)
  const survival = observed(trace, `survival`) as
    Array<SurvivalSeen> | undefined
  if (!survival) return missing(`survival`, law)
  // CollectionConfig.gcTime: the delay runs after the last subscriber leaves;
  // a Collection whose sync started without one is collected after the delay
  // from its sync start. Every settled binding has subscribed; before the
  // first flush, only a Collection that had a subscriber is owed survival.
  const subscribed = new Set(
    survival.filter((entry) => entry.subscribed).map(({ label }) => label),
  )
  const owed = new Set(
    expected.survive
      .map(({ label }) => label)
      .filter(
        (label) =>
          seen.has(label) && (expected.settled || subscribed.has(label)),
      ),
  )
  const wrongSurvival = differs(
    `survival`,
    law,
    survival
      .filter(({ label }) => owed.has(label))
      .map(({ label, retired }) => ({ label, retired })),
    [...owed].sort().map((label) => ({ label, retired: false })),
    `a caller-owned Collection retired before its gcTime ended`,
  )
  if (wrongSurvival) return wrongSurvival
  // A settled binding has read its Collection, so it had a subscriber when
  // the sample was armed; without one the survival sample proves nothing.
  if (expected.settled) {
    const unread = survival.find(
      ({ label, subscribed: had }) => owed.has(label) && !had,
    )
    if (unread)
      return violation(
        `survival`,
        `settled Collection ${unread.label} had no subscriber before its release`,
        law,
        { actual: unread, expected: { label: unread.label, subscribed: true } },
      )
  }
  // A Collection that never had a subscriber is still owed its startup
  // retention: max(gcTime, 50 ms) from its sync start, which follows the mount.
  if (!expected.settled)
    for (const { label } of expected.survive) {
      const entry = survival.find((candidate) => candidate.label === label)
      if (seen.has(label) && entry && !entry.subscribed && !entry.startupKept)
        return violation(
          `survival`,
          `Collection ${label} never had a subscriber and retired before its startup retention ended`,
          law,
          { actual: entry, expected: { label, startupKept: true } },
        )
    }
  const retirement = observed(trace, `retirement`) as
    Array<RetirementSeen> | undefined
  if (!retirement) return missing(`retirement`, law)
  const judged = new Map(retirement.map((entry) => [entry.label, entry]))
  for (const label of expected.retire)
    if (seen.has(label) && judged.get(label)?.retiredInTime !== true)
      return violation(
        `retirement`,
        `released Collection ${label} did not retire within its delay and ${RETIREMENT_SLACK_MS} ms of its release`,
        law,
        { actual: judged.get(label) ?? null, expected: { retire: label } },
      )
  for (const label of expected.keep)
    if (seen.has(label) && judged.get(label)?.retiredInHorizon !== false)
      return violation(
        `retirement`,
        `Collection ${label} retired within ${HORIZON_MS} ms of its release although its policy keeps it`,
        law,
        { actual: judged.get(label) ?? null, expected: { keep: label } },
      )
  return pass
}

function checkNoPublicationAfterUnmount(
  _plan: RetentionPlan,
  trace: ReadonlyArray<Observation>,
  expected: RetentionExpected,
): Verdict {
  const law = `no publication after unmount`
  const thrown = productionError(trace, law)
  if (thrown) return thrown
  const seen = observed(trace, `after unmount writes`) as
    | Array<{
        before: ResultSeen | null
        after: ResultSeen
        sameCollection: boolean
      }>
    | undefined
  if (!seen) return missing(`after unmount writes`, law)
  for (const [binding, { before, after, sameCollection }] of seen.entries()) {
    if (!sameCollection)
      return violation(
        `after unmount writes`,
        `binding ${binding} exposes another Collection after unmount`,
        law,
      )
    // A binding nothing read before unmount has no last result to keep; the
    // release law judges that the read after it subscribed nothing.
    if (!before) continue
    // Settled rows are owed by the model; an unsettled binding may show none.
    if (expected.settled) {
      const wrongRows = differs(
        `after unmount writes`,
        law,
        before.ids,
        expected.rows[binding],
        `binding ${binding}'s last rows before unmount differ from the model`,
      )
      if (wrongRows) return wrongRows
    }
    const wrong = differs(
      `after unmount writes`,
      law,
      after,
      before,
      `binding ${binding}'s result changed after unmount`,
    )
    if (wrong) return wrong
  }
  return pass
}

// ---------------------------------------------------------------------------
// Reach, calibrations, and registration
// ---------------------------------------------------------------------------
//
// Six constructed histories enter every declared state in every campaign:
// caller policies with three controllable transitions; every adapter-owned
// form beside a positive and a non-finite caller policy; an enable beside a
// default supplied policy; negative and infinite policies beside caller-owned
// plan changes and a reactive input with caller gcTime 0; pooled views with a
// positive and a zero caller policy across a plan change; and an unmount
// before the first flush over projected rows. A sequence of at most four parameters cannot hold all four
// transitions, so the enable has its own history. Each keeps the generated
// rows, and draws its caller delay from the generated history.

const delayOf = (history: RetentionHistory) =>
  history.bindings
    .map(callerPolicyOf)
    .find(
      (policy): policy is number =>
        policy !== undefined && retiresWithinHorizon(policy),
    ) ?? 1 + ((history.ages.length * 53) % 150)
// The review histories that the first draft of this oracle could not judge,
// kept as fixed histories of the same model, driver, and check.
const reviewHistories: Array<{ name: string; history: RetentionHistory }> = [
  {
    name: `an unsubscribed caller-owned Collection before the first flush`,
    history: {
      ages: [1],
      projected: true,
      settled: false,
      bindings: [
        { form: `callback` },
        { form: `config retained`, gcTime: 84 },
        { form: `controllable`, params: [1] },
      ],
    },
  },
  {
    // A random campaign found this driver race: a 1 ms sample that a kept
    // Collection took during its step must be dropped.
    name: `a 2 ms caller delay on an unchanged reactive input`,
    history: {
      ages: [],
      projected: false,
      settled: true,
      bindings: [
        { form: `controllable`, params: [3, 3], gcTime: 2 },
        { form: `callback` },
      ],
    },
  },
  {
    // The removed positive-caller-owned-retention scenario's history.
    name: `a 100 ms caller delay beside an adapter-owned query`,
    history: {
      ages: [3, 2, 5],
      projected: false,
      settled: true,
      bindings: [
        { form: `callback` },
        { form: `config retained`, gcTime: 100 },
      ],
    },
  },
  {
    name: `a caller gcTime 0 alone`,
    history: {
      ages: [3],
      projected: false,
      settled: true,
      bindings: [{ form: `config retained`, gcTime: 0 }],
    },
  },
  {
    name: `a caller-owned reactive input whose plan changes`,
    history: {
      ages: [1, 2, 3],
      projected: false,
      settled: true,
      bindings: [{ form: `controllable`, params: [1, 2], gcTime: 80 }],
    },
  },
  {
    // Angular dropped a reactive input's caller gcTime before 2026-12-09.
    name: `a reactive input with caller gcTime 0 whose plan changes`,
    history: {
      ages: [1, 2, 3],
      projected: false,
      settled: true,
      bindings: [{ form: `controllable`, params: [1, 2], gcTime: 0 }],
    },
  },
]

// The pinned framework checks `enters` only for its seeded constructions. Each
// builder's output, generated or shrunk too, carries its named states here, so
// every check can require them from the same driver's observations. Each
// builder returns a fresh object, so the identities stay distinct.
const constructionRequirements = new WeakMap<
  RetentionHistory,
  ReadonlyArray<RetentionState>
>()
function requireConstructionReach<
  T extends {
    enters: ReadonlyArray<RetentionState>
    build: (generated: RetentionHistory) => RetentionHistory
  },
>(constructions: ReadonlyArray<T>): Array<T> {
  return constructions.map((construction) => ({
    ...construction,
    build: (generated: RetentionHistory) => {
      const built = { ...construction.build(generated) }
      constructionRequirements.set(built, [...construction.enters])
      return built
    },
  }))
}

// A law's verdict first; then a constructed history must have entered every
// state its builder names, by the trace's reach.
const withConstructedReach =
  (check: RetentionCheck): RetentionCheck =>
  (plan, trace, expected) => {
    const verdict = check(plan, trace, expected)
    if (verdict.kind === `violation`) return verdict
    const reached = new Set(reachedIn(plan, trace, expected))
    const absent = (constructionRequirements.get(plan.history) ?? []).filter(
      (state) => !reached.has(state),
    )
    return absent.length === 0
      ? verdict
      : violation(
          `constructed states`,
          `constructed history did not enter ${absent.join(`, `)}`,
          plan.law,
        )
  }

const retentionHistories = {
  arbitrary: retentionHistory,
  states,
  runs: 10,
  fixedSeeds: [2172],
  fixed: reviewHistories,
  constructed: requireConstructionReach([
    {
      name: `caller policies and every controllable transition`,
      enters: [
        `config binding with undefined gcTime`,
        `caller gcTime 0`,
        `positive caller gcTime`,
        `supplied Collection with positive gcTime`,
        `changed plan release`,
        `disabled input release`,
        `unchanged input retained`,
        `several bindings released in one turn`,
      ] satisfies Array<RetentionState>,
      build: (generated: RetentionHistory): RetentionHistory => ({
        ...generated,
        settled: true,
        bindings: [
          { form: `config undefined` },
          { form: `config retained`, gcTime: 0 },
          { form: `supplied`, gcTime: delayOf(generated) },
          { form: `controllable`, params: [1, 1, 2, null] },
        ],
      }),
    },
    {
      name: `adapter-owned forms beside positive and non-finite caller policies`,
      enters: [
        `callback binding`,
        `config binding without gcTime`,
        `positive caller gcTime`,
        `non-finite caller gcTime`,
        `supplied Collection that disables collection`,
        `several bindings released in one turn`,
      ] satisfies Array<RetentionState>,
      build: (generated: RetentionHistory): RetentionHistory => ({
        ...generated,
        settled: true,
        bindings: [
          { form: `callback` },
          { form: `config omitted` },
          { form: `config retained`, gcTime: delayOf(generated) },
          { form: `supplied`, gcTime: Number.NaN },
        ],
      }),
    },
    {
      name: `an enable beside a default supplied policy`,
      enters: [
        `enable after disabled`,
        `supplied Collection with the default gcTime`,
        `several bindings released in one turn`,
      ] satisfies Array<RetentionState>,
      build: (generated: RetentionHistory): RetentionHistory => ({
        ...generated,
        settled: true,
        bindings: [
          { form: `controllable`, params: [null, 3] },
          { form: `supplied` },
        ],
      }),
    },
    {
      name: `negative and infinite policies beside caller-owned plan changes`,
      enters: [
        `negative caller gcTime`,
        `non-finite caller gcTime`,
        `supplied Collection that disables collection`,
        `caller-owned changed plan release`,
        `positive caller gcTime`,
        `several bindings released in one turn`,
      ] satisfies Array<RetentionState>,
      build: (generated: RetentionHistory): RetentionHistory => ({
        ...generated,
        settled: true,
        bindings: [
          { form: `config retained`, gcTime: -1 },
          { form: `supplied`, gcTime: Number.POSITIVE_INFINITY },
          {
            form: `controllable`,
            params: [1, 2, 3],
            gcTime: Math.max(2, delayOf(generated)),
          },
          // A reactive input whose caller gcTime 0 must not fall back to 1 ms.
          { form: `controllable`, params: [2], gcTime: 0 },
        ],
      }),
    },
    {
      name: `pooled caller policies across a plan change`,
      enters: [
        `pooled binding with caller gcTime`,
        `positive caller gcTime`,
        `caller gcTime 0`,
        `caller-owned changed plan release`,
        `several bindings released in one turn`,
      ] satisfies Array<RetentionState>,
      // Unprojected, so the pooled shape stays one a partition serves.
      build: (generated: RetentionHistory): RetentionHistory => ({
        ...generated,
        projected: false,
        settled: true,
        bindings: [
          {
            form: `controllable`,
            params: [1, 2],
            gcTime: Math.max(2, delayOf(generated)),
            pooled: true,
          },
          { form: `controllable`, params: [2], gcTime: 0, pooled: true },
        ],
      }),
    },
    {
      name: `an input change and an unmount in one turn`,
      enters: [`input change at unmount`] satisfies Array<RetentionState>,
      build: (generated: RetentionHistory): RetentionHistory => ({
        ...generated,
        settled: true,
        atUnmount: `collection read`,
        bindings: [
          { form: `controllable`, params: [1] },
          { form: `controllable`, params: [2], gcTime: 40 },
        ],
      }),
    },
    {
      name: `an unmount before anything reads the bindings`,
      enters: [
        `unmount before the first flush`,
        `nothing read before unmount`,
      ] satisfies Array<RetentionState>,
      build: (generated: RetentionHistory): RetentionHistory => ({
        ...generated,
        settled: false,
        unread: true,
        bindings: [
          { form: `supplied` },
          { form: `callback` },
          { form: `controllable`, params: [1] },
        ],
      }),
    },
    {
      name: `an unmount before the first flush over projected rows`,
      // Such a binding may expose nothing yet, so no multi-binding release is
      // owed here; the settled constructions enter it.
      enters: [
        `unmount before the first flush`,
        `projected rows`,
      ] satisfies Array<RetentionState>,
      build: (generated: RetentionHistory): RetentionHistory => ({
        ...generated,
        projected: true,
        settled: false,
        // The bindings' results are read before unmount, so the
        // no-publication checks have a last result to compare.
        unread: false,
        bindings: [
          { form: `callback` },
          // At least 2 ms, so the model owes a survival sample.
          { form: `config retained`, gcTime: Math.max(2, delayOf(generated)) },
          { form: `controllable`, params: [1] },
        ],
      }),
    },
  ]),
}

// Each calibration corrupts one observation of a constructed history (see
// trace-edits.ts), so each check branch must reject a plausible wrong adapter.
const at = (constructed: string) => ({ constructed })
const TRANSITIONS = `caller policies and every controllable transition`
const ADAPTER_FORMS = `adapter-owned forms beside positive and non-finite caller policies`
const PLAN_CHANGES = `negative and infinite policies beside caller-owned plan changes`
const EARLY = `an unmount before the first flush over projected rows`
const POOLED = `pooled caller policies across a plan change`

// A generated construction whose release checkpoint saw fewer than two
// Collections has not entered the multi-binding release state its builder
// names, and every law must say so.
const missingReachCalibration = (law: RetentionLaw) => ({
  name: `a constructed history misses a state its builder names`,
  law,
  history: at(TRANSITIONS),
  corrupt: corruptAt(`released`, (released: Array<ReleasedSeen | null>) =>
    released.map(() => null),
  ),
})

// A production throw recorded by the driver must fail every law.
const thrownCalibration = (
  law: RetentionLaw,
): Calibration<RetentionHistory, RetentionPlan> => ({
  name: `production throws during the history`,
  law,
  history: at(ADAPTER_FORMS),
  corrupt: (trace) => [
    ...trace,
    {
      checkpoint: `production error`,
      value: { name: `TypeError`, message: `collection.on is not a function` },
    },
  ],
})

const calibrationsFor: Record<
  RetentionLaw,
  Array<Calibration<RetentionHistory, RetentionPlan>>
> = {
  'retention policy': [
    thrownCalibration(`retention policy`),
    {
      name: `the adapter applies its 1 ms default to a caller gcTime 0`,
      law: `retention policy`,
      history: at(TRANSITIONS),
      corrupt: corruptAt(`exposed`, (exposed: Array<ExposedSeen>) =>
        exposed.map((seen) =>
          seen.gcTime === 0
            ? { ...seen, gcTime: ADAPTER_OWNED_GC_TIME_MS }
            : seen,
        ),
      ),
    },
    {
      name: `the binding exposes a copy instead of the supplied Collection`,
      law: `retention policy`,
      history: at(TRANSITIONS),
      corrupt: corruptAt(`exposed`, (exposed: Array<ExposedSeen>) =>
        exposed.map((seen) => ({ ...seen, supplied: false })),
      ),
    },
    {
      name: `a superseded caller-owned Collection takes the 1 ms default`,
      law: `retention policy`,
      history: at(PLAN_CHANGES),
      corrupt: corruptAt(`step 2.1`, (seen: StepSeen) => ({
        ...seen,
        previous: seen.previous && {
          ...seen.previous,
          gcTime: ADAPTER_OWNED_GC_TIME_MS,
        },
      })),
    },
    {
      name: `a plan change exposes a Collection with the 1 ms default`,
      law: `retention policy`,
      history: at(PLAN_CHANGES),
      corrupt: corruptAt(`step 2.1`, (seen: StepSeen) => ({
        ...seen,
        gcTime: ADAPTER_OWNED_GC_TIME_MS,
      })),
    },
    {
      name: `a pooled view takes the 1 ms default instead of the caller gcTime`,
      law: `retention policy`,
      history: at(POOLED),
      corrupt: corruptAt(`exposed`, (exposed: Array<ExposedSeen>) =>
        exposed.map((seen) => ({ ...seen, gcTime: ADAPTER_OWNED_GC_TIME_MS })),
      ),
    },
    {
      name: `the adapter raises its gcTime just before release`,
      law: `retention policy`,
      history: at(ADAPTER_FORMS),
      corrupt: corruptAt(`released`, (released: Array<ReleasedSeen | null>) =>
        released.map((seen, binding) =>
          seen && binding === 0 ? { ...seen, gcTime: 1500 } : seen,
        ),
      ),
    },
  ],
  release: [
    thrownCalibration(`release`),
    {
      name: `a superseded Collection keeps its subscriber`,
      law: `release`,
      history: at(TRANSITIONS),
      corrupt: corruptAt(`step 3.2`, (seen: StepSeen) => ({
        ...seen,
        previous: seen.previous && { ...seen.previous, subscribers: 1 },
      })),
    },
    {
      name: `a changed threshold keeps the old Collection`,
      law: `release`,
      history: at(TRANSITIONS),
      corrupt: corruptAt(`step 3.2`, (seen: StepSeen) => ({
        ...seen,
        label: seen.previous?.label ?? seen.label,
      })),
    },
    {
      name: `an unchanged input loses its subscriber`,
      law: `release`,
      history: at(TRANSITIONS),
      corrupt: corruptAt(`step 3.1`, (seen: StepSeen) => ({
        ...seen,
        previous: seen.previous && { ...seen.previous, subscribers: 0 },
      })),
    },
    {
      name: `an unmounted binding keeps its subscriber`,
      law: `release`,
      history: at(ADAPTER_FORMS),
      corrupt: corruptAt(`released`, (released: Array<ReleasedSeen | null>) =>
        released.map((seen, binding) =>
          seen && binding === 0 ? { ...seen, subscribers: 1 } : seen,
        ),
      ),
    },
    {
      name: `a binding exposes a new Collection where none was owed`,
      law: `release`,
      history: at(ADAPTER_FORMS),
      corrupt: corruptAt(`exposed`, (exposed: Array<ExposedSeen>) =>
        exposed.map((seen, binding) =>
          binding === 1 ? { ...seen, label: `b1.1` } : seen,
        ),
      ),
    },
    {
      name: `a binding unmounted before its first flush subscribes afterwards`,
      law: `release`,
      history: at(EARLY),
      corrupt: corruptAt(
        `released after writes`,
        (after: Array<{ label: string; subscribers: number }>) =>
          after.map((entry, index) =>
            index === 0 ? { ...entry, subscribers: 1 } : entry,
          ),
      ),
    },
  ],
  retirement: [
    thrownCalibration(`retirement`),
    {
      name: `the adapter destroys a superseded caller-owned Collection at once`,
      law: `retirement`,
      history: at(PLAN_CHANGES),
      corrupt: corruptAt(`survival`, (seen: Array<SurvivalSeen>) =>
        seen.map((entry) => ({ ...entry, retired: true })),
      ),
    },
    {
      name: `a settled binding never subscribes to its Collection`,
      law: `retirement`,
      history: at(PLAN_CHANGES),
      corrupt: corruptAt(`survival`, (seen: Array<SurvivalSeen>) =>
        seen.map((entry) => ({ ...entry, subscribed: false })),
      ),
    },
    {
      name: `core collects a Collection that never had a subscriber during its startup retention`,
      law: `retirement`,
      history: at(EARLY),
      corrupt: corruptAt(`survival`, (seen: Array<SurvivalSeen>) =>
        seen.map((entry) => ({
          ...entry,
          subscribed: false,
          startupKept: false,
        })),
      ),
    },
    {
      name: `the adapter destroys a subscribed Collection released before the first flush at once`,
      law: `retirement`,
      history: at(EARLY),
      corrupt: corruptAt(`survival`, (seen: Array<SurvivalSeen>) =>
        seen.map((entry) => ({ ...entry, retired: true, subscribed: true })),
      ),
    },
    {
      name: `a caller gcTime 0 Collection retires`,
      law: `retirement`,
      history: at(TRANSITIONS),
      corrupt: corruptAt(`retirement`, (seen: Array<RetirementSeen>) =>
        seen.map((entry) =>
          entry.label === `b1.0` ? { ...entry, retiredInHorizon: true } : entry,
        ),
      ),
    },
    {
      name: `an adapter-owned Collection never retires`,
      law: `retirement`,
      history: at(ADAPTER_FORMS),
      corrupt: corruptAt(`retirement`, (seen: Array<RetirementSeen>) =>
        seen.map((entry) =>
          entry.label === `b0.0` ? { ...entry, retiredInTime: false } : entry,
        ),
      ),
    },
  ],
  'no publication after unmount': [
    thrownCalibration(`no publication after unmount`),
    {
      name: `an unmounted binding exposes another Collection`,
      law: `no publication after unmount`,
      history: at(ADAPTER_FORMS),
      corrupt: corruptAt(
        `after unmount writes`,
        (seen: Array<{ sameCollection: boolean }>) =>
          seen.map((entry, index) =>
            index === 0 ? { ...entry, sameCollection: false } : entry,
          ),
      ),
    },
    {
      name: `an unmounted binding publishes the late insert`,
      law: `no publication after unmount`,
      history: at(ADAPTER_FORMS),
      corrupt: corruptAt(
        `after unmount writes`,
        (seen: Array<{ before: ResultSeen; after: ResultSeen }>) =>
          seen.map((entry, index) =>
            index === 0
              ? {
                  ...entry,
                  after: {
                    ...entry.after,
                    ids: sorted([...entry.after.ids, `late`]),
                  },
                }
              : entry,
          ),
      ),
    },
    {
      name: `a binding's last result before unmount holds a row its input excludes`,
      law: `no publication after unmount`,
      history: at(ADAPTER_FORMS),
      corrupt: corruptAt(
        `after unmount writes`,
        (seen: Array<{ before: ResultSeen; after: ResultSeen }>) =>
          seen.map((entry, index) =>
            index === 0
              ? {
                  ...entry,
                  before: {
                    ...entry.before,
                    ids: sorted([...entry.before.ids, `x`]),
                  },
                  after: {
                    ...entry.after,
                    ids: sorted([...entry.after.ids, `x`]),
                  },
                }
              : entry,
          ),
      ),
    },
    {
      name: `an unmounted binding changes its status`,
      law: `no publication after unmount`,
      history: at(ADAPTER_FORMS),
      corrupt: corruptAt(
        `after unmount writes`,
        (seen: Array<{ before: ResultSeen; after: ResultSeen }>) =>
          seen.map((entry, index) =>
            index === 0
              ? { ...entry, after: { ...entry.after, status: `cleaned-up` } }
              : entry,
          ),
      ),
    },
    // Ids, keys and status stay; only a selected value changes, as the
    // late update of the first row would show.
    ...([`rows`, `entries`] as const).map((field) => ({
      name: `an unmounted binding publishes the late update in its ${field}`,
      law: `no publication after unmount` as const,
      history: at(ADAPTER_FORMS),
      corrupt: corruptAt(
        `after unmount writes`,
        (seen: Array<{ before: ResultSeen; after: ResultSeen }>) =>
          seen.map((entry, index) => {
            if (index !== 0) return entry
            const [first = `{"id":"r0"}`, ...others] = entry.after[field]
            return {
              ...entry,
              after: {
                ...entry.after,
                [field]: [first.replace(/}$/, `,"late":true}`), ...others],
              },
            }
          }),
      ),
    })),
    {
      name: `an unmounted binding's keyed state takes the late insert`,
      law: `no publication after unmount`,
      history: at(EARLY),
      corrupt: corruptAt(
        `after unmount writes`,
        (seen: Array<{ before: ResultSeen; after: ResultSeen }>) =>
          seen.map((entry, index) =>
            index === 0
              ? {
                  ...entry,
                  after: {
                    ...entry.after,
                    entries: sorted([
                      ...entry.after.entries,
                      `late={"age":9,"id":"late"}`,
                    ]),
                  },
                }
              : entry,
          ),
      ),
    },
  ],
}

// The model owes the states a history enters. A multi-binding release is
// credited only when the `released` checkpoint saw two Collections: an unmount
// before the first flush may legally release none.
function reachedIn(
  _plan: RetentionPlan,
  trace: ReadonlyArray<Observation>,
  expected: RetentionExpected,
): Array<RetentionState> {
  const released = observed(trace, `released`) as
    Array<ReleasedSeen | null> | undefined
  return [...expected.reached].filter(
    (state) =>
      state !== `several bindings released in one turn` ||
      (released?.filter(Boolean).length ?? 0) > 1,
  )
}

// One entry per law: its statement, the authority it adds to the shared one,
// and its check. Its calibrations are in `calibrationsFor`.
const laws: Record<
  RetentionLaw,
  {
    statement: string
    authority: string
    check: (
      plan: RetentionPlan,
      trace: ReadonlyArray<Observation>,
      expected: RetentionExpected,
    ) => Verdict
  }
> = {
  'retention policy': {
    statement: `Every live-query Collection a binding exposes carries its ownership class's policy, at exposure and when the binding releases it: gcTime 1 when the adapter built it from a callback, or from a config or reactive input without gcTime; the caller's gcTime when the input sets one, pooled or not; and a supplied Collection is exposed as itself with its own policy.`,
    authority: `; decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: an adapter-owned Collection still carries gcTime 1 when it is released, and Angular's reactive params form takes a caller gcTime`,
    check: checkRetentionPolicy,
  },
  release: {
    statement: `When a binding stops reading a live-query Collection, at unmount (before or after its first flush), at a changed plan, or at a disabled input, whoever owns it, that Collection has no subscriber at the release checkpoint and still none after later source writes; a controllable binding whose input did not change keeps its Collection with a subscriber.`,
    authority: ``,
    check: checkRelease,
  },
  retirement: {
    statement: `A released live-query Collection whose gcTime is positive and below 300 ms is still live 1 ms before its delay ends (for caller delays of at least 2 ms) and retires after its delay ends; one whose gcTime disables collection (non-positive or non-finite) or is 300 ms or more has not retired 300 ms after its release. Each deadline is judged from the step that released that Collection.`,
    authority: `; decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: retirement order between Collections is not promised, and a disabling policy is judged at a 300 ms horizon`,
    check: checkRetirement,
  },
  'no publication after unmount': {
    statement: `A settled binding's last result before unmount holds the source rows its input selects, and source inserts, updates and deletes after it unmounts, a change to a controllable binding's input after it unmounts, or one in the turn it unmounts, do not change that result: its rows and their values, its keyed state entries, its status, and the Collection it exposes, which stays the one that result belongs to.`,
    authority: `; decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: a read after unmount returns the last snapshot and never builds or subscribes an observer; decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: after unmount every field shows the last result the binding showed, and its Collection is frozen with the snapshot it belongs to`,
    check: checkNoPublicationAfterUnmount,
  },
}

export function registerBindingRetentionOracle(
  driver: LiveQueryDriver,
  { owns }: { owns: ReadonlyArray<string> },
): void {
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  for (const law of Object.keys(laws) as Array<RetentionLaw>)
    oracleProperty({
      id: `framework.${id}.binding-retention.${law.replace(/\W+/g, `-`)}`,
      owns,
      law: {
        statement: laws[law].statement,
        authority: `packages/db/tests/conformance/contract.ts lifecycle law; decision by Kyle Mathews (GitHub KyleAMathews), 2026-10-15, PR #2172 (closes #2164); CollectionConfig.gcTime documentation (packages/db/src/types.ts); docs/guides/live-queries.md gcTime option (5 s default)${laws[law].authority}`,
        limits: `One source Collection of up to three rows; caller gcTime a whole 1 to 150 ms or 0, -1, Infinity, NaN, and a supplied Collection may use createLiveQueryCollection's 5 s default; controllable bindings filter by a parameter without a window, pooled or not, and are the only form re-rendered with an unchanged input (query identity owns the rest). A disabling policy, or a delay of 300 ms or more, is observed for 300 ms only. Retirement is judged 500 ms after the delay ends, the removed scenarios' bound for core's idle cleanup. No history preloads a Collection or holds a transaction on it: the Collection GC retention oracle owns those holds. Every exposed Collection has started its sync. React and Preact cannot re-render an unmounted hook, so their no-publication result is frozen and release carries the subscription evidence; every other driver changes each controllable binding's input once after unmount, before the writes, and a Collection it might build then is seen only through the result; with atUnmount, those drivers also change the first controllable binding's input and unmount every binding inside the change's observeNow, before the framework flushes it (Angular's setParam ticks only after that callback, so its effects also come after the unmount), and React and Preact do not run it; each result is read once after the writes, so a publish retracted within the write turn is not seen. Before its first flush a binding may or may not expose its Collection, and it owes survival only for a Collection that had a subscriber before release. Query identity, windows, pool sharing, DbClient and Suspense stay with their existing owners.`,
      },
      histories: retentionHistories,
      resolve: (history: RetentionHistory): RetentionPlan => ({ history, law }),
      model: retentionModel,
      reached: reachedIn,
      driver: retentionDriver(driver),
      check: withConstructedReach(laws[law].check),
      calibrations: [...calibrationsFor[law], missingReachCalibration(law)],
      timeout: oracleRuns(60_000),
    })
}
