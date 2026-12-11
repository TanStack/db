/**
 * Filtered subscriptions publish exactly the TRUE rows and the corresponding
 * insert/update/delete messages at subscription and committed-transaction
 * checkpoints. Current snapshots must judge those same rows. This owner covers
 * Collection filtering and index optimization through those public APIs.
 *
 * ```ts
 * collection.subscribeChanges(callback, { whereExpression }) // → only matching rows and their entry/update/exit messages
 * collection.currentStateAsChanges({ where }) // → current matching rows after each transaction
 * collection.currentStateAsChanges({ where, optimizedOnly: true }) // → the same rows when an equality conjunct is indexed
 * ```
 *
 * An update from v='b' to v='a' enters eq(v,'a') by INSERT. Recording only the
 * resulting key set cannot distinguish a wrongly labeled UPDATE. Similarly,
 * an initial indexed snapshot cannot judge a bucket after its members change.
 *
 * SQL WHERE keeps only TRUE under Kleene logic. The evaluator contract in
 * src/query/compiler/evaluators.ts specifies nullish UNKNOWN, NaN equality and
 * Date/timestamp equality. The subscription contract turns entry into insert,
 * a touched retained member into update, and exit into delete. A subscriber
 * without initial state sees a matching row only after a later source write
 * touches it. No-op publication remains the change-event history owner's law.
 *
 * expectedTruth and expectedVisible independently compute membership. Callback
 * messages follow from the previous and next expected membership plus keys
 * changed by the source transaction. The comparison ignores independent-key
 * event order, while retaining duplicate messages. It also compares the full
 * key set reconstructed from callbacks and each live-query Collection.
 *
 * Histories compose eq/not/and/or over one scalar or virtual field. They use
 * nullable strings, booleans, numbers, NaN and a valid Date; source transactions
 * insert, update, delete and reuse keys. Snapshot histories can retain pending
 * optimistic inserts. The generated grammar keeps its existing size limits.
 * Constructed conjunction histories move members in and out before snapshots.
 *
 * Every history uses an unindexed Collection, BasicIndex, BTreeIndex, and a
 * built-in BTreeIndex whose custom comparator groups non-null values together.
 * Comparator-group order never changes exact WHERE equality. Each path checks
 * live queries, initial/noninitial subscribers and peer filters; direct and
 * eligible optimized-only snapshots run after subscription and every write.
 * A separate manual-index receiver uses those same comparisons for root
 * $hasPendingWrites predicates after public Basic/BTree index installation.
 * Stored-field indexes and an unindexed source remain legal controls; a
 * virtual predicate gains no index-availability or scan-cost requirement.
 * Calibrations reject wrong event types, stale snapshots, comparator-peer leaks
 * and omitted constructed receiving paths.
 *
 * The exact-bucket grammar below additionally checks scalar eq/in membership
 * and public index work across physical null placement and direction. A
 * homogeneous number/Date/nullish scalar and merged range companion checks
 * snapshots and initial filtered subscriptions.
 * This controlled-source oracle does not establish real-provider scheduling,
 * general IN/range/LIKE semantics beyond those grammars, structural/Temporal/binary values, joins, ordering,
 * optimistic updates/deletes, truncate or replay. Existing structural, join,
 * optimistic and lifecycle oracle owners judge those separate contracts.
 */
import fc from 'fast-check'
import { describe, expect, vi } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  and,
  eq,
  gt,
  gte,
  inArray,
  like,
  lt,
  lte,
  not,
  or,
} from '../../src/query/builder/functions.js'
import { PropRef, Value } from '../../src/query/ir.js'
import { createLiveQueryCollection } from '../../src/query/index.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import { oracleProperty } from '../oracle-config.js'
import { retainOracleCleanupObservation } from '../oracle-cleanup.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import {
  indexReaderCapabilityViolation,
  registerWhereOptimizerResultHistories,
} from './where-optimizer-result-oracle.js'
import { registerWhereMembershipBoundaryHistories } from './where-membership-boundary-oracle.js'
import { registerWhereMutableCapabilityHistories } from './where-mutable-capability-oracle.js'
import {
  MISSING,
  fieldEq,
  irPredicate,
  recordVisibleKeys,
} from './where-predicate-support.js'
import {
  PREFIXED,
  equivalentFieldValues,
  expectedEquality,
  expectedTruth,
  expectedVisible,
  fixedChangeHistories,
  fixedHistories,
  fixedPrefilteredSnapshot,
  historyArbitrary,
  literalValues,
  settledModelRow,
} from './where-predicate-publication-model-oracle.js'
import type {
  FieldValue,
  Operand,
  Predicate,
  Row,
} from './where-predicate-support.js'
import type { BasicExpression } from '../../src/query/ir.js'
import type { StringCollationConfig, SyncConfig } from '../../src/types.js'
import type { BasicIndexOptions } from '../../src/indexes/basic-index.js'
import type { IndexOperation } from '../../src/indexes/base-index.js'
import type {
  History,
  ModelRow,
  SeedRow,
} from './where-predicate-publication-model-oracle.js'

const property = `where-predicate.publication`

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------

type RefLike = Record<string, unknown>

function builderOperand(operand: Operand, row: RefLike): unknown {
  switch (operand.kind) {
    case `field`:
      return row.v
    case `literal`:
      return operand.value === MISSING ? undefined : operand.value
    case `virtual`:
      return row[operand.name]
  }
}

function builderPredicate(
  predicate: Predicate,
  row: RefLike,
): BasicExpression<boolean> {
  switch (predicate.kind) {
    case `eq`:
      return eq(
        builderOperand(predicate.left, row) as never,
        builderOperand(predicate.right, row) as never,
      )
    case `not`:
      return not(builderPredicate(predicate.arg, row))
    case `and`:
      return and(
        builderPredicate(predicate.args[0], row),
        builderPredicate(predicate.args[1], row),
      )
    case `or`:
      return or(
        builderPredicate(predicate.args[0], row),
        builderPredicate(predicate.args[1], row),
      )
  }
}

function sourceRow(id: string, v: FieldValue): Row {
  return v === MISSING ? { id } : { id, v }
}

// A direct equality conjunct on v can use the index created by this
// driver, even when the full predicate still needs to filter the result.
function hasIndexedConjunct(predicate: Predicate): boolean {
  if (predicate.kind === `and`) {
    return predicate.args.some(hasIndexedConjunct)
  }
  return (
    predicate.kind === `eq` &&
    ((predicate.left.kind === `field` && predicate.right.kind === `literal`) ||
      (predicate.right.kind === `field` && predicate.left.kind === `literal`))
  )
}

type Consumer =
  | `live query`
  | `subscriber with initial state`
  | `subscriber without initial state`
  | `direct snapshot`
  | `index-only snapshot`
  | `peer ${string}`

// Peers share one field with different literals, plus one on a second field,
// so each change must reach exactly the peers whose predicate it can satisfy.
const peerPredicates: ReadonlyArray<Predicate> = [
  ...[`a`, `b`, PREFIXED, true, false].map(fieldEq),
  {
    kind: `eq`,
    left: { kind: `virtual`, name: `$hasPendingWrites` },
    right: { kind: `literal`, value: false },
  },
]

type Message = { key: string; type: `insert` | `update` | `delete` }
type Fault =
  | `entering-update`
  | `stale-snapshot`
  | `comparator-peer`
  | `empty virtual-index snapshot`
  | `missing-state:${string}`
type IndexPath = {
  name: string
  indexType?: typeof BasicIndex | typeof BTreeIndex
  grouped?: boolean
  field?: `v` | `$hasPendingWrites`
  installationState?: string
  comparisonState?: string
}
const indexPaths: Array<IndexPath> = [
  { name: `scan` },
  { name: `BasicIndex`, indexType: BasicIndex },
  { name: `BTreeIndex`, indexType: BTreeIndex },
  { name: `BTreeIndex comparator group`, indexType: BTreeIndex, grouped: true },
]
const transitionState = (path: IndexPath) =>
  `${path.name} conjunction snapshots after membership changes`
const transitionStates = indexPaths.map(transitionState)
const requiredStates = new WeakMap<History, ReadonlyArray<string>>()

// Expected callback messages are the difference between independently matched
// consumer memberships. A touched retained member is an update; independent
// key order and batching are deliberately not part of this judgment.
function expectedMessages(
  previous: ReadonlySet<string>,
  next: ReadonlySet<string>,
  changed: ReadonlySet<string>,
): Array<Message> {
  return [...new Set([...previous, ...next])]
    .flatMap((key): Array<Message> =>
      !next.has(key)
        ? [{ key, type: `delete` }]
        : !previous.has(key)
          ? [{ key, type: `insert` }]
          : changed.has(key)
            ? [{ key, type: `update` }]
            : [],
    )
    .sort((a, b) => a.key.localeCompare(b.key) || a.type.localeCompare(b.type))
}

type Observation = {
  checkpoint: string
  consumer: Consumer
  keys: Array<string>
  messages?: Array<Message>
}

let collectionSerial = 0

async function observeHistory(
  history: History,
  path: IndexPath,
  fault?: Fault,
): Promise<{
  observations: Array<Observation>
  model: Array<Observation>
  reached: Array<string>
}> {
  const { indexType } = path
  const reached = new Set<string>()
  const seeds: Array<SeedRow & { id: string }> =
    history.kind === `snapshot`
      ? history.rows.map((seed, index) => ({ ...seed, id: `r${index}` }))
      : history.rows.map((v, index) => ({
          v,
          optimistic: false,
          id: `r${index}`,
        }))
  const collection = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `where-publication-${collectionSerial++}`,
      getKey: (row) => row.id,
      initialData: seeds
        .filter((seed) => !seed.optimistic)
        .map((seed) => sourceRow(seed.id, seed.v)),
    }),
  )
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: collection })
      .where(({ row }) =>
        builderPredicate(history.predicate, row as unknown as RefLike),
      ),
  )
  const modelRows = new Map<string, ModelRow>(
    seeds.map((seed) => [
      seed.id,
      {
        ...settledModelRow(seed.id, seed.v),
        $hasPendingWrites: seed.optimistic,
        $origin: seed.optimistic ? `local` : `remote`,
      },
    ]),
  )
  const touched = new Set<string>()
  const withInitial = new Set<string | number>()
  const withoutInitial = new Set<string | number>()
  const messages = new Map<Consumer, Array<Message>>()
  const previousMembership = new Map<Consumer, Set<string>>()
  const observations: Array<Observation> = []
  const model: Array<Observation> = []
  const record = (
    checkpoint: string,
    consumer: Consumer,
    keys: Iterable<string | number>,
    predicate: Predicate = history.predicate,
  ) => {
    observations.push({
      checkpoint,
      consumer,
      keys: [...keys].map(String).sort(),
    })
    model.push({
      checkpoint,
      consumer,
      keys: expectedVisible(
        predicate,
        modelRows,
        consumer === `subscriber without initial state` ? touched : undefined,
      ),
    })
  }
  const peers = peerPredicates.map((predicate) => ({
    predicate,
    visible: new Set<string | number>(),
  }))
  const callback = (consumer: Consumer, visible: Set<string | number>) => {
    const pending: Array<Message> = []
    messages.set(consumer, pending)
    const updateKeys = recordVisibleKeys(visible)
    return (changes: Parameters<typeof updateKeys>[0]) => {
      pending.push(
        ...changes.map(({ key, type }) => ({
          key: String(key),
          type:
            fault === `entering-update` && type === `insert`
              ? (`update` as const)
              : type,
        })),
      )
      updateKeys(changes)
    }
  }
  let crossedMembership = false
  const recordCallback = (
    checkpoint: string,
    consumer: Consumer,
    visible: Set<string | number>,
    changed: ReadonlySet<string>,
    predicate = history.predicate,
  ) => {
    record(checkpoint, consumer, visible, predicate)
    const expected = new Set(model.at(-1)!.keys)
    const wanted = expectedMessages(
      previousMembership.get(consumer) ?? new Set(),
      expected,
      changed,
    )
    observations.at(-1)!.messages = messages
      .get(consumer)!
      .splice(0)
      .sort(
        (a, b) => a.key.localeCompare(b.key) || a.type.localeCompare(b.type),
      )
    model.at(-1)!.messages = wanted
    previousMembership.set(consumer, expected)
    if (consumer === `subscriber with initial state`) {
      crossedMembership =
        wanted.some(({ type }) => type === `insert`) &&
        wanted.some(({ type }) => type === `delete`)
    }
  }
  const recordSubscribers = (
    checkpoint: string,
    changed: ReadonlySet<string> = new Set(),
  ) => {
    record(checkpoint, `live query`, live.keys())
    recordCallback(
      checkpoint,
      `subscriber with initial state`,
      withInitial,
      changed,
    )
    recordCallback(
      checkpoint,
      `subscriber without initial state`,
      withoutInitial,
      changed,
    )
    for (const peer of peers) {
      recordCallback(
        checkpoint,
        `peer ${describePredicate(peer.predicate)}`,
        peer.visible,
        changed,
        peer.predicate,
      )
    }
  }
  const initialSnapshots = new Map<Consumer, Array<string>>()
  const recordSnapshots = (checkpoint: string) => {
    const where = irPredicate(history.predicate)
    for (const optimizedOnly of [false, true]) {
      if (
        optimizedOnly &&
        !(indexType && hasIndexedConjunct(history.predicate))
      )
        continue
      const consumer = optimizedOnly ? `index-only snapshot` : `direct snapshot`
      const snapshot = collection.currentStateAsChanges({
        where,
        optimizedOnly,
      })
      oracleAssertion(`${path.name} ${checkpoint} ${consumer}`, () =>
        expect(snapshot).toBeDefined(),
      )
      let keys = snapshot!.map(({ key }) => String(key))
      if (fault === `stale-snapshot` && initialSnapshots.has(consumer))
        keys = initialSnapshots.get(consumer)!
      if (fault === `comparator-peer` && path.grouped) {
        const peer = [...modelRows.values()].find(
          (row) =>
            row.v !== null &&
            row.v !== MISSING &&
            expectedTruth(history.predicate, row) === false,
        )
        if (peer) keys = [...new Set([...keys, peer.id])]
      }
      if (
        fault === `empty virtual-index snapshot` &&
        path.field === `$hasPendingWrites`
      )
        keys = []
      if (!initialSnapshots.has(consumer)) initialSnapshots.set(consumer, keys)
      record(checkpoint, consumer, keys)
      if (
        checkpoint !== `after subscribe` &&
        crossedMembership &&
        history.predicate.kind === `and` &&
        hasIndexedConjunct(history.predicate) &&
        (!indexType || optimizedOnly)
      ) {
        const matching = expectedVisible(history.predicate, modelRows)
        if (matching.length > 0 && matching.length < modelRows.size)
          reached.add(transitionState(path))
      }
    }
  }

  const subscriptions: Array<{ unsubscribe: () => void }> = []
  await withOracleCleanup(async () => {
    await collection.stateWhenReady()
    if (indexType) {
      const index =
        path.field === `$hasPendingWrites`
          ? collection.createIndex((row) => row.$hasPendingWrites, {
              indexType,
            })
          : collection.createIndex((row) => row.v, {
              indexType,
              ...(path.grouped ? { options: { compareFn: () => 0 } } : {}),
            })
      // This records public admission and a truthful native EQ capability.
      // It does not ask the optimizer to choose this reader.
      if (
        path.installationState &&
        collection.indexes.get(index.id) === index &&
        index.supports(`eq`)
      )
        reached.add(path.installationState)
    }
    // Pending optimistic inserts stay local: the adapter's onInsert awaits a
    // sync acknowledgement that this history never sends.
    for (const seed of seeds.filter((entry) => entry.optimistic)) {
      collection.insert(sourceRow(seed.id, seed.v))
    }
    await live.preload()
    subscriptions.push(
      collection.subscribeChanges(
        callback(`subscriber with initial state`, withInitial),
        {
          includeInitialState: true,
          whereExpression: irPredicate(history.predicate),
        },
      ),
      collection.subscribeChanges(
        callback(`subscriber without initial state`, withoutInitial),
        {
          whereExpression: irPredicate(history.predicate),
        },
      ),
      ...peers.map((peer) =>
        collection.subscribeChanges(
          callback(`peer ${describePredicate(peer.predicate)}`, peer.visible),
          {
            includeInitialState: true,
            whereExpression: irPredicate(peer.predicate),
          },
        ),
      ),
    )
    recordSubscribers(`after subscribe`)
    recordSnapshots(`after subscribe`)

    if (history.kind === `changes`) {
      let nextKey = 0
      // Keys deleted by an earlier transaction may be reinserted. Reinsertion
      // in the deleting transaction is a net change outside this grammar.
      const deletedKeys: Array<string> = []
      for (const [step, operations] of history.transactions.entries()) {
        collection.utils.begin()
        const updatedKeys = new Set<string>()
        const changed = new Set<string>()
        const reusableKeys = [...deletedKeys]
        for (const operation of operations) {
          const keys = [...modelRows.keys()]
          if (operation.type === `insert`) {
            const reused =
              operation.reuse !== undefined && reusableKeys.length > 0
                ? reusableKeys.splice(
                    operation.reuse % reusableKeys.length,
                    1,
                  )[0]!
                : undefined
            if (reused !== undefined) {
              deletedKeys.splice(deletedKeys.indexOf(reused), 1)
            }
            const id = reused ?? `n${nextKey++}`
            collection.utils.write({
              type: `insert`,
              value: sourceRow(id, operation.v),
            })
            modelRows.set(id, settledModelRow(id, operation.v))
            touched.add(id)
            changed.add(id)
            continue
          }
          // Targets name a current key; an empty Collection has none.
          if (keys.length === 0) continue
          const id = keys[operation.target % keys.length]!
          if (operation.type === `delete`) {
            collection.utils.write({ type: `delete`, value: { id } })
            modelRows.delete(id)
            touched.delete(id)
            deletedKeys.push(id)
            changed.add(id)
            continue
          }
          if (
            updatedKeys.has(id) ||
            equivalentFieldValues(modelRows.get(id)!.v, operation.v)
          ) {
            continue
          }
          updatedKeys.add(id)
          // Synced updates merge fields, so a missing field is written as an
          // explicit undefined; both are UNKNOWN operands.
          collection.utils.write({
            type: `update`,
            value: { id, v: operation.v === MISSING ? undefined : operation.v },
          })
          modelRows.set(id, settledModelRow(id, operation.v))
          touched.add(id)
          changed.add(id)
        }
        collection.utils.commit()
        recordSubscribers(`after transaction ${step}`, changed)
        recordSnapshots(`after transaction ${step}`)
      }
    }
  }, [
    () => {
      for (const subscription of subscriptions) subscription.unsubscribe()
    },
    () => live.cleanup(),
    () => collection.cleanup(),
  ])
  return { observations, model, reached: [...reached] }
}

