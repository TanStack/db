import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { createLiveQueryCollection, eq } from '../src/query/index.js'
import { createTransaction } from '../src/transactions.js'
import {
  expectHistoryEventSemantics,
  expectHistoryOutcome,
  observeHistoryPromise,
  withHistoryCleanup,
} from './optimistic-history-oracle.js'
import {
  isGeneratedOracleCampaign,
  oracleProperty,
  oracleReplayRequested,
} from './oracle-config.js'
import { pass, violation } from './oracle-property.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from './oracle-assertion-adapter.js'
import type { Collection } from '../src/collection/index.js'
import type { ChangeMessage, SyncConfig } from '../src/types.js'
import type { ReplacementRow, Row } from './optimistic-transaction-support.js'
/**
 * # Are transaction payloads and publications whole and ordered?
 *
 * A transaction may author insert, update, and delete operations in any order.
 * Same-key operations collapse to one net request, but the request must retain
 * every authored field and the correct original and modified snapshots.
 * A synchronous `mutate` callback that throws contributes no lasting intent;
 * earlier successful callbacks remain pending and a later callback can commit.
 * Each synchronous authored operation may publish its complete draft prefix.
 * The later mixed-key sync acknowledgement publishes one complete cut, so
 * observers must not see a partial acknowledgement.
 *
 * Small finite matrices cover operation order, optimistic visibility, and
 * resolve, reject, or rollback. Generated payloads vary values and strings.
 * Declarative before/proposed row maps represent expected public snapshots,
 * not Collection caches. The same-key truth table supplies net requests.
 * Shared history helpers judge callback event semantics and promise outcomes.
 * The driver inspects the real mutation
 * payload and callback batches. Deliberate corruptions calibrate observations.
 *
 * Authority: the public manual transaction and Collection mutation contracts
 * in docs/guides/mutations.md, with optimistic snapshot and settlement laws
 * owned by optimistic-history-oracle.ts. This driver checks one Collection,
 * one manual transaction, and controlled sync acknowledgements.
 * It does not establish provider acknowledgement timing, cross-Collection
 * transactions, or arbitrary overlapping same-key histories.
 */

type Operation = `insert` | `update` | `delete`
type Scenario = {
  order: Array<Operation>
  optimistic: boolean
  outcome: `resolve` | `reject` | `rollback`
  value: number
  note: string
}

type ObservationFault =
  | `missing-delete`
  | `untouched-field`
  | `partial-publication`
  | `payload`
  | `string-key`
  | `previous-value`
  | `update-as-insert`
const orders: Array<Array<Operation>> = [
  [`insert`, `update`, `delete`],
  [`insert`, `delete`, `update`],
  [`update`, `insert`, `delete`],
  [`update`, `delete`, `insert`],
  [`delete`, `insert`, `update`],
  [`delete`, `update`, `insert`],
]
// Mixed-key grammar: exactly one insert of key 3, update of existing key 2,
// and delete of existing key 1, in all six orders. The fixed matrix crosses
// optimistic visibility and the three handler outcomes; generation varies
// value (1..100) and note (0..10 chars). Removing order loses payload-order
// checks; removing visibility loses the draft cut; removing outcome loses a
// settlement branch; removing either field variation hides truncated payloads.
// Repeated operations are checked in the same-key grammar below. Deleting an
// absent key is excluded from this mixed-key grammar.

const sameKeySequences = [
  `insert-update`,
  `insert-delete`,
  `update-update`,
  `update-delete`,
  `delete-insert`,
] as const
// The bounded history grammar is two authored operations on one numeric key:
// insert/update followed by update/delete, or a delete followed by a reinsert.
// The applyMutations truth table gives the net request: a reinsert that
// restores the original row cancels the pair; otherwise it is an update from
// the original row whose changes hold exactly the differing fields. A field
// differs by `Object.is`: -0 and 0 are distinct row values, for user writes
// too (maintainer decision 2026-10-29), so a reinsert of -0 over the original
// 0 is an update. Each of the five sequences and both
// handler outcomes runs in the fixed matrix. The generated campaign varies
// the changed number (1..50, or -0) and the note (1..8 chars, or the
// original note, so a reinsert can differ from the original row only by a
// zero's sign; reach `sign-only-reinsert`). Sequence is needed
// to distinguish cancellation from a delivered net request; outcome separates
// payload correctness from later rollback; value and note expose dropped fields.
// An update of an absent key or an insert on an occupied key is invalid here.
type SameKeyScenario = {
  sequence: (typeof sameKeySequences)[number]
  value: number
  note: string
  success: boolean
}

async function runSameKey(
  scenario: SameKeyScenario,
  fault?: `dropped-field` | `canceled-persistence`,
) {
  const { sequence, value, note, success } = scenario
  const startsAbsent = sequence.startsWith(`insert`)
  const endsAbsent = sequence.endsWith(`delete`)
  const reinserts = sequence === `delete-insert`
  const original = { id: 1, value: 0, note: `original` }
  const first = { id: 1, value, note: startsAbsent ? `created` : original.note }
  const final = { ...first, note }
  // Fields of the final row that differ from the original row: a reinsert's
  // or an update's changes. An update that writes a field's own value back
  // records no change for it (the proxy's write law).
  const changedFields = Object.fromEntries(
    ([`value`, `note`] as const)
      .filter((field) => !Object.is(final[field], original[field]))
      .map((field) => [field, final[field]]),
  )
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    sync: {
      sync: (actions) => {
        sync = actions
        actions.begin()
        if (!startsAbsent) actions.write({ type: `insert`, value: original })
        actions.commit()
        actions.markReady()
      },
    },
  })
  const gate = createDeferred<void>()
  let calls = 0
  let request: Array<{
    type: Operation
    original: object
    modified: object
    changes: object
  }> = []
  const tx = createTransaction<Row>({
    autoCommit: false,
    mutationFn: ({ transaction }) => {
      calls++
      request = transaction.mutations.map((mutation) => ({
        type: mutation.type,
        original: userRow(mutation.original as Row),
        modified: userRow(mutation.modified),
        changes: { ...mutation.changes },
      }))
      return gate.promise
    },
  })
  const persisted = observeHistoryPromise(tx.when(`settled`))
  let committed: ReturnType<typeof observeHistoryPromise> | undefined
  await withHistoryCleanup(
    async () => {
      await source.preload()
      tx.mutate(() => {
        if (startsAbsent) source.insert(first)
        else if (reinserts) source.delete(1)
        else
          source.update(1, (draft) => {
            draft.value = value
          })
        expectRows(
          source.values(),
          reinserts ? [] : [first],
          `first authored prefix`,
        )
        if (endsAbsent) source.delete(1)
        else if (reinserts) source.insert(final)
        else
          source.update(1, (draft) => {
            draft.note = note
          })
        expectRows(
          source.values(),
          endsAbsent ? [] : [final],
          `second authored prefix`,
        )
      })
      committed = observeHistoryPromise(tx.commit())
      await Promise.resolve()
      const canceled =
        sequence === `insert-delete` ||
        (reinserts && Object.keys(changedFields).length === 0)
      if (fault === `dropped-field`)
        request = request.map((mutation) => ({
          ...mutation,
          changes: { note },
        }))
      oracleAssertion(`net persistence count`, () =>
        expect(
          calls + (fault === `canceled-persistence` ? 1 : 0),
          `net persistence count`,
        ).toBe(canceled ? 0 : 1),
      )
      const expected = canceled
        ? []
        : [
            {
              type: endsAbsent ? `delete` : startsAbsent ? `insert` : `update`,
              original: startsAbsent ? {} : endsAbsent ? first : original,
              modified: endsAbsent ? first : final,
              changes: endsAbsent
                ? first
                : startsAbsent
                  ? final
                  : changedFields,
            },
          ]
      oracleAssertion(`net authored payload`, () =>
        expect(request, `net authored payload`).toStrictEqual(expected),
      )
      if (success || canceled) gate.resolve()
      else gate.reject(new Error(`same-key rejection`))
      await persisted.settled
      await committed.settled
      oracleAssertion('runSameKey', () =>
        expect(persisted.read().status).toBe(
          success || canceled ? `fulfilled` : `rejected`,
        ),
      )
      oracleAssertion('runSameKey', () =>
        expect(committed!.read().status).toBe(
          success || canceled ? `fulfilled` : `rejected`,
        ),
      )
      expectRows(
        source.values(),
        startsAbsent ? [] : [original],
        `manual settlement releases overlay`,
      )
      sync.begin()
      sync.write({
        type: `insert`,
        value: { id: 2, value: 77, note: `later peer` },
      })
      const receipt = sync.commit()
      if (receipt !== true) await receipt
      expectRows(
        source.values(),
        [
          ...(startsAbsent ? [] : [original]),
          { id: 2, value: 77, note: `later peer` },
        ],
        `later source write`,
      )
    },
    () => [
      () => {
        if (tx.state === `pending` || tx.state === `persisting`) tx.rollback()
      },
      () => gate.resolve(),
      () => persisted.settled,
      () => committed?.settled,
      () => source.cleanup(),
    ],
  )
}

