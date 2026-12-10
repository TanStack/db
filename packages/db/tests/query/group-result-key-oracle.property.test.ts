/**
 * # Does every group keep a key of the Collection's key type?
 *
 * Law and source: a Collection's keys are strings or numbers (the `TKey`
 * constraint of every Collection type, and the `InvalidKeyError` that
 * optimistic mutations throw for any other key). A grouped live-query
 * Collection publishes one row per group, so each group needs its own key of
 * that type, whatever its group value is. Grouping by a nullable field is a
 * valid query, so a `null` or `undefined` group value must still produce a
 * string or number key. Maintainer decision (2026-10-27): the grouped key
 * matches the declared key type, rather than the type widening to nullish
 * keys. The guide does not fix the key's format, so the law fixes only its
 * type, uniqueness, and stability:
 *
 * - every published key is a string or a number;
 * - ordinary string and number group values keep their primitive keys;
 * - two groups never share a key, including a group value and a string that
 *   prints like it (`null` and `"null"`, `true` and `"true"`) or a string in
 *   the namespace TanStack DB reserves for its own encodings;
 * - a group that still exists after a change keeps its key, so the change
 *   publishes as an update of the same row.
 *
 * Model: `expectedGroups` partitions the rows that the plan leaves after each
 * step by an independent rule. Group values are equal when they have the same
 * type and the same value, with `NaN` equal to `NaN`. It does not import the
 * compiler, its value identity, or its key encoding.
 *
 * History grammar: rows draw group values from strings, numbers, `NaN`,
 * `null`, `undefined`, booleans, a bigint, strings that print like those
 * values, and strings in the reserved `\u0000tanstack-db:` namespace. Each
 * history then applies up to four synced changes: move a row to another group
 * value, delete a row, or insert a row. `resolve` turns a move or delete, which
 * names a row by index, into the concrete row id, so the model and driver read
 * the same plan.
 *
 * Constructed histories: each required state has one builder that splices its
 * steps at the front of a generated history. The steps after them stay
 * random, so the campaign also explores what follows each state. A builder that
 * omits its steps leaves its state unentered, and the framework rejects it.
 *
 * Production driver: a `mockSyncCollectionOptions` Collection and a public
 * `createLiveQueryCollection` that groups by the field and counts each group.
 * It observes the published rows and the Collection's size after preload and
 * after each synced change.
 *
 * Reach: the recorder labels the states present in its published snapshots.
 * The comparison rejects a different group set and requires each construction's
 * promised state in that same trace.
 *
 * Refinement check: after preload and after each synced change, the published
 * (group value, count) pairs equal the model's, every key is a string or a
 * number, the distinct key count equals the row count, and each group present
 * at the previous checkpoint has the same key.
 *
 * The additional history below publishes a reference group beside a string
 * whose value is that group's previously published key. A later commit adds
 * a second reference with a distinct marker. A compound-key receiver adds a
 * constant grouping term. Dates, -0, and equal-shaped reference groups are
 * outside this comparison. The source supplies a real live-query Collection.
 */
import fc from 'fast-check'
import { vi } from 'vitest'
import {
  Query,
  count,
  createLiveQueryCollection,
  eq,
  groupKeys,
  include,
} from '../../src/query/index.js'
import { createCollection } from '../../src/collection/index.js'
import { differs, oracleProperty, pass, violation } from '../oracle-property.js'
import {
  asProductionError,
  errorViolation,
  isErrorObservation,
} from '../oracle-error-observation.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import type { Observation, Verdict } from '../oracle-property.js'

type Row = { id: number; g: unknown }
type Change =
  | { kind: `move`; index: number; g: unknown }
  | { kind: `delete`; index: number }
  | { kind: `insert`; g: unknown }
type History = { rows: Array<unknown>; changes: Array<Change> }

// Concrete actions: a row id and its value, so no index needs resolving.
type Step =
  { kind: `skip` } | { kind: `insert` | `update` | `delete`; row: Row }
type Plan = {
  initial: Array<Row>
  steps: Array<Step>
  requiredState?: GroupKeyState
}

// Values that a key encoding by `String(value)` cannot tell apart, values
// outside the key type, and strings in the reserved namespace that a naive
// encoding of those values could produce.
const groupDomain: ReadonlyArray<unknown> = [
  `a`,
  1,
  2,
  `1`,
  Number.NaN,
  null,
  undefined,
  true,
  false,
  10n,
  `null`,
  `undefined`,
  `true`,
  `10`,
  `\u0000tanstack-db:object:null`,
  `\u0000tanstack-db:boolean:true`,
]

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

// Two group values are equal when their type and value are equal.
function describeGroup(value: unknown): string {
  return `${typeof value}:${typeof value === `number` && Number.isNaN(value) ? `NaN` : String(value)}`
}