async function runHistory(
  history: History,
  observe: (checkpoint: string, value: unknown) => void = () => {},
  fault?: Fault,
  paths: ReadonlyArray<IndexPath> = indexPaths,
): Promise<void> {
  const reached = new Set<string>()
  for (const path of paths) {
    const result = await observeHistory(history, path, fault)
    // New receiving paths retain plain actual rows/messages for replay. The
    // existing model and whole-consumer comparison below remain the judgment.
    if (path.comparisonState)
      for (const observation of result.observations)
        observe(`manual virtual consumer`, {
          path: path.name,
          ...observation,
          keys: [...observation.keys],
          messages: observation.messages?.map((message) => ({ ...message })),
        })
    oracleAssertion(
      `${path.name} path for ${describePredicate(history.predicate)}`,
      () => expect(result.observations).toEqual(result.model),
    )
    // The comparison above has judged every original consumer observation.
    // A reached transaction cut records the new receiver only after it ran.
    if (
      path.comparisonState &&
      result.observations.some(
        (entry) =>
          entry.checkpoint === `after transaction 1` &&
          entry.consumer === `direct snapshot`,
      )
    )
      result.reached.push(path.comparisonState)
    for (const state of result.reached) {
      if (fault !== `missing-state:${state}`) {
        reached.add(state)
        observe(`reach`, state)
      }
    }
  }
  const required = requiredStates.get(history)
  if (required)
    oracleAssertion(`constructed snapshot paths`, () =>
      expect([...reached]).toEqual(expect.arrayContaining([...required])),
    )
}

/**
 * Manual index admission cannot change computed virtual WHERE membership.
 * The public createIndex callback admits a root virtual reference; its stored
 * index data need not be an eligible shortcut for that computed property.
 *
 * These histories use the existing expectedTruth/expectedVisible model and
 * runHistory comparison. Settled rows have $hasPendingWrites false before and
 * after sync writes, regardless of their authored numeric v fields. A raw
 * undefined bucket cannot substitute for that computed false value.
 *
 * The scan route and a native index on v are adjacent legal controls. Native
 * Basic/BTree readers truthfully advertise EQ; no custom capability override
 * or unsupported delegated operation is supplied. Only ordinary consumers
 * run for the virtual predicate, so conservative index refusal remains legal.
 */
const manualVirtualProperty = `where-predicate.manual-virtual-index`
const manualVirtualPaths = [
  {
    name: `manual scan`,
    comparisonState: `manual scan virtual consumers compared after writes`,
  },
  {
    name: `manual BasicIndex stored field`,
    indexType: BasicIndex,
    field: `v`,
    installationState: `manual BasicIndex stored index installed`,
    comparisonState: `manual BasicIndex stored-index virtual consumers compared after writes`,
  },
  {
    name: `manual BTreeIndex stored field`,
    indexType: BTreeIndex,
    field: `v`,
    installationState: `manual BTreeIndex stored index installed`,
    comparisonState: `manual BTreeIndex stored-index virtual consumers compared after writes`,
  },
  {
    name: `manual BasicIndex virtual field`,
    indexType: BasicIndex,
    field: `$hasPendingWrites`,
    installationState: `manual BasicIndex root virtual index installed`,
    comparisonState: `manual BasicIndex virtual consumers compared after writes`,
  },
  {
    name: `manual BTreeIndex virtual field`,
    indexType: BTreeIndex,
    field: `$hasPendingWrites`,
    installationState: `manual BTreeIndex root virtual index installed`,
    comparisonState: `manual BTreeIndex virtual consumers compared after writes`,
  },
] as const satisfies ReadonlyArray<IndexPath>
type ManualVirtualPath = (typeof manualVirtualPaths)[number]
type ManualVirtualHistory = {
  path: ManualVirtualPath[`name`]
  rows: Array<number>
  replacement: number
  inserted: number
  needle: boolean
  reversedOperands: boolean
}
const manualVirtualArbitrary: fc.Arbitrary<ManualVirtualHistory> = fc.record({
  path: fc.constantFrom(...manualVirtualPaths.map((path) => path.name)),
  rows: fc.array(fc.integer({ min: -10, max: 10 }), {
    minLength: 1,
    maxLength: 4,
  }),
  replacement: fc.integer({ min: -10, max: 10 }),
  inserted: fc.integer({ min: -10, max: 10 }),
  needle: fc.boolean(),
  reversedOperands: fc.boolean(),
})
const manualVirtualStates = (path: IndexPath): Array<string> => [
  ...(path.installationState ? [path.installationState] : []),
  path.comparisonState!,
]
const manualVirtualRequired = new WeakMap<
  ManualVirtualHistory,
  ReadonlyArray<string>
>()

// The generated data changes source contents, not the model's virtual rule.
// Each built false predicate starts with a nonempty TRUE set. The source
// update varies a value; the next transaction exchanges one key for a new key,
// so stale snapshots and initial/noninitial subscriptions remain distinguishable.
function manualVirtualScenario(drawn: ManualVirtualHistory): History {
  const virtual: Operand = { kind: `virtual`, name: `$hasPendingWrites` }
  const literal: Operand = { kind: `literal`, value: drawn.needle }
  return {
    kind: `changes`,
    rows: [...drawn.rows],
    predicate: {
      kind: `eq`,
      left: drawn.reversedOperands ? literal : virtual,
      right: drawn.reversedOperands ? virtual : literal,
    },
    transactions: [
      [{ type: `update`, target: 0, v: drawn.replacement }],
      [
        { type: `delete`, target: 0 },
        { type: `insert`, v: drawn.inserted },
      ],
    ],
  }
}
const manualVirtualConstructions = manualVirtualPaths.map((path) => ({
  name: `${path.name} receives a nonempty settled virtual predicate`,
  enters: manualVirtualStates(path),
  build: (base: ManualVirtualHistory): ManualVirtualHistory => {
    const built: ManualVirtualHistory = {
      ...base,
      path: path.name,
      rows: [...base.rows],
      needle: false,
      replacement: base.rows[0] === 10 ? 9 : base.rows[0]! + 1,
    }
    manualVirtualRequired.set(built, manualVirtualStates(path))
    return built
  },
}))

// The check is `runHistory`: it runs each generated history unindexed, with a
// BasicIndex, and with ordinary/custom-comparator BTreeIndex paths. It compares
// callback types and every consumer's key set with independent expectations
// after each checkpoint. The model is `expectedTruth`, the Kleene
// evaluator, and `expectedVisible`, which adds the touched-row rule for a
// subscriber without initial state. The named and generated properties reach
// them; the witness tests in where-predicate-publication.test.ts do not. The
// model calibration, which runs no production, is in
// where-predicate-publication-model.test.ts. The model, grammar, and named
// histories live in where-predicate-publication-model-oracle.ts.

function describeValue(value: FieldValue): string {
  if (value === MISSING) return `<missing>`
  if (typeof value === `string`) return JSON.stringify(value)
  if (value instanceof Date) return `Date(${value.getTime()})`
  return String(value)
}

function describePredicate(predicate: Predicate): string {
  const operand = (o: Operand) =>
    o.kind === `field`
      ? `v`
      : o.kind === `virtual`
        ? o.name
        : describeValue(o.value)
  switch (predicate.kind) {
    case `eq`:
      return `eq(${operand(predicate.left)}, ${operand(predicate.right)})`
    case `not`:
      return `not(${describePredicate(predicate.arg)})`
    case `and`:
    case `or`:
      return `${predicate.kind}(${predicate.args.map(describePredicate).join(`, `)})`
  }
}

// ---------------------------------------------------------------------------
// Refinement check and calibration
// ---------------------------------------------------------------------------

const namedFixedHistories = new Map(
  [...fixedHistories, fixedPrefilteredSnapshot, ...fixedChangeHistories].map(
    (history): [string, History] => [
      `publishes TRUE rows for ${history.kind} history ${describePredicate(history.predicate)}`,
      history,
    ],
  ),
)

// Every construction changes one matching and one nonmatching row in the
// same transaction. Generated values, extra rows, and later transactions vary;
// all four receiving paths must observe this crossing, including exact buckets
// inside a custom comparator's single non-null ordering group.
function constructTransition(history: History): History {
  const values =
    history.kind === `changes` ? history.rows : history.rows.map(({ v }) => v)
  const target =
    values.find(
      (value) =>
        value !== null &&
        literalValues.some((literal) => Object.is(literal, value)),
    ) ?? `a`
  const other =
    typeof target === `boolean` ? !target : target === `a` ? `b` : `a`
  const built: History = {
    kind: `changes`,
    rows: [target, other, ...values.slice(0, 3)],
    predicate: { kind: `and`, args: [fieldEq(target), fieldEq(target)] },
    transactions: [
      [
        { type: `update`, target: 0, v: other },
        { type: `update`, target: 1, v: target },
      ],
      ...(history.kind === `changes` ? history.transactions.slice(0, 5) : []),
    ],
  }
  requiredStates.set(built, transitionStates)
  return built
}
const transitionConstruction = `a generated equality conjunction changes membership before snapshots`

