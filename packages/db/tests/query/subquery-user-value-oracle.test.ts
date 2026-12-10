import { fc } from '@fast-check/vitest'
import { D2, MultiSet, output } from '@tanstack/db-ivm'
import { describe, expect } from 'vitest'
import {
  Query,
  count,
  createLiveQueryCollection,
  eq,
  materialize,
  compileQuery as publicCompileQuery,
  toArray,
} from '../../src/query/index.js'
import { BaseQueryBuilder, buildQuery } from '../../src/query/builder/index.js'
import { getQueryIR } from '../../src/query/builder/query-ir.js'
import { compileQuery } from '../../src/query/compiler/index.js'
import {
  CollectionRef,
  Func,
  PropRef,
  QueryRef,
  Value,
  collectCollectionSources,
} from '../../src/query/ir.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import { stripVirtualProps } from '../utils.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import type { Observation } from '../oracle-config.js'
import type { QueryIR } from '../../src/query/ir.js'

/**
 * A QueryRef is a relational boundary: DISTINCT and aggregate results are
 * formed before an outer join and WHERE. Renaming a no-select QueryRef keeps
 * its source bound. Source rows and selected objects remain user data even
 * when their fields resemble query IR or proxy markers. Selected arrays of
 * references evaluate to arrays of row values. The query API
 * and the live-query architecture's public surface law authorize these rules.
 *
 * The finite DISTINCT model uses ordinary array filtering, equality, and a Set.
 * The fixed public expectations do not inspect optimized IR or either value
 * classifier. The first driver checks the compiler's complete output bag after
 * one graph run, because a keyed public Collection can collapse duplicate
 * contributors and hide a lost DISTINCT. The other drivers use real live-query
 * Collections and check public rows at preload or query construction. An
 * excluded outer row makes WHERE observable in the first history. Fixed joined
 * filters expose pushdown across DISTINCT and nested aggregate boundaries.
 * A second driver removes duplicate support one row at a time, restores it,
 * then flips the outer predicate. The nested aggregate history compares the
 * complete public snapshot when each synchronous source write returns. The
 * joined findOne() histories check the initial, singleton, empty, restored,
 * and default-key candidate cuts. A materialized control checks the receiving
 * boundary. These bounded histories do not establish every join or schedule.
 */

type Person = { id: number; groupId: number; enabled: boolean }
type Tag = { id: number; groupId: number }

const people: Array<Person> = [
  { id: 1, groupId: 1, enabled: true },
  { id: 2, groupId: 2, enabled: true },
  { id: 3, groupId: 1, enabled: false },
]
const tags: Array<Tag> = [
  { id: 1, groupId: 1 },
  { id: 2, groupId: 1 },
  { id: 3, groupId: 1 },
  { id: 4, groupId: 2 },
  { id: 5, groupId: 2 },
  { id: 6, groupId: 2 },
  { id: 7, groupId: 2 },
]

type DistinctRow = { personId: number; groupId: number }

// DISTINCT forms the set of child group IDs before the outer join and WHERE.
// This model deliberately ignores compiler weights and public-key reduction.
function expectedDistinctRows(
  personRows: Iterable<Person>,
  tagRows: Iterable<Tag>,
): Array<DistinctRow> {
  const groups = new Set(Array.from(tagRows, (tag) => tag.groupId))
  return Array.from(personRows)
    .filter((person) => person.enabled && groups.has(person.groupId))
    .map((person) => ({ personId: person.id, groupId: person.groupId }))
    .sort((left, right) => left.personId - right.personId)
}

/**
 * The check for the DISTINCT history: after each source write, the public rows
 * of the live query must equal the model's rows for the same source Maps. The
 * Maps model source rows by ID, so a tag delete is legal only for a tag that
 * exists, even when another tag still supports the same group.
 */
function expectPublicSnapshotFollowsModel(
  live: { readonly toArray: Array<DistinctRow> },
  modelPeople: ReadonlyMap<number, Person>,
  modelTags: ReadonlyMap<number, Tag>,
  checkpoint: string,
): void {
  expect(
    live.toArray
      .map(stripVirtualProps)
      .sort((left, right) => left.personId - right.personId),
    checkpoint,
  ).toEqual(expectedDistinctRows(modelPeople.values(), modelTags.values()))
}

/**
 * The aggregate QueryRef is one row whose total counts every source item. The
 * joined person is published only when that total equals its ID.
 */
function expectedAggregateJoinRows(
  itemRows: ReadonlyMap<number, { id: number }>,
  personRows: ReadonlyMap<number, { id: number }>,
): Array<{ personId: number; total: number }> {
  const total = itemRows.size
  return Array.from(personRows.values())
    .filter((person) => person.id === total)
    .map((person) => ({ personId: person.id, total }))
}

/**
 * The joined bag of person-tag candidates, sorted by the declared person ID.
 * An ordered findOne publishes the first candidate, and a sticky singleton
 * would keep an earlier one.
 */
function expectedFindOneCandidates(
  personRows: ReadonlyMap<number, { id: number; groupId: number }>,
  tagRows: ReadonlyMap<number, { id: number; groupId: number }>,
): Array<{ personId: number; tagId: number }> {
  return Array.from(personRows.values())
    .flatMap((person) =>
      Array.from(tagRows.values())
        .filter((tag) => tag.groupId === person.groupId)
        .map((tag) => ({ personId: person.id, tagId: tag.id })),
    )
    .sort((left, right) => left.personId - right.personId)
}

// Each named history below runs real live-query Collections and compares the
// public snapshot with the models above, through
// `expectPublicSnapshotFollowsModel` or the history's own comparisons.
const subqueryAuthority = `The query API and the live-query architecture's public surface law, as stated at the start of this owner.`

