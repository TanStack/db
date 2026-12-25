/**
 * # Are transaction payloads and publications whole and ordered?
 *
 * This oracle owns the mutation payloads a manual transaction hands its
 * mutationFn and the publications around them, checked on the real payload,
 * the change batches, and the settlement outcomes. It owns
 * `src/transactions.ts` and `src/collection/mutations.ts`.
 *
 * ```ts
 * tx.mutate(() => { collection.insert(row); collection.update(key, draft) })
 * tx.commit()
 *   // → mutationFn receives one net request per key, with exact original, modified, and changes
 *   // → nothing for a delete then reinsert that restores the original row
 *   // → mixed-key payloads whole and in authored order; the sync acknowledgement publishes one complete cut
 * collection.insert(row) // → its transaction, with the validated authored fields; an invalid input throws the documented error
 * ```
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
import fc from 'fast-check'
import { z } from 'zod'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import {
  DeleteKeyNotFoundError,
  DuplicateKeyError,
  KeyUpdateNotAllowedError,
  NoKeysPassedToDeleteError,
  NoKeysPassedToUpdateError,
  SchemaValidationError,
} from '../src/errors'
import { DbClient, collectionOptions } from '../src/client.js'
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
  differs,
  isGeneratedOracleCampaign,
  oracleProperty,
  oracleReplayRequested,
  pass,
} from './oracle-config.js'
import { violation } from './oracle-property.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
  rethrowOracleFailure,
} from './oracle-assertion-adapter.js'
import type { Collection } from '../src/collection/index.js'
import type { ChangeMessage, SyncConfig } from '../src/types.js'
import type { ReplacementRow, Row } from './optimistic-transaction-support.js'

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
  rawOps: number
  rawOpsWithOnePending: number
}

// Extra Map/Set operations that more prior pending transactions may add to one
// batch, over the same batch with one pending transaction: a constant slack
// plus one O(log P) per-batch term, the sorted insert of the batch's
// transaction (SortedMap.set). The term costs `batchLogSlackOps` per doubling
// of P, measured in plain Vitest (clean synchronous layout) at B = 30 and 60:
// P = 4 +11, P = 10 +22, P = 20 +33, P = 40 +44, P = 80 +55, identical at both
// B. A cost linear in P, or one that grows with B, would exceed this bound.
const batchPendingSlackOps = 8
const batchLogSlackOps = 11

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
    authority: `AGENTS.md Algorithm Efficiency rule and public Transaction.mutate / Collection optimistic mutation contracts. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-23: one O(log P) per-batch term is allowed, the sorted insert of the batch's transaction (SortedMap.set). "Independent of P" means no per-write work that grows with P.`,
    limits: `Covers disjoint-key per-call insert/update/delete loops of B=30..70 with P=0..40 older pending transactions on a single in-memory collection. Over the same batch with one pending transaction, more prior pending transactions may add up to ${batchPendingSlackOps} Map/Set operations plus ${batchLogSlackOps} per doubling of P (ceil(log2 P)): the O(log P) sorted insert of the batch's transaction (SortedMap.set, SortedMap.ts lines 58 and 169). The term is per batch: it is identical at B = 30 and B = 60, and per row it is zero. Measured in plain Vitest with a clean synchronous layout (P = 1 to 80); the gap runner's counts include its own bookkeeping, so the slack is not tuned to them.`,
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
      // Scale-invariant O(B) ratio bound (normalized against a single-item
      // probe in the same run so coverage/site instrumentation cancels out).
      maxCollectionOps: Math.ceil(history.batchSize * 2.2) + 20,
    }
  },
  driver: async (history, observe) => {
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
    const openTxs: Array<
      ReturnType<typeof createTransaction<Record<string, unknown>>>
    > = []
    let subEvents = 0
    const sub = col.subscribeChanges((changes) => {
      subEvents += changes.length
    })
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
        openTxs.push(pendingTx)
        pendingTx.mutate(() => {
          col.update(p, (draft) => {
            draft.v = p + 500
          })
        })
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
      openTxs.push(tx)
      subEvents = 0

      const writeBatch = (target: typeof col) => {
        for (let i = 0; i < history.batchSize; i++) {
          const key = baseKey + i
          if (history.operation === `insert`) {
            target.insert({ id: key, v: key + history.seedOffset })
          } else if (history.operation === `update`) {
            target.update(key, (draft) => {
              draft.v = key + 1000 + history.seedOffset
            })
          } else {
            target.delete(key)
          }
        }
      }
      const { operations: rawOps } = countMapSetOperations(() => {
        tx.mutate(() => writeBatch(col))
      })
      // The same batch with exactly one older pending transaction, in a
      // Collection of the same synced size. Any pending transaction adds a
      // constant factor per row (measured), so the baseline is P = 1, not
      // P = 0: growth in P beyond that is what the law forbids.
      // The one pending key sits where the batch's newest pending key sits in
      // the P run: just below the batch's keys. A pending key on a different
      // side of the batch changes the count per row, so the position is fixed
      // by the layout, not by P.
      // The baseline keeps the batch run's synced size, so only the pending
      // transaction differs. An update or delete with no older keys needs one
      // row past the synced set to hold its pending key.
      const adjacentKey = baseKey > 1 ? baseKey - 1 : initialSynced + 1
      // The baseline is created and filled the way the batch's Collection is:
      // the sync callback captures the functions, and the rows are written
      // after creation.
      let withoutBegin!: () => void
      let withoutWrite!: (
        message: Omit<ChangeMessage<{ id: number; v: number }, number>, `key`>,
      ) => void
      let withoutCommit!: () => void
      let withoutReady!: () => void
      const withoutPending = createCollection<
        { id: number; v: number },
        number
      >({
        id: `batch-delta-one-pending-${history.operation}-${history.batchSize}-${history.priorPending}`,
        getKey: (row) => row.id,
        startSync: true,
        autoIndex: `off`,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            withoutBegin = begin
            withoutWrite = write
            withoutCommit = commit
            withoutReady = markReady
            return () => {}
          },
        },
      })
      // The batch's Collection subscribes before its rows are written, and
      // the baseline does the same, so both pay the same event cost.
      const withoutSub = withoutPending.subscribeChanges(() => {})
      withoutBegin()
      for (let i = 1; i <= Math.max(initialSynced, adjacentKey); i++) {
        withoutWrite({ type: `insert`, value: { id: i, v: i } })
      }
      withoutCommit()
      withoutReady()
      const oneTx = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      void oneTx.when(`settled`).catch(() => undefined)
      openTxs.push(oneTx)
      oneTx.mutate(() => {
        withoutPending.update(adjacentKey, (draft) => {
          draft.v = 0
        })
      })
      const withoutTx = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      void withoutTx.when(`settled`).catch(() => undefined)
      openTxs.push(withoutTx)
      const { operations: rawOpsWithOnePending } = countMapSetOperations(() => {
        withoutTx.mutate(() => writeBatch(withoutPending))
      })
      withoutTx.rollback()
      withoutSub.unsubscribe()
      oneTx.rollback()
      await withoutPending.cleanup()
      const probeTx = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      void probeTx.when(`settled`).catch(() => undefined)
      openTxs.push(probeTx)
      // The one-item normalizer runs at P = 0, in a Collection of the same
      // synced size with no older transactions. A per-write cost that grows
      // with P would otherwise inflate the probe and the batch alike.
      const baseline = createCollection<{ id: number; v: number }, number>({
        id: `batch-delta-baseline-${history.operation}-${history.batchSize}-${history.priorPending}`,
        getKey: (row) => row.id,
        startSync: true,
        autoIndex: `off`,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            begin()
            for (let i = 1; i <= initialSynced; i++) {
              write({ type: `insert`, value: { id: i, v: i } })
            }
            commit()
            markReady()
            return () => {}
          },
        },
      })
      const probeKey = initialSynced + history.batchSize + 100
      const { operations: oneItemOps } = countMapSetOperations(() => {
        probeTx.mutate(() => {
          baseline.insert({ id: probeKey, v: probeKey })
        })
      })
      probeTx.rollback()
      await baseline.cleanup()

      const collectionOps = Math.ceil(rawOps / Math.max(1, oneItemOps))

      const sizeAfterMutate = col.size
      const sampleKeys = [
        baseKey,
        baseKey + Math.floor(history.batchSize / 2),
        baseKey + history.batchSize - 1,
      ]
      const sampleValues = sampleKeys.map((key) => col.get(key)?.v)
      const mutationKeys = tx.mutations.map((m) => m.key as number)
      const publishedMatchesBatch = subEvents === history.batchSize
      tx.rollback()
      const sizeAfterRollback = col.size

      observe(`reach`, `${history.operation}-loop`)
      observe(
        `reach`,
        history.priorPending > 0 ? `with-prior-pending` : `no-prior-pending`,
      )
      observe(`result`, {
        sizeAfterMutate: publishedMatchesBatch ? sizeAfterMutate : -1,
        sampleValues,
        mutationKeys,
        sizeAfterRollback,
        collectionOps,
        rawOps,
        rawOpsWithOnePending,
      } satisfies BatchDeltaWorkObservation)
    } finally {
      sub.unsubscribe()
      for (const pendingTx of openTxs) {
        if (pendingTx.state === `pending`) {
          try {
            pendingTx.rollback()
          } catch {
            // Preserve primary failure while releasing remaining transactions.
          }
        }
      }
      await col.cleanup()
    }
  },
  check: (history, trace, expected) => {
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
    const log = Math.ceil(Math.log2(Math.max(1, history.priorPending)))
    if (
      actual.rawOps >
      actual.rawOpsWithOnePending +
        batchPendingSlackOps +
        batchLogSlackOps * log
    )
      return violation(
        `result.rawOps`,
        `${actual.rawOps} Map/Set ops with the given prior pending transactions, ${actual.rawOpsWithOnePending} with one: more than ${batchPendingSlackOps} extra`,
        `optimistic batch independent of pending`,
      )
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
    {
      name: `rejects per-write work that grows with prior pending transactions`,
      history: { constructed: `update loop under prior pending transactions` },
      law: `optimistic batch independent of pending`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as BatchDeltaWorkObservation),
                  rawOps:
                    (entry.value as BatchDeltaWorkObservation)
                      .rawOpsWithOnePending + 1000,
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
    | `same-length-splice`
    | `cancel-revive-order`
    | `apply-mutations-interleave`
    | `reentrant-truncate-rollback`
    | `reentrant-cross-collection-rollback`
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
  spliceMoves: number
}

const mergeInvariantsStates = [
  `forward-bulk-cancel`,
  `reordered-mutations`,
  `same-length-splice`,
  `cancel-revive-order`,
  `apply-mutations-interleave`,
  `reentrant-truncate-rollback`,
  `reentrant-cross-collection-rollback`,
  `rejected-merge-atomic`,
  `overlapping-same-key`,
] as const

// The merge model replays an authored script of public operations on plain
// arrays. A script is the history: collection writes inside `tx.mutate`,
// atomic `applyMutations` batches, public edits of `tx.mutations`, truncation,
// and rollbacks. The replay uses the merge rules that the
// `Transaction.applyMutations` JSDoc states, and it predicts the observations
// from the replay alone. Production never supplies an expected value.
type MergeColl = `col` | `peer`
type MergeEntry = {
  coll: MergeColl
  key: number
  type: `insert` | `update` | `delete`
  v: number
}
type MergeOp =
  | { op: `write`; tx: number; entry: MergeEntry }
  | { op: `batch`; tx: number; entries: Array<MergeEntry> }
  | { op: `replace`; tx: number; index: number; entry: MergeEntry }
  | { op: `reverse`; tx: number }
  | { op: `truncate`; coll: MergeColl }
  | { op: `rollback`; tx: number }
type MergeScript = {
  ops: Array<MergeOp>
  // `overlay` reads the Collection after the script's last write. `transaction`
  // reads the entry the transaction holds: a script that ends in `applyMutations`
  // has no write after it, and the law promises visibility only through the next write.
  focus: { coll: MergeColl; key: number; read: `overlay` | `transaction` }
  observe: MergeColl | `transactions`
}
type MergeReplay = {
  txs: Map<number, { entries: Array<MergeEntry>; live: boolean }>
  truncated: Set<MergeColl>
  threw: boolean
}

// `Transaction.applyMutations` lists insert+update, insert+delete,
// update+delete, update+update, delete+insert, and same-type replacement.
// Any other pair is unhandled, so it rejects the whole batch.
function mergeEntries(prev: MergeEntry, next: MergeEntry): MergeEntry | null {
  switch (`${prev.type}+${next.type}`) {
    case `insert+update`:
      return { ...next, type: `insert` }
    case `insert+delete`:
      return null
    case `update+delete`:
    case `update+update`:
    case `delete+delete`:
    case `insert+insert`:
      return next
    case `delete+insert`:
      return { ...next, type: `update` }
    default:
      throw new Error(`Unhandled mutation combination`)
  }
}

// A batch is atomic: a rejected pair leaves the list it started from.
// A cancelled key that is written again is appended, as a revive.
function applyMergeBatch(
  entries: Array<MergeEntry>,
  batch: Array<MergeEntry>,
): Array<MergeEntry> | `rejected` {
  const staged = [...entries]
  try {
    for (const next of batch) {
      const index = staged.findIndex(
        (entry) => entry.coll === next.coll && entry.key === next.key,
      )
      if (index < 0) {
        staged.push(next)
        continue
      }
      const merged = mergeEntries(staged[index]!, next)
      if (merged === null) staged.splice(index, 1)
      else staged[index] = merged
    }
  } catch {
    return `rejected`
  }
  return staged
}

function replayMergeScript(ops: Array<MergeOp>): MergeReplay {
  const replay: MergeReplay = {
    txs: new Map(),
    truncated: new Set(),
    threw: false,
  }
  const tx = (id: number) => {
    let entry = replay.txs.get(id)
    if (!entry) {
      entry = { entries: [], live: true }
      replay.txs.set(id, entry)
    }
    return entry
  }
  const write = (id: number, batch: Array<MergeEntry>) => {
    const entry = tx(id)
    const next = applyMergeBatch(entry.entries, batch)
    if (next === `rejected`) replay.threw = true
    else entry.entries = next
  }
  for (const op of ops) {
    if (op.op === `write`) write(op.tx, [op.entry])
    else if (op.op === `batch`) write(op.tx, op.entries)
    else if (op.op === `replace`) tx(op.tx).entries[op.index] = op.entry
    else if (op.op === `reverse`) tx(op.tx).entries.reverse()
    else if (op.op === `truncate`) replay.truncated.add(op.coll)
    else tx(op.tx).live = false
  }
  return replay
}

// The newest live transaction that wrote the key decides its overlay. A
// delete hides the synced row. The synced row is key 1 of `col`, until a
// truncation removes it.
function visibleMergeValue(
  replay: MergeReplay,
  seedVal: number,
  coll: MergeColl,
  key: number,
): number | undefined {
  let winner: MergeEntry | undefined
  for (const transaction of replay.txs.values()) {
    if (!transaction.live) continue
    for (const entry of transaction.entries) {
      if (entry.coll === coll && entry.key === key) winner = entry
    }
  }
  if (winner) return winner.type === `delete` ? undefined : winner.v
  const synced = coll === `col` && key === 1 && !replay.truncated.has(coll)
  return synced ? seedVal : undefined
}

function visibleMergeRows(
  replay: MergeReplay,
  seedVal: number,
  coll: MergeColl,
): Array<[number, number]> {
  const keys = new Set<number>()
  if (coll === `col` && !replay.truncated.has(coll)) keys.add(1)
  for (const transaction of replay.txs.values()) {
    if (!transaction.live) continue
    for (const entry of transaction.entries) {
      if (entry.coll === coll) keys.add(entry.key)
    }
  }
  const rows: Array<[number, number]> = []
  for (const key of [...keys].sort((a, b) => a - b)) {
    const value = visibleMergeValue(replay, seedVal, coll, key)
    if (value !== undefined) rows.push([key, value])
  }
  return rows
}

// The observation of one transaction entry. A delete reports its type, and
// any other entry reports its value.
function mergeObservation(mutation: {
  key: unknown
  type: string
  modified: unknown
}): [number, number | string] {
  return [
    mutation.key as number,
    mutation.type === `delete`
      ? `delete`
      : (mutation.modified as { v: number }).v,
  ]
}

// The authored histories. Each script is the grammar's output for a kind,
// with the seed value and batch size given by the history.
const mergeScripts: Record<
  MergeInvariantsHistory['kind'],
  (history: MergeInvariantsHistory) => MergeScript
> = {
  'forward-bulk-cancel': (history) => {
    const keys = Array.from({ length: history.batchSize }, (_, i) => 10 + i)
    return {
      ops: [
        ...keys.map((key, i) => ({
          op: `write` as const,
          tx: 0,
          entry: { coll: `col` as const, key, type: `insert` as const, v: i },
        })),
        ...keys.map((key) => ({
          op: `write` as const,
          tx: 0,
          entry: { coll: `col` as const, key, type: `delete` as const, v: 0 },
        })),
      ],
      focus: { coll: `col`, key: 10, read: `overlay` },
      observe: `transactions`,
    }
  },
  'reordered-mutations': (history) => ({
    ops: [
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 101, type: `insert`, v: history.seedVal },
      },
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 102, type: `insert`, v: history.seedVal },
      },
      { op: `reverse`, tx: 0 },
      {
        op: `write`,
        tx: 0,
        entry: {
          coll: `col`,
          key: 101,
          type: `update`,
          v: history.seedVal + 1,
        },
      },
    ],
    focus: { coll: `col`, key: 101, read: `overlay` },
    observe: `transactions`,
  }),
  'same-length-splice': (history) => ({
    ops: [
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 101, type: `insert`, v: history.seedVal },
      },
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 102, type: `insert`, v: history.seedVal },
      },
      {
        op: `replace`,
        tx: 0,
        index: 0,
        entry: { coll: `col`, key: 103, type: `insert`, v: history.seedVal },
      },
      {
        op: `batch`,
        tx: 0,
        entries: [
          { coll: `col`, key: 103, type: `update`, v: history.seedVal + 10 },
        ],
      },
    ],
    focus: { coll: `col`, key: 103, read: `transaction` },
    observe: `transactions`,
  }),
  'cancel-revive-order': (history) => ({
    ops: [
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 101, type: `insert`, v: history.seedVal },
      },
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 102, type: `insert`, v: history.seedVal },
      },
      {
        op: `batch`,
        tx: 0,
        entries: [
          { coll: `col`, key: 101, type: `delete`, v: history.seedVal },
          { coll: `col`, key: 103, type: `insert`, v: history.seedVal + 3 },
          { coll: `col`, key: 101, type: `insert`, v: history.seedVal + 5 },
        ],
      },
    ],
    focus: { coll: `col`, key: 101, read: `transaction` },
    observe: `transactions`,
  }),
  'apply-mutations-interleave': (history) => ({
    ops: [
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 101, type: `insert`, v: history.seedVal },
      },
      {
        op: `batch`,
        tx: 0,
        entries: [
          { coll: `col`, key: 103, type: `insert`, v: history.seedVal + 3 },
        ],
      },
      {
        op: `write`,
        tx: 0,
        entry: {
          coll: `col`,
          key: 102,
          type: `insert`,
          v: history.seedVal + 2,
        },
      },
    ],
    focus: { coll: `col`, key: 103, read: `overlay` },
    observe: `transactions`,
  }),
  'reentrant-truncate-rollback': (history) => ({
    ops: [
      {
        op: `write`,
        tx: 0,
        entry: {
          coll: `col`,
          key: 201,
          type: `insert`,
          v: history.seedVal + 1,
        },
      },
      { op: `truncate`, coll: `col` },
      { op: `rollback`, tx: 0 },
      {
        op: `write`,
        tx: 1,
        entry: {
          coll: `col`,
          key: 202,
          type: `insert`,
          v: history.seedVal + 2,
        },
      },
    ],
    focus: { coll: `col`, key: 202, read: `overlay` },
    observe: `col`,
  }),
  'reentrant-cross-collection-rollback': (history) => ({
    ops: [
      {
        op: `write`,
        tx: 0,
        entry: {
          coll: `col`,
          key: 201,
          type: `insert`,
          v: history.seedVal + 1,
        },
      },
      {
        op: `write`,
        tx: 0,
        entry: {
          coll: `peer`,
          key: 201,
          type: `insert`,
          v: history.seedVal + 1,
        },
      },
      { op: `rollback`, tx: 0 },
      {
        op: `write`,
        tx: 1,
        entry: {
          coll: `peer`,
          key: 202,
          type: `insert`,
          v: history.seedVal + 2,
        },
      },
    ],
    focus: { coll: `peer`, key: 202, read: `overlay` },
    observe: `peer`,
  }),
  'rejected-merge-atomic': (history) => ({
    ops: [
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 1, type: `delete`, v: history.seedVal },
      },
      {
        op: `batch`,
        tx: 0,
        entries: [
          { coll: `col`, key: 2, type: `insert`, v: 2 },
          { coll: `col`, key: 1, type: `update`, v: history.seedVal + 1 },
        ],
      },
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 3, type: `insert`, v: 3 },
      },
    ],
    focus: { coll: `col`, key: 1, read: `overlay` },
    observe: `transactions`,
  }),
  'overlapping-same-key': (history) => ({
    ops: [
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 1, type: `update`, v: history.seedVal + 10 },
      },
      {
        op: `write`,
        tx: 1,
        entry: { coll: `col`, key: 1, type: `update`, v: history.seedVal + 20 },
      },
      {
        op: `write`,
        tx: 0,
        entry: { coll: `col`, key: 1, type: `update`, v: history.seedVal + 11 },
      },
    ],
    focus: { coll: `col`, key: 1, read: `overlay` },
    observe: `transactions`,
  }),
}

// Run budgets, not answers: the work bound for the bulk cancel grows linearly
// with its batch, and every other history keeps the shared bound.
function mergeWorkBudget(history: MergeInvariantsHistory): number {
  if (history.kind === `forward-bulk-cancel`) {
    // Scale-invariant O(N) ratio vs a 10-row cancel probe in the same run
    // (~N/10 for linear vs ~(N/10)^2 = 400x for quadratic suffix reindex).
    return Math.ceil((history.batchSize / 10) * 2.2) + 8
  }
  return history.kind === `overlapping-same-key` ? 400 : 200
}

function expectedMergeObservation(history: MergeInvariantsHistory): {
  payload: Array<[number, number | string]>
  threw: boolean
  finalValue: number | undefined
  maxMapSetOps: number
  maxSpliceMoves: number
} {
  const script = mergeScripts[history.kind](history)
  const replay = replayMergeScript(script.ops)
  const payload: Array<[number, number | string]> = []
  if (script.observe === `transactions`) {
    for (const transaction of replay.txs.values()) {
      for (const entry of transaction.entries) {
        payload.push(
          mergeObservation({
            key: entry.key,
            type: entry.type,
            modified: { v: entry.v },
          }),
        )
      }
    }
  } else {
    for (const [key, value] of visibleMergeRows(
      replay,
      history.seedVal,
      script.observe,
    )) {
      payload.push([key, value])
    }
  }
  const { coll, key, read } = script.focus
  let finalValue: number | undefined
  if (read === `overlay`) {
    finalValue = visibleMergeValue(replay, history.seedVal, coll, key)
  } else {
    for (const transaction of replay.txs.values()) {
      for (const entry of transaction.entries) {
        if (entry.coll === coll && entry.key === key) {
          finalValue = entry.type === `delete` ? undefined : entry.v
        }
      }
    }
  }
  return {
    payload,
    threw: replay.threw,
    finalValue,
    maxMapSetOps: mergeWorkBudget(history),
    maxSpliceMoves: 0,
  }
}

oracleProperty<
  MergeInvariantsHistory,
  {
    payload: Array<[number, number | string]>
    threw: boolean
    finalValue: number | undefined
    maxMapSetOps: number
    maxSpliceMoves: number
  }
>({
  id: `optimistic-transaction.merge-invariants`,
  law: {
    statement: `For every transaction merge batch, forward bulk insert-then-delete stays O(N) in Map/Set ops and array moves, external reorder and same-length splice edits on tx.mutations still merge by key, cancel-then-revive preserves sequential handler order, applyMutations interleaving stays visible through the next write, reentrant rollback+write sees a current overlay, rejected merges leave tx.mutations unchanged and allow valid continuations, and overlapping same-key pending transactions preserve transaction precedence.`,
    authority: `AGENTS.md Algorithm Efficiency rule and public Transaction.applyMutations / optimistic overlay contracts.`,
    limits: `Single and two-collection histories with N=120..240 for forward bulk cancel, 2-to-3 key reorder/splice/cancel-revive/interleave/reentrant-rollback scenarios, delete-update atomic throw, and 2 overlapping same-key transactions.`,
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
        `same-length-splice`,
        `cancel-revive-order`,
        `apply-mutations-interleave`,
        `reentrant-truncate-rollback`,
        `reentrant-cross-collection-rollback`,
        `rejected-merge-atomic`,
        `overlapping-same-key`,
      ),
      batchSize: fc.integer({ min: 120, max: 240 }),
      seedVal: fc.integer({ min: 1, max: 20 }),
    }),
    runs: 35,
    fixedSeeds: [20261214],
    states: mergeInvariantsStates,
    constructed: [
      {
        name: `forward bulk insert then delete cancels in O(N)`,
        enters: [`forward-bulk-cancel`],
        build: (base): MergeInvariantsHistory => ({
          ...base,
          kind: `forward-bulk-cancel`,
          batchSize: 200,
        }),
      },
      {
        name: `public tx.mutations.reverse() still updates matching key`,
        enters: [`reordered-mutations`],
        build: (base): MergeInvariantsHistory => ({
          ...base,
          kind: `reordered-mutations`,
          seedVal: 5,
        }),
      },
      {
        name: `same-length tx.mutations.splice replacement merges subsequent update`,
        enters: [`same-length-splice`],
        build: (base): MergeInvariantsHistory => ({
          ...base,
          kind: `same-length-splice`,
          seedVal: 6,
        }),
      },
      {
        name: `cancel and revive in one batch appends revived key at end`,
        enters: [`cancel-revive-order`],
        build: (base): MergeInvariantsHistory => ({
          ...base,
          kind: `cancel-revive-order`,
          seedVal: 8,
        }),
      },
      {
        name: `applyMutations interleave remains visible through next mutate`,
        enters: [`apply-mutations-interleave`],
        build: (base): MergeInvariantsHistory => ({
          ...base,
          kind: `apply-mutations-interleave`,
          seedVal: 9,
        }),
      },
      {
        name: `reentrant rollback and insert inside truncate listener publishes current overlay`,
        enters: [`reentrant-truncate-rollback`],
        build: (base): MergeInvariantsHistory => ({
          ...base,
          kind: `reentrant-truncate-rollback`,
          seedVal: 4,
        }),
      },
      {
        name: `cross-collection rollback reentrant insert into peer collection sees current overlay`,
        enters: [`reentrant-cross-collection-rollback`],
        build: (base): MergeInvariantsHistory => ({
          ...base,
          kind: `reentrant-cross-collection-rollback`,
          seedVal: 4,
        }),
      },
      {
        name: `rejected delete-update batch leaves prior tx.mutations untouched`,
        enters: [`rejected-merge-atomic`],
        build: (base): MergeInvariantsHistory => ({
          ...base,
          kind: `rejected-merge-atomic`,
        }),
      },
      {
        name: `overlapping same-key pending transactions preserve precedence`,
        enters: [`overlapping-same-key`],
        build: (base): MergeInvariantsHistory => ({
          ...base,
          kind: `overlapping-same-key`,
          seedVal: 7,
        }),
      },
    ],
  },
  model: (history) => expectedMergeObservation(history),
  driver: async (history, observe) => {
    let beginFn!: () => void
    let writeFn!: (
      msg: Omit<ChangeMessage<{ id: number; v: number }, number>, `key`>,
    ) => void
    let truncateFn!: () => void
    let commitFn!: () => void
    let markReadyFn!: () => void
    const col = createCollection<{ id: number; v: number }, number>({
      id: `merge-inv-${history.kind}-${history.batchSize}-${history.seedVal}`,
      getKey: (row) => row.id,
      startSync: true,
      autoIndex: `off`,
      sync: {
        sync: ({ begin, write, truncate, commit, markReady }) => {
          beginFn = begin
          writeFn = write
          truncateFn = truncate
          commitFn = commit
          markReadyFn = markReady
          return () => {}
        },
      },
    })
    const openTxs: Array<
      ReturnType<typeof createTransaction<Record<string, unknown>>>
    > = []
    let peerCol:
      | {
          cleanup: () => Promise<void>
        }
      | undefined
    try {
      beginFn()
      writeFn({ type: `insert`, value: { id: 1, v: history.seedVal } })
      commitFn()
      markReadyFn()

      if (history.kind === `forward-bulk-cancel`) {
        const probeTx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void probeTx.when(`settled`).catch(() => undefined)
        openTxs.push(probeTx)
        const probeRows = Array.from({ length: 10 }, (_, i) => ({
          id: i + 10_000,
          v: i,
        }))
        probeTx.mutate(() => {
          col.insert(probeRows)
        })
        const { operations: baseCancelOps } = countMapSetOperations(() => {
          probeTx.mutate(() => {
            col.delete(probeRows.map((r) => r.id))
          })
        })
        probeTx.rollback()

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
        let spliceMoves = 0
        const origSplice = Array.prototype.splice
        Array.prototype.splice = function countedSplice(
          this: Array<unknown>,
          start: number,
          deleteCount?: number,
          ...items: Array<unknown>
        ) {
          if (this === tx.mutations) {
            spliceMoves += Math.max(0, this.length - Math.max(0, start))
          }
          return origSplice.apply(
            this,
            deleteCount === undefined
              ? ([start, this.length - start] as [number, number])
              : [start, deleteCount, ...items],
          )
        }
        let mapSetOps = 0
        try {
          const counted = countMapSetOperations(() => {
            tx.mutate(() => {
              col.delete(keys)
            })
          })
          mapSetOps = Math.ceil(counted.operations / Math.max(1, baseCancelOps))
        } finally {
          Array.prototype.splice = origSplice
        }
        observe(`reach`, `forward-bulk-cancel`)
        observe(`result`, {
          payload: tx.mutations.map(mergeObservation),
          threw: false,
          finalValue: col.get(10)?.v,
          mapSetOps,
          spliceMoves,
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
        observe(`reach`, `reordered-mutations`)
        observe(`result`, {
          payload: tx.mutations.map(mergeObservation),
          threw: false,
          finalValue: col.get(101)?.v,
          mapSetOps: 0,
          spliceMoves: 0,
        } satisfies MergeInvariantsObs)
        return
      }

      if (history.kind === `same-length-splice`) {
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
        const template = tx.mutations[0]!
        const prefix = template.globalKey.slice(
          0,
          template.globalKey.lastIndexOf(`/`) + 1,
        )
        tx.mutations.splice(0, 1, {
          ...template,
          mutationId: `m-splice-c`,
          key: 103,
          globalKey: `${prefix}103`,
          modified: { id: 103, v: history.seedVal },
          changes: { id: 103, v: history.seedVal },
        })
        tx.applyMutations([
          {
            ...template,
            mutationId: `m-upd-c`,
            type: `update`,
            key: 103,
            globalKey: `${prefix}103`,
            original: { id: 103, v: history.seedVal },
            modified: { id: 103, v: history.seedVal + 10 },
            changes: { v: history.seedVal + 10 },
          },
        ])
        observe(`reach`, `same-length-splice`)
        observe(`result`, {
          payload: tx.mutations.map(mergeObservation),
          threw: false,
          finalValue: (
            tx.mutations.find((m) => m.key === 103)?.modified as
              { v: number } | undefined
          )?.v,
          mapSetOps: 0,
          spliceMoves: 0,
        } satisfies MergeInvariantsObs)
        return
      }

      if (history.kind === `cancel-revive-order`) {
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
        const template = tx.mutations[0]!
        const prefix = template.globalKey.slice(
          0,
          template.globalKey.lastIndexOf(`/`) + 1,
        )
        tx.applyMutations([
          {
            ...template,
            mutationId: `m-del-a`,
            type: `delete`,
            key: 101,
            globalKey: template.globalKey,
            original: { id: 101, v: history.seedVal },
            modified: { id: 101, v: history.seedVal },
            changes: {},
          },
          {
            ...template,
            mutationId: `m-ins-c`,
            type: `insert`,
            key: 103,
            globalKey: `${prefix}103`,
            original: {},
            modified: { id: 103, v: history.seedVal + 3 },
            changes: { id: 103, v: history.seedVal + 3 },
          },
          {
            ...template,
            mutationId: `m-ins-a2`,
            type: `insert`,
            key: 101,
            globalKey: template.globalKey,
            original: {},
            modified: { id: 101, v: history.seedVal + 5 },
            changes: { id: 101, v: history.seedVal + 5 },
          },
        ])
        observe(`reach`, `cancel-revive-order`)
        observe(`result`, {
          payload: tx.mutations.map(mergeObservation),
          threw: false,
          finalValue: (
            tx.mutations.find((m) => m.key === 101)?.modified as
              { v: number } | undefined
          )?.v,
          mapSetOps: 0,
          spliceMoves: 0,
        } satisfies MergeInvariantsObs)
        return
      }

      if (history.kind === `apply-mutations-interleave`) {
        const tx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void tx.when(`settled`).catch(() => undefined)
        openTxs.push(tx)
        tx.mutate(() => {
          col.insert({ id: 101, v: history.seedVal })
        })
        const template = tx.mutations[0]!
        const prefix = template.globalKey.slice(
          0,
          template.globalKey.lastIndexOf(`:`) + 1,
        )
        tx.applyMutations([
          {
            ...template,
            mutationId: `m-apply-c`,
            type: `insert`,
            key: 103,
            globalKey: `${prefix}103`,
            original: {},
            modified: { id: 103, v: history.seedVal + 3 },
            changes: { id: 103, v: history.seedVal + 3 },
          },
        ])
        tx.mutate(() => {
          col.insert({ id: 102, v: history.seedVal + 2 })
        })
        observe(`reach`, `apply-mutations-interleave`)
        observe(`result`, {
          payload: tx.mutations.map(mergeObservation),
          threw: false,
          finalValue: col.get(103)?.v,
          mapSetOps: 0,
          spliceMoves: 0,
        } satisfies MergeInvariantsObs)
        return
      }

      if (history.kind === `reentrant-truncate-rollback`) {
        const txOld = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void txOld.when(`settled`).catch(() => undefined)
        openTxs.push(txOld)
        txOld.mutate(() => {
          col.insert({ id: 201, v: history.seedVal + 1 })
        })
        let callbackRows: Array<[number, number]> = []
        const sub = col.subscribeChanges(() => {
          if (txOld.state === `failed`) {
            callbackRows = [...col.values()].map((r) => [r.id, r.v])
          }
        })
        let triggered = false
        col.on(`truncate`, () => {
          if (triggered) return
          triggered = true
          txOld.rollback()
          const txFresh = createTransaction({
            autoCommit: false,
            mutationFn: async () => {},
          })
          void txFresh.when(`settled`).catch(() => undefined)
          openTxs.push(txFresh)
          txFresh.mutate(() => {
            col.insert({ id: 202, v: history.seedVal + 2 })
          })
        })
        try {
          beginFn()
          truncateFn()
          commitFn()
        } finally {
          sub.unsubscribe()
        }
        observe(`reach`, `reentrant-truncate-rollback`)
        observe(`result`, {
          payload: callbackRows,
          threw: false,
          finalValue: col.get(202)?.v,
          mapSetOps: 0,
          spliceMoves: 0,
        } satisfies MergeInvariantsObs)
        return
      }

      if (history.kind === `reentrant-cross-collection-rollback`) {
        const peer = createCollection<{ id: number; v: number }, number>({
          id: `merge-inv-peer-${history.seedVal}`,
          getKey: (row) => row.id,
          startSync: true,
          autoIndex: `off`,
          sync: {
            sync: ({ markReady }) => {
              markReady()
              return () => {}
            },
          },
        })
        peerCol = peer
        const txOld = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void txOld.when(`settled`).catch(() => undefined)
        openTxs.push(txOld)
        txOld.mutate(() => {
          col.insert({ id: 201, v: history.seedVal + 1 })
          peer.insert({ id: 201, v: history.seedVal + 1 })
        })
        let peerCallbackRows: Array<[number, number]> = []
        let triggered = false
        const peerSub = peer.subscribeChanges(
          () => {
            if (triggered) {
              peerCallbackRows = [...peer.values()].map((r) => [r.id, r.v])
            }
          },
          { includeInitialState: true },
        )
        const colSub = col.subscribeChanges(
          () => {
            if (triggered || txOld.state !== `failed`) return
            triggered = true
            const txFresh = createTransaction({
              autoCommit: false,
              mutationFn: async () => {},
            })
            void txFresh.when(`settled`).catch(() => undefined)
            openTxs.push(txFresh)
            txFresh.mutate(() => {
              peer.insert({ id: 202, v: history.seedVal + 2 })
            })
          },
          { includeInitialState: true },
        )
        try {
          txOld.rollback()
        } finally {
          colSub.unsubscribe()
          peerSub.unsubscribe()
        }
        observe(`reach`, `reentrant-cross-collection-rollback`)
        observe(`result`, {
          payload: peerCallbackRows,
          threw: false,
          finalValue: peer.get(202)?.v,
          mapSetOps: 0,
          spliceMoves: 0,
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
        const prefix = deleteGlobalKey.slice(
          0,
          deleteGlobalKey.lastIndexOf(`:`) + 1,
        )
        let threwExpected = false
        try {
          tx.applyMutations([
            {
              mutationId: `m-ins`,
              type: `insert`,
              collection: col,
              key: 2,
              globalKey: `${prefix}2`,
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
        } catch (err) {
          threwExpected =
            err instanceof Error &&
            err.message.includes(`Unhandled mutation combination`)
        }
        // Valid continuation after rejected merge must still succeed.
        tx.mutate(() => {
          col.insert({ id: 3, v: 3 })
        })
        observe(`reach`, `rejected-merge-atomic`)
        observe(`result`, {
          payload: tx.mutations.map(mergeObservation),
          threw: threwExpected,
          finalValue: col.get(1)?.v,
          mapSetOps: 0,
          spliceMoves: 0,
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
      observe(`reach`, `overlapping-same-key`)
      observe(`result`, {
        payload: [...tx1.mutations, ...tx2.mutations].map(mergeObservation),
        threw: false,
        finalValue: col.get(1)?.v,
        mapSetOps: 0,
        spliceMoves: 0,
      } satisfies MergeInvariantsObs)
    } finally {
      for (const t of openTxs) {
        if (t.state === `pending`) {
          try {
            t.rollback()
          } catch {
            // Preserve primary failure while releasing remaining transactions.
          }
        }
      }
      await peerCol?.cleanup()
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
    if (actual.spliceMoves > expected.maxSpliceMoves) {
      return violation(
        `result.spliceMoves`,
        `expected at most ${expected.maxSpliceMoves} splice array moves, observed ${actual.spliceMoves}`,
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
      name: `rejects quadratic forward splice array shifts during bulk cancel`,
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
                  spliceMoves: 19_900,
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
                    [2, 2],
                  ],
                },
              }
            : entry,
        ),
    },
  ],
})

// The public transaction records the caller's fields after validation.
// A schema default belongs to the inserted row, while the authored patch
// contains only fields the caller supplied. A rejected operation returns
// no transaction. Check that boundary before settlement can hide a defect.
const admissionErrors = {
  'empty update': NoKeysPassedToUpdateError,
  'empty delete': NoKeysPassedToDeleteError,
  'missing delete': DeleteKeyNotFoundError,
  'change key': KeyUpdateNotAllowedError,
  'null patch': SchemaValidationError,
  'scalar patch': SchemaValidationError,
}
const requests = [
  'validate insert',
  'initial duplicate',
  'startup duplicate',
  'nested update',
  'insert',
  'update',
  'delete',
  'no change',
  'empty update',
  'empty delete',
  'missing delete',
  'change key',
  'null patch',
  'scalar patch',
] as const
const admission = fc.record({
  request: fc.constantFrom(...requests),
  key: fc.integer({ min: 1, max: 1000 }),
  amount: fc.integer({ min: 1, max: 1000 }),
  ambient: fc.boolean(),
  configured: fc.boolean(),
})
type Admission = typeof admission extends fc.Arbitrary<infer T> ? T : never

// The input unit is tens. Existing rows have already been converted.
// An unchanged row must leave no trace in the transaction.
function admitted({ request, key, amount, configured }: Admission) {
  if (request === 'no change') return []
  if (request === 'initial duplicate' || request === 'startup duplicate')
    return {
      error: DuplicateKeyError.name,
      starts: request === 'initial duplicate' ? 0 : 1,
    }
  if (request in admissionErrors)
    return admissionErrors[request as keyof typeof admissionErrors].name
  const nested = request === 'nested update'
  const prior = {
    id: key,
    amount: 0,
    note: 'stored',
    ...(nested ? { extra: { count: 0 } } : {}),
  }
  const fields = { id: key, amount: amount * 10 }
  if (request === 'validate insert') return { ...fields, note: 'default' }
  const insert = request === 'insert'
  const remove = request === 'delete'
  return [
    {
      type: nested ? 'update' : request,
      key,
      original: insert ? {} : prior,
      modified: nested
        ? { ...prior, extra: { count: amount } }
        : remove
          ? prior
          : { ...fields, note: insert ? 'default' : 'stored' },
      changes: nested
        ? { extra: { count: amount } }
        : insert
          ? fields
          : remove
            ? prior
            : { amount: amount * 10 },
      metadata: configured ? { amount } : undefined,
      optimistic: !configured,
      syncMetadata: { source: insert ? 'new' : 'stored' },
      identity: true,
      times: true,
      owner: true,
    },
  ]
}

// An initial duplicate must fail before starting sync. A key revealed
// synchronously by startup must fail before the insert handler runs.
// See the two idle Collection laws in collection-mutation-startup.test.ts.
async function observeDuplicate(key: number, amount: number, initial: boolean) {
  const stored = { id: key, amount: 0 }
  let starts = 0
  const source = new DbClient().collection(
    collectionOptions({
      id: 'duplicate-at-admission',
      getKey: (row: typeof stored) => row.id,
      startSync: false,
      sync: {
        sync({ begin, write, commit, markReady }) {
          starts++
          begin()
          if (!initial) write({ type: 'insert', value: stored })
          commit()
          markReady()
        },
      },
      onInsert: async () => {},
    }),
    { initialData: initial ? [stored] : [] },
  )
  try {
    source.insert({ id: key, amount })
    return { starts }
  } catch (error) {
    rethrowOracleFailure(error)
    return {
      error: error instanceof Error ? error.constructor.name : String(error),
      starts,
    }
  } finally {
    await source.cleanup()
  }
}

async function observeAdmission({
  request,
  key,
  amount,
  ambient,
  configured,
}: Admission) {
  if (request === 'initial duplicate' || request === 'startup duplicate')
    return observeDuplicate(key, amount, request === 'initial duplicate')
  const source = createCollection({
    schema: z.object({
      id: z.number(),
      extra: z.object({ count: z.number() }).optional(),
      amount: z.number().transform((value) => value * 10),
      note: z.string().default('default'),
    }),
    getKey: (row) => row.id,
    sync: {
      getSyncMetadata: () => ({ source: 'new' }),
      sync({ begin, write, commit, markReady }) {
        begin()
        if (request !== 'insert') {
          write({
            type: 'insert',
            value: {
              id: key,
              amount: 0,
              note: 'stored',
              ...(request === 'nested update' ? { extra: { count: 0 } } : {}),
            },
            metadata: { source: 'stored' },
          })
        }
        commit()
        markReady()
      },
    },
    onInsert: async () => {},
    onUpdate: async () => {},
    onDelete: async () => {},
  })
  const config = configured
    ? { metadata: { amount }, optimistic: false }
    : undefined
  await source.preload()
  // Passing a key to the public validator cannot turn an insert into a
  // partial update even if that key already names a stored row.
  if (request === 'validate insert') {
    try {
      return source.validateData({ id: key, amount }, 'insert', key)
    } finally {
      await source.cleanup()
    }
  }
  const perform = () => {
    switch (request) {
      case 'insert':
        return source.insert({ id: key, amount }, config)
      case 'delete':
        return source.delete(key, config)
      case 'empty delete':
        return source.delete([])
      case 'missing delete':
        return source.delete(key + 1)
      case 'empty update':
        return source.update([], () => {})
      case 'change key':
        return source.update(key, (row) => {
          row.id++
        })
      case 'no change':
        return source.update(key, () => {})
      case 'nested update':
        return source.update([key], config ?? {}, ([row]) => {
          row!.extra!.count = amount
        })
      case 'update':
        return source.update(key, config ?? {}, (row) => {
          // A flat draft is a plain shallow copy. A native structured
          // clone distinguishes it from the nested path's proxy.
          row.amount = structuredClone(row).amount + amount
        })
      case 'null patch':
      case 'scalar patch':
        source.validateData(
          request === 'null patch' ? null : amount,
          'update',
          key,
        )
        return undefined
    }
  }
  const outer = ambient
    ? createTransaction({ autoCommit: false, mutationFn: async () => {} })
    : undefined
  try {
    let result: ReturnType<typeof perform>
    try {
      if (outer)
        outer.mutate(() => {
          result = perform()
        })
      else result = perform()
    } catch (error) {
      rethrowOracleFailure(error)
      return error instanceof Error ? error.constructor.name : String(error)
    }
    if (!result || (outer && request !== 'no change' && result !== outer))
      return 'wrong transaction'
    const payload = result.mutations.map((m) => ({
      type: m.type,
      key: m.key,
      original: m.original,
      modified: m.modified,
      changes: m.changes,
      metadata: m.metadata,
      optimistic: m.optimistic,
      syncMetadata: m.syncMetadata,
      identity: typeof m.mutationId === 'string' && m.mutationId.length > 0,
      times: m.createdAt instanceof Date && m.updatedAt instanceof Date,
      owner: m.collection === source,
    }))
    if (result !== outer) await result.when('settled')
    return payload
  } finally {
    if (outer?.state === 'pending') outer.rollback()
    await source.cleanup()
  }
}

oracleProperty({
  id: 'collection-state.admission',
  work: { ratio: 1 },
  law: {
    statement:
      'Each accepted write returns its transaction with the validated authored fields and operation metadata. Invalid inputs raise the documented operation error.',
    authority:
      'docs/guides/mutations.md and PendingMutation in src/types.ts. Collection schema tests separate defaults from authored fields.',
    limits:
      'One positive numeric key. Observe startup on duplicate inserts. Compare returned payloads or errors for direct and manual writes with a synchronous schema before acknowledgement.',
  },
  owns: ['src/collection/mutations.ts'],
  histories: {
    arbitrary: admission,
    states: [...requests],
    constructed: requests.map((request) => ({
      name: request,
      enters: [request],
      build: (base: Admission) => ({ ...base, request }),
    })),
    fixedSeeds: [2491],
    runs: 60,
  },
  resolve: (history) => history,
  reached: ({ request }) => [request],
  model: admitted,
  driver: async (plan, observe) =>
    observe('admission', await observeAdmission(plan)),
  check: (_plan, observations, expected) =>
    differs(
      'admission',
      'transaction payload',
      observations[0]?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: 'a validated insert loses its transaction record',
      history: { constructed: 'insert' },
      law: 'transaction payload',
      corrupt: (trace) => trace.map((entry) => ({ ...entry, value: [] })),
    },
  ],
})

/**
 * Winner stability for a row that two pending transactions write.
 *
 * A row written by two pending transactions shows one of their values. A
 * transaction created later wins. When both were created in the same
 * millisecond with the same sequence number in their scopes, the order that
 * a full replay uses decides, and this oracle does not fix which of the two
 * it is: either value is allowed. The first transaction may write the row
 * again after the second one has written it. Whatever the winner, an
 * unrelated sync commit must not change it, because a replay that changes a
 * visible row without publishing it leaves subscribers with the old value.
 *
 * The driver freezes the clock, so the second transaction can share the
 * first one's millisecond. A DbClient-bound write moves each transaction into
 * a fresh client scope, where its sequence number starts at zero. Each
 * checkpoint observes the visible row and a subscriber view folded from the
 * published events. Every incremental write and the replay must agree with
 * each other and with the view.
 */