describe(`WHERE predicate publication oracle`, () => {
  // The law, independent model and whole-consumer comparison are unchanged.
  // Only the public manual-index receiving path and its input grammar differ.
  oracleProperty({
    id: manualVirtualProperty,
    law: {
      statement: `Filtered consumers publish exactly the TRUE rows and their entry/update/exit messages; snapshots reflect that predicate after subscription and each source transaction.`,
      authority: `The SQL three-valued filtering and subscription contract stated at the start of this owner; docs/guides/live-queries.md: computed read-only virtual properties; VirtualRowProps and the public createIndex callback type.`,
      limits: `Ready core Collections with one to four ordinary numeric stored rows, root $hasPendingWrites EQ, two sync transactions, scan and public native Basic/BTree manual indexes on v or the root virtual field. No optimized-only availability, index-choice, scan-cost, optimistic, adapter or lifecycle extension.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/basic-index.ts',
      'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: {
      arbitrary: manualVirtualArbitrary,
      runs: 25,
      fixedSeeds: [20_261_204],
      states: manualVirtualPaths.flatMap(manualVirtualStates),
      constructed: manualVirtualConstructions,
    },
    resolve: (drawn: ManualVirtualHistory) => {
      const history = manualVirtualScenario(drawn)
      const required = manualVirtualRequired.get(drawn)
      if (required) requiredStates.set(history, required)
      return { history, path: drawn.path }
    },
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(manualVirtualProperty, plan, observe, () =>
        runHistory(plan.history, observe, undefined, [
          manualVirtualPaths.find((path) => path.name === plan.path)!,
        ]),
      ),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `rejects a raw virtual bucket that omits computed false rows`,
        law: manualVirtualProperty,
        history: {
          constructed: `manual BasicIndex virtual field receives a nonempty settled virtual predicate`,
        },
        driver: (plan, observe) =>
          recordAssertionJudgment(manualVirtualProperty, plan, observe, () =>
            runHistory(plan.history, observe, `empty virtual-index snapshot`, [
              manualVirtualPaths.find((path) => path.name === plan.path)!,
            ]),
          ),
      },
      ...manualVirtualPaths.flatMap((path) =>
        manualVirtualStates(path).map((state) => ({
          name: `rejects missing receiving state: ${state}`,
          law: manualVirtualProperty,
          history: {
            constructed: `${path.name} receives a nonempty settled virtual predicate`,
          },
          driver: (
            plan: { history: History; path: ManualVirtualHistory[`path`] },
            observe: (checkpoint: string, value: unknown) => void,
          ) =>
            recordAssertionJudgment(manualVirtualProperty, plan, observe, () =>
              runHistory(plan.history, observe, `missing-state:${state}`, [
                manualVirtualPaths.find((entry) => entry.name === plan.path)!,
              ]),
            ),
        })),
      ),
    ],
  })

  // Keep the independent Kleene model and compare every receiving path. The adapter records data and retains assertion
  // diagnostics separately; setup and cleanup errors remain driver errors.
  oracleProperty({
    id: property,
    law: {
      statement: `Filtered consumers publish exactly the TRUE rows and their entry/update/exit messages; snapshots reflect that predicate after subscription and each source transaction.`,
      authority: `The SQL three-valued filtering and subscription contract stated at the start of this owner.`,
      limits: `The bounded predicate and source-transaction grammar on scan, BasicIndex, BTreeIndex and custom comparator-group BTree paths; callback type/key and snapshot membership, without cleanup or restart histories.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/basic-index.ts',
      'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: {
      arbitrary: historyArbitrary,
      runs: 80,
      fixedSeeds: [44_500_301],
      fixed: [
        {
          name: `a source update enters an equality subscription`,
          history: {
            kind: `changes`,
            rows: [`b`],
            predicate: fieldEq(`a`),
            transactions: [[{ type: `update`, target: 0, v: `a` }]],
          },
        },
        {
          name: `exactly distinct strings share a comparator group`,
          history: {
            kind: `changes`,
            rows: [`A`, `a`],
            predicate: { kind: `and`, args: [fieldEq(`A`), fieldEq(`A`)] },
            transactions: [
              [
                { type: `update`, target: 0, v: `a` },
                { type: `update`, target: 1, v: `A` },
              ],
            ],
          },
        },
      ],
      states: transitionStates,
      constructed: [
        {
          name: transitionConstruction,
          enters: transitionStates,
          build: constructTransition,
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan: { history: History }, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        runHistory(plan.history, observe),
      ),
    check: forwardAssertionJudgment,
    calibrations: [
      ...(
        [
          `entering-update`,
          `stale-snapshot`,
          `comparator-peer`,
          ...transitionStates.map((state) => `missing-state:${state}` as const),
        ] as const
      ).map((fault) => ({
        name: `rejects ${fault}`,
        law: property,
        history: { constructed: transitionConstruction },
        driver: (
          plan: { history: History },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(property, plan, observe, () =>
            runHistory(plan.history, observe, fault),
          ),
      })),
    ],
  })

  // The named histories hold `MISSING` and Date values, which the generated
  // grammar cannot take back and which are not enumerated history data. Each
  // is named by its old test name and replays through the same `runHistory`.
  oracleProperty({
    id: `where-predicate.publication-fixed`,
    law: {
      statement: `Filtered consumers publish exactly the TRUE rows and their entry/update/exit messages; snapshots reflect that predicate after subscription and each source transaction.`,
      authority: `The SQL three-valued filtering and subscription contract stated at the start of this owner.`,
      limits: `Named regressions that the generated predicate grammar cannot take back; each is replayed through the same driver and comparison.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/basic-index.ts',
      'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: [...namedFixedHistories.keys()],
    label: (name) => name,
    resolve: (name) => ({ history: namedFixedHistories.get(name)! }),
    model: recordedAssertionJudgment,
    driver: (plan: { history: History }, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        runHistory(plan.history, observe),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * Exact eq/in membership does not depend on null placement or direction.
 * A built-in exact bucket for the same field and string collation remains
 * applicable with either physical ordering. Nullish WHERE operands stay
 * UNKNOWN; an index cannot turn them into TRUE.
 *
 * Authority: this owner's equality law, the IN evaluator contract, and
 * ARCHITECTURE.md Work. Only exact bucket eligibility changes. This grants
 * no broader ordered/range eligibility or collation compatibility.
 *
 * The independent expectedEquality model judges both scan and indexed public
 * snapshots and initial filtered subscriptions, before and after a numeric
 * 2/string "2" bucket swap. Lookup counts and both installed-row traversals
 * record bucket access, scans and the exact stored keys read through get.
 * Key selectivity remains diagnostic; no numeric keyed-read budget or zero-
 * unrelated-read promise is asserted.
 * Differently configured indexes remain observed inputs: any correct plan is
 * allowed. The no-scan work claim applies only where a matching index exists.
 * WHERE has default nulls:first; Collection config exposes string collation,
 * not default null placement. Authored order nulls:first/last belongs to the
 * neighboring order-selection owner.
 */
type PlacementHistory = {
  index: `BasicIndex` | `BTreeIndex`
  nulls: `first` | `last`
  direction: `asc` | `desc`
  operation: `eq` | `in`
  collation: `locale` | `lexical` | `custom`
  available: `matching` | `incompatible only` | `matching later`
  firstReceiver: PlacementReceiver
  capabilityRegistry?: PlacementCapabilityRegistry
  operandOrder?: `field-first` | `literal-first`
  needle: string | number | null | undefined
  members: Array<string | number | null | undefined>
  extra: Array<string | number | null | undefined>
}
const placementValue = fc.oneof(
  fc.integer({ min: -4, max: 4 }),
  fc.constantFrom(`2`, `A`, `a`, PREFIXED, null, undefined, Number.NaN),
)
const placementArbitrary: fc.Arbitrary<PlacementHistory> = fc
  .record({
    index: fc.constantFrom(`BasicIndex` as const, `BTreeIndex` as const),
    nulls: fc.constantFrom(`first` as const, `last` as const),
    direction: fc.constantFrom(`asc` as const, `desc` as const),
    operation: fc.constantFrom(`eq` as const, `in` as const),
    collation: fc.constantFrom(
      `locale` as const,
      `lexical` as const,
      `custom` as const,
    ),
    available: fc.constantFrom(
      `matching` as const,
      `incompatible only` as const,
      `matching later` as const,
    ),
    firstReceiver: fc.constantFrom(
      `direct snapshot` as const,
      `index-only snapshot` as const,
      `initial subscriber` as const,
    ),
    capabilityRegistry: fc.option(
      fc.record({
        order: fc.constantFrom(
          `incapable first` as const,
          `capable first` as const,
        ),
        capable: fc.constantFrom(`eq only` as const, `in only` as const),
      }),
      { nil: undefined },
    ),
    needle: placementValue,
    members: fc.array(placementValue, { maxLength: 5 }),
    extra: fc.array(placementValue, { minLength: 4, maxLength: 18 }),
  })
  .filter(
    (drawn) =>
      // Keep records directly reconstructible by fast-check. The capability
      // registry is legal only for the focused native storage/options below;
      // no output mapping repairs an invalid capability configuration.
      drawn.capabilityRegistry === undefined ||
      (drawn.index === `BasicIndex` &&
        drawn.direction === `asc` &&
        drawn.collation === `lexical` &&
        drawn.available === `matching` &&
        // An eq reader cannot be served by an in-only index. IN may use either
        // the in operation or a sequence of exact eq operations.
        (drawn.operation === `in` ||
          drawn.capabilityRegistry.capable === `eq only`)),
  )
type PlacementRoute = Pick<
  PlacementHistory,
  `index` | `nulls` | `direction` | `operation` | `collation` | `available`
>
const placementRoutes: Array<PlacementRoute> = (
  [`BasicIndex`, `BTreeIndex`] as const
).flatMap((index) =>
  ([`first`, `last`] as const).flatMap((nulls) =>
    ([`asc`, `desc`] as const).flatMap((direction) =>
      ([`eq`, `in`] as const).flatMap((operation) =>
        ([`locale`, `lexical`, `custom`] as const).flatMap((collation) =>
          ([`matching`, `incompatible only`, `matching later`] as const).map(
            (available) => ({
              index,
              nulls,
              direction,
              operation,
              collation,
              available,
            }),
          ),
        ),
      ),
    ),
  ),
)
const placementReceivers = [
  `direct snapshot`,
  `index-only snapshot`,
  `initial subscriber`,
] as const
type PlacementReceiver = (typeof placementReceivers)[number]
type PlacementFault =
  | `extra scan`
  | `wrong membership`
  | `missing receiver:${PlacementReceiver}`
  | { missing: string }
  | `wrong operand order`
  | `forbidden delegated operation`
const placementRouteName = (h: PlacementRoute) =>
  `${h.index} ${h.nulls} ${h.direction} ${h.operation} ${h.collation} ${h.available}`
const placementState = (h: PlacementRoute, receiver: PlacementReceiver) =>
  `${placementRouteName(h)} through ${receiver}`
/**
 * Public custom indexes may advertise a proper subset of IndexOperation.
 * These BasicIndex subclasses keep native storage/equality semantics and set
 * their public supportedOperations during construction. lookup rejects calls
 * outside that declared surface. No production method or signal is replaced.
 * IN has two independently valid receiving capabilities: in itself, or eq
 * used once per member. Exact registration order must not force a source scan
 * when either usable reader exists later in the same-options registry.
 */
function placementCapabilityIndex(operations: ReadonlyArray<IndexOperation>) {
  return class PlacementCapabilityIndex extends BasicIndex<string> {
    constructor(
      id: number,
      expression: BasicExpression,
      name?: string,
      options?: BasicIndexOptions,
    ) {
      super(id, expression, name, options)
      this.supportedOperations.clear()
      for (const operation of operations)
        this.supportedOperations.add(operation)
    }
    override lookup(operation: IndexOperation, value: unknown): Set<string> {
      if (!this.supports(operation))
        throw new Error(`Unsupported custom index operation: ${operation}`)
      return super.lookup(operation, value)
    }
  }
}
const PlacementRangeOnlyIndex = placementCapabilityIndex([
  `gt`,
  `gte`,
  `lt`,
  `lte`,
])
const PlacementEqOnlyIndex = placementCapabilityIndex([`eq`])
const PlacementInOnlyIndex = placementCapabilityIndex([`in`])
type PlacementCapabilityRegistry = {
  order: `incapable first` | `capable first`
  capable: `eq only` | `in only`
}
const placementCapabilityState = (
  h: PlacementHistory,
  receiver: PlacementReceiver,
) =>
  `${placementRouteName(h)} with ${h.capabilityRegistry!.order} ${h.capabilityRegistry!.capable} capability through ${receiver}`
const placementRequiredStates = (h: PlacementHistory) => [
  ...placementReceivers.map((receiver) => placementState(h, receiver)),
  ...(h.capabilityRegistry
    ? placementReceivers.map((receiver) =>
        placementCapabilityState(h, receiver),
      )
    : []),
]
// Only the exact-capability boundary is added here: BasicIndex storage, lexical
// strings, ascending direction, both physical null placements. Each of the
// three receiving cuts is first once, so a pre-edit RED at one API cannot hide
// another API. These are fresh constructions inside the existing history grammar.
const placementCapabilityCases: Array<
  Pick<PlacementHistory, `operation`> & PlacementCapabilityRegistry
> = [
  { operation: `eq`, order: `incapable first`, capable: `eq only` },
  { operation: `eq`, order: `capable first`, capable: `eq only` },
  { operation: `in`, order: `incapable first`, capable: `in only` },
  { operation: `in`, order: `capable first`, capable: `in only` },
  { operation: `in`, order: `incapable first`, capable: `eq only` },
  { operation: `in`, order: `capable first`, capable: `eq only` },
]
const placementCapabilityConstructions = ([`first`, `last`] as const).flatMap(
  (nulls) =>
    placementCapabilityCases.flatMap(({ operation, order, capable }) =>
      placementReceivers.map((firstReceiver) => {
        const route: PlacementHistory = {
          index: `BasicIndex`,
          nulls,
          direction: `asc`,
          operation,
          collation: `lexical`,
          available: `matching`,
          firstReceiver,
          capabilityRegistry: { order, capable },
          needle: 2,
          members: [],
          extra: [],
        }
        return {
          name: `${placementCapabilityState(route, firstReceiver)} first`,
          enters: placementReceivers.map((receiver) =>
            placementCapabilityState(route, receiver),
          ),
          build: (drawn: PlacementHistory): PlacementHistory => ({
            ...drawn,
            ...route,
            capabilityRegistry: { order, capable },
            members: drawn.members.filter((value) => value !== `2`),
            extra: [...drawn.extra],
          }),
        }
      }),
    ),
)
const placementCapabilityStates = [
  ...new Set(placementCapabilityConstructions.flatMap((c) => c.enters)),
]
const placementCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const placementOtherCompare = (a: string, b: string) =>
  a < b ? -1 : a > b ? 1 : 0
function placementCollation(
  h: PlacementHistory,
  compatible: boolean,
): StringCollationConfig {
  if (h.collation === `custom`)
    return {
      stringSort: `custom`,
      compare: compatible ? placementCompare : placementOtherCompare,
    }
  return {
    stringSort: compatible
      ? h.collation
      : h.collation === `locale`
        ? `lexical`
        : `locale`,
  }
}
/**
 * EQ is symmetric under this owner's independent type/value equality. A
 * literal-first predicate owes the same TRUE rows as field-first EQ. An
 * eligible native equality reader also retains the existing no-scan Work law.
 * This property shares runPlacement and wanted(); it adds no optimizer-result
 * availability promise. Only ordinary snapshots and initial subscribers run.
 *
 * A receiving-route state combines the index family, operand order, first
 * ordinary API and declared reader arrangement. It is a test abstraction,
 * not a production optimizer state. Registration and actual invocation facts
 * must establish it after the row, Work and capability comparisons succeed.
 * Physical direction, null placement and collation remain generated inputs;
 * the constructed minimum applies to the 28 receiving-route projections.
 *
 * Finite needles [-4,4] always have a TRUE source row at r2. The existing
 * numeric/string swap, nullish/NaN/string controls and 64 far rows stay shared.
 * The unsupported-only grammar has real range-only BasicIndex storage with
 * ascending lexical options. Literal-first IN is excluded because IN is not
 * symmetric. No candidate, key-read or legitimate-lookup quota is imposed.
 */
const placementOrdinaryReceivers = [
  `direct snapshot`,
  `initial subscriber`,
] as const
type PlacementOrdinaryReceiver = (typeof placementOrdinaryReceivers)[number]
type PlacementEqualityArrangement =
  `matching` | `matching later` | `incompatible only` | `unsupported only`
type PlacementEqualityOrder = `field-first` | `literal-first`
type PlacementEqualityHistory = Omit<
  PlacementHistory,
  | `available`
  | `firstReceiver`
  | `needle`
  | `capabilityRegistry`
  | `operandOrder`
  | `operation`
> & {
  operation: `eq`
  operandOrder: PlacementEqualityOrder
  firstReceiver: PlacementOrdinaryReceiver
  needle: number
  readerArrangement: PlacementEqualityArrangement
}
type PlacementEqualityRoute = Pick<
  PlacementEqualityHistory,
  `index` | `operandOrder` | `firstReceiver` | `readerArrangement`
>
type PlacementOrdinaryProfile = {
  kind: `ordinary equality`
  arrangement: PlacementEqualityArrangement
  operandOrder: PlacementEqualityOrder
  firstReceiver: PlacementOrdinaryReceiver
  state: string
}
const placementEqualityCommon = {
  nulls: fc.constantFrom(`first` as const, `last` as const),
  operation: fc.constant(`eq` as const),
  operandOrder: fc.constantFrom(
    `field-first` as const,
    `literal-first` as const,
  ),
  firstReceiver: fc.constantFrom(...placementOrdinaryReceivers),
  needle: fc.integer({ min: -4, max: 4 }),
  members: fc.array(placementValue, { maxLength: 5 }),
  extra: fc.array(placementValue, { minLength: 4, maxLength: 18 }),
}
const placementEqualityArbitrary: fc.Arbitrary<PlacementEqualityHistory> =
  fc.oneof(
    fc.record({
      ...placementEqualityCommon,
      index: fc.constantFrom(`BasicIndex` as const, `BTreeIndex` as const),
      direction: fc.constantFrom(`asc` as const, `desc` as const),
      collation: fc.constantFrom(
        `locale` as const,
        `lexical` as const,
        `custom` as const,
      ),
      readerArrangement: fc.constantFrom(
        `matching` as const,
        `matching later` as const,
        `incompatible only` as const,
      ),
    }),
    fc.record({
      ...placementEqualityCommon,
      index: fc.constant(`BasicIndex` as const),
      direction: fc.constant(`asc` as const),
      collation: fc.constant(`lexical` as const),
      readerArrangement: fc.constant(`unsupported only` as const),
    }),
  )
const placementEqualityRoutes: Array<PlacementEqualityRoute> = (
  [`field-first`, `literal-first`] as const
).flatMap((operandOrder) =>
  placementOrdinaryReceivers.flatMap((firstReceiver) => [
    ...([`BasicIndex`, `BTreeIndex`] as const).flatMap((index) =>
      ([`matching`, `matching later`, `incompatible only`] as const).map(
        (readerArrangement) => ({
          index,
          operandOrder,
          firstReceiver,
          readerArrangement,
        }),
      ),
    ),
    {
      index: `BasicIndex` as const,
      operandOrder,
      firstReceiver,
      readerArrangement: `unsupported only` as const,
    },
  ]),
)
const placementEqualityState = (h: PlacementEqualityRoute) =>
  `${h.index} ${h.operandOrder} ${h.readerArrangement} first through ${h.firstReceiver}`
const placementEqualityConstructions = placementEqualityRoutes.map((route) => ({
  name: placementEqualityState(route),
  enters: [placementEqualityState(route)],
  build: (drawn: PlacementEqualityHistory): PlacementEqualityHistory => ({
    ...drawn,
    ...route,
    ...(route.readerArrangement === `unsupported only`
      ? { direction: `asc` as const, collation: `lexical` as const }
      : {}),
    members: [...drawn.members],
    extra: [...drawn.extra],
  }),
}))
const placementEqualityId = `where-predicate.exact-bucket-operand-order`
type PlacementEqualityPlan = { history: PlacementEqualityHistory }
const placementEqualityLaw = (checkpoint: string, h: PlacementEqualityRoute) =>
  `${placementEqualityId}: ${h.operandOrder} ${h.firstReceiver}: ${checkpoint}`
function placementEqualityJudgment(
  plan: PlacementEqualityPlan,
  trace: Parameters<typeof recordedAssertionJudgment>[1],
) {
  const verdict = recordedAssertionJudgment(plan, trace)
  return verdict.kind === `pass`
    ? verdict
    : {
        ...verdict,
        // Keep facet/checkpoint and first API in the shrink identity. The original
        // marked comparison Error remains the identical cause object.
        law: placementEqualityLaw(verdict.checkpoint, plan.history),
      }
}
function drivePlacementEquality(
  plan: PlacementEqualityPlan,
  observe: (checkpoint: string, value: unknown) => void,
  fault?: PlacementFault,
) {
  const h = plan.history
  return recordAssertionJudgment(placementEqualityId, plan, observe, () =>
    runPlacement(
      {
        ...h,
        // available is the legacy fixture field. The explicit ordinary profile
        // distinguishes unsupported compatible storage from an eligible reader.
        available:
          h.readerArrangement === `unsupported only`
            ? `matching`
            : h.readerArrangement,
      },
      observe,
      fault,
      {
        kind: `ordinary equality`,
        arrangement: h.readerArrangement,
        operandOrder: h.operandOrder,
        firstReceiver: h.firstReceiver,
        state: placementEqualityState(h),
      },
    ),
  )
}
async function runPlacement(
  h: PlacementHistory,
  observe: (checkpoint: string, value: unknown) => void,
  fault?: PlacementFault,
  ordinaryProfile?: PlacementOrdinaryProfile,
): Promise<void> {
  type PlacementRow = { id: string; v: unknown }
  const model = new Map<string, PlacementRow>(
    [
      2,
      `2`,
      h.needle,
      null,
      undefined,
      Number.NaN,
      `A`,
      `a`,
      PREFIXED,
      ...h.extra,
      ...Array.from({ length: 64 }, (_, i) => 1000 + i),
    ].map((v, i): [string, PlacementRow] => [`r${i}`, { id: `r${i}`, v }]),
  )
  const make = (suffix: string) =>
    createCollection(
      mockSyncCollectionOptions<PlacementRow>({
        id: `placement-${collectionSerial++}-${suffix}`,
        getKey: (row) => row.id,
        initialData: [...model.values()],
        autoIndex: `off`,
        defaultStringCollation: placementCollation(h, true),
      }),
    )
  const scanSource = make(`scan`),
    indexedSource = make(`indexed`)
  const restores: Array<() => void> = [],
    subscriptions: Array<{ unsubscribe: () => void }> = []
  const subscribers = new Map<string, Set<string | number>>(),
    reached = new Set<string>()
  let visits = 0,
    applicableLookups = 0,
    incompatibleLookups = 0
  const registeredCapabilities: Array<{
    capability: string
    supportsEq: boolean
    supportsIn: boolean
    matchesField: boolean
    matchesCompareOptions: boolean
  }> = []
  const capabilityRegistryIsInstalled = () => {
    const registry = h.capabilityRegistry
    if (!registry) return false
    const expectedOrder =
      registry.order === `incapable first`
        ? [`incapable`, registry.capable]
        : [registry.capable, `incapable`]
    return (
      registeredCapabilities.length === 2 &&
      registeredCapabilities.every(
        (entry, position) =>
          entry.capability === expectedOrder[position] &&
          entry.matchesField &&
          entry.matchesCompareOptions &&
          entry.supportsEq === (entry.capability === `eq only`) &&
          entry.supportsIn === (entry.capability === `in only`),
      )
    )
  }
  const keyedReads: Array<string | number> = []
  const applicable =
    h.available !== `incompatible only` &&
    ordinaryProfile?.arrangement !== `unsupported only`
  const targetInvocations: Array<{
    receiver: PlacementReceiver
    checkpoint: string
    optimizedOnly: boolean
  }> = []
  const directedRegistrations: Array<{
    family: `BasicIndex` | `BTreeIndex` | undefined
    restricted: boolean
    compatible: boolean
    matchesField: boolean
    matchesCompareOptions: boolean
    supportsEq: boolean
  }> = []
  const capabilityCalls: Array<{
    method: `supports` | `lookup`
    operation: IndexOperation
    role: `restricted` | `native`
    allowed: ReadonlyArray<IndexOperation>
  }> = []
  const wanted = () =>
    [...model.values()]
      .filter((row) =>
        (h.operation === `eq` ? [h.needle] : [h.needle, ...h.members]).some(
          (value) => expectedEquality(row.v, value) === true,
        ),
      )
      .map((row) => row.id)
      .sort()
  const actualOperandOrder =
    fault === `wrong operand order`
      ? h.operandOrder === `literal-first`
        ? `field-first`
        : `literal-first`
      : (h.operandOrder ?? `field-first`)
  const where =
    h.operation === `eq`
      ? actualOperandOrder === `literal-first`
        ? eq(new Value(h.needle), new PropRef([`v`]))
        : eq(new PropRef([`v`]), h.needle)
      : inArray(new PropRef([`v`]), [h.needle, ...h.members])
  // Inspect the authored IR itself. The optimizer's operand classifier never
  // supplies expected equality or the directed receiving-state evidence.
  const predicateName = where.type === `func` ? where.name : undefined
  const predicateArgs = where.type === `func` ? where.args : []
  const irOrder =
    predicateArgs[0] instanceof Value &&
    predicateArgs[1] instanceof PropRef &&
    predicateArgs[1].path.length === 1 &&
    predicateArgs[1].path[0] === `v` &&
    Object.is(predicateArgs[0].value, h.needle)
      ? `literal-first`
      : predicateArgs[0] instanceof PropRef &&
          predicateArgs[0].path.length === 1 &&
          predicateArgs[0].path[0] === `v` &&
          predicateArgs[1] instanceof Value &&
          Object.is(predicateArgs[1].value, h.needle)
        ? `field-first`
        : undefined
  if (ordinaryProfile)
    observe(`authored equality operands`, {
      name: predicateName,
      positions: predicateArgs.map((arg) => arg.type),
      needle: h.needle,
      actualOrder: irOrder,
      declaredOrder: ordinaryProfile.operandOrder,
    })
  const keys = (source: typeof indexedSource, optimizedOnly = false) =>
    source
      .currentStateAsChanges({ where, optimizedOnly })
      ?.map((row) => String(row.key))
      .sort()
  const reset = () => {
    visits = applicableLookups = incompatibleLookups = 0
    keyedReads.length = 0
    capabilityCalls.length = 0
  }
  const physicalCut = (receiver: PlacementReceiver, checkpoint: string) => {
    const probes = h.operation === `eq` ? [h.needle] : [h.needle, ...h.members]
    // Nullish exact buckets may be read before the WHERE predicate rejects
    // them. All other relevant source rows follow the independent equality.
    const relevantKeys = new Set(
      [...model.values()]
        .filter((row) =>
          probes.some((value) =>
            value == null
              ? row.v == null
              : expectedEquality(row.v, value) === true,
          ),
        )
        .map((row) => row.id),
    )
    observe(`physical read`, {
      checkpoint,
      receiver,
      matchingIndexExists: applicable,
      applicableLookups,
      differentlyConfiguredLookups: incompatibleLookups,
      installedRowsExamined: visits,
      keyedRowsRead: [...keyedReads],
      relatedStoredKeys: [...relevantKeys].sort(),
      unrelatedStoredKeysRead: [
        ...new Set(keyedReads.filter((key) => !relevantKeys.has(String(key)))),
      ].sort(),
    })
    const nativeEqualityReaderRegistered = directedRegistrations.some(
      (entry) =>
        !entry.restricted &&
        entry.family === h.index &&
        entry.matchesField &&
        entry.matchesCompareOptions &&
        entry.supportsEq,
    )
    if (applicable && (!ordinaryProfile || nativeEqualityReaderRegistered))
      oracleAssertion(`${checkpoint} ${receiver} bounded index work`, () => {
        expect(visits + (fault === `extra scan` ? model.size + 1 : 0)).toBe(0)
        // Keyed reads stay diagnostic. The current Work authority does not
        // specify zero unrelated value reads or an exact numeric read budget.
      })
    if (ordinaryProfile) {
      // This is advertised-operation conformance, not a quota on valid calls.
      // Snapshot fallback can catch a reader error; the invocation remains here.
      const calls = [
        ...capabilityCalls,
        ...(fault === `forbidden delegated operation`
          ? [
              {
                method: `lookup` as const,
                operation: `like` as const,
                role: `restricted` as const,
                allowed: [`eq`] as const,
              },
            ]
          : []),
      ]
      observe(`delegated equality operations`, { checkpoint, receiver, calls })
      oracleAssertion(`${checkpoint} ${receiver} advertised capability`, () => {
        for (const call of calls)
          expect(
            indexReaderCapabilityViolation(
              `${checkpoint} ${receiver}`,
              call,
              call.allowed,
            ),
          ).toBeUndefined()
      })
      const expectedRegistrations =
        ordinaryProfile.arrangement === `matching later` ? 2 : 1
      const registrationMatches =
        directedRegistrations.length === expectedRegistrations &&
        directedRegistrations.every(
          (entry, position) =>
            entry.family === h.index &&
            entry.matchesField &&
            entry.restricted ===
              (ordinaryProfile.arrangement === `unsupported only`) &&
            entry.compatible ===
              (ordinaryProfile.arrangement === `matching later`
                ? position === 1
                : ordinaryProfile.arrangement !== `incompatible only`) &&
            entry.matchesCompareOptions === entry.compatible &&
            entry.supportsEq ===
              (ordinaryProfile.arrangement !== `unsupported only`),
        )
      const first = targetInvocations[0]
      // The route state combines declared receiving order, actual IR and
      // registration facts, plus the row/Work/capability comparisons above.
      if (
        checkpoint === `initial` &&
        receiver === ordinaryProfile.firstReceiver &&
        first?.receiver === receiver &&
        first.checkpoint === `initial` &&
        first.optimizedOnly === false &&
        predicateName === `eq` &&
        irOrder === ordinaryProfile.operandOrder &&
        registrationMatches &&
        wanted().length > 0 &&
        !(typeof fault === `object` && fault.missing === ordinaryProfile.state)
      ) {
        reached.add(ordinaryProfile.state)
        observe(`reach`, ordinaryProfile.state)
      }
      return
    }
    if (
      checkpoint === `initial` &&
      !(fault === `missing receiver:${receiver}`)
    ) {
      const states = [
        placementState(h, receiver),
        ...(h.capabilityRegistry && capabilityRegistryIsInstalled()
          ? [placementCapabilityState(h, receiver)]
          : []),
      ]
      for (const state of states)
        if (!(typeof fault === `object` && fault.missing === state)) {
          reached.add(state)
          observe(`reach`, state)
        }
    }
  }
  await withOracleCleanup(async () => {
    await scanSource.stateWhenReady()
    await indexedSource.stateWhenReady()
    const add = (
      compatible: boolean,
      capability?: `incapable` | `eq only` | `in only`,
    ) => {
      const index = indexedSource.createIndex((row) => row.v, {
        indexType:
          capability === `incapable`
            ? PlacementRangeOnlyIndex
            : capability === `eq only`
              ? PlacementEqOnlyIndex
              : capability === `in only`
                ? PlacementInOnlyIndex
                : h.index === `BasicIndex`
                  ? BasicIndex
                  : BTreeIndex,
        options: {
          compareOptions: {
            ...placementCollation(h, compatible),
            nulls: h.nulls,
            direction: h.direction,
          },
        },
      })
      const registration = {
        capability: capability ?? `native`,
        supportsEq: index.supports(`eq`),
        supportsIn: index.supports(`in`),
        matchesField: index.matchesField([`v`]),
        matchesCompareOptions: index.matchesCompareOptions({
          ...placementCollation(h, true),
          direction: h.direction,
          nulls: h.nulls,
        }),
      }
      registeredCapabilities.push(registration)
      observe(`exact index registration`, { ...registration, compatible })
      if (ordinaryProfile) {
        const directedRegistration = {
          family:
            index instanceof BTreeIndex
              ? (`BTreeIndex` as const)
              : index instanceof BasicIndex
                ? (`BasicIndex` as const)
                : undefined,
          restricted: index instanceof PlacementRangeOnlyIndex,
          compatible,
          matchesField: registration.matchesField,
          matchesCompareOptions: registration.matchesCompareOptions,
          supportsEq: registration.supportsEq,
        }
        directedRegistrations.push(directedRegistration)
        observe(`ordinary equality index registration`, {
          ...directedRegistration,
          className: index.constructor.name,
          nulls: h.nulls,
          direction: h.direction,
          collation: h.collation,
          allowedOperations:
            capability === `incapable`
              ? [`gt`, `gte`, `lt`, `lte`]
              : [`eq`, `in`, `gt`, `gte`, `lt`, `lte`],
        })
        const supports = index.supports.bind(index)
        const supportSpy = vi
          .spyOn(index, `supports`)
          .mockImplementation((operation) => {
            capabilityCalls.push({
              method: `supports`,
              operation,
              role: capability === `incapable` ? `restricted` : `native`,
              allowed:
                capability === `incapable`
                  ? [`gt`, `gte`, `lt`, `lte`]
                  : [`eq`, `in`, `gt`, `gte`, `lt`, `lte`],
            })
            return supports(operation)
          })
        restores.push(() => supportSpy.mockRestore())
      }
      const lookup = index.lookup.bind(index)
      const spy = vi.spyOn(index, `lookup`).mockImplementation((...args) => {
        if (ordinaryProfile)
          capabilityCalls.push({
            method: `lookup`,
            operation: args[0],
            role: capability === `incapable` ? `restricted` : `native`,
            allowed:
              capability === `incapable`
                ? [`gt`, `gte`, `lt`, `lte`]
                : [`eq`, `in`, `gt`, `gte`, `lt`, `lte`],
          })
        if (compatible && capability !== `incapable`) applicableLookups++
        else incompatibleLookups++
        return lookup(...args)
      })
      restores.push(() => spy.mockRestore())
    }
    if (ordinaryProfile?.arrangement === `unsupported only`) {
      add(true, `incapable`)
    } else if (h.capabilityRegistry) {
      if (h.capabilityRegistry.order === `incapable first`)
        add(true, `incapable`)
      add(true, h.capabilityRegistry.capable)
      if (h.capabilityRegistry.order === `capable first`) add(true, `incapable`)
    } else {
      if (h.available !== `matching`) add(false)
      if (applicable) add(true)
    }
    const get = indexedSource.get.bind(indexedSource)
    indexedSource.get = (key) => {
      if (model.has(String(key))) keyedReads.push(key)
      return get(key)
    }
    restores.push(() => {
      indexedSource.get = get
    })
    const entries = indexedSource.entries.bind(indexedSource)
    indexedSource.entries = function* () {
      for (const entry of entries()) {
        visits++
        yield entry
      }
    }
    restores.push(() => {
      indexedSource.entries = entries
    })
    const stored = indexedSource._state.visitEntriesPassing.bind(
      indexedSource._state,
    )
    indexedSource._state.visitEntriesPassing = function (prefilter, visit) {
      stored((row) => {
        visits++
        return prefilter(row)
      }, visit)
    }
    restores.push(() => {
      indexedSource._state.visitEntriesPassing = stored
    })
    const snapshot = (checkpoint: string, optimizedOnly: boolean) => {
      oracleAssertion(`${checkpoint} scan model`, () =>
        expect(keys(scanSource)).toEqual(wanted()),
      )
      reset()
      const receiver = optimizedOnly ? `index-only snapshot` : `direct snapshot`
      if (ordinaryProfile) {
        targetInvocations.push({ receiver, checkpoint, optimizedOnly })
        observe(`target equality invocation`, targetInvocations.at(-1))
      }
      const actual = ordinaryProfile
        ? keys(indexedSource, optimizedOnly)
        : undefined
      const observed =
        fault === `wrong membership`
          ? [`unknown key`]
          : ordinaryProfile
            ? actual
            : keys(indexedSource, optimizedOnly)
      oracleAssertion(`${checkpoint} ${receiver} model and scan`, () => {
        if (!optimizedOnly || applicable) expect(observed).toBeDefined()
        if (observed !== undefined) expect(observed).toEqual(wanted())
      })
      physicalCut(receiver, checkpoint)
    }
    const snapshots = (checkpoint: string) => {
      for (const optimizedOnly of ordinaryProfile ? [false] : [false, true])
        snapshot(checkpoint, optimizedOnly)
    }
    const initialSubscriber = () => {
      for (const [name, source] of [
        [`scan`, scanSource],
        [`indexed`, indexedSource],
      ] as const) {
        const visible = new Set<string | number>()
        subscribers.set(name, visible)
        reset()
        if (ordinaryProfile && name === `indexed`) {
          targetInvocations.push({
            receiver: `initial subscriber`,
            checkpoint: `initial`,
            optimizedOnly: false,
          })
          observe(`target equality invocation`, targetInvocations.at(-1))
        }
        subscriptions.push(
          source.subscribeChanges(recordVisibleKeys(visible), {
            whereExpression: where,
            includeInitialState: true,
          }),
        )
        oracleAssertion(`${name} initial subscriber`, () =>
          expect(
            fault === `wrong membership` &&
              ordinaryProfile &&
              name === `indexed`
              ? [`unknown key`]
              : [...visible].map(String).sort(),
          ).toEqual(wanted()),
        )
        if (name === `indexed`) physicalCut(`initial subscriber`, `initial`)
      }
    }
    // An unchanged implementation can fail the first compared API. Vary which
    // receiving cut runs first so its RED cannot hide the other APIs' defects.
    // A GREEN history still compares every cut before it changes the source.
    const initialOrder = [
      h.firstReceiver,
      ...(ordinaryProfile
        ? placementOrdinaryReceivers
        : placementReceivers
      ).filter((receiver) => receiver !== h.firstReceiver),
    ]
    observe(`initial receiving order`, initialOrder)
    for (const receiver of initialOrder) {
      if (ordinaryProfile && fault === `missing receiver:${receiver}`) continue
      if (receiver === `initial subscriber`) initialSubscriber()
      else snapshot(`initial`, receiver === `index-only snapshot`)
    }
    for (const source of [scanSource, indexedSource]) {
      source.utils.begin()
      source.utils.write({ type: `update`, value: { id: `r0`, v: `2` } })
      source.utils.write({ type: `update`, value: { id: `r1`, v: 2 } })
      source.utils.commit()
    }
    model.set(`r0`, { id: `r0`, v: `2` })
    model.set(`r1`, { id: `r1`, v: 2 })
    snapshots(`after exact-bucket swap`)
    for (const [name, visible] of subscribers)
      oracleAssertion(`${name} changed subscriber`, () =>
        expect([...visible].map(String).sort()).toEqual(wanted()),
      )
    oracleAssertion(`all exact-bucket receiving paths`, () =>
      expect([...reached]).toEqual(
        expect.arrayContaining(
          ordinaryProfile
            ? [ordinaryProfile.state]
            : placementRequiredStates(h),
        ),
      ),
    )
  }, [
    () => {
      for (const subscription of subscriptions) subscription.unsubscribe()
    },
    () => {
      for (const restore of restores.reverse()) restore()
    },
    () => indexedSource.cleanup(),
    () => scanSource.cleanup(),
  ])
}
oracleProperty({
  id: `where-predicate.exact-bucket-null-placement`,
  law: {
    statement: `Exact eq/in buckets serve public predicate reads independently of null placement and direction, preserving TRUE membership and avoiding source scans with a compatible field/collation index.`,
    authority: `This owner's equality law, compiler/in-evaluator-oracle.property.test.ts IN contract, ARCHITECTURE.md Work.`,
    limits: `Scalar number/string/nullish values, Basic/BTree indexes and operation-restricted BasicIndex subclasses, default WHERE nulls:first, lexical/locale/stable custom collation, initial subscriptions and one bucket swap. Capability constructions use ascending lexical BasicIndex storage with either null placement; eq uses eq-only, IN uses in-only or eq-only. Differently configured indexes may use any correct plan.`,
  },
  owns: [
    'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
    'src/utils/index-optimization.ts#optimizeIndexedComparison',
    'src/collection/change-events.ts#currentStateAsChanges',
  ],
  histories: {
    arbitrary: placementArbitrary,
    runs: 20,
    fixedSeeds: [20261201],
    states: [
      ...placementRoutes.flatMap((route) =>
        placementReceivers.map((receiver) => placementState(route, receiver)),
      ),
      ...placementCapabilityStates,
    ],
    // Availability is the fastest three-valued axis. Cycle on the next
    // axis, so all three first APIs occur among matching nulls:last routes.
    constructed: [
      ...placementRoutes.map((route, ordinal) => ({
        name: placementRouteName(route),
        enters: placementReceivers.map((receiver) =>
          placementState(route, receiver),
        ),
        build: (drawn: PlacementHistory): PlacementHistory => ({
          ...drawn,
          ...route,
          capabilityRegistry: undefined,
          firstReceiver:
            placementReceivers[
              Math.floor(ordinal / 3) % placementReceivers.length
            ]!,
          needle: 2,
          members: drawn.members.filter((value) => value !== `2`),
        }),
      })),
      ...placementCapabilityConstructions,
    ],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan: { history: PlacementHistory }, observe) =>
    recordAssertionJudgment(
      `where-predicate.exact-bucket-null-placement`,
      plan,
      observe,
      () => runPlacement(plan.history, observe),
    ),
  check: forwardAssertionJudgment,
  calibrations: [
    ...([`extra scan`, `wrong membership`] as const).map((fault) => ({
      name: `rejects ${fault}`,
      law: `where-predicate.exact-bucket-null-placement`,
      history: { constructed: placementRouteName(placementRoutes[0]!) },
      driver: (
        plan: { history: PlacementHistory },
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(
          `where-predicate.exact-bucket-null-placement`,
          plan,
          observe,
          () => runPlacement(plan.history, observe, fault),
        ),
    })),
    ...placementCapabilityConstructions.flatMap((construction) =>
      construction.enters.map((state) => ({
        name: `rejects missing ${state} from ${construction.name}`,
        law: `where-predicate.exact-bucket-null-placement`,
        history: { constructed: construction.name },
        driver: (
          plan: { history: PlacementHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(
            `where-predicate.exact-bucket-null-placement`,
            plan,
            observe,
            () => runPlacement(plan.history, observe, { missing: state }),
          ),
      })),
    ),
    // Each constructed route proves each receiver is actually required.
    ...placementRoutes.flatMap((route) =>
      placementReceivers.map((receiver) => {
        const fault = `missing receiver:${receiver}` as const
        return {
          name: `rejects missing ${placementState(route, receiver)}`,
          law: `where-predicate.exact-bucket-null-placement`,
          history: { constructed: placementRouteName(route) },
          driver: (
            plan: { history: PlacementHistory },
            observe: (checkpoint: string, value: unknown) => void,
          ) =>
            recordAssertionJudgment(
              `where-predicate.exact-bucket-null-placement`,
              plan,
              observe,
              () => runPlacement(plan.history, observe, fault),
            ),
        }
      }),
    ),
  ],
})

oracleProperty({
  id: `where-predicate.exact-bucket-operand-order`,
  law: {
    statement: `Both EQ operand orders preserve exact TRUE rows through ordinary snapshots and initial subscriptions; an eligible native EQ reader avoids installed-row scans, and delegated lookups respect declared capabilities.`,
    authority: `This owner's independent expectedEquality law, exact-bucket-null-placement Work contract, ARCHITECTURE.md Work and IndexReader supports/lookup interface.`,
    limits: `Finite numeric needles, existing scalar source rows, native Basic/BTree readers and a range-only BasicIndex control. Two ordinary first APIs and one shared numeric/string source swap. Physical options are generated, not a full constructed Cartesian minimum. No optimized-only availability, candidate tightness, call-count or keyed-read quota.`,
  },
  owns: [
    'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
    'src/utils/index-optimization.ts#optimizeIndexedComparison',
    'src/collection/change-events.ts#currentStateAsChanges',
    'src/collection/index.ts#CollectionImpl.subscribeChanges',
    'src/collection/changes.ts#CollectionChangesManager.subscribeChanges',
    'src/collection/subscription.ts#CollectionSubscription.requestSnapshot',
    'src/indexes/base-index.ts#BaseIndex.supports',
    'src/indexes/base-index.ts#BaseIndex.matchesField',
    'src/indexes/base-index.ts#BaseIndex.matchesCompareOptions',
    'src/indexes/basic-index.ts#BasicIndex.lookup',
    'src/indexes/basic-index.ts#BasicIndex.equalityLookup',
    'src/indexes/btree-index.ts#BTreeIndex.lookup',
    'src/indexes/btree-index.ts#BTreeIndex.equalityLookup',
  ],
  histories: {
    arbitrary: placementEqualityArbitrary,
    runs: 20,
    fixedSeeds: [20261203],
    bases: 5,
    states: placementEqualityRoutes.map(placementEqualityState),
    constructed: placementEqualityConstructions,
  },
  resolve: (history) => ({ history }),
  model: placementEqualityJudgment,
  driver: drivePlacementEquality,
  check: forwardAssertionJudgment,
  calibrations: [
    ...placementEqualityRoutes.flatMap((route) => [
      {
        name: `rejects omitted actual first API for ${placementEqualityState(route)}`,
        law: placementEqualityLaw(`all exact-bucket receiving paths`, route),
        history: { constructed: placementEqualityState(route) },
        driver: (
          plan: PlacementEqualityPlan,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          drivePlacementEquality(
            plan,
            observe,
            `missing receiver:${route.firstReceiver}`,
          ),
      },
      {
        name: `rejects wrong actual operand order for ${placementEqualityState(route)}`,
        law: placementEqualityLaw(`all exact-bucket receiving paths`, route),
        history: { constructed: placementEqualityState(route) },
        driver: (
          plan: PlacementEqualityPlan,
          observe: (checkpoint: string, value: unknown) => void,
        ) => drivePlacementEquality(plan, observe, `wrong operand order`),
      },
    ]),
    ...placementOrdinaryReceivers.flatMap((firstReceiver) => {
      const matching: PlacementEqualityRoute = {
        index: `BasicIndex`,
        operandOrder: `literal-first`,
        firstReceiver,
        readerArrangement: `matching`,
      }
      const unsupported: PlacementEqualityRoute = {
        ...matching,
        readerArrangement: `unsupported only`,
      }
      return (
        [
          {
            fault: `wrong membership`,
            route: matching,
            checkpoint:
              firstReceiver === `direct snapshot`
                ? `initial direct snapshot model and scan`
                : `indexed initial subscriber`,
          },
          {
            fault: `extra scan`,
            route: matching,
            checkpoint: `initial ${firstReceiver} bounded index work`,
          },
          {
            fault: `forbidden delegated operation`,
            route: unsupported,
            checkpoint: `initial ${firstReceiver} advertised capability`,
          },
        ] as const
      ).map(({ fault, route, checkpoint }) => ({
        name: `rejects ${fault} through ${firstReceiver}`,
        law: placementEqualityLaw(checkpoint, route),
        history: { constructed: placementEqualityState(route) },
        driver: (
          plan: PlacementEqualityPlan,
          observe: (checkpoint: string, value: unknown) => void,
        ) => drivePlacementEquality(plan, observe, fault),
      }))
    }),
  ],
})
/**
 * Numeric and valid-Date range snapshots contain exactly their non-nullish
 * matches, independently of physical direction and null placement. An index
 * for this homogeneous native field serves the predicate without scanning
 * unrelated installed rows (ARCHITECTURE.md Work). This is a WHERE membership
 * and work law; it does not prescribe an index callback or routing decision.
 *
 * The model stores millisecond numbers for Date histories and uses plain
 * comparisons. The driver alone constructs Date values and public predicate IR.
 * Every history replays the same scalar and merged-bound catalog through both
 * snapshot APIs and initial filtered subscribers before and after two keys cross its bounds. The Date interval
 * is GTE(t) AND LT(t+1ms), the public meaning of one Date boundary tie.
 *
 * Same-side bounds also pair a stronger inclusive boundary with a weaker
 * strict bound. A weaker strict bound cannot remove a row at the stronger
 * inclusive boundary, regardless of argument order. Equal-bound controls
 * retain the strict conjunct's meaning.
 *
 * Generated operand reversal and AND argument order preserve the model law.
 * Base constructions cover physical routes; targeted constructions put every
 * kind/family/API cut first on an opposite-null index so an early RED cannot
 * hide another required cut. Missing-state calibrations name each declared
 * construction/state. The older numeric gt/lt receiver states are retained.
 * This bounded owner does not claim invalid Dates, NaN range endpoints,
 * custom-only range semantics, structural values, or provider scheduling.
 * A native range index always exists; an additional callback index may precede
 * or follow it. Registration cannot change rows or justify an unrelated scan.
 * Actual index accesses and stored keys read are diagnostics, not route rules.
 */
const placementRangeFamilies = [
  `gt`,
  `gte`,
  `lt`,
  `lte`,
  `merged lower`,
  `merged upper`,
  `interval`,
  `merged inclusive lower`,
  `merged inclusive upper`,
] as const
type PlacementRangeFamily = (typeof placementRangeFamilies)[number]
const placementRangeReceivers = [
  `direct snapshot`,
  `optimized snapshot`,
  `initial subscriber`,
] as const
type PlacementRangeReceiver = (typeof placementRangeReceivers)[number]
// These are authored registry arrangements: one native range index, or that
// same index before/after a BasicIndex whose explicit callback disables ranges.
const placementRangeRegistries = [
  `native only`,
  `custom first`,
  `native first`,
] as const
type PlacementRangeRegistry = (typeof placementRangeRegistries)[number]
type PlacementRangeHistory = {
  index: `BasicIndex` | `BTreeIndex`
  nulls: `first` | `last`
  direction: `asc` | `desc`
  kind: `number` | `Date`
  registry: PlacementRangeRegistry
  firstFamily: PlacementRangeFamily
  firstReceiver: PlacementRangeReceiver
  reversedOperands: boolean
  reversedArguments: boolean
  lowerSlack: number
  intervalWidth: number
  pivot: number
  extra: Array<number | null | undefined>
}
const placementRangeArbitrary: fc.Arbitrary<PlacementRangeHistory> = fc.record({
  index: fc.constantFrom(`BasicIndex` as const, `BTreeIndex` as const),
  nulls: fc.constantFrom(`first` as const, `last` as const),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  kind: fc.constantFrom(`number` as const, `Date` as const),
  registry: fc.constantFrom(...placementRangeRegistries),
  firstFamily: fc.constantFrom(...placementRangeFamilies),
  firstReceiver: fc.constantFrom(...placementRangeReceivers),
  reversedOperands: fc.boolean(),
  reversedArguments: fc.boolean(),
  lowerSlack: fc.integer({ min: 0, max: 2 }),
  intervalWidth: fc.integer({ min: 1, max: 3 }),
  pivot: fc.integer({ min: -5, max: 5 }),
  extra: fc.array(
    fc.oneof(
      fc.integer({ min: -12, max: 12 }),
      fc.constant(null),
      fc.constant(undefined),
    ),
    { maxLength: 16 },
  ),
})
type PlacementRangeRoute = Pick<
  PlacementRangeHistory,
  `index` | `nulls` | `direction` | `kind`
>
const placementRangeRoutes: Array<PlacementRangeRoute> = (
  [`BasicIndex`, `BTreeIndex`] as const
).flatMap((index) =>
  ([`first`, `last`] as const).flatMap((nulls) =>
    ([`asc`, `desc`] as const).flatMap((direction) =>
      ([`number`, `Date`] as const).map((kind) => ({
        index,
        nulls,
        direction,
        kind,
      })),
    ),
  ),
)
const placementRangeRouteName = (h: PlacementRangeRoute) =>
  `${h.index} ${h.nulls} ${h.direction} ${h.kind === `number` ? `numeric` : `Date`}`
const placementRangeState = (
  h: PlacementRangeRoute,
  family: PlacementRangeFamily,
  receiver: PlacementRangeReceiver,
) => `${placementRangeRouteName(h)} ${family} through ${receiver}`
const placementRangeStates = (h: PlacementRangeRoute) =>
  placementRangeFamilies.flatMap((family) =>
    placementRangeReceivers.map((receiver) =>
      placementRangeState(h, family, receiver),
    ),
  )
type PlacementRangeFault = `leak nullish` | `extra scan` | { missing: string }
type PlacementRangeConstruction = {
  name: string
  enters: Array<string>
  build: (drawn: PlacementRangeHistory) => PlacementRangeHistory
}
const placementRangeRegistryState = (
  h: PlacementRangeRoute & { registry: PlacementRangeRegistry },
  family: PlacementRangeFamily,
  receiver: PlacementRangeReceiver,
) => `${placementRangeState(h, family, receiver)} with ${h.registry}`
const placementRangeRegistryConstructions: Array<PlacementRangeConstruction> = (
  [`custom first`, `native first`] as const
).flatMap((registry) =>
  ([`number`, `Date`] as const).flatMap((kind) =>
    placementRangeFamilies.flatMap((firstFamily) =>
      placementRangeReceivers.map((firstReceiver) => {
        // Default placement/direction isolates registry admission from the
        // opposite-null work bug and descending null-membership bug.
        const route: PlacementRangeRoute = {
          index:
            firstReceiver === `optimized snapshot`
              ? `BTreeIndex`
              : `BasicIndex`,
          nulls: `first`,
          direction: `asc`,
          kind,
        }
        return {
          name: `${kind} ${firstFamily} ${firstReceiver} first with ${registry} range registry`,
          enters: [
            placementRangeRegistryState(
              { ...route, registry },
              firstFamily,
              firstReceiver,
            ),
          ],
          build: (drawn: PlacementRangeHistory): PlacementRangeHistory => ({
            ...drawn,
            ...route,
            registry,
            firstFamily,
            firstReceiver,
          }),
        }
      }),
    ),
  ),
)
// The helper's opposite-null lookup has its own canUse handoff. Existing
// registry constructions above use nulls:first. These twelve constructions
// force that second branch with only a scalar numeric bound and a merged Date
// interval, both registration orders and each first receiving API.
const placementRangeOppositeNullConstructions: Array<PlacementRangeConstruction> =
  ([`custom first`, `native first`] as const).flatMap((registry) =>
    (
      [
        { kind: `number`, firstFamily: `gt` },
        { kind: `Date`, firstFamily: `interval` },
      ] as const
    ).flatMap(({ kind, firstFamily }) =>
      placementRangeReceivers.map((firstReceiver) => {
        const route: PlacementRangeRoute = {
          index:
            firstReceiver === `optimized snapshot`
              ? `BTreeIndex`
              : `BasicIndex`,
          nulls: `last`,
          direction: `asc`,
          kind,
        }
        return {
          name: `${kind} ${firstFamily} ${firstReceiver} first with ${registry} opposite-null registry`,
          enters: [
            placementRangeRegistryState(
              { ...route, registry },
              firstFamily,
              firstReceiver,
            ),
          ],
          build: (drawn: PlacementRangeHistory): PlacementRangeHistory => ({
            ...drawn,
            ...route,
            registry,
            firstFamily,
            firstReceiver,
          }),
        }
      }),
    ),
  )
// These projections put the stronger-inclusive/weaker-strict boundary first
// through each public receiver. Positive slack preserves the causal relation;
// the ordinary catalog still varies zero slack and either argument order.
const placementRangeInclusiveConstructions: Array<PlacementRangeConstruction> =
  ([`number`, `Date`] as const).flatMap((kind) =>
    ([`merged inclusive lower`, `merged inclusive upper`] as const).flatMap(
      (firstFamily) =>
        placementRangeReceivers.map((firstReceiver) => {
          const route: PlacementRangeRoute = {
            index:
              firstReceiver === `optimized snapshot`
                ? `BTreeIndex`
                : `BasicIndex`,
            nulls: `first`,
            direction: `asc`,
            kind,
          }
          const state = `${placementRangeState(route, firstFamily, firstReceiver)} retains the stronger inclusive boundary`
          return {
            name: state,
            enters: [state],
            build: (drawn: PlacementRangeHistory): PlacementRangeHistory => ({
              ...drawn,
              ...route,
              registry: `native only`,
              firstFamily,
              firstReceiver,
              lowerSlack: 1,
              reversedArguments: false,
            }),
          }
        }),
    ),
  )
const placementRangeInclusiveStates = new Set(
  placementRangeInclusiveConstructions.flatMap((c) => c.enters),
)
function placementRangeInclusiveState(
  h: PlacementRangeHistory,
  family: PlacementRangeFamily,
  receiver: PlacementRangeReceiver,
): string | undefined {
  if (
    h.lowerSlack <= 0 ||
    h.reversedArguments ||
    (family !== `merged inclusive lower` && family !== `merged inclusive upper`)
  )
    return
  const state = `${placementRangeState(h, family, receiver)} retains the stronger inclusive boundary`
  return placementRangeInclusiveStates.has(state) ? state : undefined
}
const placementRangeRegistryStates = new Set([
  ...placementRangeRegistryConstructions.flatMap((c) => c.enters),
  ...placementRangeOppositeNullConstructions.flatMap((c) => c.enters),
])
function placementRangeObservedStates(h: PlacementRangeHistory): Array<string> {
  const registryStates = placementRangeFamilies
    .flatMap((family) =>
      placementRangeReceivers.map((receiver) =>
        placementRangeRegistryState(h, family, receiver),
      ),
    )
    .filter((state) => placementRangeRegistryStates.has(state))
  const inclusiveStates = placementRangeFamilies.flatMap((family) =>
    placementRangeReceivers.flatMap((receiver) => {
      const state = placementRangeInclusiveState(h, family, receiver)
      return state ? [state] : []
    }),
  )
  return [...placementRangeStates(h), ...registryStates, ...inclusiveStates]
}
const placementRangeConstructions: Array<PlacementRangeConstruction> = [
  ...placementRangeRoutes.map((route) => ({
    name: `${placementRangeRouteName(route)} range catalog`,
    enters: placementRangeStates(route),
    build: (drawn: PlacementRangeHistory): PlacementRangeHistory => ({
      ...drawn,
      ...route,
      registry: `native only`,
      firstReceiver:
        route.index === `BTreeIndex` ? `optimized snapshot` : `direct snapshot`,
    }),
  })),
  // These 42 projections reuse physical routes. They add no Cartesian product
  // of unrelated generation settings and keep every normal catalog comparison.
  ...([`number`, `Date`] as const).flatMap((kind) =>
    placementRangeFamilies.flatMap((firstFamily) =>
      placementRangeReceivers.map((firstReceiver) => {
        const route: PlacementRangeRoute = {
          index:
            firstReceiver === `optimized snapshot`
              ? `BTreeIndex`
              : `BasicIndex`,
          nulls: `last`,
          direction: `asc`,
          kind,
        }
        return {
          name: `${kind} ${firstFamily} ${firstReceiver} first on opposite-null index`,
          enters: [placementRangeState(route, firstFamily, firstReceiver)],
          build: (drawn: PlacementRangeHistory): PlacementRangeHistory => ({
            ...drawn,
            ...route,
            registry: `native only`,
            firstFamily,
            firstReceiver,
          }),
        }
      }),
    ),
  ),
  // First failing comparisons also need the physically admitted descending
  // nulls-first source cut; an opposite-null scan RED cannot stand in for it.
  ...([`number`, `Date`] as const).flatMap((kind) =>
    placementRangeFamilies.flatMap((firstFamily) =>
      placementRangeReceivers.map((firstReceiver) => {
        const route: PlacementRangeRoute = {
          index:
            firstReceiver === `optimized snapshot`
              ? `BTreeIndex`
              : `BasicIndex`,
          nulls: `first`,
          direction: `desc`,
          kind,
        }
        return {
          name: `${kind} ${firstFamily} ${firstReceiver} first on descending nulls-first index`,
          enters: [placementRangeState(route, firstFamily, firstReceiver)],
          build: (drawn: PlacementRangeHistory): PlacementRangeHistory => ({
            ...drawn,
            ...route,
            registry: `native only`,
            firstFamily,
            firstReceiver,
          }),
        }
      }),
    ),
  ),
  ...placementRangeRegistryConstructions,
  ...placementRangeOppositeNullConstructions,
  ...placementRangeInclusiveConstructions,
]
// The same numeric model judges both native representations. Nullish rows
// satisfy no scalar or merged range; each AND evaluates both named bounds.
function placementRangeAccepts(
  h: PlacementRangeHistory,
  family: PlacementRangeFamily,
  value: number | null | undefined,
): boolean {
  if (value === null || value === undefined) return false
  const p = h.pivot,
    width = h.kind === `Date` ? 1 : h.intervalWidth
  switch (family) {
    case `gt`:
      return value > p
    case `gte`:
      return value >= p
    case `lt`:
      return value < p
    case `lte`:
      return value <= p
    case `merged lower`:
      return value >= p - h.lowerSlack && value > p
    case `merged upper`:
      return value <= p + h.lowerSlack && value < p
    case `interval`:
      return value >= p && value < p + width
    case `merged inclusive lower`:
      return value >= p && value > p - h.lowerSlack
    case `merged inclusive upper`:
      return value <= p && value < p + h.lowerSlack
  }
}
async function runPlacementRange(
  h: PlacementRangeHistory,
  observe: (checkpoint: string, value: unknown) => void,
  fault?: PlacementRangeFault,
): Promise<void> {
  type Scalar = number | null | undefined
  type RangeRow = { id: string; v: number | Date | null | undefined }
  const model = new Map<string, Scalar>(
    [
      h.pivot - 2,
      h.pivot - 1,
      h.pivot,
      h.pivot + 1,
      h.pivot + 2,
      null,
      undefined,
      ...h.extra,
      ...Array.from({ length: 64 }, (_, i) => h.pivot + 1000 + i),
    ].map((v, i): [string, Scalar] => [`n${i}`, v]),
  )
  const represent = (value: Scalar) =>
    value == null || h.kind === `number` ? value : new Date(value)
  const source = createCollection(
    mockSyncCollectionOptions<RangeRow>({
      id: `placement-range-${collectionSerial++}`,
      getKey: (row) => row.id,
      initialData: [...model].map(([id, value]) => ({
        id,
        v: represent(value),
      })),
      autoIndex: `off`,
    }),
  )
  const reached = new Set<string>(),
    restores: Array<() => void> = []
  const subscribers = new Map<PlacementRangeFamily, Set<string | number>>()
  const subscriptions: Array<{ unsubscribe: () => void }> = []
  const keyedReads: Array<string | number> = [],
    scannedKeys: Array<string | number> = []
  type ReadSpy = {
    mock: { calls: Array<ReadonlyArray<unknown>> }
    mockClear: () => unknown
  }
  const indexReads: Array<{ tag: string; lookup: ReadSpy; range: ReadSpy }> = []
  let visits = 0
  type Comparison = `gt` | `gte` | `lt` | `lte`
  const reverse: Record<Comparison, Comparison> = {
    gt: `lt`,
    gte: `lte`,
    lt: `gt`,
    lte: `gte`,
  }
  const expression = (
    op: Comparison,
    left: BasicExpression,
    right: BasicExpression,
  ) => {
    switch (op) {
      case `gt`:
        return gt(left, right)
      case `gte`:
        return gte(left, right)
      case `lt`:
        return lt(left, right)
      case `lte`:
        return lte(left, right)
    }
  }
  const bound = (op: Comparison, value: number) => {
    const field = new PropRef([`v`]),
      literal = new Value(represent(value))
    return h.reversedOperands
      ? expression(reverse[op], literal, field)
      : expression(op, field, literal)
  }
  const conjunction = (
    left: BasicExpression<boolean>,
    right: BasicExpression<boolean>,
  ) => (h.reversedArguments ? and(right, left) : and(left, right))
  const predicate = (
    family: PlacementRangeFamily,
  ): BasicExpression<boolean> => {
    switch (family) {
      case `gt`:
      case `gte`:
      case `lt`:
      case `lte`:
        return bound(family, h.pivot)
      case `merged lower`:
        return conjunction(
          bound(`gte`, h.pivot - h.lowerSlack),
          bound(`gt`, h.pivot),
        )
      case `merged upper`:
        return conjunction(
          bound(`lte`, h.pivot + h.lowerSlack),
          bound(`lt`, h.pivot),
        )
      case `merged inclusive lower`:
        return conjunction(
          bound(`gte`, h.pivot),
          bound(`gt`, h.pivot - h.lowerSlack),
        )
      case `merged inclusive upper`:
        return conjunction(
          bound(`lte`, h.pivot),
          bound(`lt`, h.pivot + h.lowerSlack),
        )
      case `interval`:
        return conjunction(
          bound(`gte`, h.pivot),
          bound(`lt`, h.pivot + (h.kind === `Date` ? 1 : h.intervalWidth)),
        )
    }
  }
  const read = (checkpoint: string) => {
    const families = [
      h.firstFamily,
      ...placementRangeFamilies.filter((family) => family !== h.firstFamily),
    ]
    const receivers = [
      h.firstReceiver,
      ...placementRangeReceivers.filter(
        (receiver) => receiver !== h.firstReceiver,
      ),
    ]
    observe(`range receiving order`, { checkpoint, families, receivers })
    for (const family of families)
      for (const receiver of receivers) {
        visits = 0
        keyedReads.length = 0
        scannedKeys.length = 0
        for (const indexRead of indexReads) {
          indexRead.lookup.mockClear()
          indexRead.range.mockClear()
        }
        let actual: Array<string> | undefined
        if (receiver === `initial subscriber`) {
          if (checkpoint === `initial`) {
            const visible = new Set<string | number>()
            subscribers.set(family, visible)
            subscriptions.push(
              source.subscribeChanges(recordVisibleKeys(visible), {
                whereExpression: predicate(family),
                includeInitialState: true,
              }),
            )
          }
          actual = [...subscribers.get(family)!].map(String).sort()
        } else {
          const snapshot = source.currentStateAsChanges({
            where: predicate(family),
            optimizedOnly: receiver === `optimized snapshot`,
          })
          actual = snapshot?.map((row) => String(row.key)).sort()
        }
        if (fault === `leak nullish` && actual !== undefined)
          actual = [...actual, `n5`].sort()
        const expected = [...model]
          .filter(([, value]) => placementRangeAccepts(h, family, value))
          .map(([id]) => id)
          .sort()
        const state = placementRangeState(h, family, receiver)
        observe(`range read`, {
          checkpoint,
          state,
          receiver,
          ids: actual,
          installedRowsExamined: visits,
          installedRows: model.size,
          storedKeysRead: [...keyedReads],
          scannedStoredKeys: [...scannedKeys],
          indexAccesses: indexReads.map((indexRead) => ({
            tag: indexRead.tag,
            lookups: indexRead.lookup.mock.calls.map((args) => String(args[0])),
            ranges: indexRead.range.mock.calls.length,
          })),
        })
        oracleAssertion(`${checkpoint} ${state} membership`, () => {
          expect(actual).toBeDefined()
          expect(actual).toEqual(expected)
        })
        // The subscriber starts one actual snapshot at its initial cut. Later
        // cuts check its callback ledger, without claiming another read occurred.
        if (receiver !== `initial subscriber` || checkpoint === `initial`)
          oracleAssertion(`${checkpoint} ${state} indexed range work`, () =>
            expect(visits + (fault === `extra scan` ? model.size + 1 : 0)).toBe(
              0,
            ),
          )
        if (checkpoint === `initial`) {
          const registryState = placementRangeRegistryState(h, family, receiver)
          const states = placementRangeRegistryStates.has(registryState)
            ? [state, registryState]
            : [state]
          const inclusiveState = placementRangeInclusiveState(
            h,
            family,
            receiver,
          )
          if (inclusiveState) states.push(inclusiveState)
          for (const entered of states)
            if (!(typeof fault === `object` && fault.missing === entered)) {
              reached.add(entered)
              observe(`reach`, entered)
            }
        }
      }
  }
  await withOracleCleanup(async () => {
    await source.stateWhenReady()
    const addIndex = (tag: `custom` | `native`) => {
      const index = source.createIndex((row) => row.v, {
        indexType:
          tag === `custom` || h.index === `BasicIndex`
            ? BasicIndex
            : BTreeIndex,
        options: {
          compareOptions: {
            direction: h.direction,
            nulls: h.nulls,
            stringSort: `locale`,
          },
          // This is a valid exact-bucket index, but its explicit callback
          // cannot promise the WHERE range order. A native index still exists.
          ...(tag === `custom` ? { compareFn: () => 0 } : {}),
        },
      })
      const lookup = vi.spyOn(index, `lookup`),
        range = vi.spyOn(index, `rangeQuery`)
      indexReads.push({ tag, lookup, range })
      restores.push(
        () => lookup.mockRestore(),
        () => range.mockRestore(),
      )
    }
    if (h.registry === `custom first`) addIndex(`custom`)
    addIndex(`native`)
    if (h.registry === `native first`) addIndex(`custom`)
    observe(`range index registry`, {
      arrangement: h.registry,
      native: h.index,
      registrationOrder: indexReads.map((indexRead) => indexRead.tag),
    })
    const get = source.get.bind(source)
    source.get = (key) => {
      if (model.has(String(key))) keyedReads.push(key)
      return get(key)
    }
    restores.push(() => {
      source.get = get
    })
    // Count both traversals after index creation; index construction itself
    // is allowed to read its whole input. Every read then resets this count.
    const entries = source.entries.bind(source)
    source.entries = function* () {
      for (const entry of entries()) {
        visits++
        scannedKeys.push(entry[0])
        yield entry
      }
    }
    restores.push(() => {
      source.entries = entries
    })
    const stored = source._state.visitEntriesPassing.bind(source._state)
    source._state.visitEntriesPassing = function (prefilter, visit) {
      stored((row) => {
        visits++
        scannedKeys.push(String((row as RangeRow).id))
        return prefilter(row)
      }, visit)
    }
    restores.push(() => {
      source._state.visitEntriesPassing = stored
    })
    read(`initial`)
    source.utils.begin()
    source.utils.write({
      type: `update`,
      value: { id: `n0`, v: represent(h.pivot) },
    })
    source.utils.write({
      type: `update`,
      value: { id: `n1`, v: represent(h.pivot + 3) },
    })
    source.utils.commit()
    model.set(`n0`, h.pivot)
    model.set(`n1`, h.pivot + 3)
    read(`after bound crossing`)
    oracleAssertion(`all range catalog receiving paths`, () =>
      expect([...reached]).toEqual(
        expect.arrayContaining(placementRangeObservedStates(h)),
      ),
    )
  }, [
    () => {
      for (const subscription of subscriptions) subscription.unsubscribe()
    },
    () => {
      for (const restore of restores.reverse()) restore()
    },
    () => source.cleanup(),
  ])
}
oracleProperty({
  id: `where-predicate.range-null-placement-control`,
  law: {
    statement: `Homogeneous numeric/Date scalar and merged range snapshots contain exactly their non-nullish matches without installed-row scans when a matching field/collation range index exists, independently of physical null placement and direction.`,
    authority: `SQL three-valued filtering, evaluator numeric/Date range semantics, currentStateAsChanges optimized snapshots, and ARCHITECTURE.md Work.`,
    limits: `Basic/BTree native number/valid-Date/nullish sources, scalar and repeated-bound families, direct/optimized snapshots and initial filtered subscribers, reversed operands/AND arguments, initial and callback/snapshot bound-crossing cuts, native-only or with a range-ineligible callback index before/after it; no keyed-read budget or index-routing rule.`,
  },
  owns: [
    'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
    'src/utils/index-optimization.ts#optimizeIndexedComparison',
    'src/utils/index-optimization.ts#optimizeCompoundRangeQuery',
    'src/collection/change-events.ts#currentStateAsChanges',
  ],
  histories: {
    arbitrary: placementRangeArbitrary,
    runs: 20,
    fixedSeeds: [20261202],
    fixed: [
      {
        name: `a descending numeric range excludes nullish rows`,
        history: {
          index: `BasicIndex`,
          nulls: `first`,
          direction: `desc`,
          kind: `number`,
          registry: `native only`,
          firstFamily: `gt`,
          firstReceiver: `direct snapshot`,
          reversedOperands: false,
          reversedArguments: false,
          lowerSlack: 1,
          intervalWidth: 1,
          pivot: 0,
          extra: [],
        },
      },
    ],
    states: [
      ...placementRangeRoutes.flatMap(placementRangeStates),
      ...placementRangeRegistryStates,
      ...placementRangeInclusiveStates,
    ],
    constructed: placementRangeConstructions,
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan: { history: PlacementRangeHistory }, observe) =>
    recordAssertionJudgment(
      `where-predicate.range-null-placement-control`,
      plan,
      observe,
      () => runPlacementRange(plan.history, observe),
    ),
  check: forwardAssertionJudgment,
  calibrations: [
    ...([`leak nullish`, `extra scan`] as const).map((fault) => ({
      name: `rejects ${fault}`,
      law: `where-predicate.range-null-placement-control`,
      history: { constructed: placementRangeConstructions[0]!.name },
      driver: (
        plan: { history: PlacementRangeHistory },
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(
          `where-predicate.range-null-placement-control`,
          plan,
          observe,
          () => runPlacementRange(plan.history, observe, fault),
        ),
    })),
    ...placementRangeConstructions.flatMap((construction) =>
      construction.enters.map((state) => ({
        name: `rejects missing ${state} from ${construction.name}`,
        law: `where-predicate.range-null-placement-control`,
        history: { constructed: construction.name },
        driver: (
          plan: { history: PlacementRangeHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(
            `where-predicate.range-null-placement-control`,
            plan,
            observe,
            () => runPlacementRange(plan.history, observe, { missing: state }),
          ),
      })),
    ),
  ],
})

registerWhereMembershipBoundaryHistories({
  owns: [
    'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
    'src/utils/index-optimization.ts#optimizeIndexedComparison',
    'src/collection/change-events.ts#currentStateAsChanges',
  ],
})

registerWhereMutableCapabilityHistories({
  owns: [
    'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
    'src/utils/index-optimization.ts#optimizeIndexedComparison',
  ],
})

registerWhereOptimizerResultHistories({
  owns: [
    'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
    'src/utils/index-optimization.ts#optimizeIndexedComparison',
    'src/collection/change-events.ts#currentStateAsChanges',
    'src/indexes/reverse-index.ts#ReverseIndex.supports',
    'src/indexes/reverse-index.ts#ReverseIndex.lookup',
  ],
})

/**
 * AND keeps each conjunct's meaning when two bounds share a field. The model
 * evaluates every authored bound and extra predicate independently. It never
 * chooses or merges a bound. EQ, a TRUE literal and an equality on another
 * field are adjacent controls. Two LIKE '%' predicates are TRUE for every
 * non-null lexical string; they are not additional upper range bounds.
 *
 * Authority: SQL AND/WHERE and EQ in this owner, public LIKE patterns in
 * docs/guides/live-queries.md. An index may change work, never matching keys.
 * The LIKE form is legal only for encoded lexical strings. Date histories
 * carry integer milliseconds in the model and construct Dates only in the
 * driver. Strings use a fixed-width order-preserving encoding of those same
 * bounded integer inputs; no production comparator supplies expectations.
 *
 * Two fresh Collections differ only by far high/low rows. Exact matching keys
 * must stay equal. Native rangeQuery result-key materialization is recorded
 * separately from payload reads and tree navigation. These cardinalities are
 * diagnostics; this property imposes no index-key materialization budget.
 */
type CompoundConjunctForm =
  | `same-field eq`
  | `other-field eq`
  | `true literal`
  | `single first group`
  | `LIKE pair`
type CompoundConjunctHistory = {
  kind: `number` | `Date` | `lexical string`
  form: CompoundConjunctForm
  index: `BasicIndex` | `BTreeIndex`
  firstReceiver: PlacementRangeReceiver
  shape: `proper` | `equal` | `contradictory`
  lowerInclusive: boolean
  upperInclusive: boolean
  reversedOperands: boolean
  reversedArguments: boolean
  extraFirst: boolean
  otherMatch: 0 | 1
  slack: number
  pivot: number
  lowFillers: number
  highFillers: number
  growth: number
}
const compoundConjunctShared = {
  index: fc.constantFrom(`BasicIndex` as const, `BTreeIndex` as const),
  firstReceiver: fc.constantFrom(...placementRangeReceivers),
  shape: fc.constantFrom(
    `proper` as const,
    `equal` as const,
    `contradictory` as const,
  ),
  lowerInclusive: fc.boolean(),
  upperInclusive: fc.boolean(),
  reversedOperands: fc.boolean(),
  reversedArguments: fc.boolean(),
  extraFirst: fc.boolean(),
  otherMatch: fc.constantFrom(0 as const, 1 as const),
  slack: fc.integer({ min: 0, max: 2 }),
  pivot: fc.integer({ min: -3, max: 3 }),
  lowFillers: fc.integer({ min: 0, max: 4 }),
  highFillers: fc.integer({ min: 0, max: 4 }),
  growth: fc.integer({ min: 32, max: 80 }),
}
const compoundConjunctArbitrary: fc.Arbitrary<CompoundConjunctHistory> =
  fc.oneof(
    fc.record({
      ...compoundConjunctShared,
      kind: fc.constantFrom(
        `number` as const,
        `Date` as const,
        `lexical string` as const,
      ),
      form: fc.constantFrom(
        `same-field eq` as const,
        `other-field eq` as const,
        `true literal` as const,
        `single first group` as const,
      ),
    }),
    fc.record({
      ...compoundConjunctShared,
      kind: fc.constant(`lexical string` as const),
      form: fc.constant(`LIKE pair` as const),
    }),
  )
const compoundConjunctCases = [
  ...([`number`, `Date`, `lexical string`] as const).flatMap((kind) =>
    (
      [
        `same-field eq`,
        `other-field eq`,
        `true literal`,
        `single first group`,
      ] as const
    ).map((form) => ({ kind, form })),
  ),
  { kind: `lexical string` as const, form: `LIKE pair` as const },
]
const compoundConjunctState = (
  h: Pick<CompoundConjunctHistory, `kind` | `form` | `index`>,
  receiver: PlacementRangeReceiver,
) => `${h.index} ${h.kind} compound ${h.form} through ${receiver}`
const compoundConjunctConstructions = compoundConjunctCases.flatMap((route) =>
  ([`BasicIndex`, `BTreeIndex`] as const).flatMap((index) =>
    placementRangeReceivers.map((firstReceiver) => ({
      name: compoundConjunctState({ ...route, index }, firstReceiver),
      enters: [compoundConjunctState({ ...route, index }, firstReceiver)],
      build: (drawn: CompoundConjunctHistory): CompoundConjunctHistory => ({
        ...drawn,
        ...route,
        index,
        firstReceiver,
        shape: `proper`,
      }),
    })),
  ),
)
type CompoundConjunctRow = {
  id: string
  code: number | null | undefined
  other: 0 | 1
}
function compoundConjunctBounds(h: CompoundConjunctHistory): {
  lower: number
  upper: number
} {
  return {
    lower: h.pivot - 1,
    upper:
      h.shape === `proper`
        ? h.pivot + 1 + h.slack
        : h.shape === `equal`
          ? h.pivot - 1
          : h.pivot - 2,
  }
}
function compoundConjunctMatches(
  h: CompoundConjunctHistory,
  row: CompoundConjunctRow,
): boolean {
  if (row.code == null) return false
  const { lower, upper } = compoundConjunctBounds(h)
  if (
    !(h.lowerInclusive ? row.code >= lower : row.code > lower) ||
    !(h.upperInclusive ? row.code <= upper : row.code < upper)
  )
    return false
  if (h.form === `same-field eq`) return row.code === h.pivot
  if (h.form === `other-field eq`) return row.other === h.otherMatch
  // The separate first-field bound is other > -1; all authored rows satisfy
  // it. TRUE and LIKE '%' also retain every non-null interval member.
  return true
}
type CompoundConjunctPlan = { history: CompoundConjunctHistory }
type CompoundConjunctFault =
  `wrong keys` | `wrong keys plus cleanup` | { missing: string }
type CompoundCleanupReport = {
  errors: Array<unknown>
  registered: Array<string>
  attempted: Array<string>
  injectedCleanupRan: boolean
  cleanupAfterFailureRan: boolean
  diagnostics: ReadonlyArray<string>
}
async function runCompoundConjunct(
  plan: CompoundConjunctPlan,
  observe: (checkpoint: string, value: unknown) => void,
  fault?: CompoundConjunctFault,
): Promise<CompoundCleanupReport> {
  const h = plan.history
  const cleanups: Array<() => unknown> = [],
    errors: Array<unknown> = []
  const registered: Array<string> = [],
    attempted: Array<string> = []
  let injectedCleanupRan = false,
    cleanupAfterFailureRan = false
  const injectedCleanupFailure = new Error(
    `injected late compound adapter cleanup`,
  )
  // Each resource is a separate cleanup entry, in reverse acquisition order.
  // The shared retainer executes every entry and keeps teardown diagnostics
  // beside a semantic judgment that has already been recorded.
  const registerCleanup = (name: string, release: () => unknown) => {
    registered.unshift(name)
    cleanups.unshift(async () => {
      attempted.push(name)
      try {
        await release()
      } catch (error) {
        errors.push(error)
        throw error
      }
    })
  }
  const report = await retainOracleCleanupObservation(async () => {
    await recordAssertionJudgment(
      `where-predicate.compound-conjunct-membership`,
      plan,
      observe,
      async () => {
        const reached = new Set<string>()
        const populations: Array<{ name: string; low: number; high: number }> =
          [
            { name: `base`, low: h.lowFillers, high: h.highFillers },
            {
              name: `far rows added`,
              low: h.lowFillers + h.growth,
              high: h.highFillers + h.growth,
            },
          ]
        const compared = new Map<string, Array<string>>()
        for (const population of populations) {
          const codes = [
            h.pivot - 2,
            h.pivot - 1,
            h.pivot,
            h.pivot + 1,
            h.pivot + 2,
            null,
            undefined,
          ]
          const model: Array<CompoundConjunctRow> = [
            ...codes.map((code, i): CompoundConjunctRow => ({
              id: `kept-${i}`,
              code,
              other: (i % 2) as 0 | 1,
            })),
            ...Array.from(
              { length: population.low },
              (_, i): CompoundConjunctRow => ({
                id: `low-${i}`,
                code: h.pivot - 1000 - i,
                other: (i % 2) as 0 | 1,
              }),
            ),
            ...Array.from(
              { length: population.high },
              (_, i): CompoundConjunctRow => ({
                id: `high-${i}`,
                code: h.pivot + 1000 + i,
                other: (i % 2) as 0 | 1,
              }),
            ),
          ]
          const represent = (
            value: number | null | undefined,
          ): number | Date | string | null | undefined =>
            value == null || h.kind === `number`
              ? value
              : h.kind === `Date`
                ? new Date(value)
                : String(10000 + value).padStart(6, `0`)
          type ProductionRow = {
            id: string
            v: number | Date | string | null | undefined
            other: number
          }
          const initialData = model.map((row) => ({
            id: row.id,
            v: represent(row.code),
            other: row.other,
          }))
          const faultsCleanup =
            fault === `wrong keys plus cleanup` && population.name === `base`
          if (faultsCleanup) {
            // The sentinel is an independent entry after the source's cleanup.
            registerCleanup(`after failed source cleanup`, () => {
              cleanupAfterFailureRan = true
            })
          }
          const failingSync: SyncConfig<ProductionRow> = {
            sync: ({ begin, write, commit, markReady }) => {
              begin()
              for (const value of initialData) write({ type: `insert`, value })
              commit()
              markReady()
              return () => {
                injectedCleanupRan = true
                throw injectedCleanupFailure
              }
            },
          }
          const sourceOptions = mockSyncCollectionOptions<ProductionRow>({
            id: `compound-conjunct-${collectionSerial++}`,
            getKey: (row) => row.id,
            initialData,
            autoIndex: `off`,
            defaultStringCollation: { stringSort: `lexical` },
            // Omit the key on the clean path: undefined would overwrite the mock
            // helper's default initializer when it spreads its input config.
            ...(faultsCleanup ? { sync: failingSync } : {}),
          })
          const source = createCollection(sourceOptions)
          registerCleanup(`${population.name} source`, () => source.cleanup())
          let rangeResultKeys = 0,
            visits = 0
          const rangeKeys: Array<string | number> = [],
            payloadKeys: Array<string | number> = []
          const rangeResults: Array<{
            field: `v` | `other`
            keys: Array<string | number>
          }> = []
          const expected = model
            .filter((row) => compoundConjunctMatches(h, row))
            .map((row) => row.id)
            .sort()
          type Op = `gt` | `gte` | `lt` | `lte`
          const inverse: Record<Op, Op> = {
            gt: `lt`,
            gte: `lte`,
            lt: `gt`,
            lte: `gte`,
          }
          const compare = (
            op: Op,
            left: BasicExpression,
            right: BasicExpression,
          ): BasicExpression<boolean> => {
            switch (op) {
              case `gt`:
                return gt(left, right)
              case `gte`:
                return gte(left, right)
              case `lt`:
                return lt(left, right)
              case `lte`:
                return lte(left, right)
            }
          }
          const bound = (field: `v` | `other`, op: Op, value: number) => {
            const ref = new PropRef([field]),
              literal = new Value(field === `v` ? represent(value) : value)
            return h.reversedOperands
              ? compare(inverse[op], literal, ref)
              : compare(op, ref, literal)
          }
          const bounds = compoundConjunctBounds(h)
          const rangeTerms = [
            bound(`v`, h.lowerInclusive ? `gte` : `gt`, bounds.lower),
            bound(`v`, h.upperInclusive ? `lte` : `lt`, bounds.upper),
          ]
          if (h.reversedArguments) rangeTerms.reverse()
          const equality = (field: `v` | `other`, value: unknown) =>
            h.reversedOperands
              ? eq(new Value(value), new PropRef([field]))
              : eq(new PropRef([field]), new Value(value))
          const extras: Array<BasicExpression> =
            h.form === `same-field eq`
              ? [equality(`v`, represent(h.pivot))]
              : h.form === `other-field eq`
                ? [equality(`other`, h.otherMatch)]
                : h.form === `true literal`
                  ? [new Value(true)]
                  : h.form === `LIKE pair`
                    ? [
                        like(new PropRef<string>([`v`]), `%`),
                        like(new PropRef<string>([`v`]), `%`),
                      ]
                    : []
          const terms = h.extraFirst
            ? [...extras, ...rangeTerms]
            : [...rangeTerms, ...extras]
          if (h.form === `single first group`)
            terms.unshift(bound(`other`, `gt`, -1))
          const where = and(terms[0]!, terms[1]!, ...terms.slice(2))
          {
            await source.stateWhenReady()
            for (const field of h.form === `single first group`
              ? ([`other`, `v`] as const)
              : ([`v`] as const)) {
              const index = source.createIndex((row) => row[field], {
                indexType: h.index === `BasicIndex` ? BasicIndex : BTreeIndex,
                options: {
                  compareOptions: {
                    direction: `asc`,
                    nulls: `first`,
                    stringSort: `lexical`,
                  },
                },
              })
              const original = index.rangeQuery.bind(index)
              const spy = vi
                .spyOn(index, `rangeQuery`)
                .mockImplementation((rangeOptions) => {
                  const result = original(rangeOptions)
                  rangeResultKeys += result.size
                  rangeKeys.push(...result)
                  rangeResults.push({ field, keys: [...result] })
                  return result
                })
              registerCleanup(`${population.name} ${field} range spy`, () =>
                spy.mockRestore(),
              )
            }
            const get = source.get.bind(source)
            source.get = (key) => {
              payloadKeys.push(key)
              return get(key)
            }
            registerCleanup(`${population.name} get`, () => {
              source.get = get
            })
            const entries = source.entries.bind(source)
            source.entries = function* () {
              for (const entry of entries()) {
                visits++
                yield entry
              }
            }
            registerCleanup(`${population.name} entries`, () => {
              source.entries = entries
            })
            const stored = source._state.visitEntriesPassing.bind(source._state)
            source._state.visitEntriesPassing = function (prefilter, visit) {
              stored((row) => {
                visits++
                return prefilter(row)
              }, visit)
            }
            registerCleanup(`${population.name} stored entries`, () => {
              source._state.visitEntriesPassing = stored
            })
            const receivers = [
              h.firstReceiver,
              ...placementRangeReceivers.filter((r) => r !== h.firstReceiver),
            ]
            for (const receiver of receivers) {
              visits = rangeResultKeys = 0
              rangeKeys.length = payloadKeys.length = rangeResults.length = 0
              let actual: Array<string> | undefined
              if (receiver === `initial subscriber`) {
                const visible = new Set<string | number>()
                const subscription = source.subscribeChanges(
                  recordVisibleKeys(visible),
                  { whereExpression: where, includeInitialState: true },
                )
                registerCleanup(`${population.name} subscriber`, () =>
                  subscription.unsubscribe(),
                )
                actual = [...visible].map(String).sort()
              } else
                actual = source
                  .currentStateAsChanges({
                    where,
                    optimizedOnly: receiver === `optimized snapshot`,
                  })
                  ?.map((row) => String(row.key))
                  .sort()
              if (fault === `wrong keys` || fault === `wrong keys plus cleanup`)
                actual = [`outside key`]
              const state = compoundConjunctState(h, receiver)
              observe(`compound conjunct read`, {
                population: population.name,
                state,
                ids: actual,
                installedRowsExamined: visits,
                rangeResultKeys,
                emittedRangeKeys: [...rangeKeys],
                payloadKeys: [...payloadKeys],
                rangeResults: rangeResults.map((result) => ({
                  field: result.field,
                  keys: [...result.keys],
                })),
              })
              oracleAssertion(
                `${population.name} ${state} AND membership`,
                () => {
                  expect(actual).toBeDefined()
                  expect(actual).toEqual(expected)
                },
              )
              // Matching keys stay equal across the far-row transformation. The
              // cardinality measurement above is diagnostic until its law review.
              const key = `${h.kind} ${h.form} ${h.index} ${receiver}`
              if (population.name === `base`) compared.set(key, actual!)
              else {
                oracleAssertion(`${state} irrelevant-row membership`, () =>
                  expect(actual).toEqual(compared.get(key)),
                )
                if (!(typeof fault === `object` && fault.missing === state)) {
                  reached.add(state)
                  observe(`reach`, state)
                }
              }
            }
          }
        }
        oracleAssertion(`all compound conjunct receiving states`, () =>
          expect([...reached]).toEqual(
            expect.arrayContaining(
              placementRangeReceivers.map((receiver) =>
                compoundConjunctState(h, receiver),
              ),
            ),
          ),
        )
      },
    )
    return {
      judgment: recordedAssertionJudgment(plan, []),
      cleanupErrors: [] as Array<string>,
    }
  }, cleanups)
  observe(`compound cleanup diagnostics`, {
    errors: [...report.cleanupErrors],
    registered: [...registered],
    attempted: [...attempted],
  })
  // Cleanup-only and setup failures remain driver errors. A semantic failure
  // keeps its original law/checkpoint; teardown travels beside that verdict.
  if (report.judgment.kind !== `violation` && errors.length)
    throw new AggregateError(errors, `Compound oracle cleanup failed`, {
      cause: errors[0],
    })
  return {
    errors,
    registered,
    attempted,
    injectedCleanupRan,
    cleanupAfterFailureRan,
    diagnostics: report.cleanupErrors,
  }
}
oracleProperty({
  id: `where-predicate.compound-conjunct-membership`,
  law: {
    statement: `A conjunction retains exactly the rows for which every authored predicate is TRUE, including EQ, another field, TRUE and lexical LIKE predicates; adding far interval-excluded rows changes no matching keys.`,
    authority: `This owner's SQL AND/WHERE/EQ law; docs/guides/live-queries.md LIKE patterns and indexed filtering.`,
    limits: `Number, valid-Date and fixed-width lexical-string inputs; two native bounds plus supported conjuncts; Basic/BTree and all three receiving APIs. Range-result-key cardinality is diagnostic, with no accepted call quota or growth assertion here.`,
  },
  owns: [
    'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
    'src/utils/index-optimization.ts#optimizeCompoundRangeQuery',
    'src/collection/change-events.ts#currentStateAsChanges',
  ],
  histories: {
    arbitrary: compoundConjunctArbitrary,
    runs: 20,
    fixedSeeds: [20261203],
    states: compoundConjunctConstructions.flatMap((c) => c.enters),
    constructed: compoundConjunctConstructions,
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: async (plan: CompoundConjunctPlan, observe) => {
    await runCompoundConjunct(plan, observe)
  },
  check: forwardAssertionJudgment,
  calibrations: [
    {
      name: `rejects wrong AND keys`,
      law: `where-predicate.compound-conjunct-membership`,
      history: { constructed: compoundConjunctConstructions[0]!.name },
      driver: async (
        plan: CompoundConjunctPlan,
        observe: (checkpoint: string, value: unknown) => void,
      ) => {
        await runCompoundConjunct(plan, observe, `wrong keys`)
      },
    },
    {
      name: `keeps membership law and checkpoint when later adapter cleanup fails`,
      law: `where-predicate.compound-conjunct-membership`,
      history: {
        constructed: compoundConjunctState(
          { kind: `number`, form: `same-field eq`, index: `BasicIndex` },
          `initial subscriber`,
        ),
      },
      driver: async (
        plan: CompoundConjunctPlan,
        observe: (checkpoint: string, value: unknown) => void,
      ) => {
        // No semantic observation reaches the framework before every cleanup
        // premise passes. Otherwise an earlier violation can outrank a later
        // control/setup error and falsely calibrate this instrument.
        const buffered: Array<{ checkpoint: string; value: unknown }> = []
        const report = await runCompoundConjunct(
          plan,
          (checkpoint, value) => {
            buffered.push({ checkpoint, value })
          },
          `wrong keys plus cleanup`,
        )
        const verdict = recordedAssertionJudgment(plan, [])
        const checkpoint = `base ${compoundConjunctState(plan.history, plan.history.firstReceiver)} AND membership`
        // These are instrument premises, not additional product laws. A failed
        // premise is a driver error and cannot count as the intended kill.
        if (
          verdict.kind !== `violation` ||
          verdict.law !== `where-predicate.compound-conjunct-membership` ||
          verdict.checkpoint !== checkpoint
        )
          throw new Error(
            `cleanup control lost the original AND law/checkpoint`,
          )
        if (
          !report.injectedCleanupRan ||
          !report.cleanupAfterFailureRan ||
          !report.errors.length ||
          !report.diagnostics.length ||
          report.attempted.length !== report.registered.length ||
          report.registered.some(
            (name, index) => report.attempted[index] !== name,
          )
        )
          throw new Error(
            `cleanup control did not run every resource after its real cleanup failure`,
          )
        for (const entry of buffered) observe(entry.checkpoint, entry.value)
      },
    },
    ...compoundConjunctConstructions.flatMap((c) =>
      c.enters.map((state) => ({
        name: `rejects missing ${state}`,
        law: `where-predicate.compound-conjunct-membership`,
        history: { constructed: c.name },
        driver: async (
          plan: CompoundConjunctPlan,
          observe: (checkpoint: string, value: unknown) => void,
        ) => {
          await runCompoundConjunct(plan, observe, { missing: state })
        },
      })),
    ),
  ],
})
