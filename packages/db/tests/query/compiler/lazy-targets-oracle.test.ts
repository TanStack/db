import fc from 'fast-check'
import { collectionOptions } from '../../../src/client.js'
import { createCollection } from '../../../src/collection/index.js'
import { getLazyLoadTargets } from '../../../src/query/compiler/lazy-targets.js'
import {
  CollectionRef,
  DescriptorRef,
  Func,
  PropRef,
  QueryRef,
  UnionFrom,
  Value,
} from '../../../src/query/ir.js'
import { differs, oracleProperty, pass } from '../../oracle-config.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../../utils.js'
import type { BasicExpression, QueryIR } from '../../../src/query/ir.js'

/** A lazy target names a concrete lexical Collection and the exact path
 * within it. A resolved whole-row reference carries an empty path. A bare
 * reference with no resolvable source makes no plan. A descriptor cannot be
 * an acquisition target before its client binds it. These are the
 * compiler-side receiving checks, beside the cold provider histories in the
 * cold-join owner. The model records exact field path segments and checks the
 * declared source's identity independently of alias spelling or remapping.
 *
 * Alias spelling matters most where a projected QueryRef hides its source: the
 * outer key names only the projection (`shown`), and the target must still
 * name the inner lexical source, whatever alias that source has. Each grammar
 * alias is therefore a declared state of the projected field shape, so a
 * resolver that finds the projected source by an alias name, rather than by
 * its lexical position, fails for every other spelling.
 */
const targetShapes = [
  `projected field`,
  `coalesced projection`,
  `computed projection`,
  `computed coalesce fallback`,
  `coalesce outside union branch scope`,
  `unselected union field`,
  `different operand source`,
  `dotted and nested fields`,
  `qualified whole row`,
  `projected whole row`,
  `unqualified whole row`,
  `alias without a projected field`,
  `unknown source`,
  `foreign binding`,
  `whole branch fallback`,
  `foreign coalesce binding`,
  `co-present projected alternatives`,
  `unbound descriptor`,
] as const
const targetAliases = [
  `inner`,
  `other`,
  ``,
  `__proto__`,
  `constructor`,
] as const
const targetFields = [`a`, `nested`, `undefined`] as const
type TargetHistory = {
  shape: (typeof targetShapes)[number]
  alias: (typeof targetAliases)[number]
  field: (typeof targetFields)[number]
  ordinal: number
}
const projectedAliasState = (alias: TargetHistory[`alias`]) =>
  `projected field through source alias ${JSON.stringify(alias)}`
const requiredTargetShape = new WeakMap<TargetHistory, TargetHistory[`shape`]>()
const targetIdentityLaw = `A lazy target retains the exact path and lexical Collection identity, including an empty path for a resolved whole row. An unresolved reference makes no request plan, and an unbound descriptor rejects.`

function requireTargetShape(
  sample: TargetHistory,
  shape: TargetHistory[`shape`],
) {
  const construction = { ...sample, shape }
  requiredTargetShape.set(construction, shape)
  return construction
}