type TieOrderHistory = {
  claimBound: boolean
  sameMillisecond: boolean
  aIdFirst: boolean
  newerWritesFirst: boolean
  zWritesAgain: boolean
  seedA: number
  seedZ: number
}
type TieOrderCut = { visible: number | null; view: number | null }
const tieWinnerState = `tie winner decided by the replay order`
const tieFreeState = `tie-free baseline`
const tieOutOfOrderState = `older transaction writes after a newer one has written`
const tieOrderCheckpoints = [
  `after first write`,
  `after second write`,
  `after z writes again`,
  `after unrelated sync`,
] as const

oracleProperty<
  TieOrderHistory,
  {
    afterFirst: number
    allowedAfterSecond: Array<number>
    allowedAfterZAgain: Array<number>
  }
>({
  id: `optimistic-transaction.tie-order`,
  law: {
    statement: `For every pair of pending transactions that write one row, the visible row after each write is one of their values, the later-created transaction's value when creation times differ, and an unrelated sync commit leaves the visible row and every subscriber view unchanged.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-22: the visible value of a row written by two pending transactions follows transaction start time, not edit time; the most recently started pending writer wins. Sorting guide, which requires a unique final term for ties.`,
    limits: `Two pending transactions on one row, either created in order or with the newer one writing before the older one first writes, one repeated write by the first transaction, one unrelated sync write, one standalone collection and DbClient-bound collections, with the clock frozen at one instant or advanced by one millisecond. The choice between two tied transactions is not fixed by this law.`,
  },
  owns: [
    `src/collection/state.ts#CollectionStateManager.trackTransaction`,
    `src/collection/state.ts#CollectionStateManager.overlayActiveTransactions`,
    `src/collection/state.ts#CollectionStateManager.recomputeOptimisticState`,
    `src/collection/state.ts#CollectionStateManager.applyOptimisticMutationsDelta`,
  ],
  histories: {
    arbitrary: fc.record({
      claimBound: fc.boolean(),
      sameMillisecond: fc.boolean(),
      aIdFirst: fc.boolean(),
      newerWritesFirst: fc.boolean(),
      zWritesAgain: fc.boolean(),
      seedA: fc.integer({ min: 1, max: 50 }),
      seedZ: fc.integer({ min: 101, max: 140 }),
    }),
    runs: 40,
    fixedSeeds: [20261222],
    states: [tieWinnerState, tieFreeState, tieOutOfOrderState],
    constructed: [
      {
        name: `a tied second write joins the same scope`,
        enters: [tieWinnerState],
        build: (base: TieOrderHistory): TieOrderHistory => ({
          ...base,
          claimBound: true,
          sameMillisecond: true,
          aIdFirst: true,
        }),
      },
      {
        name: `the first transaction writes again after a tied second write`,
        enters: [tieWinnerState],
        build: (base: TieOrderHistory): TieOrderHistory => ({
          ...base,
          claimBound: true,
          sameMillisecond: true,
          aIdFirst: false,
          zWritesAgain: true,
        }),
      },
      {
        name: `a newer transaction writes before the older one first writes`,
        enters: [tieOutOfOrderState],
        build: (base: TieOrderHistory): TieOrderHistory => ({
          ...base,
          claimBound: true,
          sameMillisecond: false,
          newerWritesFirst: true,
          zWritesAgain: false,
        }),
      },
      {
        name: `a later second write has no tie`,
        enters: [tieFreeState],
        build: (base: TieOrderHistory): TieOrderHistory => ({
          ...base,
          claimBound: false,
          sameMillisecond: false,
          zWritesAgain: false,
        }),
      },
    ],
  },
  resolve: (history) => history,
  model: (history) => {
    const tied = history.claimBound && history.sameMillisecond
    const zAgain = history.seedZ + 2
    return {
      // The first writer is the only pending writer at its checkpoint, so
      // its value is visible. The later-created write wins once both have
      // written. A tie in creation time and scope sequence leaves the winner
      // to the replay order.
      afterFirst: history.newerWritesFirst ? history.seedA : history.seedZ,
      allowedAfterSecond: tied
        ? [history.seedA, history.seedZ]
        : [history.seedA],
      allowedAfterZAgain: tied
        ? [history.seedA, history.zWritesAgain ? zAgain : history.seedZ]
        : [history.seedA],
    }
  },
  driver: async (history, observe) => {
    vi.useFakeTimers({ toFake: [`Date`] })
    vi.setSystemTime(new Date(`2026-12-22T00:00:00.000Z`))
    const open: Array<
      ReturnType<typeof createTransaction<Record<string, unknown>>>
    > = []
    let begin!: () => void
    let write!: (
      message: Omit<ChangeMessage<{ id: number; v: number }, number>, `key`>,
    ) => void
    let commit!: () => void
    let markReady!: () => void
    const std = createCollection<{ id: number; v: number }, number>({
      id: `tie-order-std-${history.seedA}-${history.seedZ}`,
      getKey: (row) => row.id,
      startSync: true,
      autoIndex: `off`,
      onUpdate: async () => {},
      sync: {
        sync: (actions) => {
          begin = actions.begin
          write = actions.write
          commit = actions.commit
          markReady = actions.markReady
          return () => {}
        },
      },
    })
    begin()
    write({ type: `insert`, value: { id: 1, v: 0 } })
    commit()
    markReady()
    begin()
    write({ type: `insert`, value: { id: 2, v: 0 } })
    commit()
    const view = new Map<number, number>()
    const sub = std.subscribeChanges(
      (changes) => {
        for (const change of changes) {
          if (change.type === `delete`) view.delete(change.key)
          else view.set(change.key, change.value.v)
        }
      },
      { includeInitialState: true },
    )
    const cut = (): TieOrderCut => ({
      visible: std.get(1)?.v ?? null,
      view: view.get(1) ?? null,
    })
    // Each transaction first writes a DbClient-bound collection. That claim
    // moves it into a fresh client scope, whose first sequence number is 0.
    // Both scopes are fresh in every run, so the sequences tie however many
    // histories ran before this one.
    const boundSource = (name: string) =>
      new DbClient().collection(
        collectionOptions({
          id: `tie-order-${name}-${history.seedA}-${history.seedZ}`,
          getKey: (row: { id: number; v: number }) => row.id,
          startSync: true,
          autoIndex: `off`,
          onUpdate: async () => {},
          sync: {
            sync: ({ begin: b, write: w, commit: c, markReady: m }) => {
              b()
              w({ type: `insert`, value: { id: 9, v: 0 } })
              c()
              m()
              return () => {}
            },
          },
        }),
      )
    try {
      // The older transaction z is created first. It writes at once, unless
      // the newer transaction a writes first (`newerWritesFirst`): then z's
      // write is the second one, and a stale pointer would flip the row back.
      const z = createTransaction({
        id: `tx-m`,
        autoCommit: false,
        mutationFn: async () => {},
      })
      open.push(z)
      void z.when(`settled`).catch(() => undefined)
      const zBound = boundSource(`z`)
      const writeZ = () =>
        z.mutate(() => {
          zBound.update(9, (draft: { id: number; v: number }) => {
            draft.v = 1
          })
          std.update(1, (draft) => {
            draft.v = history.seedZ
          })
        })
      if (!history.newerWritesFirst) {
        writeZ()
        observe(tieOrderCheckpoints[0], cut())
      }

      if (!history.sameMillisecond)
        vi.setSystemTime(new Date(`2026-12-22T00:00:00.001Z`))
      const a = createTransaction({
        id: history.aIdFirst ? `tx-a` : `tx-z`,
        autoCommit: false,
        mutationFn: async () => {},
      })
      open.push(a)
      void a.when(`settled`).catch(() => undefined)
      const aBound = boundSource(`a`)
      a.mutate(() => {
        if (history.claimBound) {
          aBound.update(9, (draft: { id: number; v: number }) => {
            draft.v = 2
          })
        }
        std.update(1, (draft) => {
          draft.v = history.seedA
        })
      })
      if (history.newerWritesFirst) {
        observe(tieOrderCheckpoints[0], cut())
        writeZ()
      }
      observe(
        `reach`,
        a.compareCreatedAt(z) === 0 ? tieWinnerState : tieFreeState,
      )
      if (history.newerWritesFirst) observe(`reach`, tieOutOfOrderState)
      observe(tieOrderCheckpoints[1], cut())

      if (history.zWritesAgain) {
        z.mutate(() => {
          std.update(1, (draft) => {
            draft.v = history.seedZ + 2
          })
        })
      }
      observe(tieOrderCheckpoints[2], cut())

      begin()
      write({ type: `insert`, value: { id: 3, v: 0 } })
      commit()
      observe(tieOrderCheckpoints[3], cut())
    } finally {
      sub.unsubscribe()
      vi.useRealTimers()
      for (const tx of open) if (tx.state === `pending`) tx.rollback()
    }
  },
  check: (_plan, observations, expected) => {
    const cutAt = (name: string) =>
      observations.find(({ checkpoint }) => checkpoint === name)?.value as
        TieOrderCut | undefined
    const [afterFirst, afterSecond, afterZAgain, afterSync] =
      tieOrderCheckpoints.map(cutAt)
    if (!afterFirst || !afterSecond || !afterZAgain || !afterSync)
      return violation(
        `result.state`,
        `missing tie-order checkpoint`,
        `tie order`,
      )
    for (const [name, observed] of tieOrderCheckpoints.map(
      (name) => [name, cutAt(name)!] as const,
    )) {
      if (observed.view !== observed.visible)
        return violation(
          name,
          `subscriber view ${observed.view} differs from the visible row ${observed.visible}`,
          `tie order`,
        )
    }
    if (afterFirst.visible !== expected.afterFirst)
      return violation(
        tieOrderCheckpoints[0],
        `visible row ${afterFirst.visible}, expected ${expected.afterFirst}`,
        `tie order`,
      )
    if (!expected.allowedAfterSecond.includes(afterSecond.visible as number))
      return violation(
        tieOrderCheckpoints[1],
        `visible row ${afterSecond.visible} is not a value of a pending writer`,
        `tie order`,
      )
    if (!expected.allowedAfterZAgain.includes(afterZAgain.visible as number))
      return violation(
        tieOrderCheckpoints[2],
        `visible row ${afterZAgain.visible} is not a value of a pending writer`,
        `tie order`,
      )
    if (afterSync.visible !== afterZAgain.visible)
      return violation(
        tieOrderCheckpoints[3],
        `an unrelated sync commit changed the visible row from ${afterZAgain.visible} to ${afterSync.visible}`,
        `tie order`,
      )
    return pass
  },
  calibrations: [
    {
      name: `rejects a replay that changes a visible row silently`,
      history: { constructed: `a later second write has no tie` },
      law: `tie order`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === tieOrderCheckpoints[3]
            ? { ...entry, value: { visible: -1, view: -1 } }
            : entry,
        ),
    },
    {
      name: `rejects a subscriber view that lags the visible row`,
      history: { constructed: `a later second write has no tie` },
      law: `tie order`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === tieOrderCheckpoints[1]
            ? {
                ...entry,
                value: {
                  ...(entry.value as TieOrderCut),
                  view: -2,
                },
              }
            : entry,
        ),
    },
  ],
})

