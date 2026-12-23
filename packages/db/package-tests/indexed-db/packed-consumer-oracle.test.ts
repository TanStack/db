/**
 * This oracle receives IndexedDB's settled persistence law through the packed
 * ESM public barrel, src/index.ts. After insert, update, and optional deletion
 * settle, reopening a Collection must restore the authored row or its absence.
 *
 * ```ts
 * collection.insert(row).when('settled') // → the authored row is visible
 * collection.update(key, change).when('settled') // → the changed row is visible
 * reopened.preload() // → the last settled row, or no row after deletion
 * ```
 * Authority: docs/collections/indexed-db-collection.md, Mutations and Utilities;
 * the primary persistence oracle owns the underlying Collection histories.
 * This receiver owns the public export boundary, not another persistence model.
 * Its model projects authored scalar values onto the three observed snapshots.
 *
 * Histories vary string/number keys, initial and updated strings, and deletion.
 * Constructions guarantee both key types and populated/empty reopen cuts, with
 * an actual value change. Each run installs real package/dependency tarballs
 * once and invokes a fresh Node ESM consumer without aliases. Missing-entry
 * and stale-write calibrations must fail the same comparison.
 *
 * Limits: one row, sequential settled writes, fake-indexeddb, current Node.
 * Native browser scheduling remains with the existing browser receiver.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import fc from 'fast-check'
import { beforeAll } from 'vitest'
import { differs, oracleProperty, pass } from '../../tests/oracle-property'
import { createPackedConsumer } from './packed-consumer'
import type { Observation } from '../../tests/oracle-property'

type History = {
  key: string | number
  initial: string
  updated: string
  retain: boolean
}
type Observe = (checkpoint: string, value: unknown) => void

let consumer: ReturnType<typeof createPackedConsumer>
beforeAll(() => {
  consumer = createPackedConsumer()
  return consumer.cleanup
}, 120_000)

const arbitrary = fc.record({
  key: fc.oneof(fc.integer({ min: -2, max: 2 }), fc.string({ maxLength: 12 })),
  initial: fc.string({ maxLength: 12 }),
  updated: fc.string({ maxLength: 12 }),
  retain: fc.boolean(),
})

// Authored values determine the result without executing Collection logic.
// No unsettled write crosses any of these observation cuts.
function expectedRuntime(history: History) {
  const initial = [{ id: history.key, name: history.initial }]
  const updated = [{ id: history.key, name: history.updated }]
  return {
    status: 0,
    stdout: JSON.stringify({
      exports: Array(4).fill('function'),
      initial,
      updated,
      reopened: history.retain ? updated : [],
    }),
    stderr: '',
  }
}

function runConsumer(
  history: History,
  observe: Observe,
  fault: 'none' | 'missing-entry' | 'stale-write' = 'none',
) {
  const manifestPath = join(
    consumer.root,
    'node_modules/@tanstack/db/package.json',
  )
  const original = readFileSync(manifestPath, 'utf8')
  const manifest = JSON.parse(original) as {
    exports: { '.': { import: { default: string } } }
  }
  if (fault === 'missing-entry') {
    manifest.exports['.'].import.default = './dist/missing-entry.js'
    writeFileSync(manifestPath, JSON.stringify(manifest))
  }
  const input = join(consumer.root, 'runtime.mjs')
  writeFileSync(
    input,
    `import * as api from '@tanstack/db'
import { IDBFactory } from 'fake-indexeddb'
const history = ${JSON.stringify(history)}
const factory = new IDBFactory()
const open = () => api.createIndexedDB({ name: 'packed-oracle', version: 1, stores: ['rows'], idbFactory: factory })
const make = db => api.createCollection(api.indexedDBCollectionOptions({ db, name: 'rows', getKey: row => row.id }))
const rows = collection => [...collection.values()].map(({ id, name }) => ({ id, name }))
const result = { exports: ['createIndexedDB', 'indexedDBCollectionOptions', 'deleteDatabase', 'executeTransaction'].map(name => typeof api[name]) }
const db = await open()
const collection = make(db)
try {
  await collection.preload()
  await collection.insert({ id: history.key, name: history.initial }).when('settled')
  result.initial = rows(collection)
  ${fault === 'stale-write' ? '' : "await collection.update(history.key, draft => { draft.name = history.updated }).when('settled')"}
  result.updated = rows(collection)
  if (!history.retain) await collection.delete(history.key).when('settled')
} finally { await collection.cleanup(); db.close() }
const reopenedDb = await open()
const reopened = make(reopenedDb)
try { await reopened.preload(); result.reopened = rows(reopened) }
finally { await reopened.cleanup(); reopenedDb.close() }
console.log(JSON.stringify(result))
`,
  )
  // Loader failures are data at the consumer-process checkpoint. A broken
  // packed export must be rejected here, rather than failing oracle setup.
  try {
    const result = spawnSync(process.execPath, [input], {
      cwd: consumer.root,
      encoding: 'utf8',
      timeout: 20_000,
    })
    observe('consumer process', {
      status: result.status,
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim(),
    })
    if (result.status === 0) {
      const output: unknown = JSON.parse(result.stdout)
      if (
        output &&
        typeof output === 'object' &&
        'initial' in output &&
        Array.isArray(output.initial)
      ) {
        const row: unknown = output.initial[0]
        if (row && typeof row === 'object' && 'id' in row) {
          if (typeof row.id === 'number') observe('reach', 'number key')
          if (typeof row.id === 'string') observe('reach', 'string key')
        }
      }
      if (
        output &&
        typeof output === 'object' &&
        'reopened' in output &&
        Array.isArray(output.reopened)
      ) {
        observe(
          'reach',
          output.reopened.length === 0 ? 'empty reopen' : 'populated reopen',
        )
      }
    }
  } finally {
    writeFileSync(manifestPath, original)
  }
}

const law = 'packed ESM persistence'
oracleProperty({
  id: 'indexeddb.package.esm-persistence',
  law: {
    statement:
      'For every generated scalar row, a packed ESM consumer observes its authored insert and update, and reopening restores its last settled row or deletion.',
    authority:
      'docs/collections/indexed-db-collection.md: Mutations and Utilities; the former packed-consumer integration test; ESM-only packaging decision, 2026-12-23.',
    limits:
      'One row, printable ASCII strings up to 12 code units and integer keys from -2 through 2, sequential settled writes, fake-indexeddb, and current Node; no native browser or concurrent writers.',
  },
  owns: ['src/index.ts'],
  histories: {
    arbitrary,
    runs: 25,
    fixedSeeds: [20261223],
    states: ['number key', 'string key', 'populated reopen', 'empty reopen'],
    fixed: [
      {
        name: 'original packed ESM regression',
        history: {
          key: 1,
          initial: 'inserted',
          updated: 'updated',
          retain: true,
        },
      },
    ],
    constructed: [
      {
        name: 'changed number row survives reopen',
        enters: ['number key', 'populated reopen'],
        build: (base): History => ({
          ...base,
          key: 1,
          updated: base.initial === 'updated' ? 'changed' : 'updated',
          retain: true,
        }),
      },
      {
        name: 'changed string row survives reopen',
        enters: ['string key', 'populated reopen'],
        build: (base): History => ({
          ...base,
          key: '1',
          updated: base.initial === 'updated' ? 'changed' : 'updated',
          retain: true,
        }),
      },
      {
        name: 'deleted number row stays absent',
        enters: ['number key', 'empty reopen'],
        build: (base): History => ({
          ...base,
          key: 1,
          updated: base.initial === 'updated' ? 'changed' : 'updated',
          retain: false,
        }),
      },
      {
        name: 'deleted string row stays absent',
        enters: ['string key', 'empty reopen'],
        build: (base): History => ({
          ...base,
          key: '1',
          updated: base.initial === 'updated' ? 'changed' : 'updated',
          retain: false,
        }),
      },
    ],
  },
  model: expectedRuntime,
  driver: runConsumer,
  check: (history, observations, expected) =>
    differs(
      'consumer process',
      law,
      observations
        .filter((entry) => entry.checkpoint === 'consumer process')
        .map((entry) => entry.value),
      [expected],
    ) ??
    differs(
      'receiving reach',
      'constructed reach',
      observations
        .filter((entry) => entry.checkpoint === 'reach')
        .map((entry) => entry.value)
        .sort(),
      [
        typeof history.key === 'number' ? 'number key' : 'string key',
        history.retain ? 'populated reopen' : 'empty reopen',
      ].sort(),
    ) ??
    pass,
  calibrations: [
    {
      name: 'missing packed entry cannot be rescued by workspace resolution',
      law,
      history: { constructed: 'changed number row survives reopen' },
      driver: (history, observe) =>
        runConsumer(history, observe, 'missing-entry'),
    },
    {
      name: 'a stale persisted value is rejected',
      law,
      history: { constructed: 'changed number row survives reopen' },
      driver: (history, observe) =>
        runConsumer(history, observe, 'stale-write'),
    },
    ...(
      [
        ['number key', 'changed number row survives reopen'],
        ['string key', 'changed string row survives reopen'],
        ['populated reopen', 'changed number row survives reopen'],
        ['empty reopen', 'deleted number row stays absent'],
      ] as const
    ).map(([state, construction]) => ({
      name: `missing ${state} reach is rejected`,
      law: 'constructed reach',
      history: { constructed: construction },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) => entry.checkpoint !== 'reach' || entry.value !== state,
        ),
    })),
  ],
})
