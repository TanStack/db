/**
 * # Does every joined pair keep its own result row?
 *
 * This oracle owns the promise that a joined live query publishes one row,
 * with its own key, for each matching or kept pair of source rows, checked on
 * the published rows and change messages after preload and each synced
 * change. It owns `processJoins`, `processJoinResults`, `joinKeyPair`, the
 * grouped and includes join paths, and `createLiveQueryCollection`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ l }).join({ r }, ({ l, r }) => eq(l.g, r.g), 'inner'))
 *                                                 // → one row per matching pair; two pairs never share a key
 *                                                 // → distinct rows for the pairs (`a,b`, `c`) and (`a`, `b,c`), or (1, `c`) and (`1`, `c`)
 * createLiveQueryCollection(... 'left' or 'full') // → also one row per unmatched row the join keeps, with own undefined fields
 * l.utils.write({ type: 'update', value })        // → one delete per departing pair and one insert per new pair, when a synced write changes a group
 * ```
 *
 * Law and source: the live-query guide defines joins like SQL joins that
 * combine matching rows into single result rows, and gives a join result a
 * composite key of the parent keys (`docs/guides/live-queries.md`, "Joins" and
 * the `getKey` option). A joined live-query Collection therefore publishes one
 * row for each matching pair of source rows, plus one row for each unmatched
 * row a left or full join keeps, and two distinct pairs never share a key. The
 * guide does not fix the key's format. The compiler used to join the two source
 * keys with a comma, so keys that contain delimiters, or a number and a string
 * that print alike, could collide and drop or reject a valid row.
 *
 * Model: `expectedPairs` recomputes the pair set with nested loops over plain
 * arrays. It does not import the compiler or its key encoding.
 *
 * History grammar: left and right rows draw keys from a domain of plain,
 * comma-bearing, bracket-bearing, and quoted strings, numbers alongside the
 * strings that print the same, both infinities, and `NaN`. Rows join on a small
 * group value. Each history uses an inner, left, or full join, then applies up
 * to three synced group changes to either side. A nested projection repeats
 * both keys, including an own undefined field for a missing side.
 *
 * Production driver: two `mockSyncCollectionOptions` Collections and a public
 * `createLiveQueryCollection` join that selects both keys.
 *
 * Refinement check: after preload and after each synced change, the published
 * rows equal the model's pair multiset, and the result key count equals the
 * row count. Since only group membership changes, each departing pair owes
 * one delete and each new pair one insert. A continuing pair keeps its key.
 * One synchronous commit publishes one nonempty batch. Its callback sees
 * the installed snapshot. Compare messages as a bag because each key
 * changes at most once per commit. Keys are opaque.
 *
 * The primitive-key work bound applies during preload and each effective
 * write. Collection keys and missing sides need no recursive JSON replacer.
 * Raw compiler streams may contain structured keys and have no such bound.
 *
 * Calibration: the fixed pair (`a,b`, `c`) versus (`a`, `b,c`) and the pair
 * (1, `c`) versus (`1`, `c`) collided under the comma encoding; restoring it
 * fails both fixed histories and both campaigns. Plain `JSON.stringify`
 * printed `Infinity` and `-Infinity` as `null`; restoring it fails the fixed
 * infinity history and both campaigns. Comparing the join index's source-key
 * prefixes with `===` let a retracted `NaN`-keyed row survive; restoring it
 * fails the fixed `NaN` history.
 *
 * The pair-only campaign above does not cover joins over subqueries or more
 * than two sources. The receiving grammar below adds bounded custom-key and
 * optimistic-update histories without claiming arbitrary write overlap.
 * The mock sync source is a controlled provider; this oracle claims only the
 * compiler's keying of the rows it supplies, not any real adapter's behavior.
 */
import { D2, MultiSet, output } from '@tanstack/db-ivm'
import { fc } from '@fast-check/vitest'
import { afterAll, beforeAll, describe, expect, vi } from 'vitest'
import {
  Query,
  add,
  coalesce,
  compileQuery,
  count,
  createLiveQueryCollection,
  eq,
  include,
  materialize,
  sum,
  toArray,
} from '../../src/query/index.js'
import { getQueryIR } from '../../src/query/builder/query-ir.js'
import { createCollection } from '../../src/collection/index.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
  rethrowOracleFailure,
} from '../oracle-assertion-adapter.js'
import {
  asProductionError,
  errorViolation,
  isErrorObservation,
} from '../oracle-error-observation.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import { expectedSourceMetadata } from './virtual-row-fields-source-oracle.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { InputRow } from '../../src/types.js'
import type { QueryBuilder } from '../../src/query/builder/index.js'

const property = `join-result-key.pairs`

type Key = string | number
type Row = { id: Key; g: number }
type JoinType = `inner` | `left` | `full`
type Change = { side: `left` | `right`; index: number; g: number }
type History = {
  join: JoinType
  nested: boolean
  left: Array<Row>
  right: Array<Row>
  changes: Array<Change>
}

// Keys that a delimiter-joined encoding cannot tell apart, plus non-finite
// numbers, which JSON prints as `null`, the missing-side marker. A `NaN` key
// also checks that the join's source-key index treats `NaN` as one key.
const keyDomain: ReadonlyArray<Key> = [
  `a`,
  `b`,
  `c`,
  `a,b`,
  `b,c`,
  `[a`,
  `b]`,
  `"a"`,
  1,
  `1`,
  2,
  `2`,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  Number.NaN,
]

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

type Pair = { l: Key | undefined; r: Key | undefined }

// Nested-loop join over the current rows.
function expectedPairs(
  join: JoinType | 'right',
  left: ReadonlyArray<Row>,
  right: ReadonlyArray<Row>,
): Array<string> {
  const pairs: Array<Pair> = []
  const matchedRight = new Set<Row>()
  for (const l of left) {
    const matches = right.filter((r) => r.g === l.g)
    for (const r of matches) {
      pairs.push({ l: l.id, r: r.id })
      matchedRight.add(r)
    }
    if (matches.length === 0 && (join === 'left' || join === 'full')) {
      pairs.push({ l: l.id, r: undefined })
    }
  }
  if (join === `full` || join === 'right') {
    for (const r of right) {
      if (!matchedRight.has(r)) pairs.push({ l: undefined, r: r.id })
    }
  }
  return pairs.map(describePair).sort()
}

function describePair({ l, r }: Pair): string {
  const side = (key: Key | undefined) =>
    key === undefined ? `-` : `${typeof key}:${String(key)}`
  return `${side(l)} | ${side(r)}`
}

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------

const rowsArbitrary = fc.uniqueArray(
  fc.record({
    id: fc.constantFrom(...keyDomain),
    g: fc.integer({ min: 0, max: 2 }),
  }),
  { selector: (row) => `${typeof row.id}:${String(row.id)}`, maxLength: 5 },
)

const historyArbitrary: fc.Arbitrary<History> = fc.record({
  nested: fc.boolean(),
  join: fc.constantFrom<JoinType>(`inner`, `left`, `full`),
  left: rowsArbitrary,
  right: rowsArbitrary,
  changes: fc.array(
    fc.record({
      side: fc.constantFrom<Change[`side`]>(`left`, `right`),
      index: fc.nat({ max: 4 }),
      g: fc.integer({ min: 0, max: 2 }),
    }),
    { maxLength: 3 },
  ),
})

// Under the comma encoding, (`a,b`, `c`) and (`a`, `b,c`) share `[a,b,c]`,
// and (1, `c`) and (`1`, `c`) share `[1,c]`. Under plain JSON, (`a`, Infinity)
// and (`a`, -Infinity) share `["a",null]`, and so do the unmatched right rows
// once `a` moves away.
const fixedHistories: ReadonlyArray<History> = [
  {
    nested: false,
    join: `inner`,
    left: [
      { id: `a,b`, g: 1 },
      { id: `a`, g: 1 },
    ],
    right: [
      { id: `c`, g: 1 },
      { id: `b,c`, g: 1 },
    ],
    changes: [{ side: `right`, index: 0, g: 2 }],
  },
  {
    nested: false,
    join: `left`,
    left: [
      { id: 1, g: 1 },
      { id: `1`, g: 1 },
    ],
    right: [{ id: `c`, g: 1 }],
    changes: [{ side: `right`, index: 0, g: 0 }],
  },
  {
    nested: false,
    join: `full`,
    left: [{ id: `a`, g: 1 }],
    right: [
      { id: Number.POSITIVE_INFINITY, g: 1 },
      { id: Number.NEGATIVE_INFINITY, g: 1 },
    ],
    changes: [{ side: `left`, index: 0, g: 0 }],
  },
  {
    // The pair leaves and re-forms; the NaN-keyed left row must cancel.
    nested: false,
    join: `inner`,
    left: [{ id: Number.NaN, g: 0 }],
    right: [{ id: `a`, g: 0 }],
    changes: [
      { side: `left`, index: 0, g: 1 },
      { side: `right`, index: 0, g: 1 },
    ],
  },
]

// ---------------------------------------------------------------------------
// Production driver and refinement check
// ---------------------------------------------------------------------------

