/**
 * This oracle owns the top-K window's selection of signed, typed-key support,
 * checked on the indexed rows and the selected size after each graph run,
 * window move and native call. It owns `src/operators/topKState.ts`,
 * `src/operators/topKWithFractionalIndex.ts`, the grouped and orderBy
 * fractional-index operators, `createOrderedWindow` and `normalizeWindowCount`.
 *
 * ```ts
 * input.pipe(topKWithFractionalIndex(comparator, { offset, limit })) // → after graph.run(), one unit [key, [row, index]] per positive-support key in the window
 * windowFn({ offset: 1, limit: 2 })                  // → the rows of the moved window; a row supported throughout keeps its index
 * getSize()                                          // → the number of selected rows
 * topKWithFractionalIndex(comparator, { limit: 2.5 }) // → a window of 3 rows: counts round to bigint, ties away from zero
 * operator.processElement(key, row, 1, result)       // → result holds its selected-row changes when it returns
 *                                                    // → throws before changing support, rows or result, when called from its own comparator
 * ```
 *
 * A top-K window selects support from a signed, typed-key relation.
 *
 * The top-K operator APIs and existing window tests establish selection of
 * present relation rows in key order within an offset/limit window.
 * Fractional-index top-K emits one indexed row for positive support. The
 * model below integrates signed input weights by typed key and selects from a
 * fixed, independently ordered key domain. `TopKRelation` only
 * checks accumulated signed fractional-index output; its companion tests
 * calibrate that checker without exercising production.
 *
 * The original grammar covers five finite scalar keys, one fixed payload per key,
 * support 0..3, and offset/limit 0..6. The numeric-window grammar also reaches
 * safe-integer offsets and widths near Number.MAX_SAFE_INTEGER. Every input turn and window move has
 * a graph-run checkpoint for output rows and reported window size.
 * The fixed 0/1/2 support crossing and boundary history distinguish presence
 * from raw multiplicity and inclusive from displaced window cuts. Row replacements
 * and negative net support remain outside that original grammar; the conditional
 * native-command receiver below covers bounded direct replacements and signed
 * retirements. Downstream lazy acquisition remains outside this owner. The numeric-window grammar does observe the empty output message
 * that lets a downstream graph respond to changed requested demand.
 * The row-key tie rule is published in db-ivm's changelog for #957.
 * Equal-time Dates receive the established natural Date value order from
 * the shared comparison laws; their distinct objects do not break ties.
 * A same-reference opaque value needs no ordering conversion to establish
 * equality. The raw and grouped ordered receivers exercise these ties.
 * A default-comparator receiving dimension checks full-window membership
 * across mixed scalar, equal-time Date, boxed, nonfinite and nullish sort values,
 * including occupied bulk updates. It defines no mixed-value relative order.
 * Larger source histories also retire rows before two occupied admissions with
 * one single-key turn between them. Window reveals keep hidden surviving rows
 * under the same membership, size and fractional-index judgment.
 * All four properties also bound mutation work at instrumented source sites
 * against unmodified execution of the same history. This comparison promises
 * neither elapsed/JIT time nor complexity inside builtin calls. Getter access
 * schedules, comparator-call counts and moved-window delta counts are diagnostic.
 * Stable authored options must retain their meaning; implementations may vary
 * read count, read order and capture phase. Signed output may contain balanced
 * redundant changes when accumulated rows, multiplicity and indices agree.
 * Runtime speedups and shipped size are separate acceptance measurements.
 * Further five-slot receivers preserve nonfinite numeric keys, signed-zero key
 * identity and UTF-16 string order, including astral and lone-surrogate keys.
 * Each key is withdrawn and reinserted beside retained peers. A ranked raw
 * receiver places NaN before other rows, so a missed NaN match cannot silently
 * remove the last row instead. The original five-key histories remain intact.
 * Raw custom hooks receive each consolidated keyed change with four arguments.
 * The static per-turn receiver also checks the supplied native result before
 * graph publication. Grouped execution stays isolated from raw subclass and prototype hooks.
 * Prototype replacements are installed before or after construction, toggled
 * across generated input turns, and restored before another receiver runs.
 * A raw counts receiver also changes source support during a constant-true
 * prefix predicate while keeping finite offset/limit fixed. Its outer count
 * must be a nonnegative integer within that window's capacity. Callback effects
 * remain legal; this bound chooses neither a snapshot nor callback frequency.
 * Settled rows, sizes and surviving indices still use the signed source model.
 *
 * A comparator may move its registered window, but cannot recursively admit a
 * row through the same operator. That call throws before changing keyed support,
 * rows or the supplied result. Catching the refusal lets the outer operation
 * finish; later nonrecursive admission remains valid. This is not a promise of
 * recovery after an uncaught comparator failure.
 *
 * Decision TOPK-GLOBAL-HOOK-1 by Kyle Mathews (GitHub KyleAMathews), 2026-12-06:
 * global standard-library patches cannot establish supported reentry into
 * private storage. Authored callbacks, raw TopK hooks and instance-local input
 * arrays retain their existing promises. Targeted global numeric setters below
 * instrument actual caller-result reentry, which remains supported; they impose
 * no callback guarantee on private storage mutations.
 *
 * ```ts
 * operator.processElement(key, row, 1, result) // throws inside its comparator
 * move({ limit: 0 }) // remains supported inside that comparator
 * operator.processElement(key, row, 1, result) // applies after it returns
 * ```
 */
import { beforeEach, describe, expect } from 'vitest'
import fc from 'fast-check'
import { D2 } from '../../src/d2.js'
import { MultiSet } from '../../src/multiset.js'
import { output } from '../../src/operators/index.js'
import { normalizeWindowCount } from '../../src/normalize-window-count.js'
import { rethrowOracleFailure } from '../../../db/tests/oracle-assertion-adapter.js'
import {
  GroupedTopKWithFractionalIndexOperator,
  TopKWithFractionalIndexOperator,
  topKWithFractionalIndex,
} from '../../src/operators/topKWithFractionalIndex.js'
import { unaryOperator } from '../../src/unary-operator.js'
import { groupedTopKWithFractionalIndex } from '../../src/operators/groupedTopKWithFractionalIndex.js'
import { groupedOrderByWithFractionalIndex } from '../../src/operators/groupedOrderBy.js'
import { orderByWithFractionalIndex } from '../../src/operators/orderBy.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../../db/tests/oracle-property.js'
import { oracleCellId } from '../../../db/tests/oracle-config.js'
import {
  checkTopKComparisons,
  topKRecorder,
  topKReferences,
} from './topk-property-oracle.js'
import { TopKRelation } from './topk-relation-oracle.js'
import { createNativeSetup } from './topk-native-setup.js'
import {
  keys,
  orderedKeys,
  selectedWindowKeys,
  specialKeyDomains,
} from './topk-window-model-oracle.js'
// The existing graph-result receiver is shared with ordinary checker controls.
import {
  checkRunResult,
  detachState,
  driveRunResult,
  extractorNoPeerState,
  extractorRequirements,
  peerPairState,
  runResultModel,
  runResultRequirements,
  runResultState,
  selectedHookRows,
  smallCommandRequirements,
  smallFlushRequirements,
} from './topk-run-result-oracle.js'
import type {
  ConstructedHistory,
  Observation,
  Verdict,
} from '../../../db/tests/oracle-property.js'
import type { Key, RowTopKFactory, Window } from './topk-window-model-oracle.js'
import type { TopKWithFractionalIndexOptions } from '../../src/operators/topKWithFractionalIndex.js'
import type {
  HookCommand,
  HookDelta,
  HookHistory,
  ResultReentry,
  ResultRows,
  Row,
  RunResult,
} from './topk-run-result-oracle.js'

// The key domain and the window selection model are in
// topk-window-model-oracle.ts.

type Step = { slot: number; support: number; offset: number; limit: number }
type CountsPrefix = {
  mode:
    | `retire and readmit`
    | `retain peer`
    | `retain support`
    | `replace before counts`
    | `leave empty`
  target: `same key` | `different key`
  limit: number
  offset: number
  support: number
  replacementSupport: number
  rank: number
  nonce: number
}
type SupportHistory = {
  steps: Array<Step>
  countsPrefix?: CountsPrefix | null
  batch: {
    count: number
    offset: number
    moveDuringCompare: boolean
    continuation?: `occupied edit` | `small tail`
    keyKind?: `number` | `string` | `mixed`
    unlimited?: boolean
    edit?: `insert` | `remove` | `mixed`
    retirement?: {
      placement: `interior first` | `tail first`
      singletonGroup: 0 | 1
    }
  } | null
}

const countsPrefixArbitrary = fc.record({
  mode: fc.constantFrom(
    `retire and readmit` as const,
    `retain peer` as const,
    `retain support` as const,
    `replace before counts` as const,
    `leave empty` as const,
  ),
  target: fc.constantFrom(`same key` as const, `different key` as const),
  limit: fc.integer({ min: 1, max: 3 }),
  offset: fc.integer({ min: 0, max: 2 }),
  support: fc.integer({ min: 1, max: 3 }),
  replacementSupport: fc.integer({ min: 1, max: 3 }),
  rank: fc.integer({ min: -100, max: 100 }),
  nonce: fc.integer({ min: 0, max: 999 }),
})

const supportHistoryArbitrary = fc.record(
  {
    steps: fc.array(
      fc.record({
        slot: fc.integer({ min: 0, max: keys.length - 1 }),
        support: fc.integer({ min: 0, max: 3 }),
        offset: fc.integer({ min: 0, max: 6 }),
        limit: fc.integer({ min: 0, max: 6 }),
      }),
      { minLength: 1, maxLength: 35 },
    ),
    batch: fc.option(
      fc.record(
        {
          count: fc.integer({ min: 16, max: 24 }),
          offset: fc.integer({ min: 0, max: 6 }),
          moveDuringCompare: fc.boolean(),
          continuation: fc.constantFrom(
            `occupied edit` as const,
            `small tail` as const,
          ),
          keyKind: fc.constantFrom(
            `number` as const,
            `string` as const,
            `mixed` as const,
          ),
          unlimited: fc.boolean(),
          edit: fc.constantFrom(
            `insert` as const,
            `remove` as const,
            `mixed` as const,
          ),
          retirement: fc.record({
            placement: fc.constantFrom(
              `interior first` as const,
              `tail first` as const,
            ),
            singletonGroup: fc.constantFrom(0 as const, 1 as const),
          }),
        },
        { requiredKeys: [`count`, `offset`, `moveDuringCompare`] },
      ),
    ),
    countsPrefix: fc.option(countsPrefixArbitrary),
  },
  { requiredKeys: [`steps`, `batch`] },
)

const countsPrefixReturnCheckpoint = `counts prefix outer return`
const countsPrefixBoundLaw = `leading prefix within fixed capacity at ${countsPrefixReturnCheckpoint}`
const countsPrefixCompletionLaw = `counts prefix call completed at ${countsPrefixReturnCheckpoint}`
type CountsPrefixReturn = {
  limit: number
  outcome:
    | { kind: `returned`; value: number }
    | { kind: `threw`; name: string; message: string }
  visits: Array<unknown>
}

// SetSizeCallback counts a leading window prefix. With unchanged finite bounds,
// every possible choice of that window has at most limit rows. This allowed set
// deliberately chooses neither entry/exit freshness nor a callback count.
function checkCountsPrefixReturn(
  history: SupportHistory,
  trace: ReadonlyArray<Observation>,
): Verdict {
  if (!history.countsPrefix) return pass
  const returns = trace.filter(
    ({ checkpoint }) => checkpoint === countsPrefixReturnCheckpoint,
  )
  const missing = differs(
    countsPrefixReturnCheckpoint,
    `counts prefix result observed`,
    returns.length,
    1,
  )
  if (missing) return missing
  const { outcome } = returns[0]!.value as CountsPrefixReturn
  const expected = {
    kind: `returned`,
    integer: true,
    minimum: 0,
    maximum: history.countsPrefix.limit,
  }
  if (outcome.kind === `threw`)
    return (
      differs(
        countsPrefixReturnCheckpoint,
        countsPrefixCompletionLaw,
        outcome,
        expected,
      ) ?? pass
    )
  const allowed =
    Number.isInteger(outcome.value) &&
    outcome.value >= 0 &&
    outcome.value <= history.countsPrefix.limit
  const mismatch = differs(
    countsPrefixReturnCheckpoint,
    countsPrefixBoundLaw,
    allowed,
    true,
  )
  return mismatch?.kind === `violation`
    ? { ...mismatch, values: { actual: outcome, expected } }
    : pass
}

// Ordinary comparisons keep their original independent references. The raw
// outer return is judged against the authored interval above, not an exact size.
const supportComparisonTrace = (trace: ReadonlyArray<Observation>) =>
  trace.filter(({ checkpoint }) => checkpoint !== countsPrefixReturnCheckpoint)
const supportReferences = (
  history: SupportHistory,
  trace: ReadonlyArray<Observation>,
) => topKReferences(history, supportComparisonTrace(trace))

// Construction obligations are test-only provenance. Keep them on every fresh
// builder output, including generated and shrunk histories, so the same check
// rejects a construction that misses a declared receiving state.
const requiredSupportStates = new WeakMap<object, ReadonlyArray<string>>()
function requireSupportReach(
  builders: ReadonlyArray<ConstructedHistory<SupportHistory>>,
) {
  return {
    constructed: builders.map((builder) => ({
      ...builder,
      build: (base: SupportHistory) => {
        const history = builder.build(base)
        // Native probe reach remains with the framework's independent predict
        // agreement. Only explicit driver observations enter this trace check.
        requiredSupportStates.set(
          history,
          builder.enters.filter(
            (state) => state !== `mixed batch at or above cutoff`,
          ),
        )
        return history
      },
    })),
    calibrations: builders.flatMap((builder) =>
      builder.enters
        .filter((state) => state !== `mixed batch at or above cutoff`)
        .map((state) => ({
          name: `rejects ${builder.name} without ${state}`,
          law: `constructed support receiving reach`,
          history: { constructed: builder.name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) => entry.checkpoint !== `reach` || entry.value !== state,
            ),
        })),
    ),
  }
}

function checkSupportComparisons(
  history: SupportHistory,
  trace: ReadonlyArray<Observation>,
  references: Array<unknown>,
  countsPrefix = false,
): Verdict {
  const result = checkTopKComparisons(
    history,
    supportComparisonTrace(trace),
    references,
  )
  if (result.kind !== `pass`) return result
  if (countsPrefix) {
    const prefix = checkCountsPrefixReturn(history, trace)
    if (prefix.kind !== `pass`) return prefix
  }
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  for (const state of requiredSupportStates.get(history) ?? []) {
    const mismatch = differs(
      `constructed states`,
      `constructed support receiving reach`,
      reached.has(state),
      true,
    )
    if (mismatch) return mismatch
  }
  return pass
}
// The raw and ordered factories accept omitted options. Together with the public
// subclass hook, they receive the same support law through the original typed-key
// histories and signed relation check; none supplies a separate expected answer.
// A replacement on the raw prototype is a raw hook, too. Grouped receivers
// remain isolated from it. Odd offsets install that replacement before an input
// turn; even offsets restore the original. Both constructor timings and the
// optional numeric batch use the same signed relation and hook-arity judgment.
function checkRawReceivers(
  steps: Array<Step>,
  observe: (checkpoint: string, value: unknown) => void,
  batch: SupportHistory[`batch`],
) {
  for (const mode of [
    `omitted options`,
    `ordered omitted options`,
    `default equal-time Date ties`,
    `grouped default equal-time Date ties`,
    `default same-reference ties`,
    `custom hook`,
    `grouped hook isolation`,
    `window move work`,
    `grouped prototype hook before construction`,
    `raw prototype hook before construction`,
    `grouped prototype hook after construction`,
    `raw prototype hook after construction`,
  ] as const) {
    const recorder = topKRecorder(observe)
    recorder.at(`${mode}: construction`)
    type ReceiverKey = Key | number
    const hookPrototype: Pick<
      TopKWithFractionalIndexOperator<ReceiverKey, Row>,
      `processElement`
    > = TopKWithFractionalIndexOperator.prototype
    const originalHook = hookPrototype.processElement
    try {
      const graph = new D2()
      const input = graph.newInput<[ReceiverKey, Row]>()
      const relation = new TopKRelation<ReceiverKey>(recorder.record)
      const counts = new Map<ReceiverKey, number>()
      const published: Array<[[ReceiverKey, [Row, string]], number]> = []
      let immediateStep = 0
      const calls: Array<[ReceiverKey, number, number]> = []
      const prototypeReceiver = mode.includes(`prototype hook`)
      const groupedPrototypeReceiver = mode.startsWith(`grouped prototype`)
      let patchedInput = false
      let restoredInput = false
      const replacementHook: typeof originalHook = function (
        this: TopKWithFractionalIndexOperator<ReceiverKey, Row>,
        ...args
      ) {
        calls.push([args[0], args[2], args.length])
        originalHook.call(this, ...args)
      }
      if (prototypeReceiver && mode.endsWith(`before construction`))
        hookPrototype.processElement = replacementHook
      let delivered = 0
      const time = (steps[0]!.offset - steps[0]!.limit) * 86_400_000
      // Identity itself establishes this tie. Ordering conversion is neither
      // needed nor valid for this otherwise opaque value.
      const opaque = {
        [Symbol.toPrimitive]() {
          throw new Error(`same-reference tie was coerced`)
        },
      }
      let move!: (window: Partial<Window>) => void
      class ObservedTopK extends TopKWithFractionalIndexOperator<
        ReceiverKey,
        Row
      > {
        override processElement(
          ...args: Parameters<
            TopKWithFractionalIndexOperator<ReceiverKey, Row>[`processElement`]
          >
        ) {
          calls.push([args[0], args[2], args.length])
          super.processElement(...args)
          // There is one net input per turn on this static receiver. Its
          // supplied result must already refine the known source support at
          // native return, before the outer run publishes anything.
          recorder.at(`custom hook: native return ${immediateStep}`)
          const immediate = new TopKRelation<ReceiverKey>(recorder.record)
          immediate.add([...published, ...args[3]])
          immediate.expectRows(
            orderedKeys
              .filter((key) => (counts.get(key) ?? 0) > 0)
              .map((key) => [key, 10 - keys.indexOf(key), `tie`]),
          )
          observe(`reach`, `immediate native result`)
          recorder.at(`custom hook: input ${immediateStep}`)
        }
      }
      class IsolatedGroupedTopK extends GroupedTopKWithFractionalIndexOperator<
        ReceiverKey,
        Row
      > {
        override processElement(): void {
          throw new Error(`grouped execution called ungrouped hook`)
        }
      }
      input.pipe(
        prototypeReceiver
          ? groupedPrototypeReceiver
            ? unaryOperator(
                GroupedTopKWithFractionalIndexOperator<ReceiverKey, Row>,
                () => 0,
                { groupKeyFn: () => `one` },
              )
            : unaryOperator(
                TopKWithFractionalIndexOperator<ReceiverKey, Row>,
                () => 0,
                {},
              )
          : mode === `omitted options`
            ? topKWithFractionalIndex<ReceiverKey, Row>(() => 0)
            : mode === `ordered omitted options`
              ? orderByWithFractionalIndex<[ReceiverKey, Row], number>(() => 0)
              : mode === `default equal-time Date ties`
                ? orderByWithFractionalIndex<[ReceiverKey, Row], Date>(
                    () => new Date(time),
                  )
                : mode === `grouped default equal-time Date ties`
                  ? groupedOrderByWithFractionalIndex<[ReceiverKey, Row], Date>(
                      () => new Date(time),
                      { groupKeyFn: () => `one` },
                    )
                  : mode === `default same-reference ties`
                    ? orderByWithFractionalIndex<[ReceiverKey, Row]>(
                        () => opaque,
                      )
                    : mode === `custom hook`
                      ? unaryOperator(ObservedTopK, () => 0, {})
                      : mode === `grouped hook isolation`
                        ? unaryOperator(IsolatedGroupedTopK, () => 0, {
                            groupKeyFn: () => `one`,
                          })
                        : topKWithFractionalIndex<ReceiverKey, Row>(() => 0, {
                            setWindowFn: (fn) => {
                              move = fn
                            },
                          }),
        output((message) => {
          delivered += message.getInner().length
          if (mode === `custom hook`)
            published.push(
              ...message
                .getInner()
                .map(
                  ([[key, [row, index]], weight]): [
                    [ReceiverKey, [Row, string]],
                    number,
                  ] => [
                    [key, [{ id: row.id, value: row.value }, index]],
                    weight,
                  ],
                ),
            )
          relation.add(message.getInner())
        }),
      )
      graph.finalize()
      for (const [step, action] of steps.entries()) {
        immediateStep = step
        recorder.at(`${mode}: input ${step}`)
        const key = keys[action.slot]!
        const weight = action.support - (counts.get(key) ?? 0)
        counts.set(key, action.support)
        const row = { id: 10 - keys.indexOf(key), value: `tie` }
        calls.length = 0
        const patched = action.offset % 2 === 1
        if (prototypeReceiver) {
          hookPrototype.processElement = patched
            ? replacementHook
            : originalHook
          if (weight !== 0) {
            patchedInput ||= patched
            restoredInput ||= !patched
          }
        }
        // Consolidation owes one hook call for the net nonzero keyed change.
        input.sendData(
          new MultiSet([
            [[key, row], weight + 1],
            [[key, row], -1],
          ]),
        )
        graph.run()
        relation.expectRows(
          orderedKeys
            .filter((candidateKey) => (counts.get(candidateKey) ?? 0) > 0)
            .map((selectedKey) => [
              selectedKey,
              10 - keys.indexOf(selectedKey),
              `tie`,
            ]),
        )
        if (mode === `custom hook`)
          recorder.record(
            `consolidated hook dispatch and original arity`,
            calls,
            weight === 0 ? [] : [[key, weight, 4]],
            true,
          )
        if (prototypeReceiver)
          recorder.record(
            `prototype hook dispatch and original arity`,
            calls,
            !groupedPrototypeReceiver && patched && weight !== 0
              ? [[key, weight, 4]]
              : [],
            true,
          )
      }
      if (prototypeReceiver && batch) {
        recorder.at(`${mode}: numeric batch`)
        const patched = batch.count % 2 === 0
        hookPrototype.processElement = patched ? replacementHook : originalHook
        calls.length = 0
        const added = Array.from({ length: batch.count }, (_, at) => 100 + at)
        input.sendData(
          new MultiSet(
            added.map((key) => [[key, { id: key, value: `batch` }], 1]),
          ),
        )
        graph.run()
        relation.expectRows([
          ...orderedKeys
            .filter((key) => (counts.get(key) ?? 0) > 0)
            .map((key): [ReceiverKey, number, string] => [
              key,
              10 - keys.indexOf(key),
              `tie`,
            ]),
          ...added.map((key): [ReceiverKey, number, string] => [
            key,
            key,
            `batch`,
          ]),
        ])
        recorder.record(
          `prototype hook dispatch and original arity`,
          calls,
          !groupedPrototypeReceiver && patched
            ? added.map((key) => [key, 1, 4])
            : [],
          true,
        )
        patchedInput ||= patched
        restoredInput ||= !patched
      }
      if (mode === `window move work`) {
        recorder.at(`window move work`)
        input.sendData(
          new MultiSet(
            keys.map((key) => [
              [key, { id: 10 - keys.indexOf(key), value: `tie` }],
              1 - (counts.get(key) ?? 0),
            ]),
          ),
        )
        graph.run()
        const width = 2 + (steps.length % 3)
        move({ offset: 0, limit: width })
        graph.run()
        const before = orderedKeys.slice(0, width)
        relation.expectRows(
          before.map((key) => [key, 10 - keys.indexOf(key), `tie`]),
        )
        delivered = 0
        move({ offset: 1 })
        graph.run()
        relation.expectRows(
          orderedKeys
            .slice(1, 1 + width)
            .map((key) => [key, 10 - keys.indexOf(key), `tie`]),
        )
        const after = orderedKeys.slice(1, 1 + width)
        const crossed =
          before.filter((key) => !after.includes(key)).length +
          after.filter((key) => !before.includes(key)).length
        recorder.diagnostic(`moved-window delta work`, { delivered, crossed })
      }
      if (!prototypeReceiver || (patchedInput && restoredInput))
        observe(`reach`, mode)
    } catch (error) {
      recorder.record(`legal receiver completed`, String(error), `completed`)
    } finally {
      hookPrototype.processElement = originalHook
    }
  }
}

// Default ordering receives values whose comparison domains overlap. The
// full-window support law still owes every present key; it prescribes no
// relative order for these unlike values. A numeric tag supplies each source
// row's unchanged payload; rich sort values stay inside the extractor.
const defaultMembershipKinds = [
  `numeric string`,
  `cyclic scalar`,
  `equal date`,
  `boxed number`,
  `nonfinite number`,
  `nullish scalar`,
] as const

function checkDefaultMembershipReceivers(
  steps: Array<Step>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const base = 1 + steps[steps.length - 1]!.offset
  const scale = 10 ** steps[0]!.limit
  const time = (base - steps[0]!.limit) * 86_400_000
  const sortValues: Record<
    (typeof defaultMembershipKinds)[number],
    Array<unknown>
  > = {
    [`numeric string`]: [base, String(base), base - 1, base + 1, base + 2],
    [`cyclic scalar`]: [
      String(2 * scale),
      0,
      2 * scale,
      String(10 * scale),
      3 * scale,
    ],
    [`equal date`]: [
      new Date(time),
      new Date(time),
      new Date(time - 1),
      new Date(time + 1),
      new Date(time + 2),
    ],
    [`boxed number`]: [
      Object(base),
      Object(base),
      Object(base - 1),
      Object(base + 1),
      Object(base + 2),
    ],
    [`nonfinite number`]: [Number.NaN, base, base - 1, Number.NaN, Infinity],
    [`nullish scalar`]: [undefined, null, 0, false, base],
  }
  for (const kind of [
    defaultMembershipKinds[steps[0]!.offset % defaultMembershipKinds.length]!,
  ]) {
    for (const grouped of [false, true]) {
      const mode = `default ${kind} ${grouped ? `grouped ` : ``}membership`
      const recorder = topKRecorder(observe)
      recorder.at(`${mode}: construction`)
      try {
        const graph = new D2()
        const input = graph.newInput<[number, Row]>()
        const relation = new TopKRelation<number>(recorder.record)
        const counts = new Map<number, number>()
        const row = (key: number): Row => ({
          id: key,
          value: `retained:${key}`,
        })
        const extract = (value: Row) => sortValues[kind][value.id % 5]
        input.pipe(
          grouped
            ? groupedOrderByWithFractionalIndex<[number, Row]>(extract, {
                groupKeyFn: () => `one`,
              })
            : orderByWithFractionalIndex<[number, Row]>(extract),
          output((message) => relation.add(message.getInner())),
        )
        graph.finalize()
        const check = () =>
          relation.expectMembers(
            [...counts]
              .filter(([, support]) => support > 0)
              .map(([key]) => [key, key, `retained:${key}`]),
          )
        const apply = (
          changes: Array<[number, number]>,
          checkpoint: string,
        ) => {
          recorder.at(`${mode}: ${checkpoint}`)
          const anchors = relation.indicesByKey()
          const supported = new Set(
            [...counts]
              .filter(([, support]) => support > 0)
              .map(([key]) => key),
          )
          const data = changes.map(
            ([key, support]): [[number, Row], number] => {
              const weight = support - (counts.get(key) ?? 0)
              counts.set(key, support)
              return [[key, row(key)], weight]
            },
          )
          input.sendData(new MultiSet(data))
          graph.run()
          check()
          const after = relation.indicesByKey()
          for (const key of supported) {
            if ((counts.get(key) ?? 0) > 0) {
              recorder.record(
                `retained fractional index`,
                after.get(key),
                anchors.get(key),
              )
              expect(after.get(key)).toBe(anchors.get(key))
            }
          }
        }
        for (const [at, step] of steps.entries())
          apply([[step.slot, step.support]], `input ${at}`)
        // Reconstruct an occupied comparison domain, remove one retained row,
        // then cross the bulk cutoff. The cyclic family includes the earlier
        // ['2', 0, 2, '10'] prefix, scaled by a generated decimal power.
        for (let key = 0; key < 5; key++) apply([[key, 0]], `retire ${key}`)
        for (let key = 0; key < 4; key++) apply([[key, 1]], `retain ${key}`)
        apply([[0, 0]], `delete before occupied bulk`)
        const count = 16 + (steps.length % 9)
        apply(
          Array.from({ length: count }, (_, index) => [5 + index, 1]),
          `occupied bulk after deletion`,
        )
        // A later turn removes both an original and an added row. Its next
        // batch retracts retained rows and admits another 16..24 distinct keys.
        // The same graph and signed output relation retain every old anchor.
        apply(
          [
            [1, 0],
            [5 + (steps[0]!.slot % count), 0],
          ],
          `delete before subsequent bulk`,
        )
        apply(
          [
            [2, 0],
            [3, 0],
            ...Array.from({ length: count }, (_, index): [number, number] => [
              5 + count + index,
              1,
            ]),
          ],
          `mixed subsequent occupied bulk`,
        )
        observe(`reach`, mode)
        for (const [at, step] of steps.entries())
          apply(
            [[5 + ((step.slot + at) % (2 * count)), step.support]],
            `bulk input ${at}`,
          )
        for (let key = 0; key < 5 + 2 * count; key++)
          apply([[key, 0]], `drain ${key}`)
      } catch (error) {
        recorder.record(
          `legal default receiver completed`,
          String(error),
          `completed`,
        )
      }
    }
  }
}