// The (group, count) pairs the query must publish, sorted by group.
function groupsOf(rows: ReadonlyMap<number, Row>): Array<[string, number]> {
  const groups = new Map<string, number>()
  for (const row of rows.values()) {
    const group = describeGroup(row.g)
    groups.set(group, (groups.get(group) ?? 0) + 1)
  }
  return [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

// The expected groups after preload (index 0) and after each step (index i+1).
function expectedGroups(plan: Plan): Array<Array<[string, number]>> {
  const rows = new Map(plan.initial.map((row) => [row.id, { ...row }]))
  const expected = [groupsOf(rows)]
  for (const step of plan.steps) {
    if (step.kind === `insert` || step.kind === `update`)
      rows.set(step.row.id, { ...step.row })
    else if (step.kind === `delete`) rows.delete(step.row.id)
    expected.push(groupsOf(rows))
  }
  return expected
}

// ---------------------------------------------------------------------------
// History grammar and resolution
// ---------------------------------------------------------------------------

const groupValue = fc.constantFrom(...groupDomain)
const requiredGroupKeyState = new WeakMap<History, GroupKeyState>()

function isUnencodedPrimitiveKey(value: unknown): value is string | number {
  return (
    typeof value === `number` ||
    (typeof value === `string` && !value.startsWith(`\u0000tanstack-db:`))
  )
}

const historyArbitrary: fc.Arbitrary<History> = fc.record({
  rows: fc.array(groupValue, { minLength: 1, maxLength: 6 }),
  changes: fc.array(
    fc.oneof(
      fc.record({
        kind: fc.constant(`move` as const),
        index: fc.nat({ max: 7 }),
        g: groupValue,
      }),
      fc.record({
        kind: fc.constant(`delete` as const),
        index: fc.nat({ max: 7 }),
      }),
      fc.record({ kind: fc.constant(`insert` as const), g: groupValue }),
    ),
    { maxLength: 4 },
  ),
})

// Index-named moves and deletes become row ids. A change with no rows left is
// a skip: it still takes a checkpoint, as the synced change would.
function resolve(history: History): Plan {
  let nextId = 0
  const initial = history.rows.map((g) => ({ id: nextId++, g }))
  const current = initial.map((row) => ({ ...row }))
  const steps: Array<Step> = []
  for (const change of history.changes) {
    if (change.kind === `insert`) {
      const row = { id: nextId++, g: change.g }
      current.push(row)
      steps.push({ kind: `insert`, row: { ...row } })
    } else if (current.length === 0) {
      steps.push({ kind: `skip` })
    } else {
      const index = change.index % current.length
      const target = current[index]!
      if (change.kind === `delete`) {
        current.splice(index, 1)
        steps.push({ kind: `delete`, row: { ...target } })
      } else {
        target.g = change.g
        steps.push({ kind: `update`, row: { ...target } })
      }
    }
  }
  return {
    initial,
    steps,
    requiredState: requiredGroupKeyState.get(history),
  }
}

const primitiveKeysPublished = `ordinary string and number keys published`
const reachStates = [
  `nullish-group-published`,
  `lookalike-groups-published`,
  `group-key-kept-across-change`,
  primitiveKeysPublished,
] as const
type GroupKeyState = (typeof reachStates)[number]
const primitiveKeyConstructions = Array.from(
  { length: 5 },
  (_, index) =>
    ({
      name: `ordinary primitive keys/${index}`,
      state: primitiveKeysPublished,
    }) as const,
)
const groupKeyConstructions = [
  { name: `a nullish group is published`, state: `nullish-group-published` },
  {
    name: `a group value is published beside a string that prints like it`,
    state: `lookalike-groups-published`,
  },
  {
    name: `a group survives a synced change`,
    state: `group-key-kept-across-change`,
  },
  ...primitiveKeyConstructions,
] as const

function reachedInSnapshots(
  trace: ReadonlyArray<Observation>,
): Array<GroupKeyState> {
  const states = new Set<GroupKeyState>()
  let previous = new Set<string>()
  for (const { value } of trace) {
    if (isErrorObservation(value)) continue
    const rows = (value as Snapshot).rows
    const names = new Set(rows.map(({ g }) => describeGroup(g)))
    if (names.has(describeGroup(null)) || names.has(describeGroup(undefined)))
      states.add(`nullish-group-published`)
    const printed = new Set(
      [...names]
        .filter((group) => !group.startsWith(`string:`))
        .map((group) => group.slice(group.indexOf(`:`) + 1)),
    )
    if (
      [...names].some(
        (group) => group.startsWith(`string:`) && printed.has(group.slice(7)),
      )
    )
      states.add(`lookalike-groups-published`)
    if ([...names].some((group) => previous.has(group)))
      states.add(`group-key-kept-across-change`)
    previous = names
    const keys = rows
      .filter(({ g, key }) => isUnencodedPrimitiveKey(g) && Object.is(g, key))
      .map(({ key }) => typeof key)
    if (keys.includes(`string`) && keys.includes(`number`))
      states.add(primitiveKeysPublished)
  }
  return [...states]
}

function observedGroupKeyStates(
  trace: ReadonlyArray<Observation>,
): Array<GroupKeyState> {
  return trace
    .filter(({ checkpoint }) => checkpoint === `reach`)
    .map(({ value }) => value as GroupKeyState)
}

// ---------------------------------------------------------------------------
// Production driver and refinement check
// ---------------------------------------------------------------------------

let collectionSerial = 0

type Snapshot = {
  size: number
  rows: Array<{
    keyType: string
    key: unknown
    g: unknown
    n: unknown
  }>
}

// Collection ids carry a per-process serial. The serial is stripped from an
// error message here, so two runs of one history record the same observation.
function normalizedError(error: unknown): Error {
  const original = asProductionError(error)
  const copy = new Error(
    original.message.replace(/(live-query|group-key-source)-\d+/g, `$1`),
    { cause: original.cause },
  )
  copy.name = original.name
  copy.stack = original.stack
  return copy
}

// Each production call is observed at its checkpoint. An error raised by a
// call is the observation of that checkpoint, and it stops the history. Cleanup
// runs outside these catches, so a teardown failure is a setup error.
async function runHistory(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const serial = collectionSerial++
  const source = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `group-key-source-${serial}`,
      getKey: (row) => row.id,
      initialData: plan.initial.map((row) => ({ ...row })),
    }),
  )
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .groupBy(({ row }) => row.g)
      .select(({ row }) => ({ g: row.g, n: count(row.id) })),
  )
  const snapshot = (): Snapshot => ({
    size: live.size,
    rows: [...live.entries()].map(([key, row]) => ({
      keyType: typeof key,
      // A non-string, non-number key is reported by its type, not as data.
      key: typeof key === `string` || typeof key === `number` ? key : null,
      g: (row as { g: unknown }).g,
      n: (row as { n: number }).n,
    })),
  })
  // Returns false when the call raised, after observing the error.
  const observed = async (
    checkpoint: string,
    call: () => Promise<void> | void,
  ): Promise<boolean> => {
    let value: unknown
    try {
      await call()
      value = snapshot()
    } catch (error) {
      observe(checkpoint, normalizedError(error))
      return false
    }
    observe(checkpoint, value)
    return true
  }
  await withOracleCleanup(async () => {
    if (!(await observed(`after preload`, () => live.preload()))) return
    for (const [index, step] of plan.steps.entries()) {
      const written = await observed(
        `after change ${index} (${step.kind})`,
        () => {
          source.utils.begin()
          if (step.kind === `insert`)
            source.utils.write({ type: `insert`, value: { ...step.row } })
          else if (step.kind === `update`)
            source.utils.write({ type: `update`, value: { ...step.row } })
          else if (step.kind === `delete`)
            source.utils.write({ type: `delete`, value: { ...step.row } })
          source.utils.commit()
        },
      )
      if (!written) return
    }
  }, [() => live.cleanup(), () => source.cleanup()])
}

const LAW_KEY_TYPE = `grouped keys are strings or numbers`
const LAW_PRIMITIVE_KEY = `ordinary string and number groups preserve their keys`
const LAW_GROUPS = `each published group has its owed count`
const LAW_DISTINCT = `no two groups share a key, and the key count is the group count`
const LAW_KEPT = `a group that survives a change keeps its key`
const LAW_PUBLISHES = `publishing a valid grouped change raises no error`
const LAW_OBSERVED = `every checkpoint of a history is observed`