let collectionSerial = 0

// Put both kinds of missing side beside a numeric match, its string
// lookalike and an infinite peer. Move one numeric key between groups.
// Rotate the groups using a generated row, then keep the generated suffix.
function numericPairs(base: History, nested: boolean): History {
  const group = base.left[0]?.g ?? 1
  const next = (group + 1) % 3
  return {
    join: `full`,
    nested,
    left: [
      { id: 1, g: group },
      { id: `1`, g: group },
      { id: 2, g: (group + 2) % 3 },
    ],
    right: [
      { id: 2, g: group },
      { id: Infinity, g: group },
      { id: `2`, g: group },
      { id: 1, g: next },
    ],
    changes: [{ side: `left`, index: 0, g: next }, ...base.changes.slice(0, 2)],
  }
}

// Both root and routed queries must publish these valid inputs. Keep a
// compiler failure at its first checkpoint, separate from teardown errors.
async function preloadJoinedRows(load: () => Promise<unknown>) {
  try {
    await load()
  } catch (error) {
    rethrowOracleFailure(error)
    rejectAt(`joined rows at preload`, asProductionError(error))
  }
}

// Resolve only effective writes. The driver and the model consume the same
// input schedule, but only the model computes the joined relation.
function pairPlan(history: History) {
  const groups = {
    left: history.left.map((r) => r.g),
    right: history.right.map((r) => r.g),
  }
  const writes = history.changes.flatMap(({ side, index, g }, step) => {
    if (!groups[side].length) return []
    const position = index % groups[side].length
    const target = history[side][position]!
    if (groups[side][position] === g) return []
    groups[side][position] = g
    return [
      {
        side,
        position,
        value: { id: target.id, g },
        checkpoint: `after change ${step}`,
      },
    ]
  })
  return { history, writes }
}
type PairPlan = ReturnType<typeof pairPlan>
function pairModel({ history, writes }: PairPlan) {
  const rows = { left: [...history.left], right: [...history.right] }
  const cut = (checkpoint: string) => ({
    checkpoint,
    pairs: expectedPairs(history.join, rows.left, rows.right),
  })
  const cuts = [cut('after preload')]
  for (const { side, position, value, checkpoint } of writes) {
    rows[side][position] = value
    cuts.push(cut(checkpoint))
  }
  return cuts
}

// Capture the selected fields at delivery. Spreading just the authored
// nested object preserves the distinction between absent and own undefined.
function capturePair(key: Key, row: Pair & { $key: Key; pair?: Pair }) {
  return {
    key,
    readable: row.$key,
    l: row.l,
    r: row.r,
    own: Object.hasOwn(row, 'l') && Object.hasOwn(row, 'r'),
    ...(Object.hasOwn(row, 'pair') ? { pair: { ...row.pair } } : {}),
  }
}
type Entry = ReturnType<typeof capturePair>
type Delivery = { rows: Array<Entry>; changes: Array<Entry & { type: string }> }
type Snapshot = {
  replacers: number
  published: Array<string>
  rows: Array<Entry>
  size: number
  deliveries: Array<Delivery>
}

async function drivePairs(
  { history, writes }: PairPlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const serial = collectionSerial++
  const left = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `join-key-left-${serial}`,
      getKey: (row) => row.id,
      initialData: history.left.map((row) => ({ ...row })),
    }),
  )
  const right = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `join-key-right-${serial}`,
      getKey: (row) => row.id,
      initialData: history.right.map((row) => ({ ...row })),
    }),
  )
  const live = createLiveQueryCollection((q) =>
    q
      .from({ l: left })
      .join({ r: right }, ({ l, r }) => eq(l.g, r.g), history.join)
      .select(({ l, r }) => ({
        l: l.id,
        r: r.id,
        ...(history.nested ? { pair: { l: l.id, r: r.id } } : {}),
      })),
  )
  const read = () =>
    [...live.entries()].map(([key, row]) => capturePair(key, row))
  const deliveries: Array<Delivery> = []
  // Count calls on the actual input pair, without inspecting the serialized
  // key or naming a compiler function. Restrict observation to this fixture's
  // keys during production work. No recursive stream inputs occur here.
  const keys = (rows: Array<Row>) =>
    new Set<Key | undefined>([undefined, ...rows.map((r) => r.id)])
  const leftKeys = keys(history.left)
  const rightKeys = keys(history.right)
  const stringify = JSON.stringify
  let replacers = 0
  const countPairs = function (...args: Parameters<typeof stringify>) {
    const [pair, replacer] = args
    if (
      typeof replacer === 'function' &&
      Array.isArray(pair) &&
      pair.length === 2 &&
      leftKeys.has(pair[0]) &&
      rightKeys.has(pair[1])
    )
      replacers++
    return stringify.apply(JSON, args)
  } as typeof stringify
  const snapshot = (checkpoint: string) => {
    const rows = read()
    observe(checkpoint, {
      replacers,
      rows,
      published: live.toArray.map(describePair).sort(),
      size: live.size,
      deliveries: deliveries.splice(0),
    })
    for (const { l, r, pair } of rows) {
      observe('reach', pair ? 'nested projection' : 'flat projection')
      if (typeof l === 'string' && typeof r === 'string')
        observe('reach', 'string pair')
      if (Number.isFinite(l) && typeof r === 'string')
        observe('reach', 'mixed pair')
      if (Number.isFinite(l) && Number.isFinite(r))
        observe('reach', 'numeric pair')
      if (Number.isFinite(l) && r === undefined)
        observe('reach', 'missing right')
      if (l === undefined && Number.isFinite(r))
        observe('reach', 'missing left')
    }
  }
  let subscription: { unsubscribe: () => void } | undefined
  await withOracleCleanup(async () => {
    try {
      JSON.stringify = countPairs
      await live.preload()
    } catch (error) {
      rethrowOracleFailure(error)
      observe('joined rows at preload', asProductionError(error))
      return
    } finally {
      JSON.stringify = stringify
    }
    subscription = live.subscribeChanges(
      (changes) =>
        deliveries.push({
          rows: read(),
          changes: changes.map(({ type, value, key }) => ({
            type,
            ...capturePair(key, value),
          })),
        }),
      { includeInitialState: true },
    )
    snapshot('after preload')
    for (const { side, value, checkpoint } of writes) {
      const collection = side === 'left' ? left : right
      replacers = 0
      JSON.stringify = countPairs
      try {
        collection.utils.begin()
        collection.utils.write({ type: 'update', value: { ...value } })
        collection.utils.commit()
      } finally {
        JSON.stringify = stringify
      }
      snapshot(checkpoint)
    }
  }, [
    () => subscription?.unsubscribe(),
    () => live.cleanup(),
    () => Promise.all([left.cleanup(), right.cleanup()]),
  ])
}

// The model determines membership first. Bind opaque keys to those pairs
// for the entire history, including reentry. Each callback must already
// see the committed result (live/ARCHITECTURE.md, coherent publication).
// Inserts carry the new projection and deletes carry the old projection.
function checkPairs(
  { history }: PairPlan,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof pairModel>,
): Verdict {
  const cuts = trace.filter((t) => t.checkpoint !== 'reach')
  const keys = new Map<string, Key>()
  let previous = new Map<string, Entry>()
  const order = (a: Entry, b: Entry) => {
    const left = describePair(a)
    const right = describePair(b)
    return left < right ? -1 : left > right ? 1 : 0
  }
  for (const [index, { checkpoint, pairs }] of expected.entries()) {
    const cut = cuts[index]
    if (cut && isErrorObservation(cut.value))
      return errorViolation(cut.checkpoint, property, cut.value, 'joined rows')
    if (cut?.checkpoint !== checkpoint)
      return violation(
        checkpoint,
        `expected a snapshot, got ${cut?.checkpoint}`,
        property,
        { actual: cut, expected: pairs },
      )
    const { rows, size, deliveries, published, replacers } =
      cut.value as Snapshot
    const compare = (actual: unknown, owed: unknown, why: string) =>
      differs(checkpoint, property, actual, owed, why)
    const membership =
      compare(published, pairs, 'published pairs') ??
      compare(rows.map(describePair).sort(), pairs, 'pair multiset') ??
      compare(
        [size, new Set(rows.map((r) => r.key)).size],
        [pairs.length, pairs.length],
        'distinct keys',
      )
    if (membership) return membership
    const current = new Map<string, Entry>()
    for (const row of rows) {
      const { l, r } = row
      const pair = describePair(row)
      if (!keys.has(pair)) keys.set(pair, row.key)
      const key = keys.get(pair)!
      const owed = {
        l,
        r,
        key,
        readable: key,
        own: true,
        ...(history.nested ? { pair: { l, r } } : {}),
      }
      const wrong = compare(row, owed, 'stable key and own projected fields')
      if (wrong) return wrong
      current.set(pair, owed)
    }
    const delta = [
      ...[...current]
        .filter(([p]) => !previous.has(p))
        .map(([, row]) => ({ type: 'insert', ...row })),
      ...[...previous]
        .filter(([p]) => !current.has(p))
        .map(([, row]) => ({ type: 'delete', ...row })),
    ]
    // includeInitialState can deliver an empty snapshot. Only an actual
    // pair delta tests whether one commit was split across callbacks.
    if (delta.length && deliveries.length !== 1)
      return violation(
        checkpoint,
        'expected one publication for the pair delta',
        property,
      )
    for (const delivery of deliveries) {
      const partial = compare(
        [...delivery.rows].sort(order),
        [...current.values()].sort(order),
        'callback snapshot',
      )
      if (partial) return partial
    }
    const messages = deliveries.flatMap((d) => d.changes)
    const wrong = compare(
      messages.sort(order),
      delta.sort(order),
      'change message projections and keys',
    )
    if (wrong) return wrong
    const extra = compare(
      replacers,
      0,
      'primitive key pairs must avoid the JSON replacer',
    )
    if (extra) return extra
    previous = current
  }
  return (
    differs('snapshot count', property, cuts.length, expected.length) ?? pass
  )
}

