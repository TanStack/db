/**
 * This module states the oracle for `inArray` membership at the WHERE
 * boundary, checked on the keys that snapshots, subscriptions and the exported
 * optimizer return, before and after a two-key swap. Its receiver in
 * `where-predicate-publication-oracle.property.test.ts` owns
 * `optimizeExpressionWithIndexes`, `optimizeIndexedComparison` and
 * `currentStateAsChanges`.
 *
 * ```ts
 * collection.currentStateAsChanges({ where: inArray(row.v, [1, 2]) })                       // → exactly the rows whose v is in the list
 * collection.currentStateAsChanges({ where: inArray(1, row.list), optimizedOnly: true })    // → exactly the TRUE rows, or undefined
 * collection.subscribeChanges(callback, { whereExpression: where, includeInitialState: true }) // → exactly the TRUE rows, also after a swap
 * inArray(null, row.list)                                                                    // → UNKNOWN: the row is not kept; a non-array list is FALSE
 * optimizeExpressionWithIndexes(where, collection)                                           // → boolean canOptimize and isExact; when canOptimize, keys holding every TRUE row, exactly them when isExact
 * ```
 *
 * IN keeps exactly TRUE rows whether its list is constant or row supplied.
 * A nullish needle is UNKNOWN; a non-array list is FALSE. List membership
 * uses the existing WHERE owner's independent equality, including reference
 * identity for array-valued needles. Operand reversal changes this meaning:
 * `inArray(needle, row.v)` is not `inArray(row.v, needle)`.
 *
 * Authority: public inArray accepts expressions on both sides; the IN
 * evaluator contract specifies these results. The exported optimizer's
 * OptimizationResult promises boolean metadata and a candidate superset,
 * with equality when isExact is true. Conservative refusal and false
 * exactness remain legal. No maximality or new work bound is imposed.
 *
 * The primary WHERE equality model computes every expected key set. This
 * companion reaches the exported optimization helper, both public snapshot
 * modes, and initial/changed subscription ledgers. Public throws are recorded
 * as outcomes and rejected by the same membership check, rather than credited
 * as driver crashes. Setup and cleanup failures remain driver errors.
 *
 * Limits: finite numeric/nullish needles, one array-reference needle, bounded
 * row lists and non-array values, BasicIndex and stable operation-restricted
 * subclasses, and one two-key swap. No provider, ordering, live-query,
 * descriptor, keyed-read or maximal optimization claim.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { inArray } from '../../src/query/builder/functions.js'
import { PropRef, Value } from '../../src/query/ir.js'
import { optimizeExpressionWithIndexes } from '../../src/index.js'
import { oracleProperty } from '../oracle-config.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import { expectedEquality } from './where-predicate-publication-model-oracle.js'
import { recordVisibleKeys } from './where-predicate-support.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { BasicExpression } from '../../src/query/ir.js'
import type { BasicIndexOptions } from '../../src/indexes/basic-index.js'
import type { IndexOperation } from '../../src/indexes/base-index.js'

const receivers = [
  'optimizer',
  'direct snapshot',
  'optimized snapshot',
  'subscriber',
] as const
type Receiver = (typeof receivers)[number]
const forms = [
  'field in list',
  'literal in field',
  'array literal in field',
  'field in non-array',
  'field in field',
] as const
type Form = (typeof forms)[number]
const registries = [
  'none',
  'native',
  'range only',
  'eq only',
  'in only',
  'range then eq',
  'range then in',
] as const
type Registry = (typeof registries)[number]
const nonArrays = ['null', 'undefined', 'number', 'string', 'boolean'] as const
type NonArray = (typeof nonArrays)[number]
type Route = { form: Form; registry: Registry; nonArray: NonArray }
const listModes = ['empty', 'values', 'nullish'] as const
type ListMode = (typeof listModes)[number]
type History = Route & {
  first: Receiver
  needle: number
  extra: Array<number | null>
  listMode: ListMode
}
const arbitrary: fc.Arbitrary<History> = fc.record({
  form: fc.constantFrom(...forms),
  registry: fc.constantFrom(...registries),
  nonArray: fc.constantFrom(...nonArrays),
  first: fc.constantFrom(...receivers),
  needle: fc.integer({ min: -20, max: 20 }),
  extra: fc.array(
    fc.oneof(fc.integer({ min: -30, max: 30 }), fc.constant(null)),
    { maxLength: 6 },
  ),
  listMode: fc.constantFrom(...listModes),
})
// Capability matters to constant-list lookup. Other shapes require semantic
// refusal or a correct candidate result, irrespective of physical indexes.
const routes: Array<Route> = [
  ...registries.map((registry): Route => ({
    form: 'field in list',
    registry,
    nonArray: 'number',
  })),
  { form: 'literal in field', registry: 'native', nonArray: 'number' },
  { form: 'literal in field', registry: 'range only', nonArray: 'number' },
  { form: 'array literal in field', registry: 'native', nonArray: 'number' },
  ...nonArrays.map((nonArray): Route => ({
    form: 'field in non-array',
    registry: 'native',
    nonArray,
  })),
  { form: 'field in field', registry: 'native', nonArray: 'number' },
]
const legalArbitrary = arbitrary.filter((h) =>
  routes.some(
    (route) =>
      h.form === route.form &&
      h.registry === route.registry &&
      (h.form !== 'field in non-array' || h.nonArray === route.nonArray),
  ),
)
const routeName = (h: Route) =>
  `${h.form}, ${h.registry}${h.form === 'field in non-array' ? `, ${h.nonArray}` : ''}`
const state = (h: Route, receiver: Receiver) =>
  `${routeName(h)} through ${receiver}`
const listModeState = (registry: Registry, mode: ListMode) =>
  `constant ${mode} list with ${registry} registry`
// The four existing first-receiver builders also force all three list modes
// for each constant-list registry. No unrelated shape product is added.
const constructions = routes.flatMap((route) =>
  receivers.map((first, ordinal) => ({
    name: `${routeName(route)}, ${first} first`,
    enters: [
      ...receivers.map((receiver) => state(route, receiver)),
      ...(route.form === 'field in list'
        ? [
            listModeState(
              route.registry,
              listModes[ordinal % listModes.length]!,
            ),
          ]
        : []),
    ],
    build: (drawn: History): History => ({
      ...drawn,
      ...route,
      first,
      extra: [...drawn.extra],
      listMode:
        route.form === 'field in list'
          ? listModes[ordinal % listModes.length]!
          : drawn.listMode,
    }),
  })),
)
type Row = { id: string; v: unknown; needle: unknown }
type Plan = {
  history: History
  rows: Array<Row>
  after: Array<Row>
  literal: unknown
  list: unknown
}
function resolve(history: History): Plan {
  const n = history.needle,
    other = n + 100
  const literal = history.form === 'array literal in field' ? [n] : n
  const list =
    history.form === 'field in non-array'
      ? { null: null, undefined, number: n, string: String(n), boolean: true }[
          history.nonArray
        ]
      : history.listMode === 'empty'
        ? []
        : [n, ...(history.listMode === 'nullish' ? [null, undefined] : [])]
  const values: Array<unknown> =
    history.form === 'array literal in field'
      ? // r1 is structurally different so the swap is a real source update.
        // r2 separately rejects a structurally equal, distinct needle reference.
        [[literal], [[other]], [[n]], literal, [], null, undefined]
      : history.form === 'literal in field' || history.form === 'field in field'
        ? [[n], [other], [], null, undefined, n, String(n), { 0: n, length: 1 }]
        : [n, other, null, undefined, Number.NaN, ...history.extra]
  const rows = values.map((v, i) => ({ id: `r${i}`, v, needle: n }))
  const after = rows.map((row, i) => ({
    ...row,
    v: i === 0 ? rows[1]!.v : i === 1 ? rows[0]!.v : row.v,
  }))
  return { history, rows, after, literal, list }
}
// This is the IN lifting of the existing independent WHERE equality rule.
// It does not inspect optimizer support, normalization, buckets or production.
function matches(plan: Plan, row: Row): boolean {
  const form = plan.history.form
  const needle =
    form === 'literal in field' || form === 'array literal in field'
      ? plan.literal
      : form === 'field in field'
        ? row.needle
        : row.v
  const list =
    form === 'literal in field' ||
    form === 'array literal in field' ||
    form === 'field in field'
      ? row.v
      : plan.list
  return (
    needle != null &&
    Array.isArray(list) &&
    list.some((item) => expectedEquality(needle, item) === true)
  )
}
const model = (plan: Plan) =>
  Object.fromEntries(
    (
      [
        ['initial', plan.rows],
        ['after swap', plan.after],
      ] as const
    ).map(([cut, rows]) => [
      cut,
      rows
        .filter((row) => matches(plan, row))
        .map(({ id }) => id)
        .sort(),
    ]),
  )
function expression(plan: Plan): BasicExpression<boolean> {
  switch (plan.history.form) {
    case 'literal in field':
    case 'array literal in field':
      return inArray(new Value(plan.literal), new PropRef(['v']))
    case 'field in field':
      return inArray(new PropRef(['needle']), new PropRef(['v']))
    default:
      return inArray(new PropRef(['v']), new Value(plan.list))
  }
}
function capabilityIndex(operations: ReadonlyArray<IndexOperation>) {
  return class MembershipCapabilityIndex extends BasicIndex<string> {
    constructor(
      id: number,
      expression: BasicExpression,
      name?: string,
      options?: BasicIndexOptions,
    ) {
      super(id, expression, name, options)
      this.supportedOperations.clear()
      for (const operation of operations)
        this.supportedOperations.add(operation)
    }
    override lookup(operation: IndexOperation, value: unknown): Set<string> {
      if (!this.supports(operation))
        throw new Error(`Unsupported custom index operation: ${operation}`)
      return super.lookup(operation, value)
    }
  }
}
const RangeOnly = capabilityIndex(['gt', 'gte', 'lt', 'lte'])
const EqOnly = capabilityIndex(['eq'])
const InOnly = capabilityIndex(['in'])
type Outcome =
  | {
      kind: 'returned'
      ids: Array<string> | undefined
      canOptimize?: unknown
      isExact?: unknown
      matchingKeysIsSet?: boolean
    }
  | { kind: 'threw'; failure: number; diagnostic: string }
type Read = {
  cut: 'initial' | 'after swap'
  receiver: Receiver
  outcome: Outcome
}
type CatcherFault = { receiver: Receiver; value: unknown }
// Raw thrown values can have throwing coercion/getters. Retain their exact
// identity outside the serializable trace and never inspect their properties.
const thrownValues = new WeakMap<Plan, Array<unknown>>()
let serial = 0
async function drive(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
  fault?: CatcherFault,
) {
  const source = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `where-membership-boundary-${serial++}`,
      getKey: (row) => row.id,
      initialData: plan.rows,
      autoIndex: 'off',
      defaultStringCollation: { stringSort: 'lexical' },
    }),
  )
  const subscriptions: Array<{ unsubscribe: () => void }> = []
  const visible = new Set<string | number>()
  const where = expression(plan)
  const failures: Array<unknown> = []
  thrownValues.set(plan, failures)
  let faultConsumed = false
  // Catch only the invoked public operation. Recording and model failures
  // remain distinct from production exceptions at this receiving boundary.
  const invoke = <T>(
    run: () => T,
    receiver?: Receiver,
  ): { returned: T } | { threw: Outcome } => {
    try {
      // Calibration injects the failure inside the same invocation catcher.
      if (fault && !faultConsumed && fault.receiver === receiver) {
        faultConsumed = true
        throw fault.value
      }
      return { returned: run() }
    } catch (error) {
      const failure = failures.push(error) - 1
      if (faultConsumed && failures.length === 1)
        observe('public catcher fidelity', {
          retainedOriginal: thrownValues.get(plan)?.[failure] === fault?.value,
        })
      return {
        threw: {
          kind: 'threw',
          failure,
          diagnostic: `captured value of type ${typeof error}`,
        },
      }
    }
  }
  await withOracleCleanup(async () => {
    await source.stateWhenReady()
    const add = (
      indexType:
        typeof BasicIndex | typeof RangeOnly | typeof EqOnly | typeof InOnly,
    ) =>
      source.createIndex((row) => row.v, {
        indexType,
        options: {
          compareOptions: {
            direction: 'asc',
            nulls: 'first',
            stringSort: 'lexical',
          },
        },
      })
    const registry = plan.history.registry
    if (registry === 'range only' || registry.startsWith('range then'))
      add(RangeOnly)
    if (registry === 'native') add(BasicIndex)
    if (registry === 'eq only' || registry === 'range then eq') add(EqOnly)
    if (registry === 'in only' || registry === 'range then in') add(InOnly)
    const read = (cut: Read['cut']) => {
      for (const receiver of [
        plan.history.first,
        ...receivers.filter((r) => r !== plan.history.first),
      ]) {
        let outcome: Outcome
        if (receiver === 'optimizer') {
          const result = invoke(
            () => optimizeExpressionWithIndexes(where, source),
            receiver,
          )
          const returned =
            'returned' in result
              ? (result.returned as
                  | Partial<ReturnType<typeof optimizeExpressionWithIndexes>>
                  | null
                  | undefined)
              : undefined
          outcome =
            'threw' in result
              ? result.threw
              : {
                  kind: 'returned',
                  canOptimize: returned?.canOptimize,
                  isExact: returned?.isExact,
                  matchingKeysIsSet: returned?.matchingKeys instanceof Set,
                  ids:
                    returned?.matchingKeys instanceof Set
                      ? [...returned.matchingKeys].map(String).sort()
                      : undefined,
                }
        } else if (receiver === 'subscriber') {
          const result = invoke(() => {
            if (cut === 'initial')
              subscriptions.push(
                source.subscribeChanges(recordVisibleKeys(visible), {
                  whereExpression: where,
                  includeInitialState: true,
                }),
              )
            return [...visible].map(String).sort()
          }, receiver)
          outcome =
            'threw' in result
              ? result.threw
              : { kind: 'returned', ids: result.returned }
        } else {
          const result = invoke(
            () =>
              source.currentStateAsChanges({
                where,
                optimizedOnly: receiver === 'optimized snapshot',
              }),
            receiver,
          )
          outcome =
            'threw' in result
              ? result.threw
              : {
                  kind: 'returned',
                  ids: result.returned?.map(({ key }) => String(key)).sort(),
                }
        }
        observe('public membership outcome', {
          cut,
          receiver,
          outcome,
        } satisfies Read)
        if (cut === 'initial' && outcome.kind === 'returned')
          observe('reach', state(plan.history, receiver))
      }
    }
    read('initial')
    // Measure the submitted public IR and real installed nullish rows, not a
    // generated history label. These premises distinguish nullish candidates.
    const actualList =
      where.type === 'func' && where.args[1]?.type === 'val'
        ? where.args[1].value
        : undefined
    if (
      plan.history.form === 'field in list' &&
      Array.isArray(actualList) &&
      source.has('r2') &&
      source.get('r2')?.v === null &&
      source.has('r3') &&
      source.get('r3')?.v === undefined
    ) {
      const actualMode: ListMode =
        actualList.length === 0
          ? 'empty'
          : actualList.some((item) => item == null)
            ? 'nullish'
            : 'values'
      observe('reach', listModeState(plan.history.registry, actualMode))
    }
    const changed = invoke(() => {
      source.utils.begin()
      for (const row of plan.after.slice(0, 2))
        source.utils.write({ type: 'update', value: row })
      source.utils.commit()
    })
    observe(
      'source swap outcome',
      'threw' in changed ? changed.threw : { kind: 'returned' },
    )
    if ('returned' in changed) read('after swap')
    observe('completed', true)
  }, [
    () => {
      for (const subscription of subscriptions) subscription.unsubscribe()
    },
    () => source.cleanup(),
  ])
}
function check(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  const fail = (checkpoint: string, difference: string): Verdict => ({
    kind: 'violation',
    law: 'WHERE membership outcome',
    checkpoint,
    difference,
  })
  for (const observation of trace) {
    if (observation.checkpoint === 'public catcher fidelity') {
      if (
        !(observation.value as { retainedOriginal: boolean }).retainedOriginal
      )
        return {
          kind: 'violation',
          law: 'public failure recording',
          checkpoint: observation.checkpoint,
          difference: 'The invocation catcher lost the original thrown value',
        }
      continue
    }
    if (observation.checkpoint === 'source swap outcome') {
      if ((observation.value as Outcome).kind !== 'returned')
        return fail(
          observation.checkpoint,
          'A legal source swap threw a captured value',
        )
      continue
    }
    if (observation.checkpoint !== 'public membership outcome') continue
    const { cut, receiver, outcome } = observation.value as Read
    const checkpoint = `${cut} ${receiver}`
    if (outcome.kind === 'threw')
      return fail(
        checkpoint,
        `A legal predicate read threw captured value (${outcome.diagnostic})`,
      )
    const wanted = expected[cut]!
    if (receiver === 'optimizer') {
      if (
        typeof outcome.canOptimize !== 'boolean' ||
        typeof outcome.isExact !== 'boolean'
      )
        return fail(
          checkpoint,
          'The exported OptimizationResult omitted boolean metadata',
        )
      if (outcome.matchingKeysIsSet !== true)
        return fail(
          checkpoint,
          'The exported OptimizationResult must always return matchingKeys as a Set',
        )
      if (!outcome.canOptimize) continue
      if (
        outcome.ids === undefined ||
        wanted.some((id) => !outcome.ids!.includes(id))
      )
        return fail(
          checkpoint,
          `The candidate keys omit TRUE rows ${JSON.stringify(wanted)}`,
        )
      if (!outcome.isExact) continue
    } else if (receiver === 'optimized snapshot' && outcome.ids === undefined)
      continue
    if (!isDeepStrictEqual(outcome.ids, wanted))
      return fail(
        checkpoint,
        `Expected ${JSON.stringify(wanted)}; observed ${JSON.stringify(outcome.ids)}`,
      )
  }
  for (const cut of ['initial', 'after swap'] as const)
    for (const receiver of receivers)
      if (
        !trace.some(
          (o) =>
            o.checkpoint === 'public membership outcome' &&
            (o.value as Read).cut === cut &&
            (o.value as Read).receiver === receiver,
        )
      )
        return fail(`${cut} ${receiver}`, 'Missing public receiving outcome')
  if (!trace.some((o) => o.checkpoint === 'completed' && o.value === true))
    return fail('completed', 'Missing completion marker')
  const reached = new Set(
    trace.filter((o) => o.checkpoint === 'reach').map((o) => o.value),
  )
  const required = [
    ...receivers.map((receiver) => state(plan.history, receiver)),
    ...(plan.history.form === 'field in list'
      ? [listModeState(plan.history.registry, plan.history.listMode)]
      : []),
  ]
  const missing = required.filter((s) => !reached.has(s))
  return missing.length
    ? fail('receiving reach', `Missing ${missing.join('; ')}`)
    : { kind: 'pass' }
}
export function registerWhereMembershipBoundaryHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  oracleProperty({
    id: 'where-predicate.membership-boundary',
    law: {
      statement:
        'Legal IN predicates return the independent WHERE membership; the public optimizer returns boolean metadata and sound candidate keys, permitting conservative refusal or inexactness.',
      authority:
        'inArray expression operands; compiler/in-evaluator-oracle.property.test.ts IN contract; the primary WHERE expectedEquality model; exported OptimizationResult contract in utils/index-optimization.ts.',
      limits:
        'Bounded numeric/nullish membership, array reference identity, BasicIndex/capability subclasses, direct helper/snapshots/subscriptions and one swap; no maximality, new Work bound or external provider claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary: legalArbitrary,
      runs: 25,
      fixedSeeds: [20261203],
      constructed: constructions,
      states: [
        ...new Set(
          routes.flatMap((route) =>
            receivers.map((receiver) => state(route, receiver)),
          ),
        ),
        ...registries.flatMap((registry) =>
          listModes.map((mode) => listModeState(registry, mode)),
        ),
      ],
    },
    resolve,
    model,
    driver: drive,
    check,
    calibrations: [
      ...constructions.flatMap((construction) => [
        ...receivers.map((receiver) => ({
          name: `${construction.name} rejects a thrown ${receiver} outcome`,
          history: { constructed: construction.name },
          law: 'WHERE membership outcome',
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((o) =>
              o.checkpoint === 'public membership outcome' &&
              (o.value as Read).cut === 'initial' &&
              (o.value as Read).receiver === receiver
                ? {
                    ...o,
                    value: {
                      ...(o.value as Read),
                      outcome: {
                        kind: 'threw',
                        failure: -1,
                        diagnostic: 'injected public failure',
                      },
                    },
                  }
                : o,
            ),
        })),
        ...receivers.map((receiver) => ({
          name: `${construction.name} rejects missing ${receiver} reach`,
          history: { constructed: construction.name },
          law: 'WHERE membership outcome',
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (o) =>
                o.checkpoint !== 'reach' ||
                o.value !== construction.enters[receivers.indexOf(receiver)],
            ),
        })),
        ...construction.enters.slice(receivers.length).map((inputState) => ({
          name: `${construction.name} rejects missing ${inputState}`,
          history: { constructed: construction.name },
          law: 'WHERE membership outcome',
          difference: `Missing ${inputState}`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (o) => o.checkpoint !== 'reach' || o.value !== inputState,
            ),
        })),
        {
          name: `${construction.name} rejects incorrect snapshot membership`,
          history: { constructed: construction.name },
          law: 'WHERE membership outcome',
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((o) =>
              o.checkpoint === 'public membership outcome' &&
              (o.value as Read).cut === 'initial' &&
              (o.value as Read).receiver === 'direct snapshot'
                ? {
                    ...o,
                    value: {
                      ...(o.value as Read),
                      outcome: { kind: 'returned', ids: ['not a source key'] },
                    },
                  }
                : o,
            ),
        },
        {
          name: `${construction.name} rejects an unsound exact optimizer result`,
          history: { constructed: construction.name },
          law: 'WHERE membership outcome',
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((o) =>
              o.checkpoint === 'public membership outcome' &&
              (o.value as Read).cut === 'initial' &&
              (o.value as Read).receiver === 'optimizer'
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
        {
          name: `${construction.name} rejects a refusal without matchingKeys Set`,
          history: { constructed: construction.name },
          law: 'WHERE membership outcome',
          difference: 'must always return matchingKeys as a Set',
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((o) =>
              o.checkpoint === 'public membership outcome' &&
              (o.value as Read).cut === 'initial' &&
              (o.value as Read).receiver === 'optimizer'
                ? {
                    ...o,
                    value: {
                      ...(o.value as Read),
                      outcome: {
                        kind: 'returned',
                        canOptimize: false,
                        isExact: false,
                        matchingKeysIsSet: false,
                        ids: undefined,
                      },
                    },
                  }
                : o,
            ),
        },
        {
          name: `${construction.name} rejects missing exactness metadata`,
          history: { constructed: construction.name },
          law: 'WHERE membership outcome',
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((o) =>
              o.checkpoint === 'public membership outcome' &&
              (o.value as Read).receiver === 'optimizer' &&
              (o.value as Read).outcome.kind === 'returned'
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
      ]),
      // These bounded controls use the driver's real invocation catcher,
      // rather than formatting a fabricated thrown observation. Diagnostics
      // must not coerce either of these legal JavaScript thrown values.
      ...receivers.flatMap((receiver) =>
        [
          {
            name: 'null-prototype value',
            make: () => Object.create(null) as object,
          },
          {
            name: 'value with throwing coercion',
            make: () => ({
              [Symbol.toPrimitive]() {
                throw new Error('Coercion must not run')
              },
              toString() {
                throw new Error('Coercion must not run')
              },
            }),
          },
        ].map((thrown) => ({
          name: `${receiver} records a ${thrown.name} through the invocation catcher`,
          history: { constructed: constructions[0]!.name },
          law: 'WHERE membership outcome',
          difference: 'A legal predicate read threw captured value',
          driver: (
            plan: Plan,
            observe: (checkpoint: string, value: unknown) => void,
          ) => drive(plan, observe, { receiver, value: thrown.make() }),
        })),
      ),
    ],
  })
}