// Extractors author sort values, not operator configuration. Conditional writes
// to a dynamic receiver issue no registered window move or row command. The
// receiver's identity stays unspecified: a receiver may be absent, primitive,
// or a separate object. Only the authored support, ranks and bounds judge rows.
// These numeric-rank receiving histories reuse the existing support model and
// comparison while observing finite windows, bulk admissions and hidden anchors.
const extractorReceiverFields = [
  `limit`,
  `offset`,
  `compare`,
  `extract`,
  `irrelevant`,
] as const

function extractorReceiverState(field: string, grouped: boolean) {
  return `extractor ${field} ${grouped ? `grouped` : `raw`} preserves authored window`
}

function checkExtractorReceiverWrites(
  steps: Array<Step>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const field = extractorReceiverFields[steps[0]!.slot]!
  for (const grouped of [false, true]) {
    const mode = extractorReceiverState(field, grouped)
    const recorder = topKRecorder(observe)
    recorder.at(`${mode}: construction`)
    try {
      const graph = new D2()
      const input = graph.newInput<[number, Row]>()
      const relation = new TopKRelation<number>(recorder.record)
      const counts = new Map<number, number>()
      // Anchors outlive window hiding, and retire only at source support zero.
      const anchors = new Map<number, string>()
      let window = {
        offset: steps[0]!.offset % 3,
        limit: 1 + (steps[0]!.limit % 3),
      }
      let getSize!: () => number
      let move!: (options: PgWindow) => void
      let extractions = 0
      const writes = {
        limit: 0,
        offset: 4 + steps[steps.length - 1]!.offset,
        compare: () => 0,
        extract: (row: Row) => -row.id,
        irrelevant: `authored:${steps[0]!.support}`,
      }
      function extract(this: unknown, row: Row) {
        extractions++
        if (
          this !== null &&
          (typeof this === `object` || typeof this === `function`)
        )
          Reflect.set(this, field, writes[field])
        return row.id
      }
      const options = {
        ...window,
        setSizeCallback: (size: () => number) => {
          getSize = size
        },
        setWindowFn: (setWindow: (options: PgWindow) => void) => {
          move = setWindow
        },
      }
      input.pipe(
        grouped
          ? groupedOrderByWithFractionalIndex<[number, Row]>(extract, {
              ...options,
              groupKeyFn: () => `one`,
            })
          : orderByWithFractionalIndex<[number, Row]>(extract, options),
        output((message) => relation.add(message.getInner())),
      )
      graph.finalize()
      const check = () => {
        const selected = selectedWindowKeys(
          [...counts]
            .filter(([, support]) => support > 0)
            .map(([key]) => key)
            .sort((a, b) => a - b),
          window,
        )
        relation.expectRows(selected.map((key) => [key, key, `row:${key}`]))
        recorder.record(
          `selected size`,
          readSelectedSize(getSize),
          selected.length,
        )
        const indices = relation.indicesByKey()
        for (const key of selected) {
          const index = indices.get(key)!
          if (anchors.has(key))
            recorder.record(
              `retained fractional index`,
              index,
              anchors.get(key),
            )
          else anchors.set(key, index)
        }
      }
      const apply = (changes: Array<[number, number]>, checkpoint: string) => {
        recorder.at(`${mode}: ${checkpoint}`)
        const data = changes.map(([key, support]): [[number, Row], number] => {
          const weight = support - (counts.get(key) ?? 0)
          counts.set(key, support)
          if (support <= 0) anchors.delete(key)
          return [[key, { id: key, value: `row:${key}` }], weight]
        })
        input.sendData(new MultiSet(data))
        graph.run()
        check()
      }
      const reveal = (checkpoint: string) => {
        const requested = window
        recorder.at(`${mode}: ${checkpoint}`)
        window = { offset: 0, limit: Infinity }
        move({ offset: 0, limit: null })
        graph.run()
        check()
        window = requested
        move(window)
        graph.run()
        check()
      }
      // This is the reported three-row trace when offset=0 and limit=3.
      apply(
        [
          [2, 1],
          [0, 1],
          [1, 1],
        ],
        `initial admissions`,
      )
      recorder.record(`extractor ran`, extractions > 0, true)
      observe(`reach`, mode)
      reveal(`initial anchors revealed`)
      apply(
        Array.from({ length: 16 + (steps.length % 3) }, (_, at) => [at + 3, 1]),
        `occupied bulk admissions`,
      )
      reveal(`bulk anchors revealed`)
      for (const [at, step] of steps.entries()) {
        apply([[step.slot, step.support]], `input ${at}`)
        recorder.at(`${mode}: move ${at}`)
        window = { offset: step.offset, limit: step.limit }
        move(window)
        graph.run()
        check()
        reveal(`hidden anchors after input ${at}`)
      }
    } catch (error) {
      // Row assertions record before throwing; completion records preserve
      // runtime failures too. The shared comparison reports the first mismatch.
      recorder.record(
        `legal extractor receiver completed`,
        String(error),
        `completed`,
      )
    }
  }
}

// Authored accessor options use the same selected-row judgment. Each getter
// keeps its authored meaning across reads; access order, count and capture phase
// are diagnostic. The public entry point decides grouping. Structurally compatible options may
// carry an own or inherited group function, but the ungrouped receiver still
// selects one global window; only the explicit grouped receiver partitions it.
function checkAccessorReceivers(
  steps: Array<Step>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const originalCount = 3 + (steps.length % 7)
  for (const mode of [
    `raw grouped bound accessors`,
    `raw ungrouped unrelated getter`,
    `ordered accessor`,
    `ordered extra own group option`,
    `ordered extra inherited group option`,
    `grouped ordered two-group option`,
    `grouped ordered inherited group option`,
    `grouped ordered accessor`,
    `grouped accessor`,
  ] as const) {
    const extraGroupOption =
      mode === `ordered extra own group option` ||
      mode === `ordered extra inherited group option` ||
      mode === `grouped ordered two-group option` ||
      mode === `grouped ordered inherited group option`
    const count = extraGroupOption ? 2 + (steps.length % 7) : originalCount
    const width = 1 + (steps[0]!.limit % (count - 1))
    const offset = steps[0]!.offset % (count - width)
    const recorder = topKRecorder(observe)
    recorder.at(mode)
    try {
      const graph = new D2()
      const input = graph.newInput<[number, Row]>()
      const groups =
        mode === `grouped accessor` ||
        mode === `grouped ordered two-group option` ||
        mode === `grouped ordered inherited group option`
          ? [0, 1]
          : [0]
      const relations = groups.map(
        () => new TopKRelation<number>(recorder.record),
      )
      const reads: Array<string> = []
      const compare = (a: Row, b: Row) => a.id - b.id
      const groupedOptions = {
        limit: 1,
        offset: 0,
        get groupKeyFn() {
          reads.push(`groupKeyFn`)
          return (key: number) => key % groups.length
        },
      }
      const orderedOptions = {
        get limit() {
          reads.push(`limit`)
          return width
        },
        offset: extraGroupOption ? 0 : offset,
        get comparator() {
          reads.push(`comparator`)
          return (a: number, b: number) => a - b
        },
        groupKeyFn:
          mode === `grouped ordered accessor`
            ? () => 0
            : extraGroupOption
              ? (key: number) => key % 2
              : undefined,
      }
      // Copy descriptors without reading accessors. This reaches a legal
      // options variable whose extra group function lives on its prototype.
      const inheritedOrderedOptions = Object.create({
        groupKeyFn: (key: number) => key % 2,
      }) as typeof orderedOptions
      for (const field of [`limit`, `offset`, `comparator`] as const)
        Object.defineProperty(
          inheritedOrderedOptions,
          field,
          Object.getOwnPropertyDescriptor(orderedOptions, field)!,
        )
      const authoredOptions =
        mode === `ordered extra inherited group option` ||
        mode === `grouped ordered inherited group option`
          ? inheritedOrderedOptions
          : orderedOptions
      const rawBounds = {
        get groupKeyFn() {
          reads.push(`groupKeyFn`)
          return (_key: number) => 0
        },
        get limit() {
          reads.push(`limit`)
          return width
        },
        get offset() {
          reads.push(`offset`)
          return 1
        },
      }
      const unrelatedOptions = {
        limit: width,
        offset,
        get groupKeyFn() {
          reads.push(`unrelated groupKeyFn`)
          return (key: number) => key % 2
        },
      }
      const operator =
        mode === `raw grouped bound accessors`
          ? groupedTopKWithFractionalIndex<number, Row>(compare, rawBounds)
          : mode === `raw ungrouped unrelated getter`
            ? topKWithFractionalIndex<number, Row>(compare, unrelatedOptions)
            : mode === `grouped accessor`
              ? groupedTopKWithFractionalIndex<number, Row>(
                  compare,
                  groupedOptions,
                )
              : mode === `ordered accessor` ||
                  mode === `ordered extra own group option` ||
                  mode === `ordered extra inherited group option`
                ? orderByWithFractionalIndex<[number, Row], number>(
                    (row) => row.id,
                    authoredOptions,
                  )
                : groupedOrderByWithFractionalIndex<[number, Row], number>(
                    (row) => row.id,
                    authoredOptions as typeof orderedOptions & {
                      groupKeyFn: () => number
                    },
                  )
      recorder.diagnostic(`option reads before pipe`, [...reads])
      input.pipe(
        operator,
        output((message) => {
          for (const entry of message.getInner())
            relations[entry[0][0] % groups.length]!.add([entry])
        }),
      )
      graph.finalize()
      const rows = Array.from({ length: count }, (_, key): [number, Row] => [
        key,
        { id: key, value: `row` },
      ])
      input.sendData(new MultiSet(rows.map((row) => [row, 1])))
      graph.run()
      const selectedOffset =
        mode === `raw grouped bound accessors`
          ? 1
          : mode === `grouped accessor` || extraGroupOption
            ? 0
            : offset
      const selectedWidth = mode === `grouped accessor` ? 1 : width
      for (const group of groups) {
        const selected = Array.from({ length: count }, (_, key) => key)
          .filter((key) => key % groups.length === group)
          .slice(selectedOffset, selectedOffset + selectedWidth)
        relations[group]!.expectRows(selected.map((key) => [key, key, `row`]))
      }
      recorder.diagnostic(`option reads after graph run`, [...reads])
      observe(`reach`, mode)
    } catch (error) {
      recorder.record(
        `legal accessor receiver completed`,
        String(error),
        `completed`,
      )
    }
  }
}

// A requested window is a set of ranks, independently of installed rows.
// Distinct nonempty windows differ even when both currently select no row.
// Two zero-width windows both request the empty set.
function requestedWindowChanged(before: Window, after: Window): boolean {
  return (
    (before.limit > 0 || after.limit > 0) &&
    (before.offset !== after.offset || before.limit !== after.limit)
  )
}

// The fixed and random campaigns share the same property, recorder, checks,
// and run budget. A path replay of this property selects only its random
// campaign; a seed without a path reseeds it.
// Slot chooses typed identity and rank; support chooses the presence crossing;
// offset chooses the first selected rank; limit chooses window width. Removing
// any of these axes loses its corresponding distinction. The grammar rejects
// out-of-range slots, negative net support, and negative or fractional windows.
// The fixed example reaches a zero-width window on present rows, a one-row
// window, an offset beyond all rows, and a return to the original window. The
// same history holds all five keys present and then withdraws support
// partially and finally. A shifted start or inclusive end selects a
// different row at the one-row boundary checkpoint.
const boundaryHistory: Array<Step> = [
  { slot: 0, support: 2, offset: 0, limit: 3 },
  { slot: 0, support: 3, offset: 0, limit: 3 },
  { slot: 1, support: 1, offset: 0, limit: 1 },
  { slot: 2, support: 1, offset: 1, limit: 1 },
  { slot: 3, support: 1, offset: 2, limit: 1 },
  { slot: 4, support: 1, offset: 4, limit: 1 },
  { slot: 0, support: 2, offset: 0, limit: 0 },
  { slot: 0, support: 1, offset: 6, limit: 1 },
  { slot: 0, support: 0, offset: 0, limit: 3 },
  { slot: 1, support: 0, offset: 1, limit: 1 },
]
const grouped: RowTopKFactory = (compare, options) =>
  groupedTopKWithFractionalIndex(compare, {
    ...options,
    groupKeyFn: () => `one`,
  })

const orderedRows: RowTopKFactory = <K extends string | number, T>(
  compare: (a: T, b: T) => number,
  options?: TopKWithFractionalIndexOptions<K, T>,
) =>
  orderByWithFractionalIndex<[K, T], T>((row) => row, {
    ...options,
    comparator: compare,
  })

const groupedOrderedRows: RowTopKFactory = <K extends string | number, T>(
  compare: (a: T, b: T) => number,
  options?: TopKWithFractionalIndexOptions<K, T>,
) =>
  groupedOrderByWithFractionalIndex<[K, T], T>((row) => row, {
    ...options,
    comparator: compare,
    groupKeyFn: () => `one`,
  })

// Every key family receives the same support/window histories through the raw,
// grouped, ordered and grouped-ordered factories. The extra ranked raw path
// separates exact keyed deletion from tie order: NaN need not be the last row.
const specialKeyReceivers: ReadonlyArray<{
  name: string
  operator: RowTopKFactory
  ranked?: boolean
}> = [
  { name: `raw`, operator: topKWithFractionalIndex },
  { name: `grouped`, operator: grouped },
  { name: `ordered`, operator: orderedRows },
  { name: `grouped ordered`, operator: groupedOrderedRows },
  { name: `raw ranked`, operator: topKWithFractionalIndex, ranked: true },
]
const specialKeyStates = specialKeyDomains.flatMap((domain) =>
  specialKeyReceivers.map(
    (receiver) => `special ${domain.name} ${receiver.name} keys reentered`,
  ),
)

// This observation projection preserves scalar type and nonfinite values.
// Both signs of zero denote the same key, as in the relation's Map identity;
// payloads and every other key remain exact. A string "NaN" cannot alias NaN.
const observedSpecialKey = (key: string | number) =>
  JSON.stringify([typeof key, String(key)])

// A valid size read owes the selected cardinality. Preserve a thrown result as
// data at that same checkpoint so the size law judges it before an assertion
// can escape the production driver.
function readSelectedSize(read: () => number): unknown {
  try {
    return read()
  } catch (error) {
    return {
      threw: true,
      kind: error instanceof Error ? error.name : typeof error,
    }
  }
}

function checkSpecialKeyReceivers(
  steps: Array<Step>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  for (const domain of specialKeyDomains) {
    for (const receiver of specialKeyReceivers) {
      const recorder = topKRecorder(observe)
      const mode = `special ${domain.name} ${receiver.name}`
      recorder.at(`${mode}: construction`)
      const relation = new TopKRelation<string>(recorder.record)
      const graph = new D2()
      const input = graph.newInput<[string | number, Row]>()
      const counts = Array<number>(domain.keys.length).fill(0)
      const withdrawn = new Set<number>()
      const reentered = new Set<number>()
      let reached = false
      let window = { offset: 0, limit: 5 }
      let size!: () => number
      let move!: (options: PgWindow) => void
      input.pipe(
        receiver.operator<string | number, Row>(
          receiver.ranked ? (a, b) => a.id - b.id : () => 0,
          {
            ...window,
            setSizeCallback: (getSize) => {
              size = getSize
            },
            setWindowFn: (setWindow) => {
              move = setWindow
            },
          },
        ),
        output((message) =>
          relation.add(
            message
              .getInner()
              .map(([[key, indexed], weight]) => [
                [observedSpecialKey(key), indexed],
                weight,
              ]),
          ),
        ),
      )
      graph.finalize()
      recorder.record(`size callback installed`, typeof size, `function`)
      expect(size).toBeTypeOf(`function`)
      recorder.record(`move callback installed`, typeof move, `function`)
      expect(move).toBeTypeOf(`function`)
      // The reference order is an independently stated slot order. Ranked rows
      // follow their slot IDs; tie receivers follow the domain's declared rank.
      const order = receiver.ranked
        ? domain.keys.map((_, slot) => slot)
        : domain.orderedSlots
      const check = () => {
        const selected = selectedWindowKeys(
          order.filter((slot) => counts[slot]! > 0),
          window,
        )
        relation.expectRows(
          selected.map((slot) => [
            observedSpecialKey(domain.keys[slot]!),
            slot,
            `tie`,
          ]),
        )
        const actualSize = readSelectedSize(size)
        recorder.record(`size`, actualSize, selected.length)
        if (typeof actualSize === `number`)
          observe(`reach`, `size getter returned`)
        expect(actualSize).toBe(selected.length)
      }
      for (const [step, action] of steps.entries()) {
        recorder.at(`${mode}: input ${step}`)
        const authoredKey = domain.keys[action.slot]!
        // A zero-key deletion can use the other sign from the admitted row.
        // The support model keeps one slot because both signs name one key.
        const key =
          authoredKey === 0 && action.offset % 2 === 1
            ? -authoredKey
            : authoredKey
        const previous = counts[action.slot]!
        const weight = action.support - previous
        counts[action.slot] = action.support
        if (previous > 0 && action.support === 0) withdrawn.add(action.slot)
        if (previous === 0 && action.support > 0 && withdrawn.has(action.slot))
          reentered.add(action.slot)
        input.sendData(
          new MultiSet([[[key, { id: action.slot, value: `tie` }], weight]]),
        )
        graph.run()
        check()
        window = { offset: action.offset, limit: action.limit }
        recorder.at(`${mode}: move ${step}`)
        move(window)
        graph.run()
        check()
        if (
          !reached &&
          reentered.size === domain.keys.length &&
          counts.every((count) => count > 0)
        ) {
          observe(`reach`, `${mode} keys reentered`)
          reached = true
        }
      }
    }
  }
}

const countsPrefixCases = [1, 2, 3].flatMap((limit) =>
  (
    [
      `retire and readmit`,
      `retain peer`,
      `retain support`,
      `replace before counts`,
      `leave empty`,
    ] as const
  ).flatMap((mode) =>
    (mode === `retain support` || mode === `leave empty`
      ? ([`same key`] as const)
      : ([`same key`, `different key`] as const)
    ).map((target) => ({ mode, target, limit })),
  ),
)
const countsPrefixState = (
  choice: Pick<CountsPrefix, `mode` | `target` | `limit`>,
) =>
  `counts prefix ${choice.mode}${choice.mode === `retain support` || choice.mode === `leave empty` ? `` : ` ${choice.target}`} width ${choice.limit}`

// These histories keep offset/limit constant during a true counts predicate.
// Removing all supported rows and admitting new incarnations is legal source
// work; retaining support or a peer supplies the nearby nonretiring cases.
// The reference sums authored keyed weights and sorts ranks at settled cuts.
// It never models group iteration or chooses the mutating call's snapshot.
function checkCountsPrefixReceiver(
  history: SupportHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const choice = history.countsPrefix
  if (!choice) return
  const state = countsPrefixState(choice)
  const graph = new D2()
  const input = graph.newInput<[number, Row]>()
  const recorder = topKRecorder(observe)
  const relation = new TopKRelation<number>(recorder.record)
  const source = new Map<number, { row: Row; support: number }>()
  const remembered = new Map<number, string>()
  let size!: (counts?: (row: unknown) => boolean) => number
  let move!: (window: { offset: number; limit: number | null }) => void
  let window: Window = { offset: choice.offset, limit: choice.limit }
  input.pipe(
    topKWithFractionalIndex<number, Row>((a, b) => a.id - b.id, {
      ...window,
      setSizeCallback: (read) => {
        size = read
      },
      setWindowFn: (request) => {
        move = request
      },
    }),
    output((message) => relation.add(message.getInner())),
  )
  graph.finalize()
  const errorValue = (error: unknown) => {
    rethrowOracleFailure(error)
    return error instanceof Error
      ? { name: error.name, message: error.message }
      : { name: `ThrownValue`, message: String(error) }
  }
  const readSize = (): unknown => {
    try {
      return size()
    } catch (error) {
      return { kind: `threw`, ...errorValue(error) }
    }
  }
  const checkSettled = (cut: string) => {
    recorder.at(`${state}: ${cut}`)
    const selected = [...source]
      .filter(([, value]) => value.support > 0)
      .sort((a, b) => a[1].row.id - b[1].row.id || a[0] - b[0])
      .slice(window.offset, window.offset + window.limit)
    relation.expectRows(
      selected.map(([key, { row }]) => [key, row.id, row.value]),
    )
    recorder.record(`selected size`, readSize(), selected.length, true)
    const indices = relation.indicesByKey()
    for (const [key, index] of remembered)
      if (indices.has(key))
        recorder.record(`continuously supported index`, indices.get(key), index)
    for (const [key] of selected)
      if (!remembered.has(key)) remembered.set(key, indices.get(key)!)
  }
  const drain = (cut: string) => {
    recorder.at(`${state}: ${cut}`)
    try {
      graph.run()
    } catch (error) {
      recorder.record(
        `legal graph drain completed`,
        errorValue(error),
        `completed`,
        true,
      )
      return false
    }
    checkSettled(cut)
    return true
  }
  const send = (changes: Array<[[number, Row], number]>, cut: string) => {
    for (const [[key, row], weight] of changes) {
      const support = (source.get(key)?.support ?? 0) + weight
      if (support <= 0) {
        source.delete(key)
        remembered.delete(key)
      } else source.set(key, { row: { ...row }, support })
    }
    input.sendData(
      new MultiSet(
        changes.map(([[key, row], weight]): [[number, Row], number] => [
          [key, { ...row }],
          weight,
        ]),
      ),
    )
    return drain(cut)
  }
  const count =
    choice.offset + choice.limit + (choice.mode === `retain peer` ? 1 : 0)
  const original = Array.from(
    { length: count },
    (_, key): [[number, Row], number] => [
      [key, { id: choice.rank + key * 4, value: `old:${choice.nonce}:${key}` }],
      choice.support,
    ],
  )
  if (!send(original, `before counts`)) return
  const removed =
    choice.mode === `retain peer`
      ? original.filter((_, at) => at !== choice.offset)
      : original
  const changes: Array<[[number, Row], number]> =
    choice.mode === `retain support`
      ? original.map(([entry]) => [entry, choice.replacementSupport])
      : [
          ...removed.map(([entry, weight]): [[number, Row], number] => [
            entry,
            -weight,
          ]),
          ...(choice.mode === `leave empty`
            ? []
            : removed.map(([[key]], at): [[number, Row], number] => [
                [
                  choice.target === `same key` ? key : key + count,
                  {
                    id: choice.rank + (count + at + 1) * 4,
                    value: `new:${choice.nonce}:${key}`,
                  },
                ],
                choice.replacementSupport,
              ])),
        ]
  let changed = false
  if (choice.mode === `replace before counts`) {
    changed = send(changes, `replacement before counts`)
    if (!changed) return
  }
  const visits: Array<unknown> = []
  let invoked = false
  let outcome: CountsPrefixReturn[`outcome`]
  try {
    const value = size((row) => {
      visits.push(row)
      if (!invoked && choice.mode !== `replace before counts`) {
        invoked = true
        changed = send(changes, `nested drain`)
      }
      return true
    })
    outcome = { kind: `returned`, value }
  } catch (error) {
    outcome = { kind: `threw`, ...errorValue(error) }
  }
  // Keep the raw returned value or product error. Only the comparison chooses
  // whether it belongs to the allowed interval; callback visits are diagnostic.
  observe(countsPrefixReturnCheckpoint, {
    limit: choice.limit,
    outcome,
    visits,
  })
  checkSettled(`after counts`)
  window = { offset: 0, limit: Infinity }
  move({ offset: 0, limit: null })
  if (!drain(`revealed`)) return
  const cleanup = [...source].map(
    ([key, { row, support }]): [[number, Row], number] => [
      [key, row],
      -support,
    ],
  )
  if (!send(cleanup, `drained`)) return
  const next: [[number, Row], number] = [
    [count + 10, { id: choice.rank - 10, value: `next:${choice.nonce}` }],
    choice.replacementSupport,
  ]
  if (!send([next], `next use`)) return
  if (!send([[next[0], -next[1]]], `final drain`)) return
  recorder.record(`graph has no pending work`, graph.pendingWork(), false)
  if (changed && visits.length > 0) observe(`reach`, state)
}

// These are authored public continuations, independent of how an operator
// stores rows. Each successful input and reveal uses the same full-selection,
// size, extraction and retained-index comparisons as the existing batches.
const continuationCases = ([`occupied edit`, `small tail`] as const).flatMap(
  (continuation) =>
    ([`number`, `string`, `mixed`] as const).flatMap((keyKind) =>
      [false, true].flatMap((unlimited) =>
        ([`insert`, `remove`, `mixed`] as const).map((edit) => ({
          continuation,
          keyKind,
          unlimited,
          edit,
        })),
      ),
    ),
)
const continuationState = (choice: (typeof continuationCases)[number]) =>
  `${choice.continuation === `occupied edit` ? `small edit after occupied bulk` : `tail bulk after small edits`} ${choice.keyKind} ${choice.unlimited ? `unlimited` : `finite`} ${choice.edit}`

// These source histories retire more rows than the first occupied admission
// restores, then use one actual input tuple before another occupied batch.
// Their judgment concerns selected rows and surviving indices, not arena storage.
const retirementCases = ([`interior first`, `tail first`] as const).flatMap(
  (placement) =>
    ([`number`, `string`, `mixed`] as const).flatMap((keyKind) =>
      [false, true].map((unlimited) => ({ placement, keyKind, unlimited })),
    ),
)
const retirementState = (
  choice: (typeof retirementCases)[number] & { singletonGroup: number },
) =>
  `retirement then occupied admissions, one-key turn and occupied admissions ${choice.placement} ${choice.keyKind} ${choice.unlimited ? `unlimited` : `finite`} singleton group ${choice.singletonGroup}`

