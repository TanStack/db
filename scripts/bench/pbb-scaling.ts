/**
 * Property-Based Benchmark (PBB) for TanStack DB scaling laws.
 *
 * Uses fast-check to generate combinations of:
 *   (queryShape × joinType × selectShape × sortField × indexMode × mutationMode × mutationSide × mutationKind × batchSize)
 * and measures each scenario at two scales (N=200 and N=2,000 — a 10× jump).
 *
 * Flags scaling cliffs:
 *   - Indexed incremental write ratio (N=2000 / N=200) > 4.5×  → hidden O(N) scan
 *   - Bulk sync hydration ratio (N=2000 / N=200)       > 18×   → hidden O(N²) hydration
 *
 * Run via production bundle:
 *   node scripts/bench/production.mjs scripts/bench/pbb-scaling.ts [--runs=40] [--seed=42]
 */
import fc from 'fast-check'
import {
  BTreeIndex,
  count,
  createCollection,
  createLiveQueryCollection,
  createTransaction,
  eq,
  include,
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

type QueryKind = `flat` | `join` | `groupBy` | `include`
type JoinKind = `inner` | `left`
type SelectKind = `flat` | `spread` | `nested`
type SortField = `createdAt` | `title`
type IndexMode = `manual` | `none`
type MutationMode = `synced` | `optimistic`
type MutationSide = `left` | `right`
type MutationKind = `nonKeyUpdate` | `keyUpdate` | `delete`
type BatchSize = 1 | 10

type Scenario = {
  queryKind: QueryKind
  joinKind: JoinKind
  selectKind: SelectKind
  sortField: SortField
  indexMode: IndexMode
  mutationMode: MutationMode
  mutationSide: MutationSide
  mutationKind: MutationKind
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
    autoIndex: `off`,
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

function buildQuery(
  scenario: Scenario,
  issues: ManualCollection<Issue, number>,
  users: ManualCollection<User, number>,
  comments: ManualCollection<Comment, number>,
) {
  if (scenario.queryKind === `groupBy`) {
    return createLiveQueryCollection((q) =>
      q
        .from({ issue: issues })
        .groupBy(({ issue }) => issue.status)
        .select(({ issue }) => ({
          status: issue.status,
          total: count(issue.id),
        })),
    )
  }

  if (scenario.queryKind === `include`) {
    return createLiveQueryCollection((q) =>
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
    )
  }

  if (scenario.queryKind === `join`) {
    return createLiveQueryCollection((q) => {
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
        return ordered.select(({ issue, author }) => ({
          id: issue.id,
          meta: { title: issue.title, authorName: author.name },
        }))
      }
      return ordered.select(({ issue, author }) => ({
        id: issue.id,
        title: issue.title,
        createdAt: issue.createdAt,
        authorName: author.name,
      }))
    })
  }

  // flat
  return createLiveQueryCollection((q) => {
    const base = q
      .from({ issue: issues })
      .where(({ issue }) => eq(issue.status, `open`))
    const ordered =
      scenario.sortField === `title`
        ? base.orderBy(({ issue }) => issue.title, `asc`).limit(50)
        : base.orderBy(({ issue }) => issue.createdAt, `desc`).limit(50)

    if (scenario.selectKind === `spread`) {
      return ordered.select(({ issue }) => ({
        ...issue,
        extra: issue.updateTick,
      }))
    }
    if (scenario.selectKind === `nested`) {
      return ordered.select(({ issue }) => ({
        id: issue.id,
        meta: { title: issue.title, createdAt: issue.createdAt },
      }))
    }
    return ordered.select(({ issue }) => ({
      id: issue.id,
      title: issue.title,
      createdAt: issue.createdAt,
    }))
  })
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function median(values: Array<number>): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!
}

async function measureAtScale(
  scenario: Scenario,
  n: number,
): Promise<{ hydrateMs: number; writeMs: number }> {
  const usersData: Array<User> = Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    name: `User ${String(i + 1).padStart(5, `0`)}`,
    reputation: (i * 13) % 10_000,
  }))
  const issuesData: Array<Issue> = Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    status: (i + 1) % 3 === 0 ? `closed` : `open`,
    authorId: 1 + ((i + 1) % n),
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

  const issues = makeManualCollection<Issue, number>(`pbb-issues`, (r) => r.id)
  const users = makeManualCollection<User, number>(`pbb-users`, (r) => r.id)
  const comments = makeManualCollection<Comment, number>(
    `pbb-comments`,
    (r) => r.id,
  )

  if (scenario.indexMode === `manual`) {
    issues.createIndex((r) => r.id)
    issues.createIndex((r) => r.status)
    issues.createIndex((r) => r.authorId)
    issues.createIndex((r) => r.createdAt)
    issues.createIndex((r) => r.title)
    users.createIndex((r) => r.id)
    if (scenario.queryKind === `include`) {
      comments.createIndex((r) => r.issueId)
      comments.createIndex((r) => r.createdAt)
    }
  }

  const query = buildQuery(scenario, issues, users, comments)
  const preloadPromise = query.preload()

  const h0 = performance.now()
  bulkSync(users, usersData)
  bulkSync(issues, issuesData)
  if (commentsData.length > 0) bulkSync(comments, commentsData)
  else comments.utils.markReady()
  await preloadPromise
  await flushMicrotasks()
  const hydrateMs = performance.now() - h0

  // Pick target issue IDs from the actual visible query window so both
  // `createdAt` (desc) and `title` (asc) queries mutate visible rows.
  const issueById = new Map(issuesData.map((r) => [r.id, r]))
  const userById = new Map(usersData.map((r) => [r.id, r]))
  const commentById = new Map(commentsData.map((r) => [r.id, r]))
  const visibleIds = query.toArray
    .map((row) => {
      const candidate = row as { id?: number; issue?: { id?: number } }
      return typeof candidate.id === `number`
        ? candidate.id
        : candidate.issue?.id
    })
    .filter((id): id is number => id !== undefined && issueById.has(id))
    .slice(0, scenario.batchSize)
  const targetIssueIds: Array<number> =
    visibleIds.length > 0
      ? visibleIds
      : issuesData
          .filter((r) => r.status === `open`)
          .slice(0, scenario.batchSize)
          .map((r) => r.id)
  const targetUserIds = targetIssueIds.map((id) => issueById.get(id)!.authorId)
  const targetCommentIds = commentsData
    .filter((c) => targetIssueIds.includes(c.issueId))
    .slice(0, scenario.batchSize)
    .map((c) => c.id)

  const runWrite = (iter: number): (() => void) => {
    const useRight =
      scenario.mutationSide === `right` &&
      (scenario.queryKind === `join` || scenario.queryKind === `include`)

    if (useRight && scenario.queryKind === `join`) {
      const uniqueUserIds = [...new Set(targetUserIds)]
      const prev = uniqueUserIds.map((id) => userById.get(id)!)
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
      targetCommentIds.length > 0
    ) {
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
                  authorId: 1 + (issue.authorId % n),
                  createdAt: issue.createdAt + 1,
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
              d.authorId = 1 + (d.authorId % n)
              d.createdAt += 1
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
  for (let i = 0; i < 6; i++) {
    const cleanup = runWrite(i)
    await flushMicrotasks()
    cleanup()
    await flushMicrotasks()
  }

  // Measure
  const samples: Array<number> = []
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now()
    const cleanup = runWrite(100 + i)
    await flushMicrotasks()
    samples.push(performance.now() - t0)
    cleanup()
    await flushMicrotasks()
  }

  await Promise.all([
    query.cleanup(),
    issues.cleanup(),
    users.cleanup(),
    comments.cleanup(),
  ])

  return { hydrateMs, writeMs: median(samples) }
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  queryKind: fc.constantFrom<QueryKind>(`flat`, `join`, `groupBy`, `include`),
  joinKind: fc.constantFrom<JoinKind>(`inner`, `left`),
  selectKind: fc.constantFrom<SelectKind>(`flat`, `spread`, `nested`),
  sortField: fc.constantFrom<SortField>(`createdAt`, `title`),
  indexMode: fc.constantFrom<IndexMode>(`manual`, `none`),
  mutationMode: fc.constantFrom<MutationMode>(`synced`, `optimistic`),
  mutationSide: fc.constantFrom<MutationSide>(`left`, `right`),
  mutationKind: fc.constantFrom<MutationKind>(
    `nonKeyUpdate`,
    `keyUpdate`,
    `delete`,
  ),
  batchSize: fc.constantFrom<BatchSize>(1, 10),
})

