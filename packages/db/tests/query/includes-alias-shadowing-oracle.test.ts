import { fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'
import {
  Query,
  add,
  coalesce,
  count,
  createLiveQueryCollection,
  eq,
  gt,
  isUndefined,
  multiply,
  toArray,
} from '../../src/query/index.js'
import { getQueryIR } from '../../src/query/builder/query-ir.js'
import { getQueryIdentity } from '../../src/query/ir-stable-identity.js'
import { optimizeQuery } from '../../src/query/optimizer.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { QueryCompilationError } from '../../src/errors.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { flushPromises } from '../utils.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import { createScopedSource } from './includes-scope-identity-oracle.js'
import {
  initialLocks,
  initialVotes,
  voteAt,
} from './includes-alias-shadowing-support.js'
import type { Observation } from '../oracle-config.js'
import type {
  ChildAlias,
  Context,
  Lock,
  Vote,
} from './includes-alias-shadowing-support.js'

/**
 * # Captured references survive alias shadowing
 *
 * Proposed revision of ARCHITECTURE.md §Identity and law 1: a structured
 * query may reuse an ancestor's alias. A reference captured by an earlier
 * callback still names its original source. A child source with that alias
 * remains the child, regardless of equality operand order or query placement.
 * The public row keeps the alias the user wrote; an implicit joined child has
 * that alias as a key. Same-scope and union-branch duplicates remain illegal.
 *
 * This finite oracle covers eager and on-demand children, direct and recursive
 * child plans, an implicit join, a child that returns the captured parent row
 * itself, and writes after initial publication. Each
 * ancestor/descendant source declaration starts from a fresh Query; a builder
 * may be placed in sibling include, QueryRef, union-branch, or joined-QueryRef
 * scopes without changing the rows. The
 * QueryRef and union paths use an inner captured name predicate beside a
 * required outer key correlation. Neither predicate implies the other. The
 * union has a nonempty right branch. It does not claim arbitrary expression
 * trees, callback equivalence under renaming, or every asynchronous acquisition
 * schedule. The primary scope oracle owns broader alias and source-history
 * generation.
 */

type Form = `direct` | `capturedRow` | `queryRef` | `union` | `joinedImplicit`
type OperandOrder = `childFirst` | `parentFirst`

// Collection rows expose these documented virtual fields in addition to the
// selected user fields. Their values are not part of this alias-scope law.
const rootVirtualKeys = [
  `$collectionId`,
  `$hasPendingWrites`,
  `$key`,
  `$origin`,
]

/**
 * Model: source roles, not aliases, decide the relation. Each current lock
 * receives votes whose lockId equals its id. Recursive forms also require
 * vote.lockName to equal lock.name in their left or only branch. The union's
 * right branch supplies vote 11 when its lockId matches, preserving
 * multiplicity if both branches select it. A joined implicit child also
 * contains the matching lock row. A child that returns the captured parent
 * row contributes that lock's id and name once per matching vote. Map replacement and deletion are the entire
 * legal write grammar; no production planner rule enters this model.
 */
function modelRows(
  locks: ReadonlyMap<number, Lock>,
  votes: ReadonlyMap<number, Vote>,
  form: Form,
  alias: ChildAlias,
) {
  return [...locks.values()]
    .map((lock) => {
      const childVotes = [
        ...[...votes.values()].filter(
          (vote) =>
            vote.lockId === lock.id &&
            ((form !== `queryRef` && form !== `union`) ||
              vote.lockName === lock.name),
        ),
        ...(form === `union`
          ? [...votes.values()].filter(
              (vote) => vote.id === 11 && vote.lockId === lock.id,
            )
          : []),
      ]
      return {
        keys: [...rootVirtualKeys, `children`, `id`],
        id: lock.id,
        children: childVotes
          .map((vote) =>
            form === `capturedRow`
              ? { id: lock.id, name: lock.name }
              : form === `joinedImplicit`
                ? {
                    keys: [alias, `other`].sort(),
                    sourceKeys: [
                      ...rootVirtualKeys,
                      `id`,
                      `lockId`,
                      `lockName`,
                    ],
                    id: vote.id,
                    lockId: vote.lockId,
                    lockName: vote.lockName,
                    otherKeys: [...rootVirtualKeys, `id`, `name`],
                    otherId: lock.id,
                    otherName: lock.name,
                  }
                : { keys: [`id`, `lockId`], id: vote.id, lockId: vote.lockId },
          )
          .sort((a, b) => a.id - b.id),
      }
    })
    .sort((a, b) => a.id - b.id)
}

/**
 * Observation: inspect every enumerable public key and the row values at the
 * root and child. Sorting only removes unspecified row order; multiplicity is
 * retained. The comparison runs after preload and after each committed write.
 */
function observedRows(
  live: ReturnType<typeof createLiveQueryCollection>,
  form: Form,
  alias: ChildAlias,
) {
  return live.toArray
    .map((row) => ({
      keys: Object.keys(row).sort(),
      id: row.id as number,
      children: (row.children as Array<Context>)
        .map((child) => {
          // Virtual-field presence on a returned source row is not this law;
          // the lock's own id and name show which source the capture read.
          if (form === `capturedRow`)
            return { id: child.id as number, name: child.name as string }
          if (form !== `joinedImplicit`) {
            return {
              keys: Object.keys(child).sort(),
              id: child.id as number,
              lockId: child.lockId as number,
            }
          }
          const source = child[alias] as Vote
          const other = child.other as Lock
          return {
            keys: Object.keys(child).sort(),
            sourceKeys: Object.keys(source).sort(),
            id: source.id,
            lockId: source.lockId,
            lockName: source.lockName,
            otherKeys: Object.keys(other).sort(),
            otherId: other.id,
            otherName: other.name,
          }
        })
        .sort((a, b) => a.id - b.id),
    }))
    .sort((a, b) => a.id - b.id)
}

/**
 * The check: after each committed write, the public rows of the live query
 * must equal the model's rows for the same source roles. The model's maps
 * track the same writes the driver makes.
 */
function expectRowsFollowModel(
  live: ReturnType<typeof createLiveQueryCollection>,
  modelLocks: ReadonlyMap<number, Lock>,
  modelVotes: ReadonlyMap<number, Vote>,
  form: Form,
  alias: ChildAlias,
  checkpoint: string,
) {
  oracleAssertion(`captured source rows at ${checkpoint}`, () =>
    expect(observedRows(live, form, alias), checkpoint).toEqual(
      modelRows(modelLocks, modelVotes, form, alias),
    ),
  )
}

/** The driver builds through the public Query and live Collection entry points. */
function buildQuery(
  form: Form,
  alias: ChildAlias,
  order: OperandOrder,
  locks: ReturnType<typeof createScopedSource<Lock>>,
  votes: ReturnType<typeof createScopedSource<Vote>>,
) {
  return new Query()
    .from({ lock: locks.collection })
    .select(({ lock: parent }) => {
      const correlated = (child: Vote) =>
        order === `childFirst`
          ? eq(child.lockId, parent.id)
          : eq(parent.id, child.lockId)
      const capturedName = (child: Vote) =>
        order === `childFirst`
          ? eq(child.lockName, parent.name)
          : eq(parent.name, child.lockName)
      const base = () =>
        new Query()
          .from({ [alias]: votes.collection })
          .where((context: Context) => correlated(voteAt(context, alias)))

      const children = (() => {
        if (form === `capturedRow`) return toArray(base().select(() => parent))
        if (form === `direct`)
          return toArray(
            base().select((context: Context) => ({
              id: voteAt(context, alias).id,
              lockId: voteAt(context, alias).lockId,
            })),
          )
        if (form === `queryRef`) {
          const inner = new Query()
            .from({ [alias]: votes.collection })
            .where((context: Context) => capturedName(voteAt(context, alias)))
            .select((context: Context) => ({
              id: voteAt(context, alias).id,
              lockId: voteAt(context, alias).lockId,
            }))
          return toArray(
            new Query()
              .from({ nested: inner })
              .where(({ nested }) => eq(nested.lockId, parent.id))
              .select(({ nested }) => ({
                id: nested.id,
                lockId: nested.lockId,
              })),
          )
        }
        if (form === `union`) {
          const left = new Query()
            .from({ [alias]: votes.collection })
            .where((context: Context) => capturedName(voteAt(context, alias)))
            .select((context: Context) => ({
              id: voteAt(context, alias).id,
              lockId: voteAt(context, alias).lockId,
            }))
          const right = new Query()
            .from({ otherVote: votes.collection })
            .where(({ otherVote }) => eq(otherVote.id, 11))
            .select(({ otherVote }) => ({
              id: otherVote.id,
              lockId: otherVote.lockId,
            }))
          return toArray(
            new Query()
              .unionAll(left, right)
              .innerJoin({ anchor: locks.collection }, ({ lockId, anchor }) =>
                eq(lockId, anchor.id),
              )
              .where(({ anchor }) => eq(anchor.id, parent.id))
              .select(({ id, lockId }) => ({ id, lockId })),
          )
        }
        return toArray(
          base().innerJoin({ other: locks.collection }, (context: Context) =>
            eq(voteAt(context, alias).lockId, (context.other as Lock).id),
          ),
        )
      })()
      return { id: parent.id, children }
    })
}

/**
 * The bounded grammar crosses the reported shadowed spelling with a renamed
 * control, both equality orders, and two source modes. The QueryRef's outer
 * lockId filter cannot imply its inner lockName filter. The union's outer join
 * and filter also use lockId; its right branch contributes vote 11 without
 * the inner name predicate. The forms keep the same finite writes at every
 * checkpoint. A union with duplicate branch aliases is outside the legal
 * grammar and has its own rejection witness.
 */
function expectedVoteIds(votes: ReadonlyArray<Vote>, lockId: number) {
  return votes
    .filter((vote) => vote.lockId === lockId)
    .map((vote) => ({ id: vote.id }))
    .sort((a, b) => a.id - b.id)
}

function expectedReports(
  employeeRows: ReadonlyMap<number, { id: number; managerId: number }>,
  placement: `queryRef` | `union` | `joined`,
) {
  return [
    ...employeeRows.values(),
    ...(placement === `union` ? [{ id: 4, managerId: 0 }] : []),
  ]
    .map(({ id }) => ({
      id,
      reports: [...employeeRows.values()]
        .filter((row) => row.managerId === id)
        .map((row) => row.id)
        .sort(),
    }))
    .sort((a, b) => a.id - b.id)
}

function expectedChildIdsByParent(
  rows: ReadonlyArray<{ id: number; parentId: number }>,
) {
  return rows.map((parent) => ({
    id: parent.id,
    children: rows
      .filter((child) => child.parentId === parent.id)
      .map((child) => child.id)
      .sort(),
  }))
}

function expectedLockChildren(
  locks: ReadonlyArray<Lock>,
  currentVotes: ReadonlyMap<number, Vote>,
) {
  return locks.map((lock) => {
    const members = [...currentVotes.values()]
      .filter((vote) => vote.lockId === lock.id)
      .sort((a, b) => a.id - b.id)
    return {
      id: lock.id,
      children: members.map((member) => ({
        id: member.id,
        siblings: members.map((sibling) => sibling.id),
      })),
    }
  })
}

describe(`captured alias scope oracle`, () => {
  const capturedScopeCells = (
    [`direct`, `capturedRow`, `queryRef`, `union`, `joinedImplicit`] as const
  ).flatMap((form) =>
    ([`lock`, `vote`] as const).flatMap((alias) =>
      ([`childFirst`, `parentFirst`] as const).flatMap((order) =>
        ([`eager`, `onDemand`] as const).map((mode) => ({
          form,
          alias,
          order,
          mode,
        })),
      ),
    ),
  )

  // The former test body, unchanged.
  async function judgeCapturedScope({
    form,
    alias,
    order,
    mode,
  }: (typeof capturedScopeCells)[number]): Promise<void> {
    const locks = createScopedSource(`shadow-locks`, initialLocks, `eager`)
    const votes = createScopedSource(`shadow-votes`, initialVotes, mode)
    const modelLocks = new Map(initialLocks.map((row) => [row.id, row]))
    const modelVotes = new Map(initialVotes.map((row) => [row.id, row]))
    const live = createLiveQueryCollection({
      query: buildQuery(form, alias, order, locks, votes),
    })
    await withHistoryCleanup(
      async () => {
        await live.preload()
        const check = (checkpoint: string) =>
          expectRowsFollowModel(
            live,
            modelLocks,
            modelVotes,
            form,
            alias,
            checkpoint,
          )
        check(`initial publication`)

        const addedVote = { id: 13, lockId: 2, lockName: `A` }
        votes.put(addedVote)
        modelVotes.set(addedVote.id, addedVote)
        check(`child insert`)

        const addedLock = { id: 3, name: `C` }
        locks.put(addedLock)
        modelLocks.set(addedLock.id, addedLock)
        check(`parent insert`)

        const newChild = { id: 14, lockId: 3, lockName: `C` }
        votes.put(newChild)
        modelVotes.set(newChild.id, newChild)
        check(`child insert after parent insert`)

        const movedVote = { id: 11, lockId: 2, lockName: `B` }
        votes.put(movedVote)
        modelVotes.set(movedVote.id, movedVote)
        check(`child moves between parents`)

        votes.remove(12)
        modelVotes.delete(12)
        check(`child delete`)

        locks.remove(1)
        modelLocks.delete(1)
        check(`parent delete`)
      },
      () => [
        () => live.cleanup(),
        () => locks.collection.cleanup(),
        () => votes.collection.cleanup(),
      ],
    )
  }

  const capturedScopeLaw = `Exact rows follow source roles for every captured-alias form, alias, write order, and loading mode.`

  oracleProperty({
    id: `includes-alias-shadowing.captured-scope`,
    law: {
      statement: capturedScopeLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: capturedScopeCells,
    label: ({ form, alias, order, mode }) =>
      `${form}, ${alias}, ${order}, ${mode}: exact rows follow source roles`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(capturedScopeLaw, plan, observe, () =>
        judgeCapturedScope(plan),
      ),
    check: forwardAssertionJudgment,
  })

  // The former test body, unchanged.
  async function judgeTwoIncludePositions(): Promise<void> {
    const locks = createScopedSource(`reuse-locks`, initialLocks, `eager`)
    const votes = createScopedSource(`reuse-votes`, initialVotes, `eager`)
    const live = createLiveQueryCollection({
      query: new Query()
        .from({ lock: locks.collection })
        .select(({ lock: parent }) => {
          const child = new Query()
            .from({ lock: votes.collection })
            .where(({ lock: vote }) => eq(vote.lockId, parent.id))
            .select(({ lock: vote }) => ({ id: vote.id }))
          return {
            id: parent.id,
            first: toArray(child),
            second: toArray(child),
          }
        }),
    })
    await withHistoryCleanup(
      async () => {
        await live.preload()
        for (const row of live.toArray) {
          const expected = expectedVoteIds(initialVotes, row.id)
          expect(Object.keys(row).sort()).toEqual([
            ...rootVirtualKeys,
            `first`,
            `id`,
            `second`,
          ])
          expect(
            row.first
              .map((vote) => ({ id: vote.id }))
              .sort((a, b) => a.id - b.id),
          ).toEqual(expected)
          expect(
            row.second
              .map((vote) => ({ id: vote.id }))
              .sort((a, b) => a.id - b.id),
          ).toEqual(expected)
        }
        expect(live.toArray).toHaveLength(initialLocks.length)
      },
      () => [
        () => live.cleanup(),
        () => locks.collection.cleanup(),
        () => votes.collection.cleanup(),
      ],
    )
  }

  const twoIncludePositionsLaw = `One captured child plan remains correct in two include positions.`

  oracleProperty({
    id: `includes-alias-shadowing.two-include-positions`,
    law: {
      statement: twoIncludePositionsLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: [
      `one captured child plan remains correct in two include positions`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(twoIncludePositionsLaw, plan, observe, () =>
        judgeTwoIncludePositions(),
      ),
    check: forwardAssertionJudgment,
  })

  /**
   * A QueryRef, union branch, or joined QueryRef used by the containing query
   * is a sibling of that query's include child. ARCHITECTURE.md §Identity
   * permits placing one builder in both sibling scopes. The plain-row model
   * gives each visible manager the current employees whose managerId equals
   * that manager's id. The joined placement has one manager without a helper
   * match, so the join must participate in the public result. Reusing the
   * builder cannot change admission or rows.
   *
   * The finite grammar crosses the three parent operand positions and two
   * controlled source modes. Construction must accept the plan; preload and
   * a managerId update must publish exact report IDs. The adjacent rejection
   * cells below retain the actual ancestor/descendant boundary.
   */
  const sharedSiblingBuilderCells = (
    [`queryRef`, `union`, `joined`] as const
  ).flatMap((placement) =>
    ([`eager`, `onDemand`] as const).map((mode) => ({ placement, mode })),
  )

  // The former test body, unchanged.
  async function judgeSharedSiblingBuilder({
    placement,
    mode,
  }: (typeof sharedSiblingBuilderCells)[number]): Promise<void> {
    type Employee = { id: number; managerId: number }
    const employeeRows = new Map<number, Employee>([
      [1, { id: 1, managerId: 0 }],
      [2, { id: 2, managerId: 1 }],
      [3, { id: 3, managerId: 1 }],
    ])
    const employees = createScopedSource(
      `sibling-employee-${placement}-${mode}`,
      [...employeeRows.values()],
      mode,
    )
    const extra = createScopedSource(
      `sibling-extra-${placement}-${mode}`,
      [{ id: 4, managerId: 0 }],
      mode,
    )
    const managers = createScopedSource(
      `sibling-manager-${placement}-${mode}`,
      [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 99 }],
      `eager`,
    )
    employees.collection.createIndex((row) => row.managerId, {
      indexType: BasicIndex,
    })
    const shared = new Query()
      .from({ employee: employees.collection })
      .select(({ employee }) => ({
        id: employee.id,
        managerId: employee.managerId,
      }))
    const reportsFor = (manager: { id: number }) => ({
      id: manager.id,
      reports: toArray(
        new Query()
          .from({ report: shared })
          .where(({ report }) => eq(report.managerId, manager.id))
          .select(({ report }) => ({ id: report.id })),
      ),
    })
    const build = () => {
      if (placement === `union`) {
        const other = new Query()
          .from({ other: extra.collection })
          .select(({ other: row }) => ({
            id: row.id,
            managerId: row.managerId,
          }))
        return createLiveQueryCollection({
          query: new Query()
            .from({ manager: new Query().unionAll(shared, other) })
            .select(({ manager }) =>
              reportsFor(manager as unknown as Employee),
            ),
        })
      }
      if (placement === `joined`) {
        return createLiveQueryCollection({
          query: new Query()
            .from({ manager: managers.collection })
            .innerJoin({ helper: shared }, ({ manager, helper }) =>
              eq(manager.id, helper.id),
            )
            .select(({ manager }) =>
              reportsFor(manager as unknown as Employee),
            ),
        })
      }
      return createLiveQueryCollection({
        query: new Query()
          .from({ manager: shared })
          .select(({ manager }) => reportsFor(manager as unknown as Employee)),
      })
    }

    const observe = (live: ReturnType<typeof build>) =>
      live.toArray
        .map(({ id, reports }) => ({
          id,
          reports: reports.map(({ id: reportId }) => reportId).sort(),
        }))
        .sort((a, b) => a.id - b.id)
    const model = () => expectedReports(employeeRows, placement)
    let live: ReturnType<typeof build> | undefined
    await withHistoryCleanup(
      async () => {
        expect(() => {
          live = build()
        }).not.toThrow()
        await live!.preload()
        expect(observe(live!), `initial publication`).toEqual(model())

        const moved = { id: 3, managerId: 2 }
        employeeRows.set(3, moved)
        employees.put(moved)
        await flushPromises()
        expect(observe(live!), `employee changes manager`).toEqual(model())
      },
      () => [
        () => live?.cleanup(),
        () => employees.collection.cleanup(),
        () => extra.collection.cleanup(),
        () => managers.collection.cleanup(),
      ],
    )
  }

  const sharedSiblingBuilderLaw = `A shared QueryRef, union, or joined builder remains legal and correct in a sibling include.`

  oracleProperty({
    id: `includes-alias-shadowing.shared-sibling-builder`,
    law: {
      statement: sharedSiblingBuilderLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: sharedSiblingBuilderCells,
    label: ({ placement, mode }) =>
      `a shared ${placement} builder remains legal in a sibling include with ${mode} sources`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(sharedSiblingBuilderLaw, plan, observe, () =>
        judgeSharedSiblingBuilder(plan),
      ),
    check: forwardAssertionJudgment,
  })

  /**
   * The inner QueryRef owns a different lexical scope from the include that
   * contains it. Its declarations cannot classify the captured parent ref as
   * child-local, even when both scopes read the same Collection.
   * The plain model groups each current row by parentId after preload and a
   * source update; it never consults the builder's binding IDs.
   */
  // The former test body, unchanged.
  async function judgeFreshInnerQueryref(): Promise<void> {
    const rows = [
      { id: 1, parentId: 1 },
      { id: 2, parentId: 1 },
    ]
    const source = createScopedSource(`nested-reuse`, rows, `eager`)
    const base = new Query().from({ n: source.collection })
    const live = createLiveQueryCollection({
      query: base.select(({ n: parent }) => ({
        id: parent.id,
        children: toArray(
          new Query()
            .from({
              inner: new Query()
                .from({ n: source.collection })
                .select(({ n }) => ({
                  id: n.id,
                  parentId: n.parentId,
                })),
            })
            .where(({ inner }) => eq(inner.parentId, parent.id))
            .select(({ inner }) => ({ id: inner.id })),
        ),
      })),
    })
    const check = () =>
      expect(
        live.toArray
          .map(({ id, children }) => ({
            id,
            children: children.map((child) => child.id).sort(),
          }))
          .sort((a, b) => a.id - b.id),
      ).toEqual(expectedChildIdsByParent(rows))
    await withHistoryCleanup(
      async () => {
        await live.preload()
        check()
        const moved = { id: 2, parentId: 2 }
        source.put(moved)
        rows[1] = moved
        check()
      },
      () => [() => live.cleanup(), () => source.collection.cleanup()],
    )
  }

  const freshInnerQueryrefLaw = `Fresh inner QueryRef declarations do not impersonate a captured parent.`

  oracleProperty({
    id: `includes-alias-shadowing.fresh-inner-queryref`,
    law: {
      statement: freshInnerQueryrefLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: [
      `fresh inner QueryRef declarations do not impersonate a captured parent`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(freshInnerQueryrefLaw, plan, observe, () =>
        judgeFreshInnerQueryref(),
      ),
    check: forwardAssertionJudgment,
  })

  // The former test body, unchanged.
  async function judgeLocalEqualityShadow(): Promise<void> {
    const locks = createScopedSource(
      `local-equality-locks`,
      initialLocks,
      `eager`,
    )
    const votes = createScopedSource(
      `local-equality-votes`,
      initialVotes,
      `eager`,
    )
    const live = createLiveQueryCollection({
      query: new Query()
        .from({ lock: locks.collection })
        .select(({ lock: parent }) => ({
          id: parent.id,
          children: toArray(
            new Query()
              .from({ lock: votes.collection })
              .innerJoin(
                { other: locks.collection },
                ({ lock: child, other }) => eq(child.lockId, other.id),
              )
              .where(({ lock: child, other }) => eq(child.lockId, other.id))
              .where(({ lock: child }) => eq(child.lockId, parent.id))
              .select(({ lock: child }) => ({
                id: child.id,
                lockId: child.lockId,
              })),
          ),
        })),
    })
    await withHistoryCleanup(
      async () => {
        await live.preload()
        expect(observedRows(live, `direct`, `lock`)).toEqual(
          modelRows(
            new Map(initialLocks.map((row) => [row.id, row])),
            new Map(initialVotes.map((row) => [row.id, row])),
            `direct`,
            `lock`,
          ),
        )
      },
      () => [
        () => live.cleanup(),
        () => locks.collection.cleanup(),
        () => votes.collection.cleanup(),
      ],
    )
  }

  const localEqualityShadowLaw = `A local child equality cannot impersonate a shadowed correlation.`

  oracleProperty({
    id: `includes-alias-shadowing.local-equality-shadow`,
    law: {
      statement: localEqualityShadowLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: [
      `a local child equality cannot impersonate a shadowed correlation`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(localEqualityShadowLaw, plan, observe, () =>
        judgeLocalEqualityShadow(),
      ),
    check: forwardAssertionJudgment,
  })

  // The former test body, unchanged.
  async function judgeGrandparentCapture(): Promise<void> {
    const locks = createScopedSource(`nested-locks`, initialLocks, `eager`)
    const votes = createScopedSource(`nested-votes`, initialVotes, `eager`)
    const currentVotes = new Map(initialVotes.map((vote) => [vote.id, vote]))
    const live = createLiveQueryCollection({
      query: new Query()
        .from({ lock: locks.collection })
        .select(({ lock: grandparent }) => ({
          id: grandparent.id,
          children: toArray(
            new Query()
              .from({ vote: votes.collection })
              .where(({ vote }) => eq(vote.lockId, grandparent.id))
              .select(({ vote: parent }) => ({
                id: parent.id,
                siblings: toArray(
                  new Query()
                    .from({ lock: votes.collection })
                    .where(({ lock: child }) =>
                      eq(child.lockId, grandparent.id),
                    )
                    .select(({ lock: child }) => ({ id: child.id })),
                ),
              })),
          ),
        })),
    })
    const check = () => {
      const expected = expectedLockChildren(initialLocks, currentVotes)
      const actual = live.toArray
        .map((lock) => ({
          id: lock.id,
          children: lock.children
            .map((child) => ({
              id: child.id,
              siblings: child.siblings.map((sibling) => sibling.id).sort(),
            }))
            .sort((a, b) => a.id - b.id),
        }))
        .sort((a, b) => a.id - b.id)
      expect(actual).toEqual(expected)
    }
    await withHistoryCleanup(
      async () => {
        await live.preload()
        check()
        const added = { id: 13, lockId: 2, lockName: `A` }
        votes.put(added)
        currentVotes.set(added.id, added)
        check()
      },
      () => [
        () => live.cleanup(),
        () => locks.collection.cleanup(),
        () => votes.collection.cleanup(),
      ],
    )
  }

  const grandparentCaptureLaw = `A nested include can capture its grandparent beside a shadowed child.`

  oracleProperty({
    id: `includes-alias-shadowing.grandparent-capture`,
    law: {
      statement: grandparentCaptureLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: [
      `a nested include can capture its grandparent beside a shadowed child`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(grandparentCaptureLaw, plan, observe, () =>
        judgeGrandparentCapture(),
      ),
    check: forwardAssertionJudgment,
  })

  /**
   * Spread model: the parent and child have deliberately different labels and
   * profile tags. A captured parent spread contributes the parent's value at
   * both the initial and update checkpoints, whether the child shadows its
   * alias or has a distinct name. The child id remains local to the child.
   * This tests whole-row and nested-path spread lowering separately from
   * ordinary scalar PropRefs in the generated matrix above.
   */
})

/**
 * ARCHITECTURE.md §Identity and law 1 requires an outer source filter to stay
 * with that source's lexical binding. Renaming a child source cannot change
 * the rows admitted by its on-demand provider.
 * The model below reads plain parent and child maps; it has no aliases or
 * provider predicates. The grammar crosses a QueryRef join and a direct
 * include, shadowed and renamed child aliases, eager and on-demand sources,
 * and child IDs that either agree or disagree with the outer filter literal.
 * The public comparison is made after preload, before cleanup can change rows.
 */
describe(`outer filters stay with their source under alias shadowing`, () => {
  type Parent = { id: number; linkId: number }
  type Child = { id: number; linkId: number }
  type PlacementForm = `join` | `include`

  const model = (
    form: PlacementForm,
    parents: ReadonlyMap<number, Parent>,
    children: ReadonlyMap<number, Child>,
  ) =>
    [...parents.values()]
      .filter((parent) => parent.id === 1)
      .map((parent) =>
        form === `join`
          ? { id: parent.id, joinedId: children.get(parent.linkId)?.id }
          : {
              id: parent.id,
              children: [...children.values()]
                .filter((child) => child.linkId === parent.id)
                .map((child) => child.id),
            },
      )

  const outerFilterRolesCells = ([`join`, `include`] as const).flatMap((form) =>
    ([`eager`, `onDemand`] as const).flatMap((mode) =>
      ([1, 2] as const).map((childId) => ({ form, mode, childId })),
    ),
  )

  // The former test body, unchanged.
  async function judgeOuterFilterRoles({
    form,
    mode,
    childId,
  }: (typeof outerFilterRolesCells)[number]): Promise<void> {
    const parentRow = { id: 1, linkId: childId }
    const childRow = { id: childId, linkId: 1 }
    const expected = model(
      form,
      new Map([[parentRow.id, parentRow]]),
      new Map([[childRow.id, childRow]]),
    )
    const cases = ([`u`, `v`] as const).map((alias) => {
      const parents = createScopedSource(
        `outer-filter-parent-${form}-${mode}-${childId}-${alias}`,
        [parentRow],
        mode,
      )
      const children = createScopedSource(
        `outer-filter-child-${form}-${mode}-${childId}-${alias}`,
        [childRow],
        mode,
      )
      children.collection.createIndex((child) => child.id, {
        indexType: BasicIndex,
      })
      const childQuery = new Query()
        .from({ [alias]: children.collection })
        .select((context: Context) => ({
          id: (context[alias] as Child).id,
          linkId: (context[alias] as Child).linkId,
        }))
      const root = new Query()
        .from({ u: parents.collection })
        .where(({ u }) => eq(u.id, 1))
      const live =
        form === `join`
          ? createLiveQueryCollection({
              query: root
                .leftJoin({ w: childQuery }, ({ u, w }) => eq(u.linkId, w.id))
                .select(({ u, w }) => ({ id: u.id, joinedId: w.id })),
            })
          : createLiveQueryCollection({
              query: root.select(({ u: parent }) => ({
                id: parent.id,
                children: toArray(
                  new Query()
                    .from({ [alias]: children.collection })
                    .where((context: Context) =>
                      eq((context[alias] as Child).linkId, parent.id),
                    )
                    .select((context: Context) => ({
                      id: (context[alias] as Child).id,
                    })),
                ),
              })),
            })
      return {
        alias,
        parents,
        children,
        live,
      }
    })

    await withHistoryCleanup(
      async () => {
        for (const entry of cases) {
          await entry.live.preload()
          const rows = [...entry.live.toArray].map((row) =>
            form === `join`
              ? {
                  id: row.id,
                  joinedId: (row as { joinedId?: number }).joinedId,
                }
              : {
                  id: row.id,
                  children: (
                    row as { children: Array<{ id: number }> }
                  ).children.map((child) => child.id),
                },
          )
          expect(rows, `${entry.alias}: public rows`).toEqual(expected)
          if (mode === `onDemand`) {
            expect(
              entry.children.collection.toArray.map((child) => child.id),
              `${entry.alias}: child provider admission`,
            ).toEqual([childId])
          }
        }
      },
      () =>
        cases.flatMap((entry) => [
          () => entry.live.cleanup(),
          () => entry.parents.collection.cleanup(),
          () => entry.children.collection.cleanup(),
        ]),
    )
  }

  const outerFilterRolesLaw = `Outer filters stay with their source under alias shadowing, so projected rows follow source roles.`

  oracleProperty({
    id: `includes-alias-shadowing.outer-filter-roles`,
    law: {
      statement: outerFilterRolesLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: outerFilterRolesCells,
    label: ({ form, mode, childId }) =>
      `${form}, ${mode}, child ID ${childId}: projected rows follow source roles`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(outerFilterRolesLaw, plan, observe, () =>
        judgeOuterFilterRoles(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * ARCHITECTURE.md §Identity and law 1 requires a projected parent field to
 * remain parent-dependent through a child QueryRef.
 * The model includes a child when its parent has rank A, regardless of the
 * child's own rank. Changing the child's alias is semantically inert. The
 * history checks initial publication, a child-rank change, and a parent-rank
 * change through the public include result; on-demand source rows additionally
 * show whether a pushed provider predicate incorrectly excludes the child.
 */
describe(`captured projections keep their binding during predicate pushdown`, () => {
  type Parent = { id: number; rank: string }
  type Child = { id: number; parentId: number; rank: string }
  type Anchor = { id: number }

  const model = (
    parents: ReadonlyMap<number, Parent>,
    children: ReadonlyMap<number, Child>,
    anchors: ReadonlyMap<number, Anchor>,
  ) =>
    [...parents.values()].map((parent) => ({
      id: parent.id,
      matches:
        parent.rank === `A`
          ? [...children.values()]
              .filter(
                (child) =>
                  child.parentId === parent.id && anchors.has(child.id),
              )
              .map((child) => child.id)
          : [],
    }))

  const capturedProjectionPushdownCells = ([`eager`, `onDemand`] as const).map(
    (mode) => ({ mode }),
  )

  // The former test body, unchanged.
  async function judgeCapturedProjectionPushdown({
    mode,
  }: (typeof capturedProjectionPushdownCells)[number]): Promise<void> {
    const parentRow = { id: 1, rank: `A` }
    const childRow = { id: 10, parentId: 1, rank: `Z` }
    const anchorRow = { id: 10 }
    const parentsModel = new Map([[parentRow.id, parentRow]])
    const childrenModel = new Map([[childRow.id, childRow]])
    const anchorsModel = new Map([[anchorRow.id, anchorRow]])
    const cases = ([`p`, `c`] as const).map((alias) => {
      const parents = createScopedSource(
        `projected-parent-${mode}-${alias}`,
        [parentRow],
        mode,
      )
      const children = createScopedSource(
        `projected-child-${mode}-${alias}`,
        [childRow],
        mode,
      )
      const anchors = createScopedSource(
        `projected-anchor-${mode}-${alias}`,
        [anchorRow],
        mode,
      )
      children.collection.createIndex((child) => child.id, {
        indexType: BasicIndex,
      })
      anchors.collection.createIndex((anchor) => anchor.id, {
        indexType: BasicIndex,
      })
      const query = new Query()
        .from({ p: parents.collection })
        .select(({ p: parent }) => {
          const inner = new Query()
            .from({ [alias]: children.collection })
            .select((context: Context) => {
              const child = context[alias] as Child
              return {
                id: child.id,
                parentId: child.parentId,
                rank: parent.rank,
              }
            })
          return {
            id: parent.id,
            matches: toArray(
              new Query()
                .from({ q: inner })
                .innerJoin({ a: anchors.collection }, ({ q, a }) =>
                  eq(q.id, a.id),
                )
                .where(({ q }) => eq(q.parentId, parent.id))
                .where(({ q }) => eq(q.rank, `A`))
                .select(({ q }) => ({ id: q.id })),
            ),
          }
        })
      return {
        alias,
        parents,
        children,
        anchors,
        live: createLiveQueryCollection({ query }),
      }
    })

    const check = (checkpoint: string) => {
      const expected = model(parentsModel, childrenModel, anchorsModel)
      for (const entry of cases) {
        expect(
          entry.live.toArray.map(({ id, matches }) => ({
            id,
            matches: matches.map((match) => match.id),
          })),
          `${checkpoint}: ${entry.alias} public rows`,
        ).toEqual(expected)
      }
    }

    await withHistoryCleanup(
      async () => {
        for (const entry of cases) await entry.live.preload()
        check(`initial`)
        if (mode === `onDemand`) {
          for (const entry of cases) {
            expect(
              entry.children.collection.toArray.map((child) => child.id),
              `${entry.alias}: initial child provider admission`,
            ).toEqual([10])
          }
        }

        const changedChild = { ...childRow, rank: `A` }
        childrenModel.set(changedChild.id, changedChild)
        for (const entry of cases) entry.children.put(changedChild)
        await flushPromises()
        check(`child rank changed`)

        const changedParent = { ...parentRow, rank: `Z` }
        parentsModel.set(changedParent.id, changedParent)
        for (const entry of cases) entry.parents.put(changedParent)
        await flushPromises()
        check(`parent rank changed`)
      },
      () =>
        cases.flatMap((entry) => [
          () => entry.live.cleanup(),
          () => entry.parents.collection.cleanup(),
          () => entry.children.collection.cleanup(),
          () => entry.anchors.collection.cleanup(),
        ]),
    )
  }

  const capturedProjectionPushdownLaw = `Captured projections keep their binding during predicate pushdown, so the parent rank controls the child result under both child aliases.`

  oracleProperty({
    id: `includes-alias-shadowing.captured-projection-pushdown`,
    law: {
      statement: capturedProjectionPushdownLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: capturedProjectionPushdownCells,
    label: ({ mode }) =>
      `${mode}: parent rank controls the child result under both child aliases`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        capturedProjectionPushdownLaw,
        plan,
        observe,
        () => judgeCapturedProjectionPushdown(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # Group keys keep lexical bindings when paths have the same spelling
 *
 * ARCHITECTURE.md §Identity and law 1 allow an include child to shadow its
 * parent alias. Both scopes may have a `rank` field. Grouping by the captured
 * parent rank and local child rank must then project each value from its own
 * source. Renaming the child alias cannot change an explicitly selected row.
 *
 * The finite grammar crosses shadowed/renamed child aliases and both group-key
 * orders. The history starts with duplicate and distinct child ranks, then
 * changes a child rank and a parent rank. The model below counts plain child
 * rows by rank for each parent; it does not inspect IR or reuse grouping code.
 * The driver uses public Query, live Collection, and source writes. At each
 * checkpoint it compares every projected group value and count. Other
 * aggregate expressions and recursive source placements remain outside this
 * cell.
 */
describe(`same-path group keys across alias scopes`, () => {
  type RankParent = { id: number; rank: string }
  type RankChild = { id: number; parentId: number; rank: string }

  const initialParents: Array<RankParent> = [
    { id: 1, rank: `parent-A` },
    { id: 2, rank: `parent-B` },
  ]
  const initialChildren: Array<RankChild> = [
    { id: 10, parentId: 1, rank: `child-X` },
    { id: 11, parentId: 1, rank: `child-Y` },
    { id: 12, parentId: 2, rank: `child-Z` },
    { id: 13, parentId: 1, rank: `child-X` },
  ]

  // Model: one group per distinct child rank under each parent. The parent
  // rank is constant for that parent but remains a separate selected value.
  const modelRowsForRanks = (
    parents: ReadonlyMap<number, RankParent>,
    children: ReadonlyMap<number, RankChild>,
  ) =>
    [...parents.values()]
      .map((parent) => {
        const counts = new Map<string, number>()
        for (const child of children.values()) {
          if (child.parentId !== parent.id) continue
          counts.set(child.rank, (counts.get(child.rank) ?? 0) + 1)
        }
        return {
          id: parent.id,
          groups: [...counts]
            .map(([childRank, total]) => ({
              parentRank: parent.rank,
              childRank,
              total,
            }))
            .sort((a, b) => a.childRank.localeCompare(b.childRank)),
        }
      })
      .sort((a, b) => a.id - b.id)

  const samePathGroupKeysCells = ([`parent`, `child`] as const).flatMap(
    (alias) =>
      ([`parentFirst`, `childFirst`] as const).map((order) => ({
        alias,
        order,
      })),
  )

  // The former test body, unchanged.
  async function judgeSamePathGroupKeys({
    alias,
    order,
  }: (typeof samePathGroupKeysCells)[number]): Promise<void> {
    const parentRows = new Map(initialParents.map((row) => [row.id, row]))
    const childRows = new Map(initialChildren.map((row) => [row.id, row]))
    const parents = createScopedSource(`rank-parents`, initialParents, `eager`)
    const children = createScopedSource(
      `rank-children`,
      initialChildren,
      `eager`,
    )
    const childAt = (context: Context) => context[alias] as RankChild
    const live = createLiveQueryCollection({
      query: new Query()
        .from({ parent: parents.collection })
        .select(({ parent }) => ({
          id: parent.id,
          groups: toArray(
            new Query()
              .from({ [alias]: children.collection })
              .where((context: Context) =>
                eq(childAt(context).parentId, parent.id),
              )
              .groupBy((context: Context) =>
                order === `parentFirst`
                  ? [parent.rank, childAt(context).rank]
                  : [childAt(context).rank, parent.rank],
              )
              .select((context: Context) => ({
                parentRank: parent.rank,
                childRank: childAt(context).rank,
                total: count(childAt(context).id),
              })),
          ),
        })),
    })

    // Observation: order between groups is unspecified, while each
    // selected value and group multiplicity is part of the public row.
    const check = (checkpoint: string) => {
      const observed = live.toArray
        .map(({ id, groups }) => ({
          id,
          groups: groups
            .map(({ parentRank, childRank, total }) => ({
              parentRank,
              childRank,
              total,
            }))
            .sort((a, b) => a.childRank.localeCompare(b.childRank)),
        }))
        .sort((a, b) => a.id - b.id)
      expect(observed, checkpoint).toEqual(
        modelRowsForRanks(parentRows, childRows),
      )
    }

    await withHistoryCleanup(
      async () => {
        await live.preload()
        check(`after preload`)
        const changedChild = { id: 11, parentId: 1, rank: `child-X` }
        childRows.set(changedChild.id, changedChild)
        children.put(changedChild)
        await flushPromises()
        check(`after child rank change`)
        const changedParent = { id: 1, rank: `parent-A2` }
        parentRows.set(changedParent.id, changedParent)
        parents.put(changedParent)
        await flushPromises()
        check(`after parent rank change`)
      },
      () => [
        () => live.cleanup(),
        () => parents.collection.cleanup(),
        () => children.collection.cleanup(),
      ],
    )
  }

  const samePathGroupKeysLaw = `Same-path group keys across alias scopes retain their own child binding.`

  oracleProperty({
    id: `includes-alias-shadowing.same-path-group-keys`,
    law: {
      statement: samePathGroupKeysLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: samePathGroupKeysCells,
    label: ({ alias, order }) =>
      `group values retain ${alias} child binding with ${order} keys`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(samePathGroupKeysLaw, plan, observe, () =>
        judgeSamePathGroupKeys(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # Group keys survive filtering through a nested source
 *
 * A selected group key must name the same lexical source as its GROUP BY term,
 * even when an outer predicate is pushed into a joined QueryRef source. The
 * model below counts plain source rows with a matching tag and category A; it
 * has no aliases or optimizer rewrite. The grammar crosses an inner source
 * named like the outer source or renamed, eager/on-demand acquisition, a
 * source update that adds a matching row, tag removal and insertion, and a
 * source update that removes a matching row. The inserted tag gives one
 * source two matches, so the model must retain join multiplicity. The public
 * driver compares grouped rows after preload and each write. One outer join
 * makes predicate pushdown reachable;
 * the same-path group-key cells above separately reject a matcher that erases
 * lexical binding identity.
 */
describe(`group keys through nested source filtering`, () => {
  type Source = { id: number; category: string }
  type Tag = { id: number; sourceId: number }
  const initialSources: Array<Source> = [
    { id: 1, category: `A` },
    { id: 2, category: `A` },
    { id: 3, category: `B` },
  ]
  const initialTags: Array<Tag> = [
    { id: 1, sourceId: 1 },
    { id: 2, sourceId: 2 },
    { id: 3, sourceId: 3 },
  ]

  const expectedCategoryTotals = (
    sourceRows: ReadonlyMap<number, Source>,
    tagRows: ReadonlyMap<number, Tag>,
  ) => {
    const total = [...sourceRows.values()].reduce(
      (sum, row) =>
        sum +
        (row.category === `A`
          ? [...tagRows.values()].filter((tag) => tag.sourceId === row.id)
              .length
          : 0),
      0,
    )
    return total ? [{ category: `A`, total }] : []
  }
  const nestedFilterGroupKeysCells = ([`x`, `u`] as const).flatMap(
    (innerAlias) =>
      ([`eager`, `onDemand`] as const).map((mode) => ({ innerAlias, mode })),
  )

  // The former test body, unchanged.
  async function judgeNestedFilterGroupKeys({
    innerAlias,
    mode,
  }: (typeof nestedFilterGroupKeysCells)[number]): Promise<void> {
    const sourceRows = new Map(initialSources.map((row) => [row.id, row]))
    const tagRows = new Map(initialTags.map((row) => [row.id, row]))
    const source = createScopedSource(
      `group-rewrite-source-${innerAlias}-${mode}`,
      initialSources,
      mode,
    )
    const tags = createScopedSource(
      `group-rewrite-tags-${innerAlias}-${mode}`,
      initialTags,
      mode,
    )

    const inner = new Query()
      .from({ [innerAlias]: source.collection })
      .select((context: Context) => ({
        id: (context[innerAlias] as Source).id,
        category: (context[innerAlias] as Source).category,
      }))
    const live = createLiveQueryCollection({
      query: new Query()
        .from({ x: inner })
        .innerJoin({ t: tags.collection }, ({ x, t }) => eq(x.id, t.sourceId))
        .where(({ x }) => eq(x.category, `A`))
        .groupBy(({ x }) => x.category)
        .select(({ x }) => ({
          category: x.category,
          total: count(x.id),
        })),
    })

    // The model counts joined matches afresh at each observation cut. It does
    // not inspect the optimized plan or derive expectations from it.
    const expected = () => expectedCategoryTotals(sourceRows, tagRows)
    const check = (cut: string) =>
      expect(
        live.toArray.map(({ category, total }) => ({ category, total })),
        cut,
      ).toEqual(expected())

    await withHistoryCleanup(
      async () => {
        await live.preload()
        check(`after preload`)
        if (mode === `onDemand`) {
          expect(source.requests.length).toBeGreaterThan(0)
          expect(tags.requests.length).toBeGreaterThan(0)
        }

        const added = { id: 3, category: `A` }
        sourceRows.set(added.id, added)
        source.put(added)
        await flushPromises()
        check(`after source enters the selected group`)

        tagRows.delete(2)
        tags.remove(2)
        await flushPromises()
        check(`after a joined tag is removed`)

        const repeated = { id: 4, sourceId: 3 }
        tagRows.set(repeated.id, repeated)
        tags.put(repeated)
        await flushPromises()
        check(`after a second tag joins one source`)

        const removed = { id: 1, category: `B` }
        sourceRows.set(removed.id, removed)
        source.put(removed)
        await flushPromises()
        check(`after source leaves the selected group`)
      },
      () => [
        () => live.cleanup(),
        () => source.collection.cleanup(),
        () => tags.collection.cleanup(),
      ],
    )
  }

  const nestedFilterGroupKeysLaw = `Group keys through nested source filtering preserve their source through filtered joins and writes.`

  oracleProperty({
    id: `includes-alias-shadowing.nested-filter-group-keys`,
    law: {
      statement: nestedFilterGroupKeysLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: nestedFilterGroupKeysCells,
    label: ({ innerAlias, mode }) =>
      `${mode} groups preserve the ${innerAlias} source through filtered joins and writes`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(nestedFilterGroupKeysLaw, plan, observe, () =>
        judgeNestedFilterGroupKeys(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

function expectedWrapperRows(
  model: ReadonlyMap<number, { id: number; label: string }>,
) {
  return [...model.values()]
    .map(({ id, label }) => ({ id, label }))
    .sort((a, b) => a.id - b.id)
}
/**
 * # A redundant wrapper does not change alpha-normalized identity
 *
 * ARCHITECTURE.md §Identity makes aliases lexical names and says an explicit
 * projection can erase their spelling from query identity. The model is a
 * plain source-row projection: both queries below select the same `id` and
 * `label` values. The grammar renames both source declarations in a pure
 * wrapper together and changes one source row after preload. The public driver
 * checks those rows at both checkpoints, then compares the two optimized IR
 * identities. An optimizer that collapses the wrapper but leaves a reference
 * bound to its vanished outer declaration fails the identity comparison.
 * This cell does not assert that every semantically equivalent query shape
 * has the same identity.
 */
// The former test body, unchanged.
async function judgeRedundantWrappers(): Promise<void> {
  const initial = { id: 1, label: `first` }
  const source = createScopedSource(`wrapper-alpha`, [initial], `eager`)
  const model = new Map([[initial.id, initial]])
  const named = new Query()
    .from({ n: new Query().from({ n: source.collection }) })
    .select(({ n }) => ({ id: n.id, label: n.label }))
  const renamed = new Query()
    .from({ x: new Query().from({ x: source.collection }) })
    .select(({ x }) => ({ id: x.id, label: x.label }))
  const namedIR = getQueryIR(named)
  const renamedIR = getQueryIR(renamed)
  const namedLive = createLiveQueryCollection({ query: named })
  const renamedLive = createLiveQueryCollection({ query: renamed })

  // Observation: the rows establish the same public meaning before the
  // identity assertion; the model reads only its own plain Map.
  const checkRows = (checkpoint: string) => {
    const expected = expectedWrapperRows(model)
    for (const live of [namedLive, renamedLive]) {
      expect(
        live.toArray
          .map(({ id, label }) => ({ id, label }))
          .sort((a, b) => a.id - b.id),
        checkpoint,
      ).toEqual(expected)
    }
  }

  await withHistoryCleanup(
    async () => {
      await Promise.all([namedLive.preload(), renamedLive.preload()])
      checkRows(`after preload`)
      const changed = { id: 1, label: `second` }
      model.set(changed.id, changed)
      source.put(changed)
      await flushPromises()
      checkRows(`after source change`)
      expect(getQueryIdentity(namedIR)).toBe(getQueryIdentity(renamedIR))
      expect(getQueryIdentity(optimizeQuery(namedIR).optimizedQuery)).toBe(
        getQueryIdentity(optimizeQuery(renamedIR).optimizedQuery),
      )
    },
    () => [
      () => namedLive.cleanup(),
      () => renamedLive.cleanup(),
      () => source.collection.cleanup(),
    ],
  )
}

const redundantWrappersLaw = `Optimized redundant wrappers erase alias spelling from query identity and results.`

oracleProperty({
  id: `includes-alias-shadowing.redundant-wrappers`,
  law: {
    statement: redundantWrappersLaw,
    authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
    limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
  },
  owns: [
    `src/collection/change-events.ts#createFilterFunctionFromExpression`,
    `src/collection/index.ts#createCollection`,
    `src/indexes/basic-index.ts`,
    `src/query/builder/index.ts`,
    `src/query/builder/query-ir.ts#getQueryIR`,
    `src/query/ir-stable-identity.ts#getQueryIdentity`,
    `src/query/live-query-collection.ts#createLiveQueryCollection`,
    `src/query/optimizer.ts#optimizeQuery`,
  ],
  histories: [`optimized redundant wrappers erase alias spelling`],
  label: (name) => name,
  resolve: (name) => ({ name }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(redundantWrappersLaw, plan, observe, () =>
      judgeRedundantWrappers(),
    ),
  check: forwardAssertionJudgment,
})

/**
 * # An include's alias cannot broaden a lazy join's source request
 *
 * ARCHITECTURE.md law 1 makes accepted alias renaming unobservable in explicit
 * results. Its physical-work law also excludes unrelated source rows when an
 * exact indexed join key is available. A nested include belongs to a child
 * scope, so changing only its alias cannot turn a keyed user request into a
 * full-source request.
 *
 * The finite history moves one eager anchor from user 1 to user 2, then
 * changes user 2. The plain model joins current anchor and user Maps by ID.
 * Separately, the work model tracks newly demanded user IDs at each checkpoint.
 * The driver runs shadowed and distinct include aliases with direct and
 * wrapped child sources against finite on-demand providers. The wrapper
 * challenges both the child's collection map and its alias remapping. The
 * observation compares public rows and independently interprets each recorded
 * provider WHERE over both finite user rows. This cell does not claim arbitrary
 * join predicates, include materialization through joined QueryRefs, or all
 * provider scheduling cuts.
 */
describe(`lazy join demand across nested alias scopes`, () => {
  type Anchor = { id: number; userId: number }
  type User = { id: number; name: string }
  type Post = { id: number; userId: number }
  type PostAlias = `u` | `post`
  type PostPlacement = `direct` | `wrapped`

  const initialAnchor: Anchor = { id: 1, userId: 1 }
  const initialUsers: Array<User> = [
    { id: 1, name: `one` },
    { id: 2, name: `two` },
  ]
  const initialPosts: Array<Post> = [
    { id: 10, userId: 1 },
    { id: 20, userId: 2 },
  ]

  const record = (value: unknown): Record<string, unknown> => {
    if (value === null || typeof value !== `object` || Array.isArray(value)) {
      throw new Error(`Unexpected provider predicate value`)
    }
    return value as Record<string, unknown>
  }

  // Model for the provider boundary: interpret the small public predicate
  // vocabulary over finite user IDs. A null WHERE matches every user and is
  // therefore observable as extra work, even if the final joined row is right.
  const requestValue = (node: unknown, user: User): unknown => {
    const expression = record(node)
    if (expression.type === `val`) return expression.value
    if (
      expression.type === `ref` &&
      Array.isArray(expression.path) &&
      expression.path.length === 1 &&
      expression.path[0] === `id`
    ) {
      return user.id
    }
    throw new Error(`Unexpected provider value expression`)
  }

  const requestMatches = (node: unknown, user: User): boolean => {
    if (node === null) return true
    const expression = record(node)
    if (expression.type !== `func` || !Array.isArray(expression.args)) {
      throw new Error(`Unexpected provider predicate`)
    }
    const args = expression.args
    if (expression.name === `and`) {
      return args.every((arg) => requestMatches(arg, user))
    }
    if (expression.name === `or`) {
      return args.some((arg) => requestMatches(arg, user))
    }
    if (args.length !== 2) throw new Error(`Unexpected predicate arity`)
    const left = requestValue(args[0], user)
    const right = requestValue(args[1], user)
    if (expression.name === `eq`) return left === right
    if (expression.name === `in` && Array.isArray(right)) {
      return right.includes(left)
    }
    throw new Error(`Unexpected provider predicate operator`)
  }

  const modelJoinedRows = (
    anchors: ReadonlyMap<number, Anchor>,
    users: ReadonlyMap<number, User>,
  ) =>
    [...anchors.values()]
      .map((anchor) => {
        const user = users.get(anchor.userId)
        return {
          anchorId: anchor.id,
          userId: user?.id,
          name: user?.name,
        }
      })
      .sort((a, b) => a.anchorId - b.anchorId)

  const buildCase = (postAlias: PostAlias, placement: PostPlacement) => {
    const anchors = createScopedSource(
      `lazy-alias-anchors-${postAlias}-${placement}`,
      [initialAnchor],
      `eager`,
    )
    const users = createScopedSource(
      `lazy-alias-users-${postAlias}-${placement}`,
      initialUsers,
      `onDemand`,
    )
    const posts = createScopedSource(
      `lazy-alias-posts-${postAlias}-${placement}`,
      initialPosts,
      `eager`,
    )
    users.collection.createIndex((user) => user.id, { indexType: BasicIndex })
    posts.collection.createIndex((post) => post.userId, {
      indexType: BasicIndex,
    })
    const postSource =
      placement === `direct`
        ? posts.collection
        : new Query().from({ postSource: posts.collection })
    const inner = new Query()
      .from({ u: users.collection })
      .select(({ u: user }) => ({
        ...user,
        posts: toArray(
          new Query()
            .from({ [postAlias]: postSource })
            .where((context: Context) =>
              eq((context[postAlias] as Post).userId, user.id),
            )
            .select((context: Context) => ({
              id: (context[postAlias] as Post).id,
            })),
        ),
      }))
    const live = createLiveQueryCollection({
      query: new Query()
        .from({ a: anchors.collection })
        .leftJoin({ w: inner }, ({ a, w }) => eq(a.userId, w.id))
        .select(({ a, w }) => ({
          anchorId: a.id,
          userId: w.id,
          name: w.name,
        })),
    })
    return { anchors, users, posts, live, requestCount: 0 }
  }

  // The former test body, unchanged.
  async function judgeLazyJoinDemand(): Promise<void> {
    const anchors = new Map([[initialAnchor.id, initialAnchor]])
    const users = new Map(initialUsers.map((user) => [user.id, user]))
    // In this one-way history, a key requested at an earlier checkpoint is
    // already covered. Only a newly reached anchor can add an uncovered key.
    const covered = new Set<number>()
    const cases = [
      buildCase(`post`, `direct`),
      buildCase(`u`, `direct`),
      buildCase(`post`, `wrapped`),
      buildCase(`u`, `wrapped`),
    ]

    // Refinement checkpoint: each new request may cover only newly demanded
    // user rows. Compare rows against plain recomputation as a separate law.
    const check = (checkpoint: string) => {
      const expectedRows = modelJoinedRows(anchors, users)
      const newlyDemanded = [
        ...new Set([...anchors.values()].map((anchor) => anchor.userId)),
      ]
        .filter((id) => !covered.has(id))
        .sort((a, b) => a - b)
      for (const id of newlyDemanded) covered.add(id)

      for (const entry of cases) {
        const rows = entry.live.toArray
          .map(({ anchorId, userId, name }) => ({ anchorId, userId, name }))
          .sort((a, b) => a.anchorId - b.anchorId)
        oracleAssertion(`${checkpoint}: public rows`, () => {
          expect(rows).toEqual(expectedRows)
        })
        const newRequests = entry.users.requests.slice(entry.requestCount)
        const requestedIds = new Set<number>()
        for (const request of newRequests) {
          const where = JSON.parse(request) as unknown
          for (const user of initialUsers) {
            if (requestMatches(where, user)) requestedIds.add(user.id)
          }
        }
        oracleAssertion(`${checkpoint}: provider work`, () => {
          expect(
            [...requestedIds].sort((a, b) => a - b),
            entry.users.collection.id,
          ).toEqual(newlyDemanded)
        })
        entry.requestCount = entry.users.requests.length
      }
    }

    await withHistoryCleanup(
      async () => {
        await Promise.all(cases.map((entry) => entry.live.preload()))
        check(`after preload`)
        const moved = { id: 1, userId: 2 }
        anchors.set(moved.id, moved)
        for (const entry of cases) entry.anchors.put(moved)
        await flushPromises()
        check(`after anchor movement`)
        const changed = { id: 2, name: `two-updated` }
        users.set(changed.id, changed)
        for (const entry of cases) entry.users.put(changed)
        await flushPromises()
        check(`after user change`)
      },
      () =>
        cases.flatMap((entry) => [
          () => entry.live.cleanup(),
          () => entry.anchors.collection.cleanup(),
          () => entry.users.collection.cleanup(),
          () => entry.posts.collection.cleanup(),
        ]),
    )
  }

  const lazyJoinDemandLaw = `Lazy join demand across nested alias scopes preserves keyed user demand through writes.`

  oracleProperty({
    id: `includes-alias-shadowing.lazy-join-demand`,
    law: {
      statement: lazyJoinDemandLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir.ts#followRef`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: [
      `direct and wrapped shadowed includes preserve keyed user demand through writes`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(lazyJoinDemandLaw, plan, observe, () =>
        judgeLazyJoinDemand(),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # Lexical source bindings survive recursive joins and whole-row selection
 *
 * ARCHITECTURE.md §Identity and law 1 say that a nested source may shadow an
 * ancestor or sibling name. Each captured reference still reads its declared
 * source. The independent model below joins plain rows by role and applies
 * ordinary object spread order. Its names do not affect the expected rows.
 *
 * This finite grammar crosses shadowed and renamed aliases, eager and
 * on-demand joined sources, and initial and post-write public snapshots. It
 * reaches QueryRef sources, joined include children, two spreads constructed
 * by different callbacks, a grandchild whole-row capture, and direct alias
 * selection. It does not cover arbitrary join trees or provider schedules.
 */
describe(`lexical bindings through recursive joins and selections`, () => {
  type ExpectedRow = {
    managerId: number
    userId: number | undefined
    userName: string | undefined
  }
  const expectedManagerRows = (
    managerRows: ReadonlyArray<{ id: number; name: string }>,
    modelUsers: ReadonlyMap<
      number,
      { id: number; managerId: number; name: string }
    >,
  ): Array<ExpectedRow> =>
    managerRows
      .flatMap((manager): Array<ExpectedRow> => {
        const matching = [...modelUsers.values()].filter(
          (user) => user.managerId === manager.id,
        )
        return matching.length > 0
          ? matching.map((user) => ({
              managerId: manager.id,
              userId: user.id,
              userName: user.name,
            }))
          : [
              {
                managerId: manager.id,
                userId: undefined,
                userName: undefined,
              },
            ]
      })
      .sort((a, b) => (a.userId ?? Infinity) - (b.userId ?? Infinity))

  const recursiveJoinBindingsCells = ([`eager`, `onDemand`] as const).map(
    (mode) => ({ mode }),
  )

  // The former test body, unchanged.
  async function judgeRecursiveJoinBindings({
    mode,
  }: (typeof recursiveJoinBindingsCells)[number]): Promise<void> {
    type Manager = { id: number; name: string }
    type User = { id: number; managerId: number; name: string }
    const managerRows: Array<Manager> = [
      { id: 1, name: `one` },
      { id: 2, name: `two` },
    ]
    const userRows: Array<User> = [
      { id: 10, managerId: 1, name: `A` },
      { id: 11, managerId: 1, name: `B` },
      { id: 12, managerId: 2, name: `C` },
    ]
    const managers = createScopedSource(
      `recursive-managers`,
      managerRows,
      `eager`,
    )
    const users = createScopedSource(`recursive-users`, userRows, mode)
    const modelUsers = new Map(userRows.map((row) => [row.id, row]))
    users.collection.createIndex((user) => user.managerId, {
      indexType: BasicIndex,
    })

    const build = (innerAlias: `user` | `member`) => {
      const inner = new Query()
        .from({ [innerAlias]: managers.collection })
        .select((context: Context) => ({
          id: (context[innerAlias] as Manager).id,
        }))
      return createLiveQueryCollection({
        query: new Query()
          .from({ manager: inner })
          .leftJoin({ user: users.collection }, ({ manager, user }) =>
            eq(manager.id, user.managerId),
          )
          .select(({ manager, user }) => ({
            managerId: manager.id,
            userId: user.id,
            userName: user.name,
          })),
      })
    }
    const shadowed = build(`user`)
    const renamed = build(`member`)

    // Model: each manager joins its matching users, regardless of spelling.
    const expected = () => expectedManagerRows(managerRows, modelUsers)
    const check = (checkpoint: string) => {
      for (const live of [shadowed, renamed]) {
        expect(
          live.toArray
            .map(({ managerId, userId, userName }) => ({
              managerId,
              userId,
              userName,
            }))
            .sort((a, b) => (a.userId ?? Infinity) - (b.userId ?? Infinity)),
          checkpoint,
        ).toEqual(expected())
      }
    }

    await withHistoryCleanup(
      async () => {
        await shadowed.preload()
        // On-demand sources are shared; check shadowing before the renamed
        // control can supply rows that conceal a missed source request.
        expect(
          shadowed.toArray
            .map(({ managerId, userId, userName }) => ({
              managerId,
              userId,
              userName,
            }))
            .sort((a, b) => (a.userId ?? Infinity) - (b.userId ?? Infinity)),
        ).toEqual(expected())
        await renamed.preload()
        check(`after preload`)
        const changed = { id: 12, managerId: 1, name: `C2` }
        modelUsers.set(changed.id, changed)
        users.put(changed)
        await flushPromises()
        check(`after user moves between managers`)
      },
      () => [
        () => shadowed.cleanup(),
        () => renamed.cleanup(),
        () => managers.collection.cleanup(),
        () => users.collection.cleanup(),
      ],
    )
  }

  const recursiveJoinBindingsLaw = `Lexical bindings survive recursive joins and selections: a shadowed FROM subquery preserves joined rows.`

  oracleProperty({
    id: `includes-alias-shadowing.recursive-join-bindings`,
    law: {
      statement: recursiveJoinBindingsLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: recursiveJoinBindingsCells,
    label: ({ mode }) =>
      `a shadowed FROM subquery preserves joined rows with ${mode} loading`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(recursiveJoinBindingsLaw, plan, observe, () =>
        judgeRecursiveJoinBindings(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * ARCHITECTURE.md §Identity promises that a source in a nested query keeps its
 * identity when its alias matches an outer join. A captured outer row also
 * remains outer when the child selects its fields or spreads the whole row.
 * Renaming the child alias therefore cannot change the public relation.
 *
 * This grammar crosses a child FROM or JOIN, field or whole-row capture,
 * shadowed or renamed spelling, and eager or on-demand child sources. Its
 * history moves a detail, changes the captured assignment, and moves that
 * assignment between managers. The fixture keeps at most one outer joined row and one child row
 * per anchor, so their default public keys remain unambiguous. It checks rows
 * and, in on-demand mode, source requests after each committed write. It does
 * not cover RIGHT or FULL joins, arbitrary join trees, or provider scheduling
 * outside this controlled finite source.
 */
describe(`nested source placement preserves captured outer rows`, () => {
  type Manager = { id: number; name: string }
  type Assignment = { id: number; managerId: number; ownerTag: string }
  type Detail = { id: number; managerId: number; label: string }
  type Capture = `fields` | `spread`

  const initialManagers: Array<Manager> = [
    { id: 1, name: `ONE` },
    { id: 2, name: `TWO` },
  ]
  const initialAssignments: Array<Assignment> = [
    { id: 101, managerId: 1, ownerTag: `OUTER` },
  ]
  const initialDetails: Array<Detail> = [
    { id: 201, managerId: 1, label: `A` },
    { id: 202, managerId: 2, label: `B` },
  ]

  /**
   * Model: plain source roles determine a joined assignment and each
   * manager's details. The child placement and aliases do not enter this
   * computation. A later detail spread replaces its assignment's `id` only;
   * fields with different names retain their source values.
   */
  const model = (
    managers: ReadonlyMap<number, Manager>,
    assignments: ReadonlyMap<number, Assignment>,
    details: ReadonlyMap<number, Detail>,
    capture: Capture,
  ) =>
    [...managers.values()]
      .flatMap((manager) => {
        const matching = [...assignments.values()].filter(
          (assignment) => assignment.managerId === manager.id,
        )
        return matching.map((assignment) => ({
          managerId: manager.id,
          managerName: manager.name,
          assignmentId: assignment.id,
          details: [...details.values()]
            .filter((detail) => detail.managerId === manager.id)
            .map((detail) =>
              capture === `fields`
                ? {
                    outerAssignmentId: assignment.id,
                    detailId: detail.id,
                    label: detail.label,
                  }
                : {
                    id: detail.id,
                    managerId: detail.managerId,
                    ownerTag: assignment.ownerTag,
                    label: detail.label,
                  },
            )
            .sort((a, b) => (a.detailId ?? a.id) - (b.detailId ?? b.id)),
        }))
      })
      .sort((a, b) => a.managerId - b.managerId)

  const nestedSourcePlacementCells = ([`from`, `join`] as const).flatMap(
    (placement) =>
      ([`fields`, `spread`] as const).flatMap((capture) =>
        ([`eager`, `onDemand`] as const).map((mode) => ({
          placement,
          capture,
          mode,
        })),
      ),
  )

  // The former test body, unchanged.
  async function judgeNestedSourcePlacement({
    placement,
    capture,
    mode,
  }: (typeof nestedSourcePlacementCells)[number]): Promise<void> {
    const managersModel = new Map(initialManagers.map((row) => [row.id, row]))
    const assignmentsModel = new Map(
      initialAssignments.map((row) => [row.id, row]),
    )
    const detailsModel = new Map(initialDetails.map((row) => [row.id, row]))
    const cases = ([`user`, `detail`] as const).map((alias) => {
      const managers = createScopedSource(
        `placement-managers-${placement}-${capture}-${mode}-${alias}`,
        initialManagers,
        `eager`,
      )
      const assignments = createScopedSource(
        `placement-assignments-${placement}-${capture}-${mode}-${alias}`,
        initialAssignments,
        mode,
      )
      const details = createScopedSource(
        `placement-details-${placement}-${capture}-${mode}-${alias}`,
        initialDetails,
        mode,
      )
      const anchors = createScopedSource(
        `placement-anchors-${placement}-${capture}-${mode}-${alias}`,
        initialManagers.map(({ id }) => ({ id })),
        `eager`,
      )
      managers.collection.createIndex((row) => row.id, {
        indexType: BasicIndex,
      })
      assignments.collection.createIndex((row) => row.managerId, {
        indexType: BasicIndex,
      })
      details.collection.createIndex((row) => row.managerId, {
        indexType: BasicIndex,
      })
      anchors.collection.createIndex((row) => row.id, {
        indexType: BasicIndex,
      })
      const live = createLiveQueryCollection({
        query: new Query()
          .from({ manager: managers.collection })
          .innerJoin({ user: assignments.collection }, ({ manager, user }) =>
            eq(manager.id, user.managerId),
          )
          .select(({ manager, user }) => {
            const project = (context: Context) => {
              const detail = context[alias] as Detail
              return capture === `fields`
                ? {
                    outerAssignmentId: user.id,
                    detailId: detail.id,
                    label: detail.label,
                  }
                : { ...user, ...detail }
            }
            const child =
              placement === `from`
                ? new Query()
                    .from({ [alias]: details.collection })
                    .where((context: Context) =>
                      eq((context[alias] as Detail).managerId, manager.id),
                    )
                    .select(project)
                : new Query()
                    .from({ anchor: anchors.collection })
                    .innerJoin(
                      { [alias]: details.collection },
                      (context: Context) =>
                        eq(
                          (context[alias] as Detail).managerId,
                          (context.anchor as { id: number }).id,
                        ),
                    )
                    .where((context: Context) =>
                      eq((context.anchor as { id: number }).id, manager.id),
                    )
                    .select(project)
            return {
              managerId: manager.id,
              managerName: manager.name,
              assignmentId: user.id,
              details: toArray(child),
            }
          }),
      })
      return { alias, managers, assignments, details, anchors, live }
    })

    const observe = (live: (typeof cases)[number][`live`]) =>
      live.toArray
        .map((row) => ({
          managerId: row.managerId,
          managerName: row.managerName,
          assignmentId: row.assignmentId,
          details: (row.details as Array<Record<string, unknown>>)
            .map((detail) =>
              capture === `fields`
                ? {
                    outerAssignmentId: detail.outerAssignmentId as number,
                    detailId: detail.detailId as number,
                    label: detail.label as string,
                  }
                : {
                    id: detail.id as number,
                    managerId: detail.managerId as number,
                    ownerTag: detail.ownerTag as string,
                    label: detail.label as string,
                  },
            )
            .sort((a, b) => (a.detailId ?? a.id) - (b.detailId ?? b.id)),
        }))
        .sort((a, b) => a.managerId - b.managerId)

    await withHistoryCleanup(
      async () => {
        for (const entry of cases) await entry.live.preload()
        const check = (cut: string) => {
          const expected = model(
            managersModel,
            assignmentsModel,
            detailsModel,
            capture,
          )
          for (const entry of cases) {
            oracleAssertion(`nested source rows at ${cut}`, () =>
              expect(observe(entry.live), `${entry.alias} at ${cut}`).toEqual(
                expected,
              ),
            )
          }
          if (mode === `onDemand`) {
            for (const source of [`assignments`, `details`] as const) {
              expect(cases[0]![source].requests.length).toBeGreaterThan(0)
              expect(
                [...cases[0]![source].requests].sort(),
                `${source} requests at ${cut}`,
              ).toEqual([...cases[1]![source].requests].sort())
            }
          }
        }
        check(`initial publication`)

        detailsModel.delete(201)
        for (const entry of cases) entry.details.remove(201)
        await flushPromises()
        check(`detail removal`)

        const movedDetail = { id: 202, managerId: 1, label: `B2` }
        detailsModel.set(movedDetail.id, movedDetail)
        for (const entry of cases) entry.details.put(movedDetail)
        await flushPromises()
        check(`detail moves between managers`)

        const changedAssignment = {
          id: 101,
          managerId: 1,
          ownerTag: `OUTER2`,
        }
        assignmentsModel.set(changedAssignment.id, changedAssignment)
        for (const entry of cases) entry.assignments.put(changedAssignment)
        await flushPromises()
        check(`captured assignment changes`)

        const movedAssignment = {
          id: 101,
          managerId: 2,
          ownerTag: `OUTER2`,
        }
        assignmentsModel.set(movedAssignment.id, movedAssignment)
        for (const entry of cases) entry.assignments.put(movedAssignment)
        await flushPromises()
        check(`outer joined row moves`)

        const returnedDetail = { id: 202, managerId: 2, label: `B3` }
        detailsModel.set(returnedDetail.id, returnedDetail)
        for (const entry of cases) entry.details.put(returnedDetail)
        await flushPromises()
        check(`detail follows moved assignment`)

        const renamedManager = { id: 2, name: `TWO2` }
        managersModel.set(renamedManager.id, renamedManager)
        for (const entry of cases) entry.managers.put(renamedManager)
        await flushPromises()
        check(`captured outer row changes`)
      },
      () =>
        cases.flatMap((entry) => [
          () => entry.live.cleanup(),
          () => entry.managers.collection.cleanup(),
          () => entry.assignments.collection.cleanup(),
          () => entry.details.collection.cleanup(),
          () => entry.anchors.collection.cleanup(),
        ]),
    )
  }

  const nestedSourcePlacementLaw = `Nested source placement preserves captured outer rows, and shadowing and renaming agree at every write cut.`

  oracleProperty({
    id: `includes-alias-shadowing.nested-source-placement`,
    law: {
      statement: nestedSourcePlacementLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: nestedSourcePlacementCells,
    label: ({ placement, capture, mode }) =>
      `${placement}, ${capture}, ${mode}: shadowing and renaming agree at every write cut`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(nestedSourcePlacementLaw, plan, observe, () =>
        judgeNestedSourcePlacement(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # An absent join side is not an ancestor with the same alias
 *
 * ARCHITECTURE.md §Identity promises that source bindings survive shadowing.
 * RIGHT and FULL joins can produce a row with no main side. The child main
 * source is then absent even if its lexical alias spells an ancestor's name.
 * A FULL join can also have no joined side. Renaming a child alias cannot
 * change an explicit projection. The parent correlation is attached to the
 * side that remains present, so every expected row has a defined route.
 *
 * The model below pairs plain source rows by their key values, supplies the
 * missing side as undefined, and then restricts pairs to the current parent.
 * It does not read compiler namespaces or route metadata. The finite history
 * crosses RIGHT/FULL, both FULL correlation sides, shadowed/renamed aliases,
 * direct and QueryRef joined sources, eager/on-demand loading, and transitions
 * between matched and absent sides.
 */
describe(`outer joins preserve absent source bindings under shadowing`, () => {
  type Parent = { id: number; marker: string }
  type Main = {
    id: number
    parentId: number
    anchorId: number
    label: string
  }
  type Anchor = { id: number; parentId: number }
  type JoinKind = `right` | `full`
  type CorrelationSide = `main` | `joined`
  type Expected = {
    parentId: number
    mainId: number | undefined
    anchorId: number | undefined
    label: string | undefined
    marker: string
    missingMain: boolean
    missingAnchor: boolean
  }

  const sortRows = (rows: Array<Expected>) =>
    rows.sort(
      (a, b) =>
        a.parentId - b.parentId ||
        (a.anchorId ?? Infinity) - (b.anchorId ?? Infinity) ||
        (a.mainId ?? Infinity) - (b.mainId ?? Infinity),
    )

  /** Plain relational recomputation; alias text and source mode are absent. */
  const model = (
    parents: ReadonlyMap<number, Parent>,
    mains: ReadonlyMap<number, Main>,
    anchors: ReadonlyMap<number, Anchor>,
    kind: JoinKind,
    correlationSide: CorrelationSide,
  ): Array<Expected> => {
    const mainRows = [...mains.values()]
    const anchorRows = [...anchors.values()]
    const pairs: Array<[Main | undefined, Anchor | undefined]> = []
    for (const anchor of anchorRows) {
      const matches = mainRows.filter((main) => main.anchorId === anchor.id)
      if (matches.length > 0) {
        for (const main of matches) pairs.push([main, anchor])
      } else {
        pairs.push([undefined, anchor])
      }
    }
    if (kind === `full`) {
      for (const main of mainRows) {
        if (!anchorRows.some((anchor) => anchor.id === main.anchorId)) {
          pairs.push([main, undefined])
        }
      }
    }
    return sortRows(
      [...parents.values()].flatMap((parent) =>
        pairs
          .filter(([main, anchor]) =>
            correlationSide === `joined`
              ? anchor?.parentId === parent.id
              : main?.parentId === parent.id,
          )
          .map(([main, anchor]) => ({
            parentId: parent.id,
            mainId: main?.id,
            anchorId: anchor?.id,
            label: main?.label,
            marker: parent.marker,
            missingMain: main === undefined,
            missingAnchor: anchor === undefined,
          })),
      ),
    )
  }

  const outerJoinAbsenceCells = (
    [
      [`right`, `joined`],
      [`right`, `main`],
      [`full`, `joined`],
      [`full`, `main`],
    ] as const
  ).flatMap(([kind, correlationSide]) =>
    ([`eager`, `onDemand`] as const).map((mode) => ({
      kind,
      correlationSide,
      mode,
    })),
  )

  // The former test body, unchanged.
  async function judgeOuterJoinAbsence({
    kind,
    correlationSide,
    mode,
  }: (typeof outerJoinAbsenceCells)[number]): Promise<void> {
    const parentRows = new Map<number, Parent>([
      [1, { id: 1, marker: `PARENT` }],
      [2, { id: 2, marker: `OTHER` }],
    ])
    const mainRows = new Map<number, Main>([
      [10, { id: 10, parentId: 1, anchorId: 7, label: `MATCH` }],
      [11, { id: 11, parentId: 1, anchorId: 9, label: `MAIN ONLY` }],
      [21, { id: 21, parentId: 2, anchorId: 20, label: `OTHER MATCH` }],
    ])
    const anchorRows = new Map<number, Anchor>([
      [7, { id: 7, parentId: 1 }],
      [8, { id: 8, parentId: 1 }],
      [20, { id: 20, parentId: 2 }],
    ])
    const cases = ([`queryRef`, `direct`] as const).flatMap((sourceForm) =>
      ([`issue`, `child`] as const).map((alias) => {
        const parents = createScopedSource(
          `outer-parent-${kind}-${correlationSide}-${mode}-${sourceForm}-${alias}`,
          [...parentRows.values()],
          `eager`,
        )
        const mains = createScopedSource(
          `outer-main-${kind}-${correlationSide}-${mode}-${sourceForm}-${alias}`,
          [...mainRows.values()],
          mode,
        )
        const anchors = createScopedSource(
          `outer-anchor-${kind}-${correlationSide}-${mode}-${sourceForm}-${alias}`,
          [...anchorRows.values()],
          mode,
        )
        mains.collection.createIndex((row) => row.anchorId, {
          indexType: BasicIndex,
        })
        mains.collection.createIndex((row) => row.parentId, {
          indexType: BasicIndex,
        })
        anchors.collection.createIndex((row) => row.parentId, {
          indexType: BasicIndex,
        })
        anchors.collection.createIndex((row) => row.id, {
          indexType: BasicIndex,
        })
        const live = createLiveQueryCollection({
          query: new Query()
            .from({ issue: parents.collection })
            .select(({ issue: parent }) => {
              const main = new Query().from({ [alias]: mains.collection })
              const scopedAnchors = new Query()
                .from({ source: anchors.collection })
                .where(({ source }) => eq(source.parentId, parent.id))
                .select(({ source }) => ({
                  id: source.id,
                  parentId: source.parentId,
                }))
              const on = (context: Context) =>
                eq(
                  (context[alias] as Main).anchorId,
                  (context.anchor as Anchor).id,
                )
              const anchorSource =
                sourceForm === `direct` ? anchors.collection : scopedAnchors
              const joined = main.join({ anchor: anchorSource }, on, kind)
              expect(getQueryIR(joined).join?.[0]?.from.type).toBe(
                sourceForm === `direct` ? `collectionRef` : `queryRef`,
              )
              return {
                id: parent.id,
                rows: toArray(
                  joined
                    .where((context: Context) =>
                      correlationSide === `joined`
                        ? eq((context.anchor as Anchor).parentId, parent.id)
                        : eq((context[alias] as Main).parentId, parent.id),
                    )
                    .select((context: Context) => ({
                      mainId: (context[alias] as Main).id,
                      anchorId: (context.anchor as Anchor).id,
                      label: (context[alias] as Main).label,
                      marker: parent.marker,
                      missingMain: isUndefined((context[alias] as Main).id),
                      missingAnchor: isUndefined((context.anchor as Anchor).id),
                    })),
                ),
              }
            }),
        })
        return { sourceForm, alias, parents, mains, anchors, live }
      }),
    )

    /** Compare every public result after preload and each committed write. */
    const observe = (live: (typeof cases)[number][`live`]) =>
      sortRows(
        live.toArray.flatMap(({ id, rows }) =>
          rows.map((row) => ({
            parentId: id,
            mainId: row.mainId,
            anchorId: row.anchorId,
            label: row.label,
            marker: row.marker,
            missingMain: row.missingMain,
            missingAnchor: row.missingAnchor,
          })),
        ),
      )

    await withHistoryCleanup(
      async () => {
        // RIGHT/FULL absence is a legal outcome, not a compilation failure.
        // Observe rejection at the public preload cut, before reading rows.
        for (const entry of cases)
          await oracleAssertion(`outer join preload`, () =>
            expect(entry.live.preload()).resolves.toBeUndefined(),
          )
        const check = (cut: string) => {
          const expected = model(
            parentRows,
            mainRows,
            anchorRows,
            kind,
            correlationSide,
          )
          for (const entry of cases) {
            oracleAssertion(`outer join rows at ${cut}`, () =>
              expect(
                observe(entry.live),
                `${entry.sourceForm}, ${entry.alias} at ${cut}`,
              ).toEqual(expected),
            )
            if (mode === `onDemand`) {
              expect(entry.mains.requests.length).toBeGreaterThan(0)
              expect(entry.anchors.requests.length).toBeGreaterThan(0)
            }
          }
        }
        check(`initial publication`)

        const changedMain = {
          id: 10,
          parentId: 1,
          anchorId: 7,
          label: `UPDATED`,
        }
        mainRows.set(10, changedMain)
        for (const entry of cases) entry.mains.put(changedMain)
        await flushPromises()
        check(`matched main update`)

        mainRows.delete(10)
        for (const entry of cases) entry.mains.remove(10)
        await flushPromises()
        check(`main becomes absent`)

        mainRows.set(10, changedMain)
        for (const entry of cases) entry.mains.put(changedMain)
        await flushPromises()
        check(`main returns`)

        const secondMatch = {
          id: 12,
          parentId: 1,
          anchorId: 8,
          label: `SECOND`,
        }
        mainRows.set(12, secondMatch)
        for (const entry of cases) entry.mains.put(secondMatch)
        await flushPromises()
        check(`second main arrives`)

        anchorRows.delete(7)
        for (const entry of cases) entry.anchors.remove(7)
        await flushPromises()
        check(`joined side becomes absent`)

        const changedParent = { id: 1, marker: `PARENT2` }
        parentRows.set(1, changedParent)
        for (const entry of cases) entry.parents.put(changedParent)
        await flushPromises()
        check(`ancestor updates`)
      },
      () =>
        cases.flatMap((entry) => [
          () => entry.live.cleanup(),
          () => entry.parents.collection.cleanup(),
          () => entry.mains.collection.cleanup(),
          () => entry.anchors.collection.cleanup(),
        ]),
    )
  }

  const outerJoinAbsenceLaw = `Outer joins preserve absent source bindings under shadowing.`

  oracleProperty({
    id: `includes-alias-shadowing.outer-join-absence`,
    law: {
      statement: outerJoinAbsenceLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: outerJoinAbsenceCells,
    label: ({ kind, correlationSide, mode }) =>
      `${kind} with ${correlationSide} correlation and ${mode} sources keeps absent sides absent`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(outerJoinAbsenceLaw, plan, observe, () =>
        judgeOuterJoinAbsence(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * A named source union declares its aliases in the child's scope. When a
 * RIGHT or FULL join retains an anchor without a union row, or matches a row
 * contributed by only the other branch, the local alias stays absent. A
 * separately bound capture of a same-named ancestor still reads its marker.
 */
const sourceUnionOuterKinds = [`right`, `full`] as const
const sourceUnionOuterModes = [`eager`, `onDemand`] as const
const sourceUnionAbsences = [`unmatched anchor`, `inactive branch`] as const
const sourceUnionReceivers = [`Collection`, `QueryRef`] as const
type SourceUnionOuterHistory = {
  kind: (typeof sourceUnionOuterKinds)[number]
  mode: (typeof sourceUnionOuterModes)[number]
  absence: (typeof sourceUnionAbsences)[number]
  receiver: (typeof sourceUnionReceivers)[number]
  shadow: boolean
  id: number
}
const sourceUnionOuterState = ({
  kind,
  absence,
  receiver,
  shadow,
}: Pick<SourceUnionOuterHistory, `kind` | `shadow` | `absence` | `receiver`>) =>
  `${kind} with a ${shadow ? `shadowed` : `renamed`} alias and ${absence} from ${receiver}`
const sourceUnionOuterShapes = sourceUnionOuterKinds.flatMap((kind) =>
  sourceUnionAbsences.flatMap((absence) =>
    sourceUnionReceivers.flatMap((receiver) =>
      [true, false].map((shadow) => ({ kind, absence, receiver, shadow })),
    ),
  ),
)
const sourceUnionOuterStates = sourceUnionOuterShapes.map(sourceUnionOuterState)
const requiredSourceUnionOuter = new WeakMap<SourceUnionOuterHistory, string>()
const sourceUnionOuterLaw = `A correlated outer join after a source-form union keeps its absent local source distinct from a captured ancestor.`

oracleProperty({
  id: `includes-alias-shadowing.source-union-outer-join-absence`,
  law: {
    statement: sourceUnionOuterLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and normative law 1, and the source-level unionAll and outer join contracts in docs/guides/live-queries.md.`,
    limits: `One inline include over a two-branch source-form union followed by one RIGHT or FULL join. The joined source supplies the parent correlation. Checks anchors with and without a matching union row, including the inactive namespace on direct Collection and computed QueryRef peer branches, over two controlled parents with eager and on-demand sources after preload and two local source writes.`,
  },
  owns: [
    `src/query/compiler/index.ts#processFromClause`,
    `src/query/compiler/joins.ts#processJoins`,
  ],
  histories: {
    arbitrary: fc.record({
      kind: fc.constantFrom(...sourceUnionOuterKinds),
      mode: fc.constantFrom(...sourceUnionOuterModes),
      absence: fc.constantFrom(...sourceUnionAbsences),
      receiver: fc.constantFrom(...sourceUnionReceivers),
      shadow: fc.boolean(),
      id: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: sourceUnionOuterStates,
    constructed: sourceUnionOuterShapes.flatMap((shape) =>
      Array.from({ length: 5 }, (_, index) => {
        const state = sourceUnionOuterState(shape)
        return {
          name: `${state}/${index}`,
          enters: [state],
          build(sample: SourceUnionOuterHistory) {
            const mode =
              sourceUnionOuterModes[index % sourceUnionOuterModes.length]!
            const history = { ...sample, ...shape, mode }
            requiredSourceUnionOuter.set(history, state)
            return history
          },
        }
      }),
    ),
  },
  resolve(history) {
    const { absence, id } = history
    return {
      ...history,
      requiredState: requiredSourceUnionOuter.get(history),
      parents: [
        { id, marker: `first ancestor` },
        { id: id + 1, marker: `second ancestor` },
      ],
      local: { id: id + 2, marker: `local` },
      other: {
        id: id + (absence === `inactive branch` ? 3 : 5),
        marker: `other branch`,
      },
      anchors: [
        { id: id + 2, owner: id },
        { id: id + 3, owner: id },
        { id: id + 4, owner: id + 1 },
      ],
    }
  },
  model({ parents, local, other, anchors }) {
    // Only rows retained by anchors belong to a parent. A source contributes
    // a marker only when one of its own rows matches the anchor. The captured
    // marker belongs to the anchor's parent in every case.
    const rows = (localMarker: string | null) =>
      parents
        .flatMap((parent) =>
          anchors
            .filter(({ owner }) => owner === parent.id)
            .map((anchor) => ({
              parent: parent.id,
              anchor: anchor.id,
              local: anchor.id === local.id ? localMarker : null,
              peer: anchor.id === other.id ? other.marker : null,
              captured: parent.marker,
            })),
        )
        .sort((left, right) => left.anchor - right.anchor)
    return {
      preload: rows(local.marker),
      removed: rows(null),
      restored: rows(`restored local`),
    }
  },
  async driver(plan, observe) {
    type Local = typeof plan.local
    type Parent = (typeof plan.parents)[number]
    type Anchor = (typeof plan.anchors)[number]
    const parents = createScopedSource(
      `source-union-parent`,
      plan.parents,
      `eager`,
    )
    const local = createScopedSource(
      `source-union-local`,
      [plan.local],
      plan.mode,
    )
    const other = createScopedSource(
      `source-union-other`,
      [plan.other],
      plan.mode,
    )
    const anchors = createScopedSource(
      `source-union-anchor`,
      plan.anchors,
      plan.mode,
    )
    const parentAlias = plan.shadow ? `slot` : `ancestor`
    const cleanups: Array<() => Promise<void>> = []
    await withHistoryCleanup(
      async () => {
        let reached = false
        // A computed projection makes the peer a real QueryRef receiver
        // while preserving the model's integer IDs and row markers.
        const peerInput =
          plan.receiver === `QueryRef`
            ? new Query()
                .from({ rawPeer: other.collection })
                .select(({ rawPeer }) => ({
                  id: add(rawPeer.id, 0),
                  marker: rawPeer.marker,
                }))
            : other.collection
        const construct = () =>
          createLiveQueryCollection({
            query: new Query()
              .from({ [parentAlias]: parents.collection })
              .select((context: Context) => {
                const parent = context[parentAlias] as Parent
                const child = new Query()
                  .unionAll({ slot: local.collection, other: peerInput })
                  .join(
                    { anchor: anchors.collection },
                    ({ slot, other: peer, anchor }: Context) =>
                      eq(
                        coalesce((slot as Local).id, (peer as Local).id),
                        (anchor as Anchor).id,
                      ),
                    plan.kind,
                  )
                  .where(({ anchor }: Context) =>
                    eq((anchor as Anchor).owner, parent.id),
                  )
                  .select(({ slot, other: peer, anchor }: Context) => ({
                    anchor: (anchor as Anchor).id,
                    local: coalesce((slot as Local).marker, null),
                    peer: coalesce((peer as Local).marker, null),
                    captured: parent.marker,
                  }))
                return { id: parent.id, rows: toArray(child) }
              }),
          })
        let live: ReturnType<typeof construct>
        try {
          live = construct()
          cleanups.push(() => live.cleanup())
          await live.preload()
        } catch (error) {
          observe(
            `preload outcome`,
            error instanceof Error ? error.message : error,
          )
          return
        }
        observe(`preload outcome`, `ready`)
        const record = (checkpoint: string) => {
          const rows = live.toArray
            .flatMap(({ id, rows: included }) =>
              included.map(({ anchor, local: marker, peer, captured }) => ({
                parent: id,
                anchor,
                local: marker,
                peer,
                captured,
              })),
            )
            .sort((left, right) => left.anchor - right.anchor)
          if (
            !reached &&
            rows.some(
              ({ anchor, peer }) =>
                anchor === plan.anchors[1]!.id &&
                (peer === plan.other.marker) ===
                  (plan.absence === `inactive branch`),
            )
          ) {
            reached = true
            observe(`reach`, sourceUnionOuterState(plan))
          }
          observe(checkpoint, rows)
        }
        record(`preload`)
        local.remove(plan.local.id)
        await flushPromises()
        record(`removed`)
        local.put({ ...plan.local, marker: `restored local` })
        await flushPromises()
        record(`restored`)
      },
      () => [
        ...cleanups,
        ...[parents, local, other, anchors].map(
          ({ collection }) =>
            () =>
              collection.cleanup(),
        ),
      ],
    )
  },
  check(plan, trace, expected) {
    const seen = (checkpoint: string) =>
      trace.find((observation) => observation.checkpoint === checkpoint)?.value
    for (const [checkpoint, wanted] of [
      [`preload outcome`, `ready`],
      ...Object.entries(expected),
      [`reach`, plan.requiredState ?? sourceUnionOuterState(plan)],
    ] as const) {
      const actual = seen(checkpoint)
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `The include lost a joined row or an absent local source borrowed a captured ancestor value.`,
          sourceUnionOuterLaw,
          { expected: wanted, actual },
        )
    }
    return pass
  },
  calibrations: sourceUnionOuterStates.map((state) => ({
    name: `${state} rejects missing constructed reach`,
    law: sourceUnionOuterLaw,
    history: { constructed: `${state}/0` },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * # A later join cannot restore an absent local source
 *
 * ARCHITECTURE.md §Identity and law 1 make the outer and child `issue`
 * declarations distinct. A LEFT join with no local issue leaves that source
 * absent. A later joined input may carry the outer issue for correlation.
 * Whether routing comes from a parent-dependent QueryRef or a captured join
 * operand, it cannot restore the absent local declaration.
 *
 * The independent model below recomputes two LEFT joins from plain rows. Its
 * legal history changes an absent local issue into a match and back, then
 * removes and restores the second joined side. It also changes a parent label
 * while the joins are matched: that label must survive from the main route,
 * even when the joined input carries its own inherited context. A second
 * parent route keeps a matched local issue as the opposite control. The
 * QueryRef filters tags by parent; the direct source reads the parent in its
 * equality operand instead.
 * The production driver uses public Query and Collection APIs; after preload
 * and each write, public child rows are compared with the model. Shadowed and
 * renamed aliases, both route causes, and eager and on-demand sources agree.
 */
describe(`chained joins keep an absent local source absent`, () => {
  type Issue = { id: number; label: string }
  type Comment = {
    id: number
    issueId: number
    localIssueId: number
    tagId: number
  }
  type Tag = { id: number; issueId: number }
  type Expected = {
    parentId: number
    parentLabel: string
    commentId: number
    localIssueId: number | undefined
    tagId: number | undefined
    missingLocalIssue: boolean
  }

  const model = (
    parents: ReadonlyMap<number, Issue>,
    comments: ReadonlyMap<number, Comment>,
    localIssues: ReadonlyMap<number, Issue>,
    tags: ReadonlyMap<number, Tag>,
    routeCause: `queryRef` | `capturedOperand`,
  ): Array<Expected> =>
    [...parents.values()]
      .flatMap((parent) =>
        [...comments.values()]
          .filter((comment) => comment.issueId === parent.id)
          .map((comment) => {
            const localIssue = localIssues.get(comment.localIssueId)
            const tag = tags.get(comment.tagId)
            return {
              parentId: parent.id,
              parentLabel: parent.label,
              commentId: comment.id,
              localIssueId: localIssue?.id,
              tagId:
                tag &&
                (routeCause === `capturedOperand` || tag.issueId === parent.id)
                  ? tag.id
                  : undefined,
              missingLocalIssue: localIssue === undefined,
            }
          }),
      )
      .sort((a, b) => a.parentId - b.parentId || a.commentId - b.commentId)

  const chainedJoinAbsenceCells = ([`eager`, `onDemand`] as const).map(
    (mode) => ({ mode }),
  )

  // The former test body, unchanged.
  async function judgeChainedJoinAbsence({
    mode,
  }: (typeof chainedJoinAbsenceCells)[number]): Promise<void> {
    const parentRows = new Map<number, Issue>([
      [1, { id: 1, label: `first parent` }],
      [2, { id: 2, label: `second parent` }],
    ])
    const commentRows = new Map<number, Comment>([
      [10, { id: 10, issueId: 1, localIssueId: 99, tagId: 7 }],
      [20, { id: 20, issueId: 2, localIssueId: 2, tagId: 8 }],
    ])
    const localIssueRows = new Map<number, Issue>([
      [2, { id: 2, label: `local issue` }],
    ])
    const tagRows = new Map<number, Tag>([
      [7, { id: 7, issueId: 1 }],
      [8, { id: 8, issueId: 2 }],
    ])
    const cases = ([`issue`, `localIssue`] as const).flatMap((alias) =>
      ([`capturedOperand`, `queryRef`] as const).map((routeCause) => {
        const parents = createScopedSource(
          `chain-parent-${mode}-${alias}-${routeCause}`,
          [...parentRows.values()],
          `eager`,
        )
        const comments = createScopedSource(
          `chain-comment-${mode}-${alias}-${routeCause}`,
          [...commentRows.values()],
          mode,
        )
        const localIssues = createScopedSource(
          `chain-local-${mode}-${alias}-${routeCause}`,
          [...localIssueRows.values()],
          mode,
        )
        const tags = createScopedSource(
          `chain-tag-${mode}-${alias}-${routeCause}`,
          [...tagRows.values()],
          mode,
        )
        comments.collection.createIndex((row) => row.issueId, {
          indexType: BasicIndex,
        })
        localIssues.collection.createIndex((row) => row.id, {
          indexType: BasicIndex,
        })
        tags.collection.createIndex((row) => row.id, {
          indexType: BasicIndex,
        })
        const live = createLiveQueryCollection({
          query: new Query()
            .from({ issue: parents.collection })
            .select(({ issue: parent }) => {
              const scopedTags = new Query()
                .from({ source: tags.collection })
                .where(({ source }) => eq(source.issueId, parent.id))
                .select(({ source }) => ({
                  id: source.id,
                  issueId: source.issueId,
                }))
              const tagSource =
                routeCause === `queryRef` ? scopedTags : tags.collection
              return {
                id: parent.id,
                rows: toArray(
                  new Query()
                    .from({ comment: comments.collection })
                    .leftJoin(
                      { [alias]: localIssues.collection },
                      (context: Context) =>
                        eq(
                          (context.comment as Comment).localIssueId,
                          (context[alias] as Issue).id,
                        ),
                    )
                    .leftJoin({ tag: tagSource }, (context: Context) =>
                      routeCause === `queryRef`
                        ? eq(
                            (context.comment as Comment).tagId,
                            (context.tag as Tag).id,
                          )
                        : eq(
                            add((context.comment as Comment).tagId, parent.id),
                            add((context.tag as Tag).id, parent.id),
                          ),
                    )
                    .where((context: Context) =>
                      eq((context.comment as Comment).issueId, parent.id),
                    )
                    .select((context: Context) => ({
                      parentLabel: parent.label,
                      commentId: (context.comment as Comment).id,
                      localIssueId: (context[alias] as Issue).id,
                      tagId: (context.tag as Tag).id,
                      missingLocalIssue: isUndefined(
                        (context[alias] as Issue).id,
                      ),
                    })),
                ),
              }
            }),
        })
        return {
          alias,
          routeCause,
          parents,
          comments,
          localIssues,
          tags,
          live,
        }
      }),
    )

    await withHistoryCleanup(
      async () => {
        for (const entry of cases) await entry.live.preload()
        const check = (cut: string) => {
          for (const entry of cases) {
            const expected = model(
              parentRows,
              commentRows,
              localIssueRows,
              tagRows,
              entry.routeCause,
            )
            const actual = entry.live.toArray
              .flatMap(({ id, rows }) =>
                rows.map((row) => ({ parentId: id, ...row })),
              )
              .sort(
                (a, b) => a.parentId - b.parentId || a.commentId - b.commentId,
              )
            oracleAssertion(`chained join rows at ${cut}`, () =>
              expect(
                actual,
                `${entry.alias}, ${entry.routeCause} at ${cut}`,
              ).toEqual(expected),
            )
          }
        }
        check(`initial publication`)

        const changedParent = { id: 2, label: `changed parent` }
        parentRows.set(2, changedParent)
        for (const entry of cases) entry.parents.put(changedParent)
        await flushPromises()
        check(`parent label changes`)

        const matchedIssue = { id: 99, label: `new local issue` }
        localIssueRows.set(99, matchedIssue)
        for (const entry of cases) entry.localIssues.put(matchedIssue)
        await flushPromises()
        check(`local issue arrives`)

        localIssueRows.delete(99)
        for (const entry of cases) entry.localIssues.remove(99)
        await flushPromises()
        check(`local issue disappears`)

        tagRows.delete(7)
        for (const entry of cases) entry.tags.remove(7)
        await flushPromises()
        check(`second joined side disappears`)

        const returnedTag = { id: 7, issueId: 1 }
        tagRows.set(7, returnedTag)
        for (const entry of cases) entry.tags.put(returnedTag)
        await flushPromises()
        check(`second joined side returns`)
      },
      () =>
        cases.flatMap((entry) => [
          () => entry.live.cleanup(),
          () => entry.parents.collection.cleanup(),
          () => entry.comments.collection.cleanup(),
          () => entry.localIssues.collection.cleanup(),
          () => entry.tags.collection.cleanup(),
        ]),
    )
  }

  const chainedJoinAbsenceLaw = `Chained joins keep an absent local source absent under shadowing and renaming.`

  oracleProperty({
    id: `includes-alias-shadowing.chained-join-absence`,
    law: {
      statement: chainedJoinAbsenceLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: chainedJoinAbsenceCells,
    label: ({ mode }) =>
      `${mode} chained joins preserve absence under shadowing and renaming`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(chainedJoinAbsenceLaw, plan, observe, () =>
        judgeChainedJoinAbsence(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # A lazy joined QueryRef targets the source that owns its projected key
 *
 * ARCHITECTURE.md Identity and law 12 require a joined subquery's projected
 * tag key to keep its source identity even when its post alias shadows the
 * outer user alias. The plain-row model joins each user to a post and tag by
 * tag ID. Only the matching post and tag need to enter on-demand sources.
 *
 * The legal history uses a joined QueryRef whose selected join key comes
 * from its own joined tag source, not its post FROM source. It crosses
 * shadowed and renamed post aliases, then moves the user's tag and updates
 * the new tag. Public rows are compared after preload and both writes; the
 * installed source rows at each cut expose a wrong lazy target that might
 * otherwise return the right final row by loading an entire source.
 */
describe(`joined QueryRef lazy targets retain lexical source identity`, () => {
  type User = { id: number; tagId: number; name: string }
  type Post = { id: number; tagId: number; title: string }
  type Tag = { id: number; label: string }
  type Expected = {
    id: number
    name: string
    title: string | undefined
    label: string | undefined
  }

  const model = (
    users: ReadonlyMap<number, User>,
    posts: ReadonlyMap<number, Post>,
    tags: ReadonlyMap<number, Tag>,
  ): Array<Expected> =>
    [...users.values()].map((user) => {
      const post = [...posts.values()].find(
        (candidate) =>
          candidate.tagId === user.tagId && tags.has(candidate.tagId),
      )
      return {
        id: user.id,
        name: user.name,
        title: post?.title,
        label: post ? tags.get(post.tagId)?.label : undefined,
      }
    })

  const joinedQueryrefLazyTargetsCells = ([`u`, `post`] as const).map(
    (alias) => ({ alias }),
  )

  // The former test body, unchanged.
  async function judgeJoinedQueryrefLazyTargets({
    alias,
  }: (typeof joinedQueryrefLazyTargetsCells)[number]): Promise<void> {
    const userRows = new Map<number, User>([
      [1, { id: 1, tagId: 7, name: `USER` }],
    ])
    const postRows = new Map<number, Post>([
      [10, { id: 10, tagId: 7, title: `POST` }],
      [11, { id: 11, tagId: 8, title: `OTHER POST` }],
    ])
    const tagRows = new Map<number, Tag>([
      [7, { id: 7, label: `MATCH` }],
      [8, { id: 8, label: `OTHER` }],
    ])
    const users = createScopedSource(
      `lazy-joined-users-${alias}`,
      [...userRows.values()],
      `onDemand`,
    )
    const posts = createScopedSource(
      `lazy-joined-posts-${alias}`,
      [...postRows.values()],
      `onDemand`,
    )
    const tags = createScopedSource(
      `lazy-joined-tags-${alias}`,
      [...tagRows.values()],
      `onDemand`,
    )
    users.collection.createIndex((row) => row.id, {
      indexType: BasicIndex,
    })
    posts.collection.createIndex((row) => row.tagId, {
      indexType: BasicIndex,
    })
    tags.collection.createIndex((row) => row.id, {
      indexType: BasicIndex,
    })
    const joined = new Query()
      .from({ [alias]: posts.collection })
      .innerJoin({ tag: tags.collection }, (context: Context) =>
        eq((context[alias] as Post).tagId, (context.tag as Tag).id),
      )
      .select((context: Context) => ({
        tagId: (context.tag as Tag).id,
        title: (context[alias] as Post).title,
        label: (context.tag as Tag).label,
      }))
    const live = createLiveQueryCollection({
      query: new Query()
        .from({ u: users.collection })
        .leftJoin({ p: joined }, ({ u, p }) => eq(u.tagId, p.tagId))
        .select(({ u, p }) => ({
          id: u.id,
          name: u.name,
          title: p.title,
          label: p.label,
        })),
    })

    await withHistoryCleanup(
      async () => {
        const check = (
          cut: string,
          expectedPosts: Array<number>,
          expectedTags: Array<number>,
        ) => {
          expect(
            live.toArray.map(({ id, name, title, label }) => ({
              id,
              name,
              title,
              label,
            })),
            `${alias} at ${cut}: public rows`,
          ).toEqual(model(userRows, postRows, tagRows))
          expect(
            posts.collection.toArray.map((row) => row.id).sort(),
            `${alias} at ${cut}: installed posts`,
          ).toEqual(expectedPosts)
          expect(
            tags.collection.toArray.map((row) => row.id).sort(),
            `${alias} at ${cut}: installed tags`,
          ).toEqual(expectedTags)
        }

        await live.preload()
        check(`preload`, [10], [7])
        const moved = { id: 1, tagId: 8, name: `USER` }
        userRows.set(1, moved)
        users.put(moved)
        await flushPromises()
        check(`user changes tag`, [10, 11], [7, 8])
        const changedTag = { id: 8, label: `CHANGED` }
        tagRows.set(8, changedTag)
        tags.put(changedTag)
        await flushPromises()
        check(`tag changes label`, [10, 11], [7, 8])
      },
      () => [
        () => live.cleanup(),
        () => users.collection.cleanup(),
        () => posts.collection.cleanup(),
        () => tags.collection.cleanup(),
      ],
    )
  }

  const joinedQueryrefLazyTargetsLaw = `Joined QueryRef lazy targets retain lexical source identity, so the projected tag drives on-demand rows.`

  oracleProperty({
    id: `includes-alias-shadowing.joined-queryref-lazy-targets`,
    law: {
      statement: joinedQueryrefLazyTargetsLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/compiler/lazy-targets.ts#getLazyLoadTargets`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: joinedQueryrefLazyTargetsCells,
    label: ({ alias }) =>
      `${alias} post alias: projected tag drives on-demand rows`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(joinedQueryrefLazyTargetsLaw, plan, observe, () =>
        judgeJoinedQueryrefLazyTargets(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # Later outer joins preserve the source roles of an earlier outer join
 *
 * ARCHITECTURE.md §Identity makes an absent child source distinct from an
 * ancestor with the same alias. A later join can carry ancestor route context,
 * but it cannot turn that absent source into a present child source. This law
 * applies whether the first join preserves its right side or both sides, and
 * whether the next join preserves its left, right, or both sides.
 *
 * The model below performs two ordinary relational joins over plain rows. It
 * represents a missing source with undefined before applying the parent
 * correlation. Source roles, not alias text or compiler route data, determine
 * the expected fields. The bounded history crosses four mixed join chains,
 * correlation through the first main or joined source, shadowing of the source
 * that can be absent, a renamed control, two source modes, and writes that
 * remove and restore each join's matches. The public driver compares exact
 * child rows after preload and each committed write; it does not claim every
 * join permutation or provider schedule.
 */
describe(`mixed outer-join chains retain absent source roles`, () => {
  type Parent = { id: number; marker: string }
  type Main = { id: number; parentId: number; anchorId: number }
  type Anchor = { id: number; parentId: number }
  type Tag = { id: number; anchorId: number; parentId: number }
  type Kind = `left` | `right` | `full`
  type Pair = { main?: Main; anchor?: Anchor; tag?: Tag }
  type Expected = {
    parentId: number
    mainId: number | undefined
    anchorId: number | undefined
    tagId: number | undefined
    marker: string
    missingMain: boolean
    missingAnchor: boolean
    missingTag: boolean
  }
  const chains = [
    { first: `right`, second: `left`, correlation: `joined` },
    { first: `right`, second: `right`, correlation: `joined` },
    { first: `full`, second: `full`, correlation: `tag` },
    { first: `full`, second: `left`, correlation: `main` },
  ] as const

  const sortRows = (rows: Array<Expected>) =>
    rows.sort(
      (a, b) =>
        a.parentId - b.parentId ||
        (a.anchorId ?? Infinity) - (b.anchorId ?? Infinity) ||
        (a.mainId ?? Infinity) - (b.mainId ?? Infinity) ||
        (a.tagId ?? Infinity) - (b.tagId ?? Infinity),
    )

  /** Pair source rows without using alias names or the production join path. */
  const model = (
    parents: ReadonlyMap<number, Parent>,
    mains: ReadonlyMap<number, Main>,
    anchors: ReadonlyMap<number, Anchor>,
    tags: ReadonlyMap<number, Tag>,
    first: Kind,
    second: Kind,
    correlation: `main` | `joined` | `tag`,
  ): Array<Expected> => {
    const firstPairs: Array<Pair> = []
    for (const main of mains.values()) {
      const matches = [...anchors.values()].filter(
        (anchor) => main.anchorId === anchor.id,
      )
      for (const anchor of matches) firstPairs.push({ main, anchor })
      if (matches.length === 0 && first === `full`) firstPairs.push({ main })
    }
    if (first === `right` || first === `full`) {
      for (const anchor of anchors.values()) {
        if (![...mains.values()].some((main) => main.anchorId === anchor.id)) {
          firstPairs.push({ anchor })
        }
      }
    }

    const secondPairs: Array<Pair> = []
    for (const pair of firstPairs) {
      const matches = [...tags.values()].filter(
        (tag) => pair.anchor?.id === tag.anchorId,
      )
      for (const tag of matches) secondPairs.push({ ...pair, tag })
      if (matches.length === 0 && second !== `right`) secondPairs.push(pair)
    }
    if (second === `right` || second === `full`) {
      for (const tag of tags.values()) {
        if (!firstPairs.some((pair) => pair.anchor?.id === tag.anchorId)) {
          secondPairs.push({ tag })
        }
      }
    }

    return sortRows(
      [...parents.values()].flatMap((parent) =>
        secondPairs
          .filter((pair) =>
            correlation === `main`
              ? pair.main?.parentId === parent.id
              : correlation === `joined`
                ? pair.anchor?.parentId === parent.id
                : pair.tag?.parentId === parent.id,
          )
          .map((pair) => ({
            parentId: parent.id,
            mainId: pair.main?.id,
            anchorId: pair.anchor?.id,
            tagId: pair.tag?.id,
            marker: parent.marker,
            missingMain: pair.main === undefined,
            missingAnchor: pair.anchor === undefined,
            missingTag: pair.tag === undefined,
          })),
      ),
    )
  }

  const mixedOuterJoinChainsCells = chains.flatMap(
    ({ first, second, correlation }) =>
      ([`eager`, `onDemand`] as const).map((mode) => ({
        first,
        second,
        correlation,
        mode,
      })),
  )

  // The former test body, unchanged.
  async function judgeMixedOuterJoinChains({
    first,
    second,
    correlation,
    mode,
  }: (typeof mixedOuterJoinChainsCells)[number]): Promise<void> {
    const parentRows = new Map<number, Parent>([
      [1, { id: 1, marker: `ONE` }],
      [2, { id: 2, marker: `TWO` }],
    ])
    const mainRows = new Map<number, Main>([
      [10, { id: 10, parentId: 1, anchorId: 7 }],
      [11, { id: 11, parentId: 1, anchorId: 99 }],
      [20, { id: 20, parentId: 2, anchorId: 20 }],
    ])
    const anchorRows = new Map<number, Anchor>([
      [7, { id: 7, parentId: 1 }],
      [8, { id: 8, parentId: 1 }],
      [20, { id: 20, parentId: 2 }],
    ])
    const tagRows = new Map<number, Tag>([
      [70, { id: 70, anchorId: 7, parentId: 1 }],
      [80, { id: 80, anchorId: 8, parentId: 1 }],
      [90, { id: 90, anchorId: 90, parentId: 1 }],
      [200, { id: 200, anchorId: 20, parentId: 2 }],
    ])
    const cases = ([`shadowed`, `renamed`] as const).map((spelling) => {
      const mainAlias =
        correlation !== `main` && spelling === `shadowed` ? `issue` : `main`
      const anchorAlias =
        correlation === `main` && spelling === `shadowed` ? `issue` : `anchor`
      const name = `mixed-chain-${first}-${second}-${correlation}-${mode}-${spelling}`
      const parents = createScopedSource(
        `${name}-parent`,
        [...parentRows.values()],
        `eager`,
      )
      const mains = createScopedSource(
        `${name}-main`,
        [...mainRows.values()],
        mode,
      )
      const anchors = createScopedSource(
        `${name}-anchor`,
        [...anchorRows.values()],
        mode,
      )
      const tags = createScopedSource(
        `${name}-tag`,
        [...tagRows.values()],
        mode,
      )
      mains.collection.createIndex((row) => row.parentId, {
        indexType: BasicIndex,
      })
      mains.collection.createIndex((row) => row.anchorId, {
        indexType: BasicIndex,
      })
      anchors.collection.createIndex((row) => row.parentId, {
        indexType: BasicIndex,
      })
      anchors.collection.createIndex((row) => row.id, {
        indexType: BasicIndex,
      })
      tags.collection.createIndex((row) => row.anchorId, {
        indexType: BasicIndex,
      })
      tags.collection.createIndex((row) => row.parentId, {
        indexType: BasicIndex,
      })
      const live = createLiveQueryCollection({
        query: new Query()
          .from({ issue: parents.collection })
          .select(({ issue: parent }) => ({
            id: parent.id,
            rows: toArray(
              new Query()
                .from({ [mainAlias]: mains.collection })
                .join(
                  { [anchorAlias]: anchors.collection },
                  (context: Context) =>
                    eq(
                      (context[mainAlias] as Main).anchorId,
                      (context[anchorAlias] as Anchor).id,
                    ),
                  first,
                )
                .join(
                  { tag: tags.collection },
                  (context: Context) =>
                    eq(
                      (context[anchorAlias] as Anchor).id,
                      (context.tag as Tag).anchorId,
                    ),
                  second,
                )
                .where((context: Context) =>
                  correlation === `main`
                    ? eq((context[mainAlias] as Main).parentId, parent.id)
                    : correlation === `joined`
                      ? eq((context[anchorAlias] as Anchor).parentId, parent.id)
                      : eq((context.tag as Tag).parentId, parent.id),
                )
                .select((context: Context) => ({
                  mainId: (context[mainAlias] as Main).id,
                  anchorId: (context[anchorAlias] as Anchor).id,
                  tagId: (context.tag as Tag).id,
                  marker: parent.marker,
                  missingMain: isUndefined((context[mainAlias] as Main).id),
                  missingAnchor: isUndefined(
                    (context[anchorAlias] as Anchor).id,
                  ),
                  missingTag: isUndefined((context.tag as Tag).id),
                })),
            ),
          })),
      })
      return { spelling, parents, mains, anchors, tags, live }
    })

    await withHistoryCleanup(
      async () => {
        for (const entry of cases) await entry.live.preload()
        const check = (cut: string) => {
          const expected = model(
            parentRows,
            mainRows,
            anchorRows,
            tagRows,
            first,
            second,
            correlation,
          )
          for (const entry of cases) {
            const actual = sortRows(
              entry.live.toArray.flatMap(({ id, rows }) =>
                rows.map((row) => ({ parentId: id, ...row })),
              ),
            )
            expect(actual, `${entry.spelling} at ${cut}`).toEqual(expected)
          }
        }
        check(`initial publication`)

        tagRows.delete(80)
        for (const entry of cases) entry.tags.remove(80)
        await flushPromises()
        check(`second joined source disappears`)

        const newMain = { id: 12, parentId: 1, anchorId: 8 }
        mainRows.set(12, newMain)
        for (const entry of cases) entry.mains.put(newMain)
        await flushPromises()
        check(`first joined source gains a match`)

        mainRows.delete(12)
        for (const entry of cases) entry.mains.remove(12)
        await flushPromises()
        check(`first joined source loses its match`)

        const restoredTag = { id: 80, anchorId: 8, parentId: 1 }
        tagRows.set(80, restoredTag)
        for (const entry of cases) entry.tags.put(restoredTag)
        await flushPromises()
        check(`second joined source returns`)

        anchorRows.delete(7)
        for (const entry of cases) entry.anchors.remove(7)
        await flushPromises()
        check(`first joined source disappears`)

        const changedParent = { id: 1, marker: `CHANGED` }
        parentRows.set(1, changedParent)
        for (const entry of cases) entry.parents.put(changedParent)
        await flushPromises()
        check(`ancestor value changes`)
      },
      () =>
        cases.flatMap((entry) => [
          () => entry.live.cleanup(),
          () => entry.parents.collection.cleanup(),
          () => entry.mains.collection.cleanup(),
          () => entry.anchors.collection.cleanup(),
          () => entry.tags.collection.cleanup(),
        ]),
    )
  }

  const mixedOuterJoinChainsLaw = `Mixed outer-join chains retain absent source roles.`

  oracleProperty({
    id: `includes-alias-shadowing.mixed-outer-join-chains`,
    law: {
      statement: mixedOuterJoinChainsLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: mixedOuterJoinChainsCells,
    label: ({ first, second, correlation, mode }) =>
      `${first} then ${second}, ${correlation} correlation, ${mode} sources`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(mixedOuterJoinChainsLaw, plan, observe, () =>
        judgeMixedOuterJoinChains(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # Join operands keep their lexical source
 *
 * A captured ancestor reference is an available expression on the main side
 * of a child's join, even when the joined source uses the same alias. The
 * child-local and ancestor terms can form one join key, and an ancestor can
 * also supply the entire main-side key. The model uses their numeric values
 * and the joined source's ID; swapping equality operands or
 * renaming the joined source cannot change the projected rows. The history
 * changes each role at a public-row checkpoint, in both source modes.
 */
describe(`captured ancestor join operands retain their bindings`, () => {
  type Parent = { id: number; offset: number }
  type Child = { id: number; parentId: number; base: number }
  type Target = { id: number }
  type AncestorSide = `main` | `joined` | `soleMain`
  type Expected = { parentId: number; childId: number; targetId: number }

  const model = (
    parents: ReadonlyMap<number, Parent>,
    children: ReadonlyMap<number, Child>,
    targets: ReadonlyMap<number, Target>,
    ancestorSide: AncestorSide,
  ): Array<{ id: number; rows: Array<Expected> }> =>
    [...parents.values()]
      .map((parent) => ({
        id: parent.id,
        rows: [...children.values()]
          .filter((child) => child.parentId === parent.id)
          .flatMap((child) =>
            [...targets.values()]
              .filter((target) => {
                if (ancestorSide === `main`)
                  return target.id === child.base + parent.offset
                if (ancestorSide === `joined`)
                  return child.base === target.id + parent.offset
                return target.id === parent.offset
              })
              .map((target) => ({
                parentId: parent.id,
                childId: child.id,
                targetId: target.id,
              })),
          )
          .sort((a, b) => a.childId - b.childId),
      }))
      .sort((a, b) => a.id - b.id)

  const capturedJoinOperandsCells = ([`eager`, `onDemand`] as const).map(
    (mode) => ({ mode }),
  )

  async function judgeCapturedJoinOperands({
    mode,
  }: (typeof capturedJoinOperandsCells)[number]): Promise<void> {
    const parentRows = new Map<number, Parent>([[1, { id: 1, offset: 1 }]])
    const childRows = new Map<number, Child>([
      [10, { id: 10, parentId: 1, base: 6 }],
    ])
    const targetRows = new Map<number, Target>([
      [1, { id: 1 }],
      [2, { id: 2 }],
      [3, { id: 3 }],
      [4, { id: 4 }],
      [5, { id: 5 }],
      [7, { id: 7 }],
      [8, { id: 8 }],
    ])
    const cases = ([`issue`, `target`] as const).flatMap((alias) =>
      ([`childFirst`, `joinedFirst`] as const).flatMap((order) =>
        ([`main`, `joined`, `soleMain`] as const).map((ancestorSide) => {
          const parents = createScopedSource(
            `operand-parent-${mode}-${alias}-${order}-${ancestorSide}`,
            [...parentRows.values()],
            `eager`,
          )
          const children = createScopedSource(
            `operand-child-${mode}-${alias}-${order}-${ancestorSide}`,
            [...childRows.values()],
            mode,
          )
          const targets = createScopedSource(
            `operand-target-${mode}-${alias}-${order}-${ancestorSide}`,
            [...targetRows.values()],
            mode,
          )
          children.collection.createIndex((row) => row.parentId, {
            indexType: BasicIndex,
          })
          targets.collection.createIndex((row) => row.id, {
            indexType: BasicIndex,
          })
          const construct = () =>
            createLiveQueryCollection({
              query: new Query()
                .from({ issue: parents.collection })
                .select(({ issue: ancestor }) => ({
                  id: ancestor.id,
                  rows: toArray(
                    new Query()
                      .from({ child: children.collection })
                      .innerJoin(
                        { [alias]: targets.collection },
                        (context: Context) => {
                          const child = context.child as Child
                          const target = context[alias] as Target
                          const mainKey =
                            ancestorSide === `main`
                              ? add(child.base, ancestor.offset)
                              : ancestorSide === `soleMain`
                                ? ancestor.offset
                                : child.base
                          const joinedKey =
                            ancestorSide === `joined`
                              ? add(target.id, ancestor.offset)
                              : target.id
                          return order === `childFirst`
                            ? eq(mainKey, joinedKey)
                            : eq(joinedKey, mainKey)
                        },
                      )
                      .where((context: Context) =>
                        eq((context.child as Child).parentId, ancestor.id),
                      )
                      .select((context: Context) => ({
                        parentId: ancestor.id,
                        childId: (context.child as Child).id,
                        targetId: (context[alias] as Target).id,
                      })),
                  ),
                })),
            })
          let live: ReturnType<typeof construct> | undefined
          let constructionFailure: { error: unknown } | undefined
          try {
            live = construct()
          } catch (error) {
            constructionFailure = { error }
          }
          return {
            alias,
            order,
            ancestorSide,
            parents,
            children,
            targets,
            live,
            constructionFailure,
          }
        }),
      ),
    )

    const observe = (live: NonNullable<(typeof cases)[number][`live`]>) =>
      live.toArray
        .map(({ id, rows }) => ({
          id,
          rows: rows
            .map(({ parentId, childId, targetId }) => ({
              parentId,
              childId,
              targetId,
            }))
            .sort((a, b) => a.childId - b.childId),
        }))
        .sort((a, b) => a.id - b.id)

    await withHistoryCleanup(
      async () => {
        // These are valid lexical ancestor operands. Rejection is a result of
        // the receiving path, not evidence that the oracle failed to start.
        // Preserve the original error beside the public-row comparisons.
        for (const entry of cases) {
          oracleAssertion(`valid captured join construction`, () =>
            expect(entry.constructionFailure).toBeUndefined(),
          )
          let acquisitionFailure: { error: unknown } | undefined
          try {
            await entry.live!.preload()
          } catch (error) {
            acquisitionFailure = { error }
          }
          oracleAssertion(`valid captured join initial publication`, () =>
            expect(acquisitionFailure).toBeUndefined(),
          )
        }
        const check = (cut: string) => {
          for (const entry of cases) {
            oracleAssertion(`captured join rows at ${cut}`, () =>
              expect(
                observe(entry.live!),
                `${entry.alias}, ${entry.order}, ${entry.ancestorSide} at ${cut}`,
              ).toEqual(
                model(parentRows, childRows, targetRows, entry.ancestorSide),
              ),
            )
          }
        }
        check(`initial publication`)

        const changedParent = { id: 1, offset: 2 }
        parentRows.set(1, changedParent)
        for (const entry of cases) entry.parents.put(changedParent)
        await flushPromises()
        check(`ancestor key update`)

        const changedChild = { id: 10, parentId: 1, base: 5 }
        childRows.set(10, changedChild)
        for (const entry of cases) entry.children.put(changedChild)
        await flushPromises()
        check(`child key update`)

        for (const id of [2, 3, 7]) targetRows.delete(id)
        for (const entry of cases) {
          for (const id of [2, 3, 7]) entry.targets.remove(id)
        }
        await flushPromises()
        check(`joined row removal`)

        for (const id of [2, 3, 7]) targetRows.set(id, { id })
        for (const entry of cases) {
          for (const id of [2, 3, 7]) entry.targets.put({ id })
        }
        await flushPromises()
        check(`joined row return`)
      },
      () =>
        cases.flatMap((entry) => [
          () => entry.live?.cleanup(),
          () => entry.parents.collection.cleanup(),
          () => entry.children.collection.cleanup(),
          () => entry.targets.collection.cleanup(),
        ]),
    )
  }

  const capturedJoinOperandsLaw = `Captured ancestor join operands retain their bindings across alias and equality order.`

  oracleProperty({
    id: `includes-alias-shadowing.captured-join-operands`,
    law: {
      statement: capturedJoinOperandsLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: capturedJoinOperandsCells,
    label: ({ mode }) =>
      `${mode} sources preserve captured operands across alias and equality order`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(capturedJoinOperandsLaw, plan, observe, () =>
        judgeCapturedJoinOperands(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # A real ancestor remains available in grouping, HAVING, and ordering
 *
 * The rejected foreign references above must not turn into a ban on captured
 * ancestors. ARCHITECTURE.md's route-context law says a valid ancestor value
 * is attached before a child aggregate, filter, or order that uses it. This
 * plain-row model groups each parent's children by score, keeps groups whose
 * count exceeds that parent's threshold, and sorts the selected group score
 * by that parent's direction. Alias spelling is absent from the model. The public include
 * crosses a shadowed and renamed child alias, eager/on-demand sources, and
 * parent and child updates; exact ordered child rows are compared at each cut.
 */
describe(`grouped includes keep valid ancestor references`, () => {
  type Parent = { id: number; threshold: number; direction: number }
  type Child = { id: number; parentId: number; score: number }
  type Group = { score: number; total: number }
  const model = (
    parents: ReadonlyMap<number, Parent>,
    children: ReadonlyMap<number, Child>,
  ): Array<{ id: number; rows: Array<Group> }> =>
    [...parents.values()]
      .map((parent) => {
        const counts = new Map<number, number>()
        for (const child of children.values()) {
          if (child.parentId === parent.id) {
            counts.set(child.score, (counts.get(child.score) ?? 0) + 1)
          }
        }
        return {
          id: parent.id,
          rows: [...counts]
            .filter(([, total]) => total > parent.threshold)
            .map(([score, total]) => ({ score, total }))
            .sort(
              (a, b) => a.score * parent.direction - b.score * parent.direction,
            ),
        }
      })
      .sort((a, b) => a.id - b.id)

  const groupedAncestorReferencesCells = ([`eager`, `onDemand`] as const).map(
    (mode) => ({ mode }),
  )

  // The former test body, unchanged.
  async function judgeGroupedAncestorReferences({
    mode,
  }: (typeof groupedAncestorReferencesCells)[number]): Promise<void> {
    const parentRows = new Map<number, Parent>([
      [1, { id: 1, threshold: 0, direction: 1 }],
      [2, { id: 2, threshold: 0, direction: -1 }],
    ])
    const childRows = new Map<number, Child>([
      [10, { id: 10, parentId: 1, score: 1 }],
      [11, { id: 11, parentId: 1, score: 3 }],
      [20, { id: 20, parentId: 2, score: 1 }],
      [21, { id: 21, parentId: 2, score: 1 }],
      [22, { id: 22, parentId: 2, score: 2 }],
    ])
    const cases = ([`issue`, `child`] as const).map((alias) => {
      const name = `group-ancestor-${mode}-${alias}`
      const parents = createScopedSource(
        `${name}-parent`,
        [...parentRows.values()],
        `eager`,
      )
      const children = createScopedSource(
        `${name}-child`,
        [...childRows.values()],
        mode,
      )
      children.collection.createIndex((row) => row.parentId, {
        indexType: BasicIndex,
      })
      const live = createLiveQueryCollection({
        query: new Query()
          .from({ issue: parents.collection })
          .select(({ issue: parent }) => ({
            id: parent.id,
            rows: toArray(
              new Query()
                .from({ [alias]: children.collection })
                .where((context: Context) =>
                  eq((context[alias] as Child).parentId, parent.id),
                )
                .groupBy((context: Context) => (context[alias] as Child).score)
                .select((context: Context) => ({
                  score: (context[alias] as Child).score,
                  total: count((context[alias] as Child).id),
                }))
                .having((context: Context) =>
                  gt(count((context[alias] as Child).id), parent.threshold),
                )
                .orderBy(
                  (context: Context) =>
                    multiply(
                      (context.$selected as Group).score,
                      parent.direction,
                    ),
                  `asc`,
                ),
            ),
          })),
      })
      return { alias, parents, children, live }
    })

    await withHistoryCleanup(
      async () => {
        for (const entry of cases) await entry.live.preload()
        const check = (cut: string) => {
          const expected = model(parentRows, childRows)
          for (const entry of cases) {
            expect(
              entry.live.toArray
                .map(({ id, rows }) => ({
                  id,
                  rows: rows.map(({ score, total }) => ({ score, total })),
                }))
                .sort((a, b) => a.id - b.id),
              `${entry.alias} at ${cut}`,
            ).toEqual(expected)
          }
        }
        check(`initial publication`)

        const stricterParent = { id: 2, threshold: 1, direction: -1 }
        parentRows.set(2, stricterParent)
        for (const entry of cases) entry.parents.put(stricterParent)
        await flushPromises()
        check(`ancestor threshold changes`)

        const changedChild = { id: 22, parentId: 2, score: 1 }
        childRows.set(22, changedChild)
        for (const entry of cases) entry.children.put(changedChild)
        await flushPromises()
        check(`child changes group`)

        const reversedParent = { id: 1, threshold: 0, direction: -1 }
        parentRows.set(1, reversedParent)
        for (const entry of cases) entry.parents.put(reversedParent)
        await flushPromises()
        check(`ancestor sort direction changes`)
      },
      () =>
        cases.flatMap((entry) => [
          () => entry.live.cleanup(),
          () => entry.parents.collection.cleanup(),
          () => entry.children.collection.cleanup(),
        ]),
    )
  }

  const groupedAncestorReferencesLaw = `Grouped includes keep valid ancestor references across shadowing and updates.`

  oracleProperty({
    id: `includes-alias-shadowing.grouped-ancestor-references`,
    law: {
      statement: groupedAncestorReferencesLaw,
      authority: `The Identity section and normative law 1 (alpha-renaming) of packages/db/src/query/live/ARCHITECTURE.md: aliases are lexical names, a captured reference keeps its binding when a nested query shadows its alias, and source identity is preserved through plan rewrites, as stated at the start of this owner.`,
      limits: `The enumerated cells of this fixture over controlled source Collections, as stated beside it; no other query shape or provider timing.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: groupedAncestorReferencesCells,
    label: ({ mode }) =>
      `${mode} grouped includes use ancestors across shadowing and updates`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(groupedAncestorReferencesLaw, plan, observe, () =>
        judgeGroupedAncestorReferences(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # A joined QueryRef cannot read an enclosing query's sibling source
 *
 * A joined QueryRef receives its own source stream and any actual ancestor
 * route. The enclosing query's preceding FROM source is not part of that
 * stream. Capturing that sibling's ref inside the QueryRef's join condition
 * must reject before preload can accept public rows. The independent scope
 * model calls the sibling unavailable even when its alias matches the
 * QueryRef's local alias. The grammar crosses root or include placement,
 * matching or renamed alias, and eager or on-demand sources. The
 * neighboring control below puts a real ancestor in the same nested join and
 * compares its public rows with plain relational recomputation.
 */
describe(`joined subqueries reject captured sibling sources`, () => {
  type Row = { id: number }
  const placements = [`root`, `include`] as const
  const modes = [`eager`, `onDemand`] as const
  const aliases = [`local`, `inner`] as const
  type SiblingCapture = {
    placement: (typeof placements)[number]
    mode: (typeof modes)[number]
    alias: (typeof aliases)[number]
    id: number
  }
  const states = [`root sibling capture`, `include sibling capture`] as const
  const stateFor = (placement: (typeof placements)[number]) =>
    placement === `root` ? states[0] : states[1]
  const siblingCapture = fc.record({
    placement: fc.constantFrom(...placements),
    mode: fc.constantFrom(...modes),
    alias: fc.constantFrom(...aliases),
    id: fc.integer({ min: 1, max: 100 }),
  })
  const siblingShapes = placements.flatMap((placement) =>
    modes.flatMap((mode) =>
      aliases.map((alias) => ({ placement, mode, alias })),
    ),
  )

  const scopeLaw = `A joined QueryRef rejects a captured sibling before accepting public rows.`

  oracleProperty({
    id: `includes-alias-shadowing.joined-subquery-sibling`,
    law: {
      statement: scopeLaw,
      authority: `Live-query ARCHITECTURE.md, Identity and normative law 1.`,
      limits: `A joined QueryRef with one captured sibling operand, built at the Collection root or inside one inline include.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileCollectionQuery`,
      `src/query/compiler/index.ts#compileQueryInternal`,
    ],
    histories: {
      arbitrary: siblingCapture,
      runs: 20,
      fixedSeeds: [2326],
      states: [...states],
      constructed: siblingShapes.map((shape) => ({
        name: `${shape.placement} ${shape.mode} ${shape.alias} sibling capture`,
        enters: [stateFor(shape.placement)],
        build: (history: SiblingCapture) => ({ ...history, ...shape }),
      })),
    },
    resolve: (history) => history,
    // The joined QueryRef's local source and the captured sibling are
    // different declarations for every spelling and source mode.
    model: () => ({ scopeRejection: true, acceptedRows: false }),
    async driver({ placement, mode, alias, id }, observe) {
      const rows = [{ id }]
      const main = createScopedSource(`sibling-main`, rows, mode)
      const inner = createScopedSource(`sibling-inner`, rows, mode)
      const probe = createScopedSource(`sibling-probe`, rows, mode)
      const parent = createScopedSource(`sibling-parent`, rows, mode)
      const sources = [main, inner, probe, parent]
      const cleanups: Array<() => Promise<void>> = []

      await withHistoryCleanup(
        async () => {
          let scopeRejection = false
          const publication = { acceptedRows: false }
          let readSize: (() => number) | undefined
          try {
            let siblingRef!: number
            const base = new Query()
              .from({ local: main.collection })
              .where((context: Context) => {
                const local = context.local as Row
                siblingRef = local.id
                return eq(local.id, id)
              })
            const joined = new Query()
              .from({ [alias]: inner.collection })
              .innerJoin({ probe: probe.collection }, ({ probe: row }) => {
                observe(`reach`, stateFor(placement))
                return eq(siblingRef, row.id)
              })
              .select((context: Context) => ({
                id: (context[alias] as Row).id,
              }))
            const child = base
              .innerJoin({ nested: joined }, ({ local, nested }) =>
                eq(local.id, nested.id),
              )
              .select(({ local, nested }) => ({
                localId: local.id,
                joinedId: nested.id,
              }))
            const live =
              placement === `root`
                ? createLiveQueryCollection({ query: child })
                : createLiveQueryCollection({
                    query: new Query()
                      .from({ parent: parent.collection })
                      .select(({ parent: row }) => ({
                        id: row.id,
                        rows: toArray(
                          child.where(({ local }) => eq(local.id, row.id)),
                        ),
                      })),
                  })
            cleanups.push(() => live.cleanup())
            readSize = () => live.size
            live.onFirstReady(() => {
              publication.acceptedRows = live.size > 0
            })
            await live.preload()
          } catch (error) {
            if (!(error instanceof QueryCompilationError)) throw error
            scopeRejection = /out of scope/.test(error.message)
          }
          observe(`scope admission`, {
            scopeRejection,
            acceptedRows: publication.acceptedRows || (readSize?.() ?? 0) > 0,
          })
        },
        () => [
          ...cleanups,
          ...sources.map(
            ({ collection }) =>
              () =>
                collection.cleanup(),
          ),
        ],
      )
    },
    check(history, trace, expected) {
      const actual = trace.find(
        ({ checkpoint }) => checkpoint === `scope admission`,
      )?.value
      return trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === stateFor(history.placement),
      ) && JSON.stringify(actual) === JSON.stringify(expected)
        ? pass
        : violation(
            `scope admission`,
            `The sibling operand must be rejected before accepting rows`,
            scopeLaw,
            { actual, expected },
          )
    },
    calibrations: placements.map((placement) => ({
      name: `rejects missing ${placement} sibling capture`,
      law: scopeLaw,
      history: { constructed: `${placement} eager local sibling capture` },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
  })

  /**
   * A joined QueryRef receives actual ancestor route context. Source identity,
   * rather than the inner alias spelling, decides each captured reference.
   *
   * The grammar varies source mode, shadowing, IDs, relation width and an absent
   * probe. The four original two-parent cases remain fixed histories. Removing
   * a probe and restoring it tests the same accepted capture after publication.
   */
  const ancestorAliases = [`issue`, `inner`] as const
  type AncestorCapture = {
    mode: (typeof modes)[number]
    alias: (typeof ancestorAliases)[number]
    id: number
    width: number
    omitLastProbe: boolean
  }
  const ancestorShapes = modes.flatMap((mode) =>
    ancestorAliases.map((alias) => ({ mode, alias })),
  )
  const ancestorState = ({
    mode,
    alias,
  }: Pick<AncestorCapture, `mode` | `alias`>) =>
    `${mode} ${alias === `issue` ? `shadowed` : `renamed`} ancestor capture`
  const ancestorStates = ancestorShapes.map(ancestorState)
  const requiredAncestorState = new WeakMap<AncestorCapture, string>()
  const joinedSubqueryAncestorLaw = `A joined subquery may capture an actual ancestor, whatever its inner alias.`

  oracleProperty({
    id: `includes-alias-shadowing.joined-subquery-ancestor`,
    law: {
      statement: joinedSubqueryAncestorLaw,
      authority: `Live-query ARCHITECTURE.md, Identity and normative law 1: a joined QueryRef may read actual ancestor route context, and captured references retain their lexical binding under shadowing.`,
      limits: `One inline include with an INNER-joined QueryRef whose filter, nested join and projection read the actual ancestor. Controlled eager and on-demand sources, two to four integer-keyed parents, and settled preload and probe remove/restore cuts. No arbitrary expression tree, nested include depth or asynchronous provider scheduling.`,
    },
    owns: [
      `src/collection/change-events.ts#createFilterFunctionFromExpression`,
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/builder/index.ts`,
      `src/query/builder/query-ir.ts#getQueryIR`,
      `src/query/ir-stable-identity.ts#getQueryIdentity`,
      `src/query/compiler/index.ts#compileCollectionQuery`,
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/joins.ts#processJoins`,
      `src/query/compiler/joins.ts#processSource`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/optimizer.ts#optimizeQuery`,
    ],
    histories: {
      arbitrary: fc.record({
        mode: fc.constantFrom(...modes),
        alias: fc.constantFrom(...ancestorAliases),
        id: fc.integer({ min: -100, max: 100 }),
        width: fc.integer({ min: 2, max: 4 }),
        omitLastProbe: fc.boolean(),
      }),
      runs: 20,
      fixedSeeds: [2326],
      states: ancestorStates,
      fixed: ancestorShapes.map(({ mode, alias }) => ({
        name: `${mode} joined subquery may capture an actual ancestor with inner alias ${alias}`,
        history: { mode, alias, id: 1, width: 2, omitLastProbe: false },
      })),
      constructed: ancestorShapes.flatMap((shape) =>
        Array.from({ length: 5 }, (_, index) => ({
          name: `${ancestorState(shape)}/${index}`,
          enters: [ancestorState(shape)],
          build(sample: AncestorCapture) {
            const history = { ...sample, ...shape }
            requiredAncestorState.set(history, ancestorState(shape))
            return history
          },
        })),
      ),
    },
    resolve(history) {
      const parentRows = Array.from({ length: history.width }, (_, index) => ({
        id: history.id + index,
      }))
      return {
        ...history,
        parentRows,
        mainRows: [...parentRows, { id: history.id + history.width }],
        innerRows: [...parentRows, { id: history.id + history.width + 1 }],
        probeRows: parentRows.slice(0, history.omitLastProbe ? -1 : undefined),
        requiredState: requiredAncestorState.get(history),
      }
    },
    model({ parentRows, mainRows, innerRows, probeRows, id }) {
      // A parent owns a joined row exactly when the main, inner and probe
      // relations all contain its ID. Alias text and compiler validation do
      // not participate in this ordinary relational recomputation.
      const rows = (probes: ReadonlyArray<Row>) =>
        parentRows.map((parent) => ({
          id: parent.id,
          rows: mainRows.flatMap((main) =>
            innerRows
              .filter(
                (inner) =>
                  main.id === inner.id &&
                  main.id === parent.id &&
                  probes.some((probe) => probe.id === parent.id),
              )
              .map((inner) => ({
                localId: main.id,
                joinedId: inner.id,
                ancestorId: parent.id,
              })),
          ),
        }))
      return {
        preload: rows(probeRows),
        probeRemoved: rows(probeRows.filter((probe) => probe.id !== id)),
        probeRestored: rows(probeRows),
      }
    },
    async driver(plan, observe) {
      const { mode, alias } = plan
      // Source fixture creation stays outside the admission observation. A
      // broken fixture or cleanup is a harness error, not a scope verdict.
      const parent = createScopedSource(
        `ancestor-parent`,
        plan.parentRows,
        `eager`,
      )
      const main = createScopedSource(`ancestor-main`, plan.mainRows, mode)
      const inner = createScopedSource(`ancestor-inner`, plan.innerRows, mode)
      const probe = createScopedSource(`ancestor-probe`, plan.probeRows, mode)
      const cleanups: Array<() => Promise<void>> = []
      const capture = { authored: false }
      await withHistoryCleanup(
        async () => {
          const construct = () =>
            createLiveQueryCollection({
              query: new Query()
                .from({ issue: parent.collection })
                .select(({ issue: ancestor }) => {
                  const joinedQuery = new Query()
                    .from({ [alias]: inner.collection })
                    .where((context: Context) =>
                      eq((context[alias] as Row).id, ancestor.id),
                    )
                    .innerJoin({ probe: probe.collection }, ({ probe: row }) =>
                      eq(ancestor.id, row.id),
                    )
                    .select((context: Context) => ({
                      id: (context[alias] as Row).id,
                      ancestorId: ancestor.id,
                    }))
                  capture.authored = true
                  return {
                    id: ancestor.id,
                    rows: toArray(
                      new Query()
                        .from({ local: main.collection })
                        .innerJoin(
                          { nested: joinedQuery },
                          ({ local: row, nested }) => eq(row.id, nested.id),
                        )
                        .where(({ local: row }) => eq(row.id, ancestor.id))
                        .select(({ local: row, nested }) => ({
                          localId: row.id,
                          joinedId: nested.id,
                          ancestorId: nested.ancestorId,
                        })),
                    ),
                  }
                }),
            })
          let live: ReturnType<typeof construct>
          // Construction and preload are public admission paths. Rejecting
          // this legal capture violates the law before any row comparison.
          try {
            live = construct()
            cleanups.push(() => live.cleanup())
            await live.preload()
          } catch (error) {
            observe(`ancestor admission`, {
              outcome: `rejected`,
              error: error instanceof Error ? error.message : String(error),
            })
            return
          }
          observe(`ancestor admission`, { outcome: `ready` })
          const read = () =>
            live.toArray
              .map(({ id, rows }) => ({
                id,
                rows: rows
                  .map(({ localId, joinedId, ancestorId }) => ({
                    localId,
                    joinedId,
                    ancestorId,
                  }))
                  .sort((left, right) => left.localId - right.localId),
              }))
              .sort((left, right) => left.id - right.id)
          const initial = read()
          if (capture.authored && initial.some(({ rows }) => rows.length > 0))
            observe(`reach`, ancestorState(plan))
          observe(`preload`, initial)
          probe.remove(plan.id)
          await flushPromises()
          observe(`probeRemoved`, read())
          probe.put({ id: plan.id })
          await flushPromises()
          observe(`probeRestored`, read())
        },
        () => [
          ...cleanups,
          ...[parent, main, inner, probe].map(
            ({ collection }) =>
              () =>
                collection.cleanup(),
          ),
        ],
      )
    },
    check(plan, trace, expected) {
      for (const [checkpoint, wanted] of [
        [`ancestor admission`, { outcome: `ready` }],
        ...Object.entries(expected),
        [`reach`, plan.requiredState ?? ancestorState(plan)],
      ] as const) {
        const actual = trace.find(
          (entry) => entry.checkpoint === checkpoint,
        )?.value
        if (JSON.stringify(actual) !== JSON.stringify(wanted))
          return violation(
            checkpoint,
            `A valid actual-ancestor capture was rejected or its joined rows lost their ancestor binding.`,
            joinedSubqueryAncestorLaw,
            { actual, expected: wanted },
          )
      }
      return pass
    },
    calibrations: [
      ...ancestorStates.map((state) => ({
        name: `${state}: rejects missing generated reach`,
        law: joinedSubqueryAncestorLaw,
        history: { constructed: `${state}/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
      {
        name: `rejects a missing valid ancestor result`,
        law: joinedSubqueryAncestorLaw,
        history: { constructed: `${ancestorStates[0]}/0` },
        corrupt: (trace) =>
          trace.filter(({ checkpoint }) => checkpoint !== `preload`),
      },
    ],
  })
})
