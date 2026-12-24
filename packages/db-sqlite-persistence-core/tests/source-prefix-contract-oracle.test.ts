/**
 * This oracle owns the applied-source-prefix proof of the SQLite adapter,
 * `SQLiteCorePersistenceAdapter.hasAppliedSourcePrefix`, checked on the value
 * that one proof call returns or the error it rejects with, after an authored
 * durable source log.
 *
 * ```ts
 * adapter.hasAppliedSourcePrefix(eager, { metadataKey, from, through, missingKeys })
 *   // → true when the callback ending at `through` is in the retained source journal
 *   //   and every missing key is absent and was deleted at `through` or later
 *   // → false for a managed target, an unknown key, an unapplied `through`, a pruned journal
 * adapter.hasAppliedSourcePrefix(eager, { from, through: current, missingKeys: [] }) // → true, whatever the journal holds
 * staleAdapter.hasAppliedSourcePrefix(eager, prefix) // → rejects InvalidPersistedCollectionConfigError
 * ```
 *
 * Why can a journal that holds the right deletion still refuse? The proof is
 * an endpoint walk: it needs every transaction after `from` in the retained
 * journal, each one a source edge of the same progress key whose endpoint is
 * the next one's start. A deletion that is real but sits behind a pruned row,
 * a reset, or an unsourced write is not evidence.
 *
 * Three parts decide the answer. The source journal: one row per applied
 * transaction, newest first, each with its source edge (key and previous
 * token) and its effects; a reset (baseline replacement) keeps no effects. The
 * progress key: its current token in collection metadata. The key set: the
 * stored keys and the trigger that marks an untracked physical deletion.
 *
 * For every eager target and authored log in this grammar, the proof equals
 * the capability contract: "The source callback ending at `through` was
 * applied, and every missing key was deleted by that callback or by a later
 * transaction in the same certified source prefix." The November 25 decision
 * scopes the proof to one eager shape with a certified shared source position,
 * and says that a retained journal proves exact endpoints, so a managed target
 * and a pruned journal give false. A key that storage holds was not omitted;
 * untracked physical loss gives no omission authority (the source-prefix
 * authority law). The current token alone proves the callback that ends at
 * it when no key is missing, however much of the journal is pruned. Through a
 * stale schema descriptor the proof rejects, as every stale durable operation
 * does (schema-factory law). A caller that gets a wrong true acknowledges a
 * callback whose rows it never applied; a wrong false makes it refetch.
 *
 * The model folds the authored log into stored keys and deletions; it never
 * reads production. Histories vary the target, schema freshness, progress
 * key, a prelude, the entry that ends at `from`, filler edges inside the
 * callback, the entry that ends at `through`, later edges, one optional
 * interrupting write, the query (a callback, exact identity, or an unapplied
 * end), the requested keys, the journal row cap, and a raw physical loss. The
 * driver runs the real adapter over node:sqlite and records the proof's
 * return value or its error, so a mutant that crashes production is judged.
 *
 * The work bound holds the walk to the shipped code's own site evaluations: a
 * walk that tests more of its stop condition, or reads past the first edge
 * after `from`, does more work for the same answer.
 *
 * Limits: a deletion of a requested key strictly inside the callback (between
 * `from` and `through`) is outside the grammar, because the contract can be
 * read as counting it or not. `from` equals `through` only at the current
 * token with no missing keys. An unsourced write, an other-key edge, or a
 * reset inside the callback's prefix appears only beside a key the source
 * never wrote, so whether such a write breaks an otherwise valid prefix is not
 * judged. A source edge that does not set its own progress key is not
 * generated. A stale schema descriptor is judged only with an eager target.
 * One collection, two requestable keys, at most nine transactions.
 */
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-config'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import {
  SQLiteCorePersistenceAdapter,
  createPersistedTableName,
  encodePersistedStorageKey,
} from '../src'
import {
  resolveSourcePrefixLog,
  sourcePrefixContractModel,
  sourcePrefixStoredKeys,
} from './source-prefix-contract-model-oracle'
import { createDriver } from './sqlite-resume-snapshot-support'
import type {
  EdgeEntry,
  InterruptEntry,
  KeyAction,
  ResetEntry,
  SourcePrefixContractHistory,
  SourcePrefixExpectation,
} from './source-prefix-contract-model-oracle'
import type { Observation } from '../../db/tests/oracle-config'

// Node 22 omits node:sqlite from builtinModules, which Vitest uses to
// externalize imports in jsdom. Load the real built-in directly.
const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)

