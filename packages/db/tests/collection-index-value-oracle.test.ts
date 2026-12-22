/**
 * This oracle owns index metadata, its signatures and its add and remove
 * events, checked on `getIndexMetadata()` and the `index:added` and
 * `index:removed` events, and the cursor that a bounded ordered read hands
 * the provider. It owns `src/collection/indexes.ts` and both
 * `requestLimitedSnapshot` functions.
 *
 * ```ts
 * collection.createIndex((row) => row.value)                                 // → getIndexMetadata() signatures are equal exactly when the literals share a class
 * collection.createIndex(expr, { name: 'rank' })                             // → metadata for 'rank' and an index:added event
 *                                                                            // → installs nothing: no handle, no metadata and no index:added event, when the index lacks its runtime
 * collection.removeIndex(index)                                              // → an index:removed event, and no metadata left
 * subscription.requestLimitedSnapshot({ orderBy, limit: 1, minValues: [b] }) // → loadSubset receives a cursor at b
 *                                                                            // → a cursor at b, or a throw before delivery and acquisition, when the reader lacks the cursor capability
 * ```
 *
 * Signatures must distinguish the literal meanings that metadata snapshots
 * preserve. The public createIndex/getIndexMetadata contract supplies this law.
 *
 * This bounded model assigns independent equivalence classes to native values,
 * ordinary records shaped like native tags, nested combinations, and reordered
 * record keys. Equal classes require equal signatures; different classes require
 * distinct signatures at getIndexMetadata. It does not claim function identity,
 * unsupported custom classes, all core value types, or persisted-index planning.
 *
 * Production serializers and comparators do not supply the model's expected
 * classes.
 *
 * Limits: the same contract also isolates snapshots (a mutated metadata
 * literal leaves the next read unchanged, for plain and null-prototype own-tag
 * records) and keeps a native literal's type and value. Fixed tests in
 * `collection-index-value.test.ts` check those two laws; this oracle does not
 * (no oracle owner, tracked in #2264).
 */
import { afterEach, expect } from 'vitest'
import { Temporal } from 'temporal-polyfill'
import { BTreeIndex, BasicIndex, IR, coalesce } from '../src'
import { INDEX_RUNTIME } from '../src/indexes/index-runtime.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import { collections, createSource } from './collection-index-value-fixture.js'
import { differs, oracleProperty, pass } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'

afterEach(async () => {
  await Promise.all(
    collections.splice(0).map((collection) => collection.cleanup()),
  )
})

// The model: two literals are one equivalence class exactly when their group
// labels match. Index signatures must agree with that class relation.
function expectSignatureClasses(
  fixtures: ReadonlyArray<{ group: string; value: unknown }>,
  metadata: ReadonlyArray<{ signature: string }>,
): void {
  expect(metadata).toHaveLength(fixtures.length)
  for (let left = 0; left < fixtures.length; left++) {
    for (let right = 0; right < fixtures.length; right++) {
      expect(metadata[left]!.signature === metadata[right]!.signature).toBe(
        fixtures[left]!.group === fixtures[right]!.group,
      )
    }
  }
}

// The original case, unchanged: it creates one index per fixture and compares
// the signatures with the fixtures' classes.
function runSignatureClassCase(): void {
  const instant = Temporal.Instant.from(`2026-01-02T00:00:00Z`)
  const date = Temporal.PlainDate.from(`2026-01-02`)
  const tag = { __type: `Temporal.Instant`, value: String(instant) }
  const fixtures: Array<{ group: string; value: unknown }> = [
    { group: `instant`, value: instant },
    { group: `instant`, value: Temporal.Instant.from(String(instant)) },
    { group: `date`, value: date },
    { group: `tag`, value: tag },
    {
      group: `tag`,
      value: { value: String(instant), __type: `Temporal.Instant` },
    },
    {
      group: `date-tag`,
      value: { __type: `Temporal.PlainDate`, value: String(date) },
    },
    { group: `escaped-tag`, value: { __type: `object`, value: tag } },
    { group: `native-pair`, value: [instant, instant] },
    { group: `mixed-pair`, value: [instant, tag] },
    { group: `nested-native`, value: { a: instant, b: 1 } },
    { group: `nested-native`, value: { b: 1, a: instant } },
    { group: `nested-tag`, value: { a: tag, b: 1 } },
  ]
  const source = createSource()
  for (const fixture of fixtures)
    source.createIndex((row) =>
      coalesce(row.stamp, new IR.Value(fixture.value)),
    )
  expectSignatureClasses(fixtures, source.getIndexMetadata())
}