describe.each([
  { name: `array`, operator: topKWithFractionalIndex },
  { name: `grouped`, operator: grouped },
])(`Signed support and window oracle: $name`, ({ name, operator }) => {
  let firstFailure:
    | {
        observation: `rows` | `size`
        checkpoint: `input` | `move`
        step: number
        steps: Array<Step>
        message: string
      }
    | undefined
  beforeEach(() => {
    firstFailure = undefined
  })
  const retirementConstructions: Array<ConstructedHistory<SupportHistory>> =
    retirementCases.flatMap((choice) =>
      (name === `grouped` ? ([0, 1] as const) : ([0] as const)).map(
        (singletonGroup) => ({
          name: retirementState({ ...choice, singletonGroup }),
          enters: [retirementState({ ...choice, singletonGroup })],
          build: ({ steps, batch }: SupportHistory): SupportHistory => ({
            steps,
            batch: {
              ...batch,
              // All counts remain in the original 16..24 grammar. These seeds
              // leave four anchors after 18..20 successful retirements per group.
              count: 22 + ((batch?.count ?? steps.length) % 3),
              offset: batch?.offset ?? steps[0]!.offset,
              moveDuringCompare: batch?.moveDuringCompare ?? false,
              keyKind: choice.keyKind,
              unlimited: choice.unlimited,
              retirement: { placement: choice.placement, singletonGroup },
            },
          }),
        }),
      ),
    )
  const supportConstructions = requireSupportReach([
    ...retirementConstructions,
    ...continuationCases.map((choice) => ({
      name: continuationState(choice),
      enters: [continuationState(choice)],
      build: ({ steps, batch }: SupportHistory): SupportHistory => ({
        steps,
        batch: {
          count: batch?.count ?? 16 + (steps.length % 9),
          offset: batch?.offset ?? steps[0]!.offset,
          moveDuringCompare: batch?.moveDuringCompare ?? false,
          ...choice,
        },
      }),
    })),
    {
      name: `load and interleave signed batches`,
      enters: [
        `size getter returned`,
        `load empty window`,
        `raw grouped bound accessors`,
        `raw ungrouped unrelated getter`,
        `grouped accessor`,
        `ordered accessor`,
        `ordered extra own group option`,
        `ordered extra inherited group option`,
        `grouped ordered two-group option`,
        `grouped ordered inherited group option`,
        `grouped ordered accessor`,
        `multiple new rows in an occupied gap`,
        `omitted options`,
        `ordered omitted options`,
        ...(name === `grouped` ? [`grouped size ignores predicates`] : []),
        `custom hook`,
        `grouped hook isolation`,
        `window move work`,
        `mixed batch below cutoff`,
        `mixed batch at or above cutoff`,
      ],
      build: ({ steps }) => ({
        steps,
        batch: {
          count: 16 + (steps.length % 9),
          offset: steps[0]!.offset,
          moveDuringCompare: false,
        },
      }),
    },
    {
      name: `move during occupied comparison and return`,
      enters: [
        `comparator moved window`,
        `retained rows reentered`,
        `occupied tail batch`,
      ],
      build: ({ steps }) => ({
        steps,
        batch: {
          count: 16 + (steps.length % 9),
          offset: steps[0]!.offset,
          moveDuringCompare: true,
        },
      }),
    },
    {
      name: `default value ties use row-key order`,
      enters: [
        `default equal-time Date ties`,
        `grouped default equal-time Date ties`,
        `default same-reference ties`,
      ],
      build: ({ steps, batch }) => ({
        steps: [
          ...[0, 1, 2].map((slot) => ({
            ...steps[0]!,
            slot,
            support: 1,
          })),
          ...steps.slice(0, 32),
        ],
        batch,
      }),
    },
    {
      name: `replace and restore raw prototype hooks`,
      enters: [
        `grouped prototype hook before construction`,
        `raw prototype hook before construction`,
        `grouped prototype hook after construction`,
        `raw prototype hook after construction`,
      ],
      build: ({ steps, batch }): SupportHistory => ({
        steps: [
          { ...steps[0]!, support: 1, offset: 1 },
          { ...steps[0]!, support: 2, offset: 0 },
          ...steps.slice(0, 33),
        ],
        batch: {
          count: 16 + 2 * (steps.length % 5),
          offset: steps[0]!.offset,
          moveDuringCompare: batch?.moveDuringCompare ?? false,
        },
      }),
    },
    {
      name: `special scalar keys withdraw and reenter beside peers`,
      enters: specialKeyStates,
      build: ({ steps, batch }): SupportHistory => {
        const slots = Array.from(
          { length: keys.length },
          (_, slot) => (slot + steps[0]!.slot) % keys.length,
        )
        const support = 1 + (steps[0]!.support % 3)
        return {
          steps: [
            ...slots.map((slot) => ({ slot, support, offset: 0, limit: 5 })),
            ...slots.flatMap((slot) => [
              { slot, support: 0, offset: 1, limit: 5 },
              { slot, support, offset: 0, limit: 5 },
            ]),
            ...steps.slice(0, 20),
          ],
          batch,
        }
      },
    },
    {
      name: `native return crosses support before graph publication`,
      enters: [`immediate native result`],
      build: ({ steps, batch }): SupportHistory => ({
        steps: [
          ...[1, 2, 0, 1].map((support) => ({ ...steps[0]!, support })),
          ...steps.slice(0, 31),
        ],
        batch,
      }),
    },
    ...(name === `array`
      ? countsPrefixCases.map((choice) => ({
          name: countsPrefixState(choice),
          enters: [countsPrefixState(choice)],
          build: (base: SupportHistory): SupportHistory => ({
            steps: base.steps.slice(0, 3),
            batch: null,
            countsPrefix: {
              offset: base.countsPrefix?.offset ?? base.steps[0]!.offset % 3,
              support:
                base.countsPrefix?.support ?? 1 + (base.steps[0]!.support % 3),
              replacementSupport:
                base.countsPrefix?.replacementSupport ??
                1 + (base.steps[0]!.limit % 3),
              rank: base.countsPrefix?.rank ?? base.steps[0]!.slot * 11 - 20,
              nonce: base.countsPrefix?.nonce ?? base.steps.length,
              ...choice,
            },
          }),
        }))
      : []),
  ])
  oracleProperty<SupportHistory, Array<unknown>>({
    // One law per operator, each with its own cell id.
    id: oracleCellId(`ivm.topk-support-window`, name),
    law: {
      statement: `Select positive typed-key support at every input and window-move cut, with unit indexed output and the reported selected size; an ordinary four-argument native hook call returns its selected-row changes immediately.`,
      authority: `The existing top-K support/window contract; SetSizeCallback's documented leading-window-prefix promise; db-ivm CHANGELOG #957 row-key tie-breaking; the established same-type Date value-order law in comparison-laws-oracle.ts; the four-argument immediate super-call promise in 2026-12-01-topk-main-integration.md; decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-07: option access schedules, exact comparator-call constants and minimal delta encoding are implementation choices.`,
      limits: `Five-slot finite, nonfinite, signed-zero, mixed scalar and Unicode key domains for window moves, plus larger numeric, encoded string and mixed-key batches. The original histories use one payload per key and two groups on the grouped batch path. A separate raw counts receiver varies scalar payloads and ranks with unchanged finite bounds and one source mutation; its outer return is bounded, with no entry/exit freshness or callback-count promise. No locale order or Unicode normalization is promised. Getter access schedules, comparator-call counts and moved-window delta counts are diagnostic; runtime speedups and shipped size require separate measurement.`,
    },
    work: { ratio: 1 },
    // What this oracle owns: the gap report judges these entries, and their
    // reference trees within the package, by this file's tests.
    owns: [
      `src/operators/topKState.ts`,
      `src/operators/topKWithFractionalIndex.ts`,
      `src/operators/topKWithFractionalIndex.ts#topKWithFractionalIndex`,
      `src/operators/groupedTopKWithFractionalIndex.ts#groupedTopKWithFractionalIndex`,
      `src/operators/orderBy.ts#orderByWithFractionalIndex`,
      `src/operators/groupedOrderBy.ts#groupedOrderByWithFractionalIndex`,
      `src/operators/ordered-window.ts#createOrderedWindow`,
    ],
    histories: {
      arbitrary: supportHistoryArbitrary,
      runs: 100,
      fixedSeeds: [409033],
      states: [
        ...retirementConstructions.flatMap(({ enters }) => enters),
        ...continuationCases.map(continuationState),
        ...specialKeyStates,
        `size getter returned`,
        `load empty window`,
        `mixed batch below cutoff`,
        {
          name: `mixed batch at or above cutoff`,
          probe: `db-ivm#topk-occupied-merge`,
        },
        `retained rows reentered`,
        `multiple new rows in an occupied gap`,
        `occupied tail batch`,
        `comparator moved window`,
        `omitted options`,
        `ordered omitted options`,
        `default equal-time Date ties`,
        `grouped default equal-time Date ties`,
        `default same-reference ties`,
        ...(name === `grouped` ? [`grouped size ignores predicates`] : []),
        `custom hook`,
        `immediate native result`,
        `grouped hook isolation`,
        `grouped prototype hook before construction`,
        `raw prototype hook before construction`,
        `grouped prototype hook after construction`,
        `raw prototype hook after construction`,
        `window move work`,
        `raw grouped bound accessors`,
        `raw ungrouped unrelated getter`,
        `grouped accessor`,
        `ordered accessor`,
        `ordered extra own group option`,
        `ordered extra inherited group option`,
        `grouped ordered two-group option`,
        `grouped ordered inherited group option`,
        `grouped ordered accessor`,
        ...(name === `array` ? countsPrefixCases.map(countsPrefixState) : []),
      ],
      constructed: supportConstructions.constructed,
      fixed: [
        {
          name: `retire, interleave, one-key turn and append`,
          history: {
            steps: Array.from({ length: 9 }, () => ({
              slot: 0,
              support: 0,
              offset: 0,
              limit: 0,
            })),
            batch: {
              count: 24,
              offset: 0,
              moveDuringCompare: false,
              keyKind: `number`,
              unlimited: true,
              retirement: { placement: `interior first`, singletonGroup: 0 },
            },
          },
        },
        {
          name: `raw prototype replacement stays outside a grouped batch`,
          history: {
            steps: [{ slot: 0, support: 0, offset: 1, limit: 0 }],
            batch: { count: 20, offset: 0, moveDuringCompare: false },
          },
        },
        {
          name: `support and boundary history`,
          history: { steps: boundaryHistory, batch: null },
        },
        {
          name: `ungrouped ordered window ignores extra grouping options`,
          history: {
            steps: Array.from({ length: 7 }, (_, slot) => ({
              slot: slot % keys.length,
              support: 1,
              offset: 0,
              limit: 0,
            })),
            batch: null,
          },
        },
        ...(name === `array`
          ? ([`same key`, `different key`] as const).map((target) => ({
              name: `counts prefix singleton retirement readmits ${target}`,
              history: {
                steps: [{ slot: 0, support: 0, offset: 0, limit: 0 }],
                batch: null,
                countsPrefix: {
                  mode: `retire and readmit` as const,
                  target,
                  limit: 1,
                  offset: 0,
                  support: 1,
                  replacementSupport: 1,
                  rank: 10,
                  nonce: 0,
                },
              },
            }))
          : []),
      ],
    },
    model: supportReferences,
    predict: ({ batch }) => ({
      [`mixed batch at or above cutoff`]: batch !== null,
    }),
    driver: (supportHistory, observe) => {
      const { steps, batch: batchInput } = supportHistory
      if (name === `array`) checkCountsPrefixReceiver(supportHistory, observe)
      checkSpecialKeyReceivers(steps, observe)
      checkAccessorReceivers(steps, observe)
      checkRawReceivers(steps, observe, batchInput)
      if (batchInput) {
        const { count, offset } = batchInput
        const graph = new D2()
        type BatchKey = number | string
        const input = graph.newInput<[BatchKey, Row]>()
        const recorder = topKRecorder(observe)
        const groups = name === `grouped` ? [0, 1] : [0]
        const groupOf = (key: number) =>
          ((key % groups.length) + groups.length) % groups.length
        // Numeric fixture ranks remain the independent reference. The codec
        // only chooses authored public keys; it is not production ordering.
        const ranksByKey = new Map<BatchKey, number>()
        const keyFor = (rank: number): BatchKey => {
          const stringKey =
            batchInput.keyKind === `string` ||
            (batchInput.keyKind === `mixed` &&
              Math.floor(rank / groups.length) % 2 !== 0)
          const key = stringKey ? `batch:${rank}` : rank
          ranksByKey.set(key, rank)
          return key
        }
        const groupOfKey = (key: BatchKey) =>
          groupOf(ranksByKey.get(key) ?? Number.NaN)
        const relations = groups.map(
          () => new TopKRelation<BatchKey>(recorder.record),
        )
        const present = new Set<number>()
        let size!: (counts?: (row: unknown) => boolean) => number
        let extractions = 0
        let comparisons = 0
        const width = batchInput.unlimited ? Infinity : 24
        let window: Window = { offset, limit: width }
        let move!: (options: PgWindow) => void
        let moveDuringCompare = false
        // Remember an index while source support remains positive, including
        // cuts where that row is outside the selected window.
        const knownIndices = groups.map(() => new Map<number, string>())
        const extract = (row: Row) => {
          extractions++
          return row.id
        }
        const options = {
          offset,
          limit: width === Infinity ? null : width,
          comparator: (left: number, right: number) => {
            comparisons++
            if (
              moveDuringCompare &&
              (left <= -170 * groups.length || right <= -170 * groups.length)
            ) {
              moveDuringCompare = false
              window = { ...window, offset: window.offset + 1 }
              move({ offset: window.offset })
              observe(`reach`, `comparator moved window`)
            }
            return left - right
          },
          setSizeCallback: (getSize: () => number) => {
            size = getSize
          },
          setWindowFn: (fn: typeof move) => {
            move = fn
          },
        }
        const ordered =
          name === `grouped`
            ? groupedOrderByWithFractionalIndex<[BatchKey, Row], number>(
                extract,
                { ...options, groupKeyFn: groupOfKey },
              )
            : orderByWithFractionalIndex<[BatchKey, Row], number>(
                extract,
                options,
              )
        input.pipe(
          ordered,
          output((message) => {
            for (const entry of message.getInner()) {
              relations[groupOfKey(entry[0][0])]!.add([entry])
            }
          }),
        )
        graph.finalize()

        // A legal graph input must drain successfully. Record runtime failures
        // as an observation so the comparison judges the completion law too.
        const drain = () => {
          try {
            graph.run()
            return true
          } catch (error) {
            recorder.record(
              `legal graph drain completed`,
              String(error),
              `completed`,
            )
            return false
          }
        }
        const batch = (add: Array<number>, remove: Array<number>) => {
          const priorExtractions = extractions
          const changes: Array<[[BatchKey, Row], number]> = []
          for (const key of add) {
            present.add(key)
            changes.push([[keyFor(key), { id: -key, value: `row` }], 1])
          }
          for (const key of remove) {
            present.delete(key)
            knownIndices[groupOf(key)]!.delete(key)
            changes.push([[keyFor(key), { id: -key, value: `row` }], -1])
          }
          input.sendData(new MultiSet(changes))
          if (!drain()) return false
          checkSelected()
          recorder.record(
            `extract only admitted and retracted rows`,
            extractions - priorExtractions,
            add.length + remove.length,
          )
          return true
        }
        const readSize = (counts?: (row: unknown) => boolean): unknown => {
          try {
            return size(counts)
          } catch (error) {
            return { error: String(error) }
          }
        }
        const checkSelected = () => {
          let expectedSize = 0
          for (const group of groups) {
            const relation = relations[group]!
            const selected = [...present]
              .filter((key) => groupOf(key) === group)
              .sort((a, b) => b - a)
              .slice(window.offset, window.offset + window.limit)
            expectedSize += selected.length
            if (name === `array`) {
              const leading = Math.floor(selected.length / 2)
              const boundary = selected[leading]
              recorder.record(
                `empty leading prefix`,
                readSize(() => false),
                0,
              )
              recorder.record(
                `complete leading prefix`,
                readSize(() => true),
                selected.length,
              )
              recorder.record(
                `leading window size`,
                readSize(
                  (row) =>
                    boundary !== undefined && (row as Row).id < -boundary,
                ),
                leading,
              )
            }
            relation.expectRows(
              selected.map((key) => [keyFor(key), -key, `row`]),
            )
            const indices = relation.indicesByKey()
            for (const key of selected) {
              const previous = knownIndices[group]!.get(key)
              if (previous !== undefined) {
                recorder.record(
                  `surviving fractional index`,
                  indices.get(keyFor(key)),
                  previous,
                )
              }
              knownIndices[group]!.set(key, indices.get(keyFor(key))!)
            }
          }
          recorder.record(`reported window size`, readSize(), expectedSize)
          if (name === `grouped`) {
            // The grouped API supplies a parameterless aggregate getter. Extra
            // JavaScript predicates therefore leave both groups' selected count
            // unchanged, unlike the ungrouped getter's leading-prefix contract.
            recorder.record(
              `grouped size ignores false predicate`,
              readSize(() => false),
              expectedSize,
            )
            recorder.record(
              `grouped size ignores partial predicate`,
              readSize((row) => (row as Row).id % groups.length === 0),
              expectedSize,
            )
            if (expectedSize > 0 && groups.length === 2)
              observe(`reach`, `grouped size ignores predicates`)
          }
        }

        const keysFor = (ranks: Array<number>) =>
          ranks.flatMap((rank) =>
            groups.map((group) => rank * groups.length + group),
          )
        const initial = Array.from(
          { length: count },
          (_, i) => 100 + 2 * i + (i >= 5 ? 2 + 2 * (count % 3) : 0),
        )
        recorder.at(`initial batch`)
        const initialBatchKeys = keysFor(initial)
        if (batch(initialBatchKeys, []) === false) return
        observe(`reach`, `load empty window`)
        recorder.diagnostic(`initial load comparisons`, {
          comparisons,
          rows: initialBatchKeys.length,
        })
        if (batchInput.retirement) {
          const { placement } = batchInput.retirement
          const singletonGroup =
            batchInput.retirement.singletonGroup % groups.length
          const retired = initial.slice(2, -2)
          const first =
            placement === `interior first`
              ? retired.slice(0, 16)
              : Array.from({ length: 16 }, (_, rank) => rank)
          const second = Array.from(
            { length: 16 + (steps.length % 9) },
            (_, rank) => (placement === `interior first` ? 0 : 50) + rank,
          )
          // Learn all supported indices and reveal hidden damage after every
          // input. Restoring the requested window uses the same move/drain cut.
          const reveal = (checkpoint: string) => {
            const requested = window
            recorder.at(checkpoint)
            window = { offset: 0, limit: Infinity }
            move({ offset: 0, limit: null })
            if (!drain()) return false
            checkSelected()
            window = requested
            move({
              offset: window.offset,
              limit: window.limit === Infinity ? null : window.limit,
            })
            if (!drain()) return false
            checkSelected()
            return true
          }
          if (!reveal(`seed rows revealed before retirement`)) return
          // The first two and last two seed rows survive. Rows 100 and 102 stay
          // valid targets for the original mixed turns that still follow.
          recorder.at(`retire source rows before occupied admissions`)
          if (!batch([], keysFor(retired))) return
          if (!reveal(`retained anchors revealed after retirement`)) return
          recorder.at(`first occupied admissions after retirement`)
          if (!batch(keysFor(first), [])) return
          if (!reveal(`first occupied admissions revealed`)) return
          recorder.at(`one-key turn between occupied admissions`)
          // keysFor([500]) would contain two tuples in the grouped receiver.
          // This turn must reach the genuine singleton input path in either group.
          if (!batch([500 * groups.length + singletonGroup], [])) return
          if (!reveal(`one-key turn revealed`)) return
          recorder.at(`second occupied admissions after one-key turn`)
          if (!batch(keysFor(second), [])) return
          if (!reveal(`second occupied admissions revealed`)) return
          if (first.length >= 16 && retired.length > first.length + 1)
            observe(
              `reach`,
              retirementState({
                placement,
                keyKind: batchInput.keyKind ?? `number`,
                unlimited: batchInput.unlimited ?? false,
                singletonGroup,
              }),
            )
        }
        recorder.at(`small mixed batch`)
        if (batch(keysFor([101, 103]), keysFor([100])) === false) return
        observe(`reach`, `mixed batch below cutoff`)
        recorder.at(`large mixed batch`)
        moveDuringCompare = batchInput.moveDuringCompare
        if (
          batch(
            keysFor([
              ...Array.from({ length: 5 }, (_, i) => 170 + i),
              ...Array.from({ length: 6 }, (_, i) => 105 + 2 * i),
              ...Array.from({ length: 5 }, (_, i) => 80 + i),
            ]),
            keysFor([102]),
          ) === false
        )
          return
        observe(`reach`, `multiple new rows in an occupied gap`)
        // Keep a later occupied batch larger than the mixed batch. Moving the
        // internal cutoff must still permit genuine bulk-merge reach; the row,
        // extraction and mutation-work laws judge the earlier batch's result.
        recorder.at(`subsequent occupied batch`)
        if (
          batch(
            keysFor(Array.from({ length: 17 }, (_, rank) => 180 + rank)),
            [],
          ) === false
        )
          return
        if (batchInput.continuation === `occupied edit`) {
          recorder.at(`small edit after occupied bulk`)
          const add =
            batchInput.edit === `remove` ? [] : keysFor([220 + (count % 5)])
          const remove = batchInput.edit === `insert` ? [] : keysFor([181])
          if (batch(add, remove) === false) return
          observe(
            `reach`,
            continuationState({
              continuation: batchInput.continuation,
              keyKind: batchInput.keyKind ?? `number`,
              unlimited: batchInput.unlimited ?? false,
              edit: batchInput.edit ?? `mixed`,
            }),
          )
        }
        // Reveal every retained row on the same graph. A fresh graph cannot
        // observe index churn that happened while a row was hidden.
        recorder.at(`retained rows reentered`)
        window = { offset: 0, limit: Infinity }
        move({
          ...window,
          limit: window.limit === Infinity ? null : window.limit,
        })
        if (!drain()) return
        checkSelected()
        observe(`reach`, `retained rows reentered`)
        window = { offset, limit: width }
        move({
          ...window,
          limit: window.limit === Infinity ? null : window.limit,
        })
        if (!drain()) return
        checkSelected()
        recorder.at(`grow occupied tail`)
        const tailStart = -512 - count
        if (
          batch(
            keysFor(Array.from({ length: -tailStart }, (_, i) => -i - 1)),
            [],
          ) === false
        )
          return
        let tailOrigin = tailStart
        if (batchInput.continuation === `small tail`) {
          recorder.at(`small edits before tail bulk`)
          const add =
            batchInput.edit === `remove` ? [] : keysFor([tailStart - 1])
          const remove =
            batchInput.edit === `insert` ? [] : keysFor([tailStart])
          if (batch(add, remove) === false) return
          if (add.length) tailOrigin--
        }
        recorder.at(`occupied tail batch`)
        const before = comparisons
        const tail = keysFor(
          Array.from(
            { length: 16 + (count % 9) },
            (_, i) => tailOrigin - i - 1,
          ),
        )
        if (batch(tail, []) === false) return
        // Keep algorithm measurements visible without prescribing a constant
        // comparison budget. Runtime benchmarks judge the optimization goal.
        recorder.diagnostic(`tail comparisons`, {
          comparisons: comparisons - before,
          added: tail.length,
          present: present.size,
        })
        observe(`reach`, `occupied tail batch`)
        if (batchInput.continuation === `small tail`)
          observe(
            `reach`,
            continuationState({
              continuation: batchInput.continuation,
              keyKind: batchInput.keyKind ?? `number`,
              unlimited: batchInput.unlimited ?? false,
              edit: batchInput.edit ?? `mixed`,
            }),
          )
        // The front window cannot judge newly appended hidden rows. Reveal
        // them before this graph is discarded, using the same model and check.
        recorder.at(`tail rows revealed`)
        window = { offset: 0, limit: Infinity }
        move({
          ...window,
          limit: window.limit === Infinity ? null : window.limit,
        })
        if (!drain()) return
        checkSelected()
      }
      const graph = new D2()
      const input = graph.newInput<[Key, Row]>()
      const recorder = topKRecorder(observe)
      const relation = new TopKRelation<Key>(recorder.record)
      const counts = new Map<Key, number>()
      let window = { offset: 0, limit: 3 }
      let size!: () => number
      let move!: (options: PgWindow) => void
      const rowFor = (key: Key): Row => ({
        id: 10 - keys.indexOf(key),
        value: `tie`,
      })
      input.pipe(
        operator(() => 0, {
          ...window,
          setSizeCallback: (getSize) => {
            size = getSize
          },
          setWindowFn: (setWindow) => {
            move = setWindow
          },
        }),
        output((message) => relation.add(message.getInner())),
      )
      graph.finalize()
      recorder.record(`size callback installed`, typeof size, `function`)
      expect(size).toBeTypeOf(`function`)
      recorder.record(`move callback installed`, typeof move, `function`)
      expect(move).toBeTypeOf(`function`)
      const check = (checkpoint: `input` | `move`, step: number): boolean => {
        recorder.at(checkpoint)
        const selected = selectedWindowKeys(
          orderedKeys.filter((key) => (counts.get(key) ?? 0) > 0),
          window,
        )
        const assertAt = (
          observation: `rows` | `size`,
          assertion: () => void,
        ): boolean => {
          try {
            assertion()
            return true
          } catch (error) {
            firstFailure ??= {
              observation,
              checkpoint,
              step,
              steps: [...steps],
              message: error instanceof Error ? error.message : String(error),
            }
            // A smaller history is a replay only if it violates the
            // same observation at the same graph-run checkpoint.
            if (
              firstFailure.observation === observation &&
              firstFailure.checkpoint === checkpoint
            ) {
              if (error instanceof Error)
                error.message += `\nOriginal ${firstFailure.observation} mismatch after ${firstFailure.checkpoint} run at step ${firstFailure.step}: ${firstFailure.message}; generated history: ${JSON.stringify(firstFailure.steps)}`
              throw error
            }
            return false
          }
        }
        if (
          !assertAt(`rows`, () =>
            relation.expectRows(
              selected.map((key) => [key, rowFor(key).id, `tie`]),
            ),
          )
        )
          return false
        return assertAt(`size`, () => {
          const actualSize = readSelectedSize(size)
          recorder.record(`size`, actualSize, selected.length)
          expect(actualSize).toBe(selected.length)
        })
      }
      // Fix positivity crossings before every generated history.
      const history = [1, 2, 1, 0, 2, 1, 0].map((support) => ({
        slot: 0,
        support,
        offset: 0,
        limit: 3,
      }))
      for (const [index, action] of [...history, ...steps].entries()) {
        const key = keys[action.slot]!
        const weight = action.support - (counts.get(key) ?? 0)
        counts.set(key, action.support)
        input.sendData(new MultiSet([[[key, rowFor(key)], weight]]))
        graph.run()
        if (!check(`input`, index)) return
        window = { offset: action.offset, limit: action.limit }
        move({
          ...window,
          limit: window.limit === Infinity ? null : window.limit,
        })
        graph.run()
        if (!check(`move`, index)) return
      }
    },
    check: (history, trace, references) =>
      checkSupportComparisons(history, trace, references, name === `array`),
    calibrations: [
      ...supportConstructions.calibrations,
      ...(name === `array`
        ? [
            {
              name: `rejects a counts prefix above its unchanged capacity`,
              law: countsPrefixBoundLaw,
              history: {
                constructed: countsPrefixState({
                  mode: `retain support`,
                  target: `same key`,
                  limit: 1,
                }),
              },
              corrupt: (trace: ReadonlyArray<Observation>) =>
                trace.map((entry) => {
                  if (entry.checkpoint !== countsPrefixReturnCheckpoint)
                    return entry
                  const value = entry.value as CountsPrefixReturn
                  return {
                    ...entry,
                    value: {
                      ...value,
                      outcome: { kind: `returned`, value: value.limit + 1 },
                    },
                  }
                }),
            },
            {
              name: `rejects a counts prefix product exception`,
              law: countsPrefixCompletionLaw,
              history: {
                constructed: countsPrefixState({
                  mode: `retain support`,
                  target: `same key`,
                  limit: 1,
                }),
              },
              corrupt: (trace: ReadonlyArray<Observation>) =>
                trace.map((entry) =>
                  entry.checkpoint === countsPrefixReturnCheckpoint
                    ? {
                        ...entry,
                        value: {
                          ...(entry.value as CountsPrefixReturn),
                          outcome: {
                            kind: `threw`,
                            name: `TypeError`,
                            message: `counts receiver failed`,
                          },
                        },
                      }
                    : entry,
                ),
            },
          ]
        : []),
      ...([`occupied edit`, `small tail`] as const).map((continuation) => {
        const checkpoint =
          continuation === `occupied edit`
            ? `small edit after occupied bulk`
            : `tail rows revealed`
        return {
          name: `rejects lost rows after ${continuation}`,
          law: `selected rows at ${checkpoint}`,
          history: {
            constructed: continuationState({
              continuation,
              keyKind: `number`,
              unlimited: true,
              edit: `mixed`,
            }),
          },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((item) => {
              const comparison = item.value as {
                law?: string
                actual?: Array<unknown>
              }
              return comparison.law === `selected rows at ${checkpoint}`
                ? {
                    ...item,
                    value: {
                      ...comparison,
                      actual: comparison.actual!.slice(1),
                    },
                  }
                : item
            }),
        }
      }),
      {
        name: `rejects an exceptional selected-size observation`,
        law: `size at special numeric positive zero raw: input 0`,
        history: { constructed: `load and interleave signed batches` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const comparison = entry.value as { law?: string }
            return comparison.law ===
              `size at special numeric positive zero raw: input 0`
              ? {
                  ...entry,
                  value: {
                    ...comparison,
                    actual: { threw: true, kind: `TypeError` },
                  },
                }
              : entry
          }),
      },
      ...[
        {
          name: `rejects omission of a reinserted NaN key`,
          checkpoint: `special numeric positive zero raw ranked: move 6`,
          corruptRows: (rows: Array<[string, number, string]>) =>
            rows.filter((row) => row[1] !== 0),
        },
        {
          name: `rejects reversed UTF-16 key order`,
          checkpoint: `special Unicode surrogates raw: input 4`,
          corruptRows: (rows: Array<[string, number, string]>) =>
            [...rows].reverse(),
        },
      ].map(({ name: calibrationName, checkpoint, corruptRows }) => ({
        name: calibrationName,
        law: `selected rows at ${checkpoint}`,
        history: {
          constructed: `special scalar keys withdraw and reenter beside peers`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const comparison = entry.value as {
              law?: string
              actual?: unknown
            }
            return comparison.law === `selected rows at ${checkpoint}`
              ? {
                  ...entry,
                  value: {
                    ...comparison,
                    actual: corruptRows(
                      comparison.actual as Array<[string, number, string]>,
                    ),
                  },
                }
              : entry
          }),
      })),
      {
        name: `rejects reversed equal-time Date ties`,
        law: `selected rows at default equal-time Date ties: input 1`,
        history: { constructed: `default value ties use row-key order` },
        corrupt: (trace) =>
          trace.map((entry) => {
            const comparison = entry.value as {
              law?: string
              actual?: unknown
            }
            return comparison.law ===
              `selected rows at default equal-time Date ties: input 1`
              ? {
                  ...entry,
                  value: {
                    ...comparison,
                    actual: [
                      ...(comparison.actual as Array<unknown>),
                    ].reverse(),
                  },
                }
              : entry
          }),
      },
    ],
  })
})

