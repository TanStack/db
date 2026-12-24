/**
 * Multi-Spectrum Property-Based Benchmark (PBB) for TanStack DB performance laws.
 *
 * Uses fast-check to generate combinations of:
 *   (queryShape × joinType × windowMode × selectShape × sortField × indexMode × mutationMode × mutationSide × mutationKind × targetScope × batchSize)
 * and measures each scenario across 5 distinct instruments:
 *   1. Two-scale wall-clock scaling (N=small → N=large): write & hydration ratios
 *   2. Per-op allocation bytes (V8 HeapProfiler sampling, immune to minor GC)
 *   3. Steady-state post-GC heap retention / leak slope (requires --expose-gc)
 *   4. Index-dominance inversion check (indexed vs idx=none on the same scenario)
 *   5. Tail-latency spike ratio (max / p50 across sustained writes)
 *
 * Run via production bundle:
 *   node --expose-gc scripts/bench/production.mjs scripts/bench/pbb-scaling.ts [--runs=60] [--seed=42] [--small=500] [--large=5000]
 */
import { Session } from 'node:inspector/promises'
import fc from 'fast-check'
import {
  BTreeIndex,
  avg,
  count,
  createCollection,
  createLiveQueryCollection,
  createTransaction,
  eq,
  gt,
  inArray,
  include,
  sum,
} from '../../packages/db/src/index.js'
import type {
  ChangeMessageOrDeleteKeyMessage,
  Collection,
  SyncConfig,
} from '../../packages/db/src/index.js'

type Issue = {
  id: number
  status: `open` | `closed`
  authorId: number
  assigneeId: number
  points: number
  createdAt: number
  title: string
  body: string
  updateTick: number
}

type User = {
  id: number
  name: string
  reputation: number
}

type Comment = {
  id: number
  issueId: number
  authorId: number
  createdAt: number
  body: string
}

type QueryKind =
  | `flat`
  | `join`
  | `multiJoin`
  | `groupBy`
  | `include`
  | `distinct`
  | `chained`
  | `rangeFilter`
  | `inArrayFilter`
type JoinKind = `inner` | `left` | `right` | `full`
type WindowMode = `limit` | `offsetLimit` | `unbounded`
type SelectKind = `flat` | `spread` | `nested`
type SortField = `createdAt` | `title`
type IndexMode = `manual` | `autoEager` | `none`
type MutationMode = `synced` | `optimistic`
type MutationSide = `left` | `right`
type MutationKind = `nonKeyUpdate` | `keyUpdate` | `delete` | `insert`
type TargetScope = `inWindow` | `outOfWindow`
type BatchSize = 1 | 10

type Scenario = {
  queryKind: QueryKind
  joinKind: JoinKind
  windowMode: WindowMode
  selectKind: SelectKind
  sortField: SortField
  indexMode: IndexMode
  mutationMode: MutationMode
  mutationSide: MutationSide
  mutationKind: MutationKind
  targetScope: TargetScope
  batchSize: BatchSize
}

type ManualSyncUtils<T extends object, TKey extends string | number> = {
  begin: Parameters<SyncConfig<T, TKey>[`sync`]>[0][`begin`]
  write: (message: ChangeMessageOrDeleteKeyMessage<T, TKey>) => void
  commit: Parameters<SyncConfig<T, TKey>[`sync`]>[0][`commit`]
  markReady: Parameters<SyncConfig<T, TKey>[`sync`]>[0][`markReady`]
}

type ManualCollection<
  T extends object,
  TKey extends string | number,
> = Collection<T, TKey, ManualSyncUtils<T, TKey>, never, T>

function makeManualCollection<T extends object, TKey extends string | number>(
  id: string,
  getKey: (item: T) => TKey,
  autoIndex: `off` | `eager`,
): ManualCollection<T, TKey> {
  let begin: Parameters<SyncConfig<T, TKey>[`sync`]>[0][`begin`] | undefined
  let write: Parameters<SyncConfig<T, TKey>[`sync`]>[0][`write`] | undefined
  let commit: Parameters<SyncConfig<T, TKey>[`sync`]>[0][`commit`] | undefined
  let markReady:
    Parameters<SyncConfig<T, TKey>[`sync`]>[0][`markReady`] | undefined

  const utils: ManualSyncUtils<T, TKey> = {
    begin: () => begin!(),
    write: (m) => write!(m),
    commit: () => commit!(),
    markReady: () => markReady!(),
  }

  return createCollection<T, TKey, ManualSyncUtils<T, TKey>>({
    id,
    getKey,
    utils,
    startSync: true,
    autoIndex,
    defaultIndexType: BTreeIndex,
    sync: {
      rowUpdateMode: `full`,
      sync: (methods) => {
        begin = methods.begin
        write = methods.write
        commit = methods.commit
        markReady = methods.markReady
        return () => {
          begin = undefined
          write = undefined
          commit = undefined
          markReady = undefined
        }
      },
    },
  })
}

