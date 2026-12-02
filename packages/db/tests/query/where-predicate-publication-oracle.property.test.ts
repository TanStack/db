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
 * Every history uses an unindexed Collection, BasicIndex, BTreeIndex, a
 * built-in BTreeIndex whose custom comparator groups non-null values together,
 * and a BTree subclass that translates stored keys through its public reads.
 * Comparator-group order never changes exact WHERE equality. Each path checks
 * live queries, initial/noninitial subscribers and peer filters; direct and
 * eligible optimized-only snapshots run after subscription and every write.
 * Calibrations reject wrong event types, stale snapshots, comparator-peer leaks
 * and omitted constructed receiving paths. A separate cold snapshot property
 * materializes public initialData seeds through DbClient without sync startup
 * or subscriptions. It checks the same Kleene membership model and the adopted
 * 2026-11-12 same-history work law for ordinary BTree equality conjuncts.
 *
 * This controlled-source oracle does not establish real-provider scheduling,
 * IN/range/LIKE semantics, structural/Temporal/binary values, joins, ordering,
 * optimistic updates/deletes, truncate or replay. Existing structural, join,
 * optimistic and lifecycle oracle owners judge those separate contracts.
 */
import { describe, expect } from 'vitest'
import { DbClient, collectionOptions } from '../../src/client.js'
import { createCollection } from '../../src/collection/index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { and, eq, not, or } from '../../src/query/builder/functions.js'
import { createLiveQueryCollection } from '../../src/query/index.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import { oracleProperty } from '../oracle-config.js'
import { differs, pass } from '../oracle-property.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import { TranslatingBTreeIndex } from './translating-btree-index.js'
import {
  MISSING,
  fieldEq,
  irPredicate,
  recordVisibleKeys,
} from './where-predicate-support.js'
import {
  PREFIXED,
  equivalentFieldValues,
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
import type { IndexConstructor } from '../../src/indexes/base-index.js'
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
  | `untranslated-key`
  | `missing-state:${string}`
type IndexPath = {
  name: string
  indexType?: IndexConstructor<string>
  grouped?: boolean
  translated?: boolean
}
const indexPaths: Array<IndexPath> = [
  { name: `scan` },
  { name: `BasicIndex`, indexType: BasicIndex },
  { name: `BTreeIndex`, indexType: BTreeIndex },
  { name: `BTreeIndex comparator group`, indexType: BTreeIndex, grouped: true },
  {
    name: `BTreeIndex translated keys`,
    indexType: TranslatingBTreeIndex,
    translated: true,
  },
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
      if (!initialSnapshots.has(consumer)) initialSnapshots.set(consumer, keys)
      if (fault === `untranslated-key` && path.translated)
        keys = keys.map((key) => `:${key}`)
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
      collection.createIndex((row) => row.v, {
        indexType,
        ...(path.grouped ? { options: { compareFn: () => 0 } } : {}),
      })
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
): Promise<void> {
  const reached = new Set<string>()
  for (const path of indexPaths) {
    const result = await observeHistory(history, path, fault)
    oracleAssertion(
      `${path.name} path for ${describePredicate(history.predicate)}`,
      () => expect(result.observations).toEqual(result.model),
    )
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

// The check is `runHistory`: it runs each generated history unindexed, with a
// BasicIndex, and ordinary/custom-comparator/translating BTreeIndex paths. It compares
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
// all receiving paths must observe this crossing, including exact buckets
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

// A public hydration seed supplies cold rows without starting a sync run or
// subscription retention clock. The scalar inputs come from the same history
// grammar; the two anchors guarantee a nonempty proper equality subset. This
// receiving path judges the same Kleene membership model and the existing
// same-history work law, without observing borrowed storage or method identity.
function coldSnapshotInput(history: History): {
  rows: Array<{ id: string; v: FieldValue }>
  predicate: Predicate
} {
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
  const seededValues: Array<FieldValue> = [target, other, ...values]
  return {
    rows: seededValues.map((v, at) => ({ id: `r${at}`, v })),
    predicate: {
      kind: `and`,
      args: [fieldEq(target), fieldEq(target)],
    } as Predicate,
  }
}
const coldSnapshotCheckpoint = `cold indexed conjunction`
const coldSnapshotState = `BTreeIndex cold snapshot matches a proper equality subset`
const coldSnapshotLaw = `Cold indexed snapshots return exactly the TRUE rows and preserve the existing same-history work savings.`

// Read public cardinality as well as filtered keys: a missing nonmatching seed
// would otherwise preserve both snapshots and fabricate the proper-subset reach.
async function driveColdSnapshot(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  omitNonmatchingSeed = false,
): Promise<void> {
  const { rows, predicate } = coldSnapshotInput(history)
  const client = new DbClient()
  const collection = client.collection(
    collectionOptions<Row, string>({
      id: `cold-where-publication`,
      getKey: (row) => row.id,
      gcTime: 0,
      sync: { sync() {} },
    }),
    {
      initialData: rows
        .filter(({ id }) => !omitNonmatchingSeed || id !== `r1`)
        .map(({ id, v }) => sourceRow(id, v)),
    },
  )
  await withOracleCleanup(() => {
    collection.createIndex((row) => row.v, { indexType: BTreeIndex })
    const snapshot = (optimizedOnly: boolean) =>
      collection
        .currentStateAsChanges({
          where: irPredicate(predicate),
          optimizedOnly,
        })
        ?.map(({ key }) => String(key))
        .sort()
    observe(coldSnapshotCheckpoint, {
      direct: snapshot(false),
      indexed: snapshot(true),
      total: collection.size,
    })
    return Promise.resolve()
  }, [() => collection.cleanup()])
}

describe(`WHERE predicate publication oracle`, () => {
  // Keep the independent Kleene model and compare every receiving path. The adapter records data and retains assertion
  // diagnostics separately; setup and cleanup errors remain driver errors.
  oracleProperty({
    id: property,
    law: {
      statement: `Filtered consumers publish exactly the TRUE rows and their entry/update/exit messages; snapshots reflect that predicate after subscription and each source transaction.`,
      authority: `The SQL three-valued filtering and subscription contract stated at the start of this owner.`,
      limits: `The bounded predicate and source-transaction grammar on scan, BasicIndex, BTreeIndex, custom comparator-group and translating BTree subclass paths; callback type/key and snapshot membership, without cleanup or restart histories.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/basic-index.ts',
      'src/indexes/btree-index.ts#BTreeIndex.[readExactBucket]',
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
          `untranslated-key`,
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

  oracleProperty({
    id: `where-predicate.cold-indexed-work`,
    law: {
      statement: coldSnapshotLaw,
      authority: `The SQL WHERE contract stated at the start of this owner; relative site work follows the maintainer decision on 2026-11-12.`,
      limits: `Cold DbClient initialData seeds from the existing bounded scalar-row grammar, one ordinary BTreeIndex, repeated indexed equality conjuncts, and ordinary/indexed-only current snapshots. No sync run, subscription, changes, elapsed-time or arbitrary custom-index work claim.`,
    },
    owns: [
      'src/indexes/btree-index.ts#BTreeIndex.[readExactBucket]',
      'src/utils/index-optimization.ts#optimizeExpressionWithIndexes',
    ],
    work: { ratio: 1 },
    histories: {
      arbitrary: historyArbitrary,
      runs: 80,
      fixedSeeds: [44_500_301],
      states: [coldSnapshotState],
      constructed: [
        {
          name: `a cold equality conjunction keeps matching and nonmatching seeds`,
          enters: [coldSnapshotState],
          build: (history: History) => history,
        },
      ],
    },
    model: (history) => {
      const { rows, predicate } = coldSnapshotInput(history)
      const modelRows = new Map(
        rows.map((row) => [row.id, settledModelRow(row.id, row.v)]),
      )
      const keys = expectedVisible(predicate, modelRows)
      return { direct: keys, indexed: keys, total: rows.length }
    },
    driver: driveColdSnapshot,
    reached: (_history, trace) => {
      const value = trace.find(
        ({ checkpoint }) => checkpoint === coldSnapshotCheckpoint,
      )?.value as { indexed?: Array<string>; total?: number } | undefined
      return value?.indexed &&
        value.indexed.length > 0 &&
        value.indexed.length < (value.total ?? 0)
        ? [coldSnapshotState]
        : []
    },
    check: (_history, trace, expected) =>
      differs(
        coldSnapshotCheckpoint,
        coldSnapshotLaw,
        trace.find(({ checkpoint }) => checkpoint === coldSnapshotCheckpoint)
          ?.value,
        expected,
      ) ?? pass,
    calibrations: [
      {
        name: `rejects an omitted nonmatching cold seed`,
        law: coldSnapshotLaw,
        history: {
          constructed: `a cold equality conjunction keeps matching and nonmatching seeds`,
        },
        driver: (history, observe) => driveColdSnapshot(history, observe, true),
      },
      {
        name: `rejects a missing cold indexed snapshot`,
        law: coldSnapshotLaw,
        history: {
          constructed: `a cold equality conjunction keeps matching and nonmatching seeds`,
        },
        corrupt: (trace) =>
          trace.map((observation) =>
            observation.checkpoint === coldSnapshotCheckpoint
              ? {
                  ...observation,
                  value: { ...(observation.value as object), indexed: [] },
                }
              : observation,
          ),
      },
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
      'src/indexes/btree-index.ts#BTreeIndex.[readExactBucket]',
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