// A fixed history's name lists its left keys, so each regression keeps the
// name of the test it replaced.
const fixedHistoryName = (history: History) =>
  `keeps every ${history.join} join pair for ${history.left
    .map((row) =>
      typeof row.id === `number` ? String(row.id) : JSON.stringify(row.id),
    )
    .join(` `)}`

describe(`joined result key oracle`, () => {
  // These sources publish synchronously. Keep Collection garbage collection
  // off the real clock so the runner can compare work for identical inputs.
  beforeAll(() => {
    vi.useFakeTimers()
  })
  afterAll(() => {
    vi.useRealTimers()
  })

  oracleProperty({
    id: property,
    // On the same input, also reject extra work that leaves the pairs
    // unchanged, such as computing routed keys for an unrouted join or
    // copying freshly authored nested objects on the first field write.
    work: { ratio: 1 },
    law: {
      statement: `Each joined source pair retains a distinct public row and key after preload and synced group changes. Primitive pairs require no JSON replacer.`,
      authority: `docs/guides/live-queries.md, Joins and getKey, and the established key contract above. Primitive-key work bound in docs/contributing/oracle-reviews/2026-12-12-joined-result-keys.md.`,
      limits: `The unchanged bounded two-source inner, left and full join grammar with up to three synced group changes.`,
    },
    owns: [
      `src/query/compiler/joins.ts#processJoins`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: {
      arbitrary: historyArbitrary,
      runs: 80,
      fixedSeeds: [44501962],
      states: [
        `numeric pair`,
        `string pair`,
        `mixed pair`,
        `missing right`,
        `missing left`,
        `flat projection`,
        `nested projection`,
      ],
      constructed: [false, true].map((nested) => ({
        name: nested ? `nested numeric pairs` : `flat numeric pairs`,
        enters: [
          `numeric pair`,
          `string pair`,
          `mixed pair`,
          `missing right`,
          `missing left`,
          nested ? `nested projection` : `flat projection`,
        ],
        build: (base: History) => numericPairs(base, nested),
      })),
      fixed: fixedHistories.map((history) => ({
        name: fixedHistoryName(history),
        history,
      })),
    },
    resolve: pairPlan,
    model: pairModel,
    driver: drivePairs,
    check: checkPairs,
    calibrations: [
      'extra replacer',
      'missing nested field',
      'wrong message key',
      'partial callback read',
      'split publication',
    ].map((name) => ({
      name,
      law: property,
      history: { constructed: 'nested numeric pairs' },
      corrupt(trace: ReadonlyArray<Observation>) {
        const copy = structuredClone(trace)
        const missing = name === 'missing nested field'
        const checkpoint = missing ? 'after preload' : 'after change 0'
        const cut = copy.find((t) => t.checkpoint === checkpoint)!
          .value as Snapshot
        const delivery = cut.deliveries[0]!
        const message = delivery.changes[0]!
        if (name === 'extra replacer') cut.replacers++
        else if (name === 'split publication')
          cut.deliveries.push({
            rows: delivery.rows,
            changes: delivery.changes.splice(1),
          })
        else if (name === 'partial callback read') delivery.rows.pop()
        else if (name === 'wrong message key') message.readable = 'wrong'
        else {
          // Reading r still gives undefined after deleting the own field.
          const unmatched = delivery.changes.find(
            ({ l, r }) => l === 2 && r === undefined,
          )!
          delete unmatched.pair!.r
        }
        return copy
      },
    })),
  })
})

// The exported compiler also accepts raw streams. Preserve distinctions
// that the previous encoding made inside structured keys (maintainer,
// 2026-12-12). Each distinct leaf joins every peer.
// Labels identify the resulting pairs independently of their key spelling.
// This does not promise collision freedom for arbitrary JavaScript values.
const streamProperty = 'join-result-key.stream'
type StreamHistory = {
  side: 'left' | 'right'
  shape: 'array' | 'record' | 'toJSON' | 'callable'
  prefix: string
  peer: number
  fanout: boolean
}
const streamHistory: fc.Arbitrary<StreamHistory> = fc.record({
  side: fc.constantFrom('left', 'right'),
  shape: fc.constantFrom('array', 'record', 'toJSON', 'callable'),
  prefix: fc.string({ maxLength: 8 }),
  peer: fc.integer({ min: 1, max: 99 }),
  fanout: fc.boolean(),
})
type Contribution = { key: unknown; pair: string; weight: number }
oracleProperty({
  id: streamProperty,
  law: {
    statement:
      'Distinct nested non-finite numbers, finite numbers and null retain their own joined contributions and keys.',
    authority:
      'Maintainer decision 2026-12-12 to preserve structured compileQuery stream keys.',
    limits:
      'One inner join over raw streams at graph completion. No general object serialization or key format guarantee.',
  },
  owns: [
    'src/query/compiler/joins.ts#joinKeyPair',
    'src/query/compiler/joins.ts#processJoinResults',
  ],
  histories: {
    arbitrary: streamHistory,
    runs: 24,
    fixedSeeds: [2491],
    states: ['structured left', 'structured right', 'two peers'],
    constructed: (['left', 'right'] as const).map((side) => ({
      name: `structured ${side}`,
      enters: [`structured ${side}`, 'two peers'],
      build: (base: StreamHistory) => ({ ...base, side, fanout: true }),
    })),
    fixed: [
      {
        name: 'infinities and null in parent keys',
        history: {
          side: 'left',
          shape: 'array',
          prefix: 'parent',
          peer: 3,
          fanout: false,
        } as StreamHistory,
      },
    ],
  },
  resolve: (h) => ({
    ...h,
    leaves: [Infinity, -Infinity, NaN, null, h.peer],
    peers: h.fanout ? [h.peer, h.peer + 1] : [h.peer],
  }),
  // Every combination joins. Omitting either operand must lose a key.
  model: ({ side, leaves, peers }) =>
    leaves.flatMap((_, id) =>
      peers.map((peer) => ({
        pair: describePair(
          side === 'left' ? { l: id, r: peer } : { l: peer, r: id },
        ),
        weight: 1,
      })),
    ),
  async driver({ side, shape, prefix, peers, leaves }, observe) {
    const source = (id: string) =>
      createCollection<Row>({
        id,
        getKey: (r) => r.id,
        sync: { sync: () => {} },
      })
    const left = source('raw-left')
    const right = source('raw-right')
    await withOracleCleanup(() => {
      const query = getQueryIR(
        new Query()
          .from({ l: left })
          .innerJoin({ r: right }, ({ l, r }) => eq(l.g, r.g))
          .select(({ l, r }) => ({ l: l.id, r: r.id })),
      )
      const graph = new D2()
      const l = graph.newInput<InputRow>()
      const r = graph.newInput<InputRow>()
      const { pipeline } = compileQuery(
        query,
        { l, r },
        { [left.id]: left, [right.id]: right },
        {},
        {},
        new Set(),
        {},
        () => {},
      )
      const rows: Array<Contribution> = []
      pipeline.pipe(
        output((batch) => {
          for (const [[key, [row]], weight] of batch.getInner())
            rows.push({ key, pair: describePair(row as Pair), weight })
        }),
      )
      graph.finalize()
      const structured = side === 'left' ? l : r
      const opposite = side === 'left' ? r : l
      const inputs = leaves.map((leaf, id): [InputRow, number] => {
        const array = [prefix, leaf]
        const key =
          shape === 'array'
            ? array
            : shape === 'record'
              ? { nested: array }
              : shape === 'toJSON'
                ? { toJSON: () => array }
                : Object.assign(() => {}, { toJSON: () => array })
        return [[key, { id, g: 0 }], 1]
      })
      structured.sendData(new MultiSet(inputs))
      opposite.sendData(
        new MultiSet(
          peers.map((id): [InputRow, number] => [[id, { id, g: 0 }], 1]),
        ),
      )
      graph.run()
      observe('graph output', rows)
      if (rows.length === leaves.length * peers.length) {
        observe('reach', `structured ${side}`)
        if (peers.length === 2) observe('reach', 'two peers')
      }
    }, [() => Promise.all([left.cleanup(), right.cleanup()])])
  },
  check(_plan, trace, expected) {
    const rows = trace.find((t) => t.checkpoint === 'graph output')?.value as
      Array<Contribution> | undefined
    if (!rows)
      return violation('graph output', 'missing contributions', streamProperty)
    const order = (a: { pair: string }, b: { pair: string }) =>
      a.pair.localeCompare(b.pair)
    return (
      differs(
        'graph output',
        streamProperty,
        rows.map(({ pair, weight }) => ({ pair, weight })).sort(order),
        [...expected].sort(order),
      ) ??
      differs(
        'graph output',
        streamProperty,
        new Set(rows.map((row) => row.key)).size,
        expected.length,
        'distinct structured keys collapsed',
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'nested Infinity and null collide',
      law: streamProperty,
      difference: 'distinct structured keys collapsed',
      history: { fixed: 'infinities and null in parent keys' },
      corrupt(trace, { leaves, peer }) {
        const rows = trace.find((t) => t.checkpoint === 'graph output')!
          .value as Array<Contribution>
        const forLeaf = (leaf: number | null) =>
          rows.find(
            (row) =>
              row.pair === describePair({ l: leaves.indexOf(leaf), r: peer }),
          )!
        forLeaf(null).key = forLeaf(Infinity).key
        return trace
      },
    },
  ],
})

// A containing bucket separates child occurrences. It does not supply either
// member of their public pair key (live/ARCHITECTURE.md, “Weighted relations
// and public keys” and “Collection-valued includes”). Adding the same small
// integer to both operands preserves equality. Varying it across two parents
// changes the route context while holding the child pairs constant.
const routedProperty = 'join-result-key.routed'
const routedHistory = fc.record({
  shift: fc.integer({ min: 0, max: 10 }),
  left: fc.integer({ min: 1, max: 20 }),
  right: fc.integer({ min: 1, max: 20 }),
  fanout: fc.boolean(),
  ordered: fc.boolean(),
})
type RoutedHistory = {
  shift: number
  left: number
  right: number
  fanout: boolean
  ordered: boolean
}
type Facade = {
  parent: number
  shift: number
  rows: Array<Pair & { key: Key; readable: Key }>
}

oracleProperty({
  id: routedProperty,
  law: {
    statement:
      'Each parent receives every matching or retained pair, with the same public key across contexts.',
    authority:
      'Live-query guide, Joins and getKey, and live/ARCHITECTURE.md, Collection-valued includes and route-context transport.',
    limits:
      'Eager direct inner and ordered QueryRef right joins with a parent shift followed by a child move.',
  },
  owns: [
    'src/query/compiler/includes-compiler.ts#parameterizeJoinInputByParentRoutes',
    'src/query/compiler/joins.ts#processJoinResults',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
  ],
  histories: {
    arbitrary: routedHistory,
    runs: 24,
    fixedSeeds: [2491],
    states: [
      'different parent shifts',
      'same parent shift',
      'ordered unmatched right',
      'parent shift with continuing pair',
    ],
    constructed: [false, true].map((distinct) => ({
      name: distinct ? 'split contexts' : 'shared context',
      enters: distinct
        ? [
            'different parent shifts',
            'ordered unmatched right',
            'parent shift with continuing pair',
          ]
        : ['same parent shift', 'parent shift with continuing pair'],
      build: (base: RoutedHistory) => ({
        ...base,
        shift: distinct ? base.shift || 1 : 0,
        ordered: distinct,
      }),
    })),
    fixed: [
      {
        name: 'equal child pair under shifts zero and seven',
        history: {
          shift: 7,
          left: 10,
          right: 20,
          fanout: false,
          ordered: false,
        },
      },
    ],
  },
  resolve: (h) => ({
    shift: h.shift,
    ordered: h.ordered,
    left: { id: h.left, g: 1, parent: 1 },
    right: [
      { id: h.right as Key, g: 1, parent: 1 },
      { id: h.right + 1, g: 2, parent: 1 },
      ...(h.ordered ? [{ id: h.right + 2, g: 2, parent: 2 }] : []),
      ...(h.fanout ? [{ id: String(h.right), g: 1, parent: 1 }] : []),
    ],
  }),
  // The parent-only commit adds one to both operands. Only the later
  // child move can change membership. Recompute each cut in source space.
  model: ({ left, right, ordered }) =>
    [1, 1, 2].map((g) =>
      (ordered ? [1, 1, 2] : [1, 1]).map((anchor) =>
        expectedPairs(
          ordered ? 'right' : 'inner',
          [{ ...left, g }],
          right.filter((r) => r.parent === anchor),
        ),
      ),
    ),
  async driver(plan, observe) {
    const parentRows = [
      { id: 1, anchor: 1, shift: 0 },
      { id: 2, anchor: 1, shift: plan.shift },
      ...(plan.ordered ? [{ id: 3, anchor: 2, shift: 0 }] : []),
    ]
    const parents = createCollection(
      mockSyncCollectionOptions({
        id: 'shift-parents',
        getKey: (p: (typeof parentRows)[number]) => p.id,
        initialData: parentRows.map((row) => ({ ...row })),
      }),
    )
    const left = createCollection(
      mockSyncCollectionOptions({
        id: 'shift-left',
        getKey: (r: typeof plan.left) => r.id,
        initialData: [{ ...plan.left }],
      }),
    )
    const right = createCollection(
      mockSyncCollectionOptions<Row & { parent: number }>({
        id: 'shift-right',
        getKey: (r) => r.id,
        initialData: plan.right.map((r) => ({ ...r })),
      }),
    )
    const createRoot = () =>
      createLiveQueryCollection((q) =>
        q.from({ p: parents }).select(({ p }) => {
          const base = new Query().from({ l: left })
          // An ordered subquery sees every route before the outer correlation
          // filters it. When the main side is absent, only the right row can
          // distinguish its contributions to that ordering.
          if (plan.ordered) {
            const ordered = base
              .rightJoin({ r: right }, ({ l, r }) =>
                eq(add(l.g, p.shift), add(r.g, p.shift)),
              )
              .orderBy(({ r }) => r.id)
              .select(({ l, r }) => ({ l: l.id, r: r.id, parent: r.parent }))
            return {
              id: p.id,
              shift: p.shift,
              facade: include(
                new Query()
                  .from({ pair: ordered })
                  .where(({ pair }) => eq(pair.parent, p.anchor))
                  .select(({ pair }) => ({ l: pair.l, r: pair.r })),
              ),
            }
          }
          return {
            id: p.id,
            shift: p.shift,
            facade: include(
              base
                .innerJoin({ r: right }, ({ l, r }) =>
                  eq(add(l.g, p.shift), add(r.g, p.shift)),
                )
                .where(({ l }) => eq(l.parent, p.anchor))
                .select(({ l, r }) => ({ l: l.id, r: r.id })),
            ),
          }
        }),
      )
    let root: ReturnType<typeof createRoot> | undefined
    const read = (collection: ReturnType<typeof createRoot>) =>
      collection.toArray.map(({ id, shift, facade }) => ({
        parent: id,
        shift,
        rows: [...facade.entries()].map(([key, row]) => ({
          key,
          readable: row.$key,
          l: row.l,
          r: row.r,
        })),
      }))
    await withOracleCleanup(async () => {
      try {
        root = createRoot()
        await root.preload()
      } catch (error) {
        rethrowOracleFailure(error)
        observe('facade preload failure', asProductionError(error))
        return
      }
      const initial = read(root)
      observe('preload', initial)
      if (
        plan.ordered &&
        initial.length === 3 &&
        initial.every((f) => f.rows.some((row) => row.l === undefined))
      )
        observe('reach', 'ordered unmatched right')
      if (initial.length >= 2 && initial.every((f) => f.rows.length))
        observe(
          'reach',
          plan.shift ? 'different parent shifts' : 'same parent shift',
        )
      parents.utils.begin()
      for (const row of parentRows)
        parents.utils.write({
          type: 'update',
          value: { ...row, shift: row.shift + 1 },
        })
      parents.utils.commit()
      const shifted = read(root)
      observe('parent shift', shifted)
      if (
        parentRows.every(({ id, shift }) =>
          shifted.some((f) => f.parent === id && f.shift === shift + 1),
        ) &&
        shifted.some((f) =>
          f.rows.some(
            (row) => row.l === plan.left.id && row.r === plan.right[0]!.id,
          ),
        )
      )
        observe('reach', 'parent shift with continuing pair')
      left.utils.begin()
      left.utils.write({ type: 'update', value: { ...plan.left, g: 2 } })
      left.utils.commit()
      observe('move', read(root))
    }, [
      () => root?.cleanup(),
      () => Promise.all([parents.cleanup(), left.cleanup(), right.cleanup()]),
    ])
  },
  check(plan, trace, expected) {
    const cuts = trace.filter((t) => t.checkpoint !== 'reach')
    const first = cuts[0]
    if (first && isErrorObservation(first.value))
      return errorViolation(
        first.checkpoint,
        routedProperty,
        first.value,
        'joined facade rows',
      )
    const missing = differs(
      'facade cuts',
      routedProperty,
      cuts.map((t) => t.checkpoint),
      ['preload', 'parent shift', 'move'],
    )
    if (missing) return missing
    // Per-cut agreement alone misses a coordinated rename in all facades.
    const keys = new Map<string, Key>()
    for (const [index, { checkpoint, value }] of cuts.entries()) {
      const facades = value as Array<Facade>
      const parents = differs(
        checkpoint,
        routedProperty,
        facades.map(({ parent, shift }) => [parent, shift]).sort(),
        expected[index]!.map((_, i) => [
          i + 1,
          (i === 1 ? plan.shift : 0) + (index === 0 ? 0 : 1),
        ]),
      )
      if (parents) return parents
      for (const { parent, rows } of facades) {
        const wrong = differs(
          checkpoint,
          routedProperty,
          rows.map(describePair).sort(),
          expected[index]![parent - 1],
        )
        if (wrong) return wrong
        for (const row of rows) {
          const pair = describePair(row)
          if (!keys.has(pair)) keys.set(pair, row.key)
          const mismatch = differs(
            checkpoint,
            routedProperty,
            [row.key, row.readable],
            [keys.get(pair), keys.get(pair)],
            'pair key changed across parent contexts',
          )
          if (mismatch) return mismatch
        }
      }
      if (new Set(keys.values()).size !== keys.size)
        return violation(
          checkpoint,
          'distinct pairs share a key',
          routedProperty,
        )
    }
    return pass
  },
  calibrations: ['preload', 'parent shift'].map((checkpoint) => ({
    name:
      checkpoint === 'preload'
        ? 'one facade disagrees'
        : 'both facades rename a continuing pair',
    law: routedProperty,
    history: { constructed: 'split contexts' },
    difference: 'pair key changed across parent contexts',
    corrupt(trace: ReadonlyArray<Observation>) {
      const facades = trace.find((t) => t.checkpoint === checkpoint)!
        .value as Array<Facade>
      for (const { parent, rows } of facades) {
        if (parent === 3 || (checkpoint === 'preload' && parent === 1)) continue
        // Each of the first two parents has one matched numeric pair.
        const pair = rows.find(
          (row) => row.l !== undefined && typeof row.r === 'number',
        )!
        pair.key = pair.readable = 'renamed'
      }
      return trace
    },
  })),
})

/**
 * Whole-source selection does not turn a join into a set of source rows.
 * Each pair still contributes one occurrence (live-query guide, Joins/getKey;
 * maintainer decision, November 5). Published $key is its actual Collection
 * entry key, including an explicit getKey. The selected source owns the other
 * three metadata fields. Inline values keep their authored source fields.
 *
 * This receiving grammar adds direct/QueryRef placement, both selected sides,
 * all four join kinds, structured/direct functional selections and spreads.
 * Functional direct selection falls back to the present side on an unmatched
 * pair; structured selection of an absent side is the documented empty object.
 * Both spread forms can override all reserved names. Only the structured one
 * retains source attribution at publication. These distinctions are required:
 * removing fanout hides source-key collapse, removing unmatched pairs hides
 * missing-side identity, and removing either receiving boundary hides changes
 * to authored inline values or computed Collection metadata.
 *
 * Three unique keys per side are legal; duplicate source keys are excluded.
 * Two rows per side match and one on each side is unmatched. While a selected
 * source write persists, both matching peers move away and back. Settlement
 * restores that source's base, followed by a remote write. Comparisons run at
 * each synchronous public cut and after the mutation's settlement. This claims
 * eager core behavior, not framework timing, real providers, arbitrary include
 * depth or arbitrary custom-key functions. Explicit custom keys intentionally
 * reduce congruent contributors; default keys retain all pairs. Correlated
 * direct children filter by the left route field; QueryRef children filter by
 * their exported selected route field. Absent inputs fail that WHERE equality.
 */
type SelectionRow = Row & { route: number; label: string }
type SelectionShape =
  | `structured-direct`
  | `functional-direct`
  | `structured-spread`
  | `functional-spread`
type SelectionHistory = {
  join: JoinType | `right`
  shape: SelectionShape
  selected: `left` | `right`
  composition: `direct` | `query-ref`
  collision: boolean
  customKey: boolean
  leftKeys: Array<Key>
  rightKeys: Array<Key>
  label: string
}
type SelectionContext = {
  schema: { selected: Partial<SelectionRow> }
  baseSchema: { selected: Partial<SelectionRow> }
  fromSourceName: `selected`
  result: Partial<SelectionRow>
  hasResult: true
}
const selectionProperty = `join-result-key.whole-source`
const selectionCuts = [
  `initial`,
  `held`,
  `unmatched`,
  `rejoined`,
  `settled`,
  `remote`,
] as const
const selectionReceivers = [`root`, `facade`, `array`, `materialized`] as const
const selectionForms = ([`inner`, `left`, `right`, `full`] as const).flatMap(
  (join) =>
    ([`left`, `right`] as const).flatMap((selected) =>
      ([`direct`, `query-ref`] as const).flatMap((composition) =>
        (
          [
            `structured-direct`,
            `functional-direct`,
            `structured-spread`,
            `functional-spread`,
          ] as const
        ).flatMap((shape) =>
          (shape.endsWith(`spread`) ? [false, true] : [false]).flatMap(
            (collision) =>
              [false, true].map((customKey) => ({
                join,
                selected,
                composition,
                shape,
                collision,
                customKey,
              })),
          ),
        ),
      ),
    ),
)
const selectionExamples: Array<SelectionHistory> = selectionForms.map(
  (form) => ({
    ...form,
    leftKeys: [1, `1`, `unmatched,left`],
    rightKeys: [`a,b`, `b,c`, `unmatched,right`],
    label: `before`,
  }),
)
const selectionKeysArbitrary = fc.uniqueArray(fc.constantFrom(...keyDomain), {
  selector: (key) => `${typeof key}:${String(key)}`,
  minLength: 3,
  maxLength: 3,
})
const selectionHistoryArbitrary: fc.Arbitrary<SelectionHistory> = fc
  .tuple(
    fc.constantFrom(...selectionForms),
    selectionKeysArbitrary,
    selectionKeysArbitrary,
    fc.string({ maxLength: 8 }),
  )
  .map(
    ([form, leftKeys, rightKeys, label]) => ({
      ...form,
      leftKeys,
      rightKeys,
      label,
    }),
    (value) => {
      const { leftKeys, rightKeys, label, ...form } = value as SelectionHistory
      return [
        selectionForms.find(
          (f) =>
            f.join === form.join &&
            f.shape === form.shape &&
            f.selected === form.selected &&
            f.composition === form.composition &&
            f.customKey === form.customKey &&
            f.collision === form.collision,
        )!,
        leftKeys,
        rightKeys,
        label,
      ]
    },
  )
const selectionState = (
  history: SelectionHistory,
  receiver: string,
  cut: string,
) =>
  `${history.join}/${history.selected}/${history.composition}/${history.shape}/${history.collision}/${history.customKey}/${receiver}/${cut}`
// A plain nested-loop join supplies occurrences; selecting a source changes
// its value, never the number of those occurrences. No compiler key encoder
// participates. The public key's format remains implementation freedom.
function expectedSelections(
  history: SelectionHistory,
  left: ReadonlyArray<SelectionRow>,
  right: ReadonlyArray<SelectionRow>,
  pending: ReadonlySet<Key>,
  leftId: string,
  rightId: string,
  outputId: string,
  inline: boolean,
  nested: boolean,
): Array<object> {
  const pairs: Array<{
    left?: SelectionRow
    right?: SelectionRow
  }> = []
  for (const a of left) {
    const matches = right.filter((b) => a.g === b.g)
    for (const b of matches) pairs.push({ left: a, right: b })
    if (!matches.length && (history.join === `left` || history.join === `full`))
      pairs.push({ left: a })
  }
  if (history.join === `right` || history.join === `full`)
    for (const b of right)
      if (!left.some((a) => a.g === b.g)) pairs.push({ right: b })
  const values = pairs.flatMap((pair) => {
    const source =
      pair[history.selected] ??
      (history.shape === `functional-direct`
        ? (pair.left ?? pair.right)
        : undefined)
    // Correlation reads the direct left row, or the QueryRef's exported row.
    // An absent row cannot satisfy that equality.
    if (nested && (history.composition === `direct` ? !pair.left : !source))
      return []
    const ownerId = source === pair.left ? leftId : rightId
    const sourceMetadata = source
      ? expectedSourceMetadata(
          source.id,
          ownerId,
          pending.has(source.id) &&
            (source === pair.left
              ? history.selected === `left`
              : history.selected === `right`),
        )
      : undefined
    const overrides = history.collision
      ? {
          $key: `authored-key`,
          $collectionId: `authored-id`,
          $origin: `local`,
          $hasPendingWrites: false,
        }
      : {}
    if (inline) return [{ ...source, ...sourceMetadata, ...overrides }]
    const metadata =
      source && history.shape !== `functional-spread`
        ? sourceMetadata!
        : expectedSourceMetadata(`unused`, outputId, false)
    const { $key: _key, ...attribution } = metadata
    return [{ ...source, ...attribution }]
  })
  // Explicit getKey requests one congruent row per authored key, so fanout
  // may intentionally reduce. The default-key lane must retain every pair.
  return history.customKey && !nested
    ? [...new Map(values.map((row) => [selectionCustomKey(row), row])).values()]
    : values
}

function selectionCustomKey(row: Partial<SelectionRow>): string {
  return `custom:${typeof row.id}:${String(row.id)}:${String(row.g)}`
}

// Public keys must be unique and agree with each row's readable $key. Removing
// only that already-checked key permits any composite-key encoding. Full row
// comparisons preserve duplicates and all other metadata and ordinary fields.
function checkSelections(
  actual: ReadonlyArray<readonly [Key, object]> | ReadonlyArray<object>,
  expected: ReadonlyArray<object>,
  inline: boolean,
  customKey: boolean,
): void {
  const failures: Array<unknown> = []
  const check = (assertion: () => void) => {
    try {
      assertion()
    } catch (error) {
      failures.push(error)
    }
  }
  const rows = inline
    ? (actual as ReadonlyArray<object>)
    : (actual as ReadonlyArray<readonly [Key, Record<string, unknown>]>).map(
        ([key, row]) => {
          check(() => {
            oracleAssertion(`checkSelections comparison 3`, () =>
              expect(typeof key === `string` || typeof key === `number`).toBe(
                true,
              ),
            )
            if (customKey)
              oracleAssertion('explicit root getKey', () =>
                expect(key).toBe(selectionCustomKey(row)),
              )
            oracleAssertion(`published key equals Collection entry key`, () =>
              expect(
                row.$key,
                `published key equals Collection entry key`,
              ).toBe(key),
            )
          })
          const { $key: _key, ...value } = row
          return value
        },
      )
  if (!inline) {
    const keys = (actual as ReadonlyArray<readonly [Key, object]>).map(
      ([key]) => key,
    )
    check(() =>
      oracleAssertion(`distinct joined occurrence keys`, () =>
        expect(new Set(keys).size, `distinct joined occurrence keys`).toBe(
          expected.length,
        ),
      ),
    )
  }
  const order = (a: object, b: object) => {
    const describeRow = (row: object) => {
      const { id, label, g } = row as Partial<SelectionRow>
      return `${typeof id}:${String(id)}:${label}:${g}`
    }
    return describeRow(a).localeCompare(describeRow(b))
  }
  check(() =>
    oracleAssertion(`checkSelections comparison 6`, () =>
      expect([...rows].sort(order)).toEqual([...expected].sort(order)),
    ),
  )
  if (failures.length)
    throw new AggregateError(failures, `Joined selection refinement`, {
      cause: failures[0],
    })
}

async function runSelectionHistory(
  history: SelectionHistory,
  observeCheckpoint: (state: string) => void = () => {},
  rootKey = selectionCustomKey,
): Promise<void> {
  const makeRows = (keys: ReadonlyArray<Key>, unmatched: number) =>
    keys.map((id, index) => ({
      id,
      g: index === 2 ? unmatched : 0,
      route: 1,
      label: history.label,
    }))
  let leftTruth = makeRows(history.leftKeys, 1)
  let rightTruth = makeRows(history.rightKeys, 2)
  const left = createCollection(
    mockSyncCollectionOptions<SelectionRow>({
      id: `selection-left`,
      getKey: (row) => row.id,
      initialData: leftTruth.map((row) => ({ ...row })),
    }),
  )
  const right = createCollection(
    mockSyncCollectionOptions<SelectionRow>({
      id: `selection-right`,
      getKey: (row) => row.id,
      initialData: rightTruth.map((row) => ({ ...row })),
    }),
  )
  const parents = createCollection(
    mockSyncCollectionOptions({
      id: `selection-parents`,
      getKey: (row: { id: number }) => row.id,
      initialData: [{ id: 1 }],
    }),
  )
  const select = (base: ReturnType<typeof joined>) => {
    const overrides = history.collision
      ? {
          $key: `authored-key`,
          $collectionId: `authored-id`,
          $origin: `local`,
          $hasPendingWrites: false,
        }
      : {}
    const projected =
      history.shape === `functional-direct`
        ? base.fn.select(({ l, r }) =>
            history.selected === `left` ? (l ?? r) : (r ?? l),
          )
        : history.shape === `functional-spread`
          ? base.fn.select(({ l, r }) => ({
              ...(history.selected === `left` ? l : r),
              ...overrides,
            }))
          : history.shape === `structured-spread`
            ? base.select(({ l, r }) => ({
                ...(history.selected === `left` ? l : r),
                ...overrides,
              }))
            : base.select(({ l, r }) => (history.selected === `left` ? l : r))
    return (history.composition === `query-ref`
      ? new Query().from({ selected: projected })
      : projected) as unknown as QueryBuilder<SelectionContext>
  }
  function joined() {
    return new Query()
      .from({ l: left })
      .join({ r: right }, ({ l, r }) => eq(l.g, r.g), history.join)
  }
  const root = createLiveQueryCollection({
    query: () => select(joined()),
    ...(history.customKey ? { getKey: rootKey } : {}),
  })
  const nested = createLiveQueryCollection((q) =>
    q.from({ parent: parents }).select(({ parent }) => {
      const child =
        history.composition === `query-ref`
          ? select(joined()).where(({ selected }) =>
              eq(selected.route, parent.id),
            )
          : select(joined().where(({ l }) => eq(l.route, parent.id)))
      return {
        id: parent.id,
        facade: include(child),
        array: toArray(child),
        materialized: materialize(child),
      }
    }),
  )
  const pending = new Set<Key>()
  const failures: Array<unknown> = []
  const initialKeys = new Map<string, Array<string>>()
  const check = (cut: (typeof selectionCuts)[number]) => {
    const parent = nested.toArray[0]!
    for (const receiver of selectionReceivers) {
      observeCheckpoint(selectionState(history, receiver, cut))
      try {
        const inline = receiver === `array` || receiver === `materialized`
        if (!inline) {
          const keys = [...(receiver === `root` ? root : parent.facade).keys()]
            .map((key) => `${typeof key}:${String(key)}`)
            .sort()
          if (cut === `initial`) initialKeys.set(receiver, keys)
          else if (cut !== `unmatched`)
            oracleAssertion(
              `${receiver}/${cut} same pairs keep their keys`,
              () =>
                expect(
                  keys,
                  `${receiver}/${cut} same pairs keep their keys`,
                ).toEqual(initialKeys.get(receiver)),
            )
        }
        checkSelections(
          receiver === `root`
            ? [...root.entries()]
            : receiver === `facade`
              ? [...parent.facade.entries()]
              : parent[receiver],
          expectedSelections(
            history,
            leftTruth,
            rightTruth,
            pending,
            left.id,
            right.id,
            receiver === `root` ? root.id : parent.facade.id,
            inline,
            receiver !== `root`,
          ),
          inline,
          receiver === 'root' && history.customKey,
        )
      } catch (error) {
        failures.push(new Error(`${receiver}/${cut}`, { cause: error }))
      }
    }
  }
  let finishMutation = async () => {}
  await withOracleCleanup(async () => {
    await preloadJoinedRows(() =>
      Promise.all([root.preload(), nested.preload()]),
    )
    check(`initial`)
    const source = history.selected === `left` ? left : right
    const sourceRows = () =>
      history.selected === `left` ? leftTruth : rightTruth
    // NaN keys stay on sync paths: optimistic admission compares keys with ===.
    const selectedIndex = Number.isNaN(sourceRows()[0]!.id) ? 1 : 0
    const selectedKey = sourceRows()[selectedIndex]!.id
    const updateSelected = (label: string) => {
      const rows = sourceRows().map((row, index) =>
        index === selectedIndex ? { ...row, label } : row,
      )
      if (history.selected === `left`) leftTruth = rows
      else rightTruth = rows
    }
    const heldLabel = `${history.label} held`
    updateSelected(heldLabel)
    pending.add(selectedKey)
    const mutation = source.update(selectedKey, (row) => {
      row.label = heldLabel
    })
    finishMutation = async () => {
      source.utils.resolveSync()
      finishMutation = async () => {}
      await mutation.when(`settled`)
    }
    oracleAssertion(`runSelectionHistory comparison 8`, () =>
      expect(source.get(selectedKey)!.$hasPendingWrites).toBe(true),
    )
    check(`held`)
    const peer = history.selected === `left` ? right : left
    const movePeers = (group: number) => {
      const rows = (history.selected === `left` ? rightTruth : leftTruth).map(
        (row, index) => (index < 2 ? { ...row, g: group } : row),
      )
      peer.utils.begin()
      for (const row of rows.slice(0, 2))
        peer.utils.write({ type: `update`, value: { ...row } })
      peer.utils.commit()
      if (history.selected === `left`) rightTruth = rows
      else leftTruth = rows
    }
    movePeers(3)
    check(`unmatched`)
    movePeers(0)
    check(`rejoined`)
    await finishMutation()
    updateSelected(history.label)
    pending.clear()
    check(`settled`)
    updateSelected(`${history.label} remote`)
    source.utils.begin()
    source.utils.write({
      type: `update`,
      value: { ...sourceRows()[selectedIndex]! },
    })
    source.utils.commit()
    check(`remote`)
    if (failures.length)
      throw new AggregateError(
        failures,
        `Joined source receiving comparisons`,
        {
          cause: failures[0],
        },
      )
  }, [
    () => finishMutation(),
    () => root.cleanup(),
    () => nested.cleanup(),
    () => Promise.all([left.cleanup(), right.cleanup(), parents.cleanup()]),
  ])
}

// The old aggregate ledger counted each form/receiver/cut reached by the finite
// matrix. The native finite property preserves every form. Each history checks
// its own receiver/cut product at the same production boundaries, so all 4,608
// original matrix cells remain required without repeating the full matrix in
// every generated history.
async function judgeSelectionHistory(history: SelectionHistory): Promise<void> {
  const reached = new Set<string>()
  await runSelectionHistory(history, (state) => reached.add(state))
  for (const receiver of selectionReceivers) {
    for (const cut of selectionCuts) {
      const state = selectionState(history, receiver, cut)
      oracleAssertion(`joined selection checkpoint ${state}`, () =>
        expect(reached.has(state), state).toBe(true),
      )
    }
  }
}

const selectionLaw = {
  statement: `Whole-source selections preserve joined occurrences, public key identity and source attribution at each receiving cut.`,
  authority: `docs/guides/live-queries.md, Joins/getKey, and the November 5 metadata decision stated above.`,
  limits: `The unchanged direct/QueryRef, selection and custom-key forms across root, facade and inline receivers with one held optimistic mutation.`,
}
const driveSelectionHistory = (
  plan: { history: SelectionHistory },
  observe: Parameters<typeof recordAssertionJudgment>[2],
) =>
  recordAssertionJudgment(selectionProperty, plan, observe, () =>
    judgeSelectionHistory(plan.history).then(() => {
      if (plan.history.customKey) observe('reach', 'explicit root getKey')
    }),
  )

oracleProperty({
  id: `join-result-key.whole-source-matrix`,
  law: selectionLaw,
  owns: [
    `src/query/compiler/joins.ts#processJoins`,
    `src/query/live-query-collection.ts#createLiveQueryCollection`,
  ],
  histories: selectionExamples,
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: driveSelectionHistory,
  check: forwardAssertionJudgment,
})

oracleProperty({
  id: selectionProperty,
  law: selectionLaw,
  owns: [
    `src/query/compiler/joins.ts#processJoins`,
    `src/query/live-query-collection.ts#createLiveQueryCollection`,
  ],
  histories: {
    arbitrary: selectionHistoryArbitrary,
    runs: 80,
    fixedSeeds: [15811743],
    states: ['explicit root getKey'],
    constructed: [
      {
        name: 'custom result keys',
        enters: ['explicit root getKey'],
        build: (base: SelectionHistory) => ({ ...base, customKey: true }),
      },
    ],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: driveSelectionHistory,
  check(_plan, _trace, judgment) {
    // The adapter keeps the inner assertion name in the checkpoint.
    return judgment.kind === 'pass'
      ? judgment
      : {
          ...judgment,
          difference: `${judgment.checkpoint}: ${judgment.difference}`,
        }
  },
  calibrations: [
    {
      name: 'entry and readable key agree on the wrong root key',
      law: selectionProperty,
      difference: 'explicit root getKey',
      history: { constructed: 'custom result keys' },
      driver: (plan, observe) =>
        recordAssertionJudgment(selectionProperty, plan, observe, () =>
          runSelectionHistory(
            plan.history,
            undefined,
            (row) => `wrong:${selectionCustomKey(row)}`,
          ),
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// A grouped subquery as the joined side
// ---------------------------------------------------------------------------
//
// The same law with a grouped subquery on the right. The subquery publishes
// one row per right group, with its aggregate over that group's rows, and the
// outer join pairs each left row with the group it matches. A left or full
// join keeps an unmatched left row, and that row's group fields are own
// undefined fields. The aggregate, and a `coalesce` around it, run inside the
// subquery's groups, so a missing group has no value to invent, not even
// `coalesce`'s default (docs/guides/live-queries.md, Left Join: the joined
// side is optional). A full join also keeps each group no left row matches.
//
// Model: group the current right rows by `g`, aggregate each group, then join
// with nested loops. Driver: two mock sync Collections, the public query, and
// synced group changes to either side. Check: after preload and after each
// change, the published rows, each with its own keys, equal the model's rows
// as a bag. Keys and change messages stay with the pair campaign above.

const groupedProperty = `join-result-key.grouped-subquery`
type GroupedAggregate = `count` | `sum` | `coalesce count` | `coalesce sum`
type GroupedLeft = { id: string; g: number }
type GroupedRight = { id: string; g: number; v: number }
type GroupedHistory = {
  join: JoinType
  aggregate: GroupedAggregate
  left: Array<GroupedLeft>
  right: Array<GroupedRight>
  changes: Array<Change>
}

const groupedHistoryArbitrary: fc.Arbitrary<GroupedHistory> = fc.record({
  join: fc.constantFrom<JoinType>(`inner`, `left`, `full`),
  aggregate: fc.constantFrom<GroupedAggregate>(
    `count`,
    `sum`,
    `coalesce count`,
    `coalesce sum`,
  ),
  left: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom(`a`, `b`, `c`, `d`),
      g: fc.integer({ min: 0, max: 2 }),
    }),
    { selector: (row) => row.id, maxLength: 4 },
  ),
  right: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom(`r1`, `r2`, `r3`, `r4`),
      g: fc.integer({ min: 0, max: 2 }),
      v: fc.integer({ min: 0, max: 3 }),
    }),
    { selector: (row) => row.id, maxLength: 4 },
  ),
  changes: fc.array(
    fc.record({
      side: fc.constantFrom<Change[`side`]>(`left`, `right`),
      index: fc.nat({ max: 3 }),
      g: fc.integer({ min: 0, max: 2 }),
    }),
    { maxLength: 3 },
  ),
})

// A change moves the row at `index` (modulo the side's length) to group `g`;
// a change to an empty side or to the row's own group writes nothing.
function groupedPlan(history: GroupedHistory) {
  const rows = {
    left: history.left.map((row) => ({ ...row })),
    right: history.right.map((row) => ({ ...row })),
  }
  const writes = history.changes.flatMap(({ side, index, g }, step) => {
    const sideRows: Array<GroupedLeft | GroupedRight> = rows[side]
    if (!sideRows.length) return []
    const position = index % sideRows.length
    if (sideRows[position]!.g === g) return []
    sideRows[position] = { ...sideRows[position]!, g }
    return [
      {
        side,
        value: { ...sideRows[position] },
        checkpoint: `after change ${step}`,
        left: rows.left.map((row) => ({ ...row })),
        right: rows.right.map((row) => ({ ...row })),
      },
    ]
  })
  return { history, writes }
}
type GroupedPlan = ReturnType<typeof groupedPlan>

type GroupedSeen = { keys: Array<string>; l: unknown; g: unknown; n: unknown }
const describeGrouped = ({ keys, l, g, n }: GroupedSeen) => {
  const show = (value: unknown) =>
    value === undefined ? `undefined` : `${typeof value}:${String(value)}`
  return `[${keys.join(`,`)}] l=${show(l)} g=${show(g)} n=${show(n)}`
}

function groupedRows(
  history: GroupedHistory,
  left: ReadonlyArray<GroupedLeft>,
  right: ReadonlyArray<GroupedRight>,
): Array<string> {
  const groups = new Map<number, Array<number>>()
  for (const row of right)
    groups.set(row.g, [...(groups.get(row.g) ?? []), row.v])
  // A group exists only with rows, so `coalesce` never meets an empty one.
  const value = (values: Array<number>) =>
    history.aggregate.endsWith(`count`)
      ? values.length
      : values.reduce((total, v) => total + v, 0)
  const keys = [`g`, `l`, `n`]
  const rows: Array<GroupedSeen> = []
  for (const l of left) {
    const values = groups.get(l.g)
    if (values) rows.push({ keys, l: l.id, g: l.g, n: value(values) })
    else if (history.join !== `inner`)
      rows.push({ keys, l: l.id, g: undefined, n: undefined })
  }
  if (history.join === `full`)
    for (const [g, values] of groups)
      if (left.every((l) => l.g !== g))
        rows.push({ keys, l: undefined, g, n: value(values) })
  return rows.map(describeGrouped).sort()
}

function groupedModel({ history, writes }: GroupedPlan) {
  const cuts = [
    {
      checkpoint: `after preload`,
      rows: groupedRows(history, history.left, history.right),
      left: history.left,
      right: history.right,
    },
    ...writes.map(({ checkpoint, left, right }) => ({
      checkpoint,
      rows: groupedRows(history, left, right),
      left,
      right,
    })),
  ]
  const reached = new Set<string>()
  for (const [index, { left, right }] of cuts.entries()) {
    const groups = new Set(right.map((row) => row.g))
    const unmatched = left.some((l) => !groups.has(l.g))
    if (history.join !== `inner` && unmatched) {
      reached.add(`unmatched left row`)
      if (history.aggregate.startsWith(`coalesce`))
        reached.add(`coalesce beside a missing group`)
    }
    if (left.some((l) => groups.has(l.g))) reached.add(`matched group`)
    if (
      history.join === `full` &&
      [...groups].some((g) => left.every((l) => l.g !== g))
    )
      reached.add(`missing left`)
    const before = cuts[index - 1]
    if (before) {
      const earlier = new Set(before.right.map((row) => row.g))
      if ([...earlier].some((g) => !groups.has(g))) reached.add(`group empties`)
      if (
        right.some(
          (row, at) => row.g !== before.right[at]!.g && earlier.has(row.g),
        )
      )
        reached.add(`group gains a row`)
    }
  }
  return { cuts, reached }
}

let groupedSerial = 0
async function driveGrouped(
  { history, writes }: GroupedPlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const serial = groupedSerial++
  const left = createCollection(
    mockSyncCollectionOptions<GroupedLeft>({
      id: `join-grouped-left-${serial}`,
      getKey: (row) => row.id,
      initialData: history.left.map((row) => ({ ...row })),
    }),
  )
  const right = createCollection(
    mockSyncCollectionOptions<GroupedRight>({
      id: `join-grouped-right-${serial}`,
      getKey: (row) => row.id,
      initialData: history.right.map((row) => ({ ...row })),
    }),
  )
  const aggregate = (r: { id: unknown; v: unknown }) =>
    history.aggregate === `count`
      ? count(r.id as never)
      : history.aggregate === `sum`
        ? sum(r.v as never)
        : history.aggregate === `coalesce count`
          ? coalesce(count(r.id as never), 0)
          : coalesce(sum(r.v as never), 0)
  const build = () =>
    createLiveQueryCollection((q) => {
      const groups = q
        .from({ r: right })
        .groupBy(({ r }) => r.g)
        .select(({ r }) => ({ g: r.g, n: aggregate(r) }))
      return q
        .from({ l: left })
        .join({ s: groups }, ({ l, s }) => eq(l.g, s.g), history.join)
        .select(({ l, s }) => ({ l: l.id, g: s.g, n: s.n }))
    })
  // The query is built inside the cleanup scope, so both sources clean up
  // even when building it throws.
  let live: ReturnType<typeof build> | undefined
  const snapshot = (current: ReturnType<typeof build>, checkpoint: string) =>
    observe(
      checkpoint,
      current.toArray
        .map((row) => {
          const record = row as unknown as Record<string, unknown>
          return describeGrouped({
            keys: Object.keys(record)
              .filter((key) => !key.startsWith(`$`))
              .sort(),
            l: record.l,
            g: record.g,
            n: record.n,
          })
        })
        .sort(),
    )
  await withOracleCleanup(async () => {
    let current: ReturnType<typeof build>
    try {
      current = build()
      live = current
      await current.preload()
    } catch (error) {
      rethrowOracleFailure(error)
      observe(`after preload`, asProductionError(error))
      return
    }
    snapshot(current, `after preload`)
    for (const { side, value, checkpoint } of writes) {
      const collection = (side === `left` ? left : right) as typeof right
      collection.utils.begin()
      collection.utils.write({ type: `update`, value: { ...value } as never })
      collection.utils.commit()
      snapshot(current, checkpoint)
    }
  }, [
    () => live?.cleanup(),
    () => Promise.all([left.cleanup(), right.cleanup()]),
  ])
}

function checkGrouped(
  _plan: GroupedPlan,
  trace: ReadonlyArray<Observation>,
  { cuts }: ReturnType<typeof groupedModel>,
): Verdict {
  for (const [index, { checkpoint, rows }] of cuts.entries()) {
    const cut = trace[index]
    if (cut && isErrorObservation(cut.value))
      return errorViolation(
        cut.checkpoint,
        groupedProperty,
        cut.value,
        `joined rows`,
      )
    if (cut?.checkpoint !== checkpoint)
      return violation(
        checkpoint,
        `expected a snapshot, got ${cut?.checkpoint}`,
        groupedProperty,
      )
    const wrong = differs(
      checkpoint,
      groupedProperty,
      cut.value,
      rows,
      `the joined rows differ from the grouped-subquery model`,
    )
    if (wrong) return wrong
  }
  if (trace.length !== cuts.length)
    return violation(
      `trace`,
      `the driver recorded ${trace.length} snapshots for ${cuts.length} cuts`,
      groupedProperty,
    )
  return pass
}

const GROUPED_STATES = [
  `matched group`,
  `unmatched left row`,
  `coalesce beside a missing group`,
  `missing left`,
  `group empties`,
  `group gains a row`,
] as const

// The shared suite's nested-aggregates case: three people, issues on the
// first two, and a person with none, whose coalesced count stays undefined.
const suiteCase: GroupedHistory = {
  join: `left`,
  aggregate: `coalesce count`,
  left: [
    { id: `a`, g: 0 },
    { id: `b`, g: 1 },
    { id: `c`, g: 2 },
  ],
  right: [
    { id: `r1`, g: 0, v: 1 },
    { id: `r2`, g: 1, v: 1 },
    { id: `r3`, g: 0, v: 1 },
  ],
  changes: [],
}

describe(`joined result key oracle: grouped subquery`, () => {
  oracleProperty({
    id: groupedProperty,
    law: {
      statement: `Each left row joined to a grouped subquery retains one public row with its group's aggregate after preload and synced group changes; a left or full join keeps an unmatched left row with own undefined group fields, coalesce included, and a full join keeps each unmatched group.`,
      authority: `docs/guides/live-queries.md, Joins and Left Join (the joined side is optional), and the key contract above.`,
      limits: `Two sources, one grouped subquery on the right with count, sum or coalesce around either, up to four rows a side, three groups and three synced group changes. Keys and change messages are judged by the pair campaign.`,
    },
    owns: [
      `src/query/compiler/joins.ts#processJoins`,
      `src/query/compiler/group-by.ts#processGroupBy`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: {
      arbitrary: groupedHistoryArbitrary,
      runs: 60,
      fixedSeeds: [2611],
      states: GROUPED_STATES,
      constructed: [
        {
          name: `a group empties under a coalesced left join`,
          enters: [
            `matched group`,
            `unmatched left row`,
            `coalesce beside a missing group`,
            `group empties`,
            `group gains a row`,
          ],
          // Keep the base's other rows and values in group 2, apart from
          // the two groups the state needs; then move r2 out of group 1.
          build: (base: GroupedHistory): GroupedHistory => {
            const v = (id: string, fallback: number) =>
              base.right.find((row) => row.id === id)?.v ?? fallback
            return {
              ...base,
              join: `left`,
              aggregate: `coalesce count`,
              left: [
                { id: `a`, g: 0 },
                { id: `b`, g: 1 },
                ...base.left
                  .filter(({ id }) => id !== `a` && id !== `b`)
                  .map((row) => ({ ...row, g: 2 })),
              ],
              right: [
                { id: `r1`, g: 0, v: v(`r1`, 1) },
                { id: `r2`, g: 1, v: v(`r2`, 2) },
                ...base.right
                  .filter(({ id }) => id !== `r1` && id !== `r2`)
                  .map((row) => ({ ...row, g: 2 })),
              ],
              changes: [{ side: `right`, index: 1, g: 0 }],
            }
          },
        },
        {
          name: `an unmatched group in a full join`,
          enters: [`missing left`, `unmatched left row`, `matched group`],
          build: (base: GroupedHistory): GroupedHistory => ({
            ...base,
            join: `full`,
            left: [{ id: `a`, g: 0 }],
            right: [{ id: `r1`, g: 1, v: 3 }],
            changes: [{ side: `right`, index: 0, g: 0 }],
          }),
        },
      ],
      fixed: [
        { name: `the suite's nested-aggregates case`, history: suiteCase },
      ],
    },
    resolve: groupedPlan,
    model: groupedModel,
    reached: (_plan, _trace, expected) => expected.reached,
    driver: driveGrouped,
    check: checkGrouped,
    calibrations: [
      {
        name: `a missing group gets coalesce's default`,
        law: groupedProperty,
        history: { fixed: `the suite's nested-aggregates case` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry, index) =>
            index === 0
              ? {
                  ...entry,
                  value: (entry.value as Array<string>).map((row) =>
                    row.includes(`l=string:c`)
                      ? `[g,l,n] l=string:c g=undefined n=number:0`
                      : row,
                  ),
                }
              : entry,
          ),
      },
      {
        name: `an unmatched left row is dropped`,
        law: groupedProperty,
        history: { fixed: `the suite's nested-aggregates case` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry, index) =>
            index === 0
              ? {
                  ...entry,
                  value: (entry.value as Array<string>).filter(
                    (row) => !row.includes(`l=string:c`),
                  ),
                }
              : entry,
          ),
      },
    ],
  })
})
