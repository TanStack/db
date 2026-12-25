/**
 * This oracle owns where the query optimizer may move a predicate without
 * changing a live query's result, checked on the first public snapshot of
 * nested aggregate and outer-join queries and on what `optimizeQuery` returns.
 * It owns `createCollection`, `createLiveQueryCollection` and `optimizeQuery`.
 *
 * ```ts
 * q.from({ s: q.from({ b }).select(({ b }) => ({ k: max(b.k), total: sum(b.v) }))).leftJoin({ a }, on).where(({ s }) => eq(s.k, 2))
 *                                // → the one total row over every source row, when the outer predicate accepts it; no row when it rejects it
 * q.from({ s: grouped }).leftJoin({ a }, on).where(({ s }) => eq(s.k, 1)) // → that group's whole total
 * optimizeQuery(query)           // → a predicate enters a nonnullable source once; its outer copy stays residual where an outer join applies it
 * q.from({ l }).leftJoin({ r }, on).where(or(...)) // → the independently joined rows, unmatched rows included, at the first snapshot
 * ```
 *
 * An outer predicate on an aggregate subquery's result must run after the
 * aggregate. Moving it to source rows can change or remove the result.
 *
 * Model: recompute the global total from source rows, then apply the outer
 * predicate to the projected aggregate row. A materialized Collection checks
 * this model through the public query API. The production driver nests the
 * same aggregate under a left join so predicate pushdown is eligible. Both
 * queries are observed at the first public snapshot after synchronous sync.
 *
 * Grammar: direct, arithmetic-wrapped, conditional-branch, and
 * conditional-default global aggregates. The nested query crosses each shape
 * with an accepting and rejecting outer predicate; a grouped query is the
 * control. A global aggregate cannot select a source field that is not
 * aggregated (that throws), so its `k` field is `max(b.k)`, which is 2 here.
 * A predicate on `k` pushed to source rows would filter them and change the
 * total. The rejecting predicate distinguishes filtering after aggregation
 * from dropping the predicate altogether.
 * An inner join has a separate boundary: the global aggregate joins when its
 * computed total matches an anchor. A materialized aggregate Collection
 * supplies a second formulation for matching and nonmatching controls.
 * The fixed matching and nonmatching scenarios are ordinary tests in
 * optimizer-semantics.test.ts.
 * The nested matching cases also reject an all-empty QueryRef implementation.
 */

import { fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'
import { createLiveQueryCollection } from '../../src/query/index.js'
import { createCollection } from '../../src/collection/index.js'
import { optimizeQuery } from '../../src/query/optimizer.js'
import {
  add,
  and,
  caseWhen,
  eq,
  gte,
  isUndefined,
  max,
  or,
  sum,
} from '../../src/query/builder/functions.js'
import {
  CollectionRef,
  Func,
  PropRef,
  QueryRef,
  Value,
} from '../../src/query/ir.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { readExactBucket } from '../../src/indexes/index-runtime.js'
import { mockSyncCollectionOptions, stripVirtualProps } from '../utils.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import {
  expectedTerms,
  inertCollection,
  members,
  observedTerms,
  predicate,
  rows,
  sourceTerms,
  teams,
} from './optimizer-semantics-support.js'
import type { BasicExpression, QueryIR, Where } from '../../src/query/ir.js'
import type { Member, Row, Team } from './optimizer-semantics-support.js'

