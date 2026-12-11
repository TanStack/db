/**
 * The exported optimizer returns boolean metadata and sound candidate keys.
 * A caller can recheck an inexact superset, or fall back after refusal. It
 * cannot recover a TRUE row omitted by an accepted optimization. An exact
 * result contains every TRUE row and no other row.
 *
 * ```ts
 * optimizeExpressionWithIndexes(where, collection) // → boolean canOptimize/isExact and a Set of keys
 * collection.currentStateAsChanges({ where }) // → exactly the TRUE rows
 * ```
 *
 * OptimizationResult in src/utils/index-optimization.ts supplies the metadata
 * and candidate relation. This is the same result law the primary WHERE
 * owner's IN companion already checks. SQL WHERE/EQ/AND and numeric ranges
 * supply membership. Public LIKE patterns in docs/guides/live-queries.md
 * supply the lexical '%' identity. Conservative refusal and false exactness
 * stay legal.
 * No particular bucket identity, index-call count or work quota is required.
 * One carve-out: a compound range (two to four bounds on one field, served by
 * one index) must yield non-nullish candidates equal to its exact interval.
 * That is where-predicate.optimizer-compound-range-tightness, decided under
 * AGENTS.md "Algorithm Efficiency" and the maintainer-delegated decision of
 * 2026-12-09 (Kyle Mathews / KyleAMathews). A capability-restricted native reader may refuse an operation;
 * a consumer must not invoke a lookup outside that reader's advertised set.
 * Enforcement reading: a range bound is a delegated lookup under its physical
 * operation. A lower bound is gt (exclusive) or gte (inclusive); an upper bound
 * is lt or lte. base-index.ts defines lookup('gt') as
 * rangeQuery({ from, fromInclusive: false }), so each bound that rangeQuery
 * receives (an undefined bound is unbounded) must belong to the advertised set.
 * The IndexReader supports, lookup and rangeQuery surface supplies this
 * composition boundary.
 * A snapshot may catch an index error and still return correct scan rows, so
 * candidate/row results and delegated capability use are checked separately.
 * A companion property below receives stable wider structural
 * StringCollationConfig inputs through this same model, driver and check.
 *
 * The model filters plain numeric codes. The driver alone represents codes
 * as numbers, Dates or fixed-width lexical strings. Each history has one
 * scalar equality/range or an AND containing one or two range bounds. The
 * immutable-sequence companion adds competing bounds and new predicates
 * between public reads, alongside stable per-read capability changes. The
 * two-field AND distinguishes a range from an equality-at-boundary bucket.
 * A lexical-only AND adds two LIKE '%' residuals. Each is TRUE for every
 * encoded string; collecting either as a range bound could omit TRUE rows.
 * A source swap then checks the same public results on changed index data.
 *
 * Limits: bounded finite numeric codes and nullish rows, native Basic/BTree
 * indexes or no indexes, direct optimizer and Collection snapshot receivers.
 * This owner adds no provider, live-query, subscription, ordering, allocation
 * identity or maximal-optimization promise. Outside the compound carve-out it
 * adds no tight-range promise.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import {
  createCollection,
  optimizeExpressionWithIndexes,
} from '../../src/index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  and,
  eq,
  gt,
  gte,
  like,
  lt,
  lte,
} from '../../src/query/builder/functions.js'
import { Func, PropRef, Value } from '../../src/query/ir.js'
import { oracleProperty } from '../oracle-config.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { BasicExpression } from '../../src/query/ir.js'
import type { CollectionLike } from '../../src/index.js'
import type { BaseIndex, IndexOperation } from '../../src/indexes/base-index.js'
import type { RangeQueryOptions } from '../../src/indexes/btree-index.js'

const ordinaryForms = [
  'eq',
  'range',
  'range and equality',
  'paired bounds',
  'same-side bounds',
  'field-field residual',
  'literal-literal residual',
] as const
const kinds = ['number', 'Date', 'lexical string'] as const
const operations = ['gt', 'gte', 'lt', 'lte'] as const
const receivers = ['optimizer', 'snapshot'] as const
type Form = (typeof ordinaryForms)[number] | 'LIKE pair residual'
type Kind = (typeof kinds)[number]
type Operation = (typeof operations)[number]
type Receiver = (typeof receivers)[number]
type Bound = { operation: Operation; value: number }
type History = {
  form: Form
  kind: Kind
  index: 'BasicIndex' | 'BTreeIndex' | 'none'
  operation: Operation
  reversedOperands: boolean
  reversedArguments: boolean
  pivot: number
  width: number
  other: 0 | 1
  withBoundaryControls: boolean
  extras: Array<number | null | undefined>
  structuralOptions?: {
    direction: 'absent' | 'asc' | 'desc'
    layout: 'maximum' | 'extended' | 'bracket'
  }
  nativeDirection?: 'asc' | 'desc'
  nativeNulls?: 'first' | 'last'
  capability?: {
    mask: number
    registry: CapabilityRegistry
    first: Receiver
    changedMask?: number
  }
  // Each cut authors a new predicate. Previously submitted IR and constants
  // remain untouched; the model judges every conjunct independently.
  boundSequence?: readonly [ReadonlyArray<Bound>, ReadonlyArray<Bound>]
  sequenceState?: string
}
const ordinaryHistory = {
  form: fc.constantFrom(...ordinaryForms),
  kind: fc.constantFrom(...kinds),
  index: fc.constantFrom(
    'BasicIndex' as const,
    'BTreeIndex' as const,
    'none' as const,
  ),
  operation: fc.constantFrom(...operations),
  reversedOperands: fc.boolean(),
  reversedArguments: fc.boolean(),
  pivot: fc.integer({ min: -10, max: 10 }),
  width: fc.integer({ min: 1, max: 5 }),
  other: fc.constantFrom(0 as const, 1 as const),
  withBoundaryControls: fc.boolean(),
  extras: fc.array(
    fc.oneof(
      fc.integer({ min: -20, max: 20 }),
      fc.constant(null),
      fc.constant(undefined),
    ),
    { maxLength: 8 },
  ),
}
// LIKE '%' is authored only over the lexical-string representation. The
// ordinary branch retains its old primitive fields, order and value domains.
const arbitrary: fc.Arbitrary<History> = fc.oneof(
  fc.record(ordinaryHistory),
  fc.record({
    ...ordinaryHistory,
    form: fc.constant('LIKE pair residual' as const),
    kind: fc.constant('lexical string' as const),
  }),
)
// All fields are primitive leaves or arrays. Every constructed output is a
// fresh member of the arbitrary. A separate builder retains the original
// three-row range/equality distinction; other builders add boundary/null controls.
// Removing form loses scalar-vs-conjunction semantics; removing representation
// misses Date/lexical receiving values; reversal checks authored operands and
// argument order. The no-index form permits refusal without inventing keys.
// Wider collation data reaches only the exported optimizer. A native
// Collection snapshot remains a separate control for the same source/predicate.
const state = (
  h: Pick<
    History,
    | 'form'
    | 'kind'
    | 'index'
    | 'structuralOptions'
    | 'nativeDirection'
    | 'nativeNulls'
    | 'capability'
  > &
    Partial<Pick<History, 'operation' | 'reversedOperands'>>,
  receiver: Receiver,
) => {
  const base = `${h.kind} ${h.form}, ${h.index}`
  if (h.capability)
    return `range capability, ${h.index}, ${h.operation}, physical ${h.nativeDirection}, ${h.reversedOperands ? 'literal first' : 'field first'}, ${h.capability.registry}, ${capabilityRegime(h.capability.mask, h.operation!)}, through ${receiver}`
  const options = h.structuralOptions
  if (!options) return `${base}, through ${receiver}`
  const scalar = h.form === 'range' ? `, scalar ${h.operation}` : ''
  const physical =
    h.nativeDirection === undefined
      ? ''
      : `, physical ${h.nativeDirection}/${h.nativeNulls}`
  const context = `structural direction ${options.direction}, ${options.layout} source${scalar}${physical}`
  return receiver === 'optimizer'
    ? `${base}, ${context}, through optimizer`
    : `${base}, native snapshot control alongside ${context}`
}
const layoutState = (withBoundaryControls: boolean) =>
  withBoundaryControls
    ? 'source with optional boundary rows'
    : 'source without optional boundary rows'
const routes = [
  ...kinds.flatMap((kind) => ordinaryForms.map((form) => ({ kind, form }))),
  { kind: 'lexical string' as const, form: 'LIKE pair residual' as const },
]
const constructions = [
  ...routes.flatMap(({ kind, form }) =>
    (['BasicIndex', 'BTreeIndex', 'none'] as const).map((index) => ({
      name: `${kind} ${form}, ${index}`,
      enters: [
        ...receivers.map((receiver) => state({ kind, form, index }, receiver)),
        layoutState(true),
      ],
      build: (drawn: History): History => ({
        ...drawn,
        kind,
        form,
        index,
        withBoundaryControls: true,
        extras: [...drawn.extras],
      }),
    })),
  ),
  {
    name: 'a three-row strict range intersected with another indexed field',
    enters: [
      ...receivers.map((receiver) =>
        state(
          { kind: 'number', form: 'range and equality', index: 'BTreeIndex' },
          receiver,
        ),
      ),
      layoutState(false),
    ],
    build: (drawn: History): History => ({
      ...drawn,
      kind: 'number',
      form: 'range and equality',
      index: 'BTreeIndex',
      operation: 'gt',
      reversedOperands: false,
      reversedArguments: false,
      withBoundaryControls: false,
      extras: [],
    }),
  },
]
type Row = { id: string; code: number | null | undefined; other: 0 | 1 }
// Required states are grammar provenance, separate from Collection/model state.
// They retain each fresh constructed output's obligations across resolution.
type Plan = {
  history: History
  initial: Array<Row>
  changed: Array<Row>
  requiredCapabilityStates?: ReadonlyArray<string>
}
function resolve(history: History): Plan {
  const { pivot, width, other } = history
  const initial: Array<Row> = [
    { id: 'endpoint', code: pivot, other },
    { id: 'match', code: pivot + width, other },
    { id: 'other-excluded', code: pivot + 2 * width, other: other ? 0 : 1 },
    ...(history.withBoundaryControls
      ? [
          { id: 'below', code: pivot - width, other },
          { id: 'null', code: null, other },
          { id: 'missing', code: undefined, other },
        ]
      : []),
    ...history.extras.map((code, i): Row => ({
      id: `extra-${i}`,
      code,
      other: (i % 2) as 0 | 1,
    })),
  ]
  return {
    history,
    initial,
    changed: initial.map((row, index) =>
      index === 0 ? { ...row, code: pivot + width, other } : row,
    ),
  }
}
// Each authored conjunct is judged independently. The model neither merges
// bounds nor uses the production evaluator, comparator or exactness classifier.
function inRange(value: number, bound: number, operation: Operation): boolean {
  switch (operation) {
    case 'gt':
      return value > bound
    case 'gte':
      return value >= bound
    case 'lt':
      return value < bound
    case 'lte':
      return value <= bound
  }
}
function matches(h: History, row: Row, bounds?: ReadonlyArray<Bound>): boolean {
  if (row.code == null) return false
  const value = row.code
  if (bounds)
    return bounds.every((bound) => inRange(value, bound.value, bound.operation))
  switch (h.form) {
    case 'eq':
      return row.code === h.pivot
    case 'range':
      return inRange(row.code, h.pivot, h.operation)
    case 'range and equality':
      return inRange(row.code, h.pivot, h.operation) && row.other === h.other
    // Both '%' patterns are TRUE for every non-null encoded string.
    // They change neither independent bound; no LIKE or index classifier
    // supplies model membership.
    case 'field-field residual':
    case 'literal-literal residual':
    case 'LIKE pair residual':
    case 'paired bounds':
      return row.code >= h.pivot && row.code < h.pivot + h.width
    case 'same-side bounds':
      return row.code >= h.pivot && row.code > h.pivot - h.width
  }
}
function model(plan: Plan) {
  return {
    initial: plan.initial
      .filter((row) =>
        matches(plan.history, row, plan.history.boundSequence?.[0]),
      )
      .map((row) => row.id)
      .sort(),
    changed: plan.changed
      .filter((row) =>
        matches(plan.history, row, plan.history.boundSequence?.[1]),
      )
      .map((row) => row.id)
      .sort(),
  }
}
type Returned = {
  kind: 'returned'
  ids?: Array<string>
  canOptimize?: unknown
  isExact?: unknown
  matchingKeysIsSet?: boolean
}
type Outcome = Returned | { kind: 'threw'; failure: number }
type Read = { cut: 'initial' | 'changed'; receiver: Receiver; outcome: Outcome }
type CapabilityCall = {
  cut: Read['cut']
  receiver: Receiver
  method: 'supports' | 'lookup' | 'rangeQuery'
  operation: IndexOperation
  supported?: boolean
  role: 'restricted' | 'native' | undefined
}
// Record the receiving cut itself. The framework preserves an earlier
// violation over a later driver failure only when its checkpoint was recorded.
function capabilityObservation(value: CapabilityCall): Observation {
  return {
    checkpoint: `${value.cut} ${value.receiver} capability`,
    value,
  }
}
const isRead = (o: Observation) =>
  [
    'initial optimizer',
    'initial snapshot',
    'changed optimizer',
    'changed snapshot',
  ].includes(o.checkpoint)
const thrownValues = new WeakMap<Plan, Array<unknown>>()
let serial = 0
// These native subclasses keep native comparison and maintenance. Only their
// advertised operation sets vary. The guard makes an unsupported delegated
// call observable even when a snapshot catches it and returns correct rows.
// The base class answers rangeQuery from its own structure, without calling
// lookup. Each bound present in the options is one physical operation: gt or
// gte for a lower bound, lt or lte for an upper bound. The recorder names those
// operations so the advertised-set law judges range bounds too. Unlike lookup,
// it does not throw: a violation must reach the capability checkpoint.
function rangeBoundOperations(
  options: RangeQueryOptions,
): Array<IndexOperation> {
  const { from, to, fromInclusive = true, toInclusive = true } = options
  const used: Array<IndexOperation> = []
  if (from !== undefined) used.push(fromInclusive ? `gte` : `gt`)
  if (to !== undefined) used.push(toInclusive ? `lte` : `lt`)
  return used
}
function capabilityIndexTypes(
  record: (
    index: BaseIndex<string | number>,
    method: 'supports' | 'lookup' | 'rangeQuery',
    operation: IndexOperation,
    supported: boolean,
  ) => void,
) {
  return {
    BasicIndex: class extends BasicIndex<string | number> {
      override supports(operation: IndexOperation): boolean {
        const supported = super.supports(operation)
        record(this, 'supports', operation, supported)
        return supported
      }
      override lookup(
        operation: IndexOperation,
        value: unknown,
      ): Set<string | number> {
        const supported = this.supports(operation)
        record(this, 'lookup', operation, supported)
        if (!supported)
          throw new Error(`Unsupported custom index operation: ${operation}`)
        return super.lookup(operation, value)
      }
      override rangeQuery(
        options: RangeQueryOptions = {},
      ): Set<string | number> {
        for (const operation of rangeBoundOperations(options))
          record(this, 'rangeQuery', operation, this.supports(operation))
        return super.rangeQuery(options)
      }
    },
    BTreeIndex: class extends BTreeIndex<string | number> {
      override supports(operation: IndexOperation): boolean {
        const supported = super.supports(operation)
        record(this, 'supports', operation, supported)
        return supported
      }
      override lookup(
        operation: IndexOperation,
        value: unknown,
      ): Set<string | number> {
        const supported = this.supports(operation)
        record(this, 'lookup', operation, supported)
        if (!supported)
          throw new Error(`Unsupported custom index operation: ${operation}`)
        return super.lookup(operation, value)
      }
      override rangeQuery(
        options: RangeQueryOptions = {},
      ): Set<string | number> {
        for (const operation of rangeBoundOperations(options))
          record(this, 'rangeQuery', operation, this.supports(operation))
        return super.rangeQuery(options)
      }
    },
  }
}
async function drive(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { history: h } = plan
  const represent = (code: number | null | undefined) =>
    code == null || h.kind === 'number'
      ? code
      : h.kind === 'Date'
        ? new Date(code)
        : String(code + 10000).padStart(6, '0')
  type ProductionRow = {
    id: string
    v: number | Date | string | null | undefined
    other: 0 | 1
  }
  const productionRow = (row: Row): ProductionRow => ({
    id: row.id,
    v: represent(row.code),
    other: row.other,
  })
  const source = createCollection(
    mockSyncCollectionOptions<ProductionRow>({
      id: `optimizer-result-${serial++}`,
      initialData: plan.initial.map(productionRow),
      getKey: (row) => row.id,
      autoIndex: 'off',
      defaultStringCollation: { stringSort: 'lexical' },
    }),
  )
  await withOracleCleanup(async () => {
    await source.stateWhenReady()
    let activeRead: { cut: Read['cut']; receiver: Receiver } | undefined
    const capabilityRoles = new Map<number, 'restricted' | 'native'>()
    let capabilityReceived = false
    const capabilityCalls: Array<CapabilityCall> = []
    const indexTypes = capabilityIndexTypes(
      (index, method, operation, supported) => {
        if (activeRead)
          capabilityCalls.push({
            ...activeRead,
            method,
            operation,
            supported,
            role: capabilityRoles.get(index.id),
          })
      },
    )
    if (h.capability && h.index !== 'none') {
      const roles =
        h.capability.registry === 'restricted then native'
          ? (['restricted', 'native'] as const)
          : h.capability.registry === 'native then restricted'
            ? (['native', 'restricted'] as const)
            : (['restricted'] as const)
      for (const role of roles) {
        const index = source.createIndex((row) => row.v, {
          indexType: indexTypes[h.index],
          options: {
            compareOptions: {
              stringSort: 'lexical',
              direction: h.nativeDirection!,
              nulls: h.nativeNulls!,
            },
          },
        })
        if (role === 'restricted') {
          index.supportedOperations.clear()
          for (const operation of capabilityOperations(h.capability.mask))
            index.supportedOperations.add(operation)
        }
        capabilityRoles.set(index.id, role)
      }
      const installed = [...source.indexes.values()]
      capabilityReceived =
        installed.length === roles.length &&
        installed.every(
          (index, i) =>
            capabilityRoles.get(index.id) === roles[i] &&
            index.matchesField(['v']) &&
            index.matchesDirection(h.nativeDirection!) &&
            index.matchesCompareOptions({
              stringSort: 'lexical',
              direction: h.nativeDirection!,
              nulls: h.nativeNulls!,
            }) &&
            operations.every(
              (operation) =>
                index.supports(operation) ===
                (roles[i] === 'native' ||
                  capabilityOperations(h.capability!.mask).includes(operation)),
            ),
        )
      observe('capability receiver options', {
        received: capabilityReceived,
        registry: h.capability.registry,
        mask: h.capability.mask,
        direction: h.nativeDirection,
        nulls: h.nativeNulls,
        installed: installed.map((index) => ({
          role: capabilityRoles.get(index.id),
          supported: operations.filter((operation) =>
            index.supports(operation),
          ),
        })),
      })
    } else if (h.index !== 'none') {
      for (const field of ['v', 'other'] as const)
        source.createIndex((row) => row[field], {
          indexType: h.index === 'BasicIndex' ? BasicIndex : BTreeIndex,
          options: {
            compareOptions: {
              stringSort: 'lexical',
              direction: h.nativeDirection ?? 'asc',
              nulls: h.nativeNulls ?? 'first',
            },
          },
        })
    }
    // CollectionLike is a public structural input. The wider stable object
    // remains assignment-compatible with StringCollationConfig; direction is
    // surplus data, not an authored WHERE order or a new Collection option.
    const options = h.structuralOptions
    const collation =
      options?.direction === 'absent'
        ? { stringSort: 'lexical' as const }
        : { stringSort: 'lexical' as const, direction: options?.direction }
    const optimizerCollection: CollectionLike<ProductionRow, string | number> =
      options
        ? {
            id: source.id,
            indexes: source.indexes,
            get: source.get.bind(source),
            has: source.has.bind(source),
            entries: source.entries.bind(source),
            compareOptions: collation,
          }
        : source
    if (options) {
      const descriptor = Object.getOwnPropertyDescriptor(collation, 'direction')
      const actualBoundary = optimizerCollection.get('endpoint')?.v
      // Valid Date timestamps and primitive values validate the actual
      // delegate. Ordinal model membership never reads this production fact.
      const sameBoundary =
        h.kind === 'Date'
          ? actualBoundary instanceof Date &&
            actualBoundary.getTime() === h.pivot
          : actualBoundary === represent(h.pivot)
      const sameSource =
        optimizerCollection.indexes === source.indexes && sameBoundary
      const scalar = options.layout === 'bracket'
      const rangeIndexes = scalar
        ? [...source.indexes.values()].filter((index) =>
            index.matchesField(['v']),
          )
        : []
      const nativeReceived =
        !scalar ||
        (h.index === 'none'
          ? rangeIndexes.length === 0
          : rangeIndexes.length === 1 &&
            rangeIndexes[0]!.matchesDirection(h.nativeDirection ?? 'asc') &&
            rangeIndexes[0]!.matchesCompareOptions({
              stringSort: 'lexical',
              direction: h.nativeDirection ?? 'asc',
              nulls: h.nativeNulls ?? 'first',
            }))
      const received =
        sameSource &&
        nativeReceived &&
        (options.direction === 'absent'
          ? descriptor === undefined
          : descriptor !== undefined &&
            'value' in descriptor &&
            descriptor.value === options.direction)
      observe('structural receiver options', {
        direction: options.direction,
        hasOwnDirection: descriptor !== undefined,
        actualDirection:
          descriptor && 'value' in descriptor ? descriptor.value : 'absent',
        sourceOptions: source.compareOptions,
        ...(scalar
          ? {
              nativePhysical: {
                index: h.index,
                direction: h.nativeDirection ?? 'none',
                nulls: h.nativeNulls ?? 'none',
                matchingValueIndexes: rangeIndexes.length,
                received: nativeReceived,
              },
              actualBoundary:
                actualBoundary instanceof Date
                  ? { kind: 'Date', timestamp: actualBoundary.getTime() }
                  : { kind: typeof actualBoundary, value: actualBoundary },
            }
          : {}),
        received,
      })
      if (!received)
        throw new Error(
          'The structural receiver did not retain stable wider collation data and native source delegates',
        )
    }
    observe('source layout', {
      optionalBoundaryRows: h.withBoundaryControls,
      sourceSize: source.size,
      rowCount: plan.initial.length,
    })
    observe('reach', layoutState(h.withBoundaryControls))
    const inverted: Record<Operation, Operation> = {
      gt: 'lt',
      gte: 'lte',
      lt: 'gt',
      lte: 'gte',
    }
    function comparison(
      operation: Operation,
      left: BasicExpression,
      right: BasicExpression,
    ): BasicExpression<boolean> {
      switch (operation) {
        case 'gt':
          return gt(left, right)
        case 'gte':
          return gte(left, right)
        case 'lt':
          return lt(left, right)
        case 'lte':
          return lte(left, right)
      }
    }
    const range = (operation: Operation, bound: number) =>
      h.reversedOperands
        ? comparison(
            inverted[operation],
            new Value(represent(bound)),
            new PropRef(['v']),
          )
        : comparison(operation, new PropRef(['v']), new Value(represent(bound)))
    const equality = (field: 'v' | 'other', value: unknown) =>
      h.reversedOperands
        ? eq(new Value(value), new PropRef([field]))
        : eq(new PropRef([field]), new Value(value))
    function predicateFor(cut: Read['cut']): BasicExpression<boolean> {
      let terms: Array<BasicExpression<boolean>>
      switch (h.form) {
        case 'eq':
          terms = [equality('v', represent(h.pivot))]
          break
        case 'range':
          terms = [range(h.operation, h.pivot)]
          break
        case 'range and equality':
          terms = [range(h.operation, h.pivot), equality('other', h.other)]
          break
        case 'paired bounds':
          terms = [range('gte', h.pivot), range('lt', h.pivot + h.width)]
          break
        case 'same-side bounds':
          terms = [range('gte', h.pivot), range('gt', h.pivot - h.width)]
          break
        case 'field-field residual':
          terms = [
            range('gte', h.pivot),
            range('lt', h.pivot + h.width),
            gte(new PropRef(['v']), new PropRef(['v'])),
          ]
          break
        case 'literal-literal residual':
          terms = [
            range('gte', h.pivot),
            range('lt', h.pivot + h.width),
            gte(new Value(represent(h.pivot)), new Value(represent(h.pivot))),
          ]
          break
        case 'LIKE pair residual':
          terms = [
            range('gte', h.pivot),
            range('lt', h.pivot + h.width),
            like(new PropRef<string>(['v']), '%'),
            like(new PropRef<string>(['v']), '%'),
          ]
          break
      }
      const authoredBounds = h.boundSequence?.[cut === 'initial' ? 0 : 1]
      if (authoredBounds) {
        terms = authoredBounds.map((bound) =>
          range(bound.operation, bound.value),
        )
        // A singleton range remains inside an AND beside a TRUE equality
        // residual. It is the neighbor of the grouped multi-bound histories.
        if (authoredBounds.length === 1) terms.push(equality('other', h.other))
      }
      if (h.reversedArguments) terms.reverse()
      return terms.length === 1
        ? terms[0]!
        : and(terms[0]!, terms[1]!, ...terms.slice(2))
    }
    const where = predicateFor('initial')
    const failures: Array<unknown> = []
    thrownValues.set(plan, failures)
    for (const cut of ['initial', 'changed'] as const) {
      if (cut === 'changed') {
        // Capability changes occur between public reads. No supports/lookup
        // call observes a set that changes while that call is running.
        if (h.capability?.changedMask !== undefined) {
          for (const index of source.indexes.values()) {
            if (capabilityRoles.get(index.id) !== 'restricted') continue
            index.supportedOperations.clear()
            for (const operation of capabilityOperations(
              h.capability.changedMask,
            ))
              index.supportedOperations.add(operation)
          }
          const restricted = [...source.indexes.values()].filter(
            (index) => capabilityRoles.get(index.id) === 'restricted',
          )
          observe('capability transition', {
            received:
              restricted.length === 1 &&
              restricted.every((index) =>
                operations.every(
                  (operation) =>
                    index.supports(operation) ===
                    capabilityOperations(h.capability!.changedMask!).includes(
                      operation,
                    ),
                ),
              ),
            mask: h.capability.changedMask,
          })
        }
        source.utils.begin()
        source.utils.write({
          type: 'update',
          value: productionRow(plan.changed[0]!),
        })
        source.utils.commit()
      }
      const activeWhere =
        h.boundSequence && cut === 'changed' ? predicateFor(cut) : where
      if (h.boundSequence)
        observe(`${cut} immutable predicate`, {
          distinct: cut === 'initial' || activeWhere !== where,
          terms: h.boundSequence[cut === 'initial' ? 0 : 1].map((bound) => ({
            ...bound,
          })),
        })
      const receivingOrder = h.capability
        ? [
            h.capability.first,
            ...receivers.filter((receiver) => receiver !== h.capability!.first),
          ]
        : receivers
      for (const receiver of receivingOrder) {
        activeRead = { cut, receiver }
        let outcome: Outcome
        try {
          if (receiver === 'optimizer') {
            const result = optimizeExpressionWithIndexes(
              activeWhere,
              optimizerCollection,
            )
            outcome = {
              kind: 'returned',
              canOptimize: result.canOptimize,
              isExact: result.isExact,
              matchingKeysIsSet: result.matchingKeys instanceof Set,
              ids:
                result.matchingKeys instanceof Set
                  ? [...result.matchingKeys].map(String).sort()
                  : undefined,
            }
          } else
            outcome = {
              kind: 'returned',
              ids: source
                .currentStateAsChanges({ where: activeWhere })
                ?.map((change) => String(change.key))
                .sort(),
            }
        } catch (error) {
          outcome = { kind: 'threw', failure: failures.push(error) - 1 }
        }
        activeRead = undefined
        observe(`${cut} ${receiver}`, { cut, receiver, outcome } satisfies Read)
        for (const call of capabilityCalls.splice(0)) {
          const observation = capabilityObservation(call)
          observe(observation.checkpoint, observation.value)
        }
        if (cut === 'initial' && (!h.capability || capabilityReceived))
          observe('reach', state(h, receiver))
      }
    }
    if (h.sequenceState) observe('reach', h.sequenceState)
    observe('completed', true)
  }, [() => source.cleanup()])
}
const publicResultLaw = (checkpoint: string) =>
  `public optimizer result: ${checkpoint}`
const missingReachLaw = (required: string) =>
  publicResultLaw(
    required === layoutState(true) || required === layoutState(false)
      ? 'completed'
      : 'receiving reach',
  )
/** The advertised operation set is fixture input. A caller may refuse or
 * scan, but a delegated lookup or range bound must belong to that reader's
 * declared surface. A range bound is judged by its physical operation.
 * An absent operation set preserves the original companion's unrestricted
 * native-reader judgment. Directed fixtures may declare either reader's set. */