// The fixtures hold Temporal values, which are not history data, so the one
// enumerated history is the case's name.
const signatureCases = new Map([
  [
    `distinguishes native literals from ordinary tags in index signatures`,
    runSignatureClassCase,
  ],
])

// What this oracle owns: the gap report judges the index metadata and its
// signatures in collection/indexes.ts by this file's tests. The signature
// check compares every fixture pair's class with its signature.
oracleProperty({
  id: `collection-index.signature-classes`,
  law: {
    statement: `Index signatures from getIndexMetadata are equal exactly when the indexed literals belong to the same independently assigned equivalence class.`,
    authority: `The public createIndex/getIndexMetadata contract stated above`,
    limits: `The bounded fixture classes above: native Temporal values, ordinary records shaped like native tags, nested combinations, and reordered record keys.`,
  },
  owns: [`src/collection/indexes.ts`],
  histories: [...signatureCases.keys()],
  label: (name) => name,
  resolve: (name) => ({ name, run: signatureCases.get(name)! }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `collection-index.signature-classes`,
      plan,
      observe,
      () => plan.run(),
    ),
  check: forwardAssertionJudgment,
})

// An index constructor may return the actual reader. Metadata and events
// describe the index that was installed, regardless of where it carries its
// runtime. A constructor stripped of that capability must fail before
// installation. The observation keeps admission, add and remove cuts separate.
const indexRuntimeHistories = (['basic', 'btree'] as const).flatMap((index) =>
  ['direct', 'factory', 'missing runtime'].map((entry) => ({ index, entry })),
)
oracleProperty({
  id: 'collection-index.runtime-metadata',
  law: {
    statement:
      'An installed index has metadata and publishes corresponding add and remove events, including a reader returned by a constructor; an index constructor missing its runtime installs nothing.',
    authority:
      'Collection createIndex, getIndexMetadata, index:added and index:removed; persistence bootstraps from those observations.',
    limits:
      'A basic or B-tree index created and removed on one Collection, with a direct constructor, a constructible factory, or an invalid factory missing its runtime.',
  },
  owns: ['src/collection/indexes.ts#CollectionIndexesManager.createIndex'],
  histories: {
    enumerated: indexRuntimeHistories,
    states: ['direct', 'factory', 'missing runtime'],
  },
  model: ({ entry }) => ({
    admitted: entry !== 'missing runtime',
    added: entry === 'missing runtime' ? [] : ['rank'],
    removed: entry === 'missing runtime' ? [] : ['rank'],
    metadata: entry === 'missing runtime' ? [] : ['rank'],
    remaining: [],
    indexes: 0,
  }),
  driver({ index: kind, entry }, observe) {
    const Index = kind === 'basic' ? BasicIndex<string> : BTreeIndex<string>
    function makeIndex(...args: ConstructorParameters<typeof Index>) {
      const index = new Index(...args)
      return entry === 'missing runtime'
        ? new Proxy(index, {
            get(target, key) {
              return key === INDEX_RUNTIME
                ? undefined
                : Reflect.get(target, key, target)
            },
          })
        : index
    }
    const source = createSource()
    const added: Array<string | undefined> = []
    const removed: Array<string | undefined> = []
    const stopAdded = source.on('index:added', ({ index }) =>
      added.push(index.name),
    )
    const stopRemoved = source.on('index:removed', ({ index }) =>
      removed.push(index.name),
    )
    try {
      observe('reach', entry)
      let handle: ReturnType<typeof source.createIndex> | undefined
      try {
        handle = source.createIndex((row) => row.stamp, {
          name: 'rank',
          indexType:
            entry === 'direct' ? Index : (makeIndex as unknown as typeof Index),
        })
      } catch {}
      observe('admitted', handle !== undefined)
      observe(
        'metadata',
        source.getIndexMetadata().map(({ name }) => name),
      )
      observe('added', added)
      if (handle) source.removeIndex(handle)
      observe(
        'remaining',
        source.getIndexMetadata().map(({ name }) => name),
      )
      observe('removed', removed)
      observe('indexes', source.indexes.size)
    } finally {
      stopRemoved()
      stopAdded()
    }
  },
  check(_history, trace, expected) {
    for (const [checkpoint, value] of Object.entries(expected)) {
      const mismatch = differs(
        checkpoint,
        'index metadata publication',
        trace.find((entry) => entry.checkpoint === checkpoint)?.value,
        value,
      )
      if (mismatch) return mismatch
    }
    return pass
  },
})