describe(`Same-key transaction laws`, () => {
  // A reinsert of the original row restores it, so the pair cancels: no net
  // request and no persistence call. Generation never restores (value >= 1).
  // Each authored sequence then runs with both handler outcomes. One
  // enumerated property replays these scenarios through runSameKey.
  const sameKeyCases: Array<{
    name: string
    scenarios: Array<SameKeyScenario>
  }> = [
    ...[true, false].map((success) => ({
      name: `cancels a delete and a reinsert that restores the row (success=${success})`,
      scenarios: [
        {
          sequence: `delete-insert` as const,
          value: 0,
          note: `original`,
          success,
        },
      ],
    })),
    ...sameKeySequences.map((sequence) => ({
      name: `preserves authored sequence ${sequence}`,
      scenarios: [false, true].map((success) => ({
        sequence,
        success,
        value: 7,
        note: `last`,
      })),
    })),
  ]
  oracleProperty({
    id: `collection-state.same-key-cases`,
    law: {
      statement: `Same-key authored operations collapse to one net request while retaining exact original, modified and changed fields.`,
      authority: `The public manual transaction and Collection mutation contracts in docs/guides/mutations.md and the same-key truth table stated above`,
      limits: `The restoring delete-insert pair and each authored two-operation sequence with both handler outcomes, through the same runSameKey driver and checks as the generated campaign.`,
    },
    owns: [`src/transactions.ts`, `src/collection/mutations.ts`],
    histories: sameKeyCases,
    label: ({ name }) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-state.same-key`,
        plan,
        observe,
        async () => {
          for (const scenario of plan.history.scenarios)
            await runSameKey(scenario)
        },
      ),
    check: forwardAssertionJudgment,
    calibrations: ([`dropped-field`, `canceled-persistence`] as const).map(
      (fault) => ({
        name: `rejects ${fault}`,
        law: `collection-state.same-key`,
        driver: (plan: object, observe: (c: string, v: unknown) => void) =>
          recordAssertionJudgment(
            `collection-state.same-key`,
            plan,
            observe,
            async () => {
              const scenario: SameKeyScenario = {
                sequence:
                  fault === `dropped-field` ? `update-update` : `insert-delete`,
                success: true,
                value: 7,
                note: `last`,
              }
              await runSameKey(scenario)
              try {
                await runSameKey(scenario, fault)
              } catch (error) {
                // Exactly the old matcher: the rejection is an AssertionError.
                if (error instanceof Error && error.name === `AssertionError`)
                  rejectAt(`calibration ${fault}`, error)
                throw new Error(
                  `rejects ${fault}: the check rejected with an error the old matcher did not accept: ${String(error)}`,
                )
              }
            },
          ),
      }),
    ),
  })
  // Preserve the original per-campaign minimum of three sign-only
  // reinserts. Each generated scenario contributes at most one reach hit.
  describe(`same-key campaign reach`, () => {
    let signOnlyReinserts = 0
    beforeEach(() => {
      signOnlyReinserts = 0
    })
    afterEach(({ task }) => {
      if (
        isGeneratedOracleCampaign(task.name) &&
        task.result?.state !== `fail` &&
        !oracleReplayRequested()
      )
        expect(
          signOnlyReinserts,
          `sign-only-reinsert history minimum`,
        ).toBeGreaterThanOrEqual(3)
    })
    oracleProperty({
      id: `collection-state.same-key`,
      law: {
        statement: `Same-key authored operations collapse to one net request while retaining exact original, modified and changed fields.`,
        authority: `The public manual transaction and Collection mutation contracts in docs/guides/mutations.md and the same-key truth table stated above`,
        limits: `The existing two-operation numeric-key grammar with controlled sync acknowledgement; provider timing, cross-Collection transactions and arbitrary overlapping histories remain outside this driver.`,
      },
      // What this oracle owns: the gap report judges the transaction's authored
      // payload and its same-key merge, and the Collection's mutation intake, by this
      // file's tests.
      // The check drivers run one history and compare its public observations with
      // the expected world they compute from the scenario. The typed-key payload model
      // is the authored key list.
      owns: [`src/transactions.ts`, `src/collection/mutations.ts`],
      histories: {
        arbitrary: fc.oneof(
          {
            weight: 4,
            arbitrary: fc.record({
              sequence: fc.constantFrom(...sameKeySequences),
              success: fc.boolean(),
              value: fc.oneof(fc.integer({ min: 1, max: 50 }), fc.constant(-0)),
              note: fc.oneof(
                fc
                  .string({ minLength: 1, maxLength: 8 })
                  .map((s) => `new:${s}`),
                fc.constant(`original`),
              ),
            }),
          },
          // A reinsert that differs from the original row only by a
          // zero's sign; at random, one history in 20 is one.
          {
            weight: 1,
            arbitrary: fc.record({
              sequence: fc.constant(`delete-insert` as const),
              success: fc.boolean(),
              value: fc.constant(-0),
              note: fc.constant(`original`),
            }),
          },
        ),
        runs: 40,
        fixedSeeds: [505201],
        measured: [`sign-only-reinsert`],
      },
      resolve: (history) => ({ history }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `collection-state.same-key`,
          plan,
          observe,
          () => {
            const scenario = plan.history
            if (
              scenario.sequence === `delete-insert` &&
              Object.is(scenario.value, -0) &&
              scenario.note === `original`
            ) {
              signOnlyReinserts++
              observe(`reach`, `sign-only-reinsert`)
            }
            return runSameKey(scenario)
          },
        ),
      check: forwardAssertionJudgment,
    })
  })
})

type ReplacementMutation = {
  type: Operation
  original: object
  modified: object
  changes: object
  metadata: unknown
  syncMetadata: Record<string, unknown>
}

async function runDeleteInsertReplacement(
  replacements: ReadonlyArray<ReplacementRow>,
  expected: ReplacementMutation | undefined,
  original: ReplacementRow = { id: 1, value: 0, note: `original` },
  author?: (collection: Collection<ReplacementRow, number>) => void,
) {
  const collection = createCollection<ReplacementRow, number>({
    getKey: (row) => row.id,
    sync: {
      getSyncMetadata: () => ({ insert: true, shared: `insert` }),
      sync: (actions) => {
        actions.begin()
        actions.write({ type: `insert`, value: original })
        actions.metadata?.row.set(1, { delete: true, shared: `delete` })
        actions.commit()
        actions.markReady()
      },
    },
  })
  let calls = 0
  let request: Array<ReplacementMutation> = []
  const transaction = createTransaction<ReplacementRow>({
    autoCommit: false,
    mutationFn: ({ transaction: persisted }) => {
      calls++
      request = persisted.mutations.map((mutation) => ({
        type: mutation.type,
        original: { ...mutation.original },
        modified: { ...mutation.modified },
        changes: { ...mutation.changes },
        metadata: mutation.metadata,
        syncMetadata: { ...mutation.syncMetadata },
      }))
      return Promise.resolve()
    },
  })
  const settlement = transaction.when(`settled`).catch(() => undefined)

  return withHistoryCleanup(
    async () => {
      await collection.preload()
      transaction.mutate(() => {
        if (author) {
          author(collection)
          return
        }
        for (const [index, replacement] of replacements.entries()) {
          collection.delete(1, {
            metadata: { operation: `delete`, index },
          })
          collection.insert(replacement, {
            metadata: { operation: `insert`, index },
          })
        }
      })

      await transaction.commit()
      expect(request, `net delete then insert request`).toStrictEqual(
        expected === undefined ? [] : [expected],
      )
      expect(calls, `persistence runs only for a net mutation`).toBe(
        expected === undefined ? 0 : 1,
      )
      expect(
        [...collection.values()].map(userRow),
        `manual settlement releases the optimistic replacement`,
      ).toStrictEqual([original])
      return request
    },
    () => [
      () => {
        if (
          transaction.state === `pending` ||
          transaction.state === `persisting`
        )
          transaction.rollback()
      },
      () => settlement,
      () => collection.cleanup(),
    ],
  )
}

type SymmetricReplacement = {
  name: string
  replacement: ReplacementRow
  changes: object
}
const symmetricReplacements: Array<SymmetricReplacement> = [
  {
    name: `removed field`,
    replacement: { id: 1, value: 0 },
    changes: { note: undefined },
  },
  {
    name: `null field`,
    replacement: { id: 1, value: null, note: null },
    changes: { value: null, note: null },
  },
  {
    name: `undefined field`,
    replacement: { id: 1, value: undefined, note: `original` },
    changes: { value: undefined },
  },
  {
    name: `added field`,
    replacement: { id: 1, value: 0, note: `original`, added: `new` },
    changes: { added: `new` },
  },
]

async function convertToSymmetricUpdate({
  replacement,
  changes,
}: SymmetricReplacement): Promise<void> {
  await runDeleteInsertReplacement([replacement], {
    type: `update`,
    original: { id: 1, value: 0, note: `original` },
    modified: replacement,
    changes,
    metadata: { operation: `insert`, index: 0 },
    syncMetadata: {
      delete: true,
      shared: `insert`,
      insert: true,
    },
  })
}

async function cancelExactRestoration(): Promise<void> {
  await runDeleteInsertReplacement(
    [{ id: 1, value: 0, note: `original` }],
    undefined,
  )
}

async function reduceRepeatedPairs(): Promise<void> {
  const first = { id: 1, value: 1, note: `first` }
  const final = { id: 1, value: 2, added: `final` }
  await runDeleteInsertReplacement([first, final], {
    type: `update`,
    original: { id: 1, value: 0, note: `original` },
    modified: final,
    changes: { value: 2, note: undefined, added: `final` },
    metadata: { operation: `insert`, index: 1 },
    syncMetadata: {
      delete: true,
      shared: `insert`,
      insert: true,
    },
  })
}

async function preserveFirstPreimage(): Promise<void> {
  const original = { id: 1, value: 0, note: `original` }
  const replacement = { id: 1, value: 2, note: `original` }
  await runDeleteInsertReplacement(
    [],
    {
      type: `update`,
      original,
      modified: replacement,
      changes: { value: 2 },
      metadata: { operation: `insert` },
      syncMetadata: {
        delete: true,
        shared: `insert`,
        insert: true,
      },
    },
    original,
    (collection) => {
      collection.update(1, (draft) => {
        draft.value = 1
      })
      collection.delete([1, 1])
      collection.insert(replacement, {
        metadata: { operation: `insert` },
      })
    },
  )
}

async function compareNestedReplacement(): Promise<void> {
  const original = {
    id: 1,
    value: 0,
    note: `original`,
    nested: { count: 1 },
  }
  await runDeleteInsertReplacement(
    [{ ...original, nested: { count: 1 } }],
    undefined,
    original,
  )
  await runDeleteInsertReplacement(
    [{ ...original, nested: { count: 2 } }],
    {
      type: `update`,
      original,
      modified: { ...original, nested: { count: 2 } },
      changes: { nested: { count: 2 } },
      metadata: { operation: `insert`, index: 0 },
      syncMetadata: {
        delete: true,
        shared: `insert`,
        insert: true,
      },
    },
    original,
  )
}

async function deliverSymbolReplacement(): Promise<void> {
  const field = Symbol(`replacement field`)
  const original = { id: 1, value: 0, [field]: 0 }
  const replacement = { id: 1, value: 0, [field]: 1 }
  const request = await runDeleteInsertReplacement(
    [replacement],
    {
      type: `update`,
      original,
      modified: replacement,
      changes: {},
      metadata: { operation: `insert`, index: 0 },
      syncMetadata: {
        delete: true,
        shared: `insert`,
        insert: true,
      },
    },
    original,
  )

  expect(Reflect.ownKeys(request[0]!.changes)).toStrictEqual([])
  expect(Reflect.get(request[0]!.modified, field)).toBe(1)
}

async function useOwnStringKeyOrder(): Promise<void> {
  const original = {
    10: `remove numeric`,
    2: `stable numeric`,
    id: 1,
    value: 0,
    before: `remove string`,
    stable: `same`,
  }
  const replacement = {
    1: `add numeric`,
    2: `stable numeric`,
    id: 1,
    value: 0,
    stable: `same`,
    after: `add string`,
  }
  const request = await runDeleteInsertReplacement(
    [replacement],
    {
      type: `update`,
      original,
      modified: replacement,
      changes: {
        1: `add numeric`,
        10: undefined,
        before: undefined,
        after: `add string`,
      },
      metadata: { operation: `insert`, index: 0 },
      syncMetadata: {
        delete: true,
        shared: `insert`,
        insert: true,
      },
    },
    original,
  )

  expect(Object.keys(request[0]!.changes)).toStrictEqual([
    `1`,
    `10`,
    `before`,
    `after`,
  ])
}

// Each history names one authored replacement; its body runs
// runDeleteInsertReplacement with the request that history owes.
const deleteInsertCases: ReadonlyArray<readonly [string, () => Promise<void>]> =
  [
    [`cancels an exact same-key restoration`, cancelExactRestoration],
    ...symmetricReplacements.map(
      (row) =>
        [
          `converts a ${row.name} to one symmetric update`,
          () => convertToSymmetricUpdate(row),
        ] as const,
    ),
    [
      `reduces repeated delete and insert pairs to the final net update`,
      reduceRepeatedPairs,
    ],
    [
      `preserves the first preimage through duplicate deletes before replacement`,
      preserveFirstPreimage,
    ],
    [
      `compares nested replacement values structurally`,
      compareNestedReplacement,
    ],
    [
      `delivers a replacement that differs only by an enumerable symbol`,
      deliverSymbolReplacement,
    ],
    [
      `uses own-string key order for a symmetric replacement diff`,
      useOwnStringKeyOrder,
    ],
  ]

describe(`Delete then insert transaction laws`, () => {
  oracleProperty({
    id: `collection-state.delete-insert`,
    law: {
      statement: `A same-key delete then insert in one transaction reaches the handler as its net request: nothing for an exact restoration, otherwise one symmetric update with the first preimage, the final row and its exact changes.`,
      authority: `The public manual transaction and Collection mutation contracts in docs/guides/mutations.md and the same-key truth table stated above`,
      limits: `The named authored replacements over one Collection and one manual transaction; each history states the request it owes.`,
    },
    owns: [`src/transactions.ts`, `src/collection/mutations.ts`],
    histories: deleteInsertCases.map(([name]) => name),
    label: (name) => name,
    resolve: (name) => ({
      run: deleteInsertCases.find(([candidate]) => candidate === name)![1],
    }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-state.delete-insert`,
        plan,
        observe,
        () => plan.run(),
      ),
    check: forwardAssertionJudgment,
  })
})