export function indexReaderCapabilityViolation(
  checkpoint: string,
  call: {
    method: 'supports' | 'lookup' | 'rangeQuery'
    operation: IndexOperation
    role: 'restricted' | 'native' | undefined
  },
  declaredOperations: ReadonlyArray<IndexOperation> | undefined,
): Verdict | undefined {
  if (
    call.method !== 'supports' &&
    (call.role === undefined ||
      (declaredOperations !== undefined &&
        !declaredOperations.includes(call.operation)))
  )
    return {
      kind: 'violation',
      law: `IndexReader capability use: ${checkpoint}`,
      checkpoint,
      difference: `Delegated ${call.operation} to ${call.role ?? 'unknown'} reader outside its declared operation set`,
    }
  return undefined
}
function check(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  const fail = (checkpoint: string, difference: string): Verdict => ({
    kind: 'violation',
    // An explicit law is the pinned runner's shrink identity. Keep its
    // receiving checkpoint for every property that shares this check.
    law: publicResultLaw(checkpoint),
    checkpoint,
    difference,
  })
  for (const observation of trace) {
    if (
      [
        'initial optimizer capability',
        'initial snapshot capability',
        'changed optimizer capability',
        'changed snapshot capability',
      ].includes(observation.checkpoint) &&
      plan.history.capability
    ) {
      const call = observation.value as {
        cut: Read['cut']
        receiver: Receiver
        method: 'supports' | 'lookup' | 'rangeQuery'
        operation: IndexOperation
        role: 'restricted' | 'native' | undefined
      }
      // The fixture's declared set is an input. No chosen reader, support
      // result, or production mapping supplies this allowed-call judgment.
      const capabilityViolation = indexReaderCapabilityViolation(
        observation.checkpoint,
        call,
        call.role === 'restricted'
          ? capabilityOperations(
              call.cut === 'changed'
                ? (plan.history.capability.changedMask ??
                    plan.history.capability.mask)
                : plan.history.capability.mask,
            )
          : undefined,
      )
      if (capabilityViolation) return capabilityViolation
    }
    if (!isRead(observation)) continue
    const { cut, receiver, outcome } = observation.value as Read
    const checkpoint = `${cut} ${receiver}`
    if (outcome.kind === 'threw')
      return {
        ...fail(checkpoint, 'A public predicate read threw'),
        cause: thrownValues.get(plan)?.[outcome.failure],
      } as Verdict
    if (receiver === 'optimizer') {
      if (
        typeof outcome.canOptimize !== 'boolean' ||
        typeof outcome.isExact !== 'boolean'
      )
        return fail(
          checkpoint,
          'OptimizationResult requires boolean canOptimize and isExact',
        )
      if (outcome.matchingKeysIsSet !== true)
        return fail(
          checkpoint,
          'OptimizationResult requires a matchingKeys Set',
        )
      if (!outcome.canOptimize) continue
      if (
        !outcome.ids ||
        expected[cut].some((id) => !outcome.ids!.includes(id))
      )
        return fail(
          checkpoint,
          `Candidate keys omit TRUE rows ${JSON.stringify(expected[cut])}; observed ${JSON.stringify(outcome.ids)}`,
        )
      if (!outcome.isExact) continue
    }
    if (!isDeepStrictEqual(outcome.ids, expected[cut]))
      return fail(
        checkpoint,
        `Expected ${JSON.stringify(expected[cut])}; observed ${JSON.stringify(outcome.ids)}`,
      )
  }
  for (const cut of ['initial', 'changed'] as const)
    for (const receiver of receivers)
      if (
        !trace.some(
          (o) =>
            isRead(o) &&
            (o.value as Read).cut === cut &&
            (o.value as Read).receiver === receiver,
        )
      )
        return fail(
          `${cut} ${receiver}`,
          'Missing public receiving observation',
        )
  if (
    !trace.some(
      (o) =>
        o.checkpoint === 'source layout' &&
        (o.value as { sourceSize: number }).sourceSize === plan.initial.length,
    )
  )
    return fail(
      'source layout',
      'Source layout did not install all authored rows',
    )
  if (
    !trace.some(
      (o) =>
        o.checkpoint === 'reach' &&
        o.value === layoutState(plan.history.withBoundaryControls),
    )
  )
    return fail(
      'completed',
      `Missing ${layoutState(plan.history.withBoundaryControls)}`,
    )
  if (
    plan.history.structuralOptions &&
    !trace.some(
      (o) =>
        o.checkpoint === 'structural receiver options' &&
        (o.value as { received?: boolean }).received === true,
    )
  )
    return fail(
      'structural receiver options',
      'Missing actual structural collation receiving premise',
    )
  if (
    plan.history.capability &&
    !trace.some(
      (o) =>
        o.checkpoint === 'capability receiver options' &&
        (o.value as { received?: boolean }).received === true,
    )
  )
    return fail(
      'capability receiver options',
      'Missing actual capability/direction/registry receiving premise',
    )
  if (plan.history.boundSequence)
    for (const cut of ['initial', 'changed'] as const)
      if (
        !trace.some(
          (o) =>
            o.checkpoint === `${cut} immutable predicate` &&
            (o.value as { distinct?: boolean }).distinct === true &&
            isDeepStrictEqual(
              (o.value as { terms?: unknown }).terms,
              plan.history.boundSequence![cut === 'initial' ? 0 : 1],
            ),
        )
      )
        return fail(
          `${cut} immutable predicate`,
          'Missing separately authored immutable predicate receiving premise',
        )
  if (
    plan.history.capability?.changedMask !== undefined &&
    !trace.some(
      (o) =>
        o.checkpoint === 'capability transition' &&
        (o.value as { received?: boolean; mask?: number }).received === true &&
        (o.value as { mask?: number }).mask ===
          plan.history.capability!.changedMask,
    )
  )
    return fail(
      'capability transition',
      'Missing actual between-read advertised capability change',
    )
  if (
    plan.history.sequenceState &&
    !trace.some(
      (o) => o.checkpoint === 'reach' && o.value === plan.history.sequenceState,
    )
  )
    return fail('receiving reach', `Missing ${plan.history.sequenceState}`)
  if (!trace.some((o) => o.checkpoint === 'completed' && o.value === true))
    return fail('completed', 'Missing completion marker')
  for (const required of [
    ...receivers.map((receiver) => state(plan.history, receiver)),
    ...(plan.requiredCapabilityStates ?? []),
  ])
    if (!trace.some((o) => o.checkpoint === 'reach' && o.value === required))
      return fail('receiving reach', `Missing ${required}`)
  return { kind: 'pass' }
}
export function registerWhereOptimizerResultHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  oracleProperty({
    id: 'where-predicate.optimizer-result',
    law: {
      statement:
        'The exported optimizer returns boolean metadata and a Set; accepted candidates contain every TRUE row and equal the independent WHERE result when isExact is true. Public snapshots contain exactly TRUE rows.',
      authority:
        'OptimizationResult and optimizeExpressionWithIndexes exported at src/index.ts; primary WHERE SQL equality, conjunction and numeric/Date/lexical range semantics; docs/guides/live-queries.md public LIKE patterns for lexical % residuals; same boolean/candidate law as where-membership-boundary-oracle.ts.',
      limits:
        'Native Basic/BTree or no indexes, bounded homogeneous finite number/Date/lexical string codes with nullish rows, scalar and conjoined bounds, lexical LIKE % residuals and one source swap; conservative refusal and false exactness permitted. No new work or maximality promise.',
    },
    owns: options.owns,
    histories: {
      arbitrary,
      runs: 20,
      fixedSeeds: [20261204],
      constructed: constructions,
      states: [
        ...new Set(
          constructions.flatMap((construction) => construction.enters),
        ),
      ],
      fixed: [
        {
          name: 'a strict range keeps its member after another indexed-field intersection',
          history: {
            kind: 'number',
            form: 'range and equality',
            index: 'BTreeIndex',
            operation: 'gt',
            reversedOperands: false,
            reversedArguments: false,
            pivot: 0,
            width: 1,
            other: 1,
            withBoundaryControls: false,
            extras: [],
          },
        },
      ],
    },
    resolve,
    model,
    driver: drive,
    check,
    calibrations: constructions.flatMap((construction) => [
      ...construction.enters.map((requiredState) => ({
        name: `${construction.name} rejects missing ${requiredState}`,
        history: { constructed: construction.name },
        law: missingReachLaw(requiredState),
        difference: `Missing ${requiredState}`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (o) => o.checkpoint !== 'reach' || o.value !== requiredState,
          ),
      })),
      {
        name: `${construction.name} rejects missing exactness metadata`,
        history: { constructed: construction.name },
        law: publicResultLaw('initial optimizer'),
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((o) =>
            isRead(o) && (o.value as Read).receiver === 'optimizer'
              ? {
                  ...o,
                  value: {
                    ...(o.value as Read),
                    outcome: {
                      ...(o.value as Read).outcome,
                      isExact: undefined,
                    },
                  },
                }
              : o,
          ),
      },
      {
        name: `${construction.name} rejects candidate omission`,
        history: { constructed: construction.name },
        law: publicResultLaw('initial optimizer'),
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((o) =>
            isRead(o) && (o.value as Read).receiver === 'optimizer'
              ? {
                  ...o,
                  value: {
                    ...(o.value as Read),
                    outcome: {
                      kind: 'returned',
                      canOptimize: true,
                      isExact: true,
                      matchingKeysIsSet: true,
                      ids: ['not a source key'],
                    },
                  },
                }
              : o,
          ),
      },
    ]),
  })
  registerStructuralCollationHistories(options)
  registerStructuralScalarHistories(options)
  const sharedReachStates = registerRangeCapabilityHistories(options)
  registerImmutableBoundSequenceHistories({ ...options, sharedReachStates })
  registerCompoundRangeCapabilityHistories(options)
  registerCompoundRangeTightnessHistories(options)
}

