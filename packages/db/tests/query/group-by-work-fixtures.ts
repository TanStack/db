import {
  createLiveQueryCollection,
  eq,
  include,
} from '../../src/query/index.js'
import { createCollection } from '../../src/collection/index.js'
import { count } from '../../src/query/builder/functions.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'

// Counters wrap only the synchronous source commit and are always restored
// before the production driver reads or compares the published result.
const iteratorPrototypes = [
  Object.getPrototypeOf(new Map().values()),
  Object.getPrototypeOf(new Set().values()),
  Object.getPrototypeOf([][Symbol.iterator]()),
] as Array<{ next: (this: Iterator<unknown>) => IteratorResult<unknown> }>
const arrayCallbackMethods = [
  `map`,
  `filter`,
  `forEach`,
  `reduce`,
  `some`,
  `every`,
] as const

export function countIteratorSteps(run: () => void): number {
  let steps = 0
  const nexts = iteratorPrototypes.map((prototype) => prototype.next)
  const arrayMethods = arrayCallbackMethods.map(
    (name) => Array.prototype[name] as (...args: Array<unknown>) => unknown,
  )
  iteratorPrototypes.forEach((prototype, index) => {
    const next = nexts[index]!
    prototype.next = function (this: Iterator<unknown>) {
      steps++
      return next.call(this)
    }
  })
  arrayCallbackMethods.forEach((name, index) => {
    const method = arrayMethods[index]!
    ;(Array.prototype as any)[name] = function (
      this: Array<unknown>,
      ...args: Array<unknown>
    ) {
      steps += this.length
      return method.apply(this, args)
    }
  })
  try {
    run()
  } finally {
    iteratorPrototypes.forEach((prototype, index) => {
      prototype.next = nexts[index]!
    })
    arrayCallbackMethods.forEach((name, index) => {
      ;(Array.prototype as any)[name] = arrayMethods[index]
    })
  }
  return steps
}

export async function groupByCommitSteps(size: number) {
  const source = createCollection(
    mockSyncCollectionOptions<{ id: number; value: number }>({
      id: `group-reduce-work-${size}`,
      getKey: (row) => row.id,
      initialData: Array.from({ length: size }, (_, id) => ({ id, value: 1 })),
    }),
  )
  const buildGrouped = () =>
    createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .groupBy(({ row }) => row.value)
        .select(({ row }) => ({ value: row.value, count: count(row.id) })),
    )
  let grouped: ReturnType<typeof buildGrouped> | undefined
  return withOracleCleanup(async () => {
    grouped = buildGrouped()
    await grouped.preload()
    return ([`insert`, `delete`] as const).map((type) => {
      const steps = countIteratorSteps(() => {
        source.utils.begin()
        source.utils.write({
          type,
          value: { id: size, value: 1 },
        })
        source.utils.commit()
      })
      const groups = grouped!.toArray
      return {
        steps,
        count: groups[0]?.count,
        groupValues: groups.map(({ value }) => value),
      }
    })
  }, [() => grouped?.cleanup(), () => source.cleanup()])
}

type Issue = { id: number; title: string }
type Comment = { id: number; issueId: number | null }

export function createCommentCount(size: number) {
  const issues = createCollection(
    mockSyncCollectionOptions<Issue>({
      id: `include-reduce-issues-${size}-${Math.random()}`,
      getKey: (row) => row.id,
      initialData: [
        { id: 1, title: `one` },
        { id: 2, title: `two` },
      ],
    }),
  )
  const comments = createCollection(
    mockSyncCollectionOptions<Comment>({
      id: `include-reduce-comments-${size}-${Math.random()}`,
      getKey: (row) => row.id,
      initialData: Array.from({ length: size }, (_, id) => ({
        id,
        issueId: 1,
      })),
    }),
  )
  const counts = createLiveQueryCollection((q) =>
    q.from({ issue: issues }).select(({ issue }) => ({
      id: issue.id,
      title: issue.title,
      comments: include(
        q
          .from({ comment: comments })
          .where(({ comment }) => eq(comment.issueId, issue.id))
          .select(({ comment }) => ({ n: count(comment.id) })),
      ),
    })),
  )
  const write = (
    collection: typeof issues | typeof comments,
    type: `insert` | `update` | `delete`,
    value: Issue | Comment,
  ) => {
    collection.utils.begin()
    collection.utils.write({ type, value } as never)
    collection.utils.commit()
  }
  const commentCount = (issueId: number): number | undefined =>
    (
      counts.get(issueId) as
        { comments: { toArray: Array<{ n: number }> } } | undefined
    )?.comments.toArray[0]?.n
  return { issues, comments, counts, write, commentCount }
}
