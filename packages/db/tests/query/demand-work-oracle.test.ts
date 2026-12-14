/**
 * # Deterministic work-counter oracles for join demand and ordered snapshots
 *
 * These oracles harden two scaling laws discovered by the multi-spectrum PBB
 * sweep into deterministic, zero-jitter work-counter checks:
 *
 * 1. **Eager join-demand delta proportionality (`demand-work.eager-join-delta`):**
 *    On an eager left join with `N` active rows, a batch that mutates `k`
 *    issues' join keys must not re-request all `N` demanded keys from the
 *    joined collection; `currentStateAsChanges` work on the joined collection
 *    stays bounded by `O(k)` (and `0` on non-key updates), while the live
 *    query output matches an independent Map-join reference model.
 * 2. **Selective non-`orderBy` equality/`inArray` ordered snapshot
 *    (`demand-work.selective-ordered-snapshot`):** When `currentStateAsChanges`
 *    receives an `orderBy` + `limit` alongside a selective `inArray` or `eq`
 *    predicate on a different indexed field (`matching <= N / 8`), it returns
 *    the exact sorted rows predicted by an independent array-sort model while
 *    reading far fewer than `N` rows from `collection.get`.
 */
import { describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  createLiveQueryCollection,
  eq,
} from '../../src/query/index.js'
import { Func, PropRef, Value } from '../../src/query/ir.js'
import { oracleProperty } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import type { Verdict } from '../oracle-config.js'

type IssueRow = {
  id: number
  authorId: number
  createdAt: number
  title: string
}

type UserRow = {
  id: number
  name: string
}

type JoinWorkStep =
  | { kind: `keyUpdate`; index: number; nextAuthorOffset: number }
  | { kind: `nonKeyUpdate`; index: number }

const joinWorkStepArb: fc.Arbitrary<JoinWorkStep> = fc.oneof(
  fc.record({
    kind: fc.constant(`keyUpdate` as const),
    index: fc.integer({ min: 0, max: 79 }),
    nextAuthorOffset: fc.integer({ min: 1, max: 20 }),
  }),
  fc.record({
    kind: fc.constant(`nonKeyUpdate` as const),
    index: fc.integer({ min: 0, max: 79 }),
  }),
)

