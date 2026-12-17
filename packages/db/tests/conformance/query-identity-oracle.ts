/**
 * This oracle owns a binding's promise about the query input it compiles: its
 * rows follow the current input, a comparing binding rejects an input whose
 * identity it cannot trust, and every binding rejects an input that fails to
 * compile. It checks each step after it settles, through each framework's
 * conformance driver, and owns the hook that driver mounts.
 *
 * ```ts
 * useLiveQuery((q) => q.from({ items: a }).where(gt(age, n)))  // → a's rows older than n, after each change of n
 * useLiveQuery((q) => q.from({ items: a }).fn.where(older(n)))  // → UnhashableQueryIRError, when the binding compares identity
 * swap a for b, another object under a's Collection ID           // → SourceCollectionIdReuseError (comparing) or b's rows (reactive)
 * useLiveQuery((q) => q.groupBy(team).select(...))              // → QueryCompilationError, then no rows
 * ```
 *
 * Why does `A(x) → disabled → B(x)` reject in React, when the step before
 * B(x) read nothing? A comparing binding names each source by its Collection
 * ID, so the claim A made on x outlives the step that made it: a check
 * against only the previous query would accept B. The same history in Vue
 * must show B's rows, and every value Vue publishes after the swap must hold
 * only B's rows or none, never A's.
 *
 * Three parts make this necessary. The *identity policy*: React and Preact,
 * and Svelte over a `DbClient`, compare the query's identity on every render
 * and compile only when it changed (`comparesQueryIdentity`); Vue, Solid,
 * Angular and Svelte without a client compile again whenever their reactive
 * reads change. The *claims*: the identity names each source by its
 * Collection ID, so while a comparing binding is mounted each ID it read
 * keeps naming one object. A nonempty `queryKey` owns its identity, so a
 * keyed step records no claim and checks none; an empty key counts as none.
 * The *compile point*: a rejection surfaces from the mount, from the
 * parameter change, or from the next read, wherever the adapter compiles.
 *
 * The laws, from contract.ts's query-identity law (1.0, maintainer decisions
 * 2026-10-22 and 2026-10-23) and its rejection paragraph:
 *
 * - **current input rows**: for every accepted step, after it settles, the
 *   binding's data and keyed state hold exactly the current input's rows over
 *   the source objects it names, and a disabled step shows the adapter's
 *   disabled result. Recompiling to a narrower filter drops the old keys.
 * - **identity rejection**: a comparing binding rejects a query without a
 *   stable IR identity (`fn.where`) unless a nonempty `queryKey` names it,
 *   and rejects a different object under a Collection ID it claimed, in an
 *   earlier step or in the same query; revisiting an object is legal, and a
 *   new binding starts with no claims. A reactive binding rejects neither.
 * - **compile rejection**: every binding rejects an input that fails to
 *   compile, with the compiler's error: `groupBy()` without an aggregate and
 *   without `groupKeys()`, or a select that mixes a field with an aggregate.
 * - **no rows after rejection**: after a rejection, each of two later reads
 *   throws or holds no rows, so a memo that throws once cannot serve the
 *   previous query's rows.
 * - **swap publications**: after a reactive binding mounts, or reads a new
 *   object under an ID it already read, every value it publishes holds only
 *   the current rows or none, and the last one holds them.
 *
 * Where a step breaks two rules at once (an `fn.where` over a claimed ID, a
 * failing compile over one), the contract does not order the checks, so the
 * model accepts either rejection.
 *
 * The model reads only the history: three source objects (A and C under
 * their own IDs, B another object under A's ID), each step's kind, filter and
 * key, and the driver's declared policy. Histories mount a controllable
 * binding (for a comparing driver, also its keyed form) and change its input
 * up to three times, or mount one callback or config input; afterwards a
 * fresh binding reads one source. The driver records each step's outcome (a
 * rejection's name and message and two raw reads after it, or the selected
 * rows with any enumerable symbol keys, the keyed state, the disabled fields
 * and the input the query callback last built) and, for a reactive
 * controllable binding, the `data` values and keyed states it published. The
 * check compares them with the model at each step.
 *
 * A hook that takes a dependency list (Vue, Svelte) also registers through a
 * driver whose query callback reads its parameter untracked, so only the
 * list carries each change. There the rows law reads: a change to a listed
 * dependency recompiles the query (decision by Kyle Mathews, GitHub
 * KyleAMathews, 2026-12-17), so the callback must also have built the new
 * input; the rejection laws run on that path too.
 *
 * Limits: one binding per history, three source objects with fixed rows and
 * no source writes. A rejected binding takes no further input: recovery
 * after a rejection belongs to the status oracle. Window moves, explicit key
 * retention of an unchanged key, Suspense and the `DbClient` preload paths
 * stay with their own owners.
 */
import fc from 'fast-check'
import { oracleRuns } from '../oracle-config'
import { differs, oracleProperty, pass, violation } from '../oracle-property'
import { selectedRowKeys } from './result-laws'
import { ScenarioLifetime } from './scenario-lifetime'
import { ScenarioSources } from './scenario-sources'
import type { Observation, Verdict } from '../oracle-property'
import type {
  ControllableHandle,
  LiveQueryDriver,
  LiveQueryHandle,
} from './contract'

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------
//
// A step names its source object and its filter. `structured` filters with
// the `gt` operator, so its IR has a stable hash; `functional` filters with
// a JavaScript predicate (`fn.where`), so it has none. `both` joins A with B,
// two objects under one Collection ID, in one query. `grouped` groups by
// team, with or without `groupKeys()`; without it the query has no grouping
// compiler. `mixed` selects a field beside an aggregate, which has no value
// for one implicit group. `disabled` returns no query. A key is `none`,
// `empty` (`queryKey: []`) or `own`, a nonempty key derived from the step's
// content, so the key changes exactly when the query does.

type Pick = `A` | `B` | `C`
type Key = `none` | `empty` | `own`
type Step =
  | {
      kind: `rows`
      source: Pick
      filter: `structured` | `functional`
      minAge: number
      key: Key
    }
  | { kind: `both`; minAge: number; key: Key }
  | {
      kind: `grouped`
      source: Pick
      groupKeys: boolean
      minAge: number
      key: Key
    }
  | { kind: `mixed`; source: Pick; minAge: number; key: Key }
  | { kind: `disabled` }
type Mount = `controllable` | `keyed` | `callback` | `config`
type IdentityHistory = { mount: Mount; steps: Array<Step>; fresh: Pick }

type Row = { id: string; name: string; age: number; team: string }

// B shares ids 2 and 3 with A under other names, so a row read from the wrong
// object differs in value, not only in id.
const ROWS: Record<Pick, ReadonlyArray<Row>> = {
  A: [
    { id: `1`, name: `John Doe`, age: 30, team: `a` },
    { id: `2`, name: `Jane Doe`, age: 25, team: `b` },
    { id: `3`, name: `John Smith`, age: 35, team: `a` },
  ],
  B: [
    { id: `2`, name: `Jane Doe (B)`, age: 25, team: `b` },
    { id: `3`, name: `John Smith (B)`, age: 35, team: `a` },
    { id: `4`, name: `Fourth`, age: 45, team: `b` },
  ],
  C: [{ id: `9`, name: `Other`, age: 40, team: `c` }],
}
const collectionIdOf = (pick: Pick) => (pick === `C` ? `y` : `x`)

const minAge = fc.integer({ min: 0, max: 50 })
const pick = fc.constantFrom<Pick>(`A`, `B`, `C`)

