/**
 * # Deterministic work-counter oracles for join demand and ordered snapshots
 *
 * These oracles harden scaling and correctness laws discovered by the
 * multi-spectrum PBB sweep into deterministic, zero-jitter work-counter checks:
 *
 * 1. **Eager join-demand delta proportionality (`demand-work.eager-join-delta`):**
 *    On an eager left join with `N` active rows, a batch that mutates `k`
 *    issues' join keys must not re-request all `N` demanded keys from the
 *    joined collection; `currentStateAsChanges` work on the joined collection
 *    stays bounded by `O(k)` (and `0` on non-key updates), while the live
 *    query output matches an independent Map-join reference model. On a
 *    compound join with value-equal distinct `Date` keys, deleting one row
 *    must not drop demand still held by another equal `Date` key.
 * 2. **Selective non-`orderBy` equality/`inArray` ordered snapshot
 *    (`demand-work.selective-ordered-snapshot`):** When `currentStateAsChanges`
 *    receives an `orderBy` + `limit` alongside an indexed `inArray` or `eq`
 *    predicate on a different field:
 *    - selective predicates (`matching <= N / 8`, including inside `and(...)`)
 *      return exact sorted rows without scanning the full `orderBy` index;
 *    - nullish equality/`inArray` values follow SQL three-valued logic and
 *      never return rows whose field is `null`;
 *    - non-selective `eq` buckets on `BTreeIndex` (`size > N / 8`) are
 *      rejected in O(1) via `.size` without iterating `.keys()`.
 * 3. **Intra-prefix order update stability
 *    (`demand-work.intra-prefix-order-update`):** On an indexed ordered live
 *    query with a settled prefix boundary, an authoritative update whose old
 *    and new leading sort values both sort strictly before that boundary
 *    triggers zero snapshot repair reads on the ordered source while keeping
 *    exact top-K output (including correlated `include()` children). Updates
 *    that cross past the boundary and in-window deletes still repair and
 *    match the independent array-sort reference model.
 */
import { describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { readExactBucket } from '../../src/indexes/index-runtime.js'
import {
  and,
  createLiveQueryCollection,
  eq,
  include,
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
  status: `open` | `closed`
  authorId: number | null
  createdAt: number
  title: string
}

type UserRow = {
  id: number
  name: string
}

type CommentRow = {
  id: number
  issueId: number
  createdAt: number
  body: string
}

type EventRow = {
  id: number
  day: Date
  tag: string
}

type SlotRow = {
  id: number
  day: Date
  tag: string
  label: string
}

type JoinWorkStep =
  | { kind: `keyUpdate`; index: number; nextAuthorOffset: number }
  | { kind: `nonKeyUpdate`; index: number }

type OrderedUpdateStep =
  | { kind: `intraPrefixUpdate`; rank: number; delta: number }
  | { kind: `boundaryCrossingUpdate`; rank: number; lowCreatedAt: number }
  | { kind: `inWindowDelete`; rank: number }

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

const orderedUpdateStepArb: fc.Arbitrary<OrderedUpdateStep> = fc.oneof(
  fc.record({
    kind: fc.constant(`intraPrefixUpdate` as const),
    rank: fc.integer({ min: 0, max: 4 }),
    delta: fc.integer({ min: 1, max: 5 }),
  }),
  fc.record({
    kind: fc.constant(`boundaryCrossingUpdate` as const),
    rank: fc.integer({ min: 0, max: 4 }),
    lowCreatedAt: fc.integer({ min: 1, max: 15 }),
  }),
  fc.record({
    kind: fc.constant(`inWindowDelete` as const),
    rank: fc.integer({ min: 0, max: 4 }),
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
      status: `open`,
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
        authorName: author.name,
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
        const nextAuthorId =
          (((current.authorId ?? 1) + step.nextAuthorOffset - 1) % userCount) +
          1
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
          authorName:
            issue.authorId === null
              ? undefined
              : userModel.get(issue.authorId)?.name,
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

    // Compound join with two distinct Date instances of the same timestamp:
    // deleting one event must keep the other event's Date key demanded.
    const events = makeEagerManualCollection<EventRow>(
      `work-events-${rowCount}`,
      (r) => r.id,
    )
    const slots = makeEagerManualCollection<SlotRow>(
      `work-slots-${rowCount}`,
      (r) => r.id,
    )
    slots.createIndex((r) => r.day)

    const ts = 1_700_000_000_000 + rowCount * 1000
    const ev1: EventRow = { id: 1, day: new Date(ts), tag: `a` }
    const ev2: EventRow = { id: 2, day: new Date(ts), tag: `b` }
    const sl1: SlotRow = { id: 10, day: new Date(ts), tag: `a`, label: `S1` }
    const sl2: SlotRow = { id: 20, day: new Date(ts), tag: `b`, label: `S2` }

    const compoundQuery = createLiveQueryCollection((q) =>
      q
        .from({ ev: events })
        .leftJoin({ sl: slots }, ({ ev, sl }) =>
          and(eq(ev.day, sl.day), eq(ev.tag, sl.tag)),
        )
        .select(({ ev, sl }) => ({
          id: ev.id,
          label: sl.label,
        })),
    )
    try {
      const compoundPreload = compoundQuery.preload()
      slots.utils.begin()
      slots.utils.write({ type: `insert`, value: sl1 })
      slots.utils.write({ type: `insert`, value: sl2 })
      slots.utils.commit()
      slots.utils.markReady()

      events.utils.begin()
      events.utils.write({ type: `insert`, value: ev1 })
      events.utils.write({ type: `insert`, value: ev2 })
      events.utils.commit()
      events.utils.markReady()
      await compoundPreload
      await flushMicrotasks()

      let slotSnapCalls = 0
      const origSlotSnap = slots.currentStateAsChanges.bind(slots)
      slots.currentStateAsChanges = (opts) => {
        slotSnapCalls++
        return origSlotSnap(opts)
      }

      // Delete ev1 while ev2 still demands an equal Date(ts).
      events.utils.begin()
      events.utils.write({ type: `delete`, value: ev1 })
      events.utils.commit()
      await flushMicrotasks()

      // Then insert ev3 with a third Date(ts) instance: demand must already be
      // retained so no redundant snapshot read is needed for Date(ts).
      const ev3: EventRow = { id: 3, day: new Date(ts), tag: `a` }
      events.utils.begin()
      events.utils.write({ type: `insert`, value: ev3 })
      events.utils.commit()
      await flushMicrotasks()

      reach(`compound date key delete`)
      oracleAssertion(`eager-join.compound-date-no-redemand`, () => {
        expect(slotSnapCalls).toBe(0)
      })
      oracleAssertion(`eager-join.compound-date-output`, () => {
        expect(
          [...compoundQuery.toArray]
            .sort((a, b) => a.id - b.id)
            .map((r) => ({ id: r.id, label: r.label })),
        ).toEqual([
          { id: 2, label: `S2` },
          { id: 3, label: `S1` },
        ])
      })
    } finally {
      await Promise.all([
        compoundQuery.cleanup(),
        events.cleanup(),
        slots.cleanup(),
      ])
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
  issues.createIndex((r) => r.status)
  issues.createIndex((r) => r.createdAt)

  const rows: Array<IssueRow> = Array.from({ length: rowCount }, (_, i) => ({
    id: i + 1,
    status: (i + 1) % 3 === 0 ? `closed` : `open`,
    // Put a couple of null authorIds so SQL 3VL null checks are exercised.
    authorId: i < 2 ? null : i + 1,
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

  const orderBy = [
    {
      expression: new PropRef([`createdAt`]),
      compareOptions: {
        direction: `desc` as const,
        nulls: `last` as const,
        stringSort: `lexical` as const,
      },
    },
  ]

  try {
    // 1. Selective inArray on non-orderBy indexed field
    const where = new Func(`in`, [
      new PropRef([`authorId`]),
      new Value([...targetAuthors]),
    ])
    const actual = issues.currentStateAsChanges({ where, orderBy, limit })

    const authorSet = new Set<number | null>(targetAuthors)
    const expectedKeys = rows
      .filter((r) => r.authorId !== null && authorSet.has(r.authorId))
      .sort((a, b) => b.createdAt - a.createdAt || a.id - b.id)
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

    // 2. SQL 3VL: eq(authorId, null) and inArray(authorId, [null, ...]) must
    // never match rows whose authorId is null.
    const eqNull = issues.currentStateAsChanges({
      where: new Func(`eq`, [new PropRef([`authorId`]), new Value(null)]),
      orderBy,
      limit,
    })
    const inWithNull = issues.currentStateAsChanges({
      where: new Func(`in`, [
        new PropRef([`authorId`]),
        new Value([null, ...targetAuthors]),
      ]),
      orderBy,
      limit,
    })
    reach(`nullish 3VL ordered snapshot`)
    oracleAssertion(`selective-snapshot.eq-null-3vl`, () => {
      expect(eqNull?.map((c) => c.key)).toEqual([])
    })
    oracleAssertion(`selective-snapshot.in-null-3vl`, () => {
      expect(inWithNull?.map((c) => c.key)).toEqual(expectedKeys)
    })

    // 3. Non-selective eq(status, 'open') (~2/3 of rows) on a BTreeIndex Map
    // bucket must be rejected in O(1) via bucket.size without iterating .keys().
    const statusIndex = [...issues.indexes.values()].find(
      (idx) =>
        idx.expression.type === `ref` && idx.expression.path[0] === `status`,
    )!
    const openBucket =
      statusIndex instanceof BTreeIndex
        ? statusIndex[readExactBucket](`open`)
        : undefined
    let openBucketKeysCalls = 0
    if (openBucket) {
      const origKeys = openBucket.keys.bind(openBucket)
      openBucket.keys = (() => {
        openBucketKeysCalls++
        return origKeys()
      }) as typeof openBucket.keys
    }
    const openActual = issues.currentStateAsChanges({
      where: new Func(`eq`, [new PropRef([`status`]), new Value(`open`)]),
      orderBy,
      limit: Math.min(limit, 10),
    })
    const openExpectedKeys = rows
      .filter((r) => r.status === `open`)
      .sort((a, b) => b.createdAt - a.createdAt || a.id - b.id)
      .slice(0, Math.min(limit, 10))
      .map((r) => r.id)
    reach(`non-selective eq zero-copy rejection`)
    oracleAssertion(`selective-snapshot.non-selective-keys`, () => {
      expect(openActual?.map((c) => c.key)).toEqual(openExpectedKeys)
    })
    oracleAssertion(`selective-snapshot.non-selective-zero-copy`, () => {
      expect(openBucketKeysCalls).toBe(0)
    })
  } finally {
    await issues.cleanup()
  }
}

async function runIntraPrefixOrderUpdateHistory(
  rowCount: number,
  steps: ReadonlyArray<OrderedUpdateStep>,
  reach: (state: string) => void,
): Promise<void> {
  const issues = makeEagerManualCollection<IssueRow>(
    `ord-issues-${rowCount}`,
    (r) => r.id,
  )
  const comments = makeEagerManualCollection<CommentRow>(
    `ord-comments-${rowCount}`,
    (r) => r.id,
  )
  issues.createIndex((r) => r.status)
  issues.createIndex((r) => r.createdAt)
  comments.createIndex((r) => r.issueId)
  comments.createIndex((r) => r.createdAt)

  const issueModel = new Map<number, IssueRow>()
  const commentsByIssue = new Map<number, Array<CommentRow>>()
  for (let i = 1; i <= rowCount; i++) {
    const row: IssueRow = {
      id: i,
      status: i % 3 === 0 ? `closed` : `open`,
      authorId: i,
      createdAt: i * 10,
      title: `I${i}`,
    }
    issueModel.set(i, row)
    const c: CommentRow = {
      id: i,
      issueId: i,
      createdAt: i,
      body: `C${i}`,
    }
    commentsByIssue.set(i, [c])
  }

  const windowLimit = 10
  const query = createLiveQueryCollection((q) =>
    q
      .from({ issue: issues })
      .where(({ issue }) => eq(issue.status, `open`))
      .orderBy(({ issue }) => issue.createdAt, `desc`)
      .limit(windowLimit)
      .select(({ issue }) => ({
        id: issue.id,
        createdAt: issue.createdAt,
        recentComments: include(
          q
            .from({ comment: comments })
            .where(({ comment }) => eq(comment.issueId, issue.id))
            .orderBy(({ comment }) => comment.createdAt, `desc`)
            .limit(2)
            .select(({ comment }) => ({
              id: comment.id,
              body: comment.body,
            })),
        ),
      })),
  )

  issues.utils.begin()
  for (const row of issueModel.values())
    issues.utils.write({ type: `insert`, value: row })
  issues.utils.commit()
  issues.utils.markReady()

  comments.utils.begin()
  for (const list of commentsByIssue.values()) {
    for (const c of list) comments.utils.write({ type: `insert`, value: c })
  }
  comments.utils.commit()
  comments.utils.markReady()

  await query.preload()
  await flushMicrotasks()

  let issueSnapshotCalls = 0
  const origIssueSnap = issues.currentStateAsChanges.bind(issues)
  issues.currentStateAsChanges = (opts) => {
    issueSnapshotCalls++
    return origIssueSnap(opts)
  }

  const expectedWindow = () =>
    [...issueModel.values()]
      .filter((r) => r.status === `open`)
      .sort((a, b) => b.createdAt - a.createdAt || a.id - b.id)
      .slice(0, windowLimit)
      .map((issue) => ({
        id: issue.id,
        createdAt: issue.createdAt,
        comments: (commentsByIssue.get(issue.id) ?? []).map((c) => c.id),
      }))

  try {
    let maxCreatedAt = rowCount * 10
    for (const step of steps) {
      const sortedOpen = [...issueModel.values()]
        .filter((r) => r.status === `open`)
        .sort((a, b) => b.createdAt - a.createdAt || a.id - b.id)
      if (sortedOpen.length <= windowLimit + 2) break

      const boundaryCreatedAt = sortedOpen[windowLimit - 1]!.createdAt
      const targetIdx = step.rank % (windowLimit - 2)
      const target = sortedOpen[targetIdx]!
      issueSnapshotCalls = 0

      if (step.kind === `intraPrefixUpdate`) {
        // Both previous and next createdAt sort strictly before boundaryCreatedAt.
        const nextCreatedAt =
          target.createdAt > boundaryCreatedAt
            ? Math.max(boundaryCreatedAt + 1, target.createdAt + step.delta)
            : ++maxCreatedAt
        if (nextCreatedAt > maxCreatedAt) maxCreatedAt = nextCreatedAt
        const next: IssueRow = { ...target, createdAt: nextCreatedAt }
        issueModel.set(target.id, next)
        issues.utils.begin()
        issues.utils.write({ type: `update`, value: next })
        issues.utils.commit()
        await flushMicrotasks()

        if (target.createdAt > boundaryCreatedAt) {
          reach(`intra-prefix order update`)
          oracleAssertion(`intra-prefix.zero-repair-snapshots`, () => {
            expect(issueSnapshotCalls).toBe(0)
          })
        }
      } else if (step.kind === `boundaryCrossingUpdate`) {
        const next: IssueRow = {
          ...target,
          createdAt: step.lowCreatedAt,
        }
        issueModel.set(target.id, next)
        issues.utils.begin()
        issues.utils.write({ type: `update`, value: next })
        issues.utils.commit()
        await flushMicrotasks()
        reach(`boundary-crossing order update`)
      } else {
        issueModel.delete(target.id)
        issues.utils.begin()
        issues.utils.write({ type: `delete`, value: target })
        issues.utils.commit()
        await flushMicrotasks()
        reach(`in-window delete`)
      }

      oracleAssertion(`intra-prefix.output`, () => {
        expect(
          query.toArray.map((row) => ({
            id: row.id,
            createdAt: row.createdAt,
            comments: row.recentComments.toArray.map((c) => c.id),
          })),
        ).toEqual(expectedWindow())
      })
    }
  } finally {
    await Promise.all([query.cleanup(), issues.cleanup(), comments.cleanup()])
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
      statement: `On an eager left join, key-changing updates request only O(k) newly demanded keys, non-key updates trigger zero joined snapshot reads, and compound joins with value-equal distinct Date keys retain demand until all equal keys leave.`,
      authority: `Incremental lazy-demand proportionality and equality value identity in packages/db/src/query/compiler/joins.ts and packages/db/src/query/live/subset-demand-controller.ts`,
      limits: `Eager collections of 60..120 rows with 1:1 author join and limit(10), plus a compound Date+tag join witness.`,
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
      states: [
        `eager join keyUpdate`,
        `eager join nonKeyUpdate`,
        `compound date key delete`,
      ],
      constructed: [
        {
          name: `keyUpdate and nonKeyUpdate on eager join`,
          enters: [
            `eager join keyUpdate`,
            `eager join nonKeyUpdate`,
            `compound date key delete`,
          ],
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
      statement: `currentStateAsChanges with orderBy + limit and an indexed eq/inArray filter on another field returns exact SQL-3VL sorted rows, avoids scanning the full orderBy index when selective, and rejects non-selective BTreeIndex buckets in O(1) without copying keys.`,
      authority: `Selective non-orderBy equality optimization in packages/db/src/collection/change-events.ts and SQL 3VL semantics in packages/db/src/utils/index-optimization.ts`,
      limits: `Collections of 80..160 rows (including null authorIds) with 1..4 distinct authorIds and limit 5..50.`,
    },
    owns: [`src/collection/change-events.ts`],
    histories: {
      arbitrary: fc.tuple(
        fc.integer({ min: 80, max: 160 }),
        fc.uniqueArray(fc.integer({ min: 3, max: 80 }), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.integer({ min: 5, max: 50 }),
      ),
      runs: 40,
      fixedSeeds: [20261214],
      states: [
        `selective inArray ordered snapshot`,
        `nullish 3VL ordered snapshot`,
        `non-selective eq zero-copy rejection`,
      ],
      constructed: [
        {
          name: `selective inArray with underfilled limit`,
          enters: [
            `selective inArray ordered snapshot`,
            `nullish 3VL ordered snapshot`,
            `non-selective eq zero-copy rejection`,
          ],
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

  oracleProperty<
    [number, Array<OrderedUpdateStep>],
    Verdict,
    { rowCount: number; steps: Array<OrderedUpdateStep> }
  >({
    id: `demand-work.intra-prefix-order-update`,
    law: {
      statement: `On an indexed ordered live query with a settled prefix boundary, an authoritative update whose old and new leading sort values both stay strictly before the settled boundary triggers zero source snapshot repairs while preserving exact top-K and include output; boundary-crossing updates and in-window deletes still repair accurately.`,
      authority: `packages/db/src/query/live/ARCHITECTURE.md ("Ordered requests, continuation, and recovery") and docs/contributing/oracle-reviews/2026-11-25-ordered-sort-invalidation.md`,
      limits: `Eager indexed collections of 60..120 rows with desc createdAt orderBy, limit(10), and a correlated include() child.`,
    },
    owns: [`src/query/live/ordered-source-loader.ts`],
    histories: {
      arbitrary: fc.tuple(
        fc.integer({ min: 60, max: 120 }),
        fc.array(orderedUpdateStepArb, { minLength: 1, maxLength: 8 }),
      ),
      runs: 30,
      fixedSeeds: [20261214],
      states: [
        `intra-prefix order update`,
        `boundary-crossing order update`,
        `in-window delete`,
      ],
      constructed: [
        {
          name: `intra-prefix update followed by boundary crossing and delete`,
          enters: [
            `intra-prefix order update`,
            `boundary-crossing order update`,
            `in-window delete`,
          ],
          build: ([rowCount, steps]) => [
            rowCount,
            [
              { kind: `intraPrefixUpdate`, rank: 0, delta: 2 },
              { kind: `boundaryCrossingUpdate`, rank: 1, lowCreatedAt: 5 },
              { kind: `inWindowDelete`, rank: 0 },
              ...steps.slice(0, 5),
            ],
          ],
        },
      ],
    },
    resolve: ([rowCount, steps]) => ({ rowCount, steps }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`intra-prefix order update`, plan, observe, () =>
        runIntraPrefixOrderUpdateHistory(plan.rowCount, plan.steps, (state) =>
          observe(`reach`, state),
        ),
      ),
    check: forwardAssertionJudgment,
  })
})