/**
 * A bounded ordered read cannot quietly become an unbounded provider read.
 * A reader without the cursor capability may reject before local delivery or
 * acquisition, or another available capability may construct the cursor.
 * Ordinary reads with no boundary remain supported. The proxy hides only the
 * capability: every actual index operation still reaches a real B-tree.
 */
oracleProperty({
  id: 'collection-index.cursor-capability',
  law: {
    statement:
      'An ordered boundary reaches the provider as a cursor or fails before delivery and acquisition; missing capability cannot silently drop it.',
    authority:
      'requestLimitedSnapshot cursor contract, architecture ordered continuation, and AGENTS.md fail-fast rule for contradictory collaborator signals.',
    limits:
      'A real B-tree reader, optionally stripped of its runtime capability, with no boundary or one numeric boundary at each installed rank. Cursor meaning is independently evaluated immediately before, at, and after the boundary. This does not define arbitrary custom index metadata support.',
  },
  owns: [
    'src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot',
    'src/collection/ordered-snapshots.ts#requestLimitedSnapshot',
  ],
  histories: {
    enumerated: [false, true].flatMap((bare) =>
      [undefined, 1, 2, 3].map((boundary) => ({ bare, boundary })),
    ),
    states: ['native reader', 'bare reader'],
  },
  model: ({ bare, boundary }) => [
    {
      error: false,
      rows: [boundary ?? 1],
      requests: 1,
      cursor:
        boundary !== undefined
          ? { from: [false, false, true], current: [false, true, false] }
          : undefined,
    },
    ...(bare && boundary !== undefined
      ? [{ error: true, rows: [], requests: 0, cursor: undefined }]
      : []),
  ],
  async driver({ bare, boundary }, observe) {
    const { createCollection } = await import('../src/collection/index.js')
    const requests: Array<
      { from: Array<unknown>; current: Array<unknown> } | undefined
    > = []
    const source = createCollection<{ id: number; rank: number }>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      sync: {
        sync({ begin, write, commit, markReady }) {
          begin()
          write({ type: 'insert', value: { id: 1, rank: 1 } })
          write({ type: 'insert', value: { id: 2, rank: 2 } })
          write({ type: 'insert', value: { id: 3, rank: 3 } })
          commit()
          markReady()
          return {
            loadSubset(options) {
              const cursor = options.cursor
              const points =
                boundary === undefined
                  ? []
                  : [boundary - 1, boundary, boundary + 1]
              requests.push(
                cursor && {
                  from: points.map((rank) =>
                    evaluateReferenceExpression(cursor.whereFrom, { rank }),
                  ),
                  current: points.map((rank) =>
                    evaluateReferenceExpression(cursor.whereCurrent, { rank }),
                  ),
                },
              )
              return true
            },
          }
        },
      },
    })
    source.startSyncImmediate()
    const index = source.createIndex((row) => row.rank, {
      indexType: BTreeIndex,
    })
    const reader = bare
      ? new Proxy(index, {
          get(target, key) {
            if (key === INDEX_RUNTIME) return undefined
            const value: unknown = Reflect.get(target, key, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      : index
    const rows: Array<number> = []
    const subscription = source.subscribeChanges(
      (changes) => {
        for (const change of changes)
          if (change.type !== 'delete') rows.push(change.value.id)
      },
      { includeInitialState: false },
    )
    try {
      subscription.setOrderByIndex(reader)
      observe('reach', bare ? 'bare reader' : 'native reader')
      let error = false
      try {
        subscription.requestLimitedSnapshot({
          orderBy: [
            {
              expression: new IR.PropRef(['rank']),
              compareOptions: {
                direction: 'asc',
                nulls: 'first',
                stringSort: 'lexical',
              },
            },
          ],
          limit: 1,
          minValues: boundary !== undefined ? [boundary] : undefined,
        })
      } catch {
        error = true
      }
      observe('outcome', {
        error,
        rows,
        requests: requests.length,
        cursor: requests[0],
      })
    } finally {
      subscription.unsubscribe()
      await source.cleanup()
    }
  },
  check(_history, trace, allowed) {
    const actual = trace.find((entry) => entry.checkpoint === 'outcome')?.value
    if (
      allowed.some(
        (expected) =>
          !differs('outcome', 'ordered cursor capability', actual, expected),
      )
    )
      return pass
    return (
      differs('outcome', 'ordered cursor capability', actual, allowed[0]) ??
      pass
    )
  },
})
