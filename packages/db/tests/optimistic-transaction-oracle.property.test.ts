import fc from 'fast-check'
import { z } from 'zod'
import { afterEach, beforeEach, describe, expect } from 'vitest'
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
// The applyMutations truth table gives the net request: a reinsert or an
// update pair that restores the original row cancels the pair; otherwise it is
// an update from the original row whose changes hold exactly the differing
// fields. In an update pair the second update can also write the value back
// (`restoresValue`), so a reverted field must leave the changes. A field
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
  restoresValue?: boolean
}

async function runSameKey(
  scenario: SameKeyScenario,
  fault?: `dropped-field` | `canceled-persistence`,
) {
  const { sequence, value, note, success } = scenario
  const startsAbsent = sequence.startsWith(`insert`)
  const endsAbsent = sequence.endsWith(`delete`)
  const reinserts = sequence === `delete-insert`
  const restores =
    sequence === `update-update` && scenario.restoresValue === true
  const original = { id: 1, value: 0, note: `original` }
  const first = { id: 1, value, note: startsAbsent ? `created` : original.note }
  const final = {
    ...first,
    note,
    ...(restores ? { value: original.value } : {}),
  }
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
            if (restores) draft.value = original.value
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
        ((reinserts || sequence === `update-update`) &&
          Object.keys(changedFields).length === 0)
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
    ...[true, false].map((success) => ({
      name: `cancels an update pair that restores the row (success=${success})`,
      scenarios: [
        {
          sequence: `update-update` as const,
          value: 7,
          note: `original`,
          success,
          restoresValue: true,
        },
      ],
    })),
    ...[true, false].map((success) => ({
      name: `drops a field that a later update writes back (success=${success})`,
      scenarios: [
        {
          sequence: `update-update` as const,
          value: 7,
          note: `last`,
          success,
          restoresValue: true,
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
      limits: `The restoring delete-insert pair, the fully and partly restoring update pairs, and each authored two-operation sequence with both handler outcomes, through the same runSameKey driver and checks as the generated campaign.`,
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
              restoresValue: fc.boolean(),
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