// Observe user fields without discarding unexpected fields or undefined keys.
function userRow<T extends object>(value: T): T {
  const copy = { ...value } as Record<string, unknown>
  for (const field of [`$hasPendingWrites`, `$origin`, `$key`, `$collectionId`])
    delete copy[field]
  return copy as T
}
const ordered = (rows: Iterable<Row>) =>
  [...rows].map(userRow).sort((a, b) => a.id - b.id)

function expectRows(
  actual: Iterable<Row>,
  expected: Iterable<Row>,
  cut: string,
) {
  oracleAssertion(cut, () =>
    expect(ordered(actual), cut).toStrictEqual(ordered(expected)),
  )
}

async function runTransaction(scenario: Scenario, fault?: ObservationFault) {
  const base = new Map<number, Row>([
    [1, { id: 1, value: -1, note: `deleted` }],
    [2, { id: 2, value: 0, note: `untouched update field` }],
    [4, { id: 4, value: -4, note: `unrelated peer` }],
  ])
  const proposed = new Map(base)
  proposed.delete(1)
  proposed.set(2, { ...base.get(2)!, value: scenario.value })
  proposed.set(3, { id: 3, value: scenario.value + 1, note: scenario.note })
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode: `full`,
      sync: (actions) => {
        sync = actions
        actions.begin()
        for (const row of base.values())
          actions.write({ type: `insert`, value: { ...row } })
        actions.commit()
        actions.markReady()
      },
    },
  })
  const derived = createLiveQueryCollection({
    query: (q) => q.from({ row: source }),
  })
  const pendingOnly = createLiveQueryCollection({
    query: (q) =>
      q
        .from({ row: source })
        .where(({ row }) => eq(row.$hasPendingWrites, true)),
  })
  const gate = createDeferred<void>()
  let payload:
    | Array<{
        type: Operation
        key: unknown
        original: object
        modified: Row
        changes: object
      }>
    | undefined
  let mutationCalls = 0
  const tx = createTransaction<Row>({
    autoCommit: false,
    mutationFn: ({ transaction }) => {
      mutationCalls++
      payload = transaction.mutations.map((mutation) => ({
        type: mutation.type,
        key: mutation.key,
        original: { ...mutation.original },
        modified: userRow(mutation.modified),
        changes: { ...mutation.changes },
      }))
      return gate.promise
    },
  })
  const persisted = observeHistoryPromise(tx.when(`settled`))
  const settled = observeHistoryPromise(tx.when(`settled`))
  let committed: ReturnType<typeof observeHistoryPromise<typeof tx>> | undefined
  let subscription: ReturnType<typeof source.subscribeChanges> | undefined
  const replica = new Map<number, Row>()
  const publications: Array<{
    before: Map<number, Row>
    changes: Array<ChangeMessage<Row>>
    rows: Array<Row>
    replica: Array<Row>
  }> = []
  const failure = new Error(`authored mutation failure`)
  let checked = 0
  const check = (
    expected: Map<number, Row>,
    label: string,
    graph = true,
    pendingKeys: ReadonlySet<number> = new Set(),
  ) => {
    for (const [surface, rows] of [
      [`source`, [...source.values()]],
      ...(graph ? ([[`derived`, [...derived.values()]]] as const) : []),
    ] as const) {
      for (const row of rows) {
        const expectedPending = pendingKeys.has(row.id)
        oracleAssertion(
          `${label}: ${surface} row ${row.id} pending local write`,
          () =>
            expect(
              row.$hasPendingWrites,
              `${label}: ${surface} row ${row.id} pending local write`,
            ).toBe(expectedPending),
        )
      }
    }
    const read = ordered(source.values())
    // Test-only faults alter captured observations, never the expected world or
    // runtime. Every fault also runs beside the same healthy real driver.
    if (fault === `missing-delete` && label === `authoritative acknowledgement`)
      read.push({ ...base.get(1)! })
    if (fault === `untouched-field` && label === `draft update`)
      read.find((row) => row.id === 2)!.note = `wrong untouched field`
    if (
      fault === `partial-publication` &&
      label === `authoritative acknowledgement`
    ) {
      const partial = new Map(base)
      partial.delete(1)
      publications.splice(checked, 0, {
        before: new Map(base),
        changes: [],
        rows: ordered(partial.values()),
        replica: ordered(partial.values()),
      })
    }
    expectRows(read, expected.values(), `${label}: source`)
    if (graph) {
      expectRows(derived.values(), expected.values(), `${label}: derived`)
      expectRows(
        pendingOnly.values(),
        [...expected.values()].filter((row) => pendingKeys.has(row.id)),
        `${label}: pending-only query`,
      )
    }
    expectRows(replica.values(), expected.values(), `${label}: replica`)
    for (const publication of publications.slice(checked)) {
      expectHistoryEventSemantics(
        publication.before,
        publication.changes,
        label,
      )
      for (const change of publication.changes) {
        oracleAssertion(`${label}: native callback key type`, () =>
          expect(typeof change.key, `${label}: native callback key type`).toBe(
            `number`,
          ),
        )
        oracleAssertion(`${label}: callback key matches row`, () =>
          expect(change.key, `${label}: callback key matches row`).toBe(
            change.value.id,
          ),
        )
      }
      expectRows(publication.rows, expected.values(), `${label}: callback read`)
      expectRows(
        publication.replica,
        expected.values(),
        `${label}: callback delta`,
      )
    }
    checked = publications.length
  }
  return withHistoryCleanup(
    async () => {
      await Promise.all([derived.preload(), pendingOnly.preload()])
      subscription = source.subscribeChanges(
        (batch) => {
          const before = new Map(replica)
          // Copy entries before reduction: key identity and previous values
          // cannot be recovered from a final reconstructed row snapshot.
          const changes = batch.map((change) => ({
            ...change,
            type:
              fault === `update-as-insert` && change.type === `update`
                ? (`insert` as const)
                : change.type,
            key: fault === `string-key` ? String(change.key) : change.key,
            value: userRow(change.value),
            ...(`previousValue` in change
              ? {
                  previousValue: change.previousValue
                    ? {
                        ...userRow(change.previousValue),
                        ...(fault === `previous-value`
                          ? { note: `wrong prior note` }
                          : {}),
                      }
                    : change.previousValue,
                }
              : {}),
          }))
          for (const change of changes) {
            if (change.type === `delete`) replica.delete(change.key as number)
            else replica.set(change.key as number, userRow(change.value))
          }
          publications.push({
            before,
            changes,
            rows: ordered(source.values()),
            replica: ordered(replica.values()),
          })
        },
        { includeInitialState: true },
      )
      check(base, `initial`)
      const draftRows = new Map(base)
      const draftPendingKeys = new Set<number>()
      tx.mutate(() => {
        for (const operation of scenario.order) {
          if (operation === `delete`)
            source.delete(1, { optimistic: scenario.optimistic })
          else if (operation === `insert`)
            source.insert(
              { ...proposed.get(3)! },
              { optimistic: scenario.optimistic },
            )
          else
            source.update(2, { optimistic: scenario.optimistic }, (draft) => {
              draft.value = scenario.value
            })
          // mutate groups persistence, not synchronous Collection calls. Each
          // authored operation may publish its own complete draft prefix.
          if (operation === `delete`) draftRows.delete(1)
          else if (operation === `insert`) {
            draftRows.set(3, proposed.get(3)!)
            if (scenario.optimistic) draftPendingKeys.add(3)
          } else {
            draftRows.set(2, proposed.get(2)!)
            if (scenario.optimistic) draftPendingKeys.add(2)
          }
          check(
            scenario.optimistic ? draftRows : base,
            `draft ${operation}`,
            false,
            draftPendingKeys,
          )
        }
      })
      const pendingRows = scenario.optimistic ? proposed : base
      check(pendingRows, `complete mutation scope`, true, draftPendingKeys)
      committed = observeHistoryPromise(tx.commit())
      oracleAssertion(`whole mutation persistence delivery count`, () =>
        expect(mutationCalls, `whole mutation persistence delivery count`).toBe(
          1,
        ),
      )
      oracleAssertion(`actual mutation function entered`, () =>
        expect(payload, `actual mutation function entered`).toBeDefined(),
      )
      if (fault === `payload`)
        payload![0]!.modified.note = `wrong transmitted value`
      const expectedPayload = scenario.order.map((type) => {
        const key = type === `insert` ? 3 : type === `update` ? 2 : 1
        return {
          type,
          key,
          original: type === `insert` ? {} : base.get(key)!,
          modified: type === `delete` ? base.get(key)! : proposed.get(key)!,
          changes:
            type === `update`
              ? { value: scenario.value }
              : type === `insert`
                ? proposed.get(key)!
                : base.get(key)!,
        }
      })
      oracleAssertion(`whole authored mutation payload`, () =>
        expect(payload, `whole authored mutation payload`).toStrictEqual(
          expectedPayload,
        ),
      )
      expectHistoryOutcome(
        persisted.read(),
        { status: `pending` },
        `held persistence`,
      )
      expectHistoryOutcome(
        settled.read(),
        { status: `pending` },
        `held settled receipt`,
      )
      expectHistoryOutcome(
        committed.read(),
        { status: `pending` },
        `held commit`,
      )
      check(pendingRows, `held handler`, true, draftPendingKeys)
      if (scenario.outcome === `reject`) gate.reject(failure)
      else {
        if (scenario.outcome === `rollback`) tx.rollback()
        gate.resolve()
      }
      await Promise.all([persisted.settled, settled.settled, committed.settled])
      oracleAssertion(`settled mutation persistence delivery count`, () =>
        expect(
          mutationCalls,
          `settled mutation persistence delivery count`,
        ).toBe(1),
      )
      expectHistoryOutcome(
        persisted.read(),
        scenario.outcome === `resolve`
          ? { status: `fulfilled`, value: tx }
          : scenario.outcome === `reject`
            ? { status: `rejected`, reason: failure }
            : { status: `rejected` },
        `persistence settlement`,
      )
      expectHistoryOutcome(
        settled.read(),
        scenario.outcome === `resolve`
          ? { status: `fulfilled`, value: tx }
          : scenario.outcome === `reject`
            ? { status: `rejected`, reason: failure }
            : { status: `rejected` },
        `settled receipt`,
      )
      // Manual rollback rejects persistence; the already running commit returns
      // its transaction when the held handler finishes without a new failure.
      expectHistoryOutcome(
        committed.read(),
        scenario.outcome === `reject`
          ? { status: `rejected`, reason: failure }
          : { status: `fulfilled`, value: tx },
        `commit settlement`,
      )
      const accepted = scenario.outcome === `resolve`
      // Unlike completed direct operations, an explicit manual transaction with
      // no queued sync acknowledgement does not retain its optimistic rows.
      check(base, `settled without queued acknowledgement`)
      let expected = new Map(accepted ? proposed : base)
      if (accepted) {
        sync.begin()
        for (const type of scenario.order) {
          const key = type === `insert` ? 3 : type === `update` ? 2 : 1
          sync.write({
            type,
            value: {
              ...(type === `delete` ? base.get(key)! : proposed.get(key)!),
            },
          })
        }
        const receipt = sync.commit()
        if (receipt !== true) await receipt
        check(expected, `authoritative acknowledgement`)
      }
      const peer = { ...base.get(4)!, value: 404 }
      expected = new Map(expected).set(4, peer)
      sync.begin()
      sync.write({ type: `update`, value: { ...peer } })
      const receipt = sync.commit()
      if (receipt !== true) await receipt
      check(expected, `later unrelated source change`)
    },
    () => [
      () => {
        if (tx.state === `pending` || tx.state === `persisting`) tx.rollback()
      },
      () => gate.resolve(),
      () => persisted.settled,
      () => settled.settled,
      () => committed?.settled,
      () => subscription?.unsubscribe(),
      () => pendingOnly.cleanup(),
      () => derived.cleanup(),
      () => source.cleanup(),
    ],
  )
}

