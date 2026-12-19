/**
 * The exported optimizer returns sound IN candidates or conservatively refuses
 * a supported read. A lookup must belong to the resolved reader's advertised
 * operations when delegated. This companion exercises those existing result
 * and capability laws at the exported helper's return boundary.
 *
 * ```ts
 * optimizeExpressionWithIndexes(inArray(field, list), source) // → sound candidates or conservative refusal
 * ```
 *
 * A numeric list accessor can remove EQ support after reader selection while
 * returning the same authored number. Every supports answer remains truthful;
 * a later unsupported lookup is a public-call failure, not a driver crash.
 * The accessor never throws and never changes the list's values or source rows.
 *
 * Authority: OptimizationResult and the existing WHERE membership outcome
 * contract in where-membership-boundary-oracle.ts; IndexReader supports/lookup
 * and the existing advertised-operation law in where-optimizer-result-oracle.ts.
 * Value accepts JavaScript values and supportedOperations is a public Set.
 * These direct helper calls submit no LoadSubsetOptions request data.
 *
 * Primitive histories declare numeric values, initial operation masks, registry
 * order and one bounded accessor action. Only the production driver constructs
 * accessors and native subclasses. The model evaluates the authored numeric
 * membership, never capability answers or optimizer decisions. Refusal and
 * sound inexact candidates remain permitted; no chosen-plan quota is imposed.
 * A construction that misses selection, accessor or recheck reach fails a
 * separate receiving-instrument premise, even when earlier refusal is correct.
 * That absence supplies no product-defect or mutant-kill evidence.
 *
 * Limits: direct exported helper, finite numeric lists of one to four values,
 * BasicIndex subclasses, stable value-returning nonthrowing accessors and one
 * EQ-removal action. No provider, request-data mutation, arbitrary getter
 * behavior, ordering, subscription, range or Work claim follows.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import {
  createCollection,
  optimizeExpressionWithIndexes,
} from '../../src/index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { inArray } from '../../src/query/builder/functions.js'
import { PropRef, Value } from '../../src/query/ir.js'
import { oracleProperty } from '../oracle-config.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import { expectedEquality } from './where-predicate-publication-model-oracle.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { BasicExpression } from '../../src/query/ir.js'
import type { BasicIndexOptions } from '../../src/indexes/basic-index.js'
import type { IndexOperation } from '../../src/indexes/base-index.js'
import type { IndexConstructor } from '../../src/index.js'

type Mask = 'eq' | 'in' | 'both' | 'none'
type Registry =
  'restricted' | 'incapable then restricted' | 'restricted then native'
type History = {
  pivot: number
  length: number
  slot: number
  accessor: boolean
  removeEQ: boolean
  mask: Mask
  registry: Registry
}
const arbitrary: fc.Arbitrary<History> = fc.record({
  pivot: fc.integer({ min: -8, max: 8 }),
  length: fc.integer({ min: 1, max: 4 }),
  slot: fc.integer({ min: 0, max: 3 }),
  accessor: fc.boolean(),
  removeEQ: fc.boolean(),
  mask: fc.constantFrom(
    'eq' as const,
    'in' as const,
    'both' as const,
    'none' as const,
  ),
  registry: fc.constantFrom(
    'restricted' as const,
    'incapable then restricted' as const,
    'restricted then native' as const,
  ),
})
const constructions = [
  {
    name: 'EQ revoked during list classification',
    change: {
      accessor: true,
      removeEQ: true,
      mask: 'eq',
      registry: 'restricted',
    },
  },
  {
    name: 'inert accessor retains EQ',
    change: {
      accessor: true,
      removeEQ: false,
      mask: 'eq',
      registry: 'restricted',
    },
  },
  {
    name: 'ordinary data list retains EQ',
    change: {
      accessor: false,
      removeEQ: false,
      mask: 'eq',
      registry: 'restricted',
    },
  },
  {
    name: 'IN remains supported after EQ removal',
    change: {
      accessor: true,
      removeEQ: true,
      mask: 'both',
      registry: 'restricted',
    },
  },
  {
    name: 'incapable reader precedes mutable EQ reader',
    change: {
      accessor: true,
      removeEQ: true,
      mask: 'eq',
      registry: 'incapable then restricted',
    },
  },
  {
    name: 'native peer follows mutable EQ reader',
    change: {
      accessor: true,
      removeEQ: true,
      mask: 'eq',
      registry: 'restricted then native',
    },
  },
] satisfies Array<{ name: string; change: Partial<History> }>
type Row = { id: string; v: number }
// Construction metadata qualifies this instrument's actual receiving path. It
// predicts no chosen plan or product answer for ordinary generated histories.
const requiredStates = new WeakMap<History, ReadonlyArray<string>>()
type Plan = {
  history: History
  values: Array<number>
  rows: Array<Row>
  requiredReceivingStates: ReadonlyArray<string>
}
function resolve(history: History): Plan {
  const values = Array.from(
    { length: history.length },
    (_, ordinal) => history.pivot + ordinal,
  )
  const rows = [
    ...values,
    history.pivot - 1,
    history.pivot + history.length,
  ].map((v, ordinal) => ({ id: `r${ordinal}`, v }))
  return {
    history,
    values,
    rows,
    requiredReceivingStates: requiredStates.get(history) ?? [],
  }
}
// Equality comes from the shared WHERE model. The model never executes the
// accessor and does not read the actual operation mask or selected reader.
function model(plan: Plan): Array<string> {
  return plan.rows
    .filter((row) =>
      plan.values.some((value) => expectedEquality(row.v, value) === true),
    )
    .map(({ id }) => id)
    .sort()
}
type Event =
  | {
      kind: 'supports'
      role: string
      operation: IndexOperation
      supported: boolean
    }
  | {
      kind: 'lookup'
      role: string
      operation: IndexOperation
      supported: boolean
    }
  | { kind: 'accessor'; removedEQ: boolean }
type Outcome =
  | { kind: 'threw'; thrownType: string }
  | {
      kind: 'returned'
      canOptimize: unknown
      isExact: unknown
      matchingKeysIsSet: boolean
      ids: Array<string> | undefined
    }
let serial = 0
async function drive(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const source = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `where-mutable-capability-${serial++}`,
      getKey: (row) => row.id,
      initialData: plan.rows,
      autoIndex: 'off',
      defaultStringCollation: { stringSort: 'lexical' },
    }),
  )
  await withOracleCleanup(async () => {
    await source.stateWhenReady()
    const events: Array<Event> = []
    let reading = false
    // The passive supports override returns the native answer without changing
    // state. The literal accessor alone changes the public operation Set.
    const indexType = (mask: Mask, role: string) =>
      class CapabilityIndex extends BasicIndex<string> {
        constructor(
          id: number,
          expression: BasicExpression,
          name?: string,
          options?: BasicIndexOptions,
        ) {
          super(id, expression, name, options)
          this.supportedOperations.clear()
          if (mask === 'eq' || mask === 'both')
            this.supportedOperations.add('eq')
          if (mask === 'in' || mask === 'both')
            this.supportedOperations.add('in')
        }
        override supports(operation: IndexOperation): boolean {
          const supported = super.supports(operation)
          if (reading)
            events.push({ kind: 'supports', role, operation, supported })
          return supported
        }
        override lookup(
          operation: IndexOperation,
          value: unknown,
        ): Set<string> {
          const supported = this.supportedOperations.has(operation)
          events.push({ kind: 'lookup', role, operation, supported })
          if (!supported)
            throw new Error(`Unsupported custom index operation: ${operation}`)
          return super.lookup(operation, value)
        }
      }
    const add = (type: IndexConstructor<string>) =>
      source.createIndex((row) => row.v, {
        indexType: type,
        options: {
          compareOptions: {
            direction: 'asc',
            nulls: 'first',
            stringSort: 'lexical',
          },
        },
      })
    if (plan.history.registry === 'incapable then restricted')
      add(indexType('none', 'incapable'))
    const restricted = add(indexType(plan.history.mask, 'restricted'))
    if (plan.history.registry === 'restricted then native') add(BasicIndex)
    const values = [...plan.values]
    if (plan.history.accessor) {
      const ordinal = plan.history.slot % values.length
      Object.defineProperty(values, ordinal, {
        enumerable: true,
        configurable: true,
        get() {
          if (plan.history.removeEQ) restricted.supportedOperations.delete('eq')
          events.push({ kind: 'accessor', removedEQ: plan.history.removeEQ })
          return plan.values[ordinal]!
        },
      })
    }
    const expression = inArray(new PropRef(['v']), new Value(values))
    let result: ReturnType<typeof optimizeExpressionWithIndexes> | undefined
    let failure: Outcome | undefined
    reading = true
    // Catch only the public invocation. Observation, serialization and cleanup
    // failures remain driver errors and cannot become product-law evidence.
    try {
      result = optimizeExpressionWithIndexes(expression, source)
    } catch (error) {
      failure = { kind: 'threw', thrownType: typeof error }
    }
    reading = false
    const outcome: Outcome = failure ?? {
      kind: 'returned',
      canOptimize: result?.canOptimize,
      isExact: result?.isExact,
      matchingKeysIsSet: result?.matchingKeys instanceof Set,
      ids:
        result?.matchingKeys instanceof Set
          ? [...result.matchingKeys].map(String).sort()
          : undefined,
    }
    observe('exported optimizer outcome', outcome)
    observe('custom index boundary', events)
    const getter = events.findIndex((event) => event.kind === 'accessor')
    const admittedEQ = events
      .slice(0, getter)
      .some(
        (event) =>
          event.kind === 'supports' &&
          event.role === 'restricted' &&
          event.operation === 'eq' &&
          event.supported,
      )
    const removedEQ = events.some(
      (event) => event.kind === 'accessor' && event.removedEQ,
    )
    const refusedEQ = events
      .slice(getter + 1)
      .some(
        (event) =>
          event.kind === 'supports' &&
          event.role === 'restricted' &&
          event.operation === 'eq' &&
          !event.supported,
      )
    const used = (operation: IndexOperation) =>
      events.some(
        (event) =>
          event.kind === 'lookup' &&
          event.operation === operation &&
          event.supported,
      )
    if (admittedEQ && removedEQ && refusedEQ) {
      observe('reach', 'EQ revoked during list classification')
      if (
        events.some(
          (event) =>
            event.kind === 'supports' &&
            event.role === 'incapable' &&
            !event.supported,
        )
      )
        observe('reach', 'incapable reader precedes mutable EQ reader')
      if (plan.history.registry === 'restricted then native')
        observe('reach', 'native peer follows mutable EQ reader')
    }
    if (getter >= 0 && !removedEQ && used('eq'))
      observe('reach', 'inert accessor retains EQ')
    if (getter < 0 && used('eq'))
      observe('reach', 'ordinary data list retains EQ')
    if (removedEQ && used('in'))
      observe('reach', 'IN remains supported after EQ removal')
  }, [() => source.cleanup()])
}
function check(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
  expected: Array<string>,
): Verdict {
  const fail = (
    law: string,
    checkpoint: string,
    difference: string,
  ): Verdict => ({ kind: 'violation', law, checkpoint, difference })
  const observed = trace.find(
    (item) => item.checkpoint === 'exported optimizer outcome',
  )
  if (!observed)
    return fail(
      'WHERE membership outcome',
      'exported optimizer outcome',
      'Missing public receiving outcome',
    )
  const outcome = observed.value as Outcome
  if (outcome.kind === 'threw')
    return fail(
      'WHERE membership outcome',
      observed.checkpoint,
      `A supported predicate read threw captured value of type ${outcome.thrownType}`,
    )
  if (
    typeof outcome.canOptimize !== 'boolean' ||
    typeof outcome.isExact !== 'boolean' ||
    !outcome.matchingKeysIsSet
  )
    return fail(
      'WHERE membership outcome',
      observed.checkpoint,
      'The exported OptimizationResult omitted boolean metadata or matchingKeys Set',
    )
  if (
    outcome.canOptimize &&
    (!outcome.ids || expected.some((id) => !outcome.ids!.includes(id)))
  )
    return fail(
      'WHERE membership outcome',
      observed.checkpoint,
      'The candidate keys omit TRUE rows',
    )
  if (
    outcome.canOptimize &&
    outcome.isExact &&
    !isDeepStrictEqual(outcome.ids, expected)
  )
    return fail(
      'WHERE membership outcome',
      observed.checkpoint,
      'An exact result differs from independent WHERE membership',
    )
  const boundary = trace.find(
    (item) => item.checkpoint === 'custom index boundary',
  )
  if (!boundary)
    return fail(
      'IndexReader capability use',
      'custom index boundary',
      'Missing custom index receiving facts',
    )
  if (
    (boundary.value as Array<Event>).some(
      (event) => event.kind === 'lookup' && !event.supported,
    )
  )
    return fail(
      'IndexReader capability use',
      boundary.checkpoint,
      'Delegated an unsupported operation',
    )
  // Product judgments above permit correct earlier refusal. Missing the
  // construction's select/access/recheck path disqualifies this instrument's
  // claimed reach; it is not evidence that refusal breaks a product law.
  const entered = new Set(
    trace
      .filter((item) => item.checkpoint === 'reach')
      .map((item) => item.value),
  )
  const missing = plan.requiredReceivingStates.filter(
    (state) => !entered.has(state),
  )
  return missing.length
    ? fail(
        'constructed receiving premise',
        'custom index boundary',
        `Missing receiving states: ${missing.join('; ')}`,
      )
    : { kind: 'pass' }
}
export function registerWhereMutableCapabilityHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  oracleProperty({
    id: 'where-predicate.optimizer-mutable-capability',
    law: {
      statement:
        "Supported direct IN optimizer reads return boolean result metadata and sound candidates or conservative refusal; delegated lookups belong to the resolved reader's currently advertised operations.",
      authority:
        'Existing WHERE membership outcome and OptimizationResult law in where-membership-boundary-oracle.ts; existing IndexReader capability-use law in where-optimizer-result-oracle.ts, and public BaseIndex.supportedOperations/IndexReader.supports/lookup.',
      limits:
        'Direct helper only; bounded finite numeric lists and native BasicIndex subclasses with one nonthrowing value-stable accessor that may remove EQ. No general arbitrary-accessor no-throw law, LoadSubsetOptions mutation, provider, range, ordering or Work guarantee.',
    },
    owns: options.owns,
    histories: {
      arbitrary,
      runs: 100,
      fixedSeeds: [20261210],
      states: constructions.map(({ name }) => name),
      constructed: constructions.map(({ name, change }) => ({
        name,
        enters: [name],
        build: (base: History): History => {
          const history = { ...base, ...change }
          requiredStates.set(history, [name])
          return history
        },
      })),
    },
    resolve,
    model,
    driver: drive,
    check,
    calibrations: [
      ...constructions.map(({ name }) => ({
        name: `rejects missing receiving state: ${name}`,
        history: { constructed: name },
        law: 'constructed receiving premise',
        difference: `Missing receiving states: ${name}`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (item) => item.checkpoint !== 'reach' || item.value !== name,
          ),
      })),
      {
        name: 'rejects a captured supported-read failure',
        history: { constructed: constructions[0]!.name },
        law: 'WHERE membership outcome',
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((item) =>
            item.checkpoint === 'exported optimizer outcome'
              ? { ...item, value: { kind: 'threw', thrownType: 'object' } }
              : item,
          ),
      },
      {
        name: 'rejects an unsupported delegated EQ',
        history: { constructed: constructions[0]!.name },
        law: 'IndexReader capability use',
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((item) =>
            item.checkpoint === 'custom index boundary'
              ? {
                  ...item,
                  value: [
                    ...(item.value as Array<Event>),
                    {
                      kind: 'lookup',
                      role: 'restricted',
                      operation: 'eq',
                      supported: false,
                    },
                  ],
                }
              : item,
          ),
      },
    ],
  })
}