describe('optimizer aggregate semantics', () => {
  const aggregateShapes = [
    `direct`,
    `wrapped`,
    `caseWhenCondition`,
    `caseWhenDefault`,
  ] as const
  // One global aggregate shape: the materialized and nested queries are
  // compared with `expectedAggregateTotals`.
  function runAggregateShape(shape: (typeof aggregateShapes)[number]): void {
    const source = createCollection(
      mockSyncCollectionOptions<Row>({
        id: `optimizer-aggregate-source-${shape}`,
        getKey: (row) => row.id,
        initialData: rows,
      }),
    )
    const anchor = createCollection(
      mockSyncCollectionOptions({
        id: `optimizer-aggregate-anchor-${shape}`,
        getKey: (row: { id: number; target: number }) => row.id,
        initialData: [{ id: 1, target: 30 }],
      }),
    )
    const modelTotal = rows.reduce((total, row) => total + row.v, 0)
    const expected = expectedAggregateTotals(shape, rows)

    const aggregate = createLiveQueryCollection({
      startSync: true,
      query: (q) =>
        q.from({ b: source }).select(({ b }) => ({
          k: max(b.k),
          total:
            shape === `direct`
              ? sum(b.v)
              : shape === `wrapped`
                ? add(sum(b.v), 0)
                : shape === `caseWhenCondition`
                  ? caseWhen(eq(sum(b.v), modelTotal), 1, 0)
                  : caseWhen(eq(1, 2), 0, sum(b.v)),
        })),
    })
    expect(aggregate.toArray.map(stripVirtualProps)).toEqual(
      expected.map((row) => ({ k: 2, ...row })),
    )

    const materialized = createLiveQueryCollection({
      startSync: true,
      query: (q) =>
        q
          .from({ s: aggregate })
          .leftJoin({ a: anchor }, ({ s, a }) => eq(s.total, a.target))
          .where(({ s }) => eq(s.k, 2))
          .select(({ s }) => ({ total: s.total })),
    })
    expect(materialized.toArray.map(stripVirtualProps)).toEqual(expected)

    for (const outerPredicate of [`accept`, `reject`] as const) {
      const nested = createLiveQueryCollection({
        startSync: true,
        query: (q) => {
          const summary = q.from({ b: source }).select(({ b }) => ({
            k: max(b.k),
            total:
              shape === `direct`
                ? sum(b.v)
                : shape === `wrapped`
                  ? add(sum(b.v), 0)
                  : shape === `caseWhenCondition`
                    ? caseWhen(eq(sum(b.v), modelTotal), 1, 0)
                    : caseWhen(eq(1, 2), 0, sum(b.v)),
          }))
          return q
            .from({ s: summary })
            .leftJoin({ a: anchor }, ({ s, a }) => eq(s.total, a.target))
            .where(({ s }) =>
              outerPredicate === `accept` ? eq(s.k, 2) : eq(s.k, 1),
            )
            .select(({ s }) => ({ total: s.total }))
        },
      })
      expect(nested.toArray.map(stripVirtualProps)).toEqual(
        outerPredicate === `accept` ? expected : [],
      )
    }
  }

  // A literal field of an aggregate subquery has one value for every group,
  // but no source row holds it. Under a join the optimizer pushes outer
  // predicates toward sources; one on a literal field must stay outside the
  // aggregate subquery, where it would remove every source row.
  function runLiteralFieldHistory(): void {
    const source = createCollection(
      mockSyncCollectionOptions<Row>({
        id: `optimizer-literal-source`,
        getKey: (row) => row.id,
        initialData: rows,
      }),
    )
    const anchor = createCollection(
      mockSyncCollectionOptions({
        id: `optimizer-literal-anchor`,
        getKey: (row: { id: number; target: number }) => row.id,
        initialData: [{ id: 1, target: 1 }],
      }),
    )
    for (const grouped of [false, true]) {
      const query = createLiveQueryCollection({
        startSync: true,
        query: (q) => {
          const base = q.from({ b: source })
          const summary = grouped
            ? base
                .groupBy(({ b }) => b.k)
                .select(({ b }) => ({ k: b.k, tag: `x`, total: sum(b.v) }))
            : base.select(({ b }) => ({ k: 1, tag: `x`, total: sum(b.v) }))
          return q
            .from({ s: summary })
            .leftJoin({ a: anchor }, ({ s, a }) => eq(s.k, a.target))
            .where(({ s }) => eq(s.tag, `x`))
            .select(({ s }) => ({ k: s.k, total: s.total }))
        },
      })
      expect(
        query.toArray
          .map(stripVirtualProps)
          .sort((a: any, b: any) => (a.k < b.k ? -1 : 1)),
        grouped ? `grouped` : `single group`,
      ).toEqual(expectedLiteralFieldRows(grouped, rows))
    }
  }

  function runGroupKeyHistory(): void {
    const source = createCollection(
      mockSyncCollectionOptions<Row>({
        id: `optimizer-grouped-source`,
        getKey: (row) => row.id,
        initialData: rows,
      }),
    )
    const anchor = createCollection(
      mockSyncCollectionOptions({
        id: `optimizer-grouped-anchor`,
        getKey: (row: { id: number; target: number }) => row.id,
        initialData: [{ id: 1, target: 1 }],
      }),
    )
    const grouped = createLiveQueryCollection({
      startSync: true,
      query: (q) => {
        const summary = q
          .from({ b: source })
          .groupBy(({ b }) => b.k)
          .select(({ b }) => ({ k: b.k, total: add(sum(b.v), 0) }))
        return q
          .from({ s: summary })
          .leftJoin({ a: anchor }, ({ s, a }) => eq(s.k, a.target))
          .where(({ s }) => eq(s.k, 1))
          .select(({ s }) => ({ k: s.k, total: s.total }))
      },
    })
    expect(grouped.toArray.map(stripVirtualProps)).toEqual(
      expectedGroupKeyRows(rows),
    )
  }

  oracleProperty({
    id: `optimizer-semantics.aggregate-shapes`,
    law: {
      statement: `An outer predicate on an aggregate subquery's result runs after the aggregate, so a nested global aggregate publishes its one total row and an accepting outer predicate keeps it.`,
      authority: `The optimizer's predicate-pushdown and outer-join contract stated above.`,
      limits: `Direct, arithmetic-wrapped, conditional-branch, and conditional-default global aggregates, each with accepting and rejecting outer predicates.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/optimizer.ts#optimizeQuery',
    ],
    histories: aggregateShapes,
    label: (shape) =>
      `${shape} global aggregate keeps post-aggregate filtering`,
    resolve: (shape) => ({ shape }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`optimizer semantics`, plan, observe, () =>
        runAggregateShape(plan.shape),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `optimizer-semantics.literal-field`,
    law: {
      statement: `A predicate on a literal field of an aggregate subquery stays outside the aggregate, so each aggregate stays whole under a left join.`,
      authority: `The optimizer's predicate-pushdown and outer-join contract stated above.`,
      limits: `One grouped and one single-group summary under a left join.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/optimizer.ts#optimizeQuery',
    ],
    histories: [
      `literal-field filtering keeps each aggregate whole under a left join`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`optimizer semantics`, plan, observe, () =>
        runLiteralFieldHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `optimizer-semantics.group-key`,
    law: {
      statement: `Filtering on the grouping key keeps that group's whole total under a left join.`,
      authority: `The optimizer's predicate-pushdown and outer-join contract stated above.`,
      limits: `One grouped summary under a left join.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/optimizer.ts#optimizeQuery',
    ],
    histories: [
      `group-key filtering keeps each grouped aggregate under a left join`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`optimizer semantics`, plan, observe, () =>
        runGroupKeyHistory(),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * A predicate may enter a nonnullable source once. An outer join still applies
 * that predicate to the joined row, so its outer copy stays residual. A
 * nullable-side predicate stays regular and must not enter its source. This
 * follows the optimizer's stated predicate-pushdown and outer-join contract.
 *
 * Model: the table below states each join side's relational role. It does not
 * use the optimizer's nullable-source classifier. `observedTerms` only reads
 * the output IR; it retains duplicate predicates and residual markers. Plain
 * array joins independently compute the expected first public snapshot.
 *
 * Bounded grammar: LEFT, RIGHT, INNER, and FULL joins; one or two pushable
 * equality predicates; separate WHERE clauses or one AND; both clause orders;
 * greater-than, nullable-field and namespace-only isUndefined controls; then
 * a LEFT/INNER chain with two distinct pushable sources and chains ending in
 * RIGHT/FULL. A source-free false clause and an ordered QueryRef that declines
 * pushdown check preservation of regular predicates. Re-optimizing output
 * checks the later-pass boundary. The public driver includes matched and
 * unmatched rows, an OR predicate that accepts an unmatched row, and a
 * source-free false predicate that rejects every row. The fixed source-free,
 * namespace, ordered-QueryRef, and later-pass witnesses are ordinary tests in
 * optimizer-semantics.test.ts.
 *
 * The structural checkpoint is `optimizeQuery` return: each source and outer
 * predicate has its expected exact multiplicity and marker, and the extracted
 * source clauses exclude nullable sources. The public
 * checkpoint is the first synchronous live-query Collection snapshot. These
 * checks do not claim incremental histories, arbitrary functions, UNIONs, or
 * a maximum wall-clock runtime.
 */

describe(`optimizer residual convergence`, () => {
  const joins = [
    { type: `left`, teamPush: true, memberPush: false, residual: true },
    { type: `right`, teamPush: false, memberPush: true, residual: true },
    { type: `inner`, teamPush: true, memberPush: true, residual: false },
    { type: `full`, teamPush: false, memberPush: false, residual: false },
  ] as const

  const residualCells = joins.flatMap((join) =>
    ([`separate`, `and`] as const).flatMap((form) =>
      [false, true].flatMap((reversed) =>
        [false, true].map((twoActive) => ({ join, form, reversed, twoActive })),
      ),
    ),
  )
  // One structural cell: `optimizeQuery` output, and a later pass over it,
  // compared with `expectedPushdownShape`.
  function runResidualCell({
    join,
    form,
    reversed,
    twoActive,
  }: (typeof residualCells)[number]): void {
    const teamKeys = [`team.active=true`]
    const memberKeys = [`member.userId=100`]
    const clauses = [
      predicate(`team`, `active`, true),
      predicate(`member`, `userId`, 100),
    ]
    if (twoActive) {
      if (join.type === `right`) {
        memberKeys.push(`member.role="admin"`)
        clauses.push(predicate(`member`, `role`, `admin`))
      } else {
        teamKeys.push(`team.region="west"`)
        clauses.push(predicate(`team`, `region`, `west`))
      }
    }
    const ordered = reversed ? [...clauses].reverse() : clauses
    const where: Array<Where> =
      form === `and` ? [new Func(`and`, ordered)] : ordered
    const collection = inertCollection(`residual-oracle`)
    const query: QueryIR = {
      from: new CollectionRef(collection, `team`),
      join: [
        {
          type: join.type,
          from: new CollectionRef(collection, `member`),
          on: new Func('eq', [
            new PropRef([`team`, `id`]),
            new PropRef([`member`, `teamId`]),
          ]),
        },
      ],
      where,
    }

    const result = optimizeQuery(query)
    const optimized = result.optimizedQuery
    const shape = expectedPushdownShape(join, teamKeys, memberKeys)
    expect([...result.sourceWhereClauses.keys()].sort()).toEqual(
      shape.sourceAliases,
    )
    for (const [alias, keys] of [
      [`team`, teamKeys],
      [`member`, memberKeys],
    ] as const) {
      const clause = result.sourceWhereClauses.get(alias)
      if (clause) {
        expect(observedTerms([clause])).toEqual(expectedTerms(keys, false))
      }
    }
    const laterPass = optimizeQuery(optimized).optimizedQuery
    for (const actual of [optimized, laterPass]) {
      expect(sourceTerms(actual.from)).toEqual(shape.teamSource)
      expect(sourceTerms(actual.join![0]!.from)).toEqual(shape.memberSource)
      expect(observedTerms(actual.where)).toEqual(shape.where)
      expect(actual.where).toHaveLength(shape.whereLength)
    }
  }

  // One outer join's first public snapshot, compared with
  // `expectedPreservedJoinRows`.
  function runPreservedJoin(joinType: `left` | `right`): void {
    const teamCollection = createCollection(
      mockSyncCollectionOptions<Team>({
        id: `optimizer-residual-${joinType}-teams`,
        getKey: (row) => row.id,
        initialData: teams,
      }),
    )
    const memberCollection = createCollection(
      mockSyncCollectionOptions<Member>({
        id: `optimizer-residual-${joinType}-members`,
        getKey: (row) => row.id,
        initialData: members,
      }),
    )

    const expected = expectedPreservedJoinRows(joinType, teams, members)

    const result =
      joinType === `left`
        ? createLiveQueryCollection({
            startSync: true,
            query: (q) =>
              q
                .from({ team: teamCollection })
                .leftJoin({ member: memberCollection }, ({ team, member }) =>
                  eq(team.id, member.teamId),
                )
                .where(({ team }) => eq(team.active, true))
                .where(({ member }) =>
                  or(isUndefined(member.id), eq(member.userId, 100)),
                )
                .select(({ team, member }) => ({
                  teamId: team.id,
                  memberId: member.id,
                })),
          })
        : createLiveQueryCollection({
            startSync: true,
            query: (q) =>
              q
                .from({ team: teamCollection })
                .rightJoin({ member: memberCollection }, ({ team, member }) =>
                  eq(team.id, member.teamId),
                )
                .where(({ member }) => eq(member.userId, 100))
                .where(({ team }) =>
                  or(isUndefined(team.id), eq(team.active, true)),
                )
                .select(({ team, member }) => ({
                  teamId: team.id,
                  memberId: member.id,
                })),
          })
    const actual = result.toArray
      .map(stripVirtualProps)
      .map((row) => {
        if (row === undefined) throw new Error(`Missing joined result row`)
        return [row.teamId ?? null, row.memberId ?? null]
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    expect(actual).toEqual(expected)
  }

  function runTwoActiveSourcesHistory(): void {
    const tags = [
      { id: 20, teamId: 1, region: `west` },
      { id: 21, teamId: 2, region: `west` },
      { id: 22, teamId: 3, region: `west` },
      { id: 23, teamId: 3, region: `east` },
    ]
    const teamCollection = createCollection(
      mockSyncCollectionOptions<Team>({
        id: `optimizer-residual-chain-teams`,
        getKey: (row) => row.id,
        initialData: teams,
      }),
    )
    const memberCollection = createCollection(
      mockSyncCollectionOptions<Member>({
        id: `optimizer-residual-chain-members`,
        getKey: (row) => row.id,
        initialData: members,
      }),
    )
    const tagCollection = createCollection(
      mockSyncCollectionOptions({
        id: `optimizer-residual-chain-tags`,
        getKey: (row: (typeof tags)[number]) => row.id,
        initialData: tags,
      }),
    )

    const expected = expectedChainRows(teams, members, tags)

    const result = createLiveQueryCollection({
      startSync: true,
      query: (q) =>
        q
          .from({ team: teamCollection })
          .leftJoin({ member: memberCollection }, ({ team, member }) =>
            eq(team.id, member.teamId),
          )
          .innerJoin({ tag: tagCollection }, ({ team, tag }) =>
            eq(team.id, tag.teamId),
          )
          .where(({ member }) =>
            or(isUndefined(member.id), eq(member.userId, 100)),
          )
          .where(({ team }) => eq(team.active, true))
          .where(({ tag }) => eq(tag.region, `west`))
          .select(({ team, member, tag }) => ({
            teamId: team.id,
            memberId: member.id,
            tagId: tag.id,
          })),
    })
    const actual = result.toArray
      .map(stripVirtualProps)
      .map((row) => {
        return [row.teamId, row.memberId ?? null, row.tagId]
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    expect(actual).toEqual(expected)
  }

  oracleProperty({
    id: `optimizer-semantics.residual-pushdown`,
    law: {
      statement: `A predicate enters a nonnullable source once, its outer copy stays residual where an outer join applies it, and a nullable-side predicate stays regular, at optimizeQuery return and after a later pass.`,
      authority: `The optimizer's predicate-pushdown and outer-join contract stated above.`,
      limits: `LEFT, RIGHT, INNER, and FULL joins with one or two pushable predicates, separate or AND clauses, and both clause orders.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/optimizer.ts#optimizeQuery',
    ],
    histories: residualCells,
    label: ({ join, form, reversed, twoActive }) =>
      `${join.type} ${form} reversed=${reversed} twoActive=${twoActive} preserves each predicate once`,
    resolve: (cell) => ({ cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`optimizer semantics`, plan, observe, () =>
        runResidualCell(plan.cell),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `optimizer-semantics.preserved-join`,
    law: {
      statement: `An outer join with residual predicates publishes the independently joined rows at its first public snapshot.`,
      authority: `The optimizer's predicate-pushdown and outer-join contract stated above.`,
      limits: `One LEFT and one RIGHT join with an OR predicate that accepts an unmatched row.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/optimizer.ts#optimizeQuery',
    ],
    histories: [`left`, `right`] as const,
    label: (joinType) =>
      `${joinType} join publishes the independently joined rows`,
    resolve: (joinType) => ({ joinType }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`optimizer semantics`, plan, observe, () =>
        runPreservedJoin(plan.joinType),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `optimizer-semantics.two-active-chain`,
    law: {
      statement: `A LEFT/INNER chain with two distinct pushable sources publishes the independently joined rows.`,
      authority: `The optimizer's predicate-pushdown and outer-join contract stated above.`,
      limits: `One LEFT then INNER join chain.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/optimizer.ts#optimizeQuery',
    ],
    histories: [`two active sources publish the independently joined rows`],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`optimizer semantics`, plan, observe, () =>
        runTwoActiveSourcesHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  type DeepStackSpec =
    | { kind: `direct`; op: `and` | `or`; depth: number }
    | { kind: `ordered-and`; depth: number }
    | { kind: `queryref-join-or`; depth: number }
    | { kind: `empty-and-pair` }

  type DeepStackObs = {
    threw: boolean
    ids: Array<number>
  }

  // Where the optimizer put the deep OR of the joined QueryRef history: the
  // outer WHERE and the QueryRef's own WHERE, as optimizeQuery returns them.
  type DeepStackPlanObs =
    | { threw: true }
    | { outerWhere: number; innerWhere: number; innerIsOr: boolean }

  type DeepStackExpected = DeepStackObs & { plan?: DeepStackPlanObs }

  const isOrExpression = (where: Where | undefined): boolean => {
    const expr =
      where !== undefined && `expression` in where ? where.expression : where
    return expr?.type === `func` && expr.name === `or`
  }

  // The ordered AND read, generated. A deep AND chain of `id >= 0` conjuncts
  // and an `keep = true` conjunct select rows, which come back ordered by `v`
  // with ties, nulls and both directions. Each row's `v` is drawn from a few
  // values, so ties are common. The read's public result is the rows in the
  // requested order, and ties may come in any order (docs/guides/sorting.md).
  type OrderedAndRow = { id: number; v: number | null; keep: boolean }
  type OrderedAndSpec = {
    rows: Array<OrderedAndRow>
    depth: number
    direction: `asc` | `desc`
    nulls: `first` | `last`
  }
  type OrderedAndObs = { threw: boolean; keys: Array<number> }
  type OrderedAndExpected = {
    threw: boolean
    terms: Array<number | null>
    pool: Array<number>
  }

  // Nulls go first or last, as asked. Values compare by the direction.
  const compareOrderedTerms = (
    a: number | null,
    b: number | null,
    spec: Pick<OrderedAndSpec, `direction` | `nulls`>,
  ): number => {
    if (a === null || b === null) {
      if (a === b) return 0
      const nullFirst = spec.nulls === `first`
      return (a === null) === nullFirst ? -1 : 1
    }
    return spec.direction === `asc` ? a - b : b - a
  }

  type OrderedAndDraw = Omit<OrderedAndSpec, `rows`> & {
    rows: Array<Omit<OrderedAndRow, `id`>>
  }

  const orderedAndArb: fc.Arbitrary<OrderedAndDraw> = fc.record({
    rows: fc.array(
      fc.record({
        v: fc.constantFrom<number | null>(null, 0, 1, 2, 2),
        keep: fc.constantFrom(true, false, false, false, false, false),
      }),
      { minLength: 1, maxLength: 40 },
    ),
    depth: fc.constantFrom(3, 50),
    direction: fc.constantFrom<`asc` | `desc`>(`asc`, `desc`),
    nulls: fc.constantFrom<`first` | `last`>(`first`, `last`),
  })

  oracleProperty<OrderedAndDraw, OrderedAndExpected, OrderedAndSpec>({
    id: `optimizer-semantics.ordered-and-generated`,
    law: {
      statement: `For every AND chain of id-range conjuncts with an equality conjunct on a boolean column, an ordered currentStateAsChanges read publishes the matching rows in the requested order: the sort terms of the returned rows are the terms of the matching rows, nulls first or last as asked and values in the requested direction, and each tied row may come in any order.`,
      authority: `docs/guides/sorting.md, "The sorting law" and "What a tie means" (tied rows may come in any order); AGENTS.md Algorithm Efficiency rule for deep chains; src/query/compiler/evaluators.ts SQL 3VL logical contract (keep is never null).`,
      limits: `Rows of 1..40 with ids 1..n, v drawn from null, 0, 1, 2 (ties common), keep true in about one row in six, chains of depth 3 or 50 (depth 4000 is the enumerated property above), orderBy v asc or desc with nulls first or last, a BTree index on v (asc, nulls first) and on keep. Reads run without a limit, so the LIMIT cut through a tie is not generated here.`,
    },
    owns: [
      `src/query/optimizer.ts#optimizeQuery`,
      `src/query/compiler/evaluators.ts`,
      `src/collection/change-events.ts`,
    ],
    histories: {
      arbitrary: orderedAndArb,
      runs: 40,
      fixedSeeds: [20261224],
      states: [`ordered AND bypass lookup`],
      constructed: [
        {
          name: `ordered AND reads a small keep bucket under the bypass cap`,
          enters: [`ordered AND bypass lookup`],
          build: (base): OrderedAndDraw => ({
            ...base,
            rows: Array.from({ length: 40 }, (_, index) => ({
              v: index % 4 === 0 ? null : index % 3,
              // Two matches with different v (2 and 0), so reversing them leaves the allowed set.
              keep: index === 5 || index === 6,
            })),
            depth: 50,
            direction: `desc`,
            // The v index sorts nulls first, so only nulls first matches it.
            nulls: `first`,
          }),
        },
      ],
    },
    resolve: (draw): OrderedAndSpec => ({
      ...draw,
      rows: draw.rows.map((row, index) => ({ id: index + 1, ...row })),
    }),
    model: (spec): OrderedAndExpected => {
      const matching = spec.rows.filter((row) => row.keep)
      const terms = matching
        .map((row) => row.v)
        .sort((a, b) => compareOrderedTerms(a, b, spec))
      return {
        threw: false,
        terms,
        pool: matching.map((row) => row.id),
      }
    },
    driver: async (spec, observe) => {
      const col = createCollection<OrderedAndRow, number>({
        id: `ordered-and-generated-${spec.rows.length}-${spec.depth}`,
        getKey: (row) => row.id,
        startSync: true,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            begin()
            for (const row of spec.rows) write({ type: `insert`, value: row })
            commit()
            markReady()
            return () => {}
          },
        },
      })
      col.createIndex((row) => row.v, { indexType: BTreeIndex })
      col.createIndex((row) => row.keep, { indexType: BTreeIndex })
      // The selective bypass's entry: exact-bucket lookups on the keep index.
      let bucketLookups = 0
      const keepIndex = [...col.indexes.values()].find(
        (idx) =>
          idx.expression.type === `ref` && idx.expression.path[0] === `keep`,
      ) as unknown as
        { [readExactBucket]?: (value: unknown) => unknown } | undefined
      const lookup = keepIndex?.[readExactBucket]
      if (keepIndex && lookup) {
        keepIndex[readExactBucket] = (value: unknown) => {
          bucketLookups++
          return lookup.call(keepIndex, value)
        }
      }
      let threw = false
      let keys: Array<number> = []
      try {
        let expr: BasicExpression<boolean> = new Func(`gte`, [
          new PropRef([`id`]),
          new Value(0),
        ])
        for (let i = 1; i < spec.depth; i++) {
          expr = new Func(`and`, [
            expr,
            new Func(`gte`, [new PropRef([`id`]), new Value(0)]),
          ])
        }
        const changes = col.currentStateAsChanges({
          where: new Func(`and`, [
            expr,
            new Func(`eq`, [new PropRef([`keep`]), new Value(true)]),
          ]),
          orderBy: [
            {
              expression: new PropRef([`v`]),
              compareOptions: {
                direction: spec.direction,
                nulls: spec.nulls,
                stringSort: `locale`,
              },
            },
          ],
        })
        keys = changes === undefined ? [] : changes.map((change) => change.key)
      } catch {
        threw = true
      } finally {
        await col.cleanup()
      }
      if (bucketLookups > 0) observe(`reach`, `ordered AND bypass lookup`)
      observe(`result`, { threw, keys } satisfies OrderedAndObs)
    },
    check: (spec, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry)
        return violation(`result`, `missing result`, `ordered AND read`)
      const actual = entry.value as OrderedAndObs
      if (actual.threw !== expected.threw) {
        return violation(
          `result.threw`,
          `expected threw=${expected.threw}, observed ${actual.threw}`,
          `ordered AND read`,
        )
      }
      if (actual.keys.length !== expected.terms.length) {
        return violation(
          `result.keys`,
          `expected ${expected.terms.length} rows, observed ${actual.keys.length}`,
          `ordered AND read`,
        )
      }
      // The allowed set: the terms come in order, and each returned key is a
      // distinct matching row whose term is the one owed at its position.
      const pool = new Set(expected.pool)
      const termOf = new Map(spec.rows.map((row) => [row.id, row.v]))
      const seen = new Set<number>()
      for (let i = 0; i < actual.keys.length; i++) {
        const key = actual.keys[i]!
        if (!pool.has(key) || seen.has(key)) {
          return violation(
            `result.keys`,
            `position ${i} returned ${key}, not a distinct matching row`,
            `ordered AND read`,
          )
        }
        seen.add(key)
        if (termOf.get(key) !== expected.terms[i]) {
          return violation(
            `result.keys`,
            `position ${i} returned row ${key} with sort term ${JSON.stringify(termOf.get(key))}, expected ${JSON.stringify(expected.terms[i])}`,
            `ordered AND read`,
          )
        }
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects a reversed sort-term order`,
        history: {
          constructed: `ordered AND reads a small keep bucket under the bypass cap`,
        },
        law: `ordered AND read`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as OrderedAndObs),
                    keys: [...(entry.value as OrderedAndObs).keys].reverse(),
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty<DeepStackSpec, DeepStackExpected>({
    id: `optimizer-semantics.deep-and-stack-safety`,
    law: {
      statement: `Deep left-nested AND and OR chains (up to 4,000 terms with decisive true, false, and null/UNKNOWN operands, including pushdown through a joined QueryRef, and an AND chain read through an ordered currentStateAsChanges with an eligible BTree order index) and empty AND pairs optimize, compile and read without overflowing the JavaScript call stack or throwing optimizer errors, and publish the exact rows matching the independent 3VL model in the requested order.`,
      authority: `AGENTS.md Algorithm Efficiency rule and src/query/optimizer.ts / evaluators.ts SQL 3VL logical contract.`,
      limits: `Enumerated direct AND/OR chains at depths 50 and 4,000, ordered AND reads at depths 50 and 4,000 with an id BTree order index and a v BTree equality index on the six fixed rows (ties, a null, and generated rows are in optimizer-semantics.ordered-and-generated), joined QueryRef 4,000-deep OR pushdown, and direct IR empty AND pair.`,
    },
    owns: [
      `src/query/optimizer.ts#optimizeQuery`,
      `src/query/ir.ts#collectPropRefs`,
      `src/query/compiler/evaluators.ts`,
      `src/collection/change-events.ts`,
    ],
    histories: [
      { kind: `direct` as const, op: `and` as const, depth: 50 },
      { kind: `direct` as const, op: `and` as const, depth: 4000 },
      { kind: `direct` as const, op: `or` as const, depth: 50 },
      { kind: `direct` as const, op: `or` as const, depth: 4000 },
      { kind: `queryref-join-or` as const, depth: 4000 },
      { kind: `empty-and-pair` as const },
      // Appended so the calibrations' enumerated indices stay stable.
      { kind: `ordered-and` as const, depth: 50 },
      { kind: `ordered-and` as const, depth: 4000 },
    ],
    label: (spec) =>
      spec.kind === `ordered-and`
        ? `reads ${spec.depth} nested AND terms in requested order through an ordered index without stack overflow`
        : spec.kind === `direct`
          ? `optimizes ${spec.depth} nested ${spec.op.toUpperCase()} terms without stack overflow`
          : spec.kind === `queryref-join-or`
            ? `pushes ${spec.depth} nested OR terms through joined QueryRef without stack overflow`
            : `optimizes two empty AND clauses as identity true without throwing`,
    resolve: (spec) => spec,
    model: (spec): DeepStackExpected => {
      if (spec.kind === `empty-and-pair`) {
        // Both empty ANDs are identity true: no clause is left in either place.
        return {
          threw: false,
          ids: [1, 2, 3, 4],
          plan: { outerWhere: 0, innerWhere: 0, innerIsOr: false },
        }
      }
      // The matches (v = 1, keep) are 1, 5 and 6 in requested id order.
      if (spec.kind === `ordered-and`) return { threw: false, ids: [1, 5, 6] }
      if (spec.kind === `queryref-join-or`) {
        // Pushdown moves the whole OR into the QueryRef, so the outer WHERE is
        // empty and the QueryRef holds one OR clause.
        return {
          threw: false,
          ids: [1, 4],
          plan: { outerWhere: 0, innerWhere: 1, innerIsOr: true },
        }
      }
      return {
        threw: false,
        ids: spec.op === `and` ? [1] : [1, 4],
      }
    },
    driver: async (plan, observe) => {
      type DeepRow = { id: number; v: number | null; keep: boolean }
      const sourceRows: Array<DeepRow> = [
        { id: 1, v: 1, keep: true },
        { id: 2, v: 0, keep: true },
        { id: 3, v: null, keep: true },
        { id: 4, v: 1, keep: false },
      ]
      // The ordered reads insert their matches out of requested order, so a
      // reversed traversal of the id index changes the returned sequence.
      const orderedRows: Array<DeepRow> = [
        { id: 6, v: 1, keep: true },
        { id: 2, v: 0, keep: true },
        { id: 1, v: 1, keep: true },
        { id: 5, v: 1, keep: true },
        { id: 4, v: 1, keep: false },
        { id: 3, v: null, keep: true },
      ]
      const dataset = plan.kind === `ordered-and` ? orderedRows : sourceRows
      const col = createCollection<DeepRow, number>({
        id: `deep-stack-${plan.kind}-${`depth` in plan ? plan.depth : 0}`,
        getKey: (row) => row.id,
        startSync: true,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            begin()
            for (const row of dataset) {
              write({ type: `insert`, value: row })
            }
            commit()
            markReady()
            return () => {}
          },
        },
      })
      if (plan.kind === `empty-and-pair`) {
        let threw = false
        let ids: Array<number> = []
        let q: ReturnType<typeof createLiveQueryCollection> | undefined
        try {
          const { optimizedQuery } = optimizeQuery({
            from: new CollectionRef(col as never, `r`),
            where: [new Func(`and`, []), new Func(`and`, [])],
          })
          observe(`plan`, {
            outerWhere: optimizedQuery.where?.length ?? 0,
            innerWhere: 0,
            innerIsOr: false,
          } satisfies DeepStackPlanObs)
          // The rows come from the production read of the same two empty
          // WHERE clauses, so the expectation is not derived from the fixture.
          q = createLiveQueryCollection((qb) =>
            qb
              .from({ r: col })
              .where(() => new Func(`and`, []))
              .where(() => new Func(`and`, []))
              .select(({ r }) => ({ id: r.id })),
          )
          await q.preload()
          ids = q.toArray
            .map((r) => (r as { id: number }).id)
            .sort((a, b) => a - b)
        } catch {
          threw = true
        } finally {
          await q?.cleanup()
          await col.cleanup()
        }
        observe(`result`, { threw, ids } satisfies DeepStackObs)
        return
      }

      if (plan.kind === `ordered-and`) {
        col.createIndex((r) => r.id, { indexType: BTreeIndex })
        col.createIndex((r) => r.v, { indexType: BTreeIndex })
        let threw = false
        let ids: Array<number> = []
        try {
          let expr: BasicExpression<boolean> = new Func(`eq`, [
            new PropRef([`v`]),
            new Value(1),
          ])
          for (let i = 0; i < plan.depth; i++) {
            expr = new Func(`and`, [
              expr,
              new Func(`gte`, [new PropRef([`id`]), new Value(0)]),
            ])
          }
          const changes = col.currentStateAsChanges({
            where: new Func(`and`, [
              expr,
              new Func(`eq`, [new PropRef([`keep`]), new Value(true)]),
            ]),
            orderBy: [
              {
                expression: new PropRef([`id`]),
                compareOptions: {
                  direction: `asc`,
                  nulls: `first`,
                  stringSort: `locale`,
                },
              },
            ],
          })
          ids = changes === undefined ? [] : changes.map((change) => change.key)
        } catch {
          threw = true
        } finally {
          await col.cleanup()
        }
        observe(`result`, { threw, ids } satisfies DeepStackObs)
        return
      }

      if (plan.kind === `queryref-join-or`) {
        const right = createCollection<{ id: number }, number>({
          id: `deep-stack-right-${plan.depth}`,
          getKey: (row) => row.id,
          startSync: true,
          sync: {
            sync: ({ begin, write, commit, markReady }) => {
              begin()
              for (const row of sourceRows) {
                write({ type: `insert`, value: { id: row.id } })
              }
              commit()
              markReady()
              return () => {}
            },
          },
        })
        // The same joined shape as the live query, optimized directly, so the
        // plan records where the optimizer placed the deep OR.
        const eqS = (n: number) =>
          new Func(`eq`, [new PropRef([`s`, `v`]), new Value(n)])
        const deepOr = Array.from({ length: plan.depth }).reduce<
          BasicExpression<boolean>
        >((expr) => new Func(`or`, [expr, eqS(-1)]), eqS(999))
        const planOr = new Func(`or`, [deepOr, eqS(1)])
        try {
          const { optimizedQuery } = optimizeQuery({
            from: new QueryRef(
              {
                from: new CollectionRef(col as never, `r`),
                select: {
                  id: new PropRef([`r`, `id`]),
                  v: new PropRef([`r`, `v`]),
                },
              },
              `s`,
            ),
            join: [
              {
                from: new CollectionRef(right as never, `j`),
                type: `inner`,
                on: new Func(`eq`, [
                  new PropRef([`s`, `id`]),
                  new PropRef([`j`, `id`]),
                ]),
              },
            ],
            where: [planOr],
            select: { id: new PropRef([`s`, `id`]) },
          })
          const inner =
            optimizedQuery.from.type === `queryRef`
              ? (optimizedQuery.from.query.where ?? [])
              : []
          observe(`plan`, {
            outerWhere: optimizedQuery.where?.length ?? 0,
            innerWhere: inner.length,
            innerIsOr: isOrExpression(inner[0]),
          } satisfies DeepStackPlanObs)
        } catch {
          observe(`plan`, { threw: true } satisfies DeepStackPlanObs)
        }

        let threw = false
        let ids: Array<number> = []
        let q: ReturnType<typeof createLiveQueryCollection> | undefined
        try {
          q = createLiveQueryCollection((qb) => {
            const sub = qb
              .from({ r: col })
              .select(({ r }) => ({ id: r.id, v: r.v }))
            return qb
              .from({ s: sub })
              .join({ j: right }, ({ s, j }) => eq(s.id, j.id))
              .where(({ s }) => {
                let expr = eq(s.v, 999)
                for (let i = 0; i < plan.depth; i++) {
                  expr = or(expr, eq(s.v, -1))
                }
                return or(expr, eq(s.v, 1))
              })
              .select(({ s }) => ({ id: s.id }))
          })
          await q.preload()
          ids = q.toArray
            .map((r) => (r as { id: number }).id)
            .sort((a, b) => a - b)
        } catch {
          threw = true
        } finally {
          await q?.cleanup()
          await right.cleanup()
          await col.cleanup()
        }
        observe(`result`, { threw, ids } satisfies DeepStackObs)
        return
      }

      let threw = false
      let ids: Array<number> = []
      let q: ReturnType<typeof createLiveQueryCollection> | undefined
      try {
        q = createLiveQueryCollection((qb) =>
          qb.from({ r: col }).where(({ r }) => {
            if (plan.op === `and`) {
              let expr = eq(r.v, 1)
              for (let i = 0; i < plan.depth; i++) {
                expr = and(expr, gte(r.id, 0))
              }
              return and(expr, eq(r.keep, true))
            }
            let expr = eq(r.v, 999)
            for (let i = 0; i < plan.depth; i++) {
              expr = or(expr, eq(r.v, -1))
            }
            return or(expr, eq(r.v, 1))
          }),
        )
        await q.preload()
        ids = q.toArray
          .map((r) => (r as { id: number }).id)
          .sort((a, b) => a - b)
      } catch {
        threw = true
      } finally {
        await q?.cleanup()
        await col.cleanup()
      }
      observe(`result`, { threw, ids } satisfies DeepStackObs)
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((e) => e.checkpoint === `result`)
      if (!entry) {
        return violation(
          `result`,
          `missing result`,
          `deep predicate stack safety`,
        )
      }
      const { plan: expectedPlan, ...expectedRows } = expected
      if (expectedPlan === undefined) {
        return (
          differs(
            `result`,
            `deep predicate stack safety`,
            entry.value,
            expectedRows,
          ) ?? pass
        )
      }
      const planEntry = trace.find((e) => e.checkpoint === `plan`)
      if (!planEntry) {
        return violation(`plan`, `missing plan`, `deep predicate stack safety`)
      }
      return (
        differs(
          `result`,
          `deep predicate stack safety`,
          entry.value,
          expectedRows,
        ) ??
        differs(
          `plan`,
          `deep predicate stack safety`,
          planEntry.value,
          expectedPlan,
        ) ??
        pass
      )
    },
    calibrations: [
      {
        name: `rejects a deep OR left in the outer WHERE of the joined QueryRef`,
        history: { enumerated: 4 },
        law: `deep predicate stack safety`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `plan`
              ? {
                  ...entry,
                  value: { outerWhere: 1, innerWhere: 0, innerIsOr: false },
                }
              : entry,
          ),
      },
      {
        name: `rejects stack overflow on joined QueryRef 4000-deep OR pushdown`,
        history: { enumerated: 4 },
        law: `deep predicate stack safety`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? { ...entry, value: { threw: true, ids: [] } }
              : entry,
          ),
      },
      {
        name: `rejects a reversed ordered AND read`,
        history: { enumerated: 6 },
        law: `deep predicate stack safety`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? { ...entry, value: { threw: false, ids: [6, 5, 1] } }
              : entry,
          ),
      },
      {
        name: `rejects an empty-where optimized read that returns no rows`,
        history: { enumerated: 5 },
        law: `deep predicate stack safety`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? { ...entry, value: { threw: false, ids: [] } }
              : entry,
          ),
      },
    ],
  })
})

