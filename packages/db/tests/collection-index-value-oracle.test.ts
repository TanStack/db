/**
 * Index metadata snapshots must isolate mutable records, and signatures must
 * distinguish the literal meanings preserved by these snapshots. The public
 * createIndex/getIndexMetadata contract supplies these two laws.
 *
 * This bounded model assigns independent equivalence classes to native values,
 * ordinary records shaped like native tags, nested combinations, and reordered
 * record keys. Equal classes require equal signatures; different classes require
 * distinct signatures at getIndexMetadata. It does not claim function identity,
 * unsupported custom classes, all core value types, or persisted-index planning.
 *
 * A second history mutates a returned metadata literal, then reads metadata
 * again. An independent original payload supplies the expected snapshot. Plain
 * and null-prototype own-tag records must follow ordinary record isolation.
 * Genuine immutable native values retain their type and value. Production
 * serializers and comparators do not supply the model's expected classes.
 */
import { afterEach, expect } from 'vitest'
import { Temporal } from 'temporal-polyfill'
import { BTreeIndex, BasicIndex, IR, coalesce } from '../src'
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
// runtime. The observation keeps the add and remove cuts separate.
const indexRuntimeHistories = (['basic', 'btree'] as const).flatMap((index) =>
  [false, true].map((factory) => ({ index, factory })),
)
oracleProperty({
  id: 'collection-index.runtime-metadata',
  law: {
    statement:
      'An installed index has metadata and publishes corresponding add and remove events, including a reader returned by a constructor.',
    authority:
      'Collection createIndex, getIndexMetadata, index:added and index:removed; persistence bootstraps from those observations.',
    limits:
      'A basic or B-tree index created and removed on one Collection, with or without a constructible factory.',
  },
  owns: ['src/collection/indexes.ts#createIndex'],
  histories: {
    enumerated: indexRuntimeHistories,
    states: ['direct', 'factory'],
  },
  model: () => ({
    added: ['rank'],
    removed: ['rank'],
    metadata: ['rank'],
    remaining: [],
  }),
  driver({ index: kind, factory }, observe) {
    const Index = kind === 'basic' ? BasicIndex<string> : BTreeIndex<string>
    function makeIndex(...args: ConstructorParameters<typeof Index>) {
      return new Index(...args)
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
      observe('reach', factory ? 'factory' : 'direct')
      const handle = source.createIndex((row) => row.stamp, {
        name: 'rank',
        indexType: factory ? (makeIndex as unknown as typeof Index) : Index,
      })
      observe(
        'metadata',
        source.getIndexMetadata().map(({ name }) => name),
      )
      observe('added', added)
      source.removeIndex(handle)
      observe(
        'remaining',
        source.getIndexMetadata().map(({ name }) => name),
      )
      observe('removed', removed)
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