/**
 * Structural collation inputs extend the same exported-result law. Actual
 * Collections expose only StringCollationConfig fields, but CollectionLike is
 * structural: a wider assignment-compatible object can retain stable surplus
 * properties. Such a direction property cannot authorize omitting TRUE rows.
 * Only optimizer calls receive those wider options. Genuine Collection
 * snapshots remain neighboring native controls and are named separately.
 *
 * The maximum layout isolates the two-row same-side discriminator. The
 * extended layout adds TRUE rows above that boundary. Paired intervals retain
 * the adjacent case where swapping physical bounds can already break baseline.
 * No grammar branch excludes a baseline failure or requires optimization.
 * Numeric codes still supply expected membership; only the driver represents
 * them as primitive numbers or lexical strings. The changed cut updates an
 * unrelated payload field, retaining each source's full predicate membership.
 */
type StructuralInput = {
  kind: 'number' | 'lexical string'
  form: 'same-side bounds' | 'paired bounds'
  index: 'BasicIndex' | 'BTreeIndex'
  direction: 'absent' | 'asc' | 'desc'
  layout: 'maximum' | 'extended'
  reversedOperands: boolean
  reversedArguments: boolean
  pivot: number
  width: number
}
const structuralArbitrary: fc.Arbitrary<StructuralInput> = fc.record({
  kind: fc.constantFrom('number' as const, 'lexical string' as const),
  form: fc.constantFrom('same-side bounds' as const, 'paired bounds' as const),
  index: fc.constantFrom('BasicIndex' as const, 'BTreeIndex' as const),
  direction: fc.constantFrom(
    'absent' as const,
    'asc' as const,
    'desc' as const,
  ),
  layout: fc.constantFrom('maximum' as const, 'extended' as const),
  reversedOperands: fc.boolean(),
  reversedArguments: fc.boolean(),
  pivot: fc.integer({ min: -10, max: 10 }),
  width: fc.integer({ min: 1, max: 5 }),
})
function structuralHistory(h: StructuralInput): History {
  return {
    kind: h.kind,
    form: h.form,
    index: h.index,
    reversedOperands: h.reversedOperands,
    reversedArguments: h.reversedArguments,
    pivot: h.pivot,
    width: h.width,
    operation: 'gt',
    other: 0,
    withBoundaryControls: false,
    extras: [],
    structuralOptions: { direction: h.direction, layout: h.layout },
  }
}
function resolveStructural(input: StructuralInput): Plan {
  const history = structuralHistory(input)
  const initial: Array<Row> = [
    { id: 'endpoint', code: input.pivot, other: 0 },
    { id: 'below', code: input.pivot - input.width, other: 0 },
    ...(input.layout === 'extended'
      ? [
          { id: 'above', code: input.pivot + input.width, other: 0 as const },
          {
            id: 'beyond',
            code: input.pivot + 2 * input.width,
            other: 0 as const,
          },
        ]
      : []),
  ]
  return {
    history,
    initial,
    changed: initial.map((row, i) =>
      i === 0 ? { ...row, other: 1 as const } : row,
    ),
  }
}
const structuralRoutes = (['number', 'lexical string'] as const).flatMap(
  (kind) =>
    (['same-side bounds', 'paired bounds'] as const).flatMap((form) =>
      (['BasicIndex', 'BTreeIndex'] as const).flatMap((index) =>
        (['absent', 'asc', 'desc'] as const).flatMap((direction) =>
          (['maximum', 'extended'] as const).map((layout) => ({
            kind,
            form,
            index,
            direction,
            layout,
          })),
        ),
      ),
    ),
)
const structuralRouteName = (
  h: Pick<StructuralInput, 'kind' | 'form' | 'index' | 'direction' | 'layout'>,
) =>
  `${h.kind} ${h.form}, ${h.index}, structural direction ${h.direction}, ${h.layout} source`
function registerStructuralCollationHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  const structuralConstructions = structuralRoutes.map((route, i) => ({
    name: structuralRouteName(route),
    enters: [
      ...receivers.map((receiver) =>
        state(
          {
            kind: route.kind,
            form: route.form,
            index: route.index,
            structuralOptions: {
              direction: route.direction,
              layout: route.layout,
            },
          },
          receiver,
        ),
      ),
      ...(i === 0 ? [layoutState(false)] : []),
    ],
    build: (base: StructuralInput): StructuralInput => ({ ...base, ...route }),
  }))
  const fixedBase: StructuralInput = {
    kind: 'number',
    form: 'same-side bounds',
    index: 'BasicIndex',
    direction: 'desc',
    layout: 'maximum',
    reversedOperands: false,
    reversedArguments: false,
    pivot: 2,
    width: 1,
  }
  oracleProperty({
    id: 'where-predicate.optimizer-structural-collation',
    law: {
      statement:
        'Stable wider StringCollationConfig data in a public structural CollectionLike cannot make an accepted exported optimization omit TRUE keys; native Collection snapshots still return exactly TRUE rows.',
      authority:
        'Public exported CollectionLike structural Pick in src/types.ts and optimizeExpressionWithIndexes public signature; OptimizationResult TRUE-superset law; StringCollationConfig contains no predicate direction option.',
      limits:
        'Number/lexical primitive values, native ascending Basic/BTree indexes, stable absent/asc/desc surplus direction properties, two bounded source layouts, same-side and paired bounds, operand/argument reversal and one unrelated payload update. Refusal and inexact supersets stay permitted; no new Work/routing/maximality rule.',
    },
    owns: options.owns,
    histories: {
      arbitrary: structuralArbitrary,
      runs: 20,
      fixedSeeds: [20261207],
      states: [...new Set(structuralConstructions.flatMap((c) => c.enters))],
      constructed: structuralConstructions,
      fixed: [
        {
          name: 'a wider direction property preserves the maximum TRUE row',
          history: fixedBase,
        },
        {
          name: 'a wider direction property preserves TRUE rows beyond the boundary',
          history: { ...fixedBase, layout: 'extended' },
        },
        {
          name: 'a wider direction property preserves the bounded interval',
          history: { ...fixedBase, form: 'paired bounds' },
        },
      ],
    },
    resolve: resolveStructural,
    model,
    driver: drive,
    check,
    calibrations: [
      ...structuralConstructions.flatMap((c) =>
        c.enters.map((required) => ({
          name: `rejects missing ${required}`,
          history: { constructed: c.name },
          law: missingReachLaw(required),
          difference: `Missing ${required}`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (o) => o.checkpoint !== 'reach' || o.value !== required,
            ),
        })),
      ),
      {
        name: 'rejects a missing structural source-layout state',
        history: { constructed: structuralConstructions[0]!.name },
        law: publicResultLaw('completed'),
        difference: `Missing ${layoutState(false)}`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (o) => o.checkpoint !== 'reach' || o.value !== layoutState(false),
          ),
      },
      {
        name: 'rejects a missing actual structural receiving premise',
        history: { constructed: structuralConstructions[0]!.name },
        law: publicResultLaw('structural receiver options'),
        difference: 'Missing actual structural collation receiving premise',
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((o) => o.checkpoint !== 'structural receiver options'),
      },
      {
        name: 'rejects candidate omission through the shared result law',
        history: { constructed: structuralConstructions[0]!.name },
        law: publicResultLaw('initial optimizer'),
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((o) =>
            isRead(o) && (o.value as Read).receiver === 'optimizer'
              ? {
                  ...o,
                  value: {
                    ...(o.value as Read),
                    outcome: {
                      kind: 'returned',
                      canOptimize: true,
                      isExact: true,
                      matchingKeysIsSet: true,
                      ids: [],
                    },
                  },
                }
              : o,
          ),
      },
    ],
  })
}

/**
 * Review RSG02 found this receiving-history gap after the direction repair.
 * These later histories are not a retrospective pre-edit gate. They share
 * every ordinal range/model/result rule above, adding only scalar receiving
 * shapes and actual native physical configurations.
 *
 * Under surplus descending data, each scalar operation crosses all four
 * native direction/null-placement configurations. Absent/ascending surplus
 * controls use representative opposite configurations; no-index controls
 * permit refusal. This factored grammar makes no untested full-product claim.
 * A bracket contains below/boundary/above and both nullish values. Each update
 * crosses its scalar predicate: strict comparisons enter and inclusive ones
 * leave. The independent numeric-code model judges both cuts.
 *
 * Limits: finite numbers, valid Date timestamps and fixed-width lexical
 * strings; native Basic/BTree readers or no index. Boolean/bigint values,
 * nonfinite/invalid-Date values, nullish endpoints, mixed domains, custom
 * readers/collations, unsupported expressions and arbitrary surplus properties
 * remain untested here. This is not an eq/IN receiving witness or a Work law.
 */
type ScalarRoute = {
  kind: Kind
  index: 'BasicIndex' | 'BTreeIndex' | 'none'
  operation: Operation
  direction: 'absent' | 'asc' | 'desc'
  nativeDirection?: 'asc' | 'desc'
  nativeNulls?: 'first' | 'last'
}
type ScalarInput = ScalarRoute & {
  pivot: number
  width: number
  reversedOperands: boolean
}
const scalarRoutes: Array<ScalarRoute> = kinds.flatMap((kind) =>
  operations.flatMap((operation) => [
    ...(['BasicIndex', 'BTreeIndex'] as const).flatMap((index) => [
      ...(['asc', 'desc'] as const).flatMap((nativeDirection) =>
        (['first', 'last'] as const).map((nativeNulls) => ({
          kind,
          operation,
          index,
          direction: 'desc' as const,
          nativeDirection,
          nativeNulls,
        })),
      ),
      {
        kind,
        operation,
        index,
        direction: 'absent' as const,
        nativeDirection: 'asc' as const,
        nativeNulls: 'first' as const,
      },
      {
        kind,
        operation,
        index,
        direction: 'asc' as const,
        nativeDirection: 'desc' as const,
        nativeNulls: 'last' as const,
      },
    ]),
    ...(['absent', 'asc', 'desc'] as const).map((direction) => ({
      kind,
      operation,
      index: 'none' as const,
      direction,
    })),
  ]),
)
// Primitive records reconstruct fixed histories without route-object identity
// or an unmapper. Each branch enacts one part of the factored route grammar.
const scalarFields = {
  kind: fc.constantFrom(...kinds),
  operation: fc.constantFrom(...operations),
  pivot: fc.integer({ min: -10, max: 10 }),
  width: fc.integer({ min: 1, max: 5 }),
  reversedOperands: fc.boolean(),
}
const scalarArbitrary: fc.Arbitrary<ScalarInput> = fc.oneof(
  fc.record({
    ...scalarFields,
    index: fc.constantFrom('BasicIndex' as const, 'BTreeIndex' as const),
    direction: fc.constant('desc' as const),
    nativeDirection: fc.constantFrom('asc' as const, 'desc' as const),
    nativeNulls: fc.constantFrom('first' as const, 'last' as const),
  }),
  fc.record({
    ...scalarFields,
    index: fc.constantFrom('BasicIndex' as const, 'BTreeIndex' as const),
    direction: fc.constant('absent' as const),
    nativeDirection: fc.constant('asc' as const),
    nativeNulls: fc.constant('first' as const),
  }),
  fc.record({
    ...scalarFields,
    index: fc.constantFrom('BasicIndex' as const, 'BTreeIndex' as const),
    direction: fc.constant('asc' as const),
    nativeDirection: fc.constant('desc' as const),
    nativeNulls: fc.constant('last' as const),
  }),
  fc.record({
    ...scalarFields,
    index: fc.constant('none' as const),
    direction: fc.constantFrom(
      'absent' as const,
      'asc' as const,
      'desc' as const,
    ),
    nativeDirection: fc.constant(undefined),
    nativeNulls: fc.constant(undefined),
  }),
)
function scalarHistory(h: ScalarInput): History {
  return {
    kind: h.kind,
    form: 'range',
    index: h.index,
    operation: h.operation,
    reversedOperands: h.reversedOperands,
    reversedArguments: false,
    pivot: h.pivot,
    width: h.width,
    other: 0,
    withBoundaryControls: true,
    extras: [],
    structuralOptions: { direction: h.direction, layout: 'bracket' },
    nativeDirection: h.nativeDirection,
    nativeNulls: h.nativeNulls,
  }
}
function resolveScalar(input: ScalarInput): Plan {
  const history = scalarHistory(input)
  const initial: Array<Row> = [
    { id: 'endpoint', code: input.pivot, other: 0 },
    { id: 'below', code: input.pivot - input.width, other: 0 },
    { id: 'above', code: input.pivot + input.width, other: 0 },
    { id: 'null', code: null, other: 0 },
    { id: 'missing', code: undefined, other: 0 },
  ]
  const change = input.operation === 'gt' || input.operation === 'lte' ? 1 : -1
  return {
    history,
    initial,
    changed: initial.map((row, i) =>
      i === 0 ? { ...row, code: input.pivot + change * input.width } : row,
    ),
  }
}
const scalarRouteName = (h: ScalarRoute) =>
  `${h.kind} ${h.operation}, ${h.index}, surplus ${h.direction}, physical ${h.nativeDirection ?? 'none'}/${h.nativeNulls ?? 'none'}`
function registerStructuralScalarHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  const scalarConstructions = scalarRoutes.map((route, i) => ({
    name: scalarRouteName(route),
    enters: [
      ...receivers.map((receiver) =>
        state(
          scalarHistory({
            ...route,
            pivot: 0,
            width: 1,
            reversedOperands: false,
          }),
          receiver,
        ),
      ),
      ...(i === 0 ? [layoutState(true)] : []),
    ],
    build: (base: ScalarInput): ScalarInput => ({
      ...base,
      ...route,
      nativeDirection: route.nativeDirection,
      nativeNulls: route.nativeNulls,
    }),
  }))
  oracleProperty({
    id: 'where-predicate.optimizer-structural-scalar',
    law: {
      statement:
        'Scalar predicate reads preserve the existing exported TRUE-superset result law under stable wider string-collation data, independently of actual native physical direction/null placement; native snapshots are separate exact controls.',
      authority:
        'Public structural CollectionLike and StringCollationConfig types, OptimizationResult candidate law and existing numeric/Date/lexical scalar WHERE semantics; same ordinal model and check as optimizer-result.',
      limits:
        'Later review-found RSG02 histories, not pre-edit evidence. Finite number/valid-Date/fixed-width lexical brackets; all four native physical configurations under surplus desc, representative absent/asc controls and explicit no-index refusal controls. No boolean/bigint/nonfinite/invalid-Date/null-endpoint/mixed/custom/unsupported-expression or eq/IN receiving claim; refusal/inexact supersets permitted, no Work quota.',
    },
    owns: options.owns,
    histories: {
      arbitrary: scalarArbitrary,
      runs: 20,
      fixedSeeds: [20261208],
      states: [...new Set(scalarConstructions.flatMap((c) => c.enters))],
      constructed: scalarConstructions,
      fixed: [
        {
          name: 'surplus descending data cannot reverse a scalar greater-than predicate',
          history: {
            kind: 'number',
            index: 'BasicIndex',
            operation: 'gt',
            direction: 'desc',
            nativeDirection: 'asc',
            nativeNulls: 'first',
            pivot: 0,
            width: 1,
            reversedOperands: false,
          },
        },
      ],
    },
    resolve: resolveScalar,
    model,
    driver: drive,
    check,
    calibrations: [
      ...scalarConstructions.flatMap((c) =>
        c.enters.map((required) => ({
          name: `${c.name} rejects missing ${required}`,
          history: { constructed: c.name },
          law: missingReachLaw(required),
          difference: `Missing ${required}`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (o) => o.checkpoint !== 'reach' || o.value !== required,
            ),
        })),
      ),
      {
        name: 'rejects missing scalar structural receiving facts',
        history: { constructed: scalarConstructions[0]!.name },
        law: publicResultLaw('structural receiver options'),
        difference: 'Missing actual structural collation receiving premise',
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((o) => o.checkpoint !== 'structural receiver options'),
      },
      {
        name: 'rejects a scalar TRUE-row candidate omission',
        history: { constructed: scalarConstructions[0]!.name },
        law: publicResultLaw('initial optimizer'),
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((o) =>
            isRead(o) && (o.value as Read).receiver === 'optimizer'
              ? {
                  ...o,
                  value: {
                    ...(o.value as Read),
                    outcome: {
                      kind: 'returned',
                      canOptimize: true,
                      isExact: false,
                      matchingKeysIsSet: true,
                      ids: [],
                    },
                  },
                }
              : o,
          ),
      },
    ],
  })
}

/**
 * A resolved IndexReader advertises the operations its lookup can receive.
 * Reversal changes the physical operation for a relational range; capability
 * admission must respect that same boundary. Refusal and no lookup remain
 * legal. The existing candidate/row model stays unchanged.
 *
 * Four bits declare a stable native subclass's physical range capabilities.
 * Constructions fix only the queried/opposite bit regime, retaining generated
 * unrelated bits and values. The two bits matter together under reversal.
 * Registry order adds a later usable index without requiring it to be chosen.
 * Both native implementations, directions and operand orientations receive
 * each regime. Null placement and value representation remain generated.
 *
 * Calls at the public custom-index boundary are observed separately from
 * outer results: a snapshot can catch an unsupported operation and return
 * correct scan rows. That remains a row-law pass and a capability-use failure.
 * No warning quietness, mandatory optimization or provider claim is added.
 */
const capabilityRegistries = [
  'restricted only',
  'restricted then native',
  'native then restricted',
] as const
type CapabilityRegistry =
  (typeof capabilityRegistries)[number] | CompoundRegistry
type CapabilityInput = {
  kind: Kind
  index: 'BasicIndex' | 'BTreeIndex'
  operation: Operation
  direction: 'asc' | 'desc'
  nulls: 'first' | 'last'
  registry: CapabilityRegistry
  mask: number
  reversedOperands: boolean
  first: Receiver
  pivot: number
  width: number
}
// The bit positions are grammar data, independent of the production reversal
// table. Opposite inequalities are two positions apart in this declaration.
function capabilityOperations(mask: number): Array<Operation> {
  return operations.filter((_, bit) => (mask & (1 << bit)) !== 0)
}
function capabilityRegime(mask: number, operation: Operation): string {
  const bit = operations.indexOf(operation)
  return `queried bit ${(mask >> bit) & 1}, opposite bit ${(mask >> ((bit + 2) % 4)) & 1}`
}
const capabilityArbitrary: fc.Arbitrary<CapabilityInput> = fc.record({
  kind: fc.constantFrom(...kinds),
  index: fc.constantFrom('BasicIndex' as const, 'BTreeIndex' as const),
  operation: fc.constantFrom(...operations),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  nulls: fc.constantFrom('first' as const, 'last' as const),
  registry: fc.constantFrom(...capabilityRegistries),
  mask: fc.integer({ min: 0, max: 15 }),
  reversedOperands: fc.boolean(),
  first: fc.constantFrom(...receivers),
  pivot: fc.integer({ min: -10, max: 10 }),
  width: fc.integer({ min: 1, max: 5 }),
})
function capabilityHistory(h: CapabilityInput): History {
  return {
    kind: h.kind,
    index: h.index,
    operation: h.operation,
    form: 'range',
    reversedOperands: h.reversedOperands,
    reversedArguments: false,
    pivot: h.pivot,
    width: h.width,
    other: 0,
    withBoundaryControls: true,
    extras: [],
    nativeDirection: h.direction,
    nativeNulls: h.nulls,
    capability: { mask: h.mask, registry: h.registry, first: h.first },
  }
}
const capabilityRequirements = new WeakMap<
  CapabilityInput,
  ReadonlyArray<string>
>()
function resolveCapability(h: CapabilityInput): Plan {
  const history = capabilityHistory(h)
  const initial: Array<Row> = [
    { id: 'endpoint', code: h.pivot, other: 0 },
    { id: 'below', code: h.pivot - h.width, other: 0 },
    { id: 'above', code: h.pivot + h.width, other: 0 },
    { id: 'null', code: null, other: 0 },
    { id: 'missing', code: undefined, other: 0 },
  ]
  const delta =
    h.operation === 'gt' || h.operation === 'lte' ? h.width : -h.width
  return {
    history,
    initial,
    requiredCapabilityStates: capabilityRequirements.get(h) ?? [],
    changed: initial.map((row, i) =>
      i === 0 ? { ...row, code: h.pivot + delta } : row,
    ),
  }
}
function registerRangeCapabilityHistories(options: {
  owns: ReadonlyArray<string>
}): ReadonlyArray<string> {
  const capabilityConstructions = (
    ['BasicIndex', 'BTreeIndex'] as const
  ).flatMap((index) =>
    operations.flatMap((operation) =>
      (['asc', 'desc'] as const).flatMap((direction) =>
        [false, true].flatMap((reversedOperands) =>
          capabilityRegistries.flatMap((registry) =>
            [0, 1, 2, 3].map((regime) => {
              const bit = operations.indexOf(operation)
              const opposite = (bit + 2) % 4
              const setRegime = (mask: number) =>
                (mask & ~(1 << bit) & ~(1 << opposite)) |
                ((regime & 1) << bit) |
                (((regime >> 1) & 1) << opposite)
              const force = (base: CapabilityInput): CapabilityInput => ({
                ...base,
                index,
                operation,
                direction,
                reversedOperands,
                registry,
                mask: setRegime(base.mask),
                // Both receivers get first-law evidence without omitting either.
                first: reversedOperands ? 'snapshot' : 'optimizer',
              })
              const representative = force({
                kind: 'number',
                index,
                operation,
                direction,
                nulls: 'first',
                registry,
                mask: 0,
                reversedOperands,
                first: 'optimizer',
                pivot: 0,
                width: 1,
              })
              const enters = receivers.map((receiver) =>
                state(capabilityHistory(representative), receiver),
              )
              return {
                name: enters[0]!,
                enters,
                build: (base: CapabilityInput): CapabilityInput => {
                  const built = force(base)
                  capabilityRequirements.set(built, [...enters])
                  return built
                },
              }
            }),
          ),
        ),
      ),
    ),
  )
  capabilityConstructions[0]!.enters.push(layoutState(true))
  oracleProperty({
    id: 'where-predicate.optimizer-range-capability',
    law: {
      statement:
        'Accepted exported optimizer candidates contain every TRUE row and exact native snapshots contain exactly TRUE rows; every lookup delegated to a stable capability-restricted IndexReader belongs to its advertised operation set. Refusal or no lookup remains legal.',
      authority:
        'Existing OptimizationResult/WHERE law in this owner; public IndexReader resolved read surface and per-operation supports/lookup in src/indexes/base-index.ts; public BaseIndex.supportedOperations and the existing membership capability fixture.',
      limits:
        'Native-comparator Basic/BTree subclasses with all sixteen stable range-capability masks, both physical directions and operand orientations, optional native peer in either registry position, finite number/valid-Date/fixed-width lexical brackets and one crossing update. Custom comparators, dynamic capability changes and providers are not exercised. No maximality or Work quota.',
    },
    owns: options.owns,
    histories: {
      arbitrary: capabilityArbitrary,
      runs: 20,
      fixedSeeds: [20261209],
      states: capabilityConstructions.flatMap(
        (construction) => construction.enters,
      ),
      constructed: capabilityConstructions,
      fixed: [
        {
          name: 'a descending gt-only physical reader cannot receive lt',
          history: {
            kind: 'number',
            index: 'BasicIndex',
            operation: 'gt',
            direction: 'desc',
            nulls: 'first',
            registry: 'restricted then native',
            mask: 1,
            reversedOperands: false,
            first: 'optimizer',
            pivot: 1,
            width: 1,
          },
        },
        {
          name: 'an inclusive descending snapshot preserves capability use while catching index failures',
          history: {
            kind: 'number',
            index: 'BTreeIndex',
            operation: 'lte',
            direction: 'desc',
            nulls: 'last',
            registry: 'restricted only',
            mask: 8,
            reversedOperands: true,
            first: 'snapshot',
            pivot: 0,
            width: 1,
          },
        },
      ],
    },
    resolve: resolveCapability,
    model,
    driver: drive,
    check,
    calibrations: [
      ...capabilityConstructions.flatMap((construction) =>
        construction.enters.map((required) => ({
          name: `${construction.name} rejects missing ${required}`,
          history: { constructed: construction.name },
          law: missingReachLaw(required),
          difference: `Missing ${required}`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (o) => o.checkpoint !== 'reach' || o.value !== required,
            ),
        })),
      ),
      ...receivers.map((receiver) => ({
        name: `rejects an unsupported lookup through ${receiver}`,
        history: { constructed: capabilityConstructions[0]!.name },
        law: `IndexReader capability use: initial ${receiver} capability`,
        corrupt: (trace: ReadonlyArray<Observation>) => [
          ...trace,
          capabilityObservation({
            cut: 'initial',
            receiver,
            method: 'lookup',
            operation: 'gt',
            role: 'restricted',
          }),
        ],
      })),
      // The real driver completes its Collection cleanup before this later
      // fault. The earlier wrong capability fact must remain the verdict.
      ...receivers.map((receiver) => ({
        name: `preserves ${receiver} capability violation over a later driver failure`,
        history: { constructed: capabilityConstructions[0]!.name },
        law: `IndexReader capability use: initial ${receiver} capability`,
        driver: async (
          plan: Plan,
          observe: (checkpoint: string, value: unknown) => void,
        ) => {
          await drive(plan, (checkpoint, value) => {
            observe(checkpoint, value)
            if (checkpoint === `initial ${receiver}`) {
              const wrong = capabilityObservation({
                cut: 'initial',
                receiver,
                method: 'lookup',
                operation: 'gt',
                role: 'restricted',
              })
              observe(wrong.checkpoint, wrong.value)
            }
          })
          // withOracleCleanup has now awaited the actual source cleanup.
          observe('harness cleanup settled', receiver)
          throw new Error(
            `later ${receiver} driver failure after actual Collection cleanup`,
          )
        },
      })),
      {
        name: 'rejects missing actual capability receiving facts',
        history: { constructed: capabilityConstructions[0]!.name },
        law: publicResultLaw('capability receiver options'),
        difference:
          'Missing actual capability/direction/registry receiving premise',
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((o) => o.checkpoint !== 'capability receiver options'),
      },
    ],
  })
  return capabilityConstructions.flatMap(({ enters }) => enters)
}