// The default-comparator receiver shares the signed support model and the
// unchanged history grammar. Its occupied batches are independent of the
// original property's batch option and probe prediction, so they register a
// separate receiving property in this same oracle owner.
const defaultConstructions = requireSupportReach([
  ...defaultMembershipKinds.map((kind, selected) => ({
    name: `default ${kind} preserves support`,
    enters: [
      `default ${kind} membership`,
      `default ${kind} grouped membership`,
    ],
    build: ({
      steps,
      batch,
    }: {
      steps: Array<Step>
      batch: {
        count: number
        offset: number
        moveDuringCompare: boolean
      } | null
    }) => ({
      steps: [
        ...[0, 1, 2, 0].map((slot, index) => ({
          slot,
          support: index === 3 ? 0 : 1,
          offset: selected,
          limit: steps[0]!.limit,
        })),
        ...steps.slice(0, 31),
      ],
      batch,
    }),
  })),
  ...extractorReceiverFields.map((field, slot) => ({
    name: `extractor receiver ${field} writes preserve authored selection`,
    enters: [
      extractorReceiverState(field, false),
      extractorReceiverState(field, true),
    ],
    build: ({ steps, batch }: SupportHistory) => ({
      steps: [
        { ...steps[0]!, slot, offset: 0, limit: 2 },
        ...steps.slice(0, 34),
      ],
      batch,
    }),
  })),
])
oracleProperty<SupportHistory, Array<unknown>>({
  id: `ivm.topk-default-support`,
  law: {
    statement: `Every full-window default-order graph cut contains exactly the positive-support keyed rows with unit indexed output, and each continuously supported row retains its fractional index. Numeric-rank receiving windows also obey the general authored rank-selection law: irrelevant extractor receiver writes issue no registered window move or row command and cannot change their selection.`,
    authority: `The existing top-K signed support/window contract and stable fractional-index law; db-ivm CHANGELOG #957; pr-2116-confirmed-fixes.md's key-conservation rule without a mixed-kind ordering policy; AGENTS.md's encapsulation rule keeps internal data structures private.`,
    limits: `Six full-window sort-value families plus numeric-rank finite windows with conditional receiver writes to five fields, ungrouped and one-group orderBy factories, bounded occupied batches and generated support changes. No mixed-kind relative order or extractor receiver identity is prescribed.`,
  },
  work: { ratio: 1 },
  owns: [
    `src/operators/topKState.ts`,
    `src/operators/topKWithFractionalIndex.ts`,
    `src/operators/orderBy.ts#orderByWithFractionalIndex`,
    `src/operators/groupedOrderBy.ts`,
  ],
  histories: {
    arbitrary: supportHistoryArbitrary,
    runs: 100,
    fixedSeeds: [409033],
    states: [
      ...defaultMembershipKinds.flatMap((kind) => [
        `default ${kind} membership`,
        `default ${kind} grouped membership`,
      ]),
      ...extractorReceiverFields.flatMap((field) => [
        extractorReceiverState(field, false),
        extractorReceiverState(field, true),
      ]),
    ],
    constructed: defaultConstructions.constructed,
    fixed: [
      {
        name: `irrelevant limit receiver write preserves the three authored rows`,
        history: {
          steps: [{ slot: 0, support: 1, offset: 0, limit: 2 }],
          batch: null,
        },
      },
      {
        name: `coercively equal values retain the other source key`,
        history: {
          steps: [
            { slot: 0, support: 1, offset: 0, limit: 0 },
            { slot: 1, support: 1, offset: 0, limit: 0 },
            { slot: 2, support: 1, offset: 0, limit: 0 },
            { slot: 0, support: 0, offset: 0, limit: 0 },
          ],
          batch: null,
        },
      },
    ],
  },
  model: topKReferences,
  driver: ({ steps }, observe) => {
    checkDefaultMembershipReceivers(steps, observe)
    checkExtractorReceiverWrites(steps, observe)
  },
  check: checkSupportComparisons,
  calibrations: [
    ...defaultConstructions.calibrations,
    {
      name: `rejects a missing default-order supported row`,
      law: `supported members at default numeric string membership: input 0`,
      history: { constructed: `default numeric string preserves support` },
      corrupt: (trace) =>
        trace.map((entry) => {
          const comparison = entry.value as {
            law?: string
            actual?: unknown
          }
          return comparison.law ===
            `supported members at default numeric string membership: input 0`
            ? { ...entry, value: { ...comparison, actual: [] } }
            : entry
        }),
    },
    {
      name: `rejects churn of a continuously supported row index`,
      law: `retained fractional index at default numeric string membership: input 1`,
      history: { constructed: `default numeric string preserves support` },
      corrupt: (trace) =>
        trace.map((entry) => {
          const comparison = entry.value as { law?: string; actual?: unknown }
          return comparison.law ===
            `retained fractional index at default numeric string membership: input 1`
            ? { ...entry, value: { ...comparison, actual: `changed index` } }
            : entry
        }),
    },
  ],
})

/**
 * LIMIT and OFFSET each use PostgreSQL numeric-literal bigint conversion:
 * choose the nearest integer, resolve an exact half away from zero, then
 * reject negative counts and bigint overflow. Omitted initial values and SQL
 * NULL mean unlimited LIMIT or zero OFFSET; omitted move fields inherit.
 * NaN and numeric infinities reject. Decision by Kyle Mathews (GitHub
 * KyleAMathews), 2026-12-01. This supersedes the older raw negative/infinite
 * rank policy. Unlimited LIMIT remains an internal model value, not an
 * authored numeric Infinity. Direct count conversion preserves SQL NULL and
 * omission before an operator interprets either default; the helper return
 * therefore keeps those two accepted inputs distinct.
 *
 * topKWithFractionalIndex(compare, { limit: 0.5 }) // → one selected row
 * move({ offset: -0.5 }) // → RangeError, prior window remains usable
 * move({ offset: -0.25, limit: null }) // → offset zero, unlimited rows
 *
 * The model chooses the nearest neighboring integer by distance and checks
 * that exact integer against PostgreSQL's bigint range. Histories cross both
 * fields, half boundaries and their adjacent doubles, partial options, source
 * edits, empty sources, and true/false/proper prefixes. Rejection is checked
 * before and after graph drain, including empty publications, and a valid
 * partial next use distinguishes a rejected combined move from partial state
 * mutation. These are D2 operator cuts; provider and framework error timing
 * belong to their receiving oracles.
 */
type PgWindow = { offset?: number | null; limit?: number | null }
type PgWindowHistory = {
  installed: number
  fraction: number
  extra: number | null | undefined
}
const pgWindowHistory = fc.record({
  installed: fc.integer({ min: 0, max: keys.length }),
  fraction: fc.integer({ min: 1, max: 3 }),
  extra: fc.oneof(fc.double(), fc.constant(null), fc.constant(undefined)),
})
const pgWindowExample: PgWindowHistory = {
  installed: 3,
  fraction: 1,
  extra: 0,
}

// The two existing authored defaults stay distinct at the converter return.
// Their boundary constructions retain generated row counts and nearby numeric
// counts. Keep the construction obligation on every generated builder output.
const pgDirectCountStates = [
  {
    value: null,
    state: `direct SQL null count preserved`,
    construction: `count boundary SQL null count`,
  },
  {
    value: undefined,
    state: `direct omitted count preserved`,
    construction: `count boundary omitted count`,
  },
] as const
const requiredPgCountStates = new WeakMap<object, ReadonlyArray<string>>()
function pgCountReceivingStates(
  profile: PgWindowProfile,
  value: number | null | undefined,
): Array<string> {
  return profile === `partial`
    ? pgDirectCountStates
        .filter((state) => Object.is(value, state.value))
        .map((state) => state.state)
    : []
}
function checkPgWindowComparisons(
  history: PgWindowHistory,
  trace: ReadonlyArray<Observation>,
  references: Array<unknown>,
): Verdict {
  const result = checkTopKComparisons(history, trace, references)
  if (result.kind !== `pass`) return result
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  for (const state of requiredPgCountStates.get(history) ?? []) {
    const mismatch = differs(
      `constructed states`,
      `constructed count receiving reach`,
      reached.has(state),
      true,
    )
    if (mismatch) return mismatch
  }
  return pass
}

// This reference searches neighboring integers, rather than reproducing the
// production rounding primitive or its admission guard. BigInt keeps range
// judgment exact even above Number.MAX_SAFE_INTEGER.
function pgCountReference(value: number): number | undefined {
  if (!Number.isFinite(value)) return undefined
  const nearest = [Math.floor(value), Math.ceil(value)].reduce((a, b) => {
    const distance = Math.abs(value - a) - Math.abs(value - b)
    return distance < 0
      ? a
      : distance > 0
        ? b
        : Math.abs(a) > Math.abs(b)
          ? a
          : b
  })
  const exact = BigInt(nearest)
  return exact < 0n || exact > 9223372036854775807n ? undefined : Number(exact)
}
function pgWindowReference(authored: PgWindow): Window | undefined {
  const offset = authored.offset == null ? 0 : pgCountReference(authored.offset)
  const limit =
    authored.limit == null ? Infinity : pgCountReference(authored.limit)
  return offset === undefined || limit === undefined
    ? undefined
    : { offset, limit }
}
// Each construction selects one count boundary, retaining generated source
// cardinality and valid next-use counts. Every campaign reaches each class;
// the full matrix is not repeated inside every generated history.
const pgCountBoundaries = [
  { state: `NaN count`, value: NaN },
  { state: `omitted count`, value: undefined },
  { state: `SQL null count`, value: null },
  { state: `negative infinite count`, value: -Infinity },
  { state: `negative integer count`, value: -1 },
  { state: `below negative half`, value: -0.5000000000000001 },
  { state: `negative half`, value: -0.5 },
  { state: `above negative half`, value: -0.49999999999999994 },
  { state: `negative zero count`, value: -0 },
  { state: `zero count`, value: 0 },
  { state: `below positive half`, value: 0.49999999999999994 },
  { state: `positive half`, value: 0.5 },
  { state: `above positive half`, value: 0.5000000000000001 },
  { state: `large half count`, value: 2 ** 52 - 0.5 },
  { state: `large integer count`, value: 2 ** 52 },
  { state: `safe integer maximum`, value: Number.MAX_SAFE_INTEGER },
  { state: `safe integer neighbor one`, value: Number.MAX_SAFE_INTEGER - 1 },
  { state: `safe integer neighbor two`, value: Number.MAX_SAFE_INTEGER - 2 },
  { state: `largest representable bigint count`, value: 2 ** 63 - 1024 },
  { state: `bigint overflow count`, value: 2 ** 63 },
  { state: `positive infinite count`, value: Infinity },
] as const
function pgWindowStates(profile: PgWindowProfile) {
  return [
    `rounded count admitted`,
    `SQL null reset unlimited window`,
    ...(profile === `initial infinite` || profile === `negative`
      ? [`invalid construction rejected`]
      : []),
    ...(profile !== `initial infinite`
      ? [
          `invalid move rejected before publication`,
          `rejected move preserved partial next use`,
          `source edit after rejection`,
        ]
      : []),
  ]
}
type PgWindowProfile =
  | `offset`
  | `width`
  | `partial`
  | `demand`
  | `infinite`
  | `initial infinite`
  | `negative`

function drivePgWindow(
  history: PgWindowHistory,
  operator: RowTopKFactory,
  receiver: string,
  profile: PgWindowProfile,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const recorder = topKRecorder(observe)
  const edges: Array<number | null | undefined> = [history.extra, -0.5, 0.5]
  const errorName = (error: unknown) =>
    error instanceof Error
      ? error.name
      : error === undefined
        ? undefined
        : typeof error
  const rowFor = (key: Key): Row => ({
    id: 10 - keys.indexOf(key),
    value: `tie`,
  })

  // Construction admission precedes registered callbacks and publication,
  // including in a graph with no installed groups. Every generated history
  // reconstructs both sign/overflow rejects and nearby accepted counts.
  if (profile === `initial infinite` || profile === `negative`)
    for (const field of [`offset`, `limit`] as const) {
      for (const value of profile === `negative`
        ? edges.filter((edge) => typeof edge === `number` && edge < 0)
        : edges) {
        const initial: PgWindow =
          field === `offset`
            ? { offset: value, limit: history.fraction + 0.5 }
            : { offset: 0.5, limit: value }
        const expected = pgWindowReference(initial)
        const graph = new D2()
        const input = graph.newInput<[Key, Row]>()
        const relation = new TopKRelation<Key>(recorder.record)
        let callbacks = 0
        let constructionMove: unknown
        let publications = 0
        let size: ((counts?: (value: unknown) => boolean) => number) | undefined
        let error: unknown
        let returned = false
        recorder.at(`${field} construction ${String(value)}`)
        try {
          input.pipe(
            operator(() => 0, {
              ...initial,
              setSizeCallback: (getSize: typeof size) => {
                callbacks++
                size = getSize
              },
              setWindowFn: (setWindow) => {
                callbacks++
                constructionMove = setWindow
              },
            } as TopKWithFractionalIndexOptions<Key, Row>),
            output((message) => {
              publications++
              relation.add(message.getInner())
            }),
          )
          returned = true
        } catch (caught) {
          error = caught
        }
        recorder.record(
          `count operation returned`,
          returned,
          expected !== undefined,
        )
        recorder.record(
          `count admission`,
          errorName(error),
          expected ? undefined : `RangeError`,
        )
        if (!expected) {
          recorder.record(`rejection precedes callbacks`, callbacks, 0)
          recorder.record(`rejection precedes publication`, publications, 0)
          if (error instanceof RangeError)
            observe(`reach`, `invalid construction rejected`)
        } else {
          recorder.record(`accepted callbacks`, callbacks, 2)
          recorder.record(`accepted size getter`, typeof size, `function`)
          recorder.record(
            `accepted window setter`,
            typeof constructionMove,
            `function`,
          )
          if (!returned || !size) continue
          graph.finalize()
          const present = orderedKeys.slice(0, history.installed)
          input.sendData(
            new MultiSet(present.map((key) => [[key, rowFor(key)], 1])),
          )
          graph.run()
          const selected = selectedWindowKeys(present, expected)
          relation.expectRows(
            selected.map((key) => [key, rowFor(key).id, `tie`]),
          )
          recorder.record(
            `initial size`,
            readSelectedSize(size),
            selected.length,
          )
          observe(`reach`, `rounded count admitted`)
        }
      }
    }

  if (profile === `partial`) {
    for (const value of edges) {
      recorder.at(`numeric count converter ${String(value)}`)
      const expected =
        typeof value === `number` ? pgCountReference(value) : value
      const accepted = typeof value !== `number` || expected !== undefined
      let actual: unknown
      let error: unknown
      let returned = false
      try {
        actual = normalizeWindowCount(value)
        returned = true
      } catch (caught) {
        error = caught
      }
      recorder.record(`converter returned`, returned, accepted)
      recorder.record(
        `converter admission`,
        errorName(error),
        accepted ? undefined : `RangeError`,
      )
      if (accepted) recorder.record(`normalized count`, actual, expected)
      if (returned)
        for (const state of pgCountReceivingStates(profile, value))
          observe(`reach`, state)
    }
  }

  const graph = new D2()
  const input = graph.newInput<[Key, Row]>()
  const relation = new TopKRelation<Key>(recorder.record)
  const present = orderedKeys.slice(
    0,
    profile === `demand` ? 0 : history.installed,
  )
  let authored: PgWindow = { offset: 0, limit: history.fraction + 1 }
  let window = pgWindowReference(authored)!
  let size!: (counts?: (value: unknown) => boolean) => number
  let move!: (options: PgWindow) => void
  let publications = 0
  input.pipe(
    operator(() => 0, {
      ...authored,
      setSizeCallback: (getSize) => {
        size = getSize
      },
      setWindowFn: (setWindow) => {
        move = setWindow as typeof move
      },
    } as TopKWithFractionalIndexOptions<Key, Row>),
    output((message) => {
      publications++
      relation.add(message.getInner())
    }),
  )
  graph.finalize()
  const send = (key: Key, weight: number) => {
    input.sendData(new MultiSet([[[key, rowFor(key)], weight]]))
    graph.run()
  }
  for (const key of present) send(key, 1)
  observe(`reach`, `rounded count admitted`)
  const checkRows = () => {
    const selected = selectedWindowKeys(present, window)
    relation.expectRows(selected.map((key) => [key, rowFor(key).id, `tie`]))
    const first = selected[0]
    for (const [label, predicate] of [
      [`size`, undefined],
      [`true prefix`, () => true],
      [`false prefix`, () => false],
      [
        `partial prefix`,
        (row: unknown) =>
          first !== undefined && (row as Row).id === rowFor(first).id,
      ],
    ] as const) {
      let prefix = 0
      for (const key of selected) {
        if (predicate && !predicate(rowFor(key))) break
        prefix++
      }
      recorder.record(
        label,
        readSelectedSize(() => size(predicate)),
        receiver.startsWith(`grouped`) && predicate ? selected.length : prefix,
      )
    }
  }
  const tryMove = (options: PgWindow, checkpoint: string) => {
    recorder.at(checkpoint)
    // Undefined fields inherit; NULL remains authored so later partial moves
    // retain its reset meaning. Normalized model values are never public args.
    const proposed = { ...authored }
    if (options.offset !== undefined) proposed.offset = options.offset
    if (options.limit !== undefined) proposed.limit = options.limit
    const expected = pgWindowReference(proposed)
    const before = window
    const publicationsBefore = publications
    let error: unknown
    let returned = false
    try {
      move(options)
      returned = true
    } catch (caught) {
      error = caught
    }
    recorder.record(`move operation returned`, returned, expected !== undefined)
    recorder.record(
      `move admission`,
      errorName(error),
      expected ? undefined : `RangeError`,
    )
    if (expected) {
      authored = proposed
      window = expected
    } else {
      recorder.record(
        `rejected move immediate publication`,
        publications,
        publicationsBefore,
      )
      checkRows()
    }
    graph.run()
    if (!expected) {
      recorder.record(
        `rejected move drained publication`,
        publications,
        publicationsBefore,
      )
      if (error instanceof RangeError && publications === publicationsBefore)
        observe(`reach`, `invalid move rejected before publication`)
    } else if (
      (receiver === `array` || receiver === `grouped`) &&
      (receiver !== `grouped` || present.length > 0) &&
      requestedWindowChanged(before, window)
    ) {
      recorder.record(
        `changed requested demand`,
        publications > publicationsBefore,
        true,
      )
    }
    checkRows()
    return expected !== undefined
  }
  const moveEdges = profile === `initial infinite` ? [] : edges
  for (const field of profile === `offset`
    ? ([`offset`] as const)
    : profile === `width`
      ? ([`limit`] as const)
      : ([`offset`, `limit`] as const)) {
    for (const value of moveEdges) {
      const proposal: PgWindow = { [field]: value }
      if (!pgWindowReference({ ...authored, ...proposal })) {
        // A valid other field must not leak out of a rejected combined move.
        if (field === `offset`) proposal.limit = history.fraction + 3
        else proposal.offset = history.fraction + 2
      }
      const admitted = tryMove(proposal, `${field} moved ${String(value)}`)
      if (!admitted) {
        tryMove(
          field === `offset`
            ? { limit: history.fraction + 0.5 }
            : { offset: 0.5 },
          `${field} partial next use`,
        )
        observe(`reach`, `rejected move preserved partial next use`)
        if (present.length) {
          const key = present.shift()!
          send(key, -1)
          checkRows()
          present.unshift(key)
          send(key, 1)
          checkRows()
        } else {
          const key = orderedKeys[0]
          present.push(key)
          send(key, 1)
          checkRows()
          present.pop()
          send(key, -1)
          checkRows()
        }
        observe(`reach`, `source edit after rejection`)
      }
    }
  }
  tryMove({ offset: 0.5, limit: 0.5 }, `independently rounded half counts`)
  tryMove(
    { offset: history.fraction, limit: 1 },
    `finite before SQL null reset`,
  )
  tryMove({ offset: null, limit: null }, `SQL null reset`)
  tryMove(
    { offset: undefined, limit: undefined },
    `omitted partial bounds inherit`,
  )
  observe(`reach`, `SQL null reset unlimited window`)
  const boundary = pgCountBoundaries.find(({ value }) =>
    Object.is(value, history.extra),
  )
  if (boundary) observe(`reach`, boundary.state)
}

for (const receiver of [
  { name: `array`, operator: topKWithFractionalIndex },
  { name: `grouped`, operator: grouped },
  { name: `ordered`, operator: orderedRows },
  { name: `grouped ordered`, operator: groupedOrderedRows },
]) {
  for (const profile of [
    `offset`,
    `width`,
    `partial`,
    `demand`,
    `infinite`,
    `initial infinite`,
    `negative`,
  ] as const) {
    describe(`PostgreSQL numeric window oracle: ${receiver.name} ${profile}`, () => {
      const histories = {
        arbitrary: pgWindowHistory,
        states: [
          ...pgWindowStates(profile),
          ...pgCountBoundaries.map(({ state }) => state),
          ...(profile === `partial`
            ? pgDirectCountStates.map(({ state }) => state)
            : []),
        ],
        constructed: pgCountBoundaries.map((boundary, index) => ({
          name:
            index === 0
              ? `count boundaries and next use`
              : `count boundary ${boundary.state}`,
          enters: [
            ...pgWindowStates(profile),
            boundary.state,
            ...pgCountReceivingStates(profile, boundary.value),
          ],
          build: (base: PgWindowHistory): PgWindowHistory => {
            const history = {
              ...base,
              installed: Math.max(2, base.installed),
              extra: boundary.value,
            }
            requiredPgCountStates.set(
              history,
              pgCountReceivingStates(profile, boundary.value),
            )
            return history
          },
        })),
        fixed: [
          {
            name: `half counts and bigint boundaries`,
            history: pgWindowExample,
            enters: pgWindowStates(profile),
          },
        ],
      }
      const registration = {
        law: {
          statement: `LIMIT and OFFSET independently round numeric inputs to bigint counts with ties away from zero; rejected construction and moves preserve callbacks, publication, rows, prefix sizes and partial next use.`,
          authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-01: adopt PostgreSQL LIMIT/OFFSET numeric-literal bigint conversion, SQL NULL defaults and atomic rejection.`,
          limits: `Typed scalar keys, fixed payloads, zero to five rows and one group per receiver; no provider acquisition or framework error-timing claim.`,
        },
        work: { ratio: 1 },
        model: topKReferences,
        driver: (
          history: PgWindowHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          drivePgWindow(
            history,
            receiver.operator,
            receiver.name,
            profile,
            observe,
          ),
        check: checkPgWindowComparisons,
        calibrations: [
          ...(profile === `partial`
            ? pgDirectCountStates.map(({ state, construction }) => ({
                name: `rejects missing ${state}`,
                history: { constructed: construction },
                law: `constructed count receiving reach`,
                corrupt: (trace: ReadonlyArray<Observation>) =>
                  trace.filter(
                    (entry) =>
                      entry.checkpoint !== `reach` || entry.value !== state,
                  ),
              }))
            : []),
          {
            name: `rejects missing completion on an admitted no-op`,
            history: { constructed: `count boundaries and next use` as const },
            law: `move operation returned at omitted partial bounds inherit`,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.map((entry) => {
                const value = entry.value as { law?: string }
                return value.law ===
                  `move operation returned at omitted partial bounds inherit`
                  ? { ...entry, value: { ...value, actual: false } }
                  : entry
              }),
          },
          {
            name: `rejects wrong cardinality after omitted bounds`,
            history: { constructed: `count boundaries and next use` as const },
            law: `size at omitted partial bounds inherit`,
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.map((entry) => {
                const value = entry.value as {
                  law?: string
                  expected?: unknown
                }
                return value.law === `size at omitted partial bounds inherit`
                  ? {
                      ...entry,
                      value: { ...value, actual: Number(value.expected) + 1 },
                    }
                  : entry
              }),
          },
          ...(profile === `initial infinite`
            ? [
                {
                  name: `rejects missing completion on accepted construction`,
                  history: {
                    constructed: `count boundary positive half` as const,
                  },
                  law: `count operation returned at offset construction 0.5`,
                  corrupt: (trace: ReadonlyArray<Observation>) =>
                    trace.map((entry) => {
                      const value = entry.value as { law?: string }
                      return value.law ===
                        `count operation returned at offset construction 0.5`
                        ? { ...entry, value: { ...value, actual: false } }
                        : entry
                    }),
                },
                {
                  name: `rejects accepted NaN count`,
                  history: {
                    constructed: `count boundaries and next use` as const,
                  },
                  law: `count admission at offset construction NaN`,
                  corrupt: (trace: ReadonlyArray<Observation>) =>
                    trace.map((entry) => {
                      const value = entry.value as { law?: string }
                      return value.law ===
                        `count admission at offset construction NaN`
                        ? { ...entry, value: { ...value, actual: undefined } }
                        : entry
                    }),
                },
              ]
            : []),
        ],
      }
      if (profile === `negative`) {
        const property =
          receiver.name === `array`
            ? `ivm.topk-negative-window-array`
            : receiver.name === `grouped`
              ? `ivm.topk-negative-window-grouped`
              : // Both ordered receivers register this law, so each has
                // its own cell id.
                oracleCellId(`ivm.topk-negative-window-orderBy`, receiver.name)
        oracleProperty<PgWindowHistory, Array<unknown>>({
          ...registration,
          check: checkPgWindowComparisons,
          id: property,
          owns: [
            `src/normalize-window-count.ts#normalizeWindowCount`,
            `src/operators/topKWithFractionalIndex.ts#topKWithFractionalIndex`,
            `src/operators/groupedTopKWithFractionalIndex.ts#groupedTopKWithFractionalIndex`,
            `src/operators/orderBy.ts#orderByWithFractionalIndex`,
            `src/operators/groupedOrderBy.ts#groupedOrderByWithFractionalIndex`,
            `src/operators/ordered-window.ts#createOrderedWindow`,
          ],
          histories: { ...histories, runs: 100, fixedSeeds: [2316] },
        })
      } else {
        oracleProperty<PgWindowHistory, Array<unknown>>({
          ...registration,
          check: checkPgWindowComparisons,
          // One law per receiver and profile, each with its own cell id.
          id: oracleCellId(`ivm.topk-numeric-window`, receiver.name, profile),
          owns: [
            `src/normalize-window-count.ts#normalizeWindowCount`,
            `src/operators/topKWithFractionalIndex.ts#topKWithFractionalIndex`,
            `src/operators/groupedTopKWithFractionalIndex.ts#groupedTopKWithFractionalIndex`,
            `src/operators/orderBy.ts#orderByWithFractionalIndex`,
            `src/operators/groupedOrderBy.ts#groupedOrderByWithFractionalIndex`,
            `src/operators/ordered-window.ts#createOrderedWindow`,
          ],
          histories: { ...histories, runs: 100, fixedSeeds: [2291] },
        })
      }
    })
  }
}