/**
 * Attribution after a rolled-back local write, and while a local insert is live.
 *
 * A source write publishes as `local` only while a local mutation on its key
 * is still pending or persisting. A failed or rolled-back mutation gives its writes
 * no local attribution (the `$origin` contract in virtual-props.ts). The driver
 * rolls back an optimistic insert in one of three places: inside a `truncate`
 * listener, while the sync batch that contains the truncate is still being
 * applied, or after the sync commit that carried the truncate has returned. A
 * source insert of that key must then publish as `remote`, and the last event
 * for the key is the one checked. The rule does not depend on an unrelated
 * pending write, so the driver sometimes adds one.
 *
 * The keep side has three phases for the local insert when the source write
 * arrives. A pending insert keeps its attribution across the truncate, and after
 * the source write the visible row and any event it publishes are `local`. A
 * persisting insert, whose handler is still held, does the same; once the handler
 * resolves, the settled row keeps `local`. An insert that settles between the
 * truncate and the source write is no longer pending when the source write
 * arrives, so its source write is `remote`.
 *
 * The keep-side wording and the settle-between case are a docs-settled restatement
 * (the virtual-props.ts contract: a source write is local only while a same-key
 * local mutation is pending). The maintainer may veto it in PR review.
 */
type RollbackAttributionHistory = {
  site: `truncate-listener` | `same-batch` | `after-commit`
  rolledBack: boolean
  localPhase: `pending` | `persisting` | `settled-before-source`
  pendingOther: boolean
  sourceValue: number
}
type PublishedKeyEvent = { type: string; v: number | null; origin: unknown }
const rollbackAttributionState = `remote write after a rolled-back local insert`
const pendingAttributionState = `local write after a pending local insert crosses a truncate`
const persistingAttributionState = `local write while a persisting local insert crosses a truncate`
const settledBeforeSourceState = `remote write after a pending local insert settles between the truncate and the source write`