function enabledStep(keys: ReadonlyArray<Key>): fc.Arbitrary<Step> {
  const key = fc.constantFrom(...keys)
  // Accepted row steps carry most histories forward; a compile error ends
  // the binding's history, so it is rarer.
  return fc.oneof(
    {
      weight: 5,
      arbitrary: fc.record({
        kind: fc.constant(`rows` as const),
        source: pick,
        filter: fc.constantFrom(`structured` as const, `functional` as const),
        minAge,
        key,
      }),
    },
    fc.record({ kind: fc.constant(`both` as const), minAge, key }),
    fc.record({
      kind: fc.constant(`grouped` as const),
      source: pick,
      groupKeys: fc.boolean(),
      minAge,
      key,
    }),
    fc.record({
      kind: fc.constant(`mixed` as const),
      source: pick,
      minAge,
      key,
    }),
  )
}

/**
 * A comparing driver also mounts the keyed controllable form (`keyed`), whose
 * steps carry no key, an empty key or their own key, and keyed configs. A
 * reactive binding has no keys, though its config form accepts an empty one.
 * The plain controllable form passes the query callback with no key.
 */
const controllableSteps = (keys: ReadonlyArray<Key>) =>
  fc.array(
    fc.oneof(
      { weight: 4, arbitrary: enabledStep(keys) },
      {
        weight: 1,
        arbitrary: fc.record({ kind: fc.constant(`disabled` as const) }),
      },
    ),
    { minLength: 1, maxLength: 4 },
  )