// The grouped-key comparison: each observation against the model's groups for
// its checkpoint. An observation that is missing, or an error that stops the
// history, is a violation too.
function judgeGroups(
  observations: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Array<[string, number | undefined]>>,
  preservePrimitiveKeys = false,
): Verdict {
  let previous = new Map<string, unknown>()
  for (const [index, observation] of observations.entries()) {
    const { checkpoint, value } = observation
    if (isErrorObservation(value))
      return errorViolation(checkpoint, LAW_PUBLISHES, value, `no error`)
    const snapshot = value as Snapshot
    for (const row of snapshot.rows) {
      if (row.keyType !== `string` && row.keyType !== `number`)
        return violation(
          checkpoint,
          `a key of type ${row.keyType} is not a string or a number`,
          LAW_KEY_TYPE,
          { actual: row.keyType, expected: `string or number` },
        )
    }
    const published = snapshot.rows
      .map((row) => [describeGroup(row.g), row.n] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const groups = expected[index]!
    const distinctKeys = new Set(snapshot.rows.map((row) => row.key)).size
    const verdict =
      differs(checkpoint, LAW_GROUPS, published, groups) ??
      differs(checkpoint, LAW_DISTINCT, snapshot.size, groups.length) ??
      differs(checkpoint, LAW_DISTINCT, distinctKeys, groups.length)
    if (verdict) return verdict
    const keys = new Map(
      snapshot.rows.map((row) => [describeGroup(row.g), row.key]),
    )
    for (const [group, key] of keys) {
      if (!previous.has(group)) continue
      if (!Object.is(previous.get(group), key))
        return violation(checkpoint, `${group} changed its key`, LAW_KEPT, {
          actual: key,
          expected: previous.get(group),
        })
    }
    if (preservePrimitiveKeys) {
      const encoded = snapshot.rows.find(
        ({ g, key }) => isUnencodedPrimitiveKey(g) && !Object.is(key, g),
      )
      if (encoded)
        return violation(
          checkpoint,
          `The public Collection key differs from the ordinary primitive group value.`,
          LAW_PRIMITIVE_KEY,
          { actual: encoded.key, expected: encoded.g },
        )
    }
    previous = keys
  }
  if (observations.length !== expected.length)
    return violation(
      `end of history`,
      `observed ${observations.length} of ${expected.length} checkpoints`,
      LAW_OBSERVED,
      { actual: observations.length, expected: expected.length },
    )
  return pass
}

// Replaces the value at one observation, or reports that it does not apply.
function replaceValue(
  trace: ReadonlyArray<Observation>,
  index: number,
  value: unknown,
): Array<Observation> {
  return trace.map((observation, at) =>
    at === index ? { checkpoint: observation.checkpoint, value } : observation,
  )
}

function snapshotAt(trace: ReadonlyArray<Observation>, index: number) {
  const entry = trace[index]
  if (!entry || entry.checkpoint === `reach` || isErrorObservation(entry.value))
    return undefined
  return entry.value as Snapshot
}

oracleProperty<History, Array<Array<[string, number]>>, Plan>({
  id: `group-result-key.groups`,
  law: {
    statement: `A grouped live-query Collection publishes one row per group with a string or number key. Ordinary string and number groups preserve their keys. Distinct groups have different keys, including lookalike values and strings in the reserved namespace. A surviving group keeps its key across a synced change.`,
    authority: `Live-query ARCHITECTURE.md, Identity and public group keys. The TKey constraint and the maintainer decision (2026-10-27) require string or number keys rather than nullish keys.`,
    limits: `This primitive campaign covers one grouping term from a controlled source. Dates, -0 and objects remain outside this grammar. Other public group keys may choose their encoding.`,
  },
  owns: [`src/query/live-query-collection.ts#createLiveQueryCollection`],
  histories: {
    arbitrary: historyArbitrary,
    states: reachStates,
    runs: 80,
    fixedSeeds: [92_604_118],
    // Each builder splices the steps that enter its state at the front of a
    // generated history. The rest of the history stays random.
    constructed: [
      {
        name: `a nullish group is published`,
        enters: [`nullish-group-published`],
        build(generated) {
          const input = {
            rows: [null, ...generated.rows.slice(0, 5)],
            changes: generated.changes,
          }
          requiredGroupKeyState.set(input, `nullish-group-published`)
          return input
        },
      },
      {
        name: `a group value is published beside a string that prints like it`,
        enters: [`lookalike-groups-published`],
        build(generated) {
          const input = {
            rows: [null, `null`, ...generated.rows.slice(0, 4)],
            changes: generated.changes,
          }
          requiredGroupKeyState.set(input, `lookalike-groups-published`)
          return input
        },
      },
      {
        name: `a group survives a synced change`,
        enters: [`group-key-kept-across-change`],
        build(generated) {
          const input: History = {
            rows: [`a`, ...generated.rows.slice(0, 5)],
            changes: [
              { kind: `insert`, g: `a` },
              ...generated.changes.slice(0, 3),
            ],
          }
          requiredGroupKeyState.set(input, `group-key-kept-across-change`)
          return input
        },
      },
      ...primitiveKeyConstructions.map(({ name, state }) => ({
        name,
        enters: [state],
        build(generated: History) {
          const history = {
            rows: [`a`, 1, ...generated.rows.slice(0, 4)],
            changes: generated.changes,
          }
          requiredGroupKeyState.set(history, state)
          return history
        },
      })),
    ],
    fixed: [
      {
        name: `keeps lookalike group values apart (fixed history 0)`,
        history: {
          rows: [null, `null`, undefined, `undefined`],
          changes: [{ kind: `move`, index: 0, g: `null` }],
        },
      },
      {
        name: `keeps lookalike group values apart (fixed history 1)`,
        history: {
          rows: [true, `true`, false, 10n, `10`],
          changes: [{ kind: `insert`, g: true }],
        },
      },
      {
        name: `keeps lookalike group values apart (fixed history 2)`,
        history: {
          rows: [null, `\u0000tanstack-db:object:null`, true],
          changes: [
            { kind: `insert`, g: `\u0000tanstack-db:boolean:true` },
            { kind: `delete`, index: 0 },
          ],
        },
      },
    ],
  },
  resolve,
  model: expectedGroups,
  reached: (_plan, trace) => observedGroupKeyStates(trace),
  async driver(plan, observe) {
    const snapshots: Array<Observation> = []
    await runHistory(plan, (checkpoint, value) => {
      snapshots.push({ checkpoint, value })
      observe(checkpoint, value)
    })
    for (const state of reachedInSnapshots(snapshots)) observe(`reach`, state)
  },
  check(plan, trace, expected) {
    const verdict = judgeGroups(
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      expected,
      true,
    )
    if (verdict !== pass) return verdict
    if (
      plan.requiredState &&
      !observedGroupKeyStates(trace).includes(plan.requiredState)
    )
      return violation(
        `reach`,
        `The constructed history did not enter its required group state.`,
        LAW_OBSERVED,
      )
    return pass
  },
  // One wrong answer per verdict branch, plus a dropped checkpoint.
  calibrations: [
    ...groupKeyConstructions.map(({ name, state }) => ({
      name: `${name} rejects missing ${state}`,
      law: LAW_OBSERVED,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          ({ checkpoint, value }) => checkpoint !== `reach` || value !== state,
        ),
    })),
    {
      name: `an ordinary primitive group changes its key spelling`,
      law: LAW_PRIMITIVE_KEY,
      history: { constructed: `ordinary primitive keys/0` },
      corrupt: (trace) => {
        const snapshot = snapshotAt(trace, 0)
        if (snapshot === undefined) return undefined
        const rows = snapshot.rows.map((row) =>
          row.g === `a` ? { ...row, key: `encoded a` } : row,
        )
        return replaceValue(trace, 0, { ...snapshot, rows })
      },
    },
    {
      name: `key of an unsupported type`,
      law: LAW_KEY_TYPE,
      corrupt: (trace) => {
        const index = trace.findIndex(
          (_, at) => (snapshotAt(trace, at)?.rows.length ?? 0) > 0,
        )
        const snapshot = snapshotAt(trace, index)
        if (snapshot === undefined) return undefined
        const rows = snapshot.rows.map((row, at) =>
          at === 0 ? { ...row, keyType: `boolean`, key: null } : row,
        )
        return replaceValue(trace, index, { ...snapshot, rows })
      },
    },
    {
      name: `two groups share a key`,
      law: LAW_DISTINCT,
      corrupt: (trace) => {
        const index = trace.findIndex(
          (_, at) => (snapshotAt(trace, at)?.rows.length ?? 0) > 1,
        )
        const snapshot = snapshotAt(trace, index)
        if (snapshot === undefined) return undefined
        const rows = snapshot.rows.map((row, at) =>
          at === 1 ? { ...row, key: snapshot.rows[0]!.key } : row,
        )
        return replaceValue(trace, index, { ...snapshot, rows })
      },
    },
    {
      name: `a surviving group changes its key`,
      law: LAW_KEPT,
      corrupt: (trace) => {
        for (let index = 1; index < trace.length; index++) {
          const before = snapshotAt(trace, index - 1)
          const after = snapshotAt(trace, index)
          if (before === undefined || after === undefined) continue
          const kept = after.rows.findIndex((row) =>
            before.rows.some(
              (other) => describeGroup(other.g) === describeGroup(row.g),
            ),
          )
          if (kept === -1) continue
          const rows = after.rows.map((row, at) =>
            at === kept ? { ...row, key: `${String(row.key)}~moved` } : row,
          )
          return replaceValue(trace, index, { ...after, rows })
        }
        return undefined
      },
    },
    {
      name: `publication raises an error`,
      law: LAW_PUBLISHES,
      corrupt: (trace) =>
        trace.length === 0
          ? undefined
          : replaceValue(
              trace,
              0,
              new Error(`calibration: publication raised`),
            ),
    },
    {
      name: `last checkpoint dropped`,
      law: LAW_OBSERVED,
      corrupt: (trace) => {
        const publications = trace.filter(
          ({ checkpoint }) => checkpoint !== `reach`,
        )
        const last = publications[publications.length - 1]
        return last === undefined
          ? undefined
          : trace.filter((entry) => entry !== last)
      },
    },
  ],
})