function makeEagerManualCollection<T extends object>(
  id: string,
  getKey: (row: T) => number,
) {
  let begin!: () => void
  let write!: (msg: { type: `insert` | `update` | `delete`; value: T }) => void
  let commit!: () => void
  let markReady!: () => void
  const utils = {
    begin: () => begin(),
    write: (msg: { type: `insert` | `update` | `delete`; value: T }) =>
      write(msg),
    commit: () => commit(),
    markReady: () => markReady(),
  }
  return createCollection<T, number, typeof utils>({
    id,
    getKey,
    utils,
    startSync: true,
    autoIndex: `off`,
    defaultIndexType: BTreeIndex,
    sync: {
      rowUpdateMode: `full`,
      sync: (methods) => {
        begin = methods.begin
        write = methods.write
        commit = methods.commit
        markReady = methods.markReady
        return () => {}
      },
    },
  })
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

async function runEagerJoinDeltaHistory(
  rowCount: number,
  steps: ReadonlyArray<JoinWorkStep>,
  reach: (state: string) => void,
): Promise<void> {
  const issues = makeEagerManualCollection<IssueRow>(
    `work-issues-${rowCount}`,
    (r) => r.id,
  )
  const users = makeEagerManualCollection<UserRow>(
    `work-users-${rowCount}`,
    (r) => r.id,
  )
  issues.createIndex((r) => r.createdAt)
  users.createIndex((r) => r.id)

  const issueModel = new Map<number, IssueRow>()
  const userModel = new Map<number, UserRow>()
  const userCount = rowCount + 30
  for (let i = 1; i <= userCount; i++) {
    userModel.set(i, { id: i, name: `U${i}` })
  }
  for (let i = 1; i <= rowCount; i++) {
    issueModel.set(i, {
      id: i,
      authorId: i,
      createdAt: i,
      title: `I${i}`,
    })
  }

  const query = createLiveQueryCollection((q) =>
    q
      .from({ issue: issues })
      .leftJoin({ author: users }, ({ issue, author }) =>
        eq(issue.authorId, author.id),
      )
      .orderBy(({ issue }) => issue.createdAt, `desc`)
      .limit(10)
      .select(({ issue, author }) => ({
        id: issue.id,
        title: issue.title,
        authorName: (author as UserRow | undefined)?.name ?? null,
      })),
  )

  const preload = query.preload()
  users.utils.begin()
  for (const row of userModel.values())
    users.utils.write({ type: `insert`, value: row })
  users.utils.commit()
  users.utils.markReady()

  issues.utils.begin()
  for (const row of issueModel.values())
    issues.utils.write({ type: `insert`, value: row })
  issues.utils.commit()
  issues.utils.markReady()
  await preload
  await flushMicrotasks()

  let snapshotCalls = 0
  let snapshotRowsReturned = 0
  const origSnapshot = users.currentStateAsChanges.bind(users)
  users.currentStateAsChanges = (opts) => {
    snapshotCalls++
    const res = origSnapshot(opts)
    snapshotRowsReturned += res?.length ?? 0
    return res
  }

  try {
    let tick = 0
    for (const step of steps) {
      const id = (step.index % rowCount) + 1
      const current = issueModel.get(id)!
      snapshotCalls = 0
      snapshotRowsReturned = 0

      if (step.kind === `keyUpdate`) {
        const nextAuthorId = ((current.authorId + step.nextAuthorOffset - 1) % userCount) + 1
        const next: IssueRow = {
          ...current,
          authorId: nextAuthorId,
          title: `I${id}-k${++tick}`,
        }
        issueModel.set(id, next)
        issues.utils.begin()
        issues.utils.write({ type: `update`, value: next })
        issues.utils.commit()
        await flushMicrotasks()
        reach(`eager join keyUpdate`)
        oracleAssertion(`eager-join.keyUpdate-work`, () => {
          expect(snapshotRowsReturned).toBeLessThanOrEqual(2)
        })
      } else {
        const next: IssueRow = {
          ...current,
          title: `I${id}-n${++tick}`,
        }
        issueModel.set(id, next)
        issues.utils.begin()
        issues.utils.write({ type: `update`, value: next })
        issues.utils.commit()
        await flushMicrotasks()
        reach(`eager join nonKeyUpdate`)
        oracleAssertion(`eager-join.nonKeyUpdate-work`, () => {
          expect(snapshotCalls).toBe(0)
        })
      }

      const expected = [...issueModel.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 10)
        .map((issue) => ({
          id: issue.id,
          title: issue.title,
          authorName: userModel.get(issue.authorId)?.name ?? null,
        }))
      oracleAssertion(`eager-join.output`, () => {
        expect(
          query.toArray.map((row) => ({
            id: row.id,
            title: row.title,
            authorName: row.authorName,
          })),
        ).toEqual(expected)
      })
    }
  } finally {
    await Promise.all([query.cleanup(), issues.cleanup(), users.cleanup()])
  }
}

async function runSelectiveOrderedSnapshotHistory(
  rowCount: number,
  targetAuthors: ReadonlyArray<number>,
  limit: number,
  reach: (state: string) => void,
): Promise<void> {
  const issues = makeEagerManualCollection<IssueRow>(
    `sel-issues-${rowCount}`,
    (r) => r.id,
  )
  issues.createIndex((r) => r.authorId)
  issues.createIndex((r) => r.createdAt)

  const rows: Array<IssueRow> = Array.from({ length: rowCount }, (_, i) => ({
    id: i + 1,
    authorId: i + 1,
    createdAt: ((i * 37) % rowCount) + 1,
    title: `I${i + 1}`,
  }))
  issues.utils.begin()
  for (const row of rows) issues.utils.write({ type: `insert`, value: row })
  issues.utils.commit()
  issues.utils.markReady()

  let getReads = 0
  const origGet = issues.get.bind(issues)
  issues.get = (key) => {
    getReads++
    return origGet(key)
  }

  try {
    const where = new Func(`in`, [
      new PropRef([`authorId`]),
      new Value([...targetAuthors]),
    ])
    const actual = issues.currentStateAsChanges({
      where,
      orderBy: [
        {
          expression: new PropRef([`createdAt`]),
          compareOptions: {
            direction: `desc`,
            nulls: `last`,
            stringSort: `lexical`,
          },
        },
      ],
      limit,
    })

    const authorSet = new Set(targetAuthors)
    const expectedKeys = rows
      .filter((r) => authorSet.has(r.authorId))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((r) => r.id)

    reach(`selective inArray ordered snapshot`)
    oracleAssertion(`selective-snapshot.keys`, () => {
      expect(actual?.map((c) => c.key)).toEqual(expectedKeys)
    })
    oracleAssertion(`selective-snapshot.work`, () => {
      // Must not walk the full orderBy index: reads are bounded by matching rows
      // (plus collectByKeys reads), strictly below half the collection size.
      expect(getReads).toBeLessThan(Math.floor(rowCount / 2))
    })
  } finally {
    await issues.cleanup()
  }
}

describe(`deterministic demand and snapshot work oracles`, () => {
  oracleProperty<
    [number, Array<JoinWorkStep>],
    Verdict,
    { rowCount: number; steps: Array<JoinWorkStep> }
  >({
    id: `demand-work.eager-join-delta`,
    law: {
      statement: `On an eager left join, key-changing updates request only O(k) newly demanded keys and non-key updates trigger zero joined snapshot reads while preserving exact joined output.`,
      authority: `Incremental lazy-demand proportionality in packages/db/src/query/compiler/joins.ts and packages/db/src/query/live/subset-demand-controller.ts`,
      limits: `Eager collections of 60..120 rows with 1:1 author join and limit(10).`,
    },
    owns: [
      `src/query/compiler/joins.ts`,
      `src/query/live/subset-demand-controller.ts`,
    ],
    histories: {
      arbitrary: fc.tuple(
        fc.integer({ min: 60, max: 120 }),
        fc.array(joinWorkStepArb, { minLength: 1, maxLength: 10 }),
      ),
      runs: 30,
      fixedSeeds: [20261214],
      states: [`eager join keyUpdate`, `eager join nonKeyUpdate`],
      constructed: [
        {
          name: `keyUpdate and nonKeyUpdate on eager join`,
          enters: [`eager join keyUpdate`, `eager join nonKeyUpdate`],
          build: ([rowCount, steps]) => [
            rowCount,
            [
              { kind: `keyUpdate`, index: 0, nextAuthorOffset: 5 },
              { kind: `nonKeyUpdate`, index: 0 },
              ...steps.slice(0, 8),
            ],
          ],
        },
      ],
    },
    resolve: ([rowCount, steps]) => ({ rowCount, steps }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`eager join delta work`, plan, observe, () =>
        runEagerJoinDeltaHistory(plan.rowCount, plan.steps, (state) =>
          observe(`reach`, state),
        ),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty<
    [number, Array<number>, number],
    Verdict,
    { rowCount: number; targetAuthors: Array<number>; limit: number }
  >({
    id: `demand-work.selective-ordered-snapshot`,
    law: {
      statement: `currentStateAsChanges with orderBy + limit and a selective indexed inArray filter on another field returns exact sorted rows without scanning the full orderBy index.`,
      authority: `Selective non-orderBy equality optimization in packages/db/src/collection/change-events.ts`,
      limits: `Collections of 80..160 rows with 1..4 distinct authorIds and limit 5..50.`,
    },
    owns: [`src/collection/change-events.ts`],
    histories: {
      arbitrary: fc.tuple(
        fc.integer({ min: 80, max: 160 }),
        fc.uniqueArray(fc.integer({ min: 1, max: 80 }), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.integer({ min: 5, max: 50 }),
      ),
      runs: 40,
      fixedSeeds: [20261214],
      states: [`selective inArray ordered snapshot`],
      constructed: [
        {
          name: `selective inArray with underfilled limit`,
          enters: [`selective inArray ordered snapshot`],
          build: ([rowCount, targetAuthors]) => [
            rowCount,
            targetAuthors.slice(0, 3),
            50,
          ],
        },
      ],
    },
    resolve: ([rowCount, targetAuthors, limit]) => ({
      rowCount,
      targetAuthors,
      limit,
    }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `selective ordered snapshot work`,
        plan,
        observe,
        () =>
          runSelectiveOrderedSnapshotHistory(
            plan.rowCount,
            plan.targetAuthors,
            plan.limit,
            (state) => observe(`reach`, state),
          ),
      ),
    check: forwardAssertionJudgment,
  })
})