function formatScenario(s: Scenario): string {
  const q =
    s.queryKind === `join`
      ? `join(${s.joinKind},${s.selectKind},${s.sortField})`
      : s.queryKind === `flat`
        ? `flat(${s.selectKind},${s.sortField})`
        : s.queryKind
  return `${q} idx=${s.indexMode} ${s.mutationMode} ${s.mutationSide}.${s.mutationKind} x${s.batchSize}`
}

async function main() {
  const runsArg = process.argv.find((a) => a.startsWith(`--runs=`))
  const seedArg = process.argv.find((a) => a.startsWith(`--seed=`))
  const numRuns = runsArg ? Number(runsArg.split(`=`)[1]) : 40
  const seed = seedArg ? Number(seedArg.split(`=`)[1]) : 42

  const sampled = fc.sample(scenarioArb, { seed, numRuns })
  // Deduplicate formatted scenarios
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
    w200: number
    w2000: number
    writeRatio: number
    h200: number
    h2000: number
    hydrateRatio: number
    cliff: string
  }

  const findings: Array<Finding> = []
  console.log(
    `Running PBB across ${unique.length} generated scenarios (seed=${seed}, N=200 vs N=2000)...`,
  )

  for (const s of unique) {
    const small = await measureAtScale(s, 200)
    const large = await measureAtScale(s, 2_000)
    const writeRatio = large.writeMs / Math.max(small.writeMs, 0.01)
    const hydrateRatio = large.hydrateMs / Math.max(small.hydrateMs, 0.1)

    const flags: Array<string> = []
    // Only flag write scaling cliff if large write is actually >= 0.3ms
    if (writeRatio > 4.5 && large.writeMs >= 0.3) {
      flags.push(`WRITE_CLIFF(${writeRatio.toFixed(1)}×)`)
    }
    if (hydrateRatio > 18 && large.hydrateMs >= 10) {
      flags.push(`HYDRATE_CLIFF(${hydrateRatio.toFixed(1)}×)`)
    }
    findings.push({
      label: formatScenario(s),
      scenario: s,
      w200: small.writeMs,
      w2000: large.writeMs,
      writeRatio,
      h200: small.hydrateMs,
      h2000: large.hydrateMs,
      hydrateRatio,
      cliff: flags.join(` `),
    })
  }

  findings.sort((a, b) => b.writeRatio - a.writeRatio)
  console.log(`\n=== Top 15 by Write Scaling Ratio (N=2000 / N=200) ===`)
  for (const f of findings.slice(0, 15)) {
    console.log(
      `${f.writeRatio.toFixed(1).padStart(5)}×  w200=${f.w200.toFixed(3)}ms  w2000=${f.w2000.toFixed(3)}ms  hRatio=${f.hydrateRatio.toFixed(1)}×  ${f.label}  ${f.cliff}`,
    )
  }

  const cliffs = findings.filter((f) => f.cliff.length > 0)
  console.log(`\n=== Flagged Cliffs (${cliffs.length}/${findings.length}) ===`)
  for (const f of cliffs) {
    console.log(
      `${f.cliff.padEnd(22)} w200=${f.w200.toFixed(3)}ms → w2000=${f.w2000.toFixed(3)}ms | h200=${f.h200.toFixed(1)}ms → h2000=${f.h2000.toFixed(1)}ms | ${f.label}`,
    )
  }
}

main()