describe('subquery boundaries preserve operators and user rows', () => {
  async function runDistinctOuterWhereHistory(): Promise<void> {
    const persons = createControlledCollection<Person>(
      'distinct-outer-persons',
      people,
    )
    const tagRows = createControlledCollection<Tag>('distinct-outer-tags', tags)
    const query = buildQuery((q) => {
      const distinctGroups = q
        .from({ tag: tagRows.collection })
        .select(({ tag }) => ({ groupId: tag.groupId }))
        .distinct()
      return q
        .from({ person: persons.collection })
        .innerJoin({ group: distinctGroups }, ({ person, group }) =>
          eq(person.groupId, group.groupId),
        )
        .where(({ person }) => eq(person.enabled, true))
        .select(({ person, group }) => ({
          personId: person.id,
          groupId: group.groupId,
        }))
    })

    try {
      const graph = new D2()
      const personInput = graph.newInput<[number, Person]>()
      const tagInput = graph.newInput<[number, Tag]>()
      const refs = collectCollectionSources(query)
      const personRef = refs.find(
        (ref) => ref.collection.id === persons.collection.id,
      )!
      const tagRef = refs.find(
        (ref) => ref.collection.id === tagRows.collection.id,
      )!
      const { pipeline } = compileQuery(
        query,
        {
          [personRef.sourceId]: personInput,
          [personRef.alias]: personInput,
          [tagRef.sourceId]: tagInput,
          [tagRef.alias]: tagInput,
        },
        {
          [persons.collection.id]: persons.collection,
          [tagRows.collection.id]: tagRows.collection,
        },
        {},
        {},
        new Set(),
        {},
        () => {},
      )
      const actual: Array<{ personId: number; groupId: number }> = []
      pipeline.pipe(
        output((message) => {
          for (const [[, [row]], weight] of message.getInner()) {
            expect(Number.isSafeInteger(weight) && weight > 0).toBe(true)
            for (let index = 0; index < weight; index++) {
              actual.push({ personId: row.personId, groupId: row.groupId })
            }
          }
        }),
      )
      graph.finalize()
      personInput.sendData(
        new MultiSet(people.map((row) => [[row.id, { ...row }], 1])),
      )
      tagInput.sendData(
        new MultiSet(tags.map((row) => [[row.id, { ...row }], 1])),
      )
      graph.run()

      const expected = expectedDistinctRows(people, tags)
      // Omitting DISTINCT gives person 1 three contributors. The bag
      // comparison below must reject that plausible wrong result.
      const withoutDistinct = people
        .filter((person) => person.enabled)
        .flatMap((person) =>
          tags
            .filter((tag) => tag.groupId === person.groupId)
            .map((tag) => ({ personId: person.id, groupId: tag.groupId })),
        )
      expect(withoutDistinct).not.toEqual(expected)
      expect(actual.sort((a, b) => a.personId - b.personId)).toEqual(expected)
    } finally {
      await persons.collection.cleanup()
      await tagRows.collection.cleanup()
    }
  }

  async function runJoinedDistinctWritesHistory(): Promise<void> {
    const persons = createControlledCollection<Person>(
      'distinct-history-persons',
      people,
    )
    const tagRows = createControlledCollection<Tag>(
      'distinct-history-tags',
      tags,
    )
    const live = createLiveQueryCollection({
      query: (q) => {
        const distinctGroups = q
          .from({ tag: tagRows.collection })
          .select(({ tag }) => ({ groupId: tag.groupId }))
          .distinct()
        return q
          .from({ person: persons.collection })
          .innerJoin({ group: distinctGroups }, ({ person, group }) =>
            eq(person.groupId, group.groupId),
          )
          .where(({ person }) => eq(person.enabled, true))
          .select(({ person, group }) => ({
            personId: person.id,
            groupId: group.groupId,
          }))
      },
      getKey: (row) => row.personId,
    })
    // These Maps model source Collection rows by ID, not D2 relation state.
    // Tag identity makes a later delete legal or illegal even when another
    // tag still supports the same group.
    const modelPeople = new Map(people.map((person) => [person.id, person]))
    const modelTags = new Map(tags.map((tag) => [tag.id, tag]))
    const checkPublicSnapshot = (checkpoint: string) =>
      expectPublicSnapshotFollowsModel(live, modelPeople, modelTags, checkpoint)

    await withHistoryCleanup(
      async () => {
        await live.preload()
        checkPublicSnapshot('after initial preload')

        // Removing one duplicate must leave its group in the DISTINCT result.
        for (const tag of tags.slice(0, 3)) {
          tagRows.write('delete', tag)
          modelTags.delete(tag.id)
          checkPublicSnapshot(`after deleting tag ${tag.id}`)
        }

        const replacement = { id: 8, groupId: 1 }
        tagRows.write('insert', replacement)
        modelTags.set(replacement.id, replacement)
        checkPublicSnapshot('after restoring group 1')

        const enabled = { ...people[2]!, enabled: true }
        persons.write('update', enabled)
        modelPeople.set(enabled.id, enabled)
        checkPublicSnapshot('after enabling person 3')

        const disabled = { ...people[0]!, enabled: false }
        persons.write('update', disabled)
        modelPeople.set(disabled.id, disabled)
        checkPublicSnapshot('after disabling person 1')
      },
      () => [
        () => live.cleanup(),
        () => persons.collection.cleanup(),
        () => tagRows.collection.cleanup(),
      ],
    )
  }

  async function runJoinedAggregateWritesHistory(): Promise<void> {
    const initialItems = [{ id: 1 }, { id: 2 }]
    const initialPeople = [{ id: 2 }]
    const source = createControlledCollection(
      'aggregate-history-items',
      initialItems,
    )
    const persons = createControlledCollection(
      'aggregate-history-people',
      initialPeople,
    )
    const live = createLiveQueryCollection({
      query: (q) => {
        const stats = q
          .from({ item: source.collection })
          .select(({ item }) => ({
            stats: { total: count(item.id) },
          }))
        return q
          .from({ person: persons.collection })
          .innerJoin({ result: stats }, ({ person, result }) =>
            eq(person.id, result.stats.total),
          )
          .where(({ result }) => eq(result.$key, 'single_group'))
          .select(({ person, result }) => ({
            personId: person.id,
            total: result.stats.total,
          }))
      },
      getKey: (row) => row.personId,
    })
    // A full count and ordinary equality decide the expected public rows.
    // The Maps retain legal source-row identity for later deletes.
    const modelItems = new Map(initialItems.map((row) => [row.id, row]))
    const modelPeople = new Map(initialPeople.map((row) => [row.id, row]))
    const checkPublicSnapshot = (checkpoint: string) => {
      const expected = expectedAggregateJoinRows(modelItems, modelPeople)
      oracleAssertion(`joined aggregate public rows: ${checkpoint}`, () =>
        expect(live.toArray.map(stripVirtualProps), checkpoint).toEqual(
          expected,
        ),
      )
    }

    await withHistoryCleanup(
      async () => {
        await live.preload()
        checkPublicSnapshot('after initial preload')

        const thirdItem = { id: 3 }
        source.write('insert', thirdItem)
        modelItems.set(thirdItem.id, thirdItem)
        // A stale aggregate of two would still publish person 2 here.
        expect(modelPeople.has(2)).toBe(true)
        checkPublicSnapshot('after aggregate grows past person 2')

        const thirdPerson = { id: 3 }
        persons.write('insert', thirdPerson)
        modelPeople.set(thirdPerson.id, thirdPerson)
        checkPublicSnapshot('after person 3 joins the new aggregate')

        source.write('delete', initialItems[0]!)
        modelItems.delete(initialItems[0]!.id)
        checkPublicSnapshot('after aggregate returns to two')

        source.write('delete', initialItems[1]!)
        modelItems.delete(initialItems[1]!.id)
        checkPublicSnapshot('after aggregate leaves both join keys')
      },
      () => [
        () => live.cleanup(),
        () => source.collection.cleanup(),
        () => persons.collection.cleanup(),
      ],
    )
  }

  // A flat aggregate is legal by the query builder and has the same one-row
  // count as the nested aggregate above. Check the exact public row when
  // source counts and matching people change.
  async function runFlatAggregateJoinHistory(): Promise<void> {
    const source = createControlledCollection('flat-aggregate-items', [
      { id: 1 },
      { id: 2 },
    ])
    const persons = createControlledCollection('flat-aggregate-people', [
      { id: 2 },
    ])
    const live = createLiveQueryCollection({
      query: (q) => {
        const stats = q
          .from({ item: source.collection })
          .select(({ item }) => ({ total: count(item.id) }))
        return q
          .from({ person: persons.collection })
          .innerJoin({ result: stats }, ({ person, result }) =>
            eq(person.id, result.total),
          )
          .where(({ result }) => eq(result.$key, 'single_group'))
          .select(({ person, result }) => ({
            personId: person.id,
            total: result.total,
          }))
      },
      getKey: (row) => row.personId,
    })

    const modelItems = new Map([
      [1, { id: 1 }],
      [2, { id: 2 }],
    ])
    const modelPeople = new Map([[2, { id: 2 }]])
    const checkPublicSnapshot = (checkpoint: string) => {
      const expected = expectedAggregateJoinRows(modelItems, modelPeople)
      expect(live.toArray.map(stripVirtualProps), checkpoint).toEqual(expected)
    }
    await withHistoryCleanup(
      async () => {
        await live.preload()
        checkPublicSnapshot('after initial preload')

        source.write('insert', { id: 3 })
        modelItems.set(3, { id: 3 })
        checkPublicSnapshot('after the aggregate grows')

        persons.write('insert', { id: 3 })
        modelPeople.set(3, { id: 3 })
        checkPublicSnapshot('after the new aggregate joins')

        source.write('delete', { id: 1 })
        modelItems.delete(1)
        checkPublicSnapshot('after the aggregate returns to two')
      },
      () => [
        () => live.cleanup(),
        () => source.collection.cleanup(),
        () => persons.collection.cleanup(),
      ],
    )
  }

  // The public builder documents findOne() as returning the first result.
  // The nested QueryRef must reduce the candidates before the outer join.
  async function runOrderedFindOneHistory(): Promise<void> {
    const initialPeople = [
      { id: 1, groupId: 1 },
      { id: 2, groupId: 2 },
    ]
    const initialTags = [
      { id: 10, groupId: 1 },
      { id: 20, groupId: 2 },
    ]
    const persons = createControlledCollection(
      'find-one-history-people',
      initialPeople,
    )
    const tagRows = createControlledCollection(
      'find-one-history-tags',
      initialTags,
    )
    const anchors = createControlledCollection('find-one-history-anchors', [
      { id: 1 },
      { id: 2 },
    ])
    const live = createLiveQueryCollection({
      query: (q) => {
        const firstJoined = q
          .from({ person: persons.collection })
          .innerJoin({ tag: tagRows.collection }, ({ person, tag }) =>
            eq(person.groupId, tag.groupId),
          )
          .orderBy(({ person }) => person.id, 'asc')
          .select(({ person, tag }) => ({
            personId: person.id,
            tagId: tag.id,
          }))
          .findOne()
        return q
          .from({ anchor: anchors.collection })
          .innerJoin({ first: firstJoined }, ({ anchor, first }) =>
            eq(anchor.id, first.personId),
          )
          .select(({ anchor, first }) => ({
            anchorId: anchor.id,
            tagId: first.tagId,
          }))
      },
      getKey: (row) => row.anchorId,
    })
    const modelPeople = new Map(initialPeople.map((row) => [row.id, row]))
    const modelTags = new Map(initialTags.map((row) => [row.id, row]))
    const snapshots: Array<{
      checkpoint: string
      actual: Array<{ anchorId: number; tagId: number }>
      expected: Array<{ anchorId: number; tagId: number }>
    }> = []
    const recordPublicSnapshot = (checkpoint: string) => {
      // Enumerate the joined bag, sort by the declared person ID, then take
      // one row. This reference does not use the compiler's singleton state.
      const first = expectedFindOneCandidates(modelPeople, modelTags)[0]
      const expected = first
        ? [{ anchorId: first.personId, tagId: first.tagId }]
        : []
      snapshots.push({
        checkpoint,
        actual: live.toArray.map(stripVirtualProps),
        expected,
      })
    }

    await withHistoryCleanup(
      async () => {
        await live.preload()
        recordPublicSnapshot('after initial preload')

        tagRows.write('delete', initialTags[0]!)
        modelTags.delete(initialTags[0]!.id)
        // A sticky singleton would still return person 1; the next legal
        // candidate must become the public row at this checkpoint.
        recordPublicSnapshot('after the first joined candidate disappears')

        tagRows.write('delete', initialTags[1]!)
        modelTags.delete(initialTags[1]!.id)
        recordPublicSnapshot('after all joined candidates disappear')

        const restored = { id: 11, groupId: 1 }
        tagRows.write('insert', restored)
        modelTags.set(restored.id, restored)
        recordPublicSnapshot('after the first candidate returns')

        const moved = { ...initialPeople[0]!, groupId: 2 }
        persons.write('update', moved)
        modelPeople.set(moved.id, moved)
        recordPublicSnapshot('after the first candidate changes join key')
      },
      () => [
        () => live.cleanup(),
        () => persons.collection.cleanup(),
        () => tagRows.collection.cleanup(),
        () => anchors.collection.cleanup(),
      ],
    )
    expect(snapshots).toHaveLength(5)
    for (const { checkpoint, actual, expected } of snapshots) {
      expect(actual, checkpoint).toEqual(expected)
    }
  }

  async function runMaterializedFindOneHistory(): Promise<void> {
    const initialPeople = [
      { id: 1, groupId: 1, scope: 1 },
      { id: 2, groupId: 2, scope: 1 },
    ]
    const initialTags = [
      { id: 10, groupId: 1 },
      { id: 20, groupId: 2 },
    ]
    const persons = createControlledCollection(
      'materialized-find-one-people',
      initialPeople,
    )
    const tagRows = createControlledCollection(
      'materialized-find-one-tags',
      initialTags,
    )
    const anchors = createControlledCollection('materialized-find-one-anchor', [
      { id: 1 },
    ])
    const live = createLiveQueryCollection({
      query: (q) =>
        q.from({ anchor: anchors.collection }).select(({ anchor }) => ({
          anchorId: anchor.id,
          first: materialize(
            q
              .from({ person: persons.collection })
              .where(({ person }) => eq(person.scope, anchor.id))
              .innerJoin({ tag: tagRows.collection }, ({ person, tag }) =>
                eq(person.groupId, tag.groupId),
              )
              .orderBy(({ person }) => person.id, 'asc')
              .select(({ person, tag }) => ({
                personId: person.id,
                tagId: tag.id,
              }))
              .findOne(),
          ),
        })),
      getKey: (row) => row.anchorId,
    })
    const modelPeople = new Map(initialPeople.map((row) => [row.id, row]))
    const modelTags = new Map(initialTags.map((row) => [row.id, row]))
    const checkPublicSnapshot = (checkpoint: string) => {
      const first = expectedFindOneCandidates(modelPeople, modelTags)[0]
      const actual = live.toArray.map((row) => ({
        anchorId: row.anchorId,
        first: row.first && {
          personId: row.first.personId,
          tagId: row.first.tagId,
        },
      }))
      expect(actual, checkpoint).toEqual([{ anchorId: 1, first }])
    }

    await withHistoryCleanup(
      async () => {
        await live.preload()
        checkPublicSnapshot('after initial preload')

        tagRows.write('delete', initialTags[0]!)
        modelTags.delete(initialTags[0]!.id)
        checkPublicSnapshot('after the first joined candidate disappears')

        tagRows.write('delete', initialTags[1]!)
        modelTags.delete(initialTags[1]!.id)
        checkPublicSnapshot('after all joined candidates disappear')

        const restored = { id: 11, groupId: 1 }
        tagRows.write('insert', restored)
        modelTags.set(restored.id, restored)
        checkPublicSnapshot('after a joined candidate returns')
      },
      () => [
        () => live.cleanup(),
        () => persons.collection.cleanup(),
        () => tagRows.collection.cleanup(),
        () => anchors.collection.cleanup(),
      ],
    )
  }

  oracleProperty({
    id: `subquery-user-value.distinct-outer-where`,
    law: {
      statement: `A DISTINCT QueryRef result is formed before the outer join and WHERE.`,
      authority: subqueryAuthority,
      limits: `One excluded outer row at preload.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: [
      `joins the distinct subquery result before applying the outer WHERE`,
    ],
    label: (history) => history,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`subquery user values`, plan, observe, () =>
        runDistinctOuterWhereHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `subquery-user-value.joined-distinct-writes`,
    law: {
      statement: `A joined DISTINCT QueryRef result is recomputed from source rows after each source write.`,
      authority: subqueryAuthority,
      limits: `One history that removes and restores duplicate support, then flips the outer predicate.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: [`recomputes a joined DISTINCT result after source writes`],
    label: (history) => history,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`subquery user values`, plan, observe, () =>
        runJoinedDistinctWritesHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `subquery-user-value.joined-aggregate-writes`,
    law: {
      statement: `A joined aggregate QueryRef is recomputed from source rows after each source write.`,
      authority: subqueryAuthority,
      limits: `One nested aggregate history, compared at each synchronous source write.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: [`recomputes a joined aggregate QueryRef after source writes`],
    label: (history) => history,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`subquery user values`, plan, observe, () =>
        runJoinedAggregateWritesHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `subquery-user-value.flat-aggregate-join`,
    law: {
      statement: `A flat aggregate QueryRef join publishes the model rows through source writes.`,
      authority: subqueryAuthority,
      limits: `One flat aggregate join history.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: [
      `publishes a flat aggregate QueryRef join through source writes`,
    ],
    label: (history) => history,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`subquery user values`, plan, observe, () =>
        runFlatAggregateJoinHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `subquery-user-value.ordered-find-one`,
    law: {
      statement: `A joined findOne QueryRef publishes one ordered candidate row through source writes.`,
      authority: subqueryAuthority,
      limits: `One joined findOne history across the initial, singleton, empty, restored, and default-key candidate cuts.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: [
      `publishes one ordered joined findOne QueryRef row through source writes`,
    ],
    label: (history) => history,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`subquery user values`, plan, observe, () =>
        runOrderedFindOneHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `subquery-user-value.materialized-find-one`,
    law: {
      statement: `A materialized joined findOne value follows the model candidate after source writes.`,
      authority: subqueryAuthority,
      limits: `One materialized control at the receiving boundary.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: [`materializes one joined findOne value after source writes`],
    label: (history) => history,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`subquery user values`, plan, observe, () =>
        runMaterializedFindOneHistory(),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * A constant expression returns its authored payload. Reading a source field
 * returns that field's value. Once either has produced data, a QueryRef transports
 * that result; FROM, JOIN and a parent field do not interpret the data as another
 * expression. The Value constant rule and the architecture's public-surface and
 * reference-identity laws authorize this judgment, including explicit expression
 * instances carried as literal or source-field data.
 *
 * The grammar constructs that payload before compilation. Expression-data cases
 * contain one to four Value instances as ordinary payload objects; their depth is
 * a data field path for the join, not an expected compiler unwrap count. Opaque
 * instances and IR-shaped plain records are neighboring controls. The same model
 * checks exported scalar/field results, plain FROM transport, JOIN projection and
 * real public field/spread projections after insert, update, removal and reentry.
 * Source spreads also carry a non-enumerable own field. Its omission follows
 * JavaScript spread semantics and distinguishes copying every own property.
 */
const literalDataForms = [
  `literal expression data`,
  `source-field expression data`,
  `opaque instance`,
  `IR-shaped record`,
] as const
const literalDataReceivers = [
  `exported scalar`,
  `exported FROM`,
  `exported JOIN field`,
  `exported field`,
  `public field`,
  `exported source spread`,
  `public source spread`,
  `exported nested spread`,
  `public nested spread`,
] as const
type LiteralDataHistory = {
  form: (typeof literalDataForms)[number]
  receiver: (typeof literalDataReceivers)[number]
  depth: number
  id: number
  value: number
}
const literalDataState = ({
  form,
  receiver,
  depth,
}: Pick<LiteralDataHistory, `form` | `receiver` | `depth`>) =>
  `${receiver}/${form}/${depth}`
const literalDataShapes = literalDataForms.flatMap((form) =>
  literalDataReceivers.flatMap((receiver) =>
    (form === `literal expression data` && receiver.endsWith(`spread`)
      ? []
      : form.endsWith(`expression data`)
        ? [1, 2, 3, 4]
        : [1]
    ).map((depth) => ({
      form,
      receiver,
      depth,
    })),
  ),
)
const literalDataConstructions = literalDataShapes.flatMap((shape) =>
  Array.from({ length: 5 }, (_, index) => ({
    shape,
    name: `${literalDataState(shape)}/${index}`,
  })),
)
const requiredLiteralDataState = new WeakMap<LiteralDataHistory, string>()
const literalDataLaw = `Constant expressions and source fields preserve their exact data payload through QueryRef transport and selected fields, without interpreting an expression instance carried as data. Source spreads copy own enumerable data only.`
class OpaqueLiteralData {
  constructor(
    readonly id: number,
    readonly value: number,
  ) {}
}

oracleProperty({
  id: `subquery-user-value.literal-transparency`,
  law: {
    statement: literalDataLaw,
    authority: `The Value constant expression contract in src/query/compiler/evaluators.ts, the public scalar SELECT API in builder/index.ts, and Live-query ARCHITECTURE.md's public surface and exact runtime reference identity laws. QueryRef is the relational boundary described by this oracle owner.`,
    limits: `One eager source row, a constant or one payload field, zero or one QueryRef boundary, one equijoin and one scalar or record projection. One to four explicit Value data objects, opaque class instances and IR-shaped plain records. Exported compiler drains and public field/spread projection Collections are checked at four settled source-write cuts; no includes, provider, framework or arbitrary callback schedule claim.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/joins.ts#processSource`,
    `src/query/compiler/select.ts#processSelect`,
    `src/query/compiler/select.ts#destinationOp`,
    `src/query/compiler/select.ts#mergeSourceFields`,
  ],
  histories: {
    arbitrary: fc
      .record({
        form: fc.constantFrom(...literalDataForms),
        receiver: fc.constantFrom(...literalDataReceivers),
        depth: fc.integer({ min: 1, max: 4 }),
        id: fc.integer({ min: 1, max: 100 }),
        value: fc.integer({ min: -100, max: 100 }),
      })
      .map(
        (history): LiteralDataHistory => ({
          ...history,
          receiver:
            history.form === `literal expression data` &&
            history.receiver.endsWith(`spread`)
              ? `exported scalar`
              : history.receiver,
          depth: history.form.endsWith(`expression data`) ? history.depth : 1,
        }),
        (history) => history as LiteralDataHistory,
      ),
    runs: 12,
    fixedSeeds: [2326],
    fixed: [
      {
        name: `a source-field expression object remains data through FROM`,
        history: {
          form: `source-field expression data`,
          receiver: `exported FROM`,
          depth: 1,
          id: 1,
          value: 2,
        },
      },
    ],
    states: literalDataShapes.map(literalDataState),
    constructed: literalDataConstructions.map(({ shape, name }) => ({
      name,
      enters: [literalDataState(shape)],
      build(sample: LiteralDataHistory) {
        const history = { ...sample, ...shape }
        requiredLiteralDataState.set(history, literalDataState(shape))
        return history
      },
    })),
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredLiteralDataState.get(history),
  }),
  // The payload identity is supplied by the history, never by a compiler
  // classification. A source-field update changes its authored payload object;
  // a constant keeps its original payload while source membership changes.
  model: () =>
    [1, 1, 0, 1].map((support) =>
      support === 0 ? [] : [{ matches: true, count: support }],
    ),
  async driver(history, observe) {
    const authoredPayload = (value: number): unknown => {
      let result: unknown =
        history.form === `IR-shaped record`
          ? { id: history.id, type: `val`, value }
          : new OpaqueLiteralData(history.id, value)
      if (history.form.endsWith(`expression data`))
        for (let index = 0; index < history.depth; index++)
          result = new Value(result)
      return result
    }
    const payload = authoredPayload(history.value)
    let expectedPayload = payload
    const literal = new Value(payload)
    type SpreadData = { id: number; payload: unknown; hiddenPayload?: unknown }
    const spreadData = (selected: unknown): SpreadData =>
      Object.defineProperty(
        { id: history.id, payload: selected },
        `hiddenPayload`,
        { value: selected, enumerable: false },
      )
    type LiteralSourceRow = {
      id: number
      version: number
      payload: unknown
      spread: SpreadData
    }
    const first: LiteralSourceRow = {
      id: history.id,
      version: 0,
      payload,
      spread: spreadData(payload),
    }
    const replacementPayload = authoredPayload(history.value + 1)
    const second = {
      ...first,
      version: 1,
      payload: replacementPayload,
      spread: spreadData(replacementPayload),
    }
    const source = createControlledCollection(`literal-data`, [first])
    const child = new Query()
      .from({ row: source.collection })
      .select(({ row }) =>
        history.form === `source-field expression data` ? row.payload : literal,
      )
    const spread = new Query()
      .from({ row: source.collection })
      .select(({ row }) => row)
    const nestedSpread = new Query()
      .from({ row: source.collection })
      .select(({ row }) => ({ ...row.spread }))
    const field = new Query()
      .from({ row: source.collection })
      .select(({ row }) => ({
        id: row.id,
        selected:
          history.form === `source-field expression data`
            ? row.payload
            : literal,
      }))
    let live:
      | {
          preload: () => Promise<void>
          cleanup: () => Promise<void>
          readonly toArray: ReadonlyArray<{
            selected?: unknown
            payload?: unknown
          }>
        }
      | undefined
    await withHistoryCleanup(
      async () => {
        // Keep support by actual payload identity. Collapsing all wrong values
        // into one false bin could cancel +wrongA against -wrongB.
        const counts = [new Map<unknown, number>(), new Map<unknown, number>()]
        const readCounts = () =>
          counts
            .flatMap((partition, hidden) =>
              [...partition]
                .filter(([, support]) => support !== 0)
                .map(([actual, support]) => ({
                  matches: hidden === 0 && Object.is(actual, expectedPayload),
                  count: support,
                })),
            )
            .sort(
              (left, right) =>
                Number(left.matches) - Number(right.matches) ||
                left.count - right.count,
            )
        let apply: (
          before: LiteralSourceRow | undefined,
          after: LiteralSourceRow | undefined,
        ) => void = () => {}
        try {
          if (history.receiver.startsWith(`public`)) {
            live = history.receiver.endsWith(`spread`)
              ? history.receiver.includes(`nested`)
                ? createLiveQueryCollection({ query: nestedSpread })
                : createLiveQueryCollection({ query: spread })
              : createLiveQueryCollection({ query: field })
            await live.preload()
          } else {
            const graph = new D2()
            const input = graph.newInput<[number, LiteralSourceRow]>()
            const childIR = getQueryIR(child)
            let query: QueryIR = childIR
            if (history.receiver === `exported FROM`)
              query = { from: new QueryRef(childIR, `wrapped`) }
            else if (history.receiver === `exported field`)
              query = getQueryIR(field)
            else if (history.receiver === `exported source spread`)
              query = getQueryIR(spread)
            else if (history.receiver === `exported nested spread`)
              query = getQueryIR(nestedSpread)
            else if (history.receiver === `exported JOIN field`) {
              const path = [
                `joined`,
                ...(history.form.endsWith(`expression data`)
                  ? Array.from({ length: history.depth }, () => `value`)
                  : []),
                `id`,
              ]
              query = {
                from: new CollectionRef(source.collection, `anchor`),
                join: [
                  {
                    type: `inner`,
                    from: new QueryRef(childIR, `joined`),
                    on: new Func(`eq`, [
                      new PropRef([`anchor`, `id`]),
                      new PropRef(path),
                    ]),
                  },
                ],
                select: { selected: new PropRef([`joined`]) },
              }
            }
            const inputs = Object.fromEntries(
              collectCollectionSources(query).map((ref) => [
                ref.sourceId,
                input,
              ]),
            )
            const compiled = compileQuery(
              query,
              inputs,
              { [source.collection.id]: source.collection },
              {},
              {},
              new Set(),
              {},
              () => {},
            )
            compiled.pipeline.pipe(
              output((message) => {
                for (const [[, [row]], weight] of message.getInner()) {
                  const actual = history.receiver.endsWith(`field`)
                    ? (row as { selected: unknown }).selected
                    : history.receiver.endsWith(`spread`)
                      ? (row as { payload: unknown }).payload
                      : row
                  const partition =
                    counts[
                      history.receiver.endsWith(`spread`) &&
                      Object.hasOwn(row as object, `hiddenPayload`)
                        ? 1
                        : 0
                    ]!
                  partition.set(actual, (partition.get(actual) ?? 0) + weight)
                }
              }),
            )
            graph.finalize()
            apply = (before, after) => {
              const changes: Array<[[number, LiteralSourceRow], number]> = []
              if (before) changes.push([[before.id, before], -1])
              if (after) changes.push([[after.id, after], 1])
              input.sendData(new MultiSet(changes))
              graph.run()
            }
            apply(undefined, first)
          }
          const record = () =>
            observe(
              `payload`,
              live
                ? live.toArray.length === 0
                  ? []
                  : [
                      {
                        matches: live.toArray.every(
                          (row) =>
                            !(
                              history.receiver.endsWith(`spread`) &&
                              Object.hasOwn(row, `hiddenPayload`)
                            ) &&
                            Object.is(
                              history.receiver.endsWith(`spread`)
                                ? row.payload
                                : row.selected,
                              expectedPayload,
                            ),
                        ),
                        count: live.toArray.length,
                      },
                    ]
                : readCounts(),
            )
          record()
          for (const [before, after] of [
            [first, second],
            [second, undefined],
            [undefined, first],
          ] as const) {
            if (
              history.form === `source-field expression data` ||
              history.receiver.endsWith(`spread`)
            )
              expectedPayload = after?.payload
            if (after) source.write(before ? `update` : `insert`, after)
            else source.write(`delete`, before)
            if (!live) apply(before, after)
            record()
          }
          observe(`reach`, literalDataState(history))
        } catch (error) {
          observe(
            `failure`,
            error instanceof Error
              ? { name: error.name, message: error.message }
              : String(error),
          )
        }
      },
      () => [() => live?.cleanup(), () => source.collection.cleanup()],
    )
  },
  check(history, trace, expected) {
    const actual = trace
      .filter(({ checkpoint }) => checkpoint === `payload`)
      .map(({ value }) => value)
    const failure = trace.find(({ checkpoint }) => checkpoint === `failure`)
    if (failure || JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `data payload`,
        `A literal or source-field result was reinterpreted or changed across its receiving boundary.`,
        literalDataLaw,
        {
          expected: { payload: expected, failure: undefined },
          actual: { payload: actual, failure: failure?.value },
        },
      )
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` &&
        value === (history.requiredState ?? literalDataState(history)),
    )
      ? pass
      : violation(
          `receiving path`,
          `The generated payload did not reach its declared receiver.`,
          literalDataLaw,
        )
  },
  calibrations: [
    ...literalDataConstructions.map(({ name }) => ({
      name: `${name}: rejects missing receiver reach`,
      law: literalDataLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects an equal-shaped copied payload`,
      law: literalDataLaw,
      history: { constructed: `public field/opaque instance/1/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `payload` &&
          Array.isArray(entry.value) &&
          entry.value.length > 0
            ? { ...entry, value: [{ matches: false, count: 1 }] }
            : entry,
        ),
    },
    {
      name: `rejects distinct wrong payloads with opposite support`,
      law: literalDataLaw,
      history: { constructed: `exported scalar/opaque instance/1/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `payload` &&
          Array.isArray(entry.value) &&
          entry.value.length === 0
            ? {
                ...entry,
                value: [
                  { matches: false, count: -1 },
                  { matches: false, count: 1 },
                ],
              }
            : entry,
        ),
    },
  ],
})

// The public compiler's established routed signature filters by the
// supplied parent keys. The independent row-list model also covers the
// ordinary call, where there is no parent route restriction.
const parentKeyHistories = [undefined, [], [1], [2], [1, 2]].flatMap((keys) =>
  (['public', 'internal complete', 'internal missing'] as const).map(
    (entry) => ({ keys, entry }),
  ),
)
const routedRows = [
  { id: 1, groupId: 2 },
  { id: 2, groupId: 1 },
  { id: 3, groupId: 2 },
]
oracleProperty({
  id: 'subquery.public-parent-routing',
  law: {
    statement:
      'Public and capability-complete compilation route children to active parent keys; internal compilation with a parent stream but no routing capability fails before graph execution.',
    authority:
      'The public compileQuery signature, architecture route-context transport, and AGENTS.md fail-fast rule for contradictory collaborator signals.',
    limits:
      'A direct child source and finite numeric keys, public capability installation, and complete or contradictory internal calls before graph execution.',
  },
  histories: {
    enumerated: parentKeyHistories,
    states: [
      'public ordinary',
      'public routed',
      'internal complete ordinary',
      'internal complete routed',
      'internal missing ordinary',
      'internal missing routed',
    ],
  },
  owns: ['src/query/compiler/index.ts#compileQuery'],
  model: ({ keys, entry }) => ({
    error: keys !== undefined && entry === 'internal missing',
    rows:
      keys !== undefined && entry === 'internal missing'
        ? []
        : routedRows
            .filter((row) => !keys || keys.includes(row.groupId))
            .map(({ id }) => id),
  }),
  async driver({ keys, entry }, observe) {
    const source = createControlledCollection(
      'public-parent-routing',
      routedRows,
    ).collection
    try {
      const query = buildQuery((q) =>
        q.from({ child: source }).select(({ child }) => ({ id: child.id })),
      )
      const graph = new D2()
      const input = graph.newInput<[number, (typeof routedRows)[number]]>()
      const parent = graph.newInput<[number, Record<string, unknown>]>()
      const ref = collectCollectionSources(query)[0]!
      const ids: Array<number> = []
      observe('reach', `${entry} ${keys ? 'routed' : 'ordinary'}`)
      const { includesRuntime } =
        await import('../../src/query/live/includes-runtime.js')
      let result: ReturnType<typeof compileQuery>
      try {
        result = (entry === 'public' ? publicCompileQuery : compileQuery)(
          query,
          { [ref.sourceId]: input, [ref.alias]: input },
          { [source.id]: source },
          {},
          {},
          new Set(),
          {},
          () => {},
          undefined,
          undefined,
          keys ? parent : undefined,
          keys ? new PropRef(['child', 'groupId']) : undefined,
          false,
          entry === 'internal complete' ? includesRuntime : undefined,
        )
      } catch {
        observe('rows', { error: true, rows: [] })
        return
      }
      result.pipeline.pipe(
        output((message) => {
          for (const [[, [row]], weight] of message.getInner())
            for (let i = 0; i < weight; i++) ids.push(row.id)
        }),
      )
      graph.finalize()
      input.sendData(new MultiSet(routedRows.map((row) => [[row.id, row], 1])))
      if (keys) parent.sendData(new MultiSet(keys.map((key) => [[key, {}], 1])))
      graph.run()
      observe('rows', { error: false, rows: ids.sort() })
    } finally {
      await source.cleanup()
    }
  },
  check(_history, trace, expected) {
    return (
      differs(
        'rows',
        'public parent routing',
        trace.find(({ checkpoint }) => checkpoint === 'rows')?.value,
        expected,
      ) ?? pass
    )
  },
})

// A QueryRef which projects a real include can also project an ordinary
// object whose type and path happen to resemble a reference. Their authorship
// distinguishes them. Moving the parent row's property names is immaterial.
const projectedPayloadHistories = (['from', 'joined'] as const).flatMap(
  (boundary) => [false, true].map((hasPath) => ({ boundary, hasPath })),
)
oracleProperty({
  id: 'subquery.include-payload-projection',
  law: {
    statement:
      'A plain record projected beside a real inline include remains user data even when it resembles a reference.',
    authority:
      'Live-query materialization architecture, Route-context transport and the public value boundary.',
    limits:
      'One inline include, hand-built projection, direct and joined QueryRef placement.',
  },
  histories: {
    enumerated: projectedPayloadHistories,
    states: ['from', 'joined'],
  },
  owns: ['src/query/compiler/includes-compiler.ts'],
  model: ({ hasPath }) => [
    {
      id: 1,
      kids: [{ id: 2 }],
      payload: {
        type: 'ref',
        ...(hasPath && { path: { 0: 'parent', 1: 'kids', length: 2 } }),
      },
    },
  ],
  async driver({ boundary, hasPath }, observe) {
    const parents = createControlledCollection('payload-parent', [{ id: 1 }])
    const children = createControlledCollection('payload-child', [
      { id: 2, parentId: 1 },
    ])
    const anchor = createControlledCollection('payload-anchor', [{ id: 1 }])
    let cleanupLive: (() => Promise<void>) | undefined
    try {
      observe('reach', boundary)
      const live = createLiveQueryCollection((q) => {
        const inner = q.from({ p: parents.collection }).select(({ p }) => ({
          id: p.id,
          kids: toArray(
            q
              .from({ c: children.collection })
              .where(({ c }) => eq(c.parentId, p.id))
              .select(({ c }) => ({ id: c.id })),
          ),
        }))
        const selected =
          boundary === 'from'
            ? q
                .from({ parent: inner })
                .select(({ parent }) => ({ id: parent.id, kids: parent.kids }))
            : q
                .from({ anchor: anchor.collection })
                .innerJoin({ parent: inner }, ({ anchor: row, parent }) =>
                  eq(row.id, parent.id),
                )
                .select(({ parent }) => ({ id: parent.id, kids: parent.kids }))
        const ir = getQueryIR(selected)
        return new BaseQueryBuilder({
          ...ir,
          select: {
            ...ir.select,
            payload: {
              type: 'ref',
              ...(hasPath && { path: { 0: 'parent', 1: 'kids', length: 2 } }),
            } as unknown as PropRef,
          },
        }) as typeof selected
      })
      cleanupLive = () => live.cleanup()
      await live.preload()
      observe('rows', live.toArray.map(stripVirtualProps))
    } catch (error) {
      observe('rows', String(error))
    } finally {
      await cleanupLive?.()
      await Promise.all([
        parents.collection.cleanup(),
        children.collection.cleanup(),
        anchor.collection.cleanup(),
      ])
    }
  },
  check(_history, trace, expected) {
    return (
      differs(
        'rows',
        'include projection keeps user data',
        trace.find(({ checkpoint }) => checkpoint === 'rows')?.value,
        expected,
      ) ?? pass
    )
  },
})