const law = `source-prefix contract proof`
const progressKey = `oracle:source-prefix`
const otherProgressKey = `oracle:other-source`
const checkpoint = `source-prefix proof`

type ProofOutcome =
  | { outcome: `returned`; value: unknown }
  | { outcome: `rejected`; name: string }
type ProofResult = {
  cleanupErrors?: ReadonlyArray<string>
  proof: ProofOutcome
  journalRows: number
  storedKeys: ReadonlyArray<string>
  keySet: string
}

// The grammar. Each record takes its histories back: kinds are primitive
// constants and every leaf is a primitive.
const keyAction: fc.Arbitrary<KeyAction> = fc.constantFrom(
  `none`,
  `insert`,
  `delete`,
)
const edge: fc.Arbitrary<EdgeEntry> = fc.record({
  kind: fc.constant(`edge` as const),
  a: keyAction,
  b: keyAction,
})
const reset: fc.Arbitrary<ResetEntry> = fc.record({
  kind: fc.constant(`reset` as const),
  a: fc.boolean(),
  b: fc.boolean(),
})
const unsourced = fc.record({ kind: fc.constant(`unsourced` as const) })
const interruptEntry: fc.Arbitrary<InterruptEntry> = fc.oneof(
  unsourced,
  fc.record({ kind: fc.constant(`other-key` as const) }),
  fc.record({
    kind: fc.constant(`reset` as const),
    a: fc.constant(false as const),
    b: fc.constant(false as const),
  }),
)
const weighted = <T extends string | boolean>(common: T, rare: T) =>
  fc.oneof(
    { arbitrary: fc.constant(common), weight: 5 },
    { arbitrary: fc.constant(rare), weight: 1 },
  )
const history: fc.Arbitrary<SourcePrefixContractHistory> = fc.record(
  {
    target: weighted<`eager` | `managed`>(`eager`, `managed`),
    stale: weighted(false, true),
    progressKey: weighted<`known` | `unknown`>(`known`, `unknown`),
    prelude: fc.array(fc.oneof(edge, reset, unsourced), { maxLength: 2 }),
    start: fc.oneof(edge, reset),
    between: fc.integer({ min: 0, max: 2 }),
    through: edge,
    after: fc.array(edge, { maxLength: 2 }),
    interrupt: fc.option(
      fc.record({ at: fc.integer({ min: 0, max: 2 }), entry: interruptEntry }),
      { nil: undefined },
    ),
    query: fc.oneof(
      { arbitrary: fc.constant(`callback` as const), weight: 4 },
      { arbitrary: fc.constant(`exact` as const), weight: 1 },
      { arbitrary: fc.constant(`ahead` as const), weight: 1 },
    ),
    missing: fc.record({
      a: fc.boolean(),
      b: fc.boolean(),
      unproven: weighted(false, true),
    }),
    prune: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
    rawLoss: fc.option(fc.constantFrom(`a` as const, `b` as const), {
      nil: undefined,
    }),
  },
  {
    requiredKeys: [
      `target`,
      `stale`,
      `progressKey`,
      `prelude`,
      `start`,
      `between`,
      `through`,
      `after`,
      `query`,
      `missing`,
    ],
  },
)

/**
 * The states the law needs, read from the plan. The trace confirms the
 * physical premises that the plan cannot guarantee: a pruned journal and an
 * untracked loss.
 */
function contractStates(
  plan: SourcePrefixContractHistory,
  result?: ProofResult,
): Array<string> {
  const expected = sourcePrefixContractModel(plan)
  if (expected.kind === `rejects`) return [`stale adapter`]
  const states: Array<string> = (required as ReadonlyArray<string>).includes(
    expected.reason,
  )
    ? [expected.reason]
    : []
  const { entries, fromIndex, throughIndex, query } =
    resolveSourcePrefixLog(plan)
  if (expected.reason === `journal pruned` && result)
    if (result.journalRows >= entries.length) return []
  if (expected.reason === `untracked physical loss` && result)
    if (result.keySet !== `incompatible`) return []
  if (expected.reason === `exact identity` && entries.at(-1)?.kind === `reset`)
    states.push(`exact identity at a reset`)
  if (
    plan.interrupt &&
    plan.query === `callback` &&
    expected.reason !== `managed target`
  )
    states.push(`span interrupted by ${plan.interrupt.entry.kind}`)
  if (expected.value) {
    const throughEntry = entries[throughIndex]!
    const atThrough =
      throughEntry.kind === `edge` &&
      query.missingKeys.some((key) => throughEntry.deletes.includes(key))
    if (atThrough) states.push(`deletion at through`)
    else if (query.missingKeys.length > 0) states.push(`deletion after through`)
    else if (plan.query === `callback`)
      states.push(`callback without missing keys`)
    if (fromIndex >= 0 && entries[fromIndex]!.kind === `reset`)
      states.push(`callback from a reset`)
  }
  return states
}