/**
 * Distinct group values remain separate through public Collection publication.
 * A valid string group value can equal a synthetic key already published for a
 * reference group. The grouped Collection must keep both groups whether or not
 * its explicit projection also passes through DISTINCT.
 */
const distinctGroupSelects = [
  `ordinary group`,
  `compound group`,
  `group key`,
  `aggregate`,
  `include facade`,
] as const
type DistinctGroupHistory = {
  select: (typeof distinctGroupSelects)[number]
  id: number
  value: number
}
const distinctGroupLaw = `Grouped Collections preserve different group values and separate public keys when a string group is named after a published reference group key.`
const havingScopeLaw = `A grouped HAVING callback receives a scope without compiler-owned metadata.`
const havingScope = `grouped HAVING callback scope`
const facadePrimitiveKey = `facade primitive group key`
const firstReferenceGroup = `first reference group`
const secondReferenceGroup = `second reference group`
const unexpectedGroup = `group not supplied by the source`
const reusedGroup = `saved public group key`
const secondReferencePublished = `second reference group published`
const reusedKeyConstructions = distinctGroupSelects.flatMap((select) =>
  Array.from({ length: 5 }, (_, index) => ({
    select,
    name: `${select}/${index}`,
  })),
)
const requiredDistinctGroup = new WeakMap<
  DistinctGroupHistory,
  DistinctGroupHistory[`select`]
>()