function identityHistory(comparing: boolean): fc.Arbitrary<IdentityHistory> {
  const configKeys: ReadonlyArray<Key> = comparing
    ? [`none`, `empty`, `own`]
    : [`none`, `empty`]
  const controllable = (mount: `controllable` | `keyed`, weight: number) => ({
    weight,
    arbitrary: fc.record({
      mount: fc.constant(mount),
      steps: controllableSteps(
        mount === `keyed` ? [`none`, `empty`, `own`] : [`none`],
      ),
      fresh: pick,
    }),
  })
  return fc.oneof(
    ...(comparing
      ? [controllable(`controllable`, 3), controllable(`keyed`, 3)]
      : [controllable(`controllable`, 6)]),
    fc.record({
      mount: fc.constant(`callback` as const),
      steps: fc.tuple(enabledStep([`none`])).map(
        (steps): Array<Step> => steps,
        (steps) => {
          if (!Array.isArray(steps) || steps.length !== 1)
            throw new Error(`a callback mount has one step`)
          return steps as [Step]
        },
      ),
      fresh: pick,
    }),
    fc.record({
      mount: fc.constant(`config` as const),
      steps: fc.tuple(enabledStep(configKeys)).map(
        (steps): Array<Step> => steps,
        (steps) => {
          if (!Array.isArray(steps) || steps.length !== 1)
            throw new Error(`a config mount has one step`)
          return steps as [Step]
        },
      ),
      fresh: pick,
    }),
  )
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// The model walks the steps with the binding's claims: a map from Collection
// ID to the object a step read under it. It never reads production. A step
// that rejects ends the binding's history; the fresh binding then starts
// with no claims.

type SelectedRow = Record<string, unknown>
type RejectionName =
  | `UnhashableQueryIRError`
  | `SourceCollectionIdReuseError`
  | `QueryCompilationError`
  | `GroupByError`
type Rejection = { name: RejectionName; message?: string }

type Owed =
  | {
      kind: `rows`
      rows: Array<SelectedRow>
      // Single-source projections key their state by source id.
      keyedById: boolean
    }
  | { kind: `disabled` }
  | { kind: `rejected`; allowed: Array<Rejection> }

type StepExpectation = {
  owed: Owed
  /** The identity law speaks here: it must reject, or must not. */
  identity?: `reject` | `accept`
  /** The compile law speaks here. */
  compile?: true
  /** Reactive publications since this step's change are owed. */
  publications?: true
}

const COMPILE_ERRORS = {
  grouped: {
    name: `QueryCompilationError`,
    message: `groupBy() without an aggregate needs groupKeys()`,
  },
  mixed: {
    name: `GroupByError`,
    message: `Non-aggregate expression 'id' must also appear in GROUP BY clause`,
  },
} as const

const objectsOf = (step: Step): Array<Pick> =>
  step.kind === `disabled`
    ? []
    : step.kind === `both`
      ? [`A`, `B`]
      : [step.source]

const keyOf = (step: Step): Key =>
  step.kind === `disabled` ? `none` : step.key

function rowsOf(step: Step): Array<SelectedRow> {
  if (step.kind === `disabled`) return []
  const older = (row: Row) => row.age > step.minAge
  if (step.kind === `both`) {
    const right = new Map(ROWS.B.map((row) => [row.id, row]))
    return ROWS.A.filter((row) => older(row) && right.has(row.id)).map(
      (row) => ({ id: row.id, name: right.get(row.id)!.name }),
    )
  }
  const rows = ROWS[step.source].filter(older)
  if (step.kind === `grouped`)
    return [...new Set(rows.map((row) => row.team))].map((team) => ({
      id: team,
    }))
  return rows.map(({ id, name }) => ({ id, name }))
}

function stepExpectation(
  step: Step,
  claims: Map<string, Pick>,
  comparing: boolean,
): StepExpectation {
  if (step.kind === `disabled`) return { owed: { kind: `disabled` } }
  const objects = objectsOf(step)
  const keyed = comparing && keyOf(step) === `own`
  const unhashable = step.kind === `rows` && step.filter === `functional`
  const collides =
    objects.some(
      (object) =>
        claims.has(collectionIdOf(object)) &&
        claims.get(collectionIdOf(object)) !== object,
    ) || new Set(objects.map(collectionIdOf)).size < objects.length
  const compile =
    step.kind === `mixed`
      ? COMPILE_ERRORS.mixed
      : step.kind === `grouped` && !step.groupKeys
        ? COMPILE_ERRORS.grouped
        : undefined
  const identityErrors: Array<Rejection> = []
  if (!keyed && unhashable)
    identityErrors.push({ name: `UnhashableQueryIRError` })
  if (!keyed && collides)
    identityErrors.push({ name: `SourceCollectionIdReuseError` })
  const identityApplies = unhashable || collides
  const allowed = [
    ...(comparing ? identityErrors : []),
    ...(compile ? [compile] : []),
  ]
  const expectation: StepExpectation = {
    owed:
      allowed.length > 0
        ? { kind: `rejected`, allowed }
        : {
            kind: `rows`,
            rows: rowsOf(step),
            keyedById: step.kind === `rows`,
          },
    ...(compile ? { compile: true as const } : {}),
  }
  if (identityApplies && !keyed)
    expectation.identity =
      comparing && identityErrors.length > 0 ? `reject` : `accept`
  return expectation
}

const STATES = {
  swapAfterQuery: `swap after an intervening query`,
  swapAfterDisabled: `swap after a disabled step`,
  revisit: `revisit after an intervening query`,
  claimCrossesKeyed: `claim crosses a keyed step`,
  keyedAfterClaim: `keyed step after a claim`,
  initialRows: `initial data rows`,
  swappedRows: `swapped data rows`,
  unhashableAtMount: `unhashable input at mount`,
  unhashableCallback: `unhashable callback input`,
  functionalThreshold: `unhashable filter changes its threshold`,
  unhashableAtRecompile: `unhashable input at recompile`,
  unhashableOwnKey: `unhashable input with its own key`,
  emptyKey: `unhashable input with an empty key`,
  sameQuery: `two same-ID objects in one query`,
  groupingSwitch: `grouping operator switch`,
  compileAfterRows: `compile error after accepted rows`,
  compileAtMount: `compile error at mount`,
  narrower: `narrower recompile drops keys`,
  fresh: `fresh binding after a claim`,
  freshRead: `fresh binding after another object under its ID`,
  config: `config input`,
  callback: `callback input`,
  readsAfterRejection: `reads after a rejection`,
} as const
type IdentityState = (typeof STATES)[keyof typeof STATES]

/** States whose law speaks only to one identity policy. */
const COMPARING_ONLY: ReadonlyArray<IdentityState> = [
  STATES.fresh,
  STATES.claimCrossesKeyed,
  STATES.keyedAfterClaim,
  STATES.unhashableOwnKey,
]
const REACTIVE_ONLY: ReadonlyArray<IdentityState> = [
  STATES.functionalThreshold,
  STATES.freshRead,
  STATES.initialRows,
  STATES.swappedRows,
]

const controllableMount = (history: IdentityHistory) =>
  history.mount === `controllable` || history.mount === `keyed`

const lastOf = <T>(items: ReadonlyArray<T>, match: (item: T) => boolean) => {
  for (let index = items.length - 1; index >= 0; index--)
    if (match(items[index]!)) return items[index]
  return undefined
}

type IdentityExpected = {
  steps: Array<StepExpectation>
  fresh: StepExpectation
  reached: Set<IdentityState>
}

function identityModel(comparing: boolean) {
  return (history: IdentityHistory): IdentityExpected => {
    const claims = new Map<string, Pick>()
    const steps: Array<StepExpectation> = []
    const reached = new Set<IdentityState>()
    // Every object a step of the binding read under each ID, for reach and
    // for the reactive publication law.
    const read: Array<{ step: Step; index: number }> = []
    if (history.mount === `config`) reached.add(STATES.config)
    if (history.mount === `callback`) reached.add(STATES.callback)
    for (const [index, step] of history.steps.entries()) {
      const expectation = stepExpectation(step, claims, comparing)
      const previous = history.steps[index - 1]
      const objects = objectsOf(step)
      const keyed = keyOf(step) === `own`
      // Reach is a predicate over the history alone.
      for (const object of objects) {
        const id = collectionIdOf(object)
        // A keyed step records no claim, so the claim a step tests is the
        // last unkeyed read of another object under its ID.
        const conflict = lastOf(
          read,
          ({ step: prior }) =>
            keyOf(prior) !== `own` &&
            objectsOf(prior).some(
              (seen) => seen !== object && collectionIdOf(seen) === id,
            ),
        )
        if (conflict && !keyed) {
          const between = history.steps.slice(conflict.index + 1, index)
          if (between.some((other) => other.kind !== `disabled`))
            reached.add(STATES.swapAfterQuery)
          else if (between.length > 0) reached.add(STATES.swapAfterDisabled)
          if (between.some((other) => keyOf(other) === `own`))
            reached.add(STATES.claimCrossesKeyed)
        }
        if (conflict && keyed) reached.add(STATES.keyedAfterClaim)
        const revisit = lastOf(read, ({ step: prior }) =>
          objectsOf(prior).includes(object),
        )
        if (
          revisit &&
          history.steps
            .slice(revisit.index + 1, index)
            .some(
              (other) =>
                other.kind !== `disabled` &&
                objectsOf(other).every((seen) => seen !== object),
            )
        )
          reached.add(STATES.revisit)
      }
      if (step.kind === `rows` && step.filter === `functional`) {
        reached.add(
          index === 0 ? STATES.unhashableAtMount : STATES.unhashableAtRecompile,
        )
        if (history.mount === `callback`) reached.add(STATES.unhashableCallback)
        if (
          previous?.kind === `rows` &&
          previous.filter === `functional` &&
          previous.source === step.source &&
          previous.minAge !== step.minAge &&
          expectation.owed.kind === `rows`
        )
          reached.add(STATES.functionalThreshold)
        if (step.key === `own`) reached.add(STATES.unhashableOwnKey)
        if (step.key === `empty`) reached.add(STATES.emptyKey)
      }
      if (step.kind === `both`) reached.add(STATES.sameQuery)
      if (
        step.kind === `grouped` &&
        !step.groupKeys &&
        previous?.kind === `grouped` &&
        previous.groupKeys
      )
        reached.add(STATES.groupingSwitch)
      if (expectation.compile && index === 0) reached.add(STATES.compileAtMount)
      if (expectation.compile && steps.at(-1)?.owed.kind === `rows`)
        reached.add(STATES.compileAfterRows)
      const last = steps.at(-1)?.owed
      if (
        expectation.owed.kind === `rows` &&
        last?.kind === `rows` &&
        expectation.owed.keyedById &&
        last.keyedById &&
        expectation.owed.rows.length > 0 &&
        expectation.owed.rows.length < last.rows.length &&
        expectation.owed.rows.every((row) =>
          last.rows.some((seen) => seen.id === row.id),
        )
      )
        reached.add(STATES.narrower)
      // A reactive binding owes its publications after mounting an accepted
      // input and after each step that reads a new object under an ID it
      // already read.
      if (
        !comparing &&
        controllableMount(history) &&
        expectation.owed.kind === `rows` &&
        (index === 0 ||
          objects.some((object) =>
            read.some(({ step: prior }) =>
              objectsOf(prior).some(
                (seen) =>
                  seen !== object &&
                  collectionIdOf(seen) === collectionIdOf(object),
              ),
            ),
          ))
      ) {
        expectation.publications = true
        reached.add(index === 0 ? STATES.initialRows : STATES.swappedRows)
      }
      steps.push(expectation)
      read.push({ step, index })
      if (expectation.owed.kind === `rejected`) {
        if (controllableMount(history) && index > 0)
          reached.add(STATES.readsAfterRejection)
        break
      }
      if (comparing && !(keyOf(step) === `own`))
        for (const object of objects) claims.set(collectionIdOf(object), object)
    }
    // A comparing binding claimed another object under the fresh source's ID;
    // a reactive one, which claims nothing, read one.
    const freshId = collectionIdOf(history.fresh)
    if (comparing) {
      const claimed = claims.get(freshId)
      if (claimed !== undefined && claimed !== history.fresh)
        reached.add(STATES.fresh)
    } else if (
      read.some(({ step }) =>
        objectsOf(step).some(
          (seen) => seen !== history.fresh && collectionIdOf(seen) === freshId,
        ),
      )
    )
      reached.add(STATES.freshRead)
    const freshStep: Step = {
      kind: `rows`,
      source: history.fresh,
      filter: `structured`,
      minAge: 0,
      key: `none`,
    }
    const fresh = stepExpectation(freshStep, new Map(), comparing)
    if (reached.has(STATES.fresh) || reached.has(STATES.freshRead))
      fresh.identity = `accept`
    return { steps, fresh, reached }
  }
}

// ---------------------------------------------------------------------------
// Production driver, for one framework's binding
// ---------------------------------------------------------------------------
//
// The driver builds each step's query from the adapter's own operators and
// mounts it through the framework's public binding: `mountControllable`,
// `mountKeyedControllable` when a step carries a key, `mount`, or
// `mountConfig`. A rejection is whatever the mount, the parameter change, or
// the next `current()` read throws; the driver then reads twice more. An
// accepted step records its selected rows, keyed state entries and disabled
// fields as plain data; for a reactive binding it also records the values
// published since the change. The driver decides nothing.

type Rows = Array<SelectedRow> | `absent` | `other`
type Seen =
  | {
      outcome: `result`
      /** The input the query callback last built, as JSON. */
      built: string | null
      /** How many times the query callback has run, across the history. */
      builds: number
      status: unknown
      isEnabled: unknown
      isReady: unknown
      isLoadingError: unknown
      healthDefined: boolean
      data: Rows
      state: Array<{ key: unknown; value: SelectedRow }> | `absent` | `other`
    }
  | {
      outcome: `rejected`
      name: string
      message: string
      reads:
        | Array<`threw` | { rows: number; state: number | `not a Map` }>
        | `no handle`
    }

// Every selected key, an enumerable symbol included: a symbol is recorded by
// its description, so an extra one on a row fails the comparison.
const plainRow = (row: unknown): SelectedRow =>
  row !== null && typeof row === `object`
    ? Object.fromEntries(
        selectedRowKeys(row).map((key) => [
          typeof key === `symbol` ? `@@${String(key)}` : key,
          (row as Record<PropertyKey, unknown>)[key],
        ]),
      )
    : { value: row }
// A canonical text for a row that keeps own undefined fields, which plain
// JSON drops, so an extra field whose value is undefined still differs.
const canon = (value: unknown) =>
  JSON.stringify(value, (_key, field: unknown) =>
    field === undefined ? `\u0000undefined` : field,
  )
const byContent = (a: unknown, b: unknown) =>
  canon(a) < canon(b) ? -1 : canon(a) > canon(b) ? 1 : 0
const rowsSeen = (data: unknown): Rows =>
  data === undefined
    ? `absent`
    : Array.isArray(data)
      ? data.map(plainRow).sort(byContent)
      : `other`
const errorOf = (error: unknown) => ({
  name: error instanceof Error ? error.name : typeof error,
  message: error instanceof Error ? error.message : String(error),
})

function readResult(
  handle: LiveQueryHandle,
  built: string | null,
  builds: number,
): Seen {
  const result = handle.current()
  const state = result.state as unknown
  return {
    outcome: `result`,
    built,
    builds,
    status: result.status,
    isEnabled: result.isEnabled,
    isReady: result.isReady,
    isLoadingError: result.isLoadingError,
    healthDefined: result.health !== undefined,
    data: rowsSeen(result.data),
    state:
      state === undefined
        ? `absent`
        : state instanceof Map
          ? [...(state as Map<unknown, unknown>).entries()]
              .map(([key, value]) => ({ key, value: plainRow(value) }))
              .sort(byContent)
          : `other`,
  }
}

/**
 * Two reads after a rejection, of the raw rows the hook gives (`rows()`, not
 * `current()`, whose surface checks would count a test assertion as a throw):
 * each throws, or shows how many rows `data` and the keyed state hold. A
 * state that is neither absent nor a Map is recorded as such.
 */
function laterReads(handle: LiveQueryHandle | undefined) {
  if (!handle) return `no handle` as const
  return [0, 1].map(() => {
    try {
      const { data, state, dataError } = handle.rows()
      if (dataError !== undefined) return `threw` as const
      return {
        rows: Array.isArray(data) ? data.length : data === undefined ? 0 : 1,
        state:
          state === undefined
            ? 0
            : state instanceof Map
              ? state.size
              : (`not a Map` as const),
      }
    } catch {
      return `threw` as const
    }
  })
}

type Sources = Record<Pick, { collection: any }>

/**
 * What a reactive binding published since a change: each turn's data value,
 * and each turn's keyed-state entries (`null` for a turn with no map). A map
 * can show rows that `data` never holds, so both are recorded.
 */
type Published = {
  data: Array<Rows>
  state: Array<Array<{ key: unknown; value: SelectedRow }> | null>
}
const publishedSince = (
  handle: ControllableHandle<Step>,
  data: number,
  state = data,
): Published => ({
  data: handle.publications().slice(data).map(rowsSeen),
  state: handle
    .statePublications()
    .slice(state)
    .map((entries) =>
      Array.isArray(entries)
        ? (entries as Array<[unknown, unknown]>)
            .map(([key, row]) => ({ key, value: plainRow(row) }))
            .sort(byContent)
        : null,
    ),
})

function buildStep(driver: LiveQueryDriver, sources: Sources) {
  const { ops } = driver
  return (q: any, step: Step): any => {
    if (step.kind === `disabled`) return null
    if (step.kind === `both`)
      return q
        .from({ left: sources.A.collection })
        .join(
          { right: sources.B.collection },
          ({ left, right }: any) => ops.eq(left.id, right.id),
          `inner`,
        )
        .where(({ left }: any) => ops.gt(left.age, step.minAge))
        .select(({ left, right }: any) => ({ id: left.id, name: right.name }))
    const from = q.from({ items: sources[step.source].collection })
    const filtered =
      step.kind === `rows` && step.filter === `functional`
        ? from.fn.where(({ items }: any) => items.age > step.minAge)
        : from.where(({ items }: any) => ops.gt(items.age, step.minAge))
    if (step.kind === `grouped`) {
      const team = ({ items }: any) => items.team
      return filtered
        .groupBy(step.groupKeys ? ops.groupKeys(team) : team)
        .select(({ items }: any) => ({ id: items.team }))
    }
    if (step.kind === `mixed`)
      return filtered.select(({ items }: any) => ({
        id: items.id,
        n: ops.count(items.id),
      }))
    return filtered.select(({ items }: any) => ({
      id: items.id,
      name: items.name,
    }))
  }
}

// An own key is derived from the step, so it changes exactly when the query
// does and never retains another step's authored input.
const queryKeyOf = (step: Step): ReadonlyArray<unknown> | undefined =>
  keyOf(step) === `own`
    ? [`identity`, JSON.stringify(step)]
    : keyOf(step) === `empty`
      ? []
      : undefined

const FRESH = (source: Pick): Step => ({
  kind: `rows`,
  source,
  filter: `structured`,
  minAge: 0,
  key: `none`,
})

function identityDriver(driver: LiveQueryDriver) {
  return async (
    history: IdentityHistory,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    const lifetime = new ScenarioLifetime()
    const owned = new ScenarioSources()
    await lifetime.run(async () => {
      try {
        const a = owned.track(driver.makeSource([...ROWS.A]))
        const sources: Sources = {
          A: a,
          B: owned.track(driver.makeSource([...ROWS.B], a.collection.id)),
          C: owned.track(driver.makeSource([...ROWS.C])),
        }
        // The input the query callback last built, so a law can tell a
        // recompiled input from rows that happen to stay the same.
        const buildQuery = buildStep(driver, sources)
        let built: string | null = null
        let builds = 0
        const build = (q: any, step: Step): any => {
          built = JSON.stringify(step)
          builds++
          return buildQuery(q, step)
        }
        // A message names a Collection ID, which each run generates anew, so
        // the driver records the ID's stable name instead.
        const rejection = (error: unknown) => {
          const { name, message } = errorOf(error)
          return {
            name,
            message: message
              .split(sources.A.collection.id)
              .join(`<x>`)
              .split(sources.C.collection.id)
              .join(`<y>`),
          }
        }
        // Mount through `mount`, and settle; a throw from either, or from the
        // first read, is the rejection. Returns the handle's unmount.
        const run = async (
          checkpoint: string,
          mount: () => LiveQueryHandle,
        ): Promise<
          { handle: LiveQueryHandle; unmount: () => unknown } | undefined
        > => {
          let handle: LiveQueryHandle | undefined
          let unmount: () => unknown = () => undefined
          try {
            handle = mount()
            unmount = lifetime.defer(handle.unmount.bind(handle))
            await handle.flush()
            observe(checkpoint, readResult(handle, built, builds))
            return { handle, unmount }
          } catch (error) {
            observe(checkpoint, {
              outcome: `rejected`,
              ...rejection(error),
              reads: laterReads(handle),
            } satisfies Seen)
            await unmount()
            return undefined
          }
        }
        const [first, ...rest] = history.steps
        const reactiveControllable =
          !driver.comparesQueryIdentity && controllableMount(history)
        let controllable: ControllableHandle<Step> | undefined
        const mounted = await run(`step 0`, () => {
          if (history.mount === `callback`)
            return driver.mount((q) => build(q, first!))
          if (history.mount === `config`) {
            const queryKey = queryKeyOf(first!)
            return driver.mountConfig(
              (q) => build(q, first!),
              queryKey ? { queryKey } : undefined,
            )
          }
          const handle =
            history.mount === `keyed`
              ? driver.mountKeyedControllable!<Step>(build, queryKeyOf, first!)
              : driver.mountControllable<Step>(build, first!)
          controllable = handle
          return handle
        })
        if (mounted && controllable) {
          if (reactiveControllable)
            observe(`step 0 publications`, publishedSince(controllable, 0))
          for (const [offset, step] of rest.entries()) {
            const checkpoint = `step ${offset + 1}`
            const published = controllable.publications().length
            const publishedStates = controllable.statePublications().length
            try {
              await controllable.setParam(step)
              observe(checkpoint, readResult(controllable, built, builds))
            } catch (error) {
              observe(checkpoint, {
                outcome: `rejected`,
                ...rejection(error),
                reads: laterReads(controllable),
              } satisfies Seen)
              break
            }
            if (reactiveControllable)
              observe(
                `${checkpoint} publications`,
                publishedSince(controllable, published, publishedStates),
              )
          }
        }
        await mounted?.unmount()
        // A new binding, mounted after the first one unmounts.
        const fresh = await run(`fresh`, () =>
          driver.mount((q) => build(q, FRESH(history.fresh))),
        )
        await fresh?.unmount()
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
// Each law reads only the checkpoints it speaks about; every law first
// requires that the driver recorded exactly the checkpoints the model owes.
// Rows compare as sorted selected values, keyed state as sorted entries,
// with source-id keys for a single-source projection; a join's or a
// group's synthetic keys are not part of the contract, so only their values
// compare.

type IdentityLaw =
  | `current input rows`
  | `identity rejection`
  | `compile rejection`
  | `no rows after rejection`
  | `swap publications`

function owedCheckpoints(
  history: IdentityHistory,
  expected: IdentityExpected,
  comparing: boolean,
): Map<string, StepExpectation | `publications`> {
  const owed = new Map<string, StepExpectation | `publications`>()
  for (const [index, step] of expected.steps.entries()) {
    owed.set(`step ${index}`, step)
    if (
      !comparing &&
      controllableMount(history) &&
      step.owed.kind !== `rejected`
    )
      owed.set(`step ${index} publications`, `publications`)
  }
  owed.set(`fresh`, expected.fresh)
  return owed
}

const sorted = (rows: ReadonlyArray<SelectedRow>) => [...rows].sort(byContent)

function traceVerdict(
  law: string,
  history: IdentityHistory,
  trace: ReadonlyArray<Observation>,
  expected: IdentityExpected,
  comparing: boolean,
): Verdict | undefined {
  const owed = owedCheckpoints(history, expected, comparing)
  for (const { checkpoint } of trace)
    if (!owed.has(checkpoint))
      return violation(
        checkpoint,
        `the driver recorded a checkpoint the model does not owe`,
        law,
      )
  for (const checkpoint of owed.keys())
    if (!trace.some((entry) => entry.checkpoint === checkpoint))
      return violation(
        checkpoint,
        `the driver recorded no "${checkpoint}"`,
        law,
      )
  return undefined
}

function eachStep(
  expected: IdentityExpected,
  trace: ReadonlyArray<Observation>,
): Array<{ checkpoint: string; expectation: StepExpectation; seen: Seen }> {
  const seenAt = new Map(trace.map((entry) => [entry.checkpoint, entry.value]))
  return [
    ...expected.steps.map((expectation, index) => ({
      checkpoint: `step ${index}`,
      expectation,
    })),
    { checkpoint: `fresh`, expectation: expected.fresh },
  ].map((entry) => ({ ...entry, seen: seenAt.get(entry.checkpoint) as Seen }))
}

function rejectedAsAllowed(
  checkpoint: string,
  seen: Seen,
  allowed: ReadonlyArray<Rejection>,
  law: IdentityLaw,
): Verdict | undefined {
  if (seen.outcome !== `rejected`)
    return violation(
      checkpoint,
      `the binding accepted an input it must reject with ${allowed.map(({ name }) => name).join(` or `)}`,
      law,
    )
  const match = allowed.find(({ name }) => name === seen.name)
  if (!match)
    return violation(
      checkpoint,
      `the binding rejected with ${seen.name}: ${seen.message}`,
      law,
      { actual: seen.name, expected: allowed.map(({ name }) => name) },
    )
  if (match.message && !seen.message.startsWith(match.message))
    return violation(
      checkpoint,
      `the ${seen.name} says "${seen.message}"`,
      law,
      { actual: seen.message, expected: match.message },
    )
  return undefined
}

const checks: Record<
  IdentityLaw,
  (
    driver: LiveQueryDriver,
  ) => (
    history: IdentityHistory,
    trace: ReadonlyArray<Observation>,
    expected: IdentityExpected,
  ) => Verdict
> = {
  'current input rows': (driver) => (history, trace, expected) => {
    const law = `current input rows`
    const wrongTrace = traceVerdict(
      law,
      history,
      trace,
      expected,
      driver.comparesQueryIdentity,
    )
    if (wrongTrace) return wrongTrace
    for (const { checkpoint, expectation, seen } of eachStep(expected, trace)) {
      const { owed } = expectation
      if (owed.kind === `rejected`) continue
      if (seen.outcome !== `result`)
        return violation(
          checkpoint,
          `the binding rejected an input it must accept: ${seen.name}: ${seen.message}`,
          law,
        )
      if (owed.kind === `disabled`) {
        const absent = driver.disabledRepresentation === `absent`
        const wrong = differs(
          checkpoint,
          law,
          {
            status: seen.status,
            isEnabled: seen.isEnabled,
            isReady: seen.isReady,
            isLoadingError: seen.isLoadingError,
            healthDefined: seen.healthDefined,
            data: seen.data,
            state: seen.state,
          },
          {
            status: `disabled`,
            isEnabled: false,
            isReady: true,
            isLoadingError: false,
            healthDefined: false,
            data: absent ? `absent` : [],
            state: absent ? `absent` : [],
          },
          `a disabled step does not show the adapter's disabled result`,
        )
        if (wrong) return wrong
        continue
      }
      const rows = sorted(owed.rows)
      const wrong =
        differs(
          checkpoint,
          law,
          seen.data,
          rows,
          `the selected rows differ from the current input's rows`,
        ) ??
        // A single-source projection keys each row by its source id, so its
        // entries compare as key-row pairs; a join's or a group's synthetic
        // keys are outside this law, so only their rows compare.
        (owed.keyedById
          ? differs(
              checkpoint,
              law,
              seen.state,
              rows.map((row) => ({ key: row.id, value: row })).sort(byContent),
              `the keyed state's entries differ from the current input's rows by id`,
            )
          : differs(
              checkpoint,
              law,
              Array.isArray(seen.state)
                ? sorted(seen.state.map(({ value }) => value))
                : seen.state,
              rows,
              `the keyed state's rows differ from the current input's rows`,
            ))
      if (wrong) return wrong
    }
    return pass
  },

  'identity rejection': (driver) => (history, trace, expected) => {
    const law = `identity rejection`
    const wrongTrace = traceVerdict(
      law,
      history,
      trace,
      expected,
      driver.comparesQueryIdentity,
    )
    if (wrongTrace) return wrongTrace
    for (const { checkpoint, expectation, seen } of eachStep(expected, trace)) {
      if (expectation.identity === `accept` && seen.outcome === `rejected`)
        return violation(
          checkpoint,
          `the binding rejected with ${seen.name}: ${seen.message}`,
          law,
        )
      if (
        expectation.identity === `reject` &&
        expectation.owed.kind === `rejected`
      ) {
        const wrong = rejectedAsAllowed(
          checkpoint,
          seen,
          expectation.owed.allowed,
          law,
        )
        if (wrong) return wrong
      }
    }
    return pass
  },

  'compile rejection': (driver) => (history, trace, expected) => {
    const law = `compile rejection`
    const wrongTrace = traceVerdict(
      law,
      history,
      trace,
      expected,
      driver.comparesQueryIdentity,
    )
    if (wrongTrace) return wrongTrace
    for (const { checkpoint, expectation, seen } of eachStep(expected, trace))
      if (expectation.compile && expectation.owed.kind === `rejected`) {
        const wrong = rejectedAsAllowed(
          checkpoint,
          seen,
          expectation.owed.allowed,
          law,
        )
        if (wrong) return wrong
      }
    return pass
  },

  'no rows after rejection': (driver) => (history, trace, expected) => {
    const law = `no rows after rejection`
    const wrongTrace = traceVerdict(
      law,
      history,
      trace,
      expected,
      driver.comparesQueryIdentity,
    )
    if (wrongTrace) return wrongTrace
    for (const { checkpoint, seen } of eachStep(expected, trace)) {
      if (seen.outcome !== `rejected` || seen.reads === `no handle`) continue
      const shown = seen.reads.find(
        (read) => read !== `threw` && (read.rows > 0 || read.state !== 0),
      )
      if (shown)
        return violation(
          checkpoint,
          `a read after the rejection holds rows`,
          law,
          { actual: seen.reads, expected: `each read throws or holds none` },
        )
    }
    return pass
  },

  'swap publications': (driver) => (history, trace, expected) => {
    const law = `swap publications`
    const wrongTrace = traceVerdict(
      law,
      history,
      trace,
      expected,
      driver.comparesQueryIdentity,
    )
    if (wrongTrace) return wrongTrace
    const seenAt = new Map(
      trace.map((entry) => [entry.checkpoint, entry.value]),
    )
    for (const [index, expectation] of expected.steps.entries()) {
      if (!expectation.publications || expectation.owed.kind !== `rows`)
        continue
      const checkpoint = `step ${index} publications`
      const { data: values, state: states } = seenAt.get(
        checkpoint,
      ) as Published
      const rows = sorted(expectation.owed.rows)
      const allowed = new Set(rows.map(canon))
      // A single-source map keys each row by its source id, so its entries
      // compare as key-row pairs; synthetic keys compare by row only.
      const { keyedById } = expectation.owed
      const entries = rows
        .map((row) => ({ key: row.id, value: row }))
        .sort(byContent)
      const allowedEntries = new Set(entries.map(canon))
      const admits = (entry: { key: unknown; value: SelectedRow }) =>
        keyedById
          ? allowedEntries.has(canon(entry))
          : allowed.has(canon(entry.value))
      if (values.length === 0)
        return violation(checkpoint, `the binding published nothing`, law)
      for (const value of values) {
        if (value === `absent`) continue
        if (value === `other`)
          return violation(checkpoint, `a published value is not a list`, law)
        const foreign = value.filter((row) => !allowed.has(canon(row)))
        if (foreign.length > 0)
          return violation(
            checkpoint,
            `a published value holds rows the current input does not`,
            law,
            { actual: value, expected: rows },
          )
      }
      const staleState = states.find(
        (state) => state !== null && !state.every(admits),
      )
      if (staleState)
        return violation(
          checkpoint,
          `a published keyed state holds rows the current input does not`,
          law,
          { actual: staleState, expected: rows },
        )
      const wrong =
        differs(
          checkpoint,
          law,
          values.at(-1),
          rows,
          `the last published value does not hold the current rows`,
        ) ??
        differs(
          checkpoint,
          law,
          keyedById
            ? states.at(-1)
            : states
                .at(-1)
                ?.map(({ value }) => value)
                .sort(byContent),
          keyedById ? entries : rows,
          `the last published keyed state does not hold the current rows`,
        )
      if (wrong) return wrong
    }
    return pass
  },
}

// ---------------------------------------------------------------------------
// Definition and registration
// ---------------------------------------------------------------------------

const rowsStep = (
  source: Pick,
  minAgeValue = 0,
  key: Key = `none`,
  filter: `structured` | `functional` = `structured`,
): Step => ({ kind: `rows`, source, filter, minAge: minAgeValue, key })
const DISABLED: Step = { kind: `disabled` }

type Constructed = {
  name: string
  /** States entered under each identity policy; absent where illegal. */
  enters: { comparing?: Array<IdentityState>; reactive?: Array<IdentityState> }
  build: (generated: IdentityHistory) => IdentityHistory
}

// Each builder keeps the generated history's fresh source, and sets the
// steps the state needs. A constant step is one the grammar generates.
const controllable =
  (...steps: Array<Step>) =>
  (generated: IdentityHistory): IdentityHistory => ({
    mount: `controllable`,
    steps,
    fresh: generated.fresh,
  })
const keyedControllable =
  (...steps: Array<Step>) =>
  (generated: IdentityHistory): IdentityHistory => ({
    mount: `keyed`,
    steps,
    fresh: generated.fresh,
  })
const single =
  (mount: `callback` | `config`, step: Step) =>
  (generated: IdentityHistory): IdentityHistory => ({
    mount,
    steps: [step],
    fresh: generated.fresh,
  })

const CONSTRUCTED: ReadonlyArray<Constructed> = [
  {
    name: `a swap after an intervening query`,
    enters: {
      comparing: [
        STATES.swapAfterQuery,
        STATES.fresh,
        STATES.readsAfterRejection,
      ],
      reactive: [
        STATES.swapAfterQuery,
        STATES.freshRead,
        STATES.initialRows,
        STATES.swappedRows,
      ],
    },
    build: (generated) => ({
      ...controllable(rowsStep(`A`), rowsStep(`C`), rowsStep(`B`))(generated),
      fresh: `B`,
    }),
  },
  {
    name: `a swap after a disabled step`,
    enters: {
      comparing: [STATES.swapAfterDisabled, STATES.readsAfterRejection],
      reactive: [STATES.swapAfterDisabled, STATES.swappedRows],
    },
    build: controllable(rowsStep(`A`), DISABLED, rowsStep(`B`)),
  },
  {
    name: `a revisit after an intervening query`,
    enters: {
      comparing: [STATES.revisit],
      reactive: [STATES.revisit, STATES.initialRows],
    },
    build: controllable(rowsStep(`A`), rowsStep(`C`), rowsStep(`A`)),
  },
  {
    name: `a narrower recompile, then an unhashable one`,
    enters: {
      comparing: [
        STATES.narrower,
        STATES.unhashableAtRecompile,
        STATES.readsAfterRejection,
      ],
      reactive: [STATES.narrower, STATES.unhashableAtRecompile],
    },
    build: controllable(
      rowsStep(`A`, 10),
      rowsStep(`A`, 32),
      rowsStep(`A`, 26, `none`, `functional`),
    ),
  },
  {
    name: `an unhashable filter changes its threshold`,
    enters: {
      reactive: [
        STATES.unhashableAtMount,
        STATES.unhashableAtRecompile,
        STATES.functionalThreshold,
      ],
    },
    build: controllable(
      rowsStep(`A`, 26, `none`, `functional`),
      rowsStep(`A`, 32, `none`, `functional`),
    ),
  },
  {
    name: `an unhashable config`,
    enters: {
      comparing: [STATES.config, STATES.unhashableAtMount],
      reactive: [STATES.config, STATES.unhashableAtMount],
    },
    build: single(`config`, rowsStep(`A`, 26, `none`, `functional`)),
  },
  {
    name: `an unhashable callback`,
    enters: {
      comparing: [
        STATES.callback,
        STATES.unhashableAtMount,
        STATES.unhashableCallback,
      ],
      reactive: [
        STATES.callback,
        STATES.unhashableAtMount,
        STATES.unhashableCallback,
      ],
    },
    build: single(`callback`, rowsStep(`A`, 26, `none`, `functional`)),
  },
  {
    name: `an unhashable config with an empty key`,
    enters: {
      comparing: [STATES.config, STATES.unhashableAtMount, STATES.emptyKey],
      reactive: [STATES.config, STATES.unhashableAtMount, STATES.emptyKey],
    },
    build: single(`config`, rowsStep(`A`, 26, `empty`, `functional`)),
  },
  {
    name: `an unhashable config with its own key`,
    enters: {
      comparing: [
        STATES.config,
        STATES.unhashableAtMount,
        STATES.unhashableOwnKey,
      ],
    },
    build: single(`config`, rowsStep(`A`, 26, `own`, `functional`)),
  },
  {
    name: `two same-ID objects in one query`,
    enters: {
      comparing: [STATES.callback, STATES.sameQuery],
      reactive: [STATES.callback, STATES.sameQuery],
    },
    build: single(`callback`, { kind: `both`, minAge: 0, key: `none` }),
  },
  {
    name: `a re-render that drops groupKeys()`,
    enters: {
      comparing: [
        STATES.groupingSwitch,
        STATES.compileAfterRows,
        STATES.readsAfterRejection,
      ],
      reactive: [
        STATES.groupingSwitch,
        STATES.compileAfterRows,
        STATES.readsAfterRejection,
      ],
    },
    build: controllable(
      { kind: `grouped`, source: `A`, groupKeys: true, minAge: 0, key: `none` },
      {
        kind: `grouped`,
        source: `A`,
        groupKeys: false,
        minAge: 0,
        key: `none`,
      },
    ),
  },
  {
    name: `a re-render that mixes a field with an aggregate`,
    enters: {
      comparing: [STATES.compileAfterRows, STATES.readsAfterRejection],
      reactive: [STATES.compileAfterRows, STATES.readsAfterRejection],
    },
    build: controllable(rowsStep(`A`), {
      kind: `mixed`,
      source: `A`,
      minAge: 0,
      key: `none`,
    }),
  },
  {
    name: `a mount that mixes a field with an aggregate`,
    enters: {
      comparing: [STATES.callback, STATES.compileAtMount],
      reactive: [STATES.callback, STATES.compileAtMount],
    },
    build: single(`callback`, {
      kind: `mixed`,
      source: `A`,
      minAge: 0,
      key: `none`,
    }),
  },
  {
    name: `a claim that crosses a keyed step`,
    enters: {
      comparing: [
        STATES.keyedAfterClaim,
        STATES.claimCrossesKeyed,
        STATES.swapAfterQuery,
        STATES.readsAfterRejection,
      ],
    },
    build: keyedControllable(
      rowsStep(`A`),
      rowsStep(`B`, 0, `own`),
      rowsStep(`B`),
    ),
  },
]

// The claim grammar the shared suite enumerated: a plain controllable binding
// on A or C, then two of A, B, C and disabled (32 histories). A comparing
// binding also replays, through its keyed controllable form, a binding on A, C
// or a keyed A that takes two of A, B, C, disabled, keyed A and keyed B (108
// histories, keyless ones included, as the suite ran them). Every law judges
// them as fixed histories.
function claimGrammar(
  comparing: boolean,
): Array<{ name: string; history: IdentityHistory }> {
  type Token = `A` | `B` | `C` | `D` | `AK` | `BK`
  const stepOf = (token: Token): Step =>
    token === `D`
      ? DISABLED
      : token === `AK`
        ? rowsStep(`A`, 0, `own`)
        : token === `BK`
          ? rowsStep(`B`, 0, `own`)
          : rowsStep(token)
  const grammar = (
    mount: `controllable` | `keyed`,
    firsts: Array<Token>,
    nexts: Array<Token>,
  ) =>
    firsts.flatMap((first) =>
      nexts.flatMap((second) =>
        nexts.map((third) => ({
          name: `claims ${mount} ${first} ${second} ${third}`,
          history: {
            mount,
            steps: [first, second, third].map(stepOf),
            fresh: `B` as const,
          },
        })),
      ),
    )
  return [
    ...grammar(`controllable`, [`A`, `C`], [`A`, `B`, `C`, `D`]),
    ...(comparing
      ? grammar(`keyed`, [`A`, `C`, `AK`], [`A`, `B`, `C`, `D`, `AK`, `BK`])
      : []),
  ]
}

const LAWS: Record<IdentityLaw, string> = {
  'current input rows': `For every accepted input, after it settles, the binding's data and keyed state hold exactly the current input's rows over the source objects it names, and a disabled input shows the adapter's disabled result; recompiling to a narrower filter drops the old keys.`,
  'identity rejection': `A binding that compares query identity rejects a query without a stable IR identity unless a nonempty queryKey names it, and rejects a different object under a Collection ID it claimed in an earlier step or in the same query, while revisits, keyed steps and a new binding are accepted; a reactive binding rejects neither.`,
  'compile rejection': `Every binding rejects an input that fails to compile with the compiler's error: groupBy() without an aggregate and without groupKeys(), or a select that mixes a field with an aggregate.`,
  'no rows after rejection': `After a binding rejects an input, each of two later reads throws or holds no rows.`,
  'swap publications': `After a reactive binding mounts an input, or reads a new object under a Collection ID it already read, every value it publishes holds only the current input's rows or none, and the last holds them.`,
}
const AUTHORITY = `packages/db/tests/conformance/contract.ts: the query-identity law (1.0, maintainer decisions 2026-10-22 and 2026-10-23) and its rejection paragraph`
const LIMITS = `One binding per history over three source objects with fixed rows and no source writes; a rejected binding takes no further input. A step that breaks two rejection rules at once may reject with either error, since the contract does not order the checks. Window moves, retention of an unchanged explicit key, Suspense and DbClient preloads stay with other owners.`

// Wrong answers each law must reject, each bound to the constructed history
// whose checkpoint it corrupts.
const at =
  (checkpoint: string, change: (value: any) => unknown) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.some((entry) => entry.checkpoint === checkpoint)
      ? trace.map((entry) =>
          entry.checkpoint === checkpoint
            ? { ...entry, value: change(entry.value) }
            : entry,
        )
      : undefined
const STALE_ROW = { id: `1`, name: `John Doe` }
type IdentityCalibration = {
  name: string
  law: string
  history: { constructed: string }
  corrupt: (
    trace: ReadonlyArray<Observation>,
  ) => ReadonlyArray<Observation> | undefined
}
const accepted = (rows: Array<SelectedRow>): Seen => ({
  outcome: `result`,
  built: null,
  builds: 0,
  status: `ready`,
  isEnabled: true,
  isReady: true,
  isLoadingError: false,
  healthDefined: true,
  data: rows,
  state: rows.map((row) => ({ key: row.id, value: row })),
})

function calibrationsFor(law: IdentityLaw, comparing: boolean) {
  switch (law) {
    case `current input rows`:
      return [
        {
          name: `a narrower recompile keeps a dropped key`,
          law,
          history: {
            constructed: `a narrower recompile, then an unhashable one`,
          },
          corrupt: at(`step 1`, (seen: Seen) =>
            seen.outcome === `result` && Array.isArray(seen.state)
              ? {
                  ...seen,
                  state: sorted([
                    ...seen.state.map(({ value }) => value),
                    STALE_ROW,
                  ]).map((value) => ({ key: value.id, value })),
                }
              : seen,
          ),
        },
      ]
    case `identity rejection`:
      return comparing
        ? [
            {
              name: `a comparing binding accepts a swap after a disabled step`,
              law,
              history: { constructed: `a swap after a disabled step` },
              corrupt: at(`step 2`, () => accepted(rowsOf(rowsStep(`B`)))),
            },
          ]
        : [
            {
              name: `a reactive binding rejects an unhashable recompile`,
              law,
              history: {
                constructed: `a narrower recompile, then an unhashable one`,
              },
              corrupt: at(`step 2`, () => ({
                outcome: `rejected`,
                name: `UnhashableQueryIRError`,
                message: ``,
                reads: [`threw`, `threw`],
              })),
            },
          ]
    case `compile rejection`:
      return [
        {
          name: `a re-render that drops groupKeys() keeps the grouped rows`,
          law,
          history: { constructed: `a re-render that drops groupKeys()` },
          corrupt: at(`step 1`, () => accepted([{ id: `a` }, { id: `b` }])),
        },
      ]
    case `no rows after rejection`:
      return [
        {
          name: `a second read after a rejection serves the previous rows`,
          law,
          history: {
            constructed: `a re-render that mixes a field with an aggregate`,
          },
          corrupt: at(`step 1`, (seen: Seen) =>
            seen.outcome === `rejected`
              ? { ...seen, reads: [`threw`, { rows: 3, state: 3 }] }
              : seen,
          ),
        },
      ]
    case `swap publications`:
      return [
        {
          name: `a swap publishes the old source's rows first`,
          law,
          history: { constructed: `a swap after an intervening query` },
          corrupt: at(`step 2 publications`, (seen: Published) => ({
            ...seen,
            data: [rowsOf(rowsStep(`A`)), ...seen.data],
          })),
        },
        {
          name: `a swap's keyed state keeps an old source row for a turn`,
          law,
          history: { constructed: `a swap after an intervening query` },
          corrupt: at(`step 2 publications`, (seen: Published) => ({
            ...seen,
            state: [
              [STALE_ROW, ...rowsOf(rowsStep(`B`))]
                .map((row) => ({ key: row.id, value: row }))
                .sort(byContent),
              ...seen.state,
            ],
          })),
        },
      ]
  }
}

/**
 * A client-backed registration overrides only its controllable mounts. This
 * routes its `mount` and `mountConfig` through them too, so a callback or
 * config input also reaches the hook through the client.
 */
export function throughClient(driver: LiveQueryDriver): LiveQueryDriver {
  const keyed = driver.mountKeyedControllable
  if (!keyed) throw new Error(`a client-backed driver mounts keyed inputs`)
  return {
    ...driver,
    mount: (build) => driver.mountControllable((q) => build(q), undefined),
    mountConfig: (build, options) => {
      const { queryKey, ...rest } = options ?? {}
      if (Object.keys(rest).length > 0)
        throw new Error(`the client-backed config mount takes only queryKey`)
      return keyed(
        (q) => build(q),
        () => queryKey,
        undefined,
      )
    },
  }
}

/**
 * The dependency law: the rows law, and for every accepted step the query
 * callback built that step's input. Rows alone cannot tell a recompile from
 * a skipped one when the new input has the same rows.
 */
function dependencyRecompile(driver: LiveQueryDriver) {
  const rows = checks[`current input rows`](driver)
  return (
    history: IdentityHistory,
    trace: ReadonlyArray<Observation>,
    expected: IdentityExpected,
  ): Verdict => {
    const wrong = rows(history, trace, expected)
    if (wrong.kind !== `pass`) return wrong
    const inputs = [
      ...history.steps.slice(0, expected.steps.length),
      FRESH(history.fresh),
    ]
    const checkpoints = [
      ...expected.steps.map((_, index) => `step ${index}`),
      `fresh`,
    ]
    const seenAt = new Map(
      trace.map((entry) => [entry.checkpoint, entry.value]),
    )
    for (const [index, checkpoint] of checkpoints.entries()) {
      const seen = seenAt.get(checkpoint) as Seen | undefined
      if (seen?.outcome !== `result`) continue
      const wanted = JSON.stringify(inputs[index])
      if (seen.built !== wanted)
        return violation(
          checkpoint,
          `the query callback did not build the current input`,
          `current input rows`,
          { actual: seen.built, expected: wanted },
        )
      // A step that passes another object changes the list, so the callback
      // must run again, even when the new input's content equals the old.
      // The same object again is no change.
      const before =
        index > 0 &&
        checkpoint !== `fresh` &&
        history.steps[index] !== history.steps[index - 1]
          ? (seenAt.get(checkpoints[index - 1]!) as Seen | undefined)
          : undefined
      if (before?.outcome === `result` && seen.builds <= before.builds)
        return violation(
          checkpoint,
          `the query callback did not run after the dependency changed`,
          `current input rows`,
          { actual: seen.builds, expected: `more than ${before.builds}` },
        )
    }
    return pass
  }
}
const dependencyCalibrations = [
  ...calibrationsFor(`current input rows`, false),
  {
    name: `a dependency change leaves the previous input built`,
    law: `current input rows`,
    history: { constructed: `a narrower recompile, then an unhashable one` },
    corrupt: at(`step 1`, (seen: Seen) =>
      seen.outcome === `result`
        ? { ...seen, built: JSON.stringify(rowsStep(`A`, 10)) }
        : seen,
    ),
  },
  {
    name: `a dependency change does not run the callback again`,
    law: `current input rows`,
    history: { constructed: `a narrower recompile, then an unhashable one` },
    corrupt: (trace: ReadonlyArray<Observation>) => {
      const first = trace.find((entry) => entry.checkpoint === `step 0`)
      return at(`step 1`, (seen: Seen) =>
        seen.outcome === `result` && first
          ? { ...seen, builds: (first.value as { builds: number }).builds }
          : seen,
      )(trace)
    },
  },
]

// A driver whose parameter changes reach the hook only through its
// dependency list registers one law: the rows law, stated for that list.
const DEPENDENCY_LAW = `For every binding given a dependency list, a change to a listed dependency recompiles the query: after it settles, the binding's data and keyed state hold exactly the rows of the query its callback builds now.`
const DEPENDENCY_AUTHORITY = `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: a changing dependency recompiles the query; the deps parameter's documentation ("reactive dependencies that trigger query re-execution when changed")`

export function registerQueryIdentityOracle(
  driver: LiveQueryDriver,
  {
    owns,
    changes = `tracked`,
  }: {
    // The framework hook this driver mounts.
    owns: ReadonlyArray<string>
    // `dependency list`: the driver's query callback reads its parameter
    // untracked, and only the hook's dependency list carries a change.
    changes?: `tracked` | `dependency list`
  },
): void {
  const comparing = driver.comparesQueryIdentity
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  const policy = comparing ? `comparing` : `reactive`
  const constructed = CONSTRUCTED.filter(
    (history) => history.enters[policy] !== undefined,
  ).map((history) => ({
    name: history.name,
    enters: history.enters[policy]!,
    build: history.build,
  }))
  const states = Object.values(STATES).filter((state) =>
    comparing
      ? !REACTIVE_ONLY.includes(state)
      : !COMPARING_ONLY.includes(state),
  )
  const histories = {
    arbitrary: identityHistory(comparing),
    states,
    runs: 20,
    fixedSeeds: [2541],
    constructed,
  }
  const register = (
    slug: string,
    law: { statement: string; authority: string },
    check: ReturnType<(typeof checks)[IdentityLaw]>,
    calibrations: ReadonlyArray<IdentityCalibration>,
  ) =>
    oracleProperty({
      id: `framework.${id}.query-identity.${slug}`,
      owns,
      law: { ...law, limits: LIMITS },
      // Every law also judges the suite's enumerated claim grammar.
      histories: { ...histories, fixed: claimGrammar(comparing) },
      model: identityModel(comparing),
      reached: (_history, _trace, expected) =>
        [...expected.reached].filter((state) => states.includes(state)),
      driver: identityDriver(driver),
      check,
      calibrations,
      timeout: oracleRuns(120_000),
    })
  const slugOf = (law: IdentityLaw) => law.replace(/\W+/g, `-`)
  if (changes === `dependency list`) {
    // Here the rows law is the dependency law; the rejection laws still
    // apply to an input that only the list brought.
    register(
      `dependency-recompile`,
      { statement: DEPENDENCY_LAW, authority: DEPENDENCY_AUTHORITY },
      dependencyRecompile(driver),
      dependencyCalibrations,
    )
    for (const law of [`compile rejection`, `no rows after rejection`] as const)
      register(
        slugOf(law),
        { statement: LAWS[law], authority: AUTHORITY },
        checks[law](driver),
        calibrationsFor(law, comparing),
      )
    return
  }
  for (const law of Object.keys(LAWS) as Array<IdentityLaw>)
    // A comparing binding owes no publication law: it rejects the swap.
    if (!comparing || law !== `swap publications`)
      register(
        slugOf(law),
        { statement: LAWS[law], authority: AUTHORITY },
        checks[law](driver),
        calibrationsFor(law, comparing),
      )
}

// Owns no production entry in packages/db: this module checks the public
// observations that each framework driver passes it, so each framework's
// conformance oracle file passes the hook it judges as `owns`.