/**
 * The aggregate law: a nested global aggregate publishes one total row, and an
 * accepting outer predicate keeps it. The caseWhenCondition shape publishes the
 * condition's value, 1, rather than the total.
 */
function expectedAggregateTotals(shape: string, sourceRows: Array<Row>) {
  const modelTotal = sourceRows.reduce((total, row) => total + row.v, 0)
  return [{ total: shape === `caseWhenCondition` ? 1 : modelTotal }]
}

/**
 * The literal-field law: a literal select field has one value per group, so a
 * predicate on it stays outside the aggregate. Ungrouped, the one row sums the
 * whole source.
 */
function expectedLiteralFieldRows(grouped: boolean, sourceRows: Array<Row>) {
  const total = (filter: (row: Row) => boolean) =>
    sourceRows.filter(filter).reduce((n, row) => n + row.v, 0)
  const keys = [...new Set(sourceRows.map((row) => row.k))].sort((a, b) =>
    a < b ? -1 : 1,
  )
  return grouped
    ? keys.map((k) => ({ k, total: total((row) => row.k === k) }))
    : [{ k: 1, total: total(() => true) }]
}

/** The group-key law: filtering on the grouping key keeps that group's total. */
function expectedGroupKeyRows(sourceRows: Array<Row>) {
  return [
    {
      k: 1,
      total: sourceRows
        .filter((row) => row.k === 1)
        .reduce((n, row) => n + row.v, 0),
    },
  ]
}

