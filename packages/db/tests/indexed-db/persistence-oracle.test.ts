/**
 * This oracle owns the settled persistence of IndexedDB Collections: after
 * each completed write, utility call, or delivered notification, the rows a
 * Collection shows, its subscribers see, its store holds, `exportData()`
 * returns, a peer shows, and a reopened Collection restores equal the authored
 * rows. It owns `createCollection`, `createIndexedDB`,
 * `indexedDBCollectionOptions`, and `createTransaction`.
 *
 * ```ts
 * c.insert(row); c.update(key, draft); c.delete(key) // → once settled, every view and a reopen show the authored rows; other stores are unchanged
 * c.utils.clearObjectStore(); c.utils.importData(rows) // → once settled, every view and a reopen show the cleared or imported rows
 * c.utils.exportData()                               // → the authored rows of c's store
 * c.utils.acceptMutations(transaction)               // → persists only c's own mutations, in any acceptance order
 *                                                    // → a stored version exists exactly for each stored key, and changes only when its row changes
 * ```
 *
 * IndexedDB settled-history oracle.
 *
 * Authority: the package's CRUD/persistence, per-store isolation, clear/import,
 * export and cross-tab APIs; Collection optimistic settlement and cleanup.
 * At each completed mutation/utility call and delivered source notification,
 * public rows, subscription rows and durable rows must equal the authored data.
 * Reopening must reconstruct that same data. Versions exist exactly for stored
 * keys, change when row values change and remain unchanged for unrelated keys.
 * An authored no-op may reuse or refresh its version; that is not an API law.
 *
 * The independent model is just two arrays of authored rows. It deliberately
 * combines settled source and optimistic state: there is no unsettled work at
 * its checkpoint. The separate boundary oracle covers pending/rejected work.
 * Production receives copies of the authored scalar rows, so changing an input
 * cannot change the expected snapshot. No production transition computes truth.
 *
 * Limits: fake-indexeddb plus controlled BroadcastChannel delivery, bounded
 * scalar keys/rows, sequential settled actions. This does not prove browser
 * event scheduling, crash durability, overlapping writers, or cleanup during
 * in-flight work. See ORACLE.md and the repository coverage map.
 */
import { fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'
import { createTransaction } from '../../src'
import { oracleProperty } from '../oracle-config'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter'
import {
  Channel,
  assertRows,
  readStore,
  seed,
  userRow,
  withHarness,
} from './harness'
import type { Verdict } from '../oracle-config'
import type { Row } from './harness'

const keys = [0, '0', 1, '1'] as const
const kinds = [
  'write',
  'delete',
  'clear',
  'import',
  'reopen',
  'manual',
] as const
type Step = {
  kind: (typeof kinds)[number]
  slot: number
  key: number
  value: number
  optional: boolean
}
const step = fc.record({
  kind: fc.constantFrom(...kinds),
  slot: fc.integer({ min: 0, max: 1 }),
  key: fc.integer({ min: 0, max: 3 }),
  value: fc.integer({ min: -2, max: 2 }),
  optional: fc.boolean(),
})
const history = fc.array(step, { minLength: 0, maxLength: 20 })

// Constructive grammar: write inserts an absent key or updates an existing key;
// delete chooses an existing key, or authors then deletes one in the empty case.
// Thus shrinking never turns an update/delete into an invalid missing-key call.
// Reused and number/string-equal keys, empty/nonempty replacement, and both stores
// are independent axes. No-op steps are allowed; every authored history ends in
// a reopen witness. Removing an axis loses the corresponding law (ORACLE.md).
async function runHistory(steps: Array<Step>) {
  await withHarness(async (h) => {
    const names = ['items', 'other']
    const model: Array<Array<Row>> = [
      [{ id: 0, name: 'restored', optional: 1 }],
      [],
    ]
    await seed(h.db, 'items', model[0]!)
    const subjects = await Promise.all(names.map((name) => h.open(name)))
    const peer = await h.open()
    const record = (collection: (typeof subjects)[number]) => {
      const rows = new Map<string | number, Row>()
      collection.subscribeChanges(
        (changes) => {
          for (const change of changes) {
            if (change.type === 'delete') rows.delete(change.key)
            else rows.set(change.key, userRow(change.value))
          }
        },
        { includeInitialState: true },
      )
      return rows
    }
    const mirrors = subjects.map(record)
    let checks = 0
    async function checkpoint(cut: string) {
      for (const [slot, name] of names.entries()) {
        assertRows(subjects[slot]!.values(), model[slot]!, cut + ': public')
        assertRows(
          mirrors[slot]!.values(),
          model[slot]!,
          cut + ': subscription',
        )
        assertRows(
          (await readStore<Row>(h.db, name)).rows,
          model[slot]!,
          cut + ': durable',
        )
        assertRows(
          await subjects[slot]!.utils.exportData(),
          model[slot]!,
          cut + ': export',
        )
      }
      assertRows(peer.values(), model[0]!, cut + ': peer')
      const versions = await readStore<{
        versionKey: string
      }>(h.db, '_versions')
      // Typed key comparison avoids String conflating number 0 with string "0".
      oracleAssertion(cut + ': version ownership', () =>
        expect(
          versions.keys.map((key) => JSON.stringify(key)).sort(),
          cut + ': version ownership',
        ).toEqual(
          model
            .flatMap((rows, slot) =>
              rows.map((row) => JSON.stringify([names[slot], row.id])),
            )
            .sort(),
        ),
      )
      for (const value of versions.rows) {
        oracleAssertion(`settled persistence comparison`, () =>
          expect(value.versionKey).toEqual(expect.any(String)),
        )
      }
      checks++
    }
    await checkpoint('populated startup')
    for (const [index, action] of steps.entries()) {
      const { slot } = action
      const collection = subjects[slot]!
      const key = keys[action.key]!
      const row: Row = {
        id: key,
        name: String(action.value),
        ...(action.optional ? { optional: action.value } : {}),
      }
      const before = await readStore<{ versionKey: string }>(h.db, '_versions')
      const touched = new Set<string>()
      const changed = new Set<string>()
      function remember(at: number, value: Row) {
        const versionKey = JSON.stringify([names[at], value.id])
        const previous = model[at]!.find((item) => item.id === value.id)
        touched.add(versionKey)
        if (
          !previous ||
          previous.name !== value.name ||
          previous.optional !== value.optional
        )
          changed.add(versionKey)
        model[at] = [
          ...model[at]!.filter((item) => item.id !== value.id),
          value,
        ]
      }
      function write(at: number, value: Row) {
        const target = subjects[at]!
        return model[at]!.some((item) => item.id === value.id)
          ? target.update(value.id, (draft) => {
              draft.name = value.name
              if ('optional' in value) draft.optional = value.optional
              else delete draft.optional
            })
          : target.insert({ ...value })
      }
      switch (action.kind) {
        case 'write':
          await write(slot, row).when(`settled`)
          remember(slot, row)
          break
        case 'delete': {
          if (!model[slot]!.length) {
            await collection.insert({ ...row }).when(`settled`)
            remember(slot, row)
            await Channel.deliver()
          }
          const removed = model[slot]![action.key % model[slot]!.length]!
          await collection.delete(removed.id).when(`settled`)
          model[slot] = model[slot]!.filter((item) => item.id !== removed.id)
          touched.add(JSON.stringify([names[slot], removed.id]))
          break
        }
        case 'clear':
        case 'import': {
          const rows =
            action.kind === 'clear' || action.value === 0 ? [] : [row]
          for (const old of model[slot]!)
            touched.add(JSON.stringify([names[slot], old.id]))
          if (action.kind === 'clear') await collection.utils.clearObjectStore()
          else
            await collection.utils.importData(
              rows.map((value) => ({ ...value })),
            )
          // Retained keys still owe a new version when replacement changes them.
          for (const value of rows) remember(slot, value)
          model[slot] = rows
          break
        }
        case 'manual': {
          const other: Row = { ...row, name: 'other:' + row.name }
          const tx = createTransaction({
            mutationFn: async ({ transaction }) => {
              await subjects[0]!.utils.acceptMutations(transaction)
              await subjects[1]!.utils.acceptMutations(transaction)
            },
          })
          tx.mutate(() => {
            write(0, row)
            write(1, other)
          })
          await tx.when(`settled`)
          remember(0, row)
          remember(1, other)
          break
        }
        case 'reopen':
          await collection.cleanup()
          await collection.preload()
          mirrors[slot] = record(collection)
          break
      }
      await Channel.deliver()
      await checkpoint('step ' + index + ': ' + action.kind)
      const after = await readStore<{ versionKey: string }>(h.db, '_versions')
      for (const [at, oldKey] of before.keys.entries()) {
        const next = after.keys.findIndex(
          (value) => JSON.stringify(value) === JSON.stringify(oldKey),
        )
        if (next < 0) continue
        if (changed.has(JSON.stringify(oldKey)))
          oracleAssertion(`settled persistence comparison`, () =>
            expect(after.rows[next]!.versionKey).not.toBe(
              before.rows[at]!.versionKey,
            ),
          )
        else if (!touched.has(JSON.stringify(oldKey)))
          oracleAssertion(`settled persistence comparison`, () =>
            expect(after.rows[next]!.versionKey).toBe(
              before.rows[at]!.versionKey,
            ),
          )
      }
    }
    for (const [slot, name] of names.entries()) {
      const reopened = await h.open(name)
      assertRows(reopened.values(), model[slot]!, 'fresh Collection restore')
    }
    oracleAssertion(`settled persistence comparison`, () =>
      expect(checks).toBe(steps.length + 1),
    )
  })
}

const importReplacement: Step = {
  kind: 'import',
  slot: 0,
  key: 0,
  value: 1,
  optional: true,
}
const repeatedWrite: Step = {
  kind: 'write',
  slot: 0,
  key: 0,
  value: 0,
  optional: false,
}

describe('settled histories', () => {
  // A fixed campaign and a random campaign share one grammar and budget. A path
  // replay of this property selects only its random campaign.
  const settledProperty = `indexeddb.settled-history`
  oracleProperty<Array<Step>, Verdict, { steps: Array<Step> }>({
    id: settledProperty,
    law: {
      statement: `Each settled authored history reconstructs the same public, subscription, durable, export, peer and reopened rows with key-owned versions.`,
      authority: `IndexedDB CRUD/persistence, store isolation, clear/import/export and cross-tab APIs; Collection optimistic settlement and cleanup`,
      limits: `Controlled BroadcastChannel and fake IndexedDB, bounded scalar rows and sequential settled actions; no browser scheduling, crash durability or overlapping writers.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexed-db.ts#createIndexedDB',
      'src/indexed-db.ts#indexedDBCollectionOptions',
      'src/transactions.ts#createTransaction',
    ],
    histories: {
      arbitrary: history,
      runs: 30,
      fixedSeeds: [1179001],
      fixed: [
        // Reconstruction witnesses preserve all action kinds even if random
        // sampling or shrinking selects an empty history.
        {
          name: 'reconstructs replacement, ownership, typed keys and restart histories',
          history: kinds.flatMap((kind, i): Array<Step> => [
            { kind, slot: 0, key: i % 4, value: 1, optional: true },
            { kind, slot: 1, key: (i + 1) % 4, value: 0, optional: false },
          ]),
        },
        {
          name: 'clears a previously confirmed update without retaining optimistic data',
          history: [
            { kind: 'write', slot: 0, key: 0, value: 0, optional: false },
            { kind: 'clear', slot: 0, key: 0, value: 0, optional: false },
          ],
        },
        {
          name: 'refreshes changed imported rows while allowing identical replacements',
          history: [
            importReplacement,
            importReplacement,
            { ...importReplacement, optional: false },
          ],
        },
        {
          name: 'preserves rows through authored no-op updates',
          history: [repeatedWrite, repeatedWrite],
        },
      ],
    },
    resolve: (steps) => ({ steps }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`settled IndexedDB history`, plan, observe, () =>
        runHistory(plan.steps),
      ),
    check: forwardAssertionJudgment,
    timeout: 30_000,
  })
})

// The manual-acceptance model: accepting one owner removes its authored key from
// its store and adds its authored row there. Other rows keep their values, since
// each owner's acceptance is a separate native transaction.
function acceptOwnerInModel(
  expected: Array<Array<Row>>,
  store: number,
  removed: string | number,
  added: Row,
): void {
  expected[store] = [
    ...expected[store]!.filter((row) => row.id !== removed),
    added,
  ]
}

/** Three distinct Collection identities receive one mixed manual payload.
 * The ledger changes only for the selected owner's acceptance, in each of six
 * orders. Same-store owners use disjoint keys; the sibling store reuses a key.
 * No assertion invents atomicity across those three native transactions or a
 * same-ID Collection policy. A skipped owner must leave its rows/versions alone.
 */
async function manualAcceptance() {
  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ]) {
    await withHarness(async (h) => {
      const stores = ['items', 'items', 'other']
      const removed = [0, 'remove-b', 0]
      const added = ['a', 3, 'a']
      const initial: Array<Array<Row>> = [
        [
          { id: 0, name: 'remove a' },
          { id: 'remove-b', name: 'remove b' },
        ],
        [{ id: 0, name: 'remove c' }],
      ]
      for (const [index, store] of ['items', 'other'].entries())
        await seed(h.db, store, initial[index]!)
      const collections = await Promise.all(
        stores.map(async (store, index) =>
          h.open(store, { id: `owner-${index}`, db: await h.connect() }),
        ),
      )
      const expected = initial.map((rows) => rows.map((row) => ({ ...row })))
      const tx = createTransaction({
        autoCommit: false,
        mutationFn: async ({ transaction }) => {
          oracleAssertion(`settled persistence comparison`, () =>
            expect(
              transaction.mutations.map((mutation) => [
                mutation.collection.id,
                mutation.type,
                mutation.key,
              ]),
            ).toEqual(
              collections.flatMap((collection, index) => [
                [collection.id, 'delete', removed[index]],
                [collection.id, 'insert', added[index]],
              ]),
            ),
          )
          for (const index of order) {
            const priorVersions = await readStore<{ versionKey: string }>(
              h.db,
              '_versions',
            )
            await collections[index]!.utils.acceptMutations(transaction)
            acceptOwnerInModel(expected, index === 2 ? 1 : 0, removed[index]!, {
              id: added[index]!,
              name: `owner ${index}`,
            })
            for (const [slot, name] of ['items', 'other'].entries())
              assertRows(
                (await readStore<Row>(h.db, name)).rows,
                expected[slot]!,
                'only accepted owner durable',
              )
            const afterVersions = await readStore<{ versionKey: string }>(
              h.db,
              '_versions',
            )
            for (const [offset, key] of priorVersions.keys.entries()) {
              if (
                JSON.stringify(key) ===
                JSON.stringify([stores[index], removed[index]])
              )
                continue
              const position = afterVersions.keys.findIndex(
                (candidate) =>
                  JSON.stringify(candidate) === JSON.stringify(key),
              )
              oracleAssertion('unrelated version ownership', () =>
                expect(
                  afterVersions.rows[position],
                  'unrelated version ownership',
                ).toEqual(priorVersions.rows[offset]),
              )
            }
          }
        },
      })
      const outcome = tx.when(`settled`)
      void outcome.catch(() => undefined)
      tx.mutate(() => {
        for (const [index, collection] of collections.entries()) {
          collection.delete(removed[index]!)
          collection.insert({ id: added[index]!, name: `owner ${index}` })
        }
      })
      await tx.commit()
      await outcome
      await Channel.drain()
      for (const [index, collection] of collections.entries())
        assertRows(
          collection.values(),
          expected[index === 2 ? 1 : 0]!,
          'manual peer convergence',
        )
      for (const [index, store] of ['items', 'other'].entries())
        assertRows(
          (await h.open(store, { db: await h.connect() })).values(),
          expected[index]!,
          'manual fresh restore',
        )
    })
  }
}

oracleProperty({
  id: `indexeddb.manual-acceptance`,
  law: {
    statement: `Manual acceptance of one mixed payload changes only the accepting owner's rows and versions, in every acceptance order, and peers and a fresh restore converge on the model.`,
    authority: `IndexedDB CRUD/persistence, store isolation, clear/import/export and cross-tab APIs; Collection optimistic settlement and cleanup`,
    limits: `Three Collection identities over two stores in all six acceptance orders; no atomicity across their three native transactions or same-ID Collection policy.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/indexed-db.ts#createIndexedDB',
    'src/indexed-db.ts#indexedDBCollectionOptions',
    'src/transactions.ts#createTransaction',
  ],
  histories: [
    'manual acceptance partitions mixed payloads across three Collections in every order',
  ],
  label: (name) => name,
  resolve: (name) => ({ name }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`indexeddb.manual-acceptance`, plan, observe, () =>
      manualAcceptance(),
    ),
  check: forwardAssertionJudgment,
})