oracleProperty({
  id: `group-result-key.reused-key`,
  law: {
    statement: distinctGroupLaw,
    authority: `The groupBy and DISTINCT sections in docs/guides/live-queries.md. Live-query ARCHITECTURE.md, Identity, Route-context transport, and Weighted relations and public keys.`,
    limits: `Two opaque reference groups with different selected markers and one string group, from a controlled eager source. The string uses the first reference group's earlier public key. Observes ordinary grouped key discovery and a separate root or include facade at preload and after two source commits. The root receiver also covers a compound group with a constant second grouping term and DISTINCT with and without an aggregate. The facade adds a numeric group and observes its exact key and the grouped HAVING callback scope.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/group-by.ts#processGroupBy`,
  ],
  histories: {
    arbitrary: fc.record({
      // Shrink values within the receiving path that produced the failure.
      select: fc.noShrink(fc.constantFrom(...distinctGroupSelects)),
      id: fc.integer({ min: 1, max: 100 }),
      value: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: [...distinctGroupSelects, secondReferencePublished],
    fixed: distinctGroupSelects.map((select) => ({
      name: `reuses an opaque group key in ${select}`,
      history: { select, id: 1, value: 0 },
    })),
    constructed: reusedKeyConstructions.map(({ select, name }) => ({
      name,
      enters: [select, secondReferencePublished],
      build(sample: DistinctGroupHistory) {
        const history = { ...sample, select }
        requiredDistinctGroup.set(history, select)
        return history
      },
    })),
  },
  resolve(history) {
    return {
      ...history,
      requiredSelect: requiredDistinctGroup.get(history),
    }
  },
  model({ select, id }) {
    // Equality of a reference and a string cannot depend on how a query
    // generates its public key. Model labels for the authored references and
    // reused string keep the partition independent of the key's spelling.
    // The two string inserts share one source commit.
    const phases = expectedGroups(
      resolve({
        rows:
          select === `include facade`
            ? [firstReferenceGroup, id]
            : [firstReferenceGroup],
        changes: [
          { kind: `insert`, g: reusedGroup },
          { kind: `insert`, g: reusedGroup },
          { kind: `insert`, g: secondReferenceGroup },
        ],
      }),
    )
    return [phases[0]!, phases[2]!, phases[3]!].map((groups) =>
      groups.map(([group, groupCount]): [string, number | undefined] => [
        group,
        select === `aggregate` ? groupCount : undefined,
      ]),
    )
  },
  async driver({ select, id, value }, observe) {
    type GroupSourceRow = {
      id: number
      owner: number
      group: { value: number } | string | number
    }
    type Receiver = {
      size: number
      entries: () => Iterable<
        readonly [unknown, { group: unknown; count?: unknown }]
      >
    }
    const firstReference = { value }
    const secondReference = { value: value + 1 }
    const initialData: Array<GroupSourceRow> = [
      { id, owner: id, group: firstReference },
    ]
    if (select === `include facade`) {
      initialData.push({ id: id + 4, owner: id, group: id })
    }
    const source = createCollection(
      mockSyncCollectionOptions<GroupSourceRow>({
        id: `distinct-group-key-reuse`,
        getKey: (row) => row.id,
        initialData,
      }),
    )
    const group = () =>
      new Query()
        .from({ row: source })
        .groupBy(groupKeys(({ row }) => row.group))
    const selectKey = () => group().select(({ row }) => ({ group: row.group }))
    let cleanupProbe: (() => Promise<void>) | undefined
    let cleanupLive: (() => Promise<void>) | undefined
    let cleanupParent: (() => Promise<void>) | undefined
    const receive = async (): Promise<{
      query: Receiver
      receiving: DistinctGroupHistory[`select`]
    }> => {
      if (select === `include facade`) {
        const parentSource = createCollection(
          mockSyncCollectionOptions<{ id: number }>({
            id: `group-key-reuse-parent`,
            getKey: (parent) => parent.id,
            initialData: [{ id }],
          }),
        )
        cleanupParent = () => parentSource.cleanup()
        const live = createLiveQueryCollection((q) =>
          q.from({ parent: parentSource }).select(({ parent }) => ({
            id: parent.id,
            groups: include(
              group()
                .where(({ row }) => eq(row.owner, parent.id))
                .fn.having((scope) => {
                  // This query authors no symbols on the callback scope, so
                  // every own symbol would be compiler state crossing it.
                  observe(
                    havingScope,
                    Object.getOwnPropertySymbols(scope).map(String),
                  )
                  return true
                })
                .select(({ row }) => ({ group: row.group })),
            ),
          })),
        )
        cleanupLive = () => live.cleanup()
        await live.preload()
        return {
          query: live.toArray[0]!.groups,
          receiving: `include facade`,
        }
      }
      if (select === `aggregate`) {
        const query = createLiveQueryCollection({
          query: group()
            .select(({ row }) => ({
              group: row.group,
              count: count(row.id),
            }))
            .distinct(),
        })
        cleanupLive = () => query.cleanup()
        await query.preload()
        return { query, receiving: `aggregate` }
      }
      if (select === `compound group`) {
        // Every row has the same owner, so adding it to the grouping tuple
        // preserves the model's partition and exercises compound public keys.
        const query = createLiveQueryCollection({
          query: new Query()
            .from({ row: source })
            .groupBy(groupKeys(({ row }) => [row.group, row.owner]))
            .select(({ row }) => ({ group: row.group })),
        })
        cleanupLive = () => query.cleanup()
        await query.preload()
        return { query, receiving: `compound group` }
      }
      const query = createLiveQueryCollection({
        query: select === `group key` ? selectKey().distinct() : selectKey(),
      })
      cleanupLive = () => query.cleanup()
      await query.preload()
      return { query, receiving: select }
    }
    await withOracleCleanup(async () => {
      let savedKey: unknown
      try {
        const probe = createLiveQueryCollection({ query: selectKey() })
        cleanupProbe = () => probe.cleanup()
        await probe.preload()
        savedKey = probe.toArray.find(
          ({ group: publishedGroup }) => typeof publishedGroup === `object`,
        )?.$key
      } catch (error) {
        observe(`key discovery`, normalizedError(error))
        return
      }
      observe(`key discovery`, typeof savedKey)
      if (typeof savedKey !== `string`) return
      await cleanupProbe()
      cleanupProbe = undefined
      let received: Awaited<ReturnType<typeof receive>>
      try {
        received = await receive()
      } catch (error) {
        observe(`preload`, normalizedError(error))
        return
      }
      const { query, receiving } = received
      const groupLabels = new Map<unknown, string>([
        [firstReference, firstReferenceGroup],
        [secondReference, secondReferenceGroup],
        [savedKey, reusedGroup],
      ])
      // A timeline-local token preserves key equality without comparing the
      // allocator's spelling of an opaque group key across executions.
      const keyTokens = new Map<string | number, number>()
      const record = (checkpoint: string) => {
        const entries = [...query.entries()]
        if (receiving === `include facade`) {
          observe(
            facadePrimitiveKey,
            entries.find(([, row]) => row.group === id)?.[0],
          )
        }
        // Reference tokens identify actual input instances. A copied object
        // with the same marker belongs to none of the expected groups.
        const groups = entries.map(([key, row]) => ({
          key,
          n: row.count,
          g:
            groupLabels.get(row.group) ??
            (typeof row.group === `number` ? row.group : unexpectedGroup),
        }))
        // These queries declare no order. Normalize the enumeration before
        // assigning new key tokens so their numbering is deterministic.
        groups.sort((left, right) =>
          describeGroup(left.g).localeCompare(describeGroup(right.g)),
        )
        const snapshot: Snapshot = {
          size: query.size,
          rows: groups.map(({ key, n, g }) => {
            const keyType = typeof key
            let keyToken: number | undefined
            if (typeof key === `string` || typeof key === `number`) {
              keyToken = keyTokens.get(key) ?? keyTokens.size
              keyTokens.set(key, keyToken)
            }
            return {
              keyType,
              key: keyToken,
              g,
              n,
            }
          }),
        }
        observe(checkpoint, snapshot)
        return snapshot
      }
      try {
        record(`preload`)
      } catch (error) {
        observe(`preload`, normalizedError(error))
        return
      }
      source.utils.begin()
      source.utils.write({
        type: `insert`,
        value: { id: id + 1, owner: id, group: savedKey },
      })
      source.utils.write({
        type: `insert`,
        value: { id: id + 2, owner: id, group: savedKey },
      })
      observe(`reach`, receiving)
      const commitAt = async (checkpoint: string) => {
        try {
          await source.utils.commit()
          return record(checkpoint)
        } catch (error) {
          const failure = normalizedError(error)
          failure.message = failure.message.replaceAll(savedKey, reusedGroup)
          observe(checkpoint, failure)
          return undefined
        }
      }
      if (!(await commitAt(`source commit in ${receiving}`))) return
      source.utils.begin()
      source.utils.write({
        type: `insert`,
        value: { id: id + 3, owner: id, group: secondReference },
      })
      const final = await commitAt(`second reference commit in ${receiving}`)
      if (final?.rows.some(({ g }) => g === secondReferenceGroup))
        observe(`reach`, secondReferencePublished)
    }, [
      () => cleanupLive?.(),
      () => cleanupParent?.(),
      () => cleanupProbe?.(),
      () => source.cleanup(),
    ])
  },
  check(plan, trace, expected) {
    const discovery = trace.find(
      ({ checkpoint }) => checkpoint === `key discovery`,
    )?.value
    if (isErrorObservation(discovery))
      return errorViolation(
        `key discovery`,
        LAW_PUBLISHES,
        discovery,
        `no error`,
      )
    if (discovery !== `string`)
      return violation(
        `key discovery`,
        `The reference group did not publish a string key to reuse.`,
        distinctGroupLaw,
        { expected: `string`, actual: discovery },
      )
    const verdict = judgeGroups(
      trace.filter(
        ({ checkpoint }) =>
          checkpoint === `preload` ||
          checkpoint.startsWith(`source commit in `) ||
          checkpoint.startsWith(`second reference commit in `),
      ),
      expected,
    )
    if (verdict !== pass) return verdict
    if (plan.select === `include facade`) {
      const primitiveKeys = trace
        .filter(({ checkpoint }) => checkpoint === facadePrimitiveKey)
        .map(({ value }) => value)
      const keyVerdict = differs(
        facadePrimitiveKey,
        LAW_PRIMITIVE_KEY,
        primitiveKeys,
        expected.map(() => plan.id),
      )
      if (keyVerdict) return keyVerdict
      const scopes = trace.filter(
        ({ checkpoint }) => checkpoint === havingScope,
      )
      if (scopes.length === 0) {
        return violation(
          havingScope,
          `The callback did not run.`,
          havingScopeLaw,
        )
      }
      for (const { value } of scopes) {
        if (!Array.isArray(value) || value.length !== 0) {
          return violation(
            havingScope,
            `The callback scope exposed symbols.`,
            havingScopeLaw,
            {
              expected: [],
              actual: value,
            },
          )
        }
      }
    }
    const required = [
      plan.requiredSelect ?? plan.select,
      secondReferencePublished,
    ]
    const reached = trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value)
    return required.every((state) => reached.includes(state))
      ? pass
      : violation(
          `reach`,
          `The constructed history missed its receiving path or second reference group.`,
          distinctGroupLaw,
          { expected: required, actual: reached },
        )
  },
  calibrations: [
    ...reusedKeyConstructions.flatMap(({ select, name }) =>
      [select, secondReferencePublished].map((state) => ({
        name: `${name} rejects missing ${state}`,
        law: distinctGroupLaw,
        history: { constructed: name },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            ({ checkpoint, value }) =>
              checkpoint !== `reach` || value !== state,
          ),
      })),
    ),
    ...[`key discovery`, `preload`].map((phase) => ({
      name: `rejects a grouped query error at ${phase}`,
      law: LAW_PUBLISHES,
      history: { fixed: `reuses an opaque group key in ordinary group` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === phase
            ? { ...entry, value: new Error(`calibration: ${phase} threw`) }
            : entry,
        ),
    })),
    {
      name: `rejects a group reference absent from the source`,
      law: LAW_GROUPS,
      history: { fixed: `reuses an opaque group key in ordinary group` },
      corrupt: (trace) => {
        const index = trace.findIndex(
          ({ checkpoint }) => checkpoint === `preload`,
        )
        const snapshot = snapshotAt(trace, index)
        if (snapshot === undefined) return undefined
        return replaceValue(trace, index, {
          ...snapshot,
          rows: snapshot.rows.map((row) =>
            row.g === firstReferenceGroup
              ? { ...row, g: unexpectedGroup }
              : row,
          ),
        })
      },
    },
    {
      name: `rejects a facade key derived from internal route identity`,
      law: LAW_PRIMITIVE_KEY,
      history: { fixed: `reuses an opaque group key in include facade` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === facadePrimitiveKey
            ? { ...entry, value: `routed key` }
            : entry,
        ),
    },
    {
      name: `rejects a private symbol in the grouped HAVING callback scope`,
      law: havingScopeLaw,
      history: { fixed: `reuses an opaque group key in include facade` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === havingScope
            ? { ...entry, value: [`Symbol(compiler)`] }
            : entry,
        ),
    },
    {
      name: `rejects missing second reference group reach`,
      law: distinctGroupLaw,
      history: { fixed: `reuses an opaque group key in ordinary group` },
      corrupt: (trace) =>
        trace.filter(
          ({ checkpoint, value }) =>
            checkpoint !== `reach` || value !== secondReferencePublished,
        ),
    },
  ],
})