type RollbackAttributionExpectation =
  | {
      side: `remote`
      visibleOrigin: `remote`
      published: Array<PublishedKeyEvent>
    }
  | { side: `local`; visibleOrigin: `local`; settledOrigin: `local` }

oracleProperty<RollbackAttributionHistory, RollbackAttributionExpectation>({
  id: `optimistic-transaction.rollback-attribution`,
  law: {
    statement: `For every optimistic insert that is rolled back, whether inside a truncate listener, in the sync batch that carries the truncate, or after its sync commit, a source insert of that key that follows publishes with $origin remote; for every optimistic insert that is still pending when a source insert of its key arrives across a truncating sync, after that source insert the key's visible row has $origin local, and any event that insert publishes carries $origin local.`,
    authority: `Virtual row property contract in virtual-props.ts: a failed mutation gives its queued writes no local attribution, and a source write is local only while a same-key local mutation is pending. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-22: a truncate does not end a pending local insert's attribution. Docs-settled restatement (maintainer veto in PR review): "still pending when a source insert arrives" follows the same contract, so a source write after the insert settles is remote.`,
    limits: `One optimistic insert on one key, rolled back once, pending, persisting with its handler held, or settled between the truncate and the source write; one unrelated pending insert in some histories; and one later source insert. Persisting inserts run on the listener and same-batch sites; settling between the truncate and the source write runs on the listener and after-commit sites. The source update and multi-key transactions are covered by other owners.`,
  },
  owns: [
    `src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch`,
    `src/collection/state.ts#CollectionStateManager.recomputeOptimisticState`,
    `src/collection/state.ts#CollectionStateManager.overlayActiveTransactions`,
  ],
  histories: {
    arbitrary: fc.record({
      site: fc.constantFrom(`truncate-listener`, `same-batch`, `after-commit`),
      rolledBack: fc.boolean(),
      localPhase: fc.constantFrom(
        `pending`,
        `persisting`,
        `settled-before-source`,
      ),
      pendingOther: fc.boolean(),
      sourceValue: fc.integer({ min: 1, max: 50 }),
    }),
    runs: 40,
    fixedSeeds: [20261222],
    states: [
      rollbackAttributionState,
      pendingAttributionState,
      persistingAttributionState,
      settledBeforeSourceState,
    ],
    constructed: [
      {
        name: `a remote insert after a rollback inside a truncate listener`,
        enters: [rollbackAttributionState],
        build: (
          base: RollbackAttributionHistory,
        ): RollbackAttributionHistory => ({
          ...base,
          site: `truncate-listener`,
          rolledBack: true,
        }),
      },
      {
        name: `a remote insert in the truncating batch after a rollback`,
        enters: [rollbackAttributionState],
        build: (
          base: RollbackAttributionHistory,
        ): RollbackAttributionHistory => ({
          ...base,
          site: `same-batch`,
          rolledBack: true,
        }),
      },
      {
        name: `a remote insert after a rollback after its commit`,
        enters: [rollbackAttributionState],
        build: (
          base: RollbackAttributionHistory,
        ): RollbackAttributionHistory => ({
          ...base,
          site: `after-commit`,
          rolledBack: true,
        }),
      },
      {
        name: `a source insert after a pending insert crosses a truncate inside a listener`,
        enters: [pendingAttributionState],
        build: (
          base: RollbackAttributionHistory,
        ): RollbackAttributionHistory => ({
          ...base,
          site: `truncate-listener`,
          rolledBack: false,
          localPhase: `pending`,
        }),
      },
      {
        name: `a source insert in the truncating batch after a pending insert`,
        enters: [pendingAttributionState],
        build: (
          base: RollbackAttributionHistory,
        ): RollbackAttributionHistory => ({
          ...base,
          site: `same-batch`,
          rolledBack: false,
          localPhase: `pending`,
        }),
      },
      {
        name: `a source insert after a pending insert after its truncating commit`,
        enters: [pendingAttributionState],
        build: (
          base: RollbackAttributionHistory,
        ): RollbackAttributionHistory => ({
          ...base,
          site: `after-commit`,
          rolledBack: false,
          localPhase: `pending`,
        }),
      },
      {
        name: `a remote insert after a persisting insert crosses a truncate inside a listener`,
        enters: [persistingAttributionState],
        build: (
          base: RollbackAttributionHistory,
        ): RollbackAttributionHistory => ({
          ...base,
          site: `truncate-listener`,
          rolledBack: false,
          localPhase: `persisting`,
        }),
      },
      {
        name: `a remote insert in the truncating batch under a persisting insert`,
        enters: [persistingAttributionState],
        build: (
          base: RollbackAttributionHistory,
        ): RollbackAttributionHistory => ({
          ...base,
          site: `same-batch`,
          rolledBack: false,
          localPhase: `persisting`,
        }),
      },
      {
        name: `a remote insert after a pending insert settles between the truncate and the source write`,
        enters: [settledBeforeSourceState],
        build: (
          base: RollbackAttributionHistory,
        ): RollbackAttributionHistory => ({
          ...base,
          site: `truncate-listener`,
          rolledBack: false,
          localPhase: `settled-before-source`,
        }),
      },
    ],
  },
  // A settle-between history needs a sync commit between the truncate and the
  // source write, and the same batch has none; it is not a legal shape there.
  resolve: (history) =>
    history.site === `same-batch` &&
    history.localPhase === `settled-before-source`
      ? { ...history, localPhase: `pending` }
      : history,
  model: (history): RollbackAttributionExpectation =>
    history.rolledBack || history.localPhase === `settled-before-source`
      ? {
          side: `remote`,
          visibleOrigin: `remote`,
          published: [
            { type: `insert`, v: history.sourceValue, origin: `remote` },
          ],
        }
      : { side: `local`, visibleOrigin: `local`, settledOrigin: `local` },
  driver: async (history, observe) => {
    let begin!: () => void
    let write!: (
      message: Omit<ChangeMessage<{ id: number; v: number }, number>, `key`>,
    ) => void
    let commit!: () => void
    let markReady!: () => void
    let truncate!: () => void
    const peer = createCollection<{ id: number; v: number }, number>({
      id: `rollback-attribution-peer-${history.sourceValue}`,
      getKey: (row) => row.id,
      startSync: true,
      autoIndex: `off`,
      onInsert: async () => {},
      sync: {
        sync: ({ markReady }) => {
          markReady()
          return () => {}
        },
      },
    })
    const col = createCollection<{ id: number; v: number }, number>({
      id: `rollback-attribution-${history.site}-${history.sourceValue}`,
      getKey: (row) => row.id,
      startSync: true,
      autoIndex: `off`,
      onInsert: async () => {},
      sync: {
        sync: (actions) => {
          begin = actions.begin
          write = actions.write
          commit = actions.commit
          markReady = actions.markReady
          truncate = actions.truncate
          return () => {}
        },
      },
    })
    begin()
    write({ type: `insert`, value: { id: 1, v: 0 } })
    commit()
    markReady()

    const published: Array<PublishedKeyEvent> = []
    let truncateEvents = 0
    col.on(`truncate`, () => {
      truncateEvents++
    })
    const sub = col.subscribeChanges((changes) => {
      for (const change of changes) {
        if (change.key !== 201) continue
        published.push({
          type: change.type,
          v: (change.value as { v: number }).v,
          origin: (change.value as { $origin?: unknown }).$origin,
        })
      }
    })
    // A persisting insert's handler is held until the settle step below.
    const held = createDeferred<void>()
    const local = createTransaction({
      autoCommit: false,
      mutationFn: async () => {
        // Only a persisting insert holds its handler; the other phases settle at once.
        if (history.localPhase === `persisting` && !history.rolledBack)
          await held.promise
      },
    })
    void local.when(`settled`).catch(() => undefined)
    local.mutate(() => {
      col.insert({ id: 201, v: 10 })
    })
    const other = createTransaction({
      autoCommit: false,
      mutationFn: async () => {},
    })
    void other.when(`settled`).catch(() => undefined)
    let persisting: Promise<unknown> | undefined
    try {
      if (history.pendingOther) {
        // The pending transaction also writes key 201 in a peer collection. A
        // rollback must not make that write count as a local write to col.
        other.mutate(() => {
          col.insert({ id: 202, v: 20 })
          peer.insert({ id: 201, v: 30 })
        })
      }
      if (history.localPhase === `persisting` && !history.rolledBack)
        persisting = local.commit()
      void persisting?.catch(() => undefined)
      const remoteInsert = () =>
        write({ type: `insert`, value: { id: 201, v: history.sourceValue } })
      // A pending insert keeps its attribution across the truncate, so the
      // rollback happens only on the rolled-back side.
      const rollBack = () => {
        if (history.rolledBack) local.rollback()
      }
      // The settle-between phase completes the insert after the truncate and
      // before the source write.
      const settleBetween = async () => {
        if (
          history.localPhase === `settled-before-source` &&
          !history.rolledBack
        )
          await local.commit()
      }
      if (history.site === `same-batch`) {
        if (history.rolledBack) col.on(`truncate`, rollBack)
        begin()
        truncate()
        remoteInsert()
        commit()
      } else if (history.site === `truncate-listener`) {
        if (history.rolledBack) col.on(`truncate`, rollBack)
        begin()
        truncate()
        commit()
        await settleBetween()
        published.length = 0
        begin()
        remoteInsert()
        commit()
      } else {
        begin()
        write({ type: `update`, value: { id: 1, v: 5 } })
        commit()
        // The truncate follows the update, so key 1 is written before it is cleared.
        begin()
        truncate()
        commit()
        rollBack()
        await settleBetween()
        published.length = 0
        begin()
        remoteInsert()
        commit()
      }
      if (truncateEvents > 0)
        observe(
          `reach`,
          history.rolledBack
            ? rollbackAttributionState
            : history.localPhase === `persisting`
              ? persistingAttributionState
              : history.localPhase === `settled-before-source`
                ? settledBeforeSourceState
                : pendingAttributionState,
        )
      observe(`published for key 201`, published.slice(-1))
      observe(`visible origin for key 201`, col.get(201)?.$origin)
      if (
        !history.rolledBack &&
        history.localPhase !== `settled-before-source`
      ) {
        // Settlement drops the optimistic overlay, so the synced row that the
        // source write left must now carry the attribution it was written with.
        const beforeSettle = published.length
        held.resolve()
        await (persisting ?? local.commit())
        observe(`settled visible origin for key 201`, col.get(201)?.$origin)
        observe(`settled published for key 201`, published.slice(beforeSettle))
      }
    } finally {
      held.resolve()
      sub.unsubscribe()
      for (const tx of [local, other]) if (tx.state === `pending`) tx.rollback()
    }
  },
  check: (_plan, observations, expected) => {
    const observed = (checkpoint: string) =>
      observations.find((entry) => entry.checkpoint === checkpoint)?.value
    const visible = observed(`visible origin for key 201`)
    if (visible !== expected.visibleOrigin)
      return violation(
        `visible origin for key 201`,
        `expected visible $origin ${expected.visibleOrigin}, observed ${String(visible)}`,
        `rollback attribution`,
      )
    if (expected.side === `remote`)
      return (
        differs(
          `published for key 201`,
          `rollback attribution`,
          observed(`published for key 201`),
          expected.published,
        ) ?? pass
      )
    const events = observed(`published for key 201`) as Array<PublishedKeyEvent>
    const remote = events.find((event) => event.origin !== `local`)
    if (remote)
      return violation(
        `published for key 201`,
        `a published event carries $origin ${String(remote.origin)}`,
        `rollback attribution`,
      )
    // After the local insert settles, the synced row keeps local attribution,
    // and every event that settlement publishes carries it too.
    const settled = observed(`settled visible origin for key 201`)
    if (settled !== expected.settledOrigin)
      return violation(
        `settled visible origin for key 201`,
        `expected settled $origin ${expected.settledOrigin}, observed ${String(settled)}`,
        `rollback attribution`,
      )
    const settledEvents = observed(
      `settled published for key 201`,
    ) as Array<PublishedKeyEvent>
    if (settledEvents.length === 0)
      return violation(
        `settled published for key 201`,
        `settlement published no event for key 201`,
        `rollback attribution`,
      )
    const settledRemote = settledEvents.find(
      (event) => event.origin !== `local`,
    )
    if (settledRemote)
      return violation(
        `settled published for key 201`,
        `a settlement event carries $origin ${String(settledRemote.origin)}`,
        `rollback attribution`,
      )
    return pass
  },
  calibrations: [
    {
      name: `rejects a remote insert published as local after a rollback`,
      history: {
        constructed: `a remote insert after a rollback after its commit`,
      },
      law: `rollback attribution`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `published for key 201`
            ? {
                ...entry,
                value: (entry.value as Array<PublishedKeyEvent>).map(
                  (event) => ({
                    ...event,
                    origin: `local`,
                  }),
                ),
              }
            : entry,
        ),
    },
    {
      name: `rejects a rolled-back row whose visible $origin is local`,
      history: {
        constructed: `a remote insert after a rollback after its commit`,
      },
      law: `rollback attribution`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `visible origin for key 201`
            ? { ...entry, value: `local` }
            : entry,
        ),
    },
    {
      name: `rejects a settled-before-source row whose visible $origin keeps local attribution`,
      history: {
        constructed: `a remote insert after a pending insert settles between the truncate and the source write`,
      },
      law: `rollback attribution`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `visible origin for key 201`
            ? { ...entry, value: `local` }
            : entry,
        ),
    },
    {
      name: `rejects a persisting insert whose settled row loses local attribution`,
      history: {
        constructed: `a remote insert after a persisting insert crosses a truncate inside a listener`,
      },
      law: `rollback attribution`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled visible origin for key 201`
            ? { ...entry, value: `remote` }
            : entry,
        ),
    },
    {
      name: `rejects a settlement that publishes no event for the key`,
      history: {
        constructed: `a source insert after a pending insert after its truncating commit`,
      },
      law: `rollback attribution`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled published for key 201`
            ? { ...entry, value: [] }
            : entry,
        ),
    },
    {
      name: `rejects a pending insert whose row loses local attribution once it settles`,
      history: {
        constructed: `a source insert after a pending insert after its truncating commit`,
      },
      law: `rollback attribution`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled visible origin for key 201`
            ? { ...entry, value: `remote` }
            : entry,
        ),
    },
    {
      name: `rejects a pending insert whose row loses local attribution after a truncate`,
      history: {
        constructed: `a source insert after a pending insert after its truncating commit`,
      },
      law: `rollback attribution`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `visible origin for key 201`
            ? { ...entry, value: `remote` }
            : entry,
        ),
    },
  ],
})