// The refusal law adds no source transition: only the outer input and later
// ordinary call change the independent source Map. The two operations use the
// same key/value, so a premature support update hidden by a throw changes the
// ordinary call's result. Inserts and deletes expose opposite support crossings.
type RowAdmissionHistory = {
  installed: number
  incoming: number
  target: number
  rank: number
  offset: number
  limit: number
}
const rowAdmissionHistory = fc.record({
  installed: fc.integer({ min: 2, max: 32 }),
  incoming: fc.integer({ min: 1, max: 24 }),
  target: fc.integer({ min: 0, max: 31 }),
  rank: fc.integer({ min: -20, max: 20 }),
  offset: fc.integer({ min: 0, max: 4 }),
  limit: fc.integer({ min: 1, max: 8 }),
})
const rowAdmissionReceivers = [
  { name: `raw`, grouped: false, otherGroup: false },
  { name: `grouped`, grouped: true, otherGroup: false },
  { name: `grouped other group`, grouped: true, otherGroup: true },
] as const
const peerFlushReceivers = [
  { name: `grouped peer flush`, immediate: false },
  { name: `grouped immediate setup`, immediate: true },
]
const peerFlushRefusalStates = peerFlushReceivers.flatMap(({ name }) =>
  [`insert`, `delete`].flatMap((operation) => [
    `${name} ${operation} public write during comparator`,
    `${name} ${operation} completed and ordinary admission checked`,
  ]),
)
const peerFlushMeasuredStates = peerFlushReceivers.flatMap(({ name }) =>
  [`insert`, `delete`].flatMap((operation) => [
    `${name} ${operation} exposed a peer state`,
    `${name} ${operation} requested a peer flush`,
    `${name} ${operation} entered an inner comparison`,
    `${name} ${operation} compared two authored setup rows`,
  ]),
)
const rowAdmissionStates = rowAdmissionReceivers
  .flatMap(({ name }) =>
    [`insert`, `delete`].flatMap((operation) => [
      `${name} ${operation} attempted during comparator`,
      `${name} ${operation} repeated attempt during comparator`,
      `${name} ${operation} empty result during comparator`,
      `${name} ${operation} prefilled result during comparator`,
      `${name} ${operation} other operator admitted`,
      `${name} ${operation} outer operation completed`,
      `${name} ${operation} ordinary call completed`,
    ]),
  )
  .concat(peerFlushRefusalStates)

// These real class receivers catch only the nested refusal. Comparator return
// values retain numeric order. There is no required comparison pair or call
// count: whichever first old/new comparison occurs performs the authored action.
function driveRowAdmissionRefusal(
  history: RowAdmissionHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  for (const receiver of rowAdmissionReceivers) {
    for (const operation of [`insert`, `delete`] as const) {
      const label = `${receiver.name} ${operation}`
      const recorder = topKRecorder(observe)
      const graph = new D2()
      const input = graph.newInput<[number, Row]>()
      const writer = graph.newInput<[number, [Row, string]]>().writer
      const reader = writer.newReader()
      const groups = receiver.grouped ? 2 : 1
      const groupOf = (key: number) => key % groups
      const relations = Array.from(
        { length: groups },
        () => new TopKRelation<number>(recorder.record),
      )
      const source = new Map<number, Row>()
      const remembered = new Map<number, string>()
      let window = { offset: 0, limit: Infinity }
      let move!: (bounds: { offset?: number; limit?: number | null }) => void
      let size!: () => number
      let arm = false
      let attempted = false
      // These are authored callback inputs. The other-group receiver derives
      // its target from its own group tag in the compared row, not an internal
      // production group or a prescribed comparison invocation order.
      let nestedKey = 0
      let nestedRow: Row = { id: history.rank, value: `old:0` }
      const Constructor = receiver.grouped
        ? GroupedTopKWithFractionalIndexOperator<number, Row>
        : TopKWithFractionalIndexOperator<number, Row>
      const peerInput = graph.newInput<[number, Row]>()
      const peerWriter = graph.newInput<[number, [Row, string]]>().writer
      const peerOptions = { limit: null, groupKeyFn: groupOf }
      const peer = new Constructor(
        peerInput.connectReader(),
        peerWriter,
        (left: Row, right: Row) => left.id - right.id,
        peerOptions,
      )
      graph.addOperator(peer)
      const options = {
        limit: null,
        groupKeyFn: groupOf,
        setWindowFn: (fn: typeof move) => {
          move = fn
        },
        setSizeCallback: (fn: typeof size) => {
          size = fn
        },
      }
      const operator = new Constructor(
        input.connectReader(),
        writer,
        (left: Row, right: Row) => {
          if (arm && left.value.split(`:`)[0] !== right.value.split(`:`)[0]) {
            arm = false
            attempted = true
            const comparedGroup = Number(left.value.split(`:`)[1])
            const targetGroup =
              (comparedGroup + Number(receiver.otherGroup)) % groups
            nestedKey =
              operation === `insert`
                ? 10_000 + history.target * groups + targetGroup
                : (history.target % history.installed) * groups + targetGroup
            nestedRow =
              operation === `insert`
                ? { id: history.rank - 1000, value: `nested:${targetGroup}` }
                : {
                    id: history.rank + 2 * (history.target % history.installed),
                    value: `old:${targetGroup}`,
                  }
            recorder.at(`${label} comparator`)
            for (const prefilled of [false, true]) {
              for (let attempt = 0; attempt < 2; attempt++) {
                const side: Array<[[number, [Row, string]], number]> = prefilled
                  ? [
                      [
                        [
                          -10_000,
                          [
                            { id: history.rank - 2000, value: `prior result` },
                            `a0`,
                          ],
                        ],
                        1,
                      ],
                    ]
                  : []
                const before = JSON.stringify(side)
                let threw = false
                try {
                  operator.processElement(
                    nestedKey,
                    nestedRow,
                    operation === `insert` ? 1 : -1,
                    side,
                  )
                } catch {
                  threw = true
                }
                // Both cuts precede outer completion. Refusal must preserve a
                // caller's earlier accumulated output and remain active until
                // the comparator itself returns, including after a caught throw.
                recorder.record(
                  attempt === 0
                    ? `row admission refused`
                    : `repeated row admission refused`,
                  threw,
                  true,
                )
                recorder.record(
                  `refused result unchanged`,
                  JSON.stringify(side),
                  before,
                )
                observe(
                  `reach`,
                  attempt === 0
                    ? `${label} attempted during comparator`
                    : `${label} repeated attempt during comparator`,
                )
                if (attempt === 0)
                  observe(
                    `reach`,
                    prefilled
                      ? `${label} prefilled result during comparator`
                      : `${label} empty result during comparator`,
                  )
                const added = side.slice(prefilled ? 1 : 0)
                if (added.length) writer.sendData(new MultiSet(added))
              }
            }
            // The decision is per operator. An unrelated operator still admits
            // its ordinary row while this comparator is active.
            const peerResult: Array<[[number, [Row, string]], number]> = []
            let peerError: unknown
            try {
              peer.processElement(nestedKey, nestedRow, 1, peerResult)
            } catch (caught) {
              peerError = String(caught)
            }
            recorder.record(
              `other operator row admission completed`,
              peerError ?? `completed`,
              `completed`,
            )
            const peerRelation = new TopKRelation<number>(recorder.record)
            peerRelation.add(peerResult)
            peerRelation.expectRows([
              [nestedKey, nestedRow.id, nestedRow.value],
            ])
            observe(`reach`, `${label} other operator admitted`)
          }
          return left.id - right.id
        },
        options,
      )
      graph.addOperator(operator)
      graph.finalize()
      const check = (cut: string) => {
        recorder.at(`${label} ${cut}`)
        for (const message of reader.drain()) {
          for (const entry of message.getInner())
            relations[groupOf(entry[0][0])]!.add([entry])
        }
        let expectedSize = 0
        for (let group = 0; group < groups; group++) {
          const selected = [...source]
            .filter(([key]) => groupOf(key) === group)
            .sort(([keyA, a], [keyB, b]) => a.id - b.id || keyA - keyB)
            .slice(window.offset, window.offset + window.limit)
          expectedSize += selected.length
          relations[group]!.expectRows(
            selected.map(([key, row]) => [key, row.id, row.value]),
          )
          const indices = relations[group]!.indicesByKey()
          for (const [key] of selected) {
            if (remembered.has(key))
              recorder.record(
                `retained index`,
                indices.get(key),
                remembered.get(key),
              )
            remembered.set(key, indices.get(key)!)
          }
        }
        recorder.record(`selected size`, size(), expectedSize)
      }
      const run = (cut: string) => {
        let error: unknown
        try {
          graph.run()
        } catch (caught) {
          error = String(caught)
        }
        recorder.at(`${label} ${cut}`)
        recorder.record(
          `outer operation completed`,
          error ?? `completed`,
          `completed`,
        )
        return error === undefined
      }
      const initial = Array.from(
        { length: history.installed * groups },
        (_, key) => {
          const row = {
            id: history.rank + Math.floor(key / groups) * 2,
            value: `old:${groupOf(key)}`,
          }
          source.set(key, row)
          return [[key, row], 1] as [[number, Row], number]
        },
      )
      input.sendData(new MultiSet(initial))
      if (!run(`initial load`)) continue
      check(`initial load`)
      arm = true
      const additions = Array.from(
        { length: history.incoming * groups },
        (_, i) => {
          const key = initial.length + i
          const row = {
            id: history.rank + Math.floor(i / groups) * 2 + 1,
            value: `new:${groupOf(key)}`,
          }
          source.set(key, row)
          return [[key, row], 1] as [[number, Row], number]
        },
      )
      input.sendData(new MultiSet(additions))
      if (!run(`occupied input`)) continue
      recorder.record(`comparator action occurred`, attempted, true)
      check(`occupied input`)
      observe(`reach`, `${label} outer operation completed`)
      // Repeating exactly the refused operation is a public witness that neither
      // keyed support nor the comparison guard changed behind the refusal.
      const result: Array<[[number, [Row, string]], number]> = []
      let ordinaryError: unknown
      try {
        operator.processElement(
          nestedKey,
          nestedRow,
          operation === `insert` ? 1 : -1,
          result,
        )
      } catch (caught) {
        ordinaryError = String(caught)
      }
      recorder.at(`${label} ordinary call`)
      recorder.record(
        `ordinary row admission completed`,
        ordinaryError ?? `completed`,
        `completed`,
      )
      if (ordinaryError !== undefined) continue
      if (operation === `insert`) source.set(nestedKey, nestedRow)
      else {
        source.delete(nestedKey)
        remembered.delete(nestedKey)
      }
      if (result.length) writer.sendData(new MultiSet(result))
      check(`ordinary call`)
      observe(`reach`, `${label} ordinary call completed`)
      for (const requested of [
        { offset: history.offset, limit: history.limit },
        { offset: history.offset, limit: 0 },
        { offset: 0, limit: null },
      ]) {
        move(requested)
        window = {
          offset: requested.offset,
          limit: requested.limit ?? Infinity,
        }
        if (!run(`window move`)) break
        check(`window move`)
      }
    }
  }
  drivePeerFlushRowRefusal(history, observe)
}

// A typed fifth argument may expose a peer; ordinary four-argument setup
// exposes none. Both receivers always attempt the public row call inside the
// outer comparator. Only that public boundary and later completion are required.
// State exposure, a requested flush and inner comparisons are measured only:
// neither immediate setup nor the absence of a handle can fail their reach.
function drivePeerFlushRowRefusal(
  history: RowAdmissionHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  for (const { name, immediate } of peerFlushReceivers)
    for (const operation of [`insert`, `delete`] as const) {
      const label = `${name} ${operation}`
      const recorder = topKRecorder(observe)
      const graph = new D2()
      const input = graph.newInput<[number, Row]>()
      const writer = graph.newInput<[number, [Row, string]]>().writer
      type Native = GroupedTopKWithFractionalIndexOperator<
        number,
        Row
      >[`processElement`]
      const staging = createNativeSetup(immediate ? `public` : `legacy handles`)
      const touched = staging.handles
      const commands: Array<HookCommand> = []
      const relations = [
        new TopKRelation<number>(recorder.record),
        new TopKRelation<number>(recorder.record),
      ]
      const remembered = new Map<number, string>()
      const even = 2 * (100 + history.target)
      const oldPeer: HookCommand = {
        key: even + 1,
        id: history.rank,
        value: `peer old`,
        weight: 1,
      }
      const attempted: HookCommand =
        operation === `delete`
          ? { ...oldPeer, weight: -1 }
          : {
              key: even + 2 * history.incoming + 3,
              id: history.rank + 2 * history.incoming + 4,
              value: `attempted peer`,
              weight: 1,
            }
      let armed = false
      let inner = false
      let innerEntries = 0
      let comparedSetupRows = false
      const receiving = {
        refused: false,
        resultUnchanged: false,
      }
      let size!: () => number
      const innerResult: HookDelta = []
      const operator: GroupedTopKWithFractionalIndexOperator<number, Row> =
        new GroupedTopKWithFractionalIndexOperator(
          input.connectReader(),
          writer,
          (left: Row, right: Row) => {
            if (inner) {
              innerEntries++
              if (left.value === `peer setup` && right.value === `peer setup`)
                comparedSetupRows = true
            }
            if (armed) {
              armed = false
              const peer = touched.values().next().value
              if (peer) {
                observe(`reach`, `${label} exposed a peer state`)
                observe(`reach`, `${label} requested a peer flush`)
                inner = true
                peer.flush(innerResult)
                inner = false
              }
              const side: HookDelta = [
                [
                  [
                    -10_000,
                    [{ id: history.rank - 2000, value: `prior result` }, `a0`],
                  ],
                  1,
                ],
              ]
              const before = JSON.stringify(side)
              try {
                Reflect.apply(native, operator, [
                  attempted.key,
                  { id: attempted.id, value: attempted.value },
                  attempted.weight,
                  side,
                ])
              } catch {
                receiving.refused = true
              }
              receiving.resultUnchanged = JSON.stringify(side) === before
              // Record before the outer comparator returns. A later indexing error
              // must not stand in for this public refusal boundary.
              recorder.at(`${label} comparator`)
              recorder.record(
                `row admission refused after peer flush`,
                receiving.refused,
                true,
              )
              recorder.record(
                `refused peer-flush result unchanged`,
                JSON.stringify(side),
                before,
              )
              observe(`reach`, `${label} public write during comparator`)
              if (innerEntries > 0)
                observe(`reach`, `${label} entered an inner comparison`)
              if (comparedSetupRows)
                observe(`reach`, `${label} compared two authored setup rows`)
            }
            return left.id - right.id
          },
          {
            limit: null,
            groupKeyFn: (key: number) => key % 2,
            setSizeCallback: (read: () => number) => {
              size = read
            },
          },
        )
      const native: Native = operator.processElement
      graph.addOperator(operator)
      graph.finalize()
      const invoke = (
        command: HookCommand,
        result: HookDelta,
        setup = false,
      ) => {
        commands.push({ ...command })
        if (setup) staging.apply(native, operator, command, result)
        else
          Reflect.apply(native, operator, [
            command.key,
            { id: command.id, value: command.value },
            command.weight,
            result,
          ])
      }
      const add = (delta: HookDelta) => {
        for (const change of delta) relations[change[0][0] % 2]!.add([change])
      }
      const check = (cut: string) => {
        recorder.at(`${label} ${cut}`)
        const expected = selectedHookRows(
          commands,
          { offset: 0, limit: null },
          2,
        )
        for (let group = 0; group < 2; group++) {
          relations[group]!.expectRows(expected[group]!)
          for (const [key, index] of relations[group]!.indicesByKey()) {
            if (remembered.has(key))
              recorder.record(
                `peer-flush retained index`,
                index,
                remembered.get(key),
              )
            remembered.set(key, index)
          }
        }
        recorder.record(
          `selected size`,
          size(),
          expected[0]!.length + expected[1]!.length,
        )
      }
      const prefix: HookDelta = []
      invoke(
        { key: even, id: history.rank, value: `outer old`, weight: 1 },
        prefix,
      )
      invoke(oldPeer, prefix)
      add(prefix)
      check(`prefix`)
      const setupResult: HookDelta = []
      for (let index = 0; index < history.incoming; index++)
        invoke(
          {
            key: even + 3 + index * 2,
            id: history.rank + 2 + index * 2,
            value: `peer setup`,
            weight: 1,
          },
          setupResult,
          true,
        )
      // Neither the setup return nor its intermediate size is judged. Both
      // immediate and deferred setup contribute their changes once at completion.
      armed = true
      const outerResult: HookDelta = []
      let outerError: unknown
      try {
        invoke(
          {
            key: even + 2,
            id: history.rank + 1,
            value: `outer new`,
            weight: 1,
          },
          outerResult,
        )
      } catch (error) {
        outerError = error instanceof Error ? error.message : String(error)
      }
      recorder.at(`${label} outer return`)
      recorder.record(
        `outer operation completed after peer flush`,
        outerError ?? `completed`,
        `completed`,
      )
      // The recorded first-cut violation is already sufficient. Avoid replacing
      // it with a secondary malformed relation or ordinary-call consequence.
      if (
        outerError !== undefined ||
        !receiving.refused ||
        !receiving.resultUnchanged
      )
        continue
      add(setupResult)
      add(innerResult)
      add(outerResult)
      check(`outer return`)
      const later: HookDelta = []
      let laterError: unknown
      try {
        invoke(attempted, later)
      } catch (error) {
        laterError = error instanceof Error ? error.message : String(error)
      }
      recorder.at(`${label} ordinary call`)
      recorder.record(
        `ordinary row admission completed after peer flush`,
        laterError ?? `completed`,
        `completed`,
      )
      if (laterError !== undefined) continue
      if (operation === `delete`) remembered.delete(attempted.key)
      add(later)
      check(`ordinary call`)
      observe(`reach`, `${label} completed and ordinary admission checked`)
    }
}

// Every generated history exercises raw and current/other-group receiving actions.
// Constructed histories retain random ranks, targets and windows while forcing
// both insertion strategies. The check independently enforces their reach;
// bound omission calibrations cannot pass by removing the required observation.
function checkRowAdmissionRefusal(
  history: RowAdmissionHistory,
  trace: ReadonlyArray<Observation>,
  references: Array<unknown>,
): Verdict {
  const result = checkTopKComparisons(history, trace, references)
  if (result.kind !== `pass`) return result
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  for (const state of rowAdmissionStates) {
    const mismatch = differs(
      `row refusal reach`,
      `constructed row refusal reach`,
      reached.has(state),
      true,
    )
    if (mismatch) return mismatch
  }
  return pass
}

oracleProperty<RowAdmissionHistory, Array<unknown>>({
  id: `ivm.topk-comparator-row-admission`,
  law: {
    statement: `Same-operator row admission during an authored comparator throws before changing keyed support, rows or the supplied result; a caught refusal preserves outer completion and later ordinary admission.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-02: comparator-triggered registered window moves remain supported; recursive processElement row admission throws before row mutation.`,
    limits: `Raw and two-group operators, stable numeric order, fresh-key insertions and installed-key deletions during occupied updates; no comparator invocation order or recovery after an uncaught comparator failure.`,
  },
  owns: [
    `src/operators/topKWithFractionalIndex.ts#TopKWithFractionalIndexOperator.constructor`,
    `src/operators/topKWithFractionalIndex.ts#TopKWithFractionalIndexOperator.processElement`,
  ],
  histories: {
    arbitrary: rowAdmissionHistory,
    runs: 100,
    fixedSeeds: [409033],
    states: rowAdmissionStates,
    measured: peerFlushMeasuredStates,
    constructed: [
      {
        name: `small comparator row refusal`,
        enters: rowAdmissionStates,
        build: (base): RowAdmissionHistory => ({
          ...base,
          incoming: 1 + (base.incoming % 15),
        }),
      },
      {
        name: `bulk comparator row refusal`,
        enters: rowAdmissionStates,
        build: (base): RowAdmissionHistory => ({
          ...base,
          incoming: 16 + (base.incoming % 9),
        }),
      },
    ],
    fixed: [
      {
        name: `occupied comparator row admission refusal`,
        history: {
          installed: 32,
          incoming: 20,
          target: 8,
          rank: 0,
          offset: 1,
          limit: 5,
        },
      },
    ],
  },
  model: topKReferences,
  driver: driveRowAdmissionRefusal,
  check: checkRowAdmissionRefusal,
  calibrations: [
    ...rowAdmissionReceivers.flatMap(({ name: receiver }) =>
      [`insert`, `delete`].flatMap((operation) =>
        [`row admission refused`, `repeated row admission refused`].map(
          (refusal) => ({
            name: `rejects ${receiver} ${operation} ${refusal} returning`,
            law: `${refusal} at ${receiver} ${operation} comparator`,
            history: { constructed: `bulk comparator row refusal` },
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.map((entry) => {
                const comparison = entry.value as { law?: string }
                return comparison.law ===
                  `${refusal} at ${receiver} ${operation} comparator`
                  ? { ...entry, value: { ...comparison, actual: false } }
                  : entry
              }),
          }),
        ),
      ),
    ),
    ...rowAdmissionReceivers.flatMap(({ name: receiver }) =>
      [`insert`, `delete`].map((operation) => ({
        name: `rejects ${receiver} ${operation} discarding earlier output`,
        law: `refused result unchanged at ${receiver} ${operation} comparator`,
        history: { constructed: `bulk comparator row refusal` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const comparison = entry.value as {
              law?: string
              expected?: unknown
            }
            return comparison.law ===
              `refused result unchanged at ${receiver} ${operation} comparator` &&
              comparison.expected !== `[]`
              ? { ...entry, value: { ...comparison, actual: `[]` } }
              : entry
          }),
      })),
    ),
    ...rowAdmissionStates.map((state) => ({
      name: `rejects row refusal without ${state}`,
      law: `constructed row refusal reach`,
      history: { constructed: `bulk comparator row refusal` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) => entry.checkpoint !== `reach` || entry.value !== state,
        ),
    })),
    ...peerFlushRefusalStates.map((state) => ({
      name: `rejects small peer-flush refusal without ${state}`,
      law: `constructed row refusal reach`,
      history: { constructed: `small comparator row refusal` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) => entry.checkpoint !== `reach` || entry.value !== state,
        ),
    })),
    ...[`small`, `bulk`].flatMap((strategy) =>
      peerFlushReceivers.flatMap(({ name: receiver }) =>
        [`insert`, `delete`].map((operation) => ({
          name: `rejects ${strategy} ${receiver} ${operation} admission returning`,
          law: `row admission refused after peer flush at ${receiver} ${operation} comparator`,
          history: { constructed: `${strategy} comparator row refusal` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) => {
              const comparison = entry.value as { law?: string }
              return comparison.law ===
                `row admission refused after peer flush at ${receiver} ${operation} comparator`
                ? { ...entry, value: { ...comparison, actual: false } }
                : entry
            }),
        })),
      ),
    ),
    ...peerFlushReceivers.flatMap(({ name: receiver }) =>
      [`insert`, `delete`].map((operation) => ({
        name: `rejects ${receiver} ${operation} changing earlier result`,
        law: `refused peer-flush result unchanged at ${receiver} ${operation} comparator`,
        history: { constructed: `bulk comparator row refusal` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const comparison = entry.value as { law?: string }
            return comparison.law ===
              `refused peer-flush result unchanged at ${receiver} ${operation} comparator`
              ? { ...entry, value: { ...comparison, actual: `[]` } }
              : entry
          }),
      })),
    ),
  ],
})

type HookFact =
  | { kind: `graph`; phase: string; commands: Array<HookCommand> }
  | { kind: `intercept`; serial: number; command: HookCommand }
  | { kind: `native`; phase: string; hook: number | null; command: HookCommand }

const hookCuts = [
  `prefix`,
  `routed batch`,
  `ordinary replacement`,
  `zero window`,
  `reopened window`,
  `drain`,
  `next use`,
  `final drain`,
] as const
function hookAnchorWindow(
  history: Pick<HookHistory, `occupied` | `offset` | `limit`>,
) {
  return history.occupied >= 2 && history.offset === 0 && history.limit === null
}
const hookAnchorState = `occupied full window reopened`
const hookStates = [
  `hook source turn completed`,
  `ordinary native replacement completed`,
  `zero and reopened window completed`,
  `drained and reused source`,
] as const
const hookHistory = fc.record(
  {
    occupied: fc.integer({ min: 0, max: 3 }),
    pending: fc.integer({ min: 1, max: 24 }),
    initialSupport: fc.integer({ min: 1, max: 3 }),
    retire: fc.integer({ min: 1, max: 3 }),
    forward: fc.boolean(),
    grouped: fc.boolean(),
    routing: fc.constantFrom(
      `native first` as const,
      `custom first` as const,
      `native only` as const,
    ),
    offset: fc.integer({ min: 0, max: 4 }),
    limit: fc.option(fc.integer({ min: 0, max: 5 }), { nil: null }),
    nonce: fc.integer({ min: 0, max: 100 }),
    replacementSupport: fc.integer({ min: 1, max: 3 }),
    runResult: fc.record(
      {
        count: fc.integer({ min: 16, max: 24 }),
        mode: fc.constantFrom(
          `replace` as const,
          `withdraw` as const,
          `admit` as const,
        ),
        window: fc.constantFrom(
          `full` as const,
          `finite` as const,
          `hidden` as const,
        ),
        late: fc.boolean(),
        interleave: fc.boolean(),
        compareMove: fc.boolean(),
        earlier: fc.boolean(),
        targetGroup: fc.constantFrom(
          `zero` as const,
          `one` as const,
          `split` as const,
        ),
        extractor: fc.constantFrom(
          `same withdraw` as const,
          `same admit` as const,
          `same replace` as const,
          `same readmit` as const,
          `earlier withdraw` as const,
          `earlier replace` as const,
          `peer withdraw` as const,
          `peer admit` as const,
          `peer retain` as const,
          `other withdraw` as const,
        ),
        extractorBatch: fc.boolean(),
        extractorMove: fc.boolean(),
        extractorShared: fc.boolean(),
        extractorCrossGroup: fc.boolean(),
        extractorReplacement: fc.boolean(),
        extractorAnchors: fc.boolean(),
        resultDetachment: fc.constantFrom(
          `roundtrip` as const,
          `neutral` as const,
        ),
      },
      { requiredKeys: [`count`, `mode`, `window`, `late`] },
    ),
    resultReentry: fc.record(
      {
        outer: fc.constantFrom(`insert` as const, `retire` as const),
        target: fc.constantFrom(
          `same` as const,
          `peer` as const,
          `other` as const,
        ),
        nested: fc.constantFrom(-1 as const, 1 as const),
        window: fc.constantFrom(
          `before` as const,
          `inside` as const,
          `after` as const,
        ),
        anchors: fc.integer({ min: 0, max: 3 }),
        position: fc.integer({ min: 0, max: 3 }),
        priorNegative: fc.integer({ min: 0, max: 2 }),
        beyond: fc.integer({ min: 0, max: 2 }),
        peerPresent: fc.boolean(),
        prefilled: fc.boolean(),
        sink: fc.constantFrom(`separate` as const, `shared` as const),
        changedReadmission: fc.boolean(),
      },
      {
        requiredKeys: [
          `outer`,
          `target`,
          `nested`,
          `window`,
          `anchors`,
          `position`,
          `priorNegative`,
          `beyond`,
          `peerPresent`,
          `prefilled`,
        ],
      },
    ),
  },
  {
    requiredKeys: [
      `occupied`,
      `pending`,
      `initialSupport`,
      `retire`,
      `forward`,
      `grouped`,
      `routing`,
      `offset`,
      `limit`,
      `nonce`,
      `replacementSupport`,
    ],
  },
)
function hookBatch(history: HookHistory): Array<HookCommand> {
  return Array.from({ length: history.pending + 1 }, (_, at) => ({
    key: 100 + at,
    id: 1000 + at * 2 + history.nonce,
    value: `row:${history.nonce}:${at}`,
    weight: at === 0 ? history.initialSupport : 1,
  }))
}
// The isolated native round trip is fresh with respect to every graph and
// persistent native command. Its known support can be judged at a hook return
// without guessing which other graph inputs the implementation admitted first.
const hookReturnPositions = [`before`, `between`, `after`] as const
const hookReturnState = `immediate native result`
const hookReturnStates = hookReturnPositions.map(
  (position) => `${hookReturnState} ${position} graph rows`,
)
function hookReturnPosition(history: HookHistory) {
  return hookReturnPositions[history.nonce % 3]!
}
function hookReturnMarker(history: HookHistory): HookCommand {
  const position = hookReturnPosition(history)
  return {
    key: 102 + history.pending,
    id:
      position === `before`
        ? -1 - history.nonce
        : position === `between`
          ? history.occupied >= 2
            ? 1
            : 1001 + history.nonce
          : 1002 + history.pending * 2 + history.nonce,
    value: `native return:${history.nonce}:${position}`,
    weight: 1,
  }
}
function hookReturnProgram(history: HookHistory): Array<HookCommand> {
  if (history.offset !== 0 || history.limit !== null) return []
  const marker = hookReturnMarker(history)
  return [marker, { ...marker, weight: -1 }]
}
function requiredHookReturns(changes: {
  grouped: boolean
  routing: HookHistory[`routing`]
  offset: number
  limit: number | null
  returnPosition?: (typeof hookReturnPositions)[number]
}) {
  return !changes.grouped &&
    changes.routing === `custom first` &&
    changes.offset === 0 &&
    changes.limit === null
    ? [
        hookReturnState,
        ...(changes.returnPosition
          ? [`${hookReturnState} ${changes.returnPosition} graph rows`]
          : []),
      ]
    : []
}