const required = [
  `managed target`,
  `stale adapter`,
  `unknown progress key`,
  `untracked physical loss`,
  `missing key present`,
  `exact identity`,
  `exact identity at a reset`,
  `current through`,
  `through not applied`,
  `journal pruned`,
  `missing key not deleted from through onward`,
  `span interrupted by unsourced`,
  `span interrupted by other-key`,
  `span interrupted by reset`,
  `deletion at through`,
  `deletion after through`,
  `callback without missing keys`,
  `callback from a reset`,
] as const

const none: EdgeEntry = { kind: `edge`, a: `none`, b: `none` }
const insertBoth: EdgeEntry = { kind: `edge`, a: `insert`, b: `insert` }
const deleteA: EdgeEntry = { kind: `edge`, a: `delete`, b: `none` }
const eagerBase = (
  base: SourcePrefixContractHistory,
): SourcePrefixContractHistory => ({
  ...base,
  target: `eager`,
  stale: false,
  progressKey: `known`,
  prelude: [insertBoth],
  start: none,
  between: base.between,
  through: none,
  after: [],
  interrupt: undefined,
  query: `callback`,
  missing: { a: false, b: false, unproven: false },
  prune: undefined,
  rawLoss: undefined,
})
const constructions: Record<
  (typeof required)[number],
  (base: SourcePrefixContractHistory) => SourcePrefixContractHistory
> = {
  'managed target': (base) => ({ ...eagerBase(base), target: `managed` }),
  'stale adapter': (base) => ({ ...eagerBase(base), stale: true }),
  'unknown progress key': (base) => ({
    ...eagerBase(base),
    progressKey: `unknown`,
  }),
  'untracked physical loss': (base) => ({
    ...eagerBase(base),
    after: [deleteA],
    missing: { a: true, b: false, unproven: false },
    rawLoss: `b`,
  }),
  'missing key present': (base) => ({
    ...eagerBase(base),
    missing: { a: true, b: false, unproven: false },
  }),
  'exact identity': (base) => ({ ...eagerBase(base), query: `exact` }),
  // The callback ends at the current token, so a journal that kept only that
  // row still proves it.
  'current through': (base) => ({
    ...eagerBase(base),
    between: 1,
    prune: 1,
  }),
  'exact identity at a reset': (base) => ({
    ...eagerBase(base),
    query: `exact`,
    interrupt: { at: 0, entry: { kind: `reset`, a: false, b: false } },
  }),
  'through not applied': (base) => ({
    ...eagerBase(base),
    after: [deleteA],
    query: `ahead`,
    missing: { a: true, b: false, unproven: false },
  }),
  'journal pruned': (base) => ({
    ...eagerBase(base),
    between: 2,
    after: [deleteA],
    missing: { a: true, b: false, unproven: false },
    prune: 1 + (base.between % 2),
  }),
  'missing key not deleted from through onward': (base) => ({
    ...eagerBase(base),
    prelude: [insertBoth, deleteA],
    missing: { a: true, b: false, unproven: false },
  }),
  'span interrupted by unsourced': (base) => ({
    ...eagerBase(base),
    after: [deleteA],
    interrupt: { at: base.between % 2, entry: { kind: `unsourced` } },
  }),
  'span interrupted by other-key': (base) => ({
    ...eagerBase(base),
    after: [deleteA],
    interrupt: { at: base.between % 2, entry: { kind: `other-key` } },
  }),
  'span interrupted by reset': (base) => ({
    ...eagerBase(base),
    after: [deleteA],
    interrupt: {
      at: base.between % 2,
      entry: { kind: `reset`, a: false, b: false },
    },
  }),
  'deletion at through': (base) => ({
    ...eagerBase(base),
    through: deleteA,
    missing: { a: true, b: false, unproven: false },
  }),
  'deletion after through': (base) => ({
    ...eagerBase(base),
    after: [none, deleteA].slice(base.between % 2),
    missing: { a: true, b: false, unproven: false },
  }),
  'callback without missing keys': (base) => ({
    ...eagerBase(base),
    after: [none],
  }),
  'callback from a reset': (base) => ({
    ...eagerBase(base),
    prelude: [],
    start: { kind: `reset`, a: true, b: true },
    after: [deleteA],
    missing: { a: true, b: false, unproven: false },
  }),
}