oracleProperty({
  id: `lazy-targets.references`,
  law: {
    statement: targetIdentityLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and Demand grouping and ownership, and the documented unbound descriptor diagnostic in docs/errors.md#error-113.`,
    limits: `Two stored Collections and one compiler-side lazy target resolution. The grammar crosses bare paths, source-union projections, repeated coalesce terms, a transformed expression, a different declared operand, binding mismatches and an unbound descriptor. Provider traffic and public row semantics belong to the cold-join owner.`,
  },
  owns: [
    `src/query/compiler/lazy-targets.ts#getLazyLoadTargets`,
    `src/query/compiler/lazy-targets.ts#getTargetsFromQueryRef`,
    `src/query/compiler/lazy-targets.ts#getTargetsFromExpression`,
    `src/query/compiler/lazy-targets.ts#getTargetsFromPropRef`,
    `src/query/compiler/lazy-targets.ts#getTargetsFromSource`,
    `src/query/ir.ts#followRef`,
  ],
  histories: {
    arbitrary: fc
      .record({
        shape: fc.constantFrom(...targetShapes),
        alias: fc.constantFrom(...targetAliases),
        field: fc.constantFrom(...targetFields),
        ordinal: fc.integer({ min: 0, max: 100 }),
      })
      .map(
        (sample) => requireTargetShape(sample, sample.shape),
        (sample) => sample as TargetHistory,
      ),
    runs: 12,
    fixedSeeds: [2326],
    fixed: [
      {
        name: `dotted and nested a.b`,
        history: {
          shape: `dotted and nested fields`,
          alias: `inner`,
          field: `a`,
          ordinal: 0,
        },
      },
    ],
    states: [...targetShapes, ...targetAliases.map(projectedAliasState)],
    constructed: [
      ...targetShapes.map((shape) => ({
        name: shape,
        enters: [shape],
        build: (sample: TargetHistory) => requireTargetShape(sample, shape),
      })),
      ...targetAliases.map((alias) => ({
        name: projectedAliasState(alias),
        enters: [`projected field`, projectedAliasState(alias)],
        build: (sample: TargetHistory) =>
          requireTargetShape({ ...sample, alias }, `projected field`),
      })),
    ],
  },
  resolve: (sample) => ({
    ...sample,
    required: requiredTargetShape.get(sample) ?? sample.shape,
  }),
  model({ shape, field }) {
    if (shape === `unbound descriptor`) return `unbound descriptor`
    if (shape === `qualified whole row` || shape === `projected whole row`)
      return [{ path: [], correctOwner: true }]
    const paths =
      shape === `projected field` || shape === `coalesced projection`
        ? [[field]]
        : shape === `dotted and nested fields`
          ? [[`${field}.b`], [field, `b`]]
          : []
    return paths.map((path) => ({ path, correctOwner: true }))
  },
  async driver({ shape, alias, field, ordinal }, observe) {
    const options = mockSyncCollectionOptions({
      id: `lazy-target-${ordinal}`,
      getKey: (row: Record<string, unknown>) => String(row.id),
      initialData: [],
    })
    const collection = createCollection(options)
    const peer = createCollection(
      mockSyncCollectionOptions({
        id: `lazy-target-peer-${ordinal}`,
        getKey: (row: Record<string, unknown>) => String(row.id),
        initialData: [],
      }),
    )
    await withOracleCleanup(() => {
      const source = new CollectionRef(collection, alias)
      const alternate = new CollectionRef(peer, `separate_peer`)
      const declared =
        shape === `unbound descriptor`
          ? new DescriptorRef(collectionOptions(options), alias)
          : source
      const wholeRow = new PropRef([alias], alias, source.bindingId)
      const storedField = new PropRef([alias, field], alias, source.bindingId)
      const foreignField = new PropRef(
        [alias, field],
        alias,
        alternate.bindingId,
      )
      const joined = new CollectionRef(peer, `joined_peer`)
      const derived = new QueryRef(
        {
          from: source,
          join: [
            {
              from: joined,
              type: `left`,
              on: new Func(`eq`, [
                new PropRef([alias, `id`], alias, source.bindingId),
                new PropRef(
                  [joined.alias, `id`],
                  joined.alias,
                  joined.bindingId,
                ),
              ]),
            },
          ],
          select: {
            primary: storedField,
            fallback: new PropRef(
              [joined.alias, field],
              joined.alias,
              joined.bindingId,
            ),
          },
        },
        `derived`,
      )
      const union = new UnionFrom([
        shape === `co-present projected alternatives` ? derived : declared,
        alternate,
      ])
      const doubled = new Func(`add`, [storedField, storedField])
      const projection =
        shape === `coalesced projection`
          ? new Func(`coalesce`, [
              new Func(`coalesce`, [storedField, new Value(undefined)]),
              storedField,
              new Value(null),
            ])
          : shape === `computed projection`
            ? doubled
            : shape === `computed coalesce fallback`
              ? new Func(`coalesce`, [storedField, doubled])
              : storedField
      const usesUnionProjection =
        shape === `coalesced projection` ||
        shape === `computed projection` ||
        shape === `computed coalesce fallback` ||
        shape === `coalesce outside union branch scope` ||
        shape === `unselected union field` ||
        shape === `different operand source`
      const unionInput = new QueryRef(
        { from: union, select: { stored: storedField } },
        `union_input`,
      )
      const nested = new QueryRef(
        shape === `coalesce outside union branch scope`
          ? {
              from: unionInput,
              select: {
                stored: new Func(`coalesce`, [
                  new PropRef([unionInput.alias, `stored`], unionInput.alias),
                  new Value(1),
                ]),
              },
            }
          : usesUnionProjection
            ? {
                from: union,
                ...(shape !== `unselected union field` && {
                  select: { stored: projection },
                }),
              }
            : {
                from: source,
                ...(shape === `projected whole row` && {
                  select: { stored: wholeRow },
                }),
              },
        `shown`,
      )
      const projected = new PropRef([`shown`, `stored`])
      const otherSource = new CollectionRef(peer, `other_operand`)
      const otherOperand = new PropRef(
        [otherSource.alias, `stored`],
        otherSource.alias,
        otherSource.bindingId,
      )
      const query: QueryIR = {
        from:
          shape === `qualified whole row`
            ? source
            : shape === `projected field` ||
                shape === `projected whole row` ||
                usesUnionProjection
              ? nested
              : union,
        ...(shape === `unqualified whole row` && {
          select: { undefined: new PropRef([alias, field]) },
        }),
        ...(shape === `different operand source` && {
          join: [
            {
              from: otherSource,
              type: `right`,
              on: new Func(`eq`, [projected, otherOperand]),
            },
          ],
        }),
      }
      const lazyFrom = shape === `projected field` ? source : query.from
      let expr: BasicExpression
      switch (shape) {
        case `projected field`:
          expr = new PropRef([`shown`, field])
          break
        case `coalesced projection`:
        case `computed projection`:
        case `computed coalesce fallback`:
        case `coalesce outside union branch scope`:
        case `unselected union field`:
        case `projected whole row`:
          expr = projected
          break
        case `different operand source`:
          expr = otherOperand
          break
        case `dotted and nested fields`:
          expr = new Func(`coalesce`, [
            new PropRef([alias, `${field}.b`]),
            new PropRef([alias, field, `b`]),
          ])
          break
        case `unqualified whole row`:
          expr = new PropRef([])
          break
        case `qualified whole row`:
          expr = wholeRow
          break
        case `alias without a projected field`:
          expr = new PropRef([alias])
          break
        case `unknown source`:
          expr = new PropRef([`missing_source`, field])
          break
        case `foreign binding`:
          expr = foreignField
          break
        case `whole branch fallback`:
          expr = new Func(`coalesce`, [wholeRow, storedField])
          break
        case `foreign coalesce binding`:
          expr = new Func(`coalesce`, [storedField, foreignField])
          break
        case `co-present projected alternatives`:
          expr = new Func(`coalesce`, [
            new PropRef(
              [derived.alias, `primary`],
              derived.alias,
              derived.bindingId,
            ),
            new PropRef(
              [derived.alias, `fallback`],
              derived.alias,
              derived.bindingId,
            ),
          ])
          break
        case `unbound descriptor`:
          expr = new PropRef([alias, field])
      }
      let observed: unknown
      try {
        const targets = getLazyLoadTargets(query, lazyFrom, expr)
        observed = targets.map(({ path, sourceId, collection: owner }) => ({
          path,
          correctOwner: sourceId === source.sourceId && owner === collection,
        }))
      } catch (error) {
        observed =
          error instanceof Error &&
          /requires a DbClient|error 113/.test(error.message)
            ? `unbound descriptor`
            : error instanceof Error
              ? error.message
              : String(error)
      }
      observe(`target resolution`, observed)
      observe(`reach`, shape)
      if (shape === `projected field`)
        observe(`reach`, projectedAliasState(alias))
    }, [() => collection.cleanup(), () => peer.cleanup()])
  },
  check({ required }, trace, expected) {
    return (
      differs(
        `target resolution`,
        targetIdentityLaw,
        trace.find(({ checkpoint }) => checkpoint === `target resolution`)
          ?.value,
        expected,
      ) ??
      differs(
        `resolver reach`,
        targetIdentityLaw,
        trace.find(({ checkpoint }) => checkpoint === `reach`)?.value,
        required,
      ) ??
      pass
    )
  },
})