function bulkSync<T extends object, TKey extends string | number>(
  col: ManualCollection<T, TKey>,
  rows: Array<T>,
): void {
  col.utils.begin()
  for (const value of rows) col.utils.write({ type: `insert`, value })
  col.utils.commit()
  col.utils.markReady()
}

// The authors the inArrayFilter scenario selects; writes keep their targets in it.
const hotAuthors = [1, 2, 3, 4, 5, 6, 7, 8]

function buildQuery(
  scenario: Scenario,
  n: number,
  issues: ManualCollection<Issue, number>,
  users: ManualCollection<User, number>,
  comments: ManualCollection<Comment, number>,
): {
  query: Collection<any, any, any, any, any>
  extraCleanup?: () => Promise<void>
} {
  if (scenario.queryKind === `groupBy`) {
    return {
      query: createLiveQueryCollection((q) =>
        q
          .from({ issue: issues })
          .groupBy(({ issue }) => issue.status)
          .select(({ issue }) => ({
            status: issue.status,
            total: count(issue.id),
            totalPoints: sum(issue.points),
            avgPoints: avg(issue.points),
          })),
      ),
    }
  }

  if (scenario.queryKind === `distinct`) {
    return {
      query: createLiveQueryCollection((q) =>
        q
          .from({ issue: issues })
          .where(({ issue }) => eq(issue.status, `open`))
          .select(({ issue }) => ({ authorId: issue.authorId }))
          .distinct(),
      ),
    }
  }

  if (scenario.queryKind === `chained`) {
    const inner = createLiveQueryCollection((q) =>
      q.from({ issue: issues }).where(({ issue }) => eq(issue.status, `open`)),
    )
    const outer = createLiveQueryCollection((q) => {
      const base = q.from({ issue: inner })
      const ordered =
        scenario.sortField === `title`
          ? base.orderBy(({ issue }) => issue.title, `asc`)
          : base.orderBy(({ issue }) => issue.createdAt, `desc`)
      return ordered.limit(50).select(({ issue }) => ({
        id: issue.id,
        title: issue.title,
        createdAt: issue.createdAt,
      }))
    })
    return { query: outer, extraCleanup: () => inner.cleanup() }
  }

  if (scenario.queryKind === `rangeFilter`) {
    const cutoff = Math.floor(n / 2)
    return {
      query: createLiveQueryCollection((q) =>
        q
          .from({ issue: issues })
          .where(({ issue }) => gt(issue.createdAt, cutoff))
          .orderBy(({ issue }) => issue.createdAt, `desc`)
          .limit(50)
          .select(({ issue }) => ({
            id: issue.id,
            title: issue.title,
            createdAt: issue.createdAt,
          })),
      ),
    }
  }

  if (scenario.queryKind === `inArrayFilter`) {
    return {
      query: createLiveQueryCollection((q) =>
        q
          .from({ issue: issues })
          .where(({ issue }) => inArray(issue.authorId, hotAuthors))
          .orderBy(({ issue }) => issue.createdAt, `desc`)
          .limit(50)
          .select(({ issue }) => ({
            id: issue.id,
            title: issue.title,
            authorId: issue.authorId,
            createdAt: issue.createdAt,
          })),
      ),
    }
  }

  if (scenario.queryKind === `include`) {
    return {
      query: createLiveQueryCollection((q) =>
        q
          .from({ issue: issues })
          .where(({ issue }) => eq(issue.status, `open`))
          .orderBy(({ issue }) => issue.createdAt, `desc`)
          .limit(20)
          .select(({ issue }) => ({
            id: issue.id,
            title: issue.title,
            recentComments: include(
              q
                .from({ comment: comments })
                .where(({ comment }) => eq(comment.issueId, issue.id))
                .orderBy(({ comment }) => comment.createdAt, `desc`)
                .limit(3)
                .select(({ comment }) => ({
                  id: comment.id,
                  body: comment.body,
                })),
            ),
          })),
      ),
    }
  }

  if (scenario.queryKind === `multiJoin`) {
    return {
      query: createLiveQueryCollection((q) =>
        q
          .from({ issue: issues })
          .where(({ issue }) => eq(issue.status, `open`))
          .leftJoin({ author: users }, ({ issue, author }) =>
            eq(issue.authorId, author.id),
          )
          .leftJoin({ assignee: users }, ({ issue, assignee }) =>
            eq(issue.assigneeId, assignee.id),
          )
          .orderBy(({ issue }) => issue.createdAt, `desc`)
          .limit(50)
          .select(({ issue, author, assignee }) => ({
            id: issue.id,
            title: issue.title,
            authorName: (author as User | undefined)?.name ?? null,
            assigneeName: (assignee as User | undefined)?.name ?? null,
          })),
      ),
    }
  }

  if (scenario.queryKind === `join`) {
    return {
      query: createLiveQueryCollection((q) => {
        const base = q
          .from({ issue: issues })
          .where(({ issue }) => eq(issue.status, `open`))
          .join(
            { author: users },
            ({ issue, author }) => eq(issue.authorId, author.id),
            scenario.joinKind,
          )
        const ordered =
          scenario.sortField === `title`
            ? base.orderBy(({ issue }) => issue.title, `asc`).limit(50)
            : base.orderBy(({ issue }) => issue.createdAt, `desc`).limit(50)

        if (scenario.selectKind === `spread`) {
          return ordered.select(({ issue, author }) => ({
            ...issue,
            authorName: author.name,
          }))
        }
        if (scenario.selectKind === `nested`) {
          return ordered.select(({ issue, author }) => {
            const i = issue as Issue | undefined
            const a = author as User | undefined
            return {
              id: i?.id ?? -(a?.id ?? 0),
              meta: {
                title: i?.title ?? null,
                authorName: a?.name ?? null,
              },
            }
          })
        }
        return ordered.select(({ issue, author }) => {
          const i = issue as Issue | undefined
          const a = author as User | undefined
          return {
            id: i?.id ?? -(a?.id ?? 0),
            title: i?.title ?? null,
            createdAt: i?.createdAt ?? null,
            authorName: a?.name ?? null,
          }
        })
      }),
    }
  }

  // flat
  return {
    query: createLiveQueryCollection((q) => {
      const base = q
        .from({ issue: issues })
        .where(({ issue }) => eq(issue.status, `open`))
      const sorted =
        scenario.sortField === `title`
          ? base.orderBy(({ issue }) => issue.title, `asc`)
          : base.orderBy(({ issue }) => issue.createdAt, `desc`)
      const windowed =
        scenario.windowMode === `offsetLimit`
          ? sorted.offset(50).limit(50)
          : scenario.windowMode === `unbounded`
            ? sorted
            : sorted.limit(50)

      if (scenario.selectKind === `spread`) {
        return windowed.select(({ issue }) => ({
          ...issue,
          extra: issue.updateTick,
        }))
      }
      if (scenario.selectKind === `nested`) {
        return windowed.select(({ issue }) => ({
          id: issue.id,
          meta: { title: issue.title, createdAt: issue.createdAt },
        }))
      }
      return windowed.select(({ issue }) => ({
        id: issue.id,
        title: issue.title,
        createdAt: issue.createdAt,
      }))
    }),
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function percentile(values: Array<number>, p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  )
  return sorted[idx]!
}

type SamplingProfileNode = {
  selfSize: number
  children?: Array<SamplingProfileNode>
}

function sumSampledBytes(node: SamplingProfileNode): number {
  let total = node.selfSize || 0
  if (node.children) {
    for (const child of node.children) total += sumSampledBytes(child)
  }
  return total
}

function forceGc(): void {
  const gc = (globalThis as { gc?: () => void }).gc
  if (gc) {
    gc()
    gc()
  }
}

type ScaleMeasurement = {
  hydrateMs: number
  writeMs: number
  p95Ms: number
  maxMs: number
  allocBytesPerOp: number
  leakBytesPerCycle: number
}

/** Null when the scenario cannot supply a full batch of targets in its scope. */
async function measureAtScale(
  scenario: Scenario,
  n: number,
  inspector: Session,
): Promise<ScaleMeasurement | null> {
  const usersData: Array<User> = Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    name: `User ${String(i + 1).padStart(5, `0`)}`,
    reputation: (i * 13) % 10_000,
  }))
  const issuesData: Array<Issue> = Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    status: (i + 1) % 3 === 0 ? `closed` : `open`,
    authorId: 1 + ((i + 1) % n),
    assigneeId: 1 + ((i * 7 + 3) % n),
    points: (i % 8) + 1,
    createdAt: i + 1,
    title: `Issue ${String(i + 1).padStart(5, `0`)}`,
    body: `Body ${i + 1}`,
    updateTick: 0,
  }))
  const commentsData: Array<Comment> =
    scenario.queryKind === `include`
      ? Array.from({ length: n * 2 }, (_, i) => ({
          id: i + 1,
          issueId: 1 + (i % n),
          authorId: 1 + ((i + 1) % n),
          createdAt: i + 1,
          body: `Comment ${i + 1}`,
        }))
      : []

  const autoIndex = scenario.indexMode === `autoEager` ? `eager` : `off`
  const issues = makeManualCollection<Issue, number>(
    `pbb-issues`,
    (r) => r.id,
    autoIndex,
  )
  const users = makeManualCollection<User, number>(
    `pbb-users`,
    (r) => r.id,
    autoIndex,
  )
  const comments = makeManualCollection<Comment, number>(
    `pbb-comments`,
    (r) => r.id,
    autoIndex,
  )

  if (scenario.indexMode === `manual`) {
    issues.createIndex((r) => r.id)
    issues.createIndex((r) => r.status)
    issues.createIndex((r) => r.authorId)
    issues.createIndex((r) => r.assigneeId)
    issues.createIndex((r) => r.createdAt)
    issues.createIndex((r) => r.title)
    users.createIndex((r) => r.id)
    if (scenario.queryKind === `include`) {
      comments.createIndex((r) => r.issueId)
      comments.createIndex((r) => r.createdAt)
    }
  }

  const { query, extraCleanup } = buildQuery(
    scenario,
    n,
    issues,
    users,
    comments,
  )
  const preloadPromise = query.preload()

  const h0 = performance.now()
  bulkSync(users, usersData)
  bulkSync(issues, issuesData)
  if (commentsData.length > 0) bulkSync(comments, commentsData)
  else comments.utils.markReady()
  await preloadPromise
  await flushMicrotasks()
  const hydrateMs = performance.now() - h0

  const issueById = new Map(issuesData.map((r) => [r.id, r]))
  const userById = new Map(usersData.map((r) => [r.id, r]))
  const commentById = new Map(commentsData.map((r) => [r.id, r]))

  const visibleSet = new Set(
    query.toArray
      .map((row) => {
        const candidate = row as { id?: number; issue?: { id?: number } }
        return typeof candidate.id === `number`
          ? candidate.id
          : candidate.issue?.id
      })
      .filter((id): id is number => id !== undefined && issueById.has(id)),
  )

  // Users referenced by visible rows, as author or assignee. Updating one of
  // them would change a visible row, so outside targets must avoid them.
  const visibleUserIds = new Set(
    [...visibleSet].flatMap((id) => {
      const r = issueById.get(id)!
      return [r.authorId, r.assigneeId]
    }),
  )
  const targetIssueIds: Array<number> =
    scenario.targetScope === `outOfWindow`
      ? issuesData
          .filter(
            (r) => !visibleSet.has(r.id) && !visibleUserIds.has(r.authorId),
          )
          .slice(0, scenario.batchSize)
          .map((r) => r.id)
      : [...visibleSet].slice(0, scenario.batchSize)
  if (targetIssueIds.length < scenario.batchSize) {
    await Promise.all([
      query.cleanup(),
      extraCleanup?.(),
      issues.cleanup(),
      users.cleanup(),
      comments.cleanup(),
    ])
    return null
  }

  const targetUserIds = targetIssueIds.map((id) => issueById.get(id)!.authorId)
  const targetCommentIds = commentsData
    .filter((c) => targetIssueIds.includes(c.issueId))
    .slice(0, scenario.batchSize)
    .map((c) => c.id)

  let nextInsertId = n + 10_000

  const runWrite = (iter: number): (() => void) => {
    const useRight =
      scenario.mutationSide === `right` &&
      (scenario.queryKind === `join` ||
        scenario.queryKind === `multiJoin` ||
        scenario.queryKind === `include`)

    if (
      useRight &&
      (scenario.queryKind === `join` || scenario.queryKind === `multiJoin`)
    ) {
      const uniqueUserIds = [...new Set(targetUserIds)]
      const prev = uniqueUserIds.map((id) => userById.get(id)!)
      if (scenario.mutationKind === `insert`) {
        const added: Array<User> = Array.from(
          { length: scenario.batchSize },
          (_, k) => ({
            id: nextInsertId + k,
            name: `NewUser ${nextInsertId + k}`,
            reputation: k,
          }),
        )
        nextInsertId += scenario.batchSize
        if (scenario.mutationMode === `synced`) {
          users.utils.begin()
          for (const u of added) users.utils.write({ type: `insert`, value: u })
          users.utils.commit()
          return () => {
            users.utils.begin()
            for (const u of added)
              users.utils.write({ type: `delete`, value: u })
            users.utils.commit()
          }
        }
        const tx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void tx.when(`settled`).catch(() => undefined)
        tx.mutate(() => {
          for (const u of added) users.insert(u)
        })
        return () => tx.rollback()
      }

      if (scenario.mutationMode === `synced`) {
        users.utils.begin()
        for (const u of prev) {
          if (scenario.mutationKind === `delete`) {
            users.utils.write({ type: `delete`, value: u })
          } else {
            const next =
              scenario.mutationKind === `keyUpdate`
                ? { ...u, name: `User ${u.id} t${iter}` }
                : { ...u, reputation: u.reputation + 1 }
            userById.set(u.id, next)
            users.utils.write({ type: `update`, value: next })
          }
        }
        users.utils.commit()
        return () => {
          if (scenario.mutationKind === `delete`) {
            users.utils.begin()
            for (const u of prev)
              users.utils.write({ type: `insert`, value: u })
            users.utils.commit()
          }
        }
      }
      const tx = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      void tx.when(`settled`).catch(() => undefined)
      tx.mutate(() => {
        for (const u of prev) {
          if (scenario.mutationKind === `delete`) {
            users.delete(u.id)
          } else {
            users.update(u.id, (d) => {
              if (scenario.mutationKind === `keyUpdate`) {
                d.name = `User ${u.id} t${iter}`
              } else {
                d.reputation += 1
              }
            })
          }
        }
      })
      return () => tx.rollback()
    }

    if (
      useRight &&
      scenario.queryKind === `include` &&
      (targetCommentIds.length > 0 || scenario.mutationKind === `insert`)
    ) {
      if (scenario.mutationKind === `insert`) {
        const added: Array<Comment> = Array.from(
          { length: scenario.batchSize },
          (_, k) => ({
            id: nextInsertId + k,
            issueId: targetIssueIds[k % targetIssueIds.length]!,
            authorId: 1,
            createdAt: n * 3 + iter * 100 + k,
            body: `NewComment ${nextInsertId + k}`,
          }),
        )
        nextInsertId += scenario.batchSize
        if (scenario.mutationMode === `synced`) {
          comments.utils.begin()
          for (const c of added)
            comments.utils.write({ type: `insert`, value: c })
          comments.utils.commit()
          return () => {
            comments.utils.begin()
            for (const c of added)
              comments.utils.write({ type: `delete`, value: c })
            comments.utils.commit()
          }
        }
        const tx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        void tx.when(`settled`).catch(() => undefined)
        tx.mutate(() => {
          for (const c of added) comments.insert(c)
        })
        return () => tx.rollback()
      }

      const prev = targetCommentIds.map((id) => commentById.get(id)!)
      if (scenario.mutationMode === `synced`) {
        comments.utils.begin()
        for (const c of prev) {
          if (scenario.mutationKind === `delete`) {
            comments.utils.write({ type: `delete`, value: c })
          } else {
            const next = {
              ...c,
              body: `Comment ${c.id} t${iter}`,
              createdAt:
                scenario.mutationKind === `keyUpdate`
                  ? c.createdAt + 1
                  : c.createdAt,
            }
            commentById.set(c.id, next)
            comments.utils.write({ type: `update`, value: next })
          }
        }
        comments.utils.commit()
        return () => {
          if (scenario.mutationKind === `delete`) {
            comments.utils.begin()
            for (const c of prev)
              comments.utils.write({ type: `insert`, value: c })
            comments.utils.commit()
          }
        }
      }
      const tx = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      void tx.when(`settled`).catch(() => undefined)
      tx.mutate(() => {
        for (const c of prev) {
          if (scenario.mutationKind === `delete`) {
            comments.delete(c.id)
          } else {
            comments.update(c.id, (d) => {
              d.body = `Comment ${c.id} t${iter}`
              if (scenario.mutationKind === `keyUpdate`) d.createdAt += 1
            })
          }
        }
      })
      return () => tx.rollback()
    }

    // Left side: issues
    if (scenario.mutationKind === `insert`) {
      const added: Array<Issue> = Array.from(
        { length: scenario.batchSize },
        (_, k) => ({
          id: nextInsertId + k,
          status: `open`,
          authorId: 1 + (k % 8),
          assigneeId: 1 + (k % n),
          points: 5,
          createdAt: n + iter * 100 + k,
          title: `Issue 00000_${iter}_${k}`,
          body: `NewBody ${nextInsertId + k}`,
          updateTick: iter,
        }),
      )
      nextInsertId += scenario.batchSize
      if (scenario.mutationMode === `synced`) {
        issues.utils.begin()
        for (const issue of added)
          issues.utils.write({ type: `insert`, value: issue })
        issues.utils.commit()
        return () => {
          issues.utils.begin()
          for (const issue of added)
            issues.utils.write({ type: `delete`, value: issue })
          issues.utils.commit()
        }
      }
      const tx = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      void tx.when(`settled`).catch(() => undefined)
      tx.mutate(() => {
        for (const issue of added) issues.insert(issue)
      })
      return () => tx.rollback()
    }

    const prev = targetIssueIds.map((id) => issueById.get(id)!)
    if (scenario.mutationMode === `synced`) {
      issues.utils.begin()
      for (const issue of prev) {
        if (scenario.mutationKind === `delete`) {
          issues.utils.write({ type: `delete`, value: issue })
        } else {
          const next: Issue =
            scenario.mutationKind === `keyUpdate`
              ? {
                  ...issue,
                  authorId: 1 + (issue.authorId % Math.min(n, 200)),
                  createdAt: issue.createdAt + 1,
                  points: (issue.points % 8) + 1,
                  title:
                    scenario.sortField === `title`
                      ? `Issue ${String(issue.id).padStart(5, `0`)} t${iter}`
                      : issue.title,
                  updateTick: iter,
                }
              : {
                  ...issue,
                  body: `Body ${issue.id} t${iter}`,
                  updateTick: iter,
                }
          issueById.set(issue.id, next)
          issues.utils.write({ type: `update`, value: next })
        }
      }
      issues.utils.commit()
      return () => {
        if (scenario.mutationKind === `delete`) {
          issues.utils.begin()
          for (const issue of prev)
            issues.utils.write({ type: `insert`, value: issue })
          issues.utils.commit()
        } else {
          issues.utils.begin()
          for (const issue of prev) {
            issueById.set(issue.id, issue)
            issues.utils.write({ type: `update`, value: issue })
          }
          issues.utils.commit()
        }
      }
    }

    const tx = createTransaction({
      autoCommit: false,
      mutationFn: async () => {},
    })
    void tx.when(`settled`).catch(() => undefined)
    tx.mutate(() => {
      for (const issue of prev) {
        if (scenario.mutationKind === `delete`) {
          issues.delete(issue.id)
        } else {
          issues.update(issue.id, (d) => {
            if (scenario.mutationKind === `keyUpdate`) {
              d.authorId = 1 + (d.authorId % Math.min(n, 200))
              d.createdAt += 1
              d.points = (d.points % 8) + 1
              if (scenario.sortField === `title`) {
                d.title = `Issue ${String(issue.id).padStart(5, `0`)} t${iter}`
              }
            } else {
              d.body = `Body ${issue.id} t${iter}`
            }
            d.updateTick = iter
          })
        }
      }
    })
    return () => tx.rollback()
  }

  // Warmup
  for (let i = 0; i < 4; i++) {
    const cleanup = runWrite(i)
    await flushMicrotasks()
    cleanup()
    await flushMicrotasks()
  }

  // Instrument 3 (Retention baseline) + Instrument 2 (V8 HeapProfiler sampling)
  // + Instrument 5 & 6 (Wall-clock p50 / p95 / max)
  const measuredIters = 15
  forceGc()
  const heapBefore = process.memoryUsage().heapUsed

  const samples: Array<number> = []
  let totalAllocBytes = 0
  for (let i = 0; i < measuredIters; i++) {
    if (
      scenario.queryKind === `inArrayFilter` &&
      scenario.targetScope === `inWindow`
    ) {
      for (const id of targetIssueIds) {
        if (!hotAuthors.includes(issueById.get(id)!.authorId))
          throw new Error(
            `target ${id} left the filter before measured write ${i}`,
          )
      }
    }
    await inspector.post(`HeapProfiler.startSampling`, {
      samplingInterval: 2048,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    })
    const t0 = performance.now()
    const cleanup = runWrite(100 + i)
    await flushMicrotasks()
    samples.push(performance.now() - t0)
    const { profile } = (await inspector.post(`HeapProfiler.stopSampling`)) as {
      profile: { head: SamplingProfileNode }
    }
    totalAllocBytes += sumSampledBytes(profile.head)
    cleanup()
    await flushMicrotasks()
  }

  const allocBytesPerOp = totalAllocBytes / measuredIters

  forceGc()
  const heapAfter = process.memoryUsage().heapUsed
  const leakBytesPerCycle = Math.max(
    0,
    (heapAfter - heapBefore) / measuredIters,
  )

  await Promise.all([
    query.cleanup(),
    extraCleanup?.(),
    issues.cleanup(),
    users.cleanup(),
    comments.cleanup(),
  ])

  return {
    hydrateMs,
    writeMs: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    maxMs: Math.max(...samples),
    allocBytesPerOp,
    leakBytesPerCycle,
  }
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  queryKind: fc.constantFrom<QueryKind>(
    `flat`,
    `join`,
    `multiJoin`,
    `groupBy`,
    `include`,
    `distinct`,
    `chained`,
    `rangeFilter`,
    `inArrayFilter`,
  ),
  joinKind: fc.constantFrom<JoinKind>(`inner`, `left`, `right`, `full`),
  windowMode: fc.constantFrom<WindowMode>(`limit`, `offsetLimit`, `unbounded`),
  selectKind: fc.constantFrom<SelectKind>(`flat`, `spread`, `nested`),
  sortField: fc.constantFrom<SortField>(`createdAt`, `title`),
  indexMode: fc.constantFrom<IndexMode>(`manual`, `autoEager`, `none`),
  mutationMode: fc.constantFrom<MutationMode>(`synced`, `optimistic`),
  mutationSide: fc.constantFrom<MutationSide>(`left`, `right`),
  mutationKind: fc.constantFrom<MutationKind>(
    `nonKeyUpdate`,
    `keyUpdate`,
    `delete`,
    `insert`,
  ),
  targetScope: fc.constantFrom<TargetScope>(`inWindow`, `outOfWindow`),
  batchSize: fc.constantFrom<BatchSize>(1, 10),
})