describe(`Whole mixed transaction publication`, () => {
  const cells = orders.flatMap((order) =>
    [false, true].flatMap((optimistic) =>
      ([`resolve`, `reject`, `rollback`] as const).map((outcome) => ({
        order,
        optimistic,
        outcome,
      })),
    ),
  )
  oracleProperty({
    id: `collection-state.mixed-transaction`,
    law: {
      statement: `A mixed-key transaction retains whole ordered mutation payloads and publishes coherent row, event and settlement cuts.`,
      authority: `The public manual transaction and Collection mutation contracts in docs/guides/mutations.md, with optimistic snapshot and settlement laws owned by optimistic-history-oracle.ts`,
      limits: `The existing one-Collection manual transaction grammar and controlled sync acknowledgements; provider timing, cross-Collection transactions and arbitrary overlapping same-key histories remain outside this driver.`,
    },
    owns: [`src/transactions.ts`, `src/collection/mutations.ts`],
    histories: {
      arbitrary: fc.record({
        order: fc.constantFrom(...orders),
        optimistic: fc.boolean(),
        outcome: fc.constantFrom(
          `resolve` as const,
          `reject` as const,
          `rollback` as const,
        ),
        value: fc.integer({ min: 1, max: 100 }),
        note: fc.string({ maxLength: 10 }),
      }),
      runs: 100,
      fixedSeeds: [505202],
      fixed: cells.map((cell) => ({
        name: `publishes complete transaction cuts ${JSON.stringify(cell)}`,
        history: { ...cell, value: 17, note: `new row` },
      })),
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-state.mixed-transaction`,
        plan,
        observe,
        () => runTransaction(plan.history),
      ),
    check: forwardAssertionJudgment,
    calibrations: (
      [
        `missing-delete`,
        `untouched-field`,
        `partial-publication`,
        `payload`,
        `string-key`,
        `previous-value`,
        `update-as-insert`,
      ] as const
    ).map((fault) => ({
      name: `rejects captured ${fault} through the real transaction driver's checks`,
      law: `collection-state.mixed-transaction`,
      driver: (plan: object, observe: (c: string, v: unknown) => void) =>
        recordAssertionJudgment(
          `collection-state.mixed-transaction`,
          plan,
          observe,
          async () => {
            const scenario: Scenario = {
              order: [`insert`, `update`, `delete`],
              optimistic: true,
              outcome: `resolve`,
              value: 17,
              note: `new row`,
            }
            await runTransaction(scenario)
            try {
              await runTransaction(scenario, fault)
            } catch (error) {
              // Exactly the old matcher: the rejection is an AssertionError.
              if (error instanceof Error && error.name === `AssertionError`)
                rejectAt(`calibration ${fault}`, error)
              throw new Error(
                `rejects captured ${fault}: the check rejected with an error the old matcher did not accept: ${String(error)}`,
              )
            }
          },
        ),
    })),
  })
})