type JoinRole = {
  readonly type: string
  readonly teamPush: boolean
  readonly memberPush: boolean
  readonly residual: boolean
}

/**
 * The pushdown law: a side's predicates enter its source only when that side
 * is nonnullable. A residual copy stays in the outer WHERE where the join keeps
 * it. The predicate multiset is the same before and after each pass.
 */
function expectedPushdownShape(
  join: JoinRole,
  teamKeys: Array<string>,
  memberKeys: Array<string>,
) {
  return {
    sourceAliases: [
      ...(join.teamPush ? [`team`] : []),
      ...(join.memberPush ? [`member`] : []),
    ].sort(),
    teamSource: join.teamPush ? expectedTerms(teamKeys, false) : [],
    memberSource: join.memberPush ? expectedTerms(memberKeys, false) : [],
    where: [
      ...(!join.teamPush || join.residual
        ? expectedTerms(teamKeys, join.teamPush)
        : []),
      ...(!join.memberPush || join.residual
        ? expectedTerms(memberKeys, join.memberPush)
        : []),
    ].sort((a, b) => a.key.localeCompare(b.key)),
    whereLength: join.type === `inner` ? 0 : join.type === `full` ? 1 : 2,
  }
}

/**
 * The preserved-join law: the model joins the arrays fully, including the
 * unmatched preserved side, then applies the WHERE rule to each joined occurrence.
 */