// These are fixture input commands, shared only to describe the authored hook
// program. Expected selection below has its own signed-mass recomputation.
function hookProgram(
  history: HookHistory,
  input: HookCommand,
): Array<HookCommand> {
  return [
    ...hookReturnProgram(history),
    { ...hookBatch(history)[0]!, weight: -history.retire },
    ...(history.forward ? [{ ...input }] : []),
  ]
}
const requiredHookStates = new WeakMap<object, ReadonlyArray<string>>()
const hookBuilders = [
  {
    name: `cold cancellation`,
    changes: {
      occupied: 0,
      pending: 1,
      initialSupport: 1,
      retire: 1,
      forward: false,
      grouped: false,
      routing: `native first`,
      offset: 0,
      limit: null,
    },
  },
  {
    name: `occupied forwarding and retirement`,
    changes: {
      occupied: 2,
      pending: 17,
      initialSupport: 1,
      retire: 1,
      forward: true,
      grouped: false,
      routing: `native first`,
      offset: 0,
      limit: null,
    },
  },
  {
    name: `partial retirement beside peers`,
    changes: {
      occupied: 1,
      pending: 3,
      initialSupport: 3,
      retire: 1,
      forward: true,
      grouped: false,
      routing: `native first`,
      offset: 0,
      limit: null,
    },
  },
  {
    name: `custom before native control`,
    changes: {
      occupied: 0,
      pending: 2,
      initialSupport: 1,
      retire: 1,
      forward: true,
      grouped: false,
      routing: `custom first`,
      offset: 0,
      limit: null,
    },
  },
  {
    name: `grouped raw-hook isolation control`,
    changes: {
      occupied: 2,
      pending: 18,
      initialSupport: 2,
      retire: 1,
      forward: true,
      grouped: true,
      routing: `native first`,
      offset: 0,
      limit: null,
    },
  },
  ...hookReturnPositions.flatMap((returnPosition) =>
    [false, true].map((forward) => ({
      name: `native return ${returnPosition} ${forward ? `with` : `without`} forwarding`,
      changes: {
        occupied: 2,
        grouped: false,
        routing: `custom first` as const,
        offset: 0,
        limit: null,
        returnPosition,
        forward,
      },
    })),
  ),
] as const
const hookConstructions: Array<ConstructedHistory<HookHistory>> =
  hookBuilders.map(({ name, changes }) => ({
    name,
    enters: [
      ...hookStates,
      ...(hookAnchorWindow(changes) ? [hookAnchorState] : []),
      ...requiredHookReturns(changes),
    ],
    build: (base): HookHistory => {
      // The placement tag belongs to the construction, not the history.
      // Adjust the existing random nonce within its domain, preserving the
      // arbitrary and every old builder's output without an unshrinkable field.
      const { returnPosition, ...authoredChanges } =
        `returnPosition` in changes
          ? changes
          : { ...changes, returnPosition: undefined }
      const history = { ...base, ...authoredChanges }
      if (returnPosition !== undefined) {
        const nonce =
          base.nonce -
          (base.nonce % 3) +
          hookReturnPositions.indexOf(returnPosition)
        history.nonce = nonce > 100 ? nonce - 3 : nonce
      }
      requiredHookStates.set(history, [
        ...hookStates,
        ...(hookAnchorWindow(changes) ? [hookAnchorState] : []),
        ...requiredHookReturns(changes),
      ])
      return history
    },
  }))

// Only recorded input facts condition the model. Native commands issued by a
// hook replace its intercepted graph command; all-native routing is allowed.
// One payload per key is active at each cut. A later explicit neutralization
// makes replacement legal even when an earlier authored retirement was negative.
// For the isolated marker, only authored native facts can change support. Its
// return-time reference does not consume result snapshots or production rows.
function hookModel(history: HookHistory, trace: ReadonlyArray<Observation>) {
  const masses = new Map<string, HookCommand>()
  const nativeReturns: Array<{
    hook: number | null
    command: HookCommand
    rows: Array<[number, number, string]>
  }> = []
  const markerKey = hookReturnMarker(history).key
  const result: Array<{
    name: string
    rows: Array<[number, number, string]>
    anchors: Array<number>
    size: number
  }> = []
  const add = (command: HookCommand, sign = 1) => {
    const identity = JSON.stringify([command.key, command.id, command.value])
    const previous = masses.get(identity)?.weight ?? 0
    masses.set(identity, {
      ...command,
      weight: previous + sign * command.weight,
    })
  }
  for (const item of trace) {
    if (item.checkpoint === `hook input fact`) {
      const fact = item.value as HookFact
      if (fact.kind === `graph`)
        for (const command of fact.commands) add(command)
      else add(fact.command, fact.kind === `intercept` ? -1 : 1)
      if (
        fact.kind === `native` &&
        fact.hook !== null &&
        fact.command.key === markerKey
      )
        nativeReturns.push({
          hook: fact.hook,
          command: { ...fact.command },
          rows: [...masses.values()]
            .filter((row) => row.key === markerKey && row.weight > 0)
            .map((row): [number, number, string] => [
              row.key,
              row.id,
              row.value,
            ]),
        })
    }
    if (item.checkpoint !== `hook cut`) continue
    const { name } = item.value as { name: string }
    const width = name === `zero window` ? 0 : (history.limit ?? Infinity)
    const present = [...masses.values()].filter((row) => row.weight > 0)
    const rows = selectedHookRows([...masses.values()], {
      offset: history.offset,
      limit: width,
    })[0]!
    result.push({
      name,
      rows,
      size: rows.length,
      anchors: present
        .filter((row) => row.key >= 0 && row.key < history.occupied)
        .map((row) => row.key),
    })
  }
  return {
    cuts: result,
    nativeReturns,
    reentry: resultReentryModel(history),
    runResult: runResultModel(history, trace),
  }
}

// The receiver uses exported classes and streams. A method descriptor chooses
// a fixture hook, but its read count is not an expected result. The extractor
// supplies a measured receiving witness for a native prefix before a hook;
// that conditional path is not a required state of the universal law.
function driveHookCommands(
  history: HookHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const graph = new D2(),
    input = graph.newInput<[number, Row]>()
  const writer = graph.newInput<[number, [Row, string]]>().writer
  const reader = writer.newReader()
  let readSize!: () => number
  let move!: (window: { offset?: number | null; limit?: number | null }) => void
  let insideHook = false,
    nativePrefix = false
  const options = {
    offset: history.offset,
    limit: history.limit,
    valueExtractor: (row: Row) => {
      if (!insideHook) nativePrefix = true
      return row.id
    },
    setSizeCallback: (fn: () => number) => {
      readSize = fn
    },
    setWindowFn: (fn: typeof move) => {
      move = fn
    },
  }
  const operator = history.grouped
    ? new GroupedTopKWithFractionalIndexOperator<number, Row, number>(
        input.connectReader(),
        writer,
        (a, b) => a - b,
        { ...options, groupKeyFn: () => 0 },
      )
    : new TopKWithFractionalIndexOperator<number, Row, number>(
        input.connectReader(),
        writer,
        (a, b) => a - b,
        options,
      )
  graph.addOperator(operator)
  graph.finalize()
  const native = operator.processElement
  const effective: Array<HookCommand> = []
  const fact = (value: HookFact) => {
    observe(`hook input fact`, value)
    if (value.kind === `graph`)
      effective.push(...value.commands.map((command) => ({ ...command })))
    else
      effective.push({
        ...value.command,
        weight: value.command.weight * (value.kind === `intercept` ? -1 : 1),
      })
  }
  const data = (commands: Array<HookCommand>) =>
    commands.map((command): [[number, Row], number] => [
      [command.key, { id: command.id, value: command.value }],
      command.weight,
    ])
  const send = (phase: string, commands: Array<HookCommand>) => {
    fact({
      kind: `graph`,
      phase,
      commands: commands.map((command) => ({ ...command })),
    })
    input.sendData(new MultiSet(data(commands)))
    graph.run()
  }
  const cut = (name: string) => {
    for (const message of reader.drain()) {
      const delta: HookDelta = message
        .getInner()
        .map(([[key, [row, index]], weight]) => [
          [key, [{ id: row.id, value: row.value }, index]],
          weight,
        ])
      observe(`hook output delta`, delta)
    }
    observe(`hook cut`, { name, size: readSize() })
  }
  const invoke = (
    command: HookCommand,
    result: HookDelta,
    phase: string,
    hook: number | null,
  ) => {
    fact({ kind: `native`, phase, hook, command: { ...command } })
    native.call(
      operator,
      command.key,
      { id: command.id, value: command.value },
      command.weight,
      result,
    )
    if (hook !== null && command.key === hookReturnMarker(history).key) {
      observe(`hook native return`, {
        hook,
        command: { ...command },
        result: result.map(([[key, [row, index]], weight]) => [
          [key, [{ id: row.id, value: row.value }, index]],
          weight,
        ]),
      })
      observe(`reach`, hookReturnState)
      observe(
        `reach`,
        `${hookReturnState} ${hookReturnPosition(history)} graph rows`,
      )
    }
  }
  let serial = 0,
    lookups = 0
  const descriptor = Object.getOwnPropertyDescriptor(operator, `processElement`)
  try {
    send(
      `prefix`,
      Array.from({ length: history.occupied }, (_, key) => ({
        key,
        id: key * 2,
        value: `anchor:${key}`,
        weight: 1,
      })),
    )
    cut(`prefix`)
    nativePrefix = false
    Object.defineProperty(operator, `processElement`, {
      configurable: true,
      get() {
        lookups++
        const custom =
          history.routing === `custom first`
            ? lookups === 1
            : history.routing === `native first`
              ? lookups > history.pending
              : false
        if (!custom) return native
        return function (
          this: typeof operator,
          key: number,
          row: Row,
          weight: number,
          result: HookDelta,
        ) {
          observe(`hook delivery`, {
            arity: arguments.length,
            receiver: this === operator,
          })
          const hook = serial++,
            command = { key, id: row.id, value: row.value, weight }
          if (nativePrefix)
            observe(`reach`, `native prefix followed by custom hook`)
          fact({ kind: `intercept`, serial: hook, command })
          insideHook = true
          try {
            for (const authored of hookProgram(history, command))
              invoke(authored, result, `hook`, hook)
          } finally {
            insideHook = false
          }
        }
      },
    })
    send(`routed batch`, hookBatch(history))
    cut(`routed batch`)
    observe(`reach`, `hook source turn completed`)
    if (descriptor)
      Object.defineProperty(operator, `processElement`, descriptor)
    else Reflect.deleteProperty(operator, `processElement`)

    const target = hookBatch(history)[0]!
    const remaining = effective
      .filter((command) => command.key === target.key)
      .reduce((sum, command) => sum + command.weight, 0)
    const result: HookDelta = []
    invoke(
      { ...target, weight: -remaining },
      result,
      `ordinary replacement`,
      null,
    )
    invoke(
      {
        ...target,
        id: target.id - 3,
        value: `replacement:${history.nonce}`,
        weight: history.replacementSupport,
      },
      result,
      `ordinary replacement`,
      null,
    )
    writer.sendData(result)
    graph.run()
    cut(`ordinary replacement`)
    observe(`reach`, `ordinary native replacement completed`)
    move({ limit: 0 })
    graph.run()
    cut(`zero window`)
    move({ offset: history.offset, limit: history.limit })
    graph.run()
    cut(`reopened window`)
    observe(`reach`, `zero and reopened window completed`)
    if (hookAnchorWindow(history)) observe(`reach`, hookAnchorState)
    send(
      `drain`,
      // The fresh native round trips have already ended at support zero.
      // They have no graph counterpart; retain every original cleanup command.
      effective
        .filter((command) => command.key !== hookReturnMarker(history).key)
        .map((command) => ({ ...command, weight: -command.weight })),
    )
    cut(`drain`)
    const next = {
      ...target,
      id: target.id + 5,
      value: `next:${history.nonce}`,
      weight: 1,
    }
    send(`next use`, [next])
    cut(`next use`)
    send(`final drain`, [{ ...next, weight: -1 }])
    cut(`final drain`)
    observe(`reach`, `drained and reused source`)
    observe(`hook completion`, `completed`)
  } catch (error) {
    rethrowOracleFailure(error)
    observe(
      `hook completion`,
      error instanceof Error
        ? { name: error.name, message: error.message }
        : String(error),
    )
  } finally {
    if (descriptor)
      Object.defineProperty(operator, `processElement`, descriptor)
    else Reflect.deleteProperty(operator, `processElement`)
  }
  driveResultReentry(history, observe)
  driveRunResult(history, observe)
}

// The same signed-output checker used by this owner judges raw emitted deltas.
// The new reference is an independent sum of input commands, not production
// selection or dispatch. Invalid/missing fixture inputs cannot excuse output.
function checkHookCommands(
  history: HookHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof hookModel>,
): Verdict {
  const facts = trace
    .filter((item) => item.checkpoint === `hook input fact`)
    .map((item) => item.value as HookFact)
  const intercepted = facts.filter(
    (item): item is Extract<HookFact, { kind: `intercept` }> =>
      item.kind === `intercept`,
  )
  if (history.grouped) {
    const mismatch = differs(
      `hook receiving`,
      `grouped hook isolation`,
      intercepted,
      [],
    )
    if (mismatch) return mismatch
  }
  const seen = new Set<number>()
  for (const item of intercepted) {
    const planned = hookBatch(history).find(
      (command) => command.key === item.command.key,
    )
    const mismatch =
      differs(
        `hook receiving`,
        `hook input is one planned net command`,
        item.command,
        planned,
      ) ??
      differs(
        `hook receiving`,
        `hook input is intercepted at most once`,
        seen.has(item.command.key),
        false,
      )
    if (mismatch) return mismatch
    seen.add(item.command.key)
    const delivered = facts
      .filter(
        (fact): fact is Extract<HookFact, { kind: `native` }> =>
          fact.kind === `native` && fact.hook === item.serial,
      )
      .map((fact) => fact.command)
    const omitted = differs(
      `hook receiving`,
      `authored hook commands recorded`,
      delivered,
      hookProgram(history, item.command),
    )
    if (omitted) return omitted
  }
  for (const item of trace.filter(
    (entry) => entry.checkpoint === `hook delivery`,
  )) {
    const mismatch = differs(
      `hook receiving`,
      `four arguments and exact receiver`,
      item.value,
      { arity: 4, receiver: true },
    )
    if (mismatch) return mismatch
  }
  const comparisons: Array<Observation> = []
  let checkpoint = `hook receiving`,
    at = 0,
    nativeAt = 0
  const record = (
    law: string,
    actual: unknown,
    wanted: unknown,
    structural = false,
  ) => {
    comparisons.push({
      checkpoint,
      value: {
        law: `${law} at ${checkpoint}`,
        actual,
        expected: wanted,
        structural,
      },
    })
  }
  const verdict = () =>
    checkTopKComparisons(
      history,
      comparisons,
      topKReferences(history, comparisons),
    )
  const relation = new TopKRelation<number>(record)
  // Opaque allocation is free. An observed anchor index becomes a metamorphic
  // obligation only while the independent source model keeps that key alive;
  // temporary window absence does not end its support.
  const anchorIndices = new Map<number, string>()
  try {
    for (const item of trace) {
      if (item.checkpoint === `hook output delta`)
        relation.add(item.value as HookDelta)
      if (item.checkpoint === `hook native return`) {
        checkpoint = `hook native return: ${nativeAt}`
        const actual = item.value as {
          hook: number
          command: HookCommand
          result: HookDelta
        }
        const wanted = expected.nativeReturns[nativeAt++]
        if (!wanted)
          return (
            differs(
              checkpoint,
              `reference native return exists`,
              wanted,
              true,
            ) ?? pass
          )
        record(
          `authored native return`,
          [actual.hook, actual.command],
          [wanted.hook, wanted.command],
          true,
        )
        // Only this fresh row has a known return-time source prefix. Its
        // support comes from authored commands, independently of other rows.
        const returned = new TopKRelation<number>(record)
        returned.add(
          actual.result.filter(
            ([[key]]) => key === hookReturnMarker(history).key,
          ),
        )
        returned.expectRows(wanted.rows)
        const mismatch = verdict()
        if (mismatch.kind !== `pass`) return mismatch
      }
      if (item.checkpoint !== `hook cut`) continue
      const actual = item.value as { name: string; size: unknown }
      checkpoint = `hook pending: ${actual.name}`
      record(`ordered checkpoint`, actual.name, hookCuts[at], true)
      const wanted = expected.cuts[at++]
      if (!wanted)
        return (
          differs(checkpoint, `reference checkpoint exists`, wanted, true) ??
          pass
        )
      relation.expectRows(wanted.rows)
      record(`selected size`, actual.size, wanted.size)
      const currentIndices = relation.indicesByKey()
      for (const [key, index] of anchorIndices) {
        if (!wanted.anchors.includes(key)) anchorIndices.delete(key)
        else if (currentIndices.has(key))
          record(
            `retained anchor index`,
            [key, currentIndices.get(key)],
            [key, index],
            true,
          )
      }
      for (const key of wanted.anchors) {
        const index = currentIndices.get(key)
        if (index !== undefined && !anchorIndices.has(key))
          anchorIndices.set(key, index)
      }
      const mismatch = verdict()
      if (mismatch.kind !== `pass`) return mismatch
    }
  } catch (error) {
    rethrowOracleFailure(error)
    const mismatch = verdict()
    if (mismatch.kind !== `pass`) return mismatch
    return (
      differs(
        checkpoint,
        `signed comparison completed`,
        String(error),
        `completed`,
      ) ?? pass
    )
  }
  const complete = trace
    .filter((item) => item.checkpoint === `hook completion`)
    .map((item) => item.value)
  const missing =
    differs(
      `hook receiving`,
      `all authored native returns observed`,
      nativeAt,
      expected.nativeReturns.length,
    ) ??
    differs(
      `hook receiving`,
      `all public checkpoints observed`,
      at,
      hookCuts.length,
    ) ??
    differs(`hook receiving`, `legal receiver completed`, complete, [
      `completed`,
    ])
  if (missing) return missing
  const reentry = checkResultReentry(history, trace, expected.reentry)
  if (reentry.kind !== `pass`) return reentry
  const runResult = checkRunResult(history, trace, expected.runResult)
  if (runResult.kind !== `pass`) return runResult
  const reached = new Set(
    trace
      .filter((item) => item.checkpoint === `reach`)
      .map((item) => item.value),
  )
  for (const state of requiredHookStates.get(history) ?? []) {
    const mismatch = differs(
      `hook receiving`,
      `constructed effective-command reach`,
      reached.has(state),
      true,
    )
    if (mismatch) return mismatch
  }
  return pass
}

type ResultInput = { phase: string; command: HookCommand }

type NormalizedResult = Array<[number, number, string, number]>

// This constructs only fixture inputs. In particular, window placement uses
// authored ranks, and never reads production's rows or callback occurrence.
function resultReentryPlan(history: HookHistory) {
  const choice = history.resultReentry
  if (!choice) return null
  const groups = history.grouped ? 2 : 1
  const outer: HookCommand = {
    key: 100,
    id: history.nonce + 2 * (choice.position % (choice.anchors + 1)) - 1,
    value: `result outer:${history.nonce}`,
    weight:
      choice.outer === `insert`
        ? choice.priorNegative + history.initialSupport
        : -history.initialSupport - choice.beyond,
  }
  const peerKey =
    choice.target === `same`
      ? outer.key
      : choice.target === `peer`
        ? 2
        : groups === 2
          ? 1
          : 4
  // Preserve ordinary command profiles. The new receiver chooses an incoming
  // append after exact retirement; an inside window with a following authored
  // anchor guarantees that event independently of production's delta order.
  const changedReadmission =
    choice.changedReadmission === true &&
    choice.outer === `retire` &&
    choice.target === `same` &&
    choice.nested === 1 &&
    choice.beyond === 0 &&
    choice.window === `inside` &&
    choice.position % (choice.anchors + 1) < choice.anchors
  const nested: HookCommand =
    choice.target === `same`
      ? {
          ...outer,
          ...(changedReadmission
            ? {
                id: history.nonce + choice.anchors * 2 + 1,
                value: `result readmitted:${history.nonce}`,
              }
            : {}),
          weight: choice.nested * history.replacementSupport,
        }
      : {
          key: peerKey,
          id: history.nonce + peerKey - (peerKey % groups),
          value: `result peer:${peerKey}:${history.nonce}`,
          weight: choice.nested * history.replacementSupport,
        }
  const prefix: Array<HookCommand> = []
  for (let group = 0; group < groups; group++)
    for (let rank = 0; rank < choice.anchors; rank++) {
      const key = rank * 2 + group
      prefix.push({
        key,
        id: history.nonce + rank * 2,
        value: `result peer:${key}:${history.nonce}`,
        weight: 1,
      })
    }
  if (
    choice.peerPresent &&
    peerKey !== outer.key &&
    !prefix.some((command) => command.key === peerKey)
  )
    prefix.push({ ...nested, weight: history.retire })
  prefix.push({
    ...outer,
    weight:
      choice.outer === `insert`
        ? -choice.priorNegative
        : history.initialSupport,
  })
  const peersBefore = prefix.filter(
    (command) =>
      command.key !== outer.key &&
      command.key % groups === 0 &&
      command.weight > 0 &&
      (command.id < outer.id ||
        (command.id === outer.id && command.key < outer.key)),
  ).length
  const window =
    choice.window === `before`
      ? { offset: peersBefore + 1, limit: 1 }
      : choice.window === `inside`
        ? { offset: peersBefore, limit: 1 }
        : { offset: Math.max(0, peersBefore - 1), limit: peersBefore ? 1 : 0 }
  const prefill: HookDelta = choice.prefilled
    ? [
        [
          [
            -1000 - history.nonce,
            [
              { id: -history.nonce, value: `earlier:${history.nonce}` },
              `earlier`,
            ],
          ],
          1,
        ],
      ]
    : []
  return {
    choice,
    groups,
    outer,
    nested,
    prefix,
    window,
    prefill,
    changedReadmission,
  }
}

function normalizedResult(
  delta: ReadonlyArray<HookDelta[number]>,
): NormalizedResult {
  const masses = new Map<string, [number, number, string, number]>()
  for (const [[key, [row]], weight] of delta) {
    const identity = JSON.stringify([key, row.id, row.value])
    const previous = masses.get(identity)?.[3] ?? 0
    masses.set(identity, [key, row.id, row.value, previous + weight])
  }
  return [...masses.values()]
    .filter((row) => row[3] !== 0)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]))
}

function selectedResultDifference(
  before: ResultRows,
  after: ResultRows,
): NormalizedResult {
  const delta: HookDelta = []
  for (const [rows, weight] of [
    [before, -1],
    [after, 1],
  ] as const)
    for (const group of rows)
      for (const [key, id, value] of group)
        delta.push([[key, [{ id, value }, ``]], weight])
  return normalizedResult(delta)
}

// The reference commits each authored signed command before a notification.
// It predicts callback occurrence from selection, not from the callback trace.
// The native nested result is the difference between two recomputed selections.
function resultReentryModel(history: HookHistory) {
  const plan = resultReentryPlan(history)
  if (!plan) return null
  const commands = [...plan.prefix]
  const inputs: Array<ResultInput> = plan.prefix.map((command) => ({
    phase: `prefix`,
    command: { ...command },
  }))
  const select = (
    window: { offset: number; limit: number | null } = plan.window,
  ) => selectedHookRows(commands, window, plan.groups)
  const size = (rows: ResultRows) =>
    rows.reduce((sum, group) => sum + group.length, 0)
  let anchors = selectedHookRows(
    commands,
    { offset: 0, limit: null },
    plan.groups,
  )
    .flat()
    .map(([key]) => key)
  const cuts: Array<{
    name: string
    rows: ResultRows
    anchors: Array<number>
    size: number
  }> = []
  const cut = (
    name: string,
    window: { offset: number; limit: number | null } = plan.window,
  ) => {
    const rows = select(window)
    cuts.push({ name, rows, size: size(rows), anchors: [...anchors] })
  }
  const add = (phase: string, command: HookCommand) => {
    inputs.push({ phase, command: { ...command } })
    commands.push(command)
    const present = new Set(
      selectedHookRows(commands, { offset: 0, limit: null }, plan.groups)
        .flat()
        .map(([key]) => key),
    )
    anchors = anchors.filter((key) => present.has(key))
  }
  cut(`prefix full`, { offset: 0, limit: null })
  cut(`requested window`)
  const before = select()
  add(`outer`, plan.outer)
  const afterOuter = select()
  const notification = selectedResultDifference(before, afterOuter).length !== 0
  const sizes: Array<{ name: string; size: number }> = []
  let nested: NormalizedResult | null = null
  if (notification) {
    sizes.push({ name: `before nested`, size: size(afterOuter) })
    add(`nested`, plan.nested)
    const afterNested = select()
    nested = selectedResultDifference(afterOuter, afterNested)
    sizes.push({ name: `after nested`, size: size(afterNested) })
  }
  const coreInputCount = inputs.length
  cut(`outer return`)
  cut(`reopened`, { offset: 0, limit: null })
  const effective = [...commands]
  for (const command of effective)
    add(`drain`, { ...command, weight: -command.weight })
  cut(`drain`, { offset: 0, limit: null })
  const next = {
    ...plan.outer,
    id: plan.outer.id + 20,
    value: `following:${history.nonce}`,
    weight: 1,
  }
  add(`next use`, next)
  cut(`next use`, { offset: 0, limit: null })
  add(`final drain`, { ...next, weight: -1 })
  cut(`final drain`, { offset: 0, limit: null })
  return {
    inputs,
    coreInputCount,
    cuts,
    sizes,
    nested,
    notification,
    prefill: plan.prefill,
  }
}