// The authored key list, in order and with multiplicity, is the payload that
// the handler receives for a transaction of this operation. A repeated update
// reaches the handler as one update, and a delete carries no value.
function expectedTypedKeyPayload(
  keys: ReadonlyArray<string | number>,
  operation: `insert` | `update` | `delete` | `repeat`,
): Array<{ key: string | number; type: string; value: number }> {
  return keys.map((key, index) => ({
    key,
    type: operation === `repeat` ? `update` : operation,
    value: operation === `delete` ? 0 : index + 10,
  }))
}

// Typed keys retain their identity through a whole transaction. The independent
// expected payload is the authored key list, including multiplicity and order;
// no encoded production globalKey participates in the comparison. Cross each
// same-text pair with inserts, updates, deletes, repeated updates, and rollback.
// Existing same-key grammars still require genuine repeated keys to collapse.
type TypedKeyHistory = {
  numberKey: number
  reversed: boolean
  operation: `insert` | `update` | `delete` | `repeat`
  success: boolean
}

async function runTypedKeys({
  numberKey,
  reversed,
  operation,
  success,
}: TypedKeyHistory): Promise<void> {
  type TypedRow = { id: string | number; value: number }
  const keys = reversed
    ? [String(numberKey), numberKey]
    : [numberKey, String(numberKey)]
  const initial =
    operation === `insert` ? [] : keys.map((id) => ({ id, value: 0 }))
  const proposed =
    operation === `delete` ? [] : keys.map((id, i) => ({ id, value: i + 10 }))
  let sync!: Parameters<SyncConfig<TypedRow>[`sync`]>[0]
  const source = createCollection<TypedRow>({
    getKey: (row) => row.id,
    sync: {
      sync(actions) {
        sync = actions
        actions.begin()
        for (const value of initial) actions.write({ type: `insert`, value })
        actions.commit()
        actions.markReady()
      },
    },
  })
  const payload: Array<{
    key: string | number
    type: string
    value: number
  }> = []
  const tx = createTransaction<TypedRow>({
    autoCommit: false,
    mutationFn: ({ transaction }) => {
      for (const mutation of transaction.mutations)
        payload.push({
          key: mutation.key,
          type: mutation.type,
          value: operation === `delete` ? 0 : mutation.modified.value,
        })
      if (!success) return Promise.reject(new Error(`authored rejection`))
      sync.begin()
      for (const mutation of transaction.mutations) {
        if (mutation.type === `delete`)
          sync.write({ type: `delete`, key: mutation.key })
        else sync.write({ type: mutation.type, value: mutation.modified })
      }
      sync.commit()
      return Promise.resolve()
    },
  })
  const persisted = observeHistoryPromise(tx.when(`settled`))
  await withHistoryCleanup(
    async () => {
      await source.preload()
      tx.mutate(() => {
        keys.forEach((key, index) => {
          if (operation === `insert`)
            source.insert({ id: key, value: index + 10 })
          else if (operation === `delete`) source.delete(key)
          else {
            if (operation === `repeat`)
              source.update(key, (draft) => {
                draft.value = 3
              })
            source.update(key, (draft) => {
              draft.value = index + 10
            })
          }
        })
      })
      const committed = observeHistoryPromise(tx.commit())
      await committed.settled
      await persisted.settled
      expect(payload, `handler payload retains typed keys`).toEqual(
        expectedTypedKeyPayload(keys, operation),
      )
      const expected = success ? proposed : initial
      expect(source.size).toBe(expected.length)
      for (const row of expected)
        expect(source.get(row.id)?.value).toBe(row.value)
    },
    () => [() => source.cleanup()],
  )
}