/**
 * New immutable predicates may use several competing bounds on the same field.
 * Each public read observes one stable advertised capability set; that set may
 * change before a later read. Neither history authorizes cached omission of a
 * TRUE row or delegation to an operation no longer advertised by that reader.
 *
 * This companion reuses the independent per-conjunct numeric membership model,
 * native index maintenance, exported-result/snapshot production driver and
 * sound-superset check above. It never demands a chosen index, tight candidate
 * set, optimization, direct rangeQuery capability or extra work bound. Separate
 * predicates retain old IR and constants; changing the advertised set happens
 * only between the two complete public reads.
 */
const sequenceShapes = [
  'stronger lower',
  'stronger upper',
  'equal bound exclusivity',
  'single to multiple',
  'multiple to single',
] as const
type BoundSequenceInput = CapabilityInput & {
  shape: (typeof sequenceShapes)[number]
  change: 'add operations' | 'remove operations'
  reversedArguments: boolean
}
const boundSequenceArbitrary: fc.Arbitrary<BoundSequenceInput> = fc.record({
  kind: fc.constantFrom(...kinds),
  index: fc.constantFrom('BasicIndex' as const, 'BTreeIndex' as const),
  operation: fc.constantFrom(...operations),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  nulls: fc.constantFrom('first' as const, 'last' as const),
  registry: fc.constantFrom(...capabilityRegistries),
  mask: fc.integer({ min: 0, max: 15 }),
  reversedOperands: fc.boolean(),
  reversedArguments: fc.boolean(),
  first: fc.constantFrom(...receivers),
  pivot: fc.integer({ min: -10, max: 10 }),
  width: fc.integer({ min: 1, max: 5 }),
  shape: fc.constantFrom(...sequenceShapes),
  change: fc.constantFrom(
    'add operations' as const,
    'remove operations' as const,
  ),
})
const sequenceState = (
  h: Pick<
    BoundSequenceInput,
    'shape' | 'change' | 'index' | 'direction' | 'reversedArguments'
  >,
) =>
  `${h.shape}, ${h.change}, ${h.index}, physical ${h.direction}, ${h.reversedArguments ? 'reversed' : 'forward'} conjuncts: immutable predicates between reads`
function sequencePlan(h: BoundSequenceInput): Plan {
  const p = h.pivot
  const w = h.width
  const single: Array<Bound> = [{ operation: 'gte', value: p }]
  const lower: Array<Bound> = [
    { operation: 'gte', value: p - w },
    { operation: 'gte', value: p },
    { operation: 'gt', value: p },
    { operation: 'lt', value: p + 2 * w },
  ]
  const upper: Array<Bound> = [
    { operation: 'lte', value: p + w },
    { operation: 'lte', value: p },
    { operation: 'lt', value: p },
    { operation: 'gte', value: p - 2 * w },
  ]
  const inclusive: Array<Bound> = [
    { operation: 'gte', value: p },
    { operation: 'lte', value: p + 2 * w },
  ]
  const exclusive: Array<Bound> = [
    { operation: 'gte', value: p },
    { operation: 'gt', value: p },
    { operation: 'lte', value: p + 2 * w },
    { operation: 'lt', value: p + 2 * w },
  ]
  const pair =
    h.shape === 'stronger lower'
      ? [inclusive, lower]
      : h.shape === 'stronger upper'
        ? [
            [
              { operation: 'gte' as const, value: p - 2 * w },
              { operation: 'lte' as const, value: p + w },
            ],
            upper,
          ]
        : h.shape === 'equal bound exclusivity'
          ? [inclusive, exclusive]
          : h.shape === 'single to multiple'
            ? [single, lower]
            : [lower, single]
  const freezeBounds = (bounds: ReadonlyArray<Bound>) =>
    Object.freeze(bounds.map((bound) => Object.freeze({ ...bound })))
  const history = capabilityHistory(h)
  history.reversedArguments = h.reversedArguments
  history.boundSequence = Object.freeze([
    freezeBounds(pair[0]!),
    freezeBounds(pair[1]!),
  ] as const)
  history.sequenceState = sequenceState(h)
  // Preserve generated unrelated bits. One physical operation is added or
  // removed between cuts, and all lookup calls receive a stable set.
  const bit = 1 << operations.indexOf(h.operation)
  history.capability = {
    ...history.capability!,
    mask: h.change === 'add operations' ? h.mask & ~bit : h.mask | bit,
    changedMask: h.change === 'add operations' ? h.mask | bit : h.mask & ~bit,
  }
  const initial: Array<Row> = [
    ...Array.from({ length: 7 }, (_, index): Row => ({
      id: `ordinal-${index - 3}`,
      code: p + (index - 3) * w,
      other: 0,
    })),
    { id: 'null', code: null, other: 0 },
    { id: 'missing', code: undefined, other: 0 },
  ]
  return {
    history,
    initial,
    changed: initial.map((row, index) =>
      index === 0 ? { ...row, code: p + 4 * w } : row,
    ),
  }
}
function registerImmutableBoundSequenceHistories(options: {
  owns: ReadonlyArray<string>
  sharedReachStates: ReadonlyArray<string>
}): void {
  const builders = sequenceShapes.flatMap((shape) =>
    (['add operations', 'remove operations'] as const).flatMap((change) =>
      (['BasicIndex', 'BTreeIndex'] as const).flatMap((index) =>
        (['asc', 'desc'] as const).flatMap((direction) =>
          [false, true].map((reversedArguments) => {
            const route = { shape, change, index, direction, reversedArguments }
            const name = sequenceState(route)
            return {
              name,
              enters: [name],
              build: (drawn: BoundSequenceInput): BoundSequenceInput => ({
                ...drawn,
                ...route,
              }),
            }
          }),
        ),
      ),
    ),
  )
  // The nullish source layout is required. The shared driver also emits
  // detailed capability routes; count those here without requiring every
  // incidental route in this property's generated sequence campaign. The
  // common check still requires each history's actual receiver/layout facts.
  builders[0]!.enters.push(layoutState(true))
  oracleProperty({
    id: 'where-predicate.optimizer-immutable-bound-sequence',
    law: {
      statement:
        'Every separately authored predicate keeps the existing boolean metadata, sound accepted candidates, exact snapshots and per-read advertised lookup capability law after source and capability changes between public reads.',
      authority:
        'Existing OptimizationResult/SQL WHERE AND/range law and public BaseIndex.supportedOperations/IndexReader supports+lookup boundary in this owner.',
      limits:
        'Two immutable predicates over finite numeric/valid-Date/fixed-width lexical codes plus nullish rows; competing lower/upper/equal bounds, scalar-group neighbors, native Basic/BTree comparison, both physical directions, one row update and one advertised operation change between reads. Refusal and inexact supersets remain legal. No mutation of submitted expressions, capability change during a read, exact candidate range, chosen reader, direct rangeQuery capability or Work quota.',
    },
    owns: options.owns,
    histories: {
      arbitrary: boundSequenceArbitrary,
      runs: 20,
      fixedSeeds: [20261213],
      states: builders.flatMap(({ enters }) => enters),
      measured: options.sharedReachStates.filter(
        (name) => name !== layoutState(true),
      ),
      constructed: builders,
    },
    resolve: sequencePlan,
    model,
    driver: drive,
    check,
    label: sequenceState,
    calibrations: builders.flatMap(({ name }, index) => [
      ...(index === 0
        ? [
            {
              name: 'rejects missing required nullish source layout',
              history: { constructed: name },
              law: publicResultLaw('completed'),
              difference: `Missing ${layoutState(true)}`,
              corrupt: (trace: ReadonlyArray<Observation>) =>
                trace.filter(
                  (entry) =>
                    entry.checkpoint !== 'reach' ||
                    entry.value !== layoutState(true),
                ),
            },
          ]
        : []),
      {
        name: `${name} rejects missing sequence reach`,
        history: { constructed: name },
        law: publicResultLaw('receiving reach'),
        difference: `Missing ${name}`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (entry) => entry.checkpoint !== 'reach' || entry.value !== name,
          ),
      },
      ...(['initial', 'changed'] as const).map((cut) => ({
        name: `${name} rejects missing ${cut} predicate`,
        history: { constructed: name },
        law: publicResultLaw(`${cut} immutable predicate`),
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (entry) => entry.checkpoint !== `${cut} immutable predicate`,
          ),
      })),
      {
        name: `${name} rejects absent capability transition`,
        history: { constructed: name },
        law: publicResultLaw('capability transition'),
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((entry) => entry.checkpoint !== 'capability transition'),
      },
      {
        name: `${name} rejects lookup under the other cut's advertised set`,
        history: { constructed: name },
        law: `IndexReader capability use: ${name.includes('remove operations') ? 'changed' : 'initial'} optimizer capability`,
        corrupt: (trace: ReadonlyArray<Observation>) => {
          const initial = trace.find(
            (entry) => entry.checkpoint === 'capability receiver options',
          )?.value as { mask: number }
          const changed = trace.find(
            (entry) => entry.checkpoint === 'capability transition',
          )?.value as { mask: number }
          const cut = name.includes('remove operations') ? 'changed' : 'initial'
          const absent = cut === 'changed' ? changed.mask : initial.mask
          const other = cut === 'changed' ? initial.mask : changed.mask
          const operation = operations.find(
            (_, bit) =>
              (other & (1 << bit)) !== 0 && (absent & (1 << bit)) === 0,
          )!
          return [
            ...trace,
            capabilityObservation({
              cut,
              receiver: 'optimizer',
              method: 'lookup',
              role: 'restricted',
              operation,
            }),
          ]
        },
      },
      {
        name: `${name} rejects changed candidate omission`,
        history: { constructed: name },
        law: publicResultLaw('changed optimizer'),
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint !== 'changed optimizer'
              ? entry
              : {
                  ...entry,
                  value: {
                    ...(entry.value as Read),
                    outcome: {
                      kind: 'returned',
                      canOptimize: true,
                      isExact: false,
                      matchingKeysIsSet: true,
                      ids: [],
                    },
                  },
                },
          ),
      },
    ]),
  })
}