/** Equal Date instances form one group. The live member with the smallest
 * row key supplies the projected instance, independently of arrival order.
 * A representative change keeps the group's public key. The driver labels
 * published Dates by source reference and keys by equality within the trace.
 * Optional histories append an atomic same-key equal-time Date replacement
 * while both members remain installed. An unselected numeric revision makes
 * the source publish that update. Source installation and this live query's
 * actual subscription callback must both receive the exact fresh leaf before
 * the comparison judges it. After a nonrepresentative replacement, retiring
 * the representative makes that fresh leaf observable. Fixed histories reuse
 * the same model/driver/check and do not count toward generated reach.
 */
const arrivalOrders = [`smallest first`, `smallest second`] as const
const representativeConstructions = arrivalOrders.flatMap((order) =>
  Array.from({ length: 5 }, (_, index) => ({
    order,
    name: `${order}/${index}`,
  })),
)
const representativeReplacementModes = [
  `representative`,
  `nonrepresentative`,
] as const
type RepresentativeReplacement = (typeof representativeReplacementModes)[number]
const representativeReplacementStates = [
  `representative replacement applied and delivered`,
  `nonrepresentative replacement applied and delivered`,
] as const
const representativeReplacementState = (
  replacement: RepresentativeReplacement,
) => representativeReplacementStates[replacement === `representative` ? 0 : 1]
const representativeReplacementConstructions =
  representativeReplacementModes.flatMap((replacement) =>
    Array.from({ length: 5 }, (_, index) => ({
      replacement,
      name: `${replacement} replacement/${index}`,
    })),
  )
type RepresentativeHistory = {
  order: (typeof arrivalOrders)[number]
  timestamp: number
  id: number
  replacement?: RepresentativeReplacement
}
const representativeLaw = `A Date group publishes the current instance from its smallest source row key.`
const requiredArrivalOrder = new WeakMap<
  RepresentativeHistory,
  RepresentativeHistory[`order`]
>()
const representativeCuts = [
  `preloaded empty group source`,
  `first member committed`,
  `second member committed`,
  `smallest member deleted`,
  `smallest member reinserted`,
] as const

const representativeReplacementCuts = [
  `equal-time member replacement committed`,
  `replacement survivor committed`,
] as const
const representativeHistoryCuts = (replacement?: RepresentativeReplacement) =>
  replacement === undefined
    ? representativeCuts
    : [...representativeCuts, ...representativeReplacementCuts]
const representativeApplicationCut = `equal-time replacement source application`
const representativeDeliveryCut = `equal-time replacement source delivery`
const representativeSourceDifference = `The exact equal-time replacement was not applied and delivered to this live query before its result observation.`
type RepresentativeApplication = {
  rows: number
  id: string | undefined
  revision: number | undefined
  exact: boolean
  peerId: string | undefined
  peerRevision: number | undefined
  peerExact: boolean
}
type RepresentativeDelivery = {
  query: boolean
  changes: Array<{
    key: string | number
    type: string
    id: string
    revision: number
    exact: boolean
  }>
}