oracleProperty({
  id: `collection-state.typed-keys`,
  law: {
    statement: `Typed keys that share their text keep distinct identities through a whole transaction: the handler payload is the authored key list, in order and with multiplicity, and settlement leaves the authored or initial rows.`,
    authority: `The public manual transaction and Collection mutation contracts in docs/guides/mutations.md`,
    limits: `Number keys 0, -1, 1 and 1.5 beside their string forms in both orders, under insert, update, delete and repeated update, with success and rejection.`,
  },
  owns: [`src/transactions.ts`, `src/collection/mutations.ts`],
  histories: [0, -1, 1, 1.5].flatMap((numberKey) =>
    [false, true].flatMap((reversed) =>
      ([`insert`, `update`, `delete`, `repeat`] as const).flatMap((operation) =>
        [true, false].map((success): TypedKeyHistory => ({
          numberKey,
          reversed,
          operation,
          success,
        })),
      ),
    ),
  ),
  label: ({ numberKey, reversed, operation, success }) =>
    `keeps typed ${numberKey} keys distinct during ${operation}, success=${success}, reversed=${reversed}`,
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`collection-state.typed-keys`, plan, observe, () =>
      runTypedKeys(plan.history),
    ),
  check: forwardAssertionJudgment,
})

/**
 * Per-call optimistic mutations inside `tx.mutate()` and across pending
 * transactions must scale linearly with the number of authored mutations `B`,
 * independent of both `B^2` and the number of older unsettled transactions `P`
 * (AGENTS.md Algorithm Efficiency rule). Rebuilding `tx.mutations` via a fresh
 * Map per call or replaying all optimistic layers on every write inflates
 * `B` sequential writes under `P` pending transactions to O(B^2 + B*P).
 *
 * The independent model computes exact final row values, size, mutation key
 * order, and post-rollback restoration directly from the authored sequence,
 * and bounds total Map/Set operations linearly in `B` (independent of `P`).
 */
type BatchDeltaWorkHistory = {
  operation: `insert` | `update` | `delete`
  batchSize: number
  priorPending: number
  seedOffset: number
}

type BatchDeltaWorkObservation = {
  sizeAfterMutate: number
  sampleValues: Array<number | undefined>
  mutationKeys: Array<number>
  sizeAfterRollback: number
  collectionOps: number
}

const batchDeltaWorkStates = [
  `insert-loop`,
  `update-loop`,
  `delete-loop`,
  `with-prior-pending`,
  `no-prior-pending`,
] as const

const batchDeltaWorkArbitrary: fc.Arbitrary<BatchDeltaWorkHistory> = fc.record({
  operation: fc.constantFrom(`insert`, `update`, `delete`),
  batchSize: fc.integer({ min: 30, max: 70 }),
  priorPending: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 40 })),
  seedOffset: fc.integer({ min: 1, max: 10 }),
})

function countMapSetOperations<T>(fn: () => T): {
  result: T
  operations: number
} {
  let operations = 0
  const restore: Array<() => void> = []
  const wrap = (prototype: object, method: string) => {
    const original = Object.getOwnPropertyDescriptor(prototype, method)
    if (!original || typeof original.value !== `function`) return
    Object.defineProperty(prototype, method, {
      ...original,
      value: function (this: unknown, ...args: Array<unknown>): unknown {
        operations++
        return Reflect.apply(original.value, this, args)
      },
    })
    restore.push(() => Object.defineProperty(prototype, method, original))
  }
  try {
    for (const method of [`has`, `get`, `set`, `delete`]) {
      wrap(Map.prototype, method)
    }
    for (const method of [`has`, `add`, `delete`]) {
      wrap(Set.prototype, method)
    }
    return { result: fn(), operations }
  } finally {
    for (const undo of restore) undo()
  }
}

oracleProperty<
  BatchDeltaWorkHistory,
  {
    sizeAfterMutate: number
    sampleValues: Array<number | undefined>
    mutationKeys: Array<number>
    sizeAfterRollback: number
    maxCollectionOps: number
  }