/**
 * A compound range is a conjunction of one lower and one upper bound on the
 * same field. Admission asks the candidate reader for both physical operations
 * before it calls rangeQuery. A one-direction reader advertises only one of
 * them, so admission must refuse it; a bound it would still answer is a
 * delegated range lookup outside its advertised set. The two-direction reader
 * is the nearby case: its advertised set covers both bounds, so the admitted
 * range call must still pass the same rule and return sound candidates.
 *
 * Mapping: each bound is judged by the physical operation that rangeQuery
 * applies to it (gt or gte for the lower bound, lt or lte for the upper bound).
 * A stable restricted reader's advertised set is the mask fixed by its
 * registry. Built-in indexes are unrestricted, so the recorder sees them as
 * native readers and this property never judges them.
 */
// `exclusive` advertises gt and lt but neither inclusive operation. Its
// inclusive bounds are the delegated calls the admission must refuse.
const compoundRegistries = [
  'gt only',
  'lt only',
  'exclusive',
  'two directions',
] as const
type CompoundRegistry = (typeof compoundRegistries)[number]
type CompoundInput = {
  kind: Kind
  index: 'BasicIndex' | 'BTreeIndex'
  registry: CompoundRegistry
  lower: 'gt' | 'gte'
  upper: 'lt' | 'lte'
  direction: 'asc' | 'desc'
  nulls: 'first' | 'last'
  reversedOperands: boolean
  reversedArguments: boolean
  pivot: number
  width: number
}
// The four operation bits follow `operations`. Each registry advertises the
// operations named by its label; `two directions` advertises all four.
function compoundMask(registry: CompoundRegistry): number {
  switch (registry) {
    case 'gt only':
      return 1 << operations.indexOf('gt')
    case 'lt only':
      return 1 << operations.indexOf('lt')
    case 'exclusive':
      return (1 << operations.indexOf('gt')) | (1 << operations.indexOf('lt'))
    case 'two directions':
      return 15
  }
}
const compoundReaderKind: Record<CompoundRegistry, string> = {
  'gt only': 'one-direction',
  'lt only': 'one-direction',
  exclusive: 'exclusive-bound',
  'two directions': 'two-direction',
}
const compoundState = (
  h: Pick<
    CompoundInput,
    'registry' | 'index' | 'lower' | 'upper' | 'direction'
  >,
) =>
  `compound range over a ${compoundReaderKind[h.registry]} index, ${h.index}, ${h.registry}, ${h.lower} and ${h.upper} bounds, physical ${h.direction}`
const compoundArbitrary: fc.Arbitrary<CompoundInput> = fc.record({
  kind: fc.constantFrom(...kinds),
  index: fc.constantFrom('BasicIndex' as const, 'BTreeIndex' as const),
  registry: fc.constantFrom(...compoundRegistries),
  lower: fc.constantFrom('gt' as const, 'gte' as const),
  upper: fc.constantFrom('lt' as const, 'lte' as const),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  nulls: fc.constantFrom('first' as const, 'last' as const),
  reversedOperands: fc.boolean(),
  reversedArguments: fc.boolean(),
  pivot: fc.integer({ min: -10, max: 10 }),
  width: fc.integer({ min: 1, max: 5 }),
})
// The same conjunction is authored for both cuts as separate immutable
// predicates. Only the advertised set is fixed for the whole history, so the
// initial read and the changed read judge one stable reader each.
function compoundHistory(h: CompoundInput): History {
  const bounds: ReadonlyArray<Bound> = Object.freeze([
    { operation: h.lower, value: h.pivot - h.width },
    { operation: h.upper, value: h.pivot + h.width },
  ])
  return {
    kind: h.kind,
    form: 'range',
    index: h.index,
    operation: h.lower,
    reversedOperands: h.reversedOperands,
    reversedArguments: h.reversedArguments,
    pivot: h.pivot,
    width: h.width,
    other: 0,
    withBoundaryControls: true,
    extras: [],
    nativeDirection: h.direction,
    nativeNulls: h.nulls,
    capability: {
      mask: compoundMask(h.registry),
      registry: h.registry,
      first: 'optimizer',
    },
    boundSequence: [bounds, bounds],
    sequenceState: compoundState(h),
  }
}
// The boundary rows sit exactly on each bound, so an inclusive and an
// exclusive bound differ on the row they share.
function resolveCompound(h: CompoundInput): Plan {
  const initial: Array<Row> = [
    { id: 'endpoint', code: h.pivot, other: 0 },
    { id: 'below', code: h.pivot - h.width, other: 0 },
    { id: 'above', code: h.pivot + h.width, other: 0 },
    { id: 'null', code: null, other: 0 },
    { id: 'missing', code: undefined, other: 0 },
  ]
  return {
    history: compoundHistory(h),
    initial,
    changed: initial.map((row, index) =>
      index === 0 ? { ...row, code: h.pivot + h.width } : row,
    ),
  }
}
const compoundConstructions = (['BasicIndex', 'BTreeIndex'] as const).flatMap(
  (index) =>
    compoundRegistries.flatMap((registry) =>
      (['gt', 'gte'] as const).flatMap((lower) =>
        (['lt', 'lte'] as const).flatMap((upper) =>
          (['asc', 'desc'] as const).map((direction) => {
            const route = { index, registry, lower, upper, direction }
            const name = compoundState(route)
            return {
              name,
              enters: [name],
              build: (drawn: CompoundInput): CompoundInput => ({
                ...drawn,
                ...route,
              }),
            }
          }),
        ),
      ),
    ),
)
// Every compound history keeps the nullish boundary rows, so the nullish
// source layout is entered by all of them and must be declared once.
compoundConstructions[0]!.enters.push(layoutState(true))
// Receiver capability states name the reader, the lower operation and the
// generated operand order. Each builder yields them for both orders.
const compoundReceiverStates = compoundConstructions.flatMap((construction) =>
  [false, true].flatMap((reversedOperands) =>
    receivers.map((receiver) =>
      state(
        compoundHistory(
          construction.build({
            kind: 'number',
            index: 'BasicIndex',
            registry: 'gt only',
            lower: 'gt',
            upper: 'lt',
            direction: 'asc',
            nulls: 'first',
            reversedOperands,
            reversedArguments: false,
            pivot: 0,
            width: 1,
          }),
        ),
        receiver,
      ),
    ),
  ),
)
function registerCompoundRangeCapabilityHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  const rejectedBound = compoundState({
    index: 'BasicIndex',
    registry: 'gt only',
    lower: 'gt',
    upper: 'lt',
    direction: 'asc',
  })
  oracleProperty({
    id: 'where-predicate.optimizer-compound-range-capability',
    law: {
      statement:
        'An accepted compound range over one field contains every TRUE row, and every range bound delegated to a capability-restricted IndexReader uses a physical operation in that reader’s advertised set. Refusal stays legal.',
      authority:
        'Existing OptimizationResult and conjunction law in this owner; the advertised-set capability law in this owner’s header, read for range bounds as physical operations (base-index.ts rangeQuery and its lookup mapping, and public BaseIndex.supportedOperations).',
      limits:
        'Native-comparator Basic/BTree subclasses with one-direction (gt only, lt only) and two-direction readers, finite number/valid-Date/fixed-width lexical codes with nullish rows, lower gt/gte with upper lt/lte bounds, operand and argument reversal, and one row update. No capability change between reads, custom comparators, providers, maximality or Work quota.',
    },
    owns: options.owns,
    histories: {
      arbitrary: compoundArbitrary,
      runs: 20,
      fixedSeeds: [20261215],
      states: compoundConstructions.flatMap((c) => c.enters),
      // Each receiver also reports its capability state, which depends on the
      // generated operand order. These are declared, not constructed minimums.
      measured: compoundReceiverStates,
      constructed: compoundConstructions,
    },
    resolve: resolveCompound,
    model,
    driver: drive,
    check,
    calibrations: [
      ...compoundConstructions.map((construction) => ({
        name: `${construction.name} rejects missing sequence reach`,
        history: { constructed: construction.name },
        law: missingReachLaw(construction.name),
        difference: `Missing ${construction.name}`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (o) => o.checkpoint !== 'reach' || o.value !== construction.name,
          ),
      })),
      // The one-direction reader's advertised set excludes lt. A delegated
      // lt range bound is therefore a violation through either receiver.
      ...receivers.map((receiver) => ({
        name: `rejects a range bound outside the advertised set through ${receiver}`,
        history: { constructed: rejectedBound },
        law: `IndexReader capability use: initial ${receiver} capability`,
        corrupt: (trace: ReadonlyArray<Observation>) => [
          ...trace,
          capabilityObservation({
            cut: 'initial',
            receiver,
            method: 'rangeQuery',
            operation: 'lt',
            role: 'restricted',
          }),
        ],
      })),
      {
        name: 'rejects missing actual capability receiving facts',
        history: { constructed: rejectedBound },
        law: publicResultLaw('capability receiver options'),
        difference:
          'Missing actual capability/direction/registry receiving premise',
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((o) => o.checkpoint !== 'capability receiver options'),
      },
    ],
  })
}

/**
 * Compound range tightness. An AND of two to four range comparisons on one
 * field is served by the compound path as one interval read. Its candidate
 * keys must be the keys whose values satisfy every exact bound, neither wider
 * nor narrower. The law reads only candidate keys with non-nullish values:
 * a nullish-valued candidate is a permitted superset that the complete WHERE
 * predicate removes (the optimizer comment: either physical end can hold
 * nullish rows). Nullish operands contribute no bound. The model below uses
 * plain numeric comparisons; it never calls ascComparator or any production
 * bound selection.
 *
 * Authority: AGENTS.md "Algorithm Efficiency" (x > a AND x < b reads only that
 * interval instead of two broad scans and an intersection), and the
 * maintainer-delegated decision of 2026-12-09.
 *
 * Grammar: two to four bounds on one field, each `gt`, `gte`, `lt` or `lte`,
 * with an integer or null literal, authored with the field first or the
 * literal first. Rows hold small integers, duplicates, null and undefined.
 * Physical direction and nulls placement are drawn for each index. Each
 * construction forces one shape feature. The model names the features a
 * history has, and the check requires the driver to report each of them.
 * Every history must also report that the compound path served it.
 *
 * Outside this law: Dates, NaN, lexical strings and mixed domains, readers with
 * restricted capability, other operators, source updates and Work quotas.
 */
const tightnessMirror = { gt: 'lt', gte: 'lte', lt: 'gt', lte: 'gte' } as const
type TightnessBound = {
  operation: Operation
  value: number | null
  reversed: boolean
}
type TightnessInput = {
  index: 'BasicIndex' | 'BTreeIndex'
  direction: 'asc' | 'desc'
  nulls: 'first' | 'last'
  bounds: ReadonlyArray<TightnessBound>
  codes: ReadonlyArray<number | null | undefined>
}
type TightnessPlan = { history: TightnessInput }
const tightnessFeatureNames = [
  'same-side equal bounds',
  'exclusive after inclusive equal bound',
  'looser later bound',
  'duplicate exclusive bound',
  'opposite equal bounds',
  'crossed bounds',
  'nullish operand',
  'reversed operand',
  'nullish row',
  'four bounds',
  'single range operand',
  'single nullish operand',
] as const
type TightnessFeature = (typeof tightnessFeatureNames)[number]
const tightnessServed = (index: TightnessInput['index']) =>
  `compound range candidates, ${index}`
const compoundTightnessLaw = (checkpoint: string) =>
  `compound range tightness: ${checkpoint}`