// These are receiving premises, not an alternate expected representative.
// The source snapshot proves installation. Only the query-owned callback
// proves that the grouped receiver was given the update before its public cut.
function checkRepresentativeReplacementSource(
  replacement: RepresentativeReplacement,
  id: number,
  trace: ReadonlyArray<Observation>,
): Verdict | undefined {
  const targetId = `${replacement === `representative` ? `a` : `b`}${id}`
  const peerId = `${replacement === `representative` ? `b` : `a`}${id}`
  const previous = trace.findIndex(
    ({ checkpoint }) => checkpoint === `smallest member reinserted`,
  )
  const result = trace.findIndex(
    ({ checkpoint }) => checkpoint === representativeReplacementCuts[0],
  )
  const application = trace.findIndex(
    ({ checkpoint }) => checkpoint === representativeApplicationCut,
  )
  const applied = trace[application]?.value as
    RepresentativeApplication | undefined
  const delivery = trace.findIndex((entry) => {
    if (entry.checkpoint !== representativeDeliveryCut) return false
    const receipt = entry.value as RepresentativeDelivery
    return (
      receipt.query &&
      receipt.changes.some(
        (change) =>
          change.key === targetId &&
          change.type === `update` &&
          change.id === targetId &&
          change.revision === 1 &&
          change.exact,
      )
    )
  })
  if (
    application <= previous ||
    application >= result ||
    delivery <= previous ||
    delivery >= application ||
    applied?.rows !== 2 ||
    applied.id !== targetId ||
    applied.revision !== 1 ||
    !applied.exact ||
    applied.peerId !== peerId ||
    applied.peerRevision !== 0 ||
    !applied.peerExact
  )
    return violation(
      `equal-time replacement source premise`,
      representativeSourceDifference,
      representativeLaw,
    )
  return undefined
}