function resultReentryState(
  history: Pick<HookHistory, `grouped`>,
  choice: ResultReentry,
) {
  return `caller result ${history.grouped ? `grouped` : `raw`} ${choice.outer} ${choice.target} ${choice.nested > 0 ? `positive` : `negative`} ${choice.window}`
}
const soleResultReentryState = `sole selected row re-admitted from its caller result`
const outgoingResultState = `before-window admission reenters its retiring key`
const resultReentryCases = [false, true].flatMap((groupedReceiver) =>
  ([`insert`, `retire`] as const).flatMap((outer) =>
    ([`same`, `peer`, `other`] as const).flatMap((target) =>
      ([-1, 1] as const).flatMap((nested) =>
        ([`before`, `inside`, `after`] as const).map((window) => ({
          grouped: groupedReceiver,
          outer,
          target,
          nested,
          window,
        })),
      ),
    ),
  ),
)
// These are public receiving geometries, not assertions about arena slots.
const penultimateReadmissionCases = [false, true].flatMap((groupedReceiver) =>
  ([`separate`, `shared`] as const).flatMap((sink) =>
    ([1, 2] as const).map((anchors) => ({ groupedReceiver, sink, anchors })),
  ),
)
function penultimateReadmissionState(
  groupedReceiver: boolean,
  anchors: number,
  sink: `separate` | `shared`,
): string {
  return `caller result ${groupedReceiver ? `grouped` : `raw`} ${anchors + 1}-row penultimate retirement readmits a changed row from incoming callback ${sink}`
}
const resultReentryStates = [
  ...penultimateReadmissionCases.map(({ groupedReceiver, anchors, sink }) =>
    penultimateReadmissionState(groupedReceiver, anchors, sink),
  ),
  ...resultReentryCases.map((choice) =>
    resultReentryState(choice, {
      ...choice,
      anchors: 3,
      position: 1,
      priorNegative: 0,
      beyond: 0,
      peerPresent: true,
      prefilled: false,
    }),
  ),
  soleResultReentryState,
  outgoingResultState,
]
const resultReentryConstructions: Array<ConstructedHistory<HookHistory>> = [
  ...resultReentryCases.map((choice) => ({
    name: resultReentryState(choice, {
      ...choice,
      anchors: 3,
      position: 1,
      priorNegative: 0,
      beyond: 0,
      peerPresent: true,
      prefilled: false,
    }),
    enters: [
      ...hookStates,
      resultReentryState(choice, {
        ...choice,
        anchors: 3,
        position: 1,
        priorNegative: 0,
        beyond: 0,
        peerPresent: true,
        prefilled: false,
      }),
    ],
    build: (base: HookHistory): HookHistory => {
      const resultReentry: ResultReentry = {
        anchors: 3,
        position: 1,
        priorNegative: base.resultReentry?.priorNegative ?? base.retire % 3,
        beyond: base.resultReentry?.beyond ?? base.pending % 3,
        peerPresent: base.resultReentry?.peerPresent ?? base.forward,
        prefilled: base.resultReentry?.prefilled ?? base.forward,
        outer: choice.outer,
        target: choice.target,
        nested: choice.nested,
        window: choice.window,
      }
      const history: HookHistory = {
        ...base,
        grouped: choice.grouped,
        routing: `native only`,
        resultReentry,
      }
      requiredHookStates.set(history, [
        ...hookStates,
        resultReentryState(history, resultReentry),
      ])
      return history
    },
  })),
  {
    name: `sole retirement reenters its selected key`,
    enters: [...hookStates, soleResultReentryState],
    build: (base): HookHistory => {
      const history: HookHistory = {
        ...base,
        grouped: false,
        routing: `native only`,
        resultReentry: {
          outer: `retire`,
          target: `same`,
          nested: 1,
          window: `inside`,
          anchors: 0,
          position: 0,
          priorNegative: 0,
          beyond: 0,
          peerPresent: false,
          prefilled: base.forward,
        },
      }
      requiredHookStates.set(history, [...hookStates, soleResultReentryState])
      return history
    },
  },
  {
    name: `before-window admission reenters its retiring key`,
    enters: [...hookStates, outgoingResultState],
    build: (base): HookHistory => {
      const history: HookHistory = {
        ...base,
        grouped: false,
        routing: `native only`,
        replacementSupport: base.initialSupport,
        resultReentry: {
          outer: `insert`,
          target: `same`,
          nested: -1,
          window: `before`,
          anchors: 3,
          position: 1,
          priorNegative: 0,
          beyond: 0,
          peerPresent: false,
          prefilled: base.forward,
        },
      }
      requiredHookStates.set(history, [...hookStates, outgoingResultState])
      return history
    },
  },
]

// Sink identity changes where the receiver appends, never the signed-command
// reference. Keep every original construction and also run it with one shared
// array. The causal round trips force the nested call to owe deltas before the
// outer call resumes, with raw and grouped receiving paths kept distinct.
const sharedResultState = (groupedReceiver: boolean) =>
  `shared caller result ${groupedReceiver ? `grouped` : `raw`} before-window round trip`
const sharedResultConstructions: Array<ConstructedHistory<HookHistory>> = [
  ...resultReentryConstructions.map(({ name, enters, build }) => ({
    name: `${name} with shared caller result`,
    enters,
    build: (base: HookHistory): HookHistory => {
      const built = build(base)
      const history: HookHistory = {
        ...built,
        resultReentry: { ...built.resultReentry!, sink: `shared` },
      }
      requiredHookStates.set(history, [...enters])
      return history
    },
  })),
  ...[false, true].map((groupedReceiver) => ({
    name: sharedResultState(groupedReceiver),
    enters: [
      ...hookStates,
      ...(groupedReceiver ? [] : [outgoingResultState]),
      sharedResultState(groupedReceiver),
    ],
    build: (base: HookHistory): HookHistory => {
      const original = resultReentryConstructions.find(
        ({ name }) => name === outgoingResultState,
      )!
      const built = original.build(base)
      const history: HookHistory = {
        ...built,
        grouped: groupedReceiver,
        resultReentry: { ...built.resultReentry!, sink: `shared` },
      }
      requiredHookStates.set(history, [
        ...hookStates,
        ...(groupedReceiver ? [] : [outgoingResultState]),
        sharedResultState(groupedReceiver),
      ])
      return history
    },
  })),
]

// Keep the original constructions and their shared clones unchanged. These
// additions force exact retirement and a distinguishable new incarnation on
// both real caller-result sinks, while retaining generated weights and payloads.
const penultimateReadmissionConstructions: Array<
  ConstructedHistory<HookHistory>
> = penultimateReadmissionCases.map(({ groupedReceiver, anchors, sink }) => {
  const state = penultimateReadmissionState(groupedReceiver, anchors, sink)
  return {
    name: state,
    enters: [...hookStates, state],
    build: (base: HookHistory): HookHistory => {
      const history: HookHistory = {
        ...base,
        grouped: groupedReceiver,
        routing: `native only`,
        resultReentry: {
          outer: `retire`,
          target: `same`,
          nested: 1,
          window: `inside`,
          anchors,
          position: anchors - 1,
          priorNegative: 0,
          beyond: 0,
          peerPresent: false,
          prefilled: base.resultReentry?.prefilled ?? base.forward,
          sink,
          changedReadmission: true,
        },
      }
      requiredHookStates.set(history, [...hookStates, state])
      return history
    },
  }
})

// A real supplied Array Proxy chooses the first append for ordinary profiles,
// or the first positive append for changed readmission, independently of the
// append method and outer delta order. Reentry records size at
// callback entry, runs one ordinary native command, then records its exact result
// before publishing any graph output. A shared sink records only the nested
// call's appended suffix at its native return and is published once. Later cuts
// integrate all signed output, so an outer append cannot erase nested changes.
function driveResultReentry(
  history: HookHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const plan = resultReentryPlan(history)
  if (!plan) return
  const graph = new D2(),
    input = graph.newInput<[number, Row]>()
  const writer = graph.newInput<[number, [Row, string]]>().writer
  const reader = writer.newReader()
  let readSize!: () => number
  let move!: (window: { offset?: number | null; limit?: number | null }) => void
  const options = {
    offset: 0,
    limit: null,
    valueExtractor: (row: Row) => row.id,
    setSizeCallback: (fn: () => number) => {
      readSize = fn
    },
    setWindowFn: (fn: typeof move) => {
      move = fn
    },
  }
  const operator = history.grouped
    ? new GroupedTopKWithFractionalIndexOperator<number, Row, number>(
        input.connectReader(),
        writer,
        (a, b) => a - b,
        { ...options, groupKeyFn: (key) => key % 2 },
      )
    : new TopKWithFractionalIndexOperator<number, Row, number>(
        input.connectReader(),
        writer,
        (a, b) => a - b,
        options,
      )
  graph.addOperator(operator)
  graph.finalize()
  const native = operator.processElement
  const commands: Array<HookCommand> = []
  const copy = (delta: HookDelta): HookDelta =>
    delta.map(([[key, [row, index]], weight]) => [
      [key, [{ ...row }, index]],
      weight,
    ])
  const invoke = (phase: string, command: HookCommand, result: HookDelta) => {
    commands.push({ ...command })
    observe(`result reentry input`, { phase, command: { ...command } })
    native.call(
      operator,
      command.key,
      { id: command.id, value: command.value },
      command.weight,
      result,
    )
  }
  const publish = (result: HookDelta) => {
    if (result.length) writer.sendData(result)
  }
  const cut = (name: string) => {
    graph.run()
    for (const message of reader.drain())
      observe(`result reentry output`, copy(message.getInner()))
    observe(`result reentry cut`, { name, size: readSize() })
  }
  try {
    for (const command of plan.prefix) {
      const result: HookDelta = []
      invoke(`prefix`, command, result)
      publish(result)
    }
    cut(`prefix full`)
    move(plan.window)
    cut(`requested window`)
    const target = copy(plan.prefill)
    const nested: Array<HookDelta> = []
    let notifications = 0
    // The changed-readmission receiver chooses its first positive append. An
    // earlier outgoing append stays in the outer sink without triggering it.
    // Ordinary histories keep their original first-append receiver.
    const result: HookDelta = new Proxy(target, {
      set(array, property, value, receiver) {
        const assigned = Reflect.set(array, property, value, receiver)
        if (
          notifications === 0 &&
          typeof property === `string` &&
          /^(0|[1-9][0-9]*)$/.test(property) &&
          Number(property) >= plan.prefill.length &&
          (!plan.changedReadmission || (value as HookDelta[number])[1] > 0)
        ) {
          notifications++
          observe(`result reentry size`, {
            name: `before nested`,
            size: readSize(),
          })
          const shared = plan.choice.sink === `shared`
          const changes: HookDelta = shared ? result : []
          const from = changes.length
          invoke(`nested`, plan.nested, changes)
          observe(`result reentry native return`, copy(changes.slice(from)))
          observe(`result reentry size`, {
            name: `after nested`,
            size: readSize(),
          })
          if (!shared) nested.push(changes)
        }
        return assigned
      },
    })
    invoke(`outer`, plan.outer, result)
    observe(`result reentry prefix`, copy(target.slice(0, plan.prefill.length)))
    observe(`result reentry notifications`, notifications)
    publish(target.slice(plan.prefill.length))
    for (const changes of nested) publish(changes)
    cut(`outer return`)
    move({ offset: 0, limit: null })
    cut(`reopened`)
    const effective = [...commands]
    for (const command of effective) {
      const changes: HookDelta = []
      invoke(`drain`, { ...command, weight: -command.weight }, changes)
      publish(changes)
    }
    cut(`drain`)
    const next = {
      ...plan.outer,
      id: plan.outer.id + 20,
      value: `following:${history.nonce}`,
      weight: 1,
    }
    const following: HookDelta = []
    invoke(`next use`, next, following)
    publish(following)
    cut(`next use`)
    const final: HookDelta = []
    invoke(`final drain`, { ...next, weight: -1 }, final)
    publish(final)
    cut(`final drain`)
    observe(`reach`, resultReentryState(history, plan.choice))
    if (
      plan.changedReadmission &&
      (plan.choice.anchors === 1 || plan.choice.anchors === 2) &&
      plan.choice.position % (plan.choice.anchors + 1) ===
        plan.choice.anchors - 1 &&
      plan.choice.window === `inside` &&
      notifications === 1
    )
      observe(
        `reach`,
        penultimateReadmissionState(
          history.grouped,
          plan.choice.anchors,
          plan.choice.sink ?? `separate`,
        ),
      )
    if (
      !history.grouped &&
      plan.choice.anchors === 0 &&
      plan.choice.outer === `retire` &&
      plan.choice.target === `same` &&
      plan.choice.nested === 1 &&
      plan.choice.window === `inside` &&
      plan.choice.beyond === 0 &&
      notifications === 1
    )
      observe(`reach`, soleResultReentryState)
    if (
      !history.grouped &&
      plan.choice.outer === `insert` &&
      plan.choice.target === `same` &&
      plan.choice.nested === -1 &&
      plan.choice.window === `before` &&
      plan.choice.anchors === 3 &&
      plan.choice.position === 1 &&
      history.replacementSupport === history.initialSupport &&
      notifications === 1
    )
      observe(`reach`, outgoingResultState)
    if (
      plan.choice.sink === `shared` &&
      plan.choice.outer === `insert` &&
      plan.choice.target === `same` &&
      plan.choice.nested === -1 &&
      plan.choice.window === `before` &&
      plan.choice.anchors === 3 &&
      plan.choice.position === 1 &&
      plan.choice.priorNegative === 0 &&
      plan.choice.beyond === 0 &&
      history.replacementSupport === history.initialSupport &&
      notifications === 1
    )
      observe(`reach`, sharedResultState(history.grouped))
    observe(`result reentry completion`, `completed`)
  } catch (error) {
    rethrowOracleFailure(error)
    observe(
      `result reentry completion`,
      error instanceof Error
        ? { name: error.name, message: error.message }
        : String(error),
    )
  }
}

function checkResultReentry(
  history: HookHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof resultReentryModel>,
): Verdict {
  if (!expected) return pass
  const select = (checkpoint: string) =>
    trace
      .filter((item) => item.checkpoint === checkpoint)
      .map((item) => item.value)
  const direct =
    differs(
      `caller result reentry`,
      `authored callback input prefix observed`,
      select(`result reentry input`).slice(0, expected.coreInputCount),
      expected.inputs.slice(0, expected.coreInputCount),
    ) ??
    differs(
      `caller result reentry`,
      `actual result notification observed`,
      select(`result reentry notifications`),
      [expected.notification ? 1 : 0],
    ) ??
    differs(
      `caller result reentry`,
      `selected size at native callback cuts`,
      select(`result reentry size`),
      expected.sizes,
    ) ??
    differs(
      `caller result reentry`,
      `nested native result immediate`,
      select(`result reentry native return`).map((delta) =>
        normalizedResult(delta as HookDelta),
      ),
      expected.nested === null ? [] : [expected.nested],
    ) ??
    differs(
      `caller result reentry`,
      `earlier caller result preserved`,
      select(`result reentry prefix`),
      [expected.prefill],
    ) ??
    differs(
      `caller result reentry`,
      `authored native inputs observed`,
      select(`result reentry input`),
      expected.inputs,
    ) ??
    differs(
      `caller result reentry`,
      `legal native result receiver completed`,
      select(`result reentry completion`),
      [`completed`],
    )
  if (direct) return direct
  const comparisons: Array<Observation> = []
  let checkpoint = `caller result reentry`,
    at = 0
  const record = (
    law: string,
    actual: unknown,
    wanted: unknown,
    structural = false,
  ) =>
    comparisons.push({
      checkpoint,
      value: {
        law: `${law} at ${checkpoint}`,
        actual,
        expected: wanted,
        structural,
      },
    })
  const verdict = () =>
    checkTopKComparisons(
      history,
      comparisons,
      topKReferences(history, comparisons),
    )
  const groups = history.grouped ? 2 : 1
  const relations = Array.from(
    { length: groups },
    () => new TopKRelation<number>(record),
  )
  const remembered = new Map<number, string>()
  try {
    for (const item of trace) {
      if (item.checkpoint === `result reentry output`)
        for (const change of item.value as HookDelta)
          relations[change[0][0] % groups]!.add([change])
      if (item.checkpoint !== `result reentry cut`) continue
      const actual = item.value as { name: string; size: number }
      const wanted = expected.cuts[at++]
      if (!wanted)
        return (
          differs(checkpoint, `reference result cut exists`, wanted, true) ??
          pass
        )
      checkpoint = `caller result ${wanted.name}`
      record(`ordered public cut`, actual.name, wanted.name, true)
      record(`selected size`, actual.size, wanted.size)
      for (let group = 0; group < groups; group++) {
        relations[group]!.expectRows(wanted.rows[group]!)
        const indices = relations[group]!.indicesByKey()
        for (const [key, index] of remembered)
          if (!wanted.anchors.includes(key)) remembered.delete(key)
          else if (indices.has(key))
            record(`continuously supported index`, indices.get(key), index)
        for (const key of wanted.anchors)
          if (indices.has(key) && !remembered.has(key))
            remembered.set(key, indices.get(key)!)
      }
      const mismatch = verdict()
      if (mismatch.kind !== `pass`) return mismatch
    }
  } catch (error) {
    rethrowOracleFailure(error)
    const mismatch = verdict()
    if (mismatch.kind !== `pass`) return mismatch
    return (
      differs(
        checkpoint,
        `signed result comparison completed`,
        String(error),
        `completed`,
      ) ?? pass
    )
  }
  return (
    differs(
      `caller result reentry`,
      `every public result cut observed`,
      at,
      expected.cuts.length,
    ) ?? pass
  )
}

const runResultName = (groupedReceiver: boolean, choice: RunResult) =>
  `${runResultState(groupedReceiver, choice)}${choice.interleave ? ` interleaved` : ``}${choice.compareMove ? ` comparator move` : ``}${choice.earlier ? ` earlier custom result` : ``}`
const runResultCases = [
  ...[false, true].flatMap((groupedReceiver) =>
    ([`replace`, `withdraw`, `admit`] as const).flatMap((mode) =>
      ([`full`, `finite`, `hidden`] as const).map((window) => ({
        groupedReceiver,
        mode,
        window,
        interleave: false,
        compareMove: false,
        earlier: false,
      })),
    ),
  ),
  ...[false, true].flatMap((groupedReceiver) =>
    [false, true].map((interleave) => ({
      groupedReceiver,
      mode: `replace` as const,
      window: `full` as const,
      interleave,
      compareMove: true,
      earlier: false,
    })),
  ),
  ...[false, true].flatMap((groupedReceiver) =>
    [false, true].map((interleave) => ({
      groupedReceiver,
      mode: `replace` as const,
      window: `full` as const,
      interleave,
      compareMove: false,
      earlier: true,
    })),
  ),
]
const runResultConstructions: Array<ConstructedHistory<HookHistory>> =
  runResultCases.map((choice) => ({
    name: runResultName(choice.groupedReceiver, {
      ...choice,
      count: 20,
      late: true,
    }),
    enters: [
      ...hookStates,
      ...runResultRequirements(choice.groupedReceiver, {
        ...choice,
        count: 20,
        late: true,
      }),
    ],
    build: (base: HookHistory): HookHistory => {
      const history: HookHistory = {
        ...base,
        grouped: choice.groupedReceiver,
        occupied:
          choice.interleave || choice.earlier
            ? Math.max(1, base.occupied)
            : base.occupied,
        routing: `native only`,
        runResult: {
          count: base.runResult?.count ?? 16 + (base.pending % 9),
          mode: choice.mode,
          window: choice.window,
          late: base.runResult?.late ?? base.forward,
          interleave: choice.interleave,
          compareMove: choice.compareMove,
          earlier: choice.earlier,
        },
      }
      requiredHookStates.set(history, [
        ...hookStates,
        ...runResultRequirements(history.grouped, history.runResult!),
      ])
      return history
    },
  }))
// Authored group choices do not prescribe which group publishes first. The
// callback records whether its actual commands crossed that observed group;
// optional metadata consultation and group traversal order remain free.
const crossGroupCases = ([`one`, `split`] as const).flatMap((targetGroup) =>
  [false, true].flatMap((occupiedGroup) =>
    ([`replace`, `withdraw`, `admit`] as const).flatMap((mode) =>
      ([`full`, `finite`] as const).map((window) => ({
        targetGroup,
        occupiedGroup,
        mode,
        window,
      })),
    ),
  ),
)
const crossGroupName = (choice: (typeof crossGroupCases)[number]) =>
  `graph result authored ${choice.targetGroup} group ${choice.mode} ${choice.window} ${choice.occupiedGroup ? `occupied interleaved` : `cold`}`
const crossGroupConstructions: Array<ConstructedHistory<HookHistory>> =
  crossGroupCases.map((choice) => ({
    name: crossGroupName(choice),
    enters: [
      ...hookStates,
      ...runResultRequirements(true, {
        count: 20,
        late: true,
        interleave: choice.occupiedGroup,
        earlier: false,
        compareMove: false,
        ...choice,
      }),
    ],
    build: (base: HookHistory): HookHistory => {
      const runResult: RunResult = {
        count: base.runResult?.count ?? 16 + (base.pending % 9),
        late: base.runResult?.late ?? base.forward,
        interleave: choice.occupiedGroup,
        earlier: false,
        compareMove: false,
        targetGroup: choice.targetGroup,
        mode: choice.mode,
        window: choice.window,
      }
      const history: HookHistory = {
        ...base,
        grouped: true,
        occupied: choice.occupiedGroup ? Math.max(1, base.occupied) : 0,
        routing: `native only`,
        runResult,
      }
      requiredHookStates.set(history, [
        ...hookStates,
        ...runResultRequirements(true, runResult),
      ])
      return history
    },
  }))

// The extractor is an ordinary receiving boundary. Completed graph cuts keep
// the same signed model and opaque-index check as caller-result receiving.
// An overlap can retire only its authored target; unrelated installed anchors
// remain strict. A same-key outer retirement may linearize before or after its
// nested admission, so the existing retirement rule permits either old or new
// indices for that key alone. Direct receiving additionally observes one size;
// batch receiving waits until graph drain because other inputs may be pending.
const extractorModes = [
  `same withdraw`,
  `same admit`,
  `same replace`,
  `same readmit`,
  `earlier withdraw`,
  `earlier replace`,
  `peer withdraw`,
  `peer admit`,
  `peer retain`,
  `other withdraw`,
] as const
const extractorName = (groupedReceiver: boolean, choice: RunResult) =>
  `extractor ${groupedReceiver ? `grouped` : `raw`} ${choice.extractorBatch ? `batch` : `direct`} ${choice.extractor}${choice.extractorMove ? ` move` : ``}${choice.extractorShared && !choice.extractorBatch ? ` shared` : ``}${choice.extractorCrossGroup ? ` cross group` : ``}${choice.extractorReplacement ? ` replacement payload` : ``}`

const extractorCases = [false, true].flatMap((groupedReceiver) =>
  [false, true].flatMap((batch) =>
    extractorModes.map((extractor) => ({
      grouped: groupedReceiver,
      batch,
      extractor,
      move: false,
      shared: false,
      crossGroup: false,
      replacement: false,
    })),
  ),
)
extractorCases.push(
  ...[false, true].flatMap((groupedReceiver) =>
    [false, true].flatMap((batch) =>
      [`same withdraw`, `earlier replace`, `peer retain`].map((extractor) => ({
        grouped: groupedReceiver,
        batch,
        extractor: extractor as (typeof extractorModes)[number],
        move: true,
        shared: false,
        crossGroup: false,
        replacement: false,
      })),
    ),
  ),
)
extractorCases.push(
  ...[false, true].flatMap((groupedReceiver) =>
    [`same withdraw`, `same replace`, `same readmit`].map((extractor) => ({
      grouped: groupedReceiver,
      batch: false,
      extractor: extractor as (typeof extractorModes)[number],
      move: false,
      shared: true,
      crossGroup: false,
      replacement: false,
    })),
  ),
)
extractorCases.push(
  ...[false, true]
    .flatMap((groupedReceiver) =>
      [false, true].flatMap((batch) =>
        [false, true].flatMap((crossGroup) =>
          [false, true].map((replacement) => ({
            grouped: groupedReceiver,
            batch,
            extractor: `earlier replace` as const,
            move: false,
            shared: false,
            crossGroup,
            replacement,
          })),
        ),
      ),
    )
    .filter(
      (choice) =>
        (choice.crossGroup || choice.replacement) &&
        (!choice.crossGroup || choice.grouped),
    ),
)
extractorCases.push({
  grouped: true,
  batch: true,
  extractor: `earlier withdraw`,
  move: false,
  shared: false,
  crossGroup: true,
  replacement: false,
})
const extractorConstructions: Array<ConstructedHistory<HookHistory>> =
  extractorCases.map((choice) => {
    const runResult: RunResult = {
      count: 20,
      mode: `withdraw`,
      window: `full`,
      late: false,
      extractor: choice.extractor,
      extractorBatch: choice.batch,
      extractorMove: choice.move,
      extractorShared: choice.shared,
      extractorCrossGroup: choice.crossGroup,
      extractorReplacement: choice.replacement,
    }
    return {
      name: extractorName(choice.grouped, runResult),
      enters: [
        ...hookStates,
        ...extractorRequirements(choice.grouped, runResult),
      ],
      build: (base: HookHistory): HookHistory => {
        const history: HookHistory = {
          ...base,
          grouped: choice.grouped,
          occupied: Math.max(1, base.occupied),
          routing: `native only`,
          runResult: {
            ...runResult,
            count: base.runResult?.count ?? 16 + (base.pending % 9),
          },
        }
        requiredHookStates.set(history, [
          ...hookStates,
          ...extractorRequirements(choice.grouped, history.runResult!),
        ])
        return history
      },
    }
  })

const detachConstructions: Array<ConstructedHistory<HookHistory>> = [
  false,
  true,
].flatMap((groupedReceiver) =>
  ([`roundtrip`, `neutral`] as const).map((detach) => ({
    name: detachState(groupedReceiver, detach),
    enters: [...hookStates, detachState(groupedReceiver, detach)],
    build: (base: HookHistory): HookHistory => {
      const history: HookHistory = {
        ...base,
        grouped: groupedReceiver,
        occupied: Math.max(1, base.occupied),
        routing: `native only`,
        runResult: {
          count: 16 + (base.pending % 9),
          mode: `withdraw`,
          window: `full`,
          late: false,
          resultDetachment: detach,
        },
      }
      requiredHookStates.set(history, [
        ...hookStates,
        detachState(groupedReceiver, detach),
      ])
      return history
    },
  })),
)
const extractorPeerMoveConstructions: Array<ConstructedHistory<HookHistory>> = [
  false,
  true,
].map((groupedReceiver) => ({
  name: `extractor ${groupedReceiver ? `grouped` : `raw`} direct peer admit comparator move`,
  enters: [
    ...hookStates,
    `extractor ${groupedReceiver ? `grouped` : `raw`} direct peer admit`,
    `graph result compareMove receiving attempted ${groupedReceiver ? `grouped` : `raw`}`,
  ],
  build: (base: HookHistory): HookHistory => {
    const history: HookHistory = {
      ...base,
      grouped: groupedReceiver,
      occupied: Math.max(1, base.occupied),
      routing: `native only`,
      runResult: {
        count: 16 + (base.pending % 9),
        mode: `withdraw`,
        window: `full`,
        late: false,
        extractor: `peer admit`,
        extractorBatch: false,
        compareMove: true,
      },
    }
    requiredHookStates.set(history, [
      ...hookStates,
      `extractor ${groupedReceiver ? `grouped` : `raw`} direct peer admit`,
      `graph result compareMove receiving attempted ${groupedReceiver ? `grouped` : `raw`}`,
    ])
    return history
  },
}))

const extractorPeerPairConstructions: Array<ConstructedHistory<HookHistory>> = [
  false,
  true,
].map((groupedReceiver) => ({
  name: peerPairState(groupedReceiver),
  enters: [
    ...hookStates,
    peerPairState(groupedReceiver),
    `extractor ${groupedReceiver ? `grouped` : `raw`} direct peer admit`,
  ],
  build: (base: HookHistory): HookHistory => {
    const history: HookHistory = {
      ...base,
      grouped: groupedReceiver,
      occupied: 1,
      offset: 3,
      limit: 0,
      routing: `native only`,
      runResult: {
        count: 16 + (base.pending % 9),
        mode: `withdraw`,
        window: `finite`,
        late: false,
        extractor: `peer admit`,
        extractorBatch: false,
        extractorAnchors: true,
      },
    }
    requiredHookStates.set(history, [
      ...hookStates,
      peerPairState(groupedReceiver),
      `extractor ${groupedReceiver ? `grouped` : `raw`} direct peer admit`,
    ])
    return history
  },
}))

const extractorNoPeerConstructions: Array<ConstructedHistory<HookHistory>> = [
  false,
  true,
].flatMap((groupedReceiver) =>
  [false, true].flatMap((batch) =>
    (
      [`same withdraw`, `same admit`, `same replace`, `same readmit`] as const
    ).map((extractor) => ({
      name: `${extractorNoPeerState(groupedReceiver, batch)} ${extractor}`,
      enters: [
        ...hookStates,
        extractorNoPeerState(groupedReceiver, batch),
        `extractor ${groupedReceiver ? `grouped` : `raw`} ${batch ? `batch` : `direct`} ${extractor}`,
      ],
      build: (base: HookHistory): HookHistory => {
        const history: HookHistory = {
          ...base,
          grouped: groupedReceiver,
          occupied: 0,
          routing: `native only`,
          runResult: {
            count: 16 + (base.pending % 9),
            mode: `withdraw`,
            window: `full`,
            late: false,
            extractor,
            extractorBatch: batch,
            extractorAnchors: false,
          },
        }
        requiredHookStates.set(history, [
          ...hookStates,
          extractorNoPeerState(groupedReceiver, batch),
          `extractor ${groupedReceiver ? `grouped` : `raw`} ${batch ? `batch` : `direct`} ${extractor}`,
        ])
        return history
      },
    })),
  ),
)