const tightnessBoundArbitrary = fc.record({
  operation: fc.constantFrom(...operations),
  value: fc.oneof(fc.constant(null), fc.integer({ min: -3, max: 3 })),
  reversed: fc.boolean(),
})
const tightnessArbitrary: fc.Arbitrary<TightnessInput> = fc.record({
  index: fc.constantFrom('BasicIndex' as const, 'BTreeIndex' as const),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  nulls: fc.constantFrom('first' as const, 'last' as const),
  bounds: fc.array(tightnessBoundArbitrary, { minLength: 1, maxLength: 4 }),
  codes: fc.array(
    fc.oneof(
      fc.integer({ min: -4, max: 4 }),
      fc.constant(null),
      fc.constant(undefined),
    ),
    { minLength: 0, maxLength: 8 },
  ),
})
// Model-side features of one history, from its authored bounds and rows.
function tightnessFeatures(h: TightnessInput): Array<TightnessFeature> {
  const exact = h.bounds
    .filter((bound) => bound.value !== null)
    .map((bound) => ({
      lower: (bound.reversed
        ? tightnessMirror[bound.operation]
        : bound.operation
      ).startsWith('g'),
      value: bound.value!,
    }))
  const lower = exact.filter((bound) => bound.lower).map((bound) => bound.value)
  const upper = exact
    .filter((bound) => !bound.lower)
    .map((bound) => bound.value)
  const features: Array<TightnessFeature> = []
  if (h.bounds.length === 4) features.push('four bounds')
  if (h.bounds.length === 1)
    features.push(
      h.bounds[0]!.value === null
        ? 'single nullish operand'
        : 'single range operand',
    )
  if (h.bounds.some((bound) => bound.value === null))
    features.push('nullish operand')
  if (h.bounds.some((bound) => bound.reversed))
    features.push('reversed operand')
  if (h.codes.some((code) => code == null)) features.push('nullish row')
  const hasPair = (values: Array<number>) =>
    values.some((value, i) => values.indexOf(value) !== i)
  if (hasPair(lower) || hasPair(upper)) features.push('same-side equal bounds')
  // A later lower bound below an earlier one, or a later upper bound above an
  // earlier one, is looser: the earlier bound must keep its place.
  const looser = (values: Array<number>, sign: 1 | -1) =>
    values.some((value, i) =>
      values.slice(i + 1).some((later) => (later - value) * sign > 0),
    )
  if (looser(lower, -1) || looser(upper, 1)) features.push('looser later bound')
  if (lower.some((a) => upper.includes(a)))
    features.push('opposite equal bounds')
  const semanticEqual = h.bounds
    .filter((bound) => bound.value !== null)
    .map((bound) => ({
      operation: bound.reversed
        ? tightnessMirror[bound.operation]
        : bound.operation,
      value: bound.value,
    }))
  if (
    semanticEqual.some(
      (a, i) =>
        a.operation === 'gt' &&
        semanticEqual.some(
          (b, j) => j !== i && b.operation === 'gte' && b.value === a.value,
        ),
    )
  )
    features.push('exclusive after inclusive equal bound')
  if (lower.some((a) => upper.some((b) => a > b)))
    features.push('crossed bounds')
  const semantic = h.bounds
    .filter((bound) => bound.value !== null)
    .map((bound) => ({
      operation: bound.reversed
        ? tightnessMirror[bound.operation]
        : bound.operation,
      value: bound.value,
    }))
  if (
    semantic.some(
      (a, i) =>
        (a.operation === 'gt' || a.operation === 'lt') &&
        semantic.some(
          (b, j) =>
            j !== i && b.operation === a.operation && b.value === a.value,
        ),
    )
  )
    features.push('duplicate exclusive bound')
  return features
}
function tightnessModel(plan: TightnessPlan) {
  const { history: h } = plan
  const rows = h.codes.map((code, i) => ({ id: `r${i}`, code }))
  const exact = h.bounds.filter((bound) => bound.value !== null)
  // A nullish range operand is UNKNOWN for every row (func-evaluators.ts
  // compileComparison), so the conjunction has no TRUE row and no candidate.
  const emptyRequired = h.bounds.some((bound) => bound.value === null)
  return {
    features: tightnessFeatures(h),
    emptyRequired,
    nullishIds: rows.filter((row) => row.code == null).map((row) => row.id),
    expectedIds: emptyRequired
      ? []
      : rows
          .filter(
            (row) =>
              row.code != null &&
              exact.every((bound) =>
                inRange(
                  row.code!,
                  bound.value!,
                  bound.reversed
                    ? tightnessMirror[bound.operation]
                    : bound.operation,
                ),
              ),
          )
          .map((row) => row.id)
          .sort(),
  }
}
function tightnessExpression(h: TightnessInput): BasicExpression<boolean> {
  const field = new PropRef(['v'])
  const builders = { gt, gte, lt, lte }
  const comparisons = h.bounds.map((bound) =>
    bound.reversed
      ? builders[bound.operation](new Value(bound.value), field)
      : builders[bound.operation](field, new Value(bound.value)),
  )
  return comparisons.length === 1
    ? comparisons[0]!
    : new Func('and', comparisons)
}
async function driveTightness(
  plan: TightnessPlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { history: h } = plan
  const source = createCollection(
    mockSyncCollectionOptions<{ id: string; v: number | null | undefined }>({
      id: `optimizer-tightness-${serial++}`,
      initialData: h.codes.map((v, i) => ({ id: `r${i}`, v })),
      getKey: (row) => row.id,
      autoIndex: 'off',
      defaultStringCollation: { stringSort: 'lexical' },
    }),
  )
  await withOracleCleanup(async () => {
    await source.stateWhenReady()
    source.createIndex((row) => row.v, {
      indexType: h.index === 'BasicIndex' ? BasicIndex : BTreeIndex,
      options: {
        compareOptions: {
          stringSort: 'lexical',
          direction: h.direction,
          nulls: h.nulls,
        },
      },
    })
    const result = optimizeExpressionWithIndexes(tightnessExpression(h), source)
    observe('candidates', {
      canOptimize: result.canOptimize,
      ids:
        result.matchingKeys instanceof Set
          ? [...result.matchingKeys].map(String).sort()
          : undefined,
    })
    for (const feature of tightnessFeatures(h)) observe('reach', feature)
    if (result.canOptimize) observe('reach', tightnessServed(h.index))
    observe('completed', true)
  }, [() => source.cleanup()])
}
function checkTightness(
  plan: TightnessPlan,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof tightnessModel>,
): Verdict {
  const fail = (checkpoint: string, difference: string): Verdict => ({
    kind: 'violation',
    law: compoundTightnessLaw(checkpoint),
    checkpoint,
    difference,
  })
  const observed = trace.find((o) => o.checkpoint === 'candidates')
  if (!observed) return fail('candidates', 'Missing candidate observation')
  const { canOptimize, ids } = observed.value as {
    canOptimize: boolean
    ids?: Array<string>
  }
  if (!canOptimize || ids === undefined)
    return fail(
      'candidates',
      'Compound range was refused by a full-capability reader',
    )
  if (expected.emptyRequired && ids.length)
    return fail(
      'candidates',
      `candidates must be empty for a nullish range operand: ${ids.join(', ')}`,
    )
  const nullish = new Set(expected.nullishIds)
  const actual = ids.filter((id) => !nullish.has(id))
  const wider = actual.filter((id) => !expected.expectedIds.includes(id))
  if (wider.length)
    return fail(
      'candidates',
      `candidates wider than the exact interval: ${wider.join(', ')}`,
    )
  const narrower = expected.expectedIds.filter((id) => !actual.includes(id))
  if (narrower.length)
    return fail(
      'candidates',
      `candidates narrower than the exact interval: ${narrower.join(', ')}`,
    )
  for (const feature of [
    ...expected.features,
    tightnessServed(plan.history.index),
  ])
    if (!trace.some((o) => o.checkpoint === 'reach' && o.value === feature))
      return fail('receiving reach', `Missing ${feature}`)
  if (!trace.some((o) => o.checkpoint === 'completed' && o.value === true))
    return fail('completed', 'Missing completion marker')
  return { kind: 'pass' }
}
const tightnessFixed: Record<
  TightnessFeature,
  ReadonlyArray<TightnessBound>
> = {
  'single range operand': [{ operation: 'gt', value: 1, reversed: false }],
  'single nullish operand': [{ operation: 'gt', value: null, reversed: false }],
  'same-side equal bounds': [
    // The exclusive bound follows the inclusive one, so the equal-bound
    // branch (not the first-bound branch) decides the interval.
    { operation: 'gte', value: 1, reversed: false },
    { operation: 'gt', value: 1, reversed: false },
    { operation: 'lt', value: 3, reversed: false },
  ],
  'exclusive after inclusive equal bound': [
    { operation: 'gt', value: 1, reversed: false },
    { operation: 'gte', value: 1, reversed: false },
    { operation: 'lt', value: 3, reversed: false },
  ],
  'looser later bound': [
    { operation: 'gt', value: 1, reversed: false },
    { operation: 'gte', value: -1, reversed: false },
    { operation: 'lt', value: 3, reversed: false },
  ],
  'duplicate exclusive bound': [
    { operation: 'gt', value: -1, reversed: false },
    { operation: 'lt', value: 3, reversed: false },
    { operation: 'lt', value: 3, reversed: false },
  ],
  'opposite equal bounds': [
    { operation: 'gte', value: 2, reversed: false },
    { operation: 'lte', value: 2, reversed: false },
  ],
  'crossed bounds': [
    { operation: 'gt', value: 3, reversed: false },
    { operation: 'lt', value: 1, reversed: false },
  ],
  'nullish operand': [
    { operation: 'gt', value: -1, reversed: false },
    { operation: 'lt', value: null, reversed: false },
  ],
  'reversed operand': [
    { operation: 'lt', value: -1, reversed: true },
    { operation: 'lte', value: 2, reversed: false },
  ],
  'nullish row': [
    { operation: 'gt', value: -1, reversed: false },
    { operation: 'lte', value: 2, reversed: false },
  ],
  'four bounds': [
    { operation: 'gt', value: -2, reversed: false },
    { operation: 'lte', value: 2, reversed: false },
    { operation: 'gte', value: -1, reversed: false },
    { operation: 'lt', value: 3, reversed: false },
  ],
}
const tightnessFixedCodes = [-2, -1, 0, 1, 2, 3, null, undefined]
const tightnessConstructions = (['BasicIndex', 'BTreeIndex'] as const).flatMap(
  (index) =>
    tightnessFeatureNames.map((feature) => ({
      name: `${feature}, ${index}`,
      enters: [tightnessServed(index), feature],
      build: (drawn: TightnessInput): TightnessInput => ({
        ...drawn,
        index,
        bounds: tightnessFixed[feature],
        codes: tightnessFixedCodes,
      }),
    })),
)
function registerCompoundRangeTightnessHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  const served = ['BasicIndex', 'BTreeIndex'].map((index) =>
    tightnessServed(index as TightnessInput['index']),
  )
  oracleProperty({
    id: 'where-predicate.optimizer-compound-range-tightness',
    law: {
      statement:
        'For a conjunction of two to four range comparisons with exact numeric values on one field, served by one index through the compound path, the non-nullish candidate keys are exactly the keys whose values satisfy every exact bound. Nullish operands contribute no bound; the complete WHERE predicate still decides membership.',
      authority:
        'AGENTS.md "Algorithm Efficiency" (a bounded range reads only its interval); maintainer-delegated decision, 2026-12-09 (Kyle Mathews / KyleAMathews); the existing candidate-superset law of this owner.',
      limits:
        'Native-comparator Basic/BTree readers with full capability, integer codes in [-4, 4] with null and undefined rows, two to four gt/gte/lt/lte bounds with integer or null literals, mirrored operands, physical asc/desc with nulls first or last, and no source update. Dates, NaN, strings with collation, mixed types, restricted readers, other operators and Work quotas are outside this law.',
    },
    owns: options.owns,
    histories: {
      arbitrary: tightnessArbitrary,
      runs: 20,
      fixedSeeds: [20261209],
      states: [...served, ...tightnessFeatureNames],
      constructed: tightnessConstructions,
    },
    resolve: (history: TightnessInput): TightnessPlan => ({ history }),
    model: tightnessModel,
    driver: driveTightness,
    check: checkTightness,
    calibrations: [
      ...tightnessConstructions.map((construction) => {
        const feature = construction.enters[1]!
        return {
          name: `${construction.name} rejects missing feature reach`,
          history: { constructed: construction.name },
          law: compoundTightnessLaw('receiving reach'),
          difference: `Missing ${feature}`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (o) => !(o.checkpoint === 'reach' && o.value === feature),
            ),
        }
      }),
      {
        name: 'rejects a candidate outside a crossed interval',
        history: { constructed: `crossed bounds, BTreeIndex` },
        law: compoundTightnessLaw('candidates'),
        difference: 'wider than the exact interval',
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((o) =>
            o.checkpoint === 'candidates'
              ? {
                  ...o,
                  value: {
                    canOptimize: true,
                    ids: [
                      ...(o.value as { ids: Array<string> }).ids,
                      'r0',
                    ].sort(),
                  },
                }
              : o,
          ),
      },
      {
        name: 'rejects a missing candidate in an equal-bound interval',
        history: { constructed: `opposite equal bounds, BasicIndex` },
        law: compoundTightnessLaw('candidates'),
        difference: 'narrower than the exact interval',
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((o) =>
            o.checkpoint === 'candidates'
              ? {
                  ...o,
                  value: {
                    canOptimize: true,
                    ids: (o.value as { ids: Array<string> }).ids.slice(1),
                  },
                }
              : o,
          ),
      },
    ],
  })
}