function expectedPreservedJoinRows(
  joinType: `left` | `right`,
  teamRows: Array<Team>,
  memberRows: Array<Member>,
) {
  const pairs: Array<{ team?: Team; member?: Member }> = []
  for (const team of teamRows) {
    const matching = memberRows.filter((member) => member.teamId === team.id)
    for (const member of matching) pairs.push({ team, member })
    if (matching.length === 0 && joinType === `left`) pairs.push({ team })
  }
  if (joinType === `right`) {
    for (const member of memberRows) {
      if (teamRows.every((team) => team.id !== member.teamId)) {
        pairs.push({ member })
      }
    }
  }
  return pairs
    .filter(({ team, member }) =>
      joinType === `left`
        ? team?.active === true &&
          (member === undefined || member.userId === 100)
        : member?.userId === 100 &&
          (team === undefined || team.active === true),
    )
    .map(({ team, member }) => [team?.id ?? null, member?.id ?? null])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

/**
 * The chain law: a left join of memberRows and an inner join of tags keep a team
 * with no accepted member as one row with a null member.
 */
function expectedChainRows(
  teamRows: Array<Team>,
  memberRows: Array<Member>,
  tags: Array<{ id: number; teamId: number; region: string }>,
) {
  return teamRows
    .flatMap((team) => {
      if (!team.active) return []
      const matchingMembers = memberRows.filter(
        (member) => member.teamId === team.id,
      )
      const acceptedMembers = matchingMembers.length
        ? matchingMembers.filter((member) => member.userId === 100)
        : [undefined]
      return tags
        .filter((tag) => tag.teamId === team.id && tag.region === `west`)
        .flatMap((tag) =>
          acceptedMembers.map((member) => [
            team.id,
            member?.id ?? null,
            tag.id,
          ]),
        )
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}