type Tx = Parameters<SQLiteCorePersistenceAdapter[`applyCommittedTx`]>[1]
const row = (key: string, version: number) => ({ id: key, version })

async function receive(
  plan: SourcePrefixContractHistory,
): Promise<ProofResult> {
  const database = new DatabaseSync(`:memory:`)
  return retainOracleCleanupObservation<ProofResult>(async () => {
    const collectionId = `source-prefix-contract`
    const target = { kind: `eager` as const, collectionId }
    const writer = new SQLiteCorePersistenceAdapter({
      driver: createDriver(database),
      schemaVersion: 1,
      ...(plan.prune === undefined
        ? {}
        : { appliedTxPruneMaxRows: plan.prune }),
    })
    const { entries, query } = resolveSourcePrefixLog(plan)
    let token: string | undefined
    let otherToken: string | undefined
    for (const [index, entry] of entries.entries()) {
      const seq = index + 1
      const base = { txId: `prefix-${seq}`, term: 1, seq, rowVersion: seq }
      let tx: Tx
      if (entry.kind === `unsourced`)
        tx = {
          ...base,
          truncate: false,
          mutations: entry.inserts.map((key) => ({
            type: `insert` as const,
            key,
            value: row(key, seq),
          })),
        }
      else if (entry.kind === `other-key`) {
        tx = {
          ...base,
          truncate: false,
          sourceProgress: { key: otherProgressKey, previous: otherToken },
          collectionMetadataMutations: [
            { type: `set`, key: otherProgressKey, value: entry.token },
          ],
          mutations: [],
        }
        otherToken = entry.token
      } else {
        tx = {
          ...base,
          truncate: entry.kind === `reset`,
          sourceProgress: { key: progressKey, previous: token },
          collectionMetadataMutations: [
            { type: `set`, key: progressKey, value: entry.token },
          ],
          mutations: [
            ...entry.inserts.map((key) => ({
              type: `insert` as const,
              key,
              value: row(key, seq),
            })),
            ...entry.deletes.map((key) => ({
              type: `delete` as const,
              key,
              value: row(key, seq),
            })),
          ],
        }
        token = entry.token
      }
      await writer.applyCommittedTx(target, tx)
    }
    if (plan.rawLoss !== undefined)
      // An invariant witness at the SQLite boundary: the real key trigger,
      // not a fabricated response, records the untracked loss.
      database
        .prepare(
          `DELETE FROM "${createPersistedTableName(collectionId, `c`)}" WHERE key = ?`,
        )
        .run(encodePersistedStorageKey(plan.rawLoss))
    const snapshot = await writer.loadResumeSnapshot(target)
    const journalRows = Number(
      (
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM applied_tx WHERE collection_id = ?`,
          )
          .get(collectionId) as { count: number }
      ).count,
    )
    if (plan.stale && plan.target === `eager`)
      // A newer schema resolution of the same logical collection.
      await new SQLiteCorePersistenceAdapter({
        driver: createDriver(database),
        schemaVersion: 2,
      }).loadResumeSnapshot(target)
    let proof: ProofOutcome
    try {
      proof = {
        outcome: `returned`,
        value: await writer.hasAppliedSourcePrefix(
          plan.target === `eager`
            ? target
            : {
                kind: `managed`,
                storageCollectionId: collectionId,
                claimId: `unclaimed`,
              },
          {
            metadataKey:
              plan.progressKey === `known`
                ? progressKey
                : `oracle:unknown-source`,
            from: query.from,
            through: query.through,
            missingKeys: query.missingKeys,
          },
        ),
      }
    } catch (error) {
      proof = {
        outcome: `rejected`,
        name: error instanceof Error ? error.name : String(error),
      }
    }
    return {
      proof,
      journalRows,
      storedKeys: snapshot.rows.map(({ key }) => String(key)).sort(),
      keySet: snapshot.keySet.status,
    }
  }, [() => database.close()])
}

function judge(
  plan: SourcePrefixContractHistory,
  result: ProofResult | undefined,
  expected: SourcePrefixExpectation,
) {
  if (!result) return violation(checkpoint, `missing proof observation`, law)
  // The premise: storage holds the keys the authored log leaves.
  const { rows } = sourcePrefixStoredKeys(plan)
  const authored = [...rows].sort()
  if (JSON.stringify(result.storedKeys) !== JSON.stringify(authored))
    return violation(
      `authored log`,
      `stored keys ${JSON.stringify(result.storedKeys)} differ from the authored log's ${JSON.stringify(authored)}`,
      `source-prefix premise`,
    )
  const proof = result.proof
  if (expected.kind === `rejects`)
    return proof.outcome === `rejected` &&
      proof.name === `InvalidPersistedCollectionConfigError`
      ? pass
      : violation(
          checkpoint,
          `a stale schema descriptor's proof must reject, got ${JSON.stringify(proof)}`,
          law,
        )
  return proof.outcome === `returned` && proof.value === expected.value
    ? pass
    : violation(
        checkpoint,
        `expected ${expected.value} (${expected.reason}), got ${JSON.stringify(proof)}`,
        law,
      )
}

const resultOf = (trace: ReadonlyArray<Observation>) =>
  trace.find((point) => point.checkpoint === checkpoint)?.value as
    ProofResult | undefined

oracleProperty({
  id: `sqlite-resume.source-prefix-contract`,
  law: {
    statement: `For every eager collection's authored durable source log, hasAppliedSourcePrefix is true exactly when the callback ending at through is in the retained source journal after from and every missing key is absent and was deleted at through or later; it is false for a managed target, an unknown progress key, an unapplied through, a pruned journal, or untracked physical loss, a callback that ends at the current token with no missing keys is proven by that token alone, and the proof rejects through a stale schema descriptor.`,
    authority: `SyncPersistenceCapabilityV1.resumeSnapshot.hasAppliedSourcePrefix ("The source callback ending at through was applied, and every missing key was deleted by that callback or by a later transaction in the same certified source prefix"); the November 25 source-publication decision in issue-2209-investigation.md (one eager shape, a certified shared source position, a retained journal proves exact endpoints); the sqlite-resume.source-prefix-authority law (untracked physical loss); the schema-factory law that stale durable operations reject.`,
    limits: `No deletion of a requested key strictly between from and through; a stale schema descriptor only with an eager target; from equals through only at the current token with no missing keys; an unsourced write, an other-key edge, or a reset inside the callback's prefix only beside a key the source never wrote; no source edge that leaves its own progress key unset. Native node:sqlite, one collection, two requestable keys and a never-written key, at most nine transactions, journal caps of one to four rows.`,
  },
  owns: [
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.hasAppliedSourcePrefix`,
  ],
  // The walk reads no further than the first edge after `from`. Storage reads
  // are an implementation choice that the oracles bound (decision by Kyle
  // Mathews (GitHub KyleAMathews), 2026-12-17), so the bound is the shipped
  // walk's own work.
  work: { ratio: 1 },
  histories: {
    arbitrary: history,
    fixedSeeds: [50081],
    runs: 100,
    states: [...required],
    constructed: required.map((state) => ({
      name: state,
      enters: [state],
      build: (base: SourcePrefixContractHistory): SourcePrefixContractHistory =>
        constructions[state](base),
    })),
  },
  model: sourcePrefixContractModel,
  driver: async (plan, observe) => {
    observe(checkpoint, await receive(plan))
  },
  check: (plan, trace, expected) => {
    const result = resultOf(trace)
    return withReceivingDiagnostics(
      judge(plan, result, expected),
      result?.cleanupErrors ?? [],
    )
  },
  reached: (plan, trace) => contractStates(plan, resultOf(trace)),
  calibrations: [
    {
      name: `a covered callback cannot be refused`,
      history: { constructed: `deletion after through` },
      law,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) => ({
          ...point,
          value: {
            ...(point.value as ProofResult),
            proof: { outcome: `returned`, value: false },
          },
        })),
    },
    {
      name: `an interrupted prefix cannot prove a never-written key`,
      history: { constructed: `span interrupted by unsourced` },
      law,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) => ({
          ...point,
          value: {
            ...(point.value as ProofResult),
            proof: { outcome: `returned`, value: true },
          },
        })),
    },
    {
      name: `a stale schema descriptor cannot answer`,
      history: { constructed: `stale adapter` },
      law,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) => ({
          ...point,
          value: {
            ...(point.value as ProofResult),
            proof: { outcome: `returned`, value: false },
          },
        })),
    },
    {
      name: `a crashed proof is not a refusal`,
      history: { constructed: `missing key present` },
      law,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((point) => ({
          ...point,
          value: {
            ...(point.value as ProofResult),
            proof: { outcome: `rejected`, name: `TypeError` },
          },
        })),
    },
  ],
})