oracleProperty({
  id: `group-result-key.representative`,
  law: {
    statement: representativeLaw,
    authority: `Live-query ARCHITECTURE.md, Identity: equal-content object contributors of one type use the instance from the contributor with the smallest row key, and the public group key represents group equality.`,
    limits: `Two active equal-content Date members from an eager source, arriving in either order, with optional same-key equal-time fresh Date replacement of either member. Observes exact authored instance identity, count and public key stability after preload and each source commit. Atomic replacement requires installed revision1 and actual query-owned source delivery; no real-provider or asynchronous timing claim.`,
  },
  owns: [`src/query/compiler/group-by.ts#processGroupBy`],
  histories: {
    arbitrary: fc.record(
      {
        order: fc.constantFrom(...arrivalOrders),
        timestamp: fc.integer({ min: -1000, max: 1000 }),
        id: fc.integer({ min: 1, max: 100 }),
        replacement: fc.constantFrom(...representativeReplacementModes),
      },
      { requiredKeys: [`order`, `timestamp`, `id`] },
    ),
    runs: 12,
    fixedSeeds: [2326],
    states: [...arrivalOrders, ...representativeReplacementStates],
    constructed: [
      ...representativeConstructions.map(({ order, name }) => ({
        name,
        enters: [order],
        build(sample: RepresentativeHistory) {
          const input = { ...sample, order }
          requiredArrivalOrder.set(input, order)
          return input
        },
      })),
      ...representativeReplacementConstructions.map(
        ({ replacement, name }) => ({
          name,
          enters: [representativeReplacementState(replacement)],
          build(sample: RepresentativeHistory): RepresentativeHistory {
            const input = { ...sample, replacement }
            requiredArrivalOrder.set(input, input.order)
            return input
          },
        }),
      ),
    ],
    fixed: [
      {
        name: `fresh equal-time representative at the same source key`,
        history: {
          order: `smallest second`,
          timestamp: 0,
          id: 1,
          replacement: `representative`,
        },
      },
      {
        name: `fresh equal-time nonrepresentative becomes representative`,
        history: {
          order: `smallest first`,
          timestamp: 0,
          id: 1,
          replacement: `nonrepresentative`,
        },
      },
    ],
  },
  resolve(input) {
    return { ...input, requiredOrder: requiredArrivalOrder.get(input) }
  },
  model({ order, timestamp, replacement }) {
    const member = (source: string, members: number) => [
      { source, members, timestamp },
    ]
    const expected = [
      [],
      member(order === `smallest first` ? `a` : `b`, 1),
      member(`a`, 2),
      member(`b`, 1),
      member(`a`, 2),
    ]
    // A same-key replacement changes the positive member's instance, not the
    // equality group or its count. Removing the other member leaves one exact
    // current contributor: A1 for representative replacement, B1 otherwise.
    if (replacement !== undefined)
      expected.push(
        member(replacement === `representative` ? `a replacement` : `a`, 2),
        member(
          replacement === `representative` ? `a replacement` : `b replacement`,
          1,
        ),
      )
    return expected
  },
  async driver({ order, timestamp, id, replacement }, observe) {
    type DateRow = { id: string; value: Date; revision: number }
    const smallest = { id: `a${id}`, value: new Date(timestamp), revision: 0 }
    const largest = { id: `b${id}`, value: new Date(timestamp), revision: 0 }
    const smallestReplacement = {
      ...smallest,
      value: new Date(timestamp),
      revision: 1,
    }
    const largestReplacement = {
      ...largest,
      value: new Date(timestamp),
      revision: 1,
    }
    const replacementRow =
      replacement === `representative`
        ? smallestReplacement
        : largestReplacement
    const peer = replacement === `representative` ? largest : smallest
    const source = createCollection(
      mockSyncCollectionOptions<DateRow>({
        id: `date-group-representative`,
        getKey: (row) => row.id,
        initialData: [],
      }),
    )
    const makeGrouped = () =>
      createLiveQueryCollection((q) =>
        q
          .from({ row: source })
          .groupBy(groupKeys(({ row }) => row.value))
          .select(({ row }) => ({ value: row.value, members: count(row.id) })),
      )
    const [first, second] =
      order === `smallest first` ? [smallest, largest] : [largest, smallest]
    let live: ReturnType<typeof makeGrouped> | undefined
    let replacingMember = false
    let deliveredReplacement = false
    const subscribe = source.subscribeChanges.bind(source)
    // Observe the source's real callback and forward its messages unchanged.
    // The wrapper neither installs rows nor substitutes callback input.
    const sourceDelivery = vi
      .spyOn(source, `subscribeChanges`)
      .mockImplementation((callback, options) =>
        subscribe((changes) => {
          if (replacingMember) {
            const receipt: RepresentativeDelivery = {
              query: live !== undefined && options?.owner?.collection === live,
              changes: changes.map(({ key, type, value }) => ({
                key,
                type,
                id: value.id,
                revision: value.revision,
                exact: Object.is(value.value, replacementRow.value),
              })),
            }
            deliveredReplacement ||=
              receipt.query &&
              receipt.changes.some(
                (change) =>
                  change.key === replacementRow.id &&
                  change.type === `update` &&
                  change.id === replacementRow.id &&
                  change.revision === 1 &&
                  change.exact,
              )
            observe(representativeDeliveryCut, receipt)
          }
          return callback(changes)
        }, options),
      )
    const keyTokens = new Map<string | number, number>()
    const record = (checkpoint: string) => {
      const entries = [...live!.entries()]
      const keys = entries.map(([key]) => {
        if (typeof key !== `string` && typeof key !== `number`) return null
        const token = keyTokens.get(key) ?? keyTokens.size
        keyTokens.set(key, token)
        return token
      })
      observe(`${checkpoint} keys`, keys)
      // A0/B0 keep the existing a/b labels; A1/B1 use a/b replacement.
      // An equal-time copy with no authored reference remains unknown.
      observe(
        checkpoint,
        entries.map(([, { value, members }]) => ({
          source:
            value === smallest.value
              ? `a`
              : value === largest.value
                ? `b`
                : value === smallestReplacement.value
                  ? `a replacement`
                  : value === largestReplacement.value
                    ? `b replacement`
                    : `unknown`,
          members,
          timestamp: value instanceof Date ? value.getTime() : undefined,
        })),
      )
    }
    await withOracleCleanup(async () => {
      let checkpoint: string = representativeCuts[0]
      try {
        live = makeGrouped()
        await live.preload()
        record(checkpoint)
        const writes = [
          [`insert`, first],
          [`insert`, second],
          [`delete`, smallest],
          [`insert`, smallest],
        ] as const
        for (const [index, [type, value]] of writes.entries()) {
          checkpoint = representativeCuts[index + 1]!
          source.utils.begin()
          source.utils.write({ type, value })
          await source.utils.commit()
          record(checkpoint)
        }
        observe(`reach`, order)
        if (replacement !== undefined) {
          checkpoint = representativeReplacementCuts[0]
          replacingMember = true
          let replacementFailure: { error: unknown } | undefined
          try {
            source.utils.begin()
            source.utils.write({ type: `update`, value: replacementRow })
            await source.utils.commit()
          } catch (error) {
            replacementFailure = { error }
          } finally {
            replacingMember = false
          }
          // Capture installed source state even when graph work throws from
          // delivery. A thrown write is not proof that source rows stayed old.
          const rows = source.toArray
          const applied = rows.find((row) => row.id === replacementRow.id)
          const installedPeer = rows.find((row) => row.id === peer.id)
          const receipt: RepresentativeApplication = {
            rows: rows.length,
            id: applied?.id,
            revision: applied?.revision,
            exact: Object.is(applied?.value, replacementRow.value),
            peerId: installedPeer?.id,
            peerRevision: installedPeer?.revision,
            peerExact: Object.is(installedPeer?.value, peer.value),
          }
          observe(representativeApplicationCut, receipt)
          if (
            receipt.rows === 2 &&
            receipt.id === replacementRow.id &&
            receipt.revision === 1 &&
            receipt.exact &&
            receipt.peerId === peer.id &&
            receipt.peerRevision === 0 &&
            receipt.peerExact &&
            deliveredReplacement
          )
            observe(`reach`, representativeReplacementState(replacement))
          if (replacementFailure !== undefined) throw replacementFailure.error
          record(checkpoint)
          checkpoint = representativeReplacementCuts[1]
          source.utils.begin()
          source.utils.write({ type: `delete`, value: peer })
          await source.utils.commit()
          record(checkpoint)
        }
      } catch (error) {
        observe(checkpoint, normalizedError(error))
      }
    }, [
      () => live?.cleanup(),
      () => source.cleanup(),
      () => {
        sourceDelivery.mockRestore()
      },
    ])
  },
  check({ order, requiredOrder, replacement, id }, trace, expected) {
    for (const [index, checkpoint] of representativeHistoryCuts(
      replacement,
    ).entries()) {
      if (
        replacement !== undefined &&
        checkpoint === representativeReplacementCuts[0]
      ) {
        const premise = checkRepresentativeReplacementSource(
          replacement,
          id,
          trace,
        )
        if (premise) return premise
      }
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (isErrorObservation(actual)) {
        return errorViolation(checkpoint, representativeLaw, actual, `no error`)
      }
      const mismatch = differs(
        checkpoint,
        representativeLaw,
        actual,
        expected[index],
      )
      if (mismatch) return mismatch
      const keys = trace.find(
        (entry) => entry.checkpoint === `${checkpoint} keys`,
      )?.value
      const keyMismatch = differs(
        checkpoint,
        LAW_KEPT,
        keys,
        expected[index]!.length === 0 ? [] : [0],
      )
      if (keyMismatch) return keyMismatch
    }
    const arrivalReach = differs(
      `reach`,
      representativeLaw,
      trace.find(({ checkpoint }) => checkpoint === `reach`)?.value,
      requiredOrder ?? order,
    )
    if (arrivalReach) return arrivalReach
    if (
      replacement !== undefined &&
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` &&
          value === representativeReplacementState(replacement),
      )
    )
      return violation(
        `reach`,
        `The replacement construction missed its applied and delivered state.`,
        representativeLaw,
      )
    return pass
  },
  calibrations: [
    ...representativeReplacementConstructions.map(({ replacement, name }) => ({
      name: `${name} rejects missing replacement reach`,
      law: representativeLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          ({ checkpoint, value }) =>
            checkpoint !== `reach` ||
            value !== representativeReplacementState(replacement),
        ),
    })),
    ...representativeReplacementModes.flatMap((replacement) => [
      ...[representativeApplicationCut, representativeDeliveryCut].map(
        (checkpoint) => ({
          name: `${replacement} replacement requires ${checkpoint}`,
          law: representativeLaw,
          difference: representativeSourceDifference,
          history: { constructed: `${replacement} replacement/0` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter((entry) => entry.checkpoint !== checkpoint),
        }),
      ),
      {
        name: `${replacement} replacement requires installed exact replacement`,
        law: representativeLaw,
        difference: representativeSourceDifference,
        history: { constructed: `${replacement} replacement/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === representativeApplicationCut
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as RepresentativeApplication),
                    exact: false,
                  },
                }
              : entry,
          ),
      },
      {
        name: `${replacement} replacement requires query-owned delivery`,
        law: representativeLaw,
        difference: representativeSourceDifference,
        history: { constructed: `${replacement} replacement/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === representativeDeliveryCut
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as RepresentativeDelivery),
                    query: false,
                  },
                }
              : entry,
          ),
      },
      {
        name: `${replacement} replacement keeps its public group key`,
        law: LAW_KEPT,
        history: { constructed: `${replacement} replacement/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `${representativeReplacementCuts[0]} keys`
              ? { ...entry, value: [1] }
              : entry,
          ),
      },
      {
        name: `${replacement} replacement rejects the retired equal-time instance`,
        law: representativeLaw,
        history: { constructed: `${replacement} replacement/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const checkpoint =
              replacement === `representative`
                ? representativeReplacementCuts[0]
                : representativeReplacementCuts[1]
            if (entry.checkpoint !== checkpoint || !Array.isArray(entry.value))
              return entry
            return {
              ...entry,
              value: entry.value.map((row) => ({
                ...row,
                source: replacement === `representative` ? `a` : `b`,
              })),
            }
          }),
      },
    ]),
    ...representativeConstructions.map(({ name }) => ({
      name: `${name} rejects missing constructed reach`,
      law: representativeLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects a new key when the Date representative changes`,
      law: LAW_KEPT,
      history: { constructed: `smallest second/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `smallest member deleted keys`
            ? { ...entry, value: [1] }
            : entry,
        ),
    },
    {
      name: `rejects a retired group representative`,
      law: representativeLaw,
      history: { constructed: `smallest second/0` },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (
            entry.checkpoint !== `smallest member deleted` ||
            !Array.isArray(entry.value)
          ) {
            return entry
          }
          return {
            ...entry,
            value: entry.value.map((row) => ({ ...row, source: `a` })),
          }
        }),
    },
  ],
})