function formatScenario(s: Scenario): string {
  const q =
    s.queryKind === `join`
      ? `join(${s.joinKind},${s.selectKind},${s.sortField})`
      : s.queryKind === `flat`
        ? `flat(${s.windowMode},${s.selectKind},${s.sortField})`
        : s.queryKind === `chained`
          ? `chained(${s.sortField})`
          : s.queryKind
  const side =
    s.queryKind === `join` ||
    s.queryKind === `multiJoin` ||
    s.queryKind === `include`
      ? s.mutationSide
      : `left`
  const scope = s.mutationKind === `insert` ? `new` : s.targetScope
  return `${q} idx=${s.indexMode} ${s.mutationMode} ${side}.${s.mutationKind}(${scope}) x${s.batchSize}`
}

function fmtKB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)}KB`
}

async function main() {
  const getNumArg = (name: string, fallback: number): number => {
    const arg = process.argv.find((a) => a.startsWith(`--${name}=`))
    return arg ? Number(arg.split(`=`)[1]) : fallback
  }
  const numRuns = getNumArg(`runs`, 60)
  const seed = getNumArg(`seed`, 20261214)
  const smallN = getNumArg(`small`, 500)
  const largeN = getNumArg(`large`, 5_000)
  if (!(largeN > smallN)) throw new Error(`--large must exceed --small`)
  // The cliff thresholds were calibrated as ratios at a tenfold size increase.
  // Comparing growth exponents, log(ratio) / log(largeN / smallN), keeps them
  // valid for any pair: linear growth is 1, quadratic growth is 2.
  const sizeLog = Math.log(largeN / smallN)
  const exponent = (ratio: number): number => Math.log(ratio) / sizeLog
  const CLIFF = {
    write: Math.log10(4.5),
    hydrate: Math.log10(18),
    outOfWindow: Math.log10(3.5),
  }

  const hasGc = typeof (globalThis as { gc?: () => void }).gc === `function`
  const inspector = new Session()
  inspector.connect()
  await inspector.post(`HeapProfiler.enable`)

  // groupBy and distinct results carry no issue ids, and every issue of a
  // groupBy feeds an aggregate, so neither shape has outside-window issues.
  const sampled = fc
    .sample(scenarioArb, { seed, numRuns })
    .filter(
      (s) =>
        !(
          s.targetScope === `outOfWindow` &&
          (s.queryKind === `groupBy` || s.queryKind === `distinct`)
        ),
    )
  const seen = new Set<string>()
  const unique = sampled.filter((s) => {
    const k = formatScenario(s)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })

  type Finding = {
    label: string
    scenario: Scenario
    small: ScaleMeasurement
    large: ScaleMeasurement
    writeRatio: number
    hydrateRatio: number
    allocRatio: number
    tailRatio: number
    indexInversionRatio: number | null
    unindexedWriteMs: number | null
    flags: Array<string>
  }

  const findings: Array<Finding> = []
  console.log(
    `Running Multi-Spectrum PBB across ${unique.length} scenarios (seed=${seed}, N=${smallN} vs N=${largeN}, gc=${hasGc ? `on` : `off`})...`,
  )

  const unavailable: Array<string> = []
  for (const s of unique) {
    const small = await measureAtScale(s, smallN, inspector)
    const large = await measureAtScale(s, largeN, inspector)
    if (small === null || large === null) {
      unavailable.push(formatScenario(s))
      continue
    }
    const writeRatio = large.writeMs / Math.max(small.writeMs, 0.01)
    const hydrateRatio = large.hydrateMs / Math.max(small.hydrateMs, 0.1)
    const allocRatio =
      large.allocBytesPerOp / Math.max(small.allocBytesPerOp, 4096)
    const tailRatio = large.maxMs / Math.max(large.writeMs, 0.05)

    // Instrument 4: Index-dominance check at N=large (did adding an index make writes slower?)
    let indexInversionRatio: number | null = null
    let unindexedWriteMs: number | null = null
    if (s.indexMode !== `none` && large.writeMs >= 0.25) {
      const unindexed = await measureAtScale(
        { ...s, indexMode: `none` },
        largeN,
        inspector,
      )
      // Targets depend on the scenario, not the index, so this run has them too.
      if (unindexed === null)
        throw new Error(
          `unindexed run lost the targets of ${formatScenario(s)}`,
        )
      unindexedWriteMs = unindexed.writeMs
      indexInversionRatio = large.writeMs / Math.max(unindexed.writeMs, 0.01)
    }

    const flags: Array<string> = []
    if (exponent(writeRatio) > CLIFF.write && large.writeMs >= 0.4) {
      flags.push(`WRITE_CLIFF(${writeRatio.toFixed(1)}×)`)
    }
    if (
      exponent(allocRatio) > CLIFF.write &&
      large.allocBytesPerOp >= 64 * 1024
    ) {
      flags.push(`ALLOC_CLIFF(${allocRatio.toFixed(1)}×)`)
    }
    if (exponent(hydrateRatio) > CLIFF.hydrate && large.hydrateMs >= 15) {
      flags.push(`HYDRATE_CLIFF(${hydrateRatio.toFixed(1)}×)`)
    }
    if (hasGc && large.leakBytesPerCycle >= 16 * 1024) {
      flags.push(`LEAK_SLOPE(${fmtKB(large.leakBytesPerCycle)}/cyc)`)
    }
    if (
      indexInversionRatio !== null &&
      indexInversionRatio > 2.5 &&
      large.writeMs >= 0.4
    ) {
      flags.push(`INDEX_INVERSION(${indexInversionRatio.toFixed(1)}×)`)
    }
    if (tailRatio > 5 && large.maxMs >= 1.5) {
      flags.push(`TAIL_SPIKE(${tailRatio.toFixed(1)}×)`)
    }
    if (
      s.targetScope === `outOfWindow` &&
      s.mutationKind !== `insert` &&
      large.writeMs >= 0.4 &&
      exponent(writeRatio) > CLIFF.outOfWindow
    ) {
      flags.push(`OUT_OF_WINDOW(${writeRatio.toFixed(1)}×)`)
    }

    findings.push({
      label: formatScenario(s),
      scenario: s,
      small,
      large,
      writeRatio,
      hydrateRatio,
      allocRatio,
      tailRatio,
      indexInversionRatio,
      unindexedWriteMs,
      flags,
    })
  }

  inspector.disconnect()
  console.log(
    `Skipped ${unavailable.length} of ${unique.length} scenarios: no full batch of targets in scope at both scales`,
  )
  for (const label of unavailable) console.log(`  skipped: ${label}`)

  const byWrite = [...findings].sort((a, b) => b.writeRatio - a.writeRatio)
  console.log(
    `\n=== [I5] Top 12 by Write Timing Ratio (N=${largeN} / N=${smallN}) ===`,
  )
  for (const f of byWrite.slice(0, 12)) {
    console.log(
      `${f.writeRatio.toFixed(1).padStart(5)}×  wS=${f.small.writeMs.toFixed(3)}ms → wL=${f.large.writeMs.toFixed(3)}ms  alloc=${fmtKB(f.large.allocBytesPerOp).padStart(8)} (${f.allocRatio.toFixed(1)}×)  ${f.label}`,
    )
  }

  const byAlloc = [...findings].sort((a, b) => b.allocRatio - a.allocRatio)
  console.log(
    `\n=== [I2] Top 12 by Per-Op Allocation Ratio (N=${largeN} / N=${smallN}) ===`,
  )
  for (const f of byAlloc.slice(0, 12)) {
    console.log(
      `${f.allocRatio.toFixed(1).padStart(5)}×  aS=${fmtKB(f.small.allocBytesPerOp).padStart(7)} → aL=${fmtKB(f.large.allocBytesPerOp).padStart(8)}  wRatio=${f.writeRatio.toFixed(1)}×  ${f.label}`,
    )
  }

  const inversions = findings
    .filter(
      (f) => f.indexInversionRatio !== null && f.indexInversionRatio > 1.5,
    )
    .sort((a, b) => (b.indexInversionRatio ?? 0) - (a.indexInversionRatio ?? 0))
  console.log(
    `\n=== [I4] Index Dominance Inversions (indexed / unindexed at N=${largeN}) ===`,
  )
  for (const f of inversions.slice(0, 10)) {
    console.log(
      `${f.indexInversionRatio!.toFixed(1).padStart(5)}×  indexed=${f.large.writeMs.toFixed(3)}ms vs none=${f.unindexedWriteMs!.toFixed(3)}ms  ${f.label}`,
    )
  }

  if (hasGc) {
    const byLeak = [...findings].sort(
      (a, b) => b.large.leakBytesPerCycle - a.large.leakBytesPerCycle,
    )
    console.log(
      `\n=== [I3] Top 8 by Post-GC Retained Heap Slope (N=${largeN}) ===`,
    )
    for (const f of byLeak.slice(0, 8)) {
      console.log(
        `${fmtKB(f.large.leakBytesPerCycle).padStart(8)}/cyc  ${f.label}`,
      )
    }
  }

  const byTail = [...findings]
    .filter((f) => f.large.maxMs >= 1.0)
    .sort((a, b) => b.tailRatio - a.tailRatio)
  console.log(
    `\n=== [I6] Top 8 by Tail-Latency Spike (max / p50 at N=${largeN}) ===`,
  )
  for (const f of byTail.slice(0, 8)) {
    console.log(
      `${f.tailRatio.toFixed(1).padStart(5)}×  p50=${f.large.writeMs.toFixed(3)}ms  p95=${f.large.p95Ms.toFixed(3)}ms  max=${f.large.maxMs.toFixed(3)}ms  ${f.label}`,
    )
  }

  const flagged = findings.filter((f) => f.flags.length > 0)
  console.log(
    `\n=== All Multi-Spectrum Flagged Findings (${flagged.length}/${findings.length}) ===`,
  )
  for (const f of flagged) {
    console.log(
      `[${f.flags.join(`, `)}]  w=${f.small.writeMs.toFixed(2)}→${f.large.writeMs.toFixed(2)}ms  a=${fmtKB(f.small.allocBytesPerOp)}→${fmtKB(f.large.allocBytesPerOp)}  ${f.label}`,
    )
  }
}

main()