oracleProperty<HookHistory, ReturnType<typeof hookModel>>({
  id: `ivm.topk-hook-pending-support`,
  law: {
    statement: `At each graph-drain cut, positive effective keyed support from graph inputs with actual hook interceptions replaced by authored four-argument native calls equals the unit indexed output and selected size; continuously supported occupied anchors retain their opaque indices through hiding and reopening. In a full window, the fresh marker's supplied result reflects each authored native insert and withdrawal at its return. Support commits before caller-result notification, including a bounded ordinary native reentry; nested output and selected size reflect the admitted support at their public cuts.`,
    authority: `The existing signed TopK support/window and retained fractional-index laws, and 2026-12-01-topk-main-integration.md's four-argument immediate native/super-call contract. No within-run lookup granularity is prescribed.`,
    limits: `Finite numeric keys and scalar Row payloads, 0..3 occupied anchors, 1..24 candidate native-prefix rows, one trigger row, bounded weights and windows. All-native dispatch is legal. Mixed native/custom reach is measured separately, not required by a getter-read or rebinding promise. The conditional marker check does not infer default admission order. A separate generated caller-result receiver judges one nested native call, per-group row selection, size reads, retained indices, drain and next use; deeper nesting and rich payloads remain unexercised. TOPK-GLOBAL-HOOK-1 excludes reentry injected into private storage by global standard-library patches; actual caller-result reentry remains supported.`,
  },
  owns: [`src/operators/topKWithFractionalIndex.ts`],
  histories: {
    arbitrary: hookHistory,
    runs: 100,
    fixedSeeds: [409033],
    states: [
      ...hookStates,
      hookAnchorState,
      hookReturnState,
      ...hookReturnStates,
      ...resultReentryStates,
      ...[false, true].map(sharedResultState),
      ...new Set(
        runResultCases.flatMap((choice) =>
          runResultRequirements(choice.groupedReceiver, {
            ...choice,
            count: 20,
            late: true,
          }),
        ),
      ),
      `graph result authored one group receiving attempted`,
      `graph result authored split group receiving attempted`,
      ...[false, true].map(peerPairState),
      ...[false, true].flatMap((groupedReceiver) =>
        [false, true].map((batch) =>
          extractorNoPeerState(groupedReceiver, batch),
        ),
      ),
      ...[false, true].flatMap((groupedReceiver) =>
        ([`roundtrip`, `neutral`] as const).map((mode) =>
          detachState(groupedReceiver, mode),
        ),
      ),
      ...new Set(
        extractorCases.flatMap((choice) =>
          extractorRequirements(choice.grouped, {
            count: 20,
            mode: `withdraw`,
            window: `full`,
            late: false,
            extractor: choice.extractor,
            extractorBatch: choice.batch,
            extractorMove: choice.move,
            extractorShared: choice.shared,
            extractorCrossGroup: choice.crossGroup,
            extractorReplacement: choice.replacement,
          }),
        ),
      ),
    ],
    measured: [
      `native prefix followed by custom hook`,
      `graph result callback executed raw`,
      `graph result callback executed grouped`,
      `graph result comparator move executed`,
      `graph result other-group callback executed`,
    ],
    constructed: [
      ...hookConstructions,
      ...resultReentryConstructions,
      ...sharedResultConstructions,
      ...penultimateReadmissionConstructions,
      ...runResultConstructions,
      ...crossGroupConstructions,
      ...extractorConstructions,
      ...extractorPeerMoveConstructions,
      ...extractorPeerPairConstructions,
      ...extractorNoPeerConstructions,
      ...detachConstructions,
    ],
    fixed: [
      {
        name: `fresh extraction can withdraw its own sole admission`,
        history: {
          occupied: 0,
          pending: 1,
          initialSupport: 1,
          retire: 1,
          forward: false,
          grouped: false,
          routing: `native only`,
          offset: 0,
          limit: null,
          nonce: 0,
          replacementSupport: 1,
          runResult: {
            count: 16,
            mode: `withdraw`,
            window: `full`,
            late: false,
            extractor: `same withdraw`,
            extractorAnchors: false,
          },
        },
      },
      {
        name: `comparator can hide a fresh peer during its native call`,
        history: {
          occupied: 1,
          pending: 1,
          initialSupport: 1,
          retire: 1,
          forward: false,
          grouped: false,
          routing: `native first`,
          offset: 0,
          limit: 0,
          nonce: 0,
          replacementSupport: 1,
          runResult: {
            count: 16,
            mode: `replace`,
            window: `full`,
            late: false,
            compareMove: true,
            extractor: `peer admit`,
          },
        },
      },
      {
        name: `shared result survives a before-window admission round trip`,
        history: {
          occupied: 0,
          pending: 1,
          initialSupport: 1,
          retire: 1,
          forward: false,
          grouped: false,
          routing: `native only`,
          offset: 0,
          limit: null,
          nonce: 0,
          replacementSupport: 1,
          resultReentry: {
            outer: `insert`,
            target: `same`,
            nested: -1,
            window: `before`,
            anchors: 3,
            position: 1,
            priorNegative: 0,
            beyond: 0,
            peerPresent: false,
            prefilled: false,
            sink: `shared`,
          },
        },
      },
      {
        name: `native admission retired by a later custom hook`,
        history: {
          occupied: 0,
          pending: 1,
          initialSupport: 1,
          retire: 1,
          forward: false,
          grouped: false,
          routing: `native first`,
          offset: 0,
          limit: null,
          nonce: 0,
          replacementSupport: 1,
        },
      },
    ],
  },
  model: hookModel,
  driver: driveHookCommands,
  check: checkHookCommands,
  calibrations: [
    ...[
      ...runResultConstructions,
      ...crossGroupConstructions,
      ...extractorConstructions,
      ...extractorPeerMoveConstructions,
      ...extractorPeerPairConstructions,
      ...extractorNoPeerConstructions,
      ...detachConstructions,
    ].flatMap(({ name, enters }) =>
      enters
        .filter(
          (state) => !hookStates.includes(state as (typeof hookStates)[number]),
        )
        .map((state) => ({
          name: `rejects ${name} without ${state}`,
          law: `constructed effective-command reach`,
          history: { constructed: name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (item) => item.checkpoint !== `reach` || item.value !== state,
            ),
        })),
    ),
    {
      name: `rejects graph result anchor renumbering after hiding`,
      law: `continuously supported index at graph result reopened`,
      history: {
        constructed: `graph result receiving attempted raw replace full earlier custom result`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) => {
        let reopened = false
        return trace.map((item) => {
          if (
            item.checkpoint === `graph result cut` &&
            (item.value as { name: string }).name === `hidden`
          )
            reopened = true
          if (!reopened || item.checkpoint !== `graph result output`)
            return item
          return {
            ...item,
            value: (item.value as HookDelta).map(
              ([[key, [row, index]], weight]) => [
                [key, [{ ...row }, `renumbered:${index}`]],
                weight,
              ],
            ),
          }
        })
      },
    },
    ...[false, true].map((groupedReceiver) => ({
      name: `rejects delayed extractor fresh peer native return ${groupedReceiver ? `grouped` : `raw`}`,
      law: `selected rows at graph result extractor native return`,
      history: {
        constructed: `extractor ${groupedReceiver ? `grouped` : `raw`} direct peer admit`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((item) =>
          item.checkpoint === `graph result extractor return`
            ? { ...item, value: { ...(item.value as object), changes: [] } }
            : item,
        ),
    })),
    ...[false, true].flatMap((groupedReceiver) =>
      ([0, 2] as const).map((which) => ({
        name: `rejects delayed detach native return ${groupedReceiver ? `grouped` : `raw`} ${which === 0 ? `B` : `C`}`,
        law: `detach native result immediate`,
        history: {
          constructed: `caller result detach ${groupedReceiver ? `grouped` : `raw`} roundtrip`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) => {
          let at = 0
          return trace.map((item) =>
            item.checkpoint === `graph result detach return` && at++ === which
              ? { ...item, value: { ...(item.value as object), changes: [] } }
              : item,
          )
        },
      })),
    ),
    ...[false, true].map((groupedReceiver) => ({
      name: `rejects backwards peer admission ${groupedReceiver ? `grouped` : `raw`}`,
      law: `selected rows at graph result extractor native return`,
      history: { constructed: peerPairState(groupedReceiver) },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((item) => {
          if (item.checkpoint === `graph result extractor size`)
            return { ...item, value: 1 }
          if (item.checkpoint !== `graph result extractor return`) return item
          const returned = item.value as { command: HookCommand }
          return {
            ...item,
            value: {
              ...(item.value as object),
              changes: [
                [
                  [
                    returned.command.key,
                    [
                      {
                        id: returned.command.id,
                        value: returned.command.value,
                      },
                      `a0`,
                    ],
                  ],
                  1,
                ],
              ],
            },
          }
        }),
    })),
    {
      name: `rejects impossible extractor callback size`,
      law: `selected size from an admissible overlapping call order`,
      history: { constructed: `extractor raw direct same withdraw` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((item) =>
          item.checkpoint === `graph result extractor size`
            ? { ...item, value: -1 }
            : item,
        ),
    },
    {
      name: `rejects stale size after graph result publication`,
      law: `selected size at graph result bulk`,
      history: {
        constructed: `graph result receiving attempted raw replace full`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((item) =>
          item.checkpoint === `graph result cut` &&
          (item.value as { name: string }).name === `bulk`
            ? { ...item, value: { ...(item.value as object), size: -1 } }
            : item,
        ),
    },
    ...[
      ...resultReentryConstructions,
      ...sharedResultConstructions,
      ...penultimateReadmissionConstructions,
    ].flatMap(({ name, enters }) =>
      enters
        .filter(
          (state) => !hookStates.includes(state as (typeof hookStates)[number]),
        )
        .map((state) => ({
          name: `rejects ${name} without its result receiving state`,
          law: `constructed effective-command reach`,
          history: { constructed: name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (item) => item.checkpoint !== `reach` || item.value !== state,
            ),
        })),
    ),
    ...[false, true].map((groupedReceiver) => ({
      name: `rejects delayed nested output in a shared ${groupedReceiver ? `grouped` : `raw`} result`,
      law: `nested native result immediate`,
      history: { constructed: sharedResultState(groupedReceiver) },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((item) =>
          item.checkpoint === `result reentry native return`
            ? { ...item, value: [] }
            : item,
        ),
    })),
    {
      name: `rejects a delayed nested caller result`,
      law: `nested native result immediate`,
      history: { constructed: `sole retirement reenters its selected key` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((item) =>
          item.checkpoint === `result reentry native return`
            ? { ...item, value: [] }
            : item,
        ),
    },
    {
      name: `rejects stale selected size during result reentry`,
      law: `selected size at native callback cuts`,
      history: { constructed: `sole retirement reenters its selected key` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((item) =>
          item.checkpoint === `result reentry size`
            ? { ...item, value: { ...(item.value as object), size: -1 } }
            : item,
        ),
    },
    ...hookConstructions.flatMap(({ name, enters }) =>
      enters.map((state) => ({
        name: `rejects ${name} without ${state}`,
        law: `constructed effective-command reach`,
        history: { constructed: name },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (item) => item.checkpoint !== `reach` || item.value !== state,
          ),
      })),
    ),
    {
      name: `rejects delayed fresh native return`,
      law: `selected rows at hook native return: 0`,
      history: { constructed: `native return between with forwarding` },
      corrupt: (trace) =>
        trace.map((item) => {
          if (item.checkpoint !== `hook native return`) return item
          const actual = item.value as {
            hook: number
            command: HookCommand
            result: HookDelta
          }
          return actual.command.weight > 0
            ? {
                ...item,
                value: {
                  ...actual,
                  result: actual.result.filter(
                    ([[key]]) => key !== actual.command.key,
                  ),
                },
              }
            : item
        }),
    },
    {
      name: `rejects balanced renumbering of retained anchors`,
      law: `retained anchor index at hook pending: routed batch`,
      history: { constructed: `occupied forwarding and retirement` },
      corrupt: (trace) => {
        const live = new Map<
          string,
          { entry: HookDelta[number][0]; weight: number }
        >()
        return trace.flatMap((item) => {
          if (item.checkpoint === `hook output delta`) {
            for (const [entry, weight] of item.value as HookDelta) {
              const key = JSON.stringify(entry),
                next = (live.get(key)?.weight ?? 0) + weight
              if (next === 0) live.delete(key)
              else live.set(key, { entry, weight: next })
            }
          }
          if (
            item.checkpoint !== `hook cut` ||
            (item.value as { name: string }).name !== `routed batch`
          )
            return [item]
          const renumbered: HookDelta = [...live.values()].flatMap(
            ({ entry: [key, [row, index]], weight }) =>
              [
                [[key, [{ ...row }, index]], -weight],
                [[key, [{ ...row }, `0${index}`]], weight],
              ] as HookDelta,
          )
          return [{ checkpoint: `hook output delta`, value: renumbered }, item]
        })
      },
    },
    {
      name: `rejects phantom signed output`,
      law: `selected rows at hook pending: routed batch`,
      history: { constructed: `cold cancellation` },
      corrupt: (trace) =>
        trace.flatMap((item) =>
          item.checkpoint === `hook cut` &&
          (item.value as { name: string }).name === `routed batch`
            ? [
                {
                  checkpoint: `hook output delta`,
                  value: [
                    [[999999, [{ id: 999999, value: `phantom` }, `z`]], 1],
                  ],
                },
                item,
              ]
            : [item],
        ),
    },
    {
      name: `rejects omitted hook-native input facts`,
      law: `authored hook commands recorded`,
      history: { constructed: `cold cancellation` },
      corrupt: (trace) => {
        const input = trace.find(
          (item) =>
            item.checkpoint === `hook input fact` &&
            (item.value as HookFact).kind === `intercept`,
        )
        if (input) {
          const serial = (
            input.value as Extract<HookFact, { kind: `intercept` }>
          ).serial
          let removed = false
          return trace.filter((item) => {
            const fact = item.value as HookFact
            if (
              !removed &&
              item.checkpoint === `hook input fact` &&
              fact.kind === `native` &&
              fact.hook === serial
            ) {
              removed = true
              return false
            }
            return true
          })
        }
        const batch = trace.find(
          (item) =>
            item.checkpoint === `hook input fact` &&
            (item.value as HookFact).kind === `graph` &&
            (item.value as Extract<HookFact, { kind: `graph` }>).phase ===
              `routed batch`,
        )!.value as Extract<HookFact, { kind: `graph` }>
        return [
          ...trace,
          {
            checkpoint: `hook input fact`,
            value: {
              kind: `intercept`,
              serial: 999,
              command: batch.commands[batch.commands.length - 1]!,
            },
          },
        ]
      },
    },
  ],
})

// Small default-run flushes use the same independent effective-command model.
// A separate history dimension keeps every original 16..24 generator stream,
// construction, seed and budget unchanged. Native calls from a result setter
// can cancel an uninstalled peer; an optional nested graph can consume the
// remaining pending rows before the outer flush resumes. No private state or
// fifth processElement argument enters this receiving path.
type SmallFlushHistory = {
  base: HookHistory
  count: number
  nested: `none` | `small` | `bulk`
  arrayPrototype: boolean
  counts: boolean
  retireGroup: boolean
  retention: `continuous` | `window move` | `retire readmit`
}
const smallFlushHistory = fc.record({
  base: hookHistory,
  count: fc.integer({ min: 1, max: 15 }),
  nested: fc.constantFrom(`none` as const, `small` as const, `bulk` as const),
  arrayPrototype: fc.boolean(),
  counts: fc.boolean(),
  retireGroup: fc.boolean(),
  retention: fc.constantFrom(
    `continuous` as const,
    `window move` as const,
    `retire readmit` as const,
  ),
})
function resolveSmallFlush(
  history: SmallFlushHistory,
  direct = false,
): HookHistory {
  const count = history.retireGroup
    ? 1
    : history.nested === `small`
      ? 1 + ((history.count - 1) % 14)
      : history.count
  return {
    ...history.base,
    occupied: history.retireGroup ? 0 : history.base.occupied,
    routing: `native only`,
    offset: 0,
    limit: null,
    runResult: {
      count,
      mode: history.retireGroup
        ? `withdraw`
        : (history.base.runResult?.mode ?? `replace`),
      window: `full`,
      late: true,
      smallFlush: {
        nested:
          history.nested === `none`
            ? 0
            : history.nested === `small`
              ? 1
              : 16 + (history.base.pending % 9),
        arrayPrototype: history.arrayPrototype,
        counts: history.counts && !history.base.grouped,
        retireGroup: history.retireGroup,
        direct,
        retention: history.retention,
      },
    },
    resultReentry: undefined,
  }
}
type SmallFlushChoice = {
  grouped: boolean
  name: string
  count: number
  mode: `admit` | `withdraw` | `replace`
  nested: SmallFlushHistory[`nested`]
  arrayPrototype: boolean
  counts: boolean
  retireGroup: boolean
  retention?: SmallFlushHistory[`retention`]
}
const smallFlushCases: Array<SmallFlushChoice> = [false, true].flatMap(
  (groupedReceiver) => [
    {
      grouped: groupedReceiver,
      name: `singleton`,
      count: 1,
      mode: `admit` as const,
      nested: `none` as const,
      arrayPrototype: false,
      counts: false,
      retireGroup: false,
    },
    {
      grouped: groupedReceiver,
      name: `fifteen rows`,
      count: 15,
      mode: `admit` as const,
      nested: `none` as const,
      arrayPrototype: true,
      counts: false,
      retireGroup: false,
    },
    {
      grouped: groupedReceiver,
      name: `cancel pending peer`,
      count: 2,
      mode: `withdraw` as const,
      nested: `none` as const,
      arrayPrototype: false,
      counts: false,
      retireGroup: false,
    },
    {
      grouped: groupedReceiver,
      name: `replace pending peer`,
      count: 2,
      mode: `replace` as const,
      nested: `none` as const,
      arrayPrototype: true,
      counts: false,
      retireGroup: false,
    },
    {
      grouped: groupedReceiver,
      name: `nested small graph`,
      count: 2,
      mode: `replace` as const,
      nested: `small` as const,
      arrayPrototype: true,
      counts: !groupedReceiver,
      retireGroup: false,
    },
    {
      grouped: groupedReceiver,
      name: `nested bulk graph`,
      count: 2,
      mode: `replace` as const,
      nested: `bulk` as const,
      arrayPrototype: false,
      counts: !groupedReceiver,
      retireGroup: false,
    },
    {
      grouped: groupedReceiver,
      name: `retire then nested small graph`,
      count: 1,
      mode: `withdraw` as const,
      nested: `small` as const,
      arrayPrototype: true,
      counts: !groupedReceiver,
      retireGroup: true,
    },
    {
      grouped: groupedReceiver,
      name: `retire then nested bulk graph`,
      count: 1,
      mode: `withdraw` as const,
      nested: `bulk` as const,
      arrayPrototype: false,
      counts: !groupedReceiver,
      retireGroup: true,
    },
  ],
)
smallFlushCases.push(
  ...[false, true].flatMap((groupedReceiver) => [
    {
      grouped: groupedReceiver,
      name: `fresh return hidden and reopened`,
      count: 1,
      mode: `admit` as const,
      nested: `none` as const,
      arrayPrototype: true,
      counts: false,
      retireGroup: false,
      retention: `window move` as const,
    },
    {
      grouped: groupedReceiver,
      name: `fresh return retired and readmitted`,
      count: 1,
      mode: `admit` as const,
      nested: `none` as const,
      arrayPrototype: false,
      counts: false,
      retireGroup: false,
      retention: `retire readmit` as const,
    },
  ]),
)
const requiredSmallFlushStates = new WeakMap<object, ReadonlyArray<string>>()
function smallResultRequirements(history: HookHistory, direct: boolean) {
  return [
    ...smallCommandRequirements(history.grouped, history.runResult!),
    ...(direct
      ? smallFlushRequirements(history.grouped, history.runResult!)
      : []),
  ]
}
function createSmallFlushConstructions(
  direct: boolean,
): Array<ConstructedHistory<SmallFlushHistory>> {
  return smallFlushCases.map((choice) => {
    const name = `${direct ? `direct` : `graph`} small commands ${choice.grouped ? `grouped` : `raw`} ${choice.name}`
    const stateHistory = resolveSmallFlush(
      {
        base: {
          occupied: 0,
          pending: 1,
          initialSupport: 1,
          retire: 1,
          forward: false,
          grouped: choice.grouped,
          routing: `native only`,
          offset: 0,
          limit: null,
          nonce: 0,
          replacementSupport: 1,
          runResult: {
            count: 16,
            mode: choice.mode,
            window: `full`,
            late: true,
          },
        },
        ...choice,
        retention: choice.retention ?? `continuous`,
      },
      direct,
    )
    return {
      name,
      enters: smallResultRequirements(stateHistory, direct),
      build: (base: SmallFlushHistory): SmallFlushHistory => {
        const history: SmallFlushHistory = {
          ...base,
          nested: choice.nested,
          arrayPrototype: choice.arrayPrototype,
          counts: choice.counts,
          retireGroup: choice.retireGroup,
          retention: choice.retention ?? `continuous`,
          // Preserve random payloads, weights and occupied anchors. Larger small
          // peer sets vary through 2..15 while the selected edge remains legal.
          count:
            choice.count === 2
              ? 2 + (base.count % (choice.nested === `small` ? 13 : 14))
              : choice.count,
          base: {
            ...base.base,
            grouped: choice.grouped,
            runResult: {
              count: 16,
              window: `full`,
              late: true,
              ...base.base.runResult,
              mode: choice.mode,
            },
          },
        }
        const resolved = resolveSmallFlush(history, direct)
        requiredSmallFlushStates.set(
          history,
          smallResultRequirements(resolved, direct),
        )
        return history
      },
    }
  })
}
const graphSmallConstructions = createSmallFlushConstructions(false)
const directSmallConstructions = createSmallFlushConstructions(true)
const graphSmallStates = [
  ...new Set(
    graphSmallConstructions.flatMap((construction) => construction.enters),
  ),
]
const directSmallStates = [
  ...new Set(
    directSmallConstructions.flatMap((construction) => construction.enters),
  ),
]
const sharedSmallMeasured = [
  ...[false, true].flatMap((groupedReceiver) =>
    ([`admit`, `withdraw`, `replace`] as const).map((mode) =>
      runResultState(groupedReceiver, {
        count: 1,
        mode,
        window: `full`,
        late: true,
      }),
    ),
  ),
  `graph result callback executed raw`,
  `graph result callback executed grouped`,
  `graph result other-group callback executed`,
  `changed index after authored retirement raw`,
  `changed index after authored retirement grouped`,
]
function checkSmallFlush(
  history: SmallFlushHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof runResultModel>,
  direct: boolean,
): Verdict {
  const result = checkRunResult(
    resolveSmallFlush(history, direct),
    trace,
    expected,
  )
  if (result.kind !== `pass`) return result
  const reached = new Set(
    trace
      .filter((item) => item.checkpoint === `reach`)
      .map((item) => item.value),
  )
  for (const state of requiredSmallFlushStates.get(history) ?? []) {
    const mismatch = differs(
      `small flush constructed states`,
      `constructed small-command receiving reach`,
      reached.has(state),
      true,
    )
    if (mismatch) return mismatch
  }
  return pass
}

const smallReachCalibrations = (
  constructions: ReadonlyArray<ConstructedHistory<SmallFlushHistory>>,
) =>
  constructions.flatMap(({ name, enters }) =>
    enters.map((state) => ({
      name: `rejects ${name} without ${state}`,
      law: `constructed small-command receiving reach`,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (item) => item.checkpoint !== `reach` || item.value !== state,
        ),
    })),
  )
const omitSmallTurnOutput = (trace: ReadonlyArray<Observation>) => {
  let inSmallTurn = false
  return trace.map((item) => {
    if (item.checkpoint === `graph result cut`)
      inSmallTurn = (item.value as { name: string }).name === `prefix`
    return inSmallTurn && item.checkpoint === `graph result output`
      ? { ...item, value: [] }
      : item
  })
}

// Graph small-turn support is required independently of optional result exposure.
// Properties on Function.call can expose a result, but default dispatch may
// bypass them. Any actual callback commands remain in the same signed model.
oracleProperty<SmallFlushHistory, ReturnType<typeof runResultModel>>({
  id: `ivm.topk-small-flush-result-support`,
  law: {
    statement: `At each completed graph-drain cut after 1..15 authored rows per group, positive effective keyed support equals unit indexed output and selected size; continuously supported anchors retain opaque indices through hiding, reopening, drain and following use.`,
    authority: `The same signed TopK/window and retained-index laws as ivm.topk-hook-pending-support. Batch size does not change those laws; the native-hook contract leaves default dispatch free to bypass properties on Function.call.`,
    limits: `Finite numeric keys and scalar Row payloads. Graph-result exposure and its callback program are optional and measured. No exposure or callback-frequency promise is added. Required native-return reach belongs to the controlled author-result receiver.`,
  },
  owns: [`src/operators/topKWithFractionalIndex.ts`],
  histories: {
    arbitrary: smallFlushHistory,
    runs: 100,
    fixedSeeds: [409033],
    states: graphSmallStates,
    measured: [
      ...directSmallStates.filter((state) => !graphSmallStates.includes(state)),
      ...sharedSmallMeasured,
    ],
    constructed: graphSmallConstructions,
  },
  model: (history, trace) => runResultModel(resolveSmallFlush(history), trace),
  driver: (history, observe) =>
    driveRunResult(resolveSmallFlush(history), observe),
  check: (history, trace, expected) =>
    checkSmallFlush(history, trace, expected, false),
  calibrations: [
    ...smallReachCalibrations(graphSmallConstructions),
    {
      name: `rejects omitted small graph output`,
      law: `selected rows at graph result bulk`,
      history: { constructed: `graph small commands raw singleton` },
      corrupt: omitSmallTurnOutput,
    },
  ],
})

// This driver owns and arms its result before staging. Required public command
// and return observations do not depend on the graph's dispatch expression.
// Public four-argument calls establish setup; no internal staging protocol is owed.
oracleProperty<SmallFlushHistory, ReturnType<typeof runResultModel>>({
  id: `ivm.topk-small-flush-native-return`,
  law: {
    statement: `A fresh disjoint positive four-argument native command publishes one unit indexed row in the supplied result by its return in a full window, including when called from an author-supplied result callback; completed source turns keep signed support, selected size and continuously supported indices.`,
    authority: `The adopted four-argument immediate native/super-call contract in 2026-12-01-topk-main-integration.md and the existing signed support/window and retained-index laws. The fifth argument supplies setup, not a separate return law.`,
    limits: `Finite numeric keys and scalar Row payloads; 1..15 setup commands per group; one targeted result callback and an optional complete nested graph with 1 or 16..24 rows per group. A targeted Array.prototype setter delegates unrelated writes and restores its descriptor; it witnesses supported caller-result reentry, not private-storage callbacks under TOPK-GLOBAL-HOOK-1. Counts reentry stops at a false prefix and claims no mutating-traversal freshness. Private Map representation and graph-result exposure remain unpromised.`,
  },
  owns: [`src/operators/topKWithFractionalIndex.ts`],
  histories: {
    arbitrary: smallFlushHistory,
    runs: 100,
    fixedSeeds: [409033],
    states: directSmallStates,
    measured: sharedSmallMeasured,
    constructed: directSmallConstructions,
  },
  model: (history, trace) =>
    runResultModel(resolveSmallFlush(history, true), trace),
  driver: (history, observe) =>
    driveRunResult(resolveSmallFlush(history, true), observe),
  check: (history, trace, expected) =>
    checkSmallFlush(history, trace, expected, true),
  calibrations: [
    ...smallReachCalibrations(directSmallConstructions),
    {
      name: `rejects omitted directly received output`,
      law: `selected rows at graph result bulk`,
      history: { constructed: `direct small commands raw singleton` },
      corrupt: omitSmallTurnOutput,
    },
    {
      name: `rejects omitted directly controlled nested graph facts`,
      law: `authored graph prefix observed`,
      history: { constructed: `direct small commands raw nested bulk graph` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (item) =>
            item.checkpoint !== `graph result input` ||
            (item.value as { phase: string }).phase !== `nested graph`,
        ),
    },
    {
      name: `rejects a delayed fresh directly received native return`,
      law: `fresh native row at graph result native return`,
      history: { constructed: `direct small commands raw singleton` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((item) =>
          item.checkpoint === `graph result native return` &&
          (item.value as { command: HookCommand }).command.weight > 0
            ? { ...item, value: { ...(item.value as object), changes: [] } }
            : item,
        ),
    },
    {
      name: `rejects changed native index across continued support`,
      law: `continuously supported index at graph result bulk`,
      history: {
        constructed: `direct small commands raw fresh return hidden and reopened`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((item) => {
          if (item.checkpoint !== `graph result native return`) return item
          const value = item.value as {
            command: HookCommand
            changes: HookDelta
          }
          if (value.command.weight <= 0) return item
          return {
            ...item,
            value: {
              ...value,
              changes: value.changes.map(([[key, [row, index]], weight]) => [
                [key, [row, `${index}0`]],
                weight,
              ]),
            },
          }
        }),
    },
  ],
})