>({
  id: `optimistic-transaction.batch-delta-work`,
  law: {
    statement: `For every sequence of B per-call insert, update, or delete mutations inside tx.mutate() under P older pending transactions on disjoint keys, the collection reflects exact authored state and rollback while performing O(B) Map/Set operations independent of B^2 and P.`,
    authority: `AGENTS.md Algorithm Efficiency rule and public Transaction.mutate / Collection optimistic mutation contracts.`,
    limits: `Covers disjoint-key per-call insert/update/delete loops of B=30..70 with P=0..40 older pending transactions on a single in-memory collection.`,
  },
  owns: [
    `src/transactions.ts#Transaction.applyMutations`,
    `src/collection/mutations.ts`,
    `src/collection/state.ts`,
  ],
  histories: {
    arbitrary: batchDeltaWorkArbitrary,
    runs: 30,
    fixedSeeds: [20261214],
    states: batchDeltaWorkStates,
    constructed: [
      {
        name: `update loop under prior pending transactions`,
        enters: [`update-loop`, `with-prior-pending`],
        build: (base) => ({
          ...base,
          operation: `update`,
          batchSize: 50,
          priorPending: 30,
        }),
      },
      {
        name: `delete loop under prior pending transactions`,
        enters: [`delete-loop`, `with-prior-pending`],
        build: (base) => ({
          ...base,
          operation: `delete`,
          batchSize: 50,
          priorPending: 30,
        }),
      },
      {
        name: `insert loop without prior pending transactions`,
        enters: [`insert-loop`, `no-prior-pending`],
        build: (base) => ({
          ...base,
          operation: `insert`,
          batchSize: 50,
          priorPending: 0,
        }),
      },
    ],
  },
  model: (history) => {
    const initialSynced = history.batchSize + history.priorPending
    const sizeAfterMutate =
      history.operation === `insert`
        ? initialSynced + history.batchSize
        : history.operation === `delete`
          ? initialSynced - history.batchSize
          : initialSynced
    const baseKey =
      history.operation === `insert`
        ? initialSynced + 1
        : history.priorPending + 1
    const sampleKeys = [
      baseKey,
      baseKey + Math.floor(history.batchSize / 2),
      baseKey + history.batchSize - 1,
    ]
    const sampleValues = sampleKeys.map((key) =>
      history.operation === `delete`
        ? undefined
        : history.operation === `insert`
          ? key + history.seedOffset
          : key + 1000 + history.seedOffset,
    )
    const mutationKeys = Array.from(
      { length: history.batchSize },
      (_, index) => baseKey + index,
    )
    return {
      sizeAfterMutate,
      sampleValues,
      mutationKeys,
      sizeAfterRollback: initialSynced,
      // Strict O(B) bound independent of B^2 and P.
      maxCollectionOps: 140 * history.batchSize + 300,
    }
  },
  driver: async (history, observe) => {
    observe(`reach`, `${history.operation}-loop`)
    observe(
      `reach`,
      history.priorPending > 0 ? `with-prior-pending` : `no-prior-pending`,
    )
    const initialSynced = history.batchSize + history.priorPending
    let beginFn!: () => void
    let writeFn!: (
      message: Omit<ChangeMessage<{ id: number; v: number }, number>, `key`>,
    ) => void
    let commitFn!: () => void
    let markReadyFn!: () => void
    const col = createCollection<{ id: number; v: number }, number>({
      id: `batch-delta-work-${history.operation}-${history.batchSize}-${history.priorPending}`,
      getKey: (row) => row.id,
      startSync: true,
      autoIndex: `off`,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          beginFn = begin
          writeFn = write
          commitFn = commit
          markReadyFn = markReady
          return () => {}
        },
      },
    })
    const priorTxs: Array<
      ReturnType<typeof createTransaction<Record<string, unknown>>>
    > = []
    try {
      beginFn()
      for (let i = 1; i <= initialSynced; i++) {
        writeFn({ type: `insert`, value: { id: i, v: i } })
      }
      commitFn()
      markReadyFn()

      for (let p = 1; p <= history.priorPending; p++) {
        const pendingTx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void pendingTx.when(`settled`).catch(() => undefined)
        pendingTx.mutate(() => {
          col.update(p, (draft) => {
            draft.v = p + 500
          })
        })
        priorTxs.push(pendingTx)
      }

      const baseKey =
        history.operation === `insert`
          ? initialSynced + 1
          : history.priorPending + 1
      const tx = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      void tx.when(`settled`).catch(() => undefined)

      const { operations: collectionOps } = countMapSetOperations(() => {
        tx.mutate(() => {
          for (let i = 0; i < history.batchSize; i++) {
            const key = baseKey + i
            if (history.operation === `insert`) {
              col.insert({ id: key, v: key + history.seedOffset })
            } else if (history.operation === `update`) {
              col.update(key, (draft) => {
                draft.v = key + 1000 + history.seedOffset
              })
            } else {
              col.delete(key)
            }
          }
        })
      })

      const sizeAfterMutate = col.size
      const sampleKeys = [
        baseKey,
        baseKey + Math.floor(history.batchSize / 2),
        baseKey + history.batchSize - 1,
      ]
      const sampleValues = sampleKeys.map((key) => col.get(key)?.v)
      const mutationKeys = tx.mutations.map((m) => m.key as number)
      tx.rollback()
      const sizeAfterRollback = col.size

      observe(`result`, {
        sizeAfterMutate,
        sampleValues,
        mutationKeys,
        sizeAfterRollback,
        collectionOps,
      } satisfies BatchDeltaWorkObservation)
    } finally {
      for (const pendingTx of priorTxs) {
        if (pendingTx.state === `pending`) pendingTx.rollback()
      }
      await col.cleanup()
    }
  },
  check: (_history, trace, expected) => {
    const entry = trace.find((item) => item.checkpoint === `result`)
    if (!entry) {
      return violation(
        `result`,
        `missing result observation`,
        `optimistic batch semantics`,
      )
    }
    const actual = entry.value as BatchDeltaWorkObservation
    if (
      actual.sizeAfterMutate !== expected.sizeAfterMutate ||
      actual.sizeAfterRollback !== expected.sizeAfterRollback ||
      JSON.stringify(actual.sampleValues) !==
        JSON.stringify(expected.sampleValues) ||
      JSON.stringify(actual.mutationKeys) !==
        JSON.stringify(expected.mutationKeys)
    ) {
      return violation(
        `result.state`,
        `optimistic state mismatch after mutate/rollback`,
        `optimistic batch semantics`,
      )
    }
    if (actual.collectionOps > expected.maxCollectionOps) {
      return violation(
        `result.collectionOps`,
        `expected at most ${expected.maxCollectionOps} Map/Set ops, observed ${actual.collectionOps}`,
        `optimistic batch linear work`,
      )
    }
    return pass
  },
  calibrations: [
    {
      name: `rejects wrong optimistic state`,
      history: { constructed: `update loop under prior pending transactions` },
      law: `optimistic batch semantics`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as BatchDeltaWorkObservation),
                  sizeAfterMutate: -1,
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects quadratic optimistic recompute`,
      history: { constructed: `update loop under prior pending transactions` },
      law: `optimistic batch linear work`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as BatchDeltaWorkObservation),
                  collectionOps: 500_000,
                },
              }
            : entry,
        ),
    },
  ],
})

/**
 * Transaction mutation merging (`Transaction.applyMutations`) and incremental
 * optimistic deltas must preserve:
 * 1. Linear O(N) work for bulk forward insert-then-delete cancellation.
 * 2. Exact key alignment after public `tx.mutations.reverse()` reordering.
 * 3. Atomic rejection when a batch contains an invalid merge (`delete-update`).
 * 4. Exact overlay precedence across overlapping same-key pending transactions.
 */
type MergeInvariantsHistory = {
  kind:
    | `forward-bulk-cancel`
    | `reordered-mutations`
    | `rejected-merge-atomic`
    | `overlapping-same-key`
  batchSize: number
  seedVal: number
}

type MergeInvariantsObs = {
  payload: Array<[number, number | string]>
  threw: boolean
  finalValue: number | undefined
  mapSetOps: number
}

const mergeInvariantsStates = [
  `forward-bulk-cancel`,
  `reordered-mutations`,
  `rejected-merge-atomic`,
  `overlapping-same-key`,
] as const

oracleProperty<
  MergeInvariantsHistory,
  {
    payload: Array<[number, number | string]>
    threw: boolean
    finalValue: number | undefined
    maxMapSetOps: number
  }
>({
  id: `optimistic-transaction.merge-invariants`,
  law: {
    statement: `For every transaction merge batch, forward bulk insert-then-delete stays O(N) in Map/Set ops, external reordering of tx.mutations still merges by key, rejected merges leave tx.mutations unchanged, and overlapping same-key pending transactions preserve transaction precedence.`,
    authority: `AGENTS.md Algorithm Efficiency rule and public Transaction.applyMutations / optimistic overlay contracts.`,
    limits: `Single collection with N=60..140 for forward bulk cancel, 2-key reorder, delete-update atomic throw, and 2 overlapping same-key transactions.`,
  },
  owns: [
    `src/transactions.ts#Transaction.applyMutations`,
    `src/collection/state.ts`,
  ],
  histories: {
    arbitrary: fc.record({
      kind: fc.constantFrom(
        `forward-bulk-cancel`,
        `reordered-mutations`,
        `rejected-merge-atomic`,
        `overlapping-same-key`,
      ),
      batchSize: fc.integer({ min: 120, max: 240 }),
      seedVal: fc.integer({ min: 1, max: 20 }),
    }),
    runs: 30,
    fixedSeeds: [20261214],
    states: mergeInvariantsStates,
    constructed: [
      {
        name: `forward bulk insert then delete cancels in O(N)`,
        enters: [`forward-bulk-cancel`],
        build: (base) => ({
          ...base,
          kind: `forward-bulk-cancel`,
          batchSize: 200,
        }),
      },
      {
        name: `public tx.mutations.reverse() still updates matching key`,
        enters: [`reordered-mutations`],
        build: (base) => ({
          ...base,
          kind: `reordered-mutations`,
          seedVal: 5,
        }),
      },
      {
        name: `rejected delete-update batch leaves prior tx.mutations untouched`,
        enters: [`rejected-merge-atomic`],
        build: (base) => ({
          ...base,
          kind: `rejected-merge-atomic`,
        }),
      },
      {
        name: `overlapping same-key pending transactions preserve precedence`,
        enters: [`overlapping-same-key`],
        build: (base) => ({
          ...base,
          kind: `overlapping-same-key`,
          seedVal: 7,
        }),
      },
    ],
  },
  model: (history) => {
    if (history.kind === `forward-bulk-cancel`) {
      return {
        payload: [],
        threw: false,
        finalValue: undefined,
        // Linear O(N) bound (~33*N including recomputeOptimisticState);
        // per-delete suffix reindex does N*(N-1)/2 (~20,000+ at N=200).
        maxMapSetOps: 45 * history.batchSize + 150,
      }
    }
    if (history.kind === `reordered-mutations`) {
      return {
        payload: [
          [2, history.seedVal],
          [1, history.seedVal + 1],
        ],
        threw: false,
        finalValue: history.seedVal + 1,
        maxMapSetOps: 200,
      }
    }
    if (history.kind === `rejected-merge-atomic`) {
      return {
        payload: [[1, `delete`]],
        threw: true,
        finalValue: undefined,
        maxMapSetOps: 200,
      }
    }
    return {
      payload: [[1, history.seedVal + 20]],
      threw: false,
      finalValue: history.seedVal + 20,
      maxMapSetOps: 400,
    }
  },
  driver: async (history, observe) => {
    observe(`reach`, history.kind)
    let beginFn!: () => void
    let writeFn!: (
      msg: Omit<ChangeMessage<{ id: number; v: number }, number>, `key`>,
    ) => void
    let commitFn!: () => void
    let markReadyFn!: () => void
    const col = createCollection<{ id: number; v: number }, number>({
      id: `merge-inv-${history.kind}-${history.batchSize}-${history.seedVal}`,
      getKey: (row) => row.id,
      startSync: true,
      autoIndex: `off`,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          beginFn = begin
          writeFn = write
          commitFn = commit
          markReadyFn = markReady
          return () => {}
        },
      },
    })
    const openTxs: Array<
      ReturnType<typeof createTransaction<Record<string, unknown>>>
    > = []
    try {
      beginFn()
      writeFn({ type: `insert`, value: { id: 1, v: history.seedVal } })
      commitFn()
      markReadyFn()

      if (history.kind === `forward-bulk-cancel`) {
        const tx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void tx.when(`settled`).catch(() => undefined)
        openTxs.push(tx)
        const rows = Array.from({ length: history.batchSize }, (_, i) => ({
          id: i + 10,
          v: i,
        }))
        const keys = rows.map((r) => r.id)
        tx.mutate(() => {
          col.insert(rows)
        })
        const { operations: mapSetOps } = countMapSetOperations(() => {
          tx.mutate(() => {
            col.delete(keys)
          })
        })
        observe(`result`, {
          payload: tx.mutations.map((m) => [m.key as number, m.type]),
          threw: false,
          finalValue: col.get(10)?.v,
          mapSetOps,
        } satisfies MergeInvariantsObs)
        return
      }

      if (history.kind === `reordered-mutations`) {
        const tx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void tx.when(`settled`).catch(() => undefined)
        openTxs.push(tx)
        tx.mutate(() => {
          col.insert([
            { id: 101, v: history.seedVal },
            { id: 102, v: history.seedVal },
          ])
        })
        tx.mutations.reverse()
        tx.mutate(() => {
          col.update(101, (d) => {
            d.v = history.seedVal + 1
          })
        })
        observe(`result`, {
          payload: tx.mutations.map((m) => [
            (m.key as number) - 100,
            (m.modified as { v: number }).v,
          ]),
          threw: false,
          finalValue: col.get(101)?.v,
          mapSetOps: 0,
        } satisfies MergeInvariantsObs)
        return
      }

      if (history.kind === `rejected-merge-atomic`) {
        const tx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void tx.when(`settled`).catch(() => undefined)
        openTxs.push(tx)
        tx.mutate(() => {
          col.delete(1)
        })
        const deleteGlobalKey = tx.mutations[0]!.globalKey
        let threw = false
        try {
          tx.applyMutations([
            {
              mutationId: `m-ins`,
              type: `insert`,
              collection: col,
              key: 2,
              globalKey: `${deleteGlobalKey}:other`,
              original: {},
              modified: { id: 2, v: 2 },
              changes: { id: 2, v: 2 },
              metadata: undefined,
              syncMetadata: {},
              optimistic: true,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
            {
              mutationId: `m-upd`,
              type: `update`,
              collection: col,
              key: 1,
              globalKey: deleteGlobalKey,
              original: { id: 1, v: history.seedVal },
              modified: { id: 1, v: history.seedVal + 1 },
              changes: { v: history.seedVal + 1 },
              metadata: undefined,
              syncMetadata: {},
              optimistic: true,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ])
        } catch {
          threw = true
        }
        observe(`result`, {
          payload: tx.mutations.map((m) => [m.key as number, m.type]),
          threw,
          finalValue: undefined,
          mapSetOps: 0,
        } satisfies MergeInvariantsObs)
        return
      }

      // overlapping-same-key: tx1 updates key 1, tx2 updates key 1, then tx1
      // updates key 1 again — newer tx2 must retain visible precedence.
      const tx1 = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      const tx2 = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      void tx1.when(`settled`).catch(() => undefined)
      void tx2.when(`settled`).catch(() => undefined)
      openTxs.push(tx1, tx2)
      tx1.mutate(() => {
        col.update(1, (d) => {
          d.v = history.seedVal + 10
        })
      })
      tx2.mutate(() => {
        col.update(1, (d) => {
          d.v = history.seedVal + 20
        })
      })
      tx1.mutate(() => {
        col.update(1, (d) => {
          d.v = history.seedVal + 11
        })
      })
      observe(`result`, {
        payload: [[1, col.get(1)?.v ?? -1]],
        threw: false,
        finalValue: col.get(1)?.v,
        mapSetOps: 0,
      } satisfies MergeInvariantsObs)
    } finally {
      for (const t of openTxs) {
        if (t.state === `pending`) t.rollback()
      }
      await col.cleanup()
    }
  },
  check: (_history, trace, expected) => {
    const entry = trace.find((item) => item.checkpoint === `result`)
    if (!entry) {
      return violation(
        `result`,
        `missing result`,
        `transaction merge invariants`,
      )
    }
    const actual = entry.value as MergeInvariantsObs
    if (
      actual.threw !== expected.threw ||
      actual.finalValue !== expected.finalValue ||
      JSON.stringify(actual.payload) !== JSON.stringify(expected.payload)
    ) {
      return violation(
        `result.payload`,
        `mismatch: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
        `transaction merge semantics`,
      )
    }
    if (actual.mapSetOps > expected.maxMapSetOps) {
      return violation(
        `result.mapSetOps`,
        `expected at most ${expected.maxMapSetOps} Map/Set ops, observed ${actual.mapSetOps}`,
        `transaction bulk cancel linear work`,
      )
    }
    return pass
  },
  calibrations: [
    {
      name: `rejects quadratic forward bulk cancel`,
      history: {
        constructed: `forward bulk insert then delete cancels in O(N)`,
      },
      law: `transaction bulk cancel linear work`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as MergeInvariantsObs),
                  mapSetOps: 50_000,
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects partial mutation retention after rejected merge`,
      history: {
        constructed: `rejected delete-update batch leaves prior tx.mutations untouched`,
      },
      law: `transaction merge semantics`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as MergeInvariantsObs),
                  payload: [
                    [1, `delete`],
                    [2, `insert`],
                  ],
                },
              }
            : entry,
        ),
    },
  ],
})
